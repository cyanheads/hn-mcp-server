/**
 * @fileoverview Tests for the hn_search_content tool — handler, format, and input validation.
 * @module mcp-server/tools/definitions/search-content.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext as createFrameworkMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AlgoliaResponse } from '@/services/hn/types.js';
import { readCodeSpans } from '../helpers/code-spans.js';
import { parseStrictLimits } from '../helpers/strict-limits.js';

const { counted, registeredCounters } = vi.hoisted(() => ({
  counted: [] as Array<{ name: string; value: number; attributes: unknown }>,
  registeredCounters: [] as Array<{ name: string; description: string; unit?: string }>,
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string, description: string, unit?: string) => {
    registeredCounters.push({ name, description, ...(unit !== undefined && { unit }) });
    return {
      add: (value: number, attributes: unknown) => counted.push({ name, value, attributes }),
    };
  },
}));

vi.mock('@/services/hn/hn-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/hn/hn-service.js')>()),
  getHnService: vi.fn(),
  stripHtml: vi.fn((html: string) => html),
  stripHtmlPreservingEm: vi.fn((html: string) =>
    html
      .replace(/<em>/g, '@@EM_OPEN@@')
      .replace(/<\/em>/g, '@@EM_CLOSE@@')
      .replace(/<[^>]+>/g, '')
      .replace(/@@EM_OPEN@@/g, '<em>')
      .replace(/@@EM_CLOSE@@/g, '</em>'),
  ),
  normalizeUrl: vi.fn((url?: string | null) => url?.trim() || undefined),
  extractDomain: vi.fn((url?: string) => {
    if (!url) return;
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return;
    }
  }),
}));

import {
  composeSearchNotice,
  searchHn,
} from '@/mcp-server/tools/definitions/search-content.tool.js';
import { getHnService, HnService, stripHtml } from '@/services/hn/hn-service.js';

function createMockContext() {
  return createFrameworkMockContext({ errors: searchHn.errors });
}

function firstText(blocks: ReturnType<NonNullable<typeof searchHn.format>>): string {
  const block = blocks[0];
  if (block?.type !== 'text') throw new Error('Expected a text content block');
  return block.text;
}

const mockSearch = vi.fn<(...args: unknown[]) => Promise<AlgoliaResponse>>();

function algoliaResponse(overrides: Partial<AlgoliaResponse> = {}): AlgoliaResponse {
  return {
    hits: [],
    hitsPerPage: 30,
    nbHits: 0,
    nbPages: 0,
    page: 0,
    ...overrides,
  };
}

const storyHit = {
  objectID: '123',
  title: 'Test Story',
  url: 'https://example.com',
  author: 'alice',
  points: 100,
  num_comments: 50,
  created_at: '2024-01-01T00:00:00Z',
  created_at_i: 1704067200,
  comment_text: null,
  story_text: null,
  story_id: null,
  story_title: null,
} as const;

const commentHit = {
  objectID: '456',
  title: null,
  url: null,
  author: 'bob',
  points: 5,
  num_comments: null,
  created_at: '2024-01-02T00:00:00Z',
  created_at_i: 1704153600,
  comment_text: 'This is a comment',
  story_text: null,
  story_id: 123,
  story_title: 'Test Story',
} as const;

beforeEach(() => {
  counted.length = 0;
  mockSearch.mockReset();
  vi.mocked(getHnService).mockReturnValue({ search: mockSearch } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

describe('hn_search_content handler', () => {
  const ctx = createMockContext();

  it('maps Algolia response correctly', async () => {
    /**
     * nbPages is deliberately far below `Math.ceil(nbHits / count)` (34 vs 3334):
     * Algolia caps the reachable result window well under nbHits for broad
     * queries, so the two numbers must not be interchangeable in this fixture.
     */
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          { ...storyHit, _tags: ['story', 'author_alice', 'story_123'] },
          {
            ...commentHit,
            parent_id: 123,
            story_url: 'https://example.com',
            _tags: ['comment', 'author_bob', 'story_123'],
          },
        ],
        nbHits: 100_000,
        nbPages: 34,
        page: 0,
      }),
    );

    const freshCtx = createMockContext();
    const result = await searchHn.handler(searchHn.input.parse({ query: 'test' }), freshCtx);

    expect(result).toStrictEqual({
      hits: [
        {
          id: 123,
          type: 'story',
          title: 'Test Story',
          url: 'https://example.com',
          domain: 'example.com',
          author: 'alice',
          points: 100,
          numComments: 50,
          createdAt: '2024-01-01T00:00:00Z',
          storyTitle: undefined,
          storyId: undefined,
          text: undefined,
        },
        {
          id: 456,
          type: 'comment',
          title: undefined,
          url: undefined,
          domain: undefined,
          author: 'bob',
          points: 5,
          numComments: undefined,
          childCount: 0,
          createdAt: '2024-01-02T00:00:00Z',
          storyTitle: 'Test Story',
          storyId: 123,
          parentId: 123,
          storyUrl: 'https://example.com',
          text: 'This is a comment',
        },
      ],
      query: 'test',
    });

    const enrichment = getEnrichment(freshCtx);
    expect(enrichment.totalHits).toBe(100_000);
    expect(enrichment.page).toBe(0);
    expect(enrichment.totalPages).toBe(34);
  });

  it('maps story hit fields', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);
    const hit = result.hits[0]!;

    expect(hit.id).toBe(123);
    expect(hit.title).toBe('Test Story');
    expect(hit.url).toBe('https://example.com');
    expect(hit.author).toBe('alice');
    expect(hit.points).toBe(100);
    expect(hit.numComments).toBe(50);
    expect(hit.createdAt).toBe('2024-01-01T00:00:00Z');
  });

  it('maps comment hit fields — uses comment_text for text', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [commentHit], nbHits: 1, nbPages: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);
    const hit = result.hits[0]!;

    expect(hit.text).toBe('This is a comment');
    expect(hit.storyTitle).toBe('Test Story');
    expect(hit.storyId).toBe(123);
    expect(hit.title).toBeUndefined();
    expect(hit.url).toBeUndefined();
  });

  it('converts null fields to undefined', async () => {
    const nullableHit = {
      ...storyHit,
      points: null,
      num_comments: null,
      title: null,
      url: null,
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [nullableHit], nbHits: 1, nbPages: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);
    const hit = result.hits[0]!;

    expect(hit.points).toBeUndefined();
    expect(hit.numComments).toBeUndefined();
    expect(hit.title).toBeUndefined();
    expect(hit.url).toBeUndefined();
  });

  it('calls stripHtml on comment_text and story_text', async () => {
    const htmlComment = { ...commentHit, comment_text: '<p>Hello <b>world</b></p>' };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [htmlComment], nbHits: 1, nbPages: 1 }));

    await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);

    expect(stripHtml).toHaveBeenCalledWith('<p>Hello <b>world</b></p>');
  });

  it('uses story_text when comment_text is null', async () => {
    const storyTextHit = {
      ...storyHit,
      comment_text: null,
      story_text: 'Ask HN body text',
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyTextHit], nbHits: 1, nbPages: 1 }));

    await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);

    expect(stripHtml).toHaveBeenCalledWith('Ask HN body text');
  });

  it('returns empty hits array for zero results', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const freshCtx = createMockContext();
    const result = await searchHn.handler(searchHn.input.parse({ query: 'nonexistent' }), freshCtx);

    expect(result.hits).toEqual([]);
    expect(result.query).toBe('nonexistent');
    expect(getEnrichment(freshCtx).totalHits).toBe(0);
  });

  it('populates notice with generic hint when no filters are set and hits are empty', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const freshCtx = createMockContext();
    await searchHn.handler(searchHn.input.parse({ query: 'nothing' }), freshCtx);

    expect(getEnrichment(freshCtx).notice).toBe('Try broader keywords or different terms.');
  });

  it('populates notice naming each set filter when hits are empty', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const freshCtx = createMockContext();
    await searchHn.handler(
      searchHn.input.parse({
        query: 'rust',
        tags: 'story',
        author: 'dang',
        minPoints: 100,
        dateRange: { start: '2024-01-01' },
      }),
      freshCtx,
    );

    expect(getEnrichment(freshCtx).notice).toBe(
      "Try broader keywords, or relax these filters: tags, author, minPoints, dateRange. author must match the username's exact HN casing; hn_get_user answers user_not_found for a mis-cased name.",
    );
  });

  it('omits notice when hits are non-empty', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1 }));

    const freshCtx = createMockContext();
    await searchHn.handler(searchHn.input.parse({ query: 'rust' }), freshCtx);

    expect(getEnrichment(freshCtx).notice).toBeUndefined();
  });

  it('derives domain from url and strips www.', async () => {
    const hits = [
      { ...storyHit, url: 'https://www.github.com/x' },
      { ...storyHit, objectID: '124', url: 'https://news.ycombinator.com/item' },
    ];
    mockSearch.mockResolvedValue(algoliaResponse({ hits, nbHits: 2 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);

    expect(result.hits[0]!.domain).toBe('github.com');
    expect(result.hits[1]!.domain).toBe('news.ycombinator.com');
  });

  it('omits domain when url is missing', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [commentHit], nbHits: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);

    expect(result.hits[0]!.domain).toBeUndefined();
  });

  it('maps _highlightResult into highlights field with <em> markers preserved', async () => {
    const hitWithHighlights = {
      ...storyHit,
      _highlightResult: {
        title: {
          value: '<em>Rust</em> is Great',
          matchLevel: 'full' as const,
          matchedWords: ['rust'],
        },
        url: { value: 'https://rust.dev', matchLevel: 'none' as const, matchedWords: [] },
        author: { value: 'alice', matchLevel: 'none' as const, matchedWords: [] },
      },
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [hitWithHighlights], nbHits: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'rust' }), ctx);

    expect(result.hits[0]!.highlights).toEqual({
      title: '<em>Rust</em> is Great',
      matchedWords: ['rust'],
    });
  });

  it('strips other HTML from highlight body snippets while preserving <em>', async () => {
    const hitWithCommentHighlight = {
      ...commentHit,
      _highlightResult: {
        comment_text: {
          value: '<p>I <em>think</em> <em>Rust</em> is great</p>',
          matchLevel: 'full' as const,
          matchedWords: ['think', 'rust'],
        },
      },
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [hitWithCommentHighlight], nbHits: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'rust think' }), ctx);

    expect(result.hits[0]!.highlights?.text).toBe('I <em>think</em> <em>Rust</em> is great');
    expect(result.hits[0]!.highlights?.matchedWords).toEqual(['think', 'rust']);
  });

  it('falls back to story_text when comment_text has no match', async () => {
    const hitWithStoryHighlight = {
      ...storyHit,
      _highlightResult: {
        comment_text: { value: '', matchLevel: 'none' as const, matchedWords: [] },
        story_text: {
          value: 'Some <em>rust</em> talk',
          matchLevel: 'full' as const,
          matchedWords: ['rust'],
        },
      },
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [hitWithStoryHighlight], nbHits: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'rust' }), ctx);

    expect(result.hits[0]!.highlights?.text).toBe('Some <em>rust</em> talk');
  });

  it('deduplicates matchedWords across fields', async () => {
    const hit = {
      ...storyHit,
      _highlightResult: {
        title: {
          value: '<em>Rust</em>',
          matchLevel: 'full' as const,
          matchedWords: ['rust'],
        },
        comment_text: {
          value: '<em>Rust</em> talk',
          matchLevel: 'full' as const,
          matchedWords: ['rust'],
        },
        story_title: {
          value: '<em>Rust</em>',
          matchLevel: 'full' as const,
          matchedWords: ['rust'],
        },
      },
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [hit], nbHits: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'rust' }), ctx);

    expect(result.hits[0]!.highlights?.matchedWords).toEqual(['rust']);
  });

  it('omits highlights when _highlightResult is absent', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);

    expect(result.hits[0]!).not.toHaveProperty('highlights');
  });

  it('omits highlights when every field has matchLevel: none and no matched words', async () => {
    const hit = {
      ...storyHit,
      _highlightResult: {
        title: { value: 'Test', matchLevel: 'none' as const, matchedWords: [] },
        url: { value: 'https://x', matchLevel: 'none' as const, matchedWords: [] },
      },
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [hit], nbHits: 1 }));

    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), ctx);

    expect(result.hits[0]!).not.toHaveProperty('highlights');
  });

  it('passes input params through to hn.search', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const input = searchHn.input.parse({
      query: 'rust',
      tags: 'story',
      author: 'dang',
      sort: 'date',
      dateRange: { start: '2024-01-01' },
      minPoints: 50,
      count: 10,
      page: 2,
    });

    await searchHn.handler(input, ctx);

    expect(mockSearch).toHaveBeenCalledWith(input, expect.anything());
  });
});

// ---------------------------------------------------------------------------
// Result projection (view)
// ---------------------------------------------------------------------------

describe('hn_search_content view projection', () => {
  const BODY = 'The model context protocol spec is worth reading end to end.';
  const HIGHLIGHTED =
    'The model <em>context</em> <em>protocol</em> spec is worth reading end to end.';

  const longCommentHit = {
    ...commentHit,
    comment_text: BODY,
    _highlightResult: {
      comment_text: {
        value: HIGHLIGHTED,
        matchLevel: 'full' as const,
        matchedWords: ['context', 'protocol'],
      },
      story_title: {
        value: 'Test <em>Story</em>',
        matchLevel: 'full' as const,
        matchedWords: ['story'],
      },
    },
  };

  /** Run the handler, then render content[] from the same result — the two surfaces a client may read. */
  async function run(view: 'full' | 'compact') {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [longCommentHit], nbHits: 1, nbPages: 1 }),
    );
    const result = await searchHn.handler(
      searchHn.input.parse({ query: 'model context protocol', view }),
      createMockContext(),
    );
    const rendered = (searchHn.format!(result)[0] as { text: string }).text;
    return { hit: result.hits[0]!, rendered };
  }

  it('defaults to the full projection', () => {
    expect(searchHn.input.parse({ query: 'x' }).view).toBe('full');
  });

  it('rejects an unknown view value', () => {
    expect(() => searchHn.input.parse({ query: 'x', view: 'brief' })).toThrow();
  });

  it('carries body text and body highlight in both surfaces under view "full"', async () => {
    const { hit, rendered } = await run('full');

    expect(hit.text).toBe(BODY);
    expect(hit.highlights?.text).toBe(HIGHLIGHTED);
    expect(rendered).toContain(BODY);
    expect(rendered).toContain(HIGHLIGHTED);
  });

  it('omits body text and body highlight from both surfaces under view "compact"', async () => {
    const { hit, rendered } = await run('compact');

    expect(hit.text).toBeUndefined();
    expect(hit.highlights?.text).toBeUndefined();
    /** The body must not survive anywhere in content[] — not as text, not as a highlight fragment. */
    expect(rendered).not.toContain('worth reading end to end');
  });

  it('keeps identity, metadata, and matched terms in both surfaces under view "compact"', async () => {
    const { hit, rendered } = await run('compact');

    expect(hit.text).toBeUndefined();
    expect(rendered).not.toContain('worth reading end to end');

    expect(hit).toMatchObject({
      id: 456,
      author: 'bob',
      points: 5,
      createdAt: '2024-01-02T00:00:00Z',
      storyTitle: 'Test Story',
      storyId: 123,
    });
    expect(hit.highlights?.matchedWords).toEqual(['context', 'protocol', 'story']);

    expect(rendered).toContain('id:456');
    expect(rendered).toContain('bob');
    expect(rendered).toContain('5 pts');
    expect(rendered).toContain('Test Story');
    expect(rendered).toContain('terms: context, protocol, story');
  });

  it('keeps parentId and storyUrl on both surfaces under view "compact"', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...longCommentHit,
            parent_id: 401,
            story_url: 'https://example.com/spec',
            _tags: ['comment', 'author_bob', 'story_123'],
          },
        ],
        nbHits: 1,
        nbPages: 1,
      }),
    );

    const result = await callSearch({ query: 'model context protocol', view: 'compact' });
    const hit = (structured(result).hits as Array<Record<string, unknown>>)[0]!;
    const text = contentText(result);

    expect(hit).toMatchObject({ parentId: 401, storyUrl: 'https://example.com/spec' });
    expect(hit.text).toBeUndefined();
    expect(text).toContain(
      'id:456 | type:comment | parent:401 | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z\n[story link](<https://example.com/spec>)\n\n> match — terms: context, protocol, story',
    );
    expect(text).not.toContain('worth reading end to end');
  });

  it('keeps the title highlight under view "compact"', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...storyHit,
            story_text: BODY,
            _highlightResult: {
              title: {
                value: 'Test <em>Story</em>',
                matchLevel: 'full' as const,
                matchedWords: ['story'],
              },
              story_text: {
                value: HIGHLIGHTED,
                matchLevel: 'full' as const,
                matchedWords: ['context'],
              },
            },
          },
        ],
        nbHits: 1,
      }),
    );

    const result = await searchHn.handler(
      searchHn.input.parse({ query: 'story', view: 'compact' }),
      createMockContext(),
    );
    const rendered = (searchHn.format!(result)[0] as { text: string }).text;

    expect(result.hits[0]!.highlights?.title).toBe('Test <em>Story</em>');
    expect(result.hits[0]!.highlights?.text).toBeUndefined();
    expect(result.hits[0]!.text).toBeUndefined();
    expect(rendered).toContain('title: Test <em>Story</em>');
    expect(rendered).not.toContain('worth reading end to end');
  });

  it('drops highlights entirely under view "compact" when only the body matched and no terms were reported', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...commentHit,
            _highlightResult: {
              comment_text: { value: HIGHLIGHTED, matchLevel: 'full' as const, matchedWords: [] },
            },
          },
        ],
        nbHits: 1,
      }),
    );

    const result = await searchHn.handler(
      searchHn.input.parse({ query: 'x', view: 'compact' }),
      createMockContext(),
    );

    expect(result.hits[0]!).not.toHaveProperty('highlights');
  });
});

// ---------------------------------------------------------------------------
// Format
// ---------------------------------------------------------------------------

describe('hn_search_content format', () => {
  it('shows no-results message for empty hits', () => {
    const content = searchHn.format!({
      hits: [],
      query: 'obscure',
    });

    expect(content).toEqual([{ type: 'text', text: '"obscure" — no results.' }]);
  });

  it('formats story results with meta, and url', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 123,
          title: 'Rust is Great',
          url: 'https://rust.dev',
          domain: 'rust.dev',
          author: 'alice',
          points: 200,
          numComments: 80,
          createdAt: '2024-06-15T12:00:00Z',
          storyTitle: undefined,
          storyId: undefined,
          text: undefined,
        },
      ],
      query: 'rust',
    });

    const text = firstText(content);
    expect(text).toContain('## "rust" — search results');
    expect(text).toContain('### Rust is Great (rust.dev)');
    expect(text).toContain('id:123 | alice | 200 pts | 80 comments | 2024-06-15');
    expect(text).toContain('\n[link](<https://rust.dev>)');
  });

  it('renders highlight metadata as a "match" footer alongside the raw title', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 1,
          title: 'Rust is great',
          author: 'alice',
          points: 50,
          numComments: 5,
          createdAt: '2024-01-01T00:00:00Z',
          highlights: { title: '<em>Rust</em> is great', matchedWords: ['rust'] },
        },
      ],
      query: 'rust',
    });

    const text = firstText(content);
    expect(text).toContain('### Rust is great');
    expect(text).toContain('> match — title: <em>Rust</em> is great | terms: rust');
  });

  it('renders highlight body snippet in the match footer for comment results', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 2,
          author: 'bob',
          points: 1,
          createdAt: '2024-01-01T00:00:00Z',
          storyTitle: 'Discussion',
          storyId: 1,
          text: 'I think Rust is great',
          highlights: {
            text: 'I <em>think</em> <em>Rust</em> is great',
            matchedWords: ['think', 'rust'],
          },
        },
      ],
      query: 'rust think',
    });

    const text = firstText(content);
    expect(text.split('\n').slice(4)).toEqual([
      '> ```',
      '> I think Rust is great',
      '> ```',
      '',
      '> match — terms: think, rust | body:',
      '> ```',
      '> I <em>think</em> <em>Rust</em> is great',
      '> ```',
    ]);
  });

  it.each([
    ['title alone', { title: '<em>a</em>', matchedWords: [] }, ['> match — title: <em>a</em>']],
    ['terms alone', { matchedWords: ['a', 'b'] }, ['> match — terms: a, b']],
    [
      'body alone',
      { text: '<em>a</em>', matchedWords: [] },
      ['> match — body:', '> ```', '> <em>a</em>', '> ```'],
    ],
    [
      'all three',
      { title: '<em>a</em>', text: 'x\n<em>a</em>', matchedWords: ['a'] },
      ['> match — title: <em>a</em> | terms: a | body:', '> ```', '> x', '> <em>a</em>', '> ```'],
    ],
  ])(
    'renders the match footer for %s, its body last on quoted lines of its own',
    (_label, highlights, footer) => {
      const content = searchHn.format!({
        hits: [{ id: 2, title: 'T', author: 'bob', createdAt: '2024-01-01T00:00:00Z', highlights }],
        query: 'a',
      });

      expect(firstText(content).split('\n').slice(4)).toEqual(['', ...footer]);
    },
  );

  it('omits the match footer entirely when highlights is absent', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 1,
          title: 'No highlights here',
          url: 'https://example.com',
          domain: 'example.com',
          author: 'alice',
          points: 10,
          numComments: 0,
          createdAt: '2024-01-01T00:00:00Z',
        },
      ],
      query: 'x',
    });

    expect(firstText(content)).not.toContain('match —');
  });

  it('formats comment results with "Comment on" and text preview', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 456,
          title: undefined,
          url: undefined,
          author: 'bob',
          points: 10,
          numComments: undefined,
          createdAt: '2024-03-20T08:00:00Z',
          storyTitle: 'Ask HN: Best Language?',
          storyId: 100,
          text: 'I think Rust is the best choice for systems programming.',
        },
      ],
      query: 'best language',
    });

    const text = firstText(content);
    expect(text).toContain('## "best language" — search results');
    expect(text).toContain('### Comment on "Ask HN: Best Language?" (story id:100)');
    expect(text).toContain('id:456 | bob | 10 pts | 2024-03-20');
    expect(text).toContain('I think Rust is the best choice for systems programming.');
  });

  it('puts parent:<id> after type:comment, and storyUrl on its own line before the quoted body', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 456,
          type: 'comment',
          author: 'bob',
          points: 10,
          createdAt: '2024-03-20T08:00:00Z',
          storyTitle: 'Rust in production',
          storyId: 100,
          parentId: 401,
          storyUrl: 'https://example.com/rust_in*prod',
          text: 'We run it everywhere.',
        },
      ],
      query: 'rust',
    });

    expect(firstText(content)).toBe(
      [
        '## "rust" — search results',
        '',
        '### Comment on "Rust in production" (story id:100)',
        'id:456 | type:comment | parent:401 | bob | 10 pts | 2024-03-20T08:00:00Z',
        '[story link](<https://example.com/rust_in*prod>)',
        '> ```',
        '> We run it everywhere.',
        '> ```',
      ].join('\n'),
    );
  });

  it.each([
    [
      'a comment',
      { type: 'comment', storyTitle: 'Rust', storyId: 100 },
      '### Comment on "Rust" (story id:100)',
    ],
    ['a titled hit', { type: 'story', title: 'Rust' }, '### Rust'],
    ['a poll option', { type: 'pollopt' }, '### Poll option by bob'],
  ] as const)(
    'renders parent:<id> after the type, then the hit url before storyUrl, on %s',
    (_label, shape, heading) => {
      const content = searchHn.format!({
        hits: [
          {
            id: 456,
            author: 'bob',
            createdAt: '2024-03-20T08:00:00Z',
            parentId: 401,
            url: 'https://example.com/own',
            storyUrl: 'https://example.com/story',
            ...shape,
          },
        ],
      });

      expect(firstText(content)).toContain(
        [
          heading,
          `id:456 | type:${shape.type} | parent:401 | bob | 2024-03-20T08:00:00Z`,
          '[link](<https://example.com/own>)',
          '[story link](<https://example.com/story>)',
        ].join('\n'),
      );
    },
  );

  it('renders full comment text without truncation', () => {
    const longText = 'a'.repeat(250);
    const content = searchHn.format!({
      hits: [
        {
          id: 789,
          title: undefined,
          url: undefined,
          author: 'eve',
          points: 1,
          numComments: undefined,
          createdAt: '2024-01-01T00:00:00Z',
          storyTitle: 'Some Post',
          storyId: 999,
          text: longText,
        },
      ],
      query: 'q',
    });

    const text = firstText(content);
    expect(text).toContain('a'.repeat(250));
  });

  it('omits url line for stories without url', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 1,
          title: 'Ask HN: Something',
          url: undefined,
          author: 'a',
          points: 10,
          numComments: 5,
          createdAt: '2024-01-01T00:00:00Z',
          storyTitle: undefined,
          storyId: undefined,
          text: undefined,
        },
      ],
      query: 'q',
    });

    const text = firstText(content);
    expect(text).toContain('### Ask HN: Something');
    expect(text).not.toContain('http');
  });
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

describe('hn_search_content input validation', () => {
  it('accepts an omitted query at the schema — the handler decides whether a filter is present', () => {
    expect(searchHn.input.parse({}).query).toBeUndefined();
    expect(searchHn.input.parse({ tags: 'ask_hn' })).toMatchObject({ tags: 'ask_hn' });
  });

  it('applies defaults: sort=relevance, count=10, page=0', () => {
    const parsed = searchHn.input.parse({ query: 'test' });

    expect(parsed.sort).toBe('relevance');
    expect(parsed.count).toBe(10);
    expect(parsed.page).toBe(0);
  });

  it('validates tags enum', () => {
    expect(() => searchHn.input.parse({ query: 'test', tags: 'invalid_tag' })).toThrow();
    expect(searchHn.input.parse({ query: 'test', tags: 'story' }).tags).toBe('story');
    expect(searchHn.input.parse({ query: 'test', tags: 'comment' }).tags).toBe('comment');
    expect(searchHn.input.parse({ query: 'test', tags: 'ask_hn' }).tags).toBe('ask_hn');
    expect(searchHn.input.parse({ query: 'test', tags: 'show_hn' }).tags).toBe('show_hn');
    expect(searchHn.input.parse({ query: 'test', tags: 'launch_hn' }).tags).toBe('launch_hn');
    expect(searchHn.input.parse({ query: 'test', tags: 'front_page' }).tags).toBe('front_page');
  });

  it('accepts a count of 1 or more, above the per-call cap included', () => {
    expect(() => searchHn.input.parse({ query: 'test', count: 0 })).toThrow();
    expect(searchHn.input.parse({ query: 'test', count: 1001 }).count).toBe(1001);
    expect(searchHn.input.parse({ query: 'test', count: 1 }).count).toBe(1);
    expect(searchHn.input.parse({ query: 'test', count: 50 }).count).toBe(50);
    expect(searchHn.input.parse({ query: 'test', count: 51 }).count).toBe(51);
    expect(searchHn.input.parse({ query: 'test', count: 1000 }).count).toBe(1000);
  });

  it('accepts optional dateRange with optional start/end', () => {
    const withBoth = searchHn.input.parse({
      query: 'test',
      dateRange: { start: '2024-01-01', end: '2024-12-31' },
    });
    expect(withBoth.dateRange).toEqual({ start: '2024-01-01', end: '2024-12-31' });

    const startOnly = searchHn.input.parse({ query: 'test', dateRange: { start: '2024-01-01' } });
    expect(startOnly.dateRange!.start).toBe('2024-01-01');
    expect(startOnly.dateRange!.end).toBeUndefined();

    const noRange = searchHn.input.parse({ query: 'test' });
    expect(noRange.dateRange).toBeUndefined();
  });

  it('rejects unparseable dateRange.start / dateRange.end', () => {
    expect(() =>
      searchHn.input.parse({ query: 'test', dateRange: { start: 'not-a-date' } }),
    ).toThrow();
    expect(() =>
      searchHn.input.parse({ query: 'test', dateRange: { end: 'also-not-a-date' } }),
    ).toThrow();
  });

  it('rejects page below 0', () => {
    expect(() => searchHn.input.parse({ query: 'test', page: -1 })).toThrow();
  });

  it('rejects minPoints below 0', () => {
    expect(() => searchHn.input.parse({ query: 'test', minPoints: -1 })).toThrow();
  });

  it('accepts minPoints=0', () => {
    const parsed = searchHn.input.parse({ query: 'test', minPoints: 0 });
    expect(parsed.minPoints).toBe(0);
  });

  it.each(['', '   ', '\t\n'])('rejects blank query (%j)', (query) => {
    expect(() => searchHn.input.parse({ query })).toThrow();
  });

  it('trims surrounding whitespace from query', () => {
    expect(searchHn.input.parse({ query: '  rust lang  ' }).query).toBe('rust lang');
  });

  it.each(['', '   ', '@', ' @ '])('rejects blank author (%j)', (author) => {
    expect(() => searchHn.input.parse({ query: 'rust', author })).toThrow();
  });

  it('trims surrounding whitespace from author', () => {
    expect(searchHn.input.parse({ query: 'rust', author: '  dang  ' }).author).toBe('dang');
  });

  it.each([
    ['count', { count: 2.5 }],
    ['page', { page: 1.5 }],
    ['minPoints', { minPoints: 10.5 }],
  ])('rejects fractional %s', (_field, overrides) => {
    expect(() => searchHn.input.parse({ query: 'rust', ...overrides })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Security and edge cases
// ---------------------------------------------------------------------------

describe('hn_search_content — security and edge cases', () => {
  beforeEach(() => {
    vi.mocked(getHnService).mockReturnValue({ search: mockSearch } as never);
  });

  it('does not expose env secrets in handler output', async () => {
    process.env.HN_CONCURRENCY_LIMIT = 'SECRET_SEARCH_SENTINEL';
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const freshCtx = createMockContext();
    const result = await searchHn.handler(searchHn.input.parse({ query: 'test' }), freshCtx);
    const blocks = searchHn.format!(result);

    for (const block of blocks) {
      if (block.type === 'text') {
        expect(block.text).not.toContain('SECRET_SEARCH_SENTINEL');
      }
    }
    delete process.env.HN_CONCURRENCY_LIMIT;
  });

  it('handles hit with all nullable fields set to null without crashing', async () => {
    const allNullHit = {
      objectID: '789',
      author: 'anon',
      points: null,
      num_comments: null,
      created_at: '2024-01-01T00:00:00Z',
      created_at_i: 1704067200,
      title: null,
      url: null,
      comment_text: null,
      story_text: null,
      story_id: null,
      story_title: null,
    };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [allNullHit], nbHits: 1, nbPages: 1 }));

    const freshCtx = createMockContext();
    await expect(
      searchHn.handler(searchHn.input.parse({ query: 'x' }), freshCtx),
    ).resolves.not.toThrow();
  });

  it('format() escapes query in no-results message so a tag cannot open', () => {
    const result = searchHn.format!({ hits: [], query: '<script>alert(1)</script>' });

    expect(firstText(result)).toBe('"\\<script>alert(1)\\</script>" — no results.');
  });

  it('handles story result where storyId equals id (common for story hits)', async () => {
    const selfRefHit = { ...storyHit, story_id: 123 };
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [selfRefHit], nbHits: 1 }));

    const freshCtx = createMockContext();
    const result = await searchHn.handler(searchHn.input.parse({ query: 'x' }), freshCtx);

    // storyId should map from story_id even when equal to id
    expect(result.hits[0]!.storyId).toBe(123);
  });

  it('format() suppresses parent story ref when storyId equals id and no storyTitle', () => {
    const content = searchHn.format!({
      hits: [
        {
          id: 123,
          title: 'Same Story',
          url: 'https://example.com',
          domain: 'example.com',
          author: 'alice',
          points: 50,
          numComments: 5,
          createdAt: '2024-01-01T00:00:00Z',
          storyId: 123,
          storyTitle: undefined,
        },
      ],
      query: 'x',
    });
    const text = firstText(content);
    // When storyId === id and no storyTitle, parentRef should not appear
    expect(text).not.toContain('story:"');
  });

  it('totalPages reports Algolia nbPages, not a recomputation from nbHits', async () => {
    /**
     * Every candidate formula over the other fields is distinct here:
     * ceil(nbHits / count) = 10, ceil(nbHits / hitsPerPage) = 5 — but Algolia
     * says 3, and that is the only page count it will serve.
     */
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [], nbHits: 100, nbPages: 3, hitsPerPage: 20, page: 0 }),
    );

    const freshCtx = createMockContext();
    await searchHn.handler(searchHn.input.parse({ query: 'x', count: 10 }), freshCtx);

    const enrichment = getEnrichment(freshCtx);
    expect(enrichment.totalPages).toBe(3);
  });

  it('handles unicode query string without mangling', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const freshCtx = createMockContext();
    const result = await searchHn.handler(searchHn.input.parse({ query: '日本語検索' }), freshCtx);

    expect(result.query).toBe('日本語検索');
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: '日本語検索' }),
      expect.anything(),
    );
  });

  it('enrichment page reflects result.page from Algolia, not input.page', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [], nbHits: 0, nbPages: 0, page: 3 }));

    const freshCtx = createMockContext();
    await searchHn.handler(searchHn.input.parse({ query: 'x', page: 3 }), freshCtx);

    expect(getEnrichment(freshCtx).page).toBe(3);
  });

  it('format() uses stripped domain (no www.) in story heading', () => {
    /**
     * The format function renders the raw url in the URL line (expected —
     * consumers need the actual link) but uses the pre-stripped domain in the
     * heading. The domain field has already had www. removed by the handler.
     */
    const content = searchHn.format!({
      hits: [
        {
          id: 1,
          title: 'Some Story',
          url: 'https://www.github.com/repo',
          domain: 'github.com', // handler already strips www.
          author: 'alice',
          points: 10,
          numComments: 2,
          createdAt: '2024-01-01T00:00:00Z',
        },
      ],
      query: 'story',
    });
    // Heading uses domain (www. already stripped by handler)
    expect(firstText(content)).toContain('### Some Story (github.com)');
    // Heading does not use www prefix
    expect(firstText(content)).not.toContain('### Some Story (www.github.com)');
  });
});

