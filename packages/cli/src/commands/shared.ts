import { spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { formatBytes, localTime } from '@salidium/core';
import {
  resumeCollection as clearCollectionPause,
  configurationStamp,
  createFileOperationalConfigBackend,
  createHealthSnapshot,
  type DaemonJson,
  daemonPaths,
  defaultUiDist,
  effectiveCadence,
  endStop,
  evaluateLocalAlerts,
  getExplainerStatus,
  historyHolder,
  historyIsClaimed,
  inspectBuiltInHooks,
  inspectQueue,
  inspectStoreLayout,
  type OperationalConfigKey,
  observeCollectionStatus,
  oldestWaitingAt,
  operationalConfigPaths,
  REQUESTED_PAUSE,
  readCollectionPause,
  readDaemonJson,
  readMaintenanceState,
  readOperationalConfig,
  readSettings,
  reconcileRetention,
  resetRetentionCopy,
  resolveOperationalConfig,
  resolveSalidiumHome,
  retentionInForce,
  rotateLogFile,
  SCHEMA_VERSION,
  SqliteStore,
  storeDamage,
  validateSalidiumHistoryDays,
  pauseCollection as writeCollectionPause,
} from '@salidium/daemon';
import {
  type CollectionStatus,
  CollectionStatusSchema,
  type EffectiveOperationalConfig,
  EffectiveOperationalConfigSchema,
  type ExplainerCadence,
  type ExplainerSettings,
  ExplainerSettingsSchema,
  type OperationsOverview,
  OperationsOverviewSchema,
  PROTOCOL_VERSION,
  RetentionDaysSchema,
} from '@salidium/protocol';
import { refusal } from '../daemonAnswer.ts';
import { explanationMode } from '../explanationMode.ts';
import { explanationWriter } from '../explanationWriter.ts';
import type { IntegrationContext, IntegrationValidation } from '../integrations.ts';
import { providerIntegrations } from '../integrations.ts';
import { kickstartManagedDaemon, whyServiceCannotStart } from '../macosService.ts';
import { plainLine } from '../render.ts';
import { resolveBrowserLaunch, validateSalidiumPort } from '../runtime.ts';

const require = createRequire(import.meta.url);

export const VERSION: string = (() => {
  for (const path of ['../../package.json', '../package.json', './package.json']) {
    try {
      return (require(path) as { version: string }).version;
    } catch {
      // The published package keeps metadata above bundle/; always-on mode copies it beside us.
    }
  }
  return '0.0.0';
})();

export const userHome = homedir();
export const salidiumHome = resolveSalidiumHome(userHome);

export interface ProviderObservation {
  id: 'claude-code' | 'codex';
  name: string;
  detected: boolean;
  liveHooksSupported: boolean;
  hookStatus: 'configured' | 'not-configured' | 'partial' | 'invalid' | null;
  missingEvents: string[];
  hookTrust: 'trusted' | 'untrusted' | 'modified' | 'managed' | 'unknown' | null;
  hookTrustIssue: string | null;
}

export async function observeProviders(): Promise<ProviderObservation[]> {
  const context: IntegrationContext = { userHome, salidiumHome };
  return Promise.all(
    providerIntegrations.map(async (provider) => {
      const detection = provider.detect(context);
      const inspection =
        detection.detected && provider.liveHooksSupported(context)
          ? provider.inspect(context)
          : undefined;
      // Only Codex knows whether its hooks were approved, and asking it means starting it, which
      // makes it contact its own servers. Salidium does not do that by itself.
      const asksApproval =
        provider.id === 'codex' && detection.detected && inspection?.status !== 'not-configured';
      return {
        id: provider.id,
        name: provider.name,
        detected: detection.detected,
        liveHooksSupported: provider.liveHooksSupported(context),
        hookStatus: inspection?.status ?? null,
        missingEvents: [...(inspection?.missingEvents ?? [])],
        hookTrust: asksApproval ? 'unknown' : null,
        hookTrustIssue: asksApproval ? HOOK_TRUST_NOT_ASKED : null,
      };
    }),
  );
}

export function localRetention(): CollectionStatus['store']['retention'] {
  const db = daemonPaths(salidiumHome).db;
  if (!existsSync(db)) return null;
  try {
    const store = new SqliteStore(db, { readOnly: true });
    try {
      return retentionInForce(createFileOperationalConfigBackend(salidiumHome), store);
    } finally {
      store.close();
    }
  } catch {
    return null;
  }
}

export async function readEffectiveOperationalConfig(
  daemon: DaemonJson | undefined,
  presence: Presence,
): Promise<EffectiveOperationalConfig> {
  if (daemon && presence === 'reachable') {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/config`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
      signal: AbortSignal.timeout(2_000),
      // Without an answer the file is read below, which holds the same settings.
    }).catch(() => undefined);
    if (response?.ok) return EffectiveOperationalConfigSchema.parse(await response.json());
  }
  return resolveOperationalConfig(salidiumHome, {
    migrate: true,
    retentionFallback: localRetention() ?? undefined,
  });
}

export const isTimeout = (error: unknown): boolean =>
  error instanceof Error && error.name === 'TimeoutError';

/** The daemon said who it is, and then no more. */
export const NOT_IN_TIME =
  'Salidium is running but has not answered in time. Try again in a minute.\n';

export function changeNotAnswered(error: unknown): never {
  if (!isTimeout(error)) throw error;
  throw new Error(
    'Salidium is busy and has not answered yet, so the change may be made already. `npx salidium config show` says what is set.',
  );
}

/** Has the running daemon make a change of settings, unless they changed since they were read. */
export async function changeLiveConfig(
  daemon: DaemonJson,
  patch: Record<string, Record<string, unknown>>,
  answerWithinMs = 10_000,
): Promise<EffectiveOperationalConfig> {
  const { revision } = await readEffectiveOperationalConfig(daemon, 'reachable');
  const response = await fetch(`http://127.0.0.1:${daemon.port}/api/operations/config`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
      'If-Match': String(revision),
    },
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(answerWithinMs),
  }).catch(changeNotAnswered);
  if (!response.ok) throw new Error(refusal('configuration', response.status));
  return EffectiveOperationalConfigSchema.parse(await response.json());
}

