/**
 * @fileoverview Tests for HN service utilities and init/accessor pattern.
 * @module services/hn/hn-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  dateBoundToEpochMs,
  dateBoundToEpochSeconds,
  dateRangeToEpochSeconds,
  decodeHtmlEntities,
  describeOmitted,
  extractDomain,
  HnService,
  type ItemSlot,
  isDeadlineCut,
  isoSeconds,
  normalizeUrl,
  omittedSentence,
  rateLimitSentence,
  restoreNumericReferences,
  settlePage,
  stripHtml,
  stripHtmlPreservingEm,
} from '@/services/hn/hn-service.js';
import type { AlgoliaHit, HnItem } from '@/services/hn/types.js';
import { expectLinearCpu } from '../../helpers/cpu-time.js';
import { httpStatus, rejectUnmockedFetch, stall, stubHnApi } from '../../helpers/hn-api-stub.js';

rejectUnmockedFetch();

// ---------------------------------------------------------------------------
// decodeHtmlEntities
// ---------------------------------------------------------------------------

describe('decodeHtmlEntities', () => {
  it('decodes named entities', () => {
    expect(decodeHtmlEntities('&amp; &lt; &gt; &quot; &apos;')).toBe('& < > " \'');
  });

  it('decodes &nbsp; to a space', () => {
    expect(decodeHtmlEntities('hello&nbsp;world')).toBe('hello world');
  });

  it('decodes decimal numeric entities', () => {
    expect(decodeHtmlEntities('&#60;&#62;')).toBe('<>');
  });

  it('decodes hex numeric entities', () => {
    expect(decodeHtmlEntities('&#x3C;&#x3E;')).toBe('<>');
  });

  it('decodes uppercase hex entities', () => {
    expect(decodeHtmlEntities('&#x3c;&#x3e;')).toBe('<>');
  });

  it('leaves unknown named entities as-is', () => {
    expect(decodeHtmlEntities('&unknown;')).toBe('&unknown;');
  });

  it('returns plain text unchanged', () => {
    expect(decodeHtmlEntities('no entities here')).toBe('no entities here');
  });

  it('handles mixed entities in one string', () => {
    expect(decodeHtmlEntities('&amp;&#60;&#x3E;&unknown;')).toBe('&<>&unknown;');
  });
});

// ---------------------------------------------------------------------------
// stripHtml
// ---------------------------------------------------------------------------

describe('stripHtml', () => {
  it('returns empty string for empty input', () => {
    expect(stripHtml('')).toBe('');
  });

  it('returns empty string for falsy input', () => {
    expect(stripHtml(undefined as unknown as string)).toBe('');
    expect(stripHtml(null as unknown as string)).toBe('');
  });

  it('strips simple HTML tags, rendering italics as *…*', () => {
    expect(stripHtml('<b>bold</b> and <i>italic</i>')).toBe('bold and *italic*');
  });

  it('converts <p> tags to double newlines', () => {
    expect(stripHtml('first<p>second<p>third')).toBe('first\n\nsecond\n\nthird');
  });

  it('converts links to text (url) format', () => {
    expect(stripHtml('<a href="https://example.com">click here</a>')).toBe(
      'click here (https://example.com)',
    );
  });

  it('uses bare url when link text matches href', () => {
    expect(stripHtml('<a href="https://example.com">https://example.com</a>')).toBe(
      'https://example.com',
    );
  });

  it('preserves code blocks', () => {
    const html = 'before<pre><code>const x = 1;\nconst y = 2;</code></pre>after';
    const result = stripHtml(html);
    expect(result).toContain('const x = 1;\nconst y = 2;');
    expect(result).toContain('before');
    expect(result).toContain('after');
  });

  it('preserves multiple code blocks', () => {
    const html = '<pre><code>a</code></pre>text<pre><code>b</code></pre>';
    const result = stripHtml(html);
    expect(result).toContain('a');
    expect(result).toContain('b');
    expect(result).toContain('text');
  });

  it('decodes entities in the final output', () => {
    expect(stripHtml('&amp; stuff')).toBe('& stuff');
  });

  it('trims leading/trailing whitespace', () => {
    expect(stripHtml('<p>hello<p>')).toBe('hello');
  });
});

// ---------------------------------------------------------------------------
// stripHtmlPreservingEm
// ---------------------------------------------------------------------------

describe('stripHtmlPreservingEm', () => {
  it('returns empty string for empty input', () => {
    expect(stripHtmlPreservingEm('')).toBe('');
  });

  it('preserves <em> markers while stripping other tags', () => {
    expect(stripHtmlPreservingEm('<p>I <em>think</em> <em>Rust</em> is great</p>')).toBe(
      'I <em>think</em> <em>Rust</em> is great',
    );
  });

  it('preserves <em> inside link replacements', () => {
    const html = '<a href="https://r.dev"><em>Rust</em></a>';
    expect(stripHtmlPreservingEm(html)).toBe('<em>Rust</em> (https://r.dev)');
  });

  it('strips other tags, renders italics as *…*, and leaves <em> intact', () => {
    expect(stripHtmlPreservingEm('<b>not bold</b> and <em>match</em> and <i>italic</i>')).toBe(
      'not bold and <em>match</em> and *italic*',
    );
  });

  it('decodes entities after stripping', () => {
    expect(stripHtmlPreservingEm('<p>&amp; <em>match</em></p>')).toBe('& <em>match</em>');
  });

  it('handles plain text with no markers', () => {
    expect(stripHtmlPreservingEm('plain text')).toBe('plain text');
  });
});

// ---------------------------------------------------------------------------
// stripHtml — code blocks, links, and placeholders
// ---------------------------------------------------------------------------

describe('stripHtml — code blocks', () => {
  /** Item 9828205: HN keeps the code's leading indent and encodes `>` and `"` inside it. */
  const CODE_COMMENT =
    'If you want to reinterpret a float as an integer or vice versa, you can do that easily enough with Rust&#x27;s unsafe functions:<p><pre><code>    fn approx_invsqrt(r : f32) -&gt; f32\n    {\n        let y : f32 = unsafe {\n            let i : i32 = std::mem::transmute(r);\n            std::mem::transmute(0x5f375a86 - (i&gt;&gt;1))\n        };\n        return y*(1.5-(0.5*r*y*y));\n    }\n\n    fn main()\n    {\n        println!(&quot;approx_invsqrt(2.0) = {}&quot;, approx_invsqrt(2.0));\n    }\n</code></pre>\nResult:<p><pre><code>    approx_invsqrt(2.0) = 0.70693</code></pre>';

  it('keeps code verbatim — indent, operators, and decoded entities — around the prose', () => {
    expect(stripHtml(CODE_COMMENT)).toBe(
      [
        "If you want to reinterpret a float as an integer or vice versa, you can do that easily enough with Rust's unsafe functions:",
        '',
        '    fn approx_invsqrt(r : f32) -> f32',
        '    {',
        '        let y : f32 = unsafe {',
        '            let i : i32 = std::mem::transmute(r);',
        '            std::mem::transmute(0x5f375a86 - (i>>1))',
        '        };',
        '        return y*(1.5-(0.5*r*y*y));',
        '    }',
        '',
        '    fn main()',
        '    {',
        '        println!("approx_invsqrt(2.0) = {}", approx_invsqrt(2.0));',
        '    }',
        '',
        'Result:',
        '',
        '    approx_invsqrt(2.0) = 0.70693',
      ].join('\n'),
    );
  });

  it('restores a code block whose own text reads like a placeholder', () => {
    expect(stripHtml('x <pre><code>@@CODE_0@@</code></pre>')).toBe('x @@CODE_0@@');
  });

  it('leaves an unclosed code opener as stripped text', () => {
    expect(stripHtml('a <pre><code>b')).toBe('a b');
  });

  it.each([
    ['a block after a paragraph', 'x<p><pre><code>  a\n  b\n</code></pre>', 'x\n\n  a\n  b'],
    ['a block between paragraphs', 'x<p><pre><code>  a\n</code></pre><p>y', 'x\n\n  a\n\n\ny'],
    ['spaces at the edges of prose', '  x &amp; y  ', 'x & y'],
    ['&nbsp; at the edges of prose', '&nbsp; x &nbsp;', 'x'],
    ['numeric spaces at the edges of prose', '&#32;&#160;<p>x<p>&#xA0;&#10;', 'x'],
    ['prose around a block', ' &nbsp;x <pre><code>  a</code></pre> y&nbsp; ', 'x   a y'],
    ['an empty block alone', '<pre><code></code></pre>', ''],
    ['a block of spaces alone', '<p><pre><code>   </code></pre>', ''],
    ['a block of blank lines alone', '<pre><code>  \n\n \r\n</code></pre>', ''],
    ['entities in prose and in code', '&amp;lt;<pre><code>&amp;lt;</code></pre>', '&lt;&lt;'],
  ])('trims the edges and decodes once: %s', (_label, html, expected) => {
    expect(stripHtml(html)).toBe(expected);
    expect(stripHtmlPreservingEm(html)).toBe(expected);
  });

  /** Item 9939130 opens with a block whose first two lines share one indent. */
  const CODE_FIRST_COMMENT =
    '<p><pre><code>  &gt; Since when can memory leaks only be observed from within \n  &gt; the language itself?\n</code></pre>\nThe issue';

  it('keeps the indentation of a first line that is code, in step with the line after it', () => {
    expect(stripHtml(CODE_FIRST_COMMENT)).toBe(
      '  > Since when can memory leaks only be observed from within \n  > the language itself?\n\nThe issue',
    );
  });

  it.each([
    ['spaces', '<pre><code>  a\n  b\n</code></pre>', '  a\n  b'],
    ['a tab', '<pre><code>\ta\n\tb\n</code></pre>', '\ta\n\tb'],
    ['&#32;', '<pre><code>&#32;&#32;a\n&#32;&#32;b\n</code></pre>', '  a\n  b'],
    ['&nbsp;', '<pre><code>&nbsp;&nbsp;a\n&nbsp;&nbsp;b\n</code></pre>', '  a\n  b'],
    ['&#160;', '<pre><code>&#160;a\n</code></pre>', ' a'],
    ['spaces after blank prose', ' &nbsp;<p>\n<pre><code>  a\n</code></pre>', '  a'],
    ['spaces after blank code lines', '<pre><code>\n  \r\n\r  a\n  b</code></pre>', '  a\n  b'],
    [
      'spaces in the first of two blocks',
      '<pre><code>  a\n</code></pre><pre><code>  b\n</code></pre>',
      '  a\n  b',
    ],
    [
      'spaces after a blank first block',
      '<pre><code> \n</code></pre><pre><code>  b\n</code></pre>',
      '  b',
    ],
  ])('keeps a leading code indent sent as %s', (_label, html, expected) => {
    expect(stripHtml(html)).toBe(expected);
    expect(stripHtmlPreservingEm(html)).toBe(expected);
  });

  it('keeps the indent before a highlight marker on the first code token', () => {
    expect(
      stripHtmlPreservingEm('<p><pre><code>  <em>const</em> a = 1;\n  let b;\n</code></pre>'),
    ).toBe('  <em>const</em> a = 1;\n  let b;');
  });
});

/** U+FFFD, spelled by code point so the formatter keeps it legible. */
const REPLACEMENT = String.fromCodePoint(0xfffd);

describe('stripHtml — placeholder collisions (#30)', () => {
  it('keeps placeholder-shaped text a user typed when the item has no code block', () => {
    expect(stripHtml('see @@CODE_0@@ here')).toBe('see @@CODE_0@@ here');
    expect(stripHtml('a @@CODE_1@@ b')).toBe('a @@CODE_1@@ b');
  });

  it('restores the real code block only where it was masked', () => {
    expect(stripHtml('a @@CODE_0@@ b<p><pre><code>x = 1</code></pre>')).toBe(
      'a @@CODE_0@@ b\n\nx = 1',
    );
  });

  it('keeps highlight-marker-shaped text a user typed out of the highlight markers', () => {
    expect(stripHtmlPreservingEm('literal @@EM_OPEN@@x@@EM_CLOSE@@ typed')).toBe(
      'literal @@EM_OPEN@@x@@EM_CLOSE@@ typed',
    );
    expect(stripHtmlPreservingEm('see @@CODE_0@@ <em>here</em>')).toBe(
      'see @@CODE_0@@ <em>here</em>',
    );
  });

  it('keeps typed text between two adjacent masks from borrowing their delimiters', () => {
    expect(stripHtmlPreservingEm('<em>a</em>CODE_0<em>b</em> <pre><code>SECRET</code></pre>')).toBe(
      '<em>a</em>CODE_0<em>b</em> SECRET',
    );
    expect(stripHtmlPreservingEm('<em>a</em>EM_OPEN<em>b</em>')).toBe(
      '<em>a</em>EM_OPEN<em>b</em>',
    );
    expect(stripHtml('<pre><code>x</code></pre>CODE_0<pre><code>y</code></pre>')).toBe('xCODE_0y');
  });

  it.each([
    '<em>a</em>CODE_0<em>b</em> <pre><code>SECRET</code></pre>',
    '<em>a</em>EM_OPEN<em>b</em>',
    '<em>a</em>EM_CLOSE<em>b</em><a href="https://x.test/">https://<em>x</em>.test/</a>',
    'a\u0000CODE_0\u0001 b\u0001\u0000<pre><code>x</code></pre>',
    'x &#0;EM_OPEN&#1; y &#x1;CODE_0&#x0;',
  ])('leaves no mask character in the output of %j', (html) => {
    for (const out of [stripHtml(html), stripHtmlPreservingEm(html)]) {
      expect(out).not.toContain('\u0000');
      expect(out).not.toContain('\u0001');
    }
  });

  it('drops U+0000 and U+0001 from its input, so upstream text cannot spell a mask', () => {
    expect(stripHtml('a\u0000CODE_0\u0001 b<pre><code>x</code></pre>')).toBe('aCODE_0 bx');
    expect(stripHtmlPreservingEm('a\u0000EM_OPEN\u0001b')).toBe('aEM_OPENb');
  });

  it('never decodes an entity into U+0000 or U+0001, so decoding cannot spell a mask either', () => {
    expect(stripHtmlPreservingEm('x &#0;EM_OPEN&#1;y &#x0;EM_CLOSE&#x1; z')).toBe(
      `x ${REPLACEMENT}EM_OPEN${REPLACEMENT}y ${REPLACEMENT}EM_CLOSE${REPLACEMENT} z`,
    );
  });
});

describe('decodeHtmlEntities — code points HTML replaces', () => {
  it('maps NUL, U+0001, surrogates, and out-of-range code points to U+FFFD instead of throwing', () => {
    expect(decodeHtmlEntities('&#0;|&#1;|&#x1;|&#xD800;|&#x110000;|&#99999999999;')).toBe(
      Array(6).fill(REPLACEMENT).join('|'),
    );
  });
});

describe('decodeHtmlEntities — only declared names', () => {
  const INHERITED = ['&constructor;', '&toString;', '&__proto__;', '&hasOwnProperty;'];

  it.each(INHERITED)('leaves %s as typed in plain text', (entity) => {
    expect(decodeHtmlEntities(`a ${entity} b &amp;`)).toBe(`a ${entity} b &`);
  });

  it.each(INHERITED)('leaves %s as typed in a link href', (entity) => {
    expect(stripHtml(`<a href="https://x.test/${entity}">https://x.test/${entity}</a>`)).toBe(
      `https://x.test/${entity}`,
    );
    expect(stripHtml(`<a href="https://x.test/${entity}">docs</a>`)).toBe(
      `docs (https://x.test/${entity})`,
    );
  });
});

