/**
 * @fileoverview Fetch an HN user profile with optional submission resolution.
 * @module mcp-server/tools/definitions/get-user.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { escapeInline, quoteBody } from '@/mcp-server/tools/markdown-escape.js';
import { clampSize, sizeInput } from '@/mcp-server/tools/size-input.js';
import { firebaseUsernameInput } from '@/mcp-server/tools/username-input.js';
import {
  CALL_BUDGET_MS,
  decodeHtmlEntities,
  getHnService,
  isoSeconds,
  normalizeUrl,
  omittedSentence,
  rateLimitSentence,
  settlePage,
  stripHtml,
  timeBudgetCutSentence,
} from '@/services/hn/hn-service.js';

/** Most submissions one call resolves, each its own HN API request inside the call's time budget. */
const SUBMISSION_COUNT_CAP = 50;

const userOutput = z.object({
  user: z
    .object({
      id: z.string().describe('Username.'),
      karma: z.number().describe('Karma score.'),
      created: z.number().describe('Account creation time (Unix timestamp).'),
      createdAt: z
        .string()
        .describe(
          'Account creation time (ISO 8601 UTC, YYYY-MM-DDTHH:mm:ssZ), derived from created.',
        ),
      about: z
        .string()
        .optional()
        .describe(
          'Self-description, HTML stripped. Italics come back as `*…*`, indistinguishable from asterisks typed in the text.',
        ),
      totalSubmissions: z.number().describe('Total number of submissions.'),
    })
    .describe('User profile.'),
  submissions: z
    .array(
      z
        .object({
          id: z.number().describe('Item ID — use with hn_get_thread to read comments.'),
          type: z.string().describe('Item type (story, comment, job, poll, pollopt).'),
          parent: z
            .number()
            .optional()
            .describe(
              'For a comment, the ID of the immediate parent (story or comment) it replied to, not necessarily the discussion root — pass it to hn_get_thread for the context. To get the discussion root\'s storyId, storyTitle, and storyUrl (when available) across a user\'s indexed comments, use hn_search_content with author and tags "comment".',
            ),
          poll: z.number().optional().describe('For a poll option, the ID of its poll.'),
          title: z.string().optional().describe('Title (stories/jobs/polls).'),
          url: z.string().optional().describe('External link URL.'),
          text: z
            .string()
            .optional()
            .describe(
              'Body text, HTML stripped. Italics come back as `*…*`, indistinguishable from asterisks typed in the text.',
            ),
          score: z.number().optional().describe('Score/upvotes.'),
          time: z.number().optional().describe('Unix timestamp.'),
          createdAt: z
            .string()
            .optional()
            .describe(
              'Creation time (ISO 8601 UTC, YYYY-MM-DDTHH:mm:ssZ), derived from time. Absent when time is absent.',
            ),
          descendants: z
            .number()
            .optional()
            .describe(
              "HN's count of live comments in the thread (descendants); dead and deleted comments are not counted. Present for stories and polls.",
            ),
          childCount: z
            .number()
            .describe(
              "Number of direct replies to this item (HN's kids count), dead and deleted ones included; 0 when none. A poll's options (parts) are not counted. On stories and polls, descendants is the full live-comment count while childCount is direct top-level replies.",
            ),
        })
        .describe('A single submission by the user (story, comment, job, poll, or poll option).'),
    )
    .optional()
    .describe(
      'One page of submissions, most recent first, starting at submissionOffset. Absent when includeSubmissions is false or the user has never submitted. Empty when the page holds no live items — either the offset is past the end, or every item in the window was deleted, dead, missing, or failed to load (the notice counts the omitted ones by kind; failedIds lists the failures).',
    ),
});

type UserOutput = z.infer<typeof userOutput>;
type Submission = NonNullable<UserOutput['submissions']>[number];

function formatUser(result: UserOutput) {
  const { user } = result;
  const joined = `${user.createdAt} (t:${user.created})`;
  const lines: string[] = [
    `## ${escapeInline(user.id)}`,
    `**Karma:** ${user.karma} | **Joined:** ${joined} | **Total submissions:** ${user.totalSubmissions}`,
  ];

  if (user.about) lines.push(`\n${quoteBody(user.about)}`);

  if (result.submissions?.length) {
    lines.push('\n### Submissions');
    for (const [i, s] of result.submissions.entries()) {
      const title = s.title ? escapeInline(s.title) : `[${s.type}]`;
      const date = [s.createdAt, s.time != null ? `(t:${s.time})` : null].filter(Boolean).join(' ');
      const meta = [
        `id:${s.id}`,
        s.parent != null ? `parent:${s.parent}` : null,
        s.poll != null ? `poll:${s.poll}` : null,
        s.title ? s.type : null,
        s.score != null ? `${s.score} pts` : null,
        s.descendants != null ? `${s.descendants} comments` : null,
        `${s.childCount} replies`,
        date,
      ]
        .filter(Boolean)
        .join(' | ');
      lines.push(`- **${title}** — ${meta}`);
      if (s.url) lines.push(`  ${markdownLink('link', s.url)}`);
      if (s.text) lines.push(quoteBody(s.text, '  '));
      // A blank line ends the quote before the next submission.
      if (s.text && i < result.submissions.length - 1) lines.push('');
    }
  }

  return [{ type: 'text' as const, text: lines.join('\n') }];
}

