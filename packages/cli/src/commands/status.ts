import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { formatBytes, localTime } from '@salidium/core';
import {
  acknowledgeLocalAlert,
  claimHistory,
  collectionStatusFromHealth,
  compactionShortage,
  type DaemonJson,
  daemonPaths,
  HistoryInUseError,
  inspectQueue,
  readDaemonJson,
  readMaintenanceState,
  runRetentionCompactionMaintenance,
  runStorageOptimizationMaintenance,
  SqliteStore,
  storageOptimizationPreflight,
} from '@salidium/daemon';
import type {
  LocalAlertState,
  OperationsHealthSnapshot,
  QueueInspection,
} from '@salidium/protocol';
import { refusal } from '../daemonAnswer.ts';
import { inspectMacOSService, serviceStateProblem } from '../macosService.ts';
import {
  checkDaemonCanStart,
  collectionStatus,
  collectionStatusLabel,
  configuredHookPresent,
  currentExplanationState,
  daemonLeft,
  ensureDaemon,
  explanationStateLabel,
  gapLines,
  hookStatusLabel,
  hookTrustLabel,
  observeProviders,
  type Presence,
  type ProviderObservation,
  personalPauseUntil,
  presenceOf,
  presenceSoon,
  readOperationsOverview,
  salidiumHome,
  sayPauseGoesOn,
  setCollectionState,
  silentDaemon,
  stopDaemon,
  storeDamageAdvice,
  storeLabel,
  userHome,
  VERSION,
} from './shared.ts';

/*
 * An absent estimate says which of the two reasons it is absent for.
 *
 * Everything null read "Unavailable (needs at least two exact samples)", which for the drain rate
 * was printed directly under a velocity line reporting eighty-four of them. `drainRate` is null
 * whenever the queue is not shrinking, and `timeToEmpty` whenever it is not shrinking or is
 * already empty; neither has anything to do with how many samples there are.
 */
export function estimateLabel(
  estimate: OperationsHealthSnapshot['estimates']['queueVelocity'],
  absent = 'Unavailable (needs two measurements)',
): string {
  if (!estimate) return absent;
  const value =
    estimate.unit === 'bytes/minute'
      ? `${formatBytes(Math.abs(estimate.value))}/minute`
      : Math.abs(estimate.value).toFixed(1);
  /*
   * The sign comes from the number as shown, not the number as measured. A velocity of -0.004
   * files per minute is negative and rounds to 0.0, which printed as "−0.0 files/minute".
   */
  const zero = /^[0.]+(?: B\/minute)?$/.test(value);
  const sign = zero ? '' : estimate.value < 0 ? '−' : '+';
  const unit = estimate.unit === 'bytes/minute' ? '' : ` ${estimate.unit}`;
  return `${sign}${value}${unit} · derived from ${estimate.samples} samples over ${Math.round(estimate.sampleWindowSeconds)}s`;
}

export function maintenancePhaseLabel(phase: string): string {
  if (phase === 'failure') return 'Did not finish';
  if (phase === 'recovery') return 'Recovering';
  if (phase === 'completed') return 'Finished';
  if (phase === 'running') return 'Running';
  return phase;
}

/** Each alert in words. Its id is said nowhere else, and `acknowledge` asks for it. */
export function alertLines({ active }: LocalAlertState): string[] {
  if (active.length === 0) return ['Alerts: none'];
  return [
    `Alerts: ${active.length} active`,
    ...active.flatMap(({ id, state, title, detail }) =>
      state === 'acknowledged'
        ? [`  ${title}. ${detail} (acknowledged)`]
        : [
            `  ${title}. ${detail}`,
            `    Put it aside until it is over: npx salidium maintenance acknowledge ${id}`,
          ],
    ),
  ];
}

