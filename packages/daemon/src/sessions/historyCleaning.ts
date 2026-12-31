import {
  createRedactor,
  OWN_SESSION_TITLE,
  REDACTION_VERSION,
  type Redactor,
  redactEvent,
  typedCommand,
  withoutOwnText,
  withoutProgramValues,
} from '@salidium/core';
import type { CanonicalEvent, SessionSummary, StoredEvent, ToolInput } from '@salidium/protocol';
import type { Logger } from '../logging/logger.ts';
import type {
  HistoryCleaningRecord,
  SalidiumStore,
  SessionToClean,
} from '../storage/salidiumStore.ts';
import { diskIsFull } from '../storage/writeFailure.ts';
import { FULL_DISK_POLL_MS, rest } from './rest.ts';
import { touchesSensitive, WithheldSteps } from './withheldSteps.ts';

export interface HistoryCleaningOptions {
  store: SalidiumStore;
  log: Logger;
  /** Maintenance, or the first reading after the start: no work until it ends. */
  isPaused: () => boolean;
  /**
   * Unloads a session that is held in memory with its old text, so its next use reads the cleaned
   * events. False when something of it is still unwritten, and then it is asked again.
   */
  release: (sessionId: string) => boolean;
  /** Whether this is a moment to write the whole file anew, while nothing can be written for seconds. */
  isQuiet: () => boolean;
  /** Text of the session outside the store can go too. */
  onChanged?: (sessionId: string) => void;
  /** Nothing in the store holds the old text of the session any more. */
  onCleaned?: (sessionId: string) => void;
  /** The time one slice may take before the event loop runs. */
  sliceMs?: number;
  pageEvents?: number;
  yieldToLoop?: () => Promise<void>;
  pausePollMs?: number;
  /** How long to wait before a full disk is asked again. */
  fullPollMs?: number;
  now?: () => number;
  redactionVersion?: string;
  /** The reducer version for which every session is renewed afterwards, or empty. */
  renewalTo?: string;
}

type CleaningStore = SalidiumStore &
  Required<
    Pick<
      SalidiumStore,
      | 'historyCleaning'
      | 'saveHistoryCleaning'
      | 'sessionToClean'
      | 'toolCallsAfter'
      | 'rewriteEvents'
      | 'rewriteSessionText'
      | 'wipeFreePages'
      | 'pagesAreClean'
      | 'rebuildPagesAside'
      | 'truncateLog'
    >
  >;

/** How many sessions that could not be cleaned are remembered for the next start. */
const MAX_RETRIES = 1000;

/** A larger store would take no writes for too long. `salidium storage compact` does the same for it. */
const MAX_REBUILD_BYTES = 2 * 1024 * 1024 * 1024;

const AFTER_EVERY_ID = '\u{10ffff}';

/** Names and places in a summary, which link a session to its files and are never text. */
const SUMMARY_LINKS = new Set(['id', 'provider', 'providerSessionId', 'cwd', 'repoRoot']);

/** So many events are read on for the result of a command before both are written apart. */
const MAX_HELD_EVENTS = 500;

/** Stands for a typed command among the calls whose result is waited for. */
const TYPED = '!';

const lostText = (
  event: StoredEvent,
  cleaned: StoredEvent,
): event is StoredEvent & { kind: 'tool.called' } =>
  event.kind === 'tool.called' &&
  event.input.kind === 'command' &&
  cleaned.kind === 'tool.called' &&
  cleaned.input.kind === 'command' &&
  cleaned.input.command !== event.input.command;

/**
 * Applies the current redaction rules to history that older rules stored, once per version of them.
 *
 * Events are never changed otherwise, and here only their text is: id, order, time and source stay.
 * It runs in the daemon between other work. A slice reads, redacts and writes for about `sliceMs`,
 * so no write waits for it, and the place it reached is saved with every write, so a stop loses
 * nothing. A session that could not be cleaned, and one that an older version wrote after the pass, is
 * cleaned at the next start. What was derived from a changed session, its checkpoints, change log and title, is
 * dropped or redacted with it and derived again by the next replay. At the end the free pages and
 * the write-ahead log, which still hold what was replaced, are overwritten and emptied, and a store
 * from before deleted bytes were overwritten is written anew once, when nothing is recorded.
 */
