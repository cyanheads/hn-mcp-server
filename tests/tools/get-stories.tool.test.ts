/**
 * @fileoverview Tests for the hn_get_stories tool.
 * @module mcp-server/tools/definitions/get-stories.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext as createFrameworkMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Only the accessor and the text helpers are faked. `settlePage` and
 * `HnService` stay real, so the partial-failure suites below run the actual
 * service against a stubbed fetch.
 */
vi.mock('@/services/hn/hn-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/hn/hn-service.js')>()),
  getHnService: vi.fn(),
  stripHtml: vi.fn((html: string) => html),
  normalizeUrl: vi.fn((url?: string) => url || undefined),
  extractDomain: vi.fn((url?: string) => {
    if (!url) return;
    try {
      return new URL(url).hostname.replace(/^www\./, '');
    } catch {
      return;
    }
  }),
}));

import { getStories } from '@/mcp-server/tools/definitions/get-stories.tool.js';
import { getHnService, HnService, type ItemSlot } from '@/services/hn/hn-service.js';
import type { HnItem } from '@/services/hn/types.js';
import {
  httpStatus,
  rejectUnmockedFetch,
  stall,
  stubHangAroundRateLimit,
  stubHnApi,
} from '../helpers/hn-api-stub.js';
import { parseStrictLimits } from '../helpers/strict-limits.js';

rejectUnmockedFetch();

function createMockContext() {
  return createFrameworkMockContext({ errors: getStories.errors });
}

/** Wrap returned items as the batch slots `fetchItems` yields. */
function slotsOf(items: HnItem[]): ItemSlot[] {
  return items.map((item) => ({ kind: 'item', id: item.id, item }));
}

function firstText(blocks: ReturnType<NonNullable<typeof getStories.format>>): string {
  const block = blocks[0];
  if (block?.type !== 'text') throw new Error('Expected a text content block');
  return block.text;
}

function makeItem(overrides: Partial<HnItem> & { id: number }): HnItem {
  return {
    type: 'story',
    by: 'testuser',
    title: `Story ${overrides.id}`,
    url: `https://example.com/${overrides.id}`,
    score: 100,
    time: 1700000000,
    descendants: 42,
    ...overrides,
  };
}

