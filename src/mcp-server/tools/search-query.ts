/**
 * @fileoverview The `query` hn_search_content sends to Algolia, built from the
 * caller's in a fixed order, with a record of every rewrite and search-syntax
 * note: classify the query as a URL alone or not, drop a URL's scheme and
 * `www.`, spell a URL's non-ASCII characters or parentheses the other way as a
 * suggestion to search too, send paired double quotation marks as `"`, drop a
 * hyphen glued to punctuation, measure the result in UTF-8 bytes, and outside
 * a URL alone detect a trailing single ASCII letter (prefix-none exception),
 * `&`/`/` compounds with a single-character side, and standalone uppercase
 * Boolean operators (`OR`, `AND`, `NOT`). Each step reads characters as the
 * earlier steps left them, which is how Algolia will receive them. Also reads
 * the words and phrases Algolia excluded from the `parsedQuery` it returns.
 * @module mcp-server/tools/search-query
 */

/** Algolia rejects a `query` longer than this many UTF-8 bytes. */
export const QUERY_MAX_BYTES = 512;

/** Uppercase Boolean operator words Algolia searches as required terms. */
export type BooleanOperator = 'OR' | 'AND' | 'NOT';

/** A hyphen dropped from the query, located in the query as passed in. */
export interface DroppedHyphen {
  /** The punctuation before the hyphen, the hyphen, and the run of letters, marks, and numbers after it, as passed in: `=-TLCGUpoD6c`. */
  excerpt: string;
  /** The hyphen's UTF-16 offset in the query as passed in. */
  index: number;
}

/** The query Algolia receives and the rewrites and notes derived from it. */
export interface PreparedQuery {
  /** Standalone uppercase Boolean operators outside double quotes and `urlAlone`, deduplicated in query order. */
  booleanOperators: BooleanOperator[];
  /** UTF-8 length of `query`, the measure Algolia holds to {@link QUERY_MAX_BYTES}. */
  bytes: number;
  /** Unquoted positive `&`/`/` alphanumeric compounds with at least one single-character side, outside `urlAlone`, deduplicated case-insensitively in query order. */
  compounds: string[];
  /** Hyphens dropped because punctuation precedes them and a letter, mark, or number follows, in query order. */
  droppedHyphens: DroppedHyphen[];
  /** The scheme and `www.` dropped from a URL alone, as passed in. */
  droppedPrefix?: string;
  /** Pairs of double quotation marks sent as `"`, counting a pair only when one of its marks changed. */
  mappedQuotePairs: number;
  /**
   * A URL alone, prefix dropped, with the non-ASCII characters and parentheses
   * after its host spelled the other way: decoded when it holds percent-escapes
   * of them; else its non-ASCII characters encoded as UTF-8 with uppercase hex,
   * and its parentheses too when it holds no non-ASCII character. Algolia
   * indexes the two spellings as different words, and either may be the one a
   * submission was stored under. Absent when nothing would change, when the
   * URL holds an escape that is not UTF-8 or a lone surrogate, or when the
   * spelling, prepared as a query, would be over {@link QUERY_MAX_BYTES}.
   */
  otherSpelling?: string;
  /**
   * Whether the prepared query (outside `urlAlone`) ends in a single unquoted
   * positive ASCII letter so the caller should disable prefix matching
   * (`queryType=prefixNone`) while keeping typo tolerance on.
   */
  prefixNone: boolean;
  /** The string Algolia receives. */
  query: string;
  /**
   * Whether the caller's query is a URL alone: no whitespace, and either a
   * dropped `http://`, `https://`, or `www.` prefix (with characters after it)
   * or a dotted host followed by `/`.
   */
  urlAlone: boolean;
}

/** A URL's scheme and `www.`, or a bare leading `www.`. Anchored, so it reads a fixed-length prefix at most. */
const URL_PREFIX = /^(?:https?:\/\/(?:www\.)?|www\.)/i;

/** The characters of a host: letters, marks, numbers, hyphens, and the dots between its labels. */
const HOST_CHARS = /^[\p{L}\p{M}\p{N}.-]+$/u;

/** A DNS top-level label carries at least one letter (rejecting version strings like `v1.2/foo`). */
const HAS_LETTER = /\p{L}/u;

