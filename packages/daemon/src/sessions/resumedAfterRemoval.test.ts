import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { buildSyntheticTranscript } from '@salidium/adapter-claude-code/testing';
import type { RunState } from '@salidium/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { readCollectionGapLedger } from '../ingest/collectionGaps.ts';
import { TranscriptTailer } from '../ingest/transcriptTailer.ts';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionRegistry } from './sessionRegistry.ts';

const { sessionId: providerSessionId, lines } = buildSyntheticTranscript({ cwd: '/repo/app' });
const sessionId = `claude-code:${providerSessionId}`;
const before = `${lines.join('\n')}\n`;
/** The same work done again four months later in the same session: new ids, new times. */
const after = before
  .replaceAll('2026-08-16T', '2026-12-20T')
  .replaceAll('aaaaaaaa-', 'bbbbbbbb-')
  .replaceAll('toolu_01', 'toolu_02')
  .replaceAll('"uuid":"', '"uuid":"later-')
  .replaceAll('"parentUuid":"', '"parentUuid":"later-')
  .replaceAll('"msg_', '"msg_later_');

/** Lines before this one belong to the part that was removed. */
let oldLines = 0;
let tmp: string;
let file: string;
let store: SqliteStore;
let registry: SessionRegistry;
let tailer: TranscriptTailer;

function open(): void {
  store = new SqliteStore(join(tmp, 'db.sqlite'));
  registry = new SessionRegistry(store);
  tailer = new TranscriptTailer({
    adapters: [claudeCodeAdapter],
    registry,
    store,
    log: createLogger('silent'),
  });
}

function close(): void {
  tailer.stop();
  registry.close();
  store.close();
}

/** The day of each stored event that the provider dated, after the file has been read. */
async function read(): Promise<string[]> {
  tailer.track(file);
  await sleep(150);
  const events = registry.eventsAfter(sessionId, -1);
  // A record without a time of its own must come from the later part too.
  for (const event of events.filter((candidate) => candidate.tsSource === 'ingest'))
    expect(event.source.ref?.line ?? 0).toBeGreaterThanOrEqual(oldLines);
  return events
    .filter((event) => event.tsSource === 'provider')
    .map((event) => event.ts.slice(0, 10));
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-resumed-'));
  const project = join(tmp, '.claude', 'projects', '-repo-app');
  mkdirSync(project, { recursive: true });
  file = join(project, `${providerSessionId}.jsonl`);
  writeFileSync(file, before);
  oldLines = 0;
  open();
});

afterEach(() => {
  close();
  rmSync(tmp, { recursive: true, force: true });
});

