/**
 * @fileoverview Runs a tool as it behaves under `HN_CLAMP_LIMITS=false`.
 * @module tests/helpers/strict-limits
 */

import { vi } from 'vitest';

/**
 * Start a fresh module graph and parse its server config with
 * `HN_CLAMP_LIMITS=false`, as `setup()` does at startup. A tool imported
 * dynamically after this resolves in that graph and reads that config; the
 * modules a test file imported statically keep their own.
 */
export async function parseStrictLimits(): Promise<void> {
  vi.resetModules();
  vi.stubEnv('HN_CLAMP_LIMITS', 'false');
  const { getServerConfig } = await import('@/config/server-config.js');
  getServerConfig();
  vi.unstubAllEnvs();
}
