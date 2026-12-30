/**
 * @fileoverview Tests for local 25-word excerpt extraction and worst-case CPU
 * linearity across both Bun and Node.
 * @module mcp-server/tools/search-excerpt.test
 */

import { describe, expect, it } from 'vitest';
import { EXCERPT_MAX_WORDS, extractExcerpt } from '@/mcp-server/tools/search-excerpt.js';
import {
  restoreNumericReferences,
  stripHtml,
  stripHtmlPreservingEm,
} from '@/services/hn/hn-service.js';
import { expectLinearCpu } from '../helpers/cpu-time.js';

/** Build an N-word string `w0 w1 … w{n-1}` for exact window boundary checks. */
function numberedWords(count: number): string {
  return Array.from({ length: count }, (_, i) => `w${i}`).join(' ');
}

/** Build the same N-word string with `<em>…</em>` wrapped around the given word index. */
function highlightWord(count: number, index: number): string {
  return Array.from({ length: count }, (_, i) => (i === index ? `<em>w${i}</em>` : `w${i}`)).join(
    ' ',
  );
}

describe('extractExcerpt', () => {
  it('uses a 25-word maximum', () => {
    expect(EXCERPT_MAX_WORDS).toBe(25);
  });

  it.each([
    ['empty string', ''],
    ['spaces only', '     '],
    ['mixed ASCII and Unicode whitespace', ' \t\n\r\n\v\f\u00a0\u2003\u3000\ufeff '],
  ])('returns undefined for %s', (_label, input) => {
    expect(extractExcerpt(input)).toBeUndefined();
    expect(extractExcerpt(input, input)).toBeUndefined();
  });

  it('collapses mixed whitespace to single spaces and returns bodies <= 25 words whole without ellipsis', () => {
    expect(extractExcerpt('  one\t\ttwo\n\nthree\r\nfour\u00a0five  ')).toBe(
      'one two three four five',
    );
    const twentyFive = numberedWords(25);
    expect(extractExcerpt(twentyFive)).toBe(twentyFive);
    expect(extractExcerpt(twentyFive, highlightWord(25, 24))).toBe(twentyFive);
    /** Even with an unalignable highlight, short bodies are still returned whole with no ellipsis. */
    expect(extractExcerpt(twentyFive, 'completely different text')).toBe(twentyFive);
  });

  it('handles the exact 26-word boundary on both sides without losing any of the 25 words', () => {
    const body = numberedWords(26);
    expect(extractExcerpt(body)).toBe(`${numberedWords(25)}…`);
    expect(extractExcerpt(body, highlightWord(26, 0))).toBe(`${numberedWords(25)}…`);
    expect(extractExcerpt(body, highlightWord(26, 12))).toBe(`${numberedWords(25)}…`);

    const tail25 = Array.from({ length: 25 }, (_, i) => `w${i + 1}`).join(' ');
    expect(extractExcerpt(body, highlightWord(26, 13))).toBe(`…${tail25}`);
    expect(extractExcerpt(body, highlightWord(26, 25))).toBe(`…${tail25}`);
  });

  it('centers on the first matched word and shifts at start and end boundaries to keep 25 words', () => {
    const body = numberedWords(50);
    const slice = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => `w${from + i}`).join(' ');

    /** Unhighlighted or match within the first 13 words -> words 0..24 with trailing ellipsis only. */
    expect(extractExcerpt(body)).toBe(`${slice(0, 25)}…`);
    expect(extractExcerpt(body, body)).toBe(`${slice(0, 25)}…`);
    expect(extractExcerpt(body, highlightWord(50, 0))).toBe(`${slice(0, 25)}…`);
    expect(extractExcerpt(body, highlightWord(50, 5))).toBe(`${slice(0, 25)}…`);
    expect(extractExcerpt(body, highlightWord(50, 12))).toBe(`${slice(0, 25)}…`);

    /** Match in the interior -> 12 before + match + 12 after with both ellipses. */
    expect(extractExcerpt(body, highlightWord(50, 13))).toBe(`…${slice(1, 26)}…`);
    expect(extractExcerpt(body, highlightWord(50, 25))).toBe(`…${slice(13, 38)}…`);
    expect(extractExcerpt(body, highlightWord(50, 36))).toBe(`…${slice(24, 49)}…`);

    /** Match within the last 13 words -> shifted to words 25..49 with leading ellipsis only. */
    expect(extractExcerpt(body, highlightWord(50, 37))).toBe(`…${slice(25, 50)}`);
    expect(extractExcerpt(body, highlightWord(50, 45))).toBe(`…${slice(25, 50)}`);
    expect(extractExcerpt(body, highlightWord(50, 49))).toBe(`…${slice(25, 50)}`);
  });

  it('anchors on the first highlighted match when multiple terms match', () => {
    const body = numberedWords(60);
    const highlighted = body.replace('w18', '<em>w18</em>').replace('w45', '<em>w45</em>');
    const expected = Array.from({ length: 25 }, (_, i) => `w${i + 6}`).join(' ');
    expect(extractExcerpt(body, highlighted)).toBe(`…${expected}…`);
  });

  it('handles mid-word, prefix, punctuated, multi-word, and nested highlights', () => {
    const words = Array.from({ length: 40 }, (_, i) => `w${i}`);
    words[20] = 'http://www.postgresql.org/docs/manuals/';
    const body = words.join(' ');
    const highlighted = body.replace('postgres', '<em>postgres</em>');
    const expected = words.slice(8, 33).join(' ');
    expect(extractExcerpt(body, highlighted)).toBe(`…${expected}…`);

    /** Multi-word highlight anchors on the first word covered by the span. */
    const multiBody = numberedWords(40);
    const multiHl = multiBody.replace('w20 w21', '<em>w20 w21</em>');
    const multiExpected = Array.from({ length: 25 }, (_, i) => `w${i + 8}`).join(' ');
    expect(extractExcerpt(multiBody, multiHl)).toBe(`…${multiExpected}…`);

    /** Leading whitespace inside <em> skips to the first non-whitespace word. */
    const paddedHl = multiBody.replace(' w20', '<em> w20</em>');
    expect(extractExcerpt(multiBody, paddedHl)).toBe(`…${multiExpected}…`);

    /** Empty or whitespace-only <em> pairs before a real match are skipped. */
    const emptyFirstHl = multiBody
      .replace('w2', '<em></em>w2')
      .replace('w4 ', 'w4<em> </em>')
      .replace('w20', '<em>w20</em>');
    expect(extractExcerpt(multiBody, emptyFirstHl)).toBe(`…${multiExpected}…`);

    /** Nested balanced <em> markers still anchor cleanly. */
    const nestedHl = multiBody.replace('w20 w21', '<em>w20 <em>w21</em></em>');
    expect(extractExcerpt(multiBody, nestedHl)).toBe(`…${multiExpected}…`);
  });

  it('falls back to word 0 when highlight is unalignable, unbalanced, whitespace-only, or body holds literal <em>', () => {
    const body = numberedWords(40);
    const start25 = `${numberedWords(25)}…`;

    /** Unclosed <em>. */
    expect(extractExcerpt(body, body.replace('w25', '<em>w25'))).toBe(start25);
    /** Stray closing </em>. */
    expect(extractExcerpt(body, body.replace('w2', 'w2</em>').replace('w25', '<em>w25</em>'))).toBe(
      start25,
    );
    /** Only empty / whitespace highlights. */
    expect(extractExcerpt(body, body.replace('w25', '<em></em>w25'))).toBe(start25);
    expect(extractExcerpt(body, body.replace('w25 ', 'w25<em> </em>'))).toBe(start25);
    /** Divergent text (e.g. restoreNumericReferences fallback where a tag was stripped). */
    expect(extractExcerpt(body, body.replace('w25', '<em>w25</em>').replace('w30', 'other'))).toBe(
      start25,
    );
    /** Truncated highlight. */
    expect(extractExcerpt(body, highlightWord(40, 25).slice(0, -3))).toBe(start25);

    /** Literal <em> in stripped body (from author-typed &#60;em&#62;). */
    const withLiteral = `${numberedWords(10)} <em>literal</em> ${Array.from({ length: 25 }, (_, i) => `t${i}`).join(' ')}`;
    const withLiteralHl = withLiteral.replace('t15', '<em>t15</em>');
    const first25Literal = withLiteral.split(' ').slice(0, 25).join(' ');
    expect(extractExcerpt(withLiteral, withLiteralHl)).toBe(`${first25Literal}…`);
  });

  it("preserves word boundaries on comment 9999897 (no RemoteI'm join) and centers on Postgres when highlighted", () => {
    const raw =
      'SEEKING WORK - Portland, OR or Remote<p>I&#x27;m a polygot, full-stack developer with 15 years experience. My specialties are Rails, Postgres, Chef, and Ember, although I&#x27;ve also done some iOS and Python Machine Learning&#x2F;Statistics projects. I am reliable, easy to work with, quick to turn things around, and a good communicator. I can work solo or on a team, either as lead or a team member. I value client satisfaction as highly as technical excellence.<p>You can see some of my recent work here:<p><a href="http:&#x2F;&#x2F;illuminatedcomputing.com&#x2F;portfolio" rel="nofollow">http:&#x2F;&#x2F;illuminatedcomputing.com&#x2F;portfolio</a>';
    const algoliaHl =
      'SEEKING WORK - Portland, OR or Remote<p>I\'m a polygot, full-stack developer with 15 years experience. My specialties are Rails, <em>Postgres</em>, Chef, and Ember, although I\'ve also done some iOS and Python Machine Learning/Statistics projects. I am reliable, easy to work with, quick to turn things around, and a good communicator. I can work solo or on a team, either as lead or a team member. I value client satisfaction as highly as technical excellence.<p>You can see some of my recent work here:<p><a href="http://illuminatedcomputing.com/portfolio" rel="nofollow">http://illuminatedcomputing.com/portfolio</a>';

    const stripped = stripHtml(raw);
    const restored = restoreNumericReferences(algoliaHl, raw);
    const highlighted = stripHtmlPreservingEm(restored);

    /** Unhighlighted (filter-only): starts at SEEKING WORK with clean space between Remote and I'm. */
    const unhighlightedExcerpt = extractExcerpt(stripped);
    expect(unhighlightedExcerpt).toBe(
      "SEEKING WORK - Portland, OR or Remote I'm a polygot, full-stack developer with 15 years experience. My specialties are Rails, Postgres, Chef, and Ember, although…",
    );
    expect(unhighlightedExcerpt).not.toContain("RemoteI'm");

    /** Highlighted on Postgres (word 20): centered with 12 before and 12 after. */
    const highlightedExcerpt = extractExcerpt(stripped, highlighted);
    expect(highlightedExcerpt).toBe(
      "…a polygot, full-stack developer with 15 years experience. My specialties are Rails, Postgres, Chef, and Ember, although I've also done some iOS and Python Machine…",
    );
  });

  it('aligns through real stripHtml / stripHtmlPreservingEm across code blocks, links, italics, and numeric references', () => {
    /** Code block containing a prefix highlight (modeled on hit 9999866). */
    const codeRaw = `${numberedWords(18)}<p><pre><code>  - redis\n  - postgresql\n  - iOS\n</code></pre><p>${numberedWords(18)}`;
    const codeHl = codeRaw.replace('postgresql', '<em>postgres</em>ql');
    const codeExcerpt = extractExcerpt(
      stripHtml(codeRaw),
      stripHtmlPreservingEm(restoreNumericReferences(codeHl, codeRaw)),
    );
    expect(codeExcerpt).toContain('postgresql');
    expect(codeExcerpt?.startsWith('…')).toBe(true);
    expect(codeExcerpt?.endsWith('…')).toBe(true);

    /** Link collapsed to href with highlight inside link text (modeled on hit 9999447). */
    const linkRaw = `${numberedWords(18)} <a href="http:&#x2F;&#x2F;www.postgresql.org&#x2F;docs&#x2F;manuals&#x2F;" rel="nofollow">http:&#x2F;&#x2F;www.postgresql.org&#x2F;docs&#x2F;manuals&#x2F;</a> ${numberedWords(18)}`;
    const linkHl = `${numberedWords(18)} <a href="http://www.postgresql.org/docs/manuals/" rel="nofollow">http://www.<em>postgres</em>ql.org/docs/manuals/</a> ${numberedWords(18)}`;
    const linkExcerpt = extractExcerpt(
      stripHtml(linkRaw),
      stripHtmlPreservingEm(restoreNumericReferences(linkHl, linkRaw)),
    );
    expect(linkExcerpt).toContain('http://www.postgresql.org/docs/manuals/');
    expect(linkExcerpt?.startsWith('…')).toBe(true);
    expect(linkExcerpt?.endsWith('…')).toBe(true);

    /** Italics wrapping a highlight (<i><em>target</em></i> -> *<em>target</em>*). */
    const italicRaw = `${numberedWords(20)} <i>target</i> ${numberedWords(20)}`;
    const italicHl = `${numberedWords(20)} <i><em>target</em></i> ${numberedWords(20)}`;
    const italicExcerpt = extractExcerpt(stripHtml(italicRaw), stripHtmlPreservingEm(italicHl));
    expect(italicExcerpt).toContain('*target*');
    expect(italicExcerpt?.startsWith('…')).toBe(true);
    expect(italicExcerpt?.endsWith('…')).toBe(true);

    /** Numeric reference &#60;em&#62; in raw body falls back to word 0 instead of treating literal <em> as a marker. */
    const literalEmRaw = `${numberedWords(20)} &#60;em&#62;tag&#60;&#x2F;em&#62; ${numberedWords(20)}`;
    const literalEmHl = `${numberedWords(20)} <em>tag</em> ${numberedWords(20)}`;
    const literalEmStripped = stripHtml(literalEmRaw);
    const literalEmRestored = restoreNumericReferences(literalEmHl, literalEmRaw);
    const literalEmExcerpt = extractExcerpt(
      literalEmStripped,
      stripHtmlPreservingEm(literalEmRestored),
    );
    expect(literalEmExcerpt?.startsWith('w0 w1 w2')).toBe(true);
  });
});

