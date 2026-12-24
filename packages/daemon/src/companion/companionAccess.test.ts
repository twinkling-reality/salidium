import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, type Socket } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EMPTY_PERSONALIZATION } from '../config/personalization.ts';
import { createConsumerCredential } from '../consumer/credentials.ts';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { MAX_DEVICE_STREAMS } from '../server/httpServer.ts';
import {
  type CompanionConfig,
  disableCompanionMode,
  enableCompanionMode,
  saveCompanionConfig,
} from './config.ts';
import {
  issueCompanionCredential,
  listCompanionCredentials,
  revokeCompanionCredential,
} from './credentials.ts';

/*
 * What a paired device, a device that lost its pairing, and a stranger on the network can reach.
 * Every socket here is real, and every one is on a loopback address: a test must not open this
 * machine to a network. A device on the network differs only in which listener it can reach, so
 * reaching the companion listener stands for being one.
 */

const PROMPT_BEFORE = 'prompt-written-while-paired';
const PROMPT_AFTER = 'prompt-written-after-the-device-was-cut-off';

const roots: string[] = [];
const daemons: DaemonHandle[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeHome(): string {
  const root = mkdtempSync(join(tmpdir(), 'salidium-companion-access-'));
  roots.push(root);
  return join(root, 'home');
}

async function start(home: string): Promise<DaemonHandle> {
  const daemon = await startDaemon({
    home,
    port: 0,
    userHome: join(home, '..', 'user'),
    historyDays: 0,
    gitEnrichment: false,
    providers: ['claude-code'],
    logLevel: 'silent',
  });
  daemons.push(daemon);
  return daemon;
}

function companionPort(daemon: DaemonHandle): number {
  const status = daemon.companionStatus();
  if (status.state !== 'listening') throw new Error(`companion is ${status.state}`);
  return status.port;
}

async function startPaired(config: Partial<CompanionConfig> = {}) {
  const home = makeHome();
  enableCompanionMode(home, { bindHost: '127.0.0.1', ...config });
  const device = issueCompanionCredential(home, 'Tablet');
  const daemon = await start(home);
  return { home, device, daemon, port: companionPort(daemon) };
}

function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

/** `fetch` will not send a Host of its own choosing, and a stranger's client will. */
function get(
  port: number,
  path: string,
  headers: Record<string, string>,
  method = 'GET',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
      );
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}

