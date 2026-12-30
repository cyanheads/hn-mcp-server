/**
 * @fileoverview HN API service — Firebase and Algolia HTTP clients with HTML stripping utilities.
 * @module services/hn/hn-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { config } from '@cyanheads/mcp-ts-core/config';
import {
  invalidParams,
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
  timeout,
} from '@cyanheads/mcp-ts-core/errors';
import {
  fetchWithTimeout,
  logger,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';

import { getServerConfig } from '@/config/server-config.js';
import type { AlgoliaHit, AlgoliaResponse, HnFeedType, HnItem, HnUser } from './types.js';

const HN_API = 'https://hacker-news.firebaseio.com/v0';
const ALGOLIA_API = 'https://hn.algolia.com/api/v1';

/** One attempt's timeout, the body read included. */
export const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The time budget of one tool call that chains batch fetches, counted from the
 * call's start and shared by every request in it, retries and backoff included.
 * One hung fetch's whole retry ladder (four attempts and three backoffs, at most
 * 48.75 s with jitter) fits, so a single slow item settles as it would unbounded;
 * the margin under the MCP SDK client's 60-second default request timeout covers
 * transport and serialization.
 */
export const CALL_BUDGET_MS = 50_000;

// ---------------------------------------------------------------------------
// HTML utilities
// ---------------------------------------------------------------------------

/** The named entities HN emits. A `Map`, so a name like `constructor` finds nothing inherited. */
const HTML_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
]);

/**
 * A numeric reference's character. NUL, surrogates, and values past U+10FFFF
 * decode to U+FFFD, as in HTML, and so does U+0001 — so decoding never yields
 * either character the strip masks are built on, and an out-of-range value
 * never throws.
 */
function fromCodePoint(codePoint: number): string {
  const replaced =
    codePoint <= 1 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff);
  return String.fromCodePoint(replaced ? 0xfffd : codePoint);
}

/** Decode numeric and named HTML entities. An undeclared name stays as typed. */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|(\w+));/g, (match, hex, dec, named) => {
    if (hex) return fromCodePoint(parseInt(hex, 16));
    if (dec) return fromCodePoint(parseInt(dec, 10));
    return HTML_ENTITIES.get(named) ?? match;
  });
}

/**
 * Masks that hold a code block's place, or a highlight marker's, while the rest
 * of the HTML is rewritten. Each opens with U+0000 and closes with U+0001, so
 * text between two adjacent masks cannot borrow the close of one and the open
 * of the next to spell a third. The strip removes both characters from its
 * input before masking, and {@link decodeHtmlEntities} never produces either,
 * so no upstream text can spell a mask.
 */
const MASK_OPEN = '\u0000';
const MASK_CLOSE = '\u0001';
const EM_OPEN = `${MASK_OPEN}EM_OPEN${MASK_CLOSE}`;
const EM_CLOSE = `${MASK_OPEN}EM_CLOSE${MASK_CLOSE}`;
const EM_MASK = new RegExp(`${EM_OPEN}|${EM_CLOSE}`, 'g');
const CODE_MASK = new RegExp(`${MASK_OPEN}CODE_(\\d+)${MASK_CLOSE}`, 'g');
const MASK_CHARACTERS = new RegExp(`[${MASK_OPEN}${MASK_CLOSE}]`, 'g');

const CODE_OPEN = /<pre><code>/gi;
const CODE_CLOSE = /<\/code><\/pre>/gi;
const LINK_OPEN = /<a\s+href="([^"]*)"[^>]*>/gi;
const LINK_CLOSE = /<\/a>/gi;

/** A trailing entity a truncation cut short, such as the `&#3` left of `&#38;`. */
const PARTIAL_ENTITY = /&#?[0-9A-Za-z]*$/;

/** Everything up to the last line break before the first character that is not whitespace. */
const LEADING_BLANK_LINES = /^\s*[\r\n]/;

/**
 * Replace each `open … close` span, leftmost opener first and the nearest closer
 * after it, with `render(opener, inner)`. An opener with no closer after it ends
 * the scan — no later opener can find one either — so every search runs forward
 * once and a pass stays linear.
 */
function replaceSpans(
  text: string,
  open: RegExp,
  close: RegExp,
  render: (opener: RegExpExecArray, inner: string) => string,
): string {
  let out = '';
  let last = 0;
  open.lastIndex = 0;
  for (let opener = open.exec(text); opener; opener = open.exec(text)) {
    close.lastIndex = open.lastIndex;
    const closer = close.exec(text);
    if (!closer) break;
    out +=
      text.slice(last, opener.index) + render(opener, text.slice(open.lastIndex, closer.index));
    last = open.lastIndex = close.lastIndex;
  }
  return out + text.slice(last);
}

/**
 * Apply `rewrite` to the text up to its last `>`. No tag can close past that
 * point, so the rewrite never reads beyond it.
 */
function throughLastTag(text: string, rewrite: (head: string) => string): string {
  const end = text.lastIndexOf('>') + 1;
  return rewrite(text.slice(0, end)) + text.slice(end);
}

/** A tag: a `<`, then everything up to the nearest `>`. */
const TAG = /<[^>]+>/g;

/** A whole `<i>` or `</i>` tag. */
const ITALIC_TAG = /^<\/?i>$/i;

/**
 * Remove every tag. One pass is complete: a `<` the pass leaves is followed
 * directly by `>` or by no `>` at all, and removing a tag changes neither.
 */
function stripTags(text: string): string {
  return throughLastTag(text, (head) => head.replace(TAG, ''));
}