describe('stripHtml — links (#25)', () => {
  it('keeps text (href) when the link text is neither the href nor a truncated prefix of it', () => {
    expect(stripHtml('<a href="https://r.dev/docs">the docs</a>')).toBe(
      'the docs (https://r.dev/docs)',
    );
    expect(stripHtml('<a href="https://a.test/xyz">https://b.test/...</a>')).toBe(
      'https://b.test/... (https://a.test/xyz)',
    );
  });

  it('renders a link whose raw text equals its raw href once', () => {
    expect(
      stripHtml(
        '<a href="https:&#x2F;&#x2F;x.test&#x2F;?q=&amp;lt;b&amp;gt;">https:&#x2F;&#x2F;x.test&#x2F;?q=&amp;lt;b&amp;gt;</a>',
      ),
    ).toBe('https://x.test/?q=&lt;b&gt;');
  });

  it('collapses a link whose text and href differ only in encoding, decoding exactly once', () => {
    expect(
      stripHtml(
        '<a href="https:&#x2F;&#x2F;x.test&#x2F;?q=&amp;lt;b&amp;gt;">https://x.test/?q=&amp;lt;b&amp;gt;</a>',
      ),
    ).toBe('https://x.test/?q=&lt;b&gt;');
  });

  it('renders item 49683953 — encoded href, encoded ...-truncated text — as the full URL', () => {
    const html =
      '<a href="https:&#x2F;&#x2F;web.archive.org&#x2F;web&#x2F;20260913134705&#x2F;https:&#x2F;&#x2F;www.theverge.com&#x2F;column&#x2F;994172&#x2F;your-car-is-selling-your-data" rel="nofollow">https:&#x2F;&#x2F;web.archive.org&#x2F;web&#x2F;20260913134705&#x2F;https:&#x2F;&#x2F;www.theve...</a><p><a href="https:&#x2F;&#x2F;archive.ph&#x2F;TWEVZ" rel="nofollow">https:&#x2F;&#x2F;archive.ph&#x2F;TWEVZ</a>';
    expect(stripHtml(html)).toBe(
      'https://web.archive.org/web/20260913134705/https://www.theverge.com/column/994172/your-car-is-selling-your-data\n\nhttps://archive.ph/TWEVZ',
    );
  });

  it('renders item 7739084 — raw href, encoded text — once per link', () => {
    const html =
      'resolver [2].<p>[1] <a href="https://github.com/caolan/async" rel="nofollow">https:&#x2F;&#x2F;github.com&#x2F;caolan&#x2F;async</a>\n[2] <a href="https://github.com/caolan/async#auto" rel="nofollow">https:&#x2F;&#x2F;github.com&#x2F;caolan&#x2F;async#auto</a>\n[3] <a href="http://nodejs.org/api/child_process.html" rel="nofollow">http:&#x2F;&#x2F;nodejs.org&#x2F;api&#x2F;child_process.html</a>';
    expect(stripHtml(html)).toBe(
      'resolver [2].\n\n[1] https://github.com/caolan/async\n[2] https://github.com/caolan/async#auto\n[3] http://nodejs.org/api/child_process.html',
    );
  });

  it('collapses item 3411329, whose truncation cut an entity in the link text', () => {
    const html =
      '[1]: <a href="http://www.pure.com/products/product.asp?Product=VL-61558&#38;Category=" rel="nofollow">http://www.pure.com/products/product.asp?Product=VL-61558&#3...</a>';
    expect(stripHtml(html)).toBe(
      '[1]: http://www.pure.com/products/product.asp?Product=VL-61558&Category=',
    );
  });

  it('assumes no fixed truncation length', () => {
    expect(stripHtml('<a href="https://x.test/abcdefgh">https://x.t...</a>')).toBe(
      'https://x.test/abcdefgh',
    );
  });
});

describe('stripHtmlPreservingEm — links with highlight markers (#25)', () => {
  it('keeps the markers of distinct link text, which still renders as text (href) (#1)', () => {
    expect(stripHtmlPreservingEm('<a href="https://r.dev"><em>Rust</em></a>')).toBe(
      '<em>Rust</em> (https://r.dev)',
    );
  });

  it('moves the markers of a truncated link text onto the same characters of the full href', () => {
    expect(
      stripHtmlPreservingEm(
        '<a href="https://github.com/x/y/README.md">https://<em>github.com</em>/x/y/...</a>',
      ),
    ).toBe('https://<em>github.com</em>/x/y/README.md');
  });

  it('renders the live 7739084 caolan-async snippet with each link once, markers kept', () => {
    const html =
      '[1] <a href="https://github.com/caolan/async" rel="nofollow">https://github.com/<em>caolan</em>/<em>async</em></a>\n[2] <a href="https://github.com/caolan/async#auto" rel="nofollow">https://github.com/<em>caolan</em>/<em>async</em>#auto</a>\n[3] <a href="http://nodejs.org/api/child_process.html" rel="nofollow">http://nodejs.org/api/child_process.html</a>';
    expect(stripHtmlPreservingEm(html)).toBe(
      '[1] https://github.com/<em>caolan</em>/<em>async</em>\n[2] https://github.com/<em>caolan</em>/<em>async</em>#auto\n[3] http://nodejs.org/api/child_process.html',
    );
  });

  it('does not read placeholder-shaped text inside link text as a marker (#30)', () => {
    expect(
      stripHtmlPreservingEm(
        '<a href="https://x.test/@@EM_OPEN@@a">https://x.test/@@EM_OPEN@@a</a>',
      ),
    ).toBe('https://x.test/@@EM_OPEN@@a');
  });
});

describe('stripHtml / stripHtmlPreservingEm — italics (#88)', () => {
  /** Item 50600204 as Firebase sends it: an italic first line quoting the comment it answers. */
  const QUOTING_COMMENT =
    '<i>Every repair shop has matching paint.</i><p>You might be surprised how untrue this is.  Very few cars are plain-white (say, semi-gloss white like you&#x27;d use on a ceiling).  They mostly all have different amounts of metallic flake or some tinting (subtly silver or gold or pink&#x2F;chamgane, etc).';

  it('opens item 50600204 with its quoted line in *…*', () => {
    expect(stripHtml(QUOTING_COMMENT)).toBe(
      "*Every repair shop has matching paint.*\n\nYou might be surprised how untrue this is.  Very few cars are plain-white (say, semi-gloss white like you'd use on a ceiling).  They mostly all have different amounts of metallic flake or some tinting (subtly silver or gold or pink/chamgane, etc).",
    );
  });

  it.each([
    ['a span inside a word', 'a<i>b</i>c', 'a*b*c'],
    ['whitespace at the edge of a span', 'x <i>c, </i>d', 'x *c, *d'],
    ['an empty span', 'a<i></i>b', 'a**b'],
    ['a span across paragraphs', '<i>one<p>two</i>', '*one\n\ntwo*'],
    [
      'a span that opens and closes mid-word (item 50886027)',
      'where the f<i>ck is Rosie?<p>total bullsh</i>t',
      'where the f*ck is Rosie?\n\ntotal bullsh*t',
    ],
    ['adjacent spans', '<i>a</i><i>b</i>', '*a**b*'],
    ['an uppercase tag', '<I>x</I>', '*x*'],
    [
      'literal asterisks beside a span',
      '2 * 3 and *lit* and <i>it</i>*',
      '2 * 3 and *lit* and *it**',
    ],
    [
      'a span after a code block that opens the body',
      '<pre><code>  x\n</code></pre><i>y</i>',
      '  x\n*y*',
    ],
    [
      'a span around a link to its own URL',
      '<i><a href="https:&#x2F;&#x2F;x.com&#x2F;a" rel="nofollow">https:&#x2F;&#x2F;x.com&#x2F;a</a></i>',
      '*https://x.com/a*',
    ],
    [
      'a span around a link with other text',
      '<i>see <a href="https://x.com/a">the docs</a></i>',
      '*see the docs (https://x.com/a)*',
    ],
    [
      'a link whose other text is italic',
      '<a href="https://x.com/a"><i>the docs</i></a>',
      '*the docs* (https://x.com/a)',
    ],
  ])('renders each <i> and </i> as one *: %s', (_label, html, expected) => {
    expect(stripHtml(html)).toBe(expected);
    expect(stripHtmlPreservingEm(html)).toBe(expected);
  });

  it.each([
    [
      'a link whose text is its own URL in italics',
      '<a href="https:&#x2F;&#x2F;x.com&#x2F;a" rel="nofollow"><i>https:&#x2F;&#x2F;x.com&#x2F;a</i></a>',
      'https://x.com/a',
    ],
    ['a typed <i>', 'type &lt;i&gt;x&lt;&#x2F;i&gt; here', 'type <i>x</i> here'],
    [
      'a typed <i> and literal asterisks in a code block',
      '<pre><code>  a &lt;i&gt;b&lt;&#x2F;i&gt; *c*\n</code></pre>',
      '  a <i>b</i> *c*',
    ],
    ['a raw <i> in a code block', '<pre><code>a <i>b</i></code></pre>', 'a <i>b</i>'],
    ['literal asterisks', '2 * 3 and *lit* and **', '2 * 3 and *lit* and **'],
    ['other tags', '<b>b</b> <ins>n</ins> <img src=x> <i class="q">q', 'b n  q'],
  ])('renders %s as before', (_label, html, expected) => {
    expect(stripHtml(html)).toBe(expected);
    expect(stripHtmlPreservingEm(html)).toBe(expected);
  });

  it.each([
    [
      'a marked term inside a span (hit 50938818)',
      '<i><em>mistakes</em></i>',
      '*<em>mistakes</em>*',
    ],
    ['a span inside a marked term', '<em><i>word</i></em>', '<em>*word*</em>'],
    [
      'a marked term in a link inside a span',
      '<i><a href="https:&#x2F;&#x2F;github.com&#x2F;x" rel="nofollow">https:&#x2F;&#x2F;<em>github</em>.com&#x2F;x</a></i>',
      '*https://<em>github</em>.com/x*',
    ],
    [
      'a marked term beside a span (hit 50922618)',
      '&quot;behind 83% of global crypto <em>theft</em>&quot; <i>vs</i> &quot;… <em>theft</em><i>s</i>&quot;.<p>The selight of a consonant.',
      '"behind 83% of global crypto <em>theft</em>" *vs* "… <em>theft</em>*s*".\n\nThe selight of a consonant.',
    ],
  ])('keeps highlight markers where they sat: %s', (_label, html, expected) => {
    expect(stripHtmlPreservingEm(html)).toBe(expected);
  });

  /** Live hits: each body as Algolia stores it, then its highlight — the body with `<em>` inserted and some entities decoded. */
  const HIGHLIGHTED: [string, string, string][] = [
    [
      '50938818',
      'Rust is designed to catch <i>mistakes</i>, not to defend against adversarial usage. That&#x27;s what sandboxes and capabilities systems are for. Rust doesn&#x27;t (currently... there are recurring discussions around this to be able to declare &quot;this crate does no IO&quot; and the like) have those things.',
      "Rust is designed to catch <i><em>mistakes</em></i>, not to defend against adversarial usage. That's what sandboxes and capabilities systems are for. Rust doesn't (currently... there are recurring discussions around this to be able to declare &quot;this crate does no IO&quot; and the like) have those things.",
    ],
    [
      '50938810',
      'Original full title:<p>House of Lords to be scrapped says PM, as he sets out 10-year plan covering transport, housing and AI<p>That&#x27;s probably over the HN limit, but the next two words are <i>extremely</i> important.',
      "Original full title:<p>House of Lords to be scrapped says PM, as he sets out 10-year plan covering transport, housing and AI<p>That's probably over the HN limit, but the next two words are <i><em>extremely</em></i> important.",
    ],
    [
      '50938662, a phrase',
      'Yeah, in many companies the maintenance costs are a huge <i>shadow economy</i>.<p>You are responsible for keeping the application functional, but your maintenance budget is exactly zero.',
      'Yeah, in many companies the maintenance costs are a huge <i><em>shadow economy</em></i>.<p>You are responsible for keeping the application functional, but your maintenance budget is exactly zero.',
    ],
    [
      '50938662, two words',
      'Yeah, in many companies the maintenance costs are a huge <i>shadow economy</i>.<p>You are responsible for keeping the application functional, but your maintenance budget is exactly zero.',
      'Yeah, in many companies the maintenance costs are a huge <i><em>shadow</em> <em>economy</em></i>.<p>You are responsible for keeping the application functional, but your maintenance budget is exactly zero.',
    ],
    [
      '50922618',
      '&quot;behind 83% of global crypto theft&quot; <i>vs</i> &quot;… theft<i>s</i>&quot;.<p>The selight of a consonant.',
      '&quot;behind 83% of global crypto <em>theft</em>&quot; <i>vs</i> &quot;… <em>theft</em><i>s</i>&quot;.<p>The selight of a consonant.',
    ],
  ];

  it.each(HIGHLIGHTED)(
    'reads hit %s as its body once the markers are removed',
    (_id, body, highlight) => {
      const text = stripHtml(body);
      expect(text.split('*').length - 1).toBe(body.split(/<\/?i>/).length - 1);
      expect(stripHtmlPreservingEm(highlight).replace(/<\/?em>/g, '')).toBe(text);
    },
  );
});

describe('stripHtml / stripHtmlPreservingEm — worst-case timing', () => {
  const repeat = (unit: string) => (n: number) =>
    unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  const run = (input: string) => {
    stripHtml(input);
    stripHtmlPreservingEm(input);
  };

  it.each([
    ['a run of "<" with no ">"', repeat('<')],
    ['repeated <pre><code> with no closer', repeat('<pre><code>')],
    ['repeated link openers with no ">"', repeat('<a href="x" ')],
    ['overlapping unterminated href attributes', repeat('<a href="')],
    ['repeated links with no </a>', repeat('<a href="x">y')],
    ['repeated <em> with no </em>', repeat('<em>')],
    ['a run of "&#"', repeat('&#')],
    ['a run of "\\"', repeat('\\')],
    ['one long line ending in a break', (n: number) => `${repeat('§1 x')(n)}\ny`],
    ['line breaks throughout', repeat('  \r\n')],
    ['a run of digits', repeat('1')],
    ['many closed code blocks', repeat('<pre><code>  &gt; x\n</code></pre>')],
    [
      'a code block opening with one long run of spaces',
      (n: number) => `<pre><code>${repeat(' ')(n)}x</code></pre>`,
    ],
    [
      'a code block opening with line breaks throughout',
      (n: number) => `<pre><code>${repeat('  \r\n')(n)}  x</code></pre>`,
    ],
    [
      'a code block of line breaks and nothing else',
      (n: number) => `<pre><code>${repeat(' \n')(n)}</code></pre>`,
    ],
    ['repeated <i> with no </i>', repeat('<i>')],
    ['repeated </i>', repeat('</i>')],
    [
      'nested italic openers, <i<i<i…>>>',
      (n: number) => `${repeat('<i')(n / 2)}${repeat('>')(n / 2)}`,
    ],
    ['one long tag that opens like <i', (n: number) => `<i ${repeat('x')(n)}>`],
    ['italic spans across paragraphs', repeat('<i>a<p>b</i>')],
  ])(
    'stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run });
    },
    0,
  );
});

// ---------------------------------------------------------------------------
// Algolia highlight values — the numeric references Algolia decodes, put back
// ---------------------------------------------------------------------------

/**
 * Live hits whose body typed `<` and `>` as `&#60;` and `&#62;`, which Algolia
 * decodes in the highlight value: the stored body, the highlight as Algolia
 * sent it, and that highlight stripped once its references are back. 568652
 * is whole; the others are excerpts cut at the same place in body and
 * highlight.
 */
