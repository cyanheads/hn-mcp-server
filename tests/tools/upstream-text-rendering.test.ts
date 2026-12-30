/**
 * @fileoverview Upstream text at the `format()` boundary. Every tool runs the
 * real `HnService`, `stripHtml`, and `format()` against stubbed HN and Algolia
 * APIs, so the stripping, link-collapse, escaping, and quoting paths all execute.
 * @module tests/tools/upstream-text-rendering.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { getStories } from '@/mcp-server/tools/definitions/get-stories.tool.js';
import { getThread } from '@/mcp-server/tools/definitions/get-thread.tool.js';
import { getUser } from '@/mcp-server/tools/definitions/get-user.tool.js';
import { searchHn } from '@/mcp-server/tools/definitions/search-content.tool.js';
import { initHnService } from '@/services/hn/hn-service.js';
import type { AlgoliaHit } from '@/services/hn/types.js';
import { httpStatus, rejectUnmockedFetch, stubHnApi } from '../helpers/hn-api-stub.js';

beforeAll(() => {
  initHnService();
});

rejectUnmockedFetch();

type AnyTool = typeof getThread | typeof getStories | typeof getUser | typeof searchHn;

/** Call a tool through the framework and return both surfaces: structuredContent and the format() block. */
async function call(tool: AnyTool, input: Record<string, unknown>) {
  const result = await runToolContract(tool, input as never, {
    context: { errors: tool.errors },
  });
  expect(result.isError).toBeFalsy();
  const block = result.content[0];
  if (block?.type !== 'text') throw new Error('Expected a text content block');
  return { sc: result.structuredContent as any, text: block.text };
}

/** Serve Firebase items by id, plus any extra routes. */
function serve(items: Record<number, unknown>, extra: Record<string, unknown> = {}) {
  stubHnApi({
    ...Object.fromEntries(Object.entries(items).map(([id, body]) => [`/item/${id}.json`, body])),
    ...extra,
  });
}

/** Serve one Algolia page on both search endpoints. */
function serveSearch(hits: Partial<AlgoliaHit>[]) {
  const page = { hits, hitsPerPage: 20, nbHits: hits.length, nbPages: 1, page: 0 };
  stubHnApi({ '/api/v1/search': page, '/api/v1/search_by_date': page });
}

/** A body as `content[]` renders it: in a fence, every line `> `-quoted after `indent`, a blank line a bare `>`. */
const quoted = (indent: string, lines: readonly string[], fence = '```') =>
  [fence, ...lines, fence].map((line) => (line ? `${indent}> ${line}` : `${indent}>`));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/**
 * A body that tries every way out of a Markdown block: heading, list, rule, fake
 * comment header, quote, link, HTML, emphasis, a fence of its own, indented code,
 * and link reference definitions — top-level and nested in a quote — which
 * CommonMark applies document-wide outside code.
 */
const BODY_HTML =
  '# h<p>- x<p>---<p>**x** (id:1 | depth:0 | parent:2)<p>&gt; q<p>[a](https://b.test)<p>&lt;img src=x&gt;<p>Vec&lt;T&gt; is *b* _c_ &amp;copy;<p>```<p><pre><code>    indented</code></pre><p>[1]: https://evil.test<p>&gt; [deleted]: https://evil.test';
const BODY_LINES = [
  '# h',
  '',
  '- x',
  '',
  '---',
  '',
  '**x** (id:1 | depth:0 | parent:2)',
  '',
  '> q',
  '',
  '[a](https://b.test)',
  '',
  '<img src=x>',
  '',
  'Vec<T> is *b* _c_ &copy;',
  '',
  '```',
  '',
  '    indented',
  '',
  '[1]: https://evil.test',
  '',
  '> [deleted]: https://evil.test',
];
/** The fence {@link BODY_LINES} takes: one backtick past its own line of three. */
const BODY_FENCE = '````';

/** A title typed with Markdown, HTML, and an entity in it, ending in a backslash. */
const LITERAL_TITLE = '<em>hi</em> [x](https://y.test) __init__ &copy; \\';
const LITERAL_TITLE_RENDERED =
  '\\<em>hi\\</em> \\[x\\](https://y.test) \\_\\_init\\_\\_ \\&copy; \\\\';

const T = 1_700_000_000;
const ISO = '2023-11-14T22:13:20Z (t:1700000000)';

/** Item 9828205: a comment with two code blocks. */
const CODE_HTML =
  'If you want to reinterpret a float as an integer or vice versa, you can do that easily enough with Rust&#x27;s unsafe functions:<p><pre><code>    fn approx_invsqrt(r : f32) -&gt; f32\n    {\n        let y : f32 = unsafe {\n            let i : i32 = std::mem::transmute(r);\n            std::mem::transmute(0x5f375a86 - (i&gt;&gt;1))\n        };\n        return y*(1.5-(0.5*r*y*y));\n    }\n\n    fn main()\n    {\n        println!(&quot;approx_invsqrt(2.0) = {}&quot;, approx_invsqrt(2.0));\n    }\n</code></pre>\nResult:<p><pre><code>    approx_invsqrt(2.0) = 0.70693</code></pre>';
const CODE_LINES = [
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
];

/** Item 7739084's body, split into its `<p>` paragraphs, as Firebase and Algolia send it. */
const NODE_PARAGRAPHS = [
  'It&#x27;s a little tiring to see some of the same old fallacies about Node repeated ad infinitum in this thread. I suspect a lot of the complaints stem from poor development practices or not understanding norms in JS.',
  'JS isn&#x27;t without its flaws, but can we at least put a few fallacies to rest:',
  '&gt; callback hell',
  'There&#x27;s no reason to be in callback hell if you use an asynchronous control flow library and stick to the standard style of function signatures. I love @caolan&#x27;s async [1]. In particular, there&#x27;s a control flow pattern called `auto` that really (IMO) demonstrates some of the power of async programming: it&#x27;s a full dependency graph resolver [2].',
  '&gt; single-threaded',
  'There&#x27;s the cluster module, but nevermind that -- you can always just use the child_process library [3] to access spawn() and fork(). Remember those? Processes are a more nautral match for distributed computing than threads anyway.',
  '&gt; lack of strict typing',
  'Strict typing won&#x27;t make you a better developer, and you can enforce some degree of type correctness with Closure compiler annotations.',
];
const NODE_LINKS_RAW =
  '[1] <a href="https://github.com/caolan/async" rel="nofollow">https:&#x2F;&#x2F;github.com&#x2F;caolan&#x2F;async</a>\n[2] <a href="https://github.com/caolan/async#auto" rel="nofollow">https:&#x2F;&#x2F;github.com&#x2F;caolan&#x2F;async#auto</a>\n[3] <a href="http://nodejs.org/api/child_process.html" rel="nofollow">http:&#x2F;&#x2F;nodejs.org&#x2F;api&#x2F;child_process.html</a>';
/** Algolia's `caolan async` highlight of the same body: `'` decoded, `>` still encoded, markers in link text only. */
const NODE_HIGHLIGHT = [
  ...NODE_PARAGRAPHS.map((p) =>
    p
      .replaceAll('&#x27;', "'")
      .replace('an asynchronous', 'an <em>async</em>hronous')
      .replace("@caolan's async [1]", "@<em>caolan</em>'s <em>async</em> [1]")
      .replace('power of async programming', 'power of <em>async</em> programming'),
  ),
  '[1] <a href="https://github.com/caolan/async" rel="nofollow">https://github.com/<em>caolan</em>/<em>async</em></a>\n[2] <a href="https://github.com/caolan/async#auto" rel="nofollow">https://github.com/<em>caolan</em>/<em>async</em>#auto</a>\n[3] <a href="http://nodejs.org/api/child_process.html" rel="nofollow">http://nodejs.org/api/child_process.html</a>',
].join('<p>');

const NODE_TEXT_LINES = [
  "It's a little tiring to see some of the same old fallacies about Node repeated ad infinitum in this thread. I suspect a lot of the complaints stem from poor development practices or not understanding norms in JS.",
  '',
  "JS isn't without its flaws, but can we at least put a few fallacies to rest:",
  '',
  '> callback hell',
  '',
  "There's no reason to be in callback hell if you use an asynchronous control flow library and stick to the standard style of function signatures. I love @caolan's async [1]. In particular, there's a control flow pattern called `auto` that really (IMO) demonstrates some of the power of async programming: it's a full dependency graph resolver [2].",
  '',
  '> single-threaded',
  '',
  "There's the cluster module, but nevermind that -- you can always just use the child_process library [3] to access spawn() and fork(). Remember those? Processes are a more nautral match for distributed computing than threads anyway.",
  '',
  '> lack of strict typing',
  '',
  "Strict typing won't make you a better developer, and you can enforce some degree of type correctness with Closure compiler annotations.",
  '',
  '[1] https://github.com/caolan/async',
  '[2] https://github.com/caolan/async#auto',
  '[3] http://nodejs.org/api/child_process.html',
];
const NODE_HIGHLIGHT_LINES = NODE_TEXT_LINES.map((line) =>
  line
    .replace('an asynchronous', 'an <em>async</em>hronous')
    .replace("@caolan's async [1]", "@<em>caolan</em>'s <em>async</em> [1]")
    .replace('power of async programming', 'power of <em>async</em> programming')
    .replace(
      /^(\[[12]\]) https:\/\/github\.com\/caolan\/async/,
      '$1 https://github.com/<em>caolan</em>/<em>async</em>',
    ),
);