/**
 * {@link stripTags}, except that each `<i>` and `</i>` becomes one `*`. HN makes
 * italics only from text its author typed between asterisks, so this restores
 * what was typed; one pass stays complete, since a `*` is no part of a tag.
 */
function stripTagsKeepingItalics(text: string): string {
  return throughLastTag(text, (head) =>
    head.replace(TAG, (tag) => (ITALIC_TAG.test(tag) ? '*' : '')),
  );
}

/**
 * Render one link. HN cuts long link text to a prefix ending in `...`, and older
 * items encode `/` in the text but not the href, so the two are compared
 * decoded, with highlight markers set aside. When the text is the href, or a
 * `...`-cut prefix of it (less any entity the cut left partial), the href
 * renders alone, carrying the text's markers on the same characters. Any other
 * link renders as `text (href)`.
 *
 * The collapsed href goes back re-encoded (`&`, `<`, `>`), so the strip's one
 * decoding pass restores it exactly and its tag strip never reads it as markup.
 */
function renderLink(rawHref: string, rawText: string): string {
  const href = decodeHtmlEntities(rawHref);
  const markers: { at: number; marker: string }[] = [];
  let text = '';
  let from = 0;
  for (const match of rawText.matchAll(EM_MASK)) {
    text += decodeHtmlEntities(stripTags(rawText.slice(from, match.index)));
    markers.push({ at: text.length, marker: match[0] });
    from = match.index + match[0].length;
  }
  text += decodeHtmlEntities(stripTags(rawText.slice(from)));

  const prefix =
    text === href
      ? href
      : text.endsWith('...')
        ? text.slice(0, -3).replace(PARTIAL_ENTITY, '')
        : undefined;
  if (prefix === undefined || !href.startsWith(prefix)) return `${rawText} (${rawHref})`;

  let rendered = '';
  let cut = 0;
  for (const { at, marker } of markers) {
    const position = Math.min(at, prefix.length);
    rendered += href.slice(cut, position) + marker;
    cut = position;
  }
  rendered += href.slice(cut);
  return rendered.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * The strip both public entry points share; `keepEm` carries Algolia's highlight
 * markers through.
 *
 * The prose is trimmed while the code blocks are masked, so the trim never
 * reaches the indentation of a block that opens the body. Once the blocks are
 * back, only whole blank lines are dropped from the start. HN ends each block
 * with a line break, so whitespace at the end goes whatever it belongs to.
 *
 * Italics turn into asterisks only after the links render: a link whose text
 * is its own URL in italics still collapses to the bare URL.
 */
function toPlainText(html: string, keepEm: boolean): string {
  if (!html) return '';

  let text = html.replace(MASK_CHARACTERS, '');
  if (keepEm) text = text.replaceAll('<em>', EM_OPEN).replaceAll('</em>', EM_CLOSE);

  const codeBlocks: string[] = [];
  text = replaceSpans(text, CODE_OPEN, CODE_CLOSE, (_opener, code) => {
    codeBlocks.push(decodeHtmlEntities(code));
    return `${MASK_OPEN}CODE_${codeBlocks.length - 1}${MASK_CLOSE}`;
  });

  text = text.replace(/<p>/gi, '\n\n');
  text = throughLastTag(text, (head) =>
    replaceSpans(head, LINK_OPEN, LINK_CLOSE, (opener, inner) =>
      renderLink(opener[1] ?? '', inner),
    ),
  );
  text = decodeHtmlEntities(stripTagsKeepingItalics(text)).trim();
  text = text.replace(CODE_MASK, (_, i: string) => codeBlocks[Number(i)] ?? '');
  text = text.replace(LEADING_BLANK_LINES, '').trimEnd();

  return keepEm ? text.replaceAll(EM_OPEN, '<em>').replaceAll(EM_CLOSE, '</em>') : text;
}

/**
 * Strip an HN HTML body (`text`, `about`, and Algolia's `comment_text` /
 * `story_text`) to plain text: `<p>` becomes a blank line, code blocks are kept
 * verbatim, each link renders once as its full URL — or as `text (url)` when
 * the text is something else — each `<i>` and `</i>` becomes one `*`, other
 * tags are removed, and entities are decoded exactly once. Italics come back
 * as the `*…*` their author typed, so asterisks the author meant literally (HN
 * shows `\*` and `**` as `*`) read the same. Titles are not HTML, though some
 * arrive entity-encoded: they take {@link decodeHtmlEntities} alone and never
 * pass through here.
 */
export function stripHtml(html: string): string {
  return toPlainText(html, false);
}

/**
 * {@link stripHtml} for an Algolia highlight value as {@link HnService.search}
 * returns it, which is the field's HTML with `<em>` inserted around matched
 * terms: the `<em>…</em>` markers survive, including inside a link collapsed to
 * its href, and italics become `*` around them as they do in
 * {@link stripHtml}, so `<i><em>x</em></i>` reads `*<em>x</em>*`.
 */
export function stripHtmlPreservingEm(html: string): string {
  return toPlainText(html, true);
}

/** A numeric character reference, as {@link decodeHtmlEntities} reads one. */
const NUMERIC_REFERENCE = /&#(?:x([0-9a-fA-F]+)|(\d+));/y;

/** A marker Algolia puts around a matched term. */
const HIGHLIGHT_MARKER = /<\/?em>/y;

/** The numeric reference that starts at `at` in `text`, if one does. */
function numericReferenceAt(text: string, at: number): RegExpExecArray | null {
  if (text[at] !== '&') return null;
  NUMERIC_REFERENCE.lastIndex = at;
  return NUMERIC_REFERENCE.exec(text);
}

/** The character a numeric reference stands for. */
function referencedCharacter([, hex, dec = '']: RegExpExecArray): string {
  return fromCodePoint(hex ? parseInt(hex, 16) : parseInt(dec, 10));
}

/** Whether `text` reads `expected` from `at` once its numeric references are decoded. */
function readsAt(text: string, at: number, expected: string): boolean {
  let read = '';
  for (let i = at; read.length < expected.length && i < text.length; ) {
    const reference = numericReferenceAt(text, i);
    read += reference ? referencedCharacter(reference) : text[i];
    i += reference ? reference[0].length : 1;
  }
  return read.startsWith(expected);
}

/**
 * An Algolia highlight value with the numeric references Algolia decoded in it
 * put back as `raw`, the field it highlights, spells them. Algolia writes a
 * field's highlight with every numeric reference decoded (`&#60;` as `<`,
 * `&#x27;` as `'`) and every named one as typed, so a `<` an author typed as
 * `&#60;` reached {@link stripHtmlPreservingEm} looking like the start of a
 * tag, and an `&#38;lt;` was decoded twice. The result is `raw` with the
 * value's `<em>` and `</em>` markers where Algolia put them.
 *
 * One left-to-right walk of both strings. A `<em>` or `</em>` in the value is
 * a marker unless `raw` reads that same text there, as a body that typed
 * `&#60;em&#62;` does. A value that is not `raw` with its numeric references
 * decoded and markers added comes back as sent: Algolia changed something
 * else, so what `raw` reads under each marker is unknown, while the value as
 * sent strips as it always has.
 */
export function restoreNumericReferences(value: string, raw: string): string {
  // A field without a numeric reference held nothing for Algolia to decode.
  if (!raw.includes('&#')) return value;

  let restored = '';
  // `raw` before `copied` is already in `restored`.
  let copied = 0;
  let r = 0;
  for (let v = 0; v < value.length; ) {
    if (value[v] === '<') {
      HIGHLIGHT_MARKER.lastIndex = v;
      const marker = HIGHLIGHT_MARKER.exec(value)?.[0];
      if (marker && !readsAt(raw, r, marker)) {
        restored += raw.slice(copied, r) + marker;
        copied = r;
        v += marker.length;
        continue;
      }
    }
    const reference = numericReferenceAt(raw, r);
    if (reference) {
      const character = referencedCharacter(reference);
      if (!value.startsWith(character, v)) return value;
      v += character.length;
      r += reference[0].length;
    } else if (r < raw.length && value[v] === raw[r]) {
      v++;
      r++;
    } else {
      return value;
    }
  }
  return r === raw.length ? restored + raw.slice(copied) : value;
}

/** Normalize empty URL strings to undefined. */
export function normalizeUrl(url?: string | null): string | undefined {
  return url?.trim() || undefined;
}

/**
 * Extract the bare hostname (lowercased, leading `www.` stripped) from a URL.
 * Returns undefined for missing or unparseable URLs.
 */
export function extractDomain(url: string | undefined): string | undefined {
  if (!url) return;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return;
  }
}

