/**
 * @fileoverview Search Hacker News via Algolia with filtering and pagination.
 * @module mcp-server/tools/definitions/search-content.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { ATTR_MCP_TOOL_NAME, createCounter, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { excerptViewEnabled } from '@/config/server-config.js';
import {
  codeSpan,
  escapeHighlight,
  escapeInline,
  escapeQuoted,
  quoteBody,
} from '@/mcp-server/tools/markdown-escape.js';
import { extractExcerpt } from '@/mcp-server/tools/search-excerpt.js';
import {
  type BooleanOperator,
  type DroppedHyphen,
  excludedTerms,
  prepareQuery,
  QUERY_MAX_BYTES,
} from '@/mcp-server/tools/search-query.js';
import { clampSize, sizeInput } from '@/mcp-server/tools/size-input.js';
import { searchAuthorInput } from '@/mcp-server/tools/username-input.js';
import {
  dateBoundToEpochMs,
  dateRangeToEpochSeconds,
  decodeHtmlEntities,
  extractDomain,
  getHnService,
  isoSeconds,
  normalizeUrl,
  stripHtml,
  stripHtmlPreservingEm,
} from '@/services/hn/hn-service.js';
import type { AlgoliaHighlightValue, AlgoliaHit } from '@/services/hn/types.js';

/** `count` when the caller omits it. */
const COUNT_DEFAULT = 10;

/** Algolia serves at most this many hits per search, however many match. */
const HIT_CEILING = 1000;

/** Most hits one call serves: every hit Algolia does. */
const COUNT_CAP = HIT_CEILING;

/** All projection views when `HN_EXCERPT_VIEW` is enabled. */
const ALL_VIEWS = ['full', 'compact', 'excerpt'] as const;

/** Original projection views advertised and accepted when `HN_EXCERPT_VIEW=false`. */
const ORIGINAL_VIEWS = ['full', 'compact'] as const;

type SearchView = (typeof ALL_VIEWS)[number];

const excerptViews = createCounter(
  'hn.search.excerpt_view',
  'hn_search_content calls requesting the excerpt view',
  '{calls}',
);

const VIEW_DESCRIPTION_ALL =
  'How much of each hit to return. "full" includes every field. "compact" omits the two body-text fields — `text` and `highlights.text` — which together can repeat a long comment twice per hit; everything else (id, type, title, url, domain, author, points, numComments, childCount, createdAt, indexUpdatedAt, storyTitle, storyId, parentId, storyUrl, title highlight, matchedWords) is unchanged. "excerpt" keeps those same compact fields and adds `excerpt`: up to 25 whole words extracted locally from the body around the first aligned body match (or from the start when unhighlighted), omitted when the hit has no body. Use "compact" or "excerpt" to scan many results, then pass a hit id to hn_get_thread to read the full body.';

const VIEW_DESCRIPTION_ORIGINAL =
  'How much of each hit to return. "full" includes every field. "compact" omits the two body-text fields — `text` and `highlights.text` — which together can repeat a long comment twice per hit; everything else (id, type, title, url, domain, author, points, numComments, childCount, createdAt, indexUpdatedAt, storyTitle, storyId, parentId, storyUrl, title highlight, matchedWords) is unchanged. Use "compact" to scan many results, then pass a hit id to hn_get_thread to read the body you skipped.';

/**
 * Dynamic `view` input schema: reads `excerptViewEnabled()` on every parse and
 * JSON Schema conversion so `HN_EXCERPT_VIEW=false` hides `"excerpt"` from the
 * advertised enum, description, and invalid-option errors alike.
 */
const viewInput = z
  .string()
  .check(({ issues, value }) => {
    const allowed: readonly string[] = excerptViewEnabled() ? ALL_VIEWS : ORIGINAL_VIEWS;
    if (allowed.includes(value)) return;
    issues.push({
      code: 'invalid_value',
      values: [...allowed],
      input: value,
      message: `Invalid option: expected one of ${allowed.map((v) => JSON.stringify(v)).join('|')}`,
    });
  })
  .default('full')
  .meta({
    get enum() {
      return excerptViewEnabled() ? [...ALL_VIEWS] : [...ORIGINAL_VIEWS];
    },
    get description() {
      return excerptViewEnabled() ? VIEW_DESCRIPTION_ALL : VIEW_DESCRIPTION_ORIGINAL;
    },
  });

/** The content types `tags` accepts. */
const SEARCH_TAGS = [
  'story',
  'comment',
  'poll',
  'job',
  'ask_hn',
  'show_hn',
  'launch_hn',
  'front_page',
] as const;

/** The filters that let a search run without a query, as the descriptions and errors name them. */
const FILTER_LIST = 'tags, author, storyId, parentId, minPoints, minComments, or a dateRange bound';

/** The searchable field groups `searchIn` accepts. */
const SEARCH_IN_FIELDS = ['title', 'url', 'text'] as const;

type SearchInField = (typeof SEARCH_IN_FIELDS)[number];

/** Algolia `restrictSearchableAttributes` values for each `searchIn` field. */
const SEARCH_IN_ATTRIBUTES: Record<SearchInField, readonly string[]> = {
  title: ['title'],
  url: ['url'],
  text: ['story_text', 'comment_text'],
};

/** The item types a hit's `_tags` can name. `ask_hn`, `show_hn`, `launch_hn`, and `front_page` are further tags on a story. */
const HIT_TYPES = ['story', 'comment', 'poll', 'pollopt', 'job'] as const;

type HitType = (typeof HIT_TYPES)[number];

/**
 * The first `_tags` entry that names an item type, or undefined when none does.
 * The first match, not the first entry, so a reordered tag list cannot mistype
 * a hit. A poll option's `story_<id>` tag, where present, names the option
 * itself, so no parent is read from it.
 */
function hitType(tags: readonly string[] | undefined): HitType | undefined {
  return tags?.find((tag): tag is HitType => (HIT_TYPES as readonly string[]).includes(tag));
}

/**
 * ISO 8601 calendar forms accepted for a date bound: `YYYY`, `YYYY-MM`,
 * `YYYY-MM-DD`, or `YYYY-MM-DDThh:mm[:ss[.sss]]` with an optional `Z` or
 * `±hh:mm` offset. Advertised as the bound's `pattern`; the captures feed the
 * calendar-range check the pattern cannot express.
 */
const DATE_BOUND_PATTERN =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))?)?)?)?$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * True when a pattern-matching bound names a real calendar instant — rejecting
 * `2024-02-30` or `T24:00`, which `Date.parse` would silently roll over. A value
 * the pattern rejects passes here, so it is reported once, as a format error.
 */
function isCalendarValid(value: string): boolean {
  const m = DATE_BOUND_PATTERN.exec(value);
  if (!m) return true;
  /** Omitted month and day read as 1; omitted time and offset fields as 0. */
  const field = (i: number, omitted: number) => Number(m[i] ?? omitted);
  const [year, month, day] = [field(1, 0), field(2, 1), field(3, 1)];
  const [hour, minute, second] = [field(4, 0), field(5, 0), field(6, 0)];
  const [offsetHour, offsetMinute] = [field(7, 0), field(8, 0)];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1];
  return (
    days !== undefined &&
    day >= 1 &&
    day <= days &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59 &&
    offsetHour <= 23 &&
    offsetMinute <= 59
  );
}

const dateBound = () =>
  z
    .string()
    .regex(
      DATE_BOUND_PATTERN,
      'must be an ISO 8601 date or date-time — YYYY, YYYY-MM, YYYY-MM-DD, or YYYY-MM-DDThh:mm[:ss[.sss]] with an optional Z or ±hh:mm offset.',
    )
    .refine(
      isCalendarValid,
      'is not a real calendar date or time — check the month, day, hour, minute, second, and offset ranges.',
    )
    .optional();

