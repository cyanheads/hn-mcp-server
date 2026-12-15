/**
 * @fileoverview Tests for the size-input schema, its clamp, and the notice sentence, with clamping on and off.
 * @module mcp-server/tools/size-input.test
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { createMockLogger, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseStrictLimits } from '../helpers/strict-limits.js';

/** Every `add` on every counter the module under test creates. */
const { counted } = vi.hoisted(() => ({ counted: [] as unknown[] }));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>()),
  createCounter: (name: string) => ({
    add: (value: number, attributes: unknown) => counted.push({ name, value, attributes }),
  }),
}));

type Mode = 'before setup' | 'on' | 'off';

/** The module as each mode finds it: no config parsed yet, then one parsed with clamping on or off. */
async function load(mode: Mode) {
  if (mode === 'off') await parseStrictLimits();
  else vi.resetModules();
  if (mode === 'on') (await import('@/config/server-config.js')).getServerConfig();
  return import('@/mcp-server/tools/size-input.js');
}

/** A size input of 1 or more, 3 by default, capped at 5. */
async function sizeSchema(mode: Mode) {
  const { sizeInput } = await load(mode);
  return sizeInput({
    cap: 5,
    min: 1,
    default: 3,
    describe: (clamping) => `At most 5.${clamping ? ' A larger value is served at 5.' : ''}`,
  });
}

beforeEach(() => {
  counted.length = 0;
});

const TOO_SMALL = 'Too small: expected number to be >=1';
const NOT_INT = 'Invalid input: expected int, received number';
const UNSAFE = 'Too big: expected int to be <=9007199254740991';
const OVER_CAP = 'Too big: expected number to be <=5';

describe('sizeInput', () => {
  it.each<[Mode, object]>([
    ['before setup', { description: 'At most 5. A larger value is served at 5.' }],
    ['on', { description: 'At most 5. A larger value is served at 5.' }],
    ['off', { description: 'At most 5.', maximum: 5 }],
  ])('advertises its bounds and description with clamping %s', async (mode, expected) => {
    expect(z.toJSONSchema(z.object({ size: await sizeSchema(mode) }), { io: 'input' })).toEqual({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { size: { type: 'integer', minimum: 1, default: 3, ...expected } },
    });
  });

  it.each<[number, string[], string[]]>([
    [1, [], []],
    [4, [], []],
    [5, [], []],
    [6, [], [OVER_CAP]],
    [1001, [], [OVER_CAP]],
    [Number.MAX_SAFE_INTEGER, [], [OVER_CAP]],
    [2 ** 53, [UNSAFE], [UNSAFE, OVER_CAP]],
    [1e20, [UNSAFE], [UNSAFE, OVER_CAP]],
    [0, [TOO_SMALL], [TOO_SMALL]],
    [-1, [TOO_SMALL], [TOO_SMALL]],
    [1.5, [NOT_INT], [NOT_INT]],
    [5.5, [NOT_INT], [NOT_INT]],
  ])('answers %s with %j while clamping and %j when off', async (value, clamping, strict) => {
    const messages = async (mode: Mode) =>
      (await sizeSchema(mode)).safeParse(value).error?.issues.map((i) => i.message) ?? [];

    expect(await messages('before setup')).toEqual(clamping);
    expect(await messages('on')).toEqual(clamping);
    expect(await messages('off')).toEqual(strict);
  });

  it('rejects above the cap as a plain .max() does when clamping is off', async () => {
    const strict = await sizeSchema('off');
    const plain = z.number().int().min(1).max(5).default(3);

    for (const value of [1, 5, 5.5, 6, Number.MAX_SAFE_INTEGER, 2 ** 53, 1e20, 0, -1e20, 'six']) {
      expect(strict.safeParse(value).error?.issues).toEqual(plain.safeParse(value).error?.issues);
    }
  });

  it('defaults an omitted value', async () => {
    expect((await sizeSchema('on')).parse(undefined)).toBe(3);
    expect((await sizeSchema('off')).parse(undefined)).toBe(3);
  });

  it('accepts 0 where the floor is 0', async () => {
    const { sizeInput } = await load('on');
    const depth = sizeInput({ cap: 10, min: 0, default: 3, describe: () => 'Levels.' });

    expect(depth.parse(0)).toBe(0);
    expect(depth.safeParse(-1).error?.issues[0]?.message).toBe(
      'Too small: expected number to be >=0',
    );
  });

  it('keeps the whole-number hint for a fractional value', async () => {
    const sized = tool('hn_sized', {
      description: 'A tool with one size input.',
      input: z.object({ size: await sizeSchema('on') }),
      output: z.object({ size: z.number().describe('The size received.') }),
      handler: ({ size }) => ({ size }),
      format: ({ size }) => [{ type: 'text', text: String(size) }],
    });

    expect((await runToolContract(sized, { size: 1.5 })).structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_arguments',
          recovery: { hint: 'Send size as an integer, not a fractional number.' },
        },
      },
    });
  });

  it('advertises the switch parsed after it was defined, and parses no config of its own', async () => {
    vi.stubEnv('HN_CLAMP_LIMITS', 'maybe');
    const schema = await sizeSchema('before setup');
    const { getServerConfig } = await import('@/config/server-config.js');
    const advertised = () => z.toJSONSchema(schema) as { maximum?: number };

    /** An invalid value would throw out of any read that parsed it. */
    expect(advertised()).not.toHaveProperty('maximum');
    expect(schema.parse(6)).toBe(6);

    vi.stubEnv('HN_CLAMP_LIMITS', 'false');
    expect(advertised()).not.toHaveProperty('maximum');
    getServerConfig();
    expect(advertised().maximum).toBe(5);
    expect(schema.safeParse(6).success).toBe(false);
    vi.unstubAllEnvs();
  });
});

describe('clampSize', () => {
  async function clamp(requested: number) {
    const { clampSize } = await load('on');
    const log = createMockLogger();
    const size = clampSize({ log }, { tool: 'hn_sized', param: 'size', requested, cap: 5 });
    return { size, logged: log.calls, counted: [...counted] };
  }

  it.each([0, 1, 4, 5])('serves %i as asked, with no sentence, log line, or count', async (n) => {
    expect(await clamp(n)).toEqual({ size: { served: n }, logged: [], counted: [] });
  });

  it.each([6, 1001, Number.MAX_SAFE_INTEGER])(
    'serves %i at the cap with one sentence, one log line, and one count',
    async (requested) => {
      expect(await clamp(requested)).toEqual({
        size: {
          served: 5,
          sentence: `size ${requested} is above the per-call cap of 5, so this call served size: 5.`,
        },
        logged: [
          {
            level: 'info',
            msg: 'Served a size input at its per-call cap',
            data: { tool: 'hn_sized', param: 'size', requested, cap: 5 },
          },
        ],
        /** The requested value is the caller's, so it stays off the metric. */
        counted: [
          {
            name: 'hn.input.clamped',
            value: 1,
            attributes: { 'mcp.tool.name': 'hn_sized', 'mcp.input.target': 'size' },
          },
        ],
      });
    },
  );
});
