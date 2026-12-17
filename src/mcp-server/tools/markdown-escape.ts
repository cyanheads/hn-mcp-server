/**
 * @fileoverview Encoders that place text the server did not author into
 * `content[]`, so a CommonMark parse keeps its Markdown and HTML characters as
 * text. A single-line field is escaped, a value quoted in a sentence the server
 * wrote sits in a code span, a body sits in a quoted code fence, and a URL goes
 * through the framework's `markdownLink`. Whitespace can still differ
 * from `structuredContent`: CR and CRLF read back as LF, a line break in a
 * single-line field as a space, and some parsers drop a space that ends a title.
 * @module mcp-server/tools/markdown-escape
 */

import { escapeMarkdownInline, markdown } from '@cyanheads/mcp-ts-core/utils';

/** Every line ending CommonMark recognizes. */
const LINE_BREAK = /\r\n|\r|\n/g;

/** The `\` that {@link escapeInline} puts before the `<` of a highlight marker. */
const MARKER_ESCAPE = /\\(?=<\/?em>)/g;

/**
 * Escape a field that holds one line — a title, username, domain, matched term,
 * or query — wherever it sits on a line the server wrote. Each line break
 * becomes a space, since a heading ends at one. Only what could parse as markup
 * takes a `\`, so `a < b`, `AT&T`, `C#`, and `snake_case` come back unchanged.
 */
export function escapeInline(text: string): string {
  return escapeMarkdownInline(text.replace(LINE_BREAK, ' '));
}

/** {@link escapeInline} for a field quoted in `"…"`, where a `"` would end the quote. */
export function escapeQuoted(text: string): string {
  return escapeInline(text).replaceAll('"', '\\"');
}

/**
 * Escape a field that keeps its line breaks, such as poll-option text, for a
 * place in a paragraph or list item. Each break becomes a hard break, and each
 * later line starts after `indent`, the list item's own, so none of them can
 * pass for a line the server wrote.
 */
export function escapeLines(text: string, indent: string): string {
  return escapeMarkdownInline(text).replaceAll('\n', `\n${indent}`);
}

/**
 * {@link escapeInline} for an Algolia title highlight, leaving its `<em>` and
 * `</em>` markers as markup. The title is escaped whole and the markers' own
 * escapes are then dropped: escaped piece by piece, the space beside a marker
 * would count as edge whitespace and become `&#32;`. A literal `<em>` typed into
 * the title is indistinguishable from a marker and passes through the same way.
 */
export function escapeHighlight(text: string): string {
  return escapeInline(text).replace(MARKER_ESCAPE, '');
}

/**
 * Wrap a single-line value in a code span, for a sentence the server wrote that
 * quotes it — a fragment of the caller's query, or a term Algolia parsed from
 * it — so a CommonMark parse reads it back exactly and a caller can copy it
 * without escapes. The fence outgrows the longest backtick run in the value, and
 * a space pads each side when a backtick touches either end or the value both
 * starts and ends with a space. Each line break becomes a space, which is how a
 * code span reads one back anyway, so no line of the value can start a block.
 * An empty value renders as nothing.
 */
export function codeSpan(text: string): string {
  return markdown().inlineCode(text.replace(LINE_BREAK, ' ')).build();
}

/**
 * Quote an upstream body as a fenced code block: every line gets `> ` after
 * `indent`, and an empty line a bare `>`, so no line of the body can start a
 * server-authored line. Nothing inside the fence parses as Markdown, so prose
 * and code alike keep their characters, and a link reference definition stays
 * text instead of linking `[1]` elsewhere in the response. The fence outgrows
 * any run of backticks in the body, which therefore cannot close it. The caller
 * puts a blank line between the quote and any server text after it.
 */
export function quoteBody(text: string, indent = ''): string {
  return markdown()
    .codeBlock(text)
    .build()
    .split(LINE_BREAK)
    .map((line) => (line ? `${indent}> ${line}` : `${indent}>`))
    .join('\n');
}