describe('a session resumed after its history was removed', () => {
  it('records the new work, and only that, when the retention limit removed it', async () => {
    const first = await read();
    expect(first.length).toBeGreaterThan(10);
    close();
    open();
    // The sample ends with a question open, and one of its records is stamped with the time it was
    // read. Retention would leave the session alone for either.
    const summary = store.getSession(sessionId);
    if (summary)
      store.upsertSession({ ...summary, status: 'ended', lastEventAt: '2026-08-16T11:00:00.000Z' });
    store.setRetentionPolicy(30);
    const removed = registry.applyRetention(new Date('2026-12-01T00:00:00.000Z'));
    expect(removed.sessions.map((row) => row.id)).toEqual([sessionId]);
    oldLines = lines.length;
    // Reading the old file again changes nothing.
    store.clearSourceCursors(sessionId);
    expect(await read()).toEqual([]);
    expect(store.getSession(sessionId)).toBeUndefined();

    appendFileSync(file, after);
    const resumed = await read();
    // The opening record says where the session runs. Everything else is from the new work.
    expect(resumed[0]).toBe('2026-08-16');
    expect(new Set(resumed.slice(1))).toEqual(new Set(['2026-12-20']));
    expect(resumed.length).toBeGreaterThan(10);
    expect((registry.snapshot(sessionId)?.state as RunState | undefined)?.cwd).toBe('/repo/app');

    // The line in time outlives a restart and a full read of the file.
    close();
    open();
    store.clearSourceCursors(sessionId);
    expect(await read()).toEqual(resumed);
  });

  it('is not removed when its last use inside the limit was only a command of the person', async () => {
    await read();
    store.setRetentionPolicy(30);
    const now = new Date('2026-12-01T00:00:00.000Z');
    const old = () => {
      const summary = store.getSession(sessionId);
      if (summary) store.upsertSession({ ...summary, status: 'ended' });
      return store.retentionPreview(30, now).sessions.map((row) => row.id);
    };
    const summary = store.getSession(sessionId);
    if (summary) store.upsertSession({ ...summary, lastEventAt: '2026-08-16T11:00:00.000Z' });
    expect(old()).toEqual([sessionId]);
    close();
    open();
    const record = (n: number, content: string) =>
      JSON.stringify({
        type: 'user',
        cwd: '/repo/app',
        sessionId: providerSessionId,
        version: '2.1.300',
        uuid: `typed-${n}`,
        timestamp: `2026-11-30T10:00:0${n}.000Z`,
        message: { role: 'user', content },
      });
    appendFileSync(
      file,
      `${record(1, '<bash-input>git status</bash-input>')}\n${record(2, '<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>')}\n`,
    );
    await read();
    expect(store.getSession(sessionId)?.lastEventAt).toBe('2026-11-30T10:00:02.000Z');
    expect(old()).toEqual([]);
  });

  it('stays out when a person forgot it, and says so once', async () => {
    await read();
    registry.forget(sessionId);
    const reported: string[] = [];
    registry.onForgottenActivity = (id) => reported.push(id);
    store.clearSourceCursors(sessionId);
    close();
    open();
    registry.onForgottenActivity = (id) => reported.push(id);
    expect(await read()).toEqual([]);
    expect(reported).toEqual([]);

    // Forgotten today, whatever today is, so the new work has to be later than that.
    appendFileSync(file, after.replaceAll('2026-12-20T', '2126-12-20T'));
    expect(await read()).toEqual([]);
    appendFileSync(
      file,
      after.replaceAll('2026-12-20T', '2126-12-21T').replaceAll('later', 'last'),
    );
    expect(await read()).toEqual([]);
    expect(reported).toEqual([sessionId]);
  });

  it('names the time it was forgotten, so that work after each start is one gap', async () => {
    await read();
    registry.forget(sessionId);
    const forgotten = store.sessionTombstone(sessionId)?.deletedAt;
    const since: string[] = [];
    for (const year of ['2126', '2127']) {
      close();
      open();
      registry.onForgottenActivity = (_id, at) => since.push(at);
      appendFileSync(file, after.replaceAll('2026-12-20T', `${year}-12-20T`));
      store.clearSourceCursors(sessionId);
      await read();
    }
    expect(since).toEqual([forgotten, forgotten]);
  });

  it('puts work in a forgotten session in the ledger of collection gaps', async () => {
    const home = join(tmp, 'salidium');
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await startDaemon({
        home,
        userHome: tmp,
        port: 0,
        providers: ['claude-code'],
        gitEnrichment: false,
        historyDays: 365_000,
        logLevel: 'silent',
      });
      await expect.poll(() => daemon?.registry.summaryOf(sessionId)).toBeDefined();
      daemon.registry.forget(sessionId);
      appendFileSync(file, after.replaceAll('2026-12-20T', '2126-12-20T'));
      const ledger = join(home, 'collection-gaps.json');
      await expect
        .poll(
          () => readCollectionGapLedger(ledger).episodes.map((gap) => [gap.reason, gap.event]),
          {
            timeout: 5000,
          },
        )
        .toContainEqual([
          'session-forgotten',
          'New work in sessions you forgot has not been recorded since you forgot them',
        ]);
      expect(daemon.registry.summaryOf(sessionId)).toBeUndefined();
    } finally {
      await daemon?.stop();
    }
  });
});
