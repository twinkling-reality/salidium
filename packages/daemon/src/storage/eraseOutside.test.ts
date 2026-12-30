import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { type CanonicalEvent, StorageDeletionResultSchema } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { eraseOutsideStore } from './eraseOutside.ts';
import { claimHistory } from './historyClaim.ts';

const PLAIN = 'the plain words that stay';
const IDS = ['claude-code:a', 'claude-code:b', 'claude-code:c'];

const homes: string[] = [];
const daemons: DaemonHandle[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-forget-'));
  homes.push(home);
  return home;
}

describe('forgetting', () => {
  async function start(home: string): Promise<DaemonHandle> {
    const userHome = join(home, 'user');
    mkdirSync(userHome, { recursive: true });
    const daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    daemons.push(daemon);
    // The pass over stored history at the start empties the log too, and must not hide a removal
    // that does not.
    await expect.poll(() => phase(home)).toBe('done');
    return daemon;
  }

  function phase(home: string): string | undefined {
    const db = new DatabaseSync(join(home, 'salidium.db'), { readOnly: true });
    const row = db.prepare("SELECT value FROM meta WHERE key = 'history_cleaning'").get();
    db.close();
    return row && (JSON.parse(String(row.value)) as { phase: string }).phase;
  }

  function besides(home: string): void {
    const drift = join(home, 'engine', 'drift');
    mkdirSync(drift, { recursive: true });
    const db = new DatabaseSync(join(drift, 'drift.db'));
    db.exec(
      'PRAGMA journal_mode = WAL; CREATE TABLE session_attributions (session_id TEXT, title TEXT)',
    );
    for (const id of [...IDS, 'claude-code:new'])
      db.prepare('INSERT INTO session_attributions VALUES (?, ?)').run(id, `${PLAIN} ${id}`);
    db.close();
    mkdirSync(join(home, 'engine', 'snapshots', 'r', 'files'), { recursive: true });
    writeFileSync(join(home, 'engine', 'snapshots', 'r', 'files', 'a.ts'), PLAIN);
    mkdirSync(join(home, 'spool', 'pending'), { recursive: true });
    const aside = (name: string, session: string) =>
      writeFileSync(
        join(home, 'spool', 'pending', name),
        JSON.stringify({ session_id: session, prompt: PLAIN }),
      );
    aside('_1-1.ready.json.unattributed', 'new');
    aside('claude-code_1-2.ready.json.processing.oversized', 'unrelated');
    writeFileSync(join(home, 'salidium.db.optimizing-999999-1700000000000'), PLAIN);
  }

  /** Every file under the home that still holds the words. */
  function holders(home: string): string[] {
    return readdirSync(home, { recursive: true, encoding: 'utf8' })
      .filter((file) => statSync(join(home, file)).isFile())
      .filter((file) => readFileSync(join(home, file)).includes(PLAIN));
  }

  const events = (id: string) =>
    [
      { kind: 'session.started', cwd: '/repo' },
      { kind: 'turn.started', turnId: 't1', prompt: PLAIN },
      { kind: 'agent.message', text: PLAIN, phase: 'commentary' },
    ].map((event, n) => ({
      ...event,
      id: `${id}#${n}`,
      sessionId: id,
      provider: 'claude-code',
      ts: '2026-08-18T00:00:00.000Z',
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
    })) as unknown as CanonicalEvent[];

  it('leaves nothing of one session in any file, and nothing of any after forgetting all', async () => {
    const home = newHome();
    besides(home);
    const daemon = await start(home);
    // The copy an interrupted optimization left is gone at the start already.
    expect(existsSync(join(home, 'salidium.db.optimizing-999999-1700000000000'))).toBe(false);
    for (const id of ['claude-code:new', 'claude-code:a'])
      daemon.registry.ingest(id, events(id), { cwd: '/repo' });
    daemon.registry.flushAll();
    expect(holders(home)).toContain('salidium.db-wal');

    daemon.registry.forget('claude-code:new');
    const drift = () => {
      const db = new DatabaseSync(join(home, 'engine', 'drift', 'drift.db'), { readOnly: true });
      const rows = db.prepare('SELECT session_id FROM session_attributions').all();
      db.close();
      return rows.map((row) => row.session_id);
    };
    expect(drift()).toEqual(IDS);
    expect(existsSync(join(home, 'spool/pending/_1-1.ready.json.unattributed'))).toBe(false);
    expect(
      existsSync(join(home, 'spool/pending/claude-code_1-2.ready.json.processing.oversized')),
    ).toBe(true);

    const deleted = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/storage/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: { kind: 'all' } }),
    });
    expect(deleted.status).toBe(200);
    expect(holders(home)).toEqual([]);
    expect(drift()).toEqual([]);
  });

  it('answers what it had to leave, and removes the rest', async () => {
    const home = newHome();
    const daemon = await start(home);
    const pending = join(home, 'spool', 'pending');
    // A folder stands for whatever cannot be removed, and comes first.
    mkdirSync(join(pending, '_1-1.ready.json.unattributed'), { recursive: true });
    writeFileSync(join(pending, '_1-2.ready.json.unattributed'), `new ${PLAIN}`);
    writeFileSync(join(pending, '_1-3.ready.json.unattributed'), PLAIN);
    daemon.registry.ingest('claude-code:new', events('claude-code:new'), { cwd: '/repo' });

    const remove = async (scope: object) => {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/operations/storage/delete`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope }),
        },
      );
      expect(response.status).toBe(200);
      return StorageDeletionResultSchema.parse(await response.json());
    };
    const left = [
      expect.stringMatching(
        /^hook payloads set aside in spool\/pending: .*unattributed \(it is a folder, \w+\)$/,
      ),
    ];
    const one = await remove({ kind: 'session', sessionId: 'claude-code:new' });
    expect(one).toMatchObject({ removedSessions: 1, leftBehind: left });
    expect(holders(home)).toEqual(['spool/pending/_1-3.ready.json.unattributed']);
    expect((await remove({ kind: 'all' })).leftBehind).toEqual(left);
    expect(holders(home)).toEqual([]);

    rmSync(join(pending, '_1-1.ready.json.unattributed'), { recursive: true });
    expect(await remove({ kind: 'all' })).not.toHaveProperty('leftBehind');
  });

  it('leaves no conversation that was written for another agent', () => {
    const home = newHome();
    const file = join('asked', 'a-question', 'conversation.txt');
    const written = () => {
      mkdirSync(join(home, 'asked', 'a-question'), { recursive: true });
      writeFileSync(join(home, file), PLAIN);
    };
    written();
    // The daemon that answers a question about another session goes on with it.
    const release = claimHistory(home);
    expect(eraseOutsideStore(home, IDS).problems).toEqual([]);
    expect(holders(home)).toEqual([file]);
    eraseOutsideStore(home, 'all');
    expect(holders(home)).toEqual([]);
    written();
    release?.();
    // Without a daemon nobody asks, and a killed one left it.
    eraseOutsideStore(home, IDS);
    expect(holders(home)).toEqual([]);
  });

  it('erases legacy spools, stale pending envelopes, and drift_snapshots while sparing newer hooks', () => {
    const home = newHome();
    const drift = join(home, 'engine', 'drift');
    mkdirSync(drift, { recursive: true });
    const db = new DatabaseSync(join(drift, 'drift.db'));
    db.exec(
      'CREATE TABLE session_attributions (session_id TEXT); CREATE TABLE drift_snapshots (id INTEGER PRIMARY KEY, session_id TEXT, top_hotspots_json TEXT);',
    );
    db.prepare('INSERT INTO session_attributions VALUES (?)').run('claude-code:a');
    db.prepare('INSERT INTO session_attributions VALUES (?)').run('claude-code:b');
    db.prepare('INSERT INTO drift_snapshots (session_id, top_hotspots_json) VALUES (?, ?)').run(
      'claude-code:a',
      '["a.ts"]',
    );
    db.prepare('INSERT INTO drift_snapshots (session_id, top_hotspots_json) VALUES (?, ?)').run(
      'claude-code:b',
      '["b.ts"]',
    );
    db.close();

    const spool = join(home, 'spool');
    const pending = join(spool, 'pending');
    mkdirSync(pending, { recursive: true });
    writeFileSync(join(spool, 'claude-code.20261201.jsonl'), PLAIN);
    writeFileSync(join(spool, 'claude-code.20261202.jsonl.processing'), PLAIN);
    writeFileSync(join(pending, 'claude-code_run1.ready.json.processing'), PLAIN);
    writeFileSync(join(pending, 'opencode_run2.ready.json'), PLAIN);
    writeFileSync(join(pending, '.quota-lock'), '1234\n');
    const newerHook = join(pending, 'claude-code_run3.ready.json');
    writeFileSync(newerHook, 'brand new');

    const cutoffMs = Date.now() - 10_000;
    const oldDate = new Date(cutoffMs - 10_000);
    for (const file of [
      join(spool, 'claude-code.20261201.jsonl'),
      join(spool, 'claude-code.20261202.jsonl.processing'),
      join(pending, 'claude-code_run1.ready.json.processing'),
      join(pending, 'opencode_run2.ready.json'),
    ])
      utimesSync(file, oldDate, oldDate);

    // Single-session forget removes that session's drift_snapshots row too.
    eraseOutsideStore(home, ['claude-code:a']);
    const afterOne = new DatabaseSync(join(drift, 'drift.db'), { readOnly: true });
    expect(afterOne.prepare('SELECT session_id FROM drift_snapshots').all()).toEqual([
      { session_id: 'claude-code:b' },
    ]);
    afterOne.close();

    // Full erase removes legacy spools, stale/disabled envelopes, and remaining drift_snapshots,
    // while keeping quota lock metadata and envelopes newer than the deletion snapshot.
    const erased = eraseOutsideStore(home, 'all', { beforeMs: cutoffMs });
    expect(erased.problems).toEqual([]);
    expect(existsSync(join(spool, 'claude-code.20261201.jsonl'))).toBe(false);
    expect(existsSync(join(spool, 'claude-code.20261202.jsonl.processing'))).toBe(false);
    expect(existsSync(join(pending, 'claude-code_run1.ready.json.processing'))).toBe(false);
    expect(existsSync(join(pending, 'opencode_run2.ready.json'))).toBe(false);
    expect(existsSync(join(pending, '.quota-lock'))).toBe(true);
    expect(existsSync(newerHook)).toBe(true);

    const afterAll = new DatabaseSync(join(drift, 'drift.db'), { readOnly: true });
    expect(afterAll.prepare('SELECT session_id FROM drift_snapshots').all()).toEqual([]);
    expect(afterAll.prepare('SELECT session_id FROM session_attributions').all()).toEqual([]);
    afterAll.close();
  });

  it('compares sub-millisecond mtimeMs and skips symlinks in eraseOutsideStore', () => {
    const home = newHome();
    const spool = join(home, 'spool');
    const pending = join(spool, 'pending');
    const targetDir = join(home, 'outside');
    mkdirSync(pending, { recursive: true });
    mkdirSync(targetDir, { recursive: true });

    const subMsPending = join(pending, 'claude-code_subms.ready.json');
    const subMsLegacy = join(spool, 'claude-code.subms.jsonl');
    writeFileSync(subMsPending, PLAIN);
    writeFileSync(subMsLegacy, PLAIN);
    utimesSync(subMsPending, 1700000000.5008, 1700000000.5008);
    utimesSync(subMsLegacy, 1700000000.5008, 1700000000.5008);
    const actualPendingMs = statSync(subMsPending).mtimeMs;
    const actualLegacyMs = statSync(subMsLegacy).mtimeMs;
    const cutoffMs = 1700000000500.1;

    const oldTarget = join(targetDir, 'target.txt');
    writeFileSync(oldTarget, PLAIN);
    utimesSync(oldTarget, new Date(1700000000000), new Date(1700000000000));
    const pendingLink = join(pending, 'claude-code_link.ready.json');
    const legacyLink = join(spool, 'claude-code.link.jsonl');
    symlinkSync(oldTarget, pendingLink);
    symlinkSync(oldTarget, legacyLink);

    expect(actualPendingMs).toBeGreaterThan(cutoffMs);
    expect(Math.floor(actualPendingMs)).toBeLessThan(cutoffMs);
    expect(actualLegacyMs).toBeGreaterThan(cutoffMs);
    expect(Math.floor(actualLegacyMs)).toBeLessThan(cutoffMs);

    const erased = eraseOutsideStore(home, 'all', { beforeMs: cutoffMs });
    expect(erased.problems).toEqual([]);
    expect(erased.payloads).toBe(0);
    expect(existsSync(subMsPending)).toBe(true);
    expect(existsSync(subMsLegacy)).toBe(true);
    expect(existsSync(pendingLink)).toBe(true);
    expect(existsSync(legacyLink)).toBe(true);
    expect(existsSync(oldTarget)).toBe(true);
  });

  it('empties the log as soon as a reader lets go of it', async () => {
    const home = newHome();
    const daemon = await start(home);
    daemon.registry.ingest('claude-code:new', events('claude-code:new'), { cwd: '/repo' });
    daemon.registry.flushAll();
    const reader = new DatabaseSync(join(home, 'salidium.db'), { readOnly: true });
    reader.exec('BEGIN');
    reader.prepare('SELECT COUNT(*) FROM events').get();
    daemon.registry.forget('claude-code:new');
    expect(holders(home)).not.toEqual([]);
    reader.exec('COMMIT');
    reader.close();
    await expect.poll(() => holders(home), { timeout: 4500, interval: 100 }).toEqual([]);
  });
});
