import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { formatBytes, localTime } from '@salidium/core';
import type {
  EffectiveOperationalConfig,
  LocalAlert,
  LocalAlertState,
  OperationsHealthSnapshot,
} from '@salidium/protocol';
import { LocalAlertSchema, LocalAlertStateSchema } from '@salidium/protocol';
import { daemonPaths } from '../config/daemonConfig.ts';
import { REQUESTED_PAUSE } from '../ingest/collectionGaps.ts';
import { readCollectionPause } from '../ingest/collectionState.ts';
import { reusableBytes } from '../storage/compactionRoom.ts';
import { historyHolder } from '../storage/historyClaim.ts';
import { STORAGE_LAYOUT_VERSION } from '../storage/sqliteEncoding.ts';
import type { WriteFailure } from '../storage/writeFailure.ts';
import { roomAdvice, shortOfRoom } from './diskRoom.ts';
import { readJsonFile, writePrivateJsonAtomic } from './files.ts';

/**
 * The key of the alert that says that nothing can be stored, or soon may not be. With a key for each,
 * the one about little room would end with an all-clear when the disk is full.
 */
const STORE_WRITE_ALERT = 'store-writes';

const MAX_RETAINED_ALERTS = 100;
const MAX_RETAINED_NOTIFICATION_KEYS = 200;

interface StoredAlertLedger {
  version: 1;
  alerts: LocalAlert[];
  notifications: Record<string, string>;
  /** The ids of open alerts that the cooldown kept from being told. */
  heldBack?: string[];
  gapFingerprint?: string;
  /** When this was last evaluated. A gap that ended before has been judged, whatever it was called. */
  evaluatedAt?: string;
}

const EMPTY_LEDGER: StoredAlertLedger = {
  version: 1,
  alerts: [],
  notifications: {},
};

export interface AlertSink {
  publish(alert: LocalAlert): void | Promise<void>;
}

export class NoopAlertSink implements AlertSink {
  publish(): void {}
}

function ledgerPath(home: string): string {
  return join(home, 'operations-alerts.json');
}

/** Ledgers that could not be written. The alert about a full disk would be lost to that same disk. */
const unwritten = new Map<string, StoredAlertLedger>();

function writeLedger(home: string, ledger: StoredAlertLedger): void {
  try {
    writePrivateJsonAtomic(ledgerPath(home), ledger);
    unwritten.delete(home);
  } catch {
    unwritten.set(home, structuredClone(ledger));
  }
}

function readLedger(home: string): StoredAlertLedger {
  const held = unwritten.get(home);
  if (held) return structuredClone(held);
  const path = ledgerPath(home);
  if (!existsSync(path)) return structuredClone(EMPTY_LEDGER);
  try {
    const raw = readJsonFile(path) as Partial<StoredAlertLedger>;
    if (raw.version !== 1 || !Array.isArray(raw.alerts)) return structuredClone(EMPTY_LEDGER);
    const alerts = raw.alerts.flatMap((alert) => {
      const parsed = LocalAlertSchema.safeParse(alert);
      if (!parsed.success) return [];
      // Version 0.9.0 watched whether Codex had approved the hooks. Nothing does so now, so an alert
      // that is still open can neither be confirmed nor called over.
      const { kind, state } = parsed.data;
      return kind === 'hook-trust-change' && state !== 'recovered' ? [] : [parsed.data];
    });
    const strings = (value: unknown, limit: number): Record<string, string> => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
      return Object.fromEntries(
        Object.entries(value)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .slice(0, limit),
      );
    };
    return {
      version: 1,
      alerts: alerts.slice(0, MAX_RETAINED_ALERTS),
      notifications: strings(raw.notifications, MAX_RETAINED_NOTIFICATION_KEYS),
      ...(Array.isArray(raw.heldBack) ? { heldBack: raw.heldBack } : {}),
      ...(typeof raw.gapFingerprint === 'string' ? { gapFingerprint: raw.gapFingerprint } : {}),
      evaluatedAt:
        typeof raw.evaluatedAt === 'string' ? raw.evaluatedAt : statSync(path).mtime.toISOString(),
    };
  } catch {
    return structuredClone(EMPTY_LEDGER);
  }
}