export const getUser = tool('hn_get_user', {
  description:
    'Get an HN user profile with karma, about, and optionally their most recent submissions resolved into full items. Submissions mix item types newest first with no topic or type filter. Use hn_search_content with author and query to find a user\'s posts on a topic, or with author, tags "comment", and sort "date" (for example {"author":"tptacek","tags":"comment","sort":"date"}) for recent indexed comments. The search index can lag HN, so hn_get_user remains the source for current submissions.',
  annotations: { readOnlyHint: true },
  errors: [
    {
      reason: 'user_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'HN reports no user account exists for the given username.',
      recovery: 'Verify the username spelling — HN usernames are case-sensitive.',
      severity: 'notice',
    },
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
      when: `Every submission in the window failed, none with HTTP 429, and no answer from the HN API was the most common failure — timed out after retries, could not connect, or ran past this call's ${CALL_BUDGET_MS / 1000}-second time budget.`,
      recovery: `Retry the same call after a short delay; when the time budget cut any of the submissions, pass a smaller submissionCount (a call fetches at most ${SUBMISSION_COUNT_CAP}) so fewer share it.`,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: `The HN API was too slow to return the user profile: its retries ran past this call's ${CALL_BUDGET_MS / 1000}-second time budget.`,
      recovery:
        "Retry the same call after a short delay; the HN API answered too slowly to finish within this call's time budget.",
      retryable: true,
      thrownBy: 'service',
    },
  ],
  input: z.object({
    username: firebaseUsernameInput('pass an HN username.').describe(
      'HN username. Case-sensitive. Trimmed, and one leading @ is dropped, so @pg looks up pg. Blank input is rejected, as is a name with whitespace inside it (a display name such as "Paul Graham", not an account name) or a character the HN API rejects (., #, $, [, ], /, or ASCII control characters).',
    ),
    includeSubmissions: z
      .boolean()
      .default(false)
      .describe(
        "Resolve the user's most recent submissions into full items. Without this, only the submission count is available.",
      ),
    submissionCount: sizeInput({
      cap: SUBMISSION_COUNT_CAP,
      min: 1,
      default: 10,
      describe: (clamping) =>
        `Page size — how many submissions to resolve per call, at most ${SUBMISSION_COUNT_CAP} per call.${clamping ? ` A larger value is served at ${SUBMISSION_COUNT_CAP}, and the notice names the submissionOffset for the next page.` : ''} Only used when includeSubmissions is true.`,
    }),
    submissionOffset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'How many submissions to skip before resolving, counting back from the most recent. Use with submissionCount to page through a long history: request offset 0, then advance by the page size served, and so on. The enrichment block echoes submissionOffset and, when more remain, the offset to send next. Only used when includeSubmissions is true.',
      ),
  }),
  output: userOutput,

  enrichment: {
    submissionOffset: z
      .number()
      .optional()
      .describe(
        'The offset this page started at. Absent when includeSubmissions is false or the user has never submitted.',
      ),
    truncated: z.boolean().optional().describe('True when submissions remain beyond this page.'),
    shown: z.number().optional().describe('Number of submissions returned.'),
    cap: z
      .number()
      .optional()
      .describe(
        `The submissionCount value served: as passed, or ${SUBMISSION_COUNT_CAP} when submissionCount was above that cap.`,
      ),
    failedIds: z
      .array(z.number())
      .optional()
      .describe(
        `Submission IDs in this window whose fetch failed after retries or ran past the call's ${CALL_BUDGET_MS / 1000}-second time budget. They are not deleted or missing and may load on a later call: retry with the same submissionOffset, or pass an ID to hn_get_thread to fetch that item alone. Absent when every submission in the window loaded.`,
      ),
    notice: z
      .string()
      .optional()
      .describe(
        `Pagination context — which window of the history this page covers and the submissionOffset to send next, how many submissions in the window were omitted as deleted, dead, or missing, by kind, on every page that drops any, the submission IDs that failed to load and how to retry them, with how long to wait first when the HN API rate-limited any, or a warning that the offset is past the end — noting when submissionCount was served at its per-call cap or the call's ${CALL_BUDGET_MS / 1000}-second time budget cut the failed fetches. Absent when the page reaches the end of the history with every submission in its window live and loaded and submissionCount not above the cap, or when no submissions were resolved.`,
      ),
  },
  enrichmentTrailer: {
    failedIds: { render: (ids) => `**Failed to load:** ${(ids ?? []).join(', ')}` },
  },

  async handler(input, ctx) {
    const hn = getHnService();
    /** One budget for the user fetch and every submission fetch after it. */
    const deadline = Date.now() + CALL_BUDGET_MS;
    const user = await hn.fetchUser(input.username, ctx, deadline);
    if (!user) {
      throw ctx.fail('user_not_found', `User ${input.username} not found`, {
        username: input.username,
      });
    }

    const profile = {
      id: user.id,
      karma: user.karma,
      created: user.created,
      createdAt: isoSeconds(user.created),
      about: user.about ? stripHtml(user.about) : undefined,
      totalSubmissions: user.submitted?.length ?? 0,
    };

    const offset = input.submissionOffset;
    /** With no submissions to resolve, submissionCount sizes nothing: the call ignores it rather than clamping it. */
    if (!input.includeSubmissions || !user.submitted?.length) {
      ctx.log.info('Fetched user', { username: input.username, offset });
      return { user: profile };
    }

    const { served: submissionCount, sentence: overCap } = clampSize(ctx, {
      tool: 'hn_get_user',
      param: 'submissionCount',
      requested: input.submissionCount,
      cap: SUBMISSION_COUNT_CAP,
    });
    const pageEnd = offset + submissionCount;
    const slots = await hn.fetchItems(user.submitted.slice(offset, pageEnd), ctx, deadline);
    const page = settlePage(slots);

    const submissions: Submission[] = page.items.map((item) => ({
      id: item.id,
      type: item.type,
      ...(item.parent != null && { parent: item.parent }),
      ...(item.poll != null && { poll: item.poll }),
      title: item.title ? decodeHtmlEntities(item.title) : undefined,
      url: normalizeUrl(item.url),
      text: item.text ? stripHtml(item.text) : undefined,
      score: item.score,
      ...(item.time != null && { time: item.time, createdAt: isoSeconds(item.time) }),
      descendants: item.descendants,
      childCount: item.kids?.length ?? 0,
    }));

    ctx.log.info('Fetched user', {
      username: input.username,
      offset,
      submissions: submissions.length,
      failed: page.failedIds.length,
    });

    const total = profile.totalSubmissions;
    const { failedIds } = page;
    const shown = page.items.length;
    const morePages = offset < total && pageEnd < total;

    const failureMessage =
      failedIds.length > 0
        ? `Could not fetch ${failedIds.length} of ${slots.length} submissions in this window (id${failedIds.length === 1 ? '' : 's'} ${failedIds.join(', ')}).${timeBudgetCutSentence(slots)}${rateLimitSentence(slots)} Retry with submissionOffset: ${offset}, or pass an id as itemId to hn_get_thread to fetch that item alone.`
        : undefined;
    const omittedMessage = omittedSentence(
      page.omitted,
      slots.length,
      'submission',
      'in this window',
    );

    /** The page-state sentence leads, the omitted count follows it (or leads when there is none), and the rest keep their order. */
    const sentences =
      offset >= total
        ? [
            `submissionOffset ${offset} is past the end of ${total.toLocaleString()} submissions. Valid offsets are 0 to ${total - 1}.`,
            overCap,
          ]
        : morePages
          ? [
              `Showing ${shown} live item${shown === 1 ? '' : 's'} from positions ${(offset + 1).toLocaleString()}–${pageEnd.toLocaleString()} of ${total.toLocaleString()} submissions.`,
              omittedMessage,
              overCap,
              failureMessage,
              `Set submissionOffset to ${pageEnd} for the next page.`,
            ]
          : [
              shown === 0 &&
                !failureMessage &&
                `No live submissions in this window (submissionOffset:${offset}, total:${total}).`,
              omittedMessage,
              overCap,
              failureMessage,
            ];
    const notice = sentences.filter(Boolean).join(' ');

    ctx.enrich({ submissionOffset: offset, ...(failedIds.length > 0 && { failedIds }) });
    if (morePages) ctx.enrich.truncated({ shown, cap: submissionCount });
    if (notice) ctx.enrich.notice(notice);

    return { user: profile, submissions };
  },

  format: formatUser,
});
