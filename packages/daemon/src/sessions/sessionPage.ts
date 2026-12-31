import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import {
  createRedactor,
  ownEntry,
  REDUCER_VERSION,
  type RunState,
  WORKING_STALE_MS,
} from '@salidium/core';
import {
  type Around,
  allLines,
  heldPageOf,
  moreFiles,
  moreTurns,
  pathIn,
  type Request,
  readOutputs,
  requestOfStep,
  requestsOf,
  rowOf,
  type Told,
  toldIn,
  treesOf,
  WAITS_AT_MOST_MS,
  wayOf,
  wholeStep,
  wholeTurn,
} from '@salidium/core/facts';
import {
  type Ask,
  type ExplanationStatus,
  type Hunk,
  type OtherChange,
  type PageMore,
  type PageTurn,
  type PageWay,
  ROW_VERSION,
  type SessionPage,
  type SessionRow,
  type SessionSummary,
  type StoredEvent,
  type WayStep,
} from '@salidium/protocol';
import { computerStartedAt } from '../computerStart.ts';
import type { StoredRow } from '../storage/pageTables.ts';
import type { KnownSession } from '../storage/salidiumStore.ts';
import { storeIsLocked, writeFailure } from '../storage/writeFailure.ts';
import { isUserSession, knownOf, type SessionRegistry } from './sessionRegistry.ts';

/** What stands behind "Ask another agent". Without it the question can only be copied. */
export interface AnotherAgent {
  /** Whether it can be asked about this session, or why not, and what is going on. At once, from what is known. */
  ask(page: SessionPage): Ask;
  /** Begins, or says why not. */
  start(sessionId: string): Promise<NonNullable<Ask['because']> | undefined>;
  /** Ends the one that looks at this session, or at any. Nothing happens when none does. */
  stop(sessionId?: string): void;
  /** Whether it cannot open this file, by its name. The path begins at the folder of the project. */
  isClosed(path: string): boolean;
}

/** So many pages stay in memory, */
const KEPT = 8;
/** and the changed files of so many other sessions. */
const KEPT_CHANGES = 400;
/** The changes of so many other sessions are compared, the newest first. */
const COMPARED = 40;
/** So long a row waits while the agent works, and so many times what the last one cost. */
const ROW_MS = 10_000;
const ROW_COSTS = 50;
/** The longest pause before a row is tried again that the store refused. */
const REFUSED_MS = 60_000;
/** So often at least it is looked whether something no longer holds, because a computer can sleep. */
const LOOK_MS = 60_000;
/** A stop does not wait longer than this for the rows that are still due. */
const LAST_ROWS_MS = 1_000;

/** Between two makings of a page: 20 times what the last one cost, 1 s at least and 5 s at most. */
export const pauseAfter = (cost: number): number => Math.min(5_000, Math.max(1_000, 20 * cost));

const digest = (value: unknown): string =>
  createHash('sha1').update(JSON.stringify(value)).digest('base64url');

/** The top of the working tree of which the page tells, or the folder in which the session was started. */
export const rootOf = (state: RunState) => treesOf(state).root;
/** The first working tree of the same project. The one that the state names can be that of a helper. */
const mainOf = ({ worktree, repoRoot, cwd }: RunState) => worktree?.mainRoot ?? repoRoot ?? cwd;
/** Of a path that begins at a folder when it lies in it. */
const isOutside = (below: string) => /^(?:[\\/]|[A-Za-z]:)/.test(below);

/** Another session, as far as its summary tells. */
type Neighbour = Omit<KnownSession, 'at'>;

/** The last change of a file by one agent: the subagent with this id, or the agent of the session. */
interface LastChange {
  at: string;
  call: string;
  agent?: string | undefined;
}

/**
 * The files that a session changed, each below the root of its working tree, and once for each agent
 * that changed it. None: not readable.
 */
interface Changes {
  seq: number;
  files?: Array<LastChange & { root: string; below: string }>;
}

/** The state keeps who changed a file last. Who else did stands in the results of the calls. */
function lastChanges({ activities }: RunState): Map<string, Map<string | undefined, LastChange>> {
  const known = new Map<string, Map<string | undefined, LastChange>>();
  for (const { result, endedAt: at, callId: call, agentId: agent } of Object.values(activities)) {
    if (result?.kind !== 'fileChanges' || !at) continue;
    for (const { path, applied } of result.changes)
      if (applied) known.set(path, (known.get(path) ?? new Map()).set(agent, { at, call, agent }));
  }
  return known;
}