const DECODED_BRACKETS: [string, string, string, string][] = [
  [
    '568652',
    '"Go for No"<p>Incorrect model: Success &#60;--- Me ---&#62; Failure\nCorrect model: Me ---&#62; Failure ---&#62; Success<p>More about the book:<p><a href="http://news.ycombinator.com/item?id=415531" rel="nofollow">http://news.ycombinator.com/item?id=415531</a>',
    '"Go for No"<p><em>Incorrect model</em>: Success <--- Me ---> <em>Failure</em>\nCorrect model: Me ---> <em>Failure</em> ---> Success<p>More about the book:<p><a href="http://news.ycombinator.com/item?id=415531" rel="nofollow">http://news.ycombinator.com/item?id=415531</a>',
    '"Go for No"\n\n<em>Incorrect model</em>: Success <--- Me ---> <em>Failure</em>\nCorrect model: Me ---> <em>Failure</em> ---> Success\n\nMore about the book:\n\nhttp://news.ycombinator.com/item?id=415531',
  ],
  [
    '415531',
    'Incorrect model: Success &#60;--- Me ---&#62; Failure<p>Correct model: Me ---&#62; Failure ---&#62; Success',
    '<em>Incorrect model</em>: Success <--- Me ---> <em>Failure</em><p>Correct model: Me ---> <em>Failure</em> ---> Success',
    '<em>Incorrect model</em>: Success <--- Me ---> <em>Failure</em>\n\nCorrect model: Me ---> <em>Failure</em> ---> Success',
  ],
  [
    '2233439',
    "&#60;almost a flame&#62; I have been <i>tempted</i>, in the past, to wildly claim that if you compare Rubinius' relative failure compared to PyPy, Rubinius is kind of a poster-child of Test Driven Development's failure. IE, languages need semi-formal specs, not tests that claims they are a standard (no amount of testing can prove two implementation equivalent). &#60;/almost a flame&#62;<p>&#60;CAVEAT&#62;But listening to the PyPy folks describe their process, I realize this stuff is uber-hard and I'd just like to hear what a real compiler developer would say about this.  &#60;/CAVEAT&#62;",
    "<almost a <em>flame</em>> I have been <i>tempted</i>, in the past, to wildly claim that if you compare Rubinius' relative failure compared to PyPy, Rubinius is kind of a poster-child of Test Driven Development's failure. IE, languages need semi-formal specs, not tests that claims they are a standard (no amount of testing can prove two implementation equivalent). </almost a <em>flame</em>><p><CAVEAT>But listening to the PyPy folks describe their process, I realize this stuff is uber-hard and I'd just like to hear what a real compiler developer would say about this.  </CAVEAT>",
    "<almost a <em>flame</em>> I have been *tempted*, in the past, to wildly claim that if you compare Rubinius' relative failure compared to PyPy, Rubinius is kind of a poster-child of Test Driven Development's failure. IE, languages need semi-formal specs, not tests that claims they are a standard (no amount of testing can prove two implementation equivalent). </almost a <em>flame</em>>\n\n<CAVEAT>But listening to the PyPy folks describe their process, I realize this stuff is uber-hard and I'd just like to hear what a real compiler developer would say about this.  </CAVEAT>",
  ],
  [
    '1776204',
    "who choose to go into tech.  &#60;snark&#62;I suppose there's a first time for everything.&#60;/snark&#62;  I just haven't been convinced by any of the pat explanations so far.",
    "who choose to go into tech.  <snark>I suppose there's a first time for everything.</<em>snark</em>>  I just haven't been convinced by any of the pat explanations so far.",
    "who choose to go into tech.  <snark>I suppose there's a first time for everything.</<em>snark</em>>  I just haven't been convinced by any of the pat explanations so far.",
  ],
];

const unmark = (text: string) => text.replace(/<\/?em>/g, '');

describe('restoreNumericReferences', () => {
  it.each(DECODED_BRACKETS)(
    "gives hit %s's highlight back as its body with the highlight's markers",
    (_id, body, highlight, stripped) => {
      const restored = restoreNumericReferences(highlight, body);
      expect(unmark(restored)).toBe(body);
      expect(restored.match(/<\/?em>/g)).toEqual(highlight.match(/<\/?em>/g));
      expect(stripHtmlPreservingEm(restored)).toBe(stripped);
      expect(unmark(stripped)).toBe(stripHtml(body));
    },
  );

  it.each([
    [
      'every numeric reference Algolia decodes, decimal and hex, not only < and >',
      'That&#x27;s 1&#x2F;2 &#x22;off&#x22; &#38;lt;b&#38;gt; &#8238;x',
      'That\'s 1/2 "<em>off</em>" &lt;b&gt; \u202Ex',
      'That&#x27;s 1&#x2F;2 &#x22;<em>off</em>&#x22; &#38;lt;b&#38;gt; &#8238;x',
      'That\'s 1/2 "<em>off</em>" &lt;b&gt; \u202Ex',
    ],
    [
      'a reference its author typed as text, as hit 93948 holds them',
      '&#38;#1057;&#38;#1053; spells',
      '&#1057;&#1053; <em>spells</em>',
      '&#38;#1057;&#38;#1053; <em>spells</em>',
      '&#1057;&#1053; <em>spells</em>',
    ],
    [
      'references in a code block',
      '<pre><code>  a &#60; b &#38;lt; c\n</code></pre>',
      '<pre><code>  <em>a</em> < b &lt; c\n</code></pre>',
      '<pre><code>  <em>a</em> &#60; b &#38;lt; c\n</code></pre>',
      '  <em>a</em> < b &lt; c',
    ],
    [
      'numeric references beside named ones and real tags',
      '&lt;b&gt; <i>x</i> &#60;y&#62;',
      '&lt;b&gt; <i><em>x</em></i> <y>',
      '&lt;b&gt; <i><em>x</em></i> &#60;y&#62;',
      '<b> *<em>x</em>* <y>',
    ],
    [
      'a field that spells a marker in references',
      '&#60;em&#62;x&#60;/em&#62; and &#60;b&#62;',
      '<em>x</em> <em>and</em> <b>',
      '&#60;em&#62;x&#60;/em&#62; <em>and</em> &#60;b&#62;',
      '<em>x</em> <em>and</em> <b>',
    ],
    [
      'a reference with no ";", which Algolia leaves as typed',
      'a &#60 b &#60;c&#62;',
      'a &#60 b <c>',
      'a &#60 b &#60;c&#62;',
      'a &#60 b <c>',
    ],
  ])('puts back %s', (_label, body, highlight, restored, stripped) => {
    expect(restoreNumericReferences(highlight, body)).toBe(restored);
    expect(stripHtmlPreservingEm(restored)).toBe(stripped);
  });

  it('gives back the value as sent when its field holds no numeric reference', () => {
    const highlight = 'a &lt;b&gt; <i><em>c</em></i>';
    expect(restoreNumericReferences(highlight, 'a &lt;b&gt; <i>c</i>')).toBe(highlight);
    expect(stripHtmlPreservingEm(highlight)).toBe('a <b> *<em>c</em>*');
  });

  it.each([
    ['a value longer than its field', 'a &#60;b&#62;', 'a <b>c'],
    ['a field longer than its value', 'a &#60;b&#62; c', 'a <b>'],
    ['a character the field does not hold', 'a &#60;b&#62; c', 'a <b> d'],
    ['a reference shown as some other character', '&#60;b&#62; c', '[b] c'],
    ['a marker inside a reference', '&#60;b&#62;', '&#<em>60</em>;b>'],
  ])('gives back the value as sent for %s', (_label, body, highlight) => {
    expect(restoreNumericReferences(highlight, body)).toBe(highlight);
  });
});

describe("HnService.search — highlight values keep their field's numeric references", () => {
  /** Run the real `search()` against one stubbed Algolia page holding `hits`, and return its hits. */
  async function searchHits(hits: Partial<AlgoliaHit>[]): Promise<AlgoliaHit[]> {
    stubHnApi({
      '/api/v1/search': { hits, hitsPerPage: 20, nbHits: hits.length, nbPages: 1, page: 0 },
    });
    const page = await new HnService(1).search(
      { query: 'x', sort: 'relevance', count: 20, page: 0 },
      createMockContext(),
    );
    return page.hits;
  }

  it.each(DECODED_BRACKETS)(
    "returns hit %s's body highlight, which strips to its body plus markers",
    async (id, body, highlight, stripped) => {
      const [hit] = await searchHits([
        {
          objectID: id,
          comment_text: body,
          _highlightResult: {
            comment_text: { matchLevel: 'full', matchedWords: [], value: highlight },
          },
        },
      ]);
      expect(stripHtmlPreservingEm(hit?._highlightResult?.comment_text?.value ?? '')).toBe(
        stripped,
      );
    },
  );

  /** Story 4974451 (excerpt): its stored text typed a paragraph tag as `&#60;p&#62;`. */
  const STORY_TEXT =
    'And upon reading further it looks like they only have one data center in the US.&#60;p&#62;What I don&#x27;t understand is why doesn&#x27;t Netflix failover to another datacenter?';

  it('puts back the references of every highlighted field: a story text and a title (hit 12631942)', async () => {
    const [story, poll] = await searchHits([
      {
        objectID: '4974451',
        story_text: STORY_TEXT,
        _highlightResult: {
          story_text: {
            matchLevel: 'full',
            matchedWords: ['netflix'],
            value:
              "And upon reading further it looks like they only have one data center in the US.<p>What I don't understand is why doesn't <em>Netflix</em> failover to another datacenter?",
          },
        },
      },
      {
        objectID: '12631942',
        title: "Xss  '';--“=&{()}&#x22;",
        _highlightResult: {
          title: { matchLevel: 'none', matchedWords: [], value: "Xss  '';--“=&{()}\"" },
        },
      },
    ]);

    expect(stripHtmlPreservingEm(story?._highlightResult?.story_text?.value ?? '')).toBe(
      "And upon reading further it looks like they only have one data center in the US.<p>What I don't understand is why doesn't <em>Netflix</em> failover to another datacenter?",
    );
    expect(poll?._highlightResult?.title?.value).toBe("Xss  '';--“=&{()}&#x22;");
  });

  it('leaves a highlight as sent when the hit carries no raw text for its field', async () => {
    const [hit] = await searchHits([
      {
        objectID: '1',
        comment_text: null,
        _highlightResult: {
          comment_text: { matchLevel: 'none', matchedWords: [], value: 'a <b> c' },
        },
      },
    ]);
    expect(hit?._highlightResult?.comment_text?.value).toBe('a <b> c');
  });

  it('passes a hit with no highlights through unchanged', async () => {
    const plain = { objectID: '2', title: 'T &#38; U', author: 'a' };
    expect(await searchHits([plain])).toEqual([plain]);
  });
});

describe('restoreNumericReferences — worst-case timing', () => {
  /** Each timed field's highlight value, keyed by the field. */
  const values = new Map<string, string>();

  /**
   * A field about `n` characters long — `fieldUnit` repeated between a head
   * and a tail — registered with its highlight value: `valueUnit` repeated as
   * often, between the value's own head and tail.
   */
  const field =
    (
      fieldUnit: string,
      valueUnit: string,
      [fieldHead, valueHead] = ['', ''],
      [fieldTail, valueTail] = ['', ''],
    ) =>
    (n: number) => {
      const copies = Math.ceil(n / fieldUnit.length);
      const raw = fieldHead + fieldUnit.repeat(copies) + fieldTail;
      values.set(raw, valueHead + valueUnit.repeat(copies) + valueTail);
      return raw;
    };

  /** A head that puts a numeric reference in the field, so the walk runs. */
  const AMPERSAND: [string, string] = ['&#38;', '&'];

  const run = (raw: string) => {
    restoreNumericReferences(values.get(raw) ?? '', raw);
  };

  it.each([
    ['every character a decoded "<"', field('&#60;', '<')],
    ['a marker around every word', field('ab ', '<em>ab</em> ', AMPERSAND)],
    ['markers the field spells in references', field('&#60;em&#62;', '<em>')],
    ['repeated "<em" with no ">"', field('<em', '<em', AMPERSAND)],
    ['one "&#" and a run of digits', field('1', '1', ['&#', '&#'])],
    ['a run of "&#1" with no ";"', field('&#1', '&#1')],
    ['one long line ending in a break', field('§1 x', '§1 x', AMPERSAND, ['\ny', '\ny'])],
    ['line breaks throughout', field('  \r\n', '  \r\n', AMPERSAND)],
    ['a value that parts from its field at the end', field('&#60;', '<', ['', ''], ['a', 'b'])],
    ['a field that runs on past its value', field('&#60;', '<', ['', ''], ['abc', ''])],
  ])(
    'stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run });
    },
    0,
  );
});

// ---------------------------------------------------------------------------
// extractDomain
// ---------------------------------------------------------------------------

describe('extractDomain', () => {
  it('returns bare hostname for a valid URL', () => {
    expect(extractDomain('https://example.com/path')).toBe('example.com');
  });

  it('strips leading www.', () => {
    expect(extractDomain('https://www.github.com/cyanheads')).toBe('github.com');
  });

  it('does not strip non-leading www', () => {
    expect(extractDomain('https://docs.www.example.com/x')).toBe('docs.www.example.com');
  });

  it('lowercases via URL parser', () => {
    expect(extractDomain('https://GitHub.com/x')).toBe('github.com');
  });

  it('returns undefined for undefined', () => {
    expect(extractDomain(undefined)).toBeUndefined();
  });

  it('returns undefined for empty string', () => {
    expect(extractDomain('')).toBeUndefined();
  });

  it('returns undefined for unparseable URLs', () => {
    expect(extractDomain('not a url')).toBeUndefined();
    expect(extractDomain('foo.com')).toBeUndefined();
  });

  it('handles URLs with ports', () => {
    expect(extractDomain('http://localhost:3000/x')).toBe('localhost');
  });
});

// ---------------------------------------------------------------------------
// normalizeUrl
// ---------------------------------------------------------------------------

