/**
 * @fileoverview Tests for server configuration parsing and caching.
 * @module config/server-config.test
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

describe('getServerConfig', () => {
  const originalEnv = process.env;

  /** The first import transforms the module graph; pay it once, outside each test's timeout. */
  beforeAll(async () => {
    await import('@/config/server-config.js');
  }, 60_000);

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...originalEnv };
    delete process.env.HN_CONCURRENCY_LIMIT;
    delete process.env.HN_CLAMP_LIMITS;
    delete process.env.HN_EXCERPT_VIEW;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  async function loadConfig() {
    const { getServerConfig } = await import('@/config/server-config.js');
    return getServerConfig;
  }

  it('returns default concurrencyLimit of 10 when env var is unset', async () => {
    const getServerConfig = await loadConfig();
    const config = getServerConfig();
    expect(config.concurrencyLimit).toBe(10);
  });

  it('parses HN_CONCURRENCY_LIMIT from env var', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '25';
    const getServerConfig = await loadConfig();
    const config = getServerConfig();
    expect(config.concurrencyLimit).toBe(25);
  });

  it('caches config on repeated calls', async () => {
    const getServerConfig = await loadConfig();
    const first = getServerConfig();
    const second = getServerConfig();
    expect(first).toBe(second);
  });

  it('rejects concurrencyLimit below 1', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '0';
    const getServerConfig = await loadConfig();
    expect(() => getServerConfig()).toThrow();
  });

  it('rejects concurrencyLimit above 50', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '51';
    const getServerConfig = await loadConfig();
    expect(() => getServerConfig()).toThrow();
  });

  it('rejects a fractional concurrencyLimit', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '5.5';
    const getServerConfig = await loadConfig();
    expect(() => getServerConfig()).toThrow();
  });

  it('rejects non-numeric strings', async () => {
    process.env.HN_CONCURRENCY_LIMIT = 'not-a-number';
    const getServerConfig = await loadConfig();
    expect(() => getServerConfig()).toThrow();
  });

  it('treats an empty HN_CONCURRENCY_LIMIT as unset', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '';
    const getServerConfig = await loadConfig();
    expect(getServerConfig().concurrencyLimit).toBe(10);
  });

  it('treats an unsubstituted host placeholder as unset', async () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal placeholder a host forwards is the input under test
    process.env.HN_CONCURRENCY_LIMIT = '${user_config.HN_CONCURRENCY_LIMIT}';
    const getServerConfig = await loadConfig();
    expect(getServerConfig().concurrencyLimit).toBe(10);
  });

  it('names the env var in a validation failure', async () => {
    process.env.HN_CONCURRENCY_LIMIT = '51';
    const getServerConfig = await loadConfig();
    expect(() => getServerConfig()).toThrow(/HN_CONCURRENCY_LIMIT/);
  });

  it.each([
    ['unset', undefined, true],
    ['empty', '', true],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal placeholder a host forwards is the input under test
    ['an unsubstituted host placeholder', '${user_config.HN_CLAMP_LIMITS}', true],
    ['true', 'true', true],
    ['1', '1', true],
    ['false', 'false', false],
    ['FALSE', 'FALSE', false],
    ['0', '0', false],
    ['off', 'off', false],
  ])('reads HN_CLAMP_LIMITS %s', async (_label, value, clampLimits) => {
    if (value !== undefined) process.env.HN_CLAMP_LIMITS = value;
    const getServerConfig = await loadConfig();
    expect(getServerConfig().clampLimits).toBe(clampLimits);
  });

  it('names HN_CLAMP_LIMITS when its value is not a boolean', async () => {
    process.env.HN_CLAMP_LIMITS = 'maybe';
    const getServerConfig = await loadConfig();
    expect(() => getServerConfig()).toThrow(/HN_CLAMP_LIMITS/);
  });

  it('reports clamping on until the config is parsed, then as parsed, without parsing it itself', async () => {
    process.env.HN_CLAMP_LIMITS = 'maybe';
    const { clampsLimits, getServerConfig } = await import('@/config/server-config.js');
    expect(clampsLimits()).toBe(true);

    process.env.HN_CLAMP_LIMITS = 'false';
    expect(clampsLimits()).toBe(true);
    getServerConfig();
    expect(clampsLimits()).toBe(false);
  });

  it.each([
    ['unset', undefined, true],
    ['empty', '', true],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the literal placeholder a host forwards is the input under test
    ['an unsubstituted host placeholder', '${user_config.HN_EXCERPT_VIEW}', true],
    ['true', 'true', true],
    ['1', '1', true],
    ['yes', 'yes', true],
    ['false', 'false', false],
    ['FALSE', 'FALSE', false],
    ['0', '0', false],
    ['off', 'off', false],
    ['no', 'no', false],
  ])('reads HN_EXCERPT_VIEW %s', async (_label, value, excerptView) => {
    if (value !== undefined) process.env.HN_EXCERPT_VIEW = value;
    const getServerConfig = await loadConfig();
    expect(getServerConfig().excerptView).toBe(excerptView);
  });

  it('names HN_EXCERPT_VIEW when its value is not a boolean', async () => {
    process.env.HN_EXCERPT_VIEW = 'maybe';
    const getServerConfig = await loadConfig();
    expect(() => getServerConfig()).toThrow(/HN_EXCERPT_VIEW/);
  });

  it('reports excerpt view enabled until the config is parsed, then as parsed, without parsing it itself', async () => {
    process.env.HN_EXCERPT_VIEW = 'maybe';
    const { excerptViewEnabled, getServerConfig } = await import('@/config/server-config.js');
    expect(excerptViewEnabled()).toBe(true);

    process.env.HN_EXCERPT_VIEW = 'false';
    expect(excerptViewEnabled()).toBe(true);
    getServerConfig();
    expect(excerptViewEnabled()).toBe(false);
  });

  it.each([
    ['default true', undefined, true],
    ['false', 'false', false],
  ])(
    'logs excerptView at info during initHnService (%s) via framework logger',
    async (_label, raw, expected) => {
      if (raw !== undefined) process.env.HN_EXCERPT_VIEW = raw;
      const { logger } = await import('@cyanheads/mcp-ts-core/utils');
      const infoSpy = vi.spyOn(logger, 'info');
      const logSpy = vi.spyOn(console, 'log');
      const errSpy = vi.spyOn(console, 'error');
      try {
        const { initHnService } = await import('@/services/hn/hn-service.js');
        initHnService();

        expect(infoSpy).toHaveBeenCalledWith(
          'HN service initialized',
          expect.objectContaining({
            operation: 'initHnService',
            extra: expect.objectContaining({ excerptView: expected }),
          }),
        );
        expect(logSpy).not.toHaveBeenCalled();
        expect(errSpy).not.toHaveBeenCalled();
      } finally {
        infoSpy.mockRestore();
        logSpy.mockRestore();
        errSpy.mockRestore();
      }
    },
  );
});