/** What `maintenance optimize --dry-run` says: how large the store is, and what the work needs. */
export function optimizationPreviewLine(
  preview: Pick<
    ReturnType<typeof storageOptimizationPreflight>,
    'beforeBytes' | 'requiredFreeBytes' | 'canRun' | 'blockers'
  > & { queue: { totalFiles: number | null } },
): string {
  const queued = preview.queue.totalFiles;
  const files = `${queued === null ? 'an unknown number of' : queued.toLocaleString()} file${queued === 1 ? '' : 's'}`;
  return `Optimization preview: the store has ${formatBytes(preview.beforeBytes)}, the work needs about ${formatBytes(preview.requiredFreeBytes)} of free disk, and ${files} wait${queued === 1 ? 's' : ''} to be read. ${preview.canRun ? 'Ready.' : `Blocked: ${preview.blockers.join('; ')}.`}`;
}

/**
 * Both halves are labelled projections: a rate measured over an hour does not run overnight. Before
 * about an hour of samples there is no day at all, because Salidium first reads what was there
 * before. The page and the menu bar wait as long.
 */
export function storageProjection(
  total: number | null,
  growth: OperationsHealthSnapshot['estimates']['storageGrowth'],
  warnAt: number,
): string {
  const parts: string[] = [];
  if (growth && growth.value > 0 && growth.sampleWindowSeconds >= 55 * 60)
    parts.push(`about ${formatBytes(growth.value * 60 * 24)} a day at this rate`);
  if (total !== null) {
    const mark = formatBytes(warnAt);
    const room = formatBytes(warnAt - total);
    parts.push(
      total >= warnAt
        ? `past its ${mark} warning mark`
        : room === mark
          ? `warns at ${mark}`
          : `${room} below its ${mark} warning mark`,
    );
  }
  return parts.join(' · ');
}