function alertId(key: string, at: string): string {
  return createHash('sha256').update(`${key}\0${at}`).digest('hex').slice(0, 24);
}

/*
 * A condition says both what turning on means and what turning off means.
 *
 * Only the first half used to exist, so recovery was rendered in the words that announced the
 * problem. The macOS notification prefixed "Recovered: " and kept the body, which produced
 * "Recovered: The durable queue is growing / Net growth crossed 100 files in the sampled window":
 * an all-clear that a reader can only tell from the alarm by parsing the first word. The app's
 * recovered list had no prefix at all and was distinguishable from an active alert by a CSS class.
 */
interface Condition {
  key: string;
  kind: LocalAlert['kind'];
  severity: LocalAlert['severity'];
  title: string;
  detail: string;
  recoveryTitle: string;
  recoveryDetail: string;
}

/**
 * How the store gets smaller, with the one command for it. An older layout leaves more than half of
 * its event pages empty, which only writing it anew repairs. The newer one gives back what deleted
 * history left free, and when that is little, only less history makes a difference.
 */
function whatCanBeFreed(store: OperationsHealthSnapshot['store'], home: string): string {
  if (store.schemaVersion !== null && (store.layoutVersion ?? 0) < STORAGE_LAYOUT_VERSION)
    return 'About half of that can be freed without losing anything, because the store was first made before version 0.4.0: npx salidium storage optimize';
  const free = reusableBytes(daemonPaths(home).db);
  if (free >= (store.totalBytes ?? 0) / 10)
    return `${formatBytes(free)} of that is free space which deleted history left, and this gives it back to the disk: npx salidium storage compact`;
  return store.retention === 'forever'
    ? 'All of it is history, which is kept forever. This deletes every unpinned session without activity in the last 90 days, now and from then on, and cannot be undone: npx salidium retention 90'
    : `All of it is history, which is kept for ${store.retention} days. This shows which projects take the most: npx salidium storage composition`;
}