export class HistoryCleaning {
  private readonly opts: Required<
    Omit<HistoryCleaningOptions, 'onChanged' | 'onCleaned' | 'yieldToLoop'>
  > &
    Pick<HistoryCleaningOptions, 'onChanged' | 'onCleaned' | 'yieldToLoop'>;
  private redactor: Redactor = createRedactor();
  /** That of the session which is cleaned. An older version did not store the one of each call. */
  private folder: string | undefined;
  private stopped = false;
  private running: Promise<void> | undefined;
  private sliceStart = 0;
  /** The last session that is done, while every one is gone over. */
  private reached: string | undefined;
  private diskWasFull = false;
  private readonly sessionsCleaned: Promise<void>;
  private markSessionsCleaned: () => void = () => {};

  constructor(options: HistoryCleaningOptions) {
    this.opts = {
      sliceMs: 40,
      pageEvents: 200,
      pausePollMs: 1000,
      fullPollMs: FULL_DISK_POLL_MS,
      now: Date.now,
      redactionVersion: REDACTION_VERSION,
      renewalTo: '',
      ...options,
    };
    this.sessionsCleaned = new Promise((resolve) => {
      this.markSessionsCleaned = resolve;
    });
  }

  start(): void {
    if (this.running) return;
    this.running = this.run()
      .catch((error) => {
        this.opts.log.warn('cleaning stored history stopped; it goes on at the next start', {
          err: String(error),
        });
      })
      .finally(() => {
        this.reached = undefined;
        this.markSessionsCleaned();
      });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }

  /** Resolves when the work is done or stopped. */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** Null when not every session is gone over, or no longer. */
  progress(): { checked: number; total: number; diskIsFull: boolean } | null {
    const place = this.reached === undefined ? null : this.opts.store.sessionsUpTo?.(this.reached);
    return place?.total
      ? { checked: place.upTo, total: place.total, diskIsFull: this.diskWasFull }
      : null;
  }

  /** Resolves when no session changes any more, before the files are done. */
  sessionsSettled(): Promise<void> {
    return this.sessionsCleaned;
  }

