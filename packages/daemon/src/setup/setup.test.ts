import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventBuilder } from '@salidium/core/testing';
import {
  type SetupChoices,
  SetupChoicesSchema,
  type SetupPace,
  SetupPaceSchema,
  SetupSchema,
} from '@salidium/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { type DaemonHandle, type StartDaemonOptions, startDaemon } from '../daemon.ts';
import { storeFileSizes } from '../operations/files.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { finishSetup, setupComesUp } from './firstStart.ts';
import { bytesPerDay } from './pace.ts';

let folder: string;
let running: DaemonHandle | undefined;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'salidium-setup-'));
});
afterEach(async () => {
  await running?.stop();
  running = undefined;
  rmSync(folder, { recursive: true, force: true });
});

const home = () => join(folder, 'salidium');

/** Ends the daemon that runs and starts one on the same folder, as after a restart. */
async function start(options: StartDaemonOptions = { setup: {} }): Promise<void> {
  await running?.stop();
  running = await startDaemon({
    home: home(),
    userHome: join(folder, 'user'),
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    logLevel: 'silent',
    ...options,
  });
}

function ask(path: string, method = 'GET', body?: unknown): Promise<Response> {
  if (!running) throw new Error('no daemon');
  return fetch(`http://127.0.0.1:${running.port}${path}`, {
    method,
    headers: { Authorization: `Bearer ${running.token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const read = async (path: string) => (await ask(path)).json();
const isPending = async () => SetupSchema.parse(await read('/api/setup')).pending;
const choices = async (): Promise<SetupChoices> =>
  SetupChoicesSchema.parse(await read('/api/setup/choices'));
const pace = async (): Promise<SetupPace> => SetupPaceSchema.parse(await read('/api/setup/pace'));

it('waits in a new folder until somebody is through with it, also after a restart', async () => {
  // The terminal asks before the daemon ran here once.
  expect(setupComesUp(home())).toBe(true);
  await start();
  expect(setupComesUp(home())).toBe(true);
  expect(await isPending()).toBe(true);
  await start();
  expect(await isPending()).toBe(true);
  const done = await ask('/api/setup', 'PUT', { pending: false });
  expect(SetupSchema.parse(await done.json()).pending).toBe(false);
  await start();
  expect(await isPending()).toBe(false);
  expect(setupComesUp(home())).toBe(false);
});

it.each(['salidium.db', 'operations-config.json', 'settings.json'])(
  'never comes up by itself in a folder that has %s from before',
  async (file) => {
    if (file === 'salidium.db') {
      await start({});
    } else {
      mkdirSync(home(), { recursive: true });
      writeFileSync(join(home(), file), '{}');
    }
    expect(setupComesUp(home())).toBe(false);
    await start();
    expect(await isPending()).toBe(false);
  },
);

it('is not offered by a program that embeds the daemon and has no setup', async () => {
  await start({});
  expect(await isPending()).toBe(false);
  expect((await choices()).login).toEqual({ state: 'unavailable', lacks: null });
  expect((await ask('/api/setup/login', 'PUT', { on: true })).status).toBe(400);
});

it('stays away once its questions were answered in the terminal', async () => {
  finishSetup(home());
  await start();
  expect(await isPending()).toBe(false);
});

it('turns the start at login on and off, and says why it could not', async () => {
  let on = false;
  let problem: string | undefined;
  await start({
    setup: {
      login: {
        state: () => ({ state: on ? 'on' : 'off', lacks: null }),
        set: async (to) => {
          if (problem) throw new Error(problem);
          on = to;
        },
      },
    },
  });
  expect((await choices()).login.state).toBe('off');
  const turned = await ask('/api/setup/login', 'PUT', { on: true });
  expect(await turned.json()).toEqual({ state: 'on', lacks: null });
  expect((await choices()).login.state).toBe('on');
  problem = 'no room left';
  const refused = await ask('/api/setup/login', 'PUT', { on: false });
  expect([refused.status, await refused.json()]).toEqual([400, { error: 'no room left' }]);
});

it('takes nothing else', async () => {
  await start();
  for (const [path, body] of [
    ['/api/setup', { pending: true }],
    ['/api/setup', undefined],
    ['/api/setup/login', { on: 'yes' }],
    ['/api/setup/login', undefined],
  ] as const)
    expect((await ask(path, 'PUT', body)).status, path).toBe(400);
  expect((await ask('/api/setup', 'DELETE')).status).toBe(405);
  expect((await ask('/api/setup/login')).status).toBe(405);
  for (const path of ['/api/setup/choices', '/api/setup/pace'])
    expect((await ask(path, 'PUT', {})).status, path).toBe(405);
  expect(await isPending()).toBe(true);
});

it.skipIf(process.platform === 'win32')(
  'names the agents and the files of their hooks',
  async () => {
    await start();
    const { agents } = await choices();
    expect(agents.map(({ id }) => id)).toEqual(['claude-code', 'codex']);
    for (const agent of agents) expect(agent.settingsPath).toMatch(/(settings|hooks)\.json$/);
  },
);

it('tells what a day takes from the last seven, and nothing where nothing happened', async () => {
  await start();
  await expect.poll(async () => (await pace()).reading).toBe(false);
  expect((await pace()).bytesPerDay).toBeNull();
  const record = (id: string, daysAgo: number) => {
    const at = new Date(Date.now() - daysAgo * 24 * 60 * 60_000).toISOString();
    const agent = new EventBuilder(`claude-code:${id}`, at);
    running?.registry.ingest(
      agent.sessionId,
      [
        agent.sessionStarted('/repo'),
        agent.turnStarted('Write a long answer'),
        ...Array.from({ length: 200 }, (_, n) => agent.message(`${n} ${'word '.repeat(150)}`)),
      ],
      { cwd: '/repo' },
    );
    running?.registry.flush(agent.sessionId);
  };
  record('old', 20);
  expect((await pace()).bytesPerDay).toBeNull();
  record('new', 2);
  const perDay = (await pace()).bytesPerDay ?? 0;
  const sizes = storeFileSizes(home());
  expect(perDay).toBeGreaterThan(5_000);
  // Half of what was written is from this week.
  expect(perDay * 7).toBeLessThan(sizes?.totalBytes ?? 0);
});

it('measures a large session in places, close to all of it', async () => {
  await start();
  const agent = new EventBuilder('claude-code:large', new Date().toISOString());
  const answers = Array.from({ length: 4_000 }, (_, n) =>
    agent.message(`${n} ${'word '.repeat(20 + (n % 90) + n / 40)}`),
  );
  running?.registry.ingest(agent.sessionId, [agent.sessionStarted('/repo'), ...answers], {
    cwd: '/repo',
  });
  running?.registry.flush(agent.sessionId);
  const path = join(home(), 'salidium.db');
  const store = new SqliteStore(path, { readOnly: true });
  const parts = [...store.bytesSince(agent.sessionId, '2000')];
  store.close();
  const db = new DatabaseSync(path, { readOnly: true });
  const { bytes } = db
    .prepare(
      `SELECT (SELECT sum(octet_length(json)) FROM events) +
              (SELECT ifnull(sum(octet_length(json)), 0) FROM changes) +
              (SELECT ifnull(sum(octet_length(state_json)), 0) FROM checkpoints) AS bytes`,
    )
    .get() as { bytes: number };
  db.close();
  // 20 places, the checkpoints and what was made for the pages.
  expect(parts).toHaveLength(22);
  const ratio = parts.reduce((sum, part) => sum + part, 0) / bytes;
  expect(ratio).toBeGreaterThan(0.95);
  expect(ratio).toBeLessThan(1.05);
});

it('lets others have their turn while it adds up a large session', async () => {
  let asked = 0;
  let others = 0;
  const beside = setInterval(() => {
    others += 1;
  }, 1);
  const total = await bytesPerDay({
    sessionsSince: () => ['a large one'],
    *bytesSince() {
      for (let part = 0; part < 40; part++) {
        asked += 1;
        for (const until = performance.now() + 4; performance.now() < until; );
        yield 7;
      }
    },
  });
  clearInterval(beside);
  expect(asked).toBe(40);
  expect(total).toBeGreaterThan(40);
  expect(others).toBeGreaterThan(2);
});