// ---------------------------------------------------------------------------
// Contract helpers — run the definition through the production-shaped pipeline
// so both client surfaces (structuredContent and content[]) can be asserted.
// ---------------------------------------------------------------------------

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

interface WireError {
  code: number;
  data?: { reason?: string; recovery?: { hint?: string } } & Record<string, unknown>;
  message: string;
}

function callSearch(input: Record<string, unknown>): Promise<ToolResult> {
  return runToolContract(searchHn, input as never, { context: { errors: searchHn.errors } });
}

function wireError(result: ToolResult): WireError {
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: WireError }).error;
}

function contentText(result: ToolResult): string {
  return result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function structured(result: ToolResult): Record<string, unknown> {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

/** A JSON Schema node, narrowed to the keys these tests read. */
interface SchemaNode {
  description?: string;
  minLength?: number;
  pattern?: string;
  properties?: Record<string, SchemaNode>;
}

/** The advertised JSON Schema of one input property, e.g. `inputProperty('dateRange', 'start')`. */
function inputProperty(...path: string[]): SchemaNode {
  let node = z.toJSONSchema(searchHn.input) as SchemaNode;
  for (const key of path) node = node.properties?.[key] ?? {};
  return node;
}

// ---------------------------------------------------------------------------
// #24 / #72 — blank-after-trim messages and empty optional fields
// ---------------------------------------------------------------------------

describe('hn_search_content blank-string messages', () => {
  it.each(['   ', '\t\n'])('names the trimmed-blank query and the fix (%j)', async (query) => {
    const result = await callSearch({ query });
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.recovery?.hint).toContain('blank after trimming whitespace');
    expect(error.data?.recovery?.hint).toContain('omit query');
    expect(contentText(result)).toContain('query: blank after trimming whitespace');
    expect(contentText(result)).toContain('omit query');
    expect(contentText(result)).not.toContain('Too small');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it.each(['   ', '@', ' @ '])(
    'names the trimmed-blank author and the fix (%j)',
    async (author) => {
      const result = await callSearch({ query: 'rust', author });
      const error = wireError(result);
      const message =
        'author: blank after trimming whitespace and a leading @ — omit author to search all authors.';

      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.data?.recovery?.hint).toBe(message);
      expect(contentText(result)).toContain(message);
      expect(contentText(result)).not.toContain('Too small');
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );

  it('still advertises minLength 1 on query, and on author a string with minLength 1 and no pattern', () => {
    const { type, minLength, pattern } = inputProperty('author') as SchemaNode & { type?: string };

    expect(inputProperty('query').minLength).toBe(1);
    expect({ type, minLength, pattern }).toStrictEqual({
      type: 'string',
      minLength: 1,
      pattern: undefined,
    });
  });
});

describe('hn_search_content empty optional fields (#72)', () => {
  const cases: Array<
    [
      string,
      Record<string, unknown>,
      {
        dateRange?: Record<string, string>;
        query?: string;
        sort?: string;
        tags?: string;
        view?: string;
      },
    ]
  > = [
    ['query="" beside tags', { tags: 'story', query: '' }, { tags: 'story' }],
    ['tags="" beside query', { query: 'rust', tags: '' }, { query: 'rust' }],
    ['author="" beside tags', { tags: 'story', author: '' }, { tags: 'story' }],
    [
      'sort="" resolves to relevance',
      { tags: 'story', sort: '' },
      { tags: 'story', sort: 'relevance' },
    ],
    ['view="" resolves to full', { tags: 'story', view: '' }, { tags: 'story', view: 'full' }],
    [
      'dateRange.start="" keeps end',
      { tags: 'story', dateRange: { start: '', end: '2020' } },
      { tags: 'story', dateRange: { end: '2020-01-01T00:00:00Z' } },
    ],
    [
      'dateRange.start="" with end alone',
      { dateRange: { start: '', end: '2020' } },
      { dateRange: { end: '2020-01-01T00:00:00Z' } },
    ],
    [
      'dateRange.end="" keeps start',
      { tags: 'story', dateRange: { start: '2020', end: '' } },
      { tags: 'story', dateRange: { start: '2020-01-01T00:00:00Z' } },
    ],
    [
      'all optional blanks beside query',
      { query: 'rust', tags: '', author: '', sort: '', view: '' },
      { query: 'rust', sort: 'relevance', view: 'full' },
    ],
    ['alias type="" beside query', { query: 'rust', type: '' }, { query: 'rust' }],
  ];

  it.each(cases)('reads exact "" as omitted for %s', async (_label, input, expected) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'rust' }),
    );

    const sc = structured(await callSearch(input));

    expect(mockSearch).toHaveBeenCalledTimes(1);
    const forwarded = mockSearch.mock.calls[0]![0] as Record<string, unknown>;
    if ('query' in expected) {
      expect(forwarded.query).toBe(expected.query);
      expect(sc.query).toBe(expected.query);
    } else {
      expect(forwarded.query).toBeUndefined();
      expect(sc).not.toHaveProperty('query');
    }
    const criteria = sc.criteria as Record<string, unknown>;
    if ('tags' in expected) expect(criteria.tags).toBe(expected.tags);
    else expect(criteria).not.toHaveProperty('tags');
    expect(criteria).not.toHaveProperty('author');
    expect(criteria.sort).toBe(expected.sort ?? 'relevance');
    expect(criteria.view).toBe(expected.view ?? 'full');
    if ('dateRange' in expected) expect(criteria.dateRange).toStrictEqual(expected.dateRange);
    else expect(criteria).not.toHaveProperty('dateRange');
  });

  it('fails query="" alone with missing_query_or_filter on both surfaces', async () => {
    const result = await callSearch({ query: '' });
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('missing_query_or_filter');
    expect(contentText(result)).toContain('missing_query_or_filter');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('fails query="" with searchIn as search_in_requires_query on both surfaces', async () => {
    const result = await callSearch({ query: '', searchIn: ['title'] });
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('search_in_requires_query');
    expect(contentText(result)).toContain('search_in_requires_query');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it.each([
    ['both bounds "" beside tags', { tags: 'story', dateRange: { start: '', end: '' } }],
    ['only end "" beside query', { query: 'rust', dateRange: { end: '' } }],
    ['only start "" beside query', { query: 'rust', dateRange: { start: '' } }],
  ])('fails %s with invalid_date_range on both surfaces', async (_label, input) => {
    const result = await callSearch(input);
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_date_range');
    expect(contentText(result)).toContain('invalid_date_range');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it.each([
    ['whitespace query', { tags: 'story', query: '   ' }],
    ['tab/newline query', { tags: 'story', query: '\t\n' }],
    ['whitespace author', { tags: 'story', author: '   ' }],
    ['bare @ author', { tags: 'story', author: '@' }],
    ['padded @ author', { tags: 'story', author: ' @ ' }],
    ['whitespace tags', { query: 'rust', tags: '   ' }],
    ['whitespace sort', { tags: 'story', sort: '   ' }],
    ['whitespace view', { tags: 'story', view: '   ' }],
    ['whitespace dateRange.start', { tags: 'story', dateRange: { start: '   ', end: '2020' } }],
    ['whitespace dateRange.end', { tags: 'story', dateRange: { start: '2020', end: '   ' } }],
    ['blank element in searchIn', { query: 'rust', searchIn: [''] }],
    ['calendar-invalid date', { tags: 'story', dateRange: { start: '2024-02-30' } }],
    ['non-ISO date', { tags: 'story', dateRange: { end: 'May 5 2024' } }],
  ])('still rejects %s with invalid_arguments', async (_label, input) => {
    const result = await callSearch(input);
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('keeps the advertised inputSchema unchanged without blank-string unions', () => {
    const schema = z.toJSONSchema(searchHn.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.query).toMatchObject({ type: 'string', minLength: 1 });
    expect(schema.properties.author).toMatchObject({ type: 'string', minLength: 1 });
    expect(schema.properties.tags).toMatchObject({
      type: 'string',
      enum: ['story', 'comment', 'poll', 'job', 'ask_hn', 'show_hn', 'launch_hn', 'front_page'],
    });
    expect(schema.properties.sort).toMatchObject({
      type: 'string',
      enum: ['relevance', 'date'],
      default: 'relevance',
    });
    expect(schema.properties.view).toMatchObject({
      type: 'string',
      enum: ['full', 'compact', 'excerpt'],
      default: 'full',
    });
    const dateProps = (
      schema.properties.dateRange as { properties: Record<string, Record<string, unknown>> }
    ).properties;
    expect(dateProps.start).toMatchObject({ type: 'string', pattern: expect.any(String) });
    expect(dateProps.end).toMatchObject({ type: 'string', pattern: expect.any(String) });
    for (const key of ['query', 'author', 'tags', 'sort', 'view']) {
      expect(schema.properties[key]).not.toHaveProperty('anyOf');
      expect(schema.properties[key]).not.toHaveProperty('oneOf');
    }
  });
});

// ---------------------------------------------------------------------------
// #21 — ISO 8601 date bounds, validated and ordered
// ---------------------------------------------------------------------------

describe('hn_search_content dateRange validation', () => {
  it.each([
    '2024',
    '2024-05',
    '2024-05-05',
    '2024-05-05T10:00',
    '2024-05-05T10:00:00',
    '2024-05-05T10:00:00.123',
    '2024-05-05T10:00:00Z',
    '2024-05-05T10:00:00+02:00',
    '2024-05-05T10:00-07:00',
    '2024-02-29',
  ])('accepts the ISO 8601 form %j', (start) => {
    expect(searchHn.input.parse({ query: 'x', dateRange: { start } }).dateRange?.start).toBe(start);
    expect(searchHn.input.parse({ query: 'x', dateRange: { end: start } }).dateRange?.end).toBe(
      start,
    );
  });

  it.each([
    '1',
    'May 5 2024',
    '2024/05/05',
    '2024-02-30',
    '2023-02-29',
    '2024-13-01',
    '2024-00-10',
    '2024-05-00',
    '2024-05-05T24:00',
    '2024-05-05T10:60',
    '2024-05-05T10:00:60',
    '2024-05-05T10:00+24:00',
    '2024-05-05 10:00',
  ])('rejects the non-ISO or calendar-invalid value %j at the schema', async (value) => {
    expect(() => searchHn.input.parse({ query: 'x', dateRange: { start: value } })).toThrow();
    expect(() => searchHn.input.parse({ query: 'x', dateRange: { end: value } })).toThrow();

    const result = await callSearch({ query: 'x', dateRange: { end: value } });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('keeps rejecting empty date bounds at the raw Zod schema while reading them as omitted through the tool contract', async () => {
    expect(() => searchHn.input.parse({ query: 'x', dateRange: { start: '' } })).toThrow();
    expect(() => searchHn.input.parse({ query: 'x', dateRange: { end: '' } })).toThrow();

    const result = await callSearch({ query: 'x', dateRange: { end: '' } });
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_date_range');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('advertises the accepted pattern on dateRange.start and dateRange.end', () => {
    const pattern = inputProperty('dateRange', 'start').pattern ?? '';
    expect(pattern).not.toBe('');
    expect(inputProperty('dateRange', 'end').pattern).toBe(pattern);
    expect(new RegExp(pattern).test('2024-05-05T10:00:00+02:00')).toBe(true);
    expect(new RegExp(pattern).test('May 5 2024')).toBe(false);
  });

  it('documents exclusive UTC bound semantics in the start/end descriptions', () => {
    const start = inputProperty('dateRange', 'start').description;
    const end = inputProperty('dateRange', 'end').description;
    expect(start).toMatch(/exclusive/i);
    expect(start).toMatch(/UTC/);
    expect(end).toMatch(/exclusive/i);
    expect(end).toMatch(/next day/i);
  });

  it('fails an empty dateRange with invalid_date_range on both surfaces, before any upstream call', async () => {
    const result = await callSearch({ query: 'rust', dateRange: {} });
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_date_range');
    expect(error.data?.recovery?.hint).toMatch(/omit dateRange/i);
    expect(contentText(result)).toMatch(/omit dateRange/i);
    expect(contentText(result)).toContain('invalid_date_range');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('reads form-client blank bounds as omitted, failing an empty range with invalid_date_range', async () => {
    const result = await callSearch({ query: 'rust', dateRange: { start: '', end: '' } });
    expect(wireError(result).data?.reason).toBe('invalid_date_range');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it.each([
    ['start equals end', { start: '2024-05-05', end: '2024-05-05' }],
    ['start after end', { start: '2026-08-11T00:00:00Z', end: '2020-01-01T00:00:00Z' }],
    [
      'same instant, different offsets',
      { start: '2024-05-05T12:00+02:00', end: '2024-05-05T10:00Z' },
    ],
    ['reduced forms naming one instant', { start: '2024', end: '2024-01-01' }],
  ])('fails when %s with invalid_date_range on both surfaces', async (_label, dateRange) => {
    const result = await callSearch({ query: 'rust', dateRange });
    const error = wireError(result);

    expect(error.data?.reason).toBe('invalid_date_range');
    expect(error.message).toContain(dateRange.start);
    expect(error.message).toContain(dateRange.end);
    expect(error.data?.recovery?.hint).toBeTruthy();
    expect(contentText(result)).toContain('invalid_date_range');
    expect(contentText(result)).toContain(error.data!.recovery!.hint!);
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('passes an ordered range and single-bound ranges through to the service', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    for (const dateRange of [
      { start: '2024-01-01', end: '2024-01-02' },
      { start: '2024-01-01' },
      { end: '2024-12-31' },
    ]) {
      const result = await callSearch({ query: 'rust', dateRange });
      expect(result.isError).toBeFalsy();
    }
    expect(mockSearch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['with a Z offset', { start: '2024-05-05T10:00:00.2Z', end: '2024-05-05T10:00:00.7Z' }],
    ['offset-less, read as UTC', { start: '2024-05-05T10:00:00.2', end: '2024-05-05T10:00:00.7' }],
  ])('accepts a start before end within the same second (%s)', async (_label, dateRange) => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ query: 'rust', dateRange });

    expect(result.isError).toBeFalsy();
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it('still rejects one sub-second instant written with and without an offset', async () => {
    const result = await callSearch({
      query: 'rust',
      dateRange: { start: '2024-05-05T12:00:00.5+02:00', end: '2024-05-05T10:00:00.5' },
    });

    expect(wireError(result).data?.reason).toBe('invalid_date_range');
    expect(mockSearch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// #22 — filter-only and story-scoped search
// ---------------------------------------------------------------------------

describe('hn_search_content filter-only and story-scoped search', () => {
  it('accepts poll and job in the tags enum', () => {
    expect(searchHn.input.parse({ tags: 'poll' }).tags).toBe('poll');
    expect(searchHn.input.parse({ tags: 'job' }).tags).toBe('job');
  });

  it('accepts a positive integer storyId and rejects anything else', () => {
    expect(searchHn.input.parse({ storyId: 8863 }).storyId).toBe(8863);
    for (const storyId of [0, -1, 1.5, '8863']) {
      expect(() => searchHn.input.parse({ storyId })).toThrow();
    }
  });

  it('describes where to get a storyId', () => {
    expect(inputProperty('storyId').description).toContain('hits[].storyId');
    expect(inputProperty('storyId').description).toContain('hn_get_thread');
  });

  it.each([
    ['tags', { tags: 'ask_hn' }],
    ['author', { author: 'pg' }],
    ['storyId', { storyId: 8863 }],
    ['minPoints', { minPoints: 500 }],
    ['dateRange.start', { dateRange: { start: '2024-01-01' } }],
    ['dateRange.end', { dateRange: { end: '2024-01-01' } }],
  ])('runs a filter-only search with just %s', async (_label, input) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, page: 0 }),
    );

    const result = await callSearch(input);
    const sc = structured(result);

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('query');
    expect(sc).not.toHaveProperty('query');
    expect(contentText(result)).toContain('### Test Story');
    expect(contentText(result)).not.toContain('"undefined"');
  });

  it('forwards storyId to the service alongside tags and query', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    await callSearch({ query: 'lisp', tags: 'comment', storyId: 8863 });

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'lisp', tags: 'comment', storyId: 8863 }),
      expect.anything(),
    );
  });

  it.each([
    ['nothing at all', {}],
    ['only sort, count, page, and view', { sort: 'date', count: 5, page: 1, view: 'compact' }],
  ])('fails %s with missing_query_or_filter on both surfaces', async (_label, input) => {
    const result = await callSearch(input);
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('missing_query_or_filter');
    expect(error.data?.recovery?.hint).toContain('query');
    expect(error.data?.recovery?.hint).toContain('tags');
    expect(error.data?.recovery?.hint).toContain('storyId');
    expect(contentText(result)).toContain('missing_query_or_filter');
    expect(contentText(result)).toContain(error.data!.recovery!.hint!);
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('fails a bare empty dateRange with invalid_date_range, not missing_query_or_filter', async () => {
    const result = await callSearch({ dateRange: {} });
    expect(wireError(result).data?.reason).toBe('invalid_date_range');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('keeps the blank-query rejection when a blank query is supplied', async () => {
    const result = await callSearch({ query: '   ', tags: 'story' });
    expect(wireError(result).data?.reason).toBe('invalid_arguments');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('renders a filter-only heading and echoes no query', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, page: 0 }),
    );

    const result = await callSearch({ tags: 'show_hn' });

    expect(contentText(result)).toContain('## Search results (filters only)');
    expect(contentText(result)).not.toContain('""');
  });

  it('format() renders the no-query empty result without an empty quoted query', () => {
    const text = firstText(searchHn.format!({ hits: [] }));
    expect(text).toBe('No results.');
  });

  it('format() keeps the quoted-query heading when a query is present', () => {
    const text = firstText(searchHn.format!({ hits: [], query: 'rust' }));
    expect(text).toBe('"rust" — no results.');
  });

  it('names the applied filters in the zero-result notice of a filter-only search', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ tags: 'poll', author: 'nobody' });
    const notice = structured(result).notice as string;

    expect(notice).toContain('tags, author');
    expect(notice).not.toMatch(/broader keywords/);
    expect(contentText(result)).toContain(notice);
  });

  it('names storyId and where to get one in the zero-result notice', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ storyId: 9707, tags: 'comment' });
    const notice = structured(result).notice as string;

    expect(notice).toContain('storyId');
    expect(notice).toContain('hits[].storyId');
    expect(notice).toContain('hn_get_thread');
    expect(contentText(result)).toContain(notice);
  });

  it('keeps the broaden-keywords notice for a zero-match keyword search with storyId', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ query: 'zzz', storyId: 8863 });
    const notice = structured(result).notice as string;

    expect(notice).toContain('Try broader keywords, or relax these filters: storyId.');
    expect(notice).toContain('hits[].storyId');
  });

  it('renders poll and job hits with their titles', async () => {
    const pollHit = { ...storyHit, objectID: '3746692', title: 'Poll: Favorite language?' };
    const jobHit = { ...storyHit, objectID: '999984', title: 'Acme is hiring', points: null };
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [pollHit, jobHit], nbHits: 2, nbPages: 1, page: 0 }),
    );

    const result = await callSearch({ tags: 'job' });
    const text = contentText(result);

    expect(text).toContain('### Poll: Favorite language?');
    expect(text).toContain('### Acme is hiring');
    expect(text).toContain('id:999984');
  });
});

// ---------------------------------------------------------------------------
// #28 — minPoints cannot match unscored item types
// ---------------------------------------------------------------------------

describe('hn_search_content minPoints on unscored types', () => {
  it.each(['comment', 'job'])(
    'fails tags %j with minPoints before any upstream call, on both surfaces',
    async (tags) => {
      for (const minPoints of [0, 10]) {
        const result = await callSearch({ query: 'rust', tags, minPoints });
        const error = wireError(result);

        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.reason).toBe('min_points_unscored_type');
        expect(error.message).toContain(tags);
        expect(error.data?.recovery?.hint).toMatch(/drop minPoints/i);
        expect(contentText(result)).toContain('min_points_unscored_type');
        expect(contentText(result)).toContain(error.data!.recovery!.hint!);
      }
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );

  it.each(['story', 'poll', 'ask_hn', 'show_hn', 'launch_hn', 'front_page'])(
    'still sends minPoints for tags %j',
    async (tags) => {
      mockSearch.mockResolvedValue(algoliaResponse());
      const result = await callSearch({ query: 'rust', tags, minPoints: 10 });
      expect(result.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ minPoints: 10 }),
        expect.anything(),
      );
    },
  );

  it('explains in the minPoints description that comments and jobs carry no points', () => {
    const { description } = inputProperty('minPoints');
    expect(description).toMatch(/comments/i);
    expect(description).toMatch(/jobs/i);
    expect(description).toMatch(/no points/i);
  });
});

// ---------------------------------------------------------------------------
// #54 — minComments, the comment-count floor
// ---------------------------------------------------------------------------

describe('hn_search_content minComments', () => {
  /** The params object the handler handed to hn.search on its one call. */
  const sentParams = () => mockSearch.mock.calls[0]![0] as Record<string, unknown>;

  it('accepts 0 and larger integers, rejects negatives and fractions, and sets no cap', () => {
    expect(searchHn.input.parse({ minComments: 0 }).minComments).toBe(0);
    expect(searchHn.input.parse({ minComments: 300 }).minComments).toBe(300);
    for (const minComments of [-1, 1.5, true]) {
      expect(() => searchHn.input.parse({ minComments })).toThrow();
    }
    const schema = inputProperty('minComments') as SchemaNode & {
      minimum?: number;
      maximum?: number;
    };
    expect(schema.minimum).toBe(0);
    /** `.int()` advertises the safe-integer bound; no tighter cap is set. */
    expect(schema.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('sends minComments to the service with the dateRange of the issue example', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({
      query: '"postgres"',
      tags: 'story',
      dateRange: { start: '2026-01-01' },
      minComments: 300,
    });

    expect(result.isError).toBeFalsy();
    expect(sentParams()).toMatchObject({
      query: '"postgres"',
      tags: 'story',
      dateRange: { start: '2026-01-01' },
      minComments: 300,
    });
  });

  it.each(['comment', 'job'])(
    'fails tags %j with minComments before any upstream call, on both surfaces',
    async (tags) => {
      for (const minComments of [0, 300]) {
        const result = await callSearch({ query: 'rust', tags, minComments });
        const error = wireError(result);

        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.reason).toBe('min_comments_unscored_type');
        expect(error.message).toBe(
          `minComments cannot match tags "${tags}": ${tags} records carry no comment count, so any minComments excludes every one.`,
        );
        expect(error.data?.recovery?.hint).toMatch(/drop minComments/i);
        expect(contentText(result)).toContain('min_comments_unscored_type');
        expect(contentText(result)).toContain(error.message);
        expect(contentText(result)).toContain(error.data!.recovery!.hint!);
      }
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );

  it('points a min_comments_unscored_type caller at the types that carry a comment count', async () => {
    const result = await callSearch({ query: 'rust', tags: 'job', minComments: 300 });
    const hint = wireError(result).data?.recovery?.hint;

    expect(hint).toBe(
      'Drop minComments to search comments or jobs, or search a type with a comment count (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by comments.',
    );
    expect(contentText(result)).toContain(hint!);
  });

  it.each(['comment', 'job'])(
    'fails tags %j with minPoints and minComments as min_points_unscored_type, its hint naming both',
    async (tags) => {
      const result = await callSearch({ tags, minPoints: 10, minComments: 300 });
      const error = wireError(result);
      const declared = searchHn.errors!.find((e) => e.reason === 'min_points_unscored_type');

      expect(error.data?.reason).toBe('min_points_unscored_type');
      expect(error.message).toBe(
        `minPoints cannot match tags "${tags}": ${tags} records carry no points, so any minPoints excludes every one.`,
      );
      expect(error.data?.recovery?.hint).toBe(
        'Drop minPoints and minComments to search comments or jobs, or search a scored type (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by them.',
      );
      expect(declared!.recovery).toBe(
        'Drop minPoints to search comments or jobs, or search a scored type (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by points.',
      );
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['story'],
    ['poll'],
    ['ask_hn'],
    ['show_hn'],
    ['launch_hn'],
    ['front_page'],
    [undefined],
  ])('still sends minComments for tags %j', async (tags) => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ query: 'rust', ...(tags && { tags }), minComments: 0 });

    expect(result.isError).toBeFalsy();
    expect(sentParams().minComments).toBe(0);
  });

  it('runs { minComments: 300 } alone as a filter-only search, naming it among the filters to relax', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ minComments: 300 });
    const sc = structured(result);

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(sentParams()).not.toHaveProperty('query');
    expect(sentParams().minComments).toBe(300);
    expect(sc.notice).toBe('No items matched these filters: minComments. Relax or change them.');
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('names minComments right after minPoints in the relax sentence', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({
      query: 'postgres',
      tags: 'story',
      minPoints: 10,
      minComments: 300,
      dateRange: { start: '2026-01-01' },
    });

    expect(structured(result).notice).toBe(
      'Try broader keywords, or relax these filters: tags, minPoints, minComments, dateRange.',
    );
  });

  it('echoes minComments in criteria after minPoints, on both surfaces, as sent', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const result = await callSearch({ tags: 'story', minPoints: 10, minComments: 300 });
    const criteria = structured(result).criteria as Record<string, unknown>;

    expect(criteria).toStrictEqual({
      tags: 'story',
      minPoints: 10,
      minComments: 300,
      sort: 'relevance',
      count: 10,
      view: 'full',
    });
    expect(Object.keys(criteria).indexOf('minComments')).toBe(
      Object.keys(criteria).indexOf('minPoints') + 1,
    );
    expect(criteria.minComments).toBe(sentParams().minComments);
    expect(contentText(result)).toContain(
      '**criteria:** tags: story | minPoints: 10 | minComments: 300 | sort: relevance | count: 10 | view: full',
    );
  });

  it('echoes minComments: 0 rather than dropping it as unset', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ minComments: 0 });

    expect(structured(result).criteria).toMatchObject({ minComments: 0 });
    expect(contentText(result)).toContain('**criteria:** minComments: 0 | sort: relevance');
  });

  it('describes where minComments applies and what any value excludes', () => {
    const { description } = inputProperty('minComments');

    expect(description).toMatch(/stories and polls/);
    expect(description).toMatch(/ask_hn, show_hn, launch_hn, and front_page/);
    expect(description).toMatch(/comments, jobs, and poll options/);
    expect(description).toMatch(/excludes/);
    expect(description).toMatch(/"comment" or "job" is rejected/);
  });

  it('names minComments wherever the filters are listed', () => {
    const recovery = searchHn.errors!.find((e) => e.reason === 'missing_query_or_filter')!.recovery;

    expect(recovery).toContain('minPoints, minComments, or a dateRange bound');
    expect(inputProperty('query').description).toContain(
      'tags, author, storyId, parentId, minPoints, minComments, or a dateRange bound',
    );
    expect(searchHn.description).toMatch(/minimum comment count/);
  });
});

// ---------------------------------------------------------------------------
// #17 — terminal pages versus truncation
// ---------------------------------------------------------------------------

describe('hn_search_content pagination notices', () => {
  const fiveHits = Array.from({ length: 5 }, (_, i) => ({ ...storyHit, objectID: String(i + 1) }));

  it('keeps truncated/shown/cap on a page with more pages behind it', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: fiveHits, nbHits: 76, nbPages: 16, page: 0, hitsPerPage: 5 }),
    );

    const result = await callSearch({ query: 'rust', count: 5 });

    expect(structured(result)).toMatchObject({ truncated: true, shown: 5, cap: 5 });
  });

  it('names the next page and the count ceiling instead of the framework default', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: fiveHits, nbHits: 76, nbPages: 16, page: 0, hitsPerPage: 5 }),
    );

    const result = await callSearch({ query: 'rust', count: 5 });
    const notice = structured(result).notice as string;

    expect(notice).toBe(
      'Showing 5 of 76 hits (page 0 of 16). Pass count: 5, page: 1 for more, or keep page: 0 and raise count (max 1000).',
    );
    expect(notice).not.toContain('narrow with filters');
    expect(contentText(result)).toContain(notice);
  });

  it('drops the raise-count suggestion when count is already at its max', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => ({ ...storyHit, objectID: String(i + 1) }));
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: fifty, nbHits: 1000, nbPages: 20, page: 3, hitsPerPage: 50 }),
    );

    const result = await callSearch({ query: 'a', count: 50, page: 3 });
    const notice = structured(result).notice as string;

    expect(notice).toBe(
      joined(
        'Showing 50 of 1000 hits (page 3 of 20). Pass count: 50, page: 4 for more.',
        PREFIX_NONE_SENTENCE,
      ),
    );
  });

  it('reports the last page Algolia serves as terminal — no truncated, shown, or cap; the notice names the ceiling', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => ({ ...storyHit, objectID: String(i + 1) }));
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: fifty, nbHits: 2_261_745, nbPages: 20, page: 19, hitsPerPage: 50 }),
    );

    const result = await callSearch({ query: 'a', count: 50, page: 19 });
    const sc = structured(result);

    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('shown');
    expect(sc).not.toHaveProperty('cap');
    expect(sc.notice).toBe(
      joined(
        'Page 19 is the last page Algolia serves: a search returns at most 1,000 of its matches, and this one matches 2261745. Split it into narrower dateRange windows to reach the rest.',
        PREFIX_NONE_SENTENCE,
      ),
    );
    expect(contentText(result)).toContain(sc.notice as string);
    expect(contentText(result)).not.toContain('capped');
  });

  it('reports a single full page as terminal', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: fiveHits, nbHits: 5, nbPages: 1, page: 0, hitsPerPage: 5 }),
    );

    const sc = structured(await callSearch({ query: 'rust', count: 5 }));

    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('notice');
  });

  it('gives a page past the end an exhausted-page notice naming the last valid page', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [], nbHits: 9, nbPages: 2, page: 2, hitsPerPage: 5 }),
    );

    const result = await callSearch({
      query: 'lisp',
      tags: 'story',
      author: 'pg',
      count: 5,
      page: 2,
    });
    const sc = structured(result);
    const notice = sc.notice as string;

    expect(sc).toMatchObject({ totalHits: 9, totalPages: 2, page: 2 });
    expect(sc).not.toHaveProperty('truncated');
    expect(notice).toContain('Page 2 is past the last page');
    expect(notice).toContain('page: 1');
    expect(notice).not.toMatch(/broader keywords|relax these filters/);
    expect(contentText(result)).toContain(notice);
  });

  it('resets to page 0 when a page lies beyond the 1,000-hit ceiling and the last page is unknown', async () => {
    /** Past the ceiling Algolia answers nbHits 0 / nbPages 0, so the last valid page is unknown. */
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [], nbHits: 0, nbPages: 0, page: 20, hitsPerPage: 50 }),
    );

    const result = await callSearch({ query: 'a', count: 50, page: 20 });
    const notice = structured(result).notice as string;

    expect(notice).toContain('Page 20');
    expect(notice).toContain('1,000');
    expect(notice).toContain('page: 0');
    expect(notice).not.toMatch(/broader keywords|different terms/);
    expect(contentText(result)).toContain(notice);
  });

  it('keeps the relax-filters notice on a zero-match first page', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ query: 'zzzz', tags: 'story', page: 0 });

    expect(structured(result).notice).toBe('Try broader keywords, or relax these filters: tags.');
  });

  it('describes truncated as more pages remaining and notice as covering pagination', () => {
    const enrichment = searchHn.enrichment as Record<string, z.ZodType>;
    expect(enrichment.truncated!.description).toMatch(/more pages/i);
    expect(enrichment.notice!.description).not.toMatch(/Absent on non-empty result pages/);
  });
});