  private async run(): Promise<void> {
    const { log, redactionVersion } = this.opts;
    const store = this.opts.store as CleaningStore;
    if (!store.historyCleaning || !store.sessionToClean) return;
    const saved = store.historyCleaning();
    const begun = this.withRenewal(this.begin(store), saved);
    if (!begun || !(await this.whenFree(() => store.saveHistoryCleaning(begun)))) return;
    let record = begun;
    // Whether this has to wait is asked before the first session is read, because at the start what
    // agents did meanwhile is read first.
    this.sliceStart = 0;
    if (record.phase === 'sessions') {
      for (;;) {
        if (record.since === undefined) this.reached = record.afterSession;
        // What was written meanwhile is gone over once more, after every session was.
        else if (this.reached !== undefined) this.reached = AFTER_EVERY_ID;
        if (!(await this.breathe())) return;
        const next = store.sessionToClean(record.afterSession, record.since, record.retry);
        if (!next) {
          if (record.nextSince === undefined) break;
          record = nextRound(record);
          continue;
        }
        try {
          const cleaned = await this.cleanSession(store, next, record);
          if (!cleaned) return;
          record = cleaned;
        } catch (error) {
          record = store.historyCleaning() ?? record;
          const failed = {
            ...record,
            failedSessions: record.failedSessions + 1,
            failed: [...new Set(record.failed).add(next.sessionId)].slice(-MAX_RETRIES),
          };
          const after = await this.finishSession(store, next, failed);
          if (!after) return;
          record = after;
          log.warn('a stored session could not be cleaned', {
            sessionId: next.sessionId,
            err: String(error),
          });
        }
      }
      record = { ...withoutPlace(record), phase: 'pages' };
      const pages = record;
      if (!(await this.whenFree(() => store.saveHistoryCleaning(pages)))) return;
    }
    this.reached = undefined;
    this.markSessionsCleaned();
    for (let done = false; !done; ) {
      if (!(await this.breathe())) return;
      const wiped = await this.whenFree(() => {
        done = store.wipeFreePages();
      });
      if (!wiped) return;
    }
    if (!(await this.emptyLog(store))) return;
    let whole = store.pagesAreClean();
    if (!whole) {
      while (!this.opts.isQuiet() || this.opts.isPaused()) {
        if (this.stopped) return;
        await this.rest(this.opts.pausePollMs);
      }
      const rebuilt = await this.whenFree(async () => {
        try {
          whole = await store.rebuildPagesAside(MAX_REBUILD_BYTES);
        } catch (error) {
          // Something else took the room meanwhile. Another try would take as long again.
          if (!diskIsFull(error)) throw error;
        }
      });
      if (!rebuilt || !(await this.emptyLog(store))) return;
    }
    const finished: HistoryCleaningRecord = {
      ...record,
      phase: 'done',
      ownUntil: new Date(this.opts.now()).toISOString(),
    };
    if (!(await this.whenFree(() => store.saveHistoryCleaning(finished)))) return;
    log.info('stored history was cleaned with the current redaction rules', {
      redactionVersion,
      changedSessions: record.changedSessions,
      changedEvents: record.changedEvents,
      failedSessions: record.failedSessions,
    });
    if (!whole)
      log.info(
        'run `salidium storage compact` to also remove what older versions left inside the store file',
      );
  }

  /**
   * Where to go on, or undefined when nothing is left. A finished pass is taken up again for the
   * sessions it could not clean and for those an older version wrote since.
   */
  private begin(store: CleaningStore): HistoryCleaningRecord | undefined {
    const saved = store.historyCleaning();
    const now = new Date(this.opts.now()).toISOString();
    const fresh = freshRecord(this.opts.redactionVersion);
    if (saved?.redactionVersion !== this.opts.redactionVersion)
      // Older rules wrote nothing into an empty store, and what comes now has these.
      return { ...fresh, phase: store.isEmpty?.() ? 'pages' : 'sessions', ownUntil: now };
    const since = saved.ownUntil ?? '';
    const retry = saved.failed ?? [];
    if (saved.phase === 'done')
      return store.sessionToClean('', since, retry)
        ? { ...fresh, since, retry, ownUntil: now }
        : undefined;
    // The pass was stopped on its way. What it had read already may have been written since.
    const nextSince =
      saved.nextSince !== undefined && saved.nextSince < since ? saved.nextSince : since;
    const again = store.sessionToClean('', nextSince) !== undefined;
    return {
      ...saved,
      phase: again ? 'sessions' : saved.phase,
      ...(again ? { nextSince } : {}),
      ownUntil: now,
    };
  }

  /** Notes, or keeps, that the renewal after this pass belongs to the same update. */
  private withRenewal(
    begun: HistoryCleaningRecord | undefined,
    saved: HistoryCleaningRecord | undefined,
  ): HistoryCleaningRecord | undefined {
    if (!begun) return undefined;
    const goesOverAll = begun.phase === 'sessions' && begun.since === undefined;
    const known = saved?.redactionVersion === begun.redactionVersion ? saved.renewalTo : undefined;
    const renewalTo = (goesOverAll && this.opts.renewalTo) || known;
    return renewalTo ? { ...begun, renewalTo } : begun;
  }

  /** The last write before the store is closed: up to here this version did all the writing. */
  leave(): void {
    const { store, redactionVersion, now } = this.opts;
    const record = store.historyCleaning?.();
    if (record?.redactionVersion !== redactionVersion) return;
    store.saveHistoryCleaning?.({ ...record, ownUntil: new Date(now()).toISOString() });
  }