function withOfflineStore(run: (store: SqliteStore) => void): void {
  const db = daemonPaths(salidiumHome).db;
  if (!existsSync(db)) return;
  const store = new SqliteStore(db);
  try {
    run(store);
  } finally {
    store.close();
  }
}

/**
 * Before an offline change, so that whatever differs afterwards is that change. First, so a store
 * that is busy changes nothing. A reset names the key it resets: see `resetRetentionCopy`.
 */
export function settleOfflineRetention(reset?: { key: OperationalConfigKey | undefined }): void {
  withOfflineStore((store) => {
    reconcileRetention(createFileOperationalConfigBackend(salidiumHome), store);
    if (reset) resetRetentionCopy(store, reset.key);
  });
}

/** After an offline change: the limit in the file, or the one that was in force without one there. */
export function agreeOfflineRetention(): void {
  withOfflineStore((store) => {
    const { stored } = readOperationalConfig(salidiumHome);
    store.agreeRetentionPolicy(
      stored.settings.retention?.days ?? store.retentionPolicy(),
      configurationStamp(stored),
    );
  });
}

export async function readOperationsOverview(
  daemon: DaemonJson | undefined,
  presence: Presence,
  providers: ProviderObservation[],
): Promise<OperationsOverview> {
  if (daemon && presence === 'reachable') {
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/operations`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) {
        const overview = OperationsOverviewSchema.parse(await response.json());
        overview.health.hooks = providers.map((provider) => ({
          id: provider.id,
          name: provider.name,
          detected: provider.detected,
          configuration:
            provider.hookStatus ?? (provider.detected ? 'unavailable' : 'not-configured'),
          trust: provider.id === 'codex' ? (provider.hookTrust ?? 'unknown') : 'not-applicable',
        }));
        return overview;
      }
    } catch {
      // The direct local observation below remains useful if the daemon disappeared mid-read.
    }
  }
  const config = await readEffectiveOperationalConfig(daemon, presence);
  const queue = inspectQueue(salidiumHome, { entryLimit: 1 });
  const collection = await collectionStatus(
    daemon,
    presence,
    providers.some(
      (provider) => provider.hookStatus !== null && provider.hookStatus !== 'not-configured',
    ),
    {
      files: queue.totalFiles ?? 0,
      bytes: queue.totalBytes ?? 0,
      oldestAt: oldestWaitingAt(queue),
    },
  );
  const db = daemonPaths(salidiumHome).db;
  let schemaVersion: number | null = null;
  let layoutVersion: number | null = null;
  let storeProblem: string | undefined;
  let history: Parameters<typeof createHealthSnapshot>[0]['history'] = [];
  if (existsSync(db)) {
    try {
      const layout = inspectStoreLayout(db);
      schemaVersion = layout.schemaVersion;
      layoutVersion = layout.layoutVersion;
      const store = new SqliteStore(db, { readOnly: true });
      try {
        const cutoff = new Date(
          Date.now() - config.values.health.historyMinutes.value * 60_000,
        ).toISOString();
        history = store.healthSamples(cutoff, 17_280);
      } finally {
        store.close();
      }
    } catch (error) {
      // An older store is not opened for migration here. A damaged one keeps the daemon from starting.
      storeProblem = storeDamage(error);
    }
  }
  const health = createHealthSnapshot({
    home: salidiumHome,
    queue,
    collection,
    daemon: {
      state:
        presence === 'reachable'
          ? 'running'
          : presence === 'unresponsive'
            ? 'unresponsive'
            : 'stopped',
      pid: daemon && presence !== 'absent' ? daemon.pid : null,
      startedAt: daemon && presence !== 'absent' ? daemon.startedAt : null,
      version: daemon && presence !== 'absent' ? daemon.version : null,
    },
    hooks: providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      detected: provider.detected,
      configuration: provider.hookStatus ?? (provider.detected ? 'unavailable' : 'not-configured'),
      trust: provider.id === 'codex' ? (provider.hookTrust ?? 'unknown') : 'not-applicable',
    })),
    maintenance: readMaintenanceState(salidiumHome),
    config,
    history,
    schemaVersion,
    layoutVersion,
    ...(storeProblem ? { storeProblem } : {}),
  });
  return {
    contractVersion: 1,
    config,
    health,
    alerts: await evaluateLocalAlerts(salidiumHome, health, config),
  };
}

/** Why the store of this home cannot be read, or nothing. Reads only its first pages. */
export function storeProblemNow(): string | undefined {
  const { db } = daemonPaths(salidiumHome);
  if (!existsSync(db)) return undefined;
  try {
    inspectStoreLayout(db);
    return undefined;
  } catch (error) {
    return storeDamage(error);
  }
}

/** What a person can do about a store that cannot be read. */
export function storeDamageAdvice(running = false): string {
  const { db } = daemonPaths(salidiumHome);
  const what = running
    ? `A part of the store cannot be read, and what is in it is missing: ${db}. Stop Salidium first. Then put`
    : `The store cannot be read, so Salidium cannot start: ${db}. Put`;
  return `${what} a copy of it back, or move the file away: Salidium then starts a new store from the recent session files of your agents.`;
}

export function queueLabel(status: CollectionStatus): string {
  return `${status.queue.files.toLocaleString()} file${status.queue.files === 1 ? '' : 's'}, ${formatBytes(status.queue.bytes)}`;
}

export function retentionLabel(retention: CollectionStatus['store']['retention']): string {
  if (retention === null) return 'Unavailable';
  return retention === 'forever' ? 'Forever' : `${retention} days`;
}

/**
 * What the store holds, in one line. A home where Salidium has never run has no store, which is no
 * fault, so it is not called unavailable like one that cannot be read.
 */
export function storeLabel(store: {
  bytes: number | null;
  retention: CollectionStatus['store']['retention'];
  lastIngestAt?: string | null | undefined;
}): string {
  if (store.bytes === null && !existsSync(daemonPaths(salidiumHome).db))
    return 'Not made yet; Salidium makes it at the first start';
  // Without a limit that could be read, the store itself could not be read either.
  const none = store.retention === null ? 'unavailable' : 'none yet';
  const last = store.lastIngestAt ? localTime(store.lastIngestAt) : none;
  return `${store.bytes === null ? 'Unavailable' : formatBytes(store.bytes)}, retention ${retentionLabel(store.retention).toLowerCase()}, last ingest ${last}`;
}

export function collectionStatusLabel(status: CollectionStatus): string {
  if (!status.pause)
    return status.state === 'paused' ? 'Paused; until when cannot be read' : 'Active';
  const until = personalPauseUntil();
  if (status.pause.reason === 'stop')
    return `On hold until Salidium starts${until ? `. Your pause goes on until ${localTime(until)}` : ''}`;
  // Storage work sets one while it holds the store, and leaves it when it is killed.
  if (readCollectionPause(salidiumHome)?.manualFrom === null)
    return 'On hold for storage work, until Salidium starts';
  return `Paused until ${localTime(status.pause.expiresAt)}, or until \`npx salidium resume\``;
}

/** Until when a pause a person set goes on, or undefined when none does. A stop does not end it. */
export function personalPauseUntil(now = new Date()): string | undefined {
  const until = readCollectionPause(salidiumHome)?.manualUntil;
  return until != null && Date.parse(until) > now.getTime() ? until : undefined;
}

/** For a command that starts Salidium: a person who starts it may expect that it records again. */
export function sayPauseGoesOn(): void {
  const until = personalPauseUntil();
  if (until !== undefined)
    process.stderr.write(
      `Your pause goes on until ${localTime(until)}. End it with \`npx salidium resume\`.\n`,
    );
}

/**
 * What a person can use of the gaps: when it was, and that a report of that time may lack something.
 * How much is missing was never counted, and a pause a person asked for is no gap.
 */
export function gapLines(gaps: CollectionStatus['gaps']): string[] {
  const lines: string[] = [];
  const since = gaps.active
    .map(({ firstDroppedAt }) => firstDroppedAt)
    .filter((at) => at !== null)
    .sort()[0];
  if (gaps.active.length > 0)
    lines.push(
      `Salidium cannot record everything ${since ? `since ${localTime(since)}` : 'at the moment'}. Reports of that time may lack something.`,
    );
  const ended = gaps.recovered.filter(({ reason }) => reason !== REQUESTED_PAUSE);
  const last = ended.at(-1);
  if (last?.recoveredAt) {
    const when = last.firstDroppedAt
      ? `from ${localTime(last.firstDroppedAt)} to ${localTime(last.recoveredAt)}`
      : `until ${localTime(last.recoveredAt)}`;
    lines.push(
      ended.length === 1
        ? `Salidium could not record everything ${when}. Reports of that time may lack something.`
        : `Salidium could not record everything at ${ended.length} times, the last ${when}. Reports of these times may lack something. All of them: npx salidium open --storage`,
    );
  }
  if (gaps.omittedEpisodes > 0)
    lines.push(
      gaps.omittedEpisodes === 1
        ? '1 older time is no longer listed.'
        : `${gaps.omittedEpisodes} older times are no longer listed.`,
    );
  return lines;
}

/**
 * One line when the settings file holds something Salidium cannot use. It then uses none of it, and
 * the limit for old sessions that held before goes on deleting. Undefined when the file is fine.
 */
export function settingsFileProblem(store?: SqliteStore): string | undefined {
  if (readOperationalConfig(salidiumHome).warning === undefined) return undefined;
  const { current, legacy } = operationalConfigPaths(salidiumHome);
  const path = existsSync(current) ? current : legacy;
  const limit = store
    ? retentionInForce(createFileOperationalConfigBackend(salidiumHome), store)
    : localRetention();
  const holds =
    limit === null
      ? 'the last limit for old sessions goes on'
      : limit === 'forever'
        ? 'no session is deleted for its age'
        : `sessions older than ${limit} days are deleted`;
  return `${path} ${settingsFault(path)}, so Salidium does not use this file: ${holds}.`;
}

function settingsFault(path: string): string {
  let days: unknown;
  try {
    const file = JSON.parse(readFileSync(path, 'utf8')) as {
      settings?: { retention?: { days?: unknown } };
    } | null;
    days = file?.settings?.retention?.days;
  } catch {
    return 'cannot be read';
  }
  return days === undefined || RetentionDaysSchema.safeParse(days).success
    ? 'holds a setting that Salidium does not know'
    : `sets a limit of ${plainLine(JSON.stringify(days))} for old sessions. It can only be "forever", 30, 90 or 365`;
}

export function hookStatusLabel(status: string | null): string {
  if (status === 'configured') return 'Connected';
  if (status === 'partial') return 'Incomplete';
  if (status === 'invalid') return 'Configuration needs repair';
  return 'Not connected';
}

/** Why the approval of a Codex hook is not reported. */
export const HOOK_TRUST_NOT_ASKED = 'Salidium does not start Codex to ask; run /hooks in Codex';

export function hookTrustLabel(trust: string | null): string {
  if (trust === 'trusted') return 'Approved';
  if (trust === 'managed') return 'Managed';
  if (trust === 'untrusted') return 'Approval required';
  if (trust === 'modified') return 'Changed since approval';
  return 'Not known, see /hooks in Codex';
}

export async function setCollectionState(
  action: 'pause' | 'resume',
  reason: 'manual' | 'stop' | 'maintenance' = 'manual',
): Promise<CollectionStatus> {
  const daemon = readDaemonJson(salidiumHome);
  const presence = await presenceOf(daemon);
  if (daemon && presence === 'reachable') {
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/collection`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action, reason }),
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return CollectionStatusSchema.parse(await response.json());
    } catch {
      /* The marker fallback still controls the relay if the daemon disappeared after presence. */
    }
  }
  if (action === 'pause') writeCollectionPause(salidiumHome, reason);
  else clearCollectionPause(salidiumHome);
  return collectionStatus(daemon, presence, configuredHookPresent());
}

/** Ends a stop, a pause whose time is over or one nobody can read, and leaves a person's own pause. */
export async function implicitlyResumeCollection(): Promise<void> {
  if (!existsSync(daemonPaths(salidiumHome).pauseFile)) return;
  if (personalPauseUntil() !== undefined) {
    endStop(salidiumHome);
    return;
  }
  const daemon = readDaemonJson(salidiumHome);
  if (daemon && (await presenceOf(daemon)) === 'reachable') {
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/collection`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ action: 'resume' }),
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return;
    } catch {
      /* Fall through to the marker operation if the daemon disappeared during the request. */
    }
  }
  clearCollectionPause(salidiumHome);
}

