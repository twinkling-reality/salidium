import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SyntheticOpenCodeStore, stepData, userData } from '@salidium/adapter-opencode/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';

/*
 * A provider's database gives a session no file of its own whose date could be looked at. Until the
 * database is read, a limit in days cannot tell whether the agent went on with one of its sessions.
 */

const DAY = 24 * 60 * 60_000;
const daysAgo = (days: number) => Date.now() - days * DAY;

let tmp: string;
let agent: SyntheticOpenCodeStore;
let session: string;
let daemon: DaemonHandle | undefined;

function work(prompt: string, at: number): void {
  agent.message(session, 'user', userData(prompt, at));
  agent.message(session, 'assistant', stepData(at + 10, [], { finish: 'stop' }));
}
async function start(overrides: Parameters<typeof startDaemon>[0] = {}): Promise<void> {
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['salidium/opencode'],
    gitEnrichment: false,
    historyDays: 7,
    logLevel: 'silent',
    alertSink: { publish: () => {} },
    retentionSweepIntervalMs: 20,
    ...overrides,
  });
}
async function stop(): Promise<void> {
  await daemon?.stop();
  daemon = undefined;
}
async function api(path: string, body?: unknown, method = body ? 'POST' : 'GET') {
  const response = await fetch(`http://127.0.0.1:${daemon?.port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${daemon?.token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { sessions: number };
}
const prompts = async () => {
  const id = encodeURIComponent(`salidium/opencode:${session}`);
  const response = await fetch(
    `http://127.0.0.1:${daemon?.port}/api/sessions/${id}/events?after=-1&limit=1000`,
    { headers: { Authorization: `Bearer ${daemon?.token}` } },
  );
  const events = (await response.json()) as Array<{ kind: string; prompt?: string }>;
  return Array.isArray(events)
    ? events.filter((event) => event.kind === 'turn.started').map((event) => event.prompt)
    : [];
};
const sweeps = () => new Promise((done) => setTimeout(done, 200));

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-retention-unread-')));
  vi.stubEnv('XDG_DATA_HOME', join(tmp, 'xdg'));
  vi.stubEnv('SALIDIUM_EXPLAINER', 'off');
  const path = join(tmp, 'xdg', 'opencode', 'opencode.db');
  mkdirSync(dirname(path), { recursive: true });
  mkdirSync(join(tmp, 'home'), { recursive: true });
  agent = new SyntheticOpenCodeStore(path);
  session = agent.session({ directory: join(tmp, 'home'), timeCreated: daysAgo(120) });
  work('first', daysAgo(120));
  // Read once, by a Salidium that looks back far enough, and dated by that work.
  await start({ historyDays: 1000, retentionSweepIntervalMs: 60_000 });
  await vi.waitFor(async () => expect(await prompts()).toEqual(['first']), { timeout: 5_000 });
  await api('/api/operations/config', { retention: { days: 90 } }, 'PUT');
  await stop();
});
afterEach(async () => {
  await stop();
  agent.close();
  vi.unstubAllEnvs();
  rmSync(tmp, { recursive: true, force: true });
});

describe('a limit in days and a session in a database that was not read since', () => {
  it('leaves the session while collection is paused, and shows all of it afterwards', async () => {
    await start({ providers: [], retentionSweepIntervalMs: 60_000 });
    await api('/api/collection', { action: 'pause' }, 'PUT');
    await stop();
    work('later', daysAgo(1));
    await start();
    await sweeps();
    const scope = { kind: 'retention', days: 90 };
    expect((await api('/api/operations/storage/preview', { scope })).sessions).toBe(0);
    await api('/api/operations/storage/delete', { scope, expectedSessions: 0 });
    expect(await prompts()).toEqual(['first']);
    await api('/api/collection', { action: 'resume' }, 'PUT');
    await vi.waitFor(async () => expect(await prompts()).toEqual(['first', 'later']), {
      timeout: 5_000,
    });
  }, 20_000);

  it('leaves the session while the agent is switched off in Salidium', async () => {
    work('later', daysAgo(1));
    await start({ providers: [] });
    await sweeps();
    expect(await prompts()).toEqual(['first']);
  });

  it.each([
    ['another session of a database that is read was used since', true],
    ['the database was not written since', false],
  ])('removes the session when %s', async (_, read) => {
    if (read) {
      const other = agent.session({ directory: join(tmp, 'home'), timeCreated: daysAgo(1) });
      agent.message(other, 'user', userData('other', daysAgo(1)));
    } else
      for (const end of ['', '-wal']) {
        const old = new Date(daysAgo(100));
        utimesSync(`${agent.path}${end}`, old, old);
      }
    await start(read ? {} : { providers: [] });
    // Not by its events: reading those loads the session, and a loaded one stays.
    await vi.waitFor(
      async () =>
        expect(JSON.stringify(await api('/api/sessions'))).not.toContain(
          `salidium/opencode:${session}`,
        ),
      { timeout: 5_000 },
    );
    expect(await prompts()).toEqual([]);
  });
});