/** The search as run: the filters set, then sort, count, and view with their defaults. */
const searchCriteria = z
  .object({
    searchIn: z
      .array(z.enum(SEARCH_IN_FIELDS))
      .optional()
      .describe('Fields the query was restricted to, deduplicated in order.'),
    tags: z.enum(SEARCH_TAGS).optional().describe('Content-type filter.'),
    author: z
      .string()
      .optional()
      .describe('Author filter — the username as searched: trimmed, with one leading @ dropped.'),
    storyId: z.number().optional().describe('Discussion filter: a story or poll root id.'),
    parentId: z
      .number()
      .optional()
      .describe('Direct-reply filter: the story, poll, or comment id whose direct replies match.'),
    minPoints: z.number().optional().describe('Minimum score.'),
    minComments: z.number().optional().describe('Minimum comment count.'),
    dateRange: z
      .object({
        start: z
          .string()
          .optional()
          .describe(
            'Items match only when created strictly after this instant: the start bound in ISO 8601 UTC, rounded down to the whole second.',
          ),
        end: z
          .string()
          .optional()
          .describe(
            'Items match only when created strictly before this instant: the end bound in ISO 8601 UTC, rounded up to the whole second.',
          ),
      })
      .optional()
      .describe('Creation-time window as applied, with only the bounds that were set.'),
    sort: z.enum(['relevance', 'date']).describe('Sort order used.'),
    count: z.number().describe('Hits per page sent.'),
    view: z.enum(ALL_VIEWS).meta({
      get enum() {
        return excerptViewEnabled() ? [...ALL_VIEWS] : [...ORIGINAL_VIEWS];
      },
      get description() {
        return 'Projection applied to each hit.';
      },
    }),
  })
  .describe(
    'The criteria this search ran with: each filter that was set, as sent — searchIn deduplicated in order, author as searched (trimmed, one leading @ dropped), dateRange bounds as the exclusive UTC instants applied — then sort, count, and view, defaults included. Unset filters are absent. The searched query is in query.',
  );

type SearchCriteria = z.infer<typeof searchCriteria>;

/** One trailer line for the criteria; `author`, the one free-text value, is escaped inside its quotes. */
function renderCriteria(c: SearchCriteria): string {
  const bounds = c.dateRange && [
    c.dateRange.start != null ? `after ${c.dateRange.start}` : null,
    c.dateRange.end != null ? `before ${c.dateRange.end}` : null,
  ];
  const parts = [
    c.searchIn != null ? `searchIn: ${c.searchIn.join(', ')}` : null,
    c.tags != null ? `tags: ${c.tags}` : null,
    c.author != null ? `author: "${escapeQuoted(c.author)}"` : null,
    c.storyId != null ? `storyId: ${c.storyId}` : null,
    c.parentId != null ? `parentId: ${c.parentId}` : null,
    c.minPoints != null ? `minPoints: ${c.minPoints}` : null,
    c.minComments != null ? `minComments: ${c.minComments}` : null,
    bounds ? `dateRange: ${bounds.filter(Boolean).join(', ')}` : null,
    `sort: ${c.sort}`,
    `count: ${c.count}`,
    `view: ${c.view}`,
  ];
  return `**criteria:** ${parts.filter(Boolean).join(' | ')}`;
}

/** The filters a caller set, in the order notices name them. `sort`, `count`, `page`, and `view` are not filters. */
function appliedFilters(
  input: Pick<
    SearchNoticeFacts,
    | 'searchIn'
    | 'tags'
    | 'author'
    | 'storyId'
    | 'parentId'
    | 'minPoints'
    | 'minComments'
    | 'dateRange'
  >,
): string[] {
  const filters: string[] = [];
  if (input.searchIn?.length) filters.push('searchIn');
  if (input.tags) filters.push('tags');
  if (input.author) filters.push('author');
  if (input.storyId != null) filters.push('storyId');
  if (input.parentId != null) filters.push('parentId');
  if (input.minPoints != null) filters.push('minPoints');
  if (input.minComments != null) filters.push('minComments');
  if (input.dateRange?.start || input.dateRange?.end) filters.push('dateRange');
  return filters;
}

/** What the search notice is composed from: the inputs as searched, and the page Algolia returned. */
export interface SearchNoticeFacts {
  author?: string | undefined;
  /** Standalone uppercase Boolean operators found in the query outside quotes and `urlAlone`, deduplicated in query order. */
  booleanOperators?: readonly BooleanOperator[] | undefined;
  /** Unquoted positive `&`/`/` alphanumeric compounds with at least one single-character side, deduplicated in query order. */
  compounds?: readonly string[] | undefined;
  /** The count the search ran at, which is the cap when the caller asked for more. */
  count: number;
  /** The sentence for a count above its per-call cap. */
  countOverCap?: string | undefined;
  dateRange?: { start?: string | undefined; end?: string | undefined } | undefined;
  /** Hyphens dropped from the caller's query before searching, in query order. */
  droppedHyphens?: readonly DroppedHyphen[] | undefined;
  /** The URL prefix dropped from the caller's query before searching. */
  droppedPrefix?: string | undefined;
  /** Words and phrases Algolia excluded, as its parsedQuery writes them; absent when it returned no parsedQuery. */
  excludedTerms?: readonly string[] | undefined;
  minComments?: number | undefined;
  minPoints?: number | undefined;
  /** A URL alone's other spelling, to search as well. */
  otherSpelling?: string | undefined;
  page: number;
  parentId?: number | undefined;
  /** Whether prefix matching was turned off (while keeping typo tolerance on) because the query ended in a single ASCII letter. */
  prefixNone?: boolean | undefined;
  /** The query sent to Algolia; absent for a filter-only search. */
  query?: string | undefined;
  /** Fields the query was restricted to; absent when all fields were searched. */
  searchIn?: readonly SearchInField[] | undefined;
  /** Hits on this page. */
  shown: number;
  storyId?: number | undefined;
  tags?: string | undefined;
  totalHits: number;
  /** False when totalHits is an estimate; undefined when Algolia does not say. */
  totalHitsExact?: boolean | undefined;
  totalPages: number;
  /** Whether the caller's query was classified as a URL alone. */
  urlAlone?: boolean | undefined;
}

/**
 * The page-state sentence. A non-empty page names the next page while more
 * remain, and the last page of a search matching more than Algolia serves names
 * that ceiling. An empty page past the end names the last valid page when
 * Algolia reports one; past the ceiling Algolia answers `nbPages: 0`, so the
 * last page is unknown and the notice resets to page 0. Only a first page with
 * no hits is a zero-match search, which names what to relax.
 *
 * `page` counts in pages of `count`, so every page lever names the count the
 * search ran at unless that is the default — a caller who sends the lever as
 * written, without count, would otherwise page at the default and repeat or
 * skip hits. Raising count is offered only on page 0, where the larger page
 * still starts at hit 0; on a later page it would move every page boundary.
 */