describe('normalizeUrl', () => {
  it('returns trimmed string for valid URL', () => {
    expect(normalizeUrl('  https://example.com  ')).toBe('https://example.com');
  });

  it('returns undefined for empty string', () => {
    expect(normalizeUrl('')).toBeUndefined();
  });

  it('returns undefined for whitespace-only string', () => {
    expect(normalizeUrl('   ')).toBeUndefined();
  });

  it('returns undefined for null', () => {
    expect(normalizeUrl(null)).toBeUndefined();
  });

  it('returns undefined for undefined', () => {
    expect(normalizeUrl(undefined)).toBeUndefined();
  });

  it('returns undefined when called with no arguments', () => {
    expect(normalizeUrl()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// getHnService / initHnService
// ---------------------------------------------------------------------------

describe('getHnService / initHnService', () => {
  beforeEach(() => {
    /**
     * Reset module registry so each test gets fresh module-level singletons
     * (_service in hn-service, _config in server-config).
     */
    vi.resetModules();
  });

  it('throws before initHnService is called', async () => {
    const mod = await import('@/services/hn/hn-service.js');
    expect(() => mod.getHnService()).toThrow('HnService not initialized');
  });

  it('returns an HnService instance after init', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '5';
    const mod = await import('@/services/hn/hn-service.js');
    mod.initHnService();
    const service = mod.getHnService();
    expect(service).toBeInstanceOf(mod.HnService);
  });

  it('returns the same instance on repeated calls', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '5';
    const mod = await import('@/services/hn/hn-service.js');
    mod.initHnService();
    expect(mod.getHnService()).toBe(mod.getHnService());
  });

  it('uses HN_CONCURRENCY_LIMIT from env', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '3';
    const mod = await import('@/services/hn/hn-service.js');
    mod.initHnService();
    const service = mod.getHnService();
    // concurrencyLimit is private, so verify via the class being constructed
    // without throwing — the env var was accepted by the config schema
    expect(service).toBeInstanceOf(mod.HnService);
  });

  it('falls back to default concurrency when env var is unset', async () => {
    delete process.env.HN_CONCURRENCY_LIMIT;
    const mod = await import('@/services/hn/hn-service.js');
    mod.initHnService();
    expect(mod.getHnService()).toBeInstanceOf(mod.HnService);
  });
});

// ---------------------------------------------------------------------------
// HnService.fetchItems — concurrent batch behavior
// ---------------------------------------------------------------------------

describe('HnService.fetchItems', () => {
  it('returns empty array for empty input without making any fetch calls', async () => {
    const svc = new HnService(5);
    const ctx = createMockContext();
    const result = await svc.fetchItems([], ctx);
    expect(result).toEqual([]);
  });

  it('returns a failed slot for an item that fails after retries (does not throw)', async () => {
    /** Patch fetchItem to throw on id=2 only. */
    const svc = new HnService(2);
    const ctx = createMockContext();
    const failure = new Error('network failure');
    const fetchItemSpy = vi.spyOn(svc, 'fetchItem').mockImplementation(async (id: number) => {
      if (id === 2) throw failure;
      return { id, type: 'story' as const };
    });

    const result = await svc.fetchItems([1, 2, 3], ctx);

    expect(result).toEqual([
      { kind: 'item', id: 1, item: { id: 1, type: 'story' } },
      { kind: 'failed', id: 2, error: failure },
      { kind: 'item', id: 3, item: { id: 3, type: 'story' } },
    ]);
    fetchItemSpy.mockRestore();
  });

  it('rethrows a caller cancellation instead of absorbing it as a per-item failure', async () => {
    /**
     * A caller that went away is not a bad item: the batch must reject rather
     * than fill a failed slot and keep fetching for nobody. Concurrency 1 makes
     * the abort-then-stop ordering deterministic.
     */
    const svc = new HnService(1);
    const ctx = createMockContext();
    const warnSpy = vi.spyOn(ctx.log, 'warning');
    const attempted: number[] = [];
    const fetchItemSpy = vi.spyOn(svc, 'fetchItem').mockImplementation(async (id: number) => {
      attempted.push(id);
      if (id === 2) {
        throw new McpError(JsonRpcErrorCode.RequestCancelled, 'client went away');
      }
      return { id, type: 'story' as const };
    });

    await expect(svc.fetchItems([1, 2, 3], ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    expect(attempted).toEqual([1, 2]); // id=3 is never spent on an absent caller
    expect(warnSpy).not.toHaveBeenCalled(); // not logged as an item failure
    warnSpy.mockRestore();
    fetchItemSpy.mockRestore();
  });

  it('preserves input order regardless of which worker resolves first', async () => {
    /** Simulate id=1 being slow by resolving after id=2 in a concurrency=1 setup. */
    const svc = new HnService(1);
    const ctx = createMockContext();
    const order: number[] = [];
    const fetchItemSpy = vi.spyOn(svc, 'fetchItem').mockImplementation(async (id: number) => {
      order.push(id);
      return { id, type: 'story' as const };
    });

    const result = await svc.fetchItems([10, 20, 30], ctx);

    expect(result.map((r) => r.id)).toEqual([10, 20, 30]);
    fetchItemSpy.mockRestore();
  });
});

describe('HnService.fetchItems against a stubbed HN API', () => {
  /**
   * Route item fetches by ID: a number answers that HTTP status, `null` is
   * Firebase's answer for an item that does not exist, anything else is the
   * item body.
   */
  function stubItems(
    routes: Record<number, HnItem | null | number>,
    headers?: Record<string, string>,
  ) {
    const { requested } = stubHnApi(
      Object.fromEntries(
        Object.entries(routes).map(([id, route]) => [
          `/item/${id}.json`,
          typeof route === 'number' ? httpStatus(route, headers) : route,
        ]),
      ),
    );
    return {
      /** How many times each item id was requested. */
      attempts: () => {
        const counts: Record<number, number> = {};
        for (const path of requested()) {
          const id = Number(/^\/item\/(\d+)\.json$/.exec(path)?.[1]);
          counts[id] = (counts[id] ?? 0) + 1;
        }
        return counts;
      },
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('distinguishes a returned item, an absent item, and a failed fetch', async () => {
    vi.useFakeTimers();
    stubItems({ 1: { id: 1, type: 'story' }, 2: null, 3: 500 });

    const pending = new HnService(3).fetchItems([1, 2, 3], createMockContext());
    await vi.advanceTimersByTimeAsync(120_000);
    const slots = await pending;

    expect(slots[0]).toEqual({ kind: 'item', id: 1, item: { id: 1, type: 'story' } });
    expect(slots[1]).toEqual({ kind: 'absent', id: 2 });
    expect(slots[2]).toMatchObject({ kind: 'failed', id: 3 });
    const { error } = slots[2] as { error: McpError };
    expect(error).toBeInstanceOf(McpError);
    expect(error.data).toMatchObject({ reason: 'upstream_unavailable', status: 500 });
  });

  it('keeps a dead or deleted item as an item slot for the caller to filter', async () => {
    stubItems({
      1: { id: 1, type: 'comment', dead: true },
      2: { id: 2, type: 'comment', deleted: true },
    });

    const slots = await new HnService(2).fetchItems([1, 2], createMockContext());

    expect(slots.map((s) => s.kind)).toEqual(['item', 'item']);
  });

  it('stops the batch at a rate-limited item and reports the unfetched slots as failed', async () => {
    /** Concurrency 1 fixes the order: 1 succeeds, 2 exhausts its retries on 429, 3 and 4 never start. */
    vi.useFakeTimers();
    const { attempts } = stubItems({ 1: { id: 1, type: 'story' }, 2: 429, 3: 500, 4: 500 });
    const ctx = createMockContext();
    const warnSpy = vi.spyOn(ctx.log, 'warning');

    const pending = new HnService(1).fetchItems([1, 2, 3, 4], ctx);
    await vi.advanceTimersByTimeAsync(120_000);
    const slots = await pending;

    expect(attempts()).toEqual({ 1: 1, 2: 4 });
    expect(slots.map((s) => [s.id, s.kind])).toEqual([
      [1, 'item'],
      [2, 'failed'],
      [3, 'failed'],
      [4, 'failed'],
    ]);
    const rateLimit = (slots[1] as { error: McpError }).error;
    expect(rateLimit.data?.reason).toBe('upstream_rate_limited');
    /** The skipped slots carry the rate-limit error that stopped the batch. */
    expect((slots[2] as { error: unknown }).error).toBe(rateLimit);
    expect((slots[3] as { error: unknown }).error).toBe(rateLimit);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('rate-limited'),
      expect.objectContaining({ skipped: 2 }),
    );
  });

  it('lets in-flight fetches settle but starts none after a rate limit', async () => {
    /** Retry-After past the budget fails each 429 fast; three workers start three fetches, then stop. */
    const routes = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [i + 1, 429]));
    const { attempts } = stubItems(routes, { 'Retry-After': '120' });

    const slots = await new HnService(3).fetchItems(
      Array.from({ length: 10 }, (_, i) => i + 1),
      createMockContext(),
    );

    expect(attempts()).toEqual({ 1: 1, 2: 1, 3: 1 });
    expect(slots).toHaveLength(10);
    expect(slots.every((s) => s.kind === 'failed')).toBe(true);
    expect((slots[9] as { error: McpError }).error.data).toMatchObject({
      reason: 'upstream_rate_limited',
      retryAfter: 120,
    });
  });

  it('does not stop the batch for a failure other than a rate limit', async () => {
    const { attempts } = stubItems({ 1: 400, 2: { id: 2, type: 'story' }, 3: 400 });

    const slots = await new HnService(1).fetchItems([1, 2, 3], createMockContext());

    expect(attempts()).toEqual({ 1: 1, 2: 1, 3: 1 });
    expect(slots.map((s) => s.kind)).toEqual(['failed', 'item', 'failed']);
  });

  describe('with a deadline', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('fails a fetch still running at the deadline, retries and backoff included, as a slot', async () => {
      stubHnApi({
        '/item/1.json': stall(Number.POSITIVE_INFINITY),
        '/item/2.json': { id: 2, type: 'story' },
      });
      const startedAt = Date.now();
      let settledAfter = Number.NaN;

      const pending = new HnService(2)
        .fetchItems([1, 2], createMockContext(), startedAt + 15_000)
        .then((slots) => {
          settledAfter = Date.now() - startedAt;
          return slots;
        });
      await vi.advanceTimersByTimeAsync(120_000);
      const slots = await pending;

      /** Unbounded, a hung fetch spends four 10-second attempts and the backoff between them. */
      expect(settledAfter).toBe(15_000);
      expect(slots[1]).toEqual({ kind: 'item', id: 2, item: { id: 2, type: 'story' } });
      expect(slots[0]).toMatchObject({ kind: 'failed', id: 1 });
      const { error } = slots[0] as { error: McpError };
      expect(error).toBeInstanceOf(McpError);
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data).toMatchObject({ reason: 'retry_deadline_exceeded' });
    });

    it('still rethrows a caller cancellation when it lands, starting nothing more', async () => {
      const { requested } = stubHnApi({
        '/item/1.json': stall(Number.POSITIVE_INFINITY),
        '/item/2.json': { id: 2, type: 'story' },
      });
      const controller = new AbortController();
      const ctx = createMockContext({ signal: controller.signal });
      const warnSpy = vi.spyOn(ctx.log, 'warning');
      const startedAt = Date.now();
      let settledAfter = Number.NaN;

      const pending = new HnService(1).fetchItems([1, 2], ctx, startedAt + 15_000).finally(() => {
        settledAfter = Date.now() - startedAt;
      });
      const settled = expect(pending).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      controller.abort();
      await vi.advanceTimersByTimeAsync(60_000);
      await settled;

      expect(settledAfter).toBe(1_000);
      expect(requested()).toEqual(['/item/1.json']);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('fails a 429 whose Retry-After outlasts the time left at once, keeping its retryAfter', async () => {
      /** 20 s is inside the retry cap, so a retry would sleep it out, but past the 15 s left. */
      const { attempts } = stubItems({ 1: 429 }, { 'Retry-After': '20' });
      const startedAt = Date.now();
      let settledAfter = Number.NaN;

      const pending = new HnService(1)
        .fetchItems([1], createMockContext(), startedAt + 15_000)
        .finally(() => {
          settledAfter = Date.now() - startedAt;
        });
      await vi.advanceTimersByTimeAsync(120_000);
      const [slot] = await pending;

      expect(settledAfter).toBe(0);
      expect(attempts()).toEqual({ 1: 1 });
      expect(slot).toMatchObject({ kind: 'failed', id: 1 });
      const { error } = slot as { error: McpError };
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({
        reason: 'upstream_rate_limited',
        status: 429,
        retryAfter: 20,
      });
    });

    it('classifies a 429 whose backoff the deadline cuts short as upstream_rate_limited, and stops the batch', async () => {
      /** No Retry-After: the first backoff (at least 750 ms) outlasts the 500 ms left. */
      const { attempts } = stubItems({ 1: 429, 2: { id: 2, type: 'story' } });

      const pending = new HnService(1).fetchItems([1, 2], createMockContext(), Date.now() + 500);
      await vi.advanceTimersByTimeAsync(120_000);
      const slots = await pending;

      expect(attempts()).toEqual({ 1: 1 });
      expect(slots.map((s) => s.kind)).toEqual(['failed', 'failed']);
      const { error } = slots[0] as { error: McpError };
      expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', status: 429 });
      expect((slots[1] as { error: unknown }).error).toBe(error);
    });

    it('keeps a 5xx whose backoff the deadline cuts short on upstream_unavailable', async () => {
      const { attempts } = stubItems({ 1: 503 });

      const pending = new HnService(1).fetchItems([1], createMockContext(), Date.now() + 500);
      await vi.advanceTimersByTimeAsync(120_000);
      const [slot] = await pending;

      expect(attempts()).toEqual({ 1: 1 });
      const { error } = slot as { error: McpError };
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'upstream_unavailable', status: 503 });
    });

    it('starts no fetch past the deadline and fails every unstarted slot with a Timeout', async () => {
      /** Concurrency 1: item 1 hangs until the deadline cuts it, so 2 and 3 never get a turn. */
      const { requested } = stubHnApi({
        '/item/1.json': stall(Number.POSITIVE_INFINITY),
        '/item/2.json': { id: 2, type: 'story' },
        '/item/3.json': { id: 3, type: 'story' },
      });
      const ctx = createMockContext();
      const warnSpy = vi.spyOn(ctx.log, 'warning');
      const startedAt = Date.now();
      let settledAfter = Number.NaN;

      const pending = new HnService(1)
        .fetchItems([1, 2, 3], ctx, startedAt + 15_000)
        .finally(() => {
          settledAfter = Date.now() - startedAt;
        });
      await vi.advanceTimersByTimeAsync(120_000);
      const slots = await pending;

      expect(settledAfter).toBe(15_000);
      /** Item 1's first attempt times out at 10 s; its retry is cut at 15 s. */
      expect(requested()).toEqual(['/item/1.json', '/item/1.json']);
      expect(slots.map((s) => [s.id, s.kind])).toEqual([
        [1, 'failed'],
        [2, 'failed'],
        [3, 'failed'],
      ]);
      const unstarted = (slots[1] as { error: McpError }).error;
      expect(unstarted).toBeInstanceOf(McpError);
      expect(unstarted.code).toBe(JsonRpcErrorCode.Timeout);
      expect(unstarted.data).toMatchObject({ reason: 'deadline_exceeded' });
      expect((slots[2] as { error: unknown }).error).toBe(unstarted);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('time budget'),
        expect.objectContaining({ skipped: 2 }),
      );
    });

    it('sends nothing when called past its deadline', async () => {
      const { requested } = stubHnApi({
        '/item/1.json': { id: 1, type: 'story' },
        '/item/2.json': { id: 2, type: 'story' },
      });

      const slots = await new HnService(2).fetchItems([1, 2], createMockContext(), Date.now() - 1);

      expect(requested()).toEqual([]);
      expect(slots.map((s) => [s.id, s.kind])).toEqual([
        [1, 'failed'],
        [2, 'failed'],
      ]);
      expect((slots[0] as { error: McpError }).error.data).toMatchObject({
        reason: 'deadline_exceeded',
      });
    });

    it('reports a rate limit, not the deadline, for the slots a 429 left unstarted', async () => {
      /**
       * Concurrency 2: item 2's 429 fails fast at once (Retry-After past the retry
       * cap) while item 1 hangs until the deadline cuts it, so item 3 is left
       * unstarted by both.
       */
      const { requested } = stubHnApi({
        '/item/1.json': stall(Number.POSITIVE_INFINITY),
        '/item/2.json': httpStatus(429, { 'Retry-After': '120' }),
        '/item/3.json': { id: 3, type: 'story' },
      });

      const pending = new HnService(2).fetchItems(
        [1, 2, 3],
        createMockContext(),
        Date.now() + 15_000,
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const slots = (await pending) as Array<{ error: McpError }>;

      expect(requested()).not.toContain('/item/3.json');
      expect(slots[0]?.error.data).toMatchObject({ reason: 'retry_deadline_exceeded' });
      expect(slots[2]?.error).toBe(slots[1]?.error);
      expect(slots[2]?.error.data).toMatchObject({ reason: 'upstream_rate_limited' });
    });

    it.each([
      [
        'fetchFeed',
        '/topstories.json',
        (svc: HnService, deadline: number) => svc.fetchFeed('top', createMockContext(), deadline),
      ],
      [
        'fetchUser',
        '/user/pg.json',
        (svc: HnService, deadline: number) => svc.fetchUser('pg', createMockContext(), deadline),
      ],
    ])(
      '%s ends a hung request at its deadline, retries and backoff included',
      async (_name, route, run) => {
        stubHnApi({ [route]: stall(Number.POSITIVE_INFINITY) });
        const startedAt = Date.now();
        let settledAfter = Number.NaN;

        const pending = run(new HnService(1), startedAt + 15_000).finally(() => {
          settledAfter = Date.now() - startedAt;
        });
        const settled = expect(pending).rejects.toMatchObject({
          code: JsonRpcErrorCode.Timeout,
          data: { reason: 'retry_deadline_exceeded' },
        });
        await vi.advanceTimersByTimeAsync(120_000);
        await settled;

        /** Unbounded, the hung request runs its four 10-second attempts and three backoffs. */
        expect(settledAfter).toBe(15_000);
      },
    );
  });

  describe('isDeadlineCut', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });

    afterEach(() => {
      vi.mocked(Math.random).mockRestore();
    });

    it('is true for a slot the deadline cut in flight and for one it left unstarted', async () => {
      stubHnApi({
        '/item/1.json': stall(Number.POSITIVE_INFINITY),
        '/item/2.json': { id: 2, type: 'story' },
      });

      const pending = new HnService(1).fetchItems([1, 2], createMockContext(), Date.now() + 15_000);
      await vi.advanceTimersByTimeAsync(120_000);
      const [inFlight, unstarted] = (await pending) as Array<{ error: unknown }>;

      expect(isDeadlineCut(inFlight?.error)).toBe(true);
      expect(isDeadlineCut(unstarted?.error)).toBe(true);
    });

    it('is false for a hung fetch whose whole retry ladder fits before the deadline', async () => {
      /** Jitter pinned: 4 × 10 s attempts plus 1 + 2 + 4 s of backoff = 47 s, inside 50 s. */
      stubHnApi({ '/item/1.json': stall(Number.POSITIVE_INFINITY) });
      const startedAt = Date.now();
      let settledAfter = Number.NaN;

      const pending = new HnService(1)
        .fetchItems([1], createMockContext(), startedAt + 50_000)
        .finally(() => {
          settledAfter = Date.now() - startedAt;
        });
      await vi.advanceTimersByTimeAsync(120_000);
      const [slot] = (await pending) as Array<{ kind: string; error: McpError }>;

      expect(settledAfter).toBe(47_000);
      expect(slot?.kind).toBe('failed');
      expect(slot?.error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(isDeadlineCut(slot?.error)).toBe(false);
    });

    it.each([
      [
        'a rate limit',
        new McpError(JsonRpcErrorCode.RateLimited, 'x', { reason: 'upstream_rate_limited' }),
      ],
      ['a Timeout with no reason', new McpError(JsonRpcErrorCode.Timeout, 'x')],
      ['a plain Error', new Error('retry_deadline_exceeded')],
      ['undefined', undefined],
    ])('is false for %s', (_label, error) => {
      expect(isDeadlineCut(error)).toBe(false);
    });
  });

  it('rethrows a caller cancellation that lands during a retry backoff, starting nothing more', async () => {
    vi.useFakeTimers();
    const { attempts } = stubItems({ 1: 500, 2: { id: 2, type: 'story' } });
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal });
    const warnSpy = vi.spyOn(ctx.log, 'warning');

    const pending = new HnService(1).fetchItems([1, 2], ctx);
    const settled = expect(pending).rejects.toSatisfy(
      (error) => controller.signal.aborted && error === controller.signal.reason,
    );
    /** The first attempt's 500 has landed; the retry is sleeping its backoff. */
    await vi.advanceTimersByTimeAsync(100);
    expect(attempts()).toEqual({ 1: 1 });
    controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    await settled;

    expect(attempts()).toEqual({ 1: 1 });
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// settlePage
// ---------------------------------------------------------------------------

describe('settlePage', () => {
  const live: HnItem = { id: 1, type: 'story' };
  const dead: HnItem = { id: 2, type: 'story', dead: true };
  const deleted: HnItem = { id: 3, type: 'comment', deleted: true };
  const item = (i: HnItem): ItemSlot => ({ kind: 'item', id: i.id, item: i });
  const failed = (id: number, error: unknown = new Error(`item ${id}`)): ItemSlot => ({
    kind: 'failed',
    id,
    error,
  });

  it('keeps live items in order and lists failed ids apart from dead, deleted, and absent ones', () => {
    const b: HnItem = { id: 20, type: 'comment' };
    const page = settlePage([
      item(live),
      failed(7),
      item(dead),
      { kind: 'absent', id: 8 },
      item(b),
      item(deleted),
      failed(9),
    ]);

    expect(page).toEqual({
      items: [live, b],
      live: [
        { item: live, slot: 0 },
        { item: b, slot: 4 },
      ],
      failedIds: [7, 9],
      omitted: { deleted: 1, dead: 1, missing: 1 },
    });
  });

  it('returns no failed ids when nothing failed', () => {
    expect(settlePage([item(live), item(dead)])).toEqual({
      items: [live],
      live: [{ item: live, slot: 0 }],
      failedIds: [],
      omitted: { deleted: 0, dead: 1, missing: 0 },
    });
  });

  it('returns an empty page for an empty batch without throwing', () => {
    expect(settlePage([])).toEqual({
      items: [],
      live: [],
      failedIds: [],
      omitted: { deleted: 0, dead: 0, missing: 0 },
    });
  });

  it('returns an empty page, not a throw, when the non-failed slots are all dead or absent', () => {
    expect(settlePage([failed(1), item(dead), { kind: 'absent', id: 4 }])).toEqual({
      items: [],
      live: [],
      failedIds: [1],
      omitted: { deleted: 0, dead: 1, missing: 1 },
    });
  });

  it('returns an empty page, not a throw, when every slot is absent', () => {
    expect(
      settlePage([
        { kind: 'absent', id: 1 },
        { kind: 'absent', id: 2 },
      ]),
    ).toEqual({
      items: [],
      live: [],
      failedIds: [],
      omitted: { deleted: 0, dead: 0, missing: 2 },
    });
  });

  describe('live slots and omitted counts', () => {
    const b: HnItem = { id: 20, type: 'story' };
    const both: HnItem = { id: 5, type: 'story', dead: true, deleted: true };
    const absent = (id: number): ItemSlot => ({ kind: 'absent', id });
    const none = { deleted: 0, dead: 0, missing: 0 };

    /**
     * Each live item's index in the slots passed, counted before anything
     * drops; and the dropped slots by kind. A failed slot keeps its index (the
     * next live item's index skips it) and is in no count.
     */
    it.each<[string, ItemSlot[], number[], typeof none]>([
      ['every slot live', [item(live), item(b)], [0, 1], none],
      [
        'a dead slot between live ones',
        [item(live), item(dead), item(b)],
        [0, 2],
        { ...none, dead: 1 },
      ],
      [
        'a deleted slot first',
        [item(deleted), item(live), item(b)],
        [1, 2],
        { ...none, deleted: 1 },
      ],
      ['an absent slot last', [item(live), item(b), absent(9)], [0, 1], { ...none, missing: 1 }],
      ['a failed slot between live ones', [item(live), failed(7), item(b)], [0, 2], none],
      [
        'an item flagged both deleted and dead, counted once as deleted',
        [item(both), item(live)],
        [1],
        { ...none, deleted: 1 },
      ],
      [
        'several of each kind',
        [
          item(dead),
          item(deleted),
          absent(8),
          item(live),
          item(both),
          failed(7),
          item(dead),
          absent(9),
          item(b),
        ],
        [3, 8],
        { deleted: 2, dead: 2, missing: 2 },
      ],
    ])('%s', (_label, slots, liveSlots, omitted) => {
      const page = settlePage(slots);
      const liveItems = liveSlots.map((i) => (slots[i] as { item: HnItem }).item);

      expect(page.live).toEqual(liveSlots.map((slot, i) => ({ item: liveItems[i], slot })));
      expect(page.items).toEqual(liveItems);
      expect(page.omitted).toEqual(omitted);
      /** Every slot is live, omitted, or failed, exactly once. */
      const { deleted: d, dead: k, missing: m } = page.omitted;
      expect(page.items.length + d + k + m + page.failedIds.length).toBe(slots.length);
    });
  });

  describe('when every slot failed', () => {
    /** The shapes the fetch path leaves on a failed slot. */
    const hung = new McpError(
      JsonRpcErrorCode.Timeout,
      'fetch GET … timed out. (failed after 4 attempts)',
      { errorSource: 'FetchTimeout', retryAttempts: 4 },
    );
    const retryCut = new McpError(
      JsonRpcErrorCode.Timeout,
      'hn.fetchItem exceeded its retry deadline.',
      { reason: 'retry_deadline_exceeded' },
    );
    const unstarted = new McpError(JsonRpcErrorCode.Timeout, 'The time budget ran out.', {
      reason: 'deadline_exceeded',
    });
    const unreachable = new McpError(
      JsonRpcErrorCode.ServiceUnavailable,
      'Network error during fetch GET …: fetch failed (failed after 4 attempts)',
      { errorSource: 'FetchNetworkErrorWrapper' },
    );
    const limited = new McpError(JsonRpcErrorCode.RateLimited, 'HN API returned HTTP 429.', {
      reason: 'upstream_rate_limited',
      retryAfter: 120,
    });
    const down = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'HN API returned HTTP 500.', {
      reason: 'upstream_unavailable',
      status: 500,
    });
    const html = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'HN API returned HTML.', {
      reason: 'upstream_html',
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    /** The value `settlePage` throws for a page whose slots failed with `errors`, in order. */
    function thrownFor(errors: readonly unknown[]): unknown {
      try {
        settlePage(errors.map((error, i) => failed(i + 1, error)));
      } catch (error) {
        return error;
      }
      throw new Error('settlePage returned instead of throwing');
    }

    it('throws a rate-limited slot unchanged wherever it sits, over more frequent causes', () => {
      expect(thrownFor([hung, hung, hung, limited, down])).toBe(limited);
    });

    it('throws the earliest of several rate-limited slots, whose Retry-After the batch stopped on', () => {
      /** A fetch already in flight when the batch stopped can settle on a 429 of its own. */
      const limitedLater = new McpError(JsonRpcErrorCode.RateLimited, 'HN API returned HTTP 429.', {
        reason: 'upstream_rate_limited',
        retryAfter: 30,
      });
      expect(thrownFor([hung, limited, limitedLater, limitedLater])).toBe(limited);
    });

    it.each([
      ['the most frequent declared reason', [down, down, hung], down],
      ['the most frequent declared reason after a less frequent cause', [hung, down, down], down],
      ['the earlier of two declared reasons tied for most frequent', [html, down], html],
      ['a declared reason tied with no answer and ahead of it', [down, unreachable], down],
    ])('throws %s unchanged', (_label, errors, expected) => {
      expect(thrownFor(errors)).toBe(expected);
    });

    it("throws the earliest slot's error of the winning declared reason, not a later one", () => {
      /** The same reason on a different status: which slot's error is thrown shows on `data.status`. */
      const down503 = new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'HN API returned HTTP 503.',
        { reason: 'upstream_unavailable', status: 503 },
      );
      expect(thrownFor([hung, down, down503, down503])).toBe(down);
    });

    it.each([
      ['every fetch timed out after its retries', [hung, hung], 0],
      ['every fetch failed to connect', [unreachable], 0],
      ['the budget cut or left unstarted some of them', [hung, retryCut, unstarted, unstarted], 3],
      ['no answer outnumbers a declared reason', [hung, retryCut, unreachable, down], 1],
      ['no answer comes first in a tie with a declared reason', [unstarted, down], 1],
    ])('throws upstream_no_response when %s', (_label, errors, budgetCut) => {
      const error = thrownFor(errors) as McpError;

      expect(error).toBeInstanceOf(McpError);
      expect(error.code).toBe(JsonRpcErrorCode.Timeout);
      expect(error.data).toEqual({
        reason: 'upstream_no_response',
        itemCount: errors.length,
        budgetCut,
      });
      /** The first slot that got no answer rides the cause chain into the server log. */
      expect(error.cause).toBe(errors[0]);
    });

    it.each([
      [
        [hung, hung, hung],
        "The HN API did not answer for any item on this page (3 items, 0 cut by this call's 50-second time budget).",
      ],
      [
        [retryCut],
        "The HN API did not answer for any item on this page (1 item, 1 cut by this call's 50-second time budget).",
      ],
      /** Slot 4 answered HTTP 500, so the message counts only the three that got no answer. */
      [
        [hung, retryCut, unreachable, down],
        "The HN API did not answer for 3 of the 4 items on this page and answered the rest with an error (1 cut by this call's 50-second time budget).",
      ],
      [
        [down, unstarted, html, unstarted, unstarted],
        "The HN API did not answer for 3 of the 5 items on this page and answered the rest with an error (3 cut by this call's 50-second time budget).",
      ],
    ])('names the item count and the budget cut in the message (case %#)', (errors, message) => {
      expect((thrownFor(errors) as McpError).message).toBe(message);
    });

    it.each([
      ['a thrown value that is not an McpError', new TypeError('unexpected item shape')],
      [
        'a reason-less McpError of a code other than Timeout or ServiceUnavailable',
        new McpError(JsonRpcErrorCode.InternalError, 'item parse failed'),
      ],
    ])('throws %s unchanged, never as upstream_no_response', (_label, unknown) => {
      expect(thrownFor([unknown, unknown, hung])).toBe(unknown);
    });

    it('reads the connection failure the real fetch path leaves as no answer', async () => {
      vi.useFakeTimers();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          throw new TypeError('fetch failed');
        }),
      );

      const pending = new HnService(2).fetchItems([1, 2], createMockContext());
      await vi.advanceTimersByTimeAsync(120_000);
      const slots = await pending;

      expect(slots.map((s) => s.kind)).toEqual(['failed', 'failed']);
      expect(thrownFor(slots.map((s) => (s as { error: unknown }).error))).toMatchObject({
        code: JsonRpcErrorCode.Timeout,
        data: { reason: 'upstream_no_response', itemCount: 2, budgetCut: 0 },
      });
    });
  });
});