/**
 * Convert a validated ISO 8601 date bound to its exact instant in Unix
 * milliseconds. A date-time without a `Z` or `±hh:mm` offset is read as UTC —
 * the same as a date-only value, and unlike JS's own parsing, which reads it in
 * the host's local time zone.
 */
export function dateBoundToEpochMs(bound: string): number {
  const offsetless = bound.includes('T') && !/(?:Z|[+-]\d{2}:\d{2})$/.test(bound);
  return Date.parse(offsetless ? `${bound}Z` : bound);
}

/**
 * Convert a validated ISO 8601 date bound to Unix seconds, read as
 * {@link dateBoundToEpochMs} reads it.
 *
 * A fractional second rounds down by default, which suits an exclusive start.
 * An exclusive end over whole-second timestamps passes `'ceil'`: an end at
 * `10:00:00.5` must still admit an item created at `10:00:00`.
 */
export function dateBoundToEpochSeconds(
  bound: string,
  rounding: 'floor' | 'ceil' = 'floor',
): number {
  return Math[rounding](dateBoundToEpochMs(bound) / 1000);
}

/**
 * The exclusive `created_at_i` bounds a search sends to Algolia, in Unix
 * seconds: the start rounded down and the end rounded up, as
 * {@link dateBoundToEpochSeconds} describes. A bound left unset is absent. The
 * request and the tool's echo of its criteria both read this one conversion.
 */
export function dateRangeToEpochSeconds(range: {
  start?: string | undefined;
  end?: string | undefined;
}): { start?: number; end?: number } {
  return {
    ...(range.start ? { start: dateBoundToEpochSeconds(range.start) } : {}),
    ...(range.end ? { end: dateBoundToEpochSeconds(range.end, 'ceil') } : {}),
  };
}

/**
 * A Unix timestamp in seconds as whole-second ISO 8601 UTC, e.g.
 * `2024-05-05T08:00:00Z`. Sub-second inputs truncate toward zero so the result
 * never emits fractional milliseconds.
 */
export function isoSeconds(seconds: number): string {
  return new Date(Math.trunc(seconds) * 1000).toISOString().replace('.000Z', 'Z');
}