/** What a page is made from. `look` changes with any of it. */
interface Seen {
  state: RunState;
  summary: SessionSummary;
  around: Omit<Around, keyof Told>;
  /** How it stands with the explanation, as long as there is none. */
  written: SessionPage['written']['state'];
  away?: string | undefined;
  /** Which reading of the session out of the store this is. */
  reading: number;
  look: string;
}

interface Kept {
  reading: number;
  /** What the page was made from, and what it was made to. */
  look: string;
  page: SessionPage;
  body: string;
  /** The page holds so long, also when no entry comes. */
  until: number | undefined;
  madeAt: number;
  cost: number;
}

interface RowKept {
  madeAt: number;
  cost: number;
  status?: string;
  due?: number;
  timer?: NodeJS.Timeout;
  /** So many times in a row the store did not take it. */
  refused?: number;
}

/** The file of the program with the conversation itself, not with that of a subagent. */
export function recordPath(
  registry: Pick<SessionRegistry, 'sourcePaths'>,
  { id, providerSessionId }: Pick<SessionSummary, 'id' | 'providerSessionId'>,
): string | undefined {
  const own = registry.sourcePaths(id).filter((path) => basename(path).includes(providerSessionId));
  return own.find((path) => existsSync(path)) ?? own[0];
}

/** The answer has no place in the page any more behind which it could go on. */
export const GONE = 'gone';

const WRITTEN: Record<ExplanationStatus, SessionPage['written']['state']> = {
  generating: 'writing',
  generated: 'none',
  disabled: 'off',
  unavailable: 'failed',
  failed: 'failed',
};

/** The moment after which the changes of others count: the oldest of the last runs, or of the files. */
function comparedSince({ verifications, files }: RunState): string | undefined {
  const last = new Map<string, string>();
  for (const { check, command, folder, startedAt, at } of verifications) {
    // The same check in two folders is two checks.
    const [key, began] = [JSON.stringify([check ?? command, folder]), startedAt ?? at];
    if (began > (last.get(key) ?? '')) last.set(key, began);
  }
  const moments = last.size
    ? [...last.values()]
    : Object.values(files).map((file) => file.lastChangedAt);
  return moments.length ? moments.reduce((a, b) => (a < b ? a : b)) : undefined;
}

const redactor = createRedactor();
/** The texts of a row go through the rules for secrets once more: those of its session may be older. */
function cleaned<T>(value: T): T {
  if (typeof value === 'string') return redactor.redact(value).text as T;
  if (Array.isArray(value)) return value.map(cleaned) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, cleaned(one)])) as T;
}

/** The row of a page as it is stored. */
export const storedRow = (page: SessionPage, seq: number) => ({
  v: ROW_VERSION,
  seq,
  json: JSON.stringify(cleaned<SessionRow>(rowOf(page))),
});

export interface SessionPagesOptions {
  /** The time of day. */
  now?: () => number;
  /** When this computer was started, by the time of day. */
  computerStartedAt?: number;
  /** A clock that only runs forward, in milliseconds. */
  clock?: () => number;
  /** Resolves after so long, or sooner when the reader goes. */
  wait?: (ms: number, gone?: AbortSignal) => Promise<void>;
}

/** A pause that does not keep the program running, and ends with the reader. */
function rested(ms: number, gone?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (gone?.aborted) return resolve();
    const end = () => {
      clearTimeout(timer);
      gone?.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    timer.unref?.();
    gone?.addEventListener('abort', end, { once: true });
  });
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * The page of a session, its row and what a press on the page asks for. All of it comes out of what
 * the registry reads, from memory or from the store, so a program without a daemon gets the same.
 * Nothing is written unless `follow` was called.
 */
export class SessionPages {
  /** Set by the part that can start another agent. */
  another: AnotherAgent | undefined;

  private readonly registry: SessionRegistry;
  private readonly now: () => number;
  private readonly clock: () => number;
  private readonly bootedAt: number;
  private readonly wait: (ms: number, gone?: AbortSignal) => Promise<void>;
  private readonly kept = new Map<string, Kept>();
  /** Goes with the state it was read for, so that a session that is read again is read whole. */
  private readonly told = new WeakMap<RunState, { told: Told; seq: number }>();
  /** A number for each time a session was read out of the store. */
  private readonly readings = new WeakMap<RunState, number>();
  private lastReading = 0;
  private neighbours: Map<string, Neighbour> | undefined;
  private readonly changes = new Map<string, Changes>();
  /** Sessions whose changes are read next, and the pages that wait for them. */
  private readonly wanted = new Map<string, Set<string>>();
  private comparing: Promise<void> | undefined;
  private readonly rows = new Map<string, RowKept>();
  /** The sessions of which something is said that does not hold for good, each with its last moment. */
  private readonly until = new Map<string, number>();
  private untilNext: NodeJS.Timeout | undefined;
  private readonly unsubscribe: Array<() => void> = [];
  private following = false;
  private closed = false;