describe('getStories', () => {
  const mockService = {
    fetchFeed: vi.fn<() => Promise<number[]>>(),
    fetchItems: vi.fn<() => Promise<ItemSlot[]>>(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getHnService).mockReturnValue(mockService as any);
  });

  // ---------------------------------------------------------------------------
  // Input validation
  // ---------------------------------------------------------------------------

  describe('input validation', () => {
    it('parses valid input with defaults', () => {
      const parsed = getStories.input.parse({ feed: 'top' });
      expect(parsed).toEqual({ feed: 'top', count: 30, offset: 0 });
    });

    it('accepts a count of 1 or more, above the per-call cap included', () => {
      expect(() => getStories.input.parse({ feed: 'top', count: 0 })).toThrow();
      expect(getStories.input.parse({ feed: 'top', count: 1 }).count).toBe(1);
      expect(getStories.input.parse({ feed: 'top', count: 101 }).count).toBe(101);
      expect(getStories.input.parse({ feed: 'top', count: 1001 }).count).toBe(1001);
    });

    it('rejects invalid feed value', () => {
      expect(() => getStories.input.parse({ feed: 'invalid' })).toThrow();
    });
  });

  // ---------------------------------------------------------------------------
  // Handler
  // ---------------------------------------------------------------------------

  describe('handler', () => {
    it('returns stories with correct shape and enrichment', async () => {
      const ids = [1, 2, 3];
      const items = ids.map((id) => makeItem({ id }));

      mockService.fetchFeed.mockResolvedValue(ids);
      mockService.fetchItems.mockResolvedValue(slotsOf(items));

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'top', count: 10 });
      const result = await getStories.handler(input, ctx);

      expect(result.feed).toBe('top');
      expect(result.stories).toHaveLength(3);
      expect(result.stories[0]).toEqual({
        rank: 1,
        id: 1,
        type: 'story',
        title: 'Story 1',
        url: 'https://example.com/1',
        domain: 'example.com',
        score: 100,
        by: 'testuser',
        time: 1700000000,
        createdAt: '2023-11-14T22:13:20Z',
        descendants: 42,
      });
      expect(result.stories[0]).not.toHaveProperty('text');

      const enrichment = getEnrichment(ctx);
      expect(enrichment.total).toBe(3);
      expect(enrichment.offset).toBe(0);
      expect(enrichment.hasMore).toBe(false);
      expect(enrichment.notice).toBeUndefined();
    });

    it('derives domain from url and strips www.', async () => {
      const items = [
        makeItem({ id: 1, url: 'https://www.github.com/repo' }),
        makeItem({ id: 2, url: 'https://news.ycombinator.com/item?id=42' }),
      ];
      mockService.fetchFeed.mockResolvedValue([1, 2]);
      mockService.fetchItems.mockResolvedValue(slotsOf(items));

      const ctx = createMockContext();
      const result = await getStories.handler(getStories.input.parse({ feed: 'top' }), ctx);

      expect(result.stories[0]!.domain).toBe('github.com');
      expect(result.stories[1]!.domain).toBe('news.ycombinator.com');
    });

    it('omits domain when url is absent or unparseable', async () => {
      const { url: _url, ...withoutUrl } = makeItem({ id: 1 });
      const items = [withoutUrl, makeItem({ id: 2, url: 'not a url' })];
      mockService.fetchFeed.mockResolvedValue([1, 2]);
      mockService.fetchItems.mockResolvedValue(slotsOf(items));

      const ctx = createMockContext();
      const result = await getStories.handler(getStories.input.parse({ feed: 'top' }), ctx);

      expect(result.stories[0]!).not.toHaveProperty('domain');
      expect(result.stories[1]!).not.toHaveProperty('domain');
    });

    it('paginates with offset and sets hasMore in enrichment', async () => {
      const ids = Array.from({ length: 50 }, (_, i) => i + 1);
      const pageItems = [makeItem({ id: 11 }), makeItem({ id: 12 })];

      mockService.fetchFeed.mockResolvedValue(ids);
      mockService.fetchItems.mockResolvedValue(slotsOf(pageItems));

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'new', count: 2, offset: 10 });
      const result = await getStories.handler(input, ctx);

      expect(mockService.fetchItems).toHaveBeenCalledWith(
        [11, 12],
        expect.anything(),
        expect.any(Number),
      );
      expect(result.stories.map((s) => s.rank)).toEqual([11, 12]);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.offset).toBe(10);
      expect(enrichment.hasMore).toBe(true);
    });

    it('bounds the feed fetch and the item batch by one deadline, 50 s after the call starts', async () => {
      vi.useFakeTimers();
      try {
        mockService.fetchFeed.mockResolvedValue([1, 2]);
        mockService.fetchItems.mockResolvedValue(
          slotsOf([makeItem({ id: 1 }), makeItem({ id: 2 })]),
        );
        const startedAt = Date.now();

        await getStories.handler(
          getStories.input.parse({ feed: 'top', count: 2 }),
          createMockContext(),
        );

        expect(mockService.fetchFeed).toHaveBeenCalledWith(
          'top',
          expect.anything(),
          startedAt + 50_000,
        );
        expect(mockService.fetchItems).toHaveBeenCalledWith(
          [1, 2],
          expect.anything(),
          startedAt + 50_000,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('sets hasMore false when at end of feed', async () => {
      const ids = [1, 2, 3];
      mockService.fetchFeed.mockResolvedValue(ids);
      mockService.fetchItems.mockResolvedValue(slotsOf(ids.map((id) => makeItem({ id }))));

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'best', count: 10, offset: 0 });
      await getStories.handler(input, ctx);

      expect(getEnrichment(ctx).hasMore).toBe(false);
    });

    it('emits notice when feed is empty', async () => {
      mockService.fetchFeed.mockResolvedValue([]);
      mockService.fetchItems.mockResolvedValue([]);

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'ask' });
      const result = await getStories.handler(input, ctx);

      expect(result.stories).toEqual([]);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.total).toBe(0);
      expect(enrichment.notice).toMatch(/empty/i);
    });

    it('emits notice when offset is past end of feed', async () => {
      const ids = [1, 2, 3];
      mockService.fetchFeed.mockResolvedValue(ids);
      mockService.fetchItems.mockResolvedValue([]);

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'top', count: 10, offset: 100 });
      await getStories.handler(input, ctx);

      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toMatch(/offset/i);
      expect(enrichment.notice).toMatch(/100/);
    });

    it('counts the dropped items when a page is empty because every item was dead', async () => {
      const ids = Array.from({ length: 10 }, (_, i) => i + 1);
      const deadItems = ids.slice(0, 5).map((id) => makeItem({ id, dead: true }));
      mockService.fetchFeed.mockResolvedValue(ids);
      mockService.fetchItems.mockResolvedValue(slotsOf(deadItems));

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'top', count: 5, offset: 0 });
      await getStories.handler(input, ctx);

      expect(getEnrichment(ctx).notice).toBe(
        'No live stories on this page of the top feed (offset:0, total:10). 5 of the 5 items on this page are omitted: 5 dead. Pass offset: 5 for the next page, or raise count (max 100).',
      );
    });

    it('filters out dead, deleted, and absent items and counts them on the final page', async () => {
      const ids = [1, 2, 3, 4];
      const items = [
        makeItem({ id: 1 }),
        makeItem({ id: 2, dead: true }),
        makeItem({ id: 3, deleted: true }),
      ];

      mockService.fetchFeed.mockResolvedValue(ids);
      mockService.fetchItems.mockResolvedValue([...slotsOf(items), { kind: 'absent', id: 4 }]);

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'top', count: 10 });
      const result = await getStories.handler(input, ctx);

      expect(result.stories.map((s) => [s.id, s.rank])).toEqual([[1, 1]]);
      const enrichment = getEnrichment(ctx);
      expect(enrichment.notice).toBe(
        '3 of the 4 items on this page are omitted: 1 deleted, 1 dead, 1 missing.',
      );
      expect(enrichment).not.toHaveProperty('truncated');
    });

    it('passes text through stripHtml', async () => {
      const items = [makeItem({ id: 1, text: '<p>Hello <b>world</b></p>' })];
      mockService.fetchFeed.mockResolvedValue([1]);
      mockService.fetchItems.mockResolvedValue(slotsOf(items));

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'ask' });
      const result = await getStories.handler(input, ctx);

      const { stripHtml } = await import('@/services/hn/hn-service.js');
      expect(stripHtml).toHaveBeenCalledWith('<p>Hello <b>world</b></p>');
      expect(result.stories[0]!.text).toBe('<p>Hello <b>world</b></p>');
    });

    it('omits text when item has no text field', async () => {
      const items = [makeItem({ id: 1 })];
      mockService.fetchFeed.mockResolvedValue([1]);
      mockService.fetchItems.mockResolvedValue(slotsOf(items));

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'top' });
      const result = await getStories.handler(input, ctx);

      expect(result.stories[0]!).not.toHaveProperty('text');
    });

    it('preserves absence for sparse upstream fields instead of fabricating defaults', async () => {
      // HN Firebase may omit score/by/time/title on degraded/edge items.
      // Per sparse-upstream guidance, the tool must NOT substitute 0/''/epoch —
      // the absence should propagate to the output.
      const sparse: HnItem = { id: 42, type: 'story' };
      mockService.fetchFeed.mockResolvedValue([42]);
      mockService.fetchItems.mockResolvedValue(slotsOf([sparse]));

      const ctx = createMockContext();
      const input = getStories.input.parse({ feed: 'top' });
      const result = await getStories.handler(input, ctx);

      const story = result.stories[0]!;
      expect(story.id).toBe(42);
      expect(story.type).toBe('story');
      expect(story).not.toHaveProperty('title');
      expect(story).not.toHaveProperty('url');
      expect(story).not.toHaveProperty('score');
      expect(story).not.toHaveProperty('by');
      expect(story).not.toHaveProperty('time');
      expect(story).not.toHaveProperty('createdAt');
      expect(story).not.toHaveProperty('descendants');
      expect(story).not.toHaveProperty('text');

      // Output still validates against the schema.
      expect(() => getStories.output.parse(result)).not.toThrow();
    });

    it('format() renders sparse stories without inventing facts', () => {
      const blocks = getStories.format!({
        stories: [{ rank: 1, id: 42, type: 'story' }],
        feed: 'top',
      });

      const text = firstText(blocks);
      // Falls back to type label when title is unknown.
      expect(text).toContain('[1] [story]');
      // Only id is rendered in meta — no fabricated "0 pts" or "by ".
      expect(text).toContain('id:42');
      expect(text).not.toMatch(/\d+ pts/);
      expect(text).not.toMatch(/by\s+\|/);
      expect(text).not.toMatch(/by\s*$/);
    });
  });

  // ---------------------------------------------------------------------------
  // Format
  // ---------------------------------------------------------------------------

  describe('format', () => {
    it('returns feed name message for empty stories', () => {
      const blocks = getStories.format!({
        stories: [],
        feed: 'show',
      });

      expect(blocks).toEqual([{ type: 'text', text: 'show feed — no stories' }]);
    });

    it('renders stories with rank, title, points, comments, and url', () => {
      const blocks = getStories.format!({
        stories: [
          {
            rank: 1,
            id: 1,
            title: 'Test Story',
            url: 'https://example.com',
            domain: 'example.com',
            score: 200,
            by: 'author',
            time: 1700000000,
            createdAt: '2023-11-14T22:13:20Z',
            descendants: 55,
            type: 'story',
          },
        ],
        feed: 'top',
      });

      expect(blocks).toHaveLength(1);
      const text = firstText(blocks);
      expect(text).toContain('## top stories');
      expect(text).toContain('[1] Test Story (example.com)');
      expect(text).toContain(
        '200 pts | by author | 55 comments | 2023-11-14T22:13:20Z (t:1700000000)',
      );
      expect(text).toContain('id:1');
      expect(text).toContain('\n[link](<https://example.com>)');
    });

    it('omits domain parens when domain is absent', () => {
      const blocks = getStories.format!({
        stories: [
          {
            rank: 1,
            id: 1,
            title: 'Ask HN: Best Editor?',
            score: 50,
            by: 'curious',
            time: 1700000000,
            createdAt: '2023-11-14T22:13:20Z',
            descendants: 20,
            type: 'story',
          },
        ],
        feed: 'ask',
      });

      const text = firstText(blocks);
      expect(text).toContain('[1] Ask HN: Best Editor?\n');
      expect(text).not.toMatch(/\(\)/);
    });

    it('omits comments section for items without descendants', () => {
      const blocks = getStories.format!({
        stories: [
          {
            rank: 1,
            id: 1,
            title: 'Job Post',
            score: 10,
            by: 'employer',
            time: 1700000000,
            createdAt: '2023-11-14T22:13:20Z',
            type: 'job',
          },
        ],
        feed: 'jobs',
      });

      const text = firstText(blocks);
      expect(text).toContain('[1] Job Post');
      expect(text).toContain('10 pts | by employer');
      expect(text).toContain('id:1');
      expect(text).not.toContain('comments');
    });

    it('omits url line for text-only posts', () => {
      const blocks = getStories.format!({
        stories: [
          {
            rank: 1,
            id: 1,
            title: 'Ask HN: Something',
            score: 75,
            by: 'curious',
            time: 1700000000,
            createdAt: '2023-11-14T22:13:20Z',
            descendants: 30,
            type: 'story',
          },
        ],
        feed: 'ask',
      });

      const text = firstText(blocks);
      expect(text).toContain('[1] Ask HN: Something');
      expect(text).toContain('75 pts | by curious | 30 comments');
      expect(text).not.toMatch(/https?:|link/);
    });
  });
});

// ---------------------------------------------------------------------------
// Security and edge cases
// ---------------------------------------------------------------------------

