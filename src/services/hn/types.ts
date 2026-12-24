/**
 * @fileoverview HN API domain types for Firebase and Algolia responses.
 * @module services/hn/types
 */

/** Raw item from the HN Firebase API. */
export interface HnItem {
  by?: string;
  dead?: boolean;
  deleted?: boolean;
  descendants?: number;
  id: number;
  kids?: number[];
  parent?: number;
  parts?: number[];
  poll?: number;
  score?: number;
  text?: string;
  time?: number;
  title?: string;
  type: 'story' | 'comment' | 'job' | 'poll' | 'pollopt';
  url?: string;
}

/** Raw user from the HN Firebase API. */
export interface HnUser {
  about?: string;
  created: number;
  delay?: number;
  id: string;
  karma: number;
  submitted?: number[];
}

/** Available HN feed types. */
export type HnFeedType = 'top' | 'new' | 'best' | 'ask' | 'show' | 'jobs';

/** Raw Algolia search response. */
export interface AlgoliaResponse {
  /** `nbHits: false` marks `nbHits` as an estimate rather than an exact count. */
  exhaustive?: { nbHits?: boolean };
  /** The older spelling of `exhaustive.nbHits`. */
  exhaustiveNbHits?: boolean;
  hits: AlgoliaHit[];
  hitsPerPage: number;
  nbHits: number;
  nbPages: number;
  page: number;
  /**
   * The query as Algolia tokenized it, `""` when it found no searchable term.
   * Returned only under `getRankingInfo=1`, and absent on a page past the
   * 1,000-hit ceiling.
   */
  parsedQuery?: string;
}

/**
 * Algolia per-field highlight metadata. The `value` is the field's text with
 * matched terms wrapped in `<em>…</em>` (default highlight markup) and its
 * numeric character references decoded. `HnService.search` puts them back from
 * the hit's own copy of the field when the value lines up with it; otherwise
 * the value stays as Algolia sent it.
 */
export interface AlgoliaHighlightValue {
  fullyHighlighted?: boolean;
  matchedWords: string[];
  matchLevel: 'none' | 'partial' | 'full';
  value: string;
}

/** Individual Algolia search hit. */
export interface AlgoliaHit {
  _highlightResult?: {
    title?: AlgoliaHighlightValue;
    url?: AlgoliaHighlightValue;
    author?: AlgoliaHighlightValue;
    comment_text?: AlgoliaHighlightValue;
    story_text?: AlgoliaHighlightValue;
    story_title?: AlgoliaHighlightValue;
  };
  /** One item type (`story`, `comment`, `poll`, `pollopt`, or `job`), plus `author_<name>`, `story_<id>`, and story subsets such as `ask_hn`. */
  _tags?: string[];
  /** Absent on about 26,900 records HN left bare, tagged `author_None`; nearly all are stories that also lack `title` and `created_at`. */
  author?: string | null;
  /** Direct reply IDs as of the record's last indexing (`updated_at`), dead and deleted ones included. Present on stories, polls, and replied comments; absent on leaf comments, jobs, and poll options. */
  children?: number[] | null;
  comment_text?: string | null;
  created_at?: string | null;
  created_at_i?: number | null;
  /** A job's description (HTML). Not searched or highlighted. */
  job_text?: string | null;
  num_comments?: number | null;
  objectID: string;
  /** A comment's parent: its story's id for a top-level comment, otherwise the comment it replies to. Comment records only. */
  parent_id?: number | null;
  points?: number | null;
  story_id?: number | null;
  story_text?: string | null;
  story_title?: string | null;
  /** The link of a comment's story; absent or `""` when the story is a text post. Comment records only. */
  story_url?: string | null;
  title?: string | null;
  /** When Algolia last wrote this record (ISO 8601). Not an HN edit time: records years old share the day of a bulk re-index. */
  updated_at?: string | null;
  url?: string | null;
}