  private async emptyLog(store: CleaningStore): Promise<boolean> {
    while (!store.truncateLog()) {
      if (this.stopped) return false;
      await this.rest(this.opts.pausePollMs);
    }
    return true;
  }

  /** The record after the session, or undefined when stopped in the middle of it. */
  private async cleanSession(
    store: CleaningStore,
    session: SessionToClean,
    before: HistoryCleaningRecord,
  ): Promise<HistoryCleaningRecord | undefined> {
    const { sessionId } = session;
    const resumed = before.session === sessionId;
    const record: HistoryCleaningRecord = {
      ...before,
      session: sessionId,
      afterSeq: resumed ? before.afterSeq : -1,
      sessionChanged: resumed ? before.sessionChanged : false,
      number: resumed ? before.number : 0,
      numberedTo: resumed ? before.numberedTo : -1,
    };
    if (!session.own && !(await this.readNumbers(store, record))) return undefined;
    const numbers = record.number ?? 0;
    this.redactor = createRedactor(numbers);
    this.folder = store.getSession(sessionId)?.cwd;
    // A hook and the record of the program each tell of a call and of its result.
    const results = new Map<string, number>();
    const calls = await this.toolInputs(store, session, results);
    const withheld =
      calls && (await this.stepsBefore(store, session, record.afterSeq ?? -1, calls));
    if (!withheld) {
      store.saveHistoryCleaning(record);
      return undefined;
    }
    let rows: { seq: number; event: StoredEvent | null }[] = [];
    // A result can repeat what its command wrote into a sensitive file, and once the command is
    // cleaned nobody can tell. So all of them are written together, unless they are far apart.
    const waiting = new Set<string>();
    /** The command that the last request was, where 0.9.0 stored one that was typed after `!`. */
    let typed: string | undefined;
    let written = { ...record };
    const write = async () => {
      if (rows.length > 0) {
        record.sessionChanged = true;
        record.changedEvents += rows.length;
        const ready = rows;
        if (!(await this.whenFree(() => store.rewriteEvents(sessionId, ready, record))))
          return false;
      }
      rows = [];
      waiting.clear();
      written = { ...record };
      return true;
    };
    for (;;) {
      if (!(await this.breathe())) {
        // Also what needed no change counts as done, or a long session might never be finished.
        store.saveHistoryCleaning(written);
        return undefined;
      }
      const page = store.eventsAfter(
        sessionId,
        record.afterSeq ?? -1,
        undefined,
        this.opts.pageEvents,
      );
      if (page.length === 0) break;
      for (const event of page) {
        const cleaned = this.cleaned(event, session.own, calls, withheld, typed);
        withheld.read(cleaned ?? event);
        if (cleaned !== undefined) rows.push({ seq: event.seq, event: cleaned });
        if (event.kind === 'tool.completed' || event.kind === 'tool.failed') {
          const left = (results.get(event.callId) ?? 1) - 1;
          results.set(event.callId, left);
          if (left <= 0) waiting.delete(event.callId);
        } else if (cleaned && lostText(event, cleaned)) waiting.add(event.callId);
        if (event.kind === 'turn.started') {
          typed = typedCommand(event.prompt);
          // What it printed is the next request.
          if (typed === undefined) waiting.delete(TYPED);
          else waiting.add(TYPED);
        }
        record.afterSeq = event.seq;
        record.number = numbers + this.redactor.findingsCount;
        if (this.opts.now() - this.sliceStart > this.opts.sliceMs) break;
      }
      const held = (record.afterSeq ?? -1) - (written.afterSeq ?? -1);
      if ((waiting.size === 0 || held > MAX_HELD_EVENTS) && !(await write())) return undefined;
    }
    if (!(await write())) return undefined;
    return this.finishSession(store, session, record);
  }