// ---------------------------------------------------------------------------
// Page levers name the count their page is counted in, so each works as written
// ---------------------------------------------------------------------------

describe('hn_search_content page levers', () => {
  /**
   * Algolia's paging over `total` matches whose hit ids are 1…total in rank
   * order: page p at count c holds hits p·c+1 … p·c+c of the first 1,000, a
   * page past the last holds none, and a page starting past the 1,000-hit
   * ceiling answers nbHits and nbPages 0.
   */
  function serveMatches(total: number) {
    const reachable = Array.from({ length: Math.min(total, 1000) }, (_, i) => ({
      ...storyHit,
      objectID: String(i + 1),
    }));
    mockSearch.mockImplementation(async (params) => {
      const { count, page } = params as { count: number; page: number };
      const start = page * count;
      if (start >= 1000) {
        return algoliaResponse({ nbHits: 0, nbPages: 0, page, hitsPerPage: count });
      }
      return algoliaResponse({
        hits: reachable.slice(start, start + count),
        nbHits: total,
        nbPages: Math.ceil(reachable.length / count),
        page,
        hitsPerPage: count,
      });
    });
  }

  const ids = (sc: Record<string, unknown>) =>
    (sc.hits as Array<{ id: number }>).map((hit) => hit.id);

  /** Hit ids from..to, inclusive. */
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => from + i);

  /** The original input without its paging arguments, which a lever replaces. */
  function withoutPaging(input: Record<string, unknown>): Record<string, unknown> {
    const { count: _count, page: _page, ...filters } = input;
    return filters;
  }

  /** The arguments a notice names before `label` (e.g. `count: 30, page: 1` before `for more`), as input. */
  function lever(notice: string, label: string): Record<string, number> {
    const named = new RegExp(`((?:count: \\d+, )?page: \\d+) ${label}`).exec(notice)?.[1];
    expect(named, `a "${label}" lever in: ${notice}`).toBeDefined();
    return Object.fromEntries(
      named!.split(', ').map((arg) => {
        const [name, value] = arg.split(': ');
        return [name!, Number(value)];
      }),
    );
  }

  it.each([
    [
      'count 30 on page 0',
      { count: 30 },
      'Showing 30 of 400 hits (page 0 of 14). Pass count: 30, page: 1 for more, or keep page: 0 and raise count (max 1000).',
    ],
    [
      'count 30 on a middle page',
      { count: 30, page: 2 },
      'Showing 30 of 400 hits (page 2 of 14). Pass count: 30, page: 3 for more.',
    ],
    [
      'the default count on page 0',
      {},
      'Showing 10 of 400 hits (page 0 of 40). Pass page: 1 for more, or keep page: 0 and raise count (max 1000).',
    ],
    [
      'the default count on a middle page',
      { page: 2 },
      'Showing 10 of 400 hits (page 2 of 40). Pass page: 3 for more.',
    ],
    [
      'count 10 passed explicitly',
      { count: 10, page: 2 },
      'Showing 10 of 400 hits (page 2 of 40). Pass page: 3 for more.',
    ],
    [
      'count 50 on page 0',
      { count: 50 },
      'Showing 50 of 400 hits (page 0 of 8). Pass count: 50, page: 1 for more, or keep page: 0 and raise count (max 1000).',
    ],
    [
      'count 100 on page 0',
      { count: 100 },
      'Showing 100 of 400 hits (page 0 of 4). Pass count: 100, page: 1 for more, or keep page: 0 and raise count (max 1000).',
    ],
  ])(
    'names the next page after %s, with the count it is counted in',
    async (_label, paging, notice) => {
      serveMatches(400);

      const result = await callSearch({ query: 'rust', ...paging });

      expect(structured(result).notice).toBe(notice);
      expect(contentText(result)).toContain(notice);
    },
  );

  it.each([
    [
      'past the end at count 30',
      120,
      { count: 30, page: 9 },
      'Page 9 is past the last page of results (120 hits across 4 pages). Pass count: 30, page: 3 for the last page, or count: 30, page: 0 to start over.',
    ],
    [
      'past the end at the default count',
      120,
      { page: 20 },
      'Page 20 is past the last page of results (120 hits across 12 pages). Pass page: 11 for the last page, or page: 0 to start over.',
    ],
    [
      'past the end of a one-page search at count 30',
      20,
      { count: 30, page: 2 },
      'Page 2 is past the last page of results (20 hits across 1 page). Pass count: 30, page: 0 for that page.',
    ],
    [
      'past the 1,000-hit ceiling at count 30',
      2000,
      { count: 30, page: 40 },
      'Page 40 is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass count: 30, page: 0 to start over; if that also returns nothing, the search itself matches nothing.',
    ],
  ])(
    'names every lever on a page %s with the count it is counted in',
    async (_label, total, paging, notice) => {
      serveMatches(total);

      const result = await callSearch({ query: 'rust', ...paging });

      expect(structured(result).notice).toBe(notice);
      expect(contentText(result)).toContain(notice);
    },
  );

  it.each([
    ['count 30 on page 0', { count: 30 }],
    ['count 30 on a middle page', { count: 30, page: 2 }],
    ['the default count on page 0', {}],
    ['the default count on a middle page', { page: 2 }],
    ['count at the cap', { count: 50 }],
    ['count above the cap', { count: 100 }],
  ])(
    'the next-page lever after %s, sent as written, continues at the first hit not yet returned',
    async (_label, paging) => {
      serveMatches(400);
      const original = { query: 'rust', tags: 'story', ...paging };

      const first = structured(await callSearch(original));
      const next = structured(
        await callSearch({
          ...withoutPaging(original),
          ...lever(first.notice as string, 'for more'),
        }),
      );

      const seen = ids(first);
      const last = seen.at(-1)!;
      expect(ids(next)).toStrictEqual(range(last + 1, last + seen.length));
      expect(mockSearch.mock.calls[1]![0]).toMatchObject({ query: 'rust', tags: 'story' });
    },
  );

  it.each([
    ['count 30', { count: 30 }],
    ['the default count', {}],
  ])(
    'the raise-count alternative after %s on page 0, sent as written, keeps every hit already returned',
    async (_label, paging) => {
      serveMatches(400);
      const original = { query: 'rust', ...paging };

      const first = structured(await callSearch(original));
      const alternative = /or keep page: (\d+) and raise count \(max (\d+)\)/.exec(
        first.notice as string,
      );
      expect(alternative, `a raise-count alternative in: ${first.notice}`).not.toBeNull();
      const raised = structured(
        await callSearch({
          ...withoutPaging(original),
          page: Number(alternative![1]),
          count: Number(alternative![2]),
        }),
      );

      expect(ids(raised)).toStrictEqual(range(1, 400));
      expect(ids(raised).slice(0, ids(first).length)).toStrictEqual(ids(first));
    },
  );

  it.each([
    ['past the end', 'for the last page', 120, { count: 30, page: 9 }, range(91, 120)],
    ['past the end', 'to start over', 120, { count: 30, page: 9 }, range(1, 30)],
    [
      'past the end of a one-page search',
      'for that page',
      20,
      { count: 30, page: 2 },
      range(1, 20),
    ],
    ['past the 1,000-hit ceiling', 'to start over', 2000, { count: 30, page: 40 }, range(1, 30)],
  ])(
    'on a page %s, the "%s" lever sent as written serves its page at the same count',
    async (_where, label, total, paging, expected) => {
      serveMatches(total);
      const original = { query: 'rust', ...paging };

      const past = structured(await callSearch(original));
      const followed = structured(
        await callSearch({ ...withoutPaging(original), ...lever(past.notice as string, label) }),
      );

      expect(ids(followed)).toStrictEqual(expected);
      expect(followed.criteria).toMatchObject({ count: 30 });
    },
  );
});

// ---------------------------------------------------------------------------
// Notice sentences in full, so a notice is asserted as exactly the sentences it joins
// ---------------------------------------------------------------------------

const droppedSentence = (prefix: string) =>
  `The leading \`${prefix}\` was dropped from the query, so the URL matches submissions under either scheme, with or without www.`;
const FRAGMENTS_SENTENCE =
  'Submissions often omit #fragments and tracking parameters such as utm_source; search the URL without them.';
const FRONT_PAGE_SENTENCE =
  'front_page matches only the stories on the HN front page right now (about 30), never past front pages; for an earlier window, search tags "story" with dateRange and minPoints instead.';
const AUTHOR_CASE_SENTENCE =
  "author must match the username's exact HN casing; hn_get_user answers user_not_found for a mis-cased name.";
const STORY_ID_SENTENCE =
  "storyId must be a story or poll root id — take it from hits[].storyId, a poll hit's own id (poll hits carry no storyId), or hn_get_thread: the root item's id, or its item.storyId when the root is a comment. A comment id matches nothing.";
const PARENT_ID_SENTENCE =
  'parentId takes a story, poll, or comment id and matches its direct replies only, never replies to replies; for every comment in a discussion, pass storyId with tags "comment" instead.';
const cappedSentence = (page: number, total: string) =>
  `Page ${page} is the last page Algolia serves: a search returns at most 1,000 of its matches, and this one matches ${total}. Split it into narrower dateRange windows to reach the rest.`;
/** Each takes its values already written as code spans, so an expectation spells its backticks out. */
const otherSpellingSentence = (span: string) =>
  `Algolia matches a URL's percent-encoded and plain spellings separately; search ${span} too to reach any submission stored under the other spelling.`;
const hyphenSentence = (span: string) =>
  `The hyphen in ${span} was dropped from the query, so the word after it is searched for; to exclude a word, put a space before its -.`;
const hyphensSentence = (spans: string) =>
  `The hyphens in ${spans} were dropped from the query, so the word after each is searched for; to exclude a word, put a space before its -.`;
const PREFIX_NONE_SENTENCE =
  'Prefix matching was turned off for this search because the query ends in a single letter, so it matches that letter as a word rather than every word starting with it; typo tolerance stayed on.';
const compoundNoticeSentence = (spans: string, sep: string, quoted: string, plural = false) =>
  `Algolia splits ${spans} on ${sep} and matches ${plural ? 'their' : 'its'} parts anywhere in the record rather than adjacent; quote ${plural ? 'them' : 'it'} as ${quoted} to match those words as a phrase (punctuation is still not matched literally).`;
const OR_NOTICE_SENTENCE =
  'Algolia has no Boolean operators, so `OR` was searched as a required word; run one search per alternative instead.';
const AND_NOTICE_SENTENCE =
  'Algolia has no Boolean operators, so `AND` was searched as a required word; omit it instead, since every term is already required.';
const NOT_NOTICE_SENTENCE =
  'Algolia has no Boolean operators, so `NOT` was searched as a required word; put `-` directly before the word to exclude instead.';
const exclusionSentence = (span: string, quoted: string) =>
  `Algolia excluded ${span} from the search, so no hit contains the word or phrase after the -; to search for it instead, quote it as ${quoted}.`;
const exclusionsSentence = (spans: string, quoted: string) =>
  `Algolia excluded ${spans} from the search, so no hit contains the word or phrase after each -; to search for one instead, quote it as ${quoted}.`;
const phraseExclusionSentence = (span: string) =>
  `Algolia read ${span} as a phrase or host to exclude, and a search that excludes one matches nothing: to drop the hits that hold it, put - before each of its words, which drops every hit holding any one of them; to search for it instead, quote it as ${span}.`;
const phraseExclusionsSentence = (spans: string, quoted: string) =>
  `Algolia read ${spans} as phrases or hosts to exclude, and a search that excludes one matches nothing: to drop the hits that hold one, put - before each of its words, which drops every hit holding any one of them; to search for one instead, quote it as ${quoted}.`;
const joined = (...sentences: string[]) => sentences.join(' ');

// ---------------------------------------------------------------------------
// The one notice: page state first, then cause sentences in input order
// ---------------------------------------------------------------------------

describe('composeSearchNotice', () => {
  /** Every input that can call for a sentence, set at once. */
  const everyCause = {
    query: 'example.com/a',
    droppedPrefix: 'https://www.',
    urlAlone: true,
    otherSpelling: 'example.com/%C3%BC',
    droppedHyphens: [{ excerpt: '/-a', index: 11 }],
    prefixNone: true,
    compounds: ['AT&T'],
    booleanOperators: ['OR'] as const,
    excludedTerms: ['-rf'],
    tags: 'front_page',
    author: 'someone',
    storyId: 8863,
    parentId: 8863,
    dateRange: { start: '2026-10-01' },
    count: 5,
  };

  /** The query-level sentences in exact composition order after droppedPrefix (and fragment hint). */
  const queryRewrites = [
    otherSpellingSentence('`example.com/%C3%BC`'),
    hyphenSentence('`/-a`'),
    PREFIX_NONE_SENTENCE,
    compoundNoticeSentence('`AT&T`', '&', '`"AT&T"`'),
    OR_NOTICE_SENTENCE,
    exclusionSentence('`-rf`', '`"-rf"`'),
  ];

  it('opens an empty first page with the relax text, then every cause in input order', () => {
    const notice = composeSearchNotice({
      ...everyCause,
      shown: 0,
      page: 0,
      totalHits: 0,
      totalPages: 0,
    });

    expect(notice).toBe(
      joined(
        'Try broader keywords, or relax these filters: tags, author, storyId, parentId, dateRange.',
        droppedSentence('https://www.'),
        FRAGMENTS_SENTENCE,
        ...queryRewrites,
        FRONT_PAGE_SENTENCE,
        AUTHOR_CASE_SENTENCE,
        STORY_ID_SENTENCE,
        PARENT_ID_SENTENCE,
      ),
    );
  });

  it('opens a page with more behind it with the next-page guidance', () => {
    const notice = composeSearchNotice({
      ...everyCause,
      shown: 5,
      page: 0,
      totalHits: 12,
      totalPages: 3,
    });

    expect(notice).toBe(
      joined(
        'Showing 5 of 12 hits (page 0 of 3). Pass count: 5, page: 1 for more, or keep page: 0 and raise count (max 1000).',
        droppedSentence('https://www.'),
        ...queryRewrites,
        FRONT_PAGE_SENTENCE,
      ),
    );
  });

  it('opens the last page of a capped search with the ceiling', () => {
    const notice = composeSearchNotice({
      ...everyCause,
      shown: 5,
      page: 199,
      totalHits: 1142,
      totalHitsExact: true,
      totalPages: 200,
    });

    expect(notice).toBe(
      joined(
        cappedSentence(199, '1142'),
        droppedSentence('https://www.'),
        ...queryRewrites,
        FRONT_PAGE_SENTENCE,
      ),
    );
  });

  it('opens a page past the end with the last valid page', () => {
    const notice = composeSearchNotice({
      ...everyCause,
      shown: 0,
      page: 4,
      totalHits: 12,
      totalPages: 3,
    });

    expect(notice).toBe(
      joined(
        'Page 4 is past the last page of results (12 hits across 3 pages). Pass count: 5, page: 2 for the last page, or count: 5, page: 0 to start over.',
        droppedSentence('https://www.'),
        ...queryRewrites,
        FRONT_PAGE_SENTENCE,
      ),
    );
  });

  it('names one lever for a page past the end of a one-page search, where the last page is page 0', () => {
    const notice = composeSearchNotice({
      query: 'rust',
      count: 5,
      shown: 0,
      page: 2,
      totalHits: 4,
      totalPages: 1,
    });

    expect(notice).toBe(
      'Page 2 is past the last page of results (4 hits across 1 page). Pass count: 5, page: 0 for that page.',
    );
  });

  it('carries cause sentences alone on an uncapped last page', () => {
    const notice = composeSearchNotice({
      ...everyCause,
      shown: 3,
      page: 0,
      totalHits: 3,
      totalPages: 1,
    });

    expect(notice).toBe(
      joined(droppedSentence('https://www.'), ...queryRewrites, FRONT_PAGE_SENTENCE),
    );
  });

  it('returns undefined when nothing applies', () => {
    expect(
      composeSearchNotice({
        query: 'rust',
        count: 5,
        shown: 3,
        page: 0,
        totalHits: 3,
        totalPages: 1,
      }),
    ).toBeUndefined();
  });

  it('adds the fragment hint for a URL alone without a dropped prefix on an empty first page, before otherSpelling', () => {
    const notice = composeSearchNotice({
      query: 'en.wikipedia.org/wiki/Zürich',
      urlAlone: true,
      otherSpelling: 'en.wikipedia.org/wiki/Z%C3%BCrich',
      count: 10,
      shown: 0,
      page: 0,
      totalHits: 0,
      totalPages: 0,
    });

    expect(notice).toBe(
      joined(
        'Try broader keywords or different terms.',
        FRAGMENTS_SENTENCE,
        otherSpellingSentence('`en.wikipedia.org/wiki/Z%C3%BCrich`'),
      ),
    );
  });

  it('omits the fragment hint for a URL alone on a non-empty page or past page 0', () => {
    expect(
      composeSearchNotice({
        query: 'paulgraham.com/greatwork.html',
        urlAlone: true,
        count: 10,
        shown: 1,
        page: 0,
        totalHits: 1,
        totalPages: 1,
      }),
    ).toBeUndefined();

    expect(
      composeSearchNotice({
        query: 'paulgraham.com/greatwork.html',
        urlAlone: true,
        count: 10,
        shown: 0,
        page: 2,
        totalHits: 5,
        totalPages: 1,
      }),
    ).toBe(
      'Page 2 is past the last page of results (5 hits across 1 page). Pass page: 0 for that page.',
    );
  });

  it('formats compound advice for &, /, and mixed separators', () => {
    const base = { count: 10, shown: 1, page: 0, totalHits: 1, totalPages: 1 };
    expect(composeSearchNotice({ ...base, query: 'AT&T', compounds: ['AT&T'] })).toBe(
      compoundNoticeSentence('`AT&T`', '&', '`"AT&T"`'),
    );
    expect(composeSearchNotice({ ...base, query: 'I/O', compounds: ['I/O'] })).toBe(
      compoundNoticeSentence('`I/O`', '/', '`"I/O"`'),
    );
    expect(composeSearchNotice({ ...base, query: 'AT&T I/O', compounds: ['AT&T', 'I/O'] })).toBe(
      compoundNoticeSentence('`AT&T` and `I/O`', '& and /', '`"AT&T"` and `"I/O"`', true),
    );
  });

  it('formats Boolean operator notices for single and combined operators', () => {
    const base = { count: 10, shown: 1, page: 0, totalHits: 1, totalPages: 1 };
    expect(composeSearchNotice({ ...base, query: 'a OR b', booleanOperators: ['OR'] })).toBe(
      OR_NOTICE_SENTENCE,
    );
    expect(composeSearchNotice({ ...base, query: 'a AND b', booleanOperators: ['AND'] })).toBe(
      AND_NOTICE_SENTENCE,
    );
    expect(composeSearchNotice({ ...base, query: 'NOT b', booleanOperators: ['NOT'] })).toBe(
      NOT_NOTICE_SENTENCE,
    );
    expect(
      composeSearchNotice({
        ...base,
        query: 'rust AND NOT zig',
        booleanOperators: ['AND', 'NOT'],
      }),
    ).toBe(
      'Algolia has no Boolean operators, so `AND` and `NOT` were searched as required words; for `AND`, omit it (every term is already required); for `NOT`, put `-` directly before the word to exclude.',
    );
    expect(
      composeSearchNotice({
        ...base,
        query: 'a OR b AND NOT c',
        booleanOperators: ['OR', 'AND', 'NOT'],
      }),
    ).toBe(
      'Algolia has no Boolean operators, so `OR`, `AND`, and `NOT` were searched as required words; for `OR`, run one search per alternative; for `AND`, omit it (every term is already required); for `NOT`, put `-` directly before the word to exclude.',
    );
  });
});

// ---------------------------------------------------------------------------
// #34 — estimated totals and capped coverage
// ---------------------------------------------------------------------------

describe('hn_search_content totals and capped coverage', () => {
  const pageOf = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ ...storyHit, objectID: String(i + 1) }));

  /** The two exactness flags as Algolia sends them on one response. */
  const exactCount = { exhaustiveNbHits: true, exhaustive: { nbHits: true, typo: true } };
  const estimatedCount = { exhaustiveNbHits: false, exhaustive: { nbHits: false, typo: true } };

  /**
   * Response metadata captured live: a one-day `tags=story` window counts 1,142
   * hits exactly, and 50 per page reaches 20 pages, the last of them full.
   */
  const oneDayStories = { nbHits: 1142, nbPages: 20, hitsPerPage: 50, ...exactCount };

  it.each([
    ['exhaustive.nbHits true', { exhaustive: { nbHits: true } }, true],
    ['exhaustive.nbHits false', { exhaustive: { nbHits: false } }, false],
    ['exhaustiveNbHits alone, true', { exhaustiveNbHits: true }, true],
    ['exhaustiveNbHits alone, false', { exhaustiveNbHits: false }, false],
    [
      'exhaustive.nbHits over a disagreeing exhaustiveNbHits',
      { exhaustive: { nbHits: false }, exhaustiveNbHits: true },
      false,
    ],
  ])('reports totalHitsExact from %s on both surfaces', async (_label, flags, expected) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: pageOf(5), nbHits: 5, nbPages: 1, ...flags }),
    );

    const result = await callSearch({ query: 'rust' });

    expect(structured(result).totalHitsExact).toBe(expected);
    expect(contentText(result)).toContain(`**totalHitsExact:** ${expected}`);
  });

  it('omits totalHitsExact when Algolia sends neither flag', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: pageOf(5), nbHits: 5, nbPages: 1 }));

    const result = await callSearch({ query: 'rust' });

    expect(structured(result)).not.toHaveProperty('totalHitsExact');
    expect(contentText(result)).not.toContain('totalHitsExact');
  });

  it('omits totalHitsExact and reachableHits past the ceiling, where Algolia reports an exact 0', async () => {
    /** Captured live: page 20 at 50 per page of `tags=story`. */
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [],
        nbHits: 0,
        nbPages: 0,
        page: 20,
        hitsPerPage: 50,
        ...exactCount,
      }),
    );

    const result = await callSearch({ tags: 'story', count: 50, page: 20 });
    const sc = structured(result);

    expect(sc).not.toHaveProperty('totalHitsExact');
    expect(sc).not.toHaveProperty('reachableHits');
    expect(sc.notice).toBe(
      'Page 20 is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass count: 50, page: 0 to start over; if that also returns nothing, the search itself matches nothing.',
    );
    expect(contentText(result)).not.toContain('totalHitsExact');
  });

  it('keeps totalHitsExact on an exact zero-match first page', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ ...exactCount }));

    const sc = structured(await callSearch({ tags: 'poll', author: 'nobody' }));

    expect(sc.totalHitsExact).toBe(true);
  });

  it.each([
    ['the first page', 0, 50],
    ['a middle page', 7, 50],
    ['the last page', 19, 50],
  ])('reports reachableHits 1000 on %s of a search past the ceiling', async (_label, page, n) => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: pageOf(n), page, ...oneDayStories }));

    const result = await callSearch({
      tags: 'story',
      dateRange: { start: '2026-10-01', end: '2026-10-02' },
      count: 50,
      page,
    });

    expect(structured(result).reachableHits).toBe(1000);
    expect(contentText(result)).toContain('**reachableHits:** 1000');
  });

  it.each([
    ['exactly 1,000 hits', 1000, 20, 19, 50],
    ['327 hits', 327, 7, 6, 27],
  ])(
    'omits reachableHits when every hit is reachable (%s)',
    async (_label, nbHits, nbPages, page, n) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: pageOf(n), nbHits, nbPages, page, hitsPerPage: 50, ...exactCount }),
      );

      const result = await callSearch({ query: 'lisp', count: 50, page });

      expect(structured(result)).not.toHaveProperty('reachableHits');
      expect(contentText(result)).not.toContain('reachableHits');
    },
  );

  it('gives the last page of a capped search a ceiling notice, and no truncated, shown, or cap', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: pageOf(50), page: 19, ...oneDayStories }));

    const result = await callSearch({
      tags: 'story',
      dateRange: { start: '2026-10-01', end: '2026-10-02' },
      count: 50,
      page: 19,
    });
    const sc = structured(result);
    const notice = sc.notice as string;

    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('shown');
    expect(sc).not.toHaveProperty('cap');
    expect(notice).toBe(cappedSentence(19, '1142'));
    expect(contentText(result)).toContain(notice);
  });

  it('reads the capped total as "about N" when it is an estimate', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: pageOf(50),
        nbHits: 45_558_372,
        nbPages: 20,
        page: 19,
        hitsPerPage: 50,
        ...estimatedCount,
      }),
    );

    const notice = structured(await callSearch({ tags: 'story', count: 50, page: 19 }))
      .notice as string;

    expect(notice).toBe(cappedSentence(19, 'about 45558372'));
  });

  it('treats a page straddling the ceiling as the last page of a capped search', async () => {
    /** Captured live: page 333 at 3 per page returns only the 1,000th hit. */
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: pageOf(1),
        nbHits: 45_559_886,
        nbPages: 334,
        page: 333,
        hitsPerPage: 3,
        ...estimatedCount,
      }),
    );

    const sc = structured(await callSearch({ tags: 'story', count: 3, page: 333 }));

    expect(sc).not.toHaveProperty('truncated');
    expect(sc.reachableHits).toBe(1000);
    expect(sc.notice).toBe(cappedSentence(333, 'about 45559886'));
  });

  it('reads next-page guidance as "of about N" when totalHits is an estimate', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: pageOf(50),
        nbHits: 45_558_373,
        nbPages: 20,
        page: 0,
        hitsPerPage: 50,
        ...estimatedCount,
      }),
    );

    const result = await callSearch({ tags: 'story', count: 50 });
    const sc = structured(result);

    expect(sc).toMatchObject({ truncated: true, shown: 50, cap: 50 });
    expect(sc.notice).toBe(
      'Showing 50 of about 45558373 hits (page 0 of 20). Pass count: 50, page: 1 for more, or keep page: 0 and raise count (max 1000).',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it.each([
    ['exact', exactCount],
    ['unreported', {}],
  ])('keeps next-page guidance as "of N" when exactness is %s', async (_label, flags) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: pageOf(5), nbHits: 76, nbPages: 16, hitsPerPage: 5, ...flags }),
    );

    const sc = structured(await callSearch({ query: 'rust', count: 5 }));

    expect(sc.notice).toBe(
      'Showing 5 of 76 hits (page 0 of 16). Pass count: 5, page: 1 for more, or keep page: 0 and raise count (max 1000).',
    );
  });

  it('leaves an uncapped last page with no notice and no reachableHits', async () => {
    /** Captured live: `lisp` by `pg`, page 6 at 50 per page, counted as an estimate. */
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: pageOf(27),
        nbHits: 327,
        nbPages: 7,
        page: 6,
        hitsPerPage: 50,
        ...estimatedCount,
      }),
    );

    const result = await callSearch({ query: 'lisp', author: 'pg', count: 50, page: 6 });
    const sc = structured(result);

    expect(sc).not.toHaveProperty('notice');
    expect(sc).not.toHaveProperty('reachableHits');
    expect(sc.totalHitsExact).toBe(false);
  });

  it('describes totalHits as possibly estimated and the 1,000-hit reach', () => {
    const enrichment = searchHn.enrichment as Record<string, z.ZodType>;
    expect(enrichment.totalHits!.description).toMatch(/estimate/i);
    expect(enrichment.totalHits!.description).toContain('totalHitsExact');
    expect(enrichment.totalHitsExact!.description).toMatch(/estimate/i);
    expect(enrichment.reachableHits!.description).toContain('1,000');
    expect(enrichment.totalPages!.description).toContain('1,000');
    expect(enrichment.notice!.description).not.toMatch(
      /Absent on the last page of a non-empty result/,
    );
  });
});

// ---------------------------------------------------------------------------
// #38 — URL queries searched without their scheme and www.
// ---------------------------------------------------------------------------

