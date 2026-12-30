/**
 * @fileoverview Fetch an HN item and its comment tree via ranked BFS traversal,
 * resumable through a cursor that carries the unvisited frontier.
 * @module mcp-server/tools/definitions/get-thread.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import {
  escapeInline,
  escapeLines,
  escapeQuoted,
  quoteBody,
} from '@/mcp-server/tools/markdown-escape.js';
import {
  clampSize,
  type ServedSize,
  servedAtCap,
  sizeInput,
} from '@/mcp-server/tools/size-input.js';
import {
  type CursorStory,
  decodeThreadCursor,
  encodeThreadCursor,
  type FrontierEntry,
} from '@/mcp-server/tools/thread-cursor.js';
import {
  CALL_BUDGET_MS,
  decodeHtmlEntities,
  getHnService,
  type HnService,
  isDeadlineCut,
  isoSeconds,
  isRateLimited,
  normalizeUrl,
  type OmittedCounts,
  omittedSentence,
  REQUEST_TIMEOUT_MS,
  rateLimitSentence,
  stripHtml,
  waitFor,
} from '@/services/hn/hn-service.js';
import type { HnItem } from '@/services/hn/types.js';

/** Most comments one call returns, each its own HN API request inside the call's time budget. */
const MAX_COMMENTS_CAP = 200;

/**
 * Most reply levels one call resolves. Every issued cursor carries a depth at
 * or below it, so it also bounds the depth a cursor may claim.
 */
const DEPTH_CAP = 10;

/**
 * Most dead or deleted comments a notice names when the depth limit cut their
 * replies and a larger depth still reaches the rest. At the depth cap an ID is
 * the only way into those replies, so every one is named — at most the items
 * one call examines.
 */
const OMITTED_IDS_NAMED = 10;

/**
 * Most comments one batch fetches. The walk checks its stops — a rate limit,
 * the item ceiling, the time budget — between batches, so this bounds the
 * fetches sent after one is reached.
 */
const FETCH_CHUNK = 25;

/**
 * Most frontier items one call examines. Dead, deleted, and missing items cost
 * a fetch without filling the page, so without a ceiling a frontier made of
 * them would run unbounded.
 */
const MAX_ITEMS_EXAMINED = 1_000;

/**
 * Most `parent` links one call follows to find a comment root's story. The
 * deepest comment in 22 of HN's largest threads is 32 links below its story.
 */
const MAX_STORY_HOPS = 64;

/**
 * The story lookup ends this long after the call starts, its retries and
 * backoff included, so a slow root fetch leaves it less time rather than
 * stretching the call. It is the lookup's slice of the call's
 * {@link CALL_BUDGET_MS}, leaving the traversal at least the rest.
 */
const STORY_LOOKUP_DEADLINE_MS = 20_000;

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const OptionSchema = z
  .object({
    id: z.number().describe('Poll option ID.'),
    text: z.string().optional().describe('Option text (HTML stripped). Absent once deleted.'),
    score: z.number().optional().describe('Votes for this option.'),
    deleted: z
      .literal(true)
      .optional()
      .describe('Present and `true` when the option was deleted. Omitted otherwise.'),
    dead: z
      .literal(true)
      .optional()
      .describe(
        'Present and `true` when the option is dead (flagged or killed). Omitted otherwise.',
      ),
  })
  .describe('One poll option.');

const ItemSchema = z
  .object({
    id: z.number().describe('Item ID.'),
    type: z.string().describe('Item type: story | comment | job | poll | pollopt.'),
    by: z.string().optional().describe('Author username.'),
    time: z.number().optional().describe('Unix timestamp.'),
    createdAt: z
      .string()
      .optional()
      .describe(
        'Creation time (ISO 8601 UTC, YYYY-MM-DDTHH:mm:ssZ), derived from time. Absent when time is absent.',
      ),
    title: z.string().optional().describe('Story/job/poll title.'),
    url: z.string().optional().describe('External link URL.'),
    text: z
      .string()
      .optional()
      .describe(
        'Body text, HTML stripped. Italics come back as `*…*`, indistinguishable from asterisks typed in the text.',
      ),
    score: z.number().optional().describe('Upvote count.'),
    descendants: z
      .number()
      .optional()
      .describe(
        "HN's count of live comments in the thread; dead and deleted comments are not counted.",
      ),
    childCount: z
      .number()
      .describe(
        "Number of direct replies to the root, dead and deleted ones included (may exceed what was resolved). A poll's options are not replies.",
      ),
    parent: z
      .number()
      .optional()
      .describe(
        'For a comment root, the ID of the story or comment it replies to — pass it as itemId for the context above.',
      ),
    storyId: z
      .number()
      .optional()
      .describe(
        'For a comment root, the ID of the story or poll its discussion belongs to — pass it as itemId for the whole thread, or as storyId to hn_search_content. Absent for other roots, and when the story could not be found (notice says why).',
      ),
    storyTitle: z
      .string()
      .optional()
      .describe(
        'For a comment root, the title of the story or poll at storyId. Absent for other roots, when storyId is absent, when that story has no title (deleted, for example), and when it could not be loaded or HN has no record of it (notice says which).',
      ),
    storyUrl: z
      .string()
      .optional()
      .describe(
        "External link URL of a comment root's story. Absent when storyId is absent, when that story has no link (a text post, for example), when it could not be loaded or HN has no record of it (notice says which), and on every root that is not a comment.",
      ),
    poll: z.number().optional().describe('For a poll-option root, the ID of its poll.'),
    parts: z.array(z.number()).optional().describe('For a poll root, its option IDs in HN order.'),
    deleted: z
      .literal(true)
      .optional()
      .describe(
        'Present and `true` when HN reports the root deleted; its author and text are gone, but its replies are still walked. Omitted otherwise.',
      ),
    dead: z
      .literal(true)
      .optional()
      .describe(
        'Present and `true` when the root is dead (flagged or killed); its replies are still walked. Omitted otherwise.',
      ),
    options: z
      .array(OptionSchema)
      .optional()
      .describe(
        'For a poll root, its options with text and votes in parts order, resolved at every depth including 0. Deleted and dead options are kept and marked; an option whose fetch failed is listed in failedIds instead, and notice counts the ones HN has no record of. Options do not count toward maxComments or totalLoaded.',
      ),
  })
  .describe('The root item: a story, comment, job, poll, or poll option.');

