import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { CollectionGapEpisode, CollectionStatus } from '@salidium/protocol';
import { storeFileSizes } from '../operations/files.ts';
import type { RetentionDays } from '../storage/salidiumStore.ts';
import {
  COLLECTION_GAP_LEDGER_FILE,
  OLDER_STOP,
  REQUESTED_PAUSE,
  readCollectionGapLedger,
  readWholeLedger,
  recordCollectionGap,
} from './collectionGaps.ts';
import {
  HOOK_BREAKER_FILE,
  HOOK_PAUSE_FILE,
  HOOK_PAUSE_LEASE_MS,
  HOOK_SHED_FIRST_FILE,
  HOOK_SHED_RETAIN_FILE,
  HOOK_SHED_SECOND_FILE,
} from './limits.ts';

/** Why a pause is set. Only a person's own pause leaves out what happens while it lasts. */
export type PauseReason = 'manual' | 'stop' | 'maintenance';

export interface CollectionPause {
  version: 1;
  pausedAt: string;
  expiresAt: string;
  reason: 'manual' | 'stop';
  /**
   * Since when a person asked for a pause themselves, or null when only a stop or maintenance did.
   * A stop during a pause does not end what was asked, so this stays until the resume.
   */
  manualFrom: string | null;
  /**
   * When that person was told their pause ends. A later stop or a pause days after does not move it:
   * what happens after it is recorded.
   */
  manualUntil: string | null;
  /** Set for a stop of version 0.9.0 that may have come during a pause. */
  perhaps?: true;
}

/** A span a person paused, both ends included. Work in it is never recorded, however late it is read. */
export interface PausedInterval {
  from: string;
  to: string;
  /**
   * Version 0.9.0 wrote the same down for a pause, a stop and maintenance. What a person may have
   * kept out stays out, and nobody is told that they paused then.
   */
  perhaps?: true;
}

export const PAUSED_INTERVALS_FILE = 'paused-intervals.json';
/** Kept twice: without the spans, work that a person kept out would be read after all. */
const PAUSED_INTERVALS = [PAUSED_INTERVALS_FILE, 'paused-intervals.copy.json'];

export function pauseCollection(
  home: string,
  reason: PauseReason = 'manual',
  now = new Date(),
): CollectionPause {
  const previous = readCollectionPause(home);
  // Before anything is written to the gaps, since that drops the stops of version 0.9.0.
  savePausedIntervals(home);
  if (!previous && existsSync(join(home, HOOK_PAUSE_FILE)))
    recordCollectionGap(
      join(home, COLLECTION_GAP_LEDGER_FILE),
      {
        reason: 'collection-pause-marker-invalid',
        provider: null,
        event: null,
        pressure: null,
        firstDroppedAt: null,
        exactCount: null,
      },
      now.toISOString(),
    );
  const at = now.toISOString();
  const expiresAt = new Date(now.getTime() + HOOK_PAUSE_LEASE_MS).toISOString();
  const manual = previous && previous.manualFrom !== null ? previous : undefined;
  // Nobody noticed the end of the earlier pause, so it is written down before a new one begins.
  const over = manual?.manualUntil != null && Date.parse(manual.manualUntil) < now.getTime();
  if (over) closeManualPause(home, manual, now);
  const goesOn = over ? undefined : manual;
  const stopped = previous?.reason === 'stop';
  const pause: CollectionPause = {
    version: 1,
    pausedAt: (over && !stopped ? undefined : previous?.pausedAt) ?? at,
    expiresAt,
    reason: stopped || reason === 'stop' ? 'stop' : 'manual',
    manualFrom: goesOn?.manualFrom ?? (reason === 'manual' ? at : null),
    manualUntil: reason === 'manual' ? expiresAt : (goesOn?.manualUntil ?? null),
    ...(previous?.perhaps ? { perhaps: true } : {}),
  };
  writePrivateJson(join(home, HOOK_PAUSE_FILE), pause);
  return pause;
}