/** A dotted-quad IPv4 host (`1.2.3.4`), accepted beside DNS names without a letter TLD. */
const IPV4_HOST =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Percent-escapes the other spelling decodes: parentheses, and runs of bytes from 0x80 up, which spell non-ASCII characters in UTF-8. */
const ENCODED_TARGETS = /%2[89]|(?:%[89a-f][0-9a-f])+/gi;

/** Every non-ASCII code point, which the other spelling encodes. */
const NON_ASCII = /\P{ASCII}/gu;

/** Parentheses, which the other spelling encodes only in a URL with no non-ASCII character. */
const PARENTHESES = /[()]/g;

/** Marks that open a pair: `"`, `“ „ ‟` (U+201C, U+201E, U+201F), `« »`, `⹂` (U+2E42), `〝` (U+301D), and `＂` (U+FF02). */
const QUOTE_OPENERS = new Set('"“„‟«»⹂〝＂');

/** Marks that close the pair the last opener began: `"`, `” “` (U+201D, U+201C), `» «`, `〞 〟` (U+301E, U+301F), and `＂` (U+FF02). */
const QUOTE_CLOSERS = new Set('"”“»«〞〟＂');

/** Punctuation, math and modifier symbols, and format characters: a hyphen after one is read as excluding the word that follows. */
const SEPARATOR = /^[\p{P}\p{Sm}\p{Sk}\p{Cf}]$/u;

/** Members of {@link SEPARATOR} that Algolia keeps in the word, or reads as a phrase quote, so a hyphen after them is no exclusion. */
const NOT_SEPARATORS = new Set(`#'.+"-’`);

/** What may follow a hyphen for it to exclude a word: a letter, mark, or number. */
const WORD_CHAR = /^[\p{L}\p{M}\p{N}]$/u;

/** Characters immediately before a trailing ASCII letter that prevent the single-letter prefix exception. */
const NON_PREFIX_BEFORE = /^[\p{L}\p{M}\p{N}+#'’]$/u;

/** Non-ASCII whitespace test used when the ASCII fast-path does not apply. */
const WHITESPACE = /^\s$/u;

/** Combining mark test used to count base characters in a compound part. */
const MARK = /^\p{M}$/u;

/** Opening wrappers stripped around a candidate `&`/`/` compound token. */
const COMPOUND_LEAD_WRAP = new Set('([{');

/** Closing and sentence punctuation stripped around a candidate `&`/`/` compound token. */
const COMPOUND_TRAIL_WRAP = new Set(')]}!?,;:.');

const utf8Encoder = new TextEncoder();

/** Non-fatal, and keeping a leading BOM, so a decode-encode round trip changes the bytes exactly when they are not UTF-8. */
const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true });

/**
 * Turn the caller's `query` into the string Algolia receives, in this order:
 * classify it as a URL alone (no whitespace, and starting with `http://`,
 * `https://`, or `www.` in any case with characters after it, or with a dotted
 * host followed by `/`); drop a URL alone's scheme and `www.`; build the URL
 * alone's other spelling from that, kept only when searching it would pass the
 * byte limit; outside a URL alone, send paired double quotation marks as `"`
 * unless they sit inside or cross a straight-quoted pair; in any query, drop
 * each hyphen that follows punctuation and precedes a letter, mark, or number;
 * then measure the bytes. Never throws.
 */
export function prepareQuery(typed: string): PreparedQuery {
  const rewritten = rewrite(typed);
  const respelled = rewritten.urlAlone ? respell(rewritten.unprefixed) : undefined;
  const otherSpelling =
    respelled != null && byteLength(rewrite(respelled).query) <= QUERY_MAX_BYTES
      ? respelled
      : undefined;
  const analysis = rewritten.urlAlone
    ? { booleanOperators: [], compounds: [], prefixNone: false }
    : analyzeQuery(rewritten.query);
  return {
    query: rewritten.query,
    bytes: byteLength(rewritten.query),
    urlAlone: rewritten.urlAlone,
    ...(rewritten.droppedPrefix != null && { droppedPrefix: rewritten.droppedPrefix }),
    ...(otherSpelling != null && { otherSpelling }),
    mappedQuotePairs: rewritten.mappedQuotePairs,
    droppedHyphens: rewritten.droppedHyphens,
    prefixNone: analysis.prefixNone,
    compounds: analysis.compounds,
    booleanOperators: analysis.booleanOperators,
  };
}

