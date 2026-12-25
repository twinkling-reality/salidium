import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildSyntheticTranscript } from '@salidium/adapter-claude-code/testing';
import {
  readOperationalConfig,
  resetOperationalConfig,
  SqliteStore,
  startDaemon,
  updateOperationalConfig,
} from '@salidium/daemon';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-retention-limits-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runRetentionCommand } = await import('./ingest.ts');
const { runConfigCommand } = await import('./service.ts');

const userHome = mkdtempSync(join(tmpdir(), 'salidium-retention-limits-user-'));
const db = join(home, 'salidium.db');
const config = join(home, 'operations-config.json');
const quiet = { json: false, quiet: true };

beforeEach(() => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.SALIDIUM_HOME;
  rmSync(userHome, { recursive: true, force: true });
});

const start = (overrides: Parameters<typeof startDaemon>[0] = {}) =>
  startDaemon({
    home,
    userHome,
    port: 0,
    providers: [],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
    ...overrides,
  });
const policy = () => {
  const store = new SqliteStore(db, { readOnly: true });
  try {
    return store.retentionPolicy();
  } finally {
    store.close();
  }
};
async function startOnce() {
  await (await start()).stop();
  return policy();
}
function addOldSession(id = 'codex:old'): void {
  withStore((store) =>
    store.upsertSession({
      id,
      provider: 'codex',
      providerSessionId: id.slice('codex:'.length),
      cwd: '/repo',
      status: 'ended',
      startedAt: '2020-01-01T00:00:00.000Z',
      lastEventAt: '2020-01-01T00:00:00.000Z',
      endedAt: '2020-01-01T00:00:00.000Z',
      latestSeq: -1,
      counts: {
        turns: 0,
        toolCalls: 0,
        filesChanged: 0,
        linesAdded: 0,
        linesRemoved: 0,
        reviewOpen: 0,
        remaining: 0,
      },
    }),
  );
}
function hasOldSession(id = 'codex:old'): boolean {
  let found = false;
  withStore((store) => {
    found = store.getSession(id) !== undefined;
  });
  return found;
}
const printed = () => vi.mocked(process.stdout.write).mock.calls.join('');
function withStore(run: (store: SqliteStore) => void): void {
  const store = new SqliteStore(db);
  run(store);
  store.close();
}