export async function statusCommand(options: {
  json: boolean;
  quiet: boolean;
  watch: boolean;
  intervalSeconds: number;
}): Promise<number> {
  if (
    !Number.isFinite(options.intervalSeconds) ||
    options.intervalSeconds < 0.5 ||
    options.intervalSeconds > 60
  ) {
    process.stderr.write('--interval must be from 0.5 to 60 seconds\n');
    return 2;
  }
  let interrupted = false;
  let wakeWatch: (() => void) | undefined;
  const interrupt = () => {
    interrupted = true;
    wakeWatch?.();
  };
  if (options.watch) {
    process.once('SIGINT', interrupt);
    process.stdout.once('error', interrupt);
  }
  let lastExit = 0;
  let providers: ProviderObservation[] = [];
  let nextProviderInspectionAt = 0;
  const service = inspectMacOSService({ home: salidiumHome, userHome });
  const serviceProblem = serviceStateProblem(service, VERSION);
  try {
    do {
      const daemon = readDaemonJson(salidiumHome);
      const presence = await presenceSoon(daemon, 'writer');
      const explanations = await currentExplanationState(daemon, presence);
      if (Date.now() >= nextProviderInspectionAt) {
        providers = await observeProviders();
        nextProviderInspectionAt = Date.now() + 5 * 60_000;
      }
      const operations = await readOperationsOverview(daemon, presence, providers);
      const collection = collectionStatusFromHealth(operations.health);
      lastExit =
        presence === 'unresponsive'
          ? 1
          : operations.health.overall === 'critical'
            ? 4
            : presence === 'reachable'
              ? 0
              : 1;
      if (options.quiet) return lastExit;
      if (options.watch && process.stdout.isTTY && !options.json)
        process.stdout.write('\u001b[2J\u001b[H');
      if (options.json) {
        process.stdout.write(
          `${JSON.stringify({
            contractVersion: 1,
            daemon:
              daemon && presence !== 'absent'
                ? { ...daemon, token: undefined, presence }
                : { presence },
            collection,
            explanations,
            service,
            providers,
            operations,
          })}\n`,
        );
      } else {
        const health = operations.health;
        const sizeClause =
          health.store.totalBytes !== null
            ? ` · ${formatBytes(health.store.totalBytes)} of session history`
            : '';
        process.stdout.write(
          health.daemon.state === 'running'
            ? health.collection.state === 'active'
              ? `Salidium keeps running in the background${sizeClause}; see it ${service.menuLoaded ? 'in the menu bar or ' : ''}here, and stop it with \`npx salidium stop\`${service.installed && service.enabled ? ' or `npx salidium service disable`' : ''}.\n`
              : `Salidium is running in the background with collection paused${sizeClause}; resume with \`npx salidium resume\` or stop with \`npx salidium stop\`.\n`
            : daemon && presence === 'unresponsive'
              ? silentDaemon(daemon)
              : `Salidium is stopped${sizeClause}. ${serviceProblem ?? 'Start it with `npx salidium` or manage storage with `npx salidium storage`.'}\n`,
        );
        /*
         * One line about the daemon, in one shape.
         *
         * A stopped daemon printed a bare "not running" and then "Daemon: Stopped" directly under
         * it, and an unresponsive one changed the label itself to "Daemon running:" so the colon
         * fell in a different column than the six lines below it. The bare line existed because
         * `daemonLaunch.test.ts` asserted on it; what that test is for is that `status` reports a
         * dead daemon, which "Daemon: Stopped" says on its own.
         */
        process.stdout.write(
          health.daemon.state === 'running'
            ? `Daemon: Running · pid ${health.daemon.pid}${health.daemon.startedAt ? ` · since ${localTime(health.daemon.startedAt)}` : ''}\n`
            : health.daemon.state === 'unresponsive'
              ? `Daemon: Not answering · pid ${health.daemon.pid}\n`
              : 'Daemon: Stopped\n',
        );
        process.stdout.write(
          daemon && presence !== 'absent'
            ? `Local endpoint: http://127.0.0.1:${daemon.port} · state ${salidiumHome}\n`
            : `State directory: ${salidiumHome}\n`,
        );
        if (service.supported)
          process.stdout.write(
            service.installed
              ? `Always-on: ${service.enabled ? 'Enabled' : 'Disabled'} · daemon ${service.daemonLoaded ? 'loaded' : 'not loaded'} · menu bar ${service.menuLoaded ? 'loaded' : 'not loaded'}\n`
              : service.manifestInvalid
                ? `Always-on: Invalid installation manifest (${service.paths.manifest})\n`
                : service.leftBehind
                  ? 'Always-on: Orphaned login items remain · remove with npx salidium service uninstall\n'
                  : 'Always-on: Not installed · enable with npx salidium service install\n',
          );
        // A running Salidium goes on without its Node.js, until the next login or crash.
        if (serviceProblem && health.daemon.state !== 'stopped')
          process.stdout.write(`${serviceProblem}\n`);
        process.stdout.write(`Collection: ${collectionStatusLabel(collection)}\n`);
        process.stdout.write(
          health.queue.availability === 'exact'
            ? `Queue (exact): ${(health.queue.files ?? 0).toLocaleString()} files, ${formatBytes(health.queue.bytes ?? 0)}${health.queue.oldestAt ? `, oldest ${localTime(health.queue.oldestAt)}` : ''}\n`
            : `Queue: Unavailable · ${health.queue.reason ?? 'exact scan could not complete'}\n`,
        );
        process.stdout.write(
          `Store (exact): ${storeLabel({ ...health.store, bytes: health.store.totalBytes })}\n`,
        );
        /*
         * How fast the store is filling, and how much room is left before the warning.
         *
         * "Storage growth (estimate): +499.8 KiB/minute" was already printed four lines down and
         * is a number nobody can act on: it does not say whether that is a megabyte a week or a
         * gigabyte a day. Retention defaults to keeping everything and the only other signal is an
         * alert that fires at 5 GB, which arrives once there are already 5 GB.
         */
        const projection = storageProjection(
          health.store.totalBytes,
          health.estimates.storageGrowth,
          operations.config.values.alerts.databaseSizeBytes.value,
        );
        if (projection) process.stdout.write(`Store outlook: ${projection}\n`);
        process.stdout.write(
          `Queue velocity (estimate): ${estimateLabel(health.estimates.queueVelocity)}\n`,
        );
        const sampled = health.estimates.queueVelocity !== null;
        const notShrinking = 'Unavailable (the queue is not shrinking)';
        process.stdout.write(
          `Drain rate (estimate): ${estimateLabel(
            health.estimates.drainRate,
            sampled ? notShrinking : undefined,
          )}\n`,
        );
        process.stdout.write(
          `Storage growth (estimate): ${estimateLabel(health.estimates.storageGrowth)}\n`,
        );
        process.stdout.write(
          `Time to empty (estimate): ${
            health.estimates.timeToEmpty
              ? `${Math.round(health.estimates.timeToEmpty.value)} seconds · derived`
              : health.queue.files === 0
                ? 'Already empty'
                : sampled
                  ? notShrinking
                  : 'Unavailable (needs two measurements)'
          }\n`,
        );
        process.stdout.write(
          `Health: ${health.overall === 'critical' ? 'Critical' : health.overall === 'attention' ? 'Needs attention' : health.daemon.state === 'stopped' ? 'Not running' : 'Healthy'}\n`,
        );
        if (health.store.integrity === 'failed')
          process.stdout.write(`${storeDamageAdvice(health.daemon.state === 'running')}\n`);
        process.stdout.write(`Explanations: ${explanationStateLabel(explanations)}\n`);
        process.stdout.write(
          `Maintenance: ${health.maintenance ? `${maintenancePhaseLabel(health.maintenance.phase)} · ${health.maintenance.message}` : 'Idle'}\n`,
        );
        if (health.historyUpdate)
          process.stdout.write(
            `Updating session history: ${health.historyUpdate.sessionsUpdated} of ${health.historyUpdate.sessionsTotal}${health.historyUpdate.state === 'paused' ? ' (paused)' : ''}\n`,
          );
        for (const line of alertLines(operations.alerts)) process.stdout.write(`${line}\n`);
        process.stdout.write(
          `Desktop notifications: ${operations.config.values.alerts.nativeNotifications.value ? 'On' : 'Off'}\n`,
        );
        for (const provider of providers) {
          const label = !provider.detected
            ? 'Not detected'
            : !provider.liveHooksSupported
              ? 'History only; live hooks unavailable on native Windows'
              : hookStatusLabel(provider.hookStatus);
          const trust =
            provider.id === 'codex' && provider.hookStatus !== 'not-configured'
              ? `; approval: ${hookTrustLabel(provider.hookTrust)}`
              : '';
          process.stdout.write(`${provider.name}: ${label}${trust}\n`);
        }
        for (const line of gapLines(collection.gaps)) process.stdout.write(`${line}\n`);
        if (operations.config.restartRequired.length)
          process.stdout.write(
            `Restart required for: ${operations.config.restartRequired.join(', ')}\n`,
          );
        if (!options.watch)
          process.stdout.write(
            'Control: npx salidium open · npx salidium status --watch · npx salidium pause|resume|stop\n',
          );
      }
      if (!options.watch || interrupted) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, options.intervalSeconds * 1000);
        wakeWatch = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wakeWatch = undefined;
    } while (!interrupted);
  } finally {
    if (options.watch) {
      process.off('SIGINT', interrupt);
      process.stdout.off('error', interrupt);
    }
  }
  return lastExit;
}