// ---------------------------------------------------------------------------
// describeOmitted
// ---------------------------------------------------------------------------

describe('describeOmitted', () => {
  it.each([
    [{ deleted: 2, dead: 1, missing: 0 }, 3, '2 deleted, 1 dead'],
    [{ deleted: 1, dead: 1, missing: 1 }, 3, '1 deleted, 1 dead, 1 missing'],
    [{ deleted: 0, dead: 1, missing: 0 }, 1, '1 dead'],
    [{ deleted: 0, dead: 0, missing: 4 }, 4, '4 missing'],
    [{ deleted: 0, dead: 2, missing: 1 }, 3, '2 dead, 1 missing'],
    [{ deleted: 3, dead: 0, missing: 2 }, 5, '3 deleted, 2 missing'],
  ])('words %o as %i omitted: "%s"', (omitted, total, kinds) => {
    expect(describeOmitted(omitted)).toEqual({ total, kinds });
  });

  it('returns undefined when nothing was omitted', () => {
    expect(describeOmitted({ deleted: 0, dead: 0, missing: 0 })).toBeUndefined();
  });

  it("words the counts settlePage returns for a page's dropped slots", () => {
    const page = settlePage([
      { kind: 'item', id: 101, item: { id: 101, type: 'story' } },
      { kind: 'item', id: 102, item: { id: 102, type: 'story', dead: true } },
      { kind: 'item', id: 103, item: { id: 103, type: 'story', deleted: true } },
      { kind: 'absent', id: 104 },
      { kind: 'failed', id: 105, error: new Error('down') },
    ]);
    expect(describeOmitted(page.omitted)).toEqual({
      total: 3,
      kinds: '1 deleted, 1 dead, 1 missing',
    });
  });
});

