import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { COLLECTION_GAP_LEDGER_FILE, readCollectionGapLedger } from './collectionGaps.ts';
import { endStop, noteReadUntil, pauseCollection, resumeCollection } from './collectionState.ts';

const DAY = 24 * 60 * 60_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);
let root: string;
let home: string;
let daemon: DaemonHandle | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-stop-gap-'));
  home = join(root, 'salidium');
  mkdirSync(home);
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** A session an agent wrote that many days ago, in its own file. */
function work(index: number, days: number, text: string) {
  const project = join(root, 'user', '.claude', 'projects', '-repo');
  mkdirSync(project, { recursive: true });
  const session = `aaaaaaaa-0000-4000-8000-00000000000${index}`;
  const path = join(project, `${session}.jsonl`);
  const record = {
    uuid: `u${index}`,
    sessionId: session,
    cwd: '/repo',
    timestamp: ago(days).toISOString(),
    type: 'user',
    promptId: `p${index}`,
    message: { role: 'user', content: text },
  };
  writeFileSync(path, `${JSON.stringify(record)}\n`);
  utimesSync(path, ago(days), ago(days));
}

/** Starts as `salidium daemon` does, and waits until the newest session was read. */
async function startAndRead(): Promise<{ read: string[]; gaps: string[] }> {
  work(9, 1, 'newest-work');
  endStop(home);
  daemon = await startDaemon({
    home,
    userHome: join(root, 'user'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 7,
    logLevel: 'silent',
  });
  const kept = (word: string) =>
    readdirSync(home)
      .filter((name) => name.startsWith('salidium.db'))
      .some((name) => readFileSync(join(home, name)).includes(word));
  await expect.poll(() => kept('newest-work'), { timeout: 5000 }).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  return {
    read: ['old-work', 'newest-work'].filter(kept),
    gaps: daemon.collectionStatus().gaps.recovered.map(({ reason }) => reason),
  };
}

describe('work a stop lost without a word', () => {
  it('control: a stop of 20 days is a gap', async () => {
    pauseCollection(home, 'stop', ago(20));
    work(1, 12, 'old-work');
    expect(await startAndRead()).toEqual({
      read: ['newest-work'],
      gaps: ['collection-stopped-past-history'],
    });
  });

  it('is a gap too when `salidium resume` was typed while Salidium was stopped', async () => {
    pauseCollection(home, 'stop', ago(20));
    resumeCollection(home, ago(19));
    work(1, 12, 'old-work');
    const { read, gaps } = await startAndRead();
    expect(read).toEqual(['newest-work']);
    expect(gaps).not.toEqual([]);
  });

  it('is a gap too when Salidium started in between and stopped before it had read the work', async () => {
    pauseCollection(home, 'stop', ago(12));
    work(1, 9, 'old-work');
    endStop(home, ago(6));
    pauseCollection(home, 'stop', new Date(ago(6).getTime() + 500));
    const { read, gaps } = await startAndRead();
    expect(read).toEqual(['newest-work']);
    expect(gaps).not.toEqual([]);
  });

  it('is a gap too when Salidium crashed and was started 20 days later', async () => {
    // What a running Salidium writes down each minute is all that a crash leaves.
    noteReadUntil(home, ago(20));
    work(1, 12, 'old-work');
    const { read, gaps } = await startAndRead();
    expect(read).toEqual(['newest-work']);
    expect(gaps).not.toEqual([]);
  });

  it('keeps a stop of 60 days that version 0.9.0 wrote down', () => {
    const ledger = join(home, COLLECTION_GAP_LEDGER_FILE);
    const episode = {
      reason: 'collection-stopped',
      provider: null,
      event: null,
      pressure: null,
      firstDroppedAt: '2026-08-01T00:00:00.000Z',
      recoveredAt: '2026-09-30T00:00:00.000Z',
      exactCount: null,
    };
    writeFileSync(ledger, JSON.stringify({ version: 1, omittedEpisodes: 0, episodes: [episode] }));
    expect(readCollectionGapLedger(ledger).episodes).toHaveLength(1);
  });
});