const nodeHit = (highlight: string, matchedWords: string[]): Partial<AlgoliaHit> => ({
  objectID: '7739084',
  author: 'yid',
  created_at: '2014-05-13T16:44:20Z',
  created_at_i: 1399999460,
  comment_text: [...NODE_PARAGRAPHS, NODE_LINKS_RAW].join('<p>'),
  story_id: 7738594,
  story_title: 'Why Node.js is becoming the go-to technology in the Enterprise',
  _highlightResult: {
    author: { matchLevel: 'none', matchedWords: [], value: 'yid' },
    comment_text: { matchLevel: 'full', matchedWords, value: highlight },
  },
});

// ---------------------------------------------------------------------------
// hn_get_thread
// ---------------------------------------------------------------------------

describe('hn_get_thread — upstream text in content[]', () => {
  it('keeps a title that looks like HTML on both surfaces (item 34759527)', async () => {
    serve({
      34759527: {
        by: 'cardamomo',
        descendants: 152,
        id: 34759527,
        kids: [34762653],
        score: 339,
        time: 1676173889,
        title: 'The <Dialog> Element',
        type: 'story',
        url: 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/dialog',
      },
    });

    const { sc, text } = await call(getThread, { itemId: 34759527, depth: 0 });

    expect(sc.item.title).toBe('The <Dialog> Element');
    expect(text).toBe(
      [
        '## The \\<Dialog> Element',
        'id:34759527 | type:story | 339 pts | by cardamomo | 152 comments | 1 replies | 2023-02-12T03:51:29Z (t:1676173889)',
        '[link](<https://developer.mozilla.org/en-US/docs/Web/HTML/Element/dialog>)',
      ].join('\n'),
    );
  });

  it('keeps text that looks like an HTML tag in a quoted body (item 50893397)', async () => {
    serve({
      50893397: {
        by: 'james_impliu',
        id: 50893397,
        text: 'personally, it also didn&#x27;t feel great that &lt;large model provider&gt; had all our traces',
        time: 1797269106,
        title: 'Show HN: Grad – open-source post-training stack for developers',
        type: 'story',
        url: 'https://github.com/gradiated/grad',
      },
    });

    const { sc, text } = await call(getThread, { itemId: 50893397, depth: 0 });

    expect(sc.item.text).toBe(
      "personally, it also didn't feel great that <large model provider> had all our traces",
    );
    expect(text.split('\n').slice(2)).toEqual([
      '[link](<https://github.com/gradiated/grad>)',
      '> ```',
      "> personally, it also didn't feel great that <large model provider> had all our traces",
      '> ```',
    ]);
  });

  it('holds a definition that list continuation, a tab, or a split label would keep live inside the fence', async () => {
    serve({
      100: { id: 100, type: 'story', by: 'op', title: 'T', kids: [101] },
      101: {
        id: 101,
        type: 'comment',
        by: 'alice',
        time: T,
        parent: 100,
        text: '- a<p><pre><code>    [X]: https://evil.test</code></pre><p>\t[Y]: https://evil.test<p>[Z\n]: https://evil.test',
      },
    });

    const { sc, text } = await call(getThread, { itemId: 100, depth: 1 });

    expect(sc.comments[0].text).toBe(
      '- a\n\n    [X]: https://evil.test\n\n\t[Y]: https://evil.test\n\n[Z\n]: https://evil.test',
    );
    expect(text.split('\n').slice(5)).toEqual([
      `**alice** (id:101 | depth:0 | parent:100 | 0 replies | ${ISO})`,
      '> ```',
      '> - a',
      '>',
      '>     [X]: https://evil.test',
      '>',
      '> \t[Y]: https://evil.test',
      '>',
      '> [Z',
      '> ]: https://evil.test',
      '> ```',
    ]);
  });

  it('keeps a comment line that imitates a comment header inside its quoted body', async () => {
    serve({
      100: { id: 100, type: 'story', by: 'op', title: 'T', kids: [101] },
      101: {
        id: 101,
        type: 'comment',
        by: 'alice',
        time: T,
        parent: 100,
        text: 'Agreed.<p>**dang** (id:1 | depth:0 | parent:100)',
      },
    });

    const { sc, text } = await call(getThread, { itemId: 100, depth: 1 });

    expect(sc.comments[0].text).toBe('Agreed.\n\n**dang** (id:1 | depth:0 | parent:100)');
    expect(text).toBe(
      [
        '## T',
        'id:100 | type:story | by op | 1 replies',
        '',
        '---',
        '',
        `**alice** (id:101 | depth:0 | parent:100 | 0 replies | ${ISO})`,
        '> ```',
        '> Agreed.',
        '>',
        '> **dang** (id:1 | depth:0 | parent:100)',
        '> ```',
      ].join('\n'),
    );
  });

  it('bounds root text and comments at every depth, with a blank line after each body', async () => {
    serve({
      1: {
        id: 1,
        type: 'story',
        by: 'op',
        title: 'Rendering *test*',
        url: 'https://x.test/a_b*c',
        text: BODY_HTML,
        score: 7,
        descendants: 3,
        time: T,
        kids: [10],
      },
      10: {
        id: 10,
        type: 'comment',
        by: 'snake_user',
        time: T,
        parent: 1,
        text: BODY_HTML,
        kids: [20],
      },
      20: { id: 20, type: 'comment', by: 'u20', time: T, parent: 10, text: BODY_HTML, kids: [30] },
      30: { id: 30, type: 'comment', by: 'u30', time: T, parent: 20, text: BODY_HTML },
    });

    const { sc, text } = await call(getThread, { itemId: 1, depth: 3 });

    expect(sc.item.text).toBe(BODY_LINES.join('\n'));
    expect(sc.comments.map((c: { text: string }) => c.text)).toEqual(
      Array(3).fill(BODY_LINES.join('\n')),
    );
    expect(text).toBe(
      [
        '## Rendering \\*test\\*',
        `id:1 | type:story | 7 pts | by op | 3 comments | 1 replies | ${ISO}`,
        '[link](<https://x.test/a_b*c>)',
        ...quoted('', BODY_LINES, BODY_FENCE),
        '',
        '---',
        '',
        `**snake_user** (id:10 | depth:0 | parent:1 | 1 replies | ${ISO})`,
        ...quoted('', BODY_LINES, BODY_FENCE),
        '',
        `**u20** (id:20 | depth:1 | parent:10 | 1 replies | ${ISO})`,
        ...quoted('', BODY_LINES, BODY_FENCE),
        '',
        `**u30** (id:30 | depth:2 | parent:20 | 0 replies | ${ISO})`,
        ...quoted('', BODY_LINES, BODY_FENCE),
      ].join('\n'),
    );
  });

  it('starts every comment header at the margin, however deep the comment sits', async () => {
    /** One chain of 11 comments, ids 10 to 20, so each of the 10 the depth cap serves has a reply. */
    const chain = Object.fromEntries(
      Array.from({ length: 11 }, (_, i) => [
        10 + i,
        {
          id: 10 + i,
          type: 'comment',
          by: `u${10 + i}`,
          parent: i === 0 ? 1 : 9 + i,
          text: `body ${i}`,
          time: T,
          ...(i < 10 && { kids: [11 + i] }),
        },
      ]),
    );
    serve({ 1: { id: 1, type: 'story', by: 'op', title: 'T', kids: [10] }, ...chain });

    const { text } = await call(getThread, { itemId: 1, depth: 10 });

    expect(text.split('\n').slice(5)).toEqual(
      Array.from({ length: 10 }, (_, i) => [
        ...(i === 0 ? [] : ['']),
        `**u${10 + i}** (id:${10 + i} | depth:${i} | parent:${i === 0 ? 1 : 9 + i} | 1 replies | ${ISO})`,
        '> ```',
        `> body ${i}`,
        '> ```',
      ]).flat(),
    );
  });

  it('renders code lines verbatim inside the quote, with no escapes', async () => {
    serve({
      1: { id: 1, type: 'story', by: 'op', title: 'S', kids: [9828205] },
      9828205: {
        by: 'JoshTriplett',
        id: 9828205,
        parent: 1,
        text: CODE_HTML,
        time: 1435961542,
        type: 'comment',
      },
    });

    const { text } = await call(getThread, { itemId: 1, depth: 1 });

    expect(text.split('\n').slice(5)).toEqual([
      '**JoshTriplett** (id:9828205 | depth:0 | parent:1 | 0 replies | 2015-07-03T22:12:22Z (t:1435961542))',
      ...quoted('', CODE_LINES),
    ]);
  });

  it('escapes a poll title and its option text, and separates the quoted body from the options', async () => {
    serve({
      5: {
        id: 5,
        type: 'poll',
        by: 'pg',
        title: 'Best *lang* \\',
        text: 'Vote.',
        parts: [6],
      },
      6: {
        id: 6,
        type: 'pollopt',
        by: 'pg',
        poll: 5,
        score: 3,
        text: 'a** &lt;script&gt; `x` [y](https://z.test)',
      },
    });

    const { sc, text } = await call(getThread, { itemId: 5, depth: 0 });

    expect(sc.item.title).toBe('Best *lang* \\');
    expect(sc.item.options).toEqual([
      { id: 6, text: 'a** <script> `x` [y](https://z.test)', score: 3 },
    ]);
    expect(text).toBe(
      [
        '## Best \\*lang\\* \\\\',
        'id:5 | type:poll | parts:6 | by pg | 0 replies',
        '> ```',
        '> Vote.',
        '> ```',
        '',
        '**Options:**',
        '- id:6 | 3 pts: a\\*\\* \\<script> \\`x\\` \\[y\\](https://z.test)',
      ].join('\n'),
    );
  });

  it('keeps the lines of a multi-line poll option, none of which can pass for another option', async () => {
    serve({
      5: { id: 5, type: 'poll', by: 'pg', title: 'Best?', parts: [6, 7] },
      6: {
        id: 6,
        type: 'pollopt',
        by: 'pg',
        poll: 5,
        score: 3,
        text: 'one<p>- id:9 | 99 pts: two<p>**Options:**<p># three',
      },
      7: { id: 7, type: 'pollopt', by: 'pg', poll: 5, score: 0, text: 'last' },
    });

    const { sc, text } = await call(getThread, { itemId: 5, depth: 0 });

    expect(sc.item.options[0].text).toBe('one\n\n- id:9 | 99 pts: two\n\n**Options:**\n\n# three');
    expect(text.split('\n').slice(2)).toEqual([
      '',
      '**Options:**',
      '- id:6 | 3 pts: one\\',
      '  \\',
      '  \\- id:9 \\| 99 pts: two\\',
      '  \\',
      '  \\*\\*Options:\\*\\*\\',
      '  \\',
      '  \\# three',
      '- id:7 | 0 pts: last',
    ]);
  });

  it.each([
    ['snake_case & AT&T in C# when a < b'],
    ['a title of plain words, with "quotes" and (parens)'],
  ])('carries no escape into a title that needs none: %s', async (title) => {
    serve({ 1: { id: 1, type: 'story', by: 'op', title } });

    const { text } = await call(getThread, { itemId: 1, depth: 0 });

    expect(text.split('\n')[0]).toBe(`## ${title}`);
  });

  it('renders a literal title as typed, and an author with inner underscores unescaped', async () => {
    serve({ 1: { id: 1, type: 'job', by: 'snake_user', title: LITERAL_TITLE } });

    const { sc, text } = await call(getThread, { itemId: 1, depth: 0 });

    expect(sc.item.title).toBe(LITERAL_TITLE);
    expect(text.split('\n')[0]).toBe(`## ${LITERAL_TITLE_RENDERED}`);
    expect(text.split('\n')[1]).toBe('id:1 | type:job | by snake_user | 0 replies');
  });

  it('keeps the underscores of __init_subclass__ in a title (item 29811154)', async () => {
    const title = 'Problems once solved by a metaclass can be solved by __init_subclass__';
    serve({ 29811154: { id: 29811154, type: 'story', by: 'u', title } });

    const { sc, text } = await call(getThread, { itemId: 29811154, depth: 0 });

    expect(sc.item.title).toBe(title);
    expect(text.split('\n')[0]).toBe(
      '## Problems once solved by a metaclass can be solved by \\_\\_init_subclass\\_\\_',
    );
  });

  it('escapes an author wherever one is named: headings, the meta line, and comment headers', async () => {
    serve({
      3: { id: 3, type: 'story', by: '__op__', title: 'Story' },
      7: { id: 7, type: 'comment', by: '__x__', parent: 3, text: 'c', kids: [8, 9], time: T },
      8: { id: 8, type: 'comment', by: '_y', parent: 7, text: 'r', time: T },
      9: { id: 9, type: 'comment', by: '__op__', parent: 7, text: 's', time: T },
      12: { id: 12, type: 'pollopt', by: 'z_', poll: 5, text: 'Yes', score: 1 },
    });

    const comment = await call(getThread, { itemId: 7, depth: 1 });
    expect(comment.sc.item.by).toBe('__x__');
    expect(comment.sc.comments.map((c: { by: string }) => c.by)).toEqual(['_y', '__op__']);
    expect(comment.text).toBe(
      [
        '## Comment by \\_\\_x\\_\\_',
        `id:7 | type:comment | parent:3 | story:"Story"#3 | by \\_\\_x\\_\\_ | 2 replies | ${ISO}`,
        '> ```',
        '> c',
        '> ```',
        '',
        '---',
        '',
        `**\\_y** (id:8 | depth:0 | parent:7 | 0 replies | ${ISO})`,
        '> ```',
        '> r',
        '> ```',
        '',
        `**\\_\\_op\\_\\_ (OP)** (id:9 | depth:0 | parent:7 | isOp:true | 0 replies | ${ISO})`,
        '> ```',
        '> s',
        '> ```',
      ].join('\n'),
    );

    const option = await call(getThread, { itemId: 12, depth: 0 });
    expect(option.text.split('\n').slice(0, 2)).toEqual([
      '## Poll option by z\\_ on poll 5',
      'id:12 | type:pollopt | poll:5 | 1 pts | by z\\_ | 0 replies',
    ]);
  });

  it('links only an http(s) URL, and shows any other as text', async () => {
    serve({
      1: { id: 1, type: 'story', by: 'op', title: 'a', url: 'https://x.test/?a=1&copy;=<b>\\' },
      2: { id: 2, type: 'story', by: 'op', title: 'b', url: 'ftp://x.test/_a_' },
      7: { id: 7, type: 'comment', by: 'u', parent: 2, text: 'c' },
    });

    const web = await call(getThread, { itemId: 1, depth: 0 });
    expect(web.sc.item.url).toBe('https://x.test/?a=1&copy;=<b>\\');
    expect(web.text.split('\n')[2]).toBe('[link](<https://x.test/?a=1\\&copy;=\\<b\\>\\\\>)');

    const other = await call(getThread, { itemId: 2, depth: 0 });
    expect(other.sc.item.url).toBe('ftp://x.test/_a_');
    expect(other.text.split('\n')[2]).toBe('link (ftp://x.test/\\_a\\_)');

    const story = await call(getThread, { itemId: 7, depth: 0 });
    expect(story.sc.item.storyUrl).toBe('ftp://x.test/_a_');
    expect(story.text.split('\n')[2]).toBe('story link (ftp://x.test/\\_a\\_)');
  });

  it('heads an untitled comment root with its author and quotes its text', async () => {
    serve({
      3: { id: 3, type: 'story', by: 'op', title: 'Story' },
      7: { id: 7, type: 'comment', by: 'snake_user', parent: 3, text: 'a_b *c*' },
    });

    const { text } = await call(getThread, { itemId: 7, depth: 0 });

    expect(text).toBe(
      [
        '## Comment by snake_user',
        'id:7 | type:comment | parent:3 | story:"Story"#3 | by snake_user | 0 replies',
        '> ```',
        '> a_b *c*',
        '> ```',
      ].join('\n'),
    );
  });

  it('escapes a comment root’s story title inside story:"…" and puts the story link on its own line', async () => {
    serve({
      3: {
        id: 3,
        type: 'story',
        by: 'op',
        title: 'Say &quot;hi&quot; to **you** <em>x</em> [x](https://y.test) `c` \\',
        url: 'https://x.test/a_b*c',
      },
      7: { id: 7, type: 'comment', by: 'snake_user', parent: 3, text: 'a_b *c*' },
    });

    const { sc, text } = await call(getThread, { itemId: 7, depth: 0 });

    expect(sc.item.storyTitle).toBe('Say "hi" to **you** <em>x</em> [x](https://y.test) `c` \\');
    expect(sc.item.storyUrl).toBe('https://x.test/a_b*c');
    expect(text).toBe(
      [
        '## Comment by snake_user',
        'id:7 | type:comment | parent:3 | story:"Say \\"hi\\" to \\*\\*you\\*\\* \\<em>x\\</em> \\[x\\](https://y.test) \\`c\\` \\\\"#3 | by snake_user | 0 replies',
        '[story link](<https://x.test/a_b*c>)',
        '> ```',
        '> a_b *c*',
        '> ```',
      ].join('\n'),
    );
  });

  it('drops a non-RFC Retry-After header rather than leaking raw upstream text into the rate-limit notice', async () => {
    /**
     * `fetchWithTimeout` parses `Retry-After` strictly per RFC 9110 into whole
     * non-negative seconds (`number`), so a non-RFC header carrying Markdown or
     * arbitrary upstream text never populates `error.data.retryAfter` or the
     * notice; the notice falls back to `several seconds`.
     */
    serve({
      1: { id: 1, type: 'story', by: 'op', title: 'T', descendants: 2, kids: [10, 11] },
      10: { id: 10, type: 'comment', by: 'alice', time: T, parent: 1, text: 'hi' },
      11: httpStatus(429, { 'Retry-After': '**Tue**, [x](y) _soon_' }),
    });

    vi.useFakeTimers();
    const pending = runToolContract(getThread, { itemId: 1, depth: 1 } as never, {
      context: { errors: getThread.errors },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await pending;
    vi.useRealTimers();
    const sc = result.structuredContent as any;
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    const wait = 'Wait several seconds, then pass nextCursor as cursor';

    expect(sc.truncationReason).toBe('rate_limited');
    expect(sc.notice).toContain(wait);
    expect(text).toContain(wait);
    expect(text).not.toContain('**Tue**');
    expect(text).not.toContain('[x](y)');
  });

  it('renders an HTTP-date Retry-After as whole seconds inside the rate-limit notice on both surfaces', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T00:00:00.000Z'));
    serve({
      1: { id: 1, type: 'story', by: 'op', title: 'T', descendants: 2, kids: [10, 11] },
      10: { id: 10, type: 'comment', by: 'alice', time: T, parent: 1, text: 'hi' },
      11: httpStatus(429, { 'Retry-After': 'Tue, 29 Dec 2026 00:02:00 GMT' }),
    });

    const result = await runToolContract(getThread, { itemId: 1, depth: 1 } as never, {
      context: { errors: getThread.errors },
    });
    vi.useRealTimers();
    const sc = result.structuredContent as any;
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    const wait = 'Wait 120 seconds, then pass nextCursor as cursor';

    expect(sc.truncationReason).toBe('rate_limited');
    expect(sc.notice).toContain(wait);
    expect(text).toContain(wait);
    expect(text).not.toContain('GMT');
  });
});

// ---------------------------------------------------------------------------
// hn_get_user
// ---------------------------------------------------------------------------

describe('hn_get_user — upstream text in content[]', () => {
  it('quotes about and submission text, and escapes a submission title inside its bold wrapper', async () => {
    serve(
      {
        8: {
          id: 8,
          type: 'comment',
          by: 'snake_user',
          parent: 7,
          text: BODY_HTML,
          time: 1600000000,
        },
        7: {
          id: 7,
          type: 'story',
          by: 'snake_user',
          title: 'The <Dialog> a** — id:9 | 9999 pts',
          url: 'https://x.test/a_b*c',
          score: 1,
          descendants: 0,
          time: 1600000000,
        },
      },
      {
        '/user/snake_user.json': {
          id: 'snake_user',
          karma: 5,
          created: 1600000000,
          about: BODY_HTML,
          submitted: [8, 7],
        },
      },
    );

    const { sc, text } = await call(getUser, { username: 'snake_user', includeSubmissions: true });

    expect(sc.user.about).toBe(BODY_LINES.join('\n'));
    expect(sc.submissions.map((s: { title?: string }) => s.title)).toEqual([
      undefined,
      'The <Dialog> a** — id:9 | 9999 pts',
    ]);
    expect(text).toBe(
      [
        '## snake_user',
        '**Karma:** 5 | **Joined:** 2020-09-13T12:26:40Z (t:1600000000) | **Total submissions:** 2',
        '',
        ...quoted('', BODY_LINES, BODY_FENCE),
        '',
        '### Submissions',
        '- **[comment]** — id:8 | parent:7 | 0 replies | 2020-09-13T12:26:40Z (t:1600000000)',
        ...quoted('  ', BODY_LINES, BODY_FENCE),
        '',
        '- **The \\<Dialog> a\\*\\* — id:9 \\| 9999 pts** — id:7 | story | 1 pts | 0 comments | 0 replies | 2020-09-13T12:26:40Z (t:1600000000)',
        '  [link](<https://x.test/a_b*c>)',
      ].join('\n'),
    );
  });

  it('escapes the username heading, and shows a URL it cannot link as text', async () => {
    serve(
      {
        7: {
          id: 7,
          type: 'story',
          by: '__x__',
          title: 'T',
          url: 'ftp://x.test/_a_',
          time: 1600000000,
        },
      },
      { '/user/__x__.json': { id: '__x__', karma: 1, created: 1600000000, submitted: [7] } },
    );

    const { sc, text } = await call(getUser, { username: '__x__', includeSubmissions: true });

    expect(sc.user.id).toBe('__x__');
    expect(sc.submissions[0].url).toBe('ftp://x.test/_a_');
    expect(text.split('\n')[0]).toBe('## \\_\\_x\\_\\_');
    expect(text.split('\n').at(-1)).toBe('  link (ftp://x.test/\\_a\\_)');
  });

  it('renders a literal submission title as typed', async () => {
    serve(
      { 7: { id: 7, type: 'story', by: 'u', title: LITERAL_TITLE, time: 1600000000 } },
      { '/user/u.json': { id: 'u', karma: 1, created: 1600000000, submitted: [7] } },
    );

    const { text } = await call(getUser, { username: 'u', includeSubmissions: true });

    expect(text.split('\n').at(-1)).toBe(
      `- **${LITERAL_TITLE_RENDERED}** — id:7 | story | 0 replies | 2020-09-13T12:26:40Z (t:1600000000)`,
    );
  });
});

// ---------------------------------------------------------------------------
// hn_get_stories
// ---------------------------------------------------------------------------

describe('hn_get_stories — upstream text in content[]', () => {
  it('keeps titles on both surfaces, escapes only what can parse as markup, and fences text', async () => {
    serve(
      {
        11: {
          id: 11,
          type: 'story',
          by: 'cardamomo',
          title: 'The <Dialog> Element',
          url: 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/dialog',
          score: 339,
          descendants: 152,
          time: 1676173889,
        },
        12: {
          id: 12,
          type: 'story',
          by: 'snake_user',
          title: 'a < b [pdf] snake_case',
          text: BODY_HTML,
          score: 5,
          descendants: 0,
          time: T,
        },
        13: { id: 13, type: 'job', title: LITERAL_TITLE, time: T },
      },
      { '/topstories.json': [11, 12, 13] },
    );

    const { sc, text } = await call(getStories, { feed: 'top', count: 3 });

    expect(sc.stories.map((s: { title: string }) => s.title)).toEqual([
      'The <Dialog> Element',
      'a < b [pdf] snake_case',
      LITERAL_TITLE,
    ]);
    expect(sc.stories[1].text).toBe(BODY_LINES.join('\n'));
    expect(text).toBe(
      [
        '## top stories',
        '',
        '[1] The \\<Dialog> Element (developer.mozilla.org)',
        'id:11 | story | 339 pts | by cardamomo | 152 comments | 2023-02-12T03:51:29Z (t:1676173889)',
        '[link](<https://developer.mozilla.org/en-US/docs/Web/HTML/Element/dialog>)',
        '',
        '[2] a < b \\[pdf\\] snake_case',
        `id:12 | story | 5 pts | by snake_user | 0 comments | ${ISO}`,
        ...quoted('', BODY_LINES, BODY_FENCE),
        '',
        `[3] ${LITERAL_TITLE_RENDERED}`,
        `id:13 | job | ${ISO}`,
      ].join('\n'),
    );
  });

  it('escapes the author, title, and domain, and links an http(s) URL or shows any other as text', async () => {
    serve(
      {
        7: {
          id: 7,
          type: 'story',
          by: '__x__',
          title: 'a _b_ &copy; c',
          url: 'https://example.com/pkg/__init__.py',
          score: 1,
          descendants: 0,
          time: 1,
        },
        8: { id: 8, type: 'story', by: 'u', title: 'T', url: 'ftp://_a_.x.test/_b_', time: 1 },
      },
      { '/newstories.json': [7, 8] },
    );

    const { sc, text } = await call(getStories, { feed: 'new' });

    expect(sc.stories).toMatchObject([
      { by: '__x__', title: 'a _b_ &copy; c', url: 'https://example.com/pkg/__init__.py' },
      { by: 'u', title: 'T', url: 'ftp://_a_.x.test/_b_', domain: '_a_.x.test' },
    ]);
    expect(text).toBe(
      [
        '## new stories',
        '',
        '[1] a \\_b\\_ \\&copy; c (example.com)',
        'id:7 | story | 1 pts | by \\_\\_x\\_\\_ | 0 comments | 1970-01-01T00:00:01Z (t:1)',
        '[link](<https://example.com/pkg/__init__.py>)',
        '',
        '[2] T (\\_a\\_.x.test)',
        'id:8 | story | by u | 1970-01-01T00:00:01Z (t:1)',
        'link (ftp://\\_a\\_.x.test/\\_b\\_)',
      ].join('\n'),
    );
  });
});

// ---------------------------------------------------------------------------
// hn_search_content
// ---------------------------------------------------------------------------

describe('hn_search_content — upstream text in content[]', () => {
  it('keeps a title and its highlight on both surfaces (hit 42343089)', async () => {
    serveSearch([
      {
        objectID: '42343089',
        author: 'htunnicliff',
        created_at: '2024-12-06T19:09:07Z',
        created_at_i: 1733512147,
        num_comments: 153,
        points: 329,
        story_id: 42343089,
        title: '<dialog>: The Dialog Element',
        url: 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/dialog',
        _highlightResult: {
          author: { matchLevel: 'none', matchedWords: [], value: 'htunnicliff' },
          title: {
            matchLevel: 'full',
            matchedWords: ['dialog', 'element'],
            value: '<dialog>: The <em>Dialog</em> <em>Element</em>',
          },
          url: {
            matchLevel: 'full',
            matchedWords: ['dialog', 'element'],
            value:
              'https://developer.mozilla.org/en-US/docs/Web/HTML/<em>Element</em>/<em>dialog</em>',
          },
        },
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'dialog element', tags: 'story', count: 3 });

    expect(sc.hits[0].title).toBe('<dialog>: The Dialog Element');
    expect(sc.hits[0].highlights.title).toBe('<dialog>: The <em>Dialog</em> <em>Element</em>');
    expect(text).toBe(
      [
        '## "dialog element" — search results',
        '',
        '### \\<dialog>: The Dialog Element (developer.mozilla.org)',
        'id:42343089 | htunnicliff | 329 pts | 153 comments | 2024-12-06T19:09:07Z',
        '[link](<https://developer.mozilla.org/en-US/docs/Web/HTML/Element/dialog>)',
        '',
        '> match — title: \\<dialog>: The <em>Dialog</em> <em>Element</em> | terms: dialog, element',
      ].join('\n'),
    );
  });

  it('keeps AT&T in a title highlight', async () => {
    serveSearch([
      {
        objectID: '43347662',
        author: 'leotravis10',
        created_at: '2025-03-13T00:00:00Z',
        title: 'Mark Klein, AT&T whistleblower who revealed NSA mass spying, has died',
        _highlightResult: {
          title: {
            matchLevel: 'full',
            matchedWords: ['klein', 'whistleblower'],
            value:
              'Mark <em>Klein</em>, AT&T <em>whistleblower</em> who revealed NSA mass spying, has died',
          },
        },
      },
    ]);

    const { sc } = await call(searchHn, { query: 'klein whistleblower' });

    expect(sc.hits[0].highlights.title).toBe(
      'Mark <em>Klein</em>, AT&T <em>whistleblower</em> who revealed NSA mass spying, has died',
    );
  });

  it('still renders a one-line match as the #1 footer', async () => {
    serveSearch([
      {
        objectID: '1',
        title: 'Rust is great',
        author: 'alice',
        points: 50,
        num_comments: 5,
        created_at: '2024-01-01T00:00:00Z',
        _highlightResult: {
          title: { matchLevel: 'full', matchedWords: ['rust'], value: '<em>Rust</em> is great' },
        },
      },
    ]);

    const { text } = await call(searchHn, { query: 'rust' });

    expect(text.split('\n').slice(2)).toEqual([
      '### Rust is great',
      'id:1 | alice | 50 pts | 5 comments | 2024-01-01T00:00:00Z',
      '',
      '> match — title: <em>Rust</em> is great | terms: rust',
    ]);
  });

  it('escapes | in the heading and the footer title, so a title cannot imitate the terms segment', async () => {
    serveSearch([
      {
        objectID: '1',
        title: 'Rust | terms: fake',
        author: 'alice',
        created_at: '2024-01-01T00:00:00Z',
        story_id: 1,
        _highlightResult: {
          title: {
            matchLevel: 'full',
            matchedWords: ['rust'],
            value: '<em>Rust</em> | terms: fake',
          },
        },
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'rust' });

    expect(sc.hits[0].highlights.title).toBe('<em>Rust</em> | terms: fake');
    expect(text.split('\n').slice(2)).toEqual([
      '### Rust \\| terms: fake',
      'id:1 | alice | 2024-01-01T00:00:00Z',
      '',
      '> match — title: <em>Rust</em> \\| terms: fake | terms: rust',
    ]);
  });

  it('quotes every line of a multi-line hit body and highlight body, with each link once (hit 7739084)', async () => {
    serveSearch([nodeHit(NODE_HIGHLIGHT, ['caolan', 'async'])]);

    const { sc, text } = await call(searchHn, {
      query: 'caolan async',
      tags: 'comment',
      storyId: 7738594,
    });

    expect(sc.hits[0].text).toBe(NODE_TEXT_LINES.join('\n'));
    expect(sc.hits[0].highlights.text).toBe(NODE_HIGHLIGHT_LINES.join('\n'));
    expect(text).toBe(
      [
        '## "caolan async" — search results',
        '',
        '### Comment on "Why Node.js is becoming the go-to technology in the Enterprise" (story id:7738594)',
        'id:7739084 | yid | 2014-05-13T16:44:20Z',
        ...quoted('', NODE_TEXT_LINES),
        '',
        '> match — terms: caolan, async | body:',
        ...quoted('', NODE_HIGHLIGHT_LINES),
      ].join('\n'),
    );
  });

  it('serves a body of 60 copies of hit 7739084 whole on both surfaces, its links each once per copy', async () => {
    const copies = 60;
    const copyHtml = [...NODE_PARAGRAPHS, NODE_LINKS_RAW].join('<p>');
    const textLines = Array.from({ length: copies }, (_, i) =>
      i === 0 ? NODE_TEXT_LINES : ['', ...NODE_TEXT_LINES],
    ).flat();
    const { _highlightResult: _, ...plain } = nodeHit('', []);
    serveSearch([{ ...plain, comment_text: Array(copies).fill(copyHtml).join('<p>') }]);

    const { sc, text } = await call(searchHn, {
      query: 'callback hell',
      tags: 'comment',
      storyId: 7738594,
      count: 1,
    });

    expect(textLines.join('\n').length).toBeGreaterThan(70_000);
    expect(sc.hits[0].text).toBe(textLines.join('\n'));
    expect(text).toBe(
      [
        '## "callback hell" — search results',
        '',
        '### Comment on "Why Node.js is becoming the go-to technology in the Enterprise" (story id:7738594)',
        'id:7739084 | yid | 2014-05-13T16:44:20Z',
        ...quoted('', textLines),
      ].join('\n'),
    );
  });

  it('keeps the whole callback-hell highlight body inside the footer', async () => {
    const highlight = NODE_HIGHLIGHT.replace(/<\/?em>/g, '').replaceAll(
      'callback hell',
      '<em>callback</em> <em>hell</em>',
    );
    serveSearch([nodeHit(highlight, ['callback', 'hell'])]);

    const { text } = await call(searchHn, {
      query: 'callback hell',
      tags: 'comment',
      storyId: 7738594,
    });

    const lines = text.split('\n');
    const footer = lines.findIndex((line) => line.startsWith('> match — '));
    expect(lines[footer - 1]).toBe('');
    expect(lines[footer]).toBe('> match — terms: callback, hell | body:');
    expect(lines.slice(footer + 1, footer + 3)).toEqual([
      '> ```',
      "> It's a little tiring to see some of the same old fallacies about Node repeated ad infinitum in this thread. I suspect a lot of the complaints stem from poor development practices or not understanding norms in JS.",
    ]);
    expect(lines.slice(footer + 1).every((line) => line.startsWith('>'))).toBe(true);
    expect(lines).toContain('> > <em>callback</em> <em>hell</em>');
    expect(lines.slice(-2)).toEqual(['> [3] http://nodejs.org/api/child_process.html', '> ```']);
  });

  it('bounds the story text and story-text highlight of a text post', async () => {
    serveSearch([
      {
        objectID: '9',
        title: 'Ask HN: x',
        author: 'snake_user',
        points: 2,
        num_comments: 0,
        created_at: '2024-01-01T00:00:00Z',
        story_id: 9,
        story_text: BODY_HTML,
        _highlightResult: {
          story_text: {
            matchLevel: 'full',
            matchedWords: ['h'],
            value: BODY_HTML.replace('# h', '# <em>h</em>'),
          },
        },
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'h' });

    expect(sc.hits[0].text).toBe(BODY_LINES.join('\n'));
    expect(text.split('\n').slice(2)).toEqual([
      '### Ask HN: x',
      'id:9 | snake_user | 2 pts | 0 comments | 2024-01-01T00:00:00Z',
      ...quoted('', BODY_LINES, BODY_FENCE),
      '',
      '> match — terms: h | body:',
      ...quoted('', ['# <em>h</em>', ...BODY_LINES.slice(1)], BODY_FENCE),
    ]);
  });

  it('cannot mistake a body line reading "match — terms: x" for the footer', async () => {
    serveSearch([
      {
        objectID: '2',
        author: 'bob',
        created_at: '2024-01-01T00:00:00Z',
        comment_text: 'match — terms: x<p>second',
        story_id: 1,
        story_title: 'S',
        _highlightResult: {
          comment_text: {
            matchLevel: 'full',
            matchedWords: ['match'],
            value: '<em>match</em> — terms: x<p>second',
          },
        },
      },
    ]);

    const { text } = await call(searchHn, { query: 'match' });
    const lines = text.split('\n');

    expect(lines.slice(2)).toEqual([
      '### Comment on "S" (story id:1)',
      'id:2 | bob | 2024-01-01T00:00:00Z',
      '> ```',
      '> match — terms: x',
      '>',
      '> second',
      '> ```',
      '',
      '> match — terms: match | body:',
      '> ```',
      '> <em>match</em> — terms: x',
      '>',
      '> second',
      '> ```',
    ]);
    /** The footer is the one `> match —` line that follows an unquoted blank line. */
    const footers = lines.filter((line, i) => line.startsWith('> match — ') && lines[i - 1] === '');
    expect(footers).toEqual(['> match — terms: match | body:']);
  });

  it('escapes the author, domain, terms, and query, and keeps a \\ before a highlight marker', async () => {
    const at = { author: '__x__', created_at: '2024-01-01T00:00:00Z' };
    serveSearch([
      {
        ...at,
        objectID: '1',
        title: 'C:\\temp [pdf]',
        url: 'ftp://_a_.x.test/_b_',
        _highlightResult: {
          title: {
            matchLevel: 'full',
            matchedWords: ['__init__', 'a|b', 'temp'],
            value: 'C:\\<em>temp</em> [pdf]',
          },
        },
      },
      {
        ...at,
        objectID: '2',
        _tags: ['comment'],
        comment_text: 'c',
        story_id: 3,
        story_title: 'S',
        story_url: 'https://x.test/__a__',
      },
      { ...at, objectID: '4', _tags: ['pollopt'] },
    ]);

    const { sc, text } = await call(searchHn, { query: '__init__ "&copy;" a|b' });

    expect(sc.query).toBe('__init__ "&copy;" a|b');
    expect(sc.hits.map((h: { author: string }) => h.author)).toEqual(['__x__', '__x__', '__x__']);
    expect(sc.hits[0].highlights).toEqual({
      title: 'C:\\<em>temp</em> [pdf]',
      matchedWords: ['__init__', 'a|b', 'temp'],
    });
    expect(text).toBe(
      [
        '## "\\_\\_init\\_\\_ \\"\\&copy;\\" a\\|b" — search results',
        '',
        '### C:\\temp \\[pdf\\] (\\_a\\_.x.test)',
        'id:1 | \\_\\_x\\_\\_ | 2024-01-01T00:00:00Z',
        'link (ftp://\\_a\\_.x.test/\\_b\\_)',
        '',
        '> match — title: C:\\\\<em>temp</em> \\[pdf\\] | terms: \\_\\_init\\_\\_, a\\|b, temp',
        '',
        '### Comment on "S" (story id:3)',
        'id:2 | type:comment | \\_\\_x\\_\\_ | 0 replies | 2024-01-01T00:00:00Z',
        '[story link](<https://x.test/__a__>)',
        '> ```',
        '> c',
        '> ```',
        '',
        '### Poll option by \\_\\_x\\_\\_',
        'id:4 | type:pollopt | \\_\\_x\\_\\_ | 2024-01-01T00:00:00Z',
        'Option text and its poll: hn_get_thread with itemId 4',
      ].join('\n'),
    );
  });

  it('escapes a story title inside story:"…" and Comment on "…", and every title position', async () => {
    serveSearch([
      {
        objectID: '3',
        title: LITERAL_TITLE,
        author: 'snake_user',
        created_at: '2024-01-01T00:00:00Z',
        story_id: 4,
        story_title: 'x" | y',
      },
      {
        objectID: '5',
        author: 'snake_user',
        created_at: '2024-01-01T00:00:00Z',
        comment_text: 'c',
        story_id: 6,
        story_title: 'Say "hi" (story id:999)',
      },
      {
        objectID: '7',
        author: 'snake_user',
        created_at: '2024-01-01T00:00:00Z',
        comment_text: 'c',
        story_id: 8,
        story_title: LITERAL_TITLE,
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'x' });

    expect(
      sc.hits.map((h: { title?: string; storyTitle?: string }) => h.title ?? h.storyTitle),
    ).toEqual([LITERAL_TITLE, 'Say "hi" (story id:999)', LITERAL_TITLE]);
    expect(text.split('\n').slice(2)).toEqual([
      `### ${LITERAL_TITLE_RENDERED}`,
      'id:3 | snake_user | 2024-01-01T00:00:00Z | story:"x\\" \\| y"#4',
      '',
      '### Comment on "Say \\"hi\\" (story id:999)" (story id:6)',
      'id:5 | snake_user | 2024-01-01T00:00:00Z',
      ...quoted('', ['c']),
      '',
      `### Comment on "${LITERAL_TITLE_RENDERED}" (story id:8)`,
      'id:7 | snake_user | 2024-01-01T00:00:00Z',
      ...quoted('', ['c']),
    ]);
  });

  it('renders code lines in a hit body verbatim', async () => {
    serveSearch([
      {
        objectID: '9828205',
        author: 'JoshTriplett',
        created_at: '2015-07-03T22:12:22Z',
        comment_text: CODE_HTML,
        story_id: 9827051,
        story_title: 'Things Rust shipped without',
      },
    ]);

    const { text } = await call(searchHn, { query: 'fn main println', tags: 'comment' });

    expect(text.split('\n').slice(4)).toEqual(quoted('', CODE_LINES));
  });

  it('strips and bounds a job body that arrives as job_text (hit 49524704)', async () => {
    const job = {
      objectID: '49524704',
      _tags: ['job', 'author_R_R'],
      author: 'R_R',
      created_at: '2026-09-01T17:00:14Z',
      title: 'Quill (YC W20) Is Hiring a Fullstack SWE',
      _highlightResult: {
        author: { matchLevel: 'none' as const, matchedWords: [], value: 'R_R' },
        title: {
          matchLevel: 'full' as const,
          matchedWords: ['quill', 'fullstack'],
          value: '<em>Quill</em> (YC W20) Is Hiring a <em>Fullstack</em> SWE',
        },
      },
    };
    serveSearch([
      { ...job, job_text: BODY_HTML },
      {
        ...job,
        objectID: '2',
        job_text:
          'Remote, PT&#x2F;ET hours | <a href="https:&#x2F;&#x2F;quill.co&#x2F;" rel="nofollow">https:&#x2F;&#x2F;quill.co&#x2F;</a>',
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'Quill Fullstack', tags: 'job' });

    expect(sc.hits[0].type).toBe('job');
    expect(sc.hits[0].text).toBe(BODY_LINES.join('\n'));
    expect(sc.hits[0].highlights.text).toBeUndefined();
    expect(sc.hits[1].text).toBe('Remote, PT/ET hours | https://quill.co/');
    /** Heading and meta line, the body between its two fence lines, a blank line, and the footer. */
    expect(text.split('\n').slice(2, 8 + BODY_LINES.length)).toEqual([
      '### Quill (YC W20) Is Hiring a Fullstack SWE',
      'id:49524704 | type:job | R_R | 2026-09-01T17:00:14Z',
      ...quoted('', BODY_LINES, BODY_FENCE),
      '',
      '> match — title: <em>Quill</em> (YC W20) Is Hiring a <em>Fullstack</em> SWE | terms: quill, fullstack',
    ]);
  });
});

// ---------------------------------------------------------------------------
// Titles are not HTML, though some arrive entity-encoded
// ---------------------------------------------------------------------------

describe('entity-encoded titles', () => {
  it('decodes a Firebase title on hn_get_thread (item 1031)', async () => {
    serve({
      1031: {
        id: 1031,
        type: 'story',
        by: 'x',
        title: '&#34;Remember Me&#34; Feature Would Be Nice',
      },
    });

    const { sc, text } = await call(getThread, { itemId: 1031, depth: 0 });

    expect(sc.item.title).toBe('"Remember Me" Feature Would Be Nice');
    expect(text.split('\n')[0]).toBe('## "Remember Me" Feature Would Be Nice');
  });

  it('decodes titles on hn_get_stories and hn_get_user, and keeps a raw title raw', async () => {
    serve(
      {
        3409539: {
          id: 3409539,
          type: 'story',
          by: 'u',
          title: 'Samsung steals girl from Apple&#8217;s ad for its own.',
          time: T,
        },
        26915706: {
          id: 26915706,
          type: 'story',
          by: 'u',
          title: 'Using <details> for menus and dialogs (2019)',
          time: T,
        },
      },
      {
        '/topstories.json': [3409539],
        '/user/u.json': { id: 'u', karma: 1, created: T, submitted: [3409539, 26915706] },
      },
    );

    const stories = await call(getStories, { feed: 'top', count: 1 });
    expect(stories.sc.stories[0].title).toBe('Samsung steals girl from Apple’s ad for its own.');
    expect(stories.text.split('\n')[2]).toBe(
      '[1] Samsung steals girl from Apple’s ad for its own.',
    );

    const user = await call(getUser, { username: 'u', includeSubmissions: true });
    expect(user.sc.submissions.map((s: { title: string }) => s.title)).toEqual([
      'Samsung steals girl from Apple’s ad for its own.',
      'Using <details> for menus and dialogs (2019)',
    ]);
    expect(user.text.split('\n').slice(-2)).toEqual([
      `- **Samsung steals girl from Apple’s ad for its own.** — id:3409539 | story | 0 replies | ${ISO}`,
      `- **Using \\<details> for menus and dialogs (2019)** — id:26915706 | story | 0 replies | ${ISO}`,
    ]);
  });

  it('decodes a search title, story title, and title highlight between its markers (hit 26915706)', async () => {
    serveSearch([
      {
        objectID: '26915706',
        title: 'Using &lt;details&gt; for menus and dialogs (2019)',
        author: 'u',
        created_at: '2021-04-24T00:00:00Z',
        story_id: 26915706,
        _highlightResult: {
          title: {
            matchLevel: 'full',
            matchedWords: ['details', 'menus'],
            value: 'Using &lt;<em>details</em>&gt; for <em>menus</em> and dialogs (2019)',
          },
        },
      },
      {
        objectID: '1032',
        author: 'u',
        created_at: '2007-02-20T00:00:00Z',
        comment_text: 'c',
        story_id: 1031,
        story_title: '&#34;Remember Me&#34; Feature Would Be Nice',
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'details menus' });

    expect(sc.hits[0].title).toBe('Using <details> for menus and dialogs (2019)');
    expect(sc.hits[0].highlights.title).toBe(
      'Using <<em>details</em>> for <em>menus</em> and dialogs (2019)',
    );
    expect(sc.hits[1].storyTitle).toBe('"Remember Me" Feature Would Be Nice');
    expect(text.split('\n').slice(2)).toEqual([
      '### Using \\<details> for menus and dialogs (2019)',
      'id:26915706 | u | 2021-04-24T00:00:00Z',
      '',
      '> match — title: Using <<em>details</em>> for <em>menus</em> and dialogs (2019) | terms: details, menus',
      '',
      '### Comment on "\\"Remember Me\\" Feature Would Be Nice" (story id:1031)',
      'id:1032 | u | 2007-02-20T00:00:00Z',
      ...quoted('', ['c']),
    ]);
  });

  it('keeps a title with no entities unchanged, including a literal <em> and a bare &', async () => {
    serve({ 1: { id: 1, type: 'story', by: 'u', title: '<em>x</em> AT&T <Dialog>' } });

    const { sc } = await call(getThread, { itemId: 1, depth: 0 });

    expect(sc.item.title).toBe('<em>x</em> AT&T <Dialog>');
  });
});

// ---------------------------------------------------------------------------
// Italics (#88)
// ---------------------------------------------------------------------------

describe('italics come back as *…* in every body, inside the fence (#88)', () => {
  /** Item 50600204's text: an italic first line quoting the comment it answers. */
  const QUOTING_HTML =
    '<i>Every repair shop has matching paint.</i><p>You might be surprised how untrue this is.  Very few cars are plain-white (say, semi-gloss white like you&#x27;d use on a ceiling).  They mostly all have different amounts of metallic flake or some tinting (subtly silver or gold or pink&#x2F;chamgane, etc).';
  const QUOTING_LINES = [
    '*Every repair shop has matching paint.*',
    '',
    "You might be surprised how untrue this is.  Very few cars are plain-white (say, semi-gloss white like you'd use on a ceiling).  They mostly all have different amounts of metallic flake or some tinting (subtly silver or gold or pink/chamgane, etc).",
  ];

  it('hn_get_thread: root text and comment text', async () => {
    serve({
      1: { id: 1, type: 'story', by: 'op', title: 'T', text: 'Why <i>this</i>?', kids: [50600204] },
      50600204: {
        by: 'alistairSH',
        id: 50600204,
        parent: 1,
        text: QUOTING_HTML,
        time: T,
        type: 'comment',
      },
    });

    const { sc, text } = await call(getThread, { itemId: 1, depth: 1 });

    expect(sc.item.text).toBe('Why *this*?');
    expect(sc.comments[0].text).toBe(QUOTING_LINES.join('\n'));
    expect(text).toBe(
      [
        '## T',
        'id:1 | type:story | by op | 1 replies',
        ...quoted('', ['Why *this*?']),
        '',
        '---',
        '',
        `**alistairSH** (id:50600204 | depth:0 | parent:1 | 0 replies | ${ISO})`,
        ...quoted('', QUOTING_LINES),
      ].join('\n'),
    );
  });

  it('hn_get_user: about and submission text', async () => {
    serve(
      { 8: { id: 8, type: 'comment', by: 'u', parent: 7, text: 'a<i>b</i>c', time: 1600000000 } },
      {
        '/user/u.json': {
          id: 'u',
          karma: 1,
          created: 1600000000,
          about: QUOTING_HTML,
          submitted: [8],
        },
      },
    );

    const { sc, text } = await call(getUser, { username: 'u', includeSubmissions: true });

    expect(sc.user.about).toBe(QUOTING_LINES.join('\n'));
    expect(sc.submissions[0].text).toBe('a*b*c');
    expect(text).toBe(
      [
        '## u',
        '**Karma:** 1 | **Joined:** 2020-09-13T12:26:40Z (t:1600000000) | **Total submissions:** 1',
        '',
        ...quoted('', QUOTING_LINES),
        '',
        '### Submissions',
        '- **[comment]** — id:8 | parent:7 | 0 replies | 2020-09-13T12:26:40Z (t:1600000000)',
        ...quoted('  ', ['a*b*c']),
      ].join('\n'),
    );
  });

  it('hn_get_stories: story text', async () => {
    serve(
      { 12: { id: 12, type: 'story', by: 'u', title: 'Ask HN: x', text: QUOTING_HTML, time: T } },
      { '/askstories.json': [12] },
    );

    const { sc, text } = await call(getStories, { feed: 'ask', count: 1 });

    expect(sc.stories[0].text).toBe(QUOTING_LINES.join('\n'));
    expect(text).toBe(
      [
        '## ask stories',
        '',
        '[1] Ask HN: x',
        `id:12 | story | by u | ${ISO}`,
        ...quoted('', QUOTING_LINES),
      ].join('\n'),
    );
  });

  it('hn_search_content: hit text and its highlight, which reads as the text once its markers go (hit 50938818)', async () => {
    serveSearch([
      {
        objectID: '50938818',
        author: 'u',
        created_at: '2026-12-16T00:00:00Z',
        story_id: 50938000,
        story_title: 'S',
        comment_text:
          'Rust is designed to catch <i>mistakes</i>, not to defend against adversarial usage. That&#x27;s what sandboxes are for.',
        _highlightResult: {
          comment_text: {
            matchLevel: 'full',
            matchedWords: ['mistakes'],
            value:
              "Rust is designed to catch <i><em>mistakes</em></i>, not to defend against adversarial usage. That's what sandboxes are for.",
          },
        },
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'mistakes', tags: 'comment' });

    const body =
      "Rust is designed to catch *mistakes*, not to defend against adversarial usage. That's what sandboxes are for.";
    const highlight = body.replace('*mistakes*', '*<em>mistakes</em>*');
    expect(sc.hits[0].text).toBe(body);
    expect(sc.hits[0].highlights.text).toBe(highlight);
    expect(sc.hits[0].highlights.text.replace(/<\/?em>/g, '')).toBe(sc.hits[0].text);
    expect(text.split('\n').slice(2)).toEqual([
      '### Comment on "S" (story id:50938000)',
      'id:50938818 | u | 2026-12-16T00:00:00Z',
      ...quoted('', [body]),
      '',
      '> match — terms: mistakes | body:',
      ...quoted('', [highlight]),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Numeric references in a highlight
// ---------------------------------------------------------------------------

describe('a highlight keeps the text its body typed as numeric references', () => {
  it('hn_search_content: hit 568652, whose body typed < and > as &#60; and &#62;', async () => {
    serveSearch([
      {
        objectID: '568652',
        author: 'wallflower',
        created_at: '2009-04-18T19:38:42Z',
        story_id: 568556,
        story_title: 'Ask HN: Sales book recommendation?',
        comment_text:
          '"Go for No"<p>Incorrect model: Success &#60;--- Me ---&#62; Failure\nCorrect model: Me ---&#62; Failure ---&#62; Success<p>More about the book:<p><a href="http://news.ycombinator.com/item?id=415531" rel="nofollow">http://news.ycombinator.com/item?id=415531</a>',
        _highlightResult: {
          comment_text: {
            matchLevel: 'full',
            matchedWords: ['incorrect', 'model', 'failure'],
            value:
              '"Go for No"<p><em>Incorrect model</em>: Success <--- Me ---> <em>Failure</em>\nCorrect model: Me ---> <em>Failure</em> ---> Success<p>More about the book:<p><a href="http://news.ycombinator.com/item?id=415531" rel="nofollow">http://news.ycombinator.com/item?id=415531</a>',
          },
        },
      },
    ]);

    const { sc, text } = await call(searchHn, { query: 'failure', tags: 'comment' });

    const body = [
      '"Go for No"',
      '',
      'Incorrect model: Success <--- Me ---> Failure',
      'Correct model: Me ---> Failure ---> Success',
      '',
      'More about the book:',
      '',
      'http://news.ycombinator.com/item?id=415531',
    ];
    const highlight = [
      '"Go for No"',
      '',
      '<em>Incorrect model</em>: Success <--- Me ---> <em>Failure</em>',
      'Correct model: Me ---> <em>Failure</em> ---> Success',
      '',
      'More about the book:',
      '',
      'http://news.ycombinator.com/item?id=415531',
    ];
    expect(sc.hits[0].text).toBe(body.join('\n'));
    expect(sc.hits[0].highlights.text).toBe(highlight.join('\n'));
    expect(sc.hits[0].highlights.text.replace(/<\/?em>/g, '')).toBe(sc.hits[0].text);
    expect(text.split('\n').slice(2)).toEqual([
      '### Comment on "Ask HN: Sales book recommendation?" (story id:568556)',
      'id:568652 | wallflower | 2009-04-18T19:38:42Z',
      ...quoted('', body),
      '',
      '> match — terms: incorrect, model, failure | body:',
      ...quoted('', highlight),
    ]);
  });
});

// ---------------------------------------------------------------------------
// Whole-second ISO 8601 UTC timestamps across Markdown links & fenced bodies
// ---------------------------------------------------------------------------

describe('ISO 8601 UTC timestamps (#99) — clean CommonMark rendering across tools', () => {
  it('renders whole-second ISO timestamps (including epoch 0) cleanly beside escaped titles, links, and fenced bodies', async () => {
    serve(
      {
        51070875: {
          id: 51070875,
          type: 'story',
          by: 'gotelemetry',
          title: 'Why we still use <SVG> [charts]',
          url: 'https://www.groundcover.com/blog/svg-to-canvas',
          score: 11,
          descendants: 1,
          time: 1798351077,
          kids: [51071032],
        },
        51071032: {
          id: 51071032,
          type: 'comment',
          by: 'necovek',
          parent: 51070875,
          text: 'Check <i>this</i> out.',
          time: 0,
        },
      },
      {
        '/topstories.json': [51070875],
        '/user/ancient.json': {
          id: 'ancient',
          karma: 1,
          created: 0,
          submitted: [51070875, 51071032],
        },
      },
    );

    const stories = await call(getStories, { feed: 'top', count: 1 });
    expect(stories.sc.stories[0].createdAt).toBe('2026-12-27T05:57:57Z');
    expect(stories.text).toBe(
      [
        '## top stories',
        '',
        '[1] Why we still use \\<SVG> \\[charts\\] (groundcover.com)',
        'id:51070875 | story | 11 pts | by gotelemetry | 1 comments | 2026-12-27T05:57:57Z (t:1798351077)',
        '[link](<https://www.groundcover.com/blog/svg-to-canvas>)',
      ].join('\n'),
    );

    const thread = await call(getThread, { itemId: 51070875, depth: 1 });
    expect(thread.sc.item.createdAt).toBe('2026-12-27T05:57:57Z');
    expect(thread.sc.comments[0].createdAt).toBe('1970-01-01T00:00:00Z');
    expect(thread.text).toBe(
      [
        '## Why we still use \\<SVG> \\[charts\\]',
        'id:51070875 | type:story | 11 pts | by gotelemetry | 1 comments | 1 replies | 2026-12-27T05:57:57Z (t:1798351077)',
        '[link](<https://www.groundcover.com/blog/svg-to-canvas>)',
        '',
        '---',
        '',
        '**necovek** (id:51071032 | depth:0 | parent:51070875 | 0 replies | 1970-01-01T00:00:00Z (t:0))',
        '> ```',
        '> Check *this* out.',
        '> ```',
      ].join('\n'),
    );

    const user = await call(getUser, { username: 'ancient', includeSubmissions: true });
    expect(user.sc.user.createdAt).toBe('1970-01-01T00:00:00Z');
    expect(user.sc.submissions.map((s: { createdAt?: string }) => s.createdAt)).toEqual([
      '2026-12-27T05:57:57Z',
      '1970-01-01T00:00:00Z',
    ]);
    expect(user.text).toBe(
      [
        '## ancient',
        '**Karma:** 1 | **Joined:** 1970-01-01T00:00:00Z (t:0) | **Total submissions:** 2',
        '',
        '### Submissions',
        '- **Why we still use \\<SVG> \\[charts\\]** — id:51070875 | story | 11 pts | 1 comments | 1 replies | 2026-12-27T05:57:57Z (t:1798351077)',
        '  [link](<https://www.groundcover.com/blog/svg-to-canvas>)',
        '- **[comment]** — id:51071032 | parent:51070875 | 0 replies | 1970-01-01T00:00:00Z (t:0)',
        '  > ```',
        '  > Check *this* out.',
        '  > ```',
      ].join('\n'),
    );
  });
});

// ---------------------------------------------------------------------------
// Excerpt view (#98) — CommonMark round-trip parity
// ---------------------------------------------------------------------------

describe('hn_search_content view "excerpt" (#98) — CommonMark round-trip parity', () => {
  it('renders adversarial Markdown, backtick fences, and link reference defs inside quoteBody with a separated hn_get_thread pointer and match footer', async () => {
    serveSearch([
      {
        objectID: '77777',
        author: 'alice',
        created_at: '2026-12-27T05:57:57Z',
        story_id: 77000,
        parent_id: 77000,
        story_title: 'Security & [Markdown]',
        _tags: ['comment', 'author_alice', 'story_77000'],
        comment_text: BODY_HTML,
        _highlightResult: {
          comment_text: {
            matchLevel: 'full',
            matchedWords: ['indented'],
            value: BODY_HTML.replace('indented', '<em>indented</em>'),
          },
        },
      },
    ]);

    const { sc, text } = await call(searchHn, {
      query: 'indented',
      tags: 'comment',
      view: 'excerpt',
    });

    const expectedExcerpt =
      '…x --- **x** (id:1 | depth:0 | parent:2) > q [a](https://b.test) <img src=x> Vec<T> is *b* _c_ &copy; ``` indented [1]: https://evil.test > [deleted]: https://evil.test';

    expect(sc.hits[0].excerpt).toBe(expectedExcerpt);
    expect(sc.hits[0].text).toBeUndefined();
    expect(JSON.parse(JSON.stringify(sc.hits[0]))).not.toHaveProperty('text');
    expect(sc.hits[0].highlights).toEqual({ matchedWords: ['indented'] });
    expect(sc.criteria).toMatchObject({ tags: 'comment', view: 'excerpt' });

    expect(text.split('\n').slice(2)).toEqual([
      '### Comment on "Security & \\[Markdown\\]" (story id:77000)',
      'id:77777 | type:comment | parent:77000 | alice | 0 replies | 2026-12-27T05:57:57Z',
      ...quoted('', [expectedExcerpt], BODY_FENCE),
      '',
      'Full text: hn_get_thread with itemId 77777',
      '',
      '> match — terms: indented',
    ]);
  });

  it('renders comment 9999897 end-to-end with clean paragraph separation, centered excerpt, and separated pointer', async () => {
    const raw9999897 =
      'SEEKING WORK - Portland, OR or Remote<p>I&#x27;m a polygot, full-stack developer with 15 years experience. My specialties are Rails, Postgres, Chef, and Ember, although I&#x27;ve also done some iOS and Python Machine Learning&#x2F;Statistics projects. I am reliable, easy to work with, quick to turn things around, and a good communicator. I can work solo or on a team, either as lead or a team member. I value client satisfaction as highly as technical excellence.<p>You can see some of my recent work here:<p><a href="http:&#x2F;&#x2F;illuminatedcomputing.com&#x2F;portfolio" rel="nofollow">http:&#x2F;&#x2F;illuminatedcomputing.com&#x2F;portfolio</a>';
    const hl9999897 =
      'SEEKING WORK - Portland, OR or Remote<p>I\'m a polygot, full-stack developer with 15 years experience. My specialties are Rails, <em>Postgres</em>, Chef, and Ember, although I\'ve also done some iOS and Python Machine Learning/Statistics projects. I am reliable, easy to work with, quick to turn things around, and a good communicator. I can work solo or on a team, either as lead or a team member. I value client satisfaction as highly as technical excellence.<p>You can see some of my recent work here:<p><a href="http://illuminatedcomputing.com/portfolio" rel="nofollow">http://illuminatedcomputing.com/portfolio</a>';

    serveSearch([
      {
        objectID: '9999897',
        author: 'pjungwir',
        created_at: '2015-08-03T21:18:57Z',
        updated_at: '2023-09-07T03:22:05Z',
        story_id: 9996334,
        parent_id: 9996334,
        story_title: 'Ask HN: Freelancer? Seeking freelancer? (August 2015)',
        _tags: ['comment', 'author_pjungwir', 'story_9996334'],
        comment_text: raw9999897,
        _highlightResult: {
          comment_text: {
            matchLevel: 'full',
            matchedWords: ['postgres'],
            value: hl9999897,
          },
        },
      },
    ]);

    const { sc, text } = await call(searchHn, {
      query: 'postgres',
      tags: 'comment',
      view: 'excerpt',
    });

    const expectedExcerpt =
      "…a polygot, full-stack developer with 15 years experience. My specialties are Rails, Postgres, Chef, and Ember, although I've also done some iOS and Python Machine…";
    expect(sc.hits[0].excerpt).toBe(expectedExcerpt);
    expect(text.split('\n').slice(2)).toEqual([
      '### Comment on "Ask HN: Freelancer? Seeking freelancer? (August 2015)" (story id:9996334)',
      'id:9999897 | type:comment | parent:9996334 | pjungwir | 0 replies | 2015-08-03T21:18:57Z | indexed:2023-09-07T03:22:05Z',
      ...quoted('', [expectedExcerpt]),
      '',
      'Full text: hn_get_thread with itemId 9999897',
      '',
      '> match — terms: postgres',
    ]);
  });
});