export function readCollectionPause(home: string): CollectionPause | undefined {
  const path = join(home, HOOK_PAUSE_FILE);
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<CollectionPause>;
    if (
      value.version !== 1 ||
      typeof value.pausedAt !== 'string' ||
      !Number.isFinite(Date.parse(value.pausedAt)) ||
      typeof value.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(value.expiresAt)) ||
      (value.reason !== 'manual' && value.reason !== 'stop')
    )
      return undefined;
    // A marker of version 0.9.0 or earlier says no more than its reason.
    const manualFrom =
      value.manualFrom === undefined && value.reason === 'manual'
        ? value.pausedAt
        : typeof value.manualFrom === 'string' && Number.isFinite(Date.parse(value.manualFrom))
          ? value.manualFrom
          : null;
    // And one from before the end was kept lasts as long as its lease.
    const manualUntil =
      manualFrom === null
        ? null
        : typeof value.manualUntil === 'string' && Number.isFinite(Date.parse(value.manualUntil))
          ? value.manualUntil
          : value.expiresAt;
    // Version 0.9.0 kept the time of what came first, and counted the lease from what came last.
    const isLonger = Date.parse(value.expiresAt) - Date.parse(value.pausedAt) > HOOK_PAUSE_LEASE_MS;
    const perhaps = value.manualFrom === undefined && value.reason === 'stop' && isLonger;
    return {
      ...(value as CollectionPause),
      ...{ manualFrom, manualUntil },
      ...(perhaps ? { perhaps } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Since when a person has paused recording, while that pause lasts. */
export function pausedSince(home: string, now = Date.now()): string | undefined {
  const { manualFrom = null, manualUntil = null } = readCollectionPause(home) ?? {};
  const lasts = manualFrom !== null && manualUntil !== null && now < Date.parse(manualUntil);
  return lasts ? new Date(manualFrom).toISOString() : undefined;
}

/**
 * Ends a pause. After a stop or maintenance nothing is missing: what the agents did meanwhile is in
 * their own files and is read at the next start, so that is no gap, and `checkImportReach` finds a
 * stop that was too long for it. One is recorded for a pause a person asked for.
 */
export function resumeCollection(home: string, now = new Date()): boolean {
  const path = join(home, HOOK_PAUSE_FILE);
  if (!existsSync(path)) return false;
  const pause = readCollectionPause(home);
  // Before the marker goes: if this cannot be written, collection stays paused.
  if (pause && pause.manualFrom !== null) closeManualPause(home, pause, now);
  else if (!pause) {
    // Nobody can say what an unreadable marker was for, so it counts as a person's pause.
    addPausedInterval(home, {
      from: statSync(path).mtime.toISOString(),
      to: now.toISOString(),
    });
    recordPauseGap(home, 'collection-pause-marker-invalid', null, now);
  }
  if (pause) keepOlderPause(home, pause, now);
  if (pause) oweSince(home, pause);
  unlinkSync(path);
  return true;
}

/**
 * Lets a daemon that starts take up its work: a stop ends, and a pause a person set stays until the
 * time they were told. The login service starts a daemon after a crash or a restart of the computer,
 * and that is no person who came back.
 */
export function endStop(home: string, now = new Date()): { endedAmbiguousPause: boolean } {
  savePausedIntervals(home);
  const pause = readCollectionPause(home);
  if (pause?.manualUntil == null || Date.parse(pause.manualUntil) <= now.getTime()) {
    const endedAmbiguousPause = Boolean(
      pause?.perhaps && Date.parse(pause.expiresAt) > now.getTime(),
    );
    resumeCollection(home, now);
    return { endedAmbiguousPause };
  }
  // Maintenance holds collection for as long as it takes, also past that time.
  if (pause.reason === 'manual' && pause.expiresAt === pause.manualUntil)
    return { endedAmbiguousPause: false };
  keepOlderPause(home, pause, now);
  oweSince(home, pause);
  writePrivateJson(join(home, HOOK_PAUSE_FILE), {
    ...{ ...pause, perhaps: undefined },
    pausedAt: pause.manualFrom ?? pause.pausedAt,
    expiresAt: pause.manualUntil,
    reason: 'manual',
  } satisfies CollectionPause);
  return { endedAmbiguousPause: false };
}

/** Writes down that version 0.9.0 may have been paused before it stopped, up to the end of its lease. */
function keepOlderPause(home: string, pause: CollectionPause, now: Date): void {
  if (!pause.perhaps) return;
  const to = new Date(Math.min(now.getTime(), Date.parse(pause.expiresAt))).toISOString();
  addPausedInterval(home, { from: new Date(pause.pausedAt).toISOString(), to, perhaps: true });
}

/** Writes down the span a person paused, up to the end they were told, and that it is a gap. */
function closeManualPause(home: string, pause: CollectionPause, now: Date): void {
  const until = Date.parse(pause.manualUntil ?? pause.expiresAt);
  addPausedInterval(home, {
    from: new Date(pause.manualFrom ?? pause.pausedAt).toISOString(),
    to: new Date(Math.min(now.getTime(), until)).toISOString(),
  });
  recordPauseGap(home, REQUESTED_PAUSE, pause.pausedAt, now);
}

function recordPauseGap(
  home: string,
  reason: string,
  firstDroppedAt: string | null,
  now: Date,
): void {
  recordCollectionGap(
    join(home, COLLECTION_GAP_LEDGER_FILE),
    { reason, provider: null, event: null, pressure: null, firstDroppedAt, exactCount: null },
    now.toISOString(),
  );
}

/**
 * Until when the agents' own files were read to the end. A stop, a crash and a start that ended too
 * soon all leave this where it was, so the next start sees how far back it has to reach.
 */
export const READ_UNTIL_FILE = 'collection-read-until.json';

export function readUntil(home: string): string | undefined {
  try {
    const { at } = JSON.parse(readFileSync(join(home, READ_UNTIL_FILE), 'utf8')) as {
      at?: unknown;
    };
    return typeof at === 'string' && Number.isFinite(Date.parse(at)) ? at : undefined;
  } catch {
    return undefined;
  }
}

export function noteReadUntil(home: string, now = new Date()): void {
  writePrivateJson(join(home, READ_UNTIL_FILE), { version: 1, at: now.toISOString() });
}

/** Keeps the time of a stop whose marker goes, for a home where nothing was noted yet. */
function oweSince(home: string, pause: CollectionPause): void {
  if (pause.reason === 'stop' && !readUntil(home)) noteReadUntil(home, new Date(pause.pausedAt));
}

/**
 * Writes down a gap when reading starts and what is missing is older than the import reaches. With
 * nothing noted this is a first start, or the first of this version, and nothing is known.
 */
export function checkImportReach(home: string, historyDays: number, now = new Date()): void {
  const pause = readCollectionPause(home);
  if (pause) oweSince(home, pause);
  const last = readUntil(home);
  const day = 24 * 60 * 60_000;
  const reach = now.getTime() - historyDays * day;
  if (last === undefined || Date.parse(last) >= reach) return;
  recordPauseGap(home, 'collection-stopped-past-history', last, now);
  // What is newer is still to be read. A day of room keeps starts that end too soon from writing the
  // same gap down again and again.
  noteReadUntil(home, new Date(Math.min(now.getTime(), reach + day)));
}

/** Every span a person paused, the first to end first, from both files: one may be damaged. */
export function readPausedIntervals(home: string): PausedInterval[] {
  const files = PAUSED_INTERVALS.map((name) => pausedIntervalsIn(join(home, name)));
  const known = files.flatMap((spans) => spans ?? []);
  return joined([...known, ...pausedByOlder(home, known, !files.some(Boolean))]);
}

/**
 * When version 0.9.0 may have been paused, which it wrote down only as gaps. An update reads some
 * files once more, and that must not bring what a person kept out. This version writes a span beside
 * each gap of its own.
 */
function pausedByOlder(
  home: string,
  known: PausedInterval[],
  isFirstLook: boolean,
): PausedInterval[] {
  const ledger = readWholeLedger(join(home, COLLECTION_GAP_LEDGER_FILE));
  const spans = ledger.episodes.flatMap(({ reason, firstDroppedAt: from, recoveredAt: to }) => {
    if ((reason !== REQUESTED_PAUSE && reason !== OLDER_STOP) || from === null || to < from)
      return [];
    const isKnown = known.some((span) => span.from <= to && from <= span.to);
    return isKnown ? [] : [{ from, to, perhaps: true as const }];
  });
  const [oldest] = ledger.episodes;
  // It kept the last gaps only. Nobody knows which of the earlier ones was a pause.
  if (isFirstLook && ledger.omittedEpisodes > 0 && oldest)
    spans.push({ from: new Date(0).toISOString(), to: oldest.recoveredAt, perhaps: true });
  return spans;
}

/** The same spans, the first to end first, with those that touch as one. */
function joined(spans: PausedInterval[]): PausedInterval[] {
  const merged: PausedInterval[] = [];
  for (const next of spans.sort((a, b) => (a.from < b.from ? -1 : 1))) {
    const last = merged.findLast(({ perhaps }) => perhaps === next.perhaps);
    if (last && next.from <= last.to) last.to = next.to > last.to ? next.to : last.to;
    else merged.push({ ...next });
  }
  return merged.sort((a, b) => (a.to < b.to ? -1 : 1));
}

/** Undefined when the file is missing or cannot be read. */
function pausedIntervalsIn(path: string): PausedInterval[] | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as { intervals?: unknown };
    if (!Array.isArray(value.intervals)) return undefined;
    return value.intervals.filter(
      (entry): entry is PausedInterval =>
        typeof entry?.from === 'string' &&
        typeof entry?.to === 'string' &&
        Number.isFinite(Date.parse(entry.from)) &&
        Number.isFinite(Date.parse(entry.to)),
    );
  } catch {
    return undefined;
  }
}