const CommentSchema = z
  .object({
    id: z.number().describe('Comment ID.'),
    by: z.string().optional().describe('Author username.'),
    time: z.number().optional().describe('Unix timestamp.'),
    createdAt: z
      .string()
      .optional()
      .describe(
        'Creation time (ISO 8601 UTC, YYYY-MM-DDTHH:mm:ssZ), derived from time. Absent when time is absent.',
      ),
    text: z
      .string()
      .optional()
      .describe(
        'Comment text, HTML stripped. Italics come back as `*…*`, indistinguishable from asterisks typed in the text.',
      ),
    depth: z.number().describe('Nesting level (0 = direct reply to root).'),
    parentId: z
      .number()
      .describe(
        'Parent item ID: the root or another comment. It can name a dead or deleted comment, which this list omits while still returning its replies; pass that ID as itemId to see it marked.',
      ),
    childCount: z
      .number()
      .describe('Number of direct child comments (may exceed what was resolved).'),
    isOp: z
      .literal(true)
      .optional()
      .describe(
        'Present and `true` when the comment author submitted the story or poll the thread belongs to (OP replying within their own thread) — for a comment root, the story at item.storyId. Omitted otherwise, including when either author is missing. Most threads carry no OP replies, so absence usually means "not OP"; it means unknown when the thread\'s root has no author (a deleted story, for example) or when notice says replies are not marked.',
      ),
  })
  .describe('A single comment in the thread with its tree position.');

type ThreadItem = z.infer<typeof ItemSchema>;
type ThreadOption = z.infer<typeof OptionSchema>;
type ThreadComment = z.infer<typeof CommentSchema>;

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const TYPE_LABELS: Record<string, string> = {
  story: 'Story',
  comment: 'Comment',
  job: 'Job',
  poll: 'Poll',
  pollopt: 'Poll option',
};

/** Separator format() places between the root block and the first comment. */
const COMMENTS_DIVIDER = '\n---\n';

/** Heading that names the root's type, state, and — for a poll option — its poll. */
function rootHeading(item: ThreadItem): string {
  const state = `${item.deleted ? '[deleted] ' : ''}${item.dead ? '[dead] ' : ''}`;
  if (item.title) return `${state}${escapeInline(item.title)}`;
  const label = TYPE_LABELS[item.type] ?? item.type;
  const author = item.deleted ? '' : ` by ${escapeInline(item.by ?? 'unknown')}`;
  const poll = item.poll != null ? ` on poll ${item.poll}` : '';
  return `${state}${label}${author}${poll}`;
}

function renderOption(option: ThreadOption): string {
  const meta = [
    `id:${option.id}`,
    option.deleted ? '[deleted]' : null,
    option.dead ? '[dead]' : null,
    option.score != null ? `${option.score} pts` : null,
  ]
    .filter(Boolean)
    .join(' | ');
  return `- ${meta}${option.text ? `: ${escapeLines(option.text, '  ')}` : ''}`;
}

function renderRoot(item: ThreadItem): string {
  const date = [item.createdAt, item.time != null ? `(t:${item.time})` : null]
    .filter(Boolean)
    .join(' ');
  const meta = [
    `id:${item.id}`,
    `type:${item.type}`,
    item.parent != null ? `parent:${item.parent}` : null,
    item.storyId == null
      ? null
      : item.storyTitle != null
        ? `story:"${escapeQuoted(item.storyTitle)}"#${item.storyId}`
        : `story:${item.storyId}`,
    item.poll != null ? `poll:${item.poll}` : null,
    item.parts?.length ? `parts:${item.parts.join(',')}` : null,
    item.score != null ? `${item.score} pts` : null,
    item.by ? `by ${escapeInline(item.by)}` : null,
    item.descendants != null ? `${item.descendants} comments` : null,
    `${item.childCount} replies`,
    date,
  ]
    .filter(Boolean)
    .join(' | ');
  const lines = [`## ${rootHeading(item)}\n${meta}`];
  if (item.url) lines.push(markdownLink('link', item.url));
  if (item.storyUrl) lines.push(markdownLink('story link', item.storyUrl));
  if (item.text) lines.push(quoteBody(item.text));
  if (item.options?.length) {
    lines.push(`\n**Options:**\n${item.options.map(renderOption).join('\n')}`);
  }
  return lines.join('\n');
}

/** Comments are separated by a blank line, which also ends each quoted body. */
const COMMENT_SEPARATOR = '\n\n';

