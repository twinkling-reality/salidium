import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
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

/** A daemon with this process number that answers after so many seconds, on a clock of its own. */
async function daemonAnswersAfter(seconds: number) {
  const waiting: Array<{ ms: number; end: AbortController }> = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const end = new AbortController();
    waiting.push({ ms, end });
    return end.signal;
  });
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const server = createServer((_request, response) => {
    const { ms, end } = waiting.at(-1) as (typeof waiting)[number];
    now += Math.min(ms, seconds * 1_000);
    if (ms < seconds * 1_000) end.abort(new DOMException('too late', 'TimeoutError'));
    else response.end(JSON.stringify({ pid: process.pid }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return {
    daemon: { port, pid: process.pid, token: 'x', version: '0.9.0', startedAt: '' },
    asked: waiting,
  };
}

it('waits for a busy daemon that answers after two seconds', async () => {
  const { presenceOf, presenceSoon } = await import('./shared.ts');
  const { daemon, asked } = await daemonAnswersAfter(2);
  expect(await presenceOf(daemon)).toBe('reachable');
  expect(await presenceSoon(daemon)).toBe('reachable');
  expect(asked).toHaveLength(2);
}, 30_000);

it('gives up a daemon that never answers', async () => {
  const { presenceSoon } = await import('./shared.ts');
  const { daemon, asked } = await daemonAnswersAfter(Number.POSITIVE_INFINITY);
  expect(await presenceSoon(daemon)).toBe('unresponsive');
  expect(asked.map(({ ms }) => ms)).toEqual([5_000]);
}, 30_000);

it('asks again when nobody listens yet, and not when the process is gone', async () => {
  const { presenceSoon } = await import('./shared.ts');
  const { daemon } = await daemonAnswersAfter(0);
  const fetched = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(new TypeError('fetch failed'));
  expect(await presenceSoon(daemon)).toBe('reachable');
  expect(fetched).toHaveBeenCalledTimes(2);

  fetched.mockClear();
  expect(await presenceSoon({ ...daemon, port: 1, pid: 2 ** 30 })).toBe('absent');
  expect(fetched).toHaveBeenCalledTimes(1);
}, 30_000);

it('mentions ollama in SALIDIUM_EXPLAINER validation and queries daemon explainer state in doctor', async () => {
  vi.stubEnv('SALIDIUM_EXPLAINER', 'bogus');
  vi.resetModules();
  const { essentialValidations } = await import('./shared.ts');
  const invalid = essentialValidations().find((v) => v.message.includes('SALIDIUM_EXPLAINER'));
  expect(invalid?.message).toContain('ollama');

  vi.stubEnv('SALIDIUM_EXPLAINER', 'auto');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'salidium-doctor-exp-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv('SALIDIUM_HOME', home);
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ explainerCadence: 'off' }));
  const server = createServer((req, res) => {
    if (req.url === '/api/info') res.end(JSON.stringify({ pid: process.pid }));
    else if (req.url === '/api/settings/explainer') {
      res.end(
        JSON.stringify({
          cadence: 'turn',
          backend: 'auto',
          model: null,
          envOff: false,
          backendLocked: false,
          modelLocked: false,
          activeBackend: null,
          activeModel: null,
          availableBackends: [],
          routes: {
            claudeCode: { backend: null, model: null },
            codex: { backend: null, model: null },
          },
        }),
      );
    } else res.writeHead(404).end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  writeFileSync(
    join(home, 'daemon.json'),
    JSON.stringify({ port, pid: process.pid, token: 't', version: '0.9.0', startedAt: '' }),
  );
  vi.resetModules();
  const { doctorCommand } = await import('./doctor.ts');
  let out = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  await doctorCommand({ json: false, quiet: false, bundle: false, dryRun: false });
  expect(out).toContain('explanations Each reply');
}, 30_000);