function pageStateSentence(facts: SearchNoticeFacts): string | undefined {
  const { shown, page, totalHits, totalPages } = facts;
  const pageLever = (n: number) =>
    `${facts.count === COUNT_DEFAULT ? '' : `count: ${facts.count}, `}page: ${n}`;
  if (shown > 0) {
    const total = `${facts.totalHitsExact === false ? 'about ' : ''}${totalHits}`;
    if (page + 1 < totalPages) {
      const raiseCount =
        page === 0 && facts.count < COUNT_CAP
          ? `, or keep page: 0 and raise count (max ${COUNT_CAP})`
          : '';
      return `Showing ${shown} of ${total} hits (page ${page} of ${totalPages}). Pass ${pageLever(page + 1)} for more${raiseCount}.`;
    }
    return totalHits > HIT_CEILING
      ? `Page ${page} is the last page Algolia serves: a search returns at most 1,000 of its matches, and this one matches ${total}. Split it into narrower dateRange windows to reach the rest.`
      : undefined;
  }
  if (page > 0) {
    if (totalPages === 0) {
      return `Page ${page} is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass ${pageLever(0)} to start over; if that also returns nothing, the search itself matches nothing.`;
    }
    /** With one page, the last page is page 0, so one lever covers both. */
    const lever =
      totalPages === 1
        ? `Pass ${pageLever(0)} for that page.`
        : `Pass ${pageLever(totalPages - 1)} for the last page, or ${pageLever(0)} to start over.`;
    return `Page ${page} is past the last page of results (${totalHits} hits across ${totalPages} page${totalPages === 1 ? '' : 's'}). ${lever}`;
  }
  const filters = appliedFilters(facts);
  if (facts.query == null) {
    return `No items matched these filters: ${filters.join(', ')}. Relax or change them.`;
  }
  return filters.length
    ? `Try broader keywords, or relax these filters: ${filters.join(', ')}.`
    : 'Try broader keywords or different terms.';
}

/** Values as a list of code spans: `a`, `b`, and `c` — or, as a disjunction, `a`, `b`, or `c`. */
function codeList(values: readonly string[], type: 'conjunction' | 'disjunction' = 'conjunction') {
  return new Intl.ListFormat('en', { type }).format(values.map(codeSpan));
}

/** Replacement guidance for each standalone uppercase Boolean operator. */
const BOOLEAN_OPERATOR_GUIDANCE: Record<BooleanOperator, { multi: string; single: string }> = {
  OR: {
    single: 'run one search per alternative instead',
    multi: 'run one search per alternative',
  },
  AND: {
    single: 'omit it instead, since every term is already required',
    multi: 'omit it (every term is already required)',
  },
  NOT: {
    single: `put ${codeSpan('-')} directly before the word to exclude instead`,
    multi: `put ${codeSpan('-')} directly before the word to exclude`,
  },
};

/** Notice sentence explaining Algolia's tokenization of `&`/`/` compounds with a single-character side. */
function compoundSentence(compounds: readonly string[]): string {
  const one = compounds.length === 1;
  const hasAmp = compounds.some((compound) => compound.includes('&'));
  const hasSlash = compounds.some((compound) => compound.includes('/'));
  const sep = hasAmp && hasSlash ? '& and /' : hasAmp ? '&' : '/';
  const quoted = compounds.map((compound) => `"${compound}"`);
  return `Algolia splits ${codeList(compounds)} on ${sep} and matches ${one ? 'its' : 'their'} parts anywhere in the record rather than adjacent; quote ${one ? 'it' : 'them'} as ${codeList(quoted)} to match those words as a phrase (punctuation is still not matched literally).`;
}

/** Notice sentence for uppercase Boolean operators searched as required words. */
function booleanOperatorSentence(operators: readonly BooleanOperator[]): string {
  const [only] = operators;
  if (operators.length === 1 && only != null) {
    return `Algolia has no Boolean operators, so ${codeSpan(only)} was searched as a required word; ${BOOLEAN_OPERATOR_GUIDANCE[only].single}.`;
  }
  const guidance = operators
    .map((op) => `for ${codeSpan(op)}, ${BOOLEAN_OPERATOR_GUIDANCE[op].multi}`)
    .join('; ');
  return `Algolia has no Boolean operators, so ${codeList(operators)} were searched as required words; ${guidance}.`;
}

/**
 * The query's own sentences, in the order its rewrites and checks ran: the URL
 * prefix dropped, the URL-alone `#fragments` and tracking-parameters hint on
 * an empty first page, the URL's other spelling, the hyphens dropped, the
 * trailing single-letter prefix exception, `&`/`/` single-character compound
 * tokenization advice, standalone uppercase Boolean operators, then what
 * Algolia excluded from what was sent — the phrases and hosts, whose exclusion
 * matches nothing, before the words. Two hyphens with the same excerpt are
 * named once.
 */
function querySentences(facts: SearchNoticeFacts, emptyFirstPage: boolean): string[] {
  const sentences: string[] = [];
  if (facts.droppedPrefix != null) {
    sentences.push(
      `The leading ${codeSpan(facts.droppedPrefix)} was dropped from the query, so the URL matches submissions under either scheme, with or without www.`,
    );
  }
  if (facts.urlAlone && emptyFirstPage) {
    sentences.push(
      'Submissions often omit #fragments and tracking parameters such as utm_source; search the URL without them.',
    );
  }
  if (facts.otherSpelling != null) {
    sentences.push(
      `Algolia matches a URL's percent-encoded and plain spellings separately; search ${codeSpan(facts.otherSpelling)} too to reach any submission stored under the other spelling.`,
    );
  }
  if (facts.droppedHyphens?.length) {
    const excerpts = [...new Set(facts.droppedHyphens.map((hyphen) => hyphen.excerpt))];
    const one = excerpts.length === 1;
    sentences.push(
      `The hyphen${one ? '' : 's'} in ${codeList(excerpts)} ${one ? 'was' : 'were'} dropped from the query, so the word after ${one ? 'it' : 'each'} is searched for; to exclude a word, put a space before its -.`,
    );
  }
  if (facts.prefixNone) {
    sentences.push(
      'Prefix matching was turned off for this search because the query ends in a single letter, so it matches that letter as a word rather than every word starting with it; typo tolerance stayed on.',
    );
  }
  if (facts.compounds?.length) {
    sentences.push(compoundSentence(facts.compounds));
  }
  if (facts.booleanOperators?.length) {
    sentences.push(booleanOperatorSentence(facts.booleanOperators));
  }
  /** Algolia writes an excluded phrase or host in quotes, with the - inside them; the quoted form already searches for it. */
  const phrases = facts.excludedTerms?.filter((term) => term.startsWith('"')) ?? [];
  const words = facts.excludedTerms?.filter((term) => !term.startsWith('"')) ?? [];
  if (phrases.length) {
    const one = phrases.length === 1;
    sentences.push(
      `Algolia read ${codeList(phrases)} as ${one ? 'a phrase or host' : 'phrases or hosts'} to exclude, and a search that excludes one matches nothing: to drop the hits that hold ${one ? 'it' : 'one'}, put - before each of its words, which drops every hit holding any one of them; to search for ${one ? 'it' : 'one'} instead, quote it as ${codeList(phrases, 'disjunction')}.`,
    );
  }
  if (words.length) {
    const one = words.length === 1;
    const quoted = words.map((word) => `"${word}"`);
    sentences.push(
      `Algolia excluded ${codeList(words)} from the search, so no hit contains the word or phrase after ${one ? 'the' : 'each'} -; to search for ${one ? 'it' : 'one'} instead, quote it as ${codeList(quoted, 'disjunction')}.`,
    );
  }
  return sentences;
}

/**
 * Sentences an input calls for, in input order: query, tags, author, storyId,
 * parentId, count.
 */
function causeSentences(facts: SearchNoticeFacts): string[] {
  const emptyFirstPage = facts.shown === 0 && facts.page === 0;
  const sentences = querySentences(facts, emptyFirstPage);
  if (
    facts.tags === 'front_page' &&
    (emptyFirstPage || facts.dateRange?.start || facts.dateRange?.end)
  ) {
    sentences.push(
      'front_page matches only the stories on the HN front page right now (about 30), never past front pages; for an earlier window, search tags "story" with dateRange and minPoints instead.',
    );
  }
  if (emptyFirstPage && facts.author) {
    sentences.push(
      "author must match the username's exact HN casing; hn_get_user answers user_not_found for a mis-cased name.",
    );
  }
  if (emptyFirstPage && facts.storyId != null) {
    sentences.push(
      "storyId must be a story or poll root id — take it from hits[].storyId, a poll hit's own id (poll hits carry no storyId), or hn_get_thread: the root item's id, or its item.storyId when the root is a comment. A comment id matches nothing.",
    );
  }
  if (emptyFirstPage && facts.parentId != null) {
    sentences.push(
      'parentId takes a story, poll, or comment id and matches its direct replies only, never replies to replies; for every comment in a discussion, pass storyId with tags "comment" instead.',
    );
  }
  if (facts.countOverCap) sentences.push(facts.countOverCap);
  return sentences;
}

