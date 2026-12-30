/**
 * @fileoverview Tests for the search-query pipeline that builds the `query`
 * hn_search_content sends: URL-alone classification, the URL prefix, the other
 * percent-encoding, quote pairing, glued hyphens, the byte measure, the order of
 * those steps, and the reader for the exclusions in Algolia's `parsedQuery`.
 * @module mcp-server/tools/search-query.test
 */

import { describe, expect, it } from 'vitest';
import { excludedTerms, prepareQuery, QUERY_MAX_BYTES } from '@/mcp-server/tools/search-query.js';
import { expectLinearCpu } from '../helpers/cpu-time.js';

/** `U+XXXX` for a character, to name it in a test title. */
const codePoint = (char: string) =>
  `U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

/** Rows of `[U+XXXX, char]` for `it.each`. */
const named = (chars: readonly string[]) => chars.map((char) => [codePoint(char), char] as const);

// ---------------------------------------------------------------------------
// URL prefix: a URL alone is searched without its leading scheme and www.
// ---------------------------------------------------------------------------

describe('URL prefix', () => {
  it.each([
    ['https://www.paulgraham.com/greatwork.html', 'paulgraham.com/greatwork.html', 'https://www.'],
    ['http://www.paulgraham.com/greatwork.html', 'paulgraham.com/greatwork.html', 'http://www.'],
    ['https://paulgraham.com/greatwork.html', 'paulgraham.com/greatwork.html', 'https://'],
    ['www.paulgraham.com/greatwork.html', 'paulgraham.com/greatwork.html', 'www.'],
    ['HTTPS://WWW.PaulGraham.com/greatwork.html', 'PaulGraham.com/greatwork.html', 'HTTPS://WWW.'],
    [
      'https://www.youtube.com/watch?v=4e0fRKHG7Hk',
      'youtube.com/watch?v=4e0fRKHG7Hk',
      'https://www.',
    ],
    ['https://www.example.com/', 'example.com/', 'https://www.'],
  ])('searches %j as %j, dropping %j', (typed, sent, dropped) => {
    const prepared = prepareQuery(typed);
    expect(prepared.query).toBe(sent);
    expect(prepared.droppedPrefix).toBe(dropped);
  });

  it.each([
    'https://x.com is down',
    'http server rust',
    'HTTP/2',
    'https://',
    'www.',
    'https://www.',
    'paulgraham.com/greatwork.html',
    'ftp://example.com/file',
    'httpx://example.com',
    'wwwexample.com',
    'see https://example.com',
  ])('searches %j as typed', (typed) => {
    const prepared = prepareQuery(typed);
    expect(prepared.query).toBe(typed);
    expect(prepared).not.toHaveProperty('droppedPrefix');
  });
});

// ---------------------------------------------------------------------------
// URL alone: no whitespace, and a dropped prefix or a dotted host then `/`.
// Read through quote mapping, which a URL alone skips.
// ---------------------------------------------------------------------------

describe('URL-alone classification', () => {
  it.each([
    ['https://example.com/“x”', 'example.com/“x”'],
    ['http://example.com/“x”', 'example.com/“x”'],
    ['HTTPS://WWW.example.com/“x”', 'example.com/“x”'],
    ['www.example.com/“x”', 'example.com/“x”'],
    ['https://example.com?q=“x”', 'example.com?q=“x”'],
    ['https://“x”', '“x”'],
    ['example.com/“x”', 'example.com/“x”'],
    ['en.wikipedia.org/wiki/“x”', 'en.wikipedia.org/wiki/“x”'],
    ['münchen.de/“x”', 'münchen.de/“x”'],
    ['1.2.3.4/“x”', '1.2.3.4/“x”'],
    ['my-site.example/“x”', 'my-site.example/“x”'],
  ])('treats %j as a URL alone and keeps its quotes', (typed, sent) => {
    const prepared = prepareQuery(typed);
    expect(prepared.query).toBe(sent);
    expect(prepared.urlAlone).toBe(true);
    expect(prepared.mappedQuotePairs).toBe(0);
  });

  it.each([
    ['“TCP/IP”', '"TCP/IP"'],
    ['see https://example.com/“x”', 'see https://example.com/"x"'],
    ['example.com“x”', 'example.com"x"'],
    ['example.com?q=“x”', 'example.com?q="x"'],
    ['localhost/“x”', 'localhost/"x"'],
    ['.example.com/“x”', '.example.com/"x"'],
    ['example..com/“x”', 'example..com/"x"'],
    ['example.com./“x”', 'example.com./"x"'],
    ['my_site.example/“x”', 'my_site.example/"x"'],
    ['ftp://example.com/“x”', 'ftp://example.com/"x"'],
  ])('treats %j as not a URL alone and maps its quotes', (typed, sent) => {
    const prepared = prepareQuery(typed);
    expect(prepared.query).toBe(sent);
    expect(prepared.urlAlone).toBe(false);
    expect(prepared.mappedQuotePairs).toBe(1);
  });

  it.each([
    'https://zeux.io',
    'http://zeux.io',
    'www.zeux.io',
    'HTTPS://WWW.PaulGraham.com/greatwork.html',
    'HTTP://EXAMPLE.COM/path',
    'WWW.EXAMPLE.COM/path',
    'paulgraham.com/greatwork.html',
    'paulgraham.com/greatwork.html#notes',
    'arxiv.org/abs/2303.08774',
    'en.wikipedia.org/wiki/Zig',
    'example.com/',
    'openai.com/o1',
    'https://www.youtube.com/watch?v=-TLCGUpoD6c',
    '127.0.0.1/status',
    '192.168.1.1/admin',
    'foo.xn--p1ai/bar',
    'en.wikipedia.org/wiki/M%C3%BCnchhausen_trilemma#Notes',
  ])('classifies %j as urlAlone: true', (typed) => {
    expect(prepareQuery(typed).urlAlone).toBe(true);
  });

  it.each([
    'https://',
    'http://',
    'www.',
    'https://www.',
    'HTTPS://',
    'HTTP://',
    'WWW.',
    'HTTPS://WWW.',
    'HTTP://WWW.',
    'zeux.io',
    'paulgraham.com',
    '"https://arxiv.org/abs/2303.08774"',
    '"paulgraham.com/greatwork.html"',
    '“https://arxiv.org/abs/2303.08774”',
    'https://arxiv.org/abs/2303.08774 notes',
    'paulgraham.com/greatwork.html essay',
    'see https://example.com',
    'rust',
    'HTTP/2',
    'ftp://example.com/file',
    'localhost/foo',
    'example.com?q=1',
    'v1.2/foo',
    '2024.1/release',
    '1.2/3',
    '1.2.3/changelog',
    'python3.12/asyncio',
    'v1.2.3.4/release',
    '2026.12.23.999/log',
  ])('classifies %j as urlAlone: false', (typed) => {
    expect(prepareQuery(typed).urlAlone).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// #85 — the other percent-encoding of a URL alone, as a suggestion.
// ---------------------------------------------------------------------------

describe('other spelling', () => {
  it.each([
    [
      'https://en.wikipedia.org/wiki/Münchhausen_trilemma',
      'en.wikipedia.org/wiki/M%C3%BCnchhausen_trilemma',
    ],
    [
      'https://en.wikipedia.org/wiki/M%C3%BCnchhausen_trilemma',
      'en.wikipedia.org/wiki/Münchhausen_trilemma',
    ],
    [
      'en.wikipedia.org/wiki/M%c3%bcnchhausen_trilemma',
      'en.wikipedia.org/wiki/Münchhausen_trilemma',
    ],
    [
      'https://en.wikipedia.org/wiki/Whitespace_(programming_language)',
      'en.wikipedia.org/wiki/Whitespace_%28programming_language%29',
    ],
    [
      'https://en.wikipedia.org/wiki/Whitespace_%28programming_language%29',
      'en.wikipedia.org/wiki/Whitespace_(programming_language)',
    ],
    ['en.wikipedia.org/wiki/Hilbert%27s_ö', 'en.wikipedia.org/wiki/Hilbert%27s_%C3%B6'],
    ['example.com/a%20b%27c%28d%29%C3%BC%2F', 'example.com/a%20b%27c(d)ü%2F'],
    ['example.com/search?q=ü#frag', 'example.com/search?q=%C3%BC#frag'],
    ['https://example.com?q=(x)', 'example.com?q=%28x%29'],
    ['example.com/p#ü', 'example.com/p#%C3%BC'],
    ['münchen.de/straße', 'münchen.de/stra%C3%9Fe'],
    ['example.com/é', 'example.com/%C3%A9'],
    ['example.com/😀', 'example.com/%F0%9F%98%80'],
    ['example.com/%F0%9F%98%80', 'example.com/😀'],
    ['example.com/%e2%80%9cq%e2%80%9d', 'example.com/“q”'],
    ['example.com/M%C3%BCnchhausen_(ü)', 'example.com/Münchhausen_(ü)'],
    ['example.com/100%_(x)', 'example.com/100%_%28x%29'],
    ['example.com/%EF%BF%BD', 'example.com/\uFFFD'],
    ['example.com/%EF%BB%BF', 'example.com/\uFEFF'],
  ])('suggests %j as %j', (typed, other) => {
    expect(prepareQuery(typed).otherSpelling).toBe(other);
  });

  /**
   * A URL holding raw non-ASCII characters gets them encoded and keeps its
   * parentheses raw, the spelling a browser copies; parentheses with no
   * non-ASCII character beside them are encoded.
   */
  it.each([
    ['www.example.com/naïve_(x)', 'example.com/na%C3%AFve_(x)'],
    [
      'https://en.wikipedia.org/wiki/Irish_bank_strikes_(1966–1976)',
      'en.wikipedia.org/wiki/Irish_bank_strikes_(1966%E2%80%931976)',
    ],
    ['example.com/(ü)', 'example.com/(%C3%BC)'],
    ['example.com/ü?q=(x)', 'example.com/%C3%BC?q=(x)'],
    ['example.com/(x)#ü', 'example.com/(x)#%C3%BC'],
    [
      'https://en.wikipedia.org/wiki/Whitespace_(programming_language)',
      'en.wikipedia.org/wiki/Whitespace_%28programming_language%29',
    ],
    [
      'https://en.wikipedia.org/wiki/Irish_bank_strikes_(1966%E2%80%931976)',
      'en.wikipedia.org/wiki/Irish_bank_strikes_(1966–1976)',
    ],
  ])(
    'encodes parentheses only beside no non-ASCII character: suggests %j as %j',
    (typed, other) => {
      expect(prepareQuery(typed).otherSpelling).toBe(other);
    },
  );

  it.each([
    'https://en.wikipedia.org/wiki/Irish_bank_strikes_(1966–1976)',
    'https://en.wikipedia.org/wiki/Irish_bank_strikes_(1966%E2%80%931976)',
    'https://en.wikipedia.org/wiki/Münchhausen_trilemma',
    'https://en.wikipedia.org/wiki/M%C3%BCnchhausen_trilemma',
    'https://en.wikipedia.org/wiki/Whitespace_(programming_language)',
    'https://en.wikipedia.org/wiki/Whitespace_%28programming_language%29',
    'www.example.com/naïve_(x)',
    'example.com/na%C3%AFve_(x)',
  ])('offers %j back from its own other spelling', (typed) => {
    const { otherSpelling, query } = prepareQuery(typed);
    expect(prepareQuery(otherSpelling!).otherSpelling).toBe(query);
  });

  it.each([
    ['a single non-ASCII word', 'Zürich'],
    ['words with whitespace', 'Münchhausen trilemma'],
    ['a URL in prose', 'see https://example.com/ü'],
    ['a scheme the tool does not drop', 'ftp://example.com/ü'],
    ['a non-ASCII host with no path', 'münchen.de'],
    ['a non-ASCII host behind a prefix', 'https://münchen.de'],
    ['a non-ASCII host and an empty path', 'https://münchen.de/'],
    ['an ASCII path', 'example.com/plain'],
    ['an apostrophe escape', 'example.com/men%27s'],
    ['a reserved escape', 'example.com/a%2Fb'],
    ['an escape that is not UTF-8', 'example.com/%FC'],
    ['a Latin-1 escape in a word', 'example.com/M%FCnchhausen'],
    ['a valid escape beside an invalid one', 'example.com/%C3%BC%FC'],
    ['a truncated sequence', 'example.com/%C3'],
    ['a lead byte before a parenthesis escape', 'example.com/%C3%28'],
    ['an encoded surrogate', 'example.com/%ED%A0%80'],
    ['an overlong encoding', 'example.com/%C0%AF'],
    ['a lone high surrogate', 'example.com/\uD800'],
    ['a lone low surrogate', 'example.com/\uDC00x'],
    ['a lone surrogate beside a raw character', 'example.com/ü\uD800'],
    ['a lone surrogate beside an escape', 'example.com/%C3%BC\uD800'],
  ])('suggests nothing for %s (%j)', (_label, typed) => {
    expect(() => prepareQuery(typed)).not.toThrow();
    expect(prepareQuery(typed)).not.toHaveProperty('otherSpelling');
  });

  /** A suggestion is offered only when searching it would pass the byte limit, measured as it would be sent. */
  describe('over the byte limit', () => {
    const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

    it('offers no 677-byte spelling for a 257-byte Cyrillic URL', () => {
      const typed =
        'https://ru.wikipedia.org/wiki/Список_нерешённых_проблем_математики_и_теоретической_информатики_с_комментариями_исследователей_и_историей_их_постановки';
      const prepared = prepareQuery(typed);

      expect(bytes(typed)).toBe(257);
      expect(prepared.bytes).toBe(249);
      expect(prepared).not.toHaveProperty('otherSpelling');
    });

    it.each([
      [494, 'example.com/'.concat('a'.repeat(494), '%C3%BC'), 512],
      [495, undefined, 513],
    ])(
      'with %i letters before a ü, offers %j (a spelling of %i bytes)',
      (letters, other, otherBytes) => {
        const prepared = prepareQuery(`example.com/${'a'.repeat(letters)}ü`);

        expect(bytes(`example.com/${'a'.repeat(letters)}%C3%BC`)).toBe(otherBytes);
        expect(prepared.bytes).toBeLessThanOrEqual(QUERY_MAX_BYTES);
        expect(prepared.otherSpelling).toBe(other);
      },
    );

    it('measures the spelling as sent: 513 bytes with a glued hyphen, 512 once it is dropped', () => {
      const other = `example.com/=-${'a'.repeat(493)}%C3%BC`;
      const prepared = prepareQuery(`example.com/=-${'a'.repeat(493)}ü`);

      expect(bytes(other)).toBe(513);
      expect(prepareQuery(other).bytes).toBe(512);
      expect(prepared.otherSpelling).toBe(other);
    });

    it('decodes a spelling whatever its length, since decoding only shortens it', () => {
      const typed = `example.com/${'%C3%BC'.repeat(100)}`;
      expect(prepareQuery(typed).otherSpelling).toBe(`example.com/${'ü'.repeat(100)}`);
    });
  });
});

// ---------------------------------------------------------------------------
// #84 — paired double quotation marks sent as ".
// ---------------------------------------------------------------------------

describe('quote pairing', () => {
  /** Every mark that opens a pair. */
  const openers = ['"', '“', '„', '‟', '«', '»', '⹂', '〝', '＂'];
  /** Every mark that closes one. */
  const closers = ['"', '”', '“', '»', '«', '〞', '〟', '＂'];

  it.each(
    openers.flatMap((open) => closers.map((close) => [`${open}zig${close}`, open, close] as const)),
  )('sends %j as "zig"', (typed, open, close) => {
    const prepared = prepareQuery(typed);
    expect(prepared.query).toBe('"zig"');
    expect(prepared.mappedQuotePairs).toBe(open === '"' && close === '"' ? 0 : 1);
  });

  it.each(named(['”', '〞', '〟']))('never opens a pair with %s', (_cp, mark) => {
    const typed = `${mark}zig${mark}`;
    expect(prepareQuery(typed)).toMatchObject({ query: typed, mappedQuotePairs: 0 });
  });

  it.each(named(['„', '‟', '⹂', '〝']))('never closes a pair with %s', (_cp, mark) => {
    const typed = `“zig${mark}`;
    expect(prepareQuery(typed)).toMatchObject({ query: typed, mappedQuotePairs: 0 });
  });

  it.each([
    '「zig」',
    '『zig』',
    '﹁zig﹂',
    '﹃zig﹄',
    '｢zig｣',
    '″zig″',
    '‶zig″',
    '״zig״',
    '〃zig〃',
    'ʺzigʺ',
    '❝zig❞',
    '🙶zig🙷',
    '˝zig˝',
    "'zig'",
    '‘zig’',
    '‚zig‘',
    '‛zig’',
    '‹zig›',
    '＇zig＇',
  ])('leaves %j as typed', (typed) => {
    expect(prepareQuery(typed)).toMatchObject({ query: typed, mappedQuotePairs: 0 });
  });

  it.each([
    ['27” monitor vs 32” monitor', '27” monitor vs 32” monitor', 0],
    ['“Windows 11”', '"Windows 11"', 1],
    ['“show me the code”', '"show me the code"', 1],
    ['«show me the code»', '"show me the code"', 1],
    ['＂show me the code＂', '"show me the code"', 1],
    ['„show me the code“', '"show me the code"', 1],
    ['»Zitat«', '"Zitat"', 1],
    ['"show me" "the code', '"show me" "the code', 0],
    ['“show me” “the code', '"show me" “the code', 1],
    ['“zig', '“zig', 0],
    ['zig”', 'zig”', 0],
    ['”zig”', '”zig”', 0],
    ['«zig» and “rust”', '"zig" and "rust"', 2],
    ['“zig"', '"zig"', 1],
    ['"zig”', '"zig"', 1],
    ['“a“', '"a"', 1],
    ['„a „b“', '"a „b"', 1],
    ['“a ″ b”', '"a ″ b"', 1],
    ['don’t panic', 'don’t panic', 0],
    ['“don’t panic”', '"don’t panic"', 1],
  ])('sends %j as %j, mapping %i pairs', (typed, sent, pairs) => {
    expect(prepareQuery(typed)).toMatchObject({ query: sent, mappedQuotePairs: pairs });
  });

  /**
   * When the straight quotes pair up, each straight pair is already a phrase
   * Algolia reads, so both a typographic mark inside one and a typographic pair
   * that crosses one stay as typed; clean pairs beside or after a skipped pair
   * still map. An odd count leaves one straight quote unpaired, and pairing
   * runs as above.
   */
  it.each([
    ['"27” monitor"', '"27” monitor"', 0],
    ['"15” MacBook Air Teardown"', '"15” MacBook Air Teardown"', 0],
    ['"Rust has a static “garbage collector”"', '"Rust has a static “garbage collector”"', 0],
    ['"“Rust is safe” is not"', '"“Rust is safe” is not"', 0],
    ['"say “hi”"', '"say “hi”"', 0],
    ['"zig” and “rust"', '"zig” and “rust"', 0],
    ['"a «b» c" “d”', '"a «b» c" "d"', 1],
    ['"zig” "rust"', '"zig" "rust"', 1],
    ['“a "b”', '"a "b”', 1],
  ])(
    'keeps the marks inside a straight pair: sends %j as %j, mapping %i pairs',
    (typed, sent, pairs) => {
      expect(prepareQuery(typed)).toMatchObject({ query: sent, mappedQuotePairs: pairs });
    },
  );

  it.each([
    ['“rust "async" runtime”', '“rust "async" runtime”', 0],
    ['“a "b" c”', '“a "b" c”', 0],
    ['“a "b" "c" d”', '“a "b" "c" d”', 0],
    ['“a "b" c” “d”', '“a "b" c” "d"', 1],
    ['“a "b" c”“d”', '“a "b" c”"d"', 1],
    ['«a "b" c» «d»', '«a "b" c» "d"', 1],
    ['«a "b" c»«d»', '«a "b" c»"d"', 1],
    ['»a "b" c« »d«', '»a "b" c« "d"', 1],
    ['„a "b" c“ “d”', '„a "b" c“ "d"', 1],
    ['＂a "b" c＂ ＂d＂', '＂a "b" c＂ "d"', 1],
    ['＂a "b" c＂＂d＂', '＂a "b" c＂"d"', 1],
    ['“a” "b" “c”', '"a" "b" "c"', 2],
    ['“a” “b "c" d” “e”', '"a" “b "c" d” "e"', 2],
    ['“a "b" "c" d” “e”', '“a "b" "c" d” "e"', 1],
    ['“a "b" c', '“a "b" c', 0],
  ])(
    'leaves a typographic pair crossing straight quotes as typed: sends %j as %j, mapping %i pairs',
    (typed, sent, pairs) => {
      expect(prepareQuery(typed)).toMatchObject({ query: sent, mappedQuotePairs: pairs });
    },
  );
});

// ---------------------------------------------------------------------------
// #83 — a hyphen glued to punctuation before a word is dropped.
// ---------------------------------------------------------------------------

describe('glued hyphens', () => {
  /** Characters before a hyphen that make it glued: the hyphen is dropped. */
  const dropsAfter = [
    ...'!%&()*,/:;<=>?@[\\]^_`{|}~',
    '‿',
    '＿',
    '–',
    '—',
    '‐',
    '「',
    '」',
    '（',
    '）',
    '«',
    '»',
    '“',
    '”',
    '‘',
    '¿',
    '¡',
    '…',
    '·',
    '。',
    '、',
    '・',
    '！',
    '＃',
    '×',
    '÷',
    '±',
    '＝',
    '≠',
    '→',
    '´',
    '˜',
    '🏻',
    '\u200B',
    '\u200D',
    '\u00AD',
    '\uFEFF',
    '\u{E0041}',
    '\u{10100}',
  ];

  /** Characters before a hyphen that leave it as typed. */
  const keepsAfter = [
    ...`"#$'+-.`,
    '’',
    'é',
    'ß',
    'ø',
    'ł',
    'α',
    'ж',
    'ב',
    'א',
    'क',
    '中',
    'あ',
    'ア',
    '한',
    'ก',
    'ʰ',
    '\u0301',
    '\u0303',
    '\u0903',
    '\u20DD',
    '٣',
    '३',
    '３',
    'Ⅻ',
    '²',
    '½',
    '€',
    '£',
    '¥',
    '©',
    '®',
    '°',
    '✓',
    '😀',
    ' ',
    '\u00A0',
    '\u3000',
    '\u2009',
    '\u2028',
  ];

  it.each(named(dropsAfter))('drops the hyphen after %s', (_cp, before) => {
    expect(prepareQuery(`q${before}-mk`)).toMatchObject({
      query: `q${before}mk`,
      droppedHyphens: [{ index: 1 + before.length, excerpt: `${before}-mk` }],
    });
  });

  it.each(named(keepsAfter))('keeps the hyphen after %s', (_cp, before) => {
    expect(prepareQuery(`q${before}-mk`)).toMatchObject({
      query: `q${before}-mk`,
      droppedHyphens: [],
    });
  });

  /** Characters after a glued hyphen that make it exclude a word: letters, marks, and numbers. */
  const dropsBefore = [
    'a',
    'Z',
    '0',
    '9',
    'é',
    'ß',
    'α',
    'ж',
    '中',
    'あ',
    '한',
    'ก',
    'ʰ',
    '\u0301',
    '\u0903',
    '\u20DD',
    '٣',
    '３',
    'Ⅻ',
    '²',
    '𝐀',
    '𝟎',
  ];

  /** Characters after a glued hyphen that leave it as typed. */
  const keepsBefore = [
    ...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
    '–',
    '—',
    '«',
    '“',
    '‘',
    '’',
    '¿',
    '…',
    '。',
    '・',
    '！',
    '×',
    '＝',
    '€',
    '©',
    '°',
    '😀',
    ' ',
    '\u00A0',
    '\u200B',
    '\u00AD',
  ];

  it.each(named(dropsBefore))('drops a glued hyphen before %s', (_cp, after) => {
    expect(prepareQuery(`w=-${after}mk`)).toMatchObject({
      query: `w=${after}mk`,
      droppedHyphens: [{ index: 2, excerpt: `=-${after}mk` }],
    });
  });

  it.each(named(keepsBefore))('keeps a glued hyphen before %s', (_cp, after) => {
    expect(prepareQuery(`w=-${after}mk`)).toMatchObject({
      query: `w=-${after}mk`,
      droppedHyphens: [],
    });
  });

  it.each([
    [
      'https://www.youtube.com/watch?v=-TLCGUpoD6c',
      'youtube.com/watch?v=TLCGUpoD6c',
      [{ index: 32, excerpt: '=-TLCGUpoD6c' }],
    ],
    ['https://taylor.town/-10x', 'taylor.town/10x', [{ index: 20, excerpt: '/-10x' }]],
    [
      'video youtube.com/watch?v=-TLCGUpoD6c',
      'video youtube.com/watch?v=TLCGUpoD6c',
      [{ index: 26, excerpt: '=-TLCGUpoD6c' }],
    ],
    ['zig,-devlog', 'zig,devlog', [{ index: 4, excerpt: ',-devlog' }]],
    [
      'a=-b&c=-d',
      'a=b&c=d',
      [
        { index: 2, excerpt: '=-b' },
        { index: 7, excerpt: '=-d' },
      ],
    ],
    ['x=-abc.def', 'x=abc.def', [{ index: 2, excerpt: '=-abc' }]],
    ['x=-é1ж!', 'x=é1ж!', [{ index: 2, excerpt: '=-é1ж' }]],
    ['q🏻-mk', 'q🏻mk', [{ index: 3, excerpt: '🏻-mk' }]],
    ['=-𝐀b', '=𝐀b', [{ index: 1, excerpt: '=-𝐀b' }]],
    ['“a” x=-b', '"a" x=b', [{ index: 6, excerpt: '=-b' }]],
  ])('sends %j as %j', (typed, sent, dropped) => {
    expect(prepareQuery(typed)).toMatchObject({ query: sent, droppedHyphens: dropped });
  });

  it.each([
    '-rust',
    '"zig" -devlog',
    'rm -rf',
    'rm "-rf"',
    'youtube.com/watch?v=--abc',
    'a--b',
    'gitlab.com/gitlab-org/gitlab/-/issues/1',
    'youtube.com/watch?v=-_x',
    '"zig"-devlog',
    'foo"-bar',
    "q'-mk",
    'q$-mk',
    'q²-mk',
    'q€-mk',
    'well-known',
  ])('keeps the hyphen in %j', (typed) => {
    expect(prepareQuery(typed)).toMatchObject({ query: typed, droppedHyphens: [] });
  });

  // Every video id of the 23 `v=-` URLs among the latest 1,000 YouTube story submissions.
  it.each([
    ['-2K4OPYI3Ho', '2K4OPYI3Ho'],
    ['-DlbuJbYHNg', 'DlbuJbYHNg'],
    ['-JlxuQ7tPgQ', 'JlxuQ7tPgQ'],
    ['-zFt4N0vdTI', 'zFt4N0vdTI'],
    ['-xCzo-8sPpE', 'xCzo-8sPpE'],
    ['-MZY_Eo-awA', 'MZY_Eo-awA'],
    ['-ieJwYq4j-o', 'ieJwYq4j-o'],
    ['-txeHOqo4_Y', 'txeHOqo4_Y'],
    ['-1AajkwngqM', '1AajkwngqM'],
    ['-Kv_5EUjGaE', 'Kv_5EUjGaE'],
    ['-XToMWLJEIg', 'XToMWLJEIg'],
    ['-z0RKi30iSY', 'z0RKi30iSY'],
    ['-MiM5xfAe2c', 'MiM5xfAe2c'],
    ['-_t_ZsufwvU', '-_t_ZsufwvU'],
    ['-wgMQcip24s', 'wgMQcip24s'],
    ['-b7g5XIgEn0', 'b7g5XIgEn0'],
    ['-TLCGUpoD6c', 'TLCGUpoD6c'],
    ['-PIz2vhKm18', 'PIz2vhKm18'],
    ['-Oge2vboGiw', 'Oge2vboGiw'],
  ])('sends video id %j as %j', (typedId, sentId) => {
    expect(prepareQuery(`https://www.youtube.com/watch?v=${typedId}`).query).toBe(
      `youtube.com/watch?v=${sentId}`,
    );
  });
});

