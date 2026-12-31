import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  readOperationalConfig,
  SqliteStore,
  startDaemon,
  updateOperationalConfig,
} from '@salidium/daemon';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-retention-attack-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runRetentionCommand } = await import('./ingest.ts');
const { runConfigCommand } = await import('./service.ts');

const userHome = mkdtempSync(join(tmpdir(), 'salidium-retention-attack-user-'));
const db = join(home, 'salidium.db');
const config = join(home, 'operations-config.json');
const previous = join(home, 'operations-config.previous.json');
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

const start = () =>
  startDaemon({
    home,
    userHome,
    port: 0,
    providers: [],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
function withStore<T>(run: (store: SqliteStore) => T): T {
  const store = new SqliteStore(db);
  try {
    return run(store);
  } finally {
    store.close();
  }
}
const policy = () => withStore((store) => store.retentionPolicy());
async function startOnce() {
  await (await start()).stop();
  return policy();
}
/** What 0.9.0 does. It knows nothing of the mark that a limit came from the file. */
const old = {
  retention: (days: 'forever' | 30 | 90 | 365) =>
    withStore((store) => store.setRetentionPolicy(days)),
  configSet: (days: 'forever' | 30 | 90 | 365) => {
    updateOperationalConfig(home, { retention: { days } });
    withStore((store) => store.setRetentionPolicy(days));
  },
  start: () => {
    const days = readOperationalConfig(home).stored.settings.retention?.days;
    if (days !== undefined) withStore((store) => store.setRetentionPolicy(days));
  },
};
const file = () => readOperationalConfig(home).stored.settings.retention?.days;

describe('history deleted against a choice', () => {
  it('keeps forever that 0.9.0 wrote when the new version had agreed on forever before', async () => {
    // New version, back to 0.9.0, a limit is tried there and taken back, and the new version again.
    expect(await startOnce()).toBe('forever');
    old.configSet(30);
    old.start();
    old.retention('forever');
    expect(await startOnce()).toBe('forever');
  });

  it.each([
    ['30 then forever', [30, 'forever'] as const, 'forever'],
    ['90 then 365', [90, 365] as const, 365],
  ])('keeps the longer limit after 0.9.0 wrote it: %s', async (_name, [first, second], result) => {
    await startOnce();
    await runRetentionCommand(String(first));
    await startOnce();
    old.start();
    old.retention(second);
    expect(await startOnce()).toBe(result);
    expect(file()).toBe(result);
  });

  it('keeps forever when both files are damaged, across changes to another setting', async () => {
    await startOnce();
    await runRetentionCommand('30');
    await runRetentionCommand('forever');
    writeFileSync(config, '{"version":1,');
    writeFileSync(previous, '{');
    expect(await startOnce()).toBe('forever');
    expect(await runConfigCommand('set', ['history.days', '5'], quiet)).toBe(0);
    expect(await startOnce()).toBe('forever');
  });

  it('keeps forever when the file is damaged and another setting is changed while running', async () => {
    await startOnce();
    await runRetentionCommand('30');
    await startOnce();
    await runRetentionCommand('forever');
    writeFileSync(config, readFileSync(config, 'utf8').slice(0, 30));
    const daemon = await start();
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ history: { days: 3 } }),
    });
    expect(response.status).toBe(200);
    await daemon.stop();
    expect(policy()).toBe('forever');
    expect(await startOnce()).toBe('forever');
  });

  it('keeps forever when only the older copy of the file is left', async () => {
    await startOnce();
    await runRetentionCommand('30');
    await runRetentionCommand('forever');
    expect(existsSync(previous)).toBe(true);
    rmSync(config);
    expect(await startOnce()).toBe('forever');
  });

  it('keeps forever of the file when the mark in the store is missing', async () => {
    await startOnce();
    await runRetentionCommand('forever');
    const raw = new DatabaseSync(db);
    raw.exec("DELETE FROM meta WHERE key LIKE 'retention%'");
    raw.close();
    expect(await startOnce()).toBe('forever');
  });
});

describe('history kept against a choice', () => {
  it.each(['forever', '365', '90'])('applies 30 days after %s', async (before) => {
    await startOnce();
    await runRetentionCommand(before);
    await startOnce();
    expect(await runRetentionCommand('30')).toBe(0);
    expect([await startOnce(), file()]).toEqual([30, 30]);
    expect(await startOnce()).toBe(30);
  });

  it('applies 30 days after forever with a damaged file, both by command and by setting', async () => {
    await startOnce();
    await runRetentionCommand('forever');
    writeFileSync(config, '{');
    expect(await runRetentionCommand('30')).toBe(0);
    expect(await startOnce()).toBe(30);
    await runRetentionCommand('forever');
    writeFileSync(config, '{');
    expect(await runConfigCommand('set', ['retention.days', '30'], quiet)).toBe(0);
    expect(await startOnce()).toBe(30);
  });

  it('applies 30 days that the running daemon was told, with a second daemon on the home', async () => {
    await startOnce();
    await runRetentionCommand('forever');
    const [first, second] = [await start(), await start()];
    try {
      const response = await fetch(`http://127.0.0.1:${first.port}/api/operations/config`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${first.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ retention: { days: 30 } }),
      });
      expect(response.status).toBe(200);
      const other = await fetch(`http://127.0.0.1:${second.port}/api/operations/config`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${second.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ history: { days: 4 } }),
      });
      expect(other.status).toBe(200);
      expect(policy()).toBe(30);
    } finally {
      await second.stop();
      await first.stop();
    }
    expect(await startOnce()).toBe(30);
  });

  it('returns to forever on reset and stays there, also after 0.9.0', async () => {
    await startOnce();
    await runRetentionCommand('30');
    await startOnce();
    expect(await runConfigCommand('reset', ['retention.days'], quiet)).toBe(0);
    expect(await startOnce()).toBe('forever');
    old.start();
    expect(await startOnce()).toBe('forever');
  });

  it('applies the shorter limit that 0.9.0 wrote to both places', async () => {
    await startOnce();
    await runRetentionCommand('forever');
    await startOnce();
    old.configSet(30);
    old.start();
    expect(await startOnce()).toBe(30);
  });

  it('applies the file repaired by hand after damage', async () => {
    await startOnce();
    await runRetentionCommand('90');
    copyFileSync(config, `${config}.kept`);
    writeFileSync(config, '{');
    expect(await startOnce()).toBe(90);
    writeFileSync(config, readFileSync(`${config}.kept`, 'utf8').replace('90', '30'));
    expect(await startOnce()).toBe(30);
  });
});