/**
 * Compose the one `notice` string every search writes. `notice` is last-wins,
 * so each source goes through here: the page-state sentence first, then the
 * cause sentences in input order — query, tags, author, storyId, parentId, count. None
 * replaces another. Undefined when nothing applies — the last page of an
 * uncapped, non-empty search.
 */
export function composeSearchNotice(facts: SearchNoticeFacts): string | undefined {
  const sentences = [pageStateSentence(facts), ...causeSentences(facts)].filter(
    (sentence) => sentence != null,
  );
  return sentences.length > 0 ? sentences.join(' ') : undefined;
}

/**
 * Entity-decode a title highlight between its `<em>` markers. A decoded
 * `&lt;em&gt;` then reads as a marker, which the `highlights.title`
 * description discloses.
 */
function decodeHighlightTitle(title: string): string {
  return title
    .split(/(<\/?em>)/)
    .map((part, i) => (i % 2 === 1 ? part : decodeHtmlEntities(part)))
    .join('');
}

/**
 * Project Algolia's `_highlightResult` into a flat object: the title snippet,
 * the body highlight — the whole matched body with markers, not a snippet
 * (comment_text, else story_text — the order `text` reads them in; a job's
 * job_text is never highlighted) — and the deduplicated
 * union of matched words across all surfaced fields. Returns undefined when
 * Algolia highlighted no field and reported no matched word. That is Algolia's
 * answer, not a finding about the hit: it marks every field `matchLevel: none`
 * on some hits whose body holds every query term.
 *
 * Titles are not HTML, though some arrive entity-encoded (`&lt;details&gt;`,
 * `&#34;`), so the title snippet is entity-decoded between its `<em>` markers
 * and never tag-stripped. The body highlight, the whole matched body, is
 * stripped of its HTML with the markers kept.
 *
 * `includeBody` is false under the compact projection, which drops the body
 * highlight — the field that repeats a hit's full body text.
 */
function extractHighlights(hit: AlgoliaHit, includeBody: boolean) {
  const h = hit._highlightResult;
  if (!h) return;

  const highlighted = (v: AlgoliaHighlightValue | undefined): v is AlgoliaHighlightValue =>
    v != null && v.matchLevel !== 'none';

  const title = highlighted(h.title) ? h.title.value : undefined;
  const textHl = highlighted(h.comment_text)
    ? h.comment_text
    : highlighted(h.story_text)
      ? h.story_text
      : undefined;
  const text = includeBody && textHl ? stripHtmlPreservingEm(textHl.value) : undefined;

  const fields = [h.title, h.url, h.author, h.comment_text, h.story_text, h.story_title];
  const matchedWords = Array.from(new Set(fields.flatMap((f) => f?.matchedWords ?? [])));

  if (title == null && text == null && matchedWords.length === 0) return;

  return {
    ...(title != null && { title: decodeHighlightTitle(title) }),
    ...(text != null && { text }),
    matchedWords,
  };
}

const searchHit = z
  .object({
    id: z.number().describe('HN item ID — use with hn_get_thread to read the discussion.'),
    type: z
      .enum(HIT_TYPES)
      .optional()
      .describe(
        'Item type: story (Ask HN, Show HN, Launch HN, and front-page stories included), comment, poll, pollopt (one option of a poll), or job. Absent when the search record names no type.',
      ),
    title: z
      .string()
      .optional()
      .describe(
        'Item title. Present for stories, polls, and jobs, unless the search record carries none.',
      ),
    url: z.string().optional().describe('External link URL.'),
    domain: z
      .string()
      .optional()
      .describe(
        'Bare hostname derived from url (e.g. "github.com", with leading "www." stripped). Absent when url is missing or unparseable.',
      ),
    author: z
      .string()
      .optional()
      .describe('Author username. Absent when the search record names no author.'),
    points: z.number().optional().describe('Score/upvotes.'),
    numComments: z.number().optional().describe('Comment count.'),
    childCount: z
      .number()
      .optional()
      .describe(
        'Direct reply count on comment hits (type "comment"), dead and deleted ones included, as of the record\'s last indexing (indexUpdatedAt); 0 when the comment has no indexed replies. Call hn_get_thread with this id for current replies. Absent on stories, polls, jobs, poll options, and untyped hits.',
      ),
    createdAt: z
      .string()
      .optional()
      .describe('Creation time (ISO 8601). Absent when the search record carries none.'),
    indexUpdatedAt: z
      .string()
      .optional()
      .describe(
        "When the search index last wrote this hit's record (ISO 8601) — not when the author edited the item, and not the time of a score snapshot. An old value does not mean points or numComments are out of date. For current values, call hn_get_thread with this id and depth 0. Absent when the record carries none.",
      ),
    storyTitle: z.string().optional().describe('Parent story title (present for comment results).'),
    storyId: z
      .number()
      .optional()
      .describe(
        "Parent story ID for comment hits; equals `id` for story hits. Absent for polls, poll options, and jobs — a poll's own `id` is its discussion root.",
      ),
    parentId: z
      .number()
      .optional()
      .describe(
        "The item a comment hit replies to: its story's id for a top-level comment, otherwise the parent comment's id — hn_get_thread with this id reads it. Present on comment hits only.",
      ),
    storyUrl: z
      .string()
      .optional()
      .describe(
        "External link URL of a comment hit's story. Absent when that story is a text post with no link, and on every hit that is not a comment.",
      ),
    text: z
      .string()
      .optional()
      .describe(
        `Body text, HTML stripped: a comment's text, a text post's body, or a job's description. Italics come back as \`*…*\`, indistinguishable from asterisks typed in the text. A job description is returned but not keyword-searched or highlighted. A poll's text and a poll option's text are not in the search index, so poll and poll-option hits never carry text even when the item has some — hn_get_thread with the hit's id reads it. Absent when the hit has no body, and always absent under view "compact" and view "excerpt" — call hn_get_thread with this id to read it.`,
      ),
    excerpt: z
      .string()
      .optional()
      .describe(
        'Short body excerpt returned only under view "excerpt": up to 25 whole words from the HTML-stripped body (comment_text, story_text, or job_text) with whitespace collapsed to single spaces, centered on the first aligned body match or starting at the beginning when unhighlighted, unalignable, or on a job, with `…` only where words were omitted (bodies of 25 words or fewer are returned whole without `…`). Absent when the hit has no body, and always absent under view "full" and view "compact" — call hn_get_thread with this id to read the full body.',
      ),
    highlights: z
      .object({
        title: z
          .string()
          .optional()
          .describe(
            'Title snippet with matched terms wrapped in `<em>…</em>`. Titles are not HTML, though some arrive entity-encoded; entities are decoded and no tags are stripped, so a literal `<em>` in the title is indistinguishable from a marker. Absent when the title did not match.',
          ),
        text: z
          .string()
          .optional()
          .describe(
            'The matched body in full, not a snippet (comment_text or story_text), HTML stripped, with matched terms wrapped in `<em>…</em>` — the same text as `text` plus its markers, so italics come back as `*…*` here too, indistinguishable from asterisks typed in the text. A literal `<em>` typed into the body is indistinguishable from a marker. Absent when Algolia returned no highlight for the body, which does not mean the body lacks the query terms: Algolia leaves some bodies that hold every term unhighlighted. Always absent under view "compact" and view "excerpt", where matchedWords still lists the matched terms.',
          ),
        matchedWords: z
          .array(z.string())
          .describe(
            'Deduplicated union of matched terms across all searchable fields (title, url, author, comment_text, story_text, story_title).',
          ),
      })
      .optional()
      .describe(
        'Algolia per-field highlight metadata showing which terms matched and where. Absent when Algolia returned no highlight and no matched terms for any field, which does not mean the hit lacks the query terms: Algolia leaves some hits that hold every term unhighlighted.',
      ),
  })
  .describe('A single Algolia search hit (story, comment, poll, poll option, or job).');

