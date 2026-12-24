import { isAbsolute } from 'node:path';
import { type Activity, ownEntry, withoutPrivate } from '@salidium/core';
import { type CanonicalEventOf, makeEventId, type StoredEvent } from '@salidium/protocol';
import type { Logger } from '../logging/logger.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';

const PATHS_PER_EVENT = 64;
/** The newest calls of another session that are looked at. */
const CALLS = 100;
const LIVE_MS = 120_000;

type Completed = StoredEvent & { kind: 'tool.completed' };

/** A patch that was declined or failed changed nothing. */
const edited = (act: Activity): string[] =>
  act.result?.kind === 'fileChanges'
    ? act.result.changes.filter(({ applied }) => applied).map(({ path }) => path)
    : [];

/** The files that this call may have changed: by its edit, or named in its words. */
function named(act: Activity): Set<string> {
  const words = (act.writes?.files ?? []).flatMap(({ path, movedFrom }) => [path, movedFrom ?? []]);
  return new Set([...edited(act), ...words.flat()].map(withoutPrivate));
}

/**
 * The files that this call surely changed. A command that was refused, stopped or still runs, and a
 * step that may not have run, prove nothing.
 */
function changedBy(act: Activity): Set<string> {
  const ended =
    act.status === 'completed' &&
    act.result?.kind === 'command' &&
    !act.result.interrupted &&
    !act.result.timedOut;
  const words = ended ? (act.writes?.files ?? []) : [];
  const { exit } = act;
  const passed =
    exit?.observation === 'inferred-success' ||
    (exit?.observation === 'explicit' && exit.code === 0);
  // What stands behind `&&` ran only when all before it passed.
  const sure = words.filter(({ maybe, needs }) => !maybe && (needs === undefined || passed));
  const paths = sure.flatMap(({ path, movedFrom }) => (movedFrom ? [path, movedFrom] : [path]));
  return new Set([...edited(act), ...paths].map(withoutPrivate));
}

/**
 * The files the agent's tool found changed when the command ended, whoever changed them. Without its
 * folder a path says nothing: two projects can hold the same one.
 */
const listed = (act: Activity): string[] =>
  act.result?.kind === 'command'
    ? (act.result.changed?.files ?? []).map(({ path }) => path).filter((path) => isAbsolute(path))
    : [];

/**
 * Tells apart two sessions that change the same file, in whatever folder each began. An agent's tool
 * lists what changed in the repository while a command ran, so the work of another session that ran at the same time stands in the list
 * too. A file that the other one edited or changed by name, and that this command does not name, is
 * marked: whose work it is cannot be known. A file that only stands in both lists is not marked,
 * because the other session may only have looked, and so it needs a check in both. Only for live
 * sessions, from what both have recorded.
 */
export class SharedFolderEnricher {
  private readonly registry: SessionRegistry;
  private readonly log: Logger;
  private readonly now: () => number;
  private unsubscribe: (() => void) | undefined;
  private idle: Promise<void> = Promise.resolve();

  constructor(registry: SessionRegistry, log: Logger, options: { now?: () => number } = {}) {
    this.registry = registry;
    this.log = log;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    this.unsubscribe = this.registry.subscribeAll((sessionId, events) => {
      for (const event of events) {
        if (event.kind !== 'tool.completed') continue;
        const changes = event.result.kind === 'fileChanges' || event.result.kind === 'command';
        const age = this.now() - Date.parse(event.ts);
        if (!changes || !(age >= 0 && age <= LIVE_MS)) continue;
        // After the event is taken in, and not while its subscribers are told.
        this.idle = this.idle.then(() => this.compare(sessionId, event));
      }
    });
  }

  /** Resolves once everything seen so far was compared. For tests. */
  settled(): Promise<void> {
    return this.idle;
  }

  stop(): void {
    this.unsubscribe?.();
  }

  private compare(sessionId: string, event: Completed): void {
    try {
      const state = this.registry.peek(sessionId)?.state;
      const act = state && ownEntry(state.activities, event.callId);
      if (!state || !act) return;
      const mine = { listed: listed(act), named: named(act), changed: changedBy(act) };
      if (mine.listed.length + mine.changed.size === 0) return;
      const doubtful = new Set<string>();
      for (const other of this.registry.besides(sessionId)) {
        for (const callId of other.activityOrder.slice(-CALLS)) {
          const their = ownEntry(other.activities, callId);
          if (!their || !overlaps(act, their)) continue;
          const theirs = { listed: listed(their), named: named(their), changed: changedBy(their) };
          for (const path of mine.listed)
            if (!mine.named.has(withoutPrivate(path)) && theirs.changed.has(withoutPrivate(path)))
              doubtful.add(path);
          const back = theirs.listed.filter(
            (path) =>
              !theirs.named.has(withoutPrivate(path)) && mine.changed.has(withoutPrivate(path)),
          );
          this.mark(other.sessionId, callId, back, event);
        }
      }
      this.mark(sessionId, event.callId, [...doubtful], event);
    } catch (err) {
      this.log.debug('sessions that change the same file not compared', {
        sessionId,
        err: String(err),
      });
    }
  }

  private mark(sessionId: string, callId: string, paths: string[], cause: Completed): void {
    for (let i = 0; i < paths.length; i += PATHS_PER_EVENT) {
      const event: CanonicalEventOf<'file.located'> = {
        id: makeEventId(sessionId, 'shared', callId, cause.sessionId, cause.seq, i),
        sessionId,
        ts: new Date(this.now()).toISOString(),
        tsSource: 'ingest',
        source: { provider: sessionId.split(':')[0] ?? cause.source.provider, channel: 'salidium' },
        kind: 'file.located',
        files: [],
        shared: { callId, paths: paths.slice(i, i + PATHS_PER_EVENT) },
      };
      this.registry.ingest(sessionId, [event]);
    }
  }
}

const overlaps = (a: Activity, b: Activity) =>
  a.startedAt <= (b.endedAt ?? '~') && b.startedAt <= (a.endedAt ?? '~');