// ---------------------------------------------------------------------------
// #86 — the UTF-8 length Algolia holds to 512 bytes.
// ---------------------------------------------------------------------------

describe('byte measure', () => {
  it('names the limit Algolia enforces', () => {
    expect(QUERY_MAX_BYTES).toBe(512);
  });

  it.each([
    ['511 ASCII letters', 511, 'a'.repeat(511)],
    ['512 ASCII letters', 512, 'a'.repeat(512)],
    ['513 ASCII letters', 513, 'a'.repeat(513)],
    ['256 é', 512, 'é'.repeat(256)],
    ['257 é', 514, 'é'.repeat(257)],
    ['508 letters and a 4-byte character', 512, `${'a'.repeat(508)}😀`],
    ['509 letters and a 4-byte character', 513, `${'a'.repeat(509)}😀`],
    ['spaced letters', 512, `${'a '.repeat(255)}aa`],
    ['more spaced letters', 514, 'a '.repeat(257)],
    ['a lone surrogate, sent as U+FFFD', 3, '\uD800'],
  ])('measures %s as %i bytes', (_label, bytes, typed) => {
    expect(prepareQuery(typed).bytes).toBe(bytes);
  });
});

// ---------------------------------------------------------------------------
// The ruled order: classify, drop the prefix, build the other spelling, map
// quotes, drop hyphens, measure.
// ---------------------------------------------------------------------------