type SearchHit = z.infer<typeof searchHit>;

/**
 * The Algolia highlight for whichever body field (`comment_text` or
 * `story_text`) `projectHit` reads as the hit's body, when Algolia highlighted
 * it. A job's `job_text` is never highlighted.
 */
function bodyHighlightFor(hit: AlgoliaHit): AlgoliaHighlightValue | undefined {
  const h = hit._highlightResult;
  if (!h) return;
  const candidate =
    hit.comment_text != null ? h.comment_text : hit.story_text != null ? h.story_text : undefined;
  return candidate && candidate.matchLevel !== 'none' ? candidate : undefined;
}

/**
 * Project an Algolia hit into a search hit: `"full"` carries `text` and
 * `highlights.text`; `"compact"` omits both; `"excerpt"` keeps compact fields
 * and adds a local 25-word `excerpt` when the hit has a non-empty body.
 */
function projectHit(hit: AlgoliaHit, view: SearchView): SearchHit {
  const includeBody = view === 'full';
  const rawText =
    view === 'compact' ? undefined : (hit.comment_text ?? hit.story_text ?? hit.job_text);
  const strippedBody = rawText ? stripHtml(rawText) || undefined : undefined;
  let excerpt: string | undefined;
  if (view === 'excerpt' && strippedBody) {
    const bodyHl = bodyHighlightFor(hit);
    excerpt = extractExcerpt(
      strippedBody,
      bodyHl ? stripHtmlPreservingEm(bodyHl.value) : undefined,
    );
  }
  const url = normalizeUrl(hit.url);
  const domain = extractDomain(url);
  const storyUrl = normalizeUrl(hit.story_url);
  const highlights = extractHighlights(hit, includeBody);
  const type = hitType(hit._tags);
  return {
    id: Number(hit.objectID),
    ...(type && { type }),
    title: hit.title != null ? decodeHtmlEntities(hit.title) : undefined,
    url,
    domain,
    ...(hit.author && { author: hit.author }),
    points: hit.points ?? undefined,
    numComments: hit.num_comments ?? undefined,
    ...(type === 'comment' && { childCount: hit.children?.length ?? 0 }),
    ...(hit.created_at && { createdAt: hit.created_at }),
    ...(hit.updated_at && { indexUpdatedAt: hit.updated_at }),
    storyTitle: hit.story_title != null ? decodeHtmlEntities(hit.story_title) : undefined,
    storyId: hit.story_id ?? undefined,
    ...(hit.parent_id != null && { parentId: hit.parent_id }),
    ...(storyUrl && { storyUrl }),
    text: includeBody ? strippedBody : undefined,
    ...(excerpt && { excerpt }),
    ...(highlights && { highlights }),
  };
}

const searchOutput = z.object({
  hits: z.array(searchHit).describe('Search results ranked by sort order.'),
  query: z
    .string()
    .optional()
    .describe(
      'The query exactly as searched, after the rewrites the query input describes: a URL alone without its leading scheme and www., paired typographic double quotes outside a URL that neither sit inside nor enclose a straight-quoted phrase as ", and each - glued to punctuation dropped. Absent for a filter-only search.',
    ),
});

type SearchOutput = z.infer<typeof searchOutput>;

/**
 * Render highlight metadata as a `> match — …` footer, surfacing each highlights
 * field separately so structured consumers and the LLM both see what matched.
 * The footer follows an unquoted blank line, which a quoted body never
 * produces, so a body line reading `match — …` cannot pass for it. The footer
 * line ends at `body:`, and the matched body follows in the same quote, in a
 * fence of its own that shows its `<em>` markers as text.
 */
function renderHighlights(hl: NonNullable<SearchHit['highlights']>): string {
  const parts: string[] = [];
  if (hl.title) parts.push(`title: ${escapeHighlight(hl.title)}`);
  if (hl.matchedWords.length) parts.push(`terms: ${hl.matchedWords.map(escapeInline).join(', ')}`);
  if (hl.text) parts.push(`body:\n${quoteBody(hl.text)}`);
  return parts.length ? `\n\n> match — ${parts.join(' | ')}` : '';
}

/**
 * A hit's body (full text and/or excerpt), quoted on the lines under its meta
 * line and links. Each field renders independently so `format-parity` sees
 * every populated output field, even though a real response emits at most one.
 * A blank line closes the excerpt's blockquote before the `hn_get_thread`
 * pointer so CommonMark renders the pointer as a separate paragraph.
 */
function renderBody(h: SearchHit): string {
  let out = '';
  if (h.text) out += `\n${quoteBody(h.text)}`;
  if (h.excerpt) {
    out += `${out ? '\n\n' : '\n'}${quoteBody(h.excerpt)}\n\nFull text: hn_get_thread with itemId ${h.id}`;
  }
  return out;
}

/** How a hit whose record lacks its title is headed. Comments and poll options never have one. */
const TITLELESS_LABELS: Record<Exclude<HitType, 'comment' | 'pollopt'>, string> = {
  story: 'Story',
  poll: 'Poll',
  job: 'Job',
};

/** A hit's author, escaped, or `unknown` for a record that names none. */
function renderAuthor(h: SearchHit): string {
  return h.author ? escapeInline(h.author) : 'unknown';
}

/**
 * A hit's meta line: id, type, and the item a comment replies to, in the order
 * `hn_get_thread` opens its meta line with, then author, score, comment count,
 * reply count (comment hits), creation time, and `indexed:` with the time the
 * search index last wrote the record. Each field renders when present, whatever
 * the hit's type; the author always does, as `unknown` when there is none.
 */
function metaLine(h: SearchHit): string {
  return [
    `id:${h.id}`,
    h.type ? `type:${h.type}` : null,
    h.parentId != null ? `parent:${h.parentId}` : null,
    renderAuthor(h),
    h.points != null ? `${h.points} pts` : null,
    h.numComments != null ? `${h.numComments} comments` : null,
    h.childCount != null ? `${h.childCount} replies` : null,
    h.createdAt,
    h.indexUpdatedAt ? `indexed:${h.indexUpdatedAt}` : null,
  ]
    .filter(Boolean)
    .join(' | ');
}

/** The hit's own link, then its story's, each on a line of its own under the meta line. */
function renderLinks(h: SearchHit): string {
  const own = h.url ? `\n${markdownLink('link', h.url)}` : '';
  const story = h.storyUrl ? `\n${markdownLink('story link', h.storyUrl)}` : '';
  return `${own}${story}`;
}

