import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { localTime } from '@salidium/core';
import type { LocalAlert, OperationsHealthSnapshot } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { pauseCollection } from '../ingest/collectionState.ts';
import { claimHistory } from '../storage/historyClaim.ts';
import {
  type AlertSink,
  acknowledgeLocalAlert,
  evaluateLocalAlerts,
  readLocalAlerts,
} from './alerts.ts';
import { resolveOperationalConfig } from './configuration.ts';

const directories: string[] = [];

function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'salidium-alerts-'));
  directories.push(path);
  return path;
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

function snapshot(at = '2026-09-04T12:00:00.000Z'): OperationsHealthSnapshot {
  return {
    contractVersion: 1,
    observedAt: at,
    overall: 'healthy',
    daemon: { state: 'running', pid: 42, startedAt: at, version: '1.0.0' },
    collection: { state: 'active', pausedAt: null, pauseExpiresAt: null, pauseReason: null },
    queue: { availability: 'exact', files: 0, bytes: 0, oldestAt: null },
    store: {
      availability: 'exact',
      databaseBytes: 1,
      walBytes: 0,
      totalBytes: 1,
      schemaVersion: 7,
      layoutVersion: 1,
      integrity: 'not-checked',
      retention: 'forever',
      lastIngestAt: null,
    },
    gaps: {
      active: 0,
      recovered: 0,
      omitted: 0,
      latestFingerprint: null,
      activeEpisodes: [],
      recoveredEpisodes: [],
    },
    maintenance: null,
    hooks: [],
    estimates: { queueVelocity: null, drainRate: null, storageGrowth: null, timeToEmpty: null },
    history: { retentionMinutes: 60, retainedSamples: 1 },
  };
}

class CapturingSink implements AlertSink {
  readonly alerts: LocalAlert[] = [];
  publish(alert: LocalAlert): void {
    this.alerts.push(structuredClone(alert));
  }
}