function conditions(
  snapshot: OperationsHealthSnapshot,
  config: EffectiveOperationalConfig,
  ledger: Pick<StoredAlertLedger, 'gapFingerprint' | 'evaluatedAt'>,
  now: Date,
  home: string,
  writeFailure: WriteFailure | undefined,
): Condition[] {
  const values = config.values;
  const out: Condition[] = [];
  const room = shortOfRoom(home);
  if (writeFailure) {
    const later =
      'It keeps trying, and reads what it misses from the files of your agents later, as far as those could be written.';
    out.push({
      key: STORE_WRITE_ALERT,
      kind: 'daemon-health',
      severity: 'critical',
      ...(writeFailure.reason === 'disk-full'
        ? {
            title: 'The disk is full',
            detail: `Salidium cannot store what your agents do until there is free space on the disk that holds its store. ${later}`,
          }
        : {
            title: 'Salidium cannot write to its store',
            detail: `What your agents do is not stored until the disk accepts it. SQLite says: ${writeFailure.message}. ${later}`,
          }),
      recoveryTitle: 'Salidium can store again',
      recoveryDetail: 'What was waiting is stored. No action is needed.',
    });
  } else if (room !== undefined)
    out.push({
      key: STORE_WRITE_ALERT,
      kind: 'daemon-health',
      severity: 'warning',
      title: 'The disk is almost full',
      detail: roomAdvice(room),
      recoveryTitle: 'There is room on the disk again',
      recoveryDetail: 'Salidium records as before. No action is needed.',
    });
  const lastGap = snapshot.gaps.recoveredEpisodes
    .filter((episode) => episode.reason !== REQUESTED_PAUSE)
    .at(-1);
  const newGap =
    snapshot.gaps.latestFingerprint !== ledger.gapFingerprint &&
    !(lastGap?.recoveredAt && ledger.evaluatedAt && lastGap.recoveredAt < ledger.evaluatedAt);
  if (
    snapshot.queue.oldestAt &&
    now.getTime() - Date.parse(snapshot.queue.oldestAt) >=
      values.alerts.queueAgeMinutes.value * 60_000
  )
    out.push({
      key: 'queue-age',
      kind: 'queue-age',
      severity: 'warning',
      title: 'Queued work is aging',
      detail: `The oldest item waiting to be stored is at least ${values.alerts.queueAgeMinutes.value} minutes old.`,
      recoveryTitle: 'Queued work is moving again',
      recoveryDetail: `Nothing has been waiting longer than ${values.alerts.queueAgeMinutes.value} minutes. No action is needed.`,
    });
  const velocity = snapshot.estimates.queueVelocity;
  if (
    velocity &&
    velocity.value > 0 &&
    velocity.value * (velocity.sampleWindowSeconds / 60) >= values.alerts.queueGrowthFiles.value
  )
    out.push({
      key: 'queue-growth',
      kind: 'queue-growth',
      severity: 'warning',
      title: 'Salidium is falling behind',
      detail: `Your agents are producing work faster than Salidium is storing it: ${values.alerts.queueGrowthFiles.value} more files are waiting than when this window started. Nothing is lost while it waits.`,
      recoveryTitle: 'Salidium caught up',
      recoveryDetail: 'The backlog stopped growing. No action is needed.',
    });
  if (
    snapshot.store.totalBytes !== null &&
    snapshot.store.totalBytes >= values.alerts.databaseSizeBytes.value
  )
    out.push({
      key: 'database-size',
      kind: 'database-size',
      severity: 'notice',
      title: 'Local storage crossed its warning size',
      detail: `Salidium is using ${formatBytes(snapshot.store.totalBytes)} on this computer, past the ${formatBytes(values.alerts.databaseSizeBytes.value)} mark. ${whatCanBeFreed(snapshot.store, home)}`,
      recoveryTitle: 'Local storage is back under its warning size',
      /*
       * No measurement in here. Recovery wording is composed while the condition is still true and
       * refreshed only for as long as it stays true, so quoting `store.totalBytes` would put the
       * size that raised the alert into the sentence saying the alert is over: "Salidium is using
       * 5.01 GB, below the 5.00 GB mark". The threshold is config and does not have that problem.
       */
      recoveryDetail: `Salidium is back below ${formatBytes(values.alerts.databaseSizeBytes.value)}. Open Salidium to see the current size.`,
    });
  if (snapshot.gaps.latestFingerprint && (snapshot.gaps.active > 0 || newGap))
    out.push({
      key: `collection-gap:${snapshot.gaps.latestFingerprint}`,
      kind: 'collection-gap',
      severity: snapshot.gaps.active > 0 ? 'critical' : 'warning',
      title:
        snapshot.gaps.active > 0
          ? 'Salidium is missing some activity'
          : 'Salidium missed some activity',
      detail:
        snapshot.gaps.active > 0
          ? 'Agent activity is happening that Salidium is not recording. Reports covering this period will be incomplete. How much was missed cannot be counted.'
          : 'A period of agent activity went unrecorded. Reports covering it will be incomplete. How much was missed cannot be counted.',
      recoveryTitle: 'Salidium is recording everything again',
      recoveryDetail:
        'Collection is complete from here on. Reports covering the earlier gap stay incomplete.',
    });
  const { state, pid } = snapshot.daemon;
  // Only a process that has the claim on the history is a silent Salidium. Any other one may have got
  // the number of a Salidium that has ended.
  const isBusy = state === 'unresponsive' && pid !== null && historyHolder(home) === pid;
  const later = () => laterReading(values.history.days.value, home, now);
  if (state !== 'running')
    out.push({
      key: 'daemon-health',
      kind: 'daemon-health',
      severity: state === 'unresponsive' ? 'critical' : 'warning',
      title: state === 'unresponsive' ? 'Salidium is not responding' : 'Salidium has stopped',
      detail: isBusy
        ? `Salidium is running but not answering. ${pauseGoesOn(home, now) ?? 'What your agents do meanwhile is recorded once it answers again.'}`
        : state === 'unresponsive'
          ? `Salidium did not answer, and its last process number may belong to another program by now. ${later()}`
          : `Salidium is not running. ${later()}`,
      recoveryTitle: 'Salidium is running again',
      recoveryDetail: 'Salidium answers again. No action is needed.',
    });
  if (snapshot.maintenance?.phase === 'failure' || snapshot.maintenance?.phase === 'recovery')
    out.push({
      key: `maintenance-failure:${snapshot.maintenance.operationId}`,
      kind: 'maintenance-failure',
      severity: 'critical',
      title: 'Maintenance did not finish',
      detail: (snapshot.maintenance.failure ?? snapshot.maintenance.message).slice(0, 500),
      recoveryTitle: 'Maintenance finished',
      recoveryDetail: 'The operation that needed attention completed. No action is needed.',
    });
  return out;
}