describe('a retention choice and the ways it could be lost', () => {
  it.each(['cut off', 'edited by hand'])(
    'does not return to an older limit when the configuration file is %s',
    async (damage) => {
      await startOnce();
      await runRetentionCommand('30');
      expect(await startOnce()).toBe(30);
      expect(await runRetentionCommand('forever')).toBe(0);
      expect(await startOnce()).toBe('forever');
      const text = readFileSync(config, 'utf8');
      writeFileSync(
        config,
        damage === 'cut off' ? text.slice(0, 40) : text.replace('"forever"', '"never"'),
      );
      expect(await startOnce()).toBe('forever');
    },
  );

  it('says so when the settings file names a limit there is none of, and which limit holds', async () => {
    await startOnce();
    await runConfigCommand('set', ['retention.days', '90'], quiet);
    expect(await startOnce()).toBe(90);
    const text = readFileSync(config, 'utf8');
    writeFileSync(config, text.replace(/"days": 90/, '"days": 3650'));
    const said = `${config} sets a limit of 3650 for old sessions. It can only be "forever", 30, 90 or 365, so Salidium does not use this file: sessions older than 90 days are deleted.\n`;
    const loud = { json: false, quiet: false };
    for (const command of [
      () => runRetentionCommand(undefined),
      () => runRetentionCommand('apply'),
      () => runConfigCommand('show', [], loud),
    ]) {
      vi.mocked(process.stdout.write).mockClear();
      expect(await command()).toBe(0);
      expect(printed()).toContain(said);
    }
    // One of the four puts the file right.
    expect(await runRetentionCommand('forever')).toBe(0);
    vi.mocked(process.stdout.write).mockClear();
    await runRetentionCommand(undefined);
    expect(printed()).toContain('Policy: forever\n');
    expect(printed()).not.toContain(config);
    writeFileSync(config, '{');
    await runRetentionCommand(undefined);
    expect(printed()).toContain(
      `${config} cannot be read, so Salidium does not use this file: no session is deleted for its age.\n`,
    );
  });

  it('keeps a choice of forever that 0.9.0 wrote to the store just before the update', async () => {
    await startOnce();
    await runConfigCommand('set', ['retention.days', '90'], quiet);
    expect(await startOnce()).toBe(90);
    // `salidium retention forever` in 0.9.0 writes only this.
    withStore((store) => store.setRetentionPolicy('forever'));
    expect(await startOnce()).toBe('forever');
  });

  it('keeps forever that 0.9.0 wrote after it had tried a shorter limit', async () => {
    expect(await startOnce()).toBe('forever');
    // `config set retention.days 30` in 0.9.0 writes both, and `retention forever` only the store.
    updateOperationalConfig(home, { retention: { days: 30 } });
    withStore((store) => store.setRetentionPolicy('forever'));
    expect(await startOnce()).toBe('forever');
    expect(readOperationalConfig(home).stored.settings.retention?.days).toBe('forever');
  });

  it.each([
    ['the file', 90, 'forever'],
    ['the store', 'forever', 90],
  ] as const)(
    'deletes nothing by command when 0.9.0 left the shorter limit in %s',
    async (_, file, kept) => {
      // The home of 0.9.0: it knows nothing of an agreement, and no start of a later version fixed it.
      addOldSession();
      updateOperationalConfig(home, { retention: { days: file } });
      withStore((store) => store.setRetentionPolicy(kept));
      const before = readFileSync(config, 'utf8');

      expect(await runRetentionCommand(undefined)).toBe(0);
      const said = vi.mocked(process.stdout.write).mock.calls.join('');
      expect(said).toContain('Policy: forever');
      expect(said).toContain('no sessions are eligible');
      expect(readFileSync(config, 'utf8')).toBe(before);
      expect(policy()).toBe(kept);

      expect(await runRetentionCommand('apply')).toBe(0);
      expect(hasOldSession()).toBe(true);
      expect(policy()).toBe('forever');
      expect(readOperationalConfig(home).stored.settings.retention?.days).toBe('forever');
    },
  );

  it.each(['apply', 'start'])(
    'deletes nothing when 0.9.0 put the limit back to its default, at the next %s',
    async (next) => {
      addOldSession();
      // Both lines of 0.9.0: it writes the limit in two places and takes it out of the file alone.
      updateOperationalConfig(home, { retention: { days: 90 } });
      withStore((store) => store.setRetentionPolicy(90));
      resetOperationalConfig(home, 'retention.days');

      expect(await runRetentionCommand(undefined)).toBe(0);
      expect(vi.mocked(process.stdout.write).mock.calls.join('')).toContain('Policy: forever');
      if (next === 'apply') expect(await runRetentionCommand('apply')).toBe(0);
      expect(await startOnce()).toBe('forever');
      expect(hasOldSession()).toBe(true);
      expect(readOperationalConfig(home).stored.settings.retention).toBeUndefined();

      // The same reset in a store that a later version had already agreed with.
      await runRetentionCommand('90');
      resetOperationalConfig(home, 'retention.days');
      expect(await startOnce()).toBe('forever');
      expect(hasOldSession()).toBe(true);
    },
  );

  it('keeps a limit from before the configuration file when only older settings exist', async () => {
    withStore((store) => store.setRetentionPolicy(90));
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({ explainerCadence: 'off', explainerBackend: 'auto', explainerModel: null }),
    );
    expect(await startOnce()).toBe(90);
    expect(readOperationalConfig(home).stored.settings.retention?.days).toBe(90);
  });

  it('does not take an older limit from a previous copy that a person put back', async () => {
    await startOnce();
    await runConfigCommand('set', ['retention.days', '90'], quiet);
    await runConfigCommand('set', ['retention.days', 'forever'], quiet);
    const inFile = () => readOperationalConfig(home).stored.settings.retention?.days;
    const older = readFileSync(join(home, 'operations-config.previous.json'), 'utf8');
    const putBack = () => {
      writeFileSync(config, older);
      expect(inFile()).toBe(90);
    };
    addOldSession();
    putBack();
    const daemon = await start({ retentionSweepIntervalMs: 20 });
    try {
      expect(inFile()).toBe('forever');
      await new Promise((done) => setTimeout(done, 100));
      putBack();
      await vi.waitFor(() => expect(inFile()).toBe('forever'), { timeout: 5_000 });
    } finally {
      await daemon.stop();
    }
    expect(hasOldSession()).toBe(true);

    // Nor does another setting that is changed before the next cleanup confirm that limit.
    const slow = await start();
    try {
      for (const request of [
        { method: 'PUT', query: '', body: JSON.stringify({ history: { days: 5 } }) },
        { method: 'DELETE', query: '?key=history.days' },
      ]) {
        putBack();
        const url = `http://127.0.0.1:${slow.port}/api/operations/config${request.query}`;
        const headers = {
          Authorization: `Bearer ${slow.token}`,
          'Content-Type': 'application/json',
        };
        expect((await fetch(url, { ...request, headers })).status).toBe(200);
        expect(inFile()).toBe('forever');
      }
    } finally {
      await slow.stop();
    }
    putBack();
    expect(await runConfigCommand('set', ['history.days', '5'], quiet)).toBe(0);
    expect(inFile()).toBe('forever');
  });

  it('does not take an older limit from two older copies put back one after the other', async () => {
    const copies: string[] = [];
    for (const days of ['30', '90', 'forever']) {
      await runConfigCommand('set', ['retention.days', days], quiet);
      copies.push(readFileSync(config, 'utf8'));
    }
    expect(await startOnce()).toBe('forever');
    addOldSession();
    for (const copy of [copies[0], copies[1], copies[0], copies[1]]) {
      writeFileSync(config, copy ?? '');
      expect(await startOnce()).toBe('forever');
      expect(readOperationalConfig(home).stored.settings.retention?.days).toBe('forever');
    }
    expect(hasOldSession()).toBe(true);
  });

  it('does not take an older limit from a previous copy after the file was lost', async () => {
    await runConfigCommand('set', ['retention.days', '30'], quiet);
    await runConfigCommand('set', ['retention.days', 'forever'], quiet);
    expect(await startOnce()).toBe('forever');
    const older = readFileSync(join(home, 'operations-config.previous.json'), 'utf8');
    addOldSession();
    rmSync(config);
    expect(await startOnce()).toBe('forever');
    await runConfigCommand('set', ['history.days', '5'], quiet);
    expect(await startOnce()).toBe('forever');
    writeFileSync(config, older);
    expect(readOperationalConfig(home).stored.settings.retention?.days).toBe(30);
    expect(await startOnce()).toBe('forever');
    expect(hasOldSession()).toBe(true);
  });

  it('deletes by command what is older than the limit both places name', async () => {
    addOldSession();
    await runRetentionCommand('90');
    expect(await runRetentionCommand('apply')).toBe(0);
    expect(hasOldSession()).toBe(false);
  });

  it('takes a limit that was chosen before the first start', async () => {
    expect(await runConfigCommand('set', ['retention.days', '90'], quiet)).toBe(0);
    addOldSession();
    expect(await runRetentionCommand(undefined)).toBe(0);
    expect(vi.mocked(process.stdout.write).mock.calls.join('')).toContain('Policy: 90 days');
    expect(await startOnce()).toBe(90);
    expect(readOperationalConfig(home).stored.settings.retention?.days).toBe(90);
    expect(await runRetentionCommand('apply')).toBe(0);
    expect(hasOldSession()).toBe(false);
  });

  it('keeps the limit in the file when the store was removed', async () => {
    await startOnce();
    await runRetentionCommand('90');
    for (const end of ['', '-wal', '-shm']) rmSync(`${db}${end}`, { force: true });
    expect(await startOnce()).toBe(90);
    expect(readOperationalConfig(home).stored.settings.retention?.days).toBe(90);
  });

  it('deletes by the limit in the file when that was edited while Salidium runs', async () => {
    await startOnce();
    await runRetentionCommand('90');
    const daemon = await start({ retentionSweepIntervalMs: 20 });
    try {
      const status = async () => {
        const response = await fetch(`http://127.0.0.1:${daemon.port}/api/collection`, {
          headers: { Authorization: `Bearer ${daemon.token}` },
        });
        return ((await response.json()) as { store: { retention: unknown } }).store.retention;
      };
      expect(await status()).toBe(90);
      const text = readFileSync(config, 'utf8');
      writeFileSync(config, text.replace('"days": 90', '"days": "forever"'));
      expect(await status()).toBe('forever');
      addOldSession();
      await new Promise((done) => setTimeout(done, 200));
      expect(hasOldSession()).toBe(true);
      expect(policy()).toBe('forever');

      // A file that is half written names no limit, and the one in force stays.
      writeFileSync(config, text.slice(0, 40));
      await new Promise((done) => setTimeout(done, 100));
      expect(policy()).toBe('forever');
      expect(hasOldSession()).toBe(true);

      writeFileSync(config, text);
      await vi.waitFor(() => expect(hasOldSession()).toBe(false), { timeout: 5_000 });
    } finally {
      await daemon.stop();
    }
  });

  it('takes a shorter limit from a file that a person edited', async () => {
    await startOnce();
    await runRetentionCommand('365');
    await runConfigCommand('set', ['history.days', '5'], quiet);
    expect(await startOnce()).toBe(365);
    writeFileSync(config, readFileSync(config, 'utf8').replace('"days": 365', '"days": 30'));
    expect(await startOnce()).toBe(30);
  });

  it('changes nothing when the command fails because the database is busy', async () => {
    await startOnce();
    const other = new DatabaseSync(db);
    other.exec('BEGIN IMMEDIATE');
    let failed = false;
    try {
      failed = (await runRetentionCommand('30')) !== 0;
    } catch {
      failed = true;
    } finally {
      other.exec('ROLLBACK');
      other.close();
    }
    expect(failed).toBe(true);
    expect(await startOnce()).toBe('forever');
  }, 20_000);

  it('holds with a store from before the configuration file', async () => {
    await startOnce();
    rmSync(config, { force: true });
    withStore((store) => store.setRetentionPolicy(365));
    expect(await runRetentionCommand('forever')).toBe(0);
    expect(await startOnce()).toBe('forever');
    rmSync(config, { force: true });
    withStore((store) => store.setRetentionPolicy(365));
    expect(await runConfigCommand('reset', [], quiet)).toBe(0);
    expect(await startOnce()).toBe('forever');
  });

  it('keeps the limit when a damaged configuration file has no older copy', async () => {
    await startOnce();
    await runRetentionCommand('90');
    expect(await startOnce()).toBe(90);
    rmSync(join(home, 'operations-config.previous.json'), { force: true });
    writeFileSync(config, '{');
    expect(await startOnce()).toBe(90);
    // Another setting written over the damaged file does not take the limit away either.
    expect(await runConfigCommand('set', ['history.days', '5'], quiet)).toBe(0);
    expect(await startOnce()).toBe(90);
    expect(readOperationalConfig(home).stored.settings.retention?.days).toBe(90);
  });

  // A second daemon does not start, but one of 0.9.0 or earlier does not know that.
  it('holds with a second writer that opened the history before', async () => {
    await startOnce();
    await runRetentionCommand('30');
    const first = await start();
    const second = new SqliteStore(db);
    try {
      const response = await fetch(`http://127.0.0.1:${first.port}/api/operations/config`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${first.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ retention: { days: 'forever' } }),
      });
      expect(response.status).toBe(200);
      expect(
        second.applyRetention(second.retentionPolicy(), new Date('2100-01-01T00:00:00Z')).policy,
      ).toBe('forever');
    } finally {
      second.close();
      await first.stop();
    }
    expect(await startOnce()).toBe('forever');
    expect(readOperationalConfig(home).stored.settings.retention?.days).toBe('forever');
  });
});