describe('hn_search_content URL queries', () => {
  /** The 11 stories the scheme-less form matched live, led by the 1,008-point 36550615. */
  const greatWorkIds = [
    36550615, 49132289, 36550665, 36823638, 36569962, 45095262, 36733189, 43125047, 36759822,
    46780410, 46497378,
  ];
  const greatWorkHits = greatWorkIds.map((id) => ({
    ...storyHit,
    objectID: String(id),
    title: 'How to Do Great Work',
    url: 'http://paulgraham.com/greatwork.html',
  }));

  it.each([
    'https://www.paulgraham.com/greatwork.html',
    'http://www.paulgraham.com/greatwork.html',
  ])('searches %j without its scheme and www., and says so on both surfaces', async (query) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: greatWorkHits, nbHits: 11, nbPages: 1, page: 0 }),
    );

    const result = await callSearch({ query, tags: 'story' });
    const sc = structured(result);
    const notice = sc.notice as string;

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'paulgraham.com/greatwork.html', tags: 'story' }),
      expect.anything(),
    );
    expect(sc.query).toBe('paulgraham.com/greatwork.html');
    expect((sc.hits as { id: number }[]).map((h) => h.id)).toEqual(greatWorkIds);
    expect(contentText(result)).toContain('## "paulgraham.com/greatwork.html" — search results');
    expect(notice).toBe(droppedSentence(query.slice(0, query.indexOf('paulgraham'))));
    expect(contentText(result)).toContain(notice);
  });

  it('keeps the path and query string of a rewritten URL', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    await callSearch({ query: 'https://www.youtube.com/watch?v=4e0fRKHG7Hk' });

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'youtube.com/watch?v=4e0fRKHG7Hk' }),
      expect.anything(),
    );
  });

  it.each(['https://x.com is down', 'http server rust', 'https://', 'www.'])(
    'searches %j as typed, with no rewrite notice',
    async (query) => {
      mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

      const result = await callSearch({ query });
      const sc = structured(result);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query }),
        expect.anything(),
      );
      expect(sc.query).toBe(query);
      expect(sc).not.toHaveProperty('notice');
    },
  );

  it('searches "HTTP/2" as typed without URL rewriting, emitting compound advice only', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'http 2' }),
    );

    const sc = structured(await callSearch({ query: 'HTTP/2' }));

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'HTTP/2' }),
      expect.anything(),
    );
    expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('urlAlone');
    expect(sc.query).toBe('HTTP/2');
    expect(sc.notice).toBe(compoundNoticeSentence('`HTTP/2`', '/', '`"HTTP/2"`'));
  });

  it('adds the fragment and tracking-parameter hint to a zero-hit first page, after the page state', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({
      query: 'https://paulgraham.com/greatwork.html#notes',
      tags: 'story',
    });
    const notice = structured(result).notice as string;

    expect(notice).toBe(
      joined(
        'Try broader keywords, or relax these filters: tags.',
        droppedSentence('https://'),
        FRAGMENTS_SENTENCE,
      ),
    );
    expect(contentText(result)).toContain(notice);
  });

  it('adds the fragment hint to a zero-hit first page of a host-first URL alone, on both surfaces', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ query: 'paulgraham.com/greatwork.html#notes' });
    const notice = structured(result).notice as string;

    expect(notice).toBe(joined('Try broader keywords or different terms.', FRAGMENTS_SENTENCE));
    expect(contentText(result)).toContain(notice);
  });

  it('orders the fragment hint before otherSpelling on an empty first page of a host-first URL', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ parsedQuery: 'x' }));

    const result = await callSearch({ query: 'en.wikipedia.org/wiki/Zürich' });
    const notice = structured(result).notice as string;

    expect(notice).toBe(
      joined(
        'Try broader keywords or different terms.',
        FRAGMENTS_SENTENCE,
        otherSpellingSentence('`en.wikipedia.org/wiki/Z%C3%BCrich`'),
      ),
    );
    expect(contentText(result)).toContain(notice);
  });

  it.each([
    'rust',
    'zeux.io',
    'https://',
    'http://',
    'www.',
    'https://www.',
    '"paulgraham.com/greatwork.html#notes"',
    'paulgraham.com/greatwork.html notes',
  ])('leaves the fragment hint off a zero-hit first page of non-URL query %j', async (query) => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const notice = structured(await callSearch({ query })).notice as string;

    expect(notice).toBe('Try broader keywords or different terms.');
  });

  it('omits the fragment hint for a host-first URL on a non-empty page and on page > 0', async () => {
    mockSearch.mockResolvedValueOnce(
      algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, page: 0 }),
    );
    const nonEmpty = structured(await callSearch({ query: 'paulgraham.com/greatwork.html#notes' }));
    expect(nonEmpty).not.toHaveProperty('notice');

    mockSearch.mockResolvedValueOnce(algoliaResponse({ nbHits: 1, nbPages: 1, page: 2 }));
    const pastEnd = structured(
      await callSearch({ query: 'paulgraham.com/greatwork.html#notes', page: 2 }),
    ).notice as string;
    expect(pastEnd).toBe(
      'Page 2 is past the last page of results (1 hits across 1 page). Pass page: 0 for that page.',
    );
  });

  it.each([
    ['https://arxiv.org/abs/2303.08774', 'arxiv.org/abs/2303.08774'],
    ['http://zeux.io', 'zeux.io'],
    ['www.rfc-editor.org/rfc/rfc9110', 'rfc-editor.org/rfc/rfc9110'],
    ['HTTPS://WWW.PaulGraham.com/greatwork.html', 'PaulGraham.com/greatwork.html'],
    ['arxiv.org/abs/2303.08774', 'arxiv.org/abs/2303.08774'],
    ['en.wikipedia.org/wiki/Zig', 'en.wikipedia.org/wiki/Zig'],
    ['openai.com/o1', 'openai.com/o1'],
    ['https://www.youtube.com/watch?v=-TLCGUpoD6c', 'youtube.com/watch?v=TLCGUpoD6c'],
  ])('forwards urlAlone: true to hn.search for URL alone %j', async (query, sent) => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const sc = structured(await callSearch({ query, tags: 'story' }));

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: sent, urlAlone: true }),
      expect.anything(),
    );
    expect(sc.criteria).not.toHaveProperty('urlAlone');
  });

  it.each([
    'rust',
    'zeux.io',
    'https://',
    'http://',
    'www.',
    'https://www.',
    '"https://arxiv.org/abs/2303.08774"',
    'https://arxiv.org/abs/2303.08774 notes',
  ])('omits urlAlone from hn.search params for non-URL query %j', async (query) => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    await callSearch({ query });

    expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('urlAlone');
  });

  it('sends typoTolerance=false and queryType=prefixNone through the real service for URL lookups on both sort modes, and omits them for non-URLs', async () => {
    vi.mocked(getHnService).mockReturnValue(new HnService(1));
    const requests: URL[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        requests.push(new URL(url));
        return Response.json(
          algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'x' }),
        );
      }),
    );

    try {
      await callSearch({
        query: 'https://en.wikipedia.org/wiki/Zig',
        searchIn: ['url'],
        tags: 'story',
        sort: 'relevance',
      });
      await callSearch({
        query: 'en.wikipedia.org/wiki/Zig',
        searchIn: ['url'],
        tags: 'story',
        sort: 'date',
      });
      await callSearch({ query: 'zeux.io', tags: 'story' });
      await callSearch({ query: 'https://', tags: 'story' });

      expect(requests).toHaveLength(4);
      expect(requests[0]!.pathname).toBe('/api/v1/search');
      expect(requests[0]!.searchParams.get('query')).toBe('en.wikipedia.org/wiki/Zig');
      expect(requests[0]!.searchParams.get('typoTolerance')).toBe('false');
      expect(requests[0]!.searchParams.get('queryType')).toBe('prefixNone');

      expect(requests[1]!.pathname).toBe('/api/v1/search_by_date');
      expect(requests[1]!.searchParams.get('query')).toBe('en.wikipedia.org/wiki/Zig');
      expect(requests[1]!.searchParams.get('typoTolerance')).toBe('false');
      expect(requests[1]!.searchParams.get('queryType')).toBe('prefixNone');

      expect(requests[2]!.searchParams.has('typoTolerance')).toBe(false);
      expect(requests[2]!.searchParams.has('queryType')).toBe(false);

      expect(requests[3]!.searchParams.has('typoTolerance')).toBe(false);
      expect(requests[3]!.searchParams.has('queryType')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('puts next-page guidance before the rewrite disclosure', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: greatWorkHits.slice(0, 3), nbHits: 11, nbPages: 4, page: 0 }),
    );

    const sc = structured(
      await callSearch({ query: 'https://www.paulgraham.com/greatwork.html', count: 3 }),
    );
    const notice = sc.notice as string;

    expect(sc).toMatchObject({ truncated: true, shown: 3, cap: 3 });
    expect(notice).toBe(
      joined(
        'Showing 3 of 11 hits (page 0 of 4). Pass count: 3, page: 1 for more, or keep page: 0 and raise count (max 1000).',
        droppedSentence('https://www.'),
      ),
    );
  });

  it('discloses the rewrite on a page past the end, after the page state', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ nbHits: 11, nbPages: 1, page: 3 }));

    const notice = structured(
      await callSearch({ query: 'www.paulgraham.com/greatwork.html', page: 3 }),
    ).notice as string;

    expect(notice).toBe(
      joined(
        'Page 3 is past the last page of results (11 hits across 1 page). Pass page: 0 for that page.',
        droppedSentence('www.'),
      ),
    );
  });

  it('describes the URL rewrite on the query input and output', () => {
    const description = inputProperty('query').description!;
    expect(description).toMatch(/URL alone/);
    expect(description).toMatch(/http:\/\/, https:\/\/, or www\./);
    const output = (searchHn.output.shape.query as z.ZodType).description!;
    expect(output).toMatch(/scheme/);
  });
});

// ---------------------------------------------------------------------------
// #83–#86 — the query as sent: paired typographic quotes as ", hyphens glued to
// punctuation dropped, a URL's other spelling offered, and the 512-byte limit
// checked before searching. The value tables live at prepareQuery's seam
// (search-query.test.ts); these prove the wiring, one case per branch side.
// ---------------------------------------------------------------------------

describe('hn_search_content query preparation', () => {
  const sentQuery = () => (mockSearch.mock.calls[0]![0] as { query?: string }).query;

  /** The code spans a CommonMark parse reads from the notice line of content[]. */
  function noticeSpans(result: ToolResult): string[] {
    const notice = structured(result).notice as string;
    const line = contentText(result)
      .split('\n')
      .find((l) => l === `> ${notice}`);
    expect(line, 'the notice, quoted on one line of content[]').toBeDefined();
    return readCodeSpans(line!.slice(2));
  }

  describe('query_too_long (#86)', () => {
    const RECOVERY =
      'Search a few distinctive words from query instead, or a URL without its query string.';

    it.each([
      ['513 ASCII letters', 'a'.repeat(513), 513],
      ['257 é', 'é'.repeat(257), 514],
      ['509 letters and a 4-byte character', `${'a'.repeat(509)}😀`, 513],
    ])(
      'rejects %s before any request, naming its length and the limit on both surfaces',
      async (_label, query, bytes) => {
        const result = await callSearch({ query });
        const error = wireError(result);

        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.reason).toBe('query_too_long');
        expect(error.message).toBe(
          `query would reach the search index as ${bytes} bytes of UTF-8, over its 512-byte limit.`,
        );
        expect(error.data?.recovery?.hint).toBe(RECOVERY);
        expect(contentText(result)).toContain(error.message);
        expect(contentText(result)).toContain(RECOVERY);
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['512 ASCII letters', 'a'.repeat(512), 'a'.repeat(512)],
      ['256 é', 'é'.repeat(256), 'é'.repeat(256)],
      ['508 letters and a 4-byte character', `${'a'.repeat(508)}😀`, `${'a'.repeat(508)}😀`],
      [
        'a 517-byte URL its dropped prefix brings to 505',
        `https://www.${'a'.repeat(505)}`,
        'a'.repeat(505),
      ],
      [
        'a 516-byte phrase in curly quotes, 512 once mapped',
        `“${'a'.repeat(510)}”`,
        `"${'a'.repeat(510)}"`,
      ],
    ])('sends %s', async (_label, query, sent) => {
      mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

      const sc = structured(await callSearch({ query }));

      expect(sentQuery()).toBe(sent);
      expect(sc.query).toBe(sent);
    });

    it('sends no request through the real service for a rejected query, and one of 512 bytes otherwise', async () => {
      const { HnService } = await vi.importActual<typeof import('@/services/hn/hn-service.js')>(
        '@/services/hn/hn-service.js',
      );
      vi.mocked(getHnService).mockReturnValue(new HnService(1));
      const requests: URL[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL) => {
          requests.push(new URL(url));
          return Response.json(
            algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'x' }),
          );
        }),
      );

      try {
        const rejected = await callSearch({ query: `https://www.${'é'.repeat(257)}` });
        expect(wireError(rejected).data?.reason).toBe('query_too_long');
        expect(requests).toEqual([]);

        structured(await callSearch({ query: `https://www.${'é'.repeat(256)}` }));
        const sent = requests.map((url) => url.searchParams.get('query') ?? '');
        expect(sent).toEqual(['é'.repeat(256)]);
        expect(new TextEncoder().encode(sent[0]).byteLength).toBe(512);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('rejects before the count clamp logs or anything is enriched', async () => {
      const ctx = createMockContext();

      await expect(
        searchHn.handler(searchHn.input.parse({ query: 'a'.repeat(513), count: 5000 }), ctx),
      ).rejects.toMatchObject({ data: { reason: 'query_too_long' } });

      expect((ctx.log as MockContextLogger).calls).toEqual([]);
      expect(getEnrichment(ctx)).toEqual({});
    });

    it('declares the reason, states the limit on query, and advertises no maxLength', () => {
      const declared = searchHn.errors!.find((e) => e.reason === 'query_too_long')!;
      const query = inputProperty('query') as SchemaNode & { maxLength?: number };

      expect(declared).toMatchObject({
        code: JsonRpcErrorCode.InvalidParams,
        severity: 'notice',
        recovery: RECOVERY,
      });
      expect(declared.when).toMatch(/512 bytes of UTF-8/);
      expect(query.description).toContain(
        'At most 512 bytes of UTF-8 once rewritten; a longer query is rejected before searching.',
      );
      expect(query.maxLength).toBeUndefined();
    });
  });

  describe('typographic double quotes (#84)', () => {
    it('sends a curly-quoted phrase in straight quotes and shows it as the query searched, with no notice of its own', async () => {
      mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 31, nbPages: 1 }));

      const result = await callSearch({ query: '“zig”', tags: 'story' });
      const sc = structured(result);

      expect(sentQuery()).toBe('"zig"');
      expect(sc.query).toBe('"zig"');
      expect(sc).not.toHaveProperty('notice');
      expect(contentText(result)).toContain('## "\\"zig\\"" — search results');
    });

    it.each([
      [
        'an unpaired mark',
        '27” monitor vs 32” monitor',
        '## "27” monitor vs 32” monitor" — search results',
      ],
      ['quotes in a URL alone', 'example.com/“a”', '## "example.com/“a”" — search results'],
      [
        'typographic quotes enclosing a straight-quoted phrase',
        '“rust "async" runtime”',
        '## "“rust \\"async\\" runtime”" — search results',
      ],
    ])('sends %s as typed', async (_label, query, heading) => {
      mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

      const result = await callSearch({ query });
      const sc = structured(result);

      expect(sentQuery()).toBe(query);
      expect(sc.query).toBe(query);
      expect(contentText(result)).toContain(heading);
    });

    it('maps a clean typographic pair after one skipped around straight quotes', async () => {
      mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

      const sc = structured(await callSearch({ query: '«a "b" c» «d»' }));

      expect(sentQuery()).toBe('«a "b" c» "d"');
      expect(sc.query).toBe('«a "b" c» "d"');
    });
  });

  describe('glued hyphens and exclusions (#83)', () => {
    it('drops the hyphen in a URL alone and names it after the dropped prefix, on both surfaces', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [{ ...storyHit, objectID: '50547048' }],
          nbHits: 1,
          nbPages: 1,
          parsedQuery: '"youtube . com" watch v tlcgupod6c',
        }),
      );

      const result = await callSearch({
        query: 'https://www.youtube.com/watch?v=-TLCGUpoD6c',
        tags: 'story',
      });
      const sc = structured(result);

      expect(sentQuery()).toBe('youtube.com/watch?v=TLCGUpoD6c');
      expect(sc.query).toBe('youtube.com/watch?v=TLCGUpoD6c');
      expect(sc.notice).toBe(
        joined(droppedSentence('https://www.'), hyphenSentence('`=-TLCGUpoD6c`')),
      );
      expect(noticeSpans(result)).toEqual(['https://www.', '=-TLCGUpoD6c']);
    });

    it('drops the hyphen in a query with other words, after the page state', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [storyHit, commentHit],
          nbHits: 5,
          nbPages: 3,
          parsedQuery: 'video "youtube . com" watch v tlcgupod6c',
        }),
      );

      const result = await callSearch({
        query: 'video youtube.com/watch?v=-TLCGUpoD6c',
        count: 2,
      });

      expect(sentQuery()).toBe('video youtube.com/watch?v=TLCGUpoD6c');
      expect(structured(result).notice).toBe(
        joined(
          'Showing 2 of 5 hits (page 0 of 3). Pass count: 2, page: 1 for more, or keep page: 0 and raise count (max 1000).',
          hyphenSentence('`=-TLCGUpoD6c`'),
        ),
      );
    });

    it('names each excerpt once, before a filter sentence on an empty first page', async () => {
      mockSearch.mockResolvedValue(algoliaResponse({ parsedQuery: 'a b x b "taylor . town" 10x' }));

      const result = await callSearch({ query: 'a=-b x=-b taylor.town/-10x', author: 'someone' });

      expect(sentQuery()).toBe('a=b x=b taylor.town/10x');
      expect(structured(result).notice).toBe(
        joined(
          'Try broader keywords, or relax these filters: author.',
          hyphensSentence('`=-b` and `/-10x`'),
          AUTHOR_CASE_SENTENCE,
        ),
      );
      expect(noticeSpans(result)).toEqual(['=-b', '/-10x']);
    });

    it('reads an excerpt that starts with a backtick back exactly from content[]', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'x y' }),
      );

      const result = await callSearch({ query: 'x`-y' });

      expect(sentQuery()).toBe('x`y');
      expect(structured(result).notice).toBe(
        joined(hyphenSentence('`` `-y ``'), PREFIX_NONE_SENTENCE),
      );
      expect(noticeSpans(result)).toEqual(['`-y']);
    });

    it('keeps a hyphen after a space, and names what Algolia excluded and how to search for it', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 374, nbPages: 38, parsedQuery: 'rm -rf' }),
      );

      const result = await callSearch({ query: 'rm -rf', tags: 'story' });

      expect(sentQuery()).toBe('rm -rf');
      expect(structured(result).notice).toBe(
        joined(
          'Showing 1 of 374 hits (page 0 of 38). Pass page: 1 for more, or keep page: 0 and raise count (max 1000).',
          exclusionSentence('`-rf`', '`"-rf"`'),
        ),
      );
      expect(noticeSpans(result)).toEqual(['-rf', '"-rf"']);
    });

    it('keeps the word sentence for several excluded words', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [storyHit],
          nbHits: 1,
          nbPages: 1,
          parsedQuery: 'zig -devlog -rust -devlog',
        }),
      );

      const result = await callSearch({ query: 'zig -devlog -rust -DEVLOG' });

      expect(structured(result).notice).toBe(
        exclusionsSentence('`-devlog` and `-rust`', '`"-devlog"` or `"-rust"`'),
      );
      expect(noticeSpans(result)).toEqual(['-devlog', '-rust', '"-devlog"', '"-rust"']);
    });

    /** Algolia matches nothing when it excludes a phrase or a dotted host, which it writes in quotes. */
    it.each([
      ['a phrase', 'zig -"release notes"', 'zig "-release notes"', '"-release notes"'],
      ['a dotted host', 'zig -ziglang.org', 'zig "-ziglang . org"', '"-ziglang . org"'],
      ['a word joined by symbols', 'rust -c++', 'rust "-c + +"', '"-c + +"'],
    ])(
      'says excluding %s matches nothing, and how to drop its hits or search for it',
      async (_label, query, parsedQuery, term) => {
        mockSearch.mockResolvedValue(algoliaResponse({ parsedQuery }));

        const result = await callSearch({ query });

        expect(sentQuery()).toBe(query);
        expect(structured(result).notice).toBe(
          joined(
            'Try broader keywords or different terms.',
            phraseExclusionSentence(`\`${term}\``),
          ),
        );
        expect(noticeSpans(result)).toEqual([term, term]);
      },
    );

    it('names excluded phrases and hosts apart from excluded words, each once', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          parsedQuery: 'zig "-release notes" "-ziglang . org" -rf -rf "-release notes"',
        }),
      );

      const result = await callSearch({
        query: 'zig -"release notes" -ziglang.org -rf -RF -"Release Notes"',
      });

      expect(structured(result).notice).toBe(
        joined(
          'Try broader keywords or different terms.',
          phraseExclusionsSentence(
            '`"-release notes"` and `"-ziglang . org"`',
            '`"-release notes"` or `"-ziglang . org"`',
          ),
          exclusionSentence('`-rf`', '`"-rf"`'),
        ),
      );
      expect(noticeSpans(result)).toEqual([
        '"-release notes"',
        '"-ziglang . org"',
        '"-release notes"',
        '"-ziglang . org"',
        '-rf',
        '"-rf"',
      ]);
    });

    it.each([
      ['parsedQuery excludes nothing', 'rust crab'],
      ['parsedQuery is absent', undefined],
    ])('adds no exclusion sentence when %s', async (_label, parsedQuery) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [storyHit],
          nbHits: 1,
          nbPages: 1,
          ...(parsedQuery != null && { parsedQuery }),
        }),
      );

      expect(structured(await callSearch({ query: 'rust crab' }))).not.toHaveProperty('notice');
    });

    it('says nothing about exclusions past the 1,000-hit ceiling, where Algolia omits parsedQuery', async () => {
      mockSearch.mockResolvedValue(algoliaResponse({ page: 150 }));

      const notice = structured(await callSearch({ query: 'rust -crab', page: 150 })).notice;

      expect(notice).toBe(
        'Page 150 is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass page: 0 to start over; if that also returns nothing, the search itself matches nothing.',
      );
    });
  });

  describe('the other spelling of a URL (#85)', () => {
    it.each([
      [
        'raw, offering it encoded',
        'https://en.wikipedia.org/wiki/Münchhausen_trilemma',
        'en.wikipedia.org/wiki/Münchhausen_trilemma',
        'en.wikipedia.org/wiki/M%C3%BCnchhausen_trilemma',
      ],
      [
        'encoded, offering it decoded',
        'https://en.wikipedia.org/wiki/Whitespace_%28programming_language%29',
        'en.wikipedia.org/wiki/Whitespace_%28programming_language%29',
        'en.wikipedia.org/wiki/Whitespace_(programming_language)',
      ],
    ])('searches a URL %s, on a page of hits', async (_label, query, sent, other) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 2, nbPages: 1, parsedQuery: 'x' }),
      );

      const result = await callSearch({ query, searchIn: ['url'], tags: 'story' });

      expect(sentQuery()).toBe(sent);
      expect(structured(result).query).toBe(sent);
      expect(structured(result).notice).toBe(
        joined(droppedSentence('https://'), otherSpellingSentence(`\`${other}\``)),
      );
      expect(noticeSpans(result)).toEqual(['https://', other]);
    });

    it('gives the other spelling on an empty first page, after the fragment hint', async () => {
      mockSearch.mockResolvedValue(algoliaResponse({ parsedQuery: 'x' }));

      const notice = structured(
        await callSearch({ query: 'https://en.wikipedia.org/wiki/Zürich', tags: 'story' }),
      ).notice;

      expect(notice).toBe(
        joined(
          'Try broader keywords, or relax these filters: tags.',
          droppedSentence('https://'),
          FRAGMENTS_SENTENCE,
          otherSpellingSentence('`en.wikipedia.org/wiki/Z%C3%BCrich`'),
        ),
      );
    });

    it('gives the other spelling on a later page, after the page state', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [storyHit],
          nbHits: 25,
          nbPages: 3,
          page: 1,
          parsedQuery: 'x',
        }),
      );

      const notice = structured(
        await callSearch({ query: 'en.wikipedia.org/wiki/Zürich', page: 1 }),
      ).notice;

      expect(notice).toBe(
        joined(
          'Showing 1 of 25 hits (page 1 of 3). Pass page: 2 for more.',
          otherSpellingSentence('`en.wikipedia.org/wiki/Z%C3%BCrich`'),
        ),
      );
    });

    it('reads a spelling that holds a backtick back exactly from content[]', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'x' }),
      );

      const result = await callSearch({ query: 'example.com/x`(y)' });

      expect(structured(result).notice).toBe(otherSpellingSentence('``example.com/x`%28y%29``'));
      expect(noticeSpans(result)).toEqual(['example.com/x`%28y%29']);
    });

    it.each([
      [
        'a URL with nothing to respell',
        'https://en.wikipedia.org/wiki/Zig',
        droppedSentence('https://'),
      ],
      [
        'a URL whose other spelling would be over 512 bytes',
        'https://ru.wikipedia.org/wiki/Список_нерешённых_проблем_математики_и_теоретической_информатики_с_комментариями_исследователей_и_историей_их_постановки',
        droppedSentence('https://'),
      ],
      ['a word that is no URL', 'Zürich', undefined],
    ])('gives no other spelling for %s', async (_label, query, notice) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'x' }),
      );

      const sc = structured(await callSearch({ query }));

      expect(sentQuery()).toBe(query.replace('https://', ''));
      expect(sc.notice).toBe(notice);
    });
  });

  describe('single-letter prefix exception and & / / compounds (#96)', () => {
    it.each([
      ['C', 'c', false],
      ['Plan B', 'plan b', false],
      ['AT&T', 'at t', true],
      ['I/O', 'i o', true],
      ['M&A', 'm a', true],
      ['A/B', 'a b', true],
      ['USB-C', '"usb c"', false],
      ['Objective-C', '"objective c"', false],
      ['rust -c d', 'rust -c d', false],
      ['foo & b', 'foo b', false],
    ])(
      'forwards prefixNone: true and emits prefix notice for %j',
      async (query, parsedQuery, hasCompound) => {
        mockSearch.mockResolvedValue(
          algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery }),
        );

        const result = await callSearch({ query, tags: 'story' });
        const sc = structured(result);

        expect(mockSearch).toHaveBeenCalledWith(
          expect.objectContaining({ query, prefixNone: true }),
          expect.anything(),
        );
        expect(sc.criteria).not.toHaveProperty('prefixNone');
        expect(sc.notice).toContain(PREFIX_NONE_SENTENCE);
        expect(contentText(result)).toContain(`> ${sc.notice}`);
        if (hasCompound) {
          const sep = query.includes('&') ? '&' : '/';
          expect(sc.notice).toContain(
            compoundNoticeSentence(`\`${query}\``, sep, `\`"${query}"\``),
          );
          expect(noticeSpans(result)).toEqual([query, `"${query}"`]);
        }
      },
    );

    it.each([
      ['S&P 500', 's p 500', 'S&P', '&'],
      ['A/B testing', 'a b testing', 'A/B', '/'],
      ['AT&T!', 'at t', 'AT&T', '&'],
      ['24/7', '24 7', '24/7', '/'],
    ])(
      'emits compound advice without prefixNone for %j',
      async (query, parsedQuery, compound, sep) => {
        mockSearch.mockResolvedValue(
          algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery }),
        );

        const result = await callSearch({ query, tags: 'story' });
        const sc = structured(result);

        expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('prefixNone');
        expect(sc.notice).toBe(compoundNoticeSentence(`\`${compound}\``, sep, `\`"${compound}"\``));
        expect(noticeSpans(result)).toEqual([compound, `"${compound}"`]);
      },
    );

    it.each([
      ['GPT-4', '"gpt 4"'],
      ['c++', '"c + +"'],
      ['c#', '"c #"'],
      ['F#', '"f #"'],
      ['é', 'e'],
      ['CI/CD', 'ci cd'],
      ['TCP/IP', 'tcp ip'],
      ['AND/OR', 'and or'],
      ['rust -c', 'rust -c'],
      ['C -rust', 'c -rust'],
      ["don't", 'dont'],
      ['don’t', 'dont'],
      ['Plan B?', 'plan b'],
      ['C.', '"c ."'],
      ['"C"', 'c'],
      ['"AT&T"', '"at t"'],
      ['“AT&T”', '"at t"'],
      ['-I/O', '-i o'],
    ])('emits no #96 behavior for %j', async (query, parsedQuery) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery }),
      );

      const sc = structured(await callSearch({ query, tags: 'story' }));

      expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('prefixNone');
      if (typeof sc.notice === 'string') {
        expect(sc.notice).not.toContain(PREFIX_NONE_SENTENCE);
        expect(sc.notice).not.toContain('Algolia splits ');
      }
    });

    it('sends queryType=prefixNone without disabling typoTolerance through the real service on both sort modes in 1 request each', async () => {
      const { HnService: RealHnService } = await vi.importActual<
        typeof import('@/services/hn/hn-service.js')
      >('@/services/hn/hn-service.js');
      vi.mocked(getHnService).mockReturnValue(new RealHnService(1));
      const requests: URL[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string | URL) => {
          requests.push(new URL(url));
          return Response.json(
            algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'at t' }),
          );
        }),
      );

      try {
        await callSearch({
          query: 'AT&T',
          searchIn: ['title'],
          tags: 'story',
          sort: 'relevance',
        });
        await callSearch({
          query: 'AT&T',
          tags: 'story',
          sort: 'date',
        });
        await callSearch({
          query: 'https://example.com/a',
          tags: 'story',
          sort: 'relevance',
        });

        expect(requests).toHaveLength(3);
        expect(requests[0]!.pathname).toBe('/api/v1/search');
        expect(requests[0]!.searchParams.get('queryType')).toBe('prefixNone');
        expect(requests[0]!.searchParams.has('typoTolerance')).toBe(false);
        expect(requests[0]!.searchParams.get('restrictSearchableAttributes')).toBe('title');

        expect(requests[1]!.pathname).toBe('/api/v1/search_by_date');
        expect(requests[1]!.searchParams.get('queryType')).toBe('prefixNone');
        expect(requests[1]!.searchParams.has('typoTolerance')).toBe(false);

        expect(requests[2]!.searchParams.get('queryType')).toBe('prefixNone');
        expect(requests[2]!.searchParams.get('typoTolerance')).toBe('false');
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('Boolean operators (#97)', () => {
    it.each([
      ['rust OR go', 'rust or go', OR_NOTICE_SENTENCE, ['OR']],
      ['rust AND zig', 'rust and zig', AND_NOTICE_SENTENCE, ['AND']],
      ['NOT zig', 'not zig', NOT_NOTICE_SENTENCE, ['NOT', '-']],
      ['NOT "zig"', 'not zig', NOT_NOTICE_SENTENCE, ['NOT', '-']],
      ['rust NOT zig', 'rust not zig', NOT_NOTICE_SENTENCE, ['NOT', '-']],
      ['"rust" OR "go"', 'rust or go', OR_NOTICE_SENTENCE, ['OR']],
      ['rust OR go OR zig', 'rust or go or zig', OR_NOTICE_SENTENCE, ['OR']],
      [
        'rust AND NOT zig',
        'rust and not zig',
        'Algolia has no Boolean operators, so `AND` and `NOT` were searched as required words; for `AND`, omit it (every term is already required); for `NOT`, put `-` directly before the word to exclude.',
        ['AND', 'NOT', 'AND', 'NOT', '-'],
      ],
    ])(
      'sends %j unchanged and emits the Boolean operator notice on both surfaces',
      async (query, parsedQuery, expectedNotice, expectedSpans) => {
        mockSearch.mockResolvedValue(
          algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery }),
        );

        const result = await callSearch({ query, tags: 'story' });
        const sc = structured(result);

        expect(sentQuery()).toBe(query);
        expect(sc.query).toBe(query);
        expect(mockSearch).toHaveBeenCalledTimes(1);
        expect(sc.notice).toBe(expectedNotice);
        expect(noticeSpans(result)).toEqual(expectedSpans);
      },
    );

    it('composes NOT before excludedTerms for rust NOT -zig', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'rust not -zig' }),
      );

      const result = await callSearch({ query: 'rust NOT -zig', tags: 'story' });
      const sc = structured(result);

      expect(sentQuery()).toBe('rust NOT -zig');
      expect(sc.notice).toBe(joined(NOT_NOTICE_SENTENCE, exclusionSentence('`-zig`', '`"-zig"`')));
      expect(noticeSpans(result)).toEqual(['NOT', '-', '-zig', '"-zig"']);
    });

    it.each([
      ['rust or go', 'rust or go'],
      ['"rust OR go"', '"rust or go"'],
      ['“rust OR go”', '"rust or go"'],
      ['Portland OR', 'portland or'],
      ['OR gate', 'or gate'],
      ['AND gate', 'and gate'],
      ['rust -NOT', 'rust -not'],
      ['AND/OR', 'and or'],
      ['rust | go', 'rust go'],
      ['https://example.com/OR/test', '"example . com" or test'],
    ])('emits no Boolean operator notice for %j', async (query, parsedQuery) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery }),
      );

      const sc = structured(await callSearch({ query, tags: 'story' }));
      if (typeof sc.notice === 'string') {
        expect(sc.notice).not.toContain('Boolean operators');
      }
    });
  });

  describe('composition across #72, #96, #97, and existing notices', () => {
    it('composes prefixNone and OR for C OR D', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'c or d' }),
      );

      const result = await callSearch({ query: 'C OR D', tags: 'story' });
      const sc = structured(result);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'C OR D', prefixNone: true }),
        expect.anything(),
      );
      expect(sc.notice).toBe(joined(PREFIX_NONE_SENTENCE, OR_NOTICE_SENTENCE));
      expect(noticeSpans(result)).toEqual(['OR']);
    });

    it('composes compound advice and OR for AT&T OR Verizon', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [storyHit],
          nbHits: 1,
          nbPages: 1,
          parsedQuery: 'at t or verizon',
        }),
      );

      const result = await callSearch({ query: 'AT&T OR Verizon', tags: 'story' });
      const sc = structured(result);

      expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('prefixNone');
      expect(sc.notice).toBe(
        joined(compoundNoticeSentence('`AT&T`', '&', '`"AT&T"`'), OR_NOTICE_SENTENCE),
      );
      expect(noticeSpans(result)).toEqual(['AT&T', '"AT&T"', 'OR']);
    });

    it('maps typographic quotes before #96/#97 for “AT&T” OR C', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: '"at t" or c' }),
      );

      const result = await callSearch({ query: '“AT&T” OR C', tags: 'story' });
      const sc = structured(result);

      expect(sentQuery()).toBe('"AT&T" OR C');
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: '"AT&T" OR C', prefixNone: true }),
        expect.anything(),
      );
      expect(sc.notice).toBe(joined(PREFIX_NONE_SENTENCE, OR_NOTICE_SENTENCE));
      expect(noticeSpans(result)).toEqual(['OR']);
    });

    it('orders compound advice before excludedTerms for AT&T -Verizon', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [storyHit],
          nbHits: 1,
          nbPages: 1,
          parsedQuery: 'at t -verizon',
        }),
      );

      const result = await callSearch({ query: 'AT&T -Verizon', tags: 'story' });
      const sc = structured(result);

      expect(sc.notice).toBe(
        joined(
          compoundNoticeSentence('`AT&T`', '&', '`"AT&T"`'),
          exclusionSentence('`-verizon`', '`"-verizon"`'),
        ),
      );
      expect(noticeSpans(result)).toEqual(['AT&T', '"AT&T"', '-verizon', '"-verizon"']);
    });

    it('orders prefixNone before excludedTerms for rust -c d', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'rust -c d' }),
      );

      const result = await callSearch({ query: 'rust -c d', tags: 'story' });
      const sc = structured(result);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'rust -c d', prefixNone: true }),
        expect.anything(),
      );
      expect(sc.notice).toBe(joined(PREFIX_NONE_SENTENCE, exclusionSentence('`-c`', '`"-c"`')));
      expect(noticeSpans(result)).toEqual(['-c', '"-c"']);
    });

    it('orders droppedHyphens -> prefixNone -> Boolean operators for x=-a OR b', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'x a or b' }),
      );

      const result = await callSearch({ query: 'x=-a OR b', tags: 'story' });
      const sc = structured(result);

      expect(sentQuery()).toBe('x=a OR b');
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'x=a OR b', prefixNone: true }),
        expect.anything(),
      );
      expect(sc.notice).toBe(
        joined(hyphenSentence('`=-a`'), PREFIX_NONE_SENTENCE, OR_NOTICE_SENTENCE),
      );
      expect(noticeSpans(result)).toEqual(['=-a', 'OR']);
    });

    it('suppresses #96 and #97 on urlAlone even when path has /OR/C', async () => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [storyHit],
          nbHits: 1,
          nbPages: 1,
          parsedQuery: '"example . com" or c',
        }),
      );

      const result = await callSearch({ query: 'https://example.com/OR/C', tags: 'story' });
      const sc = structured(result);

      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ query: 'example.com/OR/C', urlAlone: true }),
        expect.anything(),
      );
      expect(mockSearch.mock.calls[0]![0]).not.toHaveProperty('prefixNone');
      expect(sc.notice).toBe(droppedSentence('https://'));
    });

    it('composes #72 blank optional fields with #96/#97 and boundary notices (empty, cap, past end)', async () => {
      // Empty first page + #72 blank optional fields + #96 + #97
      mockSearch.mockResolvedValueOnce(algoliaResponse({ parsedQuery: 'at t or c' }));
      const emptyRes = await callSearch({
        query: 'AT&T OR C',
        tags: '',
        author: '',
        sort: '',
        view: '',
      });
      expect(structured(emptyRes).notice).toBe(
        joined(
          'Try broader keywords or different terms.',
          PREFIX_NONE_SENTENCE,
          compoundNoticeSentence('`AT&T`', '&', '`"AT&T"`'),
          OR_NOTICE_SENTENCE,
        ),
      );

      // Over-cap count + #96 + #97
      mockSearch.mockResolvedValueOnce(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'c or d' }),
      );
      const capRes = await callSearch({ query: 'C OR D', count: 1500 });
      expect(structured(capRes).notice).toBe(
        joined(
          PREFIX_NONE_SENTENCE,
          OR_NOTICE_SENTENCE,
          'count 1500 is above the per-call cap of 1000, so this call served count: 1000.',
        ),
      );

      // Query right at the 512-byte limit with #96 + #97
      const maxByteQuery = `${'a'.repeat(507)} OR b`;
      expect(new TextEncoder().encode(maxByteQuery).byteLength).toBe(512);
      mockSearch.mockResolvedValueOnce(
        algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1, parsedQuery: 'x or b' }),
      );
      const maxRes = await callSearch({ query: maxByteQuery });
      expect(mockSearch).toHaveBeenLastCalledWith(
        expect.objectContaining({ query: maxByteQuery, prefixNone: true }),
        expect.anything(),
      );
      expect(structured(maxRes).notice).toBe(joined(PREFIX_NONE_SENTENCE, OR_NOTICE_SENTENCE));

      // Past the 1,000-hit ceiling (no parsedQuery from Algolia) still carries #96/#97 notices
      mockSearch.mockResolvedValueOnce(algoliaResponse({ page: 150 }));
      const pastRes = await callSearch({ query: 'AT&T OR Verizon', page: 150 });
      expect(structured(pastRes).notice).toBe(
        joined(
          'Page 150 is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass page: 0 to start over; if that also returns nothing, the search itself matches nothing.',
          compoundNoticeSentence('`AT&T`', '&', '`"AT&T"`'),
          OR_NOTICE_SENTENCE,
        ),
      );
    });
  });

  it('describes every rewrite on the query input and the query output', () => {
    const input = inputProperty('query').description!;
    const output = (searchHn.output.shape.query as z.ZodType).description!;

    expect(input).toContain('Typographic double quotes that pair up');
    expect(input).toContain(
      'unless they sit inside or enclose a phrase in straight quotes ("27” monitor" and “rust "async" runtime” stay as typed)',
    );
    expect(input).toContain('typo tolerance and prefix matching off');
    expect(input).toContain('tokenized words');
    expect(input).toContain(
      'a - before a phrase or host (-"release notes", -ziglang.org) makes the search match nothing, so put - before each of its words instead (-release -notes)',
    );
    expect(input).toContain('a - glued to punctuation (v=-abc, /-10x, zig,-devlog) is dropped');
    expect(input).toContain(
      'its escapes of them decoded, or else its non-ASCII characters percent-encoded, and its parentheses only when it holds no non-ASCII character — unless that spelling would be too long to search',
    );
    expect(input).toContain('whitespace-only input is rejected (an empty string reads as omitted)');
    expect(input).toContain('single unquoted positive ASCII letter');
    expect(input).toContain('Algolia splits & and / compounds');
    expect(input).toContain('Algolia has no Boolean operators: uppercase OR, AND, and NOT');
    expect(output).toContain(
      'paired typographic double quotes outside a URL that neither sit inside nor enclose a straight-quoted phrase as "',
    );
    expect(output).toContain('each - glued to punctuation dropped');
    expect(searchHn.enrichment!.notice!.description).toContain(
      'what the query lost before searching (a URL prefix, a hyphen glued to punctuation), the other spelling of a URL to search too, the words and phrases Algolia excluded, single-letter prefix exceptions, & or / compound tokenization advice, uppercase Boolean operators searched as required words',
    );
  });
});