/**
 * One slot of a {@link HnService.fetchItems} batch, in input order.
 *
 * - `item` — HN returned the item. It may be dead or deleted; callers filter.
 * - `absent` — HN answered `null`: no item exists under this ID.
 * - `failed` — the fetch failed after retries, the batch's deadline cut it, or
 *   it never started because an earlier slot was rate-limited or the deadline
 *   had passed. `error` is the classified failure. A later call may succeed, so
 *   a caller reports the ID rather than dropping it.
 */
export type ItemSlot =
  | { kind: 'item'; id: number; item: HnItem }
  | { kind: 'absent'; id: number }
  | { kind: 'failed'; id: number; error: unknown };

type FailedSlot = Extract<ItemSlot, { kind: 'failed' }>;

/**
 * The slots of a page that answered but hold nothing to show, by kind:
 * `deleted` (an item flagged both deleted and dead counts here, once),
 * `dead`, and `missing` (HN answered `null`). Failed fetches are never counted.
 */
export interface OmittedCounts {
  dead: number;
  deleted: number;
  missing: number;
}

/** One settled page: see {@link settlePage}. */
export interface SettledPage {
  /** The IDs whose fetch failed, in input order. */
  failedIds: number[];
  /** The live items, in input order: `live` without the slot indexes. */
  items: HnItem[];
  /**
   * Each live item, in input order, with `slot`, its index in the slots
   * passed: its position in the requested window, counted before anything
   * dropped.
   */
  live: { item: HnItem; slot: number }[];
  omitted: OmittedCounts;
}

/**
 * Settle one page of a batch for the paged tools: the live items in input
 * order with their slot indexes, the IDs whose fetch failed, and how many
 * dead, deleted, and absent slots dropped out, by kind. Every slot is exactly
 * one of live, omitted, or failed. When every slot failed, throws the page's
 * dominant cause ({@link pageFailure}), since an empty success would read as a
 * page with nothing on it.
 */
export function settlePage(slots: readonly ItemSlot[]): SettledPage {
  const live: SettledPage['live'] = [];
  const failed: FailedSlot[] = [];
  const omitted: OmittedCounts = { deleted: 0, dead: 0, missing: 0 };
  for (const [slotIndex, slot] of slots.entries()) {
    if (slot.kind === 'failed') {
      failed.push(slot);
    } else if (slot.kind === 'absent') {
      omitted.missing++;
    } else if (slot.item.deleted) {
      omitted.deleted++;
    } else if (slot.item.dead) {
      omitted.dead++;
    } else {
      live.push({ item: slot.item, slot: slotIndex });
    }
  }
  if (failed.length > 0 && failed.length === slots.length) throw pageFailure(failed);
  return {
    items: live.map(({ item }) => item),
    live,
    failedIds: failed.map((slot) => slot.id),
    omitted,
  };
}

/**
 * The words for a page's {@link OmittedCounts}: `total`, and `kinds` listing
 * each nonzero kind as `{n} {kind}` in the order deleted, dead, missing, joined
 * by `, ` (`2 deleted, 1 dead`). Undefined when nothing was omitted.
 */
export function describeOmitted(
  omitted: OmittedCounts,
): { total: number; kinds: string } | undefined {
  const counts = [
    [omitted.deleted, 'deleted'],
    [omitted.dead, 'dead'],
    [omitted.missing, 'missing'],
  ] as const;
  const nonzero = counts.filter(([n]) => n > 0);
  if (nonzero.length === 0) return;
  return {
    total: nonzero.reduce((sum, [n]) => sum + n, 0),
    kinds: nonzero.map(([n, kind]) => `${n} ${kind}`).join(', '),
  };
}

/**
 * The sentence a notice adds when a batch dropped items:
 * `{total} of the {slotCount} {unit}(s) {place} {is|are} omitted: {kinds}.`
 * Undefined when nothing was omitted. `unit` is singular; `place` names what
 * the batch covers (`on this page`, `in this poll`).
 */
export function omittedSentence(
  omitted: OmittedCounts,
  slotCount: number,
  unit: string,
  place: string,
): string | undefined {
  const dropped = describeOmitted(omitted);
  return (
    dropped &&
    `${dropped.total} of the ${slotCount} ${unit}${slotCount === 1 ? '' : 's'} ${place} ${dropped.total === 1 ? 'is' : 'are'} omitted: ${dropped.kinds}.`
  );
}

/** The cause of a fetch the upstream never answered. */
const NO_ANSWER = Symbol('no answer');

/**
 * What a failed slot says about the upstream: the contract reason it answered
 * with (`upstream_unavailable`, `upstream_html`, …), or {@link NO_ANSWER} for a
 * `Timeout` — an exhausted ladder, or a fetch the deadline cut or left
 * unstarted — and for the reason-less `ServiceUnavailable` a connection failure
 * leaves. Any other value is a cause of its own.
 */
function causeOf(error: unknown): unknown {
  if (!(error instanceof McpError)) return error;
  if (error.code === JsonRpcErrorCode.Timeout) return NO_ANSWER;
  const reason = error.data?.reason;
  if (typeof reason === 'string') return reason;
  return error.code === JsonRpcErrorCode.ServiceUnavailable ? NO_ANSWER : error;
}

/**
 * The error a page whose every slot failed throws: its dominant cause. A
 * rate-limited slot comes first — the batch stopped on it, and its `retryAfter`
 * is the caller's next move. Otherwise the most frequent cause wins, ties going
 * to the earliest slot's: a declared upstream reason throws that slot's error
 * unchanged, and no answer throws `upstream_no_response` (`Timeout`), carrying
 * the items on the page and how many of them the call's time budget cut or left
 * unstarted. Its recovery comes from each tool's contract, which names that
 * tool's own page-size input.
 */
