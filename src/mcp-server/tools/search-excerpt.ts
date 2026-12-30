/**
 * @fileoverview Local 25-word excerpt extraction for `hn_search_content`
 * `view: "excerpt"`. Extracts whole words from the HTML-stripped body without
 * extra upstream requests, centering on the first aligned body highlight match
 * when available and falling back to the start of the body otherwise.
 * @module mcp-server/tools/search-excerpt
 */

/** Maximum number of whole words included in an excerpt. */
export const EXCERPT_MAX_WORDS = 25;

/**
 * Whether a UTF-16 code unit is ECMAScript whitespace (`\s`), covering ASCII
 * spaces/control whitespace and Unicode line/paragraph/space separators.
 */
function isWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    (code >= 0x09 && code <= 0x0d) ||
    (code >= 0xa0 &&
      (code === 0xa0 ||
        code === 0x1680 ||
        (code >= 0x2000 && code <= 0x200a) ||
        code === 0x2028 ||
        code === 0x2029 ||
        code === 0x202f ||
        code === 0x205f ||
        code === 0x3000 ||
        code === 0xfeff))
  );
}

/**
 * Verify that `highlighted` is `stripped` with balanced `<em>` / `</em>`
 * markers inserted, and return the character index in `stripped` of the first
 * non-whitespace character inside a closed `<em>…</em>` pair.
 *
 * Returns `undefined` when `stripped` itself holds a literal `<em>` or `</em>`
 * (where markers cannot be distinguished from author text), when markers are
 * unbalanced, when the text diverges from `stripped` (such as after a
 * `restoreNumericReferences` fallback), or when no closed pair covers a
 * non-whitespace character.
 */
function findAlignedMatchOffset(stripped: string, highlighted: string): number | undefined {
  if (stripped.includes('<em>') || stripped.includes('</em>')) return undefined;

  let s = 0;
  let h = 0;
  let emDepth = 0;
  let candidateOffset: number | undefined;
  let matchOffset: number | undefined;

  while (h < highlighted.length) {
    if (highlighted.charCodeAt(h) === 0x3c) {
      if (highlighted.startsWith('<em>', h)) {
        emDepth++;
        h += 4;
        continue;
      }
      if (highlighted.startsWith('</em>', h)) {
        if (emDepth === 0) return undefined;
        emDepth--;
        if (matchOffset === undefined && candidateOffset !== undefined) {
          matchOffset = candidateOffset;
        }
        h += 5;
        continue;
      }
    }

    if (s >= stripped.length || highlighted.charCodeAt(h) !== stripped.charCodeAt(s)) {
      return undefined;
    }
    if (
      matchOffset === undefined &&
      candidateOffset === undefined &&
      emDepth > 0 &&
      !isWhitespace(stripped.charCodeAt(s))
    ) {
      candidateOffset = s;
    }
    s++;
    h++;
  }

  if (s !== stripped.length || emDepth !== 0) return undefined;
  return matchOffset;
}

/** Index of the word span containing `offset` (guaranteed inside some word). */
function findWordIndex(
  wordStarts: readonly number[],
  wordEnds: readonly number[],
  offset: number,
): number {
  let lo = 0;
  let hi = wordStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const start = wordStarts[mid];
    const end = wordEnds[mid];
    if (start === undefined || end === undefined) return 0;
    if (offset < start) hi = mid - 1;
    else if (offset >= end) lo = mid + 1;
    else return mid;
  }
  return 0;
}

/** Join words `[from, to)` from `text` separated by single ASCII spaces. */
function joinWindow(
  text: string,
  starts: readonly number[],
  ends: readonly number[],
  from: number,
  to: number,
): string {
  const parts: string[] = [];
  for (let i = from; i < to; i++) {
    parts.push(text.slice(starts[i], ends[i]));
  }
  return parts.join(' ');
}

/**
 * Extract up to {@link EXCERPT_MAX_WORDS} whole words from an HTML-stripped
 * body (`stripped`), collapsing whitespace to single spaces. Returns `undefined`
 * when `stripped` has no non-whitespace content, and returns bodies of
 * {@link EXCERPT_MAX_WORDS} words or fewer whole with no ellipsis.
 *
 * When `highlighted` (from `stripHtmlPreservingEm`) aligns with `stripped` and
 * contains a closed `<em>…</em>` match, centers the window on the first matched
 * word, shifting at either boundary to keep {@link EXCERPT_MAX_WORDS} words.
 * Otherwise starts at word 0. Prepends `…` only when words precede the window
 * and appends `…` only when words follow it.
 */
export function extractExcerpt(stripped: string, highlighted?: string): string | undefined {
  const wordStarts: number[] = [];
  const wordEnds: number[] = [];
  const len = stripped.length;
  let i = 0;

  while (i < len) {
    while (i < len && isWhitespace(stripped.charCodeAt(i))) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && !isWhitespace(stripped.charCodeAt(i))) i++;
    wordStarts.push(start);
    wordEnds.push(i);
  }

  const total = wordStarts.length;
  if (total === 0) return undefined;
  if (total <= EXCERPT_MAX_WORDS) {
    return joinWindow(stripped, wordStarts, wordEnds, 0, total);
  }

  const matchOffset = highlighted ? findAlignedMatchOffset(stripped, highlighted) : undefined;
  const anchor = matchOffset === undefined ? 0 : findWordIndex(wordStarts, wordEnds, matchOffset);
  const halfBefore = Math.floor((EXCERPT_MAX_WORDS - 1) / 2);
  const start = Math.max(0, Math.min(anchor - halfBefore, total - EXCERPT_MAX_WORDS));
  const end = start + EXCERPT_MAX_WORDS;
  const text = joinWindow(stripped, wordStarts, wordEnds, start, end);
  return `${start > 0 ? '…' : ''}${text}${end < total ? '…' : ''}`;
}