// ---------------------------------------------------------------------------
// #70 — a query Algolia finds no term in never runs as a filter-only search
// ---------------------------------------------------------------------------

describe('hn_search_content queries with no searchable term', () => {
  /** What Algolia answers a query it finds no term in: the filters' own result, and an empty parsedQuery. */
  const unfiltered = (overrides: Partial<AlgoliaResponse> = {}) =>
    algoliaResponse({
      hits: [storyHit],
      nbHits: 1169,
      nbPages: 390,
      parsedQuery: '',
      ...overrides,
    });

  const MESSAGE =
    'query holds no searchable term: the search index ignores every character in it, so it would have answered as if no query had been sent.';
  const SET_A_FILTER =
    'set at least one filter instead: tags, author, storyId, parentId, minPoints, minComments, or a dateRange bound.';

  it.each([
    ['exclamation marks', { query: '!!!' }],
    ['question marks, under a filter', { query: '???', tags: 'launch_hn' }],
    ['a lone ampersand, newest first', { query: '&', sort: 'date' }],
    ['a dash, under a filter, newest first', { query: '—', author: 'pg', sort: 'date' }],
    ['two quote characters', { query: '""' }],
    ['an excluded symbol', { query: '- !' }],
    ['a title search', { query: '!!!', searchIn: ['title'] }],
    ['a filtered URL search', { query: '???', searchIn: ['url'], tags: 'story', sort: 'date' }],
  ])('rejects %s on both surfaces, after one search', async (_label, input) => {
    mockSearch.mockResolvedValue(unfiltered());

    const result = await callSearch(input);
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('query_without_terms');
    expect(error.message).toBe(MESSAGE);
    expect(Object.keys(result.structuredContent as object)).toEqual(['error']);
    expect(contentText(result)).toContain(MESSAGE);
    expect(contentText(result)).toContain(error.data!.recovery!.hint!);
    expect(contentText(result)).not.toMatch(/Test Story|criteria|1169/);
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no filter', { query: '!!!' }, `or omit query and ${SET_A_FILTER}`],
    [
      'searchIn alone',
      { query: '!!!', searchIn: ['title'] },
      `or omit query and searchIn and ${SET_A_FILTER}`,
    ],
    [
      'filters',
      { query: '!!!', tags: 'story', minPoints: 0 },
      'or omit query to search by the filters already set: tags, minPoints.',
    ],
    [
      'searchIn and filters',
      { query: '!!!', searchIn: ['url'], author: 'pg', dateRange: { start: '2024' } },
      'or omit query and searchIn to search by the filters already set: author, dateRange.',
    ],
  ])('names the way out that works for a call with %s', async (_label, input, wayOut) => {
    mockSearch.mockResolvedValue(unfiltered());

    const error = wireError(await callSearch(input));

    expect(error.data?.recovery?.hint).toBe(`Put at least one word or number in query, ${wayOut}`);
  });

  it.each([
    { tags: 'story', minPoints: 0 },
    { author: 'pg', dateRange: { start: '2024' } },
  ])('runs the filter-only search the recovery names: %j', async (filters) => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    expect(structured(await callSearch(filters)).hits).toHaveLength(1);
  });

  it.each([
    ['https://!!!', 'https://', '!!!'],
    ['HTTP://www.???', 'HTTP://www.', '???'],
    ['www.—', 'www.', '—'],
  ])('names the prefix dropped from %j before searching', async (query, prefix, sent) => {
    mockSearch.mockResolvedValue(unfiltered());

    const error = wireError(await callSearch({ query }));

    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ query: sent }),
      expect.anything(),
    );
    expect(error.data?.reason).toBe('query_without_terms');
    expect(error.message).toBe(
      `query holds no searchable term once its leading ${prefix} is dropped, as it is from any URL: the search index ignores every character left, so it would have answered as if no query had been sent.`,
    );
  });

  it.each([
    ['...', '". . ."'],
    ['C++', '"c + +"'],
    ['C#', '"c #"'],
    ['+', '+'],
    ['-rust', '-rust'],
    ['"-rust"', 'rust'],
    ['🚀', '🚀 rocket'],
    ['中文', '"中 文"'],
    ['Привет', 'Привет'],
    ['rust', 'rust'],
  ])('searches %j, which Algolia reads as %j', async (query, parsedQuery) => {
    mockSearch.mockResolvedValue(unfiltered({ nbPages: 1, parsedQuery }));

    const sc = structured(await callSearch({ query }));

    expect(sc.query).toBe(query);
    expect(sc.hits).toHaveLength(1);
    expect(mockSearch).toHaveBeenCalledTimes(1);
  });

  it('leaves a response with no parsedQuery alone, past the 1,000-hit ceiling and before it', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ page: 100 }));
    const past = structured(await callSearch({ query: '!!!', page: 100, count: 20 }));
    expect(past.notice).toBe(
      'Page 100 is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass count: 20, page: 0 to start over; if that also returns nothing, the search itself matches nothing.',
    );

    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));
    expect(structured(await callSearch({ query: '!!!' })).hits).toHaveLength(1);
  });

  it('leaves a filter-only search alone, whatever its parsedQuery', async () => {
    mockSearch.mockResolvedValue(unfiltered());

    expect(structured(await callSearch({ tags: 'launch_hn' })).totalHits).toBe(1169);
  });

  it('records no completed search and no enrichment for a rejected query', async () => {
    mockSearch.mockResolvedValue(unfiltered());
    const ctx = createMockContext();

    await expect(
      searchHn.handler(searchHn.input.parse({ query: '!!!', tags: 'launch_hn' }), ctx),
    ).rejects.toMatchObject({ data: { reason: 'query_without_terms' } });

    expect((ctx.log as MockContextLogger).calls).toEqual([]);
    expect(getEnrichment(ctx)).toEqual({});
  });

  it('rejects through the real service on the one request it sends', async () => {
    const { HnService } = await vi.importActual<typeof import('@/services/hn/hn-service.js')>(
      '@/services/hn/hn-service.js',
    );
    vi.mocked(getHnService).mockReturnValue(new HnService(1));
    const requests: URL[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL) => {
        requests.push(new URL(url));
        return Response.json(unfiltered());
      }),
    );

    const result = await callSearch({ query: 'https://!!!', tags: 'launch_hn' });
    vi.unstubAllGlobals();

    expect(wireError(result).data?.reason).toBe('query_without_terms');
    expect(requests.map((url) => Object.fromEntries(url.searchParams))).toEqual([
      {
        query: '!!!',
        getRankingInfo: '1',
        typoTolerance: 'false',
        queryType: 'prefixNone',
        hitsPerPage: '10',
        page: '0',
        tags: 'launch_hn',
      },
    ]);
  });

  it('declares a recovery that fits a call with and without filters, and describes the rejection on query', () => {
    const declared = searchHn.errors!.find((e) => e.reason === 'query_without_terms')!;

    expect(declared).toMatchObject({ code: JsonRpcErrorCode.InvalidParams, severity: 'notice' });
    expect(declared.recovery).toBe(
      'Put at least one word or number in query. For a filter-only search, omit query and searchIn, with at least one filter set: tags, author, storyId, parentId, minPoints, minComments, or a dateRange bound.',
    );
    expect(inputProperty('query').description).toContain(
      'a query with no searchable term, such as !!! or a lone &, is rejected',
    );
  });
});

// ---------------------------------------------------------------------------
// #39 — author matches HN's exact casing
// ---------------------------------------------------------------------------

describe('hn_search_content author casing', () => {
  const CASE_CLAUSE = /author must match the username's exact HN casing/;

  it.each([
    [
      'a keyword search',
      { author: 'animats', query: 'rust' },
      'Try broader keywords, or relax these filters: author.',
    ],
    [
      'a filter-only search',
      { author: 'animats', tags: 'story' },
      'No items matched these filters: tags, author. Relax or change them.',
    ],
    [
      'a search by @handle',
      { author: '@animats', tags: 'story' },
      'No items matched these filters: tags, author. Relax or change them.',
    ],
  ])(
    'adds the case clause after the relax text on an empty first page of %s',
    async (_label, input, relax) => {
      mockSearch.mockResolvedValue(algoliaResponse());

      const result = await callSearch(input);
      const notice = structured(result).notice as string;

      expect(notice).toBe(joined(relax, AUTHOR_CASE_SENTENCE));
      expect(contentText(result)).toContain(notice);
      expect(mockSearch).toHaveBeenCalledWith(
        expect.objectContaining({ author: 'animats' }),
        expect.anything(),
      );
    },
  );

  it.each([
    ['Animats', 'Animats'],
    ['@pg', 'pg'],
  ])('sends author %j as %j, with no case folding and one upstream call', async (author, sent) => {
    mockSearch.mockResolvedValue(algoliaResponse());

    await callSearch({ author, query: 'rust' });

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ author: sent }),
      expect.anything(),
    );
  });

  it('leaves the clause off a zero-hit search without author', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const notice = structured(await callSearch({ query: 'rust', tags: 'story' })).notice as string;

    expect(notice).not.toMatch(CASE_CLAUSE);
  });

  it('leaves the clause off a page past the end', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ nbHits: 9, nbPages: 2, page: 2 }));

    const notice = structured(await callSearch({ author: 'animats', query: 'rust', page: 2 }))
      .notice as string;

    expect(notice.startsWith('Page 2 is past the last page of results')).toBe(true);
    expect(notice).not.toMatch(CASE_CLAUSE);
  });

  it('leaves the clause off a non-empty page', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [{ ...storyHit, author: 'Animats' }], nbHits: 1, nbPages: 1 }),
    );

    const sc = structured(await callSearch({ author: 'Animats', query: 'rust' }));

    expect(sc).not.toHaveProperty('notice');
  });

  it('describes author matching as exact and case-sensitive, without the stale hn_get_user aside', () => {
    const description = inputProperty('author').description!;
    expect(description).toMatch(/case-sensitive/i);
    expect(description).toMatch(/exact/i);
    expect(description).not.toMatch(/only shows recent submissions/);
  });

  it('fails a display name with the whitespace message on both surfaces, before any upstream call', async () => {
    const result = await callSearch({ query: 'rust', author: 'Paul Graham' });
    const error = wireError(result);
    const message =
      'author: contains whitespace — HN usernames have none; pass the account name from a by or author field, not a display name.';

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.recovery?.hint).toBe(message);
    expect(contentText(result)).toContain(message);
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('describes the @ strip and the display-name rejection on author and criteria.author', () => {
    expect(inputProperty('author').description).toBe(
      'Filter results to a specific author — useful for finding a user\'s posts on a topic. Takes one username per call. Matches the HN username exactly and is case-sensitive, so a re-cased name finds nothing. Trimmed, and one leading @ is dropped, so "@pg" searches pg; whitespace-only or bare "@" input is rejected, a name that still holds whitespace is rejected as a display name, and one that holds a comma or a closing parenthesis is rejected because the search would read it as filter syntax. Omit the field to search all authors.',
    );
    const criteria = z.toJSONSchema(searchHn.enrichment!.criteria!) as SchemaNode;
    expect(criteria.properties?.author?.description).toBe(
      'Author filter — the username as searched: trimmed, with one leading @ dropped.',
    );
    expect(criteria.description).toContain('author as searched (trimmed, one leading @ dropped)');
  });
});

// ---------------------------------------------------------------------------
// #40 — front_page is the current front page only
// ---------------------------------------------------------------------------

describe('hn_search_content front_page scope', () => {
  const pageOf = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ ...storyHit, objectID: String(50_124_730 + i) }));

  it('describes front_page as the current front page, with the story proxy', () => {
    const description = inputProperty('tags').description!;
    expect(description).toMatch(/front page right now/);
    expect(description).toMatch(/about 30/);
    expect(description).toMatch(/no filter selects/i);
    expect(description).toContain('"story" with dateRange and minPoints');
  });

  it.each([
    [
      'a filter-only search with dateRange',
      { tags: 'front_page', dateRange: { start: '2020-01-01', end: '2020-01-02' } },
      'No items matched these filters: tags, dateRange. Relax or change them.',
    ],
    [
      'a keyword search',
      { query: 'great work', tags: 'front_page' },
      'Try broader keywords, or relax these filters: tags.',
    ],
  ])(
    'adds the front_page sentence after the relax text on an empty first page of %s',
    async (_label, input, relax) => {
      mockSearch.mockResolvedValue(algoliaResponse());

      const result = await callSearch(input);
      const notice = structured(result).notice as string;

      expect(notice).toBe(joined(relax, FRONT_PAGE_SENTENCE));
      expect(contentText(result)).toContain(notice);
    },
  );

  it('orders the fragment hint before the front_page sentence on an empty first page of a host-first URL', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({
      query: 'paulgraham.com/greatwork.html',
      tags: 'front_page',
    });
    const notice = structured(result).notice as string;

    expect(notice).toBe(
      joined(
        'Try broader keywords, or relax these filters: tags.',
        FRAGMENTS_SENTENCE,
        FRONT_PAGE_SENTENCE,
      ),
    );
    expect(contentText(result)).toContain(notice);
  });

  it('adds the front_page sentence to a non-empty last page when dateRange is set', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: pageOf(3), nbHits: 3, nbPages: 1 }));

    const result = await callSearch({
      tags: 'front_page',
      dateRange: { start: '2026-10-15', end: '2026-10-17' },
      count: 50,
    });
    const notice = structured(result).notice as string;

    expect(notice).toBe(FRONT_PAGE_SENTENCE);
    expect(contentText(result)).toContain(notice);
  });

  it('puts next-page guidance before the front_page sentence', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: pageOf(5), nbHits: 12, nbPages: 3 }));

    const sc = structured(
      await callSearch({ tags: 'front_page', dateRange: { start: '2026-10-01' }, count: 5 }),
    );
    const notice = sc.notice as string;

    expect(sc).toMatchObject({ truncated: true, shown: 5, cap: 5 });
    expect(notice).toBe(
      joined(
        'Showing 5 of 12 hits (page 0 of 3). Pass count: 5, page: 1 for more, or keep page: 0 and raise count (max 1000).',
        FRONT_PAGE_SENTENCE,
      ),
    );
  });

  it.each([
    ['bare front_page', { tags: 'front_page', count: 50 }],
    ['front_page with minPoints', { tags: 'front_page', minPoints: 300, count: 50 }],
  ])('leaves %s with no notice', async (_label, input) => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: pageOf(30), nbHits: 30, nbPages: 1 }));

    const sc = structured(await callSearch(input));

    expect(sc).not.toHaveProperty('notice');
  });

  it('keeps the zero-hit notice of other tags unchanged', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const notice = structured(
      await callSearch({ tags: 'story', dateRange: { start: '2020-01-01', end: '2020-01-02' } }),
    ).notice;

    expect(notice).toBe('No items matched these filters: tags, dateRange. Relax or change them.');
  });
});

// ---------------------------------------------------------------------------
// #35 — applied search criteria
// ---------------------------------------------------------------------------

describe('hn_search_content applied criteria', () => {
  const criteriaOf = (result: ToolResult) =>
    structured(result).criteria as Record<string, unknown> & {
      dateRange?: { start?: string; end?: string };
    };

  /** The params object the handler handed to hn.search on its one call. */
  const sentParams = () => mockSearch.mock.calls[0]![0] as Record<string, unknown>;

  it('echoes the filters, sort, count, and view sent, on both surfaces', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [commentHit, commentHit], nbHits: 299, nbPages: 150 }),
    );

    const result = await callSearch({
      author: 'dang',
      tags: 'comment',
      sort: 'date',
      dateRange: { start: '2026-09-01', end: '2026-10-01' },
      count: 2,
    });

    expect(criteriaOf(result)).toStrictEqual({
      tags: 'comment',
      author: 'dang',
      dateRange: { start: '2026-09-01T00:00:00Z', end: '2026-10-01T00:00:00Z' },
      sort: 'date',
      count: 2,
      view: 'full',
    });
    expect(contentText(result)).toContain(
      '**criteria:** tags: comment | author: "dang" | dateRange: after 2026-09-01T00:00:00Z, before 2026-10-01T00:00:00Z | sort: date | count: 2 | view: full',
    );
  });

  it('echoes the defaults of omitted inputs and leaves unset filters out', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const result = await callSearch({ query: 'rust' });
    const criteria = criteriaOf(result);

    expect(Object.keys(criteria)).toEqual(['sort', 'count', 'view']);
    expect(criteria).toStrictEqual({ sort: 'relevance', count: 10, view: 'full' });
    expect(contentText(result)).toContain('**criteria:** sort: relevance | count: 10 | view: full');
  });

  it('echoes storyId and minPoints, and every value matches the params sent', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const result = await callSearch({
      query: 'rust',
      tags: 'poll',
      author: 'pg',
      storyId: 8863,
      minPoints: 10,
      sort: 'relevance',
      count: 7,
      view: 'compact',
    });
    const criteria = criteriaOf(result);
    const sent = sentParams();

    expect(criteria).toStrictEqual({
      tags: 'poll',
      author: 'pg',
      storyId: 8863,
      minPoints: 10,
      sort: 'relevance',
      count: 7,
      view: 'compact',
    });
    for (const key of ['tags', 'author', 'storyId', 'minPoints', 'sort', 'count', 'view']) {
      expect(criteria[key]).toBe(sent[key]);
    }
    expect(contentText(result)).toContain(
      '**criteria:** tags: poll | author: "pg" | storyId: 8863 | minPoints: 10 | sort: relevance | count: 7 | view: compact',
    );
  });

  const defaults = { sort: 'relevance', count: 10, view: 'full' };
  const defaultsLine = 'sort: relevance | count: 10 | view: full';

  it.each([
    [
      'a non-empty page',
      { query: 'rust' },
      { hits: [storyHit], nbHits: 1, nbPages: 1 },
      defaults,
      defaultsLine,
    ],
    ['an empty first page', { query: 'zzz' }, {}, defaults, defaultsLine],
    [
      'a page past the end',
      { query: 'rust', page: 4 },
      { nbHits: 3, nbPages: 1, page: 4 },
      defaults,
      defaultsLine,
    ],
    [
      'a page past the 1,000-hit ceiling',
      { tags: 'story', page: 40 },
      { nbHits: 0, nbPages: 0, page: 40 },
      { tags: 'story', ...defaults },
      `tags: story | ${defaultsLine}`,
    ],
  ])('sets criteria on %s', async (_label, input, response, criteria, line) => {
    mockSearch.mockResolvedValue(algoliaResponse(response));

    const result = await callSearch(input);

    expect(criteriaOf(result)).toStrictEqual(criteria);
    expect(contentText(result).split('\n')).toContain(`**criteria:** ${line}`);
  });

  it('leaves criteria off a call the handler rejects', async () => {
    const result = await callSearch({ tags: 'comment', minPoints: 5 });

    expect(wireError(result).data?.reason).toBe('min_points_unscored_type');
    expect(result.structuredContent).not.toHaveProperty('criteria');
    expect(contentText(result)).not.toContain('criteria');
  });

  it('leaves criteria off a call the upstream fails', async () => {
    mockSearch.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Algolia answered 503.', {
        reason: 'upstream_unavailable',
      }),
    );

    const result = await callSearch({ query: 'rust', author: 'dang' });

    expect(wireError(result).data?.reason).toBe('upstream_unavailable');
    expect(result.structuredContent).not.toHaveProperty('criteria');
    expect(contentText(result)).not.toContain('criteria');
  });

  it.each([' dang ', ' @dang '])(
    'echoes author %j as searched: trimmed, with one leading @ dropped, on both surfaces',
    async (author) => {
      mockSearch.mockResolvedValue(algoliaResponse());

      const result = await callSearch({ author });

      expect(criteriaOf(result).author).toBe('dang');
      expect(sentParams().author).toBe('dang');
      expect(contentText(result)).toContain('**criteria:** author: "dang" | sort: relevance');
    },
  );

  it.each([
    [{ start: '2024-05-05T10:00:00+02:00' }, { start: '2024-05-05T08:00:00Z' }],
    [{ end: '2024-05-05T10:00:00.5Z' }, { end: '2024-05-05T10:00:01Z' }],
    [{ start: '2024' }, { start: '2024-01-01T00:00:00Z' }],
    [{ start: '2024-05-05T10:00' }, { start: '2024-05-05T10:00:00Z' }],
    [
      { start: '2024-05-05T10:00:00.5Z', end: '2024-05-06' },
      { start: '2024-05-05T10:00:00Z', end: '2024-05-06T00:00:00Z' },
    ],
  ])('echoes dateRange %j as the whole-second UTC bounds sent', async (dateRange, expected) => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ dateRange });

    expect(criteriaOf(result).dateRange).toStrictEqual(expected);
  });

  it('renders a one-sided dateRange with only its own bound', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const text = contentText(await callSearch({ dateRange: { end: '2024-05-06' } }));

    expect(text).toContain(
      '**criteria:** dateRange: before 2024-05-06T00:00:00Z | sort: relevance',
    );
    expect(text).not.toContain('dateRange: after');
  });

  it('keeps the rewritten URL query in query, out of criteria', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const sc = structured(await callSearch({ query: 'https://www.example.com/a' }));

    expect(sc.query).toBe('example.com/a');
    expect(sc.criteria).not.toHaveProperty('query');
  });

  it('escapes author in content[] and keeps it raw in structuredContent', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());
    const author = 'mallory"**bold**`x`[a](https://evil.test<b>';

    const result = await callSearch({ author });
    const text = contentText(result);

    expect(criteriaOf(result).author).toBe(author);
    expect(text).toContain(
      '**criteria:** author: "mallory\\"\\*\\*bold\\*\\*\\`x\\`\\[a\\](https://evil.test\\<b>" | sort: relevance',
    );
  });

  it.each([
    ['with hits', { hits: [storyHit], nbHits: 1, nbPages: 1 }, '## "x\\" ## y" — search results'],
    ['without hits', {}, '"x\\" ## y" — no results.'],
  ])(
    'escapes the query heading %s so a line break cannot open a heading',
    async (_l, response, heading) => {
      mockSearch.mockResolvedValue(algoliaResponse(response));

      const result = await callSearch({ query: 'x"\n## y' });
      const text = contentText(result);

      expect(structured(result).query).toBe('x"\n## y');
      expect(text.startsWith(heading)).toBe(true);
      expect(text).not.toMatch(/^## y/m);
    },
  );

  it('describes criteria as the values sent, defaults included', () => {
    const description = searchHn.enrichment!.criteria!.description!;

    expect(description).toMatch(/sent/);
    expect(description).toMatch(/default/i);
  });

  it('describes cap as the count served (same as criteria.count)', () => {
    expect(searchHn.enrichment!.cap!.description).toBe(
      'Hits per page served (same as criteria.count).',
    );
  });
});

// ---------------------------------------------------------------------------
// #41 — hit types, poll options, and job bodies
// ---------------------------------------------------------------------------