export async function collectionStatus(
  daemon: DaemonJson | undefined,
  presence: Presence,
  anyHooksConfigured: boolean,
  queue?: CollectionStatus['queue'],
): Promise<CollectionStatus> {
  let observedPresence = presence;
  if (daemon && presence === 'reachable' && queue === undefined) {
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/collection`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok) return CollectionStatusSchema.parse(await response.json());
    } catch {
      /* The direct observation below still reports the queue and store file. */
    }
    observedPresence = await presenceOf(daemon);
  }
  let retention: CollectionStatus['store']['retention'] = null;
  let lastIngestAt: string | undefined;
  const db = daemonPaths(salidiumHome).db;
  if (observedPresence === 'absent' && existsSync(db)) {
    try {
      const store = new SqliteStore(db, { readOnly: true });
      try {
        retention = retentionInForce(createFileOperationalConfigBackend(salidiumHome), store);
        const latest = store.listSessions(1)[0];
        lastIngestAt = latest?.lastEventAt ?? latest?.startedAt;
      } finally {
        store.close();
      }
    } catch {
      /* Unavailable is more accurate than a default policy or timestamp. */
    }
  }
  return observeCollectionStatus({
    home: salidiumHome,
    retention,
    lastIngestAt,
    daemonReachable: observedPresence === 'reachable',
    anyHooksConfigured,
    ...(queue ? { queue } : {}),
  });
}

export function configuredHookPresent(): boolean {
  return (['claude-code', 'codex'] as const).some(
    (provider) => inspectBuiltInHooks(provider, userHome, salidiumHome).status !== 'not-configured',
  );
}

export function uiUrl(
  d: DaemonJson,
  target?: 'storage' | 'operations' | 'explore',
  repoId?: string,
): string {
  const prefix = target ? `/${target}${repoId ? `?repoId=${repoId}` : ''}&` : '';
  return `http://127.0.0.1:${d.port}/#${prefix}token=${d.token}`;
}

/**
 * The address to print. Its token opens everything Salidium holds, so it is printed only where a
 * person reads it: an agent or a script that runs the command would keep it in its own record.
 */
export function printedUrl(d: DaemonJson, terminal = Boolean(process.stdout.isTTY)): string {
  return terminal ? uiUrl(d) : `http://127.0.0.1:${d.port}/ (sign in with \`npx salidium open\`)`;
}

/** What `open` prints, since over SSH or without a desktop no browser appears. */
export function openedAddress(
  d: DaemonJson,
  target: 'storage' | 'operations' | undefined,
  noOpen: boolean,
  terminal = Boolean(process.stdout.isTTY),
): string {
  if (!terminal)
    return `http://127.0.0.1:${d.port}/ (run this in a terminal to see it with its access token)\n`;
  return `${noOpen ? '' : 'If no browser opens, go to '}${uiUrl(d, target)}\n`;
}

export interface ExplanationState {
  stored: ExplainerCadence;
  effective: ExplainerCadence;
  envOff: boolean;
  /** Which writer the daemon will use, when a running daemon could say. */
  writer?: string;
}

export function explanationStateFromApi(settings: ExplainerSettings): ExplanationState {
  const writer = explanationWriter(settings);
  return {
    stored: settings.cadence,
    effective: settings.envOff ? 'off' : settings.cadence,
    envOff: settings.envOff,
    ...(writer ? { writer } : {}),
  };
}

export function localExplanationState(): ExplanationState {
  const stored = readSettings(salidiumHome).explainerCadence;
  const effective = effectiveCadence(stored);
  return { stored, effective, envOff: effective !== stored };
}

export async function currentExplanationState(
  daemon: DaemonJson | undefined,
  presence: Presence,
): Promise<ExplanationState> {
  if (daemon && presence === 'reachable') {
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/api/settings/explainer`, {
        headers: { Authorization: `Bearer ${daemon.token}` },
        signal: AbortSignal.timeout(2_000),
      });
      if (response.ok)
        return explanationStateFromApi(ExplainerSettingsSchema.parse(await response.json()));
    } catch {
      /* A pre-settings daemon still has the stored file as a safe local answer. */
    }
  }
  return localExplanationState();
}

export function explanationStateLabel(state: ExplanationState): string {
  const mode = explanationMode(state.effective);
  return `${mode.label}${state.envOff && state.stored !== 'off' ? ' (forced by environment)' : ''} · ${mode.detail}`;
}

/**
 * How long a daemon has to say who it is. Over one second passes on a computer where agents run tests,
 * with nothing wrong. A port that nobody listens on is told at once, however long this is.
 */
const NAME_WAIT_MS = 5_000;

export async function alive(
  d: DaemonJson,
  // Its port can belong to another program by now, and that one need not answer.
  withinMs = gone(d.pid) ? 1_000 : NAME_WAIT_MS,
): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${d.port}/api/info`, {
      headers: { Authorization: `Bearer ${d.token}` },
      signal: AbortSignal.timeout(withinMs),
    });
    if (!res.ok) return false;
    const info = (await res.json()) as { pid?: unknown };
    return info.pid === d.pid;
  } catch {
    return false;
  }
}