describe('a session that was used after Salidium last read it', () => {
  const DAY = 24 * 60 * 60_000;
  const { sessionId: providerSessionId, lines } = buildSyntheticTranscript({ cwd: '/repo/app' });
  const id = `claude-code:${providerSessionId}`;
  const project = join(userHome, '.claude', 'projects', '-repo-app');
  const file = join(project, `${providerSessionId}.jsonl`);
  const on = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY);
  const day = (daysAgo: number) => `${on(daysAgo).toISOString().slice(0, 10)}T`;
  const work = (daysAgo: number, name: string) =>
    `${lines.join('\n')}\n`
      .replaceAll('2026-08-16T', day(daysAgo))
      .replaceAll('toolu_01', `toolu_${name}`)
      .replaceAll('"uuid":"', `"uuid":"${name}-`)
      .replaceAll('"parentUuid":"', `"parentUuid":"${name}-`)
      .replaceAll('"msg_', `"msg_${name}_`);
  /** Runs Salidium until it has read what there is and has applied the limit. */
  const run = async (historyDays: number) => {
    const started = Date.now();
    const readUntil = () =>
      Date.parse(JSON.parse(readFileSync(join(home, 'collection-read-until.json'), 'utf8')).at);
    const daemon = await start({ providers: ['claude-code'], historyDays });
    try {
      await vi.waitFor(() => expect(readUntil()).toBeGreaterThanOrEqual(started), {
        timeout: 10_000,
      });
    } finally {
      await daemon.stop();
    }
  };
  const eventDays = () => {
    let days = new Set<string>();
    withStore((store) => {
      const events = store.eventsAfter(id, -1).filter((event) => event.tsSource === 'provider');
      days = new Set(events.map((event) => event.ts.slice(0, 11)));
    });
    return [...days].sort();
  };

  /** Reads the session once and leaves it as it is when it ended that many days ago. */
  async function readOnce(
    daysAgo: number,
    path = file,
    status: 'ended' | 'working' = 'ended',
  ): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, work(daysAgo, 'first'));
    await run(1000);
    withStore((store) => {
      const summary = store.getSession(id);
      if (!summary) throw new Error('the session was not read');
      const lastEventAt = on(daysAgo).toISOString();
      store.upsertSession({ ...summary, status, lastEventAt });
    });
    utimesSync(path, on(daysAgo), on(daysAgo));
    await runRetentionCommand('90');
  }
  function goOn(daysAgo: number, path = file): void {
    appendFileSync(path, work(daysAgo, 'later'));
    utimesSync(path, on(daysAgo), on(daysAgo));
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(join(userHome, '.claude'), { recursive: true, force: true });
  });

  it('stays at a start that does not read files as old as the last use', async () => {
    await readOnce(120);
    goOn(40);
    await run(7);
    expect(eventDays()).toEqual([day(120)]);
    // Beyond the limit by its last use, it goes.
    await runRetentionCommand('30');
    await run(7);
    expect(eventDays()).toEqual([]);
  });

  // An agent that was killed leaves its session "working", and the limit applies to that one too.
  it.each(['ended', 'working'] as const)(
    'stays when cleanup is applied by command, and is whole after the next start (%s)',
    async (status) => {
      await readOnce(400, file, status);
      goOn(0);
      vi.mocked(process.stdout.write).mockClear();
      expect(await runRetentionCommand(undefined)).toBe(0);
      expect(vi.mocked(process.stdout.write).mock.calls.join('')).toContain('0 complete sessions');
      expect(await runRetentionCommand('apply')).toBe(0);
      withStore((store) => {
        const scope = { kind: 'retention', days: 90 } as const;
        expect(store.previewStorageDeletion(scope).sessions).toBe(0);
        expect(store.applyStorageDeletion(scope).status).toBe('deleted');
      });
      await run(7);
      expect(eventDays()).toEqual([day(400), day(0)]);
    },
  );

  it('goes when its file was not written since, or is gone', async () => {
    await readOnce(120);
    await runRetentionCommand('apply');
    expect(eventDays()).toEqual([]);
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home, { recursive: true, mode: 0o700 });
    await readOnce(120);
    rmSync(file);
    await runRetentionCommand('apply');
    expect(eventDays()).toEqual([]);
  });

  it.each([
    ['its project folder was renamed', '.claude'],
    ['the folder of the agent has another name', 'settings/claude'],
  ])('stays when %s after the last use', async (_, folder) => {
    const projects = join(userHome, folder, 'projects');
    if (folder !== '.claude') vi.stubEnv('CLAUDE_CONFIG_DIR', join(userHome, folder));
    const old = join(projects, '-repo-app', `${providerSessionId}.jsonl`);
    const renamed = join(projects, '-repo-renamed', `${providerSessionId}.jsonl`);
    const others = join(projects, '-repo-other');
    await readOnce(120, old);
    goOn(20, old);
    renameSync(dirname(old), dirname(renamed));
    mkdirSync(others);
    writeFileSync(join(others, '00000000-0000-4000-8000-000000000000.jsonl'), 'x');
    // The command is not told about the settings of the daemon.
    vi.unstubAllEnvs();
    expect(await runRetentionCommand('apply')).toBe(0);
    expect(eventDays()).toEqual([day(120)]);
    if (folder !== '.claude') return;
    await run(7);
    expect(eventDays()).toEqual([day(120)]);
    utimesSync(renamed, on(100), on(100));
    await run(7);
    expect(eventDays()).toEqual([]);
  });

  it('goes when its file was moved and nobody went on with it', async () => {
    await readOnce(120);
    const moved = join(dirname(project), '-repo-renamed');
    renameSync(project, moved);
    utimesSync(join(moved, `${providerSessionId}.jsonl`), on(1), on(1));
    await runRetentionCommand('apply');
    expect(eventDays()).toEqual([]);
  });

  it('stays while the folder of the agent is not there', async () => {
    await readOnce(120);
    goOn(20);
    const away = join(userHome, 'away');
    renameSync(join(userHome, '.claude'), away);
    expect(await runRetentionCommand('apply')).toBe(0);
    await run(7);
    expect(eventDays()).toEqual([day(120)]);
    vi.mocked(process.stdout.write).mockClear();
    expect(await runRetentionCommand(undefined)).toBe(0);
    const said = printed();
    expect(said).toContain('Cleanup preview: 0 complete sessions');
    expect(said).toContain('1 session older than the limit stays');
    expect(said).toContain(`  ${id}\n`);
    withStore((store) => {
      const scope = { kind: 'retention', days: 90 } as const;
      expect(store.previewStorageDeletion(scope)).toMatchObject({ sessions: 0, kept: 1 });
      expect(store.retentionPreview(90, undefined, undefined, [id]).kept).toEqual([]);
      store.pinSession(id);
      expect(store.retentionPreview(90).kept).toEqual([]);
      store.pinSession(id, false);
    });
    renameSync(away, join(userHome, '.claude'));
    await run(1000);
    expect(eventDays()).toEqual([day(120), day(20)]);
  });

  describe('in a Claude folder that a setting names', () => {
    const extra = join(userHome, 'extra');
    const inside = (...parts: string[]) => join(extra, ...parts, `${providerSessionId}.jsonl`);
    afterEach(() => rmSync(extra, { recursive: true, force: true }));

    it('stays when its project folder was renamed, or while the folder is not there', async () => {
      vi.stubEnv('SALIDIUM_EXTRA_CLAUDE_DIRS', extra);
      await readOnce(120, inside('-repo-app'));
      goOn(20, inside('-repo-app'));
      renameSync(join(extra, '-repo-app'), join(extra, '-repo-renamed'));
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(eventDays()).toEqual([day(120)]);
      renameSync(extra, `${extra}-away`);
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(eventDays()).toEqual([day(120)]);
      renameSync(`${extra}-away`, extra);
      utimesSync(inside('-repo-renamed'), on(100), on(100));
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(eventDays()).toEqual([]);
    });

    it('goes with the folder that a tool made for one task and cleared away', async () => {
      vi.stubEnv('SALIDIUM_EXTRA_CLAUDE_DIRS', join(extra, 'task-*'));
      await readOnce(120, inside('task-1', 'projects', '-repo-app'));
      rmSync(join(extra, 'task-1'), { recursive: true });
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(eventDays()).toEqual([]);
    });
  });

  describe('in Codex', () => {
    const native = '00000000-0000-4000-8000-0000000000aa';
    const name = `rollout-2020-01-01T00-00-00-${native}.jsonl`;
    /** The old session, read to the third byte of a file that the agent went on writing to. */
    const inCodex = async (codexHome: string) => {
      const path = join(codexHome, 'sessions', '2020', '01', '01', name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'longer than what was read');
      utimesSync(path, on(20), on(20));
      addOldSession(`codex:${native}`);
      withStore((store) =>
        store.upsertSource({
          path,
          sessionId: `codex:${native}`,
          provider: 'codex',
          byteOffset: 3,
          lineNo: 1,
        }),
      );
      await runRetentionCommand('90');
      return path;
    };

    it('stays when it was archived after the last use', async () => {
      const codexHome = join(userHome, '.codex');
      const path = await inCodex(codexHome);
      const archived = join(codexHome, 'archived_sessions', name);
      mkdirSync(dirname(archived));
      renameSync(path, archived);
      expect(await runRetentionCommand('apply')).toBe(0);
      await startOnce();
      expect(hasOldSession(`codex:${native}`)).toBe(true);
      utimesSync(archived, on(100), on(100));
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(hasOldSession(`codex:${native}`)).toBe(false);
    });

    it('goes with the folder that a tool made for one task and cleared away', async () => {
      const tasks = join(userHome, 'tasks');
      await inCodex(join(tasks, 'task-1'));
      rmSync(join(tasks, 'task-1'), { recursive: true });
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(hasOldSession(`codex:${native}`)).toBe(true);
      vi.stubEnv('SALIDIUM_EXTRA_CODEX_HOMES', join(tasks, 'task-*'));
      renameSync(tasks, `${tasks}-away`);
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(hasOldSession(`codex:${native}`)).toBe(true);
      renameSync(`${tasks}-away`, tasks);
      expect(await runRetentionCommand('apply')).toBe(0);
      expect(hasOldSession(`codex:${native}`)).toBe(false);
    });
  });

  it('waits for the next start when it lies in a database that was used since', async () => {
    addOldSession();
    const database = join(home, 'agent.db');
    withStore((store) =>
      store.upsertSource({
        path: `${database}#old`,
        sessionId: 'codex:old',
        provider: 'codex',
        byteOffset: 3,
        lineNo: 3,
      }),
    );
    writeFileSync(database, 'x');
    await runRetentionCommand('90');
    expect(await runRetentionCommand('apply')).toBe(0);
    expect(printed()).toContain('1 session older than the limit stays');
    expect(hasOldSession()).toBe(true);
    utimesSync(database, on(100), on(100));
    expect(await runRetentionCommand('apply')).toBe(0);
    expect(hasOldSession()).toBe(false);
  });
});
