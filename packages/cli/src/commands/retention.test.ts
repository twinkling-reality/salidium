import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatBytes } from '@salidium/core';
import { claimHistory, readOperationalConfig, SqliteStore, startDaemon } from '@salidium/daemon';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-retention-command-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runForgetCommand, runRetentionCommand, runStorageCommand } = await import('./ingest.ts');
const { runConfigCommand } = await import('./service.ts');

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
      expect(await forget(false)).toBe(0);
      expect(errors).toMatch(
        /^Not removed: hook payloads set aside in spool\/pending \(\w+\)\.\n$/,
      );
      output = '';
      expect(await forget(true)).toBe(0);
      expect(JSON.parse(output)).toMatchObject({
        leftBehind: [expect.stringContaining('hook payloads set aside')],
      });
    } finally {
      await daemon?.stop();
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
});