describe('step order', () => {
  it('maps quotes before dropping hyphens: “zig”-devlog is sent as "zig"-devlog', () => {
    expect(prepareQuery('“zig”-devlog')).toMatchObject({
      query: '"zig"-devlog',
      mappedQuotePairs: 1,
      droppedHyphens: [],
    });
  });

  it('drops the hyphen after a mark left unpaired', () => {
    expect(prepareQuery('27”-inch monitor')).toMatchObject({
      query: '27”inch monitor',
      droppedHyphens: [{ index: 3, excerpt: '”-inch' }],
    });
  });

  it('measures a curly-quoted phrase after mapping: 516 bytes typed, 512 sent', () => {
    const typed = `“${'a'.repeat(510)}”`;
    expect(new TextEncoder().encode(typed).byteLength).toBe(516);
    expect(prepareQuery(typed)).toMatchObject({ query: `"${'a'.repeat(510)}"`, bytes: 512 });
  });

  it('measures a URL after its prefix is dropped: https://www. and 505 letters is 505 bytes', () => {
    expect(prepareQuery(`https://www.${'a'.repeat(505)}`)).toMatchObject({
      query: 'a'.repeat(505),
      bytes: 505,
    });
  });

  it('measures after dropping hyphens: 513 characters typed, 512 bytes sent', () => {
    expect(prepareQuery(`x=-${'a'.repeat(510)}`)).toMatchObject({
      query: `x=${'a'.repeat(510)}`,
      bytes: 512,
    });
  });

  it('builds the other spelling before dropping hyphens', () => {
    expect(prepareQuery('https://example.com/wiki/=-Zürich')).toMatchObject({
      query: 'example.com/wiki/=Zürich',
      droppedPrefix: 'https://',
      otherSpelling: 'example.com/wiki/=-Z%C3%BCrich',
      droppedHyphens: [{ index: 26, excerpt: '=-Zürich' }],
    });
  });

  it('keeps the quotes in a URL alone and encodes them in its other spelling', () => {
    expect(prepareQuery('https://en.wikipedia.org/wiki/“Quotes”')).toMatchObject({
      query: 'en.wikipedia.org/wiki/“Quotes”',
      mappedQuotePairs: 0,
      otherSpelling: 'en.wikipedia.org/wiki/%E2%80%9CQuotes%E2%80%9D',
    });
  });

  it('drops the hyphen after a typographic closer left unmapped around straight quotes', () => {
    expect(prepareQuery('“a "b" c”-devlog')).toMatchObject({
      query: '“a "b" c”devlog',
      mappedQuotePairs: 0,
      droppedHyphens: [{ index: 9, excerpt: '”-devlog' }],
    });
  });

  it('combines a skipped typographic pair, a clean pair with glued hyphen, and a real exclusion', () => {
    expect(prepareQuery('“a "b" c” “zig”-devlog -rust')).toMatchObject({
      query: '“a "b" c” "zig"-devlog -rust',
      mappedQuotePairs: 1,
      droppedHyphens: [],
    });
  });

  it('reports a query with nothing to rewrite as typed', () => {
    expect(prepareQuery('show me the code')).toEqual({
      query: 'show me the code',
      bytes: 16,
      urlAlone: false,
      mappedQuotePairs: 0,
      droppedHyphens: [],
      prefixNone: false,
      compounds: [],
      booleanOperators: [],
    });
  });
});