function pageFailure(failed: readonly FailedSlot[]): unknown {
  const rateLimit = failed.find((slot) => isRateLimited(slot.error));
  if (rateLimit) return rateLimit.error;

  const causes = new Map<unknown, { count: number; first: unknown }>();
  for (const { error } of failed) {
    const key = causeOf(error);
    const cause = causes.get(key);
    if (cause) cause.count++;
    else causes.set(key, { count: 1, first: error });
  }
  /** A map iterates in first-seen order, so the strict comparison keeps the earliest of a tie. */
  const [key, { count, first }] = [...causes].reduce((best, entry) =>
    entry[1].count > best[1].count ? entry : best,
  );
  if (key !== NO_ANSWER) return first;

  const itemCount = failed.length;
  const budgetCut = failed.filter((slot) => isDeadlineCut(slot.error)).length;
  const budget = `${budgetCut} cut by this call's ${CALL_BUDGET_MS / 1000}-second time budget`;
  /** No answer can win while other slots answered with an error; the message then counts only the unanswered ones. */
  const message =
    count === itemCount
      ? `The HN API did not answer for any item on this page (${itemCount} item${itemCount === 1 ? '' : 's'}, ${budget}).`
      : `The HN API did not answer for ${count} of the ${itemCount} items on this page and answered the rest with an error (${budget}).`;
  return timeout(
    message,
    { reason: 'upstream_no_response', itemCount, budgetCut },
    { cause: first },
  );
}

/** True for a classified rate-limit error (HTTP 429, or HTTP 403 from Algolia) `getJson` throws once retries are spent or the wait outlasts them. */
export function isRateLimited(err: unknown): err is McpError {
  return err instanceof McpError && err.data?.reason === 'upstream_rate_limited';
}

/**
 * True for a failure a deadline caused: a retry ladder it cut short
 * (`retry_deadline_exceeded`) or a {@link HnService.fetchItems} slot it left
 * unstarted (`deadline_exceeded`). A hung fetch whose whole ladder ran out
 * before the deadline is an ordinary `Timeout`, not a cut.
 */
export function isDeadlineCut(err: unknown): err is McpError {
  return (
    err instanceof McpError &&
    err.code === JsonRpcErrorCode.Timeout &&
    (err.data?.reason === 'retry_deadline_exceeded' || err.data?.reason === 'deadline_exceeded')
  );
}

/**
 * The sentence, leading space included, a paged tool's failure notice adds when
 * the call's time budget cut some of the failed `slots`; empty when it cut none.
 */
export function timeBudgetCutSentence(slots: readonly ItemSlot[]): string {
  const failed = slots.filter((slot) => slot.kind === 'failed');
  const cut = failed.filter((slot) => isDeadlineCut(slot.error)).length;
  if (cut === 0) return '';
  const which = cut < failed.length ? `${cut} of them` : failed.length === 1 ? 'it' : 'they';
  return ` This call's ${CALL_BUDGET_MS / 1000}-second time budget ran out before ${which} loaded.`;
}

/**
 * Whole non-negative seconds from an error's `data.retryAfter`, or `undefined`
 * when absent or not a finite non-negative number.
 */
function retryAfterSeconds(error: McpError | undefined): number | undefined {
  const value = error?.data?.retryAfter;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
  const seconds = Math.ceil(value);
  return seconds === 0 ? 0 : seconds;
}

function formatSeconds(seconds: number): string {
  return `${seconds} second${seconds === 1 ? '' : 's'}`;
}

/**
 * A 429's `Retry-After` (`data.retryAfter`, whole seconds), worded for a
 * notice (`1 second`, `120 seconds`, or `several seconds` when absent).
 */
export function waitFor(rateLimit: McpError | undefined): string {
  const retryAfter = retryAfterSeconds(rateLimit);
  return retryAfter !== undefined ? formatSeconds(retryAfter) : 'several seconds';
}

/**
 * The sentence, leading space included, a failure notice adds before it suggests
 * a retry when a 429 failed some of the `slots`; empty when none did. It names
 * the first throttled slot's wait, as {@link pageFailure} does for a page with
 * nothing to return.
 */
export function rateLimitSentence(slots: readonly ItemSlot[]): string {
  const rateLimit = slots
    .map((slot) => (slot.kind === 'failed' ? slot.error : undefined))
    .find(isRateLimited);
  return rateLimit
    ? ` The HN API is rate-limiting this server: wait ${waitFor(rateLimit)} before retrying.`
    : '';
}

/** Detect HTML error bodies returned by upstream APIs under rate limiting or maintenance. */
function isHtmlErrorBody(text: string): boolean {
  return /^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text);
}

/**
 * Parse an HN/Algolia JSON body. Both ways a 200 response can still be unusable
 * — an HTML error page (common during upstream rate limiting) and a body that
 * is not JSON at all — throw a classified error rather than a raw `SyntaxError`,
 * whose message quotes the offending body back at the client.
 */
function parseJsonBody<T>(text: string, upstream: string): T {
  if (isHtmlErrorBody(text)) {
    throw serviceUnavailable(`${upstream} returned HTML instead of JSON — likely rate-limited.`, {
      upstream,
      reason: 'upstream_html',
      recovery: {
        hint: `${upstream} appears to be rate-limited or in maintenance. Retry after a brief delay.`,
      },
    });
  }
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    throw serviceUnavailable(
      `${upstream} returned a body that is not JSON.`,
      {
        upstream,
        reason: 'upstream_malformed',
        recovery: {
          hint: `${upstream} answered 200 with a body that is not its API response. Retry after a brief delay; no input change helps while the upstream is serving something else.`,
        },
      },
      { cause: err },
    );
  }
}