  constructor(registry: SessionRegistry, options: SessionPagesOptions = {}) {
    this.registry = registry;
    this.now = options.now ?? Date.now;
    this.clock = options.clock ?? (() => performance.now());
    this.bootedAt = options.computerStartedAt ?? computerStartedAt();
    this.wait = options.wait ?? rested;
    const heard = (summary: SessionSummary) => {
      if (isUserSession(summary)) this.neighbours?.set(summary.id, knownOf(summary));
    };
    this.unsubscribe.push(
      registry.subscribeSummaries(heard),
      registry.subscribeAnnouncements(heard),
      registry.subscribeRemovals((id) => this.forget(id)),
    );
  }

  /**
   * After a change that is about all sessions, as a pause: the pages that lie open ask once more, and
   * the rows that say something of now are made anew.
   */
  askAgain(): void {
    for (const id of [...this.kept.keys()]) this.registry.announce(id);
    // One at a time, as when their moment comes: each is read out of the store.
    for (const id of this.until.keys()) this.until.set(id, 0);
    clearTimeout(this.untilNext);
    this.untilNext = undefined;
    this.awaitNext();
  }

  /** Writes the rows that are due before it ends. One that is left is behind its session then. */
  close(): void {
    for (const end of this.unsubscribe.splice(0)) end();
    const until = this.clock() + LAST_ROWS_MS;
    for (const [id, { timer }] of this.rows) {
      clearTimeout(timer);
      if (timer && this.clock() < until) this.writeRow(id);
    }
    this.closed = true;
    clearTimeout(this.untilNext);
    this.until.clear();
    this.rows.clear();
    this.wanted.clear();
  }

  // ---- The page

  /** The page as it stands now. It is made again only when something in it can have changed. */
  page(sessionId: string): SessionPage | undefined {
    return this.pageAndState(sessionId)?.page;
  }

  /** The page with the state that it was made of, for a program that judges the state as well. */
  pageAndState(sessionId: string): { page: SessionPage; state: RunState } | undefined {
    const seen = this.lookAt(sessionId);
    return seen && { page: this.made(seen), state: seen.state };
  }

  /**
   * Answers a reader that has the version `have`: with the page, or with 'same'. While the last
   * making is not long ago the answer waits, so that the end of a request is never missed and a
   * session at work is not read all the time. A reader who has nothing yet gets the last page
   * meanwhile. Undefined: no such session, or the reader has gone.
   */
  async answer(
    sessionId: string,
    have: string | undefined,
    gone?: AbortSignal,
  ): Promise<SessionPage | 'same' | undefined> {
    for (;;) {
      await this.registry.ready(sessionId);
      if (gone?.aborted || this.closed) return undefined;
      const seen = this.lookAt(sessionId);
      if (!seen) return undefined;
      this.registry.isLookedAt(sessionId);
      const kept = this.kept.get(sessionId);
      const pause = kept ? kept.madeAt + pauseAfter(kept.cost) - this.clock() : 0;
      if (pause > 0 && seen.look !== kept?.look) {
        if (have === undefined && kept?.reading === seen.reading) return this.handedOut(kept);
        await this.wait(pause, gone);
        continue;
      }
      const page = this.made(seen);
      // The row costs next to nothing now, and beside this page it must not say less.
      if (this.following && seen.look !== kept?.look) this.rowLater(seen.summary, 0);
      return page.version === have ? 'same' : page;
    }
  }

  private made(seen: Seen): SessionPage {
    const { state, around, away, written, reading, look } = seen;
    const { sessionId } = state;
    let kept = this.kept.get(sessionId);
    if (kept?.look !== look) {
      const began = this.clock();
      const closed = this.closedOf(state);
      const all = { ...around, ...this.toldOf(state), closed };
      const { page, until } = heldPageOf(state, this.now(), all);
      if (page.written.state === 'none') page.written = { state: written };
      if (away) page.away = away;
      const ended = this.clock();
      page.version = '';
      this.holds(sessionId, until);
      // A page that lacks words of the last entries is made again at the next question.
      const isWhole = this.told.get(state)?.seq === state.latestSeq;
      kept = {
        reading,
        look: isWhole ? look : '',
        page,
        body: digest(page),
        until,
        madeAt: ended,
        cost: ended - began,
      };
    }
    this.kept.delete(sessionId);
    this.kept.set(sessionId, kept);
    for (const oldest of this.kept.keys()) {
      if (this.kept.size <= KEPT) break;
      this.kept.delete(oldest);
    }
    return this.handedOut(kept);
  }