function addPausedInterval(home: string, span: PausedInterval): void {
  // A clock that was set back in the pause ends it before its start. What lies between is still to
  // come, and it is not paused.
  if (span.to < span.from) return;
  const intervals = joined([...readPausedIntervals(home), span]);
  for (const name of PAUSED_INTERVALS) writePausedIntervals(home, name, intervals);
}

const writePausedIntervals = (home: string, name: string, intervals: PausedInterval[]) =>
  writePrivateJson(join(home, name), { version: 1, intervals });

/**
 * Writes the spans again where a file is damaged or missing, or when version 0.9.0 has left new ones.
 * An empty file counts too: it says that nothing older is to be looked for.
 */
function savePausedIntervals(home: string): void {
  const intervals = readPausedIntervals(home);
  const old = PAUSED_INTERVALS.filter(
    (name) => JSON.stringify(pausedIntervalsIn(join(home, name))) !== JSON.stringify(intervals),
  );
  try {
    for (const name of old) writePausedIntervals(home, name, intervals);
  } catch {
    // What they are made of is still there, and the next start tries again.
  }
}

export function expireCollectionPause(home: string, now = new Date()): boolean {
  const pause = readCollectionPause(home);
  if (!pause || Date.parse(pause.expiresAt) > now.getTime()) return false;
  return resumeCollection(home, now);
}