/** What becomes of work done now, when a person has paused Salidium. */
function pauseGoesOn(home: string, now: Date): string | undefined {
  const until = readCollectionPause(home)?.manualUntil;
  if (until && Date.parse(until) > now.getTime())
    return `Your pause goes on: work done until ${localTime(until)}, or until \`npx salidium resume\`, is not recorded, also not later.`;
  return undefined;
}

/** What becomes of work done while Salidium is not running, given how far back a start reads. */
function laterReading(historyDays: number, home: string, now: Date): string {
  const paused = pauseGoesOn(home, now);
  if (paused) return paused;
  if (historyDays <= 0)
    return 'What your agents do meanwhile is not recorded, because reading earlier work is off (history.days is 0).';
  const days = historyDays === 1 ? 'a day' : `${historyDays} days`;
  return `What your agents do meanwhile is read from their files when it starts again, if that is within ${days}.`;
}

function output(ledger: StoredAlertLedger, observedAt: string): LocalAlertState {
  const sorted = [...ledger.alerts].sort((left, right) =>
    right.lastTransitionAt.localeCompare(left.lastTransitionAt),
  );
  return LocalAlertStateSchema.parse({
    contractVersion: 1,
    observedAt,
    active: sorted.filter((alert) => alert.state !== 'recovered'),
    recent: sorted.slice(0, 50),
  });
}

/**
 * Evaluates policy transitions and persists only the deduplicated ledger. Repeated observations
 * update `lastSeenAt` but never notify again; acknowledgement remains until recovery, or until what
 * was only a warning has become critical, which is news. What the cooldown held back is told when
 * that is over and it still stands. When it ended before, nobody is told of its end either.
 */