describe('hn_search_content hit types', () => {
  /** Algolia records captured live: an Ask HN story and an option of poll 3746692, both by GreekOphion. */
  const askHnHit = {
    _tags: ['story', 'author_GreekOphion', 'story_3747180', 'ask_hn'],
    author: 'GreekOphion',
    created_at: '2012-03-23T20:42:49Z',
    created_at_i: 1332535369,
    num_comments: 0,
    objectID: '3747180',
    points: 2,
    story_id: 3747180,
    story_text: 'When I click on my name it tells me how much karma I have but not my average.',
    title: "Ask HN: Why Isn't My Average Calculated?",
    url: '',
  };
  const pollOptionHit = {
    _tags: ['pollopt', 'author_GreekOphion'],
    author: 'GreekOphion',
    created_at: '2012-03-23T19:19:37Z',
    created_at_i: 1332530377,
    objectID: '3746728',
    points: 193,
  };
  /** An older poll option whose `story_` tag names the option itself, not its poll 2595605. */
  const selfTaggedOptionHit = {
    _tags: ['pollopt', 'author_pg', 'story_2595606'],
    author: 'pg',
    created_at: '2011-05-29T01:13:53Z',
    created_at_i: 1306631633,
    objectID: '2595606',
    points: 2743,
  };
  const pollHit = {
    _tags: ['poll', 'author_jv22222'],
    author: 'jv22222',
    created_at: '2026-10-07T01:20:57Z',
    created_at_i: 1791336057,
    num_comments: 8,
    objectID: '49986710',
    points: 6,
    title: 'Poll HN: Is there a skill to coding with AI?',
  };
  const JOB_TEXT =
    'Quill | Fullstack SWE | Full-time | Remote<p>A fullstack SDK for customer-facing analytics.';
  /** A job record: its body arrives as job_text, and only the title is searched and highlighted. */
  const jobHit = {
    _tags: ['job', 'author_R_R'],
    author: 'R_R',
    created_at: '2026-09-01T17:00:14Z',
    created_at_i: 1788282014,
    job_text: JOB_TEXT,
    objectID: '49524704',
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
  const taggedComment = { ...commentHit, _tags: ['comment', 'author_bob', 'story_123'] };

  const hitsOf = async (hits: unknown[], input: Record<string, unknown> = { tags: 'story' }) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: hits as never, nbHits: hits.length, nbPages: 1 }),
    );
    const result = await callSearch(input);
    return {
      hits: structured(result).hits as Array<Record<string, unknown>>,
      text: contentText(result),
    };
  };

  it.each([
    ['story', ['story', 'author_a', 'story_1'], 'story'],
    ['ask_hn', ['story', 'author_a', 'story_1', 'ask_hn'], 'story'],
    ['show_hn ahead of story', ['show_hn', 'story', 'author_a', 'story_1'], 'story'],
    ['front_page ahead of story', ['front_page', 'author_a', 'story', 'story_1'], 'story'],
    ['comment', ['comment', 'author_a', 'story_9'], 'comment'],
    ['poll', ['poll', 'author_a'], 'poll'],
    ['pollopt', ['pollopt', 'author_a'], 'pollopt'],
    ['pollopt with a story_ tag', ['pollopt', 'author_pg', 'story_2595606'], 'pollopt'],
    ['job', ['job', 'author_a'], 'job'],
  ])('reads type from the first type tag: %s', async (_label, _tags, type) => {
    const { hits } = await hitsOf([{ ...storyHit, _tags }]);

    expect(hits[0]!.type).toBe(type);
  });

  it.each([
    ['no _tags', {}],
    ['empty _tags', { _tags: [] }],
    ['_tags without a type tag', { _tags: ['author_a', 'story_5', 'ask_hn'] }],
  ])('leaves type absent for %s, and renders as before', async (_label, tags) => {
    const { hits, text } = await hitsOf([{ ...commentHit, ...tags }]);

    expect(hits[0]).not.toHaveProperty('type');
    expect(text).toContain('### Comment on "Test Story" (story id:123)\nid:456 | bob | 5 pts |');
    expect(text).not.toContain('type:');
  });

  it('types an untagged search of GreekOphion as a story and a poll option, with no storyId on the option', async () => {
    const { hits } = await hitsOf([askHnHit, pollOptionHit], {
      author: 'GreekOphion',
      dateRange: { start: '2012-03-23', end: '2012-03-24' },
      sort: 'date',
    });

    expect(hits[0]).toMatchObject({ id: 3747180, type: 'story', storyId: 3747180 });
    expect(hits[1]).toMatchObject({ id: 3746728, type: 'pollopt', points: 193 });
    expect(hits[1]!.storyId).toBeUndefined();
  });

  it('keeps a poll option whose story_ tag is its own id a parentless poll option', async () => {
    const { hits, text } = await hitsOf([selfTaggedOptionHit], { author: 'pg' });

    expect(hits[0]!.type).toBe('pollopt');
    expect(hits[0]!.storyId).toBeUndefined();
    expect(text).not.toContain('story id:2595606');
  });

  it('gives a poll option its own heading that points to hn_get_thread', async () => {
    const { text } = await hitsOf([pollOptionHit], { author: 'GreekOphion' });

    expect(text).toContain(
      [
        '### Poll option by GreekOphion',
        'id:3746728 | type:pollopt | GreekOphion | 193 pts | 2012-03-23T19:19:37Z',
        'Option text and its poll: hn_get_thread with itemId 3746728',
      ].join('\n'),
    );
    expect(text).not.toContain('Comment on');
  });

  it('puts type:<type> after the id in the meta line of every typed hit', async () => {
    const { text } = await hitsOf([askHnHit, taggedComment, pollHit, jobHit, pollOptionHit], {
      author: 'x',
    });

    expect(text).toContain(
      "### Ask HN: Why Isn't My Average Calculated?\nid:3747180 | type:story | GreekOphion | 2 pts | 0 comments | 2012-03-23T20:42:49Z",
    );
    expect(text).toContain(
      '### Comment on "Test Story" (story id:123)\nid:456 | type:comment | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z',
    );
    expect(text).toContain(
      '### Poll HN: Is there a skill to coding with AI?\nid:49986710 | type:poll | jv22222 | 6 pts | 8 comments | 2026-10-07T01:20:57Z',
    );
    expect(text).toContain(
      '### Quill (YC W20) Is Hiring a Fullstack SWE\nid:49524704 | type:job | R_R | 2026-09-01T17:00:14Z',
    );
    expect(text).toContain('### Poll option by GreekOphion\nid:3746728 | type:pollopt |');
  });

  describe('records HN left without an author, title, or creation time', () => {
    /** Algolia records captured live. The index holds about 26,900 like these, tagged `author_None`. */
    const bareStory = {
      _tags: ['story', 'author_None', 'story_9807987'],
      objectID: '9807987',
      story_id: 9807987,
      updated_at: '2023-09-07T03:05:54Z',
    };
    const datedStory = {
      _tags: ['story', 'author_None', 'story_7098500'],
      created_at: '2014-01-21T21:23:07Z',
      created_at_i: 1390339387,
      objectID: '7098500',
      story_id: 7098500,
      updated_at: '2023-09-06T21:58:39Z',
    };
    const authorlessJob = {
      _tags: ['job', 'author_None'],
      created_at: '2025-06-19T17:00:39Z',
      created_at_i: 1750352439,
      objectID: '44320460',
      updated_at: '2025-06-22T21:51:29Z',
    };
    const authorlessComment = {
      _tags: ['comment', 'author_None', 'story_48631366'],
      created_at: '2026-06-25T16:59:05Z',
      created_at_i: 1782406745,
      objectID: '48676236',
      parent_id: 48668727,
      story_id: 48631366,
      story_title: "Dostoyevsky isn't difficult",
      story_url: 'https://www.autodidacts.io/dostoyevsky-isnt-difficult/',
      updated_at: '2026-06-25T17:00:52Z',
    };

    it.each([
      [
        'a story with neither author nor creation time',
        bareStory,
        { id: 9807987, type: 'story', storyId: 9807987, indexUpdatedAt: '2023-09-07T03:05:54Z' },
        '### Story by unknown\nid:9807987 | type:story | unknown | indexed:2023-09-07T03:05:54Z',
      ],
      [
        'a story with a creation time',
        datedStory,
        { id: 7098500, type: 'story', createdAt: '2014-01-21T21:23:07Z' },
        '### Story by unknown\nid:7098500 | type:story | unknown | 2014-01-21T21:23:07Z | indexed:',
      ],
      [
        'a job',
        authorlessJob,
        { id: 44320460, type: 'job', createdAt: '2025-06-19T17:00:39Z' },
        '### Job by unknown\nid:44320460 | type:job | unknown | 2025-06-19T17:00:39Z | indexed:',
      ],
      [
        'a comment',
        authorlessComment,
        { id: 48676236, type: 'comment', parentId: 48668727, storyId: 48631366, childCount: 0 },
        '### Comment on "Dostoyevsky isn\'t difficult" (story id:48631366)\nid:48676236 | type:comment | parent:48668727 | unknown | 0 replies | 2026-06-25T16:59:05Z | indexed:',
      ],
    ])('returns %s, and the hits around it', async (_label, record, fields, rendered) => {
      const { hits, text } = await hitsOf([askHnHit, record, jobHit], { author: 'x' });

      expect(hits.map((h) => h.id)).toEqual([3747180, fields.id, 49524704]);
      expect(hits[1]).toMatchObject(fields);
      expect(hits[1]).not.toHaveProperty('author');
      expect(text).toContain(rendered);
      expect(text).not.toContain('undefined');
    });

    it('leaves createdAt out of both surfaces when the record has none', async () => {
      const { hits, text } = await hitsOf([bareStory]);

      expect(hits[0]).not.toHaveProperty('createdAt');
      expect(text).not.toMatch(/\| {2}\||\| $/m);
    });

    it('heads a titleless hit by its type and author, never as a comment', async () => {
      const { text } = await hitsOf([
        { ...askHnHit, title: null },
        { ...pollHit, title: null },
      ]);

      expect(text).toContain('### Story by GreekOphion\nid:3747180 | type:story | GreekOphion |');
      expect(text).toContain('### Poll by jv22222\nid:49986710 | type:poll | jv22222 |');
      expect(text).not.toContain('Comment on');
    });

    it('heads an authorless poll option as by unknown', async () => {
      const { author: _author, ...option } = pollOptionHit;
      const { hits, text } = await hitsOf([option]);

      expect(hits[0]).not.toHaveProperty('author');
      expect(text).toContain(
        '### Poll option by unknown\nid:3746728 | type:pollopt | unknown | 193 pts |',
      );
    });
  });

  it('falls back to job_text for a job body, after comment_text and story_text', async () => {
    const { hits, text } = await hitsOf([jobHit], { query: 'Quill Fullstack', tags: 'job' });

    expect(vi.mocked(stripHtml)).toHaveBeenCalledWith(JOB_TEXT);
    expect(hits[0]!.text).toBe(JOB_TEXT);
    expect(text).toContain(`\n> \`\`\`\n> ${JOB_TEXT}\n> \`\`\``);
  });

  it('prefers comment_text, then story_text, over job_text', async () => {
    const { hits } = await hitsOf([
      { ...jobHit, comment_text: 'comment body', story_text: 'story body' },
      { ...jobHit, objectID: '2', story_text: 'story body' },
    ]);

    expect(hits.map((h) => h.text)).toEqual(['comment body', 'story body']);
  });

  it('leaves highlights.text to comment_text and story_text — Algolia does not highlight job_text', async () => {
    const { hits } = await hitsOf([jobHit], { query: 'Quill Fullstack', tags: 'job' });

    expect(hits[0]!.highlights).toStrictEqual({
      title: '<em>Quill</em> (YC W20) Is Hiring a <em>Fullstack</em> SWE',
      matchedWords: ['quill', 'fullstack'],
    });
  });

  it('omits the job body from both surfaces under view "compact"', async () => {
    const { hits, text } = await hitsOf([jobHit], {
      query: 'Quill Fullstack',
      tags: 'job',
      view: 'compact',
    });

    expect(hits[0]!.text).toBeUndefined();
    expect(hits[0]!.type).toBe('job');
    expect(text).not.toContain('analytics');
  });

  describe.each(['full', 'compact'])('index update time under view "%s"', (view) => {
    const UPDATED_AT = '2026-12-11T01:10:24Z';

    it('carries updated_at unchanged as indexUpdatedAt, after createdAt, on every hit type', async () => {
      const records = [askHnHit, taggedComment, pollHit, jobHit, pollOptionHit];
      const { hits, text } = await hitsOf(
        records.map((record) => ({ ...record, updated_at: UPDATED_AT })),
        { author: 'x', view },
      );

      expect(hits.map((h) => [h.type, h.createdAt, h.indexUpdatedAt])).toEqual([
        ['story', '2012-03-23T20:42:49Z', UPDATED_AT],
        ['comment', '2024-01-02T00:00:00Z', UPDATED_AT],
        ['poll', '2026-10-07T01:20:57Z', UPDATED_AT],
        ['job', '2026-09-01T17:00:14Z', UPDATED_AT],
        ['pollopt', '2012-03-23T19:19:37Z', UPDATED_AT],
      ]);
      expect(text.split('\n').filter((line) => line.startsWith('id:'))).toEqual([
        'id:3747180 | type:story | GreekOphion | 2 pts | 0 comments | 2012-03-23T20:42:49Z | indexed:2026-12-11T01:10:24Z',
        'id:456 | type:comment | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z | indexed:2026-12-11T01:10:24Z',
        'id:49986710 | type:poll | jv22222 | 6 pts | 8 comments | 2026-10-07T01:20:57Z | indexed:2026-12-11T01:10:24Z',
        'id:49524704 | type:job | R_R | 2026-09-01T17:00:14Z | indexed:2026-12-11T01:10:24Z',
        'id:3746728 | type:pollopt | GreekOphion | 193 pts | 2012-03-23T19:19:37Z | indexed:2026-12-11T01:10:24Z',
      ]);
    });

    it.each([
      ['no updated_at', {}],
      ['a null updated_at', { updated_at: null }],
      ['an empty updated_at', { updated_at: '' }],
    ])('leaves the key and the label out for a record with %s', async (_label, fields) => {
      const { hits, text } = await hitsOf(
        [
          { ...askHnHit, ...fields },
          { ...pollHit, updated_at: UPDATED_AT },
        ],
        { tags: 'story', view },
      );

      expect(hits[0]).not.toHaveProperty('indexUpdatedAt');
      expect(hits[1]!.indexUpdatedAt).toBe(UPDATED_AT);
      expect(text).toContain(
        'id:3747180 | type:story | GreekOphion | 2 pts | 0 comments | 2012-03-23T20:42:49Z\n',
      );
      expect(text.match(/indexed:/g)).toHaveLength(1);
    });
  });

  it('keeps the order Algolia returned, whatever the index update times', async () => {
    const { hits } = await hitsOf([
      { ...askHnHit, updated_at: '2023-09-06T00:00:00Z' },
      { ...pollHit, updated_at: '2026-12-15T00:00:00Z' },
      { ...jobHit, updated_at: '2024-09-20T00:00:00Z' },
    ]);

    expect(hits.map((h) => h.id)).toEqual([3747180, 49986710, 49524704]);
  });

  it('describes indexUpdatedAt as the index write time, with where to read current values, and lists it on view', () => {
    const output = z.toJSONSchema(searchHn.output) as unknown as {
      properties: {
        hits: { items: { properties: Record<string, SchemaNode>; required: string[] } };
      };
    };
    const { properties, required } = output.properties.hits.items;
    const description = properties.indexUpdatedAt?.description;

    expect(required).not.toContain('indexUpdatedAt');
    expect(description).toMatch(/last wrote this hit's record/);
    expect(description).toMatch(/not when the author edited/);
    expect(description).toMatch(/does not mean points or numComments are out of date/);
    expect(description).toMatch(/hn_get_thread with this id and depth 0/);
    expect(inputProperty('view').description).toContain(
      '(id, type, title, url, domain, author, points, numComments, childCount, createdAt, indexUpdatedAt, storyTitle, storyId, parentId, storyUrl, title highlight, matchedWords)',
    );
    /** A poll option carries its index update time too, so its record holds more than one date. */
    expect(inputProperty('tags').description).toContain(
      'records with only an id, author, vote count, and dates',
    );
  });

  it('declares type as an optional enum of the five item types, and describes job bodies as not searched', () => {
    interface HitSchema {
      properties: Record<string, SchemaNode & { enum?: string[] }>;
      required: string[];
    }
    const output = z.toJSONSchema(searchHn.output) as unknown as {
      properties: { hits: { items: HitSchema } };
    };
    const hit = output.properties.hits.items;

    expect(hit.properties.type?.enum).toEqual(['story', 'comment', 'poll', 'pollopt', 'job']);
    expect(hit.required).not.toContain('type');
    expect(hit.properties.text?.description).toMatch(/job/);
    expect(hit.properties.text?.description).toMatch(/not keyword-searched/);
  });

  it('says untagged searches include poll options, and where a poll hit finds its discussion root', () => {
    expect(inputProperty('tags').description).toMatch(/poll options/);
    const storyId = inputProperty('storyId').description!;
    expect(storyId).toMatch(/poll hit/);
    expect(storyId).toContain('item.storyId');
  });

  it('names poll hits and item.storyId in the zero-hit storyId hint', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const notice = structured(await callSearch({ storyId: 9707, tags: 'comment' })).notice;

    expect(notice).toBe(
      joined(
        'No items matched these filters: tags, storyId. Relax or change them.',
        STORY_ID_SENTENCE,
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// #53 — a comment hit names the item it replied to and its story's link
// ---------------------------------------------------------------------------

describe('hn_search_content comment parentId and storyUrl', () => {
  /** Shaped like hit 50349000: a top-level comment on Ask HN text post 50338728, whose record has no story_url. */
  const topLevelComment = {
    ...commentHit,
    objectID: '50349000',
    parent_id: 50338728,
    story_id: 50338728,
    story_title: 'Ask HN: A text post',
    _tags: ['comment', 'author_bob', 'story_50338728'],
  };
  /** A reply to that comment, in a thread whose story links out. */
  const nestedReply = {
    ...commentHit,
    objectID: '50349100',
    parent_id: 50349000,
    story_id: 50338728,
    story_title: 'Ask HN: A text post',
    story_url: 'https://example.com/post',
    _tags: ['comment', 'author_bob', 'story_50338728'],
  };

  const hitsOf = async (hits: unknown[], input: Record<string, unknown> = { tags: 'comment' }) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: hits as never, nbHits: hits.length, nbPages: 1 }),
    );
    const result = await callSearch(input);
    return {
      hits: structured(result).hits as Array<Record<string, unknown>>,
      text: contentText(result),
    };
  };

  it('gives hit 50349000 parentId 50338728 and no storyUrl, on both surfaces', async () => {
    const { hits, text } = await hitsOf([topLevelComment], {
      query: 'remote rust',
      storyId: 50338728,
      tags: 'comment',
    });

    expect(hits[0]).toMatchObject({ id: 50349000, parentId: 50338728, storyId: 50338728 });
    expect(hits[0]).not.toHaveProperty('storyUrl');
    expect(text).toContain(
      'id:50349000 | type:comment | parent:50338728 | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z\n> ```\n> This is a comment',
    );
  });

  it("names a nested reply's parent comment as its parentId, not its storyId", async () => {
    const { hits, text } = await hitsOf([nestedReply]);

    expect(hits[0]).toMatchObject({ parentId: 50349000, storyId: 50338728 });
    expect(text).toContain('id:50349100 | type:comment | parent:50349000 | bob |');
    expect(text).not.toContain('parent:50338728');
  });

  it("puts storyUrl on its own line under the meta line, trimmed as a story hit's url is", async () => {
    const { hits, text } = await hitsOf([
      { ...nestedReply, story_url: '  https://example.com/post  ' },
    ]);

    expect(hits[0]!.storyUrl).toBe('https://example.com/post');
    expect(text).toContain(
      'parent:50349000 | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z\n[story link](<https://example.com/post>)\n> ```\n> This is a comment',
    );
  });

  it.each([
    ['absent', {}],
    ['an empty string', { story_url: '' }],
    ['whitespace', { story_url: '   ' }],
    ['null', { story_url: null }],
  ])('leaves storyUrl off both surfaces when story_url is %s', async (_label, storyUrl) => {
    const { hits, text } = await hitsOf([{ ...topLevelComment, ...storyUrl }]);

    expect(hits[0]).not.toHaveProperty('storyUrl');
    expect(hits[0]!.parentId).toBe(50338728);
    expect(text).not.toContain('http');
  });

  it('leaves parentId off both surfaces when parent_id is null', async () => {
    const { hits, text } = await hitsOf([{ ...nestedReply, parent_id: null }]);

    expect(hits[0]).not.toHaveProperty('parentId');
    expect(hits[0]!.storyUrl).toBe('https://example.com/post');
    expect(text).not.toContain('parent:');
  });

  it.each([
    ['story', ['story', 'author_a', 'story_123']],
    ['poll', ['poll', 'author_a']],
    ['job', ['job', 'author_a']],
    ['pollopt', ['pollopt', 'author_a']],
  ])('carries neither field on a %s hit, whose record has neither', async (_label, _tags) => {
    const { hits, text } = await hitsOf([{ ...storyHit, story_id: 123, _tags }], {
      author: 'a',
    });

    expect(hits[0]).not.toHaveProperty('parentId');
    expect(hits[0]).not.toHaveProperty('storyUrl');
    expect(text).not.toContain('parent:');
  });
});

// ---------------------------------------------------------------------------
// #64 — count up to 1,000 served directly (no 50-hit cap or page renumbering)
// ---------------------------------------------------------------------------

describe('hn_search_content count up to 1,000', () => {
  const pageOf = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ ...storyHit, objectID: String(i + 1) }));

  /** The params object the handler handed to hn.search on its one call. */
  const sentParams = () => mockSearch.mock.calls[0]![0] as Record<string, unknown>;

  it('passes { query: "rust", count: 60, page: 1 } directly without clamping or alignment rejection', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: pageOf(60), nbHits: 600, nbPages: 10, page: 1, hitsPerPage: 60 }),
    );

    const result = await callSearch({ query: 'rust', count: 60, page: 1 });
    const sc = structured(result);

    expect(sentParams()).toMatchObject({ query: 'rust', count: 60, page: 1 });
    expect(sc.hits).toHaveLength(60);
    expect(sc).toMatchObject({ page: 1, totalPages: 10, truncated: true, shown: 60, cap: 60 });
    expect(sc.criteria).toMatchObject({ count: 60 });
    expect(sc.notice).toBe(
      'Showing 60 of 600 hits (page 1 of 10). Pass count: 60, page: 2 for more.',
    );
    expect(contentText(result)).toContain('count: 60 | view: full');
  });

  it('serves count: 1000 on page 0 in a single call with up to 1,000 hits', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: pageOf(1000),
        nbHits: 2500,
        nbPages: 1,
        page: 0,
        hitsPerPage: 1000,
      }),
    );

    const result = await callSearch({ query: 'postgres', tags: 'comment', count: 1000 });
    const sc = structured(result);

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(sentParams()).toMatchObject({
      query: 'postgres',
      tags: 'comment',
      count: 1000,
      page: 0,
    });
    expect(sc.hits).toHaveLength(1000);
    expect(sc.criteria).toMatchObject({ count: 1000 });
    expect(sc).not.toHaveProperty('truncated');
    expect(sc.notice).toBe(
      'Page 0 is the last page Algolia serves: a search returns at most 1,000 of its matches, and this one matches 2500. Split it into narrower dateRange windows to reach the rest.',
    );
  });

  it.each([
    [100, 1, 100, 10],
    [150, 6, 100, 7],
    [250, 1, 250, 4],
    [300, 1, 300, 4],
  ])(
    'passes previously-capped { count: %i, page: %i } directly without renumbering',
    async (count, page, returnedCount, nbPages) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: pageOf(returnedCount),
          nbHits: 2000,
          nbPages,
          page,
          hitsPerPage: count,
        }),
      );

      const sc = structured(await callSearch({ query: 'rust', count, page }));

      expect(sentParams()).toMatchObject({ count, page });
      expect(sc.page).toBe(page);
      expect(sc.criteria).toMatchObject({ count });
      expect(sc.notice ?? '').not.toContain('above the per-call cap');
    },
  );

  it('lands { count: 100, page: 10 } (firstHit 1000) on the past-ceiling notice', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [], nbHits: 0, nbPages: 0, page: 10, hitsPerPage: 100 }),
    );

    const sc = structured(await callSearch({ query: 'rust', count: 100, page: 10 }));

    expect(sentParams()).toMatchObject({ count: 100, page: 10 });
    expect(sc).not.toHaveProperty('truncated');
    expect(sc.notice).toBe(
      'Page 10 is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass count: 100, page: 0 to start over; if that also returns nothing, the search itself matches nothing.',
    );
  });

  it('adds nothing on page 0 when count: 100 already holds every hit', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: pageOf(30), nbHits: 30, nbPages: 1, page: 0, hitsPerPage: 100 }),
    );

    const sc = structured(await callSearch({ query: 'rust', count: 100 }));

    expect(sentParams()).toMatchObject({ count: 100, page: 0 });
    expect(sc.hits).toHaveLength(30);
    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('shown');
    expect(sc).not.toHaveProperty('cap');
    expect(sc).not.toHaveProperty('notice');
  });

  it('offers raise count (max 1000) on page 0 when count < 1000 and drops it at count: 1000', async () => {
    mockSearch.mockResolvedValueOnce(
      algoliaResponse({ hits: pageOf(50), nbHits: 400, nbPages: 8, page: 0, hitsPerPage: 50 }),
    );
    const sc50 = structured(await callSearch({ query: 'rust', count: 50 }));
    expect(sc50.notice).toBe(
      'Showing 50 of 400 hits (page 0 of 8). Pass count: 50, page: 1 for more, or keep page: 0 and raise count (max 1000).',
    );

    mockSearch.mockResolvedValueOnce(
      algoliaResponse({
        hits: pageOf(1000),
        nbHits: 2000,
        nbPages: 2,
        page: 0,
        hitsPerPage: 1000,
      }),
    );
    const sc1000 = structured(await callSearch({ query: 'rust', count: 1000 }));
    expect(sc1000.notice).toBe(
      'Showing 1000 of 2000 hits (page 0 of 2). Pass count: 1000, page: 1 for more.',
    );
  });

  it.each([1001, Number.MAX_SAFE_INTEGER])(
    'serves count: %i exactly as 1000, adding only the over-cap sentence after the page state',
    async (count) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: pageOf(1000),
          nbHits: 2500,
          nbPages: 1,
          page: 0,
          hitsPerPage: 1000,
        }),
      );

      const atCap = await callSearch({ query: 'rust', count: 1000 });
      const overCap = await callSearch({ query: 'rust', count });
      const { notice: atNotice, ...atRest } = structured(atCap);
      const { notice: overNotice, ...overRest } = structured(overCap);

      expect(mockSearch.mock.calls[1]![0]).toEqual(mockSearch.mock.calls[0]![0]);
      expect(overRest).toEqual(atRest);
      expect(overRest.criteria).toMatchObject({ count: 1000 });
      expect(overNotice).toBe(
        `Page 0 is the last page Algolia serves: a search returns at most 1,000 of its matches, and this one matches 2500. Split it into narrower dateRange windows to reach the rest. count ${count} is above the per-call cap of 1000, so this call served count: 1000.`,
      );
      expect(contentText(overCap)).toBe(
        contentText(atCap).replace(atNotice as string, overNotice as string),
      );
    },
  );

  it('says only what it served when an over-cap count holds every hit', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: pageOf(30), nbHits: 30, nbPages: 1, page: 0, hitsPerPage: 1000 }),
    );

    const result = await callSearch({ query: 'rust', count: 5000 });
    const sc = structured(result);

    expect(sc.hits).toHaveLength(30);
    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('cap');
    expect(sc.notice).toBe(
      'count 5000 is above the per-call cap of 1000, so this call served count: 1000.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('pages an over-cap count in pages of 1,000, so page 1 is past the ceiling', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [], nbHits: 0, nbPages: 0, page: 1, hitsPerPage: 1000 }),
    );

    const result = await callSearch({ query: 'rust', count: 5000, page: 1 });
    const sc = structured(result);

    expect(sentParams()).toMatchObject({ count: 1000, page: 1 });
    expect(sc.notice).toBe(
      'Page 1 is past the last page Algolia serves for this search (at most 1,000 hits per search), where totalHits and totalPages read 0. Pass count: 1000, page: 0 to start over; if that also returns nothing, the search itself matches nothing. count 5000 is above the per-call cap of 1000, so this call served count: 1000.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('follows the zero-match notice and the other input notes with the over-cap sentence', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hitsPerPage: 1000 }));

    const sc = structured(await callSearch({ query: 'rust', author: 'PG', count: 1001 }));

    expect(sc.hits).toEqual([]);
    expect(sc.notice).toBe(
      "Try broader keywords, or relax these filters: author. author must match the username's exact HN casing; hn_get_user answers user_not_found for a mis-cased name. count 1001 is above the per-call cap of 1000, so this call served count: 1000.",
    );
  });

  it('logs a clamped count, and none for a count at the cap', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));
    const clamps = async (count: number) => {
      const ctx = createMockContext();
      await searchHn.handler(searchHn.input.parse({ query: 'rust', count }), ctx);
      return (ctx.log as MockContextLogger).calls.filter((c) => c.msg.includes('per-call cap'));
    };

    expect(await clamps(1000)).toEqual([]);
    expect(await clamps(1001)).toEqual([
      {
        level: 'info',
        msg: 'Served a size input at its per-call cap',
        data: { tool: 'hn_search_content', param: 'count', requested: 1001, cap: 1000 },
      },
    ]);
  });

  it('advertises and enforces 1,000 under HN_CLAMP_LIMITS=false, serving 1,000 with no sentence', async () => {
    await parseStrictLimits();
    const { searchHn: strict } = await import(
      '@/mcp-server/tools/definitions/search-content.tool.js'
    );
    const service = await import('@/services/hn/hn-service.js');
    vi.mocked(service.getHnService).mockReturnValue({ search: mockSearch } as never);

    const schema = z.toJSONSchema(strict.input) as { properties: Record<string, unknown> };
    expect(schema.properties.count).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 1000,
      default: 10,
      description:
        'Number of results to return per page (1–1000). Algolia serves at most 1,000 hits per search, so count: 1000 on page 0 returns the entire reachable result set in one call. Pair large counts with view "compact" to keep payloads small.',
    });

    const rejected = await runToolContract(strict, { query: 'rust', count: 1001 });
    expect(wireError(rejected).data).toMatchObject({
      reason: 'invalid_arguments',
      issues: [{ path: ['count'], code: 'too_big', maximum: 1000 }],
    });
    expect(contentText(rejected)).toContain('count: Too big: expected number to be <=1000');
    expect(mockSearch).not.toHaveBeenCalled();

    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: pageOf(3), nbHits: 3, nbPages: 1, page: 0, hitsPerPage: 1000 }),
    );
    const served = structured(await runToolContract(strict, { query: 'rust', count: 1000 }));
    expect(served.hits).toHaveLength(3);
    expect(served).not.toHaveProperty('notice');
  });

  it.each([
    [0, 'Too small: expected number to be >=1'],
    [-1, 'Too small: expected number to be >=1'],
    [1.5, 'Invalid input: expected int, received number'],
    [1e20, 'Too big: expected int to be <=9007199254740991'],
  ])('rejects count: %s before any upstream call', async (count, message) => {
    const result = await callSearch({ query: 'rust', count });
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data).toMatchObject({
      reason: 'invalid_arguments',
      issues: { 0: { path: ['count'], message } },
    });
    expect(contentText(result)).toContain(`count: ${message}`);
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('removes count_page_unaligned from errors[]', () => {
    expect(searchHn.errors!.map((e) => e.reason)).not.toContain('count_page_unaligned');
  });

  it('advertises no maximum and describes 1–1000 with a larger value served at 1000', () => {
    expect(inputProperty('count')).toEqual({
      type: 'integer',
      minimum: 1,
      default: 10,
      description:
        'Number of results to return per page (1–1000). A larger value is served at 1000. Algolia serves at most 1,000 hits per search, so count: 1000 on page 0 returns the entire reachable result set in one call. Pair large counts with view "compact" to keep payloads small.',
    });
  });

  it('describes notice as covering a count served at its per-call cap', () => {
    expect(searchHn.enrichment!.notice!.description).toMatch(
      /Notes on the inputs follow it — among them .*, and a count served at its per-call cap\./,
    );
  });
});

// ---------------------------------------------------------------------------
// #55 — page size is the caller's count; long bodies change neither the page nor compact
// ---------------------------------------------------------------------------

