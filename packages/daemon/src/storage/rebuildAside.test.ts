import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventBuilder } from '@salidium/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon } from '../daemon.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from './sqliteStore.ts';

/** Holds the store as the other thread does, for as long as a test wants. */
const other = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  begun: () => {},
  fails: undefined as Error | undefined,
}));
vi.mock('./vacuumAside.ts', async (original) => {
  const { vacuumAside } = await original<typeof import('./vacuumAside.ts')>();
  return {
    vacuumAside: async (path: string) => {
      if (other.hold) {
        const db = new DatabaseSync(path);
        db.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE');
        other.begun();
        await other.hold;
        db.exec('ROLLBACK');
        db.close();
      }
      if (other.fails) throw other.fails;
      return vacuumAside(path);
    },
  };
});

function holdIt(): { begun: Promise<void>; letGo: () => void } {
  let letGo = () => {};
  other.hold = new Promise((resolve) => {
    letGo = resolve;
  });
  const begun = new Promise<void>((resolve) => {
    other.begun = resolve;
  });
  return { begun, letGo };
}

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-aside-'));
  path = join(dir, 'salidium.db');
});
afterEach(() => {
  other.hold = undefined;
  other.fails = undefined;
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ID = 'claude-code:one';
const OTHER = 'claude-code:two';
const WORD = 'quiet-herons';

/** Two sessions, and the bytes of a removed row left inside a page, as before `secure_delete`. */
function record(): void {
  const store = new SqliteStore(path);
  const registry = new SessionRegistry(store);
  for (const id of [ID, OTHER]) {
    const b = new EventBuilder(id, '2020-01-01T08:00:00.000Z');
    registry.ingest(id, [b.sessionStarted('/repo'), b.turnStarted('Work'), b.message('Done.')]);
  }
  registry.close();
  store.close();
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA secure_delete = OFF; DELETE FROM meta WHERE key = 'pages_clean';
    INSERT INTO meta VALUES ('a.word', '${WORD}'), ('b.word', 'x'); DELETE FROM meta WHERE key = 'a.word'`);
  db.close();
}

const files = () => readdirSync(dir).map((name) => readFileSync(join(dir, name), 'latin1'));

describe('a store that is written anew on another thread', () => {
  it('has the same sessions, no old bytes and an empty log afterwards', async () => {
    record();
    expect(files().some((text) => text.includes(WORD))).toBe(true);
    const store = new SqliteStore(path);
    const before = store.eventsAfter(ID, -1);
    expect(await store.rebuildPagesAside()).toBe(true);
    expect(store.eventsAfter(ID, -1)).toEqual(before);
    expect(store.isRebuilding()).toBe(false);
    expect(statSync(`${path}-wal`).size).toBeLessThan(200_000);
    expect(store.truncateLog()).toBe(true);
    expect(files().some((text) => text.includes(WORD))).toBe(false);
    store.close();
    expect(readdirSync(dir)).toEqual(['salidium.db']);
  });

  it('answers meanwhile, and refuses a write at once in place of waiting for it', async () => {
    record();
    const store = new SqliteStore(path);
    const { begun, letGo } = holdIt();
    const done = store.rebuildPagesAside();
    await begun;
    expect(store.isRebuilding()).toBe(true);
    expect(store.listSessions()).toHaveLength(2);
    expect(store.truncateLog()).toBe(false);
    // Each of them would wait for a second.
    const from = performance.now();
    for (let i = 0; i < 10; i++) expect(() => store.forgetSession(ID)).toThrow('locked');
    expect(performance.now() - from).toBeLessThan(5_000);
    let isWritable = false;
    const writable = store.whenWritable().then(() => {
      isWritable = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(isWritable).toBe(false);
    letGo();
    expect(await done).toBe(true);
    await writable;
    expect(store.pagesAreClean()).toBe(true);
    expect(store.forgetSession(ID)).toBe(true);
    store.close();
  });

  it('is not noted as clean when that failed, and takes writes again', async () => {
    record();
    const store = new SqliteStore(path);
    other.fails = new Error('database or disk is full');
    await expect(store.rebuildPagesAside()).rejects.toThrow('full');
    expect(store.pagesAreClean()).toBe(false);
    await store.whenWritable();
    expect(store.forgetSession(OTHER)).toBe(true);
    other.fails = undefined;
    expect(await store.rebuildPagesAside()).toBe(true);
    store.close();
  });

  it('keeps a session whose deletion was refused, and erases only afterwards', async () => {
    record();
    const store = new SqliteStore(path);
    const registry = new SessionRegistry(store);
    const { begun, letGo } = holdIt();
    const done = store.rebuildPagesAside();
    await begun;
    const b = new EventBuilder(ID, '2020-01-02T08:00:00.000Z');
    registry.ingest(ID, [{ ...b.message('Later.'), id: 'later' }]);
    expect(() => registry.forget(ID)).toThrow('locked');
    let isErased = false;
    const erased = registry.eraseForgotten().then((all) => {
      isErased = all;
    });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(isErased).toBe(false);
    letGo();
    await done;
    await erased;
    expect(isErased).toBe(true);
    expect(registry.flush(ID)).toBe(true);
    expect(store.eventsAfter(ID, -1).at(-1)?.id).toBe('later');
    registry.close();
    store.close();
  });

  it('says why the thread failed', async () => {
    record();
    const store = new SqliteStore(path);
    const { vacuumAside } =
      await vi.importActual<typeof import('./vacuumAside.ts')>('./vacuumAside.ts');
    const missing = join(dir, 'gone', 'salidium.db');
    await expect(vacuumAside(missing)).rejects.toMatchObject({ errcode: 14 });
    store.close();
  });
});

describe('a daemon whose store is written anew', () => {
  it('answers, records what comes meanwhile in its order, and deletes only afterwards', async () => {
    record();
    const { begun, letGo } = holdIt();
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(dir, 'claude'));
    vi.stubEnv('CODEX_HOME', join(dir, 'codex'));
    vi.stubEnv('SALIDIUM_LOG_FILE', join(dir, 'daemon.log'));
    const daemon = await startDaemon({
      home: dir,
      userHome: join(dir, 'home'),
      port: 0,
      providers: ['claude-code'],
      gitEnrichment: false,
      logLevel: 'info',
    });
    const headers = { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' };
    const ask = (at: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${daemon.port}${at}`, { headers, ...init });
    // It begins only when nothing was recorded for a while.
    const now = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 60_000);
    try {
      await begun;
      expect((await ask('/api/health')).status).toBe(200);
      expect(((await (await ask('/api/sessions')).json()) as unknown[]).length).toBe(2);
      const b = new EventBuilder(ID, '2020-01-02T08:00:00.000Z');
      const texts = ['first', 'second', 'third'];
      for (const text of texts)
        daemon.registry.ingest(ID, [{ ...b.message(text), id: `later-${text}` }]);
      expect(daemon.registry.flush(ID)).toBe(false);
      // The program that sent it keeps what is not taken, and sends it again.
      const hook = () =>
        ask('/hooks/claude-code', {
          method: 'POST',
          headers: { ...headers, 'x-salidium-hook': '1-2-cc' },
          body: JSON.stringify({
            hook_event_name: 'UserPromptSubmit',
            session_id: 'three',
            cwd: '/repo',
            prompt: 'Add the tax',
            prompt_id: 'p1',
          }),
        });
      expect((await hook()).ok).toBe(false);
      // `storage compact` stops the daemon when nothing is left, so it has to wait as well.
      const left = async () => {
        const drained = await ask('/api/operations/maintenance/drain', { method: 'POST' });
        return ((await drained.json()) as { after: { totalFiles: number | null } }).after
          .totalFiles;
      };
      expect(await left()).toBeNull();
      let isDeleted = false;
      const deleted = ask(`/api/sessions/${encodeURIComponent(OTHER)}`, { method: 'DELETE' }).then(
        (answer) => {
          isDeleted = true;
          return answer.status;
        },
      );
      expect((await ask('/api/health')).status).toBe(200);
      expect(isDeleted).toBe(false);
      letGo();
      expect(await deleted).toBe(200);
      // Only the request that was not taken, not each session that has to wait.
      const warned = readFileSync(join(dir, 'daemon.log'), 'utf8').match(/(?<= warn {2}).*/gm);
      expect(warned).toEqual([expect.stringContaining('hook events are not durable yet')]);
      expect((await hook()).ok).toBe(true);
      expect(await left()).toBe(0);
      const store = new SqliteStore(path, { readOnly: true });
      const asked = store.eventsAfter('claude-code:three', -1);
      expect(asked.filter((e) => e.kind === 'turn.started')).toHaveLength(1);
      await vi.waitFor(() =>
        expect(
          store.eventsAfter(ID, -1).flatMap((e) => (e.kind === 'agent.message' ? e.text : [])),
        ).toEqual(['Done.', ...texts]),
      );
      expect(store.getSession(OTHER)).toBeUndefined();
      store.close();
    } finally {
      letGo();
      await daemon.stop();
    }
    expect(existsSync(`${path}-wal`)).toBe(false);
  });
});
