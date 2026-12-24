import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { explainerFolder } from '../enrich/explainerFolder.ts';
import {
  DEFAULT_HISTORY_DAYS,
  resolveDaemonConfig,
  validateSalidiumHistoryDays,
} from './daemonConfig.ts';

afterEach(() => vi.unstubAllEnvs());

it('takes an empty SALIDIUM_HOME for none, and not for the current folder', () => {
  vi.stubEnv('SALIDIUM_HOME', '');
  expect(resolveDaemonConfig({ userHome: '/u' }).home).toBe(join('/u', '.salidium'));
  expect(explainerFolder()).toBe(join(homedir(), '.salidium', 'explainer'));
  vi.stubEnv('SALIDIUM_HOME', '/data');
  expect(resolveDaemonConfig({ userHome: '/u' }).home).toBe('/data');
});

describe('transcript history window', () => {
  it.each([undefined, '0', '1', '7', '0007', String(Number.MAX_SAFE_INTEGER)])(
    'accepts a nonnegative whole number (%s)',
    (raw) => {
      expect(validateSalidiumHistoryDays(raw)).toBe(
        raw === undefined ? DEFAULT_HISTORY_DAYS : Number(raw),
      );
    },
  );

  it.each(['', '-1', '1.5', 'NaN', 'Infinity', '1e3', ' 7 ', String(2 ** 53)])(
    'rejects an ambiguous or unsafe value (%s)',
    (raw) => {
      expect(() => validateSalidiumHistoryDays(raw)).toThrow(/nonnegative whole number/);
    },
  );

  it('validates both environment values and programmatic overrides before startup', () => {
    vi.stubEnv('SALIDIUM_HISTORY_DAYS', 'not-a-number');
    expect(() => resolveDaemonConfig()).toThrow(/SALIDIUM_HISTORY_DAYS/);
    expect(() => resolveDaemonConfig({ historyDays: Number.NaN })).toThrow(
      /historyDays must be a nonnegative whole number/,
    );
    expect(resolveDaemonConfig({ historyDays: 0 }).historyDays).toBe(0);
  });
});