// ---------------------------------------------------------------------------
// omittedSentence
// ---------------------------------------------------------------------------

describe('omittedSentence', () => {
  it.each([
    [
      { deleted: 0, dead: 1, missing: 0 },
      1,
      'item',
      'on this page',
      '1 of the 1 item on this page is omitted: 1 dead.',
    ],
    [
      { deleted: 0, dead: 1, missing: 0 },
      5,
      'item',
      'on this page',
      '1 of the 5 items on this page is omitted: 1 dead.',
    ],
    [
      { deleted: 2, dead: 1, missing: 0 },
      4,
      'submission',
      'in this window',
      '3 of the 4 submissions in this window are omitted: 2 deleted, 1 dead.',
    ],
  ])('words %o over %i slots', (omitted, slotCount, unit, place, expected) => {
    expect(omittedSentence(omitted, slotCount, unit, place)).toBe(expected);
  });

  it('returns undefined when nothing was omitted', () => {
    expect(
      omittedSentence({ deleted: 0, dead: 0, missing: 0 }, 5, 'item', 'on this page'),
    ).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// rateLimitSentence
// ---------------------------------------------------------------------------

describe('rateLimitSentence', () => {
  const live: ItemSlot = { kind: 'item', id: 1, item: { id: 1, type: 'story' } };
  const failed = (id: number, error: unknown): ItemSlot => ({ kind: 'failed', id, error });
  const limited = (id: number, retryAfter?: unknown) =>
    failed(
      id,
      new McpError(JsonRpcErrorCode.RateLimited, 'The HN API returned HTTP 429.', {
        reason: 'upstream_rate_limited',
        ...(retryAfter !== undefined && { retryAfter }),
      }),
    );
  const unavailable = (id: number) =>
    failed(
      id,
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'The HN API returned HTTP 500.', {
        reason: 'upstream_unavailable',
      }),
    );
  const budgetCut = (id: number) =>
    failed(id, new McpError(JsonRpcErrorCode.Timeout, 'cut', { reason: 'deadline_exceeded' }));

  it.each<[string, ItemSlot[], string]>([
    ['delta-seconds', [live, limited(51, 120)], '120 seconds'],
    ['1 second (singular)', [live, limited(51, 1)], '1 second'],
    ['0 seconds', [live, limited(51, 0)], '0 seconds'],
    ['no header', [live, limited(51)], 'several seconds'],
    ['a non-numeric retryAfter', [live, limited(51, '120')], 'several seconds'],
    ['a negative retryAfter', [live, limited(51, -5)], 'several seconds'],
    ['NaN retryAfter', [live, limited(51, Number.NaN)], 'several seconds'],
    ['infinite retryAfter', [live, limited(51, Number.POSITIVE_INFINITY)], 'several seconds'],
    [
      'the first of several throttled slots, in input order',
      [unavailable(50), limited(51, 60), budgetCut(52), limited(53, 120)],
      '60 seconds',
    ],
  ])('names the wait from %s', (_label, slots, wait) => {
    expect(rateLimitSentence(slots)).toBe(
      ` The HN API is rate-limiting this server: wait ${wait} before retrying.`,
    );
  });

  it.each<[string, ItemSlot[]]>([
    ['an empty batch', []],
    ['live and missing slots', [live, { kind: 'absent', id: 2 }]],
    [
      'failures that are not a 429',
      [live, unavailable(2), budgetCut(3), failed(4, new Error('HTTP 429'))],
    ],
  ])('is empty for %s', (_label, slots) => {
    expect(rateLimitSentence(slots)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// HnService.fetchUser — path-segment encoding
// ---------------------------------------------------------------------------

describe('HnService.fetchUser URL construction', () => {
  /** Captures the URL handed to global fetch and short-circuits with a "no such user" body. */
  function stubFetch(): () => string {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        seen.push(url.toString());
        return new Response('null', { status: 200 });
      }),
    );
    return () => seen[0]!;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a dot-segment username inside the /user/ route instead of escaping to /item/', async () => {
    /**
     * `../item/8863` unencoded resolves to the Firebase item endpoint, which
     * returns a story payload that then fails the user output schema. Encoded,
     * it stays one opaque segment under /user/ and resolves to "not found".
     */
    const firstUrl = stubFetch();
    const result = await new HnService(1).fetchUser('../item/8863', createMockContext());

    const { pathname } = new URL(firstUrl());
    expect(pathname).toBe('/v0/user/..%2Fitem%2F8863.json');
    expect(pathname.startsWith('/v0/user/')).toBe(true);
    expect(pathname).not.toContain('/item/');
    /** One segment for the username — no traversal into a sibling route. */
    expect(pathname.split('/')).toHaveLength(4);
    expect(result).toBeNull();
  });

  it('encodes query and fragment characters rather than truncating the segment', async () => {
    const firstUrl = stubFetch();
    await new HnService(1).fetchUser('a?b#c', createMockContext());

    const parsed = new URL(firstUrl());
    expect(parsed.pathname).toBe('/v0/user/a%3Fb%23c.json');
    expect(parsed.search).toBe('');
    expect(parsed.hash).toBe('');
  });

  it('leaves an ordinary username unescaped', async () => {
    const firstUrl = stubFetch();
    await new HnService(1).fetchUser('pg', createMockContext());

    expect(new URL(firstUrl()).pathname).toBe('/v0/user/pg.json');
  });

  it('preserves username case in the requested path', async () => {
    const firstUrl = stubFetch();
    await new HnService(1).fetchUser('PaulGraham', createMockContext());

    expect(new URL(firstUrl()).pathname).toBe('/v0/user/PaulGraham.json');
  });
});

// ---------------------------------------------------------------------------
// HnService — the User-Agent every request sends
// ---------------------------------------------------------------------------

describe('HnService User-Agent', () => {
  const { version } = JSON.parse(
    readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  const userAgent = `hn-mcp-server/${version} (+https://github.com/cyanheads/hn-mcp-server)`;

  /** The User-Agent of every request the stubbed fetch received, in call order. */
  const sentUserAgents = () =>
    vi
      .mocked(globalThis.fetch)
      .mock.calls.map(([, init]) => new Headers(init?.headers).get('user-agent'));

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it.each([
    ['fetchItem', (svc: HnService) => svc.fetchItem(1, createMockContext())],
    ['fetchFeed', (svc: HnService) => svc.fetchFeed('top', createMockContext())],
    ['fetchUser', (svc: HnService) => svc.fetchUser('pg', createMockContext())],
    [
      'search',
      (svc: HnService) =>
        svc.search({ query: 'x', sort: 'relevance', count: 10, page: 0 }, createMockContext()),
    ],
  ])('%s names this server and its version', async (_name, run) => {
    stubHnApi({
      '/item/1.json': { id: 1, type: 'story' },
      '/topstories.json': [1],
      '/user/pg.json': { id: 'pg', karma: 1, created: 1600000000 },
      '/api/v1/search': { hits: [], nbHits: 0, nbPages: 0, page: 0, hitsPerPage: 10 },
    });

    await run(new HnService(1));

    expect(sentUserAgents()).toEqual([userAgent]);
  });

  it('sends it on every retry attempt too', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
        ++attempts === 1
          ? new Response('upstream error', { status: 503 })
          : Response.json({ id: 1, type: 'story' }),
      ),
    );

    const pending = new HnService(1).fetchItem(1, createMockContext());
    await vi.advanceTimersByTimeAsync(120_000);
    await pending;

    expect(sentUserAgents()).toEqual([userAgent, userAgent]);
  });
});

// ---------------------------------------------------------------------------
// HnService.search — URL construction against the real method, fetch stubbed
// ---------------------------------------------------------------------------

describe('HnService.search URL construction', () => {
  type SearchParams = Parameters<HnService['search']>[0];

  const EMPTY_PAGE = JSON.stringify({ hits: [], hitsPerPage: 10, nbHits: 0, nbPages: 0, page: 0 });

  /** Run the real `search()` against a stubbed fetch and return the one URL it requested. */
  async function requestedUrl(overrides: Partial<SearchParams>): Promise<URL> {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        seen.push(url.toString());
        return new Response(EMPTY_PAGE, { status: 200 });
      }),
    );
    await new HnService(1).search(
      { query: 'x', sort: 'relevance', count: 10, page: 0, ...overrides },
      createMockContext(),
    );
    expect(seen).toHaveLength(1);
    return new URL(seen[0]!);
  }

  const originalTz = process.env.TZ;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('routes sort=relevance to /search endpoint', async () => {
    const url = await requestedUrl({ sort: 'relevance' });
    expect(url.pathname).toBe('/api/v1/search');
  });

  it('routes sort=date to /search_by_date endpoint', async () => {
    const url = await requestedUrl({ sort: 'date' });
    expect(url.pathname).toBe('/api/v1/search_by_date');
  });

  it('encodes query and pagination params', async () => {
    const url = await requestedUrl({ query: 'rust lang', count: 5, page: 2 });
    expect(url.searchParams.get('query')).toBe('rust lang');
    expect(url.searchParams.get('hitsPerPage')).toBe('5');
    expect(url.searchParams.get('page')).toBe('2');
  });

  it('omits the query param entirely for a filter-only search', async () => {
    const url = await requestedUrl({ query: undefined, tags: 'ask_hn' });
    expect(url.searchParams.has('query')).toBe(false);
    expect(url.searchParams.get('tags')).toBe('ask_hn');
  });

  it.each([
    ['pg', '?hitsPerPage=10&page=0&tags=author_pg'],
    ['a-b_c', '?hitsPerPage=10&page=0&tags=author_a-b_c'],
  ])('sends a filter-only search by %s as three params', async (author, expected) => {
    const url = await requestedUrl({ query: undefined, author });
    expect(url.search).toBe(expected);
  });

  it.each(['relevance', 'date'] as const)(
    'asks for the ranking info, which carries parsedQuery, with a query under sort=%s',
    async (sort) => {
      const url = await requestedUrl({ query: '!!!', sort });
      expect(url.searchParams.get('query')).toBe('!!!');
      expect(url.searchParams.get('getRankingInfo')).toBe('1');
      expect(url.searchParams.has('typoTolerance')).toBe(false);
      expect(url.searchParams.has('queryType')).toBe(false);
    },
  );

  it.each(['relevance', 'date'] as const)(
    'sets typoTolerance=false and queryType=prefixNone when urlAlone is true under sort=%s',
    async (sort) => {
      const url = await requestedUrl({
        query: 'en.wikipedia.org/wiki/Zig',
        urlAlone: true,
        restrictSearchableAttributes: ['url'],
        tags: 'story',
        sort,
      });
      expect(url.pathname).toBe(sort === 'date' ? '/api/v1/search_by_date' : '/api/v1/search');
      expect(url.searchParams.get('query')).toBe('en.wikipedia.org/wiki/Zig');
      expect(url.searchParams.get('getRankingInfo')).toBe('1');
      expect(url.searchParams.get('typoTolerance')).toBe('false');
      expect(url.searchParams.get('queryType')).toBe('prefixNone');
      expect(url.searchParams.get('restrictSearchableAttributes')).toBe('url');
      expect(url.searchParams.get('tags')).toBe('story');
    },
  );

  it.each(['relevance', 'date'] as const)(
    'omits typoTolerance and queryType when urlAlone is false under sort=%s',
    async (sort) => {
      const url = await requestedUrl({ query: 'zeux.io', urlAlone: false, sort });
      expect(url.searchParams.has('typoTolerance')).toBe(false);
      expect(url.searchParams.has('queryType')).toBe(false);
    },
  );

  it('omits typoTolerance and queryType when query is absent even if urlAlone is set', async () => {
    const url = await requestedUrl({ query: undefined, urlAlone: true, tags: 'story' });
    expect(url.searchParams.has('query')).toBe(false);
    expect(url.searchParams.has('getRankingInfo')).toBe(false);
    expect(url.searchParams.has('typoTolerance')).toBe(false);
    expect(url.searchParams.has('queryType')).toBe(false);
  });

  it('changes only typoTolerance and queryType when urlAlone joins a search', async () => {
    const base = {
      query: 'arxiv.org/abs/2303.08774',
      restrictSearchableAttributes: ['url'],
      tags: 'story',
      sort: 'date',
    } as const;
    const off = await requestedUrl(base);
    const on = await requestedUrl({ ...base, urlAlone: true });

    expect(on.searchParams.get('typoTolerance')).toBe('false');
    expect(on.searchParams.get('queryType')).toBe('prefixNone');
    on.searchParams.delete('typoTolerance');
    on.searchParams.delete('queryType');
    expect(on.toString()).toBe(off.toString());
  });

  it.each(['relevance', 'date'] as const)(
    'sets queryType=prefixNone without disabling typoTolerance when prefixNone is true under sort=%s',
    async (sort) => {
      const url = await requestedUrl({
        query: 'AT&T',
        prefixNone: true,
        tags: 'story',
        sort,
      });
      expect(url.pathname).toBe(sort === 'date' ? '/api/v1/search_by_date' : '/api/v1/search');
      expect(url.searchParams.get('query')).toBe('AT&T');
      expect(url.searchParams.get('getRankingInfo')).toBe('1');
      expect(url.searchParams.get('queryType')).toBe('prefixNone');
      expect(url.searchParams.has('typoTolerance')).toBe(false);
    },
  );

  it.each(['relevance', 'date'] as const)(
    'omits queryType and typoTolerance when prefixNone is false under sort=%s',
    async (sort) => {
      const url = await requestedUrl({ query: 'rust', prefixNone: false, sort });
      expect(url.searchParams.has('queryType')).toBe(false);
      expect(url.searchParams.has('typoTolerance')).toBe(false);
    },
  );

  it('omits queryType when query is absent even if prefixNone is set', async () => {
    const url = await requestedUrl({ query: undefined, prefixNone: true, tags: 'story' });
    expect(url.searchParams.has('query')).toBe(false);
    expect(url.searchParams.has('getRankingInfo')).toBe(false);
    expect(url.searchParams.has('queryType')).toBe(false);
    expect(url.searchParams.has('typoTolerance')).toBe(false);
  });

  it('keeps typoTolerance=false and queryType=prefixNone when both urlAlone and prefixNone are true', async () => {
    const url = await requestedUrl({
      query: 'example.com/a',
      urlAlone: true,
      prefixNone: true,
      sort: 'relevance',
    });
    expect(url.searchParams.get('typoTolerance')).toBe('false');
    expect(url.searchParams.get('queryType')).toBe('prefixNone');
  });

  it('changes only queryType when prefixNone joins a search', async () => {
    const base = {
      query: 'Plan B',
      restrictSearchableAttributes: ['title'],
      tags: 'story',
      sort: 'relevance',
    } as const;
    const off = await requestedUrl(base);
    const on = await requestedUrl({ ...base, prefixNone: true });

    expect(on.searchParams.get('queryType')).toBe('prefixNone');
    expect(on.searchParams.has('typoTolerance')).toBe(false);
    on.searchParams.delete('queryType');
    expect(on.toString()).toBe(off.toString());
  });

  it('builds tags param from tags filter only', async () => {
    const url = await requestedUrl({ tags: 'story' });
    expect(url.searchParams.get('tags')).toBe('story');
  });

  it('builds tags param from author only', async () => {
    const url = await requestedUrl({ author: 'dang' });
    expect(url.searchParams.get('tags')).toBe('author_dang');
  });

  it('combines tags and author in tags param', async () => {
    const url = await requestedUrl({ tags: 'comment', author: 'pg' });
    expect(url.searchParams.get('tags')).toBe('comment,author_pg');
  });

  it('sends storyId as a story_<id> tag ANDed with the other tags', async () => {
    const url = await requestedUrl({ tags: 'comment', author: 'pg', storyId: 8863 });
    /** Comma-separated tags are ANDed by Algolia. */
    expect(url.searchParams.get('tags')).toBe('comment,author_pg,story_8863');
  });

  it('sends storyId alone as the only tag', async () => {
    const url = await requestedUrl({ query: undefined, storyId: 8863 });
    expect(url.searchParams.get('tags')).toBe('story_8863');
  });

  it('omits tags param when neither tags nor author is set', async () => {
    const url = await requestedUrl({});
    expect(url.searchParams.get('tags')).toBeNull();
  });

  it('builds numericFilters from minPoints', async () => {
    const url = await requestedUrl({ minPoints: 50 });
    expect(url.searchParams.get('numericFilters')).toBe('points>=50');
  });

  it('converts a date-only start to UTC midnight, exclusive', async () => {
    const url = await requestedUrl({ dateRange: { start: '2024-01-01' } });
    expect(url.searchParams.get('numericFilters')).toBe('created_at_i>1704067200');
  });

  it('converts a date-only end to UTC midnight, exclusive', async () => {
    const url = await requestedUrl({ dateRange: { end: '2024-12-31' } });
    expect(url.searchParams.get('numericFilters')).toBe('created_at_i<1735603200');
  });

  it.each([
    ['2024', 1704067200],
    ['2024-05', 1714521600],
    ['2024-05-05', 1714867200],
    ['2024-05-05T10:00:00Z', 1714903200],
    ['2024-05-05T10:00:00+02:00', 1714896000],
    ['2024-05-05T10:00:00.500Z', 1714903200],
  ])('converts the ISO form %j to its UTC epoch second', async (start, epoch) => {
    const url = await requestedUrl({ dateRange: { start } });
    expect(url.searchParams.get('numericFilters')).toBe(`created_at_i>${epoch}`);
  });

  it.each([
    ['2024-05-05T10:00:00Z', 1714903200],
    ['2024-05-05T10:00:00.500Z', 1714903201],
    ['2024-05-05T10:00:00.001Z', 1714903201],
    ['2024-05-05T09:59:59.999Z', 1714903200],
  ])('rounds a fractional exclusive end %j up to the next whole second', async (end, epoch) => {
    /**
     * Algolia stores whole seconds. An exclusive end at 10:00:00.5 still admits
     * an item created at exactly 10:00:00, so the bound rounds up, not down.
     */
    const url = await requestedUrl({ dateRange: { end } });
    expect(url.searchParams.get('numericFilters')).toBe(`created_at_i<${epoch}`);
  });

  it('reads an offset-less date-time as UTC regardless of the host time zone', async () => {
    /** Under JS's own parsing, "2024-05-05T10:00" is host-local — 17:00Z on a UTC−7 host. */
    process.env.TZ = 'America/Los_Angeles';
    const url = await requestedUrl({ dateRange: { start: '2024-05-05T10:00', end: '2024-05-06' } });
    expect(url.searchParams.get('numericFilters')).toBe(
      'created_at_i>1714903200,created_at_i<1714953600',
    );
  });

  it('combines minPoints and dateRange in numericFilters', async () => {
    const url = await requestedUrl({
      minPoints: 100,
      dateRange: { start: '2024-01-01', end: '2024-12-31' },
    });
    expect(url.searchParams.get('numericFilters')).toBe(
      'points>=100,created_at_i>1704067200,created_at_i<1735603200',
    );
  });

  it('sends minComments as num_comments>=N ahead of the created_at_i bounds', async () => {
    const url = await requestedUrl({
      query: '"postgres"',
      tags: 'story',
      minComments: 300,
      dateRange: { start: '2026-01-01' },
    });
    expect(url.searchParams.get('numericFilters')).toBe(
      'num_comments>=300,created_at_i>1767225600',
    );
  });

  it('orders points, then num_comments, then the created_at_i bounds', async () => {
    const url = await requestedUrl({
      minPoints: 10,
      minComments: 300,
      dateRange: { start: '2026-01-01' },
    });
    expect(url.searchParams.get('numericFilters')).toBe(
      'points>=10,num_comments>=300,created_at_i>1767225600',
    );
  });

  it('sends minComments: 0 rather than dropping it as unset', async () => {
    const url = await requestedUrl({ minComments: 0 });
    expect(url.searchParams.get('numericFilters')).toBe('num_comments>=0');
  });

  it('sends parentId alone as parent_id=<id> in numericFilters and adds no tag', async () => {
    const url = await requestedUrl({ query: undefined, parentId: 50716606 });
    expect(url.search).toBe('?hitsPerPage=10&page=0&numericFilters=parent_id%3D50716606');
    expect(url.searchParams.get('numericFilters')).toBe('parent_id=50716606');
    expect(url.searchParams.has('tags')).toBe(false);
  });

  it('orders parent_id ahead of points, num_comments, and the created_at_i bounds', async () => {
    /** The tool rejects parentId beside minPoints or minComments; the service sends whatever it is given. */
    const url = await requestedUrl({
      parentId: 50716606,
      minPoints: 10,
      minComments: 3,
      dateRange: { start: '2026-01-01', end: '2026-12-31' },
    });
    expect(url.searchParams.get('numericFilters')).toBe(
      'parent_id=50716606,points>=10,num_comments>=3,created_at_i>1767225600,created_at_i<1798675200',
    );
  });

  it('changes only numericFilters when parentId joins a story-scoped comment search', async () => {
    const base = {
      query: '"visa"',
      tags: 'comment',
      author: 'pg',
      storyId: 50716606,
      sort: 'date',
      dateRange: { start: '2026-12-01' },
    } as const;
    const off = await requestedUrl(base);
    const on = await requestedUrl({ ...base, parentId: 50716606 });

    expect(off.searchParams.get('numericFilters')).toBe('created_at_i>1796083200');
    expect(on.searchParams.get('numericFilters')).toBe(
      'parent_id=50716606,created_at_i>1796083200',
    );
    expect(on.searchParams.get('tags')).toBe('comment,author_pg,story_50716606');
    on.searchParams.delete('numericFilters');
    off.searchParams.delete('numericFilters');
    expect(on.toString()).toBe(off.toString());
  });

  it('omits numericFilters when no filters are set', async () => {
    const url = await requestedUrl({});
    expect(url.searchParams.get('numericFilters')).toBeNull();
  });

  it.each<[{ start?: string; end?: string }, { start?: number; end?: number }]>([
    [{ start: '2024-05-05T10:00:00+02:00' }, { start: 1714896000 }],
    [{ end: '2024-05-05T10:00:00.5Z' }, { end: 1714903201 }],
    [{ start: '2024' }, { start: 1704067200 }],
    [
      { start: '2024-05-05T10:00:00.5Z', end: '2024-05-06' },
      { start: 1714903200, end: 1714953600 },
    ],
  ])('sends the bounds dateRangeToEpochSeconds gives %j', async (dateRange, bounds) => {
    /** The tool's criteria echo reads the same function, so it reports these exact seconds. */
    expect(dateRangeToEpochSeconds(dateRange)).toStrictEqual(bounds);

    vi.useFakeTimers();
    stubHnApi({ '/api/v1/search': JSON.parse(EMPTY_PAGE) });
    const pending = new HnService(1).search(
      { query: 'x', sort: 'relevance', count: 10, page: 0, dateRange },
      createMockContext(),
    );
    await vi.advanceTimersByTimeAsync(120_000);
    await pending;
    const calls = vi.mocked(globalThis.fetch).mock.calls;
    expect(calls).toHaveLength(1);
    const url = new URL(String(calls[0]?.[0]));
    const sent = [
      bounds.start != null ? `created_at_i>${bounds.start}` : null,
      bounds.end != null ? `created_at_i<${bounds.end}` : null,
    ].filter((f) => f != null);
    expect(url.searchParams.get('numericFilters')).toBe(sent.join(','));
  });

  it('sends launch_hn in tags param', async () => {
    const url = await requestedUrl({ query: undefined, tags: 'launch_hn' });
    expect(url.searchParams.has('query')).toBe(false);
    expect(url.searchParams.get('tags')).toBe('launch_hn');
  });

  it.each([
    [['url'], 'url'],
    [['story_text', 'comment_text'], 'story_text,comment_text'],
    [['title', 'url', 'story_text', 'comment_text'], 'title,url,story_text,comment_text'],
  ])(
    'sends restrictSearchableAttributes %j as %j',
    async (restrictSearchableAttributes, expected) => {
      const url = await requestedUrl({
        query: 'simonwillison.net',
        restrictSearchableAttributes,
      });
      expect(url.searchParams.get('restrictSearchableAttributes')).toBe(expected);
    },
  );

  it('omits restrictSearchableAttributes when undefined or empty', async () => {
    const omitted = await requestedUrl({ query: 'rust' });
    expect(omitted.searchParams.has('restrictSearchableAttributes')).toBe(false);

    const empty = await requestedUrl({
      query: 'rust',
      restrictSearchableAttributes: [],
    });
    expect(empty.searchParams.has('restrictSearchableAttributes')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// dateBoundToEpochSeconds
// ---------------------------------------------------------------------------

describe('dateBoundToEpochSeconds', () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it('reads a date-only bound as UTC midnight', () => {
    expect(dateBoundToEpochSeconds('2026-09-13')).toBe(1789257600);
  });

  it('keeps an explicit offset', () => {
    expect(dateBoundToEpochSeconds('2024-05-05T10:00-07:00')).toBe(1714928400);
  });

  it('rounds a fractional second up under ceil and leaves a whole second unchanged', () => {
    expect(dateBoundToEpochSeconds('2024-05-05T10:00:00.250', 'ceil')).toBe(1714903201);
    expect(dateBoundToEpochSeconds('2024-05-05T10:00:00', 'ceil')).toBe(1714903200);
    expect(dateBoundToEpochSeconds('2024-05-05', 'ceil')).toBe(1714867200);
  });

  it.each(['UTC', 'America/Los_Angeles', 'Asia/Kolkata'])(
    'reads an offset-less date-time as UTC under TZ=%s',
    (tz) => {
      process.env.TZ = tz;
      expect(dateBoundToEpochSeconds('2024-05-05T10:00')).toBe(1714903200);
      expect(dateBoundToEpochSeconds('2024-05-05T10:00:30.250')).toBe(1714903230);
      expect(dateBoundToEpochMs('2024-05-05T10:00:30.250')).toBe(1714903230250);
    },
  );

  it('keeps the fractional second in milliseconds', () => {
    expect(dateBoundToEpochMs('2024-05-05T10:00:00.2Z')).toBe(1714903200200);
    expect(dateBoundToEpochMs('2024-05-05T12:00:00.7+02:00')).toBe(1714903200700);
  });
});

// ---------------------------------------------------------------------------
// isoSeconds
// ---------------------------------------------------------------------------

describe('isoSeconds', () => {
  const originalTz = process.env.TZ;

  afterEach(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  it.each([
    [0, '1970-01-01T00:00:00Z'],
    [1714896000, '2024-05-05T08:00:00Z'],
    [1798351077, '2026-12-27T05:57:57Z'],
    [1798351077.9, '2026-12-27T05:57:57Z'],
    [0.999, '1970-01-01T00:00:00Z'],
    [-0.9, '1970-01-01T00:00:00Z'],
    [-1, '1969-12-31T23:59:59Z'],
    [-1.9, '1969-12-31T23:59:59Z'],
  ])('formats %d as whole-second UTC %s', (seconds, expected) => {
    expect(isoSeconds(seconds)).toBe(expected);
  });

  it.each(['UTC', 'America/Los_Angeles', 'Asia/Kolkata'])(
    'ignores process TZ=%s and emits UTC without fractional milliseconds',
    (tz) => {
      process.env.TZ = tz;
      expect(isoSeconds(1798351077.9)).toBe('2026-12-27T05:57:57Z');
    },
  );
});

// ---------------------------------------------------------------------------
// HnService — HTML-body error classification (pure logic via parseJsonBody)
// ---------------------------------------------------------------------------

/**
 * Mirror the HTML-detection logic from hn-service to test it in isolation.
 * This tests that the classification correctly identifies HTML error responses.
 */
function isHtmlErrorBody(text: string): boolean {
  return /^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text);
}

describe('HnService — HTML error body detection (pure logic)', () => {
  it('detects <!DOCTYPE html> as an HTML error body', () => {
    expect(isHtmlErrorBody('<!DOCTYPE html><html><body>rate limited</body></html>')).toBe(true);
  });

  it('detects <html> without DOCTYPE as an HTML error body', () => {
    expect(isHtmlErrorBody('<html lang="en"><head></head></html>')).toBe(true);
  });

  it('detects <html> with whitespace prefix', () => {
    expect(isHtmlErrorBody('  \n<!DOCTYPE html><html></html>')).toBe(true);
  });

  it('does not classify valid JSON as HTML', () => {
    expect(isHtmlErrorBody(JSON.stringify({ hits: [], nbHits: 0 }))).toBe(false);
  });

  it('does not classify a JSON array as HTML', () => {
    expect(isHtmlErrorBody('[1, 2, 3]')).toBe(false);
  });

  it('does not classify null JSON response as HTML', () => {
    expect(isHtmlErrorBody('null')).toBe(false);
  });

  it('does not classify random error strings as HTML', () => {
    expect(isHtmlErrorBody('Error: connection refused')).toBe(false);
  });

  it('is case-insensitive for DOCTYPE and html tag', () => {
    expect(isHtmlErrorBody('<!doctype HTML><HTML></HTML>')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// HnService — upstream HTTP failure classification
// ---------------------------------------------------------------------------

describe('HnService — upstream HTTP failures', () => {
  /** Body Firebase returns for a path it refuses to route. */
  const FIREBASE_400_BODY = '{\n  "error" : "Invalid path: Invalid token in path"\n}\n';

  function stubStatus(
    status: number,
    body: string,
    statusText = 'Error',
    headers?: Record<string, string>,
  ) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status, statusText, ...(headers && { headers }) })),
    );
  }

  /** Reject only once the request is aborted, so the fetch timeout is what resolves the call. */
  function stubHang() {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string | URL, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      ),
    );
  }

  async function failure(promise: Promise<unknown>): Promise<McpError> {
    const err = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(McpError);
    return err as McpError;
  }

  /** The recovery hint a classified failure carries on the wire. */
  function hintOf(err: McpError): string | undefined {
    return (err.data?.recovery as { hint?: string } | undefined)?.hint;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('classifies a 4xx as upstream_rejected with a recovery hint', async () => {
    stubStatus(400, FIREBASE_400_BODY, 'Bad Request');

    const err = await failure(new HnService(1).fetchUser('../item/8863', createMockContext()));

    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.data).toMatchObject({
      upstream: 'HN API',
      status: 400,
      reason: 'upstream_rejected',
    });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('Check the tool input values against the schema'),
    });
  });

  it('keeps the upstream URL and response body out of the client-facing error', async () => {
    stubStatus(400, FIREBASE_400_BODY, 'Bad Request');

    const err = await failure(new HnService(1).fetchUser('../item/8863', createMockContext()));

    expect(err.message).toBe('HN API returned HTTP 400.');
    expect(err.message).not.toContain('hacker-news.firebaseio.com');
    expect(err.message).not.toContain('..%2Fitem%2F8863');
    const wire = JSON.stringify({ message: err.message, data: err.data });
    expect(wire).not.toContain('Invalid token in path');
    expect(wire).not.toContain('firebaseio.com');
    /** The raw error stays reachable server-side for logs. */
    expect((err.cause as McpError).message).toContain('hacker-news.firebaseio.com');
  });

  it('classifies an Algolia 403 HTML burst response as upstream_rate_limited in 1 fetch, without leaking URL or body', async () => {
    stubStatus(403, '<!doctype html><title>403</title>403 Forbidden', 'Forbidden', {
      'Content-Type': 'text/html',
    });

    const err = await failure(
      new HnService(1).search(
        { query: 'rust', sort: 'relevance', count: 10, page: 0 },
        createMockContext(),
      ),
    );

    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.message).toBe('Algolia returned HTTP 403.');
    expect(err.data).toMatchObject({
      upstream: 'Algolia',
      status: 403,
      reason: 'upstream_rate_limited',
    });
    expect(err.data).not.toHaveProperty('retryAfter');
    const hint = hintOf(err);
    expect(hint).toContain('Wait several seconds');
    expect(hint).toContain('reduce how often');
    expect(hint).toMatch(/several minutes.*blocked/i);
    expect(hint).toMatch(/changing the input will not help/i);
    const wire = JSON.stringify({ message: err.message, data: err.data });
    expect(wire).not.toContain('hn.algolia.com');
    expect(wire).not.toContain('<!doctype html>');
    expect(wire).not.toContain('403 Forbidden');
  });

  it.each<[string, string, number, string]>([
    ['delta-seconds', ' 45 ', 45, 'retry after 45 seconds'],
    ['singular 1 second', '1', 1, 'retry after 1 second'],
    ['0 seconds', '0', 0, 'retry after 0 seconds'],
    ['HTTP-date', 'Tue, 29 Dec 2026 00:01:30 GMT', 90, 'retry after 90 seconds'],
    ['past HTTP-date', 'Tue, 29 Dec 2026 00:00:00 GMT', 0, 'retry after 0 seconds'],
  ])(
    'carries %s Retry-After on an Algolia 403 as whole seconds into data and the hint in 1 fetch',
    async (_label, rawHeader, expectedRetryAfter, expectedWaitPhrase) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
      stubStatus(403, '<!doctype html><title>403</title>403 Forbidden', 'Forbidden', {
        'Content-Type': 'text/html',
        'Retry-After': rawHeader,
      });

      const err = await failure(
        new HnService(1).search(
          { query: 'rust', sort: 'relevance', count: 10, page: 0 },
          createMockContext(),
        ),
      );

      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data).toMatchObject({
        upstream: 'Algolia',
        status: 403,
        reason: 'upstream_rate_limited',
        retryAfter: expectedRetryAfter,
      });
      const hint = hintOf(err);
      expect(hint).toContain(expectedWaitPhrase);
      expect(hint).not.toContain('Wait several seconds');
      expect(hint).toMatch(/several minutes.*blocked/i);
      expect(hint).toMatch(/changing the input will not help/i);
    },
  );

  it.each(['retry in 5', '-5', '1.5', '**Tue**, [x](y) _soon_'])(
    'omits retryAfter and falls back to several seconds on Algolia 403 with malformed Retry-After %s',
    async (rawHeader) => {
      stubStatus(403, '<!doctype html><title>403</title>403 Forbidden', 'Forbidden', {
        'Content-Type': 'text/html',
        'Retry-After': rawHeader,
      });

      const err = await failure(
        new HnService(1).search(
          { query: 'rust', sort: 'relevance', count: 10, page: 0 },
          createMockContext(),
        ),
      );

      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
      expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
      expect(err.data).not.toHaveProperty('retryAfter');
      expect(hintOf(err)).toContain('Wait several seconds');
    },
  );

  const hnItem = (svc: HnService) => svc.fetchItem(8863, createMockContext());
  const algoliaSearch = (svc: HnService) =>
    svc.search({ query: 'rust', sort: 'relevance', count: 10, page: 0 }, createMockContext());

  it.each([
    ['HN API', 400, hnItem],
    ['HN API', 401, hnItem],
    ['HN API', 403, hnItem],
    ['HN API', 404, hnItem],
    ['Algolia', 400, algoliaSearch],
    ['Algolia', 404, algoliaSearch],
  ] as const)('keeps %s HTTP %d on upstream_rejected in 1 fetch', async (upstream, status, run) => {
    stubStatus(status, 'bad', 'Client Error');

    const err = await failure(run(new HnService(1)));

    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(err.message).toBe(`${upstream} returned HTTP ${status}.`);
    expect(err.data).toMatchObject({
      upstream,
      status,
      reason: 'upstream_rejected',
    });
  });

  it.each([
    ['Algolia', algoliaSearch],
    ['HN API', hnItem],
  ] as const)(
    'retries %s HTTP 408 4 times and classifies it as upstream_unavailable',
    async (upstream, run) => {
      vi.useFakeTimers();
      stubStatus(408, 'request timeout', 'Request Timeout');

      const pending = failure(run(new HnService(1)));
      await vi.advanceTimersByTimeAsync(120_000);
      const err = await pending;

      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(4);
      expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(err.message).toBe(`${upstream} returned HTTP 408.`);
      expect(err.data).toMatchObject({
        upstream,
        status: 408,
        reason: 'upstream_unavailable',
      });
    },
  );

  it('groups an all-408 page in settlePage under upstream_unavailable', async () => {
    vi.useFakeTimers();
    stubStatus(408, 'request timeout', 'Request Timeout');

    const pending = new HnService(2).fetchItems([101, 102], createMockContext());
    await vi.advanceTimersByTimeAsync(120_000);
    const slots = await pending;

    let thrown: unknown;
    try {
      settlePage(slots);
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(McpError);
    const err = thrown as McpError;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      upstream: 'HN API',
      status: 408,
      reason: 'upstream_unavailable',
    });
  });

  it('classifies a 500 as upstream_unavailable and retries it before giving up', async () => {
    /**
     * A 500 is transient, so the call only settles once retries are exhausted —
     * fake timers drive the backoff rather than waiting it out in real time.
     */
    vi.useFakeTimers();
    stubStatus(500, 'boom', 'Internal Server Error');

    const pending = failure(new HnService(1).fetchItem(8863, createMockContext()));
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    /** InternalError means this server faulted; an upstream 500 did not. */
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_unavailable', status: 500 });
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(1);
  });

  it('classifies a 429 as upstream_rate_limited after retries are exhausted', async () => {
    vi.useFakeTimers();
    stubStatus(429, 'slow down', 'Too Many Requests');

    const pending = failure(new HnService(1).fetchFeed('top', createMockContext()));
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.message).toBe('HN API returned HTTP 429.');
    expect(err.data).toMatchObject({ reason: 'upstream_rate_limited', status: 429 });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('Wait several seconds'),
    });
    /** No header, no key — the generic hint stands. */
    expect(err.data).not.toHaveProperty('retryAfter');
  });

  it('carries a delta-seconds Retry-After past the retry budget into data and the hint', async () => {
    /** 120 s exceeds withRetry's 30 s cap, so the call fails fast on the first response. */
    stubStatus(429, 'slow down', 'Too Many Requests', { 'Retry-After': '120' });

    const err = await failure(new HnService(1).fetchFeed('top', createMockContext()));

    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.data).toMatchObject({ reason: 'upstream_rate_limited', retryAfter: 120 });
    const hint = hintOf(err);
    expect(hint).toContain('retry after 120 seconds');
    expect(hint).not.toContain('Wait several seconds');
  });

  it.each<[string, string, number, string]>([
    ['2 seconds', '2', 2, 'retry after 2 seconds'],
    ['1 second (singular)', '1', 1, 'retry after 1 second'],
    ['0 seconds', '0', 0, 'retry after 0 seconds'],
  ])(
    'carries the last %s Retry-After seen once honored retries run out',
    async (_label, rawHeader, expectedRetryAfter, expectedWaitPhrase) => {
      /** Sits inside the retry budget: withRetry sleeps it out between attempts, then gives up. */
      vi.useFakeTimers();
      stubStatus(429, 'slow down', 'Too Many Requests', { 'Retry-After': rawHeader });

      const pending = failure(new HnService(1).fetchItem(8863, createMockContext()));
      await vi.advanceTimersByTimeAsync(120_000);
      const err = await pending;

      expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(4);
      expect(err.data).toMatchObject({
        reason: 'upstream_rate_limited',
        retryAfter: expectedRetryAfter,
      });
      expect(hintOf(err)).toContain(expectedWaitPhrase);
    },
  );

  it('converts an HTTP-date Retry-After into whole seconds on data and the hint', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
    const date = 'Tue, 29 Dec 2026 00:01:30 GMT';
    stubStatus(429, 'slow down', 'Too Many Requests', { 'Retry-After': date });

    const err = await failure(
      new HnService(1).search(
        { query: 'rust', sort: 'relevance', count: 10, page: 0 },
        createMockContext(),
      ),
    );

    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
    expect(err.data).toMatchObject({
      upstream: 'Algolia',
      reason: 'upstream_rate_limited',
      retryAfter: 90,
    });
    const hint = hintOf(err);
    expect(hint).toContain('retry after 90 seconds');
    expect(hint).not.toContain(date);
  });

  it('omits retryAfter and falls back to several seconds on 429 with non-RFC Retry-After', async () => {
    vi.useFakeTimers();
    stubStatus(429, 'slow down', 'Too Many Requests', { 'Retry-After': 'not-a-date' });

    const pending = failure(new HnService(1).fetchItem(8863, createMockContext()));
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(4);
    expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(err.data).toMatchObject({ reason: 'upstream_rate_limited', status: 429 });
    expect(err.data).not.toHaveProperty('retryAfter');
    expect(hintOf(err)).toContain('Wait several seconds');
  });

  it('keeps the upstream URL and body out of a Retry-After 429', async () => {
    stubStatus(429, 'slow down, 10.0.0.1', 'Too Many Requests', { 'Retry-After': '120' });

    const err = await failure(new HnService(1).fetchUser('pg', createMockContext()));

    const wire = JSON.stringify({ message: err.message, data: err.data });
    expect(wire).not.toContain('firebaseio.com');
    expect(wire).not.toContain('10.0.0.1');
    expect(Object.keys(err.data ?? {}).sort()).toEqual([
      'reason',
      'recovery',
      'retryAfter',
      'status',
      'upstream',
    ]);
  });

  it('classifies a 5xx as upstream_unavailable', async () => {
    vi.useFakeTimers();
    stubStatus(503, 'maintenance', 'Service Unavailable');

    const pending = failure(new HnService(1).fetchItem(8863, createMockContext()));
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.message).toBe('HN API returned HTTP 503.');
    expect(err.data).toMatchObject({ reason: 'upstream_unavailable', status: 503 });
    /** Classification runs after retries, so the default budget is untouched: initial call plus three retries. */
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(4);
  });

  it('leaves a request timeout classified as a timeout, not an upstream HTTP failure', async () => {
    vi.useFakeTimers();
    stubHang();

    const pending = failure(new HnService(1).fetchFeed('top', createMockContext()));
    await vi.advanceTimersByTimeAsync(300_000);
    const err = await pending;

    expect(err.code).toBe(JsonRpcErrorCode.Timeout);
    expect(err.data?.reason).toBeUndefined();
    expect(err.data?.errorSource).toBe('FetchTimeout');
  });

  it('leaves an HTML error body on its own upstream_html reason', async () => {
    vi.useFakeTimers();
    stubStatus(200, '<!DOCTYPE html><html><body>rate limited</body></html>', 'OK');

    const pending = failure(new HnService(1).fetchUser('pg', createMockContext()));
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    expect(err.data).toMatchObject({ reason: 'upstream_html', upstream: 'HN API' });
    expect(err.data?.status).toBeUndefined();
  });

  it('classifies a non-JSON 200 body without quoting it back to the client', async () => {
    vi.useFakeTimers();
    stubStatus(200, 'proxy-token=abc123 not-json', 'OK');

    const pending = failure(new HnService(1).fetchFeed('top', createMockContext()));
    await vi.advanceTimersByTimeAsync(120_000);
    const err = await pending;

    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({ reason: 'upstream_malformed', upstream: 'HN API' });
    expect(err.data?.recovery).toMatchObject({
      hint: expect.stringContaining('not its API response'),
    });
    /** A raw SyntaxError message names the token it choked on — that is upstream body content. */
    const wire = JSON.stringify({ message: err.message, data: err.data });
    expect(wire).not.toContain('proxy-token');
    expect(wire).not.toContain('abc123');
  });
});