describe('getStories — security and edge cases', () => {
  const mockService = {
    fetchFeed: vi.fn<() => Promise<number[]>>(),
    fetchItems: vi.fn<() => Promise<ItemSlot[]>>(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getHnService).mockReturnValue(mockService as any);
  });

  it('rejects offset below 0', () => {
    expect(() => getStories.input.parse({ feed: 'top', offset: -1 })).toThrow();
  });

  it('rejects non-integer count passed as string (type coercion not applied)', () => {
    // The schema uses z.number(), so a string should fail
    expect(() => getStories.input.parse({ feed: 'top', count: 'ten' as any })).toThrow();
  });

  it.each([
    ['count', { count: 1.5 }],
    ['offset', { offset: 1.5 }],
  ])('rejects fractional %s', (_field, overrides) => {
    expect(() => getStories.input.parse({ feed: 'top', ...overrides })).toThrow();
  });

  it('output schema validates correctly on non-empty result', () => {
    const result = {
      stories: [
        {
          rank: 1,
          id: 1,
          type: 'story',
          title: 'Test',
          score: 10,
          by: 'alice',
          time: 1,
          createdAt: '1970-01-01T00:00:01Z',
        },
      ],
      feed: 'top',
    };
    expect(() => getStories.output.parse(result)).not.toThrow();
  });

  it('rejects a story without a rank', () => {
    const result = { stories: [{ id: 1, type: 'story' }], feed: 'top' };
    expect(() => getStories.output.parse(result)).toThrow();
  });

  it('format() does not emit internal env var values in any story field', async () => {
    process.env.HN_CONCURRENCY_LIMIT = 'SECRET_SENTINEL';
    const items = [makeItem({ id: 1 })];
    mockService.fetchFeed.mockResolvedValue([1]);
    mockService.fetchItems.mockResolvedValue(slotsOf(items));

    const ctx = createMockContext();
    const result = await getStories.handler(getStories.input.parse({ feed: 'top' }), ctx);
    const blocks = getStories.format!(result);

    for (const block of blocks) {
      if (block.type === 'text') {
        expect(block.text).not.toContain('SECRET_SENTINEL');
      }
    }
    delete process.env.HN_CONCURRENCY_LIMIT;
  });

  it('handles unicode story title and url without mangling', async () => {
    const items = [makeItem({ id: 1, title: 'Русский заголовок', url: 'https://примеры.рф/путь' })];
    mockService.fetchFeed.mockResolvedValue([1]);
    mockService.fetchItems.mockResolvedValue(slotsOf(items));

    const ctx = createMockContext();
    const result = await getStories.handler(getStories.input.parse({ feed: 'top' }), ctx);

    expect(result.stories[0]!.title).toBe('Русский заголовок');
    expect(result.stories[0]!.url).toBe('https://примеры.рф/путь');
  });

  it('handles a single-item feed with count=1 and offset=0 correctly', async () => {
    mockService.fetchFeed.mockResolvedValue([999]);
    mockService.fetchItems.mockResolvedValue(slotsOf([makeItem({ id: 999 })]));

    const ctx = createMockContext();
    const input = getStories.input.parse({ feed: 'jobs', count: 1, offset: 0 });
    const result = await getStories.handler(input, ctx);

    expect(result.stories).toHaveLength(1);
    expect(result.stories[0]!.id).toBe(999);
  });

  it('handles max count=100 without throwing', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => i + 1);
    mockService.fetchFeed.mockResolvedValue(ids);
    mockService.fetchItems.mockResolvedValue(slotsOf(ids.map((id) => makeItem({ id }))));

    const ctx = createMockContext();
    const input = getStories.input.parse({ feed: 'top', count: 100 });
    const result = await getStories.handler(input, ctx);

    expect(result.stories).toHaveLength(100);
  });
});

// ---------------------------------------------------------------------------
// Contract-level result helpers
// ---------------------------------------------------------------------------

type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

function structured(result: ToolResult): Record<string, unknown> {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

function contentText(result: ToolResult): string {
  return result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

// ---------------------------------------------------------------------------
// Pagination notices — terminal pages versus truncation
// ---------------------------------------------------------------------------

describe('getStories — pagination notices', () => {
  const mockService = {
    fetchFeed: vi.fn<() => Promise<number[]>>(),
    fetchItems: vi.fn<(ids: number[]) => Promise<ItemSlot[]>>(),
  };

  const feed500 = Array.from({ length: 500 }, (_, i) => i + 1);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getHnService).mockReturnValue(mockService as any);
    mockService.fetchFeed.mockResolvedValue(feed500);
    mockService.fetchItems.mockImplementation(async (ids) =>
      slotsOf(ids.map((id) => makeItem({ id }))),
    );
  });

  function call(input: Record<string, unknown>): Promise<ToolResult> {
    return runToolContract(getStories, input as never, {
      context: { errors: getStories.errors },
    });
  }

  it('keeps truncated/shown/cap while more stories remain', async () => {
    const sc = structured(await call({ feed: 'top', count: 30, offset: 0 }));
    expect(sc).toMatchObject({ hasMore: true, truncated: true, shown: 30, cap: 30 });
  });

  it('names the next offset and the count ceiling instead of the framework default', async () => {
    const result = await call({ feed: 'top', count: 30, offset: 30 });
    const notice = structured(result).notice as string;

    expect(notice).toBe(
      'Showing items 31–60 of 500 in the top feed. Pass offset: 60 for the next page, or raise count (max 100).',
    );
    expect(notice).not.toContain('narrow with filters');
    expect(contentText(result)).toContain(notice);
  });

  it('drops the raise-count suggestion when count is already at its max', async () => {
    const notice = structured(await call({ feed: 'top', count: 100, offset: 0 })).notice;
    expect(notice).toBe(
      'Showing items 1–100 of 500 in the top feed. Pass offset: 100 for the next page.',
    );
  });

  it('reports the last page as terminal — no truncated, shown, cap, or notice', async () => {
    const result = await call({ feed: 'top', count: 3, offset: 497 });
    const sc = structured(result);

    expect(sc.hasMore).toBe(false);
    expect(sc.stories).toHaveLength(3);
    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('shown');
    expect(sc).not.toHaveProperty('cap');
    expect(sc).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('capped');
  });

  it('reports a page that exactly consumes a short feed as terminal', async () => {
    mockService.fetchFeed.mockResolvedValue([1, 2, 3]);
    const sc = structured(await call({ feed: 'jobs', count: 3, offset: 0 }));

    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('notice');
  });

  it('names the next offset on an all-dead page that still has stories behind it', async () => {
    mockService.fetchItems.mockImplementation(async (ids) =>
      slotsOf(ids.map((id) => makeItem({ id, dead: true }))),
    );

    const result = await call({ feed: 'new', count: 5, offset: 10 });
    const sc = structured(result);
    const notice = sc.notice as string;

    expect(sc).toMatchObject({ truncated: true, shown: 0, cap: 5 });
    expect(notice).toBe(
      'No live stories on this page of the new feed (offset:10, total:500). 5 of the 5 items on this page are omitted: 5 dead. Pass offset: 15 for the next page, or raise count (max 100).',
    );
    expect(contentText(result)).toContain(notice);
  });

  it('keeps the offset-past-end notice without truncation', async () => {
    const sc = structured(await call({ feed: 'top', count: 10, offset: 600 }));

    expect(sc).not.toHaveProperty('truncated');
    expect(sc.notice).toMatch(/past the end/);
  });

  it('describes truncated as more stories remaining, and notice as covering pagination', () => {
    const enrichment = getStories.enrichment as Record<string, { description?: string }>;
    expect(enrichment.truncated!.description).toMatch(/more stories remain/i);
    expect(enrichment.notice!.description).not.toMatch(/Absent on non-empty result pages/);
  });
});

// ---------------------------------------------------------------------------
// count above the per-call cap — served at the cap, not rejected
// ---------------------------------------------------------------------------

