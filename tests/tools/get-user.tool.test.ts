/**
 * @fileoverview Tests for the hn_get_user tool.
 * @module mcp-server/tools/definitions/get-user.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, rateLimited } from '@cyanheads/mcp-ts-core/errors';
import {
  createMockContext,
  getEnrichment,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HnItem, HnUser } from '@/services/hn/types.js';

/**
 * Only the accessor and the text helpers are faked. `settlePage` and
 * `HnService` stay real, so the partial-failure suite below runs the actual
 * service against a stubbed fetch.
 */
vi.mock('@/services/hn/hn-service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/hn/hn-service.js')>()),
  getHnService: vi.fn(),
  stripHtml: vi.fn((html: string) => html),
  normalizeUrl: vi.fn((url?: string) => url || undefined),
}));

import { getUser } from '@/mcp-server/tools/definitions/get-user.tool.js';
import { quoteBody } from '@/mcp-server/tools/markdown-escape.js';
import { getHnService, HnService, type ItemSlot, stripHtml } from '@/services/hn/hn-service.js';
import {
  httpStatus,
  rejectUnmockedFetch,
  stall,
  stubHangAroundRateLimit,
  stubHnApi,
} from '../helpers/hn-api-stub.js';
import { parseStrictLimits } from '../helpers/strict-limits.js';

rejectUnmockedFetch();

const mockFetchUser = vi.fn<(username: string) => Promise<HnUser | null>>();
const mockFetchItems = vi.fn<(ids: number[]) => Promise<ItemSlot[]>>();

/** Wrap returned items as the batch slots `fetchItems` yields. */
function slotsOf(items: HnItem[]): ItemSlot[] {
  return items.map((item) => ({ kind: 'item', id: item.id, item }));
}

const baseUser: HnUser = {
  id: 'testuser',
  karma: 500,
  created: 1600000000,
  about: '<p>Hello world</p>',
  submitted: [100, 101, 102],
};

const storyItem: HnItem = {
  id: 100,
  type: 'story',
  by: 'testuser',
  title: 'My Post',
  url: 'https://example.com',
  score: 10,
  time: 1600001000,
  descendants: 5,
};

const commentItem: HnItem = {
  id: 101,
  type: 'comment',
  by: 'testuser',
  text: 'Nice article',
  time: 1600002000,
};

const deadItem: HnItem = {
  id: 102,
  type: 'story',
  by: 'testuser',
  title: 'Dead Post',
  dead: true,
  time: 1600003000,
};

const deletedItem: HnItem = {
  id: 103,
  type: 'story',
  by: 'testuser',
  deleted: true,
  time: 1600004000,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(stripHtml).mockImplementation((html: string) => html);
  vi.mocked(getHnService).mockReturnValue({
    fetchUser: mockFetchUser,
    fetchItems: mockFetchItems,
  } as any);
});

function parse(overrides: Record<string, unknown> = {}) {
  return getUser.input.parse({ username: 'testuser', ...overrides });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

describe('hn_get_user handler', () => {
  it('throws when user is not found', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(null);

    await expect(getUser.handler(parse(), ctx)).rejects.toThrow('User testuser not found');
  });

  it('returns basic profile without submissions', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(baseUser);

    const result = await getUser.handler(parse(), ctx);

    expect(result.user).toEqual({
      id: 'testuser',
      karma: 500,
      created: 1600000000,
      createdAt: '2020-09-13T12:26:40Z',
      about: '<p>Hello world</p>',
      totalSubmissions: 3,
    });
    expect(result.submissions).toBeUndefined();
    expect(mockFetchItems).not.toHaveBeenCalled();
  });

  it('strips HTML from about text', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    vi.mocked(stripHtml).mockReturnValue('Hello world');
    mockFetchUser.mockResolvedValue(baseUser);

    const result = await getUser.handler(parse(), ctx);

    expect(stripHtml).toHaveBeenCalledWith('<p>Hello world</p>');
    expect(result.user.about).toBe('Hello world');
  });

  it('sets totalSubmissions to 0 when submitted is absent', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    const { submitted: _, ...userNoSubmitted } = baseUser;
    mockFetchUser.mockResolvedValue(userNoSubmitted);

    const result = await getUser.handler(parse(), ctx);

    expect(result.user.totalSubmissions).toBe(0);
  });

  it('fetches and returns submissions when includeSubmissions is true', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(baseUser);
    mockFetchItems.mockResolvedValue(slotsOf([storyItem, commentItem]));

    const result = await getUser.handler(parse({ includeSubmissions: true }), ctx);

    expect(mockFetchItems).toHaveBeenCalledWith(
      [100, 101, 102],
      expect.anything(),
      expect.any(Number),
    );
    const subs = result.submissions;
    expect(subs).toHaveLength(2);
    expect(subs?.[0]).toMatchObject({ id: 100, type: 'story', title: 'My Post' });
    expect(subs?.[1]).toMatchObject({ id: 101, type: 'comment' });
  });

  it('limits fetched submissions to submissionCount', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(baseUser);
    mockFetchItems.mockResolvedValue(slotsOf([storyItem]));

    await getUser.handler(parse({ includeSubmissions: true, submissionCount: 1 }), ctx);

    expect(mockFetchItems).toHaveBeenCalledWith([100], expect.anything(), expect.any(Number));
  });

  it('filters out dead and deleted submissions', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue({ ...baseUser, submitted: [100, 102, 103] });
    mockFetchItems.mockResolvedValue(slotsOf([storyItem, deadItem, deletedItem]));

    const result = await getUser.handler(parse({ includeSubmissions: true }), ctx);

    expect(result.submissions).toHaveLength(1);
    expect(result.submissions?.[0]?.id).toBe(100);
  });

  it('emits pagination notice when resolved submissions are fewer than total', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    // User has many submissions but we only resolve the default 10
    const prolificUser: HnUser = {
      ...baseUser,
      submitted: Array.from({ length: 100 }, (_, i) => i + 1),
    };
    mockFetchUser.mockResolvedValue(prolificUser);
    mockFetchItems.mockResolvedValue(slotsOf([storyItem, commentItem]));

    await getUser.handler(parse({ includeSubmissions: true, submissionCount: 10 }), ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toMatch(/positions 1–10 of 100 submissions/);
    expect(enrichment.notice).toMatch(/Set submissionOffset to 10 for the next page/);
  });

  it('does not emit notice when resolved submission count equals total', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    // User has 2 submissions and both resolve as live items — no truncation
    const smallUser: HnUser = { ...baseUser, submitted: [100, 101] };
    mockFetchUser.mockResolvedValue(smallUser);
    mockFetchItems.mockResolvedValue(slotsOf([storyItem, commentItem]));

    await getUser.handler(parse({ includeSubmissions: true, submissionCount: 10 }), ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBeUndefined();
  });

  it('counts the dead and deleted submissions of a final window, with no pagination hint', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    // User has 3 submissions total, all fetched (submissionCount=10 > 3), but 2 are dead/deleted
    mockFetchUser.mockResolvedValue({ ...baseUser, submitted: [100, 102, 103] });
    mockFetchItems.mockResolvedValue(slotsOf([storyItem, deadItem, deletedItem]));

    await getUser.handler(parse({ includeSubmissions: true, submissionCount: 10 }), ctx);

    /** submissions.length (1) < totalSubmissions (3), but every ID was fetched: a drop, not a pagination gap. */
    const enrichment = getEnrichment(ctx);
    expect(enrichment.notice).toBe(
      '2 of the 3 submissions in this window are omitted: 1 deleted, 1 dead.',
    );
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.shown).toBeUndefined();
    expect(enrichment.cap).toBeUndefined();
  });

  it('describes the omitted count on notice and on an empty submissions page', () => {
    const output = z.toJSONSchema(getUser.output) as unknown as {
      properties: { submissions: { description?: string } };
    };

    expect(getUser.enrichment?.notice?.description).toMatch(
      /how many submissions in the window were omitted as deleted, dead, or missing/,
    );
    expect(getUser.enrichment?.notice?.description).toMatch(
      /how long to wait first when the HN API rate-limited any/,
    );
    expect(getUser.enrichment?.notice?.description).toMatch(
      /Absent when the page reaches the end of the history with every submission in its window live and loaded and submissionCount not above the cap, or when no submissions were resolved\.$/,
    );
    expect(output.properties.submissions.description).toMatch(
      /every item in the window was deleted, dead, missing, or failed to load \(the notice counts the omitted ones by kind; failedIds lists the failures\)/,
    );
  });

  it.each([
    {
      label: 'a one-submission window',
      submitted: [102],
      slots: slotsOf([deadItem]),
      notice:
        'No live submissions in this window (submissionOffset:0, total:1). 1 of the 1 submission in this window is omitted: 1 dead.',
    },
    {
      label: 'one omission in a larger window',
      submitted: [100, 101, 104],
      slots: [...slotsOf([storyItem, commentItem]), { kind: 'absent', id: 104 } as const],
      notice: '1 of the 3 submissions in this window is omitted: 1 missing.',
    },
  ])('agrees noun and verb with the counts on $label', async ({ submitted, slots, notice }) => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue({ ...baseUser, submitted });
    mockFetchItems.mockResolvedValue(slots);

    await getUser.handler(parse({ includeSubmissions: true }), ctx);

    expect(getEnrichment(ctx).notice).toBe(notice);
  });
});

// ---------------------------------------------------------------------------
// Submission pagination (submissionOffset)
// ---------------------------------------------------------------------------