// ---------------------------------------------------------------------------
// #96 — trailing single ASCII letter prefix exception and & / / compounds.
// ---------------------------------------------------------------------------

describe('trailing single-letter prefix exception (#96)', () => {
  it.each([
    'C',
    'c',
    'Plan B',
    'Plan b',
    'AT&T',
    'I/O',
    'M&A',
    'A/B',
    'A/B/C',
    'USB-C',
    'Objective-C',
    'rust -c d',
    'foo & b',
    'foo / b',
    'foo - b',
    'C OR D',
    '"foo" C',
    '"foo"C',
    '"foo C',
    'a"b C',
    '"a" "b C',
    '“foo C',
    '27” C',
    '"foo"-c',
    'c++ a',
    'node.js a',
    'x86_64 a',
    'foo.a',
    'foo_a',
    'foo:a',
    'foo=a',
    'foo=-a',
    'foo,a',
    '(C',
    'a/b-c',
    'rust --c',
    '115T/s',
    '“AT&T” OR C',
    'a-b C',
  ])('sets prefixNone: true for %j', (typed) => {
    expect(prepareQuery(typed).prefixNone).toBe(true);
  });

  it.each([
    'GPT-4',
    'H-1B',
    'T-Mobile',
    'Wi-Fi',
    'C-19',
    'c++',
    'c#',
    'F#',
    'C+',
    'a+b',
    'a#b',
    '+a',
    '#a',
    "'a",
    '’a',
    "don't",
    'don’t',
    "O'B",
    'é',
    'e\u0301a',
    '𝐀a',
    'CI/CD',
    'TCP/IP',
    'AND/OR',
    'S&P 500',
    'A/B testing',
    'AT&T!',
    '24/7',
    'HTTP/2',
    'rust -c',
    '-c',
    '-I/O',
    'rust -I/O',
    'rust -AT&T',
    'rust -USB-C',
    'C -rust',
    'Plan B?',
    'C.',
    '(C)',
    'C)',
    '"C"',
    '"AT&T"',
    '“AT&T”',
    'C ',
    'Plan B ',
    'https://example.com/a',
    'example.com/a',
    'https://example.com/OR/C',
    'example.com/a/b',
    'rust',
  ])('sets prefixNone: false for %j', (typed) => {
    expect(prepareQuery(typed).prefixNone).toBe(false);
  });
});