  /** The state of the question changes without an entry, so it is asked each time. */
  private handedOut({ page, body }: Kept): SessionPage {
    const ask: Ask = this.another?.ask(page) ?? page.ask;
    return { ...page, ask, version: digest([body, ask]) };
  }

  /** So many files that this session changed in its project are closed to another agent. */
  private closedOf(state: RunState): number {
    const { another } = this;
    if (!another) return 0;
    const cwd = rootOf(state);
    return Object.values(state.files).filter(({ path, inferred, made, gone }) => {
      const below = pathIn({ cwd }, path);
      return !inferred && !(made && gone) && !isOutside(below) && another.isClosed(below);
    }).length;
  }

  private lookAt(sessionId: string): Seen | undefined {
    const read = this.registry.readSession(sessionId);
    if (!read) {
      this.kept.delete(sessionId);
      return undefined;
    }
    const { state, summary } = read;
    const away = this.awayOf(summary);
    const file = recordPath(this.registry, summary);
    const around: Omit<Around, keyof Told> = {
      ask: { can: 'copy', ...(file && existsSync(file) ? { file } : {}) },
      ...this.pausedOf(state),
      ...this.gapsOf(state),
      heard: this.heardOf(sessionId),
      ...this.started(),
      ...this.compared(state),
    };
    const written = this.writtenOf(summary);
    // When the rules for secrets change, the texts do too, and no entry comes with it.
    const reading = this.readings.get(state) ?? ++this.lastReading;
    this.readings.set(state, reading);
    const kept = this.kept.get(sessionId);
    if (kept?.until !== undefined && this.now() > kept.until) kept.look = '';
    const look = digest([
      reading,
      state.latestSeq,
      state.revision,
      written,
      away,
      { ...around, heard: [...(around.heard ?? [])] },
    ]);
    return { state, summary, away, around, written, reading, look };
  }

  /**
   * How it stands with the explanation. The setting of today counts and not the one that was stored.
   * Of a call that ended with its daemon the registry says already that it has failed.
   */
  private writtenOf({ explanationStatus: status }: SessionSummary): Seen['written'] {
    if (!this.registry.writesExplanations) return 'off';
    return !status || status === 'disabled' ? 'none' : WRITTEN[status];
  }

  /** Work brings an archived session back. What Salidium itself records does not move `lastEventAt`. */
  awayOf({ id, lastEventAt = '' }: Pick<SessionSummary, 'id' | 'lastEventAt'>): string | undefined {
    const away = this.registry.pages.putAwayOf(id);
    return away && lastEventAt <= (away.lastEventAt ?? '') ? away.at : undefined;
  }

  /** A start that is still to come belongs to another time of day than the one that counts here. */
  private started(): Pick<Around, 'bootedAt'> {
    if (this.bootedAt > this.now()) return {};
    return { bootedAt: new Date(this.bootedAt).toISOString() };
  }

  /** What other agents answered, by request. */
  private heardOf(sessionId: string): NonNullable<Around['heard']> {
    const answers = this.registry.pages.answers(sessionId);
    return new Map(
      answers.map(({ turnId, model = '', rules: _, ...answer }) => [turnId, { ...answer, model }]),
    );
  }

  private pausedOf(state: RunState): Pick<Around, 'pauses' | 'perhapsPaused' | 'pausedSince'> {
    const { pausedIntervals, pausedSince } = this.registry;
    const { startedAt = '', lastEventAt, status } = state;
    if (!lastEventAt) return { pauses: [] };
    // It counts when it began while the agent could still be at work or wait, as for its state.
    const open = status === 'waiting' ? WAITS_AT_MOST_MS : WORKING_STALE_MS;
    const silent = new Date(Date.parse(lastEventAt) + open).toISOString();
    const meant = pausedIntervals.filter(({ from, to }) => to > startedAt && from < silent);
    const pausesOf = (perhaps?: true) =>
      meant.filter((one) => one.perhaps === perhaps).map(({ from, to }) => ({ from, to }));
    return {
      pauses: pausesOf(),
      perhapsPaused: pausesOf(true),
      ...(pausedSince && pausedSince < silent ? { pausedSince } : {}),
    };
  }