  private async finishSession(
    store: CleaningStore,
    { sessionId, own }: SessionToClean,
    record: HistoryCleaningRecord,
  ): Promise<HistoryCleaningRecord | undefined> {
    const changed = record.session === sessionId && record.sessionChanged;
    if (changed) {
      record.changedSessions += 1;
      this.opts.onChanged?.(sessionId);
    }
    const after = { ...withoutPlace(record), afterSession: sessionId };
    const saved = await this.whenFree(() => {
      // While a write has to wait, somebody can read the session again, still with its old text.
      if (changed && !this.opts.release(sessionId)) return false;
      const current = changed ? store.getSession(sessionId) : undefined;
      if (current) store.rewriteSessionText(sessionId, this.cleanedSummary(current, own), after);
      else store.saveHistoryCleaning(after);
      return true;
    });
    if (saved && changed) this.opts.onCleaned?.(sessionId);
    return saved ? after : undefined;
  }

  /**
   * Finds the highest number that a hidden secret of the session has, so that one found now gets a
   * number of its own. The place is saved, or a session that is long would be read from its start
   * after every stop. False when stopped.
   */
  private async readNumbers(store: CleaningStore, record: HistoryCleaningRecord): Promise<boolean> {
    const { session = '', number = 0 } = record;
    const seen = createRedactor(number);
    for (;;) {
      const after = record.numberedTo ?? -1;
      const page = store.eventsAfter(session, after, undefined, this.opts.pageEvents);
      if (page.length === 0) return true;
      for (const event of page) {
        record.number = Math.max(record.number ?? 0, seen.reserve(JSON.stringify(event)));
        record.numberedTo = event.seq;
      }
      if (await this.breathe()) continue;
      store.saveHistoryCleaning(record);
      return false;
    }
  }

  /**
   * What each call of the session was, since a result does not say which file or command it is, and
   * in `times` how often the session tells of each.
   */
  private async toolInputs(
    store: CleaningStore,
    session: SessionToClean,
    times: Map<string, number>,
  ): Promise<Map<string, ToolInput> | undefined> {
    const inputs = new Map<string, ToolInput>();
    if (session.own) return inputs;
    for (let after = -1; ; ) {
      if (!(await this.breathe())) return undefined;
      const page = store.toolCallsAfter(session.sessionId, after, this.opts.pageEvents);
      if (page.length === 0) return inputs;
      for (const event of page) {
        after = event.seq;
        if (event.kind !== 'tool.called') continue;
        const { callId, parentCallId } = event;
        const input =
          event.input.kind === 'command' ? { cwd: this.folder, ...event.input } : event.input;
        times.set(callId, (times.get(callId) ?? 0) + 1);
        const known = inputs.get(callId);
        if (known?.kind !== 'other' || !known.sensitive) inputs.set(callId, input);
        // The step around a command prints what the command printed.
        if (parentCallId && touchesSensitive(input))
          inputs.set(parentCallId, { kind: 'other', sensitive: true });
      }
    }
  }

  /** What the part that is cleaned already says about the steps after it. */
  private async stepsBefore(
    store: CleaningStore,
    session: SessionToClean,
    until: number,
    calls: Map<string, ToolInput>,
  ): Promise<WithheldSteps | undefined> {
    const steps = new WithheldSteps();
    if (until < 0 || !WithheldSteps.concern(calls)) return steps;
    for (let after = -1; after < until; ) {
      if (!(await this.breathe())) return undefined;
      const page = store.eventsAfter(session.sessionId, after, until, this.opts.pageEvents);
      if (page.length === 0) break;
      for (const event of page) steps.read(event);
      after = page.at(-1)?.seq ?? until;
    }
    return steps;
  }