describe('getStories — count above the per-call cap', () => {
  const mockService = {
    fetchFeed: vi.fn<() => Promise<number[]>>(),
    fetchItems: vi.fn<(ids: number[]) => Promise<ItemSlot[]>>(),
  };

  const feed500 = Array.from({ length: 500 }, (_, i) => i + 1);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getHnService).mockReturnValue(mockService as any);
    mockService.fetchFeed.mockResolvedValue(feed500);
    mockService.fetchItems.mockImplementation(async (ids) =>
      slotsOf(ids.map((id) => makeItem({ id }))),
    );
  });

  function call(input: Record<string, unknown>): Promise<ToolResult> {
    return runToolContract(getStories, input as never, {
      context: { errors: getStories.errors },
    });
  }

  it('serves count: 101 as the first 100 stories, naming the cap and the next offset', async () => {
    const result = await call({ feed: 'top', count: 101 });
    const sc = structured(result);
    const stories = sc.stories as { id: number }[];

    expect(mockService.fetchItems).toHaveBeenCalledWith(
      feed500.slice(0, 100),
      expect.anything(),
      expect.any(Number),
    );
    expect(stories.map((s) => s.id)).toEqual(feed500.slice(0, 100));
    expect(sc).toMatchObject({ hasMore: true, truncated: true, shown: 100, cap: 100 });
    expect(sc.notice).toBe(
      'Showing items 1–100 of 500 in the top feed. count 101 is above the per-call cap of 100, so this call served count: 100. Pass offset: 100 for the next page.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('serves count: 1000 as the first 100 stories of the window asked for', async () => {
    const result = await call({ feed: 'best', count: 1000, offset: 200 });
    const sc = structured(result);
    const stories = sc.stories as { id: number }[];

    expect(stories.map((s) => s.id)).toEqual(feed500.slice(200, 300));
    expect(sc).toMatchObject({ offset: 200, cap: 100, shown: 100 });
    expect(sc.notice).toBe(
      'Showing items 201–300 of 500 in the best feed. count 1000 is above the per-call cap of 100, so this call served count: 100. Pass offset: 300 for the next page.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it.each([1001, Number.MAX_SAFE_INTEGER])(
    'serves count: %i exactly as 100, adding only the over-cap sentence before the next offset',
    async (count) => {
      const atCap = await call({ feed: 'top', count: 100 });
      const overCap = await call({ feed: 'top', count });
      const { notice: atNotice, ...atRest } = structured(atCap);
      const { notice: overNotice, ...overRest } = structured(overCap);

      expect(mockService.fetchItems).toHaveBeenLastCalledWith(
        feed500.slice(0, 100),
        expect.anything(),
        expect.any(Number),
      );
      expect(overRest).toEqual(atRest);
      expect(overNotice).toBe(
        `Showing items 1–100 of 500 in the top feed. count ${count} is above the per-call cap of 100, so this call served count: 100. Pass offset: 100 for the next page.`,
      );
      expect(contentText(overCap)).toBe(
        contentText(atCap).replace(atNotice as string, overNotice as string),
      );
    },
  );

  it('logs a clamped count by tool and parameter, and nothing for a count at the cap', async () => {
    const clamps = async (count: number) => {
      const ctx = createMockContext();
      await getStories.handler(getStories.input.parse({ feed: 'top', count }), ctx);
      return (ctx.log as MockContextLogger).calls.filter((c) => c.msg.includes('per-call cap'));
    };

    expect(await clamps(100)).toEqual([]);
    expect(await clamps(101)).toEqual([
      {
        level: 'info',
        msg: 'Served a size input at its per-call cap',
        data: { tool: 'hn_get_stories', param: 'count', requested: 101, cap: 100 },
      },
    ]);
  });

  it.each([
    [0, 'Too small: expected number to be >=1'],
    [-1, 'Too small: expected number to be >=1'],
    [1.5, 'Invalid input: expected int, received number'],
    [1e20, 'Too big: expected int to be <=9007199254740991'],
  ])('rejects count: %s before any upstream call', async (count, message) => {
    const result = await call({ feed: 'top', count });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: { reason: 'invalid_arguments', issues: { 0: { path: ['count'], message } } },
      },
    });
    expect(contentText(result)).toContain(`count: ${message}`);
    expect(mockService.fetchFeed).not.toHaveBeenCalled();
  });

  it('names the cap on a capped page that reaches the end of the feed, still terminal', async () => {
    const result = await call({ feed: 'top', count: 150, offset: 450 });
    const sc = structured(result);

    expect(mockService.fetchItems).toHaveBeenCalledWith(
      feed500.slice(450),
      expect.anything(),
      expect.any(Number),
    );
    expect((sc.stories as { id: number }[]).map((s) => s.id)).toEqual(feed500.slice(450));
    expect(sc.hasMore).toBe(false);
    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('shown');
    expect(sc).not.toHaveProperty('cap');
    expect(sc.notice).toBe(
      'count 150 is above the per-call cap of 100, so this call served count: 100.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('adds nothing to a last page read at the cap itself', async () => {
    const sc = structured(await call({ feed: 'top', count: 100, offset: 450 }));

    expect(sc.hasMore).toBe(false);
    expect(sc).not.toHaveProperty('notice');
  });

  it('follows the offset-past-end notice with the over-cap sentence', async () => {
    const result = await call({ feed: 'top', count: 500, offset: 600 });
    const sc = structured(result);

    expect(sc.stories).toEqual([]);
    expect(sc.notice).toBe(
      'Offset 600 is past the end of the top feed (500 items). Reset offset below 500. count 500 is above the per-call cap of 100, so this call served count: 100.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('follows the empty-feed notice with the over-cap sentence', async () => {
    mockService.fetchFeed.mockResolvedValue([]);
    const sc = structured(await call({ feed: 'jobs', count: 101 }));

    expect(sc.notice).toBe(
      'jobs feed is empty. count 101 is above the per-call cap of 100, so this call served count: 100.',
    );
  });

  it('carries every sentence on a last page: omitted count, over-cap, then the failure and its wait', async () => {
    mockService.fetchItems.mockImplementation(async (ids) => [
      {
        kind: 'failed',
        id: ids[0]!,
        error: rateLimited('throttled', {
          reason: 'upstream_rate_limited',
          retryAfter: 7,
        }),
      },
      ...slotsOf([makeItem({ id: ids[1]!, dead: true })]),
      ...slotsOf(ids.slice(2).map((id) => makeItem({ id }))),
    ]);

    const result = await call({ feed: 'top', count: 250, offset: 450 });
    const sc = structured(result);

    expect(sc.failedIds).toEqual([451]);
    expect(sc.notice).toBe(
      '1 of the 50 items on this page is omitted: 1 dead. count 250 is above the per-call cap of 100, so this call served count: 100. Could not fetch 1 of 50 items on this page (id 451). The HN API is rate-limiting this server: wait 7 seconds before retrying. Retry with offset: 450, or pass an id as itemId to hn_get_thread to fetch that story alone.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('keeps the failure retry and the next offset beside the over-cap sentence', async () => {
    mockService.fetchItems.mockImplementation(async (ids) => [
      { kind: 'failed', id: ids[0]!, error: new Error('upstream down') },
      ...slotsOf(ids.slice(1).map((id) => makeItem({ id }))),
    ]);

    const sc = structured(await call({ feed: 'top', count: 250, offset: 100 }));

    expect(sc.failedIds).toEqual([101]);
    expect(sc.notice).toBe(
      'Showing items 101–200 of 500 in the top feed. count 250 is above the per-call cap of 100, so this call served count: 100. Could not fetch 1 of 100 items on this page (id 101). Retry with offset: 100, or pass an id as itemId to hn_get_thread to fetch that story alone. Pass offset: 200 for the next page.',
    );
  });

  it('orders every sentence: page state, omitted count, over-cap, failure, next offset', async () => {
    mockService.fetchItems.mockImplementation(async (ids) => [
      { kind: 'failed', id: ids[0]!, error: new Error('upstream down') },
      ...slotsOf([makeItem({ id: ids[1]!, dead: true })]),
      ...slotsOf(ids.slice(2).map((id) => makeItem({ id }))),
    ]);

    const sc = structured(await call({ feed: 'top', count: 250, offset: 100 }));

    expect(sc.failedIds).toEqual([101]);
    expect(sc.notice).toBe(
      'Showing items 101–200 of 500 in the top feed. 1 of the 100 items on this page is omitted: 1 dead. count 250 is above the per-call cap of 100, so this call served count: 100. Could not fetch 1 of 100 items on this page (id 101). Retry with offset: 100, or pass an id as itemId to hn_get_thread to fetch that story alone. Pass offset: 200 for the next page.',
    );
  });

  it('advertises no maximum and describes the per-call cap', () => {
    const schema = z.toJSONSchema(getStories.input) as {
      properties: Record<string, { maximum?: number; description?: string }>;
    };
    expect(schema.properties.count).toEqual({
      type: 'integer',
      minimum: 1,
      default: 30,
      description:
        'Number of stories to return, at most 100 per call. A larger value is served at 100, and the notice names the offset for the next page. Larger counts take longer.',
    });
  });

  it('advertises and enforces 100 under HN_CLAMP_LIMITS=false, serving 100 with no sentence', async () => {
    await parseStrictLimits();
    const { getStories: strict } = await import(
      '@/mcp-server/tools/definitions/get-stories.tool.js'
    );
    const service = await import('@/services/hn/hn-service.js');
    vi.mocked(service.getHnService).mockReturnValue(mockService as any);

    const schema = z.toJSONSchema(strict.input) as { properties: Record<string, unknown> };
    expect(schema.properties.count).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 30,
      description: 'Number of stories to return, at most 100 per call. Larger counts take longer.',
    });

    const rejected = await runToolContract(strict, { feed: 'top', count: 101 });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_arguments',
          issues: [{ path: ['count'], code: 'too_big', maximum: 100 }],
        },
      },
    });
    expect(contentText(rejected)).toContain('count: Too big: expected number to be <=100');
    expect(mockService.fetchFeed).not.toHaveBeenCalled();

    const served = structured(await runToolContract(strict, { feed: 'top', count: 100 }));
    expect(served.stories).toHaveLength(100);
    expect(served.notice).toBe(
      'Showing items 1–100 of 500 in the top feed. Pass offset: 100 for the next page.',
    );
  });
});