  private gapsOf(state: RunState): Pick<Around, 'gaps'> {
    const { recordingGaps } = this.registry;
    const { startedAt = '', lastEventAt } = state;
    if (!recordingGaps.length || !lastEventAt) return {};
    const open = state.status === 'waiting' ? WAITS_AT_MOST_MS : WORKING_STALE_MS;
    const silent = new Date(Date.parse(lastEventAt) + open).toISOString();
    const meant = recordingGaps.filter(
      ({ from, to }) => (to === null || to > startedAt) && (from === null || from < silent),
    );
    return meant.length ? { gaps: meant } : {};
  }

  private toldOf(state: RunState): Told {
    const { sessionId, latestSeq } = state;
    const kept = this.told.get(state);
    if (kept?.seq === latestSeq) return kept.told;
    const isStored = this.registry.flush(sessionId);
    const told = kept
      ? toldIn(this.registry.eventsAfter(sessionId, kept.seq, latestSeq), kept.told)
      : toldIn(this.registry.pages.said(sessionId, latestSeq));
    // The state has only the end of a long output, and the result can stand before it.
    readOutputs(state, told, (seq) => this.registry.eventsAfter(sessionId, seq - 1, seq));
    // While the disk is full the store lacks the last entries, so they are read again next time.
    if (isStored) this.told.set(state, { told, seq: latestSeq });
    return told;
  }

  // ---- Other sessions of the same project

  private forget(sessionId: string): void {
    this.neighbours?.delete(sessionId);
    this.kept.delete(sessionId);
    this.changes.delete(sessionId);
    clearTimeout(this.rows.get(sessionId)?.timer);
    this.rows.delete(sessionId);
    this.until.delete(sessionId);
  }

  /**
   * What other sessions changed since the last runs of this one. One that is in memory is looked at
   * now. The first answer does not wait for the others: they are counted, read afterwards, and then
   * the page is announced. Of one that went on since it was read its earlier changes are taken.
   *
   * A subagent of Codex has a session of its own, and where hooks ran, they told its work in the
   * session that began it as well. That is one change, and the work of the subagent.
   */
  private compared(state: RunState): Pick<Around, 'others' | 'uncompared'> {
    const since = comparedSince(state);
    if (!since) return {};
    this.neighbours ??= this.registry.everySession();
    const [main, root] = [mainOf(state), rootOf(state)];
    const later = [...this.neighbours.values()]
      .map((one) => ({ ...one, last: one.lastEventAt ?? '' }))
      .filter(
        ({ id, mainRoot, repoRoot, cwd, last }) =>
          last > since && id !== state.sessionId && (mainRoot ?? repoRoot ?? cwd ?? '') === main,
      )
      .sort((a, b) => (a.last < b.last ? 1 : a.last > b.last ? -1 : 0));
    let uncompared = Math.max(0, later.length - COMPARED);
    const found: Array<OtherChange & { agent?: string }> = [];
    for (const { id, latestSeq: seq, title, titleSource } of later.slice(0, COMPARED)) {
      let known = this.changes.get(id);
      if (known?.seq !== seq) {
        if (this.registry.peek(id)) known = this.readChanges(id);
        else this.compareLater(id, state.sessionId);
      }
      if (!known?.files) uncompared += 1;
      const name = titleSource === 'provider' && title ? redactor.redact(title).text : undefined;
      const provider = id.slice(0, id.indexOf(':'));
      const isHelper = ownEntry(state.subagents, id.slice(provider.length + 1)) !== undefined;
      for (const { root: there, below, at, call, agent } of known?.files ?? []) {
        if (at <= since || (isHelper && ownEntry(state.activities, call))) continue;
        found.push({
          path: pathIn(state, `${root}/${below}`),
          at,
          session: id,
          ...(name ? { name } : {}),
          tree: there === root ? 'same' : 'other',
          ...(isHelper ? { helper: true } : {}),
          ...(agent ? { agent: `${provider}:${agent}` } : {}),
        });
      }
    }
    const its = new Set(found.map(({ session, path }) => `${session} ${path}`));
    found.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
    const others = new Map<string, OtherChange>();
    for (const { agent, ...one } of found) {
      if (agent && (agent === state.sessionId || its.has(`${agent} ${one.path}`))) continue;
      const key = `${one.session} ${one.tree} ${one.path}`;
      if (!others.has(key)) others.set(key, one);
    }
    return { others: [...others.values()], ...(uncompared ? { uncompared } : {}) };
  }

