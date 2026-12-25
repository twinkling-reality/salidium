import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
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
    const left = [expect.stringMatching(/^hook payloads set aside in spool\/pending \(\w+\)$/)];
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