/**
 * What `daemon.json` describes, as three states rather than two.
 *
 * `alive` answers one question, whether the tokened endpoint confirms this PID, and inside that
 * answer a timeout is indistinguishable from an absence. The probe allows some seconds; a daemon
 * importing a history may not reply inside them. So every caller that read `false` as "there is
 * nothing there" was wrong for exactly the stretch a first run occupies: `doctor` reported no
 * daemon while one was listening on the port it had just named, and the offline-maintenance guards
 * would have let a store be rewritten under a live writer.
 *
 * Signal 0 separates the two. A PID that is gone is an absence. A PID that is present and silent
 * is a daemon that has not answered yet, which is a different sentence and a different decision.
 *
 * `unresponsive` is deliberately not proof of identity: after a crash and a PID reuse it may name
 * something else entirely. Nothing signals or replaces on the strength of it. `stopDaemon` still
 * requires the tokened endpoint before it touches a process, which is why this sits beside `alive`
 * rather than replacing it.
 */
export type Presence = 'reachable' | 'unresponsive' | 'absent';

/**
 * What a command says that needs an answer, beside a process that is there and silent. The claim on
 * the history tells a daemon from another program with its old number. Before 0.10 none had a claim.
 */
export const silentDaemon = ({ pid }: DaemonJson, home = salidiumHome): string =>
  historyHolder(home) === pid
    ? `Salidium (process ${pid}) is running but did not answer. Try again in a minute; if it still does not answer then, end that process and run \`npx salidium start\`.\n`
    : `Salidium did not answer. Its last process number, ${pid}, may belong to another program by now. If Salidium has stopped, \`npx salidium start\` starts it.\n`;