describe('hn_get_user submission pagination', () => {
  /** 25 submissions with IDs 201..225 — offset windows never overlap the first page. */
  const prolificUser: HnUser = {
    ...baseUser,
    submitted: Array.from({ length: 25 }, (_, i) => 201 + i),
  };

  function itemsFor(ids: number[]): ItemSlot[] {
    return slotsOf(ids.map((id) => ({ id, type: 'story', by: 'testuser', title: `Post ${id}` })));
  }

  it('resolves the first page from the start of the submitted list', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(prolificUser);
    mockFetchItems.mockResolvedValue(itemsFor([201, 202, 203]));

    const result = await getUser.handler(
      parse({ includeSubmissions: true, submissionCount: 3 }),
      ctx,
    );

    expect(mockFetchItems).toHaveBeenCalledWith(
      [201, 202, 203],
      expect.anything(),
      expect.any(Number),
    );
    expect(result.submissions?.map((s) => s.id)).toEqual([201, 202, 203]);
    expect(getEnrichment(ctx).submissionOffset).toBe(0);
  });

  it('resolves a later page from the offset window, not the head of the list', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(prolificUser);
    mockFetchItems.mockResolvedValue(itemsFor([211, 212, 213]));

    const result = await getUser.handler(
      parse({ includeSubmissions: true, submissionCount: 3, submissionOffset: 10 }),
      ctx,
    );

    expect(mockFetchItems).toHaveBeenCalledWith(
      [211, 212, 213],
      expect.anything(),
      expect.any(Number),
    );
    expect(result.submissions?.map((s) => s.id)).toEqual([211, 212, 213]);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.submissionOffset).toBe(10);
    expect(enrichment.notice).toMatch(/positions 11–13 of 25 submissions/);
    expect(enrichment.notice).toMatch(/Set submissionOffset to 13 for the next page/);
  });

  it('returns an empty page and a range warning when the offset is past the end', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(prolificUser);
    mockFetchItems.mockResolvedValue([]);

    const result = await getUser.handler(
      parse({ includeSubmissions: true, submissionCount: 3, submissionOffset: 100 }),
      ctx,
    );

    expect(mockFetchItems).toHaveBeenCalledWith([], expect.anything(), expect.any(Number));
    expect(result.submissions).toEqual([]);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.submissionOffset).toBe(100);
    expect(enrichment.notice).toMatch(/submissionOffset 100 is past the end of 25 submissions/);
    expect(enrichment.notice).toMatch(/Valid offsets are 0 to 24/);
    expect(enrichment.truncated).toBeUndefined();
  });

  it('emits no next-page notice when the window reaches the end of the history', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(prolificUser);
    mockFetchItems.mockResolvedValue(itemsFor([221, 222, 223, 224, 225]));

    await getUser.handler(
      parse({ includeSubmissions: true, submissionCount: 5, submissionOffset: 20 }),
      ctx,
    );

    expect(mockFetchItems).toHaveBeenCalledWith(
      [221, 222, 223, 224, 225],
      expect.anything(),
      expect.any(Number),
    );
    const enrichment = getEnrichment(ctx);
    expect(enrichment.submissionOffset).toBe(20);
    expect(enrichment.notice).toBeUndefined();
    expect(enrichment.truncated).toBeUndefined();
  });

  it('reports the live count when the offset window contains dead items', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(prolificUser);
    mockFetchItems.mockResolvedValue(
      slotsOf([
        { id: 206, type: 'story', title: 'Live' },
        { id: 207, type: 'story', dead: true },
        { id: 208, type: 'story', deleted: true },
      ]),
    );

    const result = await getUser.handler(
      parse({ includeSubmissions: true, submissionCount: 3, submissionOffset: 5 }),
      ctx,
    );

    expect(mockFetchItems).toHaveBeenCalledWith(
      [206, 207, 208],
      expect.anything(),
      expect.any(Number),
    );
    expect(result.submissions?.map((s) => s.id)).toEqual([206]);

    const enrichment = getEnrichment(ctx);
    /**
     * The count sits between the page-state and next-offset sentences, and the
     * next offset advances by the window, not the live count — otherwise dead
     * items are re-fetched forever.
     */
    expect(enrichment.notice).toBe(
      'Showing 1 live item from positions 6–8 of 25 submissions. 2 of the 3 submissions in this window are omitted: 1 deleted, 1 dead. Set submissionOffset to 8 for the next page.',
    );
    expect(enrichment.shown).toBe(1);
    expect(enrichment.cap).toBe(3);
  });

  it('omits submissions and pagination enrichment for a user who has never submitted', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue({ ...baseUser, submitted: [] });

    const result = await getUser.handler(parse({ includeSubmissions: true }), ctx);

    expect(mockFetchItems).not.toHaveBeenCalled();
    expect(result.submissions).toBeUndefined();
    expect(result.user.totalSubmissions).toBe(0);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.submissionOffset).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('echoes submissionOffset only when submissions were resolved', async () => {
    const skipped = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(prolificUser);

    await getUser.handler(parse({ submissionOffset: 10 }), skipped);

    expect(mockFetchItems).not.toHaveBeenCalled();
    expect(getEnrichment(skipped).submissionOffset).toBeUndefined();

    const resolved = createMockContext({ errors: getUser.errors });
    mockFetchItems.mockResolvedValue(itemsFor([211]));

    await getUser.handler(
      parse({ includeSubmissions: true, submissionCount: 1, submissionOffset: 10 }),
      resolved,
    );

    expect(getEnrichment(resolved).submissionOffset).toBe(10);
  });
});

// ---------------------------------------------------------------------------
// submissionCount above the per-call cap — served at the cap, not rejected
// ---------------------------------------------------------------------------

describe('hn_get_user — submissionCount above the per-call cap', () => {
  type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

  /** 120 submissions with IDs 1001..1120, most recent first. */
  const history = Array.from({ length: 120 }, (_, i) => 1001 + i);

  beforeEach(() => {
    mockFetchUser.mockResolvedValue({ ...baseUser, submitted: history });
    mockFetchItems.mockImplementation(async (ids) =>
      slotsOf(ids.map((id) => ({ id, type: 'story', by: 'testuser', title: `Post ${id}` }))),
    );
  });

  function call(input: Record<string, unknown>): Promise<ToolResult> {
    return runToolContract(
      getUser,
      { username: 'testuser', includeSubmissions: true, ...input } as never,
      { context: { errors: getUser.errors } },
    );
  }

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

  it('serves submissionCount: 51 as the first 50 submissions, naming the cap and the next offset', async () => {
    const result = await call({ submissionCount: 51 });
    const sc = structured(result);

    expect(mockFetchItems).toHaveBeenCalledWith(
      history.slice(0, 50),
      expect.anything(),
      expect.any(Number),
    );
    expect((sc.submissions as { id: number }[]).map((s) => s.id)).toEqual(history.slice(0, 50));
    expect(sc).toMatchObject({ submissionOffset: 0, truncated: true, shown: 50, cap: 50 });
    expect(sc.notice).toBe(
      'Showing 50 live items from positions 1–50 of 120 submissions. submissionCount 51 is above the per-call cap of 50, so this call served submissionCount: 50. Set submissionOffset to 50 for the next page.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('serves submissionCount: 1000 as the first 50 submissions of the window asked for', async () => {
    const result = await call({ submissionCount: 1000, submissionOffset: 60 });
    const sc = structured(result);

    expect((sc.submissions as { id: number }[]).map((s) => s.id)).toEqual(history.slice(60, 110));
    expect(sc).toMatchObject({ submissionOffset: 60, shown: 50, cap: 50 });
    expect(sc.notice).toBe(
      'Showing 50 live items from positions 61–110 of 120 submissions. submissionCount 1000 is above the per-call cap of 50, so this call served submissionCount: 50. Set submissionOffset to 110 for the next page.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('orders every sentence: page state, omitted count, over-cap, failure, next offset', async () => {
    mockFetchItems.mockImplementation(async (ids) => [
      { kind: 'failed', id: ids[0]!, error: new Error('upstream down') },
      ...slotsOf([{ id: ids[1]!, type: 'story', deleted: true }]),
      ...slotsOf(
        ids.slice(2).map((id) => ({ id, type: 'story', by: 'testuser', title: `Post ${id}` })),
      ),
    ]);

    const result = await call({ submissionCount: 51 });
    const sc = structured(result);

    expect(sc.failedIds).toEqual([1001]);
    expect(sc.notice).toBe(
      'Showing 48 live items from positions 1–50 of 120 submissions. 1 of the 50 submissions in this window is omitted: 1 deleted. submissionCount 51 is above the per-call cap of 50, so this call served submissionCount: 50. Could not fetch 1 of 50 submissions in this window (id 1001). Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone. Set submissionOffset to 50 for the next page.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it.each([1001, Number.MAX_SAFE_INTEGER])(
    'serves submissionCount: %i exactly as 50, adding only the over-cap sentence before the next offset',
    async (submissionCount) => {
      const atCap = await call({ submissionCount: 50 });
      const overCap = await call({ submissionCount });
      const { notice: atNotice, ...atRest } = structured(atCap);
      const { notice: overNotice, ...overRest } = structured(overCap);

      expect(mockFetchItems).toHaveBeenLastCalledWith(
        history.slice(0, 50),
        expect.anything(),
        expect.any(Number),
      );
      expect(overRest).toEqual(atRest);
      expect(overNotice).toBe(
        `Showing 50 live items from positions 1–50 of 120 submissions. submissionCount ${submissionCount} is above the per-call cap of 50, so this call served submissionCount: 50. Set submissionOffset to 50 for the next page.`,
      );
      expect(contentText(overCap)).toBe(
        contentText(atCap).replace(atNotice as string, overNotice as string),
      );
    },
  );

  it('logs a clamped submissionCount, and nothing for one at the cap or one the call ignores', async () => {
    const clamps = async (input: Record<string, unknown>) => {
      const ctx = createMockContext({ errors: getUser.errors });
      await getUser.handler(getUser.input.parse({ username: 'testuser', ...input }), ctx);
      return (ctx.log as MockContextLogger).calls.filter((c) => c.msg.includes('per-call cap'));
    };

    expect(await clamps({ includeSubmissions: true, submissionCount: 50 })).toEqual([]);
    expect(await clamps({ includeSubmissions: true, submissionCount: 51 })).toEqual([
      {
        level: 'info',
        msg: 'Served a size input at its per-call cap',
        data: { tool: 'hn_get_user', param: 'submissionCount', requested: 51, cap: 50 },
      },
    ]);
    expect(await clamps({ submissionCount: 51 })).toEqual([]);

    mockFetchUser.mockResolvedValue({ ...baseUser, submitted: [] });
    expect(await clamps({ includeSubmissions: true, submissionCount: 51 })).toEqual([]);
  });

  it.each([
    [0, 'Too small: expected number to be >=1'],
    [-1, 'Too small: expected number to be >=1'],
    [1.5, 'Invalid input: expected int, received number'],
    [1e20, 'Too big: expected int to be <=9007199254740991'],
  ])('rejects submissionCount: %s before any upstream call', async (submissionCount, message) => {
    const result = await call({ submissionCount });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_arguments',
          issues: { 0: { path: ['submissionCount'], message } },
        },
      },
    });
    expect(contentText(result)).toContain(`submissionCount: ${message}`);
    expect(mockFetchUser).not.toHaveBeenCalled();
  });

  it.each([
    ['includeSubmissions is false', { includeSubmissions: false }, history],
    ['the user has never submitted', {}, []],
  ])('says nothing about an over-cap value when %s', async (_label, input, submitted) => {
    mockFetchUser.mockResolvedValue({ ...baseUser, submitted });

    const result = await call({ submissionCount: 1000, ...input });
    const sc = structured(result);

    expect(mockFetchItems).not.toHaveBeenCalled();
    expect(sc).toMatchObject({ user: { totalSubmissions: submitted.length } });
    expect(sc.submissions).toBeUndefined();
    expect(sc).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('per-call cap');
  });

  it('names the cap on a capped window that reaches the end of the history, still terminal', async () => {
    const result = await call({ submissionCount: 80, submissionOffset: 100 });
    const sc = structured(result);

    expect((sc.submissions as { id: number }[]).map((s) => s.id)).toEqual(history.slice(100));
    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('cap');
    expect(sc.notice).toBe(
      'submissionCount 80 is above the per-call cap of 50, so this call served submissionCount: 50.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('adds nothing to a last window read at the cap itself', async () => {
    const sc = structured(await call({ submissionCount: 50, submissionOffset: 100 }));

    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('notice');
  });

  it('follows the past-the-end notice with the over-cap sentence', async () => {
    const result = await call({ submissionCount: 500, submissionOffset: 300 });
    const sc = structured(result);

    expect(sc.submissions).toEqual([]);
    expect(sc.notice).toBe(
      'submissionOffset 300 is past the end of 120 submissions. Valid offsets are 0 to 119. submissionCount 500 is above the per-call cap of 50, so this call served submissionCount: 50.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('carries every sentence on a last window: omitted count, over-cap, then the failure and its wait', async () => {
    mockFetchItems.mockImplementation(async (ids) => [
      {
        kind: 'failed',
        id: ids[0]!,
        error: rateLimited('throttled', { reason: 'upstream_rate_limited', retryAfter: 7 }),
      },
      { kind: 'absent', id: ids[1]! },
      ...slotsOf(
        ids.slice(2).map((id) => ({ id, type: 'story', by: 'testuser', title: `Post ${id}` })),
      ),
    ]);

    const result = await call({ submissionCount: 80, submissionOffset: 100 });
    const sc = structured(result);

    expect(sc.failedIds).toEqual([1101]);
    expect(sc.notice).toBe(
      '1 of the 20 submissions in this window is omitted: 1 missing. submissionCount 80 is above the per-call cap of 50, so this call served submissionCount: 50. Could not fetch 1 of 20 submissions in this window (id 1101). The HN API is rate-limiting this server: wait 7 seconds before retrying. Retry with submissionOffset: 100, or pass an id as itemId to hn_get_thread to fetch that item alone.',
    );
    expect(contentText(result)).toContain(sc.notice as string);
  });

  it('advertises and enforces 50 under HN_CLAMP_LIMITS=false, serving 50 with no sentence', async () => {
    await parseStrictLimits();
    const { getUser: strict } = await import('@/mcp-server/tools/definitions/get-user.tool.js');
    const service = await import('@/services/hn/hn-service.js');
    vi.mocked(service.getHnService).mockReturnValue({
      fetchUser: mockFetchUser,
      fetchItems: mockFetchItems,
    } as any);
    const callStrict = (submissionCount: number) =>
      runToolContract(strict, { username: 'testuser', includeSubmissions: true, submissionCount });

    const schema = z.toJSONSchema(strict.input) as { properties: Record<string, unknown> };
    expect(schema.properties.submissionCount).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: 50,
      default: 10,
      description:
        'Page size — how many submissions to resolve per call, at most 50 per call. Only used when includeSubmissions is true.',
    });

    const rejected = await callStrict(51);
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        data: {
          reason: 'invalid_arguments',
          issues: [{ path: ['submissionCount'], code: 'too_big', maximum: 50 }],
        },
      },
    });
    expect(contentText(rejected)).toContain('submissionCount: Too big: expected number to be <=50');
    expect(mockFetchUser).not.toHaveBeenCalled();

    const served = structured(await callStrict(50));
    expect(served.submissions).toHaveLength(50);
    expect(served.notice).toBe(
      'Showing 50 live items from positions 1–50 of 120 submissions. Set submissionOffset to 50 for the next page.',
    );
  });

  it('advertises no maximum and pages by the served size, not the requested one', () => {
    const schema = z.toJSONSchema(getUser.input) as {
      properties: Record<string, { maximum?: number; description?: string }>;
    };
    expect(schema.properties.submissionCount).toEqual({
      type: 'integer',
      minimum: 1,
      default: 10,
      description:
        'Page size — how many submissions to resolve per call, at most 50 per call. A larger value is served at 50, and the notice names the submissionOffset for the next page. Only used when includeSubmissions is true.',
    });
    expect(schema.properties.submissionOffset?.description).toBe(
      'How many submissions to skip before resolving, counting back from the most recent. Use with submissionCount to page through a long history: request offset 0, then advance by the page size served, and so on. The enrichment block echoes submissionOffset and, when more remain, the offset to send next. Only used when includeSubmissions is true.',
    );
  });

  it('describes cap as the size served and descendants as the live-comment count', () => {
    expect(getUser.enrichment!.cap!.description).toBe(
      'The submissionCount value served: as passed, or 50 when submissionCount was above that cap.',
    );
    expect(getUser.enrichment!.notice!.description).toMatch(/served at its per-call cap/);

    const output = z.toJSONSchema(getUser.output) as unknown as {
      properties: {
        submissions: { items: { properties: Record<string, { description?: string }> } };
      };
    };
    expect(output.properties.submissions.items.properties.descendants?.description).toBe(
      "HN's count of live comments in the thread (descendants); dead and deleted comments are not counted. Present for stories and polls.",
    );
  });
});