/**
 * The words and phrases Algolia excluded, as its `parsedQuery` writes them: a
 * word with a leading hyphen (`-rf`), or a quoted phrase or dotted host whose
 * first character is a hyphen (`"-release notes"`, `"-ziglang . org"`), each
 * once, in order. Algolia omits `parsedQuery` past its 1,000-hit ceiling, which
 * says nothing about exclusions, so call this only on a value it returned.
 */
export function excludedTerms(parsedQuery: string): string[] {
  const terms = new Set<string>();
  let start = 0;
  while (start < parsedQuery.length) {
    if (parsedQuery.charAt(start) === ' ') {
      start++;
      continue;
    }
    const phrase = parsedQuery.charAt(start) === '"';
    const stop = parsedQuery.indexOf(phrase ? '"' : ' ', start + 1);
    const end = stop === -1 ? parsedQuery.length : stop + (phrase ? 1 : 0);
    if (parsedQuery.charAt(phrase ? start + 1 : start) === '-') {
      terms.add(parsedQuery.slice(start, end));
    }
    start = end;
  }
  return [...terms];
}

/**
 * `typed` through every step but the other spelling: classified, its URL
 * prefix dropped, its quotes mapped, its glued hyphens dropped. The other
 * spelling goes through it too, to measure what searching it would send.
 */
function rewrite(typed: string) {
  const noWhitespace = !/\s/.test(typed);
  const prefix = noWhitespace ? URL_PREFIX.exec(typed)?.[0] : undefined;
  const droppedPrefix = prefix != null && prefix.length < typed.length ? prefix : undefined;
  const urlAlone = droppedPrefix != null || (noWhitespace && startsWithDottedHost(typed));
  const offset = droppedPrefix?.length ?? 0;
  const unprefixed = typed.slice(offset);
  const quoted = urlAlone ? { pairs: 0, text: unprefixed } : mapQuotePairs(unprefixed);
  /** Quote mapping swaps single BMP code units for `"`, so offsets in its output are offsets in `unprefixed`. */
  const { hyphens, text: query } = dropGluedHyphens(quoted.text);
  return {
    urlAlone,
    unprefixed,
    droppedPrefix,
    query,
    mappedQuotePairs: quoted.pairs,
    droppedHyphens: hyphens.map(({ from, index, to }) => ({
      excerpt: typed.slice(offset + from, offset + to),
      index: offset + index,
    })),
  };
}

/** UTF-8 length; a lone surrogate counts 3, as the U+FFFD it is sent as. */
function byteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Whether `query` starts with two or more dot-separated host labels followed by
 * `/`: a DNS name whose final label contains a letter (excluding version or
 * ratio tokens such as `v1.2/foo` and `2024.1/release`), or a dotted-quad IPv4
 * address (`1.2.3.4/x`).
 */
function startsWithDottedHost(query: string): boolean {
  const slash = query.indexOf('/');
  if (slash === -1) return false;
  const host = query.slice(0, slash);
  if (
    !HOST_CHARS.test(host) ||
    !host.includes('.') ||
    host.startsWith('.') ||
    host.endsWith('.') ||
    host.includes('..')
  ) {
    return false;
  }
  const tld = host.slice(host.lastIndexOf('.') + 1);
  return HAS_LETTER.test(tld) || IPV4_HOST.test(host);
}

/**
 * A URL with the non-ASCII characters and parentheses after its host spelled
 * the other way, or undefined when that changes nothing or cannot be done.
 * Other characters and escapes stay as typed: `encodeURI` would leave
 * parentheses and re-encode `%`, and `decodeURI` would decode `%20` and `%27`.
 */