export async function presenceOf(d: DaemonJson | undefined): Promise<Presence> {
  if (!d) return 'absent';
  if (await alive(d)) return 'reachable';
  return gone(d.pid) ? 'absent' : 'unresponsive';
}

/**
 * The same for a command that prints a page. Right after its start a daemon can be busy for some
 * seconds, so one that is there and silent is asked again. Who may write into the store is asked
 * with `presenceOf`. `status` and `doctor` ask again only the process that writes the history: any
 * other can be another program, and they have an answer without it.
 */
export async function presenceSoon(
  d: DaemonJson | undefined,
  ask: 'any' | 'writer' = 'any',
): Promise<Presence> {
  const until = Date.now() + NAME_WAIT_MS;
  let presence = await presenceOf(d);
  if (ask === 'writer' && presence === 'unresponsive' && historyHolder(salidiumHome) !== d?.pid)
    return presence;
  while (presence === 'unresponsive' && Date.now() < until) {
    await sleep(200);
    presence = await presenceOf(d);
  }
  return presence;
}

/**
 * Whether the store already has a writer that offline maintenance must not join.
 *
 * Silence counts. The question here is not who is there, it is whether this process may take the
 * store for itself, and the only safe reading of an unanswered probe is that it may not.
 */
export async function storeHasWriter(d: DaemonJson | undefined): Promise<boolean> {
  return (await presenceOf(d)) !== 'absent' || historyIsClaimed(salidiumHome);
}