  /** The event as the current rules store it, null when they do not, undefined when it is the same. */
  private cleaned(
    stored: StoredEvent,
    own: boolean,
    calls: Map<string, ToolInput>,
    withheld: WithheldSteps,
    typedBefore: string | undefined,
  ): StoredEvent | null | undefined {
    const kept = own ? withoutOwnText(stored) : stored;
    if (!kept) return null;
    const isWithheld = (id: string) =>
      'toolName' in kept && withheld.has(id, kept.toolName, calls.get(id));
    const told: CanonicalEvent = { ...kept, folder: this.folder };
    const { event, findings } = redactEvent(told, this.redactor, {
      isWithheld,
      typedBefore,
      inputForCall: (id) => calls.get(id),
      commandForCall: (id) => {
        const input = calls.get(id);
        return input?.kind === 'command' ? input.command : undefined;
      },
    });
    if (JSON.stringify(event) === JSON.stringify(stored)) return undefined;
    const redactions = (stored.redactions ?? 0) + findings;
    return { ...event, ...(redactions > 0 ? { redactions } : {}) } as StoredEvent;
  }

  private cleanedSummary(stored: SessionSummary, own: boolean): SessionSummary {
    const summary = own ? { ...stored, title: OWN_SESSION_TITLE } : stored;
    const hiding = {
      redact: (text: string) => this.redactor.redact(text),
      stored: (command: string) => this.redactor.redactCommand(command).text,
    };
    const clean = (value: unknown, key?: string): unknown => {
      if (typeof value === 'string') {
        const without = withoutProgramValues(value, undefined, hiding);
        if (key === 'title' && without.startsWith('Run: '))
          return `Run: ${this.redactor.redactCommand(without.slice(5)).text}`;
        return this.redactor.redact(without).text;
      }
      if (Array.isArray(value)) return value.map((item) => clean(item));
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(
        Object.entries(value).map(([innerKey, inner]) => [
          innerKey,
          SUMMARY_LINKS.has(innerKey) ? inner : clean(inner, innerKey),
        ]),
      );
    };
    return clean(summary) as SessionSummary;
  }

  /** Runs a write, again while another process holds the store or the disk is full. False when stopped. */
  private async whenFree(write: () => unknown): Promise<boolean> {
    while (!this.stopped) {
      try {
        const isDone = (await write()) !== false;
        this.diskWasFull = false;
        if (isDone) return true;
        await this.rest(this.opts.pausePollMs);
      } catch (error) {
        this.diskWasFull = diskIsFull(error);
        if (this.diskWasFull) await this.rest(this.opts.fullPollMs);
        else if (isBusy(error)) await this.rest(this.opts.pausePollMs);
        else throw error;
        this.sliceStart = this.opts.now();
      }
    }
    return false;
  }

  private rest(ms: number): Promise<void> {
    return rest(ms, this.opts.pausePollMs, () => this.stopped);
  }

  /** Lets other work run when the slice is used up, and waits out a pause. False when stopped. */
  private async breathe(): Promise<boolean> {
    if (this.opts.now() - this.sliceStart <= this.opts.sliceMs) return !this.stopped;
    await (this.opts.yieldToLoop?.() ?? new Promise<void>((resolve) => setImmediate(resolve)));
    this.sliceStart = this.opts.now();
    // Asked once in each slice, because the answer stands in a file.
    while (!this.stopped && this.opts.isPaused()) {
      await this.rest(this.opts.pausePollMs);
      this.sliceStart = this.opts.now();
    }
    return !this.stopped;
  }
}

function freshRecord(redactionVersion: string): HistoryCleaningRecord {
  return {
    redactionVersion,
    phase: 'sessions',
    afterSession: '',
    changedSessions: 0,
    changedEvents: 0,
    failedSessions: 0,
  };
}

/** The round after the one that is finished, over what was written while it was under way. */
function nextRound(record: HistoryCleaningRecord): HistoryCleaningRecord {
  const { nextSince, retry: _retry, ...rest } = withoutPlace(record);
  return { ...rest, afterSession: '', since: nextSince };
}

function withoutPlace(record: HistoryCleaningRecord): HistoryCleaningRecord {
  const { session: _session, afterSeq: _seq, sessionChanged: _changed, ...others } = record;
  const { number: _number, numberedTo: _to, ...rest } = others;
  return rest;
}

function isBusy(error: unknown): boolean {
  return /database is locked|SQLITE_BUSY/i.test(String(error));
}