/** A known gap in recording (outside user pauses). `to` is null while active. */
export interface RecordingGap {
  from: string | null;
  to: string | null;
}

/** Known non-pause recording gaps: recovered episodes from the ledger and any active gap markers. */
export function readRecordingGaps(home: string): RecordingGap[] {
  const ledger = readCollectionGapLedger(join(home, COLLECTION_GAP_LEDGER_FILE));
  const recovered = ledger.episodes
    .filter(({ reason }) => reason !== REQUESTED_PAUSE && reason !== OLDER_STOP)
    .map(({ firstDroppedAt, recoveredAt }) => ({ from: firstDroppedAt, to: recoveredAt }));
  const omitted: RecordingGap[] =
    ledger.omittedEpisodes > 0
      ? [
          {
            from: null,
            to: ledger.episodes[0]?.firstDroppedAt ?? ledger.episodes[0]?.recoveredAt ?? null,
          },
        ]
      : [];
  const active = [
    HOOK_SHED_FIRST_FILE,
    HOOK_SHED_SECOND_FILE,
    HOOK_SHED_RETAIN_FILE,
    HOOK_BREAKER_FILE,
  ]
    .flatMap((file) => readActiveGap(join(home, file)) ?? [])
    .map(({ firstDroppedAt }) => ({ from: firstDroppedAt, to: null }));
  return [...omitted, ...recovered, ...active];
}