// ---------------------------------------------------------------------------
// Format
// ---------------------------------------------------------------------------

describe('hn_get_user format', () => {
  it('renders id, karma, and join date', () => {
    const blocks = getUser.format!({
      user: {
        id: 'pg',
        karma: 1000,
        created: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        totalSubmissions: 0,
      },
    });

    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('## pg');
    expect(text).toContain('**Karma:** 1000');
    expect(text).toContain('**Joined:** 2020-09-13T12:26:40Z (t:1600000000)');
    expect(text).toContain('**Total submissions:** 0');
  });

  it.each([
    ['America/Los_Angeles', '2023-11-01T02:00:00Z', 9, 1698804000],
    ['Pacific/Auckland', '2023-12-31T20:00:00Z', 0, 1704052800],
    ['UTC', '2023-11-01T02:00:00Z', 10, 1698804000],
  ])(
    'emits and formats UTC createdAt across handler and format() on a host in %s',
    async (zone, joined, hostMonth, unix) => {
      vi.stubEnv('TZ', zone);
      try {
        const at = new Date(joined);
        /** The host's own month, so a runtime that ignored the zone change fails here. */
        expect(at.getMonth()).toBe(hostMonth);

        mockFetchUser.mockResolvedValue({ id: 'pg', karma: 1, created: unix, submitted: [42] });
        mockFetchItems.mockResolvedValue(
          slotsOf([{ id: 42, type: 'story', by: 'pg', title: 'S', time: unix }]),
        );

        const result = await runToolContract(
          getUser,
          { username: 'pg', includeSubmissions: true } as never,
          { context: { errors: getUser.errors } },
        );

        const sc = result.structuredContent as {
          user: { createdAt: string };
          submissions: Array<{ createdAt: string }>;
        };
        expect(sc.user.createdAt).toBe(joined);
        expect(sc.submissions[0]?.createdAt).toBe(joined);

        const text = (result.content[0] as { text: string }).text;
        expect(text).toContain(`**Joined:** ${joined} (t:${unix}) |`);
        expect(text).toContain(`| ${joined} (t:${unix})`);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('includes about text when present', () => {
    const blocks = getUser.format!({
      user: {
        id: 'pg',
        karma: 1000,
        created: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        about: 'Essay writer',
        totalSubmissions: 0,
      },
    });
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('Essay writer');
  });

  it('renders numbered submissions list', () => {
    const blocks = getUser.format!({
      user: {
        id: 'pg',
        karma: 1000,
        created: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        totalSubmissions: 2,
      },
      submissions: [
        { id: 1, type: 'story', title: 'First Post', score: 42, descendants: 10, childCount: 3 },
        { id: 2, type: 'comment', childCount: 0 },
      ],
    });
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('### Submissions');
    expect(text).toContain('**First Post** — id:1 | story | 42 pts | 10 comments | 3 replies');
    expect(text).toMatch(/\*\*\[comment\]\*\* — id:2 \| 0 replies(?!\s*\|\s*comment)/);
  });

  it.each([
    { label: 'undefined title', submission: { id: 3, type: 'comment' as const, childCount: 0 } },
    {
      label: 'empty title',
      submission: { id: 3, type: 'comment' as const, title: '', childCount: 0 },
    },
    {
      label: 'real title',
      submission: { id: 3, type: 'story' as const, title: 'Real', childCount: 0 },
    },
  ])('always renders the item type exactly once ($label)', ({ submission }) => {
    const blocks = getUser.format!({
      user: {
        id: 'pg',
        karma: 1,
        created: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        totalSubmissions: 1,
      },
      submissions: [submission],
    });
    const text = (blocks[0] as { text: string }).text;
    const subLine = text.split('\n').find((l) => l.includes(`id:${submission.id}`))!;

    const occurrences = (subLine.match(new RegExp(`\\b${submission.type}\\b`, 'g')) ?? []).length;
    expect(occurrences).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

describe('hn_get_user input validation', () => {
  it('requires username', () => {
    expect(() => getUser.input.parse({})).toThrow();
  });

  it('rejects empty string username', () => {
    expect(() => getUser.input.parse({ username: '' })).toThrow();
  });

  it.each(['   ', '\t', '\n '])('rejects whitespace-only username (%j)', (username) => {
    expect(() => getUser.input.parse({ username })).toThrow();
  });

  it('trims surrounding whitespace from username', () => {
    expect(getUser.input.parse({ username: '  dang  ' }).username).toBe('dang');
  });

  it('preserves username case after trimming', () => {
    expect(getUser.input.parse({ username: ' PaulGraham ' }).username).toBe('PaulGraham');
  });

  it('rejects fractional submissionCount', () => {
    expect(() => getUser.input.parse({ username: 'test', submissionCount: 2.5 })).toThrow();
  });

  it('defaults includeSubmissions to false', () => {
    const input = getUser.input.parse({ username: 'test' });
    expect(input.includeSubmissions).toBe(false);
  });

  it('defaults submissionCount to 10', () => {
    const input = getUser.input.parse({ username: 'test' });
    expect(input.submissionCount).toBe(10);
  });

  it('defaults submissionOffset to 0', () => {
    expect(getUser.input.parse({ username: 'test' }).submissionOffset).toBe(0);
  });

  it('rejects a negative or fractional submissionOffset', () => {
    expect(() => getUser.input.parse({ username: 'test', submissionOffset: -1 })).toThrow();
    expect(() => getUser.input.parse({ username: 'test', submissionOffset: 2.5 })).toThrow();
  });

  it('accepts a submissionOffset beyond the 50-item page cap', () => {
    expect(
      getUser.input.parse({ username: 'test', submissionOffset: 15000 }).submissionOffset,
    ).toBe(15000);
  });

  it('accepts a submissionCount of 1 or more, above the per-call cap included', () => {
    expect(() => getUser.input.parse({ username: 'test', submissionCount: 0 })).toThrow();
    expect(getUser.input.parse({ username: 'test', submissionCount: 1 }).submissionCount).toBe(1);
    expect(getUser.input.parse({ username: 'test', submissionCount: 50 }).submissionCount).toBe(50);
    expect(getUser.input.parse({ username: 'test', submissionCount: 51 }).submissionCount).toBe(51);
    expect(getUser.input.parse({ username: 'test', submissionCount: 1001 }).submissionCount).toBe(
      1001,
    );
  });
});

// ---------------------------------------------------------------------------
// Security and edge cases
// ---------------------------------------------------------------------------

describe('hn_get_user — security and edge cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(stripHtml).mockImplementation((html: string) => html);
    vi.mocked(getHnService).mockReturnValue({
      fetchUser: mockFetchUser,
      fetchItems: mockFetchItems,
    } as any);
  });

  it('does not expose env secrets in tool output or error messages', async () => {
    process.env.HN_CONCURRENCY_LIMIT = 'SECRET_ENV_SENTINEL';
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(null);

    try {
      await getUser.handler(parse(), ctx);
    } catch (err: unknown) {
      if (err instanceof Error) {
        expect(err.message).not.toContain('SECRET_ENV_SENTINEL');
      }
    }
    delete process.env.HN_CONCURRENCY_LIMIT;
  });

  it('handles user with no about field', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    const { about: _, ...userNoAbout } = baseUser;
    mockFetchUser.mockResolvedValue(userNoAbout);

    const result = await getUser.handler(parse(), ctx);

    expect(result.user.about).toBeUndefined();
  });

  it('does not fetch submissions when includeSubmissions is false even if user has submissions', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    mockFetchUser.mockResolvedValue(baseUser);

    await getUser.handler(parse({ includeSubmissions: false }), ctx);

    expect(mockFetchItems).not.toHaveBeenCalled();
  });

  it('does not fetch submissions when user has no submitted array, even with includeSubmissions=true', async () => {
    const ctx = createMockContext({ errors: getUser.errors });
    const { submitted: _, ...userNoSubmissions } = baseUser;
    mockFetchUser.mockResolvedValue(userNoSubmissions);

    const result = await getUser.handler(parse({ includeSubmissions: true }), ctx);

    expect(mockFetchItems).not.toHaveBeenCalled();
    expect(result.submissions).toBeUndefined();
  });

  it('format() renders url and text for story submissions', () => {
    const blocks = getUser.format!({
      user: {
        id: 'alice',
        karma: 500,
        created: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        totalSubmissions: 1,
      },
      submissions: [
        {
          id: 1,
          type: 'story',
          title: 'My Article',
          url: 'https://example.com/article',
          score: 42,
          time: 1600001000,
          createdAt: '2020-09-13T12:43:20Z',
          childCount: 0,
        },
      ],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('\n  [link](<https://example.com/article>)');
  });

  it('format() renders body text for Ask HN submissions', () => {
    const blocks = getUser.format!({
      user: {
        id: 'alice',
        karma: 500,
        created: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        totalSubmissions: 1,
      },
      submissions: [
        {
          id: 2,
          type: 'story',
          title: 'Ask HN: Best tool?',
          text: 'Looking for recommendations.',
          score: 10,
          time: 1600001000,
          createdAt: '2020-09-13T12:43:20Z',
          childCount: 0,
        },
      ],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Looking for recommendations.');
  });

  it('format() omits submissions section when submissions array is empty', () => {
    const blocks = getUser.format!({
      user: {
        id: 'alice',
        karma: 500,
        created: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        totalSubmissions: 0,
      },
      submissions: [],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('Recent submissions');
  });

  it('format() renders a join date for the epoch', () => {
    /** Created at Unix 0 (1970-01-01) must not crash the date formatter. */
    const blocks = getUser.format!({
      user: {
        id: 'ancient',
        karma: 1,
        created: 0,
        createdAt: '1970-01-01T00:00:00Z',
        totalSubmissions: 0,
      },
    });
    expect(blocks).toHaveLength(1);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('ancient');
    expect(text).toContain('**Joined:** 1970-01-01T00:00:00Z (t:0)');
  });

  it('output schema accepts optional submissions', () => {
    const withoutSubmissions = {
      user: {
        id: 'u',
        karma: 1,
        created: 1,
        createdAt: '1970-01-01T00:00:01Z',
        totalSubmissions: 0,
      },
    };
    expect(() => getUser.output.parse(withoutSubmissions)).not.toThrow();

    const withSubmissions = {
      user: {
        id: 'u',
        karma: 1,
        created: 1,
        createdAt: '1970-01-01T00:00:01Z',
        totalSubmissions: 1,
      },
      submissions: [{ id: 1, type: 'story', childCount: 0 }],
    };
    expect(() => getUser.output.parse(withSubmissions)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The username as typed: a leading @, a display name, blank input
// ---------------------------------------------------------------------------

describe('hn_get_user username: handles, display names, and blank input', () => {
  type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

  function callWith(username: string): Promise<ToolResult> {
    return runToolContract(getUser, { username } as never, {
      context: { errors: getUser.errors },
    });
  }

  /** The wire error and the joined `content[]` text of a failed call. */
  function failure(result: ToolResult) {
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: {
          code: number;
          message: string;
          data?: { reason?: string; recovery?: { hint?: string } };
        };
      }
    ).error;
    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    return { error, text };
  }

  it('looks up @pg as pg', async () => {
    mockFetchUser.mockResolvedValue({ id: 'pg', karma: 1, created: 1600000000 });

    const result = await callWith('@pg');

    expect(result.isError).toBeFalsy();
    expect(mockFetchUser).toHaveBeenCalledTimes(1);
    expect(mockFetchUser).toHaveBeenCalledWith('pg', expect.anything(), expect.any(Number));
    expect((result.structuredContent as { user: { id: string } }).user.id).toBe('pg');
  });

  it('names the account as looked up when @pg misses', async () => {
    mockFetchUser.mockResolvedValue(null);

    const { error, text } = failure(await callWith('@pg'));

    expect(error.data?.reason).toBe('user_not_found');
    expect(error.message).toBe('User pg not found');
    expect(text).toContain('User pg not found');
    expect(text).not.toContain('@pg');
  });

  it('rejects a display name with the whitespace message on both surfaces, before any upstream call', async () => {
    const message =
      'contains whitespace — HN usernames have none; pass the account name from a by or author field, not a display name.';

    const { error, text } = failure(await callWith('Paul Graham'));

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.recovery?.hint).toContain(`username: ${message}`);
    expect(text).toContain(`username: ${message}`);
    expect(mockFetchUser).not.toHaveBeenCalled();
  });

  it.each(['', '  ', '\t\n', '@', ' @ '])(
    'names both steps that left the username blank, and the fix (%j)',
    async (username) => {
      const message = 'blank after trimming whitespace and a leading @ — pass an HN username.';

      const { error, text } = failure(await callWith(username));

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.data?.recovery?.hint).toContain(`username: ${message}`);
      expect(text).toContain(`username: ${message}`);
      expect(text).not.toContain('Too small');
      expect(mockFetchUser).not.toHaveBeenCalled();
    },
  );

  it('still advertises username as a string with minLength 1 and no pattern', () => {
    const schema = z.toJSONSchema(getUser.input) as {
      properties: Record<string, Record<string, unknown>>;
    };
    const { type, minLength, pattern } = schema.properties.username ?? {};
    expect({ type, minLength, pattern }).toStrictEqual({
      type: 'string',
      minLength: 1,
      pattern: undefined,
    });
  });

  it('describes the @ strip, display-name rejection, and forbidden characters on username', () => {
    const schema = z.toJSONSchema(getUser.input) as {
      properties: Record<string, { description?: string }>;
    };
    expect(schema.properties.username?.description).toBe(
      'HN username. Case-sensitive. Trimmed, and one leading @ is dropped, so @pg looks up pg. Blank input is rejected, as is a name with whitespace inside it (a display name such as "Paul Graham", not an account name) or a character the HN API rejects (., #, $, [, ], /, or ASCII control characters).',
    );
  });

  it.each([
    ['pg', 'pg'],
    ['tptacek', 'tptacek'],
    ['whoishiring', 'whoishiring'],
    ['Animats', 'Animats'],
    ['a-b_c', 'a-b_c'],
    ['@@pg', '@pg'],
    ['pg@', 'pg@'],
    ['café', 'café'],
  ])('accepts valid and non-forbidden username %j as %j', async (raw, expected) => {
    mockFetchUser.mockResolvedValue({ id: expected, karma: 1, created: 1600000000 });

    const result = await callWith(raw);

    expect(result.isError).toBeFalsy();
    expect(mockFetchUser).toHaveBeenCalledTimes(1);
    expect(mockFetchUser).toHaveBeenCalledWith(expected, expect.anything(), expect.any(Number));
  });

  it.each([
    ['a.b', '"."', '"."'],
    ['a#b', '"#"', '"#"'],
    ['a$b', '"$"', '"$"'],
    ['a[b', '"["', '"\\["'],
    ['a]b', '"]"', '"\\]"'],
    ['a/b', '"/"', '"/"'],
    ['pg/karma', '"/"', '"/"'],
    ['@a.b', '"."', '"."'],
    [' a.b ', '"."', '"."'],
    ['.', '"."', '"."'],
    ['#', '"#"', '"#"'],
    ['@.', '"."', '"."'],
    ['a\u0000b', 'U+0000', 'U+0000'],
    ['a\u0001b', 'U+0001', 'U+0001'],
    ['a\u0008b', 'U+0008', 'U+0008'],
    ['a\u000eb', 'U+000E', 'U+000E'],
    ['a\u001fb', 'U+001F', 'U+001F'],
    ['a\u007fb', 'U+007F', 'U+007F'],
  ])(
    'rejects Firebase-forbidden username %j before any upstream call, naming %s on both surfaces',
    async (username, expectedRaw, expectedContent) => {
      const { error, text } = failure(await callWith(username));

      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.data?.reason).toBe('invalid_arguments');
      expect(error.message).toContain(`username: contains ${expectedRaw}`);
      expect(error.data?.recovery?.hint).toContain(`username: contains ${expectedRaw}`);
      expect(text).toContain(`username: contains ${expectedContent}`);
      expect(mockFetchUser).not.toHaveBeenCalled();
    },
  );

  it('rejects interior tab with only the whitespace message, no duplicate forbidden-character issue', async () => {
    const message =
      'contains whitespace — HN usernames have none; pass the account name from a by or author field, not a display name.';

    const { error, text } = failure(await callWith('paul\tgraham'));

    expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(error.data?.reason).toBe('invalid_arguments');
    expect(error.data?.recovery?.hint).toBe(`username: ${message}`);
    expect(text).toContain(`username: ${message}`);
    expect(text).not.toContain('U+0009');
    expect(mockFetchUser).not.toHaveBeenCalled();
  });

  it('does not blame a username charset error in upstream_rejected when text', () => {
    const entry = getUser.errors?.find((e) => e.reason === 'upstream_rejected');
    expect(entry?.when).toBe(
      'The HN API answered with a 4xx status other than 408 or 429 — it rejected the request as built.',
    );
  });
});

// ---------------------------------------------------------------------------
// Partial submission failures — the real HnService against a stubbed HN API
// ---------------------------------------------------------------------------

describe('hn_get_user — partial submission failures', () => {
  type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

  /** User `pg` whose submissions all load, with `overrides` replacing individual item routes. */
  function user(submitted: number[], overrides: Record<number, unknown> = {}) {
    return stubHnApi({
      '/user/pg.json': { id: 'pg', karma: 1, created: 1600000000, submitted },
      ...Object.fromEntries(
        submitted.map((id) => [
          `/item/${id}.json`,
          overrides[id] ?? { id, type: 'story', title: `Post ${id}`, by: 'pg' },
        ]),
      ),
    });
  }

  /** Run the tool, letting fake timers drive any retry backoff to completion. */
  async function call(input: Record<string, unknown>): Promise<ToolResult> {
    const pending = runToolContract(
      getUser,
      { username: 'pg', includeSubmissions: true, ...input } as never,
      { context: { errors: getUser.errors } },
    );
    await vi.advanceTimersByTimeAsync(120_000);
    return pending;
  }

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

  const range = (from: number, count: number) => Array.from({ length: count }, (_, i) => from + i);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getHnService).mockReturnValue(new HnService(3));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('names a failed submission on both surfaces', async () => {
    user([301, 302, 303], { 302: httpStatus(500) });

    const result = await call({});
    const sc = structured(result);

    expect((sc.submissions as Array<{ id: number }>).map((s) => s.id)).toEqual([301, 303]);
    expect(sc.failedIds).toEqual([302]);
    expect(sc.notice).toBe(
      'Could not fetch 1 of 3 submissions in this window (id 302). Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.',
    );
    const text = contentText(result);
    expect(text).toContain('id:301');
    expect(text).toContain('id:303');
    expect(text).toContain(sc.notice as string);
    expect(text).toContain('**Failed to load:** 302');
  });

  it('names the wait before the retry when part of the window was throttled, on both surfaces', async () => {
    user([1, 51], { 51: httpStatus(429, { 'Retry-After': '120' }) });

    const result = await call({});
    const sc = structured(result);

    expect((sc.submissions as Array<{ id: number }>).map((s) => s.id)).toEqual([1]);
    expect(sc.failedIds).toEqual([51]);
    expect(sc).not.toHaveProperty('truncated');
    const notice =
      'Could not fetch 1 of 2 submissions in this window (id 51). The HN API is rate-limiting this server: wait 120 seconds before retrying. Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.';
    expect(sc.notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it('keeps the next-offset guidance and pagination by window when a failure lands mid-history', async () => {
    user(range(401, 25), { 405: httpStatus(500) });

    const sc = structured(await call({ submissionCount: 3, submissionOffset: 3 }));

    expect((sc.submissions as Array<{ id: number }>).map((s) => s.id)).toEqual([404, 406]);
    expect(sc).toMatchObject({ truncated: true, shown: 2, cap: 3, failedIds: [405] });
    expect(sc.notice).toBe(
      'Showing 2 live items from positions 4–6 of 25 submissions. Could not fetch 1 of 3 submissions in this window (id 405). Retry with submissionOffset: 3, or pass an id as itemId to hn_get_thread to fetch that item alone. Set submissionOffset to 6 for the next page.',
    );
  });

  it('returns an empty page, not an error, when failures and deletions leave nothing live', async () => {
    user([301, 302], { 301: httpStatus(500), 302: { id: 302, type: 'story', deleted: true } });

    const result = await call({});
    const sc = structured(result);

    expect(sc.submissions).toEqual([]);
    expect(sc.failedIds).toEqual([301]);
    /** No page-state sentence on a window the failure explains, so the count leads; the failed id is not in it. */
    expect(sc.notice).toBe(
      '1 of the 2 submissions in this window is omitted: 1 deleted. Could not fetch 1 of 2 submissions in this window (id 301). Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.',
    );
    expect(sc.notice).not.toMatch(/deleted or flagged/);
  });

  it('accounts for the whole window on a final page with a failure and a drop: live + omitted + failed', async () => {
    user(range(301, 4), { 302: httpStatus(500), 303: { id: 303, type: 'comment', dead: true } });

    const result = await call({});
    const sc = structured(result);
    const notice =
      '1 of the 4 submissions in this window is omitted: 1 dead. Could not fetch 1 of 4 submissions in this window (id 302). Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.';

    expect((sc.submissions as Array<{ id: number }>).map((s) => s.id)).toEqual([301, 304]);
    expect(sc.failedIds).toEqual([302]);
    expect(sc.notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
    /** A drop is not a pagination gap. */
    expect(sc).not.toHaveProperty('truncated');
    expect(sc).not.toHaveProperty('shown');
    expect(sc).not.toHaveProperty('cap');
  });

  it('counts the drops of a 40-submission history on its final windows, with no pagination hint, on both surfaces', async () => {
    /** Positions 3 and 15 deleted, 14 dead: the shape of simpsoka's history. */
    const history = range(9001, 40);
    user(history, {
      9003: { id: 9003, type: 'comment', deleted: true },
      9014: { id: 9014, type: 'comment', by: 'pg', dead: true },
      9015: { id: 9015, type: 'story', deleted: true },
    });

    const whole = await call({ submissionCount: 50 });
    const wholeSc = structured(whole);
    const wholeNotice = '3 of the 40 submissions in this window are omitted: 2 deleted, 1 dead.';

    expect((wholeSc.submissions as unknown[]).length).toBe(37);
    expect(wholeSc.notice).toBe(wholeNotice);
    expect(contentText(whole)).toContain(wholeNotice);
    expect(contentText(whole)).not.toMatch(/Set submissionOffset/);
    for (const field of ['truncated', 'shown', 'cap']) expect(wholeSc).not.toHaveProperty(field);

    const tail = await call({ submissionOffset: 10, submissionCount: 30 });
    const tailSc = structured(tail);
    const tailNotice = '2 of the 30 submissions in this window are omitted: 1 deleted, 1 dead.';

    expect((tailSc.submissions as unknown[]).length).toBe(28);
    expect(tailSc.notice).toBe(tailNotice);
    expect(contentText(tail)).toContain(tailNotice);
    for (const field of ['truncated', 'shown', 'cap']) expect(tailSc).not.toHaveProperty(field);
  });

  it('explains a final window left empty by dead, deleted, and absent submissions, on both surfaces', async () => {
    stubHnApi({
      '/user/pg.json': { id: 'pg', karma: 1, created: 1600000000, submitted: [301, 302, 303] },
      '/item/301.json': { id: 301, type: 'story', dead: true },
      '/item/302.json': { id: 302, type: 'comment', deleted: true },
      '/item/303.json': null,
    });

    const result = await call({});
    const sc = structured(result);
    const notice =
      'No live submissions in this window (submissionOffset:0, total:3). 3 of the 3 submissions in this window are omitted: 1 deleted, 1 dead, 1 missing.';

    expect(sc.submissions).toEqual([]);
    expect(sc).not.toHaveProperty('failedIds');
    expect(sc.notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it("names the window's offset and the whole history's total when a later final window is empty", async () => {
    /** Five submissions; the final window of three, from offset 2, holds only dead, deleted, and absent ones. */
    stubHnApi({
      '/user/pg.json': { id: 'pg', karma: 1, created: 1600000000, submitted: range(301, 5) },
      '/item/303.json': { id: 303, type: 'story', dead: true },
      '/item/304.json': { id: 304, type: 'comment', deleted: true },
      '/item/305.json': null,
    });

    const result = await call({ submissionCount: 3, submissionOffset: 2 });
    const sc = structured(result);
    const notice =
      'No live submissions in this window (submissionOffset:2, total:5). 3 of the 3 submissions in this window are omitted: 1 deleted, 1 dead, 1 missing.';

    expect(sc.submissions).toEqual([]);
    expect(sc.notice).toBe(notice);
    expect(contentText(result)).toContain(notice);
  });

  it('throws the classified upstream error, Retry-After included, when every submission failed', async () => {
    const limited = httpStatus(429, { 'Retry-After': '120' });
    user([301, 302, 303], { 301: limited, 302: limited, 303: limited });

    const result = await call({});
    const error = (
      result.structuredContent as { error: { code: number; data: Record<string, unknown> } }
    ).error;

    expect(result.isError).toBe(true);
    expect(error.code).toBe(JsonRpcErrorCode.RateLimited);
    expect(error.data).toMatchObject({ reason: 'upstream_rate_limited', retryAfter: 120 });
    expect(contentText(result)).toContain('retry after 120 seconds');
    expect(contentText(result)).toMatch(/retry after 120 s\b/);
  });

  it('carries no failure field or failure notice when every submission loaded', async () => {
    user([301, 302]);

    const result = await call({});
    const sc = structured(result);

    expect(sc).not.toHaveProperty('failedIds');
    expect(sc).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('Failed to load');
  });

  it('fetches no items and reports no failure when submissionOffset is past the end', async () => {
    const { requested } = user([301, 302]);

    const sc = structured(await call({ submissionOffset: 5 }));

    expect(requested()).toEqual(['/user/pg.json']);
    expect(sc).not.toHaveProperty('failedIds');
    expect(sc.notice).toMatch(/submissionOffset 5 is past the end of 2 submissions/);
  });

  it('links a comment submission to its parent and a poll option to its poll, on both surfaces', async () => {
    user([501, 502, 503], {
      501: { id: 501, type: 'comment', by: 'pg', text: 'reply', parent: 400 },
      502: { id: 502, type: 'pollopt', by: 'pg', text: 'Yes', poll: 450, score: 9 },
    });

    const result = await call({});
    const submissions = structured(result).submissions as Array<Record<string, unknown>>;

    expect(submissions[0]).toMatchObject({ id: 501, parent: 400 });
    expect(submissions[1]).toMatchObject({ id: 502, poll: 450 });
    expect(submissions[2]).toMatchObject({ id: 503 });
    expect(submissions[2]).not.toHaveProperty('parent');
    expect(submissions[2]).not.toHaveProperty('poll');
    const text = contentText(result);
    expect(text).toMatch(/id:501 \| parent:400/);
    expect(text).toMatch(/id:502 \| poll:450/);
  });
});

// ---------------------------------------------------------------------------
// The per-call time budget (#47) — the real HnService at its default
// concurrency against a stubbed HN API, on the fake clock with jitter pinned
// ---------------------------------------------------------------------------

describe('hn_get_user — the per-call time budget', () => {
  type ToolResult = Awaited<ReturnType<typeof runToolContract>>;

  const HUNG = stall(Number.POSITIVE_INFINITY);
  const ids = (n: number) => Array.from({ length: n }, (_, i) => 501 + i);

  /** User `pg` with `n` submissions 501…, every id in `hung` never answering. */
  function history(n: number, hung: readonly number[] = []) {
    return stubHnApi({
      '/user/pg.json': { id: 'pg', karma: 1, created: 1600000000, submitted: ids(n) },
      ...Object.fromEntries(
        ids(n).map((id) => [
          `/item/${id}.json`,
          hung.includes(id) ? HUNG : { id, type: 'story', title: `Post ${id}`, by: 'pg' },
        ]),
      ),
    });
  }

  /** Run a call and note when it settled on the fake clock, relative to its start. */
  async function timedCall(input: Record<string, unknown>) {
    const startedAt = Date.now();
    let settledAfter = Number.NaN;
    const pending = runToolContract(
      getUser,
      { username: 'pg', includeSubmissions: true, ...input } as never,
      { context: { errors: getUser.errors } },
    ).then((result) => {
      settledAfter = Date.now() - startedAt;
      return result;
    });
    /** Far past any budget, so an unbounded call shows its real settle time. */
    await vi.advanceTimersByTimeAsync(1_000_000);
    return { result: await pending, settledAfter };
  }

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

  const submissionIds = (sc: Record<string, unknown>) =>
    (sc.submissions as Array<{ id: number }>).map((s) => s.id);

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

  it('keeps one hung submission of 30 as it was: 29 submissions at 47 s, no budget named', async () => {
    history(30, [505]);

    const { result, settledAfter } = await timedCall({ submissionCount: 30 });
    const sc = structured(result);

    expect(settledAfter).toBe(47_000);
    expect(submissionIds(sc)).toEqual(ids(30).filter((id) => id !== 505));
    expect(sc.failedIds).toEqual([505]);
    expect(sc.notice).toBe(
      'Could not fetch 1 of 30 submissions in this window (id 505). Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.',
    );
  });

  it('names the budget, then the rate limit, then the next window when each cost the page an item', async () => {
    /** The profile answers at 9 s; 51 is throttled at once and 52 hangs until the budget cuts it. */
    stubHnApi({
      '/user/pg.json': stall(9_000, {
        id: 'pg',
        karma: 1,
        created: 1600000000,
        submitted: [1, 51, 52, 53],
      }),
      '/item/1.json': { id: 1, type: 'story', title: 'Post 1', by: 'pg' },
      '/item/51.json': httpStatus(429, { 'Retry-After': '120' }),
      '/item/52.json': HUNG,
    });

    const { result, settledAfter } = await timedCall({ submissionCount: 3 });
    const sc = structured(result);

    expect(settledAfter).toBe(50_000);
    expect(submissionIds(sc)).toEqual([1]);
    expect(sc.failedIds).toEqual([51, 52]);
    expect(sc.notice).toBe(
      "Showing 1 live item from positions 1–3 of 4 submissions. Could not fetch 2 of 3 submissions in this window (ids 51, 52). This call's 50-second time budget ran out before 1 of them loaded. The HN API is rate-limiting this server: wait 120 seconds before retrying. Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone. Set submissionOffset to 3 for the next page.",
    );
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

  it('fails upstream_no_response at the budget when every submission hangs, starting nothing past it', async () => {
    const { requested } = history(30, ids(30));
    const recovery =
      'Retry the same call after a short delay; when the time budget cut any of the submissions, pass a smaller submissionCount (a call fetches at most 50) so fewer share it.';

    const { result, settledAfter } = await timedCall({ submissionCount: 30 });
    const error = wireError(result);

    /** Unbounded: three rounds of ten 47-second ladders — 141 s. */
    expect(settledAfter).toBe(50_000);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    /** 501–510 ran full ladders, 511–520 started at 47 s and were cut; 521 onward never started. */
    expect(requested()).toContain('/item/520.json');
    expect(requested()).not.toContain('/item/521.json');
    expect(error.message).toBe(
      "The HN API did not answer for any item on this page (30 items, 20 cut by this call's 50-second time budget).",
    );
    expect(error.data).toMatchObject({
      reason: 'upstream_no_response',
      itemCount: 30,
      budgetCut: 20,
      recovery: { hint: recovery },
    });
    const text = contentText(result);
    expect(text).toContain(error.message);
    expect(text).toContain(`Recovery: ${recovery}`);
  });

  it('declares upstream_no_response with the code the service throws, retryable, at error severity', async () => {
    history(5, ids(5));

    const { result } = await timedCall({ submissionCount: 5 });
    const error = wireError(result);
    const declared = getUser.errors?.find((e) => e.reason === 'upstream_no_response');

    expect(error.data).toMatchObject({
      reason: 'upstream_no_response',
      itemCount: 5,
      budgetCut: 0,
    });
    expect(declared).toMatchObject({ code: error.code, retryable: true });
    /** An upstream fault: no severity, so the framework logs it at error like the other upstream_* reasons. */
    expect(declared).not.toHaveProperty('severity');
  });

  it('declares retry_deadline_exceeded for a user fetch whose Retry-After wait runs past the budget', async () => {
    /** Attempt 1 hangs to its 10 s timeout, 2 answers 429 Retry-After: 30, and 3, sent at 41 s, hangs. */
    const userAttempts = stubHangAroundRateLimit();
    const recovery =
      "Retry the same call after a short delay; the HN API answered too slowly to finish within this call's time budget.";

    const { result, settledAfter } = await timedCall({});
    const error = wireError(result);

    expect(settledAfter).toBe(50_000);
    expect(userAttempts()).toBe(3);
    expect(error.code).toBe(JsonRpcErrorCode.Timeout);
    expect(error.data).toMatchObject({
      reason: 'retry_deadline_exceeded',
      recovery: { hint: recovery },
    });
    expect(contentText(result)).toContain(`Recovery: ${recovery}`);
  });

  /**
   * Over the installed stub: the user fetch's first three attempts never
   * answer, and the fourth, sent at 37 s, does. Returns the attempt count.
   */
  function slowUserFetch(): () => number {
    const inner = globalThis.fetch;
    let userAttempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        if (String(input).endsWith('/user/pg.json') && ++userAttempts <= 3) {
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
          });
        }
        return inner(input, init);
      }),
    );
    return () => userAttempts;
  }

  it('bounds a slow user fetch and the submissions after it by one budget, naming the budget', async () => {
    history(30, [505]);
    const userAttempts = slowUserFetch();

    const { result, settledAfter } = await timedCall({ submissionCount: 30 });
    const sc = structured(result);
    const notice =
      "Could not fetch 1 of 30 submissions in this window (id 505). This call's 50-second time budget ran out before it loaded. Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.";

    /** Unbounded: 37 s of user fetch, then 505's own 47-second ladder — 84 s. */
    expect(settledAfter).toBe(50_000);
    expect(userAttempts()).toBe(4);
    expect(submissionIds(sc)).toEqual(ids(30).filter((id) => id !== 505));
    expect(sc.failedIds).toEqual([505]);
    expect(sc.notice).toBe(notice);
    const text = contentText(result);
    expect(text).toContain(notice);
    expect(text).toContain('**Failed to load:** 505');
  });

  it('names how many of the failures the budget cut when only some ran out of time', async () => {
    /** 501–510 fill all ten workers for a full 47 s ladder; 511 starts at 47 s and is cut at 50 s. */
    history(50, ids(11));

    const { result, settledAfter } = await timedCall({ submissionCount: 50 });
    const sc = structured(result);

    /** Unbounded: two rounds of ladders — 94 s. */
    expect(settledAfter).toBe(50_000);
    expect(submissionIds(sc)).toEqual(ids(50).slice(11));
    expect(sc.failedIds).toEqual(ids(11));
    expect(sc.notice).toBe(
      "Could not fetch 11 of 50 submissions in this window (ids 501, 502, 503, 504, 505, 506, 507, 508, 509, 510, 511). This call's 50-second time budget ran out before 1 of them loaded. Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.",
    );
  });

  it('names the budget for every failure inside the paged notice when the budget cut them all', async () => {
    history(60, [505, 506]);
    slowUserFetch();

    const { result, settledAfter } = await timedCall({ submissionCount: 20 });
    const sc = structured(result);

    /** Unbounded: 37 s of user fetch, then two parallel 47-second ladders — 84 s. */
    expect(settledAfter).toBe(50_000);
    expect(submissionIds(sc)).toEqual(ids(20).filter((id) => id !== 505 && id !== 506));
    expect(sc.failedIds).toEqual([505, 506]);
    expect(sc).toMatchObject({ truncated: true, shown: 18, cap: 20 });
    expect(sc.notice).toBe(
      "Showing 18 live items from positions 1–20 of 60 submissions. Could not fetch 2 of 20 submissions in this window (ids 505, 506). This call's 50-second time budget ran out before they loaded. Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone. Set submissionOffset to 20 for the next page.",
    );
  });

  it('propagates a cancellation that lands while a submission fetch is in flight', async () => {
    const controller = new AbortController();
    const { requested } = stubHnApi(
      {
        '/user/pg.json': { id: 'pg', karma: 1, created: 1600000000, submitted: ids(3) },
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
    const ctx = createMockContext({ errors: getUser.errors, signal: controller.signal });

    const pending = Promise.resolve(
      getUser.handler(parse({ username: 'pg', includeSubmissions: true }), ctx),
    );
    const settled = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await vi.advanceTimersByTimeAsync(1_000_000);
    await settled;

    expect(requested()).toEqual(['/user/pg.json', '/item/501.json']);
  });

  it('propagates a cancellation that lands while the user fetch is in flight', async () => {
    const controller = new AbortController();
    const { requested } = stubHnApi(
      { '/user/pg.json': HUNG },
      {
        onRequest: (route) => {
          if (route === '/user/pg.json') controller.abort();
        },
      },
    );
    const ctx = createMockContext({ errors: getUser.errors, signal: controller.signal });

    const pending = Promise.resolve(
      getUser.handler(parse({ username: 'pg', includeSubmissions: true }), ctx),
    );
    const settled = expect(pending).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
    await vi.advanceTimersByTimeAsync(1_000_000);
    await settled;

    expect(requested()).toEqual(['/user/pg.json']);
  });

  it('describes failedIds as covering the time budget', () => {
    expect(getUser.enrichment?.failedIds?.description).toMatch(/50-second time budget/);
  });
});

// ---------------------------------------------------------------------------
// Whole submission text at every submissionCount up to the cap
// ---------------------------------------------------------------------------

describe('hn_get_user — whole submission text at every submissionCount', () => {
  type ToolResult = Awaited<ReturnType<typeof runToolContract>>;
  type WireSubmission = Record<string, unknown> & { id: number; text?: string };

  /** `n` UTF-16 units of `unit` repeated. */
  const body = (n: number, unit = 'macro ') => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

  const comment = (id: number, text: string): HnItem => ({
    id,
    type: 'comment',
    by: 'pg',
    text,
    parent: 9,
    time: 1600000000,
  });

  /** 120 submissions, 1001…1120; each window resolves as comments about the size of an average long-history body (3.4 KB). */
  const history = Array.from({ length: 120 }, (_, i) => 1001 + i);
  const heavyBody = (id: number) => body(3_400, `${id} words `);

  beforeEach(() => {
    mockFetchUser.mockResolvedValue({
      id: 'pg',
      karma: 1,
      created: 1600000000,
      submitted: history,
    });
    mockFetchItems.mockImplementation(async (ids) =>
      slotsOf(ids.map((id) => comment(id, heavyBody(id)))),
    );
  });

  function callUser(input: Record<string, unknown> = {}): Promise<ToolResult> {
    return runToolContract(
      getUser,
      { username: 'pg', includeSubmissions: true, ...input } as never,
      { context: { errors: getUser.errors } },
    );
  }

  /** Both surfaces of a successful call: the wire JSON and the `content[]` text blocks as one string. */
  function surfaces(result: ToolResult) {
    expect(result.isError).toBeFalsy();
    const sc = JSON.parse(JSON.stringify(result.structuredContent)) as Record<string, any> & {
      submissions: WireSubmission[];
      notice?: string;
    };
    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('');
    return { sc, text };
  }

  it('keeps every submission of a heavy window and its paging fields, at the cap and past it', async () => {
    const first = surfaces(await callUser({ submissionCount: 51 }));
    const firstPage =
      'Showing 50 live items from positions 1–50 of 120 submissions. submissionCount 51 is above the per-call cap of 50, so this call served submissionCount: 50. Set submissionOffset to 50 for the next page.';

    expect(first.sc.submissions.map((s) => s.id)).toStrictEqual(history.slice(0, 50));
    expect(first.sc.user.totalSubmissions).toBe(120);
    expect(first.sc).toMatchObject({ submissionOffset: 0, truncated: true, shown: 50, cap: 50 });
    expect(first.sc.notice?.slice(0, firstPage.length)).toBe(firstPage);

    const later = surfaces(await callUser({ submissionCount: 50, submissionOffset: 60 }));
    const laterPage =
      'Showing 50 live items from positions 61–110 of 120 submissions. Set submissionOffset to 110 for the next page.';

    expect(later.sc.submissions.map((s) => s.id)).toStrictEqual(history.slice(60, 110));
    expect(later.sc.user.totalSubmissions).toBe(120);
    expect(later.sc).toMatchObject({ submissionOffset: 60, truncated: true, shown: 50, cap: 50 });
    expect(later.sc.notice?.slice(0, laterPage.length)).toBe(laterPage);

    /** Every body whole on both surfaces, and the notice the page sentences alone. */
    for (const [{ sc, text }, notice] of [
      [first, firstPage],
      [later, laterPage],
    ] as const) {
      expect(sc.notice).toBe(notice);
      expect(text).toContain(`> ${notice}`);
      for (const s of sc.submissions) {
        expect(s).toStrictEqual({
          id: s.id,
          type: 'comment',
          parent: 9,
          text: heavyBody(s.id),
          time: 1600000000,
          createdAt: '2020-09-13T12:26:40Z',
          childCount: 0,
        });
        expect(text).toContain(`\n${quoteBody(heavyBody(s.id), '  ')}\n`);
      }
      expect(text).not.toMatch(/cut short/i);
    }
  });

  it('serves a 300,000-character body whole on both surfaces, with no notice on a final page', async () => {
    const huge = body(300_000);
    mockFetchUser.mockResolvedValue({ id: 'pg', karma: 1, created: 1600000000, submitted: [5] });
    mockFetchItems.mockResolvedValue(slotsOf([comment(5, huge)]));

    const { sc, text } = surfaces(await callUser());

    expect(sc.submissions).toStrictEqual([
      {
        id: 5,
        type: 'comment',
        parent: 9,
        text: huge,
        time: 1600000000,
        createdAt: '2020-09-13T12:26:40Z',
        childCount: 0,
      },
    ]);
    expect(sc).not.toHaveProperty('notice');
    expect(sc).not.toHaveProperty('truncated');
    expect(text).toContain(`\n  > \`\`\`\n  > ${huge}\n  > \`\`\`\n\n**submissionOffset:** 0`);
  });

  it('keeps multi-byte bodies whole, identically on both surfaces', async () => {
    const emoji = '😀é'.repeat(30_000);
    mockFetchUser.mockResolvedValue({ id: 'pg', karma: 1, created: 1600000000, submitted: [6] });
    mockFetchItems.mockResolvedValue(slotsOf([comment(6, emoji)]));

    const { sc, text } = surfaces(await callUser());

    expect(sc.submissions[0]?.text).toBe(emoji);
    expect(text).toContain(`\n  > \`\`\`\n  > ${emoji}\n  > \`\`\`\n`);
  });

  it('closes the notice with the failed-IDs sentence, a long body whole beside the failure', async () => {
    const long = body(100_000);
    mockFetchUser.mockResolvedValue({
      id: 'pg',
      karma: 1,
      created: 1600000000,
      submitted: [1, 2, 3],
    });
    mockFetchItems.mockResolvedValue([
      { kind: 'item', id: 1, item: comment(1, long) },
      { kind: 'failed', id: 2, error: new Error('upstream failure') },
      { kind: 'item', id: 3, item: comment(3, 'short') },
    ]);

    const { sc, text } = surfaces(await callUser());

    expect(sc.submissions.map((s) => [s.id, s.text])).toStrictEqual([
      [1, long],
      [3, 'short'],
    ]);
    expect(sc.failedIds).toStrictEqual([2]);
    expect(sc.notice).toBe(
      'Could not fetch 1 of 3 submissions in this window (id 2). Retry with submissionOffset: 0, or pass an id as itemId to hn_get_thread to fetch that item alone.',
    );
    expect(text).toContain(`\n  > \`\`\`\n  > ${long}\n  > \`\`\`\n\n- **[comment]** — id:3`);
    expect(text).toContain('**Failed to load:** 2');
  });

  it('declares no cut flag on a submission and names no byte cut in its descriptions', () => {
    const output = z.toJSONSchema(getUser.output) as unknown as {
      properties: {
        submissions: { items: { properties: Record<string, { description?: string }> } };
      };
    };
    const submission = output.properties.submissions.items.properties;

    expect(Object.keys(submission)).toStrictEqual([
      'id',
      'type',
      'parent',
      'poll',
      'title',
      'url',
      'text',
      'score',
      'time',
      'createdAt',
      'descendants',
      'childCount',
    ]);
    expect(submission.text?.description).toBe(
      'Body text, HTML stripped. Italics come back as `*…*`, indistinguishable from asterisks typed in the text.',
    );
    expect(getUser.enrichment?.notice?.description).not.toMatch(/byte|cut text|cut short/i);
  });
});

// ---------------------------------------------------------------------------
// #93 — HTTP 408 classification and error contract on hn_get_user
// ---------------------------------------------------------------------------

describe('hn_get_user — HTTP 408 classification (#93)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(getHnService).mockReturnValue(new HnService(2));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('retries HTTP 408 on the user fetch 4 times and surfaces upstream_unavailable with retryable: true', async () => {
    const { requested } = stubHnApi({ '/user/pg.json': httpStatus(408) });

    const pending = runToolContract(getUser, { username: 'pg' } as never, {
      context: { errors: getUser.errors },
    });
    await vi.advanceTimersByTimeAsync(120_000);
    const result = await pending;

    expect(requested().filter((p) => p === '/user/pg.json')).toHaveLength(4);
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; message: string; data: Record<string, unknown> };
      }
    ).error;
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('HN API returned HTTP 408.');
    expect(error.data).toMatchObject({
      upstream: 'HN API',
      status: 408,
      reason: 'upstream_unavailable',
      retryable: true,
    });
    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain('HN API returned HTTP 408.');
    expect(text).toContain('upstream_unavailable');
  });

  it('groups an all-408 submission window as upstream_unavailable with retryable: true', async () => {
    stubHnApi({
      '/user/pg.json': { id: 'pg', karma: 1, created: 1600000000, submitted: [101, 102] },
      '/item/101.json': httpStatus(408),
      '/item/102.json': httpStatus(408),
    });

    const pending = runToolContract(
      getUser,
      { username: 'pg', includeSubmissions: true, submissionCount: 2 } as never,
      { context: { errors: getUser.errors } },
    );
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
    expect(getUser.errors?.find((e) => e.reason === 'upstream_rejected')?.when).toBe(
      'The HN API answered with a 4xx status other than 408 or 429 — it rejected the request as built.',
    );
    expect(getUser.errors?.find((e) => e.reason === 'upstream_unavailable')?.when).toBe(
      'The HN API answered with HTTP 408 or a 5xx status.',
    );
  });
});

// ---------------------------------------------------------------------------
// #94 — childCount on submissions across every HN item type
// ---------------------------------------------------------------------------

describe('hn_get_user — submission childCount (#94)', () => {
  beforeEach(() => {
    vi.mocked(getHnService).mockReturnValue(new HnService(10));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('populates childCount across story, poll, replied/1-reply/leaf comments, job, and pollopt with zero extra requests', async () => {
    const submitted = [50467087, 3746692, 50475661, 9999999, 50483709, 49524704, 3746693];
    const { requested } = stubHnApi({
      '/user/wildpeaks.json': {
        id: 'wildpeaks',
        karma: 420,
        created: 1600000000,
        submitted,
      },
      '/item/50467087.json': {
        id: 50467087,
        type: 'story',
        by: 'wildpeaks',
        title: 'Story with replies',
        score: 100,
        descendants: 3492,
        kids: [50477314, 50474166, 50467199],
        time: 1794524524,
      },
      '/item/3746692.json': {
        id: 3746692,
        type: 'poll',
        by: 'wildpeaks',
        title: 'Poll with parts and kids',
        score: 50,
        descendants: 570,
        parts: [3746693, 3746694, 3746695, 3746696],
        kids: [3746863, 3746877],
        time: 1332532969,
      },
      '/item/50475661.json': {
        id: 50475661,
        type: 'comment',
        by: 'wildpeaks',
        parent: 50470488,
        kids: [50475887, 50476004],
        text: 'Replied comment',
        time: 1794524524,
      },
      '/item/9999999.json': {
        id: 9999999,
        type: 'comment',
        by: 'wildpeaks',
        parent: 9999826,
        kids: [10000042],
        text: 'Single-reply comment',
        time: 1438620000,
      },
      '/item/50483709.json': {
        id: 50483709,
        type: 'comment',
        by: 'wildpeaks',
        parent: 50482252,
        text: 'Leaf comment without kids',
        time: 1794578892,
      },
      '/item/49524704.json': {
        id: 49524704,
        type: 'job',
        by: 'wildpeaks',
        title: 'Hiring SWE',
        score: 1,
        time: 1788282014,
      },
      '/item/3746693.json': {
        id: 3746693,
        type: 'pollopt',
        by: 'wildpeaks',
        poll: 3746692,
        score: 12,
        text: 'Option A',
        time: 1332532970,
      },
    });

    const result = await runToolContract(
      getUser,
      { username: 'wildpeaks', includeSubmissions: true, submissionCount: 7 } as never,
      { context: { errors: getUser.errors } },
    );

    expect(result.isError).toBeFalsy();
    /** Exactly 1 user request + 7 item requests — zero extra fetches for childCount. */
    expect(requested()).toHaveLength(1 + submitted.length);

    const sc = result.structuredContent as {
      submissions: Array<{ id: number; type: string; descendants?: number; childCount: number }>;
    };
    expect(sc.submissions.map((s) => [s.id, s.type, s.descendants, s.childCount])).toStrictEqual([
      [50467087, 'story', 3492, 3],
      [3746692, 'poll', 570, 2],
      [50475661, 'comment', undefined, 2],
      [9999999, 'comment', undefined, 1],
      [50483709, 'comment', undefined, 0],
      [49524704, 'job', undefined, 0],
      [3746693, 'pollopt', undefined, 0],
    ]);

    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain(
      '- **Story with replies** — id:50467087 | story | 100 pts | 3492 comments | 3 replies | 2026-11-12T23:02:04Z (t:1794524524)',
    );
    expect(text).toContain(
      '- **Poll with parts and kids** — id:3746692 | poll | 50 pts | 570 comments | 2 replies | 2012-03-23T20:02:49Z (t:1332532969)',
    );
    expect(text).toContain(
      '- **[comment]** — id:50475661 | parent:50470488 | 2 replies | 2026-11-12T23:02:04Z (t:1794524524)',
    );
    expect(text).toContain(
      '- **[comment]** — id:9999999 | parent:9999826 | 1 replies | 2015-08-03T16:40:00Z (t:1438620000)',
    );
    expect(text).toContain(
      '- **[comment]** — id:50483709 | parent:50482252 | 0 replies | 2026-11-13T14:08:12Z (t:1794578892)',
    );
    expect(text).toContain(
      '- **Hiring SWE** — id:49524704 | job | 1 pts | 0 replies | 2026-09-01T17:00:14Z (t:1788282014)',
    );
    expect(text).toContain(
      '- **[pollopt]** — id:3746693 | poll:3746692 | 12 pts | 0 replies | 2012-03-23T20:02:50Z (t:1332532970)',
    );
  });

  it('requires childCount on submission output schema and excludes poll parts when kids is absent', async () => {
    const missing = getUser.output.safeParse({
      user: {
        id: 'u',
        karma: 1,
        created: 1,
        createdAt: '1970-01-01T00:00:01Z',
        totalSubmissions: 1,
      },
      submissions: [{ id: 1, type: 'comment' }],
    });
    expect(missing.success).toBe(false);

    stubHnApi({
      '/user/pollster.json': { id: 'pollster', karma: 1, created: 1600000000, submitted: [10] },
      '/item/10.json': { id: 10, type: 'poll', title: 'No replies yet', parts: [11, 12, 13] },
    });
    const result = await runToolContract(
      getUser,
      { username: 'pollster', includeSubmissions: true } as never,
      { context: { errors: getUser.errors } },
    );
    const sc = result.structuredContent as { submissions: Array<{ childCount: number }> };
    expect(sc.submissions[0]?.childCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// #99 — createdAt (ISO 8601 UTC) beside created / time & time: 0 handling
// ---------------------------------------------------------------------------

describe('hn_get_user — createdAt ISO 8601 timestamps (#99)', () => {
  beforeEach(() => {
    vi.mocked(getHnService).mockReturnValue(new HnService(4));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('emits required user.createdAt and optional submissions[].createdAt across live shapes, epoch 0, fractional, and sparse items with zero extra requests', async () => {
    const { requested } = stubHnApi({
      '/user/tptacek.json': {
        id: 'tptacek',
        karma: 368412,
        created: 1193928763,
        submitted: [51108177, 51060154, 9101, 9102, 9103],
      },
      '/item/51108177.json': {
        by: 'tptacek',
        id: 51108177,
        parent: 51107749,
        text: '(Which is exactly why TLS 1.2 doesn&#x27;t do a hash cascade anymore.)',
        time: 1798570816,
        type: 'comment',
      },
      '/item/51060154.json': {
        by: 'tptacek',
        id: 51060154,
        score: 1,
        time: 1798286409,
        title: '9 Mothers (YC P26) Is Hiring in Austin, TX',
        type: 'job',
        url: 'https://9mothers.com/careers',
      },
      '/item/9101.json': {
        id: 9101,
        type: 'comment',
        by: 'tptacek',
        parent: 1,
        text: 'Epoch comment',
        time: 0,
      },
      '/item/9102.json': {
        id: 9102,
        type: 'story',
        by: 'tptacek',
        title: 'Fractional submission',
        time: 1798570816.8,
      },
      '/item/9103.json': {
        id: 9103,
        type: 'comment',
        by: 'tptacek',
        parent: 2,
        text: 'Timeless comment',
      },
    });

    const result = await runToolContract(
      getUser,
      { username: 'tptacek', includeSubmissions: true, submissionCount: 5 } as never,
      { context: { errors: getUser.errors } },
    );

    expect(result.isError).toBeFalsy();
    /** 1 user + 5 submissions — zero extra upstream requests. */
    expect(requested()).toHaveLength(6);

    const sc = result.structuredContent as {
      user: { created: number; createdAt?: string };
      submissions: Array<{ id: number; time?: number; createdAt?: string }>;
    };
    expect(sc.user.created).toBe(1193928763);
    expect(sc.user.createdAt).toBe('2007-11-01T14:52:43Z');
    expect(sc.submissions.map((s) => [s.id, s.time, s.createdAt])).toEqual([
      [51108177, 1798570816, '2026-12-29T19:00:16Z'],
      [51060154, 1798286409, '2026-12-26T12:00:09Z'],
      [9101, 0, '1970-01-01T00:00:00Z'],
      [9102, 1798570816.8, '2026-12-29T19:00:16Z'],
      [9103, undefined, undefined],
    ]);
    expect(sc.submissions[4]).not.toHaveProperty('time');
    expect(sc.submissions[4]).not.toHaveProperty('createdAt');

    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain('**Joined:** 2007-11-01T14:52:43Z (t:1193928763) |');
    expect(text).toContain('2026-12-29T19:00:16Z (t:1798570816)');
    expect(text).toContain('2026-12-26T12:00:09Z (t:1798286409)');
    expect(text).toContain('id:9101 | parent:1 | 0 replies | 1970-01-01T00:00:00Z (t:0)');
    expect(text).toContain('2026-12-29T19:00:16Z (t:1798570816.8)');
    expect(text).toContain('- **[comment]** — id:9103 | parent:2 | 0 replies\n');
  });

  it('requires user.createdAt on output schema and emits 1970-01-01T00:00:00Z (t:0) when user.created is 0', async () => {
    const missing = getUser.output.safeParse({
      user: { id: 'u', karma: 1, created: 1, totalSubmissions: 0 },
    });
    expect(missing.success).toBe(false);

    stubHnApi({
      '/user/ancient.json': { id: 'ancient', karma: 1, created: 0 },
    });
    const result = await runToolContract(getUser, { username: 'ancient' } as never, {
      context: { errors: getUser.errors },
    });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as { user: { created: number; createdAt?: string } };
    expect(sc.user.created).toBe(0);
    expect(sc.user.createdAt).toBe('1970-01-01T00:00:00Z');
    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    expect(text).toContain('**Joined:** 1970-01-01T00:00:00Z (t:0) |');
  });

  it('format() renders createdAt directly and guards submission createdAt and time independently', () => {
    const blocks = getUser.format!({
      user: {
        id: 'pg',
        karma: 1,
        created: 900000001,
        createdAt: 'MCPPARITY1Z',
        totalSubmissions: 3,
      },
      submissions: [
        {
          id: 1,
          type: 'story',
          title: 'Parity submission',
          time: 900000002,
          createdAt: 'MCPPARITY2Z',
          childCount: 0,
        },
        {
          id: 2,
          type: 'comment',
          createdAt: '2026-12-29T19:00:16Z',
          childCount: 0,
        },
        {
          id: 3,
          type: 'comment',
          time: 0,
          childCount: 0,
        },
      ],
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Joined:** MCPPARITY1Z (t:900000001) |');
    expect(text).toContain('id:1 | story | 0 replies | MCPPARITY2Z (t:900000002)');
    expect(text).toContain('id:2 | 0 replies | 2026-12-29T19:00:16Z\n');
    expect(text).toContain('id:3 | 0 replies | (t:0)');
  });
});

// ---------------------------------------------------------------------------
// #100 — hn_get_user description & submissions[].parent guidance
// ---------------------------------------------------------------------------

describe('hn_get_user — description guidance (#100)', () => {
  it('preserves profile details while noting mixed-type newest-first submissions and pointing to hn_search_content', () => {
    const desc = getUser.description;

    /** Single cohesive paragraph, no newlines or bullets. */
    expect(desc).not.toContain('\n');
    expect(desc).not.toMatch(/^\s*[-*]/m);

    /** Preserved existing capabilities. */
    expect(desc).toContain(
      'Get an HN user profile with karma, about, and optionally their most recent submissions resolved into full items.',
    );

    /** Added #100 guidance. */
    expect(desc).toMatch(/mix item types.*newest first/i);
    expect(desc).toMatch(/no topic/i);
    expect(desc).toContain('hn_search_content');
    expect(desc).toContain('author');
    expect(desc).toContain('query');
    expect(desc).toContain('{"author":"tptacek","tags":"comment","sort":"date"}');
    expect(desc).toMatch(/search index can lag HN/i);
  });

  it('distinguishes submissions[].parent from discussion root and points to hn_search_content for story context', () => {
    const output = z.toJSONSchema(getUser.output) as unknown as {
      properties: {
        submissions: { items: { properties: Record<string, { description?: string }> } };
      };
    };
    const parentDesc = output.properties.submissions.items.properties.parent?.description ?? '';

    expect(parentDesc).not.toContain('\n');
    expect(parentDesc).toContain('hn_get_thread');
    expect(parentDesc).toMatch(/immediate parent/i);
    expect(parentDesc).toMatch(/discussion root/i);
    expect(parentDesc).toContain('hn_search_content');
    expect(parentDesc).toContain('author');
    expect(parentDesc).toMatch(/tags\s+"comment"/);
    expect(parentDesc).toContain('storyId');
    expect(parentDesc).toContain('storyTitle');
    expect(parentDesc).toContain('storyUrl');
    expect(parentDesc).toMatch(/when available/i);
  });
});