  private compareLater(sessionId: string, page: string): void {
    const pages = this.wanted.get(sessionId) ?? new Set();
    this.wanted.set(sessionId, pages.add(page));
    this.comparing ??= this.compareAll().finally(() => {
      this.comparing = undefined;
    });
  }

  private async compareAll(): Promise<void> {
    /** Pages about which something new was read, while others are still to be read for them. */
    const changed = new Set<string>();
    for (;;) {
      await nextTurn();
      const [next] = this.wanted;
      if (!next || this.closed) return;
      const [id, waiting] = next;
      // Otherwise it cannot be read, or Salidium stops. Then it counts as a session not compared.
      const isReady = await this.registry.ready(id).then(
        () => true,
        () => false,
      );
      if (this.closed) return;
      const before = JSON.stringify(this.changes.get(id)?.files);
      const isNew = JSON.stringify(this.readChanges(id, isReady).files) !== before;
      this.wanted.delete(id);
      if (isNew) for (const page of waiting) changed.add(page);
      for (const page of waiting) {
        if ([...this.wanted.values()].some((pages) => pages.has(page))) continue;
        if (!changed.delete(page)) continue;
        try {
          this.registry.announce(page);
        } catch {
          // Nobody waits for this. The page is right at the next question, and the others go on.
        }
      }
    }
  }

  private readChanges(sessionId: string, isReady = true): Changes {
    const changes = this.changesOf(sessionId, isReady);
    this.changes.delete(sessionId);
    this.changes.set(sessionId, changes);
    for (const oldest of this.changes.keys()) {
      if (this.changes.size <= KEPT_CHANGES) break;
      this.changes.delete(oldest);
    }
    return changes;
  }

  private changesOf(sessionId: string, isReady: boolean): Changes {
    const seq = this.neighbours?.get(sessionId)?.latestSeq ?? -1;
    if (!isReady) return { seq };
    try {
      const state = this.registry.readSession(sessionId, { keep: false })?.state;
      if (!state) return { seq };
      const [main, own, before] = [mainOf(state), rootOf(state), lastChanges(state)];
      const files = Object.values(state.files).flatMap(({ path, lastChangedAt: at, ...file }) => {
        // Only what is sure, and no file that came and went with its session.
        if (file.inferred || (file.made && file.gone)) return [];
        const last: LastChange = { at, call: file.lastCallId, agent: file.lastAgentId };
        const all = [last, ...(before.get(path)?.values() ?? [])];
        const place = Object.hasOwn(state.fileLocations, path) && state.fileLocations[path];
        if (place) {
          const { root, mainRoot = root } = place;
          return mainRoot === main ? all.map((by) => ({ root, below: place.path, ...by })) : [];
        }
        const below = pathIn({ cwd: own }, path);
        return isOutside(below) ? [] : all.map((by) => ({ root: own, below, ...by }));
      });
      return { seq, files };
    } catch {
      return { seq };
    }
  }

  /** Resolves when no session is waiting to be compared. For a program that asks only once. */
  async settled(): Promise<void> {
    while (this.comparing) await this.comparing;
  }

  // ---- What comes on a press

  /** What the page left out: the requests before one, or the files after so many. */
  more(
    sessionId: string,
    of: 'turns' | 'files',
    after: string,
  ): PageMore | typeof GONE | undefined {
    const seen = this.lookAt(sessionId);
    if (!seen) return undefined;
    const { state } = seen;
    const around: Around = { ...seen.around, ...this.toldOf(state) };
    // By their number: the newest change comes first, so with each one others stand behind a file.
    if (of === 'files') return moreFiles(state, Number(after), around);
    const last = requestsOf(state, around).find(({ id }) => id === after);
    return last ? moreTurns(state, last.n, around) : GONE;
  }

  /** One request with all of its words. */
  turn(sessionId: string, turn: string): PageTurn | undefined {
    const seen = this.lookAt(sessionId);
    return seen && wholeTurn(seen.state, turn, { ...seen.around, ...this.toldOf(seen.state) });
  }