async function prompt(daemon: DaemonHandle, text: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${daemon.port}/hooks/claude-code`, {
    method: 'POST',
    headers: { ...bearer(daemon.token), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      session_id: 'companion-access',
      cwd: tmpdir(),
      prompt: text,
    }),
  });
  expect(response.status).toBe(204);
}

/** Collects a stream until it ends, and says whether it did. */
async function openStream(port: number, path: string, token: string) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: bearer(token) });
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  if (!reader) throw new Error('no stream body');
  const decoder = new TextDecoder();
  const seen = { text: '', ended: false };
  const finished = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        seen.text += decoder.decode(value, { stream: true });
      }
    } catch {
      // A connection cut by the daemon reads as an error, and is an end all the same.
    }
    seen.ended = true;
  })();
  return { seen, finished, cancel: () => reader.cancel().catch(() => {}) };
}

async function until(what: string, condition: () => boolean, limitMs = 5_000): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const SESSION_STREAM = '/api/sessions/claude-code%3Acompanion-access/stream?after=-1';

describe('a device that was cut off', () => {
  it.each([
    ['revoked', (home: string, id: string) => void revokeCompanionCredential(home, id)],
    ['disabled with the whole mode', (home: string) => void disableCompanionMode(home)],
  ])('gets nothing more on its open streams once it is %s, and they end', async (_, cutOff) => {
    const { home, device, daemon, port } = await startPaired();
    await prompt(daemon, PROMPT_BEFORE);
    const session = await openStream(port, SESSION_STREAM, device.token);
    const summaries = await openStream(port, '/api/stream', device.token);
    await until('the first prompt', () => session.seen.text.includes(PROMPT_BEFORE));

    cutOff(home, device.id);
    await prompt(daemon, PROMPT_AFTER);

    await until('both streams to end', () => session.seen.ended && summaries.seen.ended);
    expect(session.seen.text).not.toContain(PROMPT_AFTER);
    expect(summaries.seen.text).not.toContain(PROMPT_AFTER);
  });

  it('is cut off even when nothing is happening, and leaves other devices connected', async () => {
    const { home, device, daemon, port } = await startPaired();
    const other = issueCompanionCredential(home, 'Other tablet');
    await prompt(daemon, PROMPT_BEFORE);
    const lost = await openStream(port, SESSION_STREAM, device.token);
    const kept = await openStream(port, SESSION_STREAM, other.token);

    revokeCompanionCredential(home, device.id);
    await until('the idle stream to end', () => lost.seen.ended);

    await prompt(daemon, PROMPT_AFTER);
    await until('the other device', () => kept.seen.text.includes(PROMPT_AFTER));
    expect(kept.seen.ended).toBe(false);
    await kept.cancel();
  });

  it('cannot connect again after the mode is disabled, with no restart', async () => {
    const { home, device, daemon, port } = await startPaired();
    disableCompanionMode(home);
    await until('the listener to close', () => daemon.companionStatus().state === 'off');
    await expect(get(port, '/api/sessions', bearer(device.token))).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe('the companion listener', () => {
  it('refuses the owner token on every kind of route', async () => {
    const { daemon, port } = await startPaired();
    for (const [method, path] of [
      ['GET', '/api/info'],
      ['GET', '/api/sessions'],
      ['GET', '/api/stream'],
      ['GET', '/api/explorer/repos'],
      ['GET', '/api/companion'],
      ['POST', '/api/companion'],
      ['PUT', '/api/collection'],
      ['POST', '/hooks/claude-code'],
      ['DELETE', '/api/sessions/claude-code%3Acompanion-access'],
    ] as const) {
      const { status } = await get(port, path, bearer(daemon.token), method);
      expect(status, `${method} ${path}`).toBe(401);
    }
  });

  it('does not give the note a person wrote for their own explanations to a device', async () => {
    const { device, daemon, port } = await startPaired();
    const path = '/api/settings/personalization';
    const saved = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      method: 'PUT',
      headers: { ...bearer(daemon.token), 'If-Match': 'none', 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, profile: { guidance: 'I am new to payments.' } }),
    });
    expect(saved.status).toBe(200);

    const seen = await get(port, path, bearer(device.token));
    expect(seen.status).toBe(200);
    expect(JSON.parse(seen.body)).toEqual(EMPTY_PERSONALIZATION);
  });

  it('does not carry the consumer contract or the project map, which are for this machine', async () => {
    const { home, port } = await startPaired();
    const consumer = createConsumerCredential(home, 'a local tool');
    for (const path of ['/consumer/v1/sessions', '/project-map/v0/repositories'])
      expect((await get(port, path, bearer(consumer.token))).status, path).not.toBe(200);
  });

  it('ends the oldest streams of a device that opens more and more, and no other', async () => {
    const { home, device, daemon, port } = await startPaired();
    const other = issueCompanionCredential(home, 'Other tablet');
    const kept = await openStream(port, '/api/stream', other.token);
    const streams: Awaited<ReturnType<typeof openStream>>[] = [];
    for (let i = 0; i < MAX_DEVICE_STREAMS + 3; i++)
      streams.push(await openStream(port, '/api/stream', device.token));
    await until('the oldest three to end', () =>
      streams.slice(0, 3).every(({ seen }) => seen.ended),
    );
    await prompt(daemon, PROMPT_BEFORE);
    const open = [kept, ...streams.slice(3)];
    await until('the news on all others', () =>
      open.every(({ seen }) => seen.text.includes('companion-access')),
    );
    expect(open.some(({ seen }) => seen.ended)).toBe(false);
    for (const stream of open) await stream.cancel();
  });

  it('keeps a paired device to reading', async () => {
    const { device, port } = await startPaired();
    expect((await get(port, '/api/sessions', bearer(device.token))).status).toBe(200);
    for (const [method, path] of [
      ['DELETE', '/api/sessions/claude-code%3Acompanion-access'],
      ['PUT', '/api/collection'],
      ['POST', '/hooks/claude-code'],
      ['GET', '/api/explorer/repos'],
      ['GET', '/api/companion'],
      ['POST', '/api/companion'],
      ['GET', '/consumer/v1/sessions'],
    ] as const) {
      const { status } = await get(port, path, bearer(device.token), method);
      expect(status, `${method} ${path}`).toBe(403);
    }
  });

  it('opens while Salidium runs, with no restart', async () => {
    const home = makeHome();
    const daemon = await start(home);
    expect(daemon.companionStatus().state).toBe('off');
    const device = issueCompanionCredential(home, 'Tablet');
    enableCompanionMode(home, { bindHost: '127.0.0.1' });
    await until('the listener', () => daemon.companionStatus().state === 'listening');
    const answer = await get(companionPort(daemon), '/api/sessions', bearer(device.token));
    expect(answer.status).toBe(200);
  });

  it('does not keep Salidium from stopping while a stranger holds a silent connection', async () => {
    const { daemon, port } = await startPaired();
    const socket = connect(port, '127.0.0.1');
    sockets.push(socket);
    socket.on('error', () => {});
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const started = Date.now();
    await daemon.stop();
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('the listener for this machine', () => {
  const hasIpv6Loopback = Object.values(networkInterfaces()).some((entries) =>
    entries?.some((entry) => entry.address === '::1'),
  );

  it.runIf(hasIpv6Loopback)('stays on 127.0.0.1 whatever address the companion uses', async () => {
    const home = makeHome();
    enableCompanionMode(home, { bindHost: '::1' });
    const daemon = await start(home);
    expect(daemon.companionStatus()).toMatchObject({ state: 'listening', host: '::1' });
    expect((await get(daemon.port, '/api/info', bearer(daemon.token))).status).toBe(200);
  });

  it.each([
    // Reserved for documentation, so no machine has it.
    ['an address this machine does not have', { bindHost: '203.0.113.7' }],
    [
      'a certificate that is not there',
      {
        bindHost: '127.0.0.1',
        tls: { certPath: '/nonexistent/cert.pem', keyPath: '/nonexistent/key.pem' },
      },
    ],
  ])('starts with %s, and the companion stays closed', async (_, config) => {
    const home = makeHome();
    enableCompanionMode(home, config);
    const daemon = await start(home);
    expect(daemon.companionStatus()).toMatchObject({ state: 'failed', host: config.bindHost });
    expect((await get(daemon.port, '/api/info', bearer(daemon.token))).status).toBe(200);
  });

  it('answers only to a loopback Host, also while companion mode is on', async () => {
    const { daemon } = await startPaired({ allowedHosts: ['mac.example.com'] });
    for (const host of [
      `192.168.1.25:${daemon.port}`,
      `mac.local:${daemon.port}`,
      `mac.tailnet.ts.net:${daemon.port}`,
      'mac.example.com',
      '127.0.0.1',
    ]) {
      const { status } = await get(daemon.port, '/api/info', {
        ...bearer(daemon.token),
        Host: host,
      });
      expect(status, host).toBe(421);
    }
  });

  it('opens nothing for a device credential', async () => {
    const { device, daemon } = await startPaired();
    for (const path of ['/api/info', '/api/sessions', '/api/stream', '/project-map/v0/status'])
      expect((await get(daemon.port, path, bearer(device.token))).status, path).toBe(403);
  });
});

describe('the credential file', () => {
  it('keeps every revocation while another process is pairing', async () => {
    const home = makeHome();
    const ids = Array.from({ length: 12 }, (_, n) => issueCompanionCredential(home, `d${n}`).id);
    const go = join(home, 'go');
    const moduleUrl = pathToFileURL(join(import.meta.dirname, 'credentials.ts')).href;
    const run = (work: string) =>
      spawn(
        process.execPath,
        [
          '--conditions=development',
          '--input-type=module',
          '-e',
          `import { issueCompanionCredential, revokeCompanionCredential } from ${JSON.stringify(moduleUrl)};
           import { existsSync } from 'node:fs';
           const [home, go, ...ids] = process.argv.slice(1);
           while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
           ${work}`,
          home,
          go,
          ...ids,
        ],
        { stdio: ['ignore', 'ignore', 'inherit'] },
      );
    const children = [
      run(`for (const id of ids) if (!revokeCompanionCredential(home, id)) process.exit(3);`),
      run(`for (let n = 0; n < 12; n++) issueCompanionCredential(home, 'new ' + n);`),
    ];
    const exits = children.map(
      (child) => new Promise<number | null>((resolve) => child.once('exit', resolve)),
    );
    writeFileSync(go, '');
    expect(await Promise.all(exits)).toEqual([0, 0]);
    expect(existsSync(join(home, 'companion-credentials.json'))).toBe(true);

    const after = listCompanionCredentials(home);
    expect(after.filter((c) => ids.includes(c.id) && !c.revokedAt)).toEqual([]);
    expect(after.filter((c) => c.name.startsWith('new '))).toHaveLength(12);
  });
});

describe('the stored address', () => {
  it('changes only when someone names another one', () => {
    const home = makeHome();
    expect(enableCompanionMode(home).bindHost ?? '127.0.0.1').toBe('127.0.0.1');
    expect(enableCompanionMode(home, { bindHost: '127.0.0.1' }).bindHost).toBe('127.0.0.1');
    expect(enableCompanionMode(home, { allowedHosts: ['mac.example.com'] }).bindHost).toBe(
      '127.0.0.1',
    );
    expect(enableCompanionMode(home, { bindHost: '192.168.1.50' }).bindHost).toBe('192.168.1.50');
    expect(disableCompanionMode(home).bindHost).toBe('192.168.1.50');
    expect(enableCompanionMode(home).bindHost).toBe('192.168.1.50');
    const saved = saveCompanionConfig(home, {
      enabled: true,
      allowedHosts: [],
      updatedAt: new Date(0).toISOString(),
    } as CompanionConfig);
    expect(saved.bindHost ?? '127.0.0.1').toBe('127.0.0.1');
  });
});