/**
 * Does storage work with Salidium stopped, and starts it again after that, also after Ctrl-C. The work
 * keeps its process busy until it ends. So beside a daemon it gets a process of its own, which a
 * signal can end while this one goes on.
 */
async function whileStopped(
  command: 'optimize' | 'compact',
  daemon: DaemonJson | undefined,
  presence: Presence,
  options: { json: boolean; quiet: boolean },
  work: () => void,
): Promise<number> {
  const failed = (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  };
  if (!daemon || presence !== 'reachable') {
    try {
      work();
      return 0;
    } catch (error) {
      return failed(error);
    }
  }

  try {
    checkDaemonCanStart();
  } catch (error) {
    return failed(error);
  }

  const interruption = new AbortController();
  let worker: ChildProcess | undefined;
  const interrupt = () => {
    if (!interruption.signal.aborted)
      process.stderr.write('Interrupted. Salidium goes on as before.\n');
    interruption.abort();
    worker?.kill();
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, interrupt);
  const interrupted = once(interruption.signal, 'abort');
  let resume = false;
  let exitCode = 0;
  try {
    const current = await collectionStatus(daemon, presence, configuredHookPresent());
    resume = current.state === 'active';
    if (command === 'compact' && !options.quiet && !options.json)
      process.stdout.write(
        'Pausing collection and stopping the background daemon briefly to compact storage…\n',
      );
    const drained = await Promise.race([
      maintenanceCommand('drain', ['--wait=60'], { json: false, quiet: true }),
      interrupted.then(() => 0),
    ]);
    if (drained !== 0) throw new Error('the durable queue did not empty before the deadline');
    if (!interruption.signal.aborted) {
      await setCollectionState('pause', 'maintenance');
      const stopped = await stopDaemon();
      if (!stopped?.exited)
        throw new Error(daemonLeft(stopped, '') ?? 'Salidium ended by itself meanwhile');
    }
    if (!interruption.signal.aborted) {
      worker = spawn(
        process.execPath,
        [
          ...process.execArgv,
          process.argv[1] ?? '',
          'maintenance',
          command,
          '--no-resume',
          ...(options.json ? ['--json'] : []),
          ...(options.quiet ? ['--quiet'] : []),
        ],
        { stdio: 'inherit' },
      );
      const [code, signal] = (await once(worker, 'exit')) as [number | null, string | null];
      if (code === null && !interruption.signal.aborted)
        throw new Error(`the storage work was ended by ${signal}`);
      exitCode = code ?? 0;
    }
  } catch (error) {
    exitCode = failed(error);
  } finally {
    try {
      await ensureDaemon();
      // A person may have set a pause meanwhile. Only the hold of this work ends here.
      if (resume && personalPauseUntil() === undefined) await setCollectionState('resume');
      else if (resume && !options.quiet) sayPauseGoesOn();
    } catch (error) {
      process.stderr.write(
        `The storage work is over, but Salidium was not started again: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      exitCode = 2;
    }
    for (const signal of signals) process.off(signal, interrupt);
  }
  return interruption.signal.aborted && exitCode === 0 ? 130 : exitCode;
}

export async function maintenanceCommand(
  action: string | undefined,
  args: string[],
  options: { json: boolean; quiet: boolean },
): Promise<number> {
  const command = action ?? 'status';
  const daemon = readDaemonJson(salidiumHome);
  const presence = await presenceOf(daemon);
  if (command === 'status') {
    const state = readMaintenanceState(salidiumHome);
    if (!options.quiet)
      process.stdout.write(
        options.json
          ? `${JSON.stringify(state)}\n`
          : state
            ? `${state.phase}: ${state.message}\n`
            : 'Maintenance: idle\n',
      );
    return state?.phase === 'failure' || state?.phase === 'recovery' ? 3 : 0;
  }
  function parseValueOption(
    argv: readonly string[],
    name: string,
  ): { present: false } | { present: true; value: string } | { present: true; error: string } {
    const prefix = `${name}=`;
    let found: string | undefined;
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i] ?? '';
      if (token.startsWith(prefix)) {
        const value = token.slice(prefix.length);
        if (!value) return { present: true, error: `${name} requires a value\n` };
        found = value;
      } else if (token === name) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
          return { present: true, error: `${name} requires a value\n` };
        }
        found = next;
      }
    }
    return found === undefined ? { present: false } : { present: true, value: found };
  }

  if (command === 'queue') {
    const limitFlag = parseValueOption(args, '--limit');
    if (limitFlag.present && 'error' in limitFlag) {
      process.stderr.write(limitFlag.error);
      return 2;
    }
    const asked = limitFlag.present ? limitFlag.value : undefined;
    const limit = asked === undefined ? 25 : Number(asked);
    if (!Number.isFinite(limit) || limit < 0 || limit > 200) {
      process.stderr.write('--limit must be from 0 to 200\n');
      return 2;
    }
    let queue: QueueInspection;
    if (daemon && presence === 'reachable') {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/operations/queue?limit=${Math.trunc(limit)}`,
        {
          headers: { Authorization: `Bearer ${daemon.token}` },
          signal: AbortSignal.timeout(2_000),
        },
      );
      if (!response.ok) throw new Error(refusal('queue inspection', response.status));
      queue = (await response.json()) as QueueInspection;
    } else queue = inspectQueue(salidiumHome, { entryLimit: Math.trunc(limit) });
    if (!options.quiet) {
      if (options.json) process.stdout.write(`${JSON.stringify(queue)}\n`);
      else {
        process.stdout.write(
          queue.exactTotals
            ? `Queue: ${queue.totalFiles} files, ${formatBytes(queue.totalBytes ?? 0)} (exact)\n`
            : 'Queue totals unavailable; the scan safety ceiling was reached.\n',
        );
        if (queue.quarantinedFiles)
          process.stdout.write(
            `Quarantined: ${queue.quarantinedFiles} files, ${formatBytes(queue.quarantinedBytes ?? 0)} kept as evidence; a drain will not store them\n`,
          );
        for (const entry of queue.entries)
          process.stdout.write(
            `${localTime(entry.queuedAt)}  ${String(entry.provider ?? 'unknown').padEnd(12)} ${entry.state.padEnd(10)} ${formatBytes(entry.bytes)}  ${entry.id}\n`,
          );
        if (queue.entriesTruncated)
          process.stdout.write('Older queue metadata omitted from this view.\n');
      }
    }
    return queue.exactTotals ? 0 : 3;
  }
  if (command === 'drain') {
    if (!daemon || presence !== 'reachable') {
      process.stderr.write(
        daemon && presence === 'unresponsive'
          ? silentDaemon(daemon)
          : 'start Salidium before draining; only the daemon can make queued input durable\n',
      );
      return 1;
    }
    const waitFlag = parseValueOption(args, '--wait');
    if (waitFlag.present && 'error' in waitFlag) {
      process.stderr.write(waitFlag.error);
      return 2;
    }
    const waitRaw = waitFlag.present ? waitFlag.value : undefined;
    const waitSeconds = waitRaw === undefined ? 30 : Number(waitRaw);
    if (!Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 300) {
      process.stderr.write('--wait must be from 0 to 300 seconds\n');
      return 2;
    }
    const deadline = Date.now() + waitSeconds * 1000;
    let result:
      | {
          state: unknown;
          before: { totalFiles: number | null };
          after: { totalFiles: number | null };
        }
      | undefined;
    for (;;) {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/operations/maintenance/drain`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}` },
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!response.ok) throw new Error(refusal('queue drain', response.status));
      const next = (await response.json()) as NonNullable<typeof result>;
      result = next;
      if (next.after.totalFiles === 0 || Date.now() >= deadline) break;
      await sleep(100);
    }
    if (!result) throw new Error('queue drain returned no result');
    if (!options.quiet)
      process.stdout.write(
        options.json
          ? `${JSON.stringify(result)}\n`
          : `Queue drain: ${result.before.totalFiles ?? 'unknown'} → ${result.after.totalFiles ?? 'unknown'} files. No queued file was discarded.\n`,
      );
    return result.after.totalFiles === 0 ? 0 : 3;
  }
  if (command === 'optimize') {
    const dryRun = args.includes('--dry-run');
    if (dryRun) {
      const preview = storageOptimizationPreflight(salidiumHome);
      if (!options.quiet)
        process.stdout.write(
          options.json ? `${JSON.stringify(preview)}\n` : `${optimizationPreviewLine(preview)}\n`,
        );
      return preview.canRun ? 0 : 3;
    }
    if (daemon && presence === 'unresponsive') {
      process.stderr.write(`${silentDaemon(daemon)}Nothing was changed.\n`);
      return 2;
    }
    if (existsSync(daemonPaths(salidiumHome).db)) {
      const preflight = storageOptimizationPreflight(salidiumHome);
      if (preflight.layout.optimized) {
        if (!options.quiet)
          process.stdout.write(
            options.json
              ? `${JSON.stringify({
                  contractVersion: 1,
                  alreadyOptimized: true,
                  beforeBytes: preflight.beforeBytes,
                  afterBytes: preflight.beforeBytes,
                  eventRows: 0,
                })}\n`
              : 'Storage is already optimized.\n',
          );
        return 0;
      }
    }
    return whileStopped('optimize', daemon, presence, options, () => {
      const result = runStorageOptimizationMaintenance(salidiumHome, {
        onProgress:
          options.quiet || options.json
            ? undefined
            : (message) => process.stdout.write(`${message}…\n`),
      });
      if (!options.quiet)
        process.stdout.write(
          options.json
            ? `${JSON.stringify(result)}\n`
            : result.alreadyOptimized
              ? 'Storage is already optimized.\n'
              : `Optimized ${result.eventRows.toLocaleString()} events from ${formatBytes(result.beforeBytes)} to ${formatBytes(result.afterBytes)}; row counts, logical digests, and integrity matched.\n`,
        );
    });
  }
  if (command === 'compact') {
    const { db } = daemonPaths(salidiumHome);
    if (!existsSync(db)) {
      process.stderr.write(`no store at ${db}\n`);
      return 1;
    }
    if (daemon && presence === 'unresponsive') {
      process.stderr.write(`${silentDaemon(daemon)}Nothing was changed.\n`);
      return 2;
    }
    const walPath = `${db}-wal`;
    const shortage = compactionShortage(db);
    if (shortage) {
      process.stderr.write(`${shortage}\n`);
      return 2;
    }
    return whileStopped('compact', daemon, presence, options, () => {
      const release = claimHistory(salidiumHome);
      if (!release) throw new HistoryInUseError(salidiumHome);
      try {
        const beforeBytes = statSync(db).size + (existsSync(walPath) ? statSync(walPath).size : 0);
        const store = new SqliteStore(db);
        try {
          runRetentionCompactionMaintenance(salidiumHome, () => {
            store.compact();
          });
        } finally {
          store.close();
        }
        const afterBytes = statSync(db).size;
        if (!options.quiet)
          process.stdout.write(
            options.json
              ? `${JSON.stringify({ contractVersion: 1, beforeBytes, afterBytes })}\n`
              : `Compacted storage from ${formatBytes(beforeBytes)} to ${formatBytes(afterBytes)}.\n`,
          );
      } finally {
        release();
      }
    });
  }
  if (command === 'acknowledge') {
    const id = args[0];
    if (!id) {
      process.stderr.write('usage: npx salidium maintenance acknowledge ALERT_ID\n');
      return 2;
    }
    let alerts: LocalAlertState;
    if (daemon && presence === 'reachable') {
      const response = await fetch(
        `http://127.0.0.1:${daemon.port}/api/operations/alerts/${encodeURIComponent(id)}/acknowledge`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${daemon.token}` },
          signal: AbortSignal.timeout(2_000),
        },
      );
      if (!response.ok)
        throw new Error(
          response.status === 404
            ? `unknown alert: ${id}`
            : `alert acknowledgement failed (${response.status})`,
        );
      alerts = (await response.json()) as LocalAlertState;
    } else alerts = acknowledgeLocalAlert(salidiumHome, id);
    if (!options.quiet)
      process.stdout.write(
        options.json ? `${JSON.stringify(alerts)}\n` : `Alert ${id} acknowledged.\n`,
      );
    return 0;
  }
  process.stderr.write(
    'maintenance accepts status, queue, drain, optimize, compact, or acknowledge\n',
  );
  return 2;
}