describe('hn_search_content pages of long bodies', () => {
  /** The link of story 123, which every matched comment below belongs to. */
  const LISP_STORY_URL = 'https://example.com/lisp';
  const LISP_STORY_LINK = '[story link](<https://example.com/lisp>)';

  /** A body of `n` UTF-16 units that matches `lisp` once, at its start. */
  const lispBody = (n: number) => `lisp ${'macro '.repeat(Math.ceil(n / 6))}`.slice(0, n);

  /** A comment hit whose body matched the query, so Algolia repeats it in full as the highlight. */
  function lispComment(id: number, text: string) {
    return {
      ...commentHit,
      objectID: String(id),
      comment_text: text,
      parent_id: 123,
      story_url: LISP_STORY_URL,
      _tags: ['comment', 'author_bob', 'story_123'],
      _highlightResult: {
        comment_text: {
          value: text.replace('lisp', '<em>lisp</em>'),
          matchLevel: 'full' as const,
          matchedWords: ['lisp'],
        },
        story_title: { value: 'Test Story', matchLevel: 'none' as const, matchedWords: [] },
      },
    };
  }

  /** A story hit whose title matched, with no body. */
  const lispStory = {
    ...storyHit,
    objectID: '900',
    title: 'Lisp in Small Pieces',
    _tags: ['story', 'author_alice', 'story_900'],
    _highlightResult: {
      title: {
        value: '<em>Lisp</em> in Small Pieces',
        matchLevel: 'full' as const,
        matchedWords: ['lisp'],
      },
    },
  };

  /** Three hits carrying 150,000 bytes of body, served as page 0 of 40 at count 3. */
  const A = lispBody(90_000);
  const C = lispBody(60_000);
  function serveHeavyPage() {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [lispComment(11, A), lispStory, lispComment(12, C)],
        nbHits: 120,
        nbPages: 40,
        hitsPerPage: 3,
      }),
    );
  }

  const NEXT_PAGE =
    'Showing 3 of 120 hits (page 0 of 40). Pass count: 3, page: 1 for more, or keep page: 0 and raise count (max 1000).';

  it('serves view "compact" over long bodies exactly as before, on both surfaces', async () => {
    serveHeavyPage();

    const result = await callSearch({ query: 'lisp', count: 3, view: 'compact' });

    expect(JSON.stringify(structured(result))).toBe(
      JSON.stringify({
        hits: [
          {
            id: 11,
            type: 'comment',
            author: 'bob',
            points: 5,
            childCount: 0,
            createdAt: '2024-01-02T00:00:00Z',
            storyTitle: 'Test Story',
            storyId: 123,
            parentId: 123,
            storyUrl: LISP_STORY_URL,
            highlights: { matchedWords: ['lisp'] },
          },
          {
            id: 900,
            type: 'story',
            title: 'Lisp in Small Pieces',
            url: 'https://example.com',
            domain: 'example.com',
            author: 'alice',
            points: 100,
            numComments: 50,
            createdAt: '2024-01-01T00:00:00Z',
            highlights: { title: '<em>Lisp</em> in Small Pieces', matchedWords: ['lisp'] },
          },
          {
            id: 12,
            type: 'comment',
            author: 'bob',
            points: 5,
            childCount: 0,
            createdAt: '2024-01-02T00:00:00Z',
            storyTitle: 'Test Story',
            storyId: 123,
            parentId: 123,
            storyUrl: LISP_STORY_URL,
            highlights: { matchedWords: ['lisp'] },
          },
        ],
        query: 'lisp',
        criteria: { sort: 'relevance', count: 3, view: 'compact' },
        totalHits: 120,
        page: 0,
        totalPages: 40,
        truncated: true,
        shown: 3,
        cap: 3,
        notice: NEXT_PAGE,
      }),
    );
    expect(result.content).toStrictEqual([
      {
        type: 'text',
        text: [
          '## "lisp" — search results',
          '',
          '### Comment on "Test Story" (story id:123)',
          'id:11 | type:comment | parent:123 | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z',
          LISP_STORY_LINK,
          '',
          '> match — terms: lisp',
          '',
          '### Lisp in Small Pieces (example.com)',
          'id:900 | type:story | alice | 100 pts | 50 comments | 2024-01-01T00:00:00Z',
          '[link](<https://example.com>)',
          '',
          '> match — title: <em>Lisp</em> in Small Pieces | terms: lisp',
          '',
          '### Comment on "Test Story" (story id:123)',
          'id:12 | type:comment | parent:123 | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z',
          LISP_STORY_LINK,
          '',
          '> match — terms: lisp',
        ].join('\n'),
      },
      {
        type: 'text',
        text: [
          '',
          '',
          '**criteria:** sort: relevance | count: 3 | view: compact',
          '**totalHits:** 120',
          '**page:** 0',
          '**totalPages:** 40',
          '**truncated:** true',
          '**shown:** 3',
          '**cap:** 3',
          `> ${NEXT_PAGE}`,
        ].join('\n'),
      },
    ]);
  });

  it('keeps every hit of a full-view page of long bodies, with page, totalPages, shown, and cap', async () => {
    serveHeavyPage();

    const sc = structured(await callSearch({ query: 'lisp', count: 3 }));

    expect((sc.hits as Array<{ id: number }>).map((h) => h.id)).toStrictEqual([11, 900, 12]);
    expect(sc).toMatchObject({
      criteria: { sort: 'relevance', count: 3, view: 'full' },
      totalHits: 120,
      page: 0,
      totalPages: 40,
      truncated: true,
      shown: 3,
      cap: 3,
    });
  });

  it('serves every body and body highlight whole under view "full", however long, on both surfaces', async () => {
    serveHeavyPage();
    const highlightedA = A.replace('lisp', '<em>lisp</em>');
    const highlightedC = C.replace('lisp', '<em>lisp</em>');

    const result = await callSearch({ query: 'lisp', count: 3 });
    const sc = structured(result);

    /** 150,000 bytes of body, each served twice on each surface: as text and as its highlight. */
    expect(JSON.stringify(sc).length).toBeGreaterThan(300_000);
    expect(contentText(result).length).toBeGreaterThan(300_000);
    expect(JSON.stringify(sc)).toBe(
      JSON.stringify({
        hits: [
          {
            id: 11,
            type: 'comment',
            author: 'bob',
            points: 5,
            childCount: 0,
            createdAt: '2024-01-02T00:00:00Z',
            storyTitle: 'Test Story',
            storyId: 123,
            parentId: 123,
            storyUrl: LISP_STORY_URL,
            text: A,
            highlights: { text: highlightedA, matchedWords: ['lisp'] },
          },
          {
            id: 900,
            type: 'story',
            title: 'Lisp in Small Pieces',
            url: 'https://example.com',
            domain: 'example.com',
            author: 'alice',
            points: 100,
            numComments: 50,
            createdAt: '2024-01-01T00:00:00Z',
            highlights: { title: '<em>Lisp</em> in Small Pieces', matchedWords: ['lisp'] },
          },
          {
            id: 12,
            type: 'comment',
            author: 'bob',
            points: 5,
            childCount: 0,
            createdAt: '2024-01-02T00:00:00Z',
            storyTitle: 'Test Story',
            storyId: 123,
            parentId: 123,
            storyUrl: LISP_STORY_URL,
            text: C,
            highlights: { text: highlightedC, matchedWords: ['lisp'] },
          },
        ],
        query: 'lisp',
        criteria: { sort: 'relevance', count: 3, view: 'full' },
        totalHits: 120,
        page: 0,
        totalPages: 40,
        truncated: true,
        shown: 3,
        cap: 3,
        notice: NEXT_PAGE,
      }),
    );
    expect(result.content).toStrictEqual([
      {
        type: 'text',
        text: [
          '## "lisp" — search results',
          '',
          '### Comment on "Test Story" (story id:123)',
          'id:11 | type:comment | parent:123 | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z',
          LISP_STORY_LINK,
          '> ```',
          `> ${A}`,
          '> ```',
          '',
          '> match — terms: lisp | body:',
          '> ```',
          `> ${highlightedA}`,
          '> ```',
          '',
          '### Lisp in Small Pieces (example.com)',
          'id:900 | type:story | alice | 100 pts | 50 comments | 2024-01-01T00:00:00Z',
          '[link](<https://example.com>)',
          '',
          '> match — title: <em>Lisp</em> in Small Pieces | terms: lisp',
          '',
          '### Comment on "Test Story" (story id:123)',
          'id:12 | type:comment | parent:123 | bob | 5 pts | 0 replies | 2024-01-02T00:00:00Z',
          LISP_STORY_LINK,
          '> ```',
          `> ${C}`,
          '> ```',
          '',
          '> match — terms: lisp | body:',
          '> ```',
          `> ${highlightedC}`,
          '> ```',
        ].join('\n'),
      },
      {
        type: 'text',
        text: [
          '',
          '',
          '**criteria:** sort: relevance | count: 3 | view: full',
          '**totalHits:** 120',
          '**page:** 0',
          '**totalPages:** 40',
          '**truncated:** true',
          '**shown:** 3',
          '**cap:** 3',
          `> ${NEXT_PAGE}`,
        ].join('\n'),
      },
    ]);
  });

  it('serves one hit of 300,000 bytes whole, with no notice on its one page', async () => {
    const huge = lispBody(300_000);
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [lispComment(5, huge)], nbHits: 1, nbPages: 1 }),
    );

    const result = await callSearch({ query: 'lisp', count: 1 });
    const highlighted = huge.replace('lisp', '<em>lisp</em>');

    expect(JSON.stringify(structured(result))).toBe(
      JSON.stringify({
        hits: [
          {
            id: 5,
            type: 'comment',
            author: 'bob',
            points: 5,
            childCount: 0,
            createdAt: '2024-01-02T00:00:00Z',
            storyTitle: 'Test Story',
            storyId: 123,
            parentId: 123,
            storyUrl: LISP_STORY_URL,
            text: huge,
            highlights: { text: highlighted, matchedWords: ['lisp'] },
          },
        ],
        query: 'lisp',
        criteria: { sort: 'relevance', count: 1, view: 'full' },
        totalHits: 1,
        page: 0,
        totalPages: 1,
      }),
    );
    expect(contentText(result)).toContain(
      `\n${LISP_STORY_LINK}\n> \`\`\`\n> ${huge}\n> \`\`\`\n\n> match — terms: lisp | body:\n> \`\`\`\n> ${highlighted}\n> \`\`\`\n`,
    );
  });

  it('counts an omitted count as 10, so page counts in pages of 10', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ ...storyHit, objectID: String(i + 1) }));
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: ten, nbHits: 100, nbPages: 10, page: 2, hitsPerPage: 10 }),
    );

    const result = await callSearch({ query: 'rust', page: 2 });
    const sc = structured(result);

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({ count: 10, page: 2 }),
      expect.anything(),
    );
    expect(sc).toMatchObject({
      criteria: { sort: 'relevance', count: 10, view: 'full' },
      page: 2,
      totalPages: 10,
      truncated: true,
      shown: 10,
      cap: 10,
      notice: 'Showing 10 of 100 hits (page 2 of 10). Pass page: 3 for more.',
    });
  });

  it('advertises only the fields a hit and a page carry, and no byte budget', () => {
    const output = z.toJSONSchema(searchHn.output) as unknown as {
      properties: { hits: { items: { properties: Record<string, unknown> } } };
    };
    const advertised = JSON.stringify([
      z.toJSONSchema(searchHn.input),
      output,
      z.toJSONSchema(z.object(searchHn.enrichment!)),
    ]);

    expect(Object.keys(output.properties.hits.items.properties)).toStrictEqual([
      'id',
      'type',
      'title',
      'url',
      'domain',
      'author',
      'points',
      'numComments',
      'childCount',
      'createdAt',
      'indexUpdatedAt',
      'storyTitle',
      'storyId',
      'parentId',
      'storyUrl',
      'text',
      'excerpt',
      'highlights',
    ]);
    expect(Object.keys(searchHn.enrichment!)).toStrictEqual([
      'criteria',
      'totalHits',
      'totalHitsExact',
      'page',
      'totalPages',
      'reachableHits',
      'truncated',
      'shown',
      'cap',
      'notice',
    ]);
    /** The one byte count advertised is Algolia's limit on the query sent, not a budget on what comes back. */
    const queryLimit =
      'At most 512 bytes of UTF-8 once rewritten; a longer query is rejected before searching.';
    expect(advertised).toContain(queryLimit);
    expect(advertised.replace(queryLimit, '')).not.toMatch(/budget|\bbytes?\b|cut short/i);
  });
});

// ---------------------------------------------------------------------------
// An absent highlight is Algolia's answer, not proof the body lacks the terms
// ---------------------------------------------------------------------------

describe('hn_search_content highlight absence', () => {
  /** The advertised `highlights` node of a hit, with its `text` property. */
  function highlightsSchema() {
    const output = z.toJSONSchema(searchHn.output) as unknown as {
      properties: {
        hits: { items: { properties: { highlights: SchemaNode } } };
      };
    };
    return output.properties.hits.items.properties.highlights;
  }

  it('reads an absent body highlight as Algolia returning none, not as a body without the terms', () => {
    expect(highlightsSchema().properties?.text?.description).toBe(
      'The matched body in full, not a snippet (comment_text or story_text), HTML stripped, with matched terms wrapped in `<em>…</em>` — the same text as `text` plus its markers, so italics come back as `*…*` here too, indistinguishable from asterisks typed in the text. A literal `<em>` typed into the body is indistinguishable from a marker. Absent when Algolia returned no highlight for the body, which does not mean the body lacks the query terms: Algolia leaves some bodies that hold every term unhighlighted. Always absent under view "compact" and view "excerpt", where matchedWords still lists the matched terms.',
    );
  });

  it('reads absent highlights as Algolia returning none for any field', () => {
    expect(highlightsSchema().description).toBe(
      'Algolia per-field highlight metadata showing which terms matched and where. Absent when Algolia returned no highlight and no matched terms for any field, which does not mean the hit lacks the query terms: Algolia leaves some hits that hold every term unhighlighted.',
    );
  });

  it('drops highlights from a full-view hit whose body holds the query but which Algolia left unhighlighted (hit 9997508)', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...commentHit,
            objectID: '9997508',
            comment_text: 'We moved the queue from Redis to Postgres last year.',
            _highlightResult: {
              author: { value: 'bob', matchLevel: 'none' as const, matchedWords: [] },
              comment_text: {
                value: 'We moved the queue from Redis to Postgres last year.',
                matchLevel: 'none' as const,
                matchedWords: [],
              },
              story_title: { value: 'Test Story', matchLevel: 'none' as const, matchedWords: [] },
            },
          },
        ],
        nbHits: 1,
        nbPages: 1,
      }),
    );

    const sc = structured(await callSearch({ query: 'postgres', tags: 'comment' }));
    const [hit] = sc.hits as Array<Record<string, unknown>>;

    expect(hit!.text).toBe('We moved the queue from Redis to Postgres last year.');
    expect(hit).not.toHaveProperty('highlights');
  });
});

// ---------------------------------------------------------------------------
// #63, #71 — author accepts every character Algolia matches to no one, the
// Firebase-forbidden ones included, and rejects the two it reads as filter syntax
// ---------------------------------------------------------------------------

describe('hn_search_content author non-Firebase charset regression', () => {
  it.each([
    'a.b',
    'a#b',
    'a/b',
    'pg(',
    '(pg',
    '"pg"',
    "pg'",
    'pg|x',
    'pg:x',
    'pg;story',
    'pg%2Cstory',
    'pg，story',
    'pg）',
    'pg\u0000',
  ])('accepts author %j without local rejection and returns zero hits cleanly', async (author) => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [], nbHits: 0, nbPages: 0 }));

    const result = await callSearch({ author });
    const sc = structured(result);

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ author }), expect.anything());
    expect(sc.hits).toEqual([]);
    expect(sc.criteria).toMatchObject({ author });
    expect(contentText(result)).toContain('No results.');
  });

  const COMMA =
    'author: contains "," — author takes one account name, from a by or author field. Make one call per account, and use tags to filter by type.';
  const PARENTHESIS =
    'author: contains ")" — author takes one account name, from a by or author field.';
  const WHITESPACE =
    'author: contains whitespace — HN usernames have none; pass the account name from a by or author field, not a display name.';

  it.each([
    ['a name and a type', 'pg,story', [COMMA]],
    ['a name and an excluded type', 'pg,-story', [COMMA]],
    ['two names', 'dang,pg', [COMMA]],
    ['a trailing comma', 'pg,', [COMMA]],
    ['a leading comma', ',pg', [COMMA]],
    ['a comma after the @ strip', ' @pg, ', [COMMA]],
    ['a trailing parenthesis', 'pg)', [PARENTHESIS]],
    ['a parenthesis inside', 'p)g', [PARENTHESIS]],
    ['both characters', 'dang,pg)', [COMMA, PARENTHESIS]],
    ['two names and a space', 'pg, dang', [WHITESPACE, COMMA]],
  ])(
    'rejects %s (%j) on both surfaces, before any upstream call',
    async (_label, author, messages) => {
      const result = await callSearch({ author, query: 'rust' });
      const error = wireError(result);
      const issues = error.data!.issues as { message: string }[];

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(issues.map((issue) => `author: ${issue.message}`)).toEqual(messages);
      for (const message of messages) {
        expect(error.data?.recovery?.hint).toContain(message);
        expect(contentText(result)).toContain(message);
      }
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );
});

// ---------------------------------------------------------------------------
// #65 — searchIn: restrict searchable attributes
// ---------------------------------------------------------------------------

describe('hn_search_content searchIn', () => {
  const sentParams = () => mockSearch.mock.calls[0]![0] as Record<string, unknown>;

  it.each([
    [['title'], ['title'], ['title'], 'searchIn: title'],
    [['url'], ['url'], ['url'], 'searchIn: url'],
    [['text'], ['story_text', 'comment_text'], ['text'], 'searchIn: text'],
    [['url', 'url'], ['url'], ['url'], 'searchIn: url'],
    [
      ['title', 'url', 'title', 'text'],
      ['title', 'url', 'story_text', 'comment_text'],
      ['title', 'url', 'text'],
      'searchIn: title, url, text',
    ],
  ])(
    'maps searchIn %j to restrictSearchableAttributes %j and echoes %j on both surfaces',
    async (searchIn, restrictSearchableAttributes, echoed, trailer) => {
      mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

      const result = await callSearch({ query: 'simonwillison.net', tags: 'story', searchIn });
      const sc = structured(result);

      expect(sentParams().restrictSearchableAttributes).toEqual(restrictSearchableAttributes);
      expect(sc.criteria).toMatchObject({ searchIn: echoed, tags: 'story' });
      expect(contentText(result)).toContain(`**criteria:** ${trailer} | tags: story`);
    },
  );

  it('omits restrictSearchableAttributes and criteria.searchIn when searchIn is omitted', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const result = await callSearch({ query: 'rust' });
    const sc = structured(result);

    expect(sentParams().restrictSearchableAttributes).toBeUndefined();
    expect(sc.criteria).not.toHaveProperty('searchIn');
    expect(contentText(result)).not.toContain('searchIn:');
  });

  it.each([
    ['bare searchIn', { searchIn: ['url'] }],
    ['searchIn with other filters', { tags: 'story', searchIn: ['url'] }],
  ])(
    'rejects %s without query as search_in_requires_query before any upstream call',
    async (_label, input) => {
      const result = await callSearch(input);
      const error = wireError(result);
      const expectedHint =
        'Pass a query to search within those fields, or omit searchIn for a filter-only search.';

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('search_in_requires_query');
      expect(error.data?.recovery?.hint).toBe(expectedHint);
      expect(contentText(result)).toContain('search_in_requires_query');
      expect(contentText(result)).toContain(expectedHint);
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );

  it('rejects empty searchIn: [] and invalid field names at schema validation', async () => {
    const emptyResult = await callSearch({ query: 'rust', searchIn: [] });
    const emptyError = wireError(emptyResult);
    expect(emptyError.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(emptyError.data?.reason).toBe('invalid_arguments');
    expect(emptyError.data?.recovery?.hint).toContain('pass at least one field');

    const badResult = await callSearch({ query: 'rust', searchIn: ['story_title'] });
    expect(wireError(badResult).data?.reason).toBe('invalid_arguments');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('composes searchIn: ["url"] with the URL prefix drop on a full URL query', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const result = await callSearch({
      query: 'https://simonwillison.net/2023/Feb/15/bing/',
      tags: 'story',
      searchIn: ['url'],
    });
    const sc = structured(result);

    expect(sentParams()).toMatchObject({
      query: 'simonwillison.net/2023/Feb/15/bing/',
      tags: 'story',
      restrictSearchableAttributes: ['url'],
    });
    expect(sc.query).toBe('simonwillison.net/2023/Feb/15/bing/');
    expect(sc.criteria).toMatchObject({ searchIn: ['url'] });
    expect(sc.notice).toContain(droppedSentence('https://'));
  });

  it('names searchIn among the filters to relax on an empty first page', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [], nbHits: 0, nbPages: 0 }));

    const alone = await callSearch({ query: 'zzz', searchIn: ['url'] });
    expect(structured(alone).notice).toBe(
      'Try broader keywords, or relax these filters: searchIn.',
    );
    expect(contentText(alone)).toContain('Try broader keywords, or relax these filters: searchIn.');

    const withComment = await callSearch({ query: 'zzz', tags: 'comment', searchIn: ['url'] });
    expect(structured(withComment).notice).toBe(
      'Try broader keywords, or relax these filters: searchIn, tags.',
    );
  });

  it('populates highlights.matchedWords from url highlights on searchIn: ["url"] hits', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...storyHit,
            url: 'https://simonwillison.net/2026/Nov/1/demo/',
            _highlightResult: {
              title: { value: 'Test Story', matchLevel: 'none' as const, matchedWords: [] },
              url: {
                value: 'https://<em>simonwillison</em>.<em>net</em>/2026/Nov/1/demo/',
                matchLevel: 'full' as const,
                matchedWords: ['simonwillison', 'net'],
              },
            },
          },
        ],
        nbHits: 1,
        nbPages: 1,
      }),
    );

    const result = await callSearch({
      query: 'simonwillison.net',
      tags: 'story',
      searchIn: ['url'],
    });
    const [hit] = structured(result).hits as Array<{ highlights?: { matchedWords: string[] } }>;

    expect(hit!.highlights).toStrictEqual({ matchedWords: ['simonwillison', 'net'] });
    expect(contentText(result)).toContain('terms: simonwillison, net');
  });

  it('advertises searchIn array constraints and documents field scope', () => {
    const node = inputProperty('searchIn') as SchemaNode & {
      type?: string;
      minItems?: number;
      items?: { enum?: string[] };
    };
    expect(node.type).toBe('array');
    expect(node.minItems).toBe(1);
    expect(node.items?.enum).toEqual(['title', 'url', 'text']);
    expect(node.description).toMatch(/story_title/);
    expect(node.description).toMatch(/comments match only "text"/i);
    expect(node.description).toMatch(/jobs match only "title" or "url"/i);
  });
});

// ---------------------------------------------------------------------------
// #67 — launch_hn tag
// ---------------------------------------------------------------------------

describe('hn_search_content launch_hn tag', () => {
  const launchHit = {
    ...storyHit,
    objectID: '46001234',
    title: 'Launch HN: Acme (YC F26) – Widget compiler',
    points: 85,
    num_comments: 42,
    story_id: 46001234,
    _tags: ['story', 'author_founder', 'story_46001234', 'launch_hn'],
  };

  it('accepts tags: "launch_hn" on filter-only and keyword searches with both sort orders', async () => {
    for (const input of [
      { tags: 'launch_hn', sort: 'date', dateRange: { start: '2026-11-10' } },
      { query: 'compiler', tags: 'launch_hn', sort: 'relevance' },
    ]) {
      mockSearch.mockResolvedValueOnce(
        algoliaResponse({ hits: [launchHit], nbHits: 1, nbPages: 1 }),
      );
      const result = await callSearch(input);
      const sc = structured(result);
      const [hit] = sc.hits as Array<Record<string, unknown>>;

      expect(hit!.type).toBe('story');
      expect(sc.criteria).toMatchObject({ tags: 'launch_hn' });
      expect(contentText(result)).toContain('tags: launch_hn');
    }
  });

  it('maps launch_hn ahead of story in _tags to type "story"', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [{ ...launchHit, _tags: ['launch_hn', 'story', 'author_founder', 'story_46001234'] }],
        nbHits: 1,
        nbPages: 1,
      }),
    );
    const [hit] = structured(await callSearch({ tags: 'launch_hn' })).hits as Array<
      Record<string, unknown>
    >;
    expect(hit!.type).toBe('story');
  });

  it('composes tags: "launch_hn" with minPoints, minComments, and dateRange', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [launchHit], nbHits: 1, nbPages: 1 }));

    const result = await callSearch({
      tags: 'launch_hn',
      minPoints: 50,
      minComments: 10,
      dateRange: { start: '2026-11-10' },
    });

    expect(result.isError).toBeFalsy();
    expect(mockSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        tags: 'launch_hn',
        minPoints: 50,
        minComments: 10,
        dateRange: { start: '2026-11-10' },
      }),
      expect.anything(),
    );
  });

  it('names launch_hn alongside ask_hn, show_hn, and front_page in descriptions and recovery hints', () => {
    expect(inputProperty('tags').description).toMatch(/ask_hn.*show_hn.*launch_hn.*front_page/);
    expect(inputProperty('minPoints').description).toMatch(
      /ask_hn, show_hn, launch_hn, and front_page/,
    );
    expect(inputProperty('minComments').description).toMatch(
      /ask_hn, show_hn, launch_hn, and front_page/,
    );
    const output = z.toJSONSchema(searchHn.output) as unknown as {
      properties: { hits: { items: { properties: { type: SchemaNode } } } };
    };
    expect(output.properties.hits.items.properties.type.description).toMatch(/Launch HN/);

    const minPointsRecovery = searchHn.errors!.find(
      (e) => e.reason === 'min_points_unscored_type',
    )!.recovery;
    const minCommentsRecovery = searchHn.errors!.find(
      (e) => e.reason === 'min_comments_unscored_type',
    )!.recovery;
    expect(minPointsRecovery).toContain('story, poll, ask_hn, show_hn, launch_hn, front_page');
    expect(minCommentsRecovery).toContain('story, poll, ask_hn, show_hn, launch_hn, front_page');
  });
});

// ---------------------------------------------------------------------------
// #68 — inputAliases: limit/hitsPerPage/numResults -> count, type/content_type -> tags
// ---------------------------------------------------------------------------

describe('hn_search_content inputAliases', () => {
  const sentParams = () => mockSearch.mock.calls[0]![0] as Record<string, unknown>;

  it.each([
    ['limit', { query: 'handwriting font', limit: 5 }, { count: 5 }],
    ['hitsPerPage', { query: 'rust', hitsPerPage: 25 }, { count: 25 }],
    ['numResults', { query: 'rust', numResults: 15 }, { count: 15 }],
    ['type', { query: 'rust', type: 'story' }, { tags: 'story' }],
    ['content_type', { query: 'rust', content_type: 'comment' }, { tags: 'comment' }],
    [
      'limit + content_type together',
      { query: 'handwriting font', limit: 5, content_type: 'story' },
      { count: 5, tags: 'story' },
    ],
  ])('rewrites %s to canonical keys before calling hn.search', async (_label, input, expected) => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

    const result = await callSearch(input);
    const sc = structured(result);

    expect(sentParams()).toMatchObject(expected);
    expect(sc.criteria).toMatchObject(expected);
  });

  it.each([
    [
      'limit + count',
      { query: 'rust', limit: 5, count: 10 },
      'limit is an alias of count; send one of them, not both.',
    ],
    [
      'type + tags',
      { query: 'rust', type: 'story', tags: 'comment' },
      'type is an alias of tags; send one of them, not both.',
    ],
    [
      'two aliases for count',
      { query: 'rust', limit: 5, hitsPerPage: 10 },
      'limit and hitsPerPage are aliases of count; send one of them, not both.',
    ],
    [
      'two aliases for tags',
      { query: 'rust', type: 'story', content_type: 'comment' },
      'type and content_type are aliases of tags; send one of them, not both.',
    ],
  ])(
    'rejects collision (%s) with invalid_arguments and alias-collision hint',
    async (_label, input, hintSubstring) => {
      const result = await callSearch(input);
      const error = wireError(result);

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.data?.recovery?.hint).toContain(hintSubstring);
      expect(contentText(result)).toContain(hintSubstring);
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['content_type', { query: 'rust', content_type: 'stories' }, 'Validated content_type as tags.'],
    ['limit', { query: 'rust', limit: 0 }, 'Validated limit as count.'],
  ])(
    'rejects an invalid value under %s with target schema error and alias note',
    async (_alias, input, aliasNote) => {
      const result = await callSearch(input);
      const error = wireError(result);

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.data?.recovery?.hint).toContain(aliasNote);
      expect(contentText(result)).toContain(aliasNote);
      expect(mockSearch).not.toHaveBeenCalled();
    },
  );

  it.each(['limit', 'hitsPerPage', 'numResults'])(
    'serves an over-cap %s at the cap, naming count as the parameter',
    async (alias) => {
      mockSearch.mockResolvedValue(algoliaResponse({ hits: [storyHit], nbHits: 1, nbPages: 1 }));

      const sc = structured(await callSearch({ query: 'rust', [alias]: 1001 }));

      expect(sentParams()).toMatchObject({ count: 1000 });
      expect(sc.criteria).toMatchObject({ count: 1000 });
      expect(sc.notice).toBe(
        'count 1001 is above the per-call cap of 1000, so this call served count: 1000.',
      );
    },
  );

  it('does not advertise alias keys in tools/list inputSchema', () => {
    const schema = z.toJSONSchema(searchHn.input) as {
      properties?: Record<string, unknown>;
    };
    const keys = Object.keys(schema.properties ?? {});
    for (const alias of ['limit', 'hitsPerPage', 'numResults', 'type', 'content_type']) {
      expect(keys).not.toContain(alias);
    }
  });
});

// ---------------------------------------------------------------------------
// #87 — parentId: the direct replies to one item
// ---------------------------------------------------------------------------