/**
 * How long a busy daemon has to answer, and one that was asked to stop to end. Writing the store file
 * anew after an upgrade takes some 20 seconds on a busy computer.
 */
const BUSY_WAIT_MS = 60_000;

/** From the last answer of a daemon until its process is gone. */
const LEAVING_WAIT_MS = 2_000;

/**
 * Waits for a silent daemon that is known to be one, because it has the claim on the history: its
 * silence is no stale file, and a second daemon could only fail beside it. `busy` is one that kept
 * silent all the time. Any other silent process stays `unresponsive`, without a wait.
 */
async function answerOfBusyDaemon(
  silent: DaemonJson,
): Promise<{ daemon: DaemonJson | undefined; presence: Presence } | { presence: 'busy' }> {
  if (historyHolder(salidiumHome) !== silent.pid)
    return { daemon: silent, presence: 'unresponsive' };
  process.stderr.write('Salidium is running and busy at the moment. Waiting for its answer.\n');
  const until = Date.now() + BUSY_WAIT_MS;
  while (Date.now() < until) {
    await sleep(300);
    const daemon = readDaemonJson(salidiumHome);
    const presence = await presenceOf(daemon);
    if (presence !== 'unresponsive') return { daemon, presence };
  }
  return { presence: 'busy' };
}

/** For a command that changes a setting: only a daemon that keeps silent for a minute leaves it unchanged. */
export async function presenceForChange(
  d: DaemonJson | undefined,
): Promise<{ daemon: DaemonJson | undefined; presence: Presence }> {
  const presence = await presenceOf(d);
  if (!d || presence !== 'unresponsive') return { daemon: d, presence };
  const after = await answerOfBusyDaemon(d);
  return after.presence === 'busy' ? { daemon: d, presence } : after;
}

export const stillBusy = (pid: number): string =>
  `Salidium (process ${pid}) is running but has not answered for a minute. Try again in a few minutes; if it still does not answer then, end that process and run this command again`;

/** The process of `daemon.json` is there and silent, and it holds no claim, so it can be anything. */
export const leftAlone = (pid: number): string =>
  `Process ${pid} did not answer as Salidium, so it was left alone. See what it is with: ps -p ${pid}.`;

/** What a person does next when a command could not start Salidium again, because the old one still ends. */
export const START_IT_THEN =
  'When it has ended, nothing runs. To start Salidium then: npx salidium start';
export const RUN_THIS_AGAIN = 'Then run this command again.';

/** A daemon that did not end in the time that it had. Nothing was started beside it. */
export const stillEnding = (pid: number, next: string): string =>
  `Salidium (process ${pid}) was asked to stop a minute ago and is still ending. Give it a few minutes; if that process is still there then, end it.${next && ` ${next}`}`;

/** Why `stopDaemon` left a process running, for a command that needs it gone. */
export function daemonLeft(
  stopped: Awaited<ReturnType<typeof stopDaemon>>,
  next = RUN_THIS_AGAIN,
  home = salidiumHome,
): string | undefined {
  if (!stopped || stopped.exited) return undefined;
  const { pid } = stopped;
  if (stopped.busy) return `${stillBusy(pid)}.`;
  if (stopped.signaled) return stillEnding(pid, next);
  // After a crash the number in the record can belong to any program, which nobody asked anything.
  return `${leftAlone(pid)} A Salidium that is still ending needs a moment: run this again. If it is another program, delete ${daemonPaths(home).daemonJson} first.`;
}

/** The process that this command asked to end. It closes its port first, so it no longer answers. */
let asked: { pid: number; at: number } | undefined;

/** Below this a person need not hear why the command waits. */
const SAY_THAT_IT_ENDS_AFTER_MS = 3_000;

/** Asks a daemon to end, once, and says whether it did within `waitMs` of that. */
async function endDaemon(pid: number, waitMs: number, next: string): Promise<boolean> {
  // Without a word, Ctrl+C here would leave a Salidium that ends a moment later and stays away.
  const interrupted = () => {
    process.stderr.write(
      `\nInterrupted. Salidium (process ${pid}) was asked to stop and ends by itself.${next && ` ${next}`}\n`,
    );
    process.exit(130);
  };
  // Storage work has an answer of its own, and starts Salidium again.
  const isOurs = process.listenerCount('SIGINT') === 0;
  if (isOurs) process.once('SIGINT', interrupted);
  let said = false;
  try {
    if (asked?.pid !== pid) {
      process.kill(pid, 'SIGTERM');
      asked = { pid, at: Date.now() };
    }
    while (!gone(pid)) {
      const waited = Date.now() - asked.at;
      if (waited >= waitMs) return false;
      if (!said && waited >= SAY_THAT_IT_ENDS_AFTER_MS) {
        said = true;
        process.stderr.write(
          'Salidium is still busy and ends as soon as it can. Waiting for that, up to a minute.\n',
        );
      }
      await sleep(100);
    }
    return true;
  } finally {
    if (isOurs) process.off('SIGINT', interrupted);
  }
}

/**
 * Ask the running daemon to stop, and wait until its process is actually gone.
 *
 * `undefined` if there was nothing running. Otherwise the pid, whether it was safely signaled, and
 * whether it left. A PID is not identity: it is signaled only after the tokened endpoint confirms
 * that the same PID belongs to the daemon described by daemon.json. One that is busy gets the time
 * to confirm it, and `busy` says that it did not. It gets as long to end: a signal cannot be taken
 * back, so whoever leaves earlier leaves a computer on which nothing runs a moment later.
 *
 * `next` is what a person who presses Ctrl+C meanwhile has to do.
 */
