import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { formatBytes } from '@salidium/core';
import {
  claimHistory,
  type DaemonJson,
  readDaemonJson,
  readOperationalConfig,
  SqliteStore,
  startDaemon,
} from '@salidium/daemon';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-retention-command-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runForgetCommand, runPinCommand, runRetentionCommand, runStorageCommand } = await import(
  './ingest.ts'
);
const { runConfigCommand, runExplanationsCommand } = await import('./service.ts');
const { changeLiveConfig } = await import('./shared.ts');

const userHome = mkdtempSync(join(tmpdir(), 'salidium-retention-user-'));
const db = join(home, 'salidium.db');
let output = '';

beforeEach(() => {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  output = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});
afterAll(() => {
  delete process.env.SALIDIUM_HOME;
  rmSync(userHome, { recursive: true, force: true });
});

/** One start and stop, as a person's next login would do. Returns the policy it ran with. */
async function startOnce(reset?: 'retention.days' | 'all') {
  const daemon = await startDaemon({
    home,
    userHome,
    port: 0,
    providers: [],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
  try {
    if (reset) {
      const query = reset === 'all' ? '' : `?key=${reset}`;
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/operations/config${query}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${daemon.token}` } },
      );
      expect(response.status).toBe(200);
    }
  } finally {
    await daemon.stop();
  }
  const store = new SqliteStore(db, { readOnly: true });
  try {
    return store.retentionPolicy();
  } finally {
    store.close();
  }
}

describe('the size of the store', () => {
  it('is the same in every command while the write log holds recent work', async () => {
    const store = new SqliteStore(db);
    try {
      const onDisk = formatBytes(statSync(db).size + statSync(`${db}-wal`).size);
      await runRetentionCommand(undefined);
      expect(output).toContain(`Store: ${onDisk}\n`);

      output = '';
      const show = { assumeYes: false, json: false, quiet: false };
      await runStorageCommand(undefined, [], show);
      expect(output).toContain(`Total on disk: ${onDisk} · `);

      output = '';
      await runStorageCommand('composition', [], show);
      expect(output).toMatch(
        new RegExp(
          `The store takes ${onDisk} on disk: its write log, .+ now, repeats recent changes`,
        ),
      );
    } finally {
      store.close();
    }
  });
});

describe('the copies of source code', () => {
  const show = { assumeYes: false, json: false, quiet: false };
  const copy = (path: string, bytes: number) => {
    const file = join(home, 'engine', path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, Buffer.alloc(bytes));
  };

  it('count in the size on disk, with a line of their own', async () => {
    new SqliteStore(db).close();
    const store = statSync(db).size;
    await runStorageCommand(undefined, [], show);
    expect(output).toContain(`Total on disk: ${formatBytes(store)} · `);
    expect(output).not.toMatch(/copies/i);

    copy('snapshots/0123456789abcdef/c1/blobs.pack', 30_000_000);
    copy('remote/r1/a.ts', 12_000_000);
    output = '';
    await runStorageCommand(undefined, [], show);
    expect(output).toContain(`Total on disk: ${formatBytes(store + 42_000_000)} · `);
    expect(output).toContain('Copies of source code: 42.0 MB\n');

    output = '';
    await runStorageCommand('composition', [], show);
    expect(output).toMatch(new RegExp(`^On this computer: ${formatBytes(store + 42_000_000)}\n`));
    expect(output).toMatch(/^ {2}Copies of source code +42\.0 MB$/m);
  });

  it('are named when no session was ever recorded', async () => {
    copy('snapshots/0123456789abcdef/c1/blobs.pack', 30_000_000);
    expect(await runStorageCommand(undefined, [], show)).toBe(0);
    expect(output).toBe('No sessions are recorded.\nCopies of source code: 30.0 MB\n');
  });
});

describe('storage forget --all', () => {
  it.each(['running', 'stopped'])('names what it could not remove, %s', async (state) => {
    await startOnce();
    // A folder stands for whatever cannot be removed.
    mkdirSync(join(home, 'spool/pending/_1.ready.json.unattributed'), { recursive: true });
    let errors = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    const daemon =
      state === 'running'
        ? await startDaemon({
            home,
            userHome,
            port: 0,
            providers: [],
            gitEnrichment: false,
            historyDays: 0,
            logLevel: 'silent',
          })
        : undefined;
    try {
      const forget = (json: boolean) =>
        runStorageCommand('forget', ['--all'], { assumeYes: true, json, quiet: false });
      expect(await forget(false)).toBe(1);
      expect(errors).toMatch(
        /^Not removed: hook payloads set aside in spool\/pending: \/.*unattributed \(it is a folder, ERR_FS_EISDIR\)\.\n$/,
      );
      output = '';
      expect(await forget(true)).toBe(1);
      expect(JSON.parse(output)).toMatchObject({
        leftBehind: [expect.stringContaining('hook payloads set aside')],
      });
    } finally {
      await daemon?.stop();
    }
  });
});

describe('one session, by its id', () => {
  it('is pinned and forgotten also while Salidium runs', async () => {
    await startOnce();
    const id = 'claude-code:one';
    const before = new SqliteStore(db);
    for (const name of [id, 'claude-code:other'])
      before.upsertSession({
        id: name,
        provider: 'claude-code',
        providerSessionId: name.slice(12),
        cwd: '/repo',
        title: 'Rotate the keys',
        status: 'ended',
        lastEventAt: '2026-08-18T00:00:00.000Z',
        latestSeq: 0,
        counts: {},
      } as never);
    before.close();
    // A folder stands for whatever cannot be removed.
    mkdirSync(join(home, 'spool/pending/_1.ready.json.unattributed'), { recursive: true });
    const kept = () => {
      const store = new SqliteStore(db, { readOnly: true });
      try {
        const known = [id, 'claude-code:other'].filter((name) => store.getSession(name));
        return { known, pinned: store.pinnedSessionIds() };
      } finally {
        store.close();
      }
    };
    let errors = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    try {
      expect(await runPinCommand('pin', id)).toBe(0);
      expect(kept().pinned).toEqual([id]);
      expect(await runPinCommand('unpin', id)).toBe(0);
      expect(kept().pinned).toEqual([]);
      expect(await runPinCommand('pin', 'claude-code:none')).toBe(1);

      expect(await runForgetCommand('claude-code:none', true)).toBe(1);
      expect(await runForgetCommand(id, false)).toBe(2);
      expect(kept().known).toHaveLength(2);
      errors = '';
      expect(await runForgetCommand(id, true)).toBe(1);
      expect(kept().known).toEqual(['claude-code:other']);
      expect(output).toContain(`Forgot ${id}.`);
      expect(errors).toMatch(/^Not removed: hook payloads set aside/);
    } finally {
      await daemon.stop();
    }
  });
});

describe('a deletion whose answer does not arrive', () => {
  it.each(['one session', 'all'])('says that it is not confirmed, %s', async (what) => {
    await startOnce();
    const id = 'claude-code:one';
    const before = new SqliteStore(db);
    before.upsertSession({
      id,
      provider: 'claude-code',
      providerSessionId: 'one',
      cwd: '/repo',
      title: 'Rotate the keys',
      status: 'ended',
      lastEventAt: '2026-08-18T00:00:00.000Z',
      latestSeq: 0,
      counts: {},
    } as never);
    before.close();
    let errors = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    const real = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const response = await real(url, init);
      if (init?.method !== 'DELETE' && !String(url).endsWith('/storage/delete')) return response;
      expect(response.status).toBe(200);
      throw new TypeError('fetch failed');
    });
    try {
      if (what === 'all') {
        const options = { assumeYes: true, json: false, quiet: false };
        expect(await runStorageCommand('forget', ['--all'], options)).toBe(1);
        expect(errors).toMatch(/^Salidium did not confirm that it forgot the sessions/);
        expect(errors).toContain('`npx salidium storage` shows what is stored now');
      } else {
        expect(await runForgetCommand(id, true)).toBe(1);
        expect(errors).toMatch(/^Salidium did not confirm that it forgot claude-code:one/);
        // The advice that it gives has to be true.
        errors = '';
        expect(await runForgetCommand(id, true)).toBe(1);
        expect(errors).toContain('no session');
      }
      expect(output).not.toContain('Forgot');
    } finally {
      await daemon.stop();
    }
  });
});

describe('a deletion that Salidium cannot do', () => {
  it.each(['one session', 'all'])('says why, %s', async (what) => {
    await startOnce();
    const id = 'claude-code:one';
    const before = new SqliteStore(db);
    before.upsertSession({
      id,
      provider: 'claude-code',
      providerSessionId: 'one',
      cwd: '/repo',
      title: 'Rotate the keys',
      status: 'ended',
      lastEventAt: '2026-08-18T00:00:00.000Z',
      latestSeq: 0,
      counts: {},
    } as never);
    before.close();
    let errors = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    const full = () => {
      throw new Error('database or disk is full');
    };
    vi.spyOn(SqliteStore.prototype, 'applyStorageDeletion').mockImplementation(full);
    vi.spyOn(SqliteStore.prototype, 'forgetSession').mockImplementation(full);
    try {
      const options = { assumeYes: true, json: false, quiet: false };
      const code =
        what === 'all'
          ? await runStorageCommand('forget', ['--all'], options)
          : await runForgetCommand(id, true);
      expect(code).toBe(1);
      expect(errors).toMatch(/^daemon refused .*: database or disk is full(\.|\n$)/);
      if (what === 'all')
        expect(errors).toMatch(
          /full\. .*Free some space on the disk, .* the same command again\.\n$/,
        );
    } finally {
      await daemon.stop();
    }
  });
});

describe('a deletion while another process works on the history', () => {
  it('is refused, and works after that', async () => {
    await startOnce();
    let errors = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    const all = () =>
      runStorageCommand('forget', ['--all'], { assumeYes: true, json: false, quiet: false });
    const release = claimHistory(home);
    try {
      expect(await all()).toBe(2);
      expect(errors).toMatch(/another Salidium process( \(\d+\))? is using the history/);
      expect(await runForgetCommand('claude-code:a', true)).toBe(2);
      expect(await runRetentionCommand('apply')).toBe(2);
    } finally {
      release?.();
    }
    expect(await all()).toBe(0);
  });
});

describe('a limit set while Salidium runs', () => {
  it('is taken by the running daemon, which cleaning up is not', async () => {
    let errors = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    try {
      expect(await runRetentionCommand('90'), errors).toBe(0);
      expect(output).toContain('Policy: 90 days\n');
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/config`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      expect(await response.json()).toMatchObject({
        values: { retention: { days: { value: 90 } } },
      });
      output = '';
      expect(await runRetentionCommand('forever')).toBe(0);
      expect(output).toContain('Policy: forever\n');

      expect(await runRetentionCommand('45')).toBe(2);
      expect(errors).toBe('retention must be forever, 30, 90, or 365 days\n');
      expect(await runRetentionCommand('compact')).toBe(2);
      expect(await runRetentionCommand('apply')).toBe(2);
      expect(readOperationalConfig(home).stored.settings.retention).toEqual({ days: 'forever' });
    } finally {
      await daemon.stop();
    }
  });
});