function respell(url: string): string | undefined {
  const pathStart = url.search(/[/?#]/);
  if (pathStart === -1) return;
  const path = url.slice(pathStart);
  if (!path.isWellFormed()) return;
  const decoded = decodeTargets(path);
  if (decoded == null) return;
  const respelled = decoded === path ? encodeTargets(path) : decoded;
  return respelled === path ? undefined : url.slice(0, pathStart) + respelled;
}

/**
 * `path` with its non-ASCII characters percent-encoded and its parentheses
 * left raw, the spelling a browser copies and most HN submissions hold. A path
 * with no non-ASCII character gets its parentheses encoded instead, the only
 * other spelling it has.
 */
function encodeTargets(path: string): string {
  const encoded = path.replace(NON_ASCII, (char) => encodeURIComponent(char));
  return encoded === path
    ? path.replace(PARENTHESES, (paren) => (paren === '(' ? '%28' : '%29'))
    : encoded;
}

/** `path` with its parenthesis and non-ASCII escapes decoded, or undefined when one spells bytes that are not UTF-8. */
function decodeTargets(path: string): string | undefined {
  let valid = true;
  const decoded = path.replace(ENCODED_TARGETS, (escapes) => {
    if (escapes === '%28') return '(';
    if (escapes === '%29') return ')';
    const text = decodeUtf8(escapes);
    if (text == null) valid = false;
    return text ?? escapes;
  });
  return valid ? decoded : undefined;
}

/** The text a run of `%XX` escapes spells, or undefined when its bytes are not UTF-8. */
function decodeUtf8(escapes: string): string | undefined {
  const bytes = new Uint8Array(escapes.length / 3);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(escapes.slice(i * 3 + 1, i * 3 + 3), 16);
  }
  const text = utf8Decoder.decode(bytes);
  /** The decoder writes U+FFFD for bytes that are not UTF-8, so only valid UTF-8 survives the round trip byte for byte. */
  const again = utf8Encoder.encode(text);
  return again.length === bytes.length && again.every((byte, i) => byte === bytes[i])
    ? text
    : undefined;
}

/**
 * `text` with each pair of double quotation marks sent as `"`: an opener, then
 * the first closer after it. An opener with no closer after it, and a closer
 * with no opener before it, stay as typed, as the inch marks in
 * `27” monitor vs 32” monitor` do. When the straight quotes pair up, each
 * straight pair is already a phrase Algolia reads and is skipped whole, so both
 * a typographic mark inside one (`"27” monitor"`) and a typographic pair that
 * crosses one (`“rust "async" runtime”`) stay as typed. A crossed pair stays
 * open until its closer so closer-as-opener marks (`«»`, `„“`, `＂＂`) close the
 * skipped pair cleanly and later clean pairs still map.
 */
function mapQuotePairs(text: string): { pairs: number; text: string } {
  const straightPairs = straightPairEnds(text);
  const parts: string[] = [];
  let copied = 0;
  let open = -1;
  let crossedStraight = false;
  let pairs = 0;
  for (let i = 0; i < text.length; i++) {
    const straightEnd = straightPairs.get(i);
    if (straightEnd !== undefined) {
      if (open !== -1) crossedStraight = true;
      i = straightEnd;
      continue;
    }
    const char = text.charAt(i);
    if (open === -1) {
      if (QUOTE_OPENERS.has(char)) {
        open = i;
        crossedStraight = false;
      }
      continue;
    }
    if (!QUOTE_CLOSERS.has(char)) continue;
    if (!crossedStraight && (text.charAt(open) !== '"' || char !== '"')) {
      parts.push(text.slice(copied, open), '"', text.slice(open + 1, i), '"');
      copied = i + 1;
      pairs++;
    }
    open = -1;
    crossedStraight = false;
  }
  if (pairs === 0) return { pairs, text };
  parts.push(text.slice(copied));
  return { pairs, text: parts.join('') };
}

/**
 * The offset of each straight `"` that opens a straight pair, mapped to the
 * offset of the `"` that closes it — empty when the count of straight quotes is
 * odd, since one of them is then unpaired and may pair with a typographic mark.
 */
function straightPairEnds(text: string): Map<number, number> {
  const quotes: number[] = [];
  for (let i = text.indexOf('"'); i !== -1; i = text.indexOf('"', i + 1)) quotes.push(i);
  const ends = new Map<number, number>();
  if (quotes.length % 2 !== 0) return ends;
  for (let k = 0; k < quotes.length; k += 2) ends.set(quotes[k] as number, quotes[k + 1] as number);
  return ends;
}

/**
 * `text` without each hyphen that a {@link SEPARATOR} other than
 * {@link NOT_SEPARATORS} precedes and a {@link WORD_CHAR} follows, which
 * Algolia would read as excluding the word after it. A hyphen at the start or
 * after whitespace is the documented exclusion and stays. Each dropped hyphen
 * comes back with its offset and the span from its separator to the end of the
 * word after it.
 */
function dropGluedHyphens(text: string): {
  hyphens: { from: number; index: number; to: number }[];
  text: string;
} {
  const hyphens: { from: number; index: number; to: number }[] = [];
  const parts: string[] = [];
  let copied = 0;
  for (let index = text.indexOf('-', 1); index !== -1; index = text.indexOf('-', index + 1)) {
    const before = codePointBefore(text, index);
    if (!SEPARATOR.test(before) || NOT_SEPARATORS.has(before)) continue;
    if (!WORD_CHAR.test(codePointAt(text, index + 1))) continue;
    let to = index + 1;
    for (let char = codePointAt(text, to); WORD_CHAR.test(char); char = codePointAt(text, to)) {
      to += char.length;
    }
    hyphens.push({ from: index - before.length, index, to });
    parts.push(text.slice(copied, index));
    copied = index + 1;
  }
  if (hyphens.length === 0) return { hyphens, text };
  parts.push(text.slice(copied));
  return { hyphens, text: parts.join('') };
}

/** The code point starting at `index`, a lone surrogate as itself, or `''` past the end. */
function codePointAt(text: string, index: number): string {
  const codePoint = text.codePointAt(index);
  return codePoint == null ? '' : String.fromCodePoint(codePoint);
}

/** The code point ending just before `index`, which is at least 1. */
function codePointBefore(text: string, index: number): string {
  const low = text.charCodeAt(index - 1);
  const high = index >= 2 ? text.charCodeAt(index - 2) : 0;
  const paired = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return text.slice(paired ? index - 2 : index - 1, index);
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39);
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

interface ScannedToken {
  end: number;
  excluded: boolean;
  hasClosedQuote: boolean;
  hasCompoundSep: boolean;
  hasWordChar: boolean;
  op?: BooleanOperator | undefined;
  start: number;
}

/**
 * Single-pass linear analysis of a prepared non-URL query after quote mapping
 * and glued-hyphen dropping: pairs straight `"` left to right (leaving any
 * trailing unpaired `"` unquoted, matching Algolia's parser), tokenizes on
 * unquoted whitespace, and extracts the trailing single-letter prefix
 * exception, `&`/`/` single-character compounds, and standalone uppercase
 * Boolean operators (`OR`, `AND`, `NOT`).
 */
function analyzeQuery(query: string): {
  booleanOperators: BooleanOperator[];
  compounds: string[];
  prefixNone: boolean;
} {
  const quotes: number[] = [];
  for (let i = query.indexOf('"'); i !== -1; i = query.indexOf('"', i + 1)) quotes.push(i);
  if (quotes.length % 2 === 1) quotes.pop();

  const tokens: ScannedToken[] = [];
  let qIdx = 0;
  let inQuote = false;
  let tokStart = -1;
  let hasClosedQuote = false;
  let hasWordChar = false;
  let hasCompoundSep = false;

  const flush = (end: number) => {
    if (tokStart === -1) return;
    const len = end - tokStart;
    /** After glued-hyphen dropping, an Algolia exclusion starts a whitespace token with a single `-`. */
    const excluded =
      len >= 2 && query.charCodeAt(tokStart) === 0x2d && query.charCodeAt(tokStart + 1) !== 0x2d;
    let op: BooleanOperator | undefined;
    if (!hasClosedQuote && len >= 2 && len <= 3) {
      const raw = query.slice(tokStart, end);
      if (raw === 'OR' || raw === 'AND' || raw === 'NOT') op = raw;
    }
    tokens.push({
      start: tokStart,
      end,
      hasClosedQuote,
      hasWordChar,
      hasCompoundSep,
      excluded,
      op,
    });
    tokStart = -1;
    hasClosedQuote = false;
    hasWordChar = false;
    hasCompoundSep = false;
  };

  for (let i = 0; i < query.length; ) {
    if (qIdx < quotes.length && i === quotes[qIdx]) {
      if (tokStart === -1) tokStart = i;
      hasClosedQuote = true;
      inQuote = !inQuote;
      qIdx++;
      i++;
      continue;
    }
    const code = query.charCodeAt(i);
    if (code < 0x80) {
      if (!inQuote && isAsciiWhitespace(code)) {
        flush(i);
      } else {
        if (tokStart === -1) tokStart = i;
        if (!hasWordChar && isAsciiAlnum(code)) hasWordChar = true;
        if (!inQuote && (code === 0x26 || code === 0x2f)) hasCompoundSep = true;
      }
      i++;
      continue;
    }
    const ch = codePointAt(query, i);
    if (!inQuote && WHITESPACE.test(ch)) {
      flush(i);
    } else {
      if (tokStart === -1) tokStart = i;
      if (!hasWordChar && WORD_CHAR.test(ch)) hasWordChar = true;
    }
    i += ch.length;
  }
  flush(query.length);

  /** Trailing single unquoted positive ASCII letter: ends with `[A-Za-z]` on a non-excluded last token. */
  let prefixNone = false;
  const lastToken = tokens.at(-1);
  if (
    lastToken != null &&
    !lastToken.excluded &&
    isAsciiLetter(query.charCodeAt(query.length - 1))
  ) {
    const before = query.length >= 2 ? codePointBefore(query, query.length - 1) : '';
    prefixNone = before === '' || !NON_PREFIX_BEFORE.test(before);
  }

  /** Unquoted positive `&`/`/` alphanumeric compounds with at least one single-character side. */
  const compounds: string[] = [];
  const seenCompounds = new Set<string>();
  for (const token of tokens) {
    if (token.hasClosedQuote || token.excluded || !token.hasCompoundSep) continue;
    const compound = extractCompound(query, token.start, token.end);
    if (compound == null) continue;
    const key = compound.toLowerCase();
    if (!seenCompounds.has(key)) {
      seenCompounds.add(key);
      compounds.push(compound);
    }
  }

  /** Standalone uppercase `OR`/`AND` between terms and `NOT` before a term (allowing `AND NOT <term>`). */
  const isTerm = (token: ScannedToken | undefined) =>
    token != null && token.op == null && token.hasWordChar;
  const rightOperand = new Array<boolean>(tokens.length).fill(false);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i];
    if (isTerm(token) || (token?.op === 'NOT' && rightOperand[i + 1])) {
      rightOperand[i] = true;
    }
  }
  const operators = new Set<BooleanOperator>();
  for (const [i, { op }] of tokens.entries()) {
    if (op === 'NOT') {
      if (rightOperand[i + 1]) operators.add('NOT');
    } else if (op === 'OR' || op === 'AND') {
      if (isTerm(tokens[i - 1]) && rightOperand[i + 1]) {
        operators.add(op);
      }
    }
  }

  return {
    prefixNone,
    compounds,
    booleanOperators: [...operators],
  };
}

