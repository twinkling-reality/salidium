import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalAlert, OperationsHealthSnapshot } from '@salidium/protocol';
import { afterEach, expect, it } from 'vitest';
import { evaluateLocalAlerts } from './alerts.ts';
import { resolveOperationalConfig } from './configuration.ts';

const made: string[] = [];
const home = () => {
  const path = mkdtempSync(join(tmpdir(), 'salidium-alerts-attack-'));
  made.push(path);
  return path;
};
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

function snapshot(at: string): OperationsHealthSnapshot {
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

it('does not say that Codex hooks are approved again when it can no longer know', async () => {
  const dir = home();
  const at = '2026-12-20T10:00:00.000Z';
  const now = '2026-12-23T10:00:00.000Z';
  // What version 0.9.0 left behind for a person who had not approved the hooks.
  const open: LocalAlert = {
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
  };
  const ledger = {
    version: 1,
    alerts: [open],
    notifications: {},
    hookTrust: { codex: 'modified' },
  };
  writeFileSync(join(dir, 'operations-alerts.json'), JSON.stringify(ledger));
  const current = snapshot(now);
  current.hooks = [
    {
      id: 'codex',
      name: 'Codex',
      detected: true,
      configuration: 'configured',
      trust: 'unknown',
    },
  ];
  const told: string[] = [];
  await evaluateLocalAlerts(dir, current, resolveOperationalConfig(dir, { environment: {} }), {
    now: new Date(now),
    sink: {
      publish: (alert: LocalAlert) => {
        told.push((alert.state === 'recovered' && alert.recoveryTitle) || alert.title);
      },
    },
  });
  expect(told).toEqual([]);
});

it('does not promise that later work is read when nothing is ever read back', async () => {
  const dir = home();
  const now = '2026-12-23T10:00:00.000Z';
  const config = resolveOperationalConfig(dir, { environment: { SALIDIUM_HISTORY_DAYS: '0' } });
  const current = snapshot(now);
  current.daemon = { state: 'stopped', pid: null, startedAt: null, version: null };
  const { active } = await evaluateLocalAlerts(dir, current, config, { now: new Date(now) });
  expect(active[0]?.title).toBe('Salidium has stopped');
  expect(active[0]?.detail).not.toMatch(/is read from their files when it starts again/);
});