describe('local alert policy transitions', () => {
  /*
   * Recovery wording is composed while the condition is still true, so it cannot quote a reading
   * taken then. The `database-size` all-clear said "Salidium is using 5.01 GB, below the 5.00 GB
   * mark", which is the size that raised the alert inside the sentence saying it is over.
   */
  it('never states a measurement in the words it will recover with', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const over = snapshot();
    over.store.totalBytes = 6 * 1000 ** 3;
    const raised = await evaluateLocalAlerts(dir, over, config);
    const alert = raised.active.find((candidate) => candidate.kind === 'database-size');
    expect(alert?.detail).toContain('6.00 GB');
    expect(alert?.recoveryDetail).toBeDefined();
    expect(alert?.recoveryDetail).not.toContain('6.00 GB');

    const under = snapshot();
    under.store.totalBytes = 1000 ** 3;
    const cleared = await evaluateLocalAlerts(dir, under, config);
    const recovered = cleared.recent.find((candidate) => candidate.kind === 'database-size');
    expect(recovered?.state).toBe('recovered');
    expect(recovered?.recoveryDetail).not.toContain('6.00 GB');
    expect(recovered?.recoveryTitle).toBe('Local storage is back under its warning size');
  });

  /** The notice of a store of `totalBytes`, of which the file at `dir` has the free pages. */
  async function sizeNotice(
    dir: string,
    totalBytes: number,
    store: Partial<OperationsHealthSnapshot['store']> = {},
  ): Promise<string | undefined> {
    const config = resolveOperationalConfig(dir, { environment: {} });
    config.values.alerts.databaseSizeBytes.value = totalBytes;
    const over = snapshot();
    Object.assign(over.store, { totalBytes, ...store });
    const [alert] = (await evaluateLocalAlerts(dir, over, config)).active;
    expect(alert?.kind).toBe('database-size');
    return alert?.detail;
  }

  it('says what can be freed at the warning size, and the one command that does it', async () => {
    const dir = home();
    const path = join(dir, 'salidium.db');
    const db = new DatabaseSync(path);
    db.exec('CREATE TABLE t (b BLOB); INSERT INTO t VALUES (zeroblob(1000000)); DROP TABLE t;');
    db.close();
    const total = statSync(path).size;

    const older = await sizeNotice(dir, total, { layoutVersion: null });
    expect(older).toContain('About half of that can be freed without losing anything');
    expect(older).toMatch(/npx salidium storage optimize$/);

    const deleted = await sizeNotice(dir, total);
    expect(deleted).toContain('1.0 MB of that is free space which deleted history left');
    expect(deleted).toMatch(/npx salidium storage compact$/);

    // A tenth of it is not worth a pause.
    const full = await sizeNotice(dir, total * 11);
    expect(full).toMatch(
      /deletes every unpinned session without activity in the last 90 days, now and from then on, and cannot be undone: npx salidium retention 90$/,
    );
    const limited = await sizeNotice(dir, total * 11, { retention: 90 });
    expect(limited).toMatch(/kept for 90 days\. .*npx salidium storage composition$/);

    // Nobody knows the layout of a store that cannot be read.
    const unread = await sizeNotice(dir, total * 11, { layoutVersion: null, schemaVersion: null });
    expect(unread).not.toContain('storage optimize');
  });

  it('deduplicates, acknowledges, recovers, and applies cooldown on reactivation', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const sink = new CapturingSink();
    const firstSnapshot = snapshot();
    firstSnapshot.queue = {
      availability: 'exact',
      files: 3,
      bytes: 30,
      oldestAt: '2026-09-04T11:40:00.000Z',
    };

    const first = await evaluateLocalAlerts(dir, firstSnapshot, config, {
      now: new Date(firstSnapshot.observedAt),
      sink,
    });
    expect(first.active).toHaveLength(1);
    expect(first.active[0]).toMatchObject({
      kind: 'queue-age',
      state: 'active',
      notificationEligible: true,
    });
    expect(sink.alerts).toHaveLength(1);

    const repeated = await evaluateLocalAlerts(dir, firstSnapshot, config, {
      now: new Date('2026-09-04T12:01:00.000Z'),
      sink,
    });
    expect(repeated.active).toHaveLength(1);
    expect(repeated.active[0]?.id).toBe(first.active[0]?.id);
    expect(repeated.active[0]?.notificationEligible).toBe(false);
    expect(sink.alerts).toHaveLength(1);

    const acknowledged = acknowledgeLocalAlert(
      dir,
      first.active[0]?.id ?? '',
      new Date('2026-09-04T12:02:00.000Z'),
    );
    expect(acknowledged.active[0]?.state).toBe('acknowledged');
    const stillPresent = await evaluateLocalAlerts(dir, firstSnapshot, config, {
      now: new Date('2026-09-04T12:03:00.000Z'),
      sink,
    });
    expect(stillPresent.active[0]?.state).toBe('acknowledged');

    const healthy = snapshot('2026-09-04T12:04:00.000Z');
    const recovered = await evaluateLocalAlerts(dir, healthy, config, {
      now: new Date(healthy.observedAt),
      sink,
    });
    expect(recovered.active).toHaveLength(0);
    expect(recovered.recent[0]?.state).toBe('recovered');
    expect(sink.alerts.at(-1)?.state).toBe('recovered');

    const reactivated = await evaluateLocalAlerts(dir, firstSnapshot, config, {
      now: new Date('2026-09-04T12:05:00.000Z'),
      sink,
    });
    expect(reactivated.active[0]).toMatchObject({
      kind: 'queue-age',
      state: 'active',
      notificationEligible: false,
    });
    expect(sink.alerts.filter((alert) => alert.state === 'active')).toHaveLength(1);
  });

  it('tells the end only of what was told, and what was held back when it still stands', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    expect(config.values.alerts.cooldownMinutes.value).toBe(30);
    const told: string[] = [];
    const look = async (minute: number, oldestAt: string | null) => {
      const now = new Date(Date.parse('2026-09-04T12:00:00.000Z') + minute * 60_000);
      const seen = snapshot(now.toISOString());
      seen.queue = { ...seen.queue, oldestAt };
      const { active } = await evaluateLocalAlerts(dir, seen, config, {
        now,
        sink: { publish: ({ state }) => void told.push(`${minute}: ${state}`) },
      });
      return active[0]?.id ?? '';
    };
    const aging = '2026-09-04T11:00:00.000Z';
    for (const minute of [0, 2, 4]) {
      await look(minute, aging);
      await look(minute + 1, null);
    }
    expect(told).toEqual(['0: active', '1: recovered']);

    for (const minute of [6, 29, 30, 31]) await look(minute, aging);
    await look(32, null);
    expect(told.slice(2)).toEqual(['30: active', '32: recovered']);

    // Somebody has seen this one, so it is no news any more.
    acknowledgeLocalAlert(dir, await look(33, aging));
    await look(90, aging);
    await look(91, null);
    expect(told).toHaveLength(4);
  });

  it('does not warn about a pause a person asked for, or again about a gap judged before', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const episode = (reason: string, recoveredAt: string) => ({
      reason,
      provider: null,
      event: null,
      pressure: null,
      firstDroppedAt: '2026-09-04T10:00:00.000Z',
      recoveredAt,
      exactCount: null,
    });
    const gaps = (
      fingerprint: string | null,
      ...recoveredEpisodes: ReturnType<typeof episode>[]
    ) => ({
      active: 0,
      recovered: recoveredEpisodes.length,
      omitted: 0,
      latestFingerprint: fingerprint,
      activeEpisodes: [],
      recoveredEpisodes,
    });
    const at = async (observedAt: string, value: ReturnType<typeof gaps>) => {
      const current = snapshot(observedAt);
      current.gaps = value;
      const state = await evaluateLocalAlerts(dir, current, config, { now: new Date(observedAt) });
      return state.active.map((alert) => alert.kind);
    };
    const paused = episode('collection-paused', '2026-09-04T11:00:00.000Z');
    expect(await at('2026-09-04T12:00:00.000Z', gaps(null, paused))).toEqual([]);
    // An older real gap that only now is the latest one that counts.
    const older = episode('pressure', '2026-09-04T11:30:00.000Z');
    expect(await at('2026-09-04T12:01:00.000Z', gaps('older', older, paused))).toEqual([]);
    const fresh = episode('pressure', '2026-09-04T12:01:30.000Z');
    expect(await at('2026-09-04T12:02:00.000Z', gaps('fresh', older, fresh, paused))).toEqual([
      'collection-gap',
    ]);
  });

  it('alerts once for a gap fingerprint', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const changed = snapshot();
    changed.gaps = {
      active: 1,
      recovered: 0,
      omitted: 0,
      latestFingerprint: 'gap-one',
      activeEpisodes: [],
      recoveredEpisodes: [],
    };
    const first = await evaluateLocalAlerts(dir, changed, config);
    expect(first.active.map((alert) => alert.kind)).toEqual(['collection-gap']);
    const repeated = await evaluateLocalAlerts(dir, changed, config, {
      now: new Date('2026-09-04T12:01:00.000Z'),
    });
    expect(repeated.active).toHaveLength(1);

    const gapClosed = snapshot('2026-09-04T12:03:00.000Z');
    gapClosed.gaps = { ...changed.gaps, active: 0, recovered: 1 };
    const closed = await evaluateLocalAlerts(dir, gapClosed, config);
    expect(closed.active).toHaveLength(0);
    expect(
      closed.recent.some((alert) => alert.kind === 'collection-gap' && alert.state === 'recovered'),
    ).toBe(true);
    expect(readLocalAlerts(dir).recent.length).toBeGreaterThan(0);
  });

  it('promises to read later what is done while Salidium is stopped, but not during a pause', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const said = async (at: string, state: 'stopped' | 'unresponsive' = 'stopped') => {
      const now = snapshot(at);
      now.daemon = { ...now.daemon, state, pid: process.pid };
      return (await evaluateLocalAlerts(dir, now, config)).active[0]?.detail;
    };
    const release = claimHistory(dir);
    expect(await said('2026-09-04T10:59:00.000Z', 'unresponsive')).toBe(
      'Salidium is running but not answering. What your agents do meanwhile is recorded once it answers again.',
    );
    pauseCollection(dir, 'manual', new Date('2026-09-04T11:00:00.000Z'));
    expect(await said('2026-09-04T11:10:00.000Z', 'unresponsive')).toContain(
      'Salidium is running but not answering. Your pause goes on: ',
    );
    release?.();
    pauseCollection(dir, 'stop', new Date('2026-09-04T11:30:00.000Z'));
    expect(await said('2026-09-04T12:00:00.000Z')).toBe(
      `Salidium is not running. Your pause goes on: work done until ${localTime('2026-09-05T11:00:00.000Z')}, or until \`npx salidium resume\`, is not recorded, also not later.`,
    );
    expect(await said('2026-09-05T12:00:00.000Z')).toBe(
      'Salidium is not running. What your agents do meanwhile is read from their files when it starts again, if that is within 7 days.',
    );
  });

  it('does not say that Salidium is running of a process that only has its old number', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const silent = snapshot();
    const said = async (pid: number | null) => {
      silent.daemon = { ...silent.daemon, state: 'unresponsive', pid };
      return (await evaluateLocalAlerts(dir, silent, config)).active[0]?.detail;
    };
    const other =
      'Salidium did not answer, and its last process number may belong to another program by now. What your agents do meanwhile is read from their files when it starts again, if that is within 7 days.';
    expect(await said(process.pid)).toBe(other);
    // Another Salidium has the history, and not the one with this number.
    const release = claimHistory(dir);
    expect([await said(process.pid + 1), await said(null)]).toEqual([other, other]);
    expect(await said(process.pid)).toContain('Salidium is running but not answering. ');
    release?.();
  });

  it('covers growth, store size, daemon health, and maintenance failure as recoverable episodes', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const failed = snapshot();
    failed.daemon.state = 'unresponsive';
    failed.store.databaseBytes = 5 * 1024 * 1024 * 1024;
    failed.store.totalBytes = failed.store.databaseBytes;
    failed.estimates.queueVelocity = {
      value: 101,
      unit: 'files/minute',
      sampleWindowSeconds: 60,
      samples: 5,
      basis: 'derived',
    };
    failed.maintenance = {
      version: 1,
      operationId: 'failed-maintenance',
      kind: 'storage-optimize',
      phase: 'failure',
      startedAt: failed.observedAt,
      updatedAt: failed.observedAt,
      progress: null,
      message: 'verification failed',
      failure: 'digest mismatch',
    };

    const active = await evaluateLocalAlerts(dir, failed, config);
    expect(active.active.map((alert) => alert.kind).sort()).toEqual([
      'daemon-health',
      'database-size',
      'maintenance-failure',
      'queue-growth',
    ]);

    const recovered = await evaluateLocalAlerts(dir, snapshot('2026-09-04T12:01:00.000Z'), config);
    expect(recovered.active).toHaveLength(0);
    expect(recovered.recent.filter((alert) => alert.state === 'recovered')).toHaveLength(4);
  });

  it('treats interrupted recovery as actionable and bounds persisted failure detail', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    const interrupted = snapshot();
    interrupted.maintenance = {
      version: 1,
      operationId: 'interrupted-maintenance',
      kind: 'storage-optimize',
      phase: 'recovery',
      startedAt: interrupted.observedAt,
      updatedAt: interrupted.observedAt,
      progress: null,
      message: 'x'.repeat(1_000),
      resumedFrom: 'optimize',
    };

    const observed = await evaluateLocalAlerts(dir, interrupted, config);
    expect(observed.active).toHaveLength(1);
    expect(observed.active[0]).toMatchObject({
      kind: 'maintenance-failure',
      title: 'Maintenance did not finish',
    });
    expect(observed.active[0]?.detail).toHaveLength(500);
  });

  it('bounds alert and cooldown-ledger growth under changing gap fingerprints', async () => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: {} });
    for (let index = 0; index < 250; index++) {
      const observed = snapshot(
        new Date(Date.parse('2026-09-04T12:00:00.000Z') + index * 1_000).toISOString(),
      );
      observed.gaps = {
        active: 1,
        recovered: 0,
        omitted: 0,
        latestFingerprint: `gap-${index}`,
        activeEpisodes: [],
        recoveredEpisodes: [],
      };
      await evaluateLocalAlerts(dir, observed, config);
    }

    const ledger = JSON.parse(readFileSync(join(dir, 'operations-alerts.json'), 'utf8')) as {
      alerts: unknown[];
      notifications: Record<string, string>;
    };
    expect(ledger.alerts).toHaveLength(100);
    expect(Object.keys(ledger.notifications)).toHaveLength(200);
  });

  it('drops an open alert about approval, which nothing can confirm or call over any more', async () => {
    const dir = home();
    const at = '2026-09-01T12:00:00.000Z';
    const old = {
      id: 'a1',
      deduplicationKey: 'hook-trust-change:codex',
      kind: 'hook-trust-change',
      severity: 'critical',
      state: 'active',
      title: 'The Codex hook is no longer approved',
      detail: 'The hook file changed since you approved it.',
      recoveryTitle: 'The Codex hook is approved again',
      recoveryDetail: 'The hook file matches an approved version. No action is needed.',
      firstSeenAt: at,
      lastSeenAt: at,
      lastTransitionAt: at,
      acknowledgedAt: null,
      recoveredAt: null,
      notificationEligible: true,
    } satisfies LocalAlert;
    writeFileSync(
      join(dir, 'operations-alerts.json'),
      JSON.stringify({ version: 1, alerts: [old], notifications: {} }),
    );
    const told: string[] = [];
    const state = await evaluateLocalAlerts(
      dir,
      snapshot(),
      resolveOperationalConfig(dir, { environment: {} }),
      { sink: { publish: (alert) => void told.push(alert.title) } },
    );
    expect(told).toEqual([]);
    expect([state.active, state.recent]).toEqual([[], []]);
  });

  it.each([
    ['0', /is not recorded, because reading earlier work is off/],
    ['7', /is read from their files when it starts again, if that is within 7 days/],
  ])('says what becomes of later work with a history of %s days', async (days, says) => {
    const dir = home();
    const config = resolveOperationalConfig(dir, { environment: { SALIDIUM_HISTORY_DAYS: days } });
    const stopped = snapshot();
    stopped.daemon = { state: 'stopped', pid: null, startedAt: null, version: null };
    const { active } = await evaluateLocalAlerts(dir, stopped, config);
    expect(active[0]?.detail).toMatch(says);
  });
});

