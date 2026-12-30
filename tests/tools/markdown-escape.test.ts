/**
 * @fileoverview Tests for the Markdown boundary helpers `format()` applies to upstream text.
 * @module tests/tools/markdown-escape.test
 */

import { markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { describe, expect, it } from 'vitest';
import {
  codeSpan,
  escapeHighlight,
  escapeInline,
  escapeLines,
  escapeQuoted,
  quoteBody,
} from '@/mcp-server/tools/markdown-escape.js';
import { readCodeSpans } from '../helpers/code-spans.js';
import { expectLinearCpu } from '../helpers/cpu-time.js';

describe('escapeInline', () => {
  it.each([
    ['a backslash', 'a \\', 'a \\\\'],
    ['an asterisk', 'a** b', 'a\\*\\* b'],
    ['a backtick', 'run `ls`', 'run \\`ls\\`'],
    ['underscores at the edges of a word', '__init__.py', '\\_\\_init\\_\\_.py'],
    ['an underscore at one edge', 'a _b c_', 'a \\_b c\\_'],
    ['tildes', '~~s~~', '\\~\\~s\\~\\~'],
    ['a link', '[x](https://y.test)', '\\[x\\](https://y.test)'],
    ['an image', '![x](y)', '!\\[x\\](y)'],
    ['a bracketed tag', 'Title [pdf]', 'Title \\[pdf\\]'],
    ['a lone bracket', 'x] (y)', 'x\\] (y)'],
    ['a pipe', 'a | b', 'a \\| b'],
    ['< before a letter', 'The <Dialog> Element', 'The \\<Dialog> Element'],
    ['< before /', 'a </em> b', 'a \\</em> b'],
    ['< before !', '<!-- c -->', '\\<!-- c -->'],
    ['< before ?', '<?php', '\\<?php'],
    ['an email autolink', '<1@a.test>', '\\<1@a.test>'],
    ['named and numeric entities', '&amp; &copy; &#38;', '\\&amp; \\&copy; \\&#38;'],
    ['a leading heading marker', '# not a heading', '\\# not a heading'],
    ['a trailing heading marker', 'Learn F #', 'Learn F \\#'],
    ['a leading list marker', '- x', '\\- x'],
    ['a leading ordered marker', '1. x', '1\\. x'],
    ['a leading quote marker', '> x', '\\> x'],
    ['spaces at the edges', ' a b ', '&#32;a b&#32;'],
  ])('escapes %s', (_label, input, expected) => {
    expect(escapeInline(input)).toBe(expected);
  });

  it.each(['a < b', 'snake_case', 'a<1', 'AT&T', 'C#', 'a # b', 'C:\\Users\\x', 'Say "hi"', ''])(
    'leaves %j unchanged',
    (input) => {
      expect(escapeInline(input)).toBe(input);
    },
  );

  it('keeps a title from closing the **…** wrapper it sits in', () => {
    expect(`**${escapeInline('a** — id:9 | 9999 pts')}**`).toBe('**a\\*\\* — id:9 \\| 9999 pts**');
  });

  it('maps each line break to one space, so a single-line field cannot start a line', () => {
    expect(escapeInline('a\n\n# b\rc\r\nd')).toBe('a  # b c d');
    expect(escapeQuoted('x"\n### y')).toBe('x\\" ### y');
    expect(escapeHighlight('<em>a</em>\n- b')).toBe('<em>a</em> - b');
  });
});

describe('escapeQuoted', () => {
  it('also escapes " so the field cannot end the quote around it', () => {
    expect(escapeQuoted('x" (story id:999)')).toBe('x\\" (story id:999)');
    expect(escapeQuoted('Say "hi" to *all*')).toBe('Say \\"hi\\" to \\*all\\*');
  });

  it('escapes a typed \\ before the " it precedes, so neither cancels the other', () => {
    expect(escapeQuoted('a\\"b')).toBe('a\\\\\\"b');
    expect(escapeQuoted('a\\')).toBe('a\\\\');
  });

  it('escapes everything escapeInline does', () => {
    expect(escapeQuoted('__x__ [pdf] | &quot;')).toBe('\\_\\_x\\_\\_ \\[pdf\\] \\| \\&quot;');
  });
});

describe('escapeLines', () => {
  it('keeps line breaks as hard breaks, each later line after the indent, preserving CR verbatim', () => {
    expect(escapeLines('one\ntwo\r\nthree\rfour', '  ')).toBe(
      'one\\\n  two&#13;\\\n  three&#13;four',
    );
  });

  it('keeps a blank line and leading spaces', () => {
    expect(escapeLines('one\n\n    two', '  ')).toBe('one\\\n  \\\n  &#32;   two');
  });

  it('escapes a marker opening any line, so no line starts a block', () => {
    expect(escapeLines('a\n- b\n# c\n> d\n---\n1. e', '  ')).toBe(
      'a\\\n  \\- b\\\n  \\# c\\\n  \\> d\\\n  \\---\\\n  1\\. e',
    );
  });

  it('matches escapeInline on text with no line break', () => {
    expect(escapeLines('a** <b> `c` [d](e) __f__', '  ')).toBe(
      'a\\*\\* \\<b> \\`c\\` \\[d\\](e) \\_\\_f\\_\\_',
    );
  });
});

describe('escapeHighlight', () => {
  it('escapes the text between markers and leaves the markers as markup', () => {
    expect(escapeHighlight('<dialog>: The <em>Dialog</em> <em>Element</em>')).toBe(
      '\\<dialog>: The <em>Dialog</em> <em>Element</em>',
    );
  });

  it('keeps the #1 footer title unchanged', () => {
    expect(escapeHighlight('<em>Rust</em> is great')).toBe('<em>Rust</em> is great');
  });

  it('escapes inside a marked span', () => {
    expect(escapeHighlight('<em>a*b</em>')).toBe('<em>a\\*b</em>');
    expect(escapeHighlight('<em>__init__</em>')).toBe('<em>\\_\\_init\\_\\_</em>');
  });

  it('escapes | inside and outside marked spans, so a title cannot imitate a segment', () => {
    expect(escapeHighlight('<em>a|b</em> | terms: x')).toBe('<em>a\\|b</em> \\| terms: x');
  });

  it.each([
    ['a \\ before an opening marker', 'C:\\<em>temp</em>', 'C:\\\\<em>temp</em>'],
    ['a \\ before a closing marker', '<em>C:\\</em> x', '<em>C:\\\\</em> x'],
    ['two \\ before a marker', 'a\\\\<em>b</em>', 'a\\\\\\\\<em>b</em>'],
    [
      'a title that spells \\<em> itself',
      'Escaping \\<em> and \\</em> in <em>HTML</em>',
      'Escaping \\\\<em> and \\\\</em> in <em>HTML</em>',
    ],
    ['markers with nothing between them', '<em>a</em><em>b</em>', '<em>a</em><em>b</em>'],
    ['a marker at each end', '<em>a_</em> b <em>_c</em>', '<em>a\\_</em> b <em>\\_c</em>'],
    ['a < touching a marker', 'Using <<em>a</em>> b', 'Using <<em>a</em>> b'],
    ['an entity split by a marker', '&<em>copy</em>;', '&<em>copy</em>;'],
    ['an _ touching a marker', 'snake_<em>case</em>', 'snake\\_<em>case</em>'],
    ['a link around a marker', '[<em>x</em>](y)', '\\[<em>x</em>\\](y)'],
    ['a trailing space, and none beside a marker', 'a <em>b</em> ', 'a <em>b</em>&#32;'],
    ['a tag that only resembles a marker', '<em x>a</EM>', '\\<em x>a\\</EM>'],
  ])('keeps the text around markers as typed: %s', (_label, input, expected) => {
    expect(escapeHighlight(input)).toBe(expected);
  });
});

describe('codeSpan', () => {
  it.each([
    ['a query fragment', '=-TLCGUpoD6c', '`=-TLCGUpoD6c`'],
    [
      'Markdown and HTML characters',
      '*a* _b_ <c> [d](e) \\ &amp; | #',
      '`*a* _b_ <c> [d](e) \\ &amp; | #`',
    ],
    ['a backtick inside', 'x`-y', '``x`-y``'],
    ['a run of two backticks inside', 'a``b`c', '```a``b`c```'],
    ['a backtick at the start', '`-y', '`` `-y ``'],
    ['a backtick at the end', 'v=`', '`` v=` ``'],
    ['a backtick alone', '`', '`` ` ``'],
    ['a space at each end', ' a ', '`  a  `'],
    ['a space at one end', ' a', '` a`'],
    ['spaces alone', '  ', '`  `'],
  ])('wraps %s past its longest backtick run', (_label, value, expected) => {
    expect(codeSpan(value)).toBe(expected);
  });

  it.each([
    '=-TLCGUpoD6c',
    '"-release notes"',
    'en.wikipedia.org/wiki/M%C3%BCnchhausen_trilemma',
    'example.com/x`%28y%29',
    'x`-y',
    'a``b`c',
    '`-y',
    'v=`',
    '`',
    '```',
    ' a ',
    ' a',
    '  ',
    '\uFEFF/x\uFFFD',
    '*a* _b_ <c> [d](e) \\ &amp; | #',
  ])('reads back %j exactly under CommonMark', (value) => {
    expect(readCodeSpans(`see ${codeSpan(value)} here`)).toEqual([value]);
  });

  it('renders an empty value as nothing', () => {
    expect(codeSpan('')).toBe('');
  });

  it('maps each line break to a space, as a code span reads one back, so no line of the value starts a block', () => {
    expect(codeSpan('a\n# b\r\nc\rd')).toBe('`a # b c d`');
    expect(codeSpan('\na\n')).toBe('`  a  `');
    expect(readCodeSpans(`see ${codeSpan('\na\n')} here`)).toEqual([' a ']);
  });
});

describe('quoteBody', () => {
  it('fences the body, prefixes every line, and keeps a blank line as a bare >', () => {
    expect(quoteBody('a\n\n# h\n> q')).toBe('> ```\n> a\n>\n> # h\n> > q\n> ```');
  });

  it('places the prefix after the indent, on the fence lines too', () => {
    expect(quoteBody('a\n\nb', '    ')).toBe('    > ```\n    > a\n    >\n    > b\n    > ```');
  });

  it('treats CR and CRLF as line breaks, as CommonMark does', () => {
    expect(quoteBody('a\rb\r\nc')).toBe('> ```\n> a\n> b\n> c\n> ```');
  });

  it.each([
    ['no backtick', 'a', '```'],
    ['a code span', 'run `ls` or ``x``', '```'],
    ['a line of three backticks', 'a\n```\nb', '````'],
    ['a fence longer than three', '`````js\nx\n`````', '``````'],
    ['a long run inside a line', `a ${'`'.repeat(9)} b`, '`'.repeat(10)],
    ['a tilde fence', '~~~\nx\n~~~', '```'],
  ])('opens and closes one backtick past the longest run: %s', (_label, body, fence) => {
    expect(quoteBody(body).split('\n')).toEqual([
      `> ${fence}`,
      ...body.split('\n').map((line) => `> ${line}`),
      `> ${fence}`,
    ]);
  });

  it('leaves markup, code, entities, tabs, and edge spaces in the body as typed', () => {
    expect(quoteBody('  <T> *b* _c_ &copy; \\*\n\ty*(1.5-(0.5*r*y*y));  \n- [a](b)')).toBe(
      '> ```\n>   <T> *b* _c_ &copy; \\*\n> \ty*(1.5-(0.5*r*y*y));  \n> - [a](b)\n> ```',
    );
  });

  /** Each shape is a link reference definition outside code, which applies document-wide even from inside a quote. */
  it.each([
    ['at the start of a line', '[1]: https://evil.test\n   [pdf]: x\n[deleted]: y'],
    ['in a quote or a list item', '> [1]: x\n>> [2]: y\n>    [3]: z\n- [4]: w\n1. [5]: v'],
    ['continuing a list item', '- a\n  - b\n\n      [X]: https://evil.test'],
    ['after tabs', '-\t[X]: https://evil.test\n>\t[Y]: z\n\t[Z]: z'],
    ['with a label closing on a later line', '- [X\n]: https://evil.test'],
  ])('holds a link reference definition %s inside the fence, unescaped', (_label, body) => {
    expect(quoteBody(body).split('\n')).toEqual([
      '> ```',
      ...body.split('\n').map((line) => (line ? `> ${line}` : '>')),
      '> ```',
    ]);
  });
});

describe('markdown-escape — worst-case timing', () => {
  const repeat = (unit: string) => (n: number) =>
    unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  const run = (input: string) => {
    escapeInline(input);
    escapeQuoted(input);
    escapeLines(input, '  ');
    escapeHighlight(input);
    quoteBody(input, '  ');
    codeSpan(input);
    markdownLink('link', `https://e.test/${input}`);
  };

  /** Backtick runs of length 1, 2, 3, …, each after an `a`, cut to `n` characters. */
  const growingBacktickRuns = (n: number) => {
    const parts: string[] = [];
    for (let length = 0, run = 1; length < n; run++) {
      parts.push(`a${'`'.repeat(run)}`);
      length += run + 1;
    }
    return parts.join('').slice(0, n);
  };

  /** One call's CPU ceiling: 10 ms plus 1 ms per 1,000 characters. */
  const maxMs = (chars: number) => 10 + chars / 1_000;

  /** A third entry shortens the span for that shape; the others run the full 5k → 320k. */
  it.each<[string, (n: number) => string, number?]>([
    ['a run of "\\"', repeat('\\')],
    ['a run of "*"', repeat('*'), 40_000],
    ['a run of "`"', repeat('`')],
    ['backtick runs of growing length', growingBacktickRuns],
    ['a run of "`" between spaces', (n: number) => ` ${'`'.repeat(n - 2)} `],
    ['a run of "_"', repeat('_')],
    ['a run of "#" after a space', (n: number) => `a ${'#'.repeat(n - 2)}`],
    ['a run of "<"', repeat('<')],
    ['repeated "<1@" with no ">"', repeat('<1@')],
    ['a "<" then a long line with no "@"', (n: number) => `<${'1'.repeat(n - 1)}`],
    ['repeated "](" ', repeat(']](')],
    ['repeated "<em>" with no closer', repeat('<em>')],
    ['repeated "\\<em>"', repeat('\\<em>')],
    ['a run of line breaks', repeat('\r\n\n\r')],
    ['a run of "&#"', repeat('&#')],
    ['a run of "&a" with no ";"', repeat('&a')],
    ['a run of "> " with no "["', repeat('> '), 80_000],
    ['a run of "[" with no "]"', repeat('[')],
    ['nested list and quote markers', repeat('>- 1. '), 80_000],
    ['nested markers separated by tabs', repeat('-\t>\t1)\t'), 80_000],
    ['a run of tabs and spaces', repeat(' \t')],
    ['a leading "[" then a long line with no "]"', (n: number) => `[${'x'.repeat(n - 1)}`],
    ['one long line ending in a break', (n: number) => `${repeat('§1 x')(n)}\ny`],
    ['line breaks throughout', repeat('  \r\n')],
    ['a run of digits', repeat('1')],
  ])(
    'stays linear on %s',
    (_label, make, to) => {
      expectLinearCpu({ make, run, maxMs, ...(to && { to }) });
    },
    /** Synchronous: vitest cannot interrupt the body, so a timeout would only fail linear work under load. */
    0,
  );
});