export async function stopDaemon(
  next = '',
  waitMs = BUSY_WAIT_MS,
): Promise<{ pid: number; exited: boolean; signaled: boolean; busy?: true } | undefined> {
  let d = readDaemonJson(salidiumHome);
  if (!d || gone(d.pid)) return undefined;
  // A stale daemon.json must never turn an arbitrary live PID into a signal target. The tokened
  // endpoint identifies both the daemon secret and its PID; if either check fails, fail closed.
  let answers = await alive(d);
  if (!answers && gone(d.pid)) return undefined;
  if (!answers && asked?.pid !== d.pid) {
    const after = await answerOfBusyDaemon(d);
    if (after.presence === 'busy')
      return { pid: d.pid, exited: false, signaled: false, busy: true };
    if (!after.daemon || after.presence === 'absent') return undefined;
    d = after.daemon;
    answers = after.presence === 'reachable';
  }
  if (!answers && asked?.pid !== d.pid) {
    // One that ends by itself closes its port a moment before its process is gone.
    for (const until = Date.now() + LEAVING_WAIT_MS; Date.now() < until; await sleep(50))
      if (gone(d.pid)) return undefined;
    return { pid: d.pid, exited: false, signaled: false };
  }
  return { pid: d.pid, exited: await endDaemon(d.pid, waitMs, next), signaled: true };
}

/** Signal 0 checks for the process without touching it; it throws ESRCH once there is none. */
export function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

export async function liveStoreWriteBlocked(action: string): Promise<boolean> {
  const daemon = readDaemonJson(salidiumHome);
  if (!(await storeHasWriter(daemon))) return false;
  if (daemon && (await presenceOf(daemon)) === 'unresponsive') {
    process.stderr.write(`${silentDaemon(daemon)}Nothing was changed.\n`);
    return true;
  }
  process.stderr.write(
    `stop Salidium before you ${action}; offline maintenance will not migrate or rewrite a store under a running daemon\n`,
  );
  return true;
}

export async function ensureDaemon(): Promise<DaemonJson> {
  let existing = readDaemonJson(salidiumHome);
  let presence = await presenceOf(existing);
  /*
   * A present but silent daemon is usually a busy one, and the probe's seconds are shorter than a
   * large import. Waiting briefly is what stops a first run from spawning a replacement into the
   * port the busy daemon is already holding, which surfaced as `daemon did not start`.
   *
   * Bounded, and it falls through unchanged when the silence outlasts it: a `daemon.json` left by
   * a crash can name a PID that now belongs to something else, and starting a fresh daemon is the
   * recovery from that. Waiting forever would turn a stale file into a product that will not run.
   */
  for (let i = 0; presence === 'unresponsive' && i < 3; i++) {
    await sleep(300);
    existing = readDaemonJson(salidiumHome);
    presence = await presenceOf(existing);
  }
  if (existing && presence === 'unresponsive') {
    const after = await answerOfBusyDaemon(existing);
    if (after.presence === 'busy') throw new Error(stillBusy(existing.pid));
    ({ daemon: existing, presence } = after);
  }
  if (existing && presence === 'reachable') {
    const runtimeCompatible =
      existing.version === VERSION &&
      existing.protocolVersion === PROTOCOL_VERSION &&
      existing.storeSchemaVersion === SCHEMA_VERSION;
    if (runtimeCompatible) return existing;
    checkDaemonCanStart();
    const oldVersion = existing.version || 'unknown';
    const ordering = compareSemver(oldVersion, VERSION);
    if (ordering === undefined)
      throw new Error(
        `daemon version ${oldVersion} cannot be compared with this CLI (${VERSION}); run \`npx salidium@latest restart\``,
      );
    if (ordering > 0)
      throw new Error(
        `daemon ${oldVersion} is newer than this CLI (${VERSION}); run \`npx salidium@latest\``,
      );
    // One that ended by itself meanwhile is gone too, and then the new one starts all the same.
    const left = daemonLeft(await stopDaemon(START_IT_THEN), START_IT_THEN);
    if (left) throw new Error(left);
    const reason =
      oldVersion !== VERSION
        ? `${oldVersion} to ${VERSION}`
        : `runtime protocol ${existing.protocolVersion ?? 'unknown'} / store ${existing.storeSchemaVersion ?? 'unknown'} to ${PROTOCOL_VERSION} / ${SCHEMA_VERSION}`;
    process.stdout.write(`updating daemon ${reason}\n`);
  }
  checkDaemonCanStart();
  const managed = kickstartManagedDaemon({ home: salidiumHome, userHome, version: VERSION });
  if (managed.kind === 'failed') throw new Error(managed.message);
  if (managed.kind === 'started') {
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const launched = readDaemonJson(salidiumHome);
      if (launched && (await alive(launched, 1_000))) return launched;
    }
    throw new Error(
      `The login service was asked to start Salidium, which has not answered yet. Look again in a minute: npx salidium status. If it is stopped then, the reason is in ${daemonPaths(salidiumHome).startupLogFile}`,
    );
  }
  const script = process.argv[1] ?? '';
  const paths = daemonPaths(salidiumHome);
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  // The inherited descriptor is only a small launcher/crash stream. Structured daemon logging
  // owns daemon.log separately and can rotate/reopen it safely without renaming under this fd.
  rotateLogFile(paths.startupLogFile, 256 * 1024, 1);
  const log = openSync(paths.startupLogFile, 'a', 0o600);
  chmodSync(paths.startupLogFile, 0o600);
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, [...process.execArgv, script, 'daemon'], {
      detached: true,
      stdio: ['ignore', log, log],
      env: { ...process.env, SALIDIUM_LOG_FILE: paths.logFile },
    });
  } finally {
    closeSync(log);
  }
  let childFailure: string | undefined;
  child.once('error', (error) => {
    childFailure = error.message;
  });
  child.once('exit', (code, signal) => {
    childFailure = `exited ${code === null ? `from signal ${signal ?? 'unknown'}` : `with code ${code}`}`;
  });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if (childFailure)
      throw new Error(
        `daemon ${childFailure} before it became ready: ${startupFailureReason(paths.startupLogFile)}`,
      );
    const d = readDaemonJson(salidiumHome);
    if (d && d.pid === child.pid && (await alive(d, 1_000))) return d;
  }
  // Its process is still there. A busy computer can take longer than this to start one.
  throw new Error(
    `Salidium was started (process ${child.pid}) but has not answered yet. Look again in a minute: npx salidium status`,
  );
}