/**
 * Extract an `&`/`/` alphanumeric compound from `query.slice(start, end)` after
 * stripping outer wrapper punctuation (`([{` / `)]}!?,;:.`), returning it only
 * when every separated part is non-empty alphanumeric text and at least one
 * part has a single base character.
 */
function extractCompound(query: string, start: number, end: number): string | undefined {
  let s = start;
  let e = end;
  while (s < e && COMPOUND_LEAD_WRAP.has(query.charAt(s))) s++;
  while (e > s && COMPOUND_TRAIL_WRAP.has(query.charAt(e - 1))) e--;
  if (e - s < 3) return undefined;

  let hasSep = false;
  let hasSingle = false;
  let partBaseChars = 0;
  let partHasAlnum = false;

  for (let i = s; i < e; ) {
    const code = query.charCodeAt(i);
    if (code === 0x26 || code === 0x2f) {
      if (!partHasAlnum) return undefined;
      if (partBaseChars === 1) hasSingle = true;
      hasSep = true;
      partBaseChars = 0;
      partHasAlnum = false;
      i++;
      continue;
    }
    if (code < 0x80) {
      if (!isAsciiAlnum(code)) return undefined;
      partBaseChars++;
      partHasAlnum = true;
      i++;
      continue;
    }
    const ch = codePointAt(query, i);
    if (!WORD_CHAR.test(ch)) return undefined;
    if (!MARK.test(ch)) {
      partBaseChars++;
      partHasAlnum = true;
    } else if (!partHasAlnum) {
      return undefined;
    }
    i += ch.length;
  }

  if (!hasSep || !partHasAlnum) return undefined;
  if (partBaseChars === 1) hasSingle = true;
  return hasSingle ? query.slice(s, e) : undefined;
}