describe('a change that a busy Salidium has not answered yet', () => {
  /** Everything goes through at once, only the answer to the change is late. */
  const withSlowDaemon = async (run: (running: DaemonJson) => Promise<void>) => {
    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    const slow = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const { host: _, ...headers } = request.headers;
      const answer = await fetch(`http://127.0.0.1:${daemon.port}${request.url}`, {
        method: request.method ?? 'GET',
        headers: headers as Record<string, string>,
        ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
      });
      if (request.method === 'PUT') await sleep(600);
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(await answer.text());
    });
    try {
      await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
      const { port } = slow.address() as AddressInfo;
      const running = readDaemonJson(home);
      if (!running) throw new Error('no daemon');
      await run({ ...running, port });
    } finally {
      slow.closeAllConnections();
      slow.close();
      await daemon.stop();
    }
  };

  it('is said to be made perhaps, not to have failed', () =>
    withSlowDaemon(async (running) => {
      await expect(changeLiveConfig(running, { retention: { days: 30 } }, 200)).rejects.toThrow(
        'Salidium is busy and has not answered yet, so the change may be made already. `npx salidium config show` says what is set.',
      );
      expect(readOperationalConfig(home).stored.settings.retention).toEqual({ days: 30 });
    }));

  it('is not called unchanged when it is about explanations', () =>
    withSlowDaemon(async (running) => {
      let errors = '';
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        errors += String(chunk);
        return true;
      });
      writeFileSync(join(home, 'daemon.json'), JSON.stringify(running), { mode: 0o600 });
      expect(await runExplanationsCommand('each-reply', 200)).toBe(1);
      expect(errors).toBe(
        'Salidium is busy and has not answered yet, so the change may be made already. `npx salidium explanations` says what is set.\n',
      );
    }));
});