/*
 * Why the daemon would not start, in the words it used, rather than the path to where it said them.
 *
 * A start that fails writes the reason to the startup log and then this reported only the file
 * name, so the whole message was an instruction to go and read something. In the menu bar that is
 * worse than useless: the alert cannot be copied out easily and the reader is holding a modal that
 * names an absolute path in a state directory. The last line of that log is the reason, and it is
 * one line, so it belongs in the sentence. The path stays for the cases the last line does not
 * settle.
 */
export function startupFailureReason(logFile: string): string {
  try {
    const lines = readFileSync(logFile, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const last = lines.at(-1);
    if (last) return `${last.slice(0, 200)} (see ${logFile})`;
  } catch {
    /* An unreadable or absent log is itself unremarkable; the path is still worth naming. */
  }
  return `see ${logFile}`;
}

/** Compares ordinary semver versions without adding a runtime dependency to the bundled CLI. */
export function compareSemver(left: string, right: string): -1 | 0 | 1 | undefined {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
    if (!match?.[1] || !match[2] || !match[3]) return undefined;
    return {
      core: [Number(match[1]), Number(match[2]), Number(match[3])],
      prerelease: match[4]?.split('.'),
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return undefined;
  for (let i = 0; i < 3; i++) {
    if (a.core[i] === b.core[i]) continue;
    return (a.core[i] ?? 0) < (b.core[i] ?? 0) ? -1 : 1;
  }
  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const av = a.prerelease[i];
    const bv = b.prerelease[i];
    if (av === bv) continue;
    if (av === undefined) return -1;
    if (bv === undefined) return 1;
    const an = /^\d+$/.test(av) ? Number(av) : undefined;
    const bn = /^\d+$/.test(bv) ? Number(bv) : undefined;
    if (an !== undefined && bn !== undefined) return an < bn ? -1 : 1;
    if (an !== undefined) return -1;
    if (bn !== undefined) return 1;
    return av < bv ? -1 : 1;
  }
  return 0;
}

export function openBrowser(url: string): void {
  const launch = resolveBrowserLaunch(url);
  if (!launch) return;
  try {
    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: 'ignore',
      env: launch.environment,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* printing the URL is enough */
  }
}

export function essentialValidations(): IntegrationValidation[] {
  const validations: IntegrationValidation[] = [];
  const [major] = process.versions.node.split('.').map(Number);
  validations.push({
    level: major !== undefined && major >= 24 ? 'ok' : 'attention',
    message:
      major !== undefined && major >= 24
        ? `Node ${process.versions.node} is supported`
        : `Node ${process.versions.node} needs version 24 or newer`,
  });

  try {
    validateSalidiumHistoryDays(process.env.SALIDIUM_HISTORY_DAYS);
  } catch (error) {
    validations.push({
      level: 'attention',
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const explainer = getExplainerStatus();
  if (explainer.mode === 'invalid') {
    validations.push({
      level: 'attention',
      message: 'SALIDIUM_EXPLAINER must be auto, claude, codex, ollama, or off',
    });
  } else if (explainer.mode === 'off') {
    validations.push({ level: 'info', message: 'Visual explanations are off' });
  } else if (explainer.available.length === 0) {
    validations.push({
      level: 'info',
      message:
        'Visual explanations are unavailable until a claude, codex, or ollama command is on PATH',
    });
  } else {
    validations.push({ level: 'ok', message: `Visual explainer is available` });
  }

  validations.push({
    level: defaultUiDist() ? 'ok' : 'attention',
    message: defaultUiDist() ? 'Interface build is available' : 'Interface build is missing',
  });
  return validations;
}

/** Throws when a daemon could not start here. Asked before one is stopped to be started again. */
export function checkDaemonCanStart(): void {
  validateDaemonEnvironment();
  const reason = whyServiceCannotStart({ home: salidiumHome, userHome, version: VERSION });
  if (reason) throw new Error(reason);
}

export function validateDaemonEnvironment(): void {
  validateSalidiumPort(process.env.SALIDIUM_PORT);
  validateSalidiumHistoryDays(process.env.SALIDIUM_HISTORY_DAYS);
}
