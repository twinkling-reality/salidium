import { mkdirSync, mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalAlert, OperationsOverview } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDaemon } from '../daemon.ts';
import { observeCollectionStatus } from '../ingest/collectionState.ts';
import { acknowledgeLocalAlert, evaluateLocalAlerts, readLocalAlerts } from './alerts.ts';
import { resolveOperationalConfig } from './configuration.ts';
import { shortOfRoom } from './diskRoom.ts';
import { createHealthSnapshot } from './health.ts';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, statfsSync: vi.fn(fs.statfsSync) };
});

const MB = 1_000_000;

/** What the file system says of the disk below the home, without filling one. */
function disk(freeBytes: number, bytes = 500_000 * MB): void {
  const bsize = 4096;
  const bavail = Math.floor(freeBytes / bsize);
  const size = { type: 26, bsize, blocks: Math.floor(bytes / bsize), bfree: bavail, bavail };
  vi.mocked(statfsSync).mockReturnValue({ ...size, files: 1_000_000, ffree: 900_000 });
}

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-room-'));
});

afterEach(() => {
  vi.mocked(statfsSync).mockReset();
  rmSync(tmp, { recursive: true, force: true });
});

describe('the room on the disk below the home', () => {
  it.each([
    ['a small disk with enough room', 20 * MB, 120 * MB],
    ['a large disk that is nearly full by its share', 20_000 * MB, 8_000_000 * MB],
    ['a file system that gives no numbers', 0, 0],
  ])('is not judged as too little on %s', (_, freeBytes, bytes) => {
    disk(freeBytes, bytes);
    expect(shortOfRoom(tmp)).toBeUndefined();
  });

  /* What APFS said of volumes of three sizes when not even 4 KB fitted any more, as measured. */
  it.each([
    ['a small disk that takes no more', 3.03 * MB, 124 * MB],
    ['a larger one that takes no more', 33.7 * MB, 5_160 * MB],
    ['a large one that takes no more', 37.8 * MB, 322_000 * MB],
    ['one without a byte left', 0, 500_000 * MB],
  ])('is too little on %s', (_, freeBytes, bytes) => {
    disk(freeBytes, bytes);
    expect(shortOfRoom(tmp)).toBeCloseTo(freeBytes, -4);
  });

  it('is not judged where the question fails', () => {
    vi.mocked(statfsSync).mockImplementation(() => {
      throw Object.assign(new Error('ENOSYS'), { code: 'ENOSYS' });
    });
    expect(shortOfRoom(tmp)).toBeUndefined();
  });
});

describe('too little room', () => {
  const config = () => resolveOperationalConfig(tmp, { environment: {} });
  const health = (at = '2026-09-04T12:00:00.000Z') =>
    createHealthSnapshot({
      home: tmp,
      collection: observeCollectionStatus({
        home: tmp,
        retention: 'forever',
        daemonReachable: true,
        anyHooksConfigured: true,
      }),
      daemon: { state: 'running', pid: 42, startedAt: null, version: '1.0.0' },
      hooks: [],
      maintenance: null,
      config: config(),
      history: [],
      schemaVersion: 8,
      layoutVersion: 1,
      now: new Date(at),
    });

  it('is not healthy, and the alert says how little there is and what to do', async () => {
    disk(2.85 * 1024 * 1024);
    expect(health().overall).toBe('attention');
    const { active } = await evaluateLocalAlerts(tmp, health(), config());
    expect(active).toMatchObject([
      {
        severity: 'warning',
        title: 'The disk is almost full',
        // The menu bar shows what stands before the first full stop, so no number may have one.
        detail:
          "Only 3 MB is left on the disk that holds Salidium's store. Free some space, or Salidium may miss what your agents do.",
      },
    ]);
    disk(200 * MB);
    expect(health().overall).toBe('healthy');
    expect((await evaluateLocalAlerts(tmp, health(), config())).active).toEqual([]);
  });

  /* Said as two, the first one would end with an all-clear in the moment the disk is full. */
  it('is one alert with the full disk that comes after it, and that is told as well', async () => {
    const published: string[] = [];
    const sink = {
      publish: ({ state, title, recoveryTitle }: LocalAlert) =>
        void published.push(state === 'recovered' ? `over: ${recoveryTitle}` : title),
    };
    const full = { reason: 'disk-full', message: 'database or disk is full' } as const;
    const said = async (minute: number, writeFailure?: typeof full) => {
      const at = `2026-09-04T12:${minute}:00.000Z`;
      const options = { sink, writeFailure };
      const { active } = await evaluateLocalAlerts(tmp, health(at), config(), options);
      return active.map(({ title, state }) => `${title}, ${state}`);
    };
    const dismiss = () => acknowledgeLocalAlert(tmp, readLocalAlerts(tmp).active[0]?.id ?? '');
    disk(3 * MB);
    expect(await said(10)).toEqual(['The disk is almost full, active']);
    dismiss();
    expect(await said(11)).toEqual(['The disk is almost full, acknowledged']);
    expect(await said(12, full)).toEqual(['The disk is full, active']);
    dismiss();
    expect(await said(13, full)).toEqual(['The disk is full, acknowledged']);
    // A nearly full disk takes one write and refuses the next, and not each of them is news.
    expect(await said(14)).toEqual(['The disk is almost full, acknowledged']);
    expect(await said(15, full)).toEqual(['The disk is full, active']);
    disk(200 * MB);
    expect(await said(16)).toEqual([]);
    expect(published).toEqual([
      'The disk is almost full',
      'The disk is full',
      'over: Salidium can store again',
    ]);
  });
});

it('is seen when somebody asks a running daemon, and not only with its next sample', async () => {
  disk(200 * MB);
  mkdirSync(join(tmp, 'home'));
  const daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
  try {
    const asked = async () => {
      const answer = await fetch(`http://127.0.0.1:${daemon.port}/api/operations`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
      });
      const { health, alerts } = (await answer.json()) as OperationsOverview;
      return [health.overall, ...alerts.active.map(({ title }) => title)];
    };
    expect(await asked()).toEqual(['healthy']);
    disk(3 * MB);
    expect(await asked()).toEqual(['attention', 'The disk is almost full']);
    disk(200 * MB);
    expect(await asked()).toEqual(['healthy']);
  } finally {
    await daemon.stop();
  }
});