describe('a setting with a value it does not take', () => {
  const refused = async (key: string, value: string) => {
    let errors = '';
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      errors += String(chunk);
      return true;
    });
    const status = await runConfigCommand('set', [key, value], { json: false, quiet: true });
    spy.mockRestore();
    return status === 0 ? '' : errors;
  };

  it.each([
    ['history.days', ['0', '400'], ['-1', 'x'], 'a whole number, 0 or more'],
    ['retention.days', ['forever', '365'], ['45', 'never'], 'forever, 30, 90, or 365'],
    ['git.enabled', ['true', 'false'], ['maybe'], 'true or false'],
    [
      'providers.enabled',
      ['none', 'claude-code,codex', '["codex"]'],
      ['foo', '['],
      'agents with commas between them, such as claude-code,codex, or none',
    ],
    ['explainer.cadence', ['off', 'session', 'turn'], ['often'], 'off, session, or turn'],
    [
      'explainer.backend',
      ['auto', 'claude', 'codex', 'ollama'],
      ['gpt'],
      'auto, claude, codex, or ollama',
    ],
    [
      'explainer.model',
      ['default', 'm'.repeat(120)],
      ['m'.repeat(121)],
      'a model name of up to 120 characters, or default',
    ],
    ['health.sampleIntervalSeconds', ['5', '300'], ['4', '301'], 'a whole number from 5 to 300'],
    ['health.historyMinutes', ['15', '1440'], ['14', '1441'], 'a whole number from 15 to 1440'],
    ['alerts.queueAgeMinutes', ['1', '10080'], ['0', '10081'], 'a whole number from 1 to 10080'],
    [
      'alerts.queueGrowthFiles',
      ['1', '1000000'],
      ['0', '1000001'],
      'a whole number from 1 to 1000000',
    ],
    [
      'alerts.databaseSizeBytes',
      ['1048576'],
      ['1048575', '5 GB'],
      'a whole number, 1048576 or more',
    ],
    ['alerts.cooldownMinutes', ['1', '10080'], ['0', '10081'], 'a whole number from 1 to 10080'],
    ['alerts.nativeNotifications', ['true', 'false'], ['on'], 'true or false'],
    ['ui.operationsDetail', ['summary', 'expanded'], ['all'], 'summary or expanded'],
  ])('%s says what it takes', async (key, good, bad, takes) => {
    for (const value of good) expect(await refused(key, value), value).toBe('');
    const before = readOperationalConfig(home).stored;
    for (const value of bad)
      expect(await refused(key, value), value).toBe(
        `${key} takes ${takes}. Nothing was changed.\n`,
      );
    expect(readOperationalConfig(home).stored).toEqual(before);
  });

  it('says the same while Salidium runs', async () => {
    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    try {
      expect(await refused('retention.days', '45')).toBe(
        'retention.days takes forever, 30, 90, or 365. Nothing was changed.\n',
      );
    } finally {
      await daemon.stop();
    }
  });
});