export function observeCollectionStatus(args: {
  home: string;
  retention: RetentionDays | null;
  lastIngestAt?: string;
  daemonReachable: boolean;
  anyHooksConfigured: boolean;
  queue?: CollectionStatus['queue'];
  now?: Date;
}): CollectionStatus {
  const now = args.now ?? new Date();
  const pause = readCollectionPause(args.home);
  const pauseMarkerExists = existsSync(join(args.home, HOOK_PAUSE_FILE));
  const queue = args.queue ?? observeQueue(join(args.home, 'spool', 'pending'));
  const active = [
    HOOK_SHED_FIRST_FILE,
    HOOK_SHED_SECOND_FILE,
    HOOK_SHED_RETAIN_FILE,
    HOOK_BREAKER_FILE,
  ].flatMap((file) => readActiveGap(join(args.home, file)) ?? []);
  const ledger = readCollectionGapLedger(join(args.home, COLLECTION_GAP_LEDGER_FILE));
  const runaway = !args.daemonReachable && args.anyHooksConfigured && queue.files > 0;
  return {
    observedAt: now.toISOString(),
    state: pauseMarkerExists ? 'paused' : 'active',
    pause: pause
      ? { pausedAt: pause.pausedAt, expiresAt: pause.expiresAt, reason: pause.reason }
      : null,
    queue,
    store: {
      // Absence is reported as unavailable, not zero.
      bytes: storeFileSizes(args.home)?.totalBytes ?? null,
      retention: args.retention,
      lastIngestAt: args.lastIngestAt ?? null,
    },
    health: runaway ? 'runaway' : active.length > 0 ? 'attention' : 'healthy',
    gaps: {
      active,
      recovered: ledger.episodes,
      omittedEpisodes: ledger.omittedEpisodes,
    },
  };
}

function observeQueue(path: string): CollectionStatus['queue'] {
  if (!existsSync(path)) return { files: 0, bytes: 0, oldestAt: null };
  let files = 0;
  let bytes = 0;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const name of readdirSync(path)) {
    if (!name.endsWith('.json') && !name.endsWith('.json.processing')) continue;
    try {
      const stats = statSync(join(path, name));
      if (!stats.isFile()) continue;
      files++;
      bytes += stats.size;
      oldestMs = Math.min(oldestMs, stats.mtimeMs);
    } catch {
      /* A concurrently drained entry is absent from this observation. */
    }
  }
  return {
    files,
    bytes,
    oldestAt: Number.isFinite(oldestMs) ? new Date(oldestMs).toISOString() : null,
  };
}

function readActiveGap(path: string): CollectionGapEpisode | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    return {
      reason: typeof value.reason === 'string' ? value.reason : 'pressure-marker-invalid',
      provider: typeof value.provider === 'string' ? value.provider : null,
      event: typeof value.event === 'string' ? value.event : null,
      pressure: typeof value.pressure === 'string' ? value.pressure : null,
      firstDroppedAt:
        typeof value.firstDroppedAt === 'string' &&
        Number.isFinite(Date.parse(value.firstDroppedAt))
          ? new Date(value.firstDroppedAt).toISOString()
          : null,
      recoveredAt: null,
      exactCount: null,
    };
  } catch {
    return {
      reason: 'pressure-marker-invalid',
      provider: null,
      event: null,
      pressure: null,
      firstDroppedAt: null,
      recoveredAt: null,
      exactCount: null,
    };
  }
}

function writePrivateJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* Keep the original write failure. */
    }
    throw error;
  }
}