describe('a store that takes no writes', () => {
  const config = (dir: string) => resolveOperationalConfig(dir, { environment: {} });
  const full = { reason: 'disk-full', message: 'database or disk is full' } as const;

  it('is said as critical, and is over once a write works', async () => {
    const dir = home();
    const said = await evaluateLocalAlerts(dir, snapshot(), config(dir), { writeFailure: full });
    expect(said.active).toMatchObject([
      {
        severity: 'critical',
        title: 'The disk is full',
        recoveryTitle: 'Salidium can store again',
      },
    ]);
    expect(said.active[0]?.detail).toContain('until there is free space on the disk');
    expect(said.active[0]?.detail).not.toContain(dir);
    const over = await evaluateLocalAlerts(dir, snapshot('2026-09-04T12:01:00.000Z'), config(dir));
    expect(over.active).toEqual([]);
  });

  it('names what SQLite says when the disk is not full', async () => {
    const dir = home();
    const said = await evaluateLocalAlerts(dir, snapshot(), config(dir), {
      writeFailure: { reason: 'refused', message: 'attempt to write a readonly database' },
    });
    expect(said.active[0]?.title).toBe('Salidium cannot write to its store');
    expect(said.active[0]?.detail).toContain('attempt to write a readonly database');
  });

  it('is said also when the list of alerts cannot be written, and only once', async () => {
    const dir = home();
    // Nothing can be renamed over a folder, so this file cannot be written.
    const ledger = join(dir, 'operations-alerts.json');
    mkdirSync(ledger);
    const sink = new CapturingSink();
    const options = { writeFailure: full, sink };
    const first = await evaluateLocalAlerts(dir, snapshot(), config(dir), options);
    expect(readLocalAlerts(dir).active).toEqual(first.active);
    const again = snapshot('2026-09-04T12:01:00.000Z');
    const second = await evaluateLocalAlerts(dir, again, config(dir), options);
    expect(second.active.map((alert) => alert.id)).toEqual(first.active.map((alert) => alert.id));
    expect(sink.alerts).toHaveLength(1);
    rmSync(ledger, { recursive: true });
    await evaluateLocalAlerts(dir, snapshot('2026-09-04T12:02:00.000Z'), config(dir));
    expect(JSON.parse(readFileSync(ledger, 'utf8')).alerts).toMatchObject([
      { id: first.active[0]?.id, state: 'recovered' },
    ]);
  });
});