describe('getStories — output descriptions', () => {
  it('describes descendants as the live-comment count, not the total', () => {
    const schema = z.toJSONSchema(getStories.output) as unknown as {
      properties: {
        stories: { items: { properties: Record<string, { description?: string }> } };
      };
    };
    const description = schema.properties.stories.items.properties.descendants?.description;
    expect(description).toBe(
      "HN's count of live comments in the thread (descendants); dead and deleted comments are not counted. Absent for jobs.",
    );
  });

  it('requires rank and describes it as the feed position, gaps marking omitted or failed items', () => {
    const schema = z.toJSONSchema(getStories.output) as unknown as {
      properties: {
        stories: {
          items: { properties: Record<string, { description?: string }>; required: string[] };
        };
      };
    };
    const { items } = schema.properties.stories;
    expect(items.required).toContain('rank');
    expect(items.properties.rank?.description).toBe(
      "1-based position in the feed's ranking when fetched: offset plus the story's slot on this page, counted before omitted or failed items drop out. A gap between consecutive ranks marks an item omitted as deleted, dead, or missing, or one in failedIds.",
    );
  });

  it('describes the notice as counting omitted items, absent only when nothing was omitted, failed, or capped', () => {
    const { description } = getStories.enrichment!.notice!;
    expect(description).toMatch(/how many items on this page were omitted, by kind/);
    expect(description).toMatch(/how long to wait first when the HN API rate-limited any/);
    expect(description).toMatch(
      /Absent on the last page of a non-empty result when nothing on it was omitted or failed and count was not above the cap\.$/,
    );
  });

  it('describes cap as the size served, and the notice as naming a count served at its cap', () => {
    expect(getStories.enrichment!.cap!.description).toBe(
      'The count value served: as passed, or 100 when count was above that cap.',
    );
    expect(getStories.enrichment!.notice!.description).toMatch(/served at its per-call cap/);
  });
});

// ---------------------------------------------------------------------------
// Partial item failures — the real HnService against a stubbed HN API
// ---------------------------------------------------------------------------

