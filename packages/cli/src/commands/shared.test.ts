import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { inspectMacOSService } from '../macosService.ts';

afterEach(() => {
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
  let silent = 1;
  const server = createServer((_request, response) => {
    if (silent > 0) silent -= 1;
    else response.end(JSON.stringify({ pid: process.pid }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const daemon = { port, pid: process.pid, token: 'x', version: '0.9.0', startedAt: '' };
  try {
    expect(await presenceOf(daemon)).toBe('unresponsive');
    silent = 1;
    expect(await presenceSoon(daemon)).toBe('reachable');
    silent = 9;
    expect(await presenceSoon(daemon, 1_500)).toBe('unresponsive');
    expect(silent).toBe(7);
    // One whose process is gone is not waited for.
    expect(await presenceSoon({ ...daemon, port: 1, pid: 2 ** 30 }, 60_000)).toBe('absent');
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 30_000);