export async function evaluateLocalAlerts(
  home: string,
  snapshot: OperationsHealthSnapshot,
  config: EffectiveOperationalConfig,
  options: { now?: Date; sink?: AlertSink; writeFailure?: WriteFailure | undefined } = {},
): Promise<LocalAlertState> {
  const now = options.now ?? new Date(snapshot.observedAt);
  const at = now.toISOString();
  const sink = options.sink ?? new NoopAlertSink();
  const ledger = readLedger(home);
  const activeByKey = new Map(
    ledger.alerts
      .filter((alert) => alert.state !== 'recovered')
      .map((alert) => [alert.deduplicationKey, alert] as const),
  );
  const current = conditions(snapshot, config, ledger, now, home, options.writeFailure);
  const currentKeys = new Set(current.map((condition) => condition.key));
  const heldBack = new Set(ledger.heldBack);
  const transitions: LocalAlert[] = [];
  const cooldownMs = values(config).cooldownMinutes * 60_000;

  for (const condition of current) {
    const existing = activeByKey.get(condition.key);
    const isCritical = condition.severity === 'critical';
    // What was told as a warning is not told as critical yet, and that has a cooldown of its own.
    const toldKey = isCritical ? `${condition.key}:critical` : condition.key;
    const lastNotification = Date.parse(ledger.notifications[toldKey] ?? '');
    const eligible =
      !Number.isFinite(lastNotification) || now.getTime() - lastNotification >= cooldownMs;
    if (existing) {
      const isWorse = isCritical && existing.severity !== 'critical';
      existing.lastSeenAt = at;
      existing.severity = condition.severity;
      existing.title = condition.title;
      existing.detail = condition.detail;
      existing.recoveryTitle = condition.recoveryTitle;
      existing.recoveryDetail = condition.recoveryDetail;
      const isUntold = existing.state === 'active' && heldBack.has(existing.id);
      existing.notificationEligible = (isWorse || isUntold) && eligible;
      if (isWorse) {
        existing.state = 'active';
        existing.acknowledgedAt = null;
        existing.lastTransitionAt = at;
      }
      if (existing.notificationEligible) {
        ledger.notifications[toldKey] = at;
        heldBack.delete(existing.id);
        transitions.push(existing);
      }
      continue;
    }
    const alert: LocalAlert = {
      id: alertId(condition.key, at),
      deduplicationKey: condition.key,
      kind: condition.kind,
      severity: condition.severity,
      state: 'active',
      title: condition.title,
      detail: condition.detail,
      recoveryTitle: condition.recoveryTitle,
      recoveryDetail: condition.recoveryDetail,
      firstSeenAt: at,
      lastSeenAt: at,
      lastTransitionAt: at,
      acknowledgedAt: null,
      recoveredAt: null,
      notificationEligible: eligible,
    };
    ledger.alerts.push(alert);
    activeByKey.set(condition.key, alert);
    if (eligible) {
      ledger.notifications[toldKey] = at;
      transitions.push(alert);
    } else heldBack.add(alert.id);
  }

  for (const alert of activeByKey.values()) {
    if (currentKeys.has(alert.deduplicationKey)) continue;
    alert.state = 'recovered';
    alert.recoveredAt = at;
    alert.lastTransitionAt = at;
    alert.lastSeenAt = at;
    alert.notificationEligible = !heldBack.has(alert.id);
    if (alert.notificationEligible) transitions.push(alert);
  }

  ledger.evaluatedAt = at;
  if (snapshot.gaps.latestFingerprint) ledger.gapFingerprint = snapshot.gaps.latestFingerprint;
  ledger.alerts.sort((left, right) => right.lastTransitionAt.localeCompare(left.lastTransitionAt));
  ledger.alerts = ledger.alerts.slice(0, MAX_RETAINED_ALERTS);
  ledger.heldBack = ledger.alerts
    .filter(({ id, state }) => state !== 'recovered' && heldBack.has(id))
    .map(({ id }) => id);
  ledger.notifications = Object.fromEntries(
    Object.entries(ledger.notifications)
      .filter(([, notifiedAt]) => {
        const timestamp = Date.parse(notifiedAt);
        return Number.isFinite(timestamp) && now.getTime() - timestamp < cooldownMs;
      })
      .sort((left, right) => right[1].localeCompare(left[1]))
      .slice(0, MAX_RETAINED_NOTIFICATION_KEYS),
  );
  writeLedger(home, ledger);
  for (const alert of transitions) await sink.publish(alert);
  return output(ledger, at);
}

function values(config: EffectiveOperationalConfig) {
  return {
    cooldownMinutes: config.values.alerts.cooldownMinutes.value,
  };
}

export function readLocalAlerts(home: string, now = new Date()): LocalAlertState {
  return output(readLedger(home), now.toISOString());
}

export function acknowledgeLocalAlert(home: string, id: string, now = new Date()): LocalAlertState {
  const ledger = readLedger(home);
  const alert = ledger.alerts.find((candidate) => candidate.id === id);
  if (!alert) throw new Error(`unknown alert: ${id}`);
  if (alert.state === 'active') {
    alert.state = 'acknowledged';
    alert.acknowledgedAt = now.toISOString();
    alert.lastTransitionAt = now.toISOString();
    alert.notificationEligible = false;
    writeLedger(home, ledger);
  }
  return output(ledger, now.toISOString());
}