describe('getStories — partial item failures', () => {
  const story = (id: number, extra: Partial<HnItem> = {}): HnItem => ({
    id,
    type: 'story',
    title: `Story ${id}`,
    by: 'author',
    score: 10,
    ...extra,
  });

  /** A feed of `ids` whose items all load, with `overrides` replacing individual item routes. */
  function feed(ids: number[], overrides: Record<number, unknown> = {}) {
    return stubHnApi({
      '/topstories.json': ids,
      ...Object.fromEntries(ids.map((id) => [`/item/${id}.json`, overrides[id] ?? story(id)])),
    });
  }

  /** Run the tool, letting fake timers drive any retry backoff to completion. */
  async function call(input: Record<string, unknown>): Promise<ToolResult> {
    const pending = runToolContract(getStories, input as never, {
      context: { errors: getStories.errors },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    return pending;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(getHnService).mockReturnValue(new HnService(3));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('names a failed item on both surfaces instead of returning a silently shorter page', async () => {
    feed([101, 102, 103], { 102: httpStatus(500) });

    const result = await call({ feed: 'top', count: 3 });
    const sc = structured(result);
    const notice = sc.notice as string;

    expect((sc.stories as Array<{ id: number }>).map((s) => s.id)).toEqual([101, 103]);
    expect(sc.failedIds).toEqual([102]);
    expect(notice).toBe(
      'Could not fetch 1 of 3 items on this page (id 102). Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.',
    );
    expect(notice).not.toMatch(/deleted or flagged/);

    const text = contentText(result);
    expect(text).toContain('id:101');
    expect(text).toContain('id:103');
    expect(text).toContain(notice);
    expect(text).toContain('**Failed to load:** 102');
  });

  it('lists every failed id and keeps the next-page guidance while more stories remain', async () => {
    feed([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], { 4: httpStatus(503), 6: httpStatus(503) });

    const sc = structured(await call({ feed: 'top', count: 3, offset: 3 }));

    expect(sc).toMatchObject({
      truncated: true,
      shown: 1,
      cap: 3,
      hasMore: true,
      failedIds: [4, 6],
    });
    expect(sc.notice).toBe(
      'Showing items 4–6 of 10 in the top feed. Could not fetch 2 of 3 items on this page (ids 4, 6). Retry with offset: 3, or pass an id as itemId to hn_get_thread to fetch that story alone. Pass offset: 6 for the next page, or raise count (max 100).',
    );
  });

  it('counts the dead item apart from the failed one when together they leave nothing live', async () => {
    feed([101, 102], { 101: httpStatus(500), 102: story(102, { dead: true }) });

    const result = await call({ feed: 'top', count: 2 });
    const sc = structured(result);

    expect(sc.stories).toEqual([]);
    expect(sc.failedIds).toEqual([101]);
    expect(sc.notice).toBe(
      '1 of the 2 items on this page is omitted: 1 dead. Could not fetch 1 of 2 items on this page (id 101). Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.',
    );
    expect(sc.notice).not.toMatch(/deleted or flagged/);
    expect(contentText(result)).toContain('**Failed to load:** 101');
  });

  it('throws the classified upstream error when every requested item failed', async () => {
    feed([101, 102, 103], {
      101: httpStatus(500),
      102: httpStatus(500),
      103: httpStatus(500),
    });

    const result = await call({ feed: 'top', count: 3 });
    const error = (
      result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
    ).error;

    expect(result.isError).toBe(true);
    expect(error.data).toMatchObject({ reason: 'upstream_unavailable', status: 500 });
    expect(contentText(result)).not.toMatch(/deleted or flagged/);
  });

  it('stops at a rate-limited item and surfaces its Retry-After when the whole page fails', async () => {
    const { requested } = feed([101, 102, 103, 104, 105, 106, 107], {
      ...Object.fromEntries(
        [101, 102, 103, 104, 105, 106, 107].map((id) => [
          id,
          httpStatus(429, { 'Retry-After': '120' }),
        ]),
      ),
    });

    const result = await call({ feed: 'top', count: 7 });
    const error = (
      result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
    ).error;

    /** Three workers start three fetches; the rest are reported failed, never requested. */
    expect(requested().filter((p) => p.startsWith('/item/'))).toHaveLength(3);
    expect(result.isError).toBe(true);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', retryAfter: 120 });
    expect(contentText(result)).toContain('retry after 120 seconds');
    expect(contentText(result)).toMatch(/retry after 120 s\b/);
  });

  it('reports the slots a rate limit skipped as failed alongside the stories that loaded', async () => {
    vi.mocked(getHnService).mockReturnValue(new HnService(1));
    const { requested } = feed([1, 2, 3, 4], { 2: httpStatus(429, { 'Retry-After': '120' }) });

    const result = await call({ feed: 'top', count: 4 });
    const sc = structured(result);

    expect(requested()).toEqual(['/topstories.json', '/item/1.json', '/item/2.json']);
    expect((sc.stories as Array<{ id: number }>).map((s) => s.id)).toEqual([1]);
    expect(sc.failedIds).toEqual([2, 3, 4]);
    const notice =
      'Could not fetch 3 of 4 items on this page (ids 2, 3, 4). The HN API is rate-limiting this server: wait 120 seconds before retrying. Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.';
    expect(sc.notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it('names the wait between the omitted count and the next page when a later page is partly throttled', async () => {
    feed([1, 2, 3, 4, 5, 6, 7], {
      4: story(4, { deleted: true }),
      5: httpStatus(429, { 'Retry-After': '120' }),
    });

    const sc = structured(await call({ feed: 'top', count: 3, offset: 3 }));

    expect((sc.stories as Array<{ id: number }>).map((s) => s.id)).toEqual([6]);
    expect(sc).toMatchObject({ failedIds: [5], hasMore: true, shown: 1, cap: 3 });
    expect(sc.notice).toBe(
      'Showing items 4–6 of 7 in the top feed. 1 of the 3 items on this page is omitted: 1 deleted. Could not fetch 1 of 3 items on this page (id 5). The HN API is rate-limiting this server: wait 120 seconds before retrying. Retry with offset: 3, or pass an id as itemId to hn_get_thread to fetch that story alone. Pass offset: 6 for the next page, or raise count (max 100).',
    );
  });

  it('carries no failure field or failure notice when every item loaded', async () => {
    feed([101, 102]);

    const result = await call({ feed: 'top', count: 2 });
    const sc = structured(result);

    expect(sc).not.toHaveProperty('failedIds');
    expect(sc).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('Failed to load');
  });

  it('fetches nothing and reports no failure for an offset past the end', async () => {
    const { requested } = feed([101, 102]);

    const sc = structured(await call({ feed: 'top', count: 5, offset: 9 }));

    expect(requested()).toEqual(['/topstories.json']);
    expect(sc).not.toHaveProperty('failedIds');
    expect(sc.notice).toMatch(/past the end/);
  });
});

// ---------------------------------------------------------------------------
// Feed rank and omitted items — the real HnService against a stubbed HN API
// ---------------------------------------------------------------------------

describe('getStories — feed rank and omitted items', () => {
  const story = (id: number, extra: Partial<HnItem> = {}): HnItem => ({
    id,
    type: 'story',
    title: `Story ${id}`,
    by: 'author',
    score: 10,
    ...extra,
  });

  /**
   * The `top` feed of `ids`, every item a live story unless `overrides` replaces
   * its route — `null` included, Firebase's answer for a missing item.
   */
  function feed(ids: number[], overrides: Record<number, unknown> = {}) {
    return stubHnApi({
      '/topstories.json': ids,
      ...Object.fromEntries(
        ids.map((id) => [
          `/item/${id}.json`,
          Object.hasOwn(overrides, id) ? overrides[id] : story(id),
        ]),
      ),
    });
  }

  /** Run the tool, letting fake timers drive any retry backoff to completion. */
  async function call(input: Record<string, unknown>): Promise<ToolResult> {
    const pending = runToolContract(getStories, input as never, {
      context: { errors: getStories.errors },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    return pending;
  }

  /** Each `[rank]` label `format()` rendered, in order. */
  const labels = (result: ToolResult) => contentText(result).match(/^\[\d+\]/gm);

  const ranksOf = (sc: Record<string, unknown>) =>
    (sc.stories as Array<{ id: number; rank: number }>).map((s) => [s.id, s.rank]);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.mocked(getHnService).mockReturnValue(new HnService(3));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe('rank', () => {
    it('labels each story with its position in the feed, offset included, on both surfaces', async () => {
      feed(Array.from({ length: 40 }, (_, i) => 1001 + i));

      const result = await call({ feed: 'top', count: 3, offset: 30 });

      expect(ranksOf(structured(result))).toEqual([
        [1031, 31],
        [1032, 32],
        [1033, 33],
      ]);
      expect(labels(result)).toEqual(['[31]', '[32]', '[33]']);
      expect(contentText(result)).toContain('[31] Story 1031\n');
    });

    it.each([
      ['dead', story(102, { dead: true }), []],
      ['deleted', story(102, { deleted: true }), []],
      ['missing', null, []],
      ['failed', httpStatus(500), [102]],
    ])(
      'keeps rank 3 on the third story when the second slot is %s',
      async (_kind, route, failedIds) => {
        feed([101, 102, 103], { 102: route });

        const result = await call({ feed: 'top', count: 3 });
        const sc = structured(result);

        expect(ranksOf(sc)).toEqual([
          [101, 1],
          [103, 3],
        ]);
        expect(labels(result)).toEqual(['[1]', '[3]']);
        expect(sc.failedIds ?? []).toEqual(failedIds);
      },
    );

    it('gives a job its position in the feed fetched', async () => {
      const job = story(202, { type: 'job', title: 'Hiring' });
      stubHnApi({
        '/jobstories.json': [301, 302, 202],
        '/topstories.json': [101, 202],
        '/item/101.json': story(101),
        '/item/202.json': job,
        '/item/301.json': story(301, { type: 'job' }),
        '/item/302.json': story(302, { type: 'job' }),
      });

      const jobs = structured(await call({ feed: 'jobs', count: 3 }));
      const top = structured(await call({ feed: 'top', count: 2 }));

      expect(ranksOf(jobs)).toContainEqual([202, 3]);
      expect(ranksOf(top)).toContainEqual([202, 2]);
    });
  });

  describe('omitted items', () => {
    it('counts each kind on a final page, with no pagination hint', async () => {
      feed([101, 102, 103, 104, 105], {
        102: story(102, { dead: true }),
        103: story(103, { deleted: true }),
        104: null,
      });

      const result = await call({ feed: 'top', count: 5 });
      const sc = structured(result);

      expect(ranksOf(sc)).toEqual([
        [101, 1],
        [105, 5],
      ]);
      expect(sc.notice).toBe(
        '3 of the 5 items on this page are omitted: 1 deleted, 1 dead, 1 missing.',
      );
      expect(sc.hasMore).toBe(false);
      for (const key of ['truncated', 'shown', 'cap', 'failedIds']) {
        expect(sc).not.toHaveProperty(key);
      }
      expect(contentText(result)).toContain(sc.notice as string);
    });

    it('puts the count between the page state and the next offset while more stories remain', async () => {
      feed([101, 102, 103, 104, 105, 106, 107, 108, 109, 110], {
        102: story(102, { dead: true }),
      });

      const sc = structured(await call({ feed: 'top', count: 3 }));

      expect(sc).toMatchObject({ truncated: true, shown: 2, cap: 3 });
      expect(sc.notice).toBe(
        'Showing items 1–3 of 10 in the top feed. 1 of the 3 items on this page is omitted: 1 dead. Pass offset: 3 for the next page, or raise count (max 100).',
      );
    });

    it('accounts for every slot apart: live, omitted, and failed, the failed id uncounted', async () => {
      feed([101, 102, 103], { 102: httpStatus(500), 103: story(103, { dead: true }) });

      const result = await call({ feed: 'top', count: 3 });
      const sc = structured(result);

      expect(ranksOf(sc)).toEqual([[101, 1]]);
      expect(sc.failedIds).toEqual([102]);
      expect(sc.notice).toBe(
        '1 of the 3 items on this page is omitted: 1 dead. Could not fetch 1 of 3 items on this page (id 102). Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.',
      );
      expect(sc).not.toHaveProperty('truncated');
    });

    it.each([
      [
        'every slot dropped',
        [101, 102, 103],
        { 101: story(101, { deleted: true }), 102: story(102, { dead: true }), 103: null },
        'No live stories on this page of the top feed (offset:0, total:3). 3 of the 3 items on this page are omitted: 1 deleted, 1 dead, 1 missing.',
      ],
      [
        'its one slot dead',
        [101],
        { 101: story(101, { dead: true }) },
        'No live stories on this page of the top feed (offset:0, total:1). 1 of the 1 item on this page is omitted: 1 dead.',
      ],
    ])(
      'replaces the deletion guess with the count on an empty final page: %s',
      async (_label, ids, overrides, notice) => {
        feed(ids, overrides);

        const result = await call({ feed: 'top', count: 5 });
        const sc = structured(result);

        expect(sc.stories).toEqual([]);
        expect(sc.notice).toBe(notice);
        expect(sc).not.toHaveProperty('truncated');
        expect(contentText(result)).toContain(notice);
      },
    );
  });
});

// ---------------------------------------------------------------------------
// The per-call time budget (#47) — the real HnService at its default
// concurrency against a stubbed HN API, on the fake clock with jitter pinned
// ---------------------------------------------------------------------------

describe('getStories — the per-call time budget', () => {
  const HUNG = stall(Number.POSITIVE_INFINITY);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => 501 + i);

  /** The top feed of `n` stories 501…, every id in `hung` never answering. */
  function topFeed(n: number, hung: readonly number[] = []) {
    return stubHnApi({
      '/topstories.json': ids(n),
      ...Object.fromEntries(
        ids(n).map((id) => [
          `/item/${id}.json`,
          hung.includes(id) ? HUNG : { id, type: 'story', title: `T${id}`, by: `a${id}`, score: 1 },
        ]),
      ),
    });
  }

  /** Run a call and note when it settled on the fake clock, relative to its start. */
  async function timedCall(input: Record<string, unknown>) {
    const startedAt = Date.now();
    let settledAfter = Number.NaN;
    const pending = runToolContract(getStories, input as never, {
      context: { errors: getStories.errors },
    }).then((result) => {
      settledAfter = Date.now() - startedAt;
      return result;
    });
    /** Far past any budget, so an unbounded call shows its real settle time. */
    await vi.advanceTimersByTimeAsync(1_000_000);
    return { result: await pending, settledAfter };
  }

  const storyIds = (sc: Record<string, unknown>) =>
    (sc.stories as Array<{ id: number }>).map((s) => s.id);

  beforeEach(() => {
    vi.useFakeTimers();
    /** Backoff without jitter: one hung fetch's ladder is 4 × 10 s + 1 + 2 + 4 s = 47 s. */
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    vi.mocked(getHnService).mockReturnValue(new HnService(10));
  });

  afterEach(() => {
    vi.mocked(Math.random).mockRestore();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('keeps one hung story of 30 as it was: 29 stories at 47 s, no budget named', async () => {
    topFeed(30, [505]);

    const { result, settledAfter } = await timedCall({ feed: 'top', count: 30 });
    const sc = structured(result);

    expect(settledAfter).toBe(47_000);
    expect(storyIds(sc)).toEqual(ids(30).filter((id) => id !== 505));
    expect(sc.failedIds).toEqual([505]);
    expect(sc.notice).toBe(
      'Could not fetch 1 of 30 items on this page (id 505). Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.',
    );
  });

  /**
   * Over the installed stub: the feed's first `hungAttempts` attempts never
   * answer, and the next one does. Returns the feed's attempt count.
   */
  function slowFeed(hungAttempts: number): () => number {
    const inner = globalThis.fetch;
    let feedAttempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/topstories.json') && ++feedAttempts <= hungAttempts) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return inner(input, init);
      }),
    );
    return () => feedAttempts;
  }

  it.each([
    [
      [505],
      "Could not fetch 1 of 30 items on this page (id 505). This call's 50-second time budget ran out before it loaded. Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.",
    ],
    [
      [505, 506],
      "Could not fetch 2 of 30 items on this page (ids 505, 506). This call's 50-second time budget ran out before they loaded. Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.",
    ],
  ])(
    'bounds a slow feed and the items after it by one budget (hung %j), naming the budget',
    async (hung, notice) => {
      const { requested } = topFeed(30, hung);
      /** The feed's first three attempts never answer; the fourth, sent at 37 s, does. */
      const feedAttempts = slowFeed(3);

      const { result, settledAfter } = await timedCall({ feed: 'top', count: 30 });
      const sc = structured(result);

      /** Unbounded: 37 s of feed, then 505's own 47-second ladder — 84 s. */
      expect(settledAfter).toBe(50_000);
      expect(feedAttempts()).toBe(4);
      expect(requested().filter((p) => p === '/item/505.json').length).toBeGreaterThan(0);
      expect(storyIds(sc)).toEqual(ids(30).filter((id) => !hung.includes(id)));
      expect(sc.failedIds).toEqual(hung);
      expect(sc.notice).toBe(notice);
      const text = contentText(result);
      expect(text).toContain(notice);
      expect(text).toContain(`**Failed to load:** ${hung.join(', ')}`);
    },
  );

  it('names how many of the failures the budget cut when only some ran out of time', async () => {
    /** 501–510 fill all ten workers for a full 47 s ladder; 511 starts at 47 s and is cut at 50 s. */
    topFeed(100, ids(11));

    const { result, settledAfter } = await timedCall({ feed: 'top', count: 100 });
    const sc = structured(result);

    /** Unbounded: two rounds of ladders — 94 s. */
    expect(settledAfter).toBe(50_000);
    expect(storyIds(sc)).toEqual(ids(100).slice(11));
    expect(sc.failedIds).toEqual(ids(11));
    expect(sc.notice).toBe(
      "Could not fetch 11 of 100 items on this page (ids 501, 502, 503, 504, 505, 506, 507, 508, 509, 510, 511). This call's 50-second time budget ran out before 1 of them loaded. Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.",
    );
  });

  it('names the budget, then the rate limit, when each cost the page an item', async () => {
    /** The feed answers at 9 s; 51 is throttled at once and 52 hangs until the budget cuts it. */
    stubHnApi({
      '/newstories.json': stall(9_000, [1, 51, 52]),
      '/item/1.json': { id: 1, type: 'story', title: 'T1', by: 'a', score: 1 },
      '/item/51.json': httpStatus(429, { 'Retry-After': '120' }),
      '/item/52.json': HUNG,
    });

    const { result, settledAfter } = await timedCall({ feed: 'new' });
    const sc = structured(result);

    expect(settledAfter).toBe(50_000);
    expect(storyIds(sc)).toEqual([1]);
    expect(sc.failedIds).toEqual([51, 52]);
    const notice =
      "Could not fetch 2 of 3 items on this page (ids 51, 52). This call's 50-second time budget ran out before 1 of them loaded. The HN API is rate-limiting this server: wait 120 seconds before retrying. Retry with offset: 0, or pass an id as itemId to hn_get_thread to fetch that story alone.";
    expect(sc.notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  /** The structuredContent error of a failed call. */
  const wireError = (result: ToolResult) => {
    expect(result.isError).toBe(true);
    return (
      result.structuredContent as {
        error: { code: number; message: string; data: Record<string, unknown> };
      }
    ).error;
  };

  const NO_RESPONSE_RECOVERY =
    'Retry the same call after a short delay; when the time budget cut any of the items, pass a smaller count (a call fetches at most 100) so fewer items share it.';

  it('fails upstream_no_response at the budget when every story hangs, starting nothing past it', async () => {
    const { requested } = topFeed(30, ids(30));

    const { result, settledAfter } = await timedCall({ feed: 'top', count: 30 });
    const error = wireError(result);

    /** Unbounded: three rounds of ten 47-second ladders — 141 s. */
    expect(settledAfter).toBe(50_000);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    /** 501–510 ran full ladders, 511–520 started at 47 s and were cut; 521 onward never started. */
    expect(requested()).not.toContain('/item/521.json');
    expect(error.message).toBe(
      "The HN API did not answer for any item on this page (30 items, 20 cut by this call's 50-second time budget).",
    );
    expect(error.data).toMatchObject({
      reason: 'upstream_no_response',
      itemCount: 30,
      budgetCut: 20,
      recovery: { hint: NO_RESPONSE_RECOVERY },
    });
    const text = contentText(result);
    expect(text).toContain(error.message);
    expect(text).toContain(`Recovery: ${NO_RESPONSE_RECOVERY}`);
    expect(text).toContain('(reason upstream_no_response');
  });

  it('fails upstream_no_response, never a deadline reason, when a slow feed leaves every story cut', async () => {
    topFeed(30, ids(30));
    /** The feed's first attempt never answers; the second, sent at 11 s, does. */
    slowFeed(1);

    const { result, settledAfter } = await timedCall({ feed: 'top', count: 30 });
    const error = wireError(result);

    /** 501–510 start at 11 s and are cut at 50 s; 511–530 never start. */
    expect(settledAfter).toBe(50_000);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'upstream_no_response',
      itemCount: 30,
      budgetCut: 30,
    });
  });

  it('fails upstream_no_response with no budget cut when every story of a short page hangs', async () => {
    topFeed(5, ids(5));

    const { result, settledAfter } = await timedCall({ feed: 'top', count: 5 });
    const error = wireError(result);

    expect(settledAfter).toBe(47_000);
    expect(error.data).toMatchObject({
      reason: 'upstream_no_response',
      itemCount: 5,
      budgetCut: 0,
    });
  });

  it('declares upstream_no_response with the code the service throws, retryable, at error severity', async () => {
    topFeed(5, ids(5));

    const { result } = await timedCall({ feed: 'top', count: 5 });
    const error = wireError(result);
    const declared = getStories.errors?.find((e) => e.reason === 'upstream_no_response');

    expect(error.data.reason).toBe('upstream_no_response');
    expect(declared).toMatchObject({ code: error.code, retryable: true });
    /** An upstream fault: no severity, so the framework logs it at error like the other upstream_* reasons. */
    expect(declared).not.toHaveProperty('severity');
  });

  it('surfaces the rate limit that stopped the batch, not the hung story ahead of it', async () => {
    vi.mocked(getHnService).mockReturnValue(new HnService(2));
    stubHnApi({
      '/topstories.json': ids(5),
      '/item/501.json': HUNG,
      ...Object.fromEntries(
        ids(5)
          .slice(1)
          .map((id) => [`/item/${id}.json`, httpStatus(429, { 'Retry-After': '120' })]),
      ),
    });

    const { result } = await timedCall({ feed: 'top', count: 5 });
    const error = wireError(result);

    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', retryAfter: 120 });
  });

  it('declares retry_deadline_exceeded for a feed fetch whose Retry-After wait runs past the budget', async () => {
    /** Attempt 1 hangs to its 10 s timeout, 2 answers 429 Retry-After: 30, and 3, sent at 41 s, hangs. */
    const feedAttempts = stubHangAroundRateLimit();

    const { result, settledAfter } = await timedCall({ feed: 'top', count: 3 });
    const error = wireError(result);
    const recovery =
      "Retry the same call after a short delay; the HN API answered too slowly to finish within this call's time budget.";

    expect(settledAfter).toBe(50_000);
    expect(feedAttempts()).toBe(3);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      recovery: { hint: recovery },
    });
    expect(contentText(result)).toContain(`Recovery: ${recovery}`);
  });

  it('propagates a cancellation that lands while an item fetch is in flight', async () => {
    const controller = new AbortController();
    const { requested } = stubHnApi(
      {
        '/topstories.json': ids(3),
        '/item/501.json': HUNG,
        '/item/502.json': { id: 502, type: 'story' },
        '/item/503.json': { id: 503, type: 'story' },
      },
      {
        onRequest: (route) => {
          if (route === '/item/501.json') controller.abort();
        },
      },
    );
    vi.mocked(getHnService).mockReturnValue(new HnService(1));
    const ctx = createFrameworkMockContext({
      errors: getStories.errors,
      signal: controller.signal,
    });

    const pending = Promise.resolve(
      getStories.handler(getStories.input.parse({ feed: 'top', count: 3 }), ctx),
    );
    const settled = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await vi.advanceTimersByTimeAsync(1_000_000);
    await settled;

    expect(requested()).toEqual(['/topstories.json', '/item/501.json']);
  });

  it('describes failedIds as covering the time budget', () => {
    expect(getStories.enrichment?.failedIds?.description).toMatch(/50-second time budget/);
  });
});

// ---------------------------------------------------------------------------
// #68 — inputAliases: limit -> count
// ---------------------------------------------------------------------------

describe('getStories — inputAliases', () => {
  const mockService = {
    fetchFeed: vi.fn<() => Promise<number[]>>(),
    fetchItems: vi.fn<(ids: number[]) => Promise<ItemSlot[]>>(),
  };

  const feed50 = Array.from({ length: 50 }, (_, i) => i + 1);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getHnService).mockReturnValue(mockService as any);
    mockService.fetchFeed.mockResolvedValue(feed50);
    mockService.fetchItems.mockImplementation(async (ids) =>
      slotsOf(ids.map((id) => makeItem({ id }))),
    );
  });

  function call(input: Record<string, unknown>): Promise<ToolResult> {
    return runToolContract(getStories, input as never, {
      context: { errors: getStories.errors },
    });
  }

  it('rewrites limit to count and serves that many stories on both surfaces', async () => {
    const result = await call({ feed: 'top', limit: 3 });
    const sc = structured(result);

    expect(mockService.fetchItems).toHaveBeenCalledWith(
      [1, 2, 3],
      expect.anything(),
      expect.any(Number),
    );
    expect(sc.stories).toHaveLength(3);
    expect(sc).toMatchObject({ shown: 3, cap: 3, hasMore: true, truncated: true });
    expect(contentText(result)).toContain('Showing items 1–3 of 50 in the top feed.');
  });

  it('rejects limit sent alongside count with invalid_arguments and alias-collision hint', async () => {
    const result = await call({ feed: 'top', limit: 5, count: 10 });
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; data?: { reason?: string; recovery?: { hint?: string } } };
      }
    ).error;

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.recovery?.hint).toContain(
      'limit is an alias of count; send one of them, not both.',
    );
    expect(contentText(result)).toContain(
      'limit is an alias of count; send one of them, not both.',
    );
    expect(mockService.fetchFeed).not.toHaveBeenCalled();
  });

  it('serves an over-cap limit at the cap, naming count as the parameter', async () => {
    const result = await call({ feed: 'top', limit: 1001 });
    const sc = structured(result);

    expect(sc.stories).toHaveLength(50);
    expect(sc.notice).toBe(
      'count 1001 is above the per-call cap of 100, so this call served count: 100.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('rejects an invalid value under limit with count validation error and alias note', async () => {
    const result = await call({ feed: 'top', limit: 0 });
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; data?: { reason?: string; recovery?: { hint?: string } } };
      }
    ).error;

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.recovery?.hint).toContain('Validated limit as count.');
    expect(contentText(result)).toContain('Validated limit as count.');
    expect(mockService.fetchFeed).not.toHaveBeenCalled();
  });

  it('does not advertise limit in the tool inputSchema', () => {
    const schema = z.toJSONSchema(getStories.input) as {
      properties?: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties ?? {})).toEqual(['feed', 'count', 'offset']);
  });
});