// ---------------------------------------------------------------------------
// Security: no secret leakage in outputs
// ---------------------------------------------------------------------------

describe('security: no secret or env value in utility outputs', () => {
  it('decodeHtmlEntities does not leak env vars in output', () => {
    const secretEnvKey = 'HN_CONCURRENCY_LIMIT';
    process.env[secretEnvKey] = 'secret-value-12345';
    const result = decodeHtmlEntities('&amp;');
    expect(result).not.toContain('secret-value-12345');
    delete process.env[secretEnvKey];
  });

  it('stripHtml strips <script> tags leaving only text content', () => {
    /**
     * stripHtml is a server-side text extractor for MCP content output.
     * It strips the <script> tag markup but preserves the inner text —
     * this is intentional: text content in a script block can't execute
     * in a plain-text MCP response. The critical property is that no
     * executable tag wrappers appear in the output.
     */
    const injected = '<script>alert("xss")</script>safe text';
    const result = stripHtml(injected);
    expect(result).not.toContain('<script>');
    expect(result).not.toContain('</script>');
  });

  it('stripHtml neutralizes event handler attributes', () => {
    const html = '<img src="x" onerror="alert(1)">caption</img>';
    const result = stripHtml(html);
    expect(result).not.toContain('onerror');
    expect(result).not.toContain('alert');
  });

  it('extractDomain cannot be used to perform path traversal via malformed URLs', () => {
    const traversalAttempts = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
    ];
    for (const url of traversalAttempts) {
      const domain = extractDomain(url);
      // extractDomain returns just the hostname — no path, no scheme execution
      if (domain !== undefined) {
        expect(domain).not.toContain('/');
        expect(domain).not.toContain(':');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Edge cases: unicode and entity encoding in HTML utilities
// ---------------------------------------------------------------------------

describe('unicode and encoding edge cases', () => {
  it('stripHtml preserves unicode content', () => {
    expect(stripHtml('<p>日本語テスト</p>')).toBe('日本語テスト');
    expect(stripHtml('<b>émojis 🎉</b>')).toBe('émojis 🎉');
  });

  it('decodeHtmlEntities handles emoji via numeric entities', () => {
    // U+1F600 GRINNING FACE = &#x1F600;
    expect(decodeHtmlEntities('&#x1F600;')).toBe('😀');
  });

  it('stripHtml handles deeply nested tags', () => {
    const nested = '<div><p><span><b>deep</b></span></p></div>';
    expect(stripHtml(nested)).toBe('deep');
  });

  it('stripHtml converts multiple consecutive <p> tags to proper spacing', () => {
    const result = stripHtml('<p>a<p>b<p>c');
    expect(result).toBe('a\n\nb\n\nc');
  });

  it('stripHtmlPreservingEm handles text with no HTML', () => {
    expect(stripHtmlPreservingEm('plain text no tags')).toBe('plain text no tags');
  });

  it('normalizeUrl rejects whitespace-only after trim', () => {
    expect(normalizeUrl('\t\n\r')).toBeUndefined();
  });

  it('settlePage keeps items where dead and deleted are both false explicitly', () => {
    const item: HnItem = { id: 99, type: 'job', dead: false, deleted: false };
    expect(settlePage([{ kind: 'item', id: 99, item }]).items).toEqual([item]);
  });

  it('settlePage drops an item that is both dead and deleted', () => {
    const item: HnItem = { id: 98, type: 'story', dead: true, deleted: true };
    expect(settlePage([{ kind: 'item', id: 98, item }]).items).toEqual([]);
  });
});
