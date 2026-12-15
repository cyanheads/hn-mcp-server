/**
 * @fileoverview Inputs that size a read (`count`, `submissionCount`,
 * `maxComments`, `depth`) and the per-call cap each is held to. A value above
 * the cap is served at the cap: the notice says so, and a log line and a counter
 * record it. `HN_CLAMP_LIMITS=false` makes the cap the input's strict maximum
 * instead, so nothing above it reaches a handler.
 * @module mcp-server/tools/size-input
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { clampsLimits } from '@/config/server-config.js';

const clampedInputs = createCounter(
  'hn.input.clamped',
  'Size inputs above their per-call cap, served at the cap',
  '{inputs}',
);

/**
 * The schema of a size input: a whole number from `min`, with no upper bound
 * advertised or enforced while clamping, and `cap` as both when it is off.
 * `describe` words the description for each mode.
 *
 * `tool()` converts the schema to JSON Schema at import, before `setup()` has
 * parsed the configuration, so the mode is read on every parse and every
 * conversion rather than fixed here. `.int()` supplies the fractional-value
 * message and the safe-integer bound, and the metadata hides the
 * `Number.MAX_SAFE_INTEGER` maximum it would advertise.
 */
export function sizeInput(size: {
  cap: number;
  default: number;
  describe: (clamping: boolean) => string;
  min: number;
}) {
  const { cap } = size;
  return z
    .number()
    .int()
    .min(size.min)
    .check(({ issues, value }) => {
      if (value <= cap || clampsLimits()) return;
      issues.push({
        code: 'too_big',
        origin: 'number',
        maximum: cap,
        inclusive: true,
        input: value,
      });
    })
    .default(size.default)
    .meta({
      get description() {
        return size.describe(clampsLimits());
      },
      get maximum() {
        return clampsLimits() ? undefined : cap;
      },
    });
}

/** The size a call serves, and the notice sentence it owes when that is not the size asked for. */
export interface ServedSize {
  sentence?: string;
  served: number;
}

/**
 * Hold a requested size to its per-call cap. A value above it writes one log
 * line and adds one to the counter, whose attributes leave out the requested
 * value: the caller chooses it, so it would mint a series per value. Call it
 * only for an input the call uses; an ignored one is served no size to report.
 */
export function clampSize(
  ctx: Pick<Context, 'log'>,
  size: { cap: number; param: string; requested: number; tool: string },
): ServedSize {
  const { cap, param, requested, tool } = size;
  if (requested <= cap) return { served: requested };
  ctx.log.info('Served a size input at its per-call cap', { tool, param, requested, cap });
  clampedInputs.add(1, { [ATTR_MCP_TOOL_NAME]: tool, 'mcp.input.target': param });
  return { served: cap, sentence: servedAtCap(param, requested, cap) };
}

/** The notice sentence for a `param` above its per-call cap, served at the cap. */
export function servedAtCap(param: string, requested: number, cap: number): string {
  return `${param} ${requested} is above the per-call cap of ${cap}, so this call served ${param}: ${cap}.`;
}
