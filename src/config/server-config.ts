/**
 * @fileoverview Server-specific configuration parsed from environment variables.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  concurrencyLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe('Max concurrent HTTP requests for batch item fetches.'),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe('Serve a size input above its per-call cap at the cap; false rejects it.'),
  excerptView: z
    .stringbool()
    .default(true)
    .describe(
      'Advertise and accept view "excerpt" on hn_search_content; false advertises and accepts only "full" and "compact".',
    ),
});

let _config: z.infer<typeof ServerConfigSchema> | undefined;

export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    concurrencyLimit: 'HN_CONCURRENCY_LIMIT',
    clampLimits: 'HN_CLAMP_LIMITS',
    excerptView: 'HN_EXCERPT_VIEW',
  });
  return _config;
}

/**
 * Whether a size input above its per-call cap is served at the cap. Tool
 * schemas read this at import, where parsing would fail outside the startup
 * banner, so it reports only a config `setup()` has parsed, and the default
 * until then.
 */
export function clampsLimits(): boolean {
  return _config?.clampLimits ?? true;
}

/**
 * Whether `hn_search_content` advertises and accepts `view: "excerpt"`. Tool
 * schemas read this at import, where parsing would fail outside the startup
 * banner, so it reports only a config `setup()` has parsed, and the default
 * until then.
 */
export function excerptViewEnabled(): boolean {
  return _config?.excerptView ?? true;
}