// ---------------------------------------------------------------------------
// #93 — HTTP 408 classification and error contract on hn_get_stories
// ---------------------------------------------------------------------------

describe('hn_get_stories — HTTP 408 classification (#93)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getHnService).mockReturnValue(new HnService(2));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('groups an all-408 page as upstream_unavailable with retryable: true', async () => {
    stubHnApi({
      '/topstories.json': [101, 102],
      '/item/101.json': httpStatus(408),
      '/item/102.json': httpStatus(408),
    });

    const pending = runToolContract(getStories, { feed: 'top', count: 2 } as never, {
      context: { errors: getStories.errors },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await pending;

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      upstream: 'HN API',
      status: 408,
      reason: 'upstream_unavailable',
      retryable: true,
    });
  });

  it('documents HTTP 408 in errors[] when text', () => {
    expect(getStories.errors?.find((e) => e.reason === 'upstream_rejected')?.when).toBe(
      'The HN API answered with a 4xx status other than 408 or 429 — it rejected the request as built.',
    );
    expect(getStories.errors?.find((e) => e.reason === 'upstream_unavailable')?.when).toBe(
      'The HN API answered with HTTP 408 or a 5xx status.',
    );
  });
});

// ---------------------------------------------------------------------------
// #99 — createdAt (ISO 8601 UTC) beside Unix time
// ---------------------------------------------------------------------------