describe('& and / single-character compounds (#96)', () => {
  it.each([
    ['AT&T', ['AT&T']],
    ['I/O', ['I/O']],
    ['M&A', ['M&A']],
    ['A/B', ['A/B']],
    ['S&P 500', ['S&P']],
    ['A/B testing', ['A/B']],
    ['AT&T!', ['AT&T']],
    ['24/7', ['24/7']],
    ['A/B/C', ['A/B/C']],
    ['R&D', ['R&D']],
    ['Q&A', ['Q&A']],
    ['3/4', ['3/4']],
    ['HTTP/2', ['HTTP/2']],
    ['C/CUDA', ['C/CUDA']],
    ['115T/s', ['115T/s']],
    ['(AT&T)', ['AT&T']],
    ['(I/O)?', ['I/O']],
    ['AT&T, I/O.', ['AT&T', 'I/O']],
    ['AT&T vs AT&T vs at&t', ['AT&T']],
    ['AT&T OR Verizon', ['AT&T']],
    ['AT&T -Verizon', ['AT&T']],
    ['é/a', ['é/a']],
    ['π/2', ['π/2']],
    ['"foo" AT&T', ['AT&T']],
  ])('detects compounds in %j as %j', (typed, expected) => {
    expect(prepareQuery(typed).compounds).toEqual(expected);
  });

  it.each([
    'CI/CD',
    'TCP/IP',
    'AND/OR',
    'UI/UX',
    'B2B/B2C',
    'foo & b',
    'foo / b',
    '"AT&T"',
    '“AT&T”',
    '“AT&T” OR C',
    '-I/O',
    'rust -I/O',
    'rust -AT&T',
    'https://example.com/a/b',
    'example.com/a/b',
    'see https://example.com/a/b',
    'see example.com/a/b',
    'foo=bar&a=1',
    '/a/b',
    'a//b',
    'a/',
    'a&',
    '&a',
    '/a',
    'v1.2/a',
    'C/C++',
    'I/O-bound',
    'GPT-4',
    'USB-C',
  ])('detects no compound in %j', (typed) => {
    expect(prepareQuery(typed).compounds).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #97 — uppercase Boolean operators (OR, AND, NOT) outside quotes and urlAlone.
// ---------------------------------------------------------------------------

describe('Boolean operators (#97)', () => {
  it.each([
    ['rust OR go', ['OR']],
    ['rust AND zig', ['AND']],
    ['NOT zig', ['NOT']],
    ['NOT "zig"', ['NOT']],
    ['rust NOT zig', ['NOT']],
    ['rust NOT -zig', ['NOT']],
    ['"rust" OR "go"', ['OR']],
    ['rust AND NOT zig', ['AND', 'NOT']],
    ['rust OR NOT zig', ['OR', 'NOT']],
    ['NOT rust OR zig', ['NOT', 'OR']],
    ['rust OR go OR zig', ['OR']],
    ['rust AND go AND zig', ['AND']],
    ['NOT a NOT b', ['NOT']],
    ['NOT NOT zig', ['NOT']],
    ['a OR b AND c', ['OR', 'AND']],
    ['a OR b AND NOT c', ['OR', 'AND', 'NOT']],
    ['C OR D', ['OR']],
    ['AT&T OR Verizon', ['OR']],
    ['“AT&T” OR C', ['OR']],
    ['rust OR -go', ['OR']],
    ['-rust OR go', ['OR']],
    ['(rust) OR (go)', ['OR']],
    ['rust OR (go)', ['OR']],
    ['"rust OR go', ['OR']],
    ['"a" "b OR c', ['OR']],
    ['NOT "OR"', ['NOT']],
    ['Portland OR jobs', ['OR']],
    ['x=-a OR b', ['OR']],
  ])('detects Boolean operators in %j as %j', (typed, expected) => {
    expect(prepareQuery(typed).booleanOperators).toEqual(expected);
    expect(prepareQuery(typed).query).toBe(
      typed.startsWith('“') ? '"AT&T" OR C' : typed === 'x=-a OR b' ? 'x=a OR b' : typed,
    );
  });

  it.each([
    'rust or go',
    'rust and zig',
    'not zig',
    'rust Or go',
    'rust And zig',
    'Not zig',
    '"rust OR go"',
    '“rust OR go”',
    '"rust AND zig"',
    '“NOT zig”',
    '"rust OR go" "x',
    'Portland OR',
    'OR gate',
    'AND gate',
    'OR',
    'AND',
    'NOT',
    'rust NOT',
    'OR AND',
    'rust AND OR',
    'OR AND zig',
    'NOT OR',
    'NOT AND zig',
    'rust OR !!!',
    '!!! OR zig',
    'NOT !!!',
    '"" OR rust',
    'NOT ""',
    'rust -NOT',
    'rust -OR',
    'rust -AND',
    '-OR',
    'AND/OR',
    'OR/AND',
    'OR-gate',
    'NOT-found',
    'rust (OR) go',
    'rust OR, go',
    'rust | go',
    'x,-OR y',
    'https://example.com/OR/test',
    'https://example.com/OR/C',
    'example.com/AND/NOT/x',
  ])('detects no Boolean operator in %j', (typed) => {
    expect(prepareQuery(typed).booleanOperators).toEqual([]);
  });
});

describe('combined #96, #97, and existing rewrites', () => {
  it('evaluates #96 and #97 after quote mapping and glued-hyphen dropping', () => {
    expect(prepareQuery('“AT&T” OR C')).toMatchObject({
      query: '"AT&T" OR C',
      mappedQuotePairs: 1,
      prefixNone: true,
      compounds: [],
      booleanOperators: ['OR'],
    });

    expect(prepareQuery('AT&T OR Verizon')).toMatchObject({
      query: 'AT&T OR Verizon',
      prefixNone: false,
      compounds: ['AT&T'],
      booleanOperators: ['OR'],
    });

    expect(prepareQuery('C OR D')).toMatchObject({
      query: 'C OR D',
      prefixNone: true,
      compounds: [],
      booleanOperators: ['OR'],
    });

    expect(prepareQuery('x=-a OR b')).toMatchObject({
      query: 'x=a OR b',
      droppedHyphens: [{ index: 2, excerpt: '=-a' }],
      prefixNone: true,
      compounds: [],
      booleanOperators: ['OR'],
    });

    expect(prepareQuery('https://example.com/OR/C')).toMatchObject({
      query: 'example.com/OR/C',
      urlAlone: true,
      droppedPrefix: 'https://',
      prefixNone: false,
      compounds: [],
      booleanOperators: [],
    });
  });
});

// ---------------------------------------------------------------------------
// #83 — what Algolia excluded, read from its parsedQuery.
// ---------------------------------------------------------------------------

describe('excludedTerms', () => {
  it.each([
    ['"youtube . com" watch v -tlcgupod6c', ['-tlcgupod6c']],
    ['"youtube . com" watch v tlcgupod6c', []],
    ['"taylor . town" -10x', ['-10x']],
    ['"taylor . town" 10x', []],
    ['video "youtube . com" watch v -tlcgupod6c', ['-tlcgupod6c']],
    ['zig "-release notes"', ['"-release notes"']],
    ['zig "-ziglang . org"', ['"-ziglang . org"']],
    ['rm -rf', ['-rf']],
    ['rm rf', []],
    ['"rm rf"', []],
    ['zig devlog', []],
    ['"youtube . com" watch v abc', []],
    ['"a b"', []],
    ['"gitlab . com" "gitlab org" gitlab issues 1', []],
    ['"youtube . com" watch v -mzy "eo awa"', ['-mzy']],
    ['"youtube . com" watch v "-iejwyq4j o"', ['"-iejwyq4j o"']],
    ['"youtube . com" watch v -kv 5eujgae', ['-kv']],
    ['"youtube . com" watch v t zsufwvu', []],
    [
      'q -mkaa "q # mkab" "q$ mkac" q -mkad q -mkae q mkaf q -mkag q -mkah q -mkai "q + mkaj" q -mkak "q mkal" "q . mkam" q -mkan q -mkao q -mkap q -mkaq q -mkar q -mkas q -mkat',
      [
        '-mkaa',
        '-mkad',
        '-mkae',
        '-mkag',
        '-mkah',
        '-mkai',
        '-mkak',
        '-mkan',
        '-mkao',
        '-mkap',
        '-mkaq',
        '-mkar',
        '-mkas',
        '-mkat',
      ],
    ],
    [
      'wmkaa mkaa wmkab "-# mkab" wmkac -$mkac wmkad mkad wmkae mkae wmkaf -mkaf wmkag mkag wmkah mkah wmkai mkai wmkaj "-+ mkaj" wmkak mkak wmkal mkal wmkam "-. mkam" wmkan mkan',
      ['"-# mkab"', '-$mkac', '-mkaf', '"-+ mkaj"', '"-. mkam"'],
    ],
    [
      'wmkbo -あ mkbo wmkbp -한 mkbp wmkbq -ก mkbq wmkbr -hmkbr wmkbs -mkbs wmkbt -ःmkbt wmkbu mkbu wmkbv -٣mkbv wmkbw -3mkbw wmkbx -xiimkbx wmkby -2mkby wmkbz mkbz wmkce -mkce',
      [
        '-あ',
        '-한',
        '-ก',
        '-hmkbr',
        '-mkbs',
        '-ःmkbt',
        '-٣mkbv',
        '-3mkbw',
        '-xiimkbx',
        '-2mkby',
        '-mkce',
      ],
    ],
    [
      'wmkcm -eurmkcm wmkcn "-c mkcn" wmkco -°mkco wmkcp "-😀 mkcp" wmkcq mkcq grinning face',
      ['-eurmkcm', '"-c mkcn"', '-°mkco', '"-😀 mkcp"'],
    ],
    ['q "🏻 mkza" q -mkzb q -mkzc q -mkzd', ['-mkzb', '-mkzc', '-mkzd']],
    ['27 -inch monitor', ['-inch']],
    ['27 "monitor vs 32" monitor', []],
    ['"show me" the code', []],
    ['foo-bar', []],
    ['-rf rm -rf', ['-rf']],
    ['', []],
    ['zig "-release notes', ['"-release notes']],
  ])('reads %j as %j', (parsedQuery, terms) => {
    expect(excludedTerms(parsedQuery)).toEqual(terms);
  });
});

// ---------------------------------------------------------------------------
// Worst-case timing: the query has no length bound before the byte measure,
// so every scan over it must stay linear.
// ---------------------------------------------------------------------------

describe('worst-case timing', () => {
  const repeat = (unit: string) => (n: number) =>
    unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  it.each([
    ['a long digit run behind a prefix', (n: number) => `https://www.${'7'.repeat(n)}`],
    ['repeated prefixes', repeat('https://www.')],
    ['repeated schemes with no host', repeat('http://')],
    ['one long line ending in a break', (n: number) => `${repeat('§1 x')(n)}\ny`],
    ['breaks throughout', repeat('  \r\n')],
    ['a prefix then a long line ending in a break', (n: number) => `www.${'a'.repeat(n)}\ny`],
    ['one long host label', repeat('a')],
    ['host labels with no slash', repeat('a.')],
    ['host labels ending in a slash', (n: number) => `${repeat('a.')(n)}a/`],
    ['hyphenated host labels', (n: number) => `${repeat('a-')(n)}.b`],
    ['a long non-ASCII path', (n: number) => `example.com/${repeat('ü')(n)}`],
    ['one long run of escapes', (n: number) => `example.com/${repeat('%C3%BC')(n)}`],
    ['escapes that are not UTF-8', (n: number) => `example.com/${repeat('%FC')(n)}`],
    ['continuation-byte escapes', (n: number) => `example.com/${repeat('%80')(n)}`],
    ['bare percent signs', (n: number) => `example.com/${repeat('%')(n)}`],
    ['raw parentheses', (n: number) => `example.com/${repeat('(')(n)}`],
    ['non-ASCII characters in parentheses', (n: number) => `example.com/${repeat('(ü)')(n)}`],
    ['parentheses then one non-ASCII character', (n: number) => `example.com/${repeat('(')(n)}ü`],
    ['glued hyphens in a non-ASCII path', (n: number) => `example.com/${repeat('=-ü')(n)}`],
    ['parenthesis escapes', (n: number) => `example.com/${repeat('%28')(n)}`],
    ['short escape runs between letters', (n: number) => `example.com/${repeat('%C3%BCa')(n)}`],
    ['openers with no closer', repeat('„')],
    ['marks that open and close', repeat('“')],
    ['closers with no opener', repeat('”')],
    ['curly pairs', repeat('“a”')],
    ['typographic pairs crossing straight pairs', repeat('“a "b" c” ')],
    ['closer-as-opener pairs crossing straight pairs', repeat('«a "b" c» «d» ')],
    ['one opener crossing many straight pairs', (n: number) => `“${repeat('"a" ')(n)}”`],
    ['separator and hyphen runs', repeat('=-')],
    ['glued hyphens before letters', repeat('=-a')],
    ['hyphen runs', repeat('-')],
    ['a separator run then one glued hyphen', (n: number) => `${repeat('=')(n)}-a`],
    ['one glued hyphen before a long word', (n: number) => `=-${'a'.repeat(n)}`],
    ['astral separators before hyphens', repeat('🏻-a')],
    ['glued hyphens between words', repeat(' =-a')],
    ['quoted words with glued hyphens', repeat('“zig”-a')],
  ])(
    'prepareQuery stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run: prepareQuery });
    },
    0,
  );

  it.each([
    ['quote marks', repeat('"')],
    ['quoted hyphens', repeat('"-')],
    ['hyphen runs', repeat('-')],
    ['repeated excluded words', repeat('-a ')],
    [
      'distinct excluded words',
      (n: number) =>
        Array.from({ length: n }, (_, i) => `-t${i}`)
          .join(' ')
          .slice(0, n),
    ],
    ['one unclosed excluded phrase', (n: number) => `"-${'a'.repeat(n)}`],
    ['spaces', repeat(' ')],
    ['one long line ending in a break', (n: number) => `${repeat('§1 x')(n)}\ny`],
    ['breaks throughout', repeat('  \r\n')],
  ])(
    'excludedTerms stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run: excludedTerms });
    },
    0,
  );
});

describe('worst-case timing — query analysis', () => {
  const repeat = (unit: string) => (n: number) =>
    unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  it.each([
    ['one long line ending in a break', (n: number) => `${repeat('§1 x')(n)}\ny`],
    ['breaks throughout', repeat('  \r\n')],
    ['repeated unclosed quotes', (n: number) => `${repeat('"a ')(n)}"b C`],
    ['odd quote run ending in operator and letter', (n: number) => `${repeat('"')(n)} OR a`],
    ['repeated ampersands and slashes', repeat('&/-')],
    ['repeated single-char compounds', repeat('a/b ')],
    ['one long compound chain', (n: number) => `${repeat('a/')(n)}b`],
    ['wrapped compounds', repeat('(a&b)! ')],
    ['repeated OR operators', repeat('a OR ')],
    ['repeated AND NOT operators', repeat('a AND NOT ')],
    ['repeated NOT chain', (n: number) => `${repeat('NOT ')(n)}a`],
    ['repeated single letters', repeat('a ')],
    ['alternating separators and letters', repeat('a/b&c-d ')],
  ])(
    'prepareQuery stays linear on %s',
    (_label, make) => {
      expectLinearCpu({ make, run: prepareQuery });
    },
    0,
  );
});