describe('search-excerpt — worst-case timing', () => {
  const repeat = (unit: string) => (n: number) =>
    unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  const HEAD_15 = numberedWords(15);
  const BODY_40 = numberedWords(40);
  const BODY_40_HL = BODY_40.replace('w30', '<em>w30</em>');

  /** Build a body with >= 30 words and total length ~n around a separator run. */
  const paddedWords = (n: number, sep: string) => {
    const fill = repeat(sep)(Math.max(1, n - HEAD_15.length * 2));
    return `${HEAD_15}${fill}${HEAD_15}`;
  };

  /** Cache derived highlight strings per input size so the timed loop measures only `extractExcerpt`. */
  function cachedRun(prepare: (input: string) => () => void): (input: string) => void {
    const calls = new Map<string, () => void>();
    return (input: string) => {
      let fn = calls.get(input);
      if (!fn) {
        fn = prepare(input);
        calls.set(input, fn);
      }
      fn();
    };
  }

  it.each<[string, (n: number) => string, (input: string) => void]>([
    [
      'one long line ending in a break',
      (n) => `${repeat('§1 x')(n)}\ny`,
      cachedRun((input) => {
        const lastSpace = input.lastIndexOf(' ');
        const hl = `${input.slice(0, lastSpace + 1)}<em>${input.slice(lastSpace + 1)}</em>`;
        return () => void extractExcerpt(input, hl);
      }),
    ],
    [
      'line breaks throughout',
      (n) => paddedWords(n, '  \r\n'),
      (body) => void extractExcerpt(body, body),
    ],
    [
      'long runs of empty <em></em> markers',
      (n) => repeat('<em></em>')(n),
      cachedRun((markers) => {
        const hl = `${markers}${BODY_40_HL}`;
        return () => void extractExcerpt(BODY_40, hl);
      }),
    ],
    [
      'unmatched <em> run',
      (n) => repeat('<em>')(n),
      cachedRun((markers) => {
        const hl = `${markers}${BODY_40}`;
        return () => void extractExcerpt(BODY_40, hl);
      }),
    ],
    [
      'huge whitespace runs between words',
      (n) => paddedWords(n, ' \t\n\r'),
      cachedRun((body) => {
        const hl = body.replace('w10', '<em>w10</em>');
        return () => void extractExcerpt(body, hl);
      }),
    ],
    [
      'long single non-space token',
      repeat('a'),
      cachedRun((token) => {
        const hl = `<em>${token}</em>`;
        return () => void extractExcerpt(token, hl);
      }),
    ],
    [
      'many words with match at start, middle, and end',
      (n) => repeat('word ')(n).trimEnd(),
      cachedRun((body) => {
        const startHl = `<em>word</em>${body.slice(4)}`;
        const mid = body.indexOf(' ', Math.floor(body.length / 2)) + 1;
        const midHl = `${body.slice(0, mid)}<em>word</em>${body.slice(mid + 4)}`;
        const last = body.lastIndexOf(' ') + 1;
        const endHl = `${body.slice(0, last)}<em>${body.slice(last)}</em>`;
        return () => {
          extractExcerpt(body, startHl);
          extractExcerpt(body, midHl);
          extractExcerpt(body, endHl);
        };
      }),
    ],
  ])(
    'stays linear on %s',
    (_label, make, run) => {
      expectLinearCpu({ make, run });
    },
    /** Synchronous: vitest cannot interrupt the body, so a timeout would only fail linear work under load. */
    0,
  );
});