/**
 * Map an upstream HTTP status onto a contract reason, its JSON-RPC code, and
 * the agent's next move. Three buckets: 429 — and Algolia's 403, which HN
 * Search serves on burst traffic instead of 429 — is a pacing problem; 408 and
 * 5xx are transient upstream failures; and every other 4xx means the request
 * itself was rejected and will be rejected again unchanged.
 *
 * The code travels with the reason rather than being taken from the framework's
 * finer-grained status ladder, so each reason surfaces exactly the code its
 * tools declare in `errors[]`. That ladder would otherwise split one reason
 * across several codes — HN answers an unknown path with 401, and a 408 or 504
 * would arrive as `Timeout`, blurring "this server's own fetch timed out" with
 * an upstream that answered with an error status. The exact status stays on
 * `data.status`.
 *
 * A `Retry-After` wait in whole non-negative seconds, which `fetchWithTimeout`
 * parses from either RFC 9110 form (delta-seconds or HTTP-date) onto the cause,
 * is copied to `data.retryAfter` and named in the hint, so the caller can wait
 * exactly the interval the upstream asked for. Algolia's 403 is not retried
 * (its underlying code is `Forbidden`, outside `withRetry`'s transient set),
 * and its hint adds the caveat that persisting for several minutes may mean
 * the address is blocked.
 */
function upstreamFailureFor(upstream: string, status: number, cause: McpError): McpError {
  const isAlgoliaBurstLimit = upstream === 'Algolia' && status === 403;
  if (status === 429 || isAlgoliaBurstLimit) {
    const retryAfter = retryAfterSeconds(cause);
    const wait = retryAfter !== undefined ? formatSeconds(retryAfter) : undefined;
    const baseHint = wait
      ? `${upstream} is rate-limiting this server and asked it to retry after ${wait}. Wait that long before retrying the same call, and reduce how often it is called.`
      : `${upstream} is rate-limiting this server. Wait several seconds before retrying the same call, and reduce how often it is called.`;
    const hint = isAlgoliaBurstLimit
      ? `${baseHint} If this continues for several minutes, this server's address may be blocked — changing the input will not help.`
      : baseHint;
    return rateLimited(
      `${upstream} returned HTTP ${status}.`,
      {
        upstream,
        status,
        reason: 'upstream_rate_limited',
        ...(retryAfter !== undefined && { retryAfter }),
        recovery: { hint },
      },
      { cause },
    );
  }
  if (status === 408 || status >= 500) {
    return serviceUnavailable(
      `${upstream} returned HTTP ${status}.`,
      {
        upstream,
        status,
        reason: 'upstream_unavailable',
        recovery: {
          hint:
            status === 408
              ? `${upstream} timed out waiting for the request. Retry after a short delay — no input change helps.`
              : `${upstream} is failing or in maintenance. Retry after a short delay — no input change helps while the upstream is down.`,
        },
      },
      { cause },
    );
  }
  return invalidParams(
    `${upstream} returned HTTP ${status}.`,
    {
      upstream,
      status,
      reason: 'upstream_rejected',
      recovery: {
        hint: `${upstream} rejected the request as malformed. Check the tool input values against the schema; retrying the same input fails identically.`,
      },
    },
    { cause },
  );
}

/**
 * Translate `fetchWithTimeout`'s raw non-2xx throw into a classified error
 * carrying `reason` and `recovery.hint`, matching the shape `parseJsonBody`
 * already produces for HTML error bodies.
 *
 * Wraps *outside* `withRetry` so the framework's own classification is left
 * untouched: retry eligibility (408, 429, and 5xx retry; 403 does not),
 * `Retry-After` honoring, timeouts, and caller aborts all resolve against the
 * original error, and only HTTP-status failures (`errorSource: 'FetchHttpError'`)
 * are rewritten. The message drops the upstream URL and the verbatim response
 * body, which stay on the `cause` chain for server-side logs.
 *
 * A retry deadline that cuts the ladder short ends it with its own `Timeout`,
 * the last attempt's failure as its cause. When that attempt failed on an HTTP
 * status, the status is classified as an exhausted ladder's would be: a 429
 * still reads as `upstream_rate_limited`, so a batch stops on it, and a 408 or
 * 5xx still reads as `upstream_unavailable`.
 */
