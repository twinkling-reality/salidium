import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  COLLECTION_GAP_LEDGER_FILE,
  readCollectionGapLedger,
  recordCollectionGap,
} from './collectionGaps.ts';
import {
  checkImportReach,
  endStop,
  expireCollectionPause,
  noteReadUntil,
  observeCollectionStatus,
  pauseCollection,
  pausedSince,
  readCollectionPause,
  readPausedIntervals,
  readRecordingGaps,
  resumeCollection,
} from './collectionState.ts';
import { HOOK_PAUSE_FILE, HOOK_SHED_FIRST_FILE } from './limits.ts';

const homes: string[] = [];

function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'salidium-collection-state-'));
  homes.push(path);
  return path;
}

afterEach(async () => {
  for (const path of homes.splice(0)) await rm(path, { recursive: true, force: true });
});

describe('collection state', () => {
  it('writes a private 24 hour lease and expires it only after its deadline', () => {
    const dir = home();
    const now = new Date('2026-09-04T12:00:00.000Z');
    const pause = pauseCollection(dir, 'manual', now);
    expect(pause).toEqual({
      version: 1,
      pausedAt: '2026-09-04T12:00:00.000Z',
      expiresAt: '2026-09-05T12:00:00.000Z',
      reason: 'manual',
      manualFrom: '2026-09-04T12:00:00.000Z',
      manualUntil: '2026-09-05T12:00:00.000Z',
    });
    expect(statSync(join(dir, HOOK_PAUSE_FILE)).mode & 0o777).toBe(0o600);
    expect(expireCollectionPause(dir, new Date('2026-09-05T11:59:59.999Z'))).toBe(false);
    expect(readCollectionPause(dir)).toEqual(pause);
    expect(expireCollectionPause(dir, new Date('2026-09-05T12:00:00.000Z'))).toBe(true);
    expect(readCollectionPause(dir)).toBeUndefined();
    expect(readCollectionGapLedger(join(dir, COLLECTION_GAP_LEDGER_FILE)).episodes).toEqual([
      {
        reason: 'collection-paused',
        provider: null,
        event: null,
        pressure: null,
        firstDroppedAt: '2026-09-04T12:00:00.000Z',
        recoveredAt: '2026-09-05T12:00:00.000Z',
        exactCount: null,
      },
    ]);
  });

  it('tells since when a person has paused it, and only while that pause lasts', () => {
    const dir = home();
    const at = (hour: number) => new Date(Date.UTC(2026, 8, 4, hour));
    const since = (hour: number) => pausedSince(dir, at(hour).getTime());
    expect(since(12)).toBeUndefined();
    pauseCollection(dir, 'stop', at(12));
    expect(since(13)).toBeUndefined();
    pauseCollection(dir, 'manual', at(13));
    // A stop meanwhile does not end what the person asked for.
    pauseCollection(dir, 'stop', at(14));
    expect(since(15)).toBe(at(13).toISOString());
    expect(since(13 + 24)).toBeUndefined();
    resumeCollection(dir, at(15));
    expect(since(15)).toBeUndefined();
  });

  it('records no gap for a stop the import reaches back over', () => {
    const dir = home();
    const ledger = join(dir, COLLECTION_GAP_LEDGER_FILE);
    writeFileSync(
      ledger,
      JSON.stringify({
        version: 1,
        omittedEpisodes: 0,
        episodes: [
          {
            reason: 'collection-stopped',
            provider: null,
            event: null,
            pressure: null,
            firstDroppedAt: '2026-08-01T18:00:00.000Z',
            recoveredAt: '2026-08-02T08:00:00.000Z',
            exactCount: null,
          },
        ],
      }),
    );
    pauseCollection(dir, 'stop', new Date('2026-09-04T18:00:00.000Z'));
    resumeCollection(dir, new Date('2026-09-05T08:00:00.000Z'));
    pauseCollection(dir, 'maintenance', new Date('2026-09-05T09:00:00.000Z'));
    resumeCollection(dir, new Date('2026-09-05T09:01:00.000Z'));
    // Neither those two nor the stop that version 0.9.0 wrote down.
    expect(readCollectionGapLedger(ledger).episodes).toEqual([]);
    checkImportReach(dir, 7, new Date('2026-09-06T09:01:00.000Z'));
    expect(readCollectionGapLedger(ledger).episodes).toEqual([]);
  });

  it('keeps a stop of version 0.9.0 that was longer than the history it read back', () => {
    const ledger = join(home(), COLLECTION_GAP_LEDGER_FILE);
    const stopped = {
      reason: 'collection-stopped',
      provider: null,
      event: null,
      pressure: null,
      firstDroppedAt: '2026-08-01T00:00:00.000Z',
      recoveredAt: '2026-09-30T00:00:00.000Z',
      exactCount: null,
    };
    writeFileSync(ledger, JSON.stringify({ version: 1, omittedEpisodes: 0, episodes: [stopped] }));
    expect(readCollectionGapLedger(ledger).episodes).toEqual([stopped]);
  });

  describe('work a start can no longer read', () => {
    const day = (n: number, ms = 0) => new Date(Date.UTC(2026, 8, n) + ms);
    const gaps = (dir: string) =>
      readCollectionGapLedger(join(dir, COLLECTION_GAP_LEDGER_FILE)).episodes.map(
        ({ reason, firstDroppedAt }) => [reason, firstDroppedAt],
      );
    const lost = [['collection-stopped-past-history', day(1).toISOString()]];

    it.each<[string, (dir: string) => void]>([
      ['a long stop', (dir) => pauseCollection(dir, 'stop', day(1))],
      [
        'a long stop that a start ends',
        (dir) => {
          pauseCollection(dir, 'stop', day(1));
          endStop(dir, day(21));
        },
      ],
      [
        'a resume typed while nothing ran',
        (dir) => {
          pauseCollection(dir, 'stop', day(1));
          resumeCollection(dir, day(2));
        },
      ],
      [
        'a start in between that ended before it had read',
        (dir) => {
          pauseCollection(dir, 'stop', day(1));
          endStop(dir, day(6));
          checkImportReach(dir, 7, day(6));
          pauseCollection(dir, 'stop', day(6, 500));
          endStop(dir, day(21));
        },
      ],
      ['a crash', (dir) => noteReadUntil(dir, day(1))],
    ])('is a gap after %s, and is written down once', (_, before) => {
      const dir = home();
      before(dir);
      checkImportReach(dir, 7, day(21));
      expect(gaps(dir)).toEqual(lost);
      checkImportReach(dir, 7, day(21, 1000));
      expect(gaps(dir)).toEqual(lost);
    });

    it('is none on the first start, and none while the import reaches back', () => {
      const dir = home();
      checkImportReach(dir, 7, day(1));
      noteReadUntil(dir, day(1));
      checkImportReach(dir, 7, day(8));
      expect(gaps(dir)).toEqual([]);
    });
  });

  it('reports exact current file cost and a runaway condition without guessing drop counts', () => {
    const dir = home();
    const pending = join(dir, 'spool', 'pending');
    mkdirSync(pending, { recursive: true });
    writeFileSync(join(pending, 'one.ready.json'), '1234');
    writeFileSync(join(pending, 'two.ready.json.processing'), '12');
    writeFileSync(join(pending, 'ignored.txt'), 'not an envelope');
    writeFileSync(
      join(dir, HOOK_SHED_FIRST_FILE),
      `${JSON.stringify({
        reason: 'pressure',
        provider: 'claude-code',
        event: 'PreToolUse',
        pressure: 'shed-first',
        firstDroppedAt: '2026-09-04T11:00:00.000Z',
        exactCount: null,
      })}\n`,
    );
    const status = observeCollectionStatus({
      home: dir,
      retention: null,
      daemonReachable: false,
      anyHooksConfigured: true,
      now: new Date('2026-09-04T12:00:00.000Z'),
    });
    expect(status.queue).toMatchObject({ files: 2, bytes: 6 });
    expect(status.health).toBe('runaway');
    expect(status.store.retention).toBeNull();
    expect(status.gaps.active).toEqual([
      expect.objectContaining({ event: 'PreToolUse', exactCount: null, recoveredAt: null }),
    ]);
  });

  const at = (hour: number) => `2026-09-04T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const gap = (reason: string, from: number | null, to: number) => ({
    ...{ reason, provider: null, event: null, pressure: null, exactCount: null },
    ...{ firstDroppedAt: from === null ? null : at(from), recoveredAt: at(to) },
  });

  it('knows when version 0.9.0 may have been paused, which stands only among the gaps', () => {
    const dir = home();
    const ledger = join(dir, COLLECTION_GAP_LEDGER_FILE);
    const write = (...more: object[]) => {
      const older = [gap('collection-paused', 2, 4), gap('collection-paused', null, 5)];
      const others = [gap('queue-full', 6, 7), gap('collection-paused', 9, 8)];
      const episodes = [...older, ...others, ...more];
      writeFileSync(ledger, JSON.stringify({ version: 1, omittedEpisodes: 0, episodes }));
    };
    write();
    expect(readPausedIntervals(dir)).toEqual([{ from: at(2), to: at(4), perhaps: true }]);

    // A pause of this version ends when the person was told, though nobody noticed it until later.
    pauseCollection(dir, 'manual', new Date(at(10)));
    resumeCollection(dir, new Date('2026-09-06T10:00:00.000Z'));
    const spans = [
      { from: at(2), to: at(4), perhaps: true },
      { from: at(10), to: '2026-09-05T10:00:00.000Z' },
    ];
    expect(readPausedIntervals(dir)).toEqual(spans);

    // The person went back to 0.9.0 for a while and paused that one too.
    write(gap('collection-paused', 6, 8));
    const third = { from: at(6), to: at(8), perhaps: true };
    expect(readPausedIntervals(dir)).toEqual([spans[0], third, spans[1]]);
  });

  it('keeps those when the gaps of version 0.9.0 leave the list', () => {
    const dir = home();
    const ledger = join(dir, COLLECTION_GAP_LEDGER_FILE);
    const older = [gap('collection-stopped', 2, 4), gap('collection-paused', 5, 6)];
    writeFileSync(ledger, JSON.stringify({ version: 1, omittedEpisodes: 0, episodes: older }));
    const spans = readPausedIntervals(dir);
    expect(spans.map(({ from, to }) => [from, to])).toEqual([
      [at(2), at(4)],
      [at(5), at(6)],
    ]);
    endStop(dir);
    for (let n = 0; n < 100; n += 1) recordCollectionGap(ledger, gap('queue-full', 7, 8), at(8));
    expect(readFileSync(ledger, 'utf8')).not.toContain('collection-');
    expect(readPausedIntervals(dir)).toEqual(spans);
  });

  it('leaves out what lies before the gaps that version 0.9.0 still had, and that only once', () => {
    const dir = home();
    const ledger = join(dir, COLLECTION_GAP_LEDGER_FILE);
    const omits = (hour: number) => {
      const episodes = [gap('queue-full', null, hour)];
      writeFileSync(ledger, JSON.stringify({ version: 1, omittedEpisodes: 3, episodes }));
    };
    omits(5);
    const spans = [{ from: new Date(0).toISOString(), to: at(5), perhaps: true }];
    expect(readPausedIntervals(dir)).toEqual(spans);
    endStop(dir);
    omits(9);
    expect(readPausedIntervals(dir)).toEqual(spans);
    // One that began with this version wrote each of its pauses down.
    const own = home();
    endStop(own);
    writeFileSync(join(own, COLLECTION_GAP_LEDGER_FILE), readFileSync(ledger));
    expect(readPausedIntervals(own)).toEqual([]);
  });

  it('takes a stop of version 0.9.0 that outlasts its lease for one that came in a pause', () => {
    const marker = { version: 1, pausedAt: at(10), reason: 'stop' };
    const stopped = (dir: string, hour: number) => {
      const lease = Date.parse(at(hour)) + 24 * 60 * 60_000;
      const expiresAt = new Date(lease).toISOString();
      writeFileSync(join(dir, HOOK_PAUSE_FILE), JSON.stringify({ ...marker, expiresAt }));
    };
    const plain = home();
    stopped(plain, 10);
    endStop(plain, new Date(at(14)));
    expect(readPausedIntervals(plain)).toEqual([]);

    const span = { from: at(10), to: at(14), perhaps: true };
    const paused = home();
    stopped(paused, 13);
    endStop(paused, new Date(at(14)));
    expect(readCollectionPause(paused)).toBeUndefined();
    expect(readPausedIntervals(paused)).toEqual([span]);

    // This version was asked for a stop and a pause before it ever started.
    const again = home();
    stopped(again, 13);
    pauseCollection(again, 'stop', new Date(at(12)));
    pauseCollection(again, 'manual', new Date(at(13)));
    endStop(again, new Date(at(14)));
    expect(pausedSince(again, Date.parse(at(14)))).toBe(at(13));
    expect(readPausedIntervals(again)).toEqual([span]);
    endStop(again, new Date(at(15)));
    expect(readPausedIntervals(again)).toEqual([span]);
  });

  it('treats an unreadable marker as paused instead of silently collecting', () => {
    const dir = home();
    writeFileSync(join(dir, HOOK_PAUSE_FILE), '{not json');
    const status = observeCollectionStatus({
      home: dir,
      retention: 'forever',
      daemonReachable: true,
      anyHooksConfigured: false,
    });
    expect(status.state).toBe('paused');
    expect(status.pause).toBeNull();
    expect(readFileSync(join(dir, HOOK_PAUSE_FILE), 'utf8')).toBe('{not json');

    const replaced = pauseCollection(dir, 'manual', new Date('2026-09-04T13:00:00.000Z'));
    expect(replaced.pausedAt).toBe('2026-09-04T13:00:00.000Z');
    expect(readCollectionGapLedger(join(dir, COLLECTION_GAP_LEDGER_FILE)).episodes).toEqual([
      expect.objectContaining({
        reason: 'collection-pause-marker-invalid',
        firstDroppedAt: null,
        recoveredAt: '2026-09-04T13:00:00.000Z',
      }),
    ]);
  });

  it('reports when endStop ends an unexpired ambiguous 0.9.0 pause marker', () => {
    const marker = { version: 1, pausedAt: at(10), reason: 'stop' };
    const writeMarker = (dir: string, leaseStartHour: number) => {
      const expiresAt = new Date(Date.parse(at(leaseStartHour)) + 24 * 60 * 60_000).toISOString();
      writeFileSync(join(dir, HOOK_PAUSE_FILE), JSON.stringify({ ...marker, expiresAt }));
    };

    const ambiguous = home();
    writeMarker(ambiguous, 13);
    expect(endStop(ambiguous, new Date(at(14)))).toEqual({ endedAmbiguousPause: true });

    const expired = home();
    writeMarker(expired, 13);
    expect(endStop(expired, new Date(Date.parse(at(13)) + 25 * 60 * 60_000))).toEqual({
      endedAmbiguousPause: false,
    });

    const plain = home();
    writeMarker(plain, 10);
    expect(endStop(plain, new Date(at(14)))).toEqual({ endedAmbiguousPause: false });
  });

  it('prepends an open-start gap when readRecordingGaps sees omittedEpisodes', () => {
    const dir = home();
    const first = '2026-09-04T10:00:00.000Z';
    const recovered = '2026-09-04T10:05:00.000Z';
    writeFileSync(
      join(dir, COLLECTION_GAP_LEDGER_FILE),
      JSON.stringify({
        version: 1,
        omittedEpisodes: 5,
        episodes: [
          {
            reason: 'queue-full',
            provider: 'claude-code',
            event: null,
            pressure: null,
            firstDroppedAt: first,
            recoveredAt: recovered,
            exactCount: null,
          },
        ],
      }),
    );
    expect(readRecordingGaps(dir)).toEqual([
      { from: null, to: first },
      { from: first, to: recovered },
    ]);
  });
});
