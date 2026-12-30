/**
 * @fileoverview Fetch stories from an HN feed with batch resolution.
 * @module mcp-server/tools/definitions/get-stories.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { escapeInline, quoteBody } from '@/mcp-server/tools/markdown-escape.js';
import { clampSize, sizeInput } from '@/mcp-server/tools/size-input.js';
import {
  CALL_BUDGET_MS,
  decodeHtmlEntities,
  extractDomain,
  getHnService,
  isoSeconds,
  normalizeUrl,
  omittedSentence,
  rateLimitSentence,
  settlePage,
  stripHtml,
  timeBudgetCutSentence,
} from '@/services/hn/hn-service.js';

/** Most stories one call serves, each its own HN API request inside the call's time budget. */
const COUNT_CAP = 100;

export const getStories = tool('hn_get_stories', {
  description:
    'Fetch stories from an HN feed (top, new, best, ask, show, jobs), with title, URL, score, author, and comment count for each story.',
  annotations: { readOnlyHint: true },
  errors: [
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The HN API answered with a 4xx status other than 408 or 429 — it rejected the request as built.',
      recovery: 'Check the input values against this schema; the same input fails identically.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'The HN API answered with HTTP 429.',
      recovery:
        'Wait the interval in retryAfter when the error carries one, otherwise several seconds, then retry and call this tool less often.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The HN API answered with HTTP 408 or a 5xx status.',
      recovery: 'Retry after a short delay; no input change helps while the upstream is down.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The HN API served an HTML error page with a 200 status, which it does under rate limiting or maintenance.',
      recovery: 'Retry after a brief delay; the upstream is throttling or in maintenance.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_malformed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The HN API answered with a 200 status and a body that is not JSON.',
      recovery: 'Retry after a brief delay; no input change helps while the upstream serves this.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_no_response',
      code: JsonRpcErrorCode.Timeout,
      when: `Every item on the page failed, none with HTTP 429, and no answer from the HN API was the most common failure — timed out after retries, could not connect, or ran past this call's ${CALL_BUDGET_MS / 1000}-second time budget.`,
      recovery: `Retry the same call after a short delay; when the time budget cut any of the items, pass a smaller count (a call fetches at most ${COUNT_CAP}) so fewer items share it.`,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: `The HN API was too slow to return the feed: its retries ran past this call's ${CALL_BUDGET_MS / 1000}-second time budget.`,
      recovery:
        "Retry the same call after a short delay; the HN API answered too slowly to finish within this call's time budget.",
      retryable: true,
      thrownBy: 'service',
    },
  ],
  input: z.object({
    feed: z
      .enum(['top', 'new', 'best', 'ask', 'show', 'jobs'])
      .describe(
        'Which HN feed to fetch. "top" includes jobs. "ask" and "show" are Ask HN / Show HN posts.',
      ),
    count: sizeInput({
      cap: COUNT_CAP,
      min: 1,
      default: 30,
      describe: (clamping) =>
        `Number of stories to return, at most ${COUNT_CAP} per call.${clamping ? ` A larger value is served at ${COUNT_CAP}, and the notice names the offset for the next page.` : ''} Larger counts take longer.`,
    }),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Number of stories to skip from the start of the feed. Use with count for pagination.',
      ),
  }),
  inputAliases: {
    limit: 'count',
  },
  output: z.object({
    stories: z
      .array(
        z
          .object({
            rank: z
              .number()
              .describe(
                "1-based position in the feed's ranking when fetched: offset plus the story's slot on this page, counted before omitted or failed items drop out. A gap between consecutive ranks marks an item omitted as deleted, dead, or missing, or one in failedIds.",
              ),
            id: z.number().describe('Item ID — use with hn_get_thread to read comments.'),
            type: z.string().describe('Item type (story, job).'),
            title: z
              .string()
              .optional()
              .describe('Story title when provided by HN. Omitted when unknown.'),
            url: z
              .string()
              .optional()
              .describe('External link URL. Absent for Ask HN / text posts.'),
            domain: z
              .string()
              .optional()
              .describe(
                'Bare hostname derived from url (e.g. "github.com", with leading "www." stripped). Absent when url is missing or unparseable.',
              ),
            score: z
              .number()
              .optional()
              .describe('Upvote count when provided by HN. Omitted when unknown.'),
            by: z
              .string()
              .optional()
              .describe('Author username when provided by HN. Omitted when unknown.'),
            time: z
              .number()
              .optional()
              .describe('Unix timestamp when provided by HN. Omitted when unknown.'),
            createdAt: z
              .string()
              .optional()
              .describe(
                'Creation time (ISO 8601 UTC, YYYY-MM-DDTHH:mm:ssZ), derived from time. Omitted when time is absent.',
              ),
            descendants: z
              .number()
              .optional()
              .describe(
                "HN's count of live comments in the thread (descendants); dead and deleted comments are not counted. Absent for jobs.",
              ),
            text: z
              .string()
              .optional()
              .describe(
                'Body text for Ask HN / text posts, HTML stripped. Italics come back as `*…*`, indistinguishable from asterisks typed in the text. Use hn_get_thread for full discussion.',
              ),
          })
          .describe('A single story or job posting.'),
      )
      .describe('Stories from the feed, ordered by HN ranking.'),
    feed: z.string().describe('Which feed was fetched.'),
  }),

  enrichment: {
    total: z
      .number()
      .describe(
        'Total items in the feed (up to 500 for top and new, up to 200 for best, ask, show, and jobs).',
      ),
    offset: z.number().describe('Offset that was applied to this page.'),
    hasMore: z.boolean().describe('Whether more stories are available beyond this page.'),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more stories remain beyond this page (hasMore). Absent on the last page of the feed.',
      ),
    shown: z.number().optional().describe('Number of stories returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe(
        `The count value served: as passed, or ${COUNT_CAP} when count was above that cap.`,
      ),
    failedIds: z
      .array(z.number())
      .optional()
      .describe(
        `IDs on this page whose fetch failed after retries or ran past the call's ${CALL_BUDGET_MS / 1000}-second time budget. They are not deleted or missing and may load on a later call: retry the page with the same offset, or pass an ID to hn_get_thread to fetch that story alone. Absent when every item on the page loaded.`,
      ),
    notice: z
      .string()
      .optional()
      .describe(
        `Agent guidance: the offset to pass for the next page while more stories remain; how many items on this page were omitted, by kind (deleted, dead, missing); the IDs that failed to load and how to retry them (naming the call's ${CALL_BUDGET_MS / 1000}-second time budget when it cut them, and how long to wait first when the HN API rate-limited any); why a page came back empty (an empty feed, or offset past its end); and when count was served at its per-call cap. Absent on the last page of a non-empty result when nothing on it was omitted or failed and count was not above the cap.`,
      ),
  },
  enrichmentTrailer: {
    failedIds: { render: (ids) => `**Failed to load:** ${(ids ?? []).join(', ')}` },
  },

  async handler(input, ctx) {
    const hn = getHnService();
    /** One budget for the feed and every item fetch after it. */
    const deadline = Date.now() + CALL_BUDGET_MS;
    const feedIds = await hn.fetchFeed(input.feed, ctx, deadline);
    const { served: count, sentence: overCap } = clampSize(ctx, {
      tool: 'hn_get_stories',
      param: 'count',
      requested: input.count,
      cap: COUNT_CAP,
    });
    const sliced = feedIds.slice(input.offset, input.offset + count);
    const slots = await hn.fetchItems(sliced, ctx, deadline);
    const { live, failedIds, omitted } = settlePage(slots);

    const stories = live.map(({ item, slot }) => {
      const url = normalizeUrl(item.url);
      const domain = extractDomain(url);
      return {
        rank: input.offset + slot + 1,
        id: item.id,
        type: item.type,
        ...(item.title && { title: decodeHtmlEntities(item.title) }),
        ...(url && { url }),
        ...(domain && { domain }),
        ...(item.score != null && { score: item.score }),
        ...(item.by && { by: item.by }),
        ...(item.time != null && { time: item.time, createdAt: isoSeconds(item.time) }),
        ...(item.descendants != null && { descendants: item.descendants }),
        ...(item.text && { text: stripHtml(item.text) }),
      };
    });

    ctx.log.info('Fetched stories', {
      feed: input.feed,
      count: stories.length,
      failed: failedIds.length,
      omitted,
    });

    const total = feedIds.length;
    const nextOffset = input.offset + count;
    const hasMore = nextOffset < total;
    ctx.enrich({
      total,
      offset: input.offset,
      hasMore,
      ...(failedIds.length > 0 && { failedIds }),
    });

    const failureMessage =
      failedIds.length > 0
        ? `Could not fetch ${failedIds.length} of ${sliced.length} items on this page (id${failedIds.length === 1 ? '' : 's'} ${failedIds.join(', ')}).${timeBudgetCutSentence(slots)}${rateLimitSentence(slots)} Retry with offset: ${input.offset}, or pass an id as itemId to hn_get_thread to fetch that story alone.`
        : undefined;
    /** A page with nothing live and nothing failed: every slot on it was omitted, which the next sentence counts. */
    const emptyPage =
      stories.length === 0 && !failureMessage
        ? `No live stories on this page of the ${input.feed} feed (offset:${input.offset}, total:${total}).`
        : undefined;
    const omittedMessage = omittedSentence(omitted, sliced.length, 'item', 'on this page');

    if (hasMore) {
      const raiseCount = count < COUNT_CAP ? `, or raise count (max ${COUNT_CAP})` : '';
      const nextPage = `Pass offset: ${nextOffset} for the next page${raiseCount}.`;
      const pageStatus =
        emptyPage ??
        `Showing items ${input.offset + 1}–${nextOffset} of ${total} in the ${input.feed} feed.`;
      ctx.enrich.truncated({
        shown: stories.length,
        cap: count,
        guidance: [pageStatus, omittedMessage, overCap, failureMessage, nextPage]
          .filter(Boolean)
          .join(' '),
      });
    } else {
      /** Nothing follows this page, and a drop or a failure is not a pagination gap, so nothing here names a next offset. */
      const pageStatus =
        total === 0
          ? `${input.feed} feed is empty.`
          : input.offset >= total
            ? `Offset ${input.offset} is past the end of the ${input.feed} feed (${total} item${total === 1 ? '' : 's'}). Reset offset below ${total}.`
            : emptyPage;
      const notice = [pageStatus, omittedMessage, overCap, failureMessage]
        .filter(Boolean)
        .join(' ');
      if (notice) ctx.enrich.notice(notice);
    }

    return {
      stories,
      feed: input.feed,
    };
  },

  format: (result) => {
    if (result.stories.length === 0) {
      return [{ type: 'text' as const, text: `${result.feed} feed — no stories` }];
    }

    const lines = result.stories.map((s) => {
      const date = [s.createdAt, s.time != null ? `(t:${s.time})` : null].filter(Boolean).join(' ');
      const meta = [
        `id:${s.id}`,
        s.type,
        s.score != null ? `${s.score} pts` : null,
        s.by ? `by ${escapeInline(s.by)}` : null,
        s.descendants != null ? `${s.descendants} comments` : null,
        date,
      ]
        .filter(Boolean)
        .join(' | ');
      const url = s.url ? `\n${markdownLink('link', s.url)}` : '';
      const text = s.text ? `\n${quoteBody(s.text)}` : '';
      const title = s.title ? escapeInline(s.title) : `[${s.type}]`;
      const domain = s.domain ? ` (${escapeInline(s.domain)})` : '';
      return `[${s.rank}] ${title}${domain}\n${meta}${url}${text}`;
    });

    const header = `## ${result.feed} stories`;
    return [{ type: 'text' as const, text: `${header}\n\n${lines.join('\n\n')}` }];
  },
});
