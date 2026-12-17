/**
 * @fileoverview Reads the code spans out of a line of Markdown the way a
 * CommonMark parser does, so a test can check that a value placed in a code
 * span reads back exactly.
 * @module tests/helpers/code-spans
 */

/** Characters a backslash escapes outside code (CommonMark's ASCII punctuation). */
const ESCAPABLE = /^[!-/:-@[-`{-~]$/;

/** The index just past the run of backticks that starts at `start`. */
function runEnd(text: string, start: number): number {
  let end = start;
  while (text.charAt(end) === '`') end++;
  return end;
}

/**
 * The content of each code span in `text`, in order, read as CommonMark 0.31
 * § 6.1 reads it: a run of backticks opens a span that the next run of exactly
 * the same length closes, and one with no such closer is literal text; each line
 * ending inside reads as a space; then one space comes off each side when the
 * content both begins and ends with a space and is not all spaces. Outside a
 * span, a backslash escapes the punctuation after it, so an escaped backtick
 * opens nothing. Holds for text in which no other construct starts before a
 * span, as in a sentence the server wrote around the values it quotes.
 */
export function readCodeSpans(text: string): string[] {
  const spans: string[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text.charAt(i);
    if (char === '\\' && ESCAPABLE.test(text.charAt(i + 1))) {
      i += 2;
      continue;
    }
    if (char !== '`') {
      i++;
      continue;
    }
    const open = runEnd(text, i);
    const length = open - i;
    let close = -1;
    for (let j = open; j < text.length; ) {
      if (text.charAt(j) !== '`') {
        j++;
        continue;
      }
      const end = runEnd(text, j);
      if (end - j === length) {
        close = j;
        break;
      }
      j = end;
    }
    if (close === -1) {
      i = open;
      continue;
    }
    const content = text.slice(open, close).replace(/\r\n|\r|\n/g, ' ');
    const strip = content.startsWith(' ') && content.endsWith(' ') && /[^ ]/.test(content);
    spans.push(strip ? content.slice(1, -1) : content);
    i = close + length;
  }
  return spans;
}