describe('hn_search_content parentId', () => {
  /** The December 2026 "Who is hiring?" thread. */
  const HIRING = 50716606;

  /** A top-level posting in that thread, in the shape of a live Algolia comment record. */
  const posting = (objectID: string) => ({
    _tags: ['comment', 'author_acme', `story_${HIRING}`],
    objectID,
    title: null,
    url: null,
    author: 'acme',
    points: null,
    num_comments: null,
    created_at: '2026-12-01T17:00:00Z',
    created_at_i: 1796144400,
    comment_text: 'Acme | Remote | Visa sponsorship available',
    story_text: null,
    parent_id: HIRING,
    story_id: HIRING,
    story_title: 'Ask HN: Who is hiring? (December 2026)',
  });

  /** The params object the handler handed to hn.search on its one call. */
  const sentParams = () => mockSearch.mock.calls[0]![0] as Record<string, unknown>;

  const conflictMessage = (names: string, reasons: string) =>
    `parentId cannot be combined with ${names}: only comments carry a parent, and ${reasons}, so the search would match nothing.`;

  const RECOVERY =
    'Drop each filter the error names to search the direct replies to parentId, or drop parentId to search by those filters.';

  /** Asserts a parent_id_comments_only rejection on both surfaces, with no request sent. */
  function expectConflict(result: ToolResult, message: string) {
    const error = wireError(result);
    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('parent_id_comments_only');
    expect(error.message).toBe(message);
    expect(error.data?.recovery?.hint).toBe(RECOVERY);
    expect(contentText(result)).toContain(message);
    expect(contentText(result)).toContain(RECOVERY);
    expect(contentText(result)).toContain('parent_id_comments_only');
    expect(mockSearch).not.toHaveBeenCalled();
  }

  it('accepts a positive integer parentId and rejects anything else', () => {
    expect(searchHn.input.parse({ parentId: HIRING }).parentId).toBe(HIRING);
    for (const parentId of [0, -1, 1.5, String(HIRING), true]) {
      expect(() => searchHn.input.parse({ parentId })).toThrow();
    }
  });

  it('runs { parentId } alone as a filter-only search and returns its direct replies', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [posting('50716617'), posting('50716744')],
        nbHits: 234,
        nbPages: 117,
        exhaustiveNbHits: true,
        exhaustive: { nbHits: true },
      }),
    );

    const result = await callSearch({ parentId: HIRING, count: 2 });
    const sc = structured(result);
    const hits = sc.hits as { id: number; type?: string; parentId?: number }[];

    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(sentParams()).not.toHaveProperty('query');
    expect(sentParams().parentId).toBe(HIRING);
    expect(hits.map((h) => [h.id, h.type, h.parentId])).toEqual([
      [50716617, 'comment', HIRING],
      [50716744, 'comment', HIRING],
    ]);
    expect(sc).toMatchObject({ totalHits: 234, totalHitsExact: true });
    expect(contentText(result)).toContain('## Search results (filters only)');
    expect(contentText(result)).toContain(`id:50716617 | type:comment | parent:${HIRING} | acme`);
  });

  it.each(['story', 'poll', 'job', 'ask_hn', 'show_hn', 'launch_hn', 'front_page'])(
    'fails parentId with tags %j as parent_id_comments_only before any request',
    async (tags) => {
      const result = await callSearch({ parentId: HIRING, tags });
      expectConflict(
        result,
        conflictMessage(`tags "${tags}"`, `tags "${tags}" matches no comment`),
      );
    },
  );

  it.each([
    ['minPoints', 0, 'comments carry no points'],
    ['minPoints', 10, 'comments carry no points'],
    ['minComments', 0, 'comments carry no comment count'],
    ['minComments', 300, 'comments carry no comment count'],
  ])(
    'fails parentId with %s: %j as parent_id_comments_only before any request',
    async (name, value, reason) => {
      const result = await callSearch({ query: '"visa"', parentId: HIRING, [name]: value });
      expectConflict(result, conflictMessage(name, reason));
    },
  );

  it('names every conflicting filter in one rejection, in input order', async () => {
    const result = await callSearch({
      parentId: HIRING,
      tags: 'story',
      minPoints: 5,
      minComments: 2,
    });

    expectConflict(
      result,
      conflictMessage(
        'tags "story", minPoints, or minComments',
        'tags "story" matches no comment, comments carry no points, and comments carry no comment count',
      ),
    );
  });

  /** Without parentId, every min_* rejection keeps its reason, message, and recovery as they were. */
  describe('min_* rejections without parentId', () => {
    const POINTS_RECOVERY =
      'Drop minPoints to search comments or jobs, or search a scored type (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by points.';
    const COMMENTS_RECOVERY =
      'Drop minComments to search comments or jobs, or search a type with a comment count (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by comments.';
    const points = (tags: string) =>
      [
        'min_points_unscored_type',
        `minPoints cannot match tags "${tags}": ${tags} records carry no points, so any minPoints excludes every one.`,
        POINTS_RECOVERY,
      ] as const;
    const comments = (tags: string) =>
      [
        'min_comments_unscored_type',
        `minComments cannot match tags "${tags}": ${tags} records carry no comment count, so any minComments excludes every one.`,
        COMMENTS_RECOVERY,
      ] as const;

    it.each(
      (['comment', 'job'] as const).flatMap((tags) => [
        [tags, { minPoints: 0 }, ...points(tags)],
        [tags, { minPoints: 10, query: 'rust' }, ...points(tags)],
        [tags, { minComments: 0 }, ...comments(tags)],
        [tags, { minComments: 300, storyId: HIRING }, ...comments(tags)],
      ]),
    )(
      'fails tags %j with %j as before, byte for byte',
      async (tags, filters, reason, message, recovery) => {
        const result = await callSearch({ tags, ...filters });
        const error = wireError(result);

        expect(error.data?.reason).toBe(reason);
        expect(error.message).toBe(message);
        expect(error.data?.recovery?.hint).toBe(recovery);
        expect(contentText(result)).toContain(message);
        expect(contentText(result)).toContain(recovery);
        expect(mockSearch).not.toHaveBeenCalled();
      },
    );

    /**
     * With both set, dropping minPoints alone would only reach the minComments
     * rejection, so the recovery names both filters; following it runs.
     */
    it.each(['comment', 'job'] as const)(
      'fails tags %j with minPoints and minComments, naming both in the recovery',
      async (tags) => {
        const result = await callSearch({ tags, minPoints: 1, minComments: 1, author: 'acme' });
        const error = wireError(result);
        const [reason, message] = points(tags);
        const hint =
          'Drop minPoints and minComments to search comments or jobs, or search a scored type (story, poll, ask_hn, show_hn, launch_hn, front_page) to filter by them.';

        expect(error.data?.reason).toBe(reason);
        expect(error.message).toBe(message);
        expect(error.data?.recovery?.hint).toBe(hint);
        expect(contentText(result)).toContain(hint);
        expect(mockSearch).not.toHaveBeenCalled();

        /** The first branch, followed: drop both filters. */
        mockSearch.mockResolvedValue(algoliaResponse());
        const followed = await callSearch({ tags, author: 'acme' });
        expect(followed.isError).toBeFalsy();
        expect(mockSearch).toHaveBeenCalledTimes(1);
      },
    );
  });

  /**
   * With tags "comment" or "job", minPoints and minComments fail on their own,
   * so dropping parentId would only reach a min_* rejection: the recovery offers
   * dropping the named filters alone, and following it runs.
   */
  it.each([
    ['comment', { minPoints: 1 }, 'minPoints', 'comments carry no points'],
    ['comment', { minComments: 1 }, 'minComments', 'comments carry no comment count'],
    [
      'comment',
      { minPoints: 1, minComments: 1 },
      'minPoints or minComments',
      'comments carry no points and comments carry no comment count',
    ],
    [
      'job',
      { minPoints: 0 },
      'tags "job" or minPoints',
      'tags "job" matches no comment and comments carry no points',
    ],
    [
      'job',
      { minComments: 0 },
      'tags "job" or minComments',
      'tags "job" matches no comment and comments carry no comment count',
    ],
  ])(
    'fails parentId with tags %j and %j as parent_id_comments_only, offering only the drop that runs',
    async (tags, filters, names, reasons) => {
      const result = await callSearch({ parentId: HIRING, tags, ...filters });
      const error = wireError(result);
      const hint = 'Drop each filter the error names to search the direct replies to parentId.';

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('parent_id_comments_only');
      expect(error.message).toBe(conflictMessage(names, reasons));
      expect(error.data?.recovery?.hint).toBe(hint);
      expect(contentText(result)).toContain(error.message);
      expect(contentText(result)).toContain(hint);
      expect(mockSearch).not.toHaveBeenCalled();

      /** The hint, followed: drop each filter the message names. */
      mockSearch.mockResolvedValue(algoliaResponse());
      const followed = await callSearch({
        parentId: HIRING,
        ...(tags === 'comment' && { tags }),
      });
      expect(followed.isError).toBeFalsy();
      expect(mockSearch).toHaveBeenCalledTimes(1);

      /** The branch the hint leaves out: without parentId, a min_* rejection. */
      const withoutParent = await callSearch({ tags, ...filters });
      expect(wireError(withoutParent).data?.reason).toMatch(
        /^min_(points|comments)_unscored_type$/,
      );
    },
  );

  it('offers both branches when dropping parentId would run, and each runs', async () => {
    const result = await callSearch({ parentId: HIRING, tags: 'story', minPoints: 5 });
    expect(wireError(result).data?.recovery?.hint).toBe(RECOVERY);

    mockSearch.mockResolvedValue(algoliaResponse());
    expect((await callSearch({ parentId: HIRING })).isError).toBeFalsy();
    expect((await callSearch({ tags: 'story', minPoints: 5 })).isError).toBeFalsy();
    expect(mockSearch).toHaveBeenCalledTimes(2);
  });

  it('rejects an empty dateRange first, and a conflict before searchIn without a query', async () => {
    const empty = await callSearch({ parentId: HIRING, tags: 'story', dateRange: {} });
    expect(wireError(empty).data?.reason).toBe('invalid_date_range');

    const noQuery = await callSearch({ parentId: HIRING, tags: 'story', searchIn: ['text'] });
    expect(wireError(noQuery).data?.reason).toBe('parent_id_comments_only');

    const allowedNoQuery = await callSearch({ parentId: HIRING, searchIn: ['text'] });
    expect(wireError(allowedNoQuery).data?.reason).toBe('search_in_requires_query');
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it.each([
    ['tags "comment"', { tags: 'comment' }],
    ['storyId', { storyId: HIRING }],
    ['author', { author: 'acme' }],
    ['dateRange', { dateRange: { start: '2026-12-01', end: '2027-01-01' } }],
    ['a query', { query: '"visa"' }],
    ['sort "date"', { sort: 'date' }],
    [
      'searchIn "title", which matches no comment but is not rejected',
      { query: 'rust', searchIn: ['title'] },
    ],
    [
      'all of them at once',
      {
        query: '"visa"',
        tags: 'comment',
        storyId: HIRING,
        author: 'acme',
        dateRange: { start: '2026-12-01' },
        sort: 'date',
      },
    ],
  ])('runs parentId with %s', async (_label, filters) => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [posting('50716617')], nbHits: 1, nbPages: 1 }),
    );

    const result = await callSearch({ parentId: HIRING, ...filters });

    expect(result.isError).toBeFalsy();
    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(sentParams()).toMatchObject({ parentId: HIRING, ...filters });
  });

  it('echoes parentId in criteria right after storyId, on both surfaces, as sent', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [posting('50716617')], nbHits: 1, nbPages: 1 }),
    );

    const result = await callSearch({
      tags: 'comment',
      author: 'acme',
      storyId: HIRING,
      parentId: HIRING,
    });
    const criteria = structured(result).criteria as Record<string, unknown>;

    expect(criteria).toStrictEqual({
      tags: 'comment',
      author: 'acme',
      storyId: HIRING,
      parentId: HIRING,
      sort: 'relevance',
      count: 10,
      view: 'full',
    });
    expect(Object.keys(criteria).indexOf('parentId')).toBe(
      Object.keys(criteria).indexOf('storyId') + 1,
    );
    expect(criteria.parentId).toBe(sentParams().parentId);
    expect(contentText(result)).toContain(
      `**criteria:** tags: comment | author: "acme" | storyId: ${HIRING} | parentId: ${HIRING} | sort: relevance | count: 10 | view: full`,
    );
  });

  it('names parentId and what it takes on an empty first page of a filter-only search', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({ parentId: 999999999 });
    const notice = structured(result).notice as string;

    expect(sentParams().parentId).toBe(999999999);
    expect(notice).toBe(
      joined('No items matched these filters: parentId. Relax or change them.', PARENT_ID_SENTENCE),
    );
    expect(contentText(result)).toContain(notice);
  });

  it('adds the parentId sentence after the storyId one on an empty first page of a keyword search', async () => {
    mockSearch.mockResolvedValue(algoliaResponse());

    const result = await callSearch({
      query: 'zzz',
      tags: 'comment',
      storyId: HIRING,
      parentId: HIRING,
    });

    expect(structured(result).notice).toBe(
      joined(
        'Try broader keywords, or relax these filters: tags, storyId, parentId.',
        STORY_ID_SENTENCE,
        PARENT_ID_SENTENCE,
      ),
    );
  });

  it('leaves the parentId sentence off a page with hits and a page past the end', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [posting('50716617')], nbHits: 1, nbPages: 1 }),
    );
    const withHits = structured(await callSearch({ parentId: HIRING }));
    expect(withHits).not.toHaveProperty('notice');

    mockSearch.mockResolvedValue(algoliaResponse({ nbHits: 234, nbPages: 24, page: 30 }));
    const pastEnd = structured(await callSearch({ parentId: HIRING, page: 30 }));
    expect(pastEnd.notice).toBe(
      'Page 30 is past the last page of results (234 hits across 24 pages). Pass page: 23 for the last page, or page: 0 to start over.',
    );
  });

  it('offers parentId as a filter already set when the query holds no term', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({ hits: [posting('50716617')], nbHits: 234, nbPages: 24, parsedQuery: '' }),
    );

    const result = await callSearch({ query: '!!!', parentId: HIRING });
    const error = wireError(result);

    expect(error.data?.reason).toBe('query_without_terms');
    expect(error.data?.recovery?.hint).toBe(
      'Put at least one word or number in query, or omit query to search by the filters already set: parentId.',
    );
  });

  it('declares parent_id_comments_only as a caller-side InvalidParams reason', () => {
    const declared = searchHn.errors!.find((e) => e.reason === 'parent_id_comments_only');

    expect(declared).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      severity: 'notice',
      recovery: RECOVERY,
    });
    expect(declared!.when).toMatch(/tags other than "comment"/);
    expect(declared!.when).toMatch(/minPoints/);
    expect(declared!.when).toMatch(/minComments/);
  });

  it('names parentId wherever the filters are listed', () => {
    const recovery = searchHn.errors!.find((e) => e.reason === 'missing_query_or_filter')!.recovery;

    expect(recovery).toContain('storyId, parentId, minPoints');
    expect(inputProperty('query').description).toContain('storyId, parentId, minPoints');
    expect(searchHn.description).toMatch(/parent item \(direct replies only\)/);
  });

  it('describes what parentId matches, how it differs from storyId, and what it rejects', () => {
    const parentId = inputProperty('parentId').description;

    expect(parentId).toContain('hits[].parentId');
    expect(parentId).toMatch(/story, poll, or comment/);
    expect(parentId).toMatch(/storyId matches every comment in a discussion/);
    expect(parentId).toMatch(
      /tags other than "comment", or with minPoints or minComments, is rejected/,
    );
    expect(parentId).toMatch(/dead and deleted/);
    expect(inputProperty('storyId').description).toMatch(/parentId/);
    expect(inputProperty('minPoints').description).toMatch(/parentId/);
    expect(inputProperty('minComments').description).toMatch(/parentId/);
  });
});

// ---------------------------------------------------------------------------
// #93 — Algolia 403 and HTTP 408 classification through the tool boundary
// ---------------------------------------------------------------------------

describe('hn_search_content — Algolia 403 and HTTP 408 classification (#93)', () => {
  function stubAlgolia(status: number, body: string, headers?: Record<string, string>) {
    const spy = vi.fn(async () => new Response(body, { status, ...(headers && { headers }) }));
    vi.stubGlobal('fetch', spy);
    return spy;
  }

  beforeEach(() => {
    vi.mocked(getHnService).mockReturnValue(new HnService(1));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('surfaces Algolia 403 (HTML, no Retry-After) as upstream_rate_limited with retryable: true in 1 fetch', async () => {
    const spy = stubAlgolia(403, '<!doctype html><title>403</title>403 Forbidden', {
      'Content-Type': 'text/html',
    });

    const result = await callSearch({ query: 'rust' });
    const error = wireError(result);
    const text = contentText(result);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.message).toBe('Algolia returned HTTP 403.');
    expect(error.data).toMatchObject({
      upstream: 'Algolia',
      status: 403,
      reason: 'upstream_rate_limited',
      retryable: true,
    });
    expect(error.data).not.toHaveProperty('retryAfter');
    expect(text).toContain('Algolia returned HTTP 403.');
    expect(text).toContain('upstream_rate_limited');
    expect(text).toMatch(/several minutes.*blocked/i);
    expect(text).not.toContain('<!doctype html>');
    expect(text).not.toContain('hn.algolia.com');
  });

  it('surfaces Algolia 403 with Retry-After on both surfaces in 1 fetch', async () => {
    const spy = stubAlgolia(403, '<!doctype html><title>403</title>403 Forbidden', {
      'Content-Type': 'text/html',
      'Retry-After': '30',
    });

    const result = await callSearch({ query: 'rust' });
    const error = wireError(result);
    const text = contentText(result);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({
      upstream: 'Algolia',
      status: 403,
      reason: 'upstream_rate_limited',
      retryAfter: 30,
      retryable: true,
    });
    expect(text).toContain('retry after 30 seconds');
    expect(text).toMatch(/retry after 30 s\b/);
    expect(text).toMatch(/several minutes.*blocked/i);
  });

  it('retries Algolia 408 4 times and surfaces upstream_unavailable with retryable: true', async () => {
    vi.useFakeTimers();
    const spy = stubAlgolia(408, 'timeout');

    const pending = callSearch({ query: 'rust' });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await pending;
    const error = wireError(result);
    const text = contentText(result);

    expect(spy).toHaveBeenCalledTimes(4);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('Algolia returned HTTP 408.');
    expect(error.data).toMatchObject({
      upstream: 'Algolia',
      status: 408,
      reason: 'upstream_unavailable',
      retryable: true,
    });
    expect(text).toContain('Algolia returned HTTP 408.');
    expect(text).toContain('upstream_unavailable');
  });

  it('documents Algolia 403 and HTTP 408 in errors[] when text', () => {
    expect(searchHn.errors?.find((e) => e.reason === 'upstream_rejected')?.when).toBe(
      'Algolia answered with a 4xx status other than 403, 408, or 429 — it rejected the request as built.',
    );
    expect(searchHn.errors?.find((e) => e.reason === 'upstream_rate_limited')?.when).toContain(
      '403',
    );
    expect(searchHn.errors?.find((e) => e.reason === 'upstream_unavailable')?.when).toBe(
      'Algolia answered with HTTP 408 or a 5xx status.',
    );
  });
});

// ---------------------------------------------------------------------------
// #94 — childCount on comment hits, omitted on every other hit type
// ---------------------------------------------------------------------------

describe('hn_search_content — comment childCount (#94)', () => {
  it.each(['full', 'compact'] as const)(
    'returns childCount on comment hits (children array, 1 reply, absent, null, empty, authorless) under view "%s"',
    async (view) => {
      mockSearch.mockResolvedValue(
        algoliaResponse({
          hits: [
            {
              objectID: '50476004',
              _tags: ['comment', 'author_pierrec', 'story_50470488'],
              author: 'pierrec',
              children: [50476107],
              comment_text: 'Single indexed reply.',
              created_at: '2026-11-12T23:37:54Z',
              parent_id: 50475661,
              story_id: 50470488,
              story_title: 'Show HN: Zigzag',
              updated_at: '2026-11-13T05:27:03Z',
            },
            {
              objectID: '50475661',
              _tags: ['comment', 'author_wildpeaks', 'story_50470488'],
              author: 'wildpeaks',
              children: [50475887, 50476004],
              comment_text: 'Two indexed replies.',
              created_at: '2026-11-12T23:02:04Z',
              parent_id: 50470488,
              story_id: 50470488,
              story_title: 'Show HN: Zigzag',
              updated_at: '2026-11-13T08:21:47Z',
            },
            {
              objectID: '50475887',
              _tags: ['comment', 'author_simpsoka', 'story_50470488'],
              author: 'simpsoka',
              comment_text: 'Leaf comment without children key.',
              created_at: '2026-11-12T23:25:54Z',
              parent_id: 50475661,
              story_id: 50470488,
              story_title: 'Show HN: Zigzag',
            },
            {
              objectID: '50475888',
              _tags: ['comment', 'author_a', 'story_50470488'],
              author: 'a',
              children: null,
              comment_text: 'Comment with null children.',
              created_at: '2026-11-12T23:26:00Z',
              parent_id: 50475661,
              story_id: 50470488,
              story_title: 'Show HN: Zigzag',
            },
            {
              objectID: '50475889',
              _tags: ['comment', 'author_b', 'story_50470488'],
              author: 'b',
              children: [],
              comment_text: 'Comment with empty children.',
              created_at: '2026-11-12T23:27:00Z',
              parent_id: 50475661,
              story_id: 50470488,
              story_title: 'Show HN: Zigzag',
            },
            {
              objectID: '48676236',
              _tags: ['comment', 'author_None', 'story_48631366'],
              created_at: '2026-06-25T16:59:05Z',
              parent_id: 48668727,
              story_id: 48631366,
              story_title: "Dostoyevsky isn't difficult",
              updated_at: '2026-06-25T17:00:52Z',
            },
          ],
          nbHits: 6,
          nbPages: 1,
        }),
      );

      const result = await callSearch({ tags: 'comment', parentId: 50475661, view });
      const hits = structured(result).hits as Array<Record<string, unknown>>;
      const text = contentText(result);

      expect(hits.map((h) => [h.id, h.childCount])).toStrictEqual([
        [50476004, 1],
        [50475661, 2],
        [50475887, 0],
        [50475888, 0],
        [50475889, 0],
        [48676236, 0],
      ]);
      expect(text).toContain(
        'id:50476004 | type:comment | parent:50475661 | pierrec | 1 replies | 2026-11-12T23:37:54Z | indexed:2026-11-13T05:27:03Z',
      );
      expect(text).toContain(
        'id:50475661 | type:comment | parent:50470488 | wildpeaks | 2 replies | 2026-11-12T23:02:04Z | indexed:2026-11-13T08:21:47Z',
      );
      expect(text).toContain(
        'id:50475887 | type:comment | parent:50475661 | simpsoka | 0 replies | 2026-11-12T23:25:54Z',
      );
      expect(text).toContain(
        'id:48676236 | type:comment | parent:48668727 | unknown | 0 replies | 2026-06-25T16:59:05Z | indexed:2026-06-25T17:00:52Z',
      );
    },
  );

  it('omits childCount and replies from story, poll, job, pollopt, and untyped hits even when Algolia sends children', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            objectID: '16582136',
            _tags: ['story', 'author_Cogito', 'story_16582136'],
            author: 'Cogito',
            children: [16582247, 16582329, 16582311],
            title: 'Story with children array',
            points: 500,
            num_comments: 436,
            created_at: '2018-03-14T00:00:00Z',
          },
          {
            objectID: '3746692',
            _tags: ['poll', 'author_GreekOphion'],
            author: 'GreekOphion',
            children: [3746863, 3746877],
            title: 'Poll with children array',
            points: 100,
            num_comments: 570,
            created_at: '2012-03-23T00:00:00Z',
          },
          {
            objectID: '49524704',
            _tags: ['job', 'author_R_R'],
            author: 'R_R',
            title: 'Job posting',
            created_at: '2026-09-01T17:00:14Z',
          },
          {
            objectID: '3746728',
            _tags: ['pollopt', 'author_GreekOphion'],
            author: 'GreekOphion',
            points: 193,
            created_at: '2012-03-23T19:19:37Z',
          },
          {
            objectID: '99999',
            author: 'legacy',
            children: [100000],
            comment_text: 'Untyped record with children',
            story_id: 1,
            story_title: 'Untyped Story',
            created_at: '2020-01-01T00:00:00Z',
          },
        ],
        nbHits: 5,
        nbPages: 1,
      }),
    );

    const result = await callSearch({ query: 'test' });
    const hits = structured(result).hits as Array<Record<string, unknown>>;
    const text = contentText(result);

    for (const hit of hits) {
      expect(hit).not.toHaveProperty('childCount');
    }
    expect(text).not.toContain('replies');
  });

  it('describes childCount on searchHit and includes it in the view compact field list', () => {
    const output = z.toJSONSchema(searchHn.output) as unknown as {
      properties: {
        hits: { items: { properties: Record<string, { description?: string }> } };
      };
    };
    const childCountDesc = output.properties.hits.items.properties.childCount?.description ?? '';
    expect(childCountDesc).toMatch(/comment/i);
    expect(childCountDesc).toMatch(/indexUpdatedAt/);
    expect(childCountDesc).toMatch(/hn_get_thread/);

    expect(inputProperty('view').description).toContain('childCount');
  });
});

// ---------------------------------------------------------------------------
// #98 — opt-in excerpt view & HN_EXCERPT_VIEW switch
// ---------------------------------------------------------------------------

describe('hn_search_content view "excerpt" (#98)', () => {
  const LONG_WORDS = Array.from({ length: 45 }, (_, i) => (i === 24 ? 'postgres' : `tok${i}`));
  const LONG_BODY = LONG_WORDS.join(' ');
  const LONG_HIGHLIGHT = LONG_WORDS.map((w) => (w === 'postgres' ? '<em>postgres</em>' : w)).join(
    ' ',
  );
  const EXPECTED_CENTERED = `…${LONG_WORDS.slice(12, 37).join(' ')}…`;
  const EXPECTED_HEAD = `${LONG_WORDS.slice(0, 25).join(' ')}…`;

  async function loadExcerptDisabled() {
    vi.resetModules();
    vi.stubEnv('HN_EXCERPT_VIEW', 'false');
    const { getServerConfig } = await import('@/config/server-config.js');
    getServerConfig();
    vi.unstubAllEnvs();
    const { searchHn: disabled } = await import(
      '@/mcp-server/tools/definitions/search-content.tool.js'
    );
    const service = await import('@/services/hn/hn-service.js');
    vi.mocked(service.getHnService).mockReturnValue({ search: mockSearch } as never);
    return disabled;
  }

  it('registers the hn.search.excerpt_view OTel counter at module load', () => {
    expect(registeredCounters).toContainEqual({
      name: 'hn.search.excerpt_view',
      description: 'hn_search_content calls requesting the excerpt view',
      unit: '{calls}',
    });
  });

  it('returns centered 25-word excerpt, compact metadata, criteria.view, and separated hn_get_thread pointer', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...commentHit,
            objectID: '9999897',
            parent_id: 9996334,
            story_id: 9996334,
            story_title: 'Postgres discussion',
            story_url: 'https://example.com/pg',
            children: [10001, 10002],
            updated_at: '2023-09-07T03:22:05Z',
            _tags: ['comment', 'author_bob', 'story_9996334'],
            comment_text: LONG_BODY,
            _highlightResult: {
              comment_text: {
                value: LONG_HIGHLIGHT,
                matchLevel: 'full' as const,
                matchedWords: ['postgres'],
              },
            },
          },
        ],
        nbHits: 1,
        nbPages: 1,
        parsedQuery: 'postgres',
      }),
    );

    const result = await callSearch({ query: 'postgres', tags: 'comment', view: 'excerpt' });
    const sc = structured(result);
    const hit = (sc.hits as Array<Record<string, unknown>>)[0]!;
    const text = contentText(result);

    expect(hit).toMatchObject({
      id: 9999897,
      type: 'comment',
      parentId: 9996334,
      storyId: 9996334,
      storyTitle: 'Postgres discussion',
      storyUrl: 'https://example.com/pg',
      childCount: 2,
      indexUpdatedAt: '2023-09-07T03:22:05Z',
      excerpt: EXPECTED_CENTERED,
      highlights: { matchedWords: ['postgres'] },
    });
    expect(hit.text).toBeUndefined();
    expect(JSON.parse(JSON.stringify(hit))).not.toHaveProperty('text');
    expect(hit.highlights).not.toHaveProperty('text');
    expect(sc.criteria).toMatchObject({ tags: 'comment', view: 'excerpt' });
    expect(text).toContain(
      `> \`\`\`\n> ${EXPECTED_CENTERED}\n> \`\`\`\n\nFull text: hn_get_thread with itemId 9999897\n\n> match — terms: postgres`,
    );
    expect(text).toContain(
      '**criteria:** tags: comment | sort: relevance | count: 10 | view: excerpt',
    );
    expect(mockSearch).toHaveBeenCalledTimes(1);
    expect(counted).toEqual([
      {
        name: 'hn.search.excerpt_view',
        value: 1,
        attributes: { 'mcp.tool.name': 'hn_search_content' },
      },
    ]);
  });

  it('returns short bodies (<= 25 words) whole with no ellipsis, and starts at word 0 when unhighlighted', async () => {
    const shortBody = 'Short comment about postgres with ten words in total here.';
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...commentHit,
            objectID: '101',
            comment_text: shortBody,
            _tags: ['comment'],
          },
          {
            ...commentHit,
            objectID: '102',
            comment_text: LONG_BODY,
            _tags: ['comment'],
            _highlightResult: {
              comment_text: { value: LONG_BODY, matchLevel: 'none' as const, matchedWords: [] },
            },
          },
        ],
        nbHits: 2,
        nbPages: 1,
      }),
    );

    const result = await callSearch({ tags: 'comment', view: 'excerpt' });
    const hits = structured(result).hits as Array<Record<string, unknown>>;
    const text = contentText(result);

    expect(hits[0]!.excerpt).toBe(shortBody);
    expect(hits[0]!.excerpt).not.toContain('…');
    expect(hits[1]!.excerpt).toBe(EXPECTED_HEAD);
    expect(hits[1]).not.toHaveProperty('highlights');
    expect(text).toContain('Full text: hn_get_thread with itemId 101');
    expect(text).toContain('Full text: hn_get_thread with itemId 102');
  });

  it('handles story_text, link-only story, job_text, link-only job, poll, pollopt, and whitespace-only body', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [
          {
            ...storyHit,
            objectID: '201',
            _tags: ['story'],
            story_text: LONG_BODY,
            _highlightResult: {
              title: {
                value: 'Test <em>Story</em>',
                matchLevel: 'full' as const,
                matchedWords: ['story'],
              },
              story_text: {
                value: LONG_HIGHLIGHT,
                matchLevel: 'full' as const,
                matchedWords: ['postgres'],
              },
            },
          },
          {
            ...storyHit,
            objectID: '202',
            _tags: ['story'],
            story_text: null,
          },
          {
            objectID: '203',
            title: 'Job with description',
            author: 'founder',
            created_at: '2024-01-01T00:00:00Z',
            _tags: ['job'],
            job_text: LONG_BODY,
          },
          {
            objectID: '204',
            title: 'Link-only job',
            url: 'https://example.com/jobs',
            author: 'founder',
            created_at: '2024-01-01T00:00:00Z',
            _tags: ['job'],
            job_text: '',
          },
          {
            objectID: '205',
            title: 'Poll: Favorite DB?',
            author: 'poller',
            created_at: '2024-01-01T00:00:00Z',
            _tags: ['poll'],
          },
          {
            objectID: '206',
            author: 'poller',
            created_at: '2024-01-01T00:00:00Z',
            _tags: ['pollopt'],
          },
          {
            ...commentHit,
            objectID: '207',
            _tags: ['comment'],
            comment_text: '   \n\t  ',
          },
        ],
        nbHits: 7,
        nbPages: 1,
        parsedQuery: 'postgres',
      }),
    );

    const result = await callSearch({ query: 'postgres', view: 'excerpt' });
    const hits = structured(result).hits as Array<Record<string, unknown>>;
    const text = contentText(result);

    /** Text story keeps highlights.title + matchedWords, extracts excerpt, omits text and highlights.text. */
    expect(hits[0]!.excerpt).toBe(EXPECTED_CENTERED);
    expect(hits[0]!.highlights).toEqual({
      title: 'Test <em>Story</em>',
      matchedWords: ['story', 'postgres'],
    });
    expect(hits[0]!.text).toBeUndefined();

    /** Link-only story omits excerpt and emits no Full text pointer. */
    expect(hits[1]).not.toHaveProperty('excerpt');
    expect(text).not.toContain('Full text: hn_get_thread with itemId 202');

    /** Job with job_text starts at word 0 (jobs are never highlighted). */
    expect(hits[2]!.excerpt).toBe(EXPECTED_HEAD);
    expect(hits[2]!.text).toBeUndefined();
    expect(text).toContain('Full text: hn_get_thread with itemId 203');

    /** Link-only job, poll, pollopt, and whitespace-only comment all omit excerpt. */
    for (const idx of [3, 4, 5, 6]) {
      expect(hits[idx]).not.toHaveProperty('excerpt');
    }
    expect(text).not.toContain('Full text: hn_get_thread with itemId 204');
    expect(text).not.toContain('Full text: hn_get_thread with itemId 205');
    expect(text).toContain('Option text and its poll: hn_get_thread with itemId 206');
    expect(text).not.toContain('Full text: hn_get_thread with itemId 207');
  });

  it('never emits excerpt and never increments hn.search.excerpt_view under full or compact', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [{ ...commentHit, comment_text: LONG_BODY, _tags: ['comment'] }],
        nbHits: 1,
        nbPages: 1,
      }),
    );

    const fullRes = structured(await callSearch({ tags: 'comment', view: 'full' }));
    const compactRes = structured(await callSearch({ tags: 'comment', view: 'compact' }));

    expect((fullRes.hits as Array<Record<string, unknown>>)[0]).not.toHaveProperty('excerpt');
    expect((compactRes.hits as Array<Record<string, unknown>>)[0]).not.toHaveProperty('excerpt');
    expect(counted).toEqual([]);
  });

  it('handles empty result sets and case/whitespace coercion (#938) under view "excerpt"', async () => {
    mockSearch.mockResolvedValue(algoliaResponse({ hits: [], nbHits: 0, nbPages: 0 }));

    const result = await callSearch({ tags: 'comment', view: ' EXCERPT ' });
    const sc = structured(result);

    expect(sc.hits).toEqual([]);
    expect(sc.criteria).toMatchObject({ tags: 'comment', view: 'excerpt' });
    expect(contentText(result)).toContain('No results.');
    expect(contentText(result)).toContain('view: excerpt');
    expect(counted).toHaveLength(1);
  });

  it('does not increment hn.search.excerpt_view when a call is rejected before serving results', async () => {
    const result = await callSearch({ view: 'excerpt' });
    expect(wireError(result).data?.reason).toBe('missing_query_or_filter');
    expect(counted).toEqual([]);
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('preserves Wave 1 #96 (AT&T) and #97 (rust OR go) notices alongside view "excerpt"', async () => {
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [{ ...commentHit, comment_text: LONG_BODY, _tags: ['comment'] }],
        nbHits: 1,
        nbPages: 1,
        parsedQuery: 'AT T',
      }),
    );
    const att = structured(await callSearch({ query: 'AT&T', view: 'excerpt' }));
    expect(att.criteria).toMatchObject({ view: 'excerpt' });
    expect((att.hits as Array<Record<string, unknown>>)[0]!.excerpt).toBe(EXPECTED_HEAD);
    expect(att.notice).toMatch(/AT&T/);

    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [{ ...commentHit, comment_text: LONG_BODY, _tags: ['comment'] }],
        nbHits: 1,
        nbPages: 1,
        parsedQuery: 'rust or go',
      }),
    );
    const bool = structured(await callSearch({ query: 'rust OR go', view: 'excerpt' }));
    expect(bool.criteria).toMatchObject({ view: 'excerpt' });
    expect(bool.notice).toMatch(/Boolean operators/);
  });

  it('hides and rejects excerpt without naming it anywhere in view schemas or errors under HN_EXCERPT_VIEW=false', async () => {
    const disabled = await loadExcerptDisabled();

    const inputSchema = z.toJSONSchema(disabled.input, { io: 'input' }) as {
      properties: Record<string, { enum?: string[]; description?: string; default?: string }>;
    };
    expect(inputSchema.properties.view).toMatchObject({
      type: 'string',
      enum: ['full', 'compact'],
      default: 'full',
    });
    expect(inputSchema.properties.view!.description).not.toMatch(/excerpt/i);

    const enrichmentSchema = z.toJSONSchema(z.object(disabled.enrichment!)) as unknown as {
      properties: {
        criteria: { properties: { view: { enum?: string[]; description?: string } } };
      };
    };
    expect(enrichmentSchema.properties.criteria.properties.view).toEqual({
      type: 'string',
      enum: ['full', 'compact'],
      description: 'Projection applied to each hit.',
    });

    /** hits[].excerpt remains declared as an optional output field. */
    const outputSchema = z.toJSONSchema(disabled.output) as unknown as {
      properties: {
        hits: { items: { properties: Record<string, unknown>; required?: string[] } };
      };
    };
    expect(outputSchema.properties.hits.items.properties).toHaveProperty('excerpt');
    expect(outputSchema.properties.hits.items.required ?? []).not.toContain('excerpt');

    /** Rejects "excerpt", " EXCERPT ", and unknown "brief" without mentioning "excerpt" anywhere. */
    for (const bad of ['excerpt', ' EXCERPT ', 'brief']) {
      const rejected = await runToolContract(disabled, { tags: 'comment', view: bad } as never, {
        context: { errors: disabled.errors },
      });
      const err = wireError(rejected);
      expect(err.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(err.data?.reason).toBe('invalid_arguments');
      expect(err.message).toContain('"full"|"compact"');
      expect(err.message).not.toContain('"excerpt"');
      const hint = (err.data?.recovery as { hint?: string } | undefined)?.hint ?? '';
      expect(hint).toContain('"full"|"compact"');
      expect(hint).not.toContain('"excerpt"');
      expect(contentText(rejected)).not.toContain('"excerpt"');
    }
    expect(mockSearch).not.toHaveBeenCalled();

    /** #72 view="" still resolves to "full" and #938 view=" COMPACT " still resolves to "compact". */
    mockSearch.mockResolvedValue(
      algoliaResponse({
        hits: [{ ...commentHit, comment_text: LONG_BODY, _tags: ['comment'] }],
        nbHits: 1,
        nbPages: 1,
      }),
    );
    const blankRes = structured(
      await runToolContract(disabled, { tags: 'comment', view: '' } as never, {
        context: { errors: disabled.errors },
      }),
    );
    expect(blankRes.criteria).toMatchObject({ view: 'full' });
    expect((blankRes.hits as Array<Record<string, unknown>>)[0]).not.toHaveProperty('excerpt');

    const compactRes = structured(
      await runToolContract(disabled, { tags: 'comment', view: ' COMPACT ' } as never, {
        context: { errors: disabled.errors },
      }),
    );
    expect(compactRes.criteria).toMatchObject({ view: 'compact' });
    expect((compactRes.hits as Array<Record<string, unknown>>)[0]).not.toHaveProperty('excerpt');
  });

  it('does not parse HN_EXCERPT_VIEW at module import or schema conversion before setup()', async () => {
    vi.resetModules();
    vi.stubEnv('HN_EXCERPT_VIEW', 'maybe');
    const { searchHn: fresh } = await import(
      '@/mcp-server/tools/definitions/search-content.tool.js'
    );
    const schema = z.toJSONSchema(fresh.input, { io: 'input' }) as unknown as {
      properties: { view: { enum?: string[] } };
    };
    expect(schema.properties.view.enum).toEqual(['full', 'compact', 'excerpt']);
    vi.unstubAllEnvs();
  });
});