async function withUpstreamHttpErrors<T>(upstream: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const failure =
      err instanceof McpError && err.data?.reason === 'retry_deadline_exceeded' ? err.cause : err;
    if (!(failure instanceof McpError) || failure.data?.errorSource !== 'FetchHttpError') throw err;
    const status = failure.data.status;
    if (typeof status !== 'number') throw err;

    throw upstreamFailureFor(upstream, status, failure);
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** Every field Algolia highlights that a hit also carries as stored, under the same name. */
const HIGHLIGHTED_FIELDS = [
  'title',
  'url',
  'author',
  'comment_text',
  'story_text',
  'story_title',
] as const satisfies readonly (keyof NonNullable<AlgoliaHit['_highlightResult']>)[];

export class HnService {
  private readonly concurrencyLimit: number;

  /**
   * Names this server, at the version it advertises, to the HN API and
   * Algolia, in place of the runtime's default client string.
   */
  private readonly userAgent =
    `hn-mcp-server/${config.mcpServerVersion} (+https://github.com/cyanheads/hn-mcp-server)`;

  constructor(concurrencyLimit: number) {
    this.concurrencyLimit = concurrencyLimit;
  }

  /**
   * GET a JSON document from an upstream, with retries around the full
   * fetch-and-parse pipeline and both failure shapes — non-2xx status and
   * HTML-instead-of-JSON — classified onto a contract reason. Every attempt
   * sends this server's `User-Agent`.
   *
   * `deadline`, a `Date.now()` instant, bounds every attempt and backoff
   * together; past it the call fails with a `Timeout` whose `data.reason` is
   * `retry_deadline_exceeded`, unless the last attempt failed on an HTTP
   * status, which keeps its contract reason. A caller abort still wins over it.
   *
   * An attempt keeps its full request timeout even with less of the deadline
   * left: the deadline's own signal then ends it, so a cut always reads as the
   * deadline's rather than racing an attempt timer set to the same instant.
   */
  private getJson<T>(
    upstream: string,
    operation: string,
    url: string | URL,
    ctx: Context,
    deadline?: number,
  ): Promise<T> {
    return withUpstreamHttpErrors(upstream, () =>
      withRetry(
        async ({ signal }) => {
          const res = await fetchWithTimeout(url, REQUEST_TIMEOUT_MS, ctx, {
            signal,
            headers: { 'User-Agent': this.userAgent },
          });
          return parseJsonBody<T>(await res.text(), upstream);
        },
        {
          operation,
          context: ctx,
          signal: ctx.signal,
          ...(deadline !== undefined && { deadlineMs: Math.max(0, deadline - Date.now()) }),
        },
      ),
    );
  }

  /**
   * Fetch a single item by ID. Returns null when HN reports the item is missing.
   * `deadline` bounds its retries as in {@link HnService.getJson}.
   */
  fetchItem(id: number, ctx: Context, deadline?: number): Promise<HnItem | null> {
    return this.getJson('HN API', 'hn.fetchItem', `${HN_API}/item/${id}.json`, ctx, deadline);
  }

  /**
   * Fetch a user profile by username. Returns null when the user does not exist.
   * The username is percent-encoded as a single path segment — an unencoded
   * value containing `/` or dot-segments would otherwise escape the `/user/`
   * route and resolve to a different Firebase resource. `deadline` bounds its
   * retries as in {@link HnService.getJson}.
   */
  fetchUser(username: string, ctx: Context, deadline?: number): Promise<HnUser | null> {
    return this.getJson(
      'HN API',
      'hn.fetchUser',
      `${HN_API}/user/${encodeURIComponent(username)}.json`,
      ctx,
      deadline,
    );
  }

  /**
   * Fetch a feed's ID array. Throws on upstream failure after retries.
   * `deadline` bounds its retries as in {@link HnService.getJson}.
   */
  fetchFeed(type: HnFeedType, ctx: Context, deadline?: number): Promise<number[]> {
    const endpoint = type === 'jobs' ? 'jobstories' : `${type}stories`;
    return this.getJson('HN API', 'hn.fetchFeed', `${HN_API}/${endpoint}.json`, ctx, deadline);
  }

  /**
   * Batch-fetch items with concurrency limiting: one {@link ItemSlot} per ID,
   * in input order. A per-item failure after exhausted retries fills a
   * `failed` slot, so one bad item does not fail the batch. Two failures are
   * not per-item:
   *
   * - A caller abort rethrows, ending the batch instead of spending the rest of
   *   the ID list on fetches nobody is waiting for — including one that lands
   *   during a retry's backoff, which surfaces as the raw abort reason.
   * - An `upstream_rate_limited` failure stops the batch. Fetches already in
   *   flight settle, and every slot not yet started is reported `failed` with
   *   that error, rather than each running its own retry ladder against a
   *   throttled upstream.
   *
   * With a `deadline` (a `Date.now()` instant), a fetch still retrying when it
   * passes fails its slot with a `Timeout` instead of finishing its ladder, and
   * no fetch starts past it: every slot not yet started is reported `failed`
   * with one `Timeout` (`data.reason: 'deadline_exceeded'`), or with the rate
   * limit when one also stopped the batch. {@link isDeadlineCut} tells both
   * kinds of cut slot from an ordinary failure.
   */
  async fetchItems(ids: readonly number[], ctx: Context, deadline?: number): Promise<ItemSlot[]> {
    const slots = new Array<ItemSlot | undefined>(ids.length);
    let rateLimit: McpError | undefined;
    let next = 0;
    const pastDeadline = () => deadline !== undefined && Date.now() >= deadline;

    const worker = async () => {
      while (!rateLimit && !pastDeadline() && next < ids.length) {
        const i = next++;
        const id = ids[i];
        if (id == null) continue;
        try {
          const item = await this.fetchItem(id, ctx, deadline);
          slots[i] = item ? { kind: 'item', id, item } : { kind: 'absent', id };
        } catch (error) {
          if (
            ctx.signal.aborted ||
            (error instanceof McpError && error.code === JsonRpcErrorCode.RequestCancelled)
          ) {
            throw error;
          }
          slots[i] = { kind: 'failed', id, error };
          if (isRateLimited(error)) rateLimit ??= error;
          ctx.log.warning('Batch item fetch failed after retries', {
            id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    };

    const workerCount = Math.min(this.concurrencyLimit, ids.length);
    await Promise.all(Array.from({ length: workerCount }, worker));

    const skipped = ids.length - next;
    let unstarted = rateLimit;
    if (skipped > 0 && rateLimit) {
      ctx.log.warning('Batch stopped: upstream rate-limited, remaining items not fetched', {
        skipped,
      });
    } else if (skipped > 0) {
      unstarted = timeout('The time budget ran out before this item was fetched.', {
        reason: 'deadline_exceeded',
        recovery: {
          hint: "The HN API was too slow to answer within this call's time budget. Retry the same call after a short delay.",
        },
      });
      ctx.log.warning('Batch stopped: time budget spent, remaining items not fetched', {
        skipped,
      });
    }
    return ids.map((id, i) => slots[i] ?? { kind: 'failed', id, error: unstarted });
  }

  /**
   * Search HN via Algolia. Throws on upstream failure after retries. An omitted
   * `query` sends no `query` param, making a filter-only search; the tags are
   * comma-joined, which Algolia ANDs. Both date bounds are exclusive. When
   * `restrictSearchableAttributes` is non-empty, it is comma-joined onto
   * Algolia's `restrictSearchableAttributes` param.
   *
   * `parentId` goes out as the numeric filter `parent_id=<id>`, first among
   * them. Algolia's API page lists only `created_at_i`, `points`, and
   * `num_comments` as numeric fields, but the HN index honors `parent_id`, which
   * only comment records carry. A numeric field the index lacks matches nothing
   * rather than failing, so if Algolia ever drops it, parentId searches come
   * back empty, not as an error.
   *
   * A query is sent with `getRankingInfo=1`, without which Algolia leaves
   * `parsedQuery` out. A caller checks it for `""`: Algolia found no term in the
   * query, and the response is the filters' own result. When `urlAlone` is true
   * alongside a query, `typoTolerance=false` and `queryType=prefixNone` are also
   * sent so URL lookups do not match near-miss digits or longer prefix words.
   * When `prefixNone` is true without `urlAlone`, only `queryType=prefixNone` is
   * sent, keeping typo tolerance on while preventing single-letter prefix
   * expansion on the last term.
   *
   * Each highlight value that lines up with the hit's own copy of its field
   * comes back with the numeric references Algolia decoded in it put back from
   * that copy ({@link restoreNumericReferences}), so it reads as that field with
   * `<em>` markers added. A value that does not line up stays as Algolia sent it.
   */
  async search(
    params: {
      query?: string | undefined;
      urlAlone?: boolean | undefined;
      prefixNone?: boolean | undefined;
      restrictSearchableAttributes?: readonly string[] | undefined;
      tags?: string | undefined;
      author?: string | undefined;
      storyId?: number | undefined;
      parentId?: number | undefined;
      sort: 'relevance' | 'date';
      dateRange?: { start?: string | undefined; end?: string | undefined } | undefined;
      minPoints?: number | undefined;
      minComments?: number | undefined;
      count: number;
      page: number;
    },
    ctx: Context,
  ): Promise<AlgoliaResponse> {
    const endpoint = params.sort === 'date' ? 'search_by_date' : 'search';
    const url = new URL(`${ALGOLIA_API}/${endpoint}`);

    if (params.query != null) {
      url.searchParams.set('query', params.query);
      url.searchParams.set('getRankingInfo', '1');
      if (params.urlAlone) {
        url.searchParams.set('typoTolerance', 'false');
        url.searchParams.set('queryType', 'prefixNone');
      } else if (params.prefixNone) {
        url.searchParams.set('queryType', 'prefixNone');
      }
    }
    if (params.restrictSearchableAttributes?.length) {
      url.searchParams.set(
        'restrictSearchableAttributes',
        params.restrictSearchableAttributes.join(','),
      );
    }
    url.searchParams.set('hitsPerPage', String(params.count));
    url.searchParams.set('page', String(params.page));

    const tagParts: string[] = [];
    if (params.tags) tagParts.push(params.tags);
    if (params.author) tagParts.push(`author_${params.author}`);
    if (params.storyId != null) tagParts.push(`story_${params.storyId}`);
    if (tagParts.length) url.searchParams.set('tags', tagParts.join(','));

    const numericFilters: string[] = [];
    if (params.parentId != null) numericFilters.push(`parent_id=${params.parentId}`);
    if (params.minPoints != null) numericFilters.push(`points>=${params.minPoints}`);
    if (params.minComments != null) numericFilters.push(`num_comments>=${params.minComments}`);
    const bounds = params.dateRange ? dateRangeToEpochSeconds(params.dateRange) : {};
    if (bounds.start != null) numericFilters.push(`created_at_i>${bounds.start}`);
    if (bounds.end != null) numericFilters.push(`created_at_i<${bounds.end}`);
    if (numericFilters.length) url.searchParams.set('numericFilters', numericFilters.join(','));

    const response = await this.getJson<AlgoliaResponse>('Algolia', 'hn.search', url, ctx);
    for (const hit of response.hits) {
      for (const field of HIGHLIGHTED_FIELDS) {
        const highlight = hit._highlightResult?.[field];
        const raw = hit[field];
        if (highlight && typeof raw === 'string') {
          highlight.value = restoreNumericReferences(highlight.value, raw);
        }
      }
    }
    return response;
  }
}

// ---------------------------------------------------------------------------
// Init / accessor
// ---------------------------------------------------------------------------

let _service: HnService | undefined;

export function initHnService(): void {
  const { concurrencyLimit, excerptView } = getServerConfig();
  _service = new HnService(concurrencyLimit);
  logger.info(
    'HN service initialized',
    requestContextService.createRequestContext({
      operation: 'initHnService',
      additionalContext: { excerptView },
    }),
  );
}

export function getHnService(): HnService {
  if (!_service) throw new Error('HnService not initialized — call initHnService() in setup()');
  return _service;
}