function formatSearch(result: SearchOutput) {
  if (result.hits.length === 0) {
    return [
      {
        type: 'text' as const,
        text:
          result.query != null ? `"${escapeQuoted(result.query)}" — no results.` : 'No results.',
      },
    ];
  }

  const lines = result.hits.map((h) => {
    const meta = metaLine(h);
    const links = renderLinks(h);
    const hlLine = h.highlights ? renderHighlights(h.highlights) : '';
    if (h.type === 'pollopt') {
      // A poll option's search record carries no text and no poll; hn_get_thread has both.
      return `### Poll option by ${renderAuthor(h)}\n${meta}${links}\nOption text and its poll: hn_get_thread with itemId ${h.id}${hlLine}`;
    }
    if (h.title) {
      // Story result — Algolia returns storyId === id for stories, so suppress the parent ref unless it actually differs or a parent title is set.
      const parentRef =
        (h.storyId != null && h.storyId !== h.id) || h.storyTitle
          ? ` | story:"${escapeQuoted(h.storyTitle ?? '?')}"#${h.storyId ?? '?'}`
          : '';
      const domain = h.domain ? ` (${escapeInline(h.domain)})` : '';
      return `### ${escapeInline(h.title)}${domain}\n${meta}${parentRef}${links}${renderBody(h)}${hlLine}`;
    }
    if (h.type && h.type !== 'comment') {
      return `### ${TITLELESS_LABELS[h.type]} by ${renderAuthor(h)}\n${meta}${links}${renderBody(h)}${hlLine}`;
    }
    // Comment result — parent context in heading.
    return `### Comment on "${escapeQuoted(h.storyTitle ?? 'unknown')}" (story id:${h.storyId ?? '?'})\n${meta}${links}${renderBody(h)}${hlLine}`;
  });

  const header =
    result.query != null
      ? `## "${escapeQuoted(result.query)}" — search results`
      : '## Search results (filters only)';
  return [{ type: 'text' as const, text: `${header}\n\n${lines.join('\n\n')}` }];
}