describe('the retention policy across a restart', () => {
  it('keeps a limit chosen from the command line', async () => {
    await startOnce();
    expect(await runRetentionCommand('90')).toBe(0);
    expect(await startOnce()).toBe(90);
    expect(await runRetentionCommand('30')).toBe(0);
    expect(await startOnce()).toBe(30);
  });

  it('keeps history forever once the command has said so', async () => {
    await startOnce();
    await runRetentionCommand('90');
    await startOnce();

    expect(await runRetentionCommand('forever')).toBe(0);
    expect(output).toContain('Session history is kept forever.');
    expect(await startOnce()).toBe('forever');
    output = '';
    await runRetentionCommand(undefined);
    expect(output).toContain('Policy: forever');
  });

  it.each(['retention.days', 'all'] as const)(
    'turns deletion off when %s is reset, stopped or running',
    async (scope) => {
      for (const running of [false, true]) {
        await startOnce();
        await runRetentionCommand('30');
        expect(await startOnce()).toBe(30);

        if (running) expect(await startOnce(scope)).toBe('forever');
        else {
          const keys = scope === 'all' ? [] : [scope];
          expect(await runConfigCommand('reset', keys, { json: false, quiet: true })).toBe(0);
        }
        expect(await startOnce()).toBe('forever');
        expect(readOperationalConfig(home).stored.settings.retention).toBeUndefined();
      }
    },
  );

  it('leaves the limit in place when another setting is reset', async () => {
    await startOnce();
    await runRetentionCommand('30');
    expect(await runConfigCommand('reset', ['git.enabled'], { json: false, quiet: true })).toBe(0);
    expect(await startOnce()).toBe(30);
  });

  it('rejects --dry-run before changing retention, storage, or sessions', async () => {
    await startOnce();
    const stderr: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });
    expect(await runRetentionCommand('30', ['retention', '30', '--dry-run'])).toBe(2);
    expect(await runRetentionCommand('apply', ['retention', 'apply', '--dry-run'])).toBe(2);
    expect(
      await runStorageCommand('forget', ['--all', '--yes', '--dry-run'], {
        assumeYes: true,
        json: false,
        quiet: false,
      }),
    ).toBe(2);
    expect(
      await runStorageCommand('compact', ['--dry-run'], {
        assumeYes: false,
        json: false,
        quiet: false,
      }),
    ).toBe(2);
    expect(await runForgetCommand('claude-code:missing', true, ['forget', 'x', '--dry-run'])).toBe(
      2,
    );
    expect(stderr.join('')).toContain('--dry-run');
  });

  it('warns when two retention limits conflict on read and apply', async () => {
    const store = new SqliteStore(db);
    store.setRetentionPolicy(30);
    store.close();
    // Simulate a 0.9.0 config file holding another key (no retention.days -> default forever).
    writeFileSync(
      join(home, 'operations-config.json'),
      JSON.stringify({
        version: 1,
        revision: 1,
        updatedAt: '2026-12-27T00:00:00.000Z',
        settings: { history: { days: 90 } },
      }),
    );
    expect(await runRetentionCommand(undefined)).toBe(0);
    expect(output).toContain('two retention limits');
    expect(output).toContain('30 days');
    expect(output).toContain('forever');

    output = '';
    expect(await runRetentionCommand('apply')).toBe(0);
    expect(output).toContain('two retention limits');
    expect(output).toContain('forever');
  });
});
