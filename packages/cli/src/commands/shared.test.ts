import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { inspectMacOSService } from '../macosService.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('takes an empty SALIDIUM_HOME for none, and not for the current folder', async () => {
  vi.stubEnv('SALIDIUM_HOME', '');
  vi.resetModules();
  const { salidiumHome } = await import('./shared.ts');
  expect(salidiumHome).toBe(join(homedir(), '.salidium'));
  const service = inspectMacOSService({
    environment: { SALIDIUM_HOME: '' },
    userHome: '/u',
    platform: 'linux',
  });
  expect(service.paths.root).toBe(join('/u', '.salidium', 'service'));
}, 30_000);

it('asks a daemon that is busy once more before a page is refused', async () => {
  const { presenceOf, presenceSoon } = await import('./shared.ts');
  const daemon = { port: 1, pid: process.pid, token: 'x', version: '0.9.0', startedAt: '' };
  const asked = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
  expect(await presenceOf(daemon)).toBe('unresponsive');

  asked.mockRejectedValueOnce(new TypeError('fetch failed'));
  asked.mockResolvedValueOnce(Response.json({ pid: process.pid }));
  expect(await presenceSoon(daemon)).toBe('reachable');

  asked.mockClear();
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => (now += 1_000));
  expect(await presenceSoon(daemon)).toBe('unresponsive');
  expect(asked.mock.calls.length).toBeGreaterThan(2);

  // One whose process is gone is not waited for.
  asked.mockClear();
  expect(await presenceSoon({ ...daemon, pid: 2 ** 30 })).toBe('absent');
  expect(asked).toHaveBeenCalledTimes(1);
}, 30_000);