export const searchHn = tool('hn_search_content', {
  description:
    'Search Hacker News stories, comments, polls, and jobs via Algolia — by keyword (optionally restricted to title, URL, or body text), by filters alone, or both. Filterable by content type, author, parent story, parent item (direct replies only), date range, minimum points, and minimum comment count.',
  annotations: { readOnlyHint: true },
  errors: [
    {
      reason: 'search_in_requires_query',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'searchIn was supplied without a query, where Algolia would silently ignore it.',
      recovery:
        'Pass a query to search within those fields, or omit searchIn for a filter-only search.',
      severity: 'notice',
    },
    {
      reason: 'missing_query_or_filter',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Neither a query nor any filter was supplied, so there is nothing to search by.',
      recovery: `Pass a query, or at least one filter: ${FILTER_LIST}. sort, count, page, and view do not count as filters.`,
      severity: 'notice',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'dateRange was supplied with neither bound, or with start not before end.',
      recovery:
        'Give dateRange a start, an end, or both with start before end — both bounds are exclusive — or omit dateRange entirely.',
      severity: 'notice',
    },
    {
      reason: 'min_points_unscored_type',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'minPoints was combined with tags "comment" or "job", record types Algolia stores without points.',
      recovery:
        'Drop minPoints to search comments or jobs, or search a scored type (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by points.',
      severity: 'notice',
    },
    {
      reason: 'min_comments_unscored_type',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'minComments was combined with tags "comment" or "job", record types Algolia stores without a comment count.',
      recovery:
        'Drop minComments to search comments or jobs, or search a type with a comment count (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by comments.',
      severity: 'notice',
    },
    {
      reason: 'parent_id_comments_only',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'parentId was combined with tags other than "comment", with minPoints, or with minComments. Only comments carry a parent, and comments carry neither points nor a comment count, so the search could match nothing.',
      recovery:
        'Drop each filter the error names to search the direct replies to parentId, or drop parentId to search by those filters.',
      severity: 'notice',
    },
    {
      reason: 'query_too_long',
      code: JsonRpcErrorCode.InvalidParams,
      when: `query is longer than the ${QUERY_MAX_BYTES} bytes of UTF-8 Algolia accepts, measured after the rewrites the query input describes.`,
      recovery:
        'Search a few distinctive words from query instead, or a URL without its query string.',
      severity: 'notice',
    },
    {
      reason: 'query_without_terms',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Algolia found no searchable term in query, as in !!! or a lone &, and answered as if no query had been sent.',
      recovery: `Put at least one word or number in query. For a filter-only search, omit query and searchIn, with at least one filter set: ${FILTER_LIST}.`,
      severity: 'notice',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Algolia answered with a 4xx status other than 403, 408, or 429 — it rejected the request as built.',
      recovery: 'Check the input values against this schema; the same input fails identically.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Algolia answered with HTTP 429 or HTTP 403 (Algolia uses 403 for burst rate limits).',
      recovery:
        'Wait the interval in retryAfter when the error carries one, otherwise several seconds, then retry and call this tool less often.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Algolia answered with HTTP 408 or a 5xx status.',
      recovery: 'Retry after a short delay; no input change helps while the upstream is down.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_html',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Algolia served an HTML error page with a 200 status, which it does under rate limiting or maintenance.',
      recovery: 'Retry after a brief delay; the upstream is throttling or in maintenance.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_malformed',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Algolia answered with a 200 status and a body that is not JSON.',
      recovery: 'Retry after a brief delay; no input change helps while the upstream serves this.',
      retryable: true,
      thrownBy: 'service',
    },
  ],
  input: z.object({
    query: z
      .string()
      .trim()
      .min(
        1,
        'blank after trimming whitespace — pass one or more search terms, or omit query for a filter-only search.',
      )
      .optional()
      .describe(
        `Search terms. Supports simple keywords — Algolia handles stemming and relevance, and a hit must contain every term. Matching is typo-tolerant and the last term also matches as a prefix (zig matches Zigbee), except when the prepared query ends in a single unquoted positive ASCII letter (such as C, Plan B, AT&T, or USB-C), where prefix matching is turned off while typo tolerance stays on; Algolia splits & and / compounds (such as AT&T, I/O, or 24/7) into separate words, so wrap one in double quotes ("AT&T") to match its parts adjacent as a phrase (punctuation is not matched literally); wrap a term in double quotes to match it exactly ("zig"), or put - before one to exclude it ("zig" -devlog); a - before a phrase or host (-"release notes", -ziglang.org) makes the search match nothing, so put - before each of its words instead (-release -notes). Algolia has no Boolean operators: uppercase OR, AND, and NOT are searched as required words (run one search per alternative for OR, omit AND, and put - directly before a word for NOT). Typographic double quotes that pair up (“zig”, „zig“, «zig», ＂zig＂) are sent as ", the only quote Algolia reads, unless they sit inside or enclose a phrase in straight quotes ("27” monitor" and “rust "async" runtime” stay as typed), and a - glued to punctuation (v=-abc, /-10x, zig,-devlog) is dropped, since Algolia can read it as excluding the word after it; notice names each hyphen dropped, any single-letter prefix exception, & or / compound tokenization advice, uppercase Boolean operators searched as required words, and every word or phrase Algolia reports it excluded. Trimmed before searching; whitespace-only input is rejected (an empty string reads as omitted), and a query with no searchable term, such as !!! or a lone &, is rejected rather than run as a filter-only search. At most ${QUERY_MAX_BYTES} bytes of UTF-8 once rewritten; a longer query is rejected before searching. To find discussions of a page, pass its URL alone: a query with no spaces that starts with http://, https://, or www. (with characters after it) is searched without that prefix, so submissions under either scheme, with or without www., all match. A URL alone, which includes a bare host and path such as en.wikipedia.org/wiki/Zig, runs with typo tolerance and prefix matching off so near-miss digits or longer words do not match — it still matches by its tokenized words rather than as a phrase, so another page containing all of those words can appear — and keeps its quote marks as typed; when its path holds non-ASCII characters or parentheses, notice gives the same URL spelled the other way to search too, since Algolia matches the two spellings separately — its escapes of them decoded, or else its non-ASCII characters percent-encoded, and its parentheses only when it holds no non-ASCII character — unless that spelling would be too long to search. Omit for a filter-only search, which needs at least one of ${FILTER_LIST}.`,
      ),
    searchIn: z
      .array(z.enum(SEARCH_IN_FIELDS))
      .min(
        1,
        'pass at least one field ("title", "url", "text"), or omit searchIn to search all fields.',
      )
      .optional()
      .describe(
        'Restrict keyword matching to specific fields: "title" (item title), "url" (submitted link URL), or "text" (story_text and comment_text). Omit to search all fields. Requires query — filter-only searches with searchIn are rejected. Pair searchIn ["url"] with tags "story" to find submissions from a domain without matching stories that merely link it in their body. story_title and story_url are not searchable on the HN index, so comments match only "text" ("title" or "url" with tags "comment" returns 0 hits), and jobs match only "title" or "url" (job descriptions are not searched).',
      ),
    tags: z
      .enum(SEARCH_TAGS)
      .optional()
      .describe(
        'Filter results by content type: "story", "comment", "poll", or "job", or the story subsets "ask_hn", "show_hn", "launch_hn", and "front_page". "front_page" is the HN front page right now (about 30 stories); no filter selects stories from past front pages. The nearest proxy is "story" with dateRange and minPoints — without a query, the default relevance sort ranks by points. Omit to search all types, which also returns poll options (type "pollopt"): records with only an id, author, vote count, and dates — hn_get_thread reads an option\'s text and poll.',
      ),
    author: searchAuthorInput('omit author to search all authors.')
      .optional()
      .describe(
        `Filter results to a specific author — useful for finding a user's posts on a topic. Takes one username per call. Matches the HN username exactly and is case-sensitive, so a re-cased name finds nothing. Trimmed, and one leading @ is dropped, so "@pg" searches pg; whitespace-only or bare "@" input is rejected, a name that still holds whitespace is rejected as a display name, and one that holds a comma or a closing parenthesis is rejected because the search would read it as filter syntax. Omit the field to search all authors.`,
      ),
    storyId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Restrict results to one discussion: the id of a story or poll root, combined with the other filters. Pair with tags "comment" to search within a thread: every comment in it, replies to replies included — parentId narrows that to the direct replies to one item. Take it from hits[].storyId, from a poll hit\'s own id (poll hits carry no storyId), or from hn_get_thread — the root item\'s id, or its item.storyId when the root is a comment. A comment id matches nothing.',
      ),
    parentId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        'Restrict results to the direct replies to one item: the id of a story, poll, or comment, matched against hits[].parentId. storyId matches every comment in a discussion, replies to replies included; parentId matches one level, such as the top-level comments of a story (the postings in a "Who is hiring?" thread) or the replies to one comment. Only comments carry a parent, so combining it with tags other than "comment", or with minPoints or minComments, is rejected, and a query restricted by searchIn to "title" or "url" matches nothing. totalHits counts live replies only: dead and deleted ones are not in the search index, so it can read below the childCount hn_get_thread reports.',
      ),
    sort: z
      .enum(['relevance', 'date'])
      .default('relevance')
      .describe('Sort order. "relevance" for best match, "date" for most recent first.'),
    dateRange: z
      .object({
        start: dateBound().describe(
          'Exclusive lower bound — only items created strictly after this instant match. ISO 8601: YYYY, YYYY-MM, YYYY-MM-DD, or YYYY-MM-DDThh:mm[:ss[.sss]] with an optional Z or ±hh:mm offset. Reduced and date-only forms mean UTC midnight at the start of that period; a date-time without an offset is read as UTC.',
        ),
        end: dateBound().describe(
          'Exclusive upper bound — only items created strictly before this instant match. Same formats and UTC reading as start, and must be later than start. A date-only end excludes that whole UTC day: to include it, pass the next day or a full timestamp.',
        ),
      })
      .optional()
      .describe(
        'Filter to a creation-time window with a start, an end, or both. An empty object is rejected — omit dateRange instead.',
      ),
    minPoints: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Minimum score. Applies to stories and polls, including the ask_hn, show_hn, launch_hn, and front_page subsets. Comments and jobs carry no points in the search index, so any minPoints excludes them — combining it with tags "comment" or "job" is rejected, as is combining it with parentId, which matches comments only.',
      ),
    minComments: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Minimum comment count. Applies to stories and polls, including the ask_hn, show_hn, launch_hn, and front_page subsets. Any minComments, 0 included, excludes comments, jobs, and poll options, which carry no comment count in the search index, so an untagged search returns only stories and polls — combining it with tags "comment" or "job" is rejected, as is combining it with parentId, which matches comments only.',
      ),
    count: sizeInput({
      cap: COUNT_CAP,
      min: 1,
      default: COUNT_DEFAULT,
      describe: (clamping) =>
        `Number of results to return per page (1–${COUNT_CAP}).${clamping ? ` A larger value is served at ${COUNT_CAP}.` : ''} Algolia serves at most 1,000 hits per search, so count: ${COUNT_CAP} on page 0 returns the entire reachable result set in one call. Pair large counts with view "compact" to keep payloads small.`,
    }),
    page: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe('Page number for pagination (0-indexed), counted in pages of count results.'),
    view: viewInput,
  }),
  inputAliases: {
    limit: 'count',
    hitsPerPage: 'count',
    numResults: 'count',
    type: 'tags',
    content_type: 'tags',
  },
  output: searchOutput,

  enrichment: {
    criteria: searchCriteria,
    totalHits: z
      .number()
      .describe(
        'Matching results across all pages, as Algolia counts them. An estimate when totalHitsExact is false — broad searches can be off by orders of magnitude — and paging reaches only the first 1,000 (see reachableHits).',
      ),
    totalHitsExact: z
      .boolean()
      .optional()
      .describe(
        'True when totalHits is an exact count, false when it is an estimate, as it is for keyword searches and broad filter-only searches. Absent when Algolia does not say, and on a page past the 1,000-hit ceiling, where totalHits reads 0.',
      ),
    page: z.number().describe('Current page number (0-indexed), in pages of criteria.count hits.'),
    totalPages: z
      .number()
      .describe(
        'Number of pages of criteria.count hits Algolia will actually serve for this query, covering at most the first 1,000 hits. Not derived from totalHits — broad queries report a totalHits far larger than the reachable page range, so paginate against this value.',
      ),
    reachableHits: z
      .number()
      .optional()
      .describe(
        'How many of totalHits paging can reach: Algolia serves at most 1,000 hits per search. Present only when totalHits exceeds that; split the search into narrower dateRange windows to reach the rest.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when more pages remain after this one (page + 1 < totalPages). Absent on the last page Algolia serves.',
      ),
    shown: z.number().optional().describe('Number of hits returned.'),
    cap: z.number().optional().describe('Hits per page served (same as criteria.count).'),
    notice: z
      .string()
      .optional()
      .describe(
        'Agent guidance, one string. It opens with the page state: the next page to request while more pages remain, the 1,000-hit ceiling on the last page of a search that matches more, the last valid page when the requested page is past the end, or the filters to relax when a first page comes back empty. Notes on the inputs follow it — among them what the query lost before searching (a URL prefix, a hyphen glued to punctuation), the other spelling of a URL to search too, the words and phrases Algolia excluded, single-letter prefix exceptions, & or / compound tokenization advice, uppercase Boolean operators searched as required words, and a count served at its per-call cap. Absent when none applies.',
      ),
  },
  enrichmentTrailer: {
    criteria: { render: renderCriteria },
  },

  async handler(input, ctx) {
    const { dateRange } = input;
    if (dateRange) {
      const { start, end } = dateRange;
      if (!start && !end) {
        throw ctx.fail('invalid_date_range', 'dateRange has neither a start nor an end bound.');
      }
      if (start && end && dateBoundToEpochMs(start) >= dateBoundToEpochMs(end)) {
        throw ctx.fail(
          'invalid_date_range',
          `dateRange.start (${start}) is not before dateRange.end (${end}); both bounds are exclusive, so the window holds nothing.`,
        );
      }
    }

    const unscoredType = input.tags === 'comment' || input.tags === 'job';

    /** Ahead of the min_* checks, so a call with parentId gets the one reason whose recovery applies to it. */
    if (input.parentId != null) {
      /** Each filter no comment can match, in input order, with the reason it matches none. */
      const conflicts = [
        input.tags != null && input.tags !== 'comment'
          ? { name: `tags "${input.tags}"`, reason: `tags "${input.tags}" matches no comment` }
          : null,
        input.minPoints != null ? { name: 'minPoints', reason: 'comments carry no points' } : null,
        input.minComments != null
          ? { name: 'minComments', reason: 'comments carry no comment count' }
          : null,
      ].filter((conflict) => conflict != null);
      if (conflicts.length > 0) {
        const names = new Intl.ListFormat('en', { type: 'disjunction' }).format(
          conflicts.map((c) => c.name),
        );
        const reasons = new Intl.ListFormat('en').format(conflicts.map((c) => c.reason));
        /** Dropping parentId would leave minPoints or minComments on a type that carries neither, which fails a min_* check, so that branch is not offered. */
        const dropParentFails =
          unscoredType && (input.minPoints != null || input.minComments != null);
        throw ctx.fail(
          'parent_id_comments_only',
          `parentId cannot be combined with ${names}: only comments carry a parent, and ${reasons}, so the search would match nothing.`,
          dropParentFails
            ? {
                recovery: {
                  hint: 'Drop each filter the error names to search the direct replies to parentId.',
                },
              }
            : undefined,
        );
      }
    }

    if (input.minPoints != null && unscoredType) {
      /** With minComments set too, dropping minPoints alone would only reach the minComments rejection, so the hint names both. */
      throw ctx.fail(
        'min_points_unscored_type',
        `minPoints cannot match tags "${input.tags}": ${input.tags} records carry no points, so any minPoints excludes every one.`,
        input.minComments != null
          ? {
              recovery: {
                hint: 'Drop minPoints and minComments to search comments or jobs, or search a scored type (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by them.',
              },
            }
          : undefined,
      );
    }

    if (input.minComments != null && unscoredType) {
      throw ctx.fail(
        'min_comments_unscored_type',
        `minComments cannot match tags "${input.tags}": ${input.tags} records carry no comment count, so any minComments excludes every one.`,
      );
    }

    if (input.searchIn && input.query == null) {
      throw ctx.fail(
        'search_in_requires_query',
        'searchIn restricts which fields a query matches, so it cannot be used without a query.',
      );
    }

    const filters = appliedFilters(input);
    if (input.query == null && filters.length === 0) {
      throw ctx.fail(
        'missing_query_or_filter',
        'No query and no filter were supplied, so there is nothing to search by.',
      );
    }

    const searchIn = input.searchIn ? Array.from(new Set(input.searchIn)) : undefined;
    const restrictSearchableAttributes = searchIn?.flatMap((field) => SEARCH_IN_ATTRIBUTES[field]);
    const prepared = input.query == null ? undefined : prepareQuery(input.query);
    if (prepared != null && prepared.bytes > QUERY_MAX_BYTES) {
      throw ctx.fail(
        'query_too_long',
        `query would reach the search index as ${prepared.bytes} bytes of UTF-8, over its ${QUERY_MAX_BYTES}-byte limit.`,
      );
    }
    const { served: count, sentence: countOverCap } = clampSize(ctx, {
      tool: 'hn_search_content',
      param: 'count',
      requested: input.count,
      cap: COUNT_CAP,
    });
    const params = {
      ...input,
      count,
      ...(prepared && { query: prepared.query }),
      ...(prepared?.urlAlone && { urlAlone: true }),
      ...(prepared?.prefixNone && { prefixNone: true }),
      ...(searchIn && { searchIn }),
      ...(restrictSearchableAttributes && { restrictSearchableAttributes }),
    };
    const hn = getHnService();
    const result = await hn.search(params, ctx);

    /** An empty parsedQuery means these hits answer the filters alone. Algolia omits it past the ceiling, which says nothing about the query. */
    if (prepared && result.parsedQuery === '') {
      const { droppedPrefix } = prepared;
      const omit = searchIn ? 'omit query and searchIn' : 'omit query';
      const otherFilters = filters.filter((filter) => filter !== 'searchIn');
      const wayOut =
        otherFilters.length > 0
          ? `${omit} to search by the filters already set: ${otherFilters.join(', ')}.`
          : `${omit} and set at least one filter instead: ${FILTER_LIST}.`;
      throw ctx.fail(
        'query_without_terms',
        droppedPrefix == null
          ? 'query holds no searchable term: the search index ignores every character in it, so it would have answered as if no query had been sent.'
          : `query holds no searchable term once its leading ${droppedPrefix} is dropped, as it is from any URL: the search index ignores every character left, so it would have answered as if no query had been sent.`,
        { recovery: { hint: `Put at least one word or number in query, or ${wayOut}` } },
      );
    }

    const view: SearchView =
      input.view === 'compact' || input.view === 'excerpt' ? input.view : 'full';
    if (view === 'excerpt') {
      excerptViews.add(1, { [ATTR_MCP_TOOL_NAME]: 'hn_search_content' });
    }
    const hits = result.hits.map((hit) => projectHit(hit, view));

    ctx.log.info('Search completed', {
      query: params.query,
      hits: hits.length,
      totalHits: result.nbHits,
    });

    const { nbHits: totalHits, nbPages: totalPages, page } = result;
    const shown = hits.length;
    /** Past the ceiling Algolia flags its 0 as exact, though it says nothing about the search. */
    const pastCeiling = shown === 0 && page > 0 && totalPages === 0;
    const totalHitsExact = pastCeiling
      ? undefined
      : (result.exhaustive?.nbHits ?? result.exhaustiveNbHits);
    const bounds = params.dateRange ? dateRangeToEpochSeconds(params.dateRange) : {};
    ctx.enrich({
      criteria: {
        ...(searchIn && { searchIn }),
        ...(params.tags != null && { tags: params.tags }),
        ...(params.author != null && { author: params.author }),
        ...(params.storyId != null && { storyId: params.storyId }),
        ...(params.parentId != null && { parentId: params.parentId }),
        ...(params.minPoints != null && { minPoints: params.minPoints }),
        ...(params.minComments != null && { minComments: params.minComments }),
        ...((bounds.start != null || bounds.end != null) && {
          dateRange: {
            ...(bounds.start != null && { start: isoSeconds(bounds.start) }),
            ...(bounds.end != null && { end: isoSeconds(bounds.end) }),
          },
        }),
        sort: params.sort,
        count: params.count,
        view,
      },
      totalHits,
      ...(totalHitsExact != null && { totalHitsExact }),
      page,
      totalPages,
      ...(totalHits > HIT_CEILING && { reachableHits: HIT_CEILING }),
    });
    if (shown > 0 && page + 1 < totalPages) ctx.enrich.truncated({ shown, cap: params.count });
    const notice = composeSearchNotice({
      ...params,
      booleanOperators: prepared?.booleanOperators,
      compounds: prepared?.compounds,
      countOverCap,
      droppedHyphens: prepared?.droppedHyphens,
      droppedPrefix: prepared?.droppedPrefix,
      /** Past the 1,000-hit ceiling Algolia omits parsedQuery, which says nothing about exclusions. */
      excludedTerms:
        prepared && result.parsedQuery != null ? excludedTerms(result.parsedQuery) : undefined,
      otherSpelling: prepared?.otherSpelling,
      prefixNone: prepared?.prefixNone,
      urlAlone: prepared?.urlAlone,
      shown,
      page,
      totalHits,
      totalHitsExact,
      totalPages,
    });
    if (notice) ctx.enrich.notice(notice);

    return { hits, ...(params.query != null && { query: params.query }) };
  },

  format: formatSearch,
});
