import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SqliteStore, startDaemon } from '@salidium/daemon';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/*
 * What a limit of 90 days takes and leaves, for sessions that the agent used, moved, archived or
 * cleared away while Salidium was off. Every session was last read more than 90 days ago.
 */

const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-limit-used-since-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runRetentionCommand } = await import('./ingest.ts');

const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60_000);
const age = (path: string, at: Date) => utimesSync(path, at, at);
const record = (value: object) => `${JSON.stringify(value)}\n`;

type Agent = 'claude-code' | 'codex';
function prompt(agent: Agent, id: string, text: string, at: Date, more = {}): string {
  const timestamp = at.toISOString();
  return agent === 'codex'
    ? record({ timestamp, type: 'event_msg', payload: { type: 'user_message', message: text } })
    : record({
        type: 'user',
        sessionId: id,
        cwd: '/work/shop',
        promptId: `${text}-${id}`,
        uuid: `${text}-${id}`,
        timestamp,
        message: { role: 'user', content: text },
        ...more,
      });
}

const KINDS = [
  'nothing',
  'moved',
  'deleted',
  'touched',
  'used',
  'used and moved',
  'half a line',
] as const;
const USED = new Set<string>(['used', 'used and moved', 'half a line', 'helper']);

let user: string;
const sessions = () =>
  (['claude-code', 'codex'] as const).flatMap((agent, a) =>
    [...KINDS, ...(agent === 'codex' ? [] : (['helper'] as const))].map((what, i) => {
      const id = `0198f5a0-1111-7222-8333-4444000${a}000${i}`;
      const path =
        agent === 'codex'
          ? join(user, '.codex/sessions/2026/01/02', `rollout-2026-01-02T03-04-05-${id}.jsonl`)
          : join(user, '.claude/projects', `-work-shop${i}`, `${id}.jsonl`);
      return { agent, what, id, path, key: `${agent}:${id}` };
    }),
  );
const start = (historyDays: number, retentionSweepIntervalMs = 3_600_000) =>
  startDaemon({
    home,
    userHome: user,
    port: 0,
    providers: ['claude-code', 'codex'],
    gitEnrichment: false,
    historyDays,
    logLevel: 'silent',
    alertSink: { publish: () => {} },
    retentionSweepIntervalMs,
  });
function stored<T>(read: (store: SqliteStore) => T): T {
  const store = new SqliteStore(join(home, 'salidium.db'), { readOnly: true });
  try {
    return read(store);
  } finally {
    store.close();
  }
}
const kept = () => stored((store) => store.listSessions(100).map((session) => session.id));

beforeEach(() => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  user = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-limit-user-')));
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
  rmSync(user, { recursive: true, force: true });
});

it.each(['the daemon', 'the command'])(
  'a limit applied by %s leaves what was used since, and all of it shows later',
  async (by) => {
    const all = sessions();
    for (const { agent, id, path } of all) {
      const at = ago(120);
      mkdirSync(dirname(path), { recursive: true });
      const head =
        agent === 'codex'
          ? record({
              timestamp: at.toISOString(),
              type: 'session_meta',
              payload: { id, timestamp: at.toISOString(), cwd: '/work/shop' },
            })
          : '';
      writeFileSync(path, head + prompt(agent, id, 'first', at));
      age(path, at);
    }
    let daemon = await start(1000);
    await vi.waitFor(() => expect(kept()).toHaveLength(all.length), { timeout: 10_000 });
    await daemon.stop();
    expect(await runRetentionCommand('90')).toBe(0);

    for (const session of all) {
      const { agent, id, what } = session;
      const at = ago(20);
      const later = prompt(agent, id, 'later', at);
      if (what === 'used' || what === 'used and moved') appendFileSync(session.path, later);
      if (what === 'half a line') appendFileSync(session.path, later.slice(0, 40));
      if (what === 'touched' || USED.has(what)) age(session.path, at);
      if (what === 'deleted') rmSync(session.path);
      if (what === 'moved' || what === 'used and moved') {
        const { mtime } = statSync(session.path);
        const folder =
          agent === 'codex' ? '.codex/archived_sessions' : `.claude/projects/-work-new-${id}`;
        const to = join(user, folder, basename(session.path));
        mkdirSync(dirname(to), { recursive: true });
        renameSync(session.path, to);
        age(to, mtime);
        session.path = to;
      }
      if (what === 'helper') {
        const helper = join(session.path.replace('.jsonl', ''), 'subagents/agent-a1b2c3d4.jsonl');
        mkdirSync(dirname(helper), { recursive: true });
        writeFileSync(
          helper,
          prompt(agent, id, 'help', at, { isSidechain: true, agentId: 'a1b2c3d4' }),
        );
        age(helper, at);
        age(session.path, ago(120));
      }
    }

    const used = all.filter(({ what }) => USED.has(what));
    if (by === 'the command') expect(await runRetentionCommand('apply')).toBe(0);
    else {
      daemon = await start(7, 30);
      await vi.waitFor(() => expect(kept().length).toBeLessThanOrEqual(used.length), {
        timeout: 10_000,
      });
      await daemon.stop();
    }
    expect(kept().sort()).toEqual(used.map(({ key }) => key).sort());

    const goOn = used.filter(({ what }) => what.startsWith('used'));
    for (const { agent, id, path } of goOn)
      appendFileSync(path, prompt(agent, id, 'now', new Date()));
    daemon = await start(7);
    const prompts = () =>
      stored((store) =>
        goOn.map(({ key }) =>
          store
            .eventsAfter(key, -1)
            .flatMap((event) => (event.kind === 'turn.started' ? [event.prompt] : [])),
        ),
      );
    try {
      await vi.waitFor(() => expect(prompts()).toEqual(goOn.map(() => ['first', 'later', 'now'])), {
        timeout: 10_000,
      });
    } finally {
      await daemon.stop();
    }
  },
  60_000,
);