describe('hn_get_stories — createdAt ISO 8601 timestamps (#99)', () => {
  beforeEach(() => {
    vi.mocked(getHnService).mockReturnValue(new HnService(4));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('emits whole-second ISO 8601 UTC createdAt beside time across story, job, epoch 0, fractional, and sparse items with zero extra requests', async () => {
    const { requested } = stubHnApi({
      '/topstories.json': [51070875, 51060154, 9001, 9002, 9003],
      '/item/51070875.json': {
        by: 'gotelemetry',
        descendants: 2,
        id: 51070875,
        kids: [51071032],
        score: 11,
        time: 1798351077,
        title: 'Why we still use SVG after moving our charts to Canvas',
        type: 'story',
        url: 'https://www.groundcover.com/blog/migrating-our-chart-library-from-svg-to-canvas-again',
      },
      '/item/51060154.json': {
        by: 'ukd1',
        id: 51060154,
        score: 1,
        time: 1798286409,
        title: '9 Mothers (YC P26) Is Hiring in Austin, TX',
        type: 'job',
        url: 'https://9mothers.com/careers',
      },
      '/item/9001.json': {
        id: 9001,
        type: 'story',
        title: 'Epoch story',
        by: 'early',
        score: 1,
        time: 0,
      },
      '/item/9002.json': {
        id: 9002,
        type: 'story',
        title: 'Fractional time story',
        by: 'frac',
        score: 1,
        time: 1798351077.75,
      },
      '/item/9003.json': {
        id: 9003,
        type: 'story',
        title: 'Timeless story',
      },
    });

    const result = await runToolContract(getStories, { feed: 'top', count: 5 } as never, {
      context: { errors: getStories.errors },
    });

    expect(result.isError).toBeFalsy();
    /** 1 feed request + 5 item requests — zero extra upstream requests. */
    expect(requested()).toHaveLength(6);

    const sc = result.structuredContent as {
      stories: Array<{ id: number; time?: number; createdAt?: string }>;
    };
    expect(sc.stories.map((s) => [s.id, s.time, s.createdAt])).toEqual([
      [51070875, 1798351077, '2026-12-27T05:57:57Z'],
      [51060154, 1798286409, '2026-12-26T12:00:09Z'],
      [9001, 0, '1970-01-01T00:00:00Z'],
      [9002, 1798351077.75, '2026-12-27T05:57:57Z'],
      [9003, undefined, undefined],
    ]);
    expect(sc.stories[4]).not.toHaveProperty('time');
    expect(sc.stories[4]).not.toHaveProperty('createdAt');

    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain('2026-12-27T05:57:57Z (t:1798351077)');
    expect(text).toContain('2026-12-26T12:00:09Z (t:1798286409)');
    expect(text).toContain('1970-01-01T00:00:00Z (t:0)');
    expect(text).toContain('2026-12-27T05:57:57Z (t:1798351077.75)');
    expect(text).toContain('[5] Timeless story\nid:9003 | story');
    expect(text).not.toMatch(/id:9003 \| story \|/);
  });

  it('format() renders createdAt directly from output and guards createdAt and time independently', () => {
    const blocks = getStories.format!({
      feed: 'top',
      stories: [
        {
          rank: 1,
          id: 1,
          type: 'story',
          title: 'Parity sentinel',
          time: 900000001,
          createdAt: 'MCPPARITY1Z',
        },
        {
          rank: 2,
          id: 2,
          type: 'story',
          title: 'CreatedAt only',
          createdAt: '2026-12-27T05:57:57Z',
        },
        {
          rank: 3,
          id: 3,
          type: 'story',
          title: 'Zero time only',
          time: 0,
        },
      ],
    });

    const text = firstText(blocks);
    expect(text).toContain('id:1 | story | MCPPARITY1Z (t:900000001)');
    expect(text).toContain('id:2 | story | 2026-12-27T05:57:57Z');
    expect(text).not.toContain('id:2 | story | 2026-12-27T05:57:57Z (t:');
    expect(text).toContain('id:3 | story | (t:0)');
  });
});