  /** The steps of a request, those behind an entry, or as far as one step stands. */
  steps(
    sessionId: string,
    of: { turn: string; after?: string } | { step: string },
  ): PageWay | typeof GONE | undefined {
    const state = this.registry.readSession(sessionId)?.state;
    if (!state) return undefined;
    const told = { ...this.toldOf(state), ...this.pausedOf(state) };
    const requests = requestsOf(state, told);
    const turn = 'turn' in of ? of.turn : requestOfStep(state, told, of.step)?.id;
    const request = requests.find(({ id }) => id === turn);
    if (!request) return undefined;
    const next = requests.find(({ n }) => n === request.n + 1);
    const events = this.eventsOf(state, request, next);
    const upTo = 'step' in of ? { step: of.step } : of;
    const read = (seq: number) => this.registry.eventsAfter(sessionId, seq - 1, seq);
    return wayOf(state, events, told, request.id, upTo, read) ?? GONE;
  }

  /**
   * The entries of one request: all from its beginning to the next one, and those that were recorded
   * later, as the result of a command that ran on in the background.
   */
  private eventsOf(state: RunState, request: Request, next: Request | undefined): StoredEvent[] {
    const { sessionId } = state;
    this.registry.flush(sessionId);
    const from = request.n === 1 ? 0 : (request.turns[0]?.startSeq ?? 0);
    const until = Math.max(from, (next?.turns[0]?.startSeq ?? state.latestSeq + 1) - 1);
    const range = this.registry.eventsAfter(sessionId, from - 1, until);
    const ends = request.turns.flatMap(({ activityIds }) =>
      activityIds.flatMap((id) => state.activities[id]?.seqCompleted ?? []),
    );
    const outside = this.registry.pages.outside(
      sessionId,
      { from, until },
      request.turns.map(({ id }) => id),
      ends.filter((seq) => seq < from || seq > until),
    );
    return outside.length ? [...outside, ...range].sort((a, b) => a.seq - b.seq) : range;
  }

  /** One step with its whole command and all recorded output. */
  step(sessionId: string, step: string): WayStep | undefined {
    const state = this.registry.readSession(sessionId)?.state;
    if (!state) return undefined;
    return wholeStep(state, this.eventsOfCall(state, step), step, this.pausedOf(state));
  }

  /** All lines of the last change of a file. */
  lines(sessionId: string, path: string): Hunk[] | undefined {
    const state = this.registry.readSession(sessionId)?.state;
    const file =
      state && Object.values(state.files).find((one) => pathIn(state, one.path) === path);
    return file && allLines(state, this.eventsOfCall(state, file.lastCallId), path);
  }

  private eventsOfCall(state: RunState, callId: string): StoredEvent[] {
    const call = Object.hasOwn(state.activities, callId) ? state.activities[callId] : undefined;
    return (call?.eventIds ?? []).flatMap(
      (id) => this.registry.eventById(state.sessionId, id) ?? [],
    );
  }

  // ---- The row

  /**
   * Keeps the rows of the sessions in which something happens. At the end of a request, and when it
   * begins or ends to wait for the person, the row comes at once, else in the rhythm of the limits.
   */
  follow(): void {
    this.following = true;
    this.unsubscribe.push(
      this.registry.subscribeSummaries((summary) => {
        if (isUserSession(summary)) this.rowLater(summary);
      }),
    );
    // A stored row does not say until when it holds. It is made anew once, and is then known again.
    for (const id of this.registry.pages.rowsOfNow(ROW_VERSION)) this.until.set(id, 0);
    this.awaitNext();
  }

  /**
   * An agent that was killed brings no entry any more. What the row and the page say of now changes
   * all the same, and when is known since they were made.
   */
  private holds(sessionId: string, until: number | undefined): void {
    if (!this.following) return;
    if (until === undefined) this.until.delete(sessionId);
    else this.until.set(sessionId, until);
    this.awaitNext();
  }

  /** One timer for all sessions, and none while everything that is said holds for good. */
  private awaitNext(): void {
    if (this.untilNext || !this.until.size) return;
    const next = Math.min(...this.until.values()) + 1 - this.now();
    this.untilNext = setTimeout(
      () => {
        this.untilNext = undefined;
        try {
          this.renewNext();
        } catch {
          // The store could not be read. It is asked again at the next look.
        }
        this.awaitNext();
      },
      Math.min(LOOK_MS, Math.max(0, next)),
    );
    this.untilNext.unref?.();
  }