/**
 * A comment's header line, then its quoted body. Both start at the margin at
 * every depth, since four leading spaces would make them indented code; the
 * header's `depth:` and `parent:` carry the nesting. A comment with no author on
 * record reads `unknown`: deleted comments never reach this list.
 */
function renderComment(c: ThreadComment): string {
  const meta = [
    `id:${c.id}`,
    `depth:${c.depth}`,
    `parent:${c.parentId}`,
    c.isOp ? 'isOp:true' : null,
    `${c.childCount} replies`,
    [c.createdAt, c.time != null ? `(t:${c.time})` : null].filter(Boolean).join(' '),
  ]
    .filter(Boolean)
    .join(' | ');
  const author = c.by ? escapeInline(c.by) : 'unknown';
  const header = `**${author}${c.isOp ? ' (OP)' : ''}** (${meta})`;
  return c.text ? `${header}\n${quoteBody(c.text)}` : header;
}

function renderThread(item: ThreadItem, comments: readonly ThreadComment[]): string {
  const parts = [renderRoot(item)];
  if (comments.length > 0) {
    parts.push(COMMENTS_DIVIDER, comments.map(renderComment).join(COMMENT_SEPARATOR));
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Traversal
// ---------------------------------------------------------------------------

/**
 * Why a walk stopped with comments still to read. `examined` is the per-call
 * item ceiling; `time` is the call's time budget.
 */
type WalkStop = 'count' | 'examined' | 'rate_limited' | 'time';

/** What a walk read, and why it stopped. */
interface WalkResult {
  /** Every comment accepted, in traversal order. */
  comments: ThreadComment[];
  /** Entries whose fetch failed this call, in traversal order. */
  failed: FrontierEntry[];
  /** A returned comment at the last allowed depth had replies the depth limit left unread. */
  liveDepthCut: boolean;
  /** Comments reached and left out of `comments`, by kind. Failed ones are never counted. */
  omitted: OmittedCounts;
  /**
   * Dead and deleted comments at the last allowed depth whose replies the depth
   * limit left unread, in traversal order. They are not in `comments`, so only
   * the notice can name them.
   */
  omittedDepthCut: number[];
  rateLimit: McpError | undefined;
  /** Entries not yet visited, in traversal order. */
  rest: FrontierEntry[];
  stop: WalkStop | undefined;
}

/**
 * Ranked BFS over the frontier: every comment at one depth before any at the
 * next, and HN's kids order within each parent. Fetches in chunks no larger
 * than the comments still wanted, so filtered and failed items never push a
 * later sibling out of the page — anything unvisited stays queued.
 *
 * Stops on `maxComments`, the item ceiling, a rate limit, or the call's time
 * budget. After a rate limit nothing more is fetched: every level below would
 * pay its own retry ladder against a throttled upstream. No batch is sent with
 * less than one request timeout left before `deadline`, so a fetch the deadline
 * cuts has always had a full attempt to answer; an entry held back stays
 * queued. A batch the deadline cut, the last one included, stops the walk on
 * `time`, so its failed entries ride a cursor.
 */
async function walkThread(
  hn: HnService,
  ctx: Context,
  args: {
    /** The call's deadline, a `Date.now()` instant. */
    deadline: number;
    depth: number;
    maxComments: number;
    /** The story's author, whose replies are marked `isOp`. */
    opAuthor: string | undefined;
    rateLimit: McpError | undefined;
    seed: readonly FrontierEntry[];
  },
): Promise<WalkResult> {
  const levels: FrontierEntry[][] = Array.from({ length: args.depth }, () => []);
  for (const entry of args.seed) levels[entry.level]?.push(entry);

  const comments: ThreadComment[] = [];
  const failed: FrontierEntry[] = [];
  let { rateLimit } = args;
  const omitted: OmittedCounts = { deleted: 0, dead: 0, missing: 0 };
  let liveDepthCut = false;
  const omittedDepthCut: number[] = [];
  let examined = 0;
  let timeCut = false;
  let stop: WalkStop | undefined;
  /** The level being read, and its next entry; every level above is read. */
  let atLevel = 0;
  let atHead = 0;

  /** Queue a visited comment's replies one level down; true when the depth limit cut them instead. */
  const enqueueKids = (c: HnItem, level: number): boolean => {
    if (!c.kids?.length) return false;
    const next = levels[level + 1];
    if (!next) return true;
    next.push(...c.kids.map((id) => ({ id, level: level + 1, parentId: c.id })));
    return false;
  };

  walk: for (const [level, queue] of levels.entries()) {
    atLevel = level;
    atHead = 0;
    while (atHead < queue.length) {
      if (rateLimit) stop = 'rate_limited';
      else if (comments.length >= args.maxComments) stop = 'count';
      else if (examined >= MAX_ITEMS_EXAMINED) stop = 'examined';
      else if (args.deadline - Date.now() < REQUEST_TIMEOUT_MS) stop = 'time';
      if (stop) break walk;

      const batch = queue.slice(
        atHead,
        atHead +
          Math.min(args.maxComments - comments.length, FETCH_CHUNK, MAX_ITEMS_EXAMINED - examined),
      );
      examined += batch.length;
      const slots = await hn.fetchItems(
        batch.map((entry) => entry.id),
        ctx,
        args.deadline,
      );

      let visited = 0;
      for (const [i, entry] of batch.entries()) {
        const slot = slots[i];
        if (!slot) break;
        if (slot.kind === 'item' && !slot.item.deleted && !slot.item.dead) {
          const c = slot.item;
          comments.push({
            id: c.id,
            by: c.by,
            ...(c.time != null && { time: c.time, createdAt: isoSeconds(c.time) }),
            text: c.text ? stripHtml(c.text) : undefined,
            depth: level,
            parentId: entry.parentId,
            childCount: c.kids?.length ?? 0,
            ...(c.by != null && c.by === args.opAuthor && { isOp: true as const }),
          });
          if (enqueueKids(c, level)) liveDepthCut = true;
        } else if (slot.kind === 'failed') {
          failed.push(entry);
          if (isRateLimited(slot.error)) rateLimit ??= slot.error;
          else if (isDeadlineCut(slot.error)) timeCut = true;
        } else if (slot.kind === 'item') {
          /** Omitted, but its live replies are still owed at their true depth. */
          if (slot.item.deleted) omitted.deleted++;
          else omitted.dead++;
          if (enqueueKids(slot.item, level)) omittedDepthCut.push(slot.item.id);
        } else {
          omitted.missing++;
        }
        visited++;
      }
      atHead += visited;
    }
  }

  /** A rate limit or a time cut on the last batch still leaves its failed entries to resume. */
  if (!stop && rateLimit && failed.length > 0) stop = 'rate_limited';
  else if (!stop && timeCut) stop = 'time';

  const rest = levels.flatMap((queue, level) =>
    level < atLevel ? [] : queue.slice(level === atLevel ? atHead : 0),
  );
  return {
    comments,
    failed,
    liveDepthCut,
    omitted,
    omittedDepthCut,
    rateLimit,
    rest,
    stop,
  };
}

// ---------------------------------------------------------------------------
// Story lookup — a comment root names only its parent
// ---------------------------------------------------------------------------

/** A story's title and link as `item` carries them; never in the cursor. */
type StoryTitleAndUrl = Pick<ThreadItem, 'storyTitle' | 'storyUrl'>;

/**
 * How a comment root's story lookup ended. A `rateLimit` is the 429 that ended
 * it; the traversal then fetches nothing more.
 *
 * - `loaded` — the story's item was fetched, whatever HN still sets on it.
 * - `absent` — a cursor names the story, and HN answered `null` for it.
 * - `failed` — a cursor names the story, and its fetch failed.
 * - `unreached` — no story was found. `gap` says why, worded for the notice, and
 *   `transient` marks a failure a later call may get past.
 */
type StoryLookup = {
  /** Parent links followed, one request each. */
  hops: number;
} & (
  | { kind: 'loaded'; story: CursorStory; titleAndUrl: StoryTitleAndUrl }
  | { kind: 'absent'; story: CursorStory }
  | { kind: 'failed'; story: CursorStory; rateLimit?: McpError }
  | { kind: 'unreached'; gap: string; rateLimit?: McpError; transient?: true }
);

/** A story item's title and link, decoded and keyed only when HN sets them. */
function storyTitleAndUrl(story: HnItem): StoryTitleAndUrl {
  const storyUrl = normalizeUrl(story.url);
  return {
    ...(story.title && { storyTitle: decodeHtmlEntities(story.title) }),
    ...(storyUrl && { storyUrl }),
  };
}

/**
 * Find the story or poll a comment root belongs to by following `parent` links
 * up from it, one request per link, all bounded by one `deadline`. A failed,
 * missing, or parentless ancestor, the hop ceiling, or the deadline ends the
 * lookup with a `gap` instead of failing the call; a cancellation propagates.
 */
async function findStory(
  hn: HnService,
  ctx: Context,
  root: HnItem,
  deadline: number,
): Promise<StoryLookup> {
  const outOfTime = 'the lookup ran out of time';
  let next = root.parent;
  let below = 'it';
  let hops = 0;
  while (next != null) {
    if (hops === MAX_STORY_HOPS) {
      return {
        kind: 'unreached',
        hops,
        gap: `it sits more than ${MAX_STORY_HOPS} levels below its story`,
      };
    }
    if (Date.now() >= deadline) return { kind: 'unreached', hops, gap: outOfTime, transient: true };
    hops++;
    const [slot] = await hn.fetchItems([next], ctx, deadline);
    if (slot?.kind === 'failed') {
      if (isRateLimited(slot.error)) {
        return {
          kind: 'unreached',
          hops,
          gap: 'the HN API is rate-limiting this server',
          rateLimit: slot.error,
          transient: true,
        };
      }
      const gap = Date.now() >= deadline ? outOfTime : `ancestor ${next} failed to load`;
      return { kind: 'unreached', hops, gap, transient: true };
    }
    if (slot?.kind !== 'item') {
      return { kind: 'unreached', hops, gap: `ancestor ${next} does not exist` };
    }
    if (slot.item.type !== 'comment') {
      return {
        kind: 'loaded',
        hops,
        story: { id: slot.item.id, by: slot.item.by },
        titleAndUrl: storyTitleAndUrl(slot.item),
      };
    }
    below = `ancestor ${slot.item.id}`;
    next = slot.item.parent;
  }
  return { kind: 'unreached', hops, gap: `HN lists no parent for ${below}` };
}

/**
 * Fetch the title and link of the story a cursor names, the one request a
 * continuation page spends on it, bounded by the lookup's `deadline`. The
 * story's ID and author stay the cursor's, so a refetch never re-keys OP marks.
 * A missing story or a failed fetch leaves the title and link out, which the
 * notice reports; a 429 ends the page as one during the lookup does; a
 * cancellation propagates.
 */
async function reloadStory(
  hn: HnService,
  ctx: Context,
  story: CursorStory,
  deadline: number,
): Promise<StoryLookup> {
  const [slot] = await hn.fetchItems([story.id], ctx, deadline);
  if (slot?.kind === 'item') {
    return { kind: 'loaded', hops: 0, story, titleAndUrl: storyTitleAndUrl(slot.item) };
  }
  if (slot?.kind !== 'failed') return { kind: 'absent', hops: 0, story };
  return {
    kind: 'failed',
    hops: 0,
    story,
    ...(isRateLimited(slot.error) && { rateLimit: slot.error }),
  };
}

/**
 * The notice sentences a story lookup calls for, in order; none for a story that
 * loaded with an author. `stop` is why the walk ended: any stop issues a cursor,
 * and continuing with it looks the story up again. After a `rate_limited` stop
 * that is the only retry offered, since the stop's own sentence names the wait.
 */
function storySentences(lookup: StoryLookup, stop: WalkStop | undefined): string[] {
  if (lookup.kind === 'unreached') {
    const retry = !lookup.transient
      ? ''
      : stop
        ? ' Continuing with nextCursor retries the lookup.'
        : lookup.rateLimit
          ? ` Wait ${waitFor(lookup.rateLimit)}, then call again.`
          : ' Call again to retry.';
    return [
      `Could not find the story this comment belongs to: ${lookup.gap}. storyId is absent and replies by the story's author are not marked isOp.${retry}`,
    ];
  }

  const { id, by } = lookup.story;
  const noAuthor = by
    ? []
    : [
        `The story this comment belongs to (id ${id}) has no author on record, so no reply is marked isOp.`,
      ];
  switch (lookup.kind) {
    case 'loaded':
      return noAuthor;
    case 'absent':
      return [
        ...noAuthor,
        `HN has no record of story ${id}, so storyTitle and storyUrl are absent.`,
      ];
    case 'failed': {
      const retry =
        stop === 'rate_limited'
          ? ''
          : `; call hn_get_thread with itemId: ${id}, depth: 0 to fetch them`;
      return [...noAuthor, `The title and link of story ${id} could not be loaded${retry}.`];
    }
  }
}

function projectOption(option: HnItem): ThreadOption {
  return {
    id: option.id,
    ...(option.text != null && { text: stripHtml(option.text) }),
    ...(option.score != null && { score: option.score }),
    ...(option.deleted && { deleted: true as const }),
    ...(option.dead && { dead: true as const }),
  };
}

const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);

// ---------------------------------------------------------------------------
// Tool
// ---------------------------------------------------------------------------

export const getThread = tool('hn_get_thread', {
  description:
    'Get an item and its comment tree as a threaded discussion, with child comments resolved recursively. Use depth 0 for an item-only lookup. A long thread comes back in pages: pass the returned nextCursor as cursor to continue. To find comments matching a keyword within a discussion, use hn_search_content with storyId, tags "comment", and query — pass item.id for a story or poll, or item.storyId when resolved for a comment root — where totalHits is exact only when totalHitsExact is true. The search index can lag HN, so hn_get_thread remains the source for current replies.',
  annotations: { readOnlyHint: true },
  errors: [
    {
      reason: 'item_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'HN reports no item exists for the given itemId.',
      recovery: 'Verify the itemId via hn_search_content or a feed listing from hn_get_stories.',
      severity: 'notice',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The cursor is not one this tool issued, was altered, or was issued for a different itemId than the one passed with it.',
      recovery:
        'Pass nextCursor unchanged, with the same itemId it was returned for, or omit cursor to start this item from the top.',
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
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      when: `The HN API was too slow to return the item: its retries ran past this call's ${CALL_BUDGET_MS / 1000}-second time budget.`,
      recovery:
        "Retry the same call after a short delay; the HN API answered too slowly to finish within this call's time budget.",
      retryable: true,
      thrownBy: 'service',
    },
  ],
  inputAliases: { id: 'itemId' },
  input: z.object({
    itemId: z
      .number()
      .int()
      .describe('ID of the story, comment, job, poll, or poll option to fetch the thread for.'),
    depth: sizeInput({
      cap: DEPTH_CAP,
      min: 0,
      default: 3,
      describe: (clamping) =>
        `How many levels of replies to resolve, at most ${DEPTH_CAP} per call. 0 = just the item, no comments. 1 = direct replies only.${clamping ? ` A larger value is served at ${DEPTH_CAP}.` : ''} Replies below the depth served are never fetched — to read them, raise depth up to ${DEPTH_CAP}, or call again with a comment from the deepest level returned, or one notice names, as itemId to drill into its subtree. Ignored when cursor is set: the depth the cursor was issued with applies.`,
    }),
    maxComments: sizeInput({
      cap: MAX_COMMENTS_CAP,
      min: 1,
      default: 25,
      describe: (clamping) =>
        `Maximum comments in one response, across all depth levels, at most ${MAX_COMMENTS_CAP} per call.${clamping ? ` A larger value is served at ${MAX_COMMENTS_CAP}, and nextCursor continues from there.` : ''} Highest-ranked top-level comments resolve first; replies fill in only after the level above is exhausted. When this limit stops the traversal, nextCursor continues it.`,
    }),
    cursor: z
      .string()
      .optional()
      .describe(
        'nextCursor from a previous call, passed with the same itemId, to continue the traversal at the next unseen comment without repeating or skipping any. Omit to start from the top.',
      ),
  }),
  output: z.object({
    item: ItemSchema,
    comments: z
      .array(CommentSchema)
      .describe(
        'Flat comment list ordered breadth-first by rank: highest-ranked top-level comments first, then their replies. Use depth/parentId to reconstruct nesting. With cursor, the page continues the same order.',
      ),
  }),

  enrichment: {
    totalLoaded: z
      .number()
      .describe('Number of comments in this response (this page, when paging with cursor).'),
    totalAvailable: z
      .number()
      .optional()
      .describe(
        "HN's count of live comments in the thread (descendants); dead and deleted comments are not counted. Absent for comment and job roots.",
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when comments remain unread: reachable through nextCursor (truncationReason count, rate_limited, or time), or below the depth limit (depth). Absent on a terminal page — including a thread that loads in full at exactly maxComments.',
      ),
    truncationReason: z
      .enum(['count', 'depth', 'rate_limited', 'time'])
      .optional()
      .describe(
        `Why the traversal stopped short: count = maxComments (or the 1,000-item ceiling per call) was reached; rate_limited = the HN API throttled the fetches; time = the call's ${CALL_BUDGET_MS / 1000}-second time budget ran short because the HN API answered slowly or not at all; depth = replies lie below the depth limit, which nextCursor does not reach — raise depth or pass a comment id as itemId. When a cursor reason and a depth cut both apply, the cursor reason is reported.`,
      ),
    nextCursor: z
      .string()
      .optional()
      .describe(
        'Pass as cursor, with the same itemId, to continue from the next unseen comment. Present when truncationReason is count, rate_limited, or time; absent on the last page.',
      ),
    shown: z.number().optional().describe('Number of comments returned.'),
    cap: z
      .number()
      .optional()
      .describe(
        `The maxComments value served: as passed, or ${MAX_COMMENTS_CAP} when maxComments was above that cap.`,
      ),
    failedIds: z
      .array(z.number())
      .optional()
      .describe(
        `Comment and poll-option IDs whose fetch failed after retries or ran past the call's ${CALL_BUDGET_MS / 1000}-second time budget, so neither they nor their replies are in this response. They are not deleted or missing and may load on a later call. Failed comments ride in nextCursor and are retried when you continue; without one, call again, or pass an ID as itemId to fetch that comment and its replies. Absent when everything the traversal reached loaded.`,
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Traversal context: for a comment root, why its story was not found, why its title and link did not load, or that it has no author; counts of the deleted, dead, and missing comments dropped and of the poll options missing (missing = HN has no record of the ID); the IDs that failed to load and how to retry them, with how long to wait first when the HN API rate-limited any; then what stopped the traversal and how to continue — nextCursor for a count, rate-limit, or time-budget stop, or a larger depth or a comment id as itemId for a depth cut; and whether maxComments or depth was served at its per-call cap. Dead or deleted comments whose replies the depth limit cut are named by id, to pass as itemId, on the page that reaches them, since comments omits them. Absent when there is none of this to report.',
      ),
  },
  enrichmentTrailer: {
    failedIds: { render: (ids?: number[]) => `**Failed to load:** ${(ids ?? []).join(', ')}` },
  },

  async handler(input, ctx) {
    const startedAt = Date.now();
    /** Bounds every request below — root, story lookup, poll options, every batch. */
    const deadline = startedAt + CALL_BUDGET_MS;
    const resume = input.cursor ? decodeThreadCursor(input.cursor, DEPTH_CAP) : undefined;
    if (input.cursor && !resume) {
      throw ctx.fail(
        'invalid_cursor',
        'cursor is not one hn_get_thread issued, or it was altered.',
        { itemId: input.itemId },
      );
    }
    if (resume && resume.itemId !== input.itemId) {
      throw ctx.fail(
        'invalid_cursor',
        `This cursor continues item ${resume.itemId}, not item ${input.itemId}.`,
        { itemId: input.itemId },
      );
    }

    const hn = getHnService();
    const root = await hn.fetchItem(input.itemId, ctx, deadline);
    if (!root) {
      throw ctx.fail('item_not_found', `Item ${input.itemId} not found`, { itemId: input.itemId });
    }

    /**
     * OP on a comment root means the author of the story above it. A cursor
     * carries the story an earlier page found, and that story alone is fetched
     * again for its title and link; one issued before it was found looks again.
     */
    const lookupDeadline = startedAt + STORY_LOOKUP_DEADLINE_MS;
    const lookup: StoryLookup | undefined =
      root.type !== 'comment'
        ? undefined
        : resume?.story
          ? await reloadStory(hn, ctx, resume.story, lookupDeadline)
          : await findStory(hn, ctx, root, lookupDeadline);
    const story = lookup?.kind === 'unreached' ? undefined : lookup?.story;
    const lookupRateLimit = lookup && 'rateLimit' in lookup ? lookup.rateLimit : undefined;

    const optionSlots = root.parts?.length ? await hn.fetchItems(root.parts, ctx, deadline) : [];
    const options: ThreadOption[] = [];
    const failedOptionIds: number[] = [];
    let missingOptions = 0;
    let optionRateLimit: McpError | undefined;
    for (const slot of optionSlots) {
      if (slot.kind === 'item') {
        options.push(projectOption(slot.item));
      } else if (slot.kind === 'failed') {
        failedOptionIds.push(slot.id);
        if (isRateLimited(slot.error)) optionRateLimit ??= slot.error;
      } else {
        missingOptions++;
      }
    }

    /**
     * Relationship and state keys are written only when HN sets them, and
     * `totalAvailable` below only when HN reports `descendants`: a key carried
     * with an `undefined` value renders as a literal "undefined" in content[].
     */
    const item: ThreadItem = {
      id: root.id,
      type: root.type,
      by: root.by,
      ...(root.time != null && { time: root.time, createdAt: isoSeconds(root.time) }),
      title: root.title ? decodeHtmlEntities(root.title) : undefined,
      url: normalizeUrl(root.url),
      text: root.text ? stripHtml(root.text) : undefined,
      score: root.score,
      descendants: root.descendants,
      childCount: root.kids?.length ?? 0,
      ...(root.parent != null && { parent: root.parent }),
      ...(story && { storyId: story.id }),
      ...(lookup?.kind === 'loaded' && lookup.titleAndUrl),
      ...(root.poll != null && { poll: root.poll }),
      ...(root.parts && root.parts.length > 0 && { parts: root.parts }),
      ...(root.deleted && { deleted: true as const }),
      ...(root.dead && { dead: true as const }),
      ...(options.length > 0 && { options }),
    };

    /** Neither size is clamped when the call ignores it: a cursor brings its own depth, and depth 0 reads no comment for maxComments to limit. */
    const depthSize: ServedSize = resume
      ? { served: resume.depth }
      : clampSize(ctx, {
          tool: 'hn_get_thread',
          param: 'depth',
          requested: input.depth,
          cap: DEPTH_CAP,
        });
    const depth = depthSize.served;
    const maxCommentsSize: ServedSize =
      depth === 0
        ? { served: input.maxComments }
        : clampSize(ctx, {
            tool: 'hn_get_thread',
            param: 'maxComments',
            requested: input.maxComments,
            cap: MAX_COMMENTS_CAP,
          });
    const maxComments = maxCommentsSize.served;
    const seed =
      resume?.frontier ??
      (depth > 0 ? (root.kids ?? []).map((id) => ({ id, level: 0, parentId: root.id })) : []);
    const traversal = await walkThread(hn, ctx, {
      deadline,
      depth,
      maxComments,
      opAuthor: lookup ? story?.by : root.by,
      rateLimit: optionRateLimit ?? lookupRateLimit,
      seed,
    });
    const { comments, stop } = traversal;
    const totalAvailable = root.descendants;
    const totalLoaded = comments.length;
    /** Comments returned across every page so far, this one included. */
    const loadedSoFar = (resume?.offset ?? 0) + totalLoaded;
    const failedCommentIds = traversal.failed.map((entry) => entry.id);
    const failedIds = [...failedCommentIds, ...failedOptionIds];

    const omittedCut = traversal.omittedDepthCut;
    /** Depth 0 walks nothing, so the root's own replies are what its limit leaves unread. */
    const depthCut =
      (depth === 0 && item.childCount > 0) ||
      traversal.liveDepthCut ||
      omittedCut.length > 0 ||
      resume?.depthCut === true;
    /** Failed comments lead the cursor, so continuing retries them rather than skipping them. */
    const nextCursor =
      stop &&
      encodeThreadCursor({
        offset: loadedSoFar,
        itemId: input.itemId,
        depth,
        frontier: [...traversal.failed, ...traversal.rest],
        depthCut,
        ...(story && { story }),
      });

    const noticeParts: string[] = lookup ? storySentences(lookup, stop) : [];
    const { deleted, dead, missing } = traversal.omitted;
    if (deleted > 0 || dead > 0 || missing > 0) {
      noticeParts.push(
        `${deleted} deleted, ${dead} dead${missing > 0 ? `, ${missing} missing` : ''} — omitted from this view.`,
      );
    }
    const omittedOptions = omittedSentence(
      { deleted: 0, dead: 0, missing: missingOptions },
      optionSlots.length,
      'option',
      'in this poll',
    );
    if (omittedOptions) noticeParts.push(omittedOptions);
    if (failedCommentIds.length > 0) {
      const n = failedCommentIds.length;
      const retry = nextCursor
        ? `nextCursor carries ${plural(n, 'it', 'them')}, so continuing retries ${plural(n, 'it', 'them')}; or pass an id as itemId to fetch that comment and its replies.`
        : 'Call again to retry, or pass an id as itemId to fetch that comment and its replies.';
      noticeParts.push(
        `Could not fetch ${n} ${plural(n, 'comment')} (${plural(n, 'id')} ${failedCommentIds.join(', ')}); ${plural(n, 'its', 'their')} replies were not reached either. ${retry}`,
      );
    }
    if (failedOptionIds.length > 0) {
      const n = failedOptionIds.length;
      /** Every page fetches the options, so after a rate limit the cursor retries them and the stop sentence names the wait. */
      const retry =
        stop === 'rate_limited'
          ? ` Continuing with nextCursor retries ${plural(n, 'it', 'them')}.`
          : `${rateLimitSentence(optionSlots)} Call again to retry.`;
      noticeParts.push(
        `Could not fetch ${n} poll ${plural(n, 'option')} (${plural(n, 'id')} ${failedOptionIds.join(', ')}).${retry}`,
      );
    }

    const loaded =
      totalAvailable != null ? ` with ${loadedSoFar}/${totalAvailable} comments loaded` : '';
    const resumeHint = 'Pass nextCursor as cursor, with the same itemId, to continue.';
    /** A cursor brings its own depth, so on a page it continued a larger one works only without it. */
    const largerDepth = `depth (max ${DEPTH_CAP})${resume ? ' without cursor' : ''}`;
    /** Below the depth cap a larger depth reaches every omitted subtree, so a few names do. */
    const named = depth < DEPTH_CAP ? omittedCut.slice(0, OMITTED_IDS_NAMED) : omittedCut;
    const unnamed = omittedCut.length - named.length;
    const omittedIds = `${plural(omittedCut.length, 'id')} ${named.join(', ')}${unnamed > 0 ? `, and ${unnamed} more` : ''}`;
    switch (stop) {
      case 'count':
        noticeParts.push(
          `Stopped at maxComments ${maxComments}${loaded}.`,
          ...(maxCommentsSize.sentence ? [maxCommentsSize.sentence] : []),
          resumeHint,
        );
        break;
      case 'examined':
        noticeParts.push(
          `Stopped after examining ${MAX_ITEMS_EXAMINED.toLocaleString('en-US')} items in one call${loaded}. ${resumeHint}`,
        );
        break;
      case 'rate_limited':
        noticeParts.push(
          `Stopped early: the HN API is rate-limiting this server${loaded}. Wait ${waitFor(traversal.rateLimit)}, then pass nextCursor as cursor, with the same itemId, to resume; comments that failed to load are retried first.`,
        );
        break;
      case 'time':
        noticeParts.push(
          `Stopped early to stay within this call's ${CALL_BUDGET_MS / 1000}-second time budget${loaded}. ${resumeHint}`,
        );
        break;
      case undefined:
        if (depthCut && depth === 0) {
          /** No comment was returned to drill into, so a larger depth is the only way in. */
          noticeParts.push(
            `The depth limit (${depth}) left replies unread${loaded}. Raise ${largerDepth} to read them.`,
          );
        } else if (depthCut) {
          const raise = depth < DEPTH_CAP ? `Raise ${largerDepth}, or pass` : 'Pass';
          /** With a cursor its depth applies; the cap is named only when it is what was served. */
          const overCap = input.depth > DEPTH_CAP && depth === DEPTH_CAP;
          /**
           * Name only drill-in targets this page can vouch for. A cut carried from
           * an earlier page may have fallen below a comment shown there or one
           * named there as omitted, and this page cannot tell which.
           */
          const targets = [
            traversal.liveDepthCut
              ? `a depth-${depth - 1} comment that shows replies`
              : resume?.depthCut
                ? `a depth-${depth - 1} comment with replies on an earlier page (shown there, or named as omitted)`
                : undefined,
            omittedCut.length === 1
              ? `omitted comment ${omittedCut[0]}`
              : omittedCut.length > 1
                ? `an omitted comment with replies (${omittedIds})`
                : undefined,
          ].filter((target) => target != null);
          noticeParts.push(
            `The depth limit (${depth}) left replies unread${loaded}.`,
            ...(overCap ? [servedAtCap('depth', input.depth, DEPTH_CAP)] : []),
            `${raise} the id of ${targets.join(', or of ')}${targets.length > 1 ? ',' : ''} as itemId to read its subtree.`,
          );
        }
        break;
    }
    /** A page nextCursor continues reports the depth cut later, by flag alone, so it names them now. */
    if (stop && omittedCut.length > 0) {
      const n = omittedCut.length;
      const raiseAll = unnamed > 0 ? `, or raise ${largerDepth} to read them all` : '';
      noticeParts.push(
        `${n} omitted ${plural(n, 'comment')} (${omittedIds}) ${plural(n, 'has', 'have')} replies below the depth limit, which nextCursor does not reach; pass ${plural(n, 'its id', 'an id')} as itemId to read ${plural(n, 'its', "that comment's")} subtree${raiseAll}.`,
      );
    }
    /** A size served at its cap is named once: beside the stop or cut it caused, above, or else here. */
    if (depthSize.sentence && (stop || !depthCut)) noticeParts.push(depthSize.sentence);
    if (maxCommentsSize.sentence && stop !== 'count') noticeParts.push(maxCommentsSize.sentence);

    ctx.log.info('Resolved thread', {
      itemId: input.itemId,
      comments: totalLoaded,
      failed: failedIds.length,
      stop,
      ...(lookup && { storyId: story?.id, storyHops: lookup.hops }),
    });

    const capped = stop === 'count' || stop === 'examined';
    ctx.enrich({
      totalLoaded,
      ...(totalAvailable != null && { totalAvailable }),
      ...(failedIds.length > 0 && { failedIds }),
      ...((stop || depthCut) && { truncated: true }),
      ...(capped && { shown: totalLoaded, cap: maxComments }),
    });
    const notice = noticeParts.join(' ');
    if (notice) ctx.enrich.notice(notice);
    if (stop || depthCut) {
      ctx.enrich({
        truncationReason: stop === 'examined' ? 'count' : (stop ?? 'depth'),
        ...(nextCursor && { nextCursor }),
      });
    }

    return { item, comments };
  },

  format: (result) => [{ type: 'text', text: renderThread(result.item, result.comments) }],
});