  /** One session at a time, because each is read out of the store. */
  private renewNext(): void {
    const now = this.now();
    for (const [id, until] of this.until) {
      if (until >= now) continue;
      this.until.set(id, now + LOOK_MS);
      // After an update a whole record has to be read again. The warm-up does that in small pieces,
      // and here it is waited for.
      const isRead = this.registry.peek(id) || this.registry.pages.isRead(id, REDUCER_VERSION);
      if (!isRead && !this.registry.isUnreadable(id)) continue;
      // Not all that changes on the page stands in the row, so a page that lies open hears of it here.
      if (this.kept.has(id)) this.registry.announce(id);
      this.until.delete(id);
      if (!isRead) continue;
      this.renewRowLater(id);
      return;
    }
  }

  /** Whether the row of a session is made anew in a moment. When the store refused it, nobody knows. */
  isRowDue(sessionId: string): boolean {
    const own = this.rows.get(sessionId);
    return own?.timer !== undefined && !own.refused;
  }

  /** After a change that brings no entry, as the answer of another agent. */
  renewRowLater(sessionId: string): void {
    const summary = this.following && this.registry.summaryOf(sessionId);
    if (summary) this.rowLater(summary);
  }

  /** `pause`: so long after the last one, when the rhythm of the limits does not count. */
  private rowLater({ id, status }: SessionSummary, pause?: number): void {
    const own = this.rows.get(id) ?? { madeAt: Number.NEGATIVE_INFINITY, cost: 0 };
    this.rows.set(id, own);
    const isAtWork = status === 'working' && own.status === status;
    const rhythm = isAtWork ? Math.max(ROW_MS, ROW_COSTS * own.cost) : pauseAfter(own.cost);
    const due = own.madeAt + (pause ?? rhythm);
    if (own.timer && (own.due ?? 0) <= due) return;
    clearTimeout(own.timer);
    own.due = due;
    own.timer = setTimeout(() => this.writeRow(id), Math.max(0, due - this.clock()));
    own.timer.unref?.();
  }

  private writeRow(sessionId: string): void {
    const own = this.rows.get(sessionId) ?? { madeAt: 0, cost: 0 };
    delete own.timer;
    const began = this.clock();
    let isStored = true;
    try {
      const read = this.registry.readSession(sessionId);
      if (this.closed || !read) return;
      own.status = read.summary.status;
      // A page that somebody looks at is made anyway. A row needs less, no other session above all.
      const seen = this.kept.has(sessionId) ? this.lookAt(sessionId) : undefined;
      isStored = this.storeRow(read.state, seen ? this.made(seen) : this.bare(read.state));
    } catch (error) {
      // A record that cannot be read is tried again with its next entry, or at the next start.
      isStored = !storeIsLocked(error) && !writeFailure(error);
    } finally {
      own.madeAt = this.clock();
      own.cost = own.madeAt - began;
    }
    own.refused = isStored ? 0 : (own.refused ?? 0) + 1;
    // Perhaps no entry comes any more, so it does not wait for one.
    const summary = own.refused ? this.registry.summaryOf(sessionId) : undefined;
    if (summary) this.rowLater(summary, Math.min(REFUSED_MS, 500 * 2 ** own.refused));
  }

  /** The row of a session that is not loaded. No result of a call is read for it. */
  renewRow(state: RunState): void {
    this.storeRow(state, this.bare(state));
  }

  private bare(state: RunState): SessionPage {
    const heard = this.heardOf(state.sessionId);
    const paused = this.pausedOf(state);
    const around = {
      heard,
      ...paused,
      ...this.gapsOf(state),
      ...this.started(),
      ...this.toldOf(state),
    };
    const { page, until } = heldPageOf(state, this.now(), around);
    this.holds(state.sessionId, until);
    return page;
  }

  /**
   * Announced when the row says something else, and when the store had refused it, because the list
   * then heard of the session without a row. False when the store did not take it.
   */
  private storeRow(state: RunState, page: SessionPage): boolean {
    const { sessionId, latestSeq } = state;
    const { pages } = this.registry;
    const before = pages.row(sessionId);
    const isSame = (row: StoredRow) => before?.v === row.v && before.json === row.json;
    let row = storedRow(page, latestSeq);
    if (isSame(row) && before?.seq === row.seq) return true;
    // The row goes with its session, so that one has to be in the store first.
    if (!this.registry.flush(sessionId)) return false;
    // The page lacks the last words when they could not be stored a moment ago. Now they are there.
    if (this.told.get(state)?.seq !== latestSeq) row = storedRow(this.bare(state), latestSeq);
    const isNews = !isSame(row) || this.rows.get(sessionId)?.refused;
    if (pages.writeRow(sessionId, row) && isNews) this.registry.announce(sessionId);
    return true;
  }
}
