import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import type { HookedCall } from '@salidium/adapter-kit';
import {
  applyEvent,
  createInitialState,
  createRedactor,
  isOwnText,
  joinedWords,
  KnownValues,
  noteNames,
  ownEntry,
  REDUCER_VERSION,
  type Redactor,
  type RunState,
  redactEvent,
  storedNames,
  summarizeSession,
  unnumbered,
  type Way,
  wayOf,
  withoutOwnText,
} from '@salidium/core';
import {
  type CanonicalEvent,
  CanonicalEventSchema,
  CanonicalTimestampSchema,
  EventSourceSchema,
  type ExplainerBackend,
  type ExplainerCadence,
  type ExplanationStatus,
  makeEventId,
  type ProviderId,
  type SemanticChange,
  type SessionSummary,
  type StoredEvent,
} from '@salidium/protocol';
import type { z } from 'zod';
import {
  buildEvidence,
  type ExplanationAttempt,
  explainedTurns,
  explainWithStatus,
} from '../enrich/explainer.ts';
import {
  configuredExplainerMode,
  explainedConfiguration,
  hostedExplanationRefused,
} from '../enrich/explainerBackends.ts';
import { isExplainerFolder } from '../enrich/explainerFolder.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import { EarlierChecks } from './earlierChecks.ts';
import { rememberHidden } from './hiddenBefore.ts';
import { WithheldSteps } from './withheldSteps.ts';

/**
 * How Codex names what it said in an older history that it writes down again in its newer form
 * (`codex migrate-rollouts`): by its number there. An older reading named it by its line.
 */
const WRITTEN_AGAIN = /:item-\d+(?::\d+)?$/;

/** The same words of a history have the same moment and turn, whatever their name. */
function wordsOf(event: CanonicalEvent): { place: string; text: string } | undefined {
  const { kind, ts, turnId = '' } = event;
  if (kind === 'compaction') return { place: `${kind} ${ts}`, text: '' };
  if (kind !== 'turn.started' && kind !== 'agent.message') return undefined;
  const text = kind === 'turn.started' ? event.prompt : event.text;
  return { place: `${kind} ${ts} ${turnId}`, text };
}

/** Versions cut a long text at other places, and a value can be known only since the first one. */
function areSameWords(a: string, b: string): boolean {
  const [x, y] = [a, b].map((text) => unnumbered(text).slice(0, 200));
  return x === y || joinedWords(a, b, true) !== undefined;
}

export interface CoordinatorListener {
  onEvents(sessionId: string, events: StoredEvent[], changes: SemanticChange[]): void;
  onSummary(summary: SessionSummary): void;
}

export interface StoredExplainerChoice {
  backend: ExplainerBackend;
  model: string | null;
}

/** The choice is consumed when the default explainer is bound, so it is not carried further. */
type ResolvedCoordinatorOptions = Required<Omit<CoordinatorOptions, 'explainerChoice'>>;

function withoutChoice(
  options: CoordinatorOptions | undefined,
): Omit<CoordinatorOptions, 'explainerChoice'> {
  if (!options) return {};
  const { explainerChoice: _choice, ...rest } = options;
  return rest;
}

/** The explainer the coordinator uses unless a test injects one. */
export function explainWithStoredChoice(
  choice: (() => StoredExplainerChoice) | undefined,
): (state: RunState, signal?: AbortSignal) => Promise<ExplanationAttempt> {
  return (state, signal) => {
    if (!choice) return Promise.resolve({ status: 'unavailable' });
    const current = choice();
    const active = explainedConfiguration(current.backend, current.model, process.env);
    return explainWithStatus(state, { mode: active.mode, model: active.model, signal });
  };
}

export interface CoordinatorOptions {
  /** Flush pending rows to SQLite after this many ms (write-behind). */
  flushDelayMs?: number;
  /** Flush immediately once this many events are pending. */
  flushThreshold?: number;
  /** Checkpoint every N events (in addition to turn ends). */
  checkpointEvery?: number;
  /**
   * Whether the agent may be asked to explain at all. Superseded by `cadence`, which says *when*;
   * kept because `false` has always meant "never" and callers still say it that way.
   */
  explain?: boolean;
  /** When to ask. `off` never, `session` once the session stops, `turn` at every turn end. */
  cadence?: ExplainerCadence;
  /**
   * Turns that ended before this instant are history that is being read in, and never start a call
   * by themselves. Nor do later ones that are read longer than `IDLE_END_MS` after they ended, as
   * in sessions copied from another computer. The explicit request still explains them. Without it
   * there is no limit.
   */
  explainSince?: string;
  /** How long a `session`-stop session must be silent before it counts as over. */
  idleEndMs?: number;
  /**
   * The stored helper choice, read at call time so a change applies without a restart. The
   * default explainer resolves it against the environment exactly as the settings view does.
   * Without it nothing is generated: an unconfigured caller must not drift to `auto` and reach a
   * CLI while the stored choice says something else, such as the local Ollama route.
   */
  explainerChoice?: () => StoredExplainerChoice;
  /** Injected only by tests; the default uses `explainerChoice`. */
  explainSession?: (state: RunState, signal?: AbortSignal) => Promise<ExplanationAttempt>;
  /** What was hidden in the session, which goes on when the session is unloaded. */
  known?: KnownValues;
  /**
   * What time it is, for how long ago a turn ended and for `effectiveStatus`, which calls a session
   * that has been silent for fifteen minutes idle however open its last turn is. `summarizeSession`
   * already takes `now` as an argument for exactly this reason and every other caller passes one
   * in; this was the last place reading the wall clock directly, which left a seeded fixture unable
   * to say when it is. The screenshot fixture in `scripts/demo-daemon.mjs` pins it so the same seed
   * produces the same pictures; nothing in production passes it.
   */
  now?: () => number;
}

/**
 * How long after a turn ends a session with no end record counts as over.
 *
 * Thirty minutes is long enough to avoid splitting ordinary pauses inside one work block while
 * still allowing a session with no end record to settle. It is also the registry's own
 * idle-eviction window, which sweeps
 * every 60 s, so this timer always fires before the coordinator it belongs to is put away.
 */
export const IDLE_END_MS = 30 * 60_000;

/**
 * How long the other way is waited for before an ended reply is explained. A hook and the record of
 * the provider both tell the end, in either order, and only the record has all that was said. It is
 * looked at every 2 seconds at the latest, and a hook that had to wait in the queue every 5.
 */
export const OTHER_WAY_MS = 5_000;

/**
 * The stop actually in force, given the daemon's environment.
 *
 * The environment wins, and only ever downwards. `SALIDIUM_EXPLAINER=off` is the operator's kill
 * switch — set in a launch agent, a test harness, a CI job — and a page in a browser must not be
 * able to switch on something the shell that started the daemon turned off, token or no token.
 * The other way round it says nothing: `auto`, `claude` and `codex` name *which* backend, not how
 * often, so they leave the stored stop alone rather than forcing the explainer on.
 */
export function effectiveCadence(
  stored: ExplainerCadence,
  environment: NodeJS.ProcessEnv = process.env,
): ExplainerCadence {
  return configuredExplainerMode(environment) === 'off' ? 'off' : stored;
}

/**
 * Owns one session's live state. Ingest is: dedupe by event id → assign seq → redact → reduce →
 * notify subscribers immediately → queue for batched persistence → checkpoint periodically.
 * The live path never waits on disk; persistence is a write-behind batch in the same process
 * (node:sqlite is synchronous, but a batched transaction of hundreds of small rows is ~1 ms).
 */
/**
 * Whether the newest explanation still covers everything observed.
 *
 * The explanation is itself an event, so ingesting it moves `latestSeq` one past the sequence it
 * was written from. Comparing the two for equality made every explanation look stale the instant
 * it landed, so every open regenerated one — a `claude -p` call, at the user's expense, each time
 * a session was looked at, and a different explanation on screen each time. The allowance is
 * exactly the explanation's own event; anything the agent did while the call was running leaves a
 * wider gap and correctly counts as new work to explain.
 */
export function explanationIsCurrent(latestSeq: number, basedOnSeq: number | undefined): boolean {
  return basedOnSeq !== undefined && latestSeq - basedOnSeq <= 1;
}

/** An explanation was asked for, and none came of it so far. */
const isTried = (status: ExplanationStatus | undefined): boolean =>
  status === 'generating' || status === 'failed' || status === 'unavailable';

/**
 * The id of the warning about an event that does not fit. It holds the id that the event declares,
 * and is not that id, or a later corrected event would look like a duplicate. Without one it is
 * made of what the warning says: a digest of the event would let a guess of its texts be tried.
 */
function warningId(sessionId: string, declared: unknown, says: object): string {
  const name =
    typeof declared === 'string' && declared
      ? declared.slice(declared.indexOf('#') + 1)
      : createHash('sha256').update(JSON.stringify(says)).digest('hex').slice(0, 32);
  return makeEventId(sessionId, 'ingest', 'warning', 'runtime', name);
}

/** The id that version 0.9.0 gave to such a warning, to find one that it stored. */
function formerWarningId(sessionId: string, raw: unknown): string {
  // `inspect` is deterministic with sorted keys and handles values JSON cannot (cycles, bigint,
  // undefined).
  const rendered = inspect(raw, {
    breakLength: Number.POSITIVE_INFINITY,
    compact: true,
    customInspect: false,
    depth: null,
    maxArrayLength: null,
    maxStringLength: null,
    sorted: true,
  });
  const digest = createHash('sha256').update(rendered).digest('hex').slice(0, 32);
  return `${sessionId}#ingest:warning:runtime:${digest}`;
}

/** So many commands of a session can run at once, or be read again before their results. */
const MAX_ORIGINALS = 200;

export class SessionCoordinator {
  readonly sessionId: string;
  readonly state: RunState;
  private readonly store: SalidiumStore;
  private readonly listener: CoordinatorListener;
  private readonly redactor: Redactor;
  private readonly seen: Set<string>;
  private readonly commands = new Map<string, string>();
  /**
   * The last commands that lost text when they were stored, as they ran, since their result can repeat
   * it. In memory only.
   */
  private readonly originals = new Map<string, string>();
  private readonly withheld: WithheldSteps;
  private readonly earlier: EarlierChecks;
  private nextSeq: number;
  private pendingEvents: StoredEvent[] = [];
  private pendingChanges: SemanticChange[] = [];
  private flushTimer: NodeJS.Timeout | undefined;
  private summaryTimer: NodeJS.Timeout | undefined;
  private eventsSinceCheckpoint = 0;
  private lastCheckpointSeq: number;
  private readonly opts: ResolvedCoordinatorOptions;
  private closed = false;
  private flushFailures = 0;
  /** Provenance for events already stored, whose write failed and is retried by the next flush. */
  private pendingFingerprints: Array<{ event: CanonicalEvent; origin: 'ingest' | 'backfill' }> = [];
  private explanationStatus: ExplanationStatus | undefined;
  /** The status last written on the session row, so a later outcome is not dropped. */
  private persistedExplanationStatus: ExplanationStatus | undefined;
  /** The stored helper choice, read when a summary is built so a change applies without a restart. */
  private readonly explainerChoice: (() => StoredExplainerChoice) | undefined;
  /** Owns the one provider call this coordinator may have in flight. */
  private explanationAbort: AbortController | undefined;
  /** A boundary was reached while an explanation of an earlier one was being written. */
  private explainAgain = false;
  /** What was asked last. The text itself is not kept, only a digest to know it again by. */
  private asked: string | undefined;
  /** Whether hooks tell about this session too, so that each end is told twice. */
  private hasHooks = false;
  /** The end that was told last, by the event that told it first, and which ways have told it. */
  private told = { end: undefined as number | undefined, by: new Set<Way>() };
  /** An explanation is due and waits for the other way, until this fires. */
  private otherWayTimer: NodeJS.Timeout | undefined;
  /** The stop in force for this session; the registry pushes a change to every live coordinator. */
  private cadence: ExplainerCadence;
  private idleEndTimer: NodeJS.Timeout | undefined;
  /** Reports persistence errors (the coordinator itself never throws on the live path). */
  onError: ((err: unknown) => void) | undefined;
  /** Why the last flush failed, for as long as what it held waits for the next one. */
  flushError: unknown;

  private constructor(
    sessionId: string,
    state: RunState,
    store: SalidiumStore,
    listener: CoordinatorListener,
    seen: Set<string>,
    opts: ResolvedCoordinatorOptions,
    explainerChoice?: () => StoredExplainerChoice,
  ) {
    this.sessionId = sessionId;
    this.state = state;
    this.store = store;
    this.listener = listener;
    this.seen = seen;
    this.opts = opts;
    this.explainerChoice = explainerChoice;
    this.withheld = new WithheldSteps(state);
    opts.known.folder = state.cwd;
    opts.known.readNames ??= () => storedNames(state);
    if (!opts.known.isWhole) opts.known.loadedAt ||= state.lastEventAt ?? '';
    const { redactions, lastHidden = 0 } = state.counters;
    this.redactor = createRedactor(Math.max(redactions, lastHidden), opts.known);
    this.earlier = new EarlierChecks(state, this.redactor);
    this.nextSeq = state.latestSeq + 1;
    this.lastCheckpointSeq = state.latestSeq;
    this.eventsSinceCheckpoint = 0;
    // `explain: false` predates the three stops and still means never, so it wins over `cadence`.
    this.cadence = opts.explain === false ? 'off' : opts.cadence;
    if (this.cadence === 'off') this.explanationStatus = 'disabled';
    // One that was cut is read from its event, since what it prints may be named at its end.
    for (const a of Object.values(state.activities))
      if (a.input.kind === 'command' && !a.input.command.endsWith('…'))
        this.commands.set(a.callId, a.input.command);
  }

  /** Loads a session from the store (checkpoint + tail replay) or creates a fresh one. */
  static load(args: {
    sessionId: string;
    provider: ProviderId;
    providerSessionId: string;
    cwd?: string;
    store: SalidiumStore;
    listener: CoordinatorListener;
    options?: CoordinatorOptions;
  }): SessionCoordinator {
    const { sessionId, provider, providerSessionId, store, listener } = args;
    const envAllows = configuredExplainerMode(process.env) !== 'off';
    const opts: ResolvedCoordinatorOptions = {
      flushDelayMs: 40,
      flushThreshold: 250,
      checkpointEvery: 500,
      explain: envAllows,
      // Fail closed when a caller does not pass a stored preference. Model work must always be an
      // explicit opt-in, including in future coordinator call sites that bypass the registry.
      cadence: 'off',
      idleEndMs: IDLE_END_MS,
      explainSince: '',
      explainSession: explainWithStoredChoice(args.options?.explainerChoice),
      now: Date.now,
      known: new KnownValues(),
      ...withoutChoice(args.options),
    };
    const cp = store.latestCheckpoint(sessionId, REDUCER_VERSION);
    let state: RunState;
    if (cp) {
      state = cp.state;
      state.revision = 0;
    } else {
      // The entry that names the folder can be stored after the first commands that ran in it.
      const cwd = args.cwd ?? store.getSession(sessionId)?.cwd;
      state = createInitialState({ sessionId, provider, providerSessionId, cwd });
    }
    const after = cp?.seq ?? -1;
    const latest = store.latestSeq(sessionId);
    /*
     * The change log is derived, so a change in derivation invalidates it exactly as it invalidates
     * a checkpoint. Bumping REDUCER_VERSION used to re-derive the state and leave the log alone,
     * which meant a rule fixed today reached only sessions recorded after today: every session
     * already in the store kept showing the entries the old rules produced. It is rewritten from the
     * event log on the first load after a bump, which is the same replay that is happening anyway,
     * since no checkpoint at this version can exist.
     */
    const rewriting =
      cp === undefined && latest >= 0 && store.changeLogIsStale(sessionId, REDUCER_VERSION);
    const rederived: SemanticChange[] = [];
    if (latest > after) {
      const PAGE = 5000;
      let cursor = after;
      while (cursor < latest) {
        const page = store.eventsAfter(sessionId, cursor, latest, PAGE);
        if (page.length === 0) break;
        for (const e of page) {
          const c = applyEvent(state, e);
          if (rewriting && c.length) rederived.push(...c);
        }
        cursor = page[page.length - 1]?.seq ?? latest;
      }
    }
    if (rewriting) store.replaceChanges(sessionId, rederived, REDUCER_VERSION);
    // Persistent dedupe is looked up against each bounded input chunk. Preloading every historical
    // id here made reopening one large active session an archive-sized, main-thread query.
    const seen = new Set<string>();
    const coord = new SessionCoordinator(
      sessionId,
      state,
      store,
      listener,
      seen,
      opts,
      args.options?.explainerChoice,
    );
    coord.persistedExplanationStatus = store.getSession(sessionId)?.explanationStatus;
    coord.takeOverAsked();
    // The constructor cannot infer whether `state` came from a durable checkpoint or a replay.
    // After a migration invalidates caches, a replayed state is current but still needs a new
    // checkpoint; treating its latest event as already checkpointed would force every cold load to
    // replay the entire session until some future event happened to arrive.
    coord.lastCheckpointSeq = cp?.seq ?? -1;
    if (cp === undefined && latest >= 0) coord.checkpoint();
    return coord;
  }

  get summary(): SessionSummary {
    const s = this.summaryForStore();
    // A call that runs is told also when a later reply has ended meanwhile.
    if (this.explanationStatus === 'generating') s.explanationStatus ??= 'generating';
    if (!s.explanationStatus) {
      const refused = this.refusedExplanation();
      if (refused) s.explanationStatus = refused;
    }
    return s;
  }

  /** The summary written to the store. A hosted refusal is reported on read, not baked in here. */
  private summaryForStore(): SessionSummary {
    const s = summarizeSession(this.state, this.opts.now());
    s.explanationStatus = this.explanationStatusForStore();
    return s;
  }

  /**
   * What came of asking about the replies that are over now. That a call about earlier ones failed
   * says nothing about the last, and a daemon that starts again would take it for having asked.
   */
  private explanationStatusForStore(): ExplanationStatus | undefined {
    if (this.explanationIsCurrent()) return 'generated';
    const status = this.explanationStatus;
    return isTried(status) && this.question() !== this.asked ? undefined : status;
  }

  /** A call for an explanation runs, or is due in seconds. */
  get isExplaining(): boolean {
    return this.explanationAbort !== undefined || this.otherWayTimer !== undefined;
  }

  /** An explanation is being written or is due, and closing the session now would lose it. */
  get owesExplanation(): boolean {
    return this.isExplaining || this.idleEndTimer !== undefined;
  }

  /**
   * OpenCode with a hosted explainer is a refusal, not a wait. Reporting it as soon as the choice
   * is known keeps a live session from saying there has been no attempt.
   */
  private refusedExplanation(): ExplanationStatus | undefined {
    if (this.cadence === 'off' || !this.explainerChoice) return undefined;
    return hostedExplanationRefused(this.state.provider, this.explainerChoice())
      ? 'unavailable'
      : undefined;
  }

  /** What ingests no event has to be written on its own. */
  private explanationNeedsPersist(): boolean {
    const status = this.explanationStatusForStore();
    return isTried(status) && status !== this.persistedExplanationStatus;
  }

  /** Ingests events; returns the number accepted (not duplicates). Synchronous and fast. */
  ingest(
    events: CanonicalEvent[],
    fingerprintOrigin: 'ingest' | 'backfill' = 'ingest',
    call?: HookedCall,
  ): number {
    if (this.closed) return 0;
    const accepted: StoredEvent[] = [];
    const changes: SemanticChange[] = [];
    // Two boundaries, not one. `turnEnded` is the checkpoint boundary and covers both records;
    // `sessionEnded` is the only one the `session` stop fires on directly.
    let turnEnded = false;
    let endedNow = false;
    let sessionEnded = false;
    const routed = (events as unknown[]).filter((candidate) => {
      const envelope =
        candidate !== null && typeof candidate === 'object'
          ? (candidate as Record<string, unknown>)
          : undefined;
      // A valid foreign session id is a routing error, not a malformed record for this session.
      return !(typeof envelope?.sessionId === 'string' && envelope.sessionId !== this.sessionId);
    });
    const read = routed.map((candidate) => {
      const checked = CanonicalEventSchema.safeParse(candidate);
      const parsed = checked.success ? { ...checked, data: this.asStop(checked.data) } : checked;
      const told = parsed.success ? parsed.data : this.warningAbout(candidate, parsed.error);
      return { parsed, told, eventId: told.id };
    });
    // A session Salidium caused by asking for an explanation repeats the text of the one explained.
    // Its first prompt opens with the marker and it ran in the folder of the helpers. A person can
    // paste such a prompt, so without that folder everything is kept.
    const data = read.flatMap(({ parsed }) => (parsed.success ? [parsed.data] : []));
    const starts = data.flatMap((event) => (event.kind === 'session.started' ? [event.cwd] : []));
    const folders = this.state.cwd ? [this.state.cwd, ...starts] : starts;
    const own =
      !this.state.ranElsewhere &&
      folders.length > 0 &&
      folders.every(isExplainerFolder) &&
      isOwnText(
        this.state.turns.find((turn) => turn.prompt)?.prompt ??
          data.flatMap((event) =>
            event.kind === 'turn.started' && event.prompt ? [event.prompt] : [],
          )[0],
      );
    const prepared: typeof read = own
      ? read.flatMap((item) => {
          const data = item.parsed.success ? withoutOwnText(item.parsed.data) : undefined;
          return data ? [{ ...item, parsed: { success: true as const, data } }] : [];
        })
      : read;
    const persisted = new Set(
      this.store.existingEventIds(
        this.sessionId,
        prepared.filter(({ eventId }) => !this.seen.has(eventId)).map(({ eventId }) => eventId),
      ),
    );
    const storedWords = this.storedWords(data);
    const inputForCall = (id: string) => {
      const stored = ownEntry(this.state.activities, id)?.input;
      if (call?.callId !== id) return stored;
      // The hook of a result says where the shell is by then, and not where the command began.
      return stored?.kind === 'command' && call.input.kind === 'command'
        ? { ...call.input, cwd: call.input.cwd ?? stored.cwd }
        : call.input;
    };
    for (const { parsed, told, eventId } of prepared) {
      const isWithheld = (id: string) =>
        parsed.success &&
        'toolName' in parsed.data &&
        this.withheld.has(id, parsed.data.toolName, inputForCall(id));
      const redacted = () =>
        parsed.success
          ? redactEvent(parsed.data, this.redactor, {
              commandForCall: (id) =>
                call?.callId === id && call.input.kind === 'command'
                  ? call.input.command
                  : this.commandForCall(id, accepted),
              inputForCall,
              originalForCall: (id) => this.originals.get(id),
              isWithheld,
            })
          : undefined;
      let red = redacted();
      if (parsed.success && red) this.rememberOriginal(parsed.data, red.event);
      if (this.seen.has(eventId) || persisted.has(eventId)) {
        // After a restart a secret has the number that it had before, or the files that it stands in
        // the name of would be there twice.
        const stored = () => this.store.eventById(this.sessionId, eventId);
        if (parsed.success) rememberHidden(this.state, parsed.data, this.redactor);
        if (red && this.redactor.numberAs(red.event, stored)) red = redacted();
        // Re-ingestion must be able to strengthen old provenance even when the canonical event id
        // dedupes. Compare the same redacted shape that was stored; a changed raw record must never
        // authenticate older immutable event payload under a newly observed hash. A new event
        // carries its hash itself.
        if (red) this.recordFingerprint(red.event, fingerprintOrigin);
        continue;
      }
      const again = red && WRITTEN_AGAIN.test(eventId) ? wordsOf(red.event) : undefined;
      if (again && storedWords.get(again.place)?.some((text) => areSameWords(text, again.text)))
        continue;
      let stored: StoredEvent;
      let c: SemanticChange[];
      if (!parsed.success) {
        // Validate before calling the mutating reducer. Catching a reducer exception after it had
        // advanced latestSeq left the live/checkpointed state different from replaying the warning
        // event that was actually stored.
        stored = { ...told, seq: this.nextSeq } as StoredEvent;
        c = applyEvent(this.state, stored);
      } else {
        stored = {
          ...red?.event,
          ...this.earlier.hiddenNow(red?.event),
          seq: this.nextSeq,
          ...(red && red.findings > 0 ? { redactions: red.findings } : {}),
        } as StoredEvent;
        c = applyEvent(this.state, stored);
        const call = 'callId' in stored && ownEntry(this.state.activities, stored.callId);
        if (call && this.redactor.known?.names) noteNames(this.redactor.known.names, call);
      }
      this.seen.add(stored.id);
      this.nextSeq += 1;
      this.withheld.read(stored);
      if (stored.kind === 'tool.called' && stored.input.kind === 'command')
        this.commands.set(stored.callId, stored.input.command);
      accepted.push(stored);
      if (c.length) changes.push(...c);
      if (stored.source.channel === 'hook') this.hasHooks = true;
      if (stored.kind === 'turn.ended' || stored.kind === 'session.ended') {
        turnEnded = true;
        this.noteWhoTold(stored);
        if (stored.ts >= this.historyEnds()) {
          endedNow = true;
          if (stored.kind === 'session.ended') sessionEnded = true;
        }
      }
      if (stored.kind === 'tool.completed' || stored.kind === 'tool.failed')
        this.commands.delete(stored.callId);
    }
    if (accepted.length === 0) return 0;
    this.listener.onEvents(this.sessionId, accepted, changes);
    this.pendingEvents.push(...accepted);
    this.pendingChanges.push(...changes);
    this.eventsSinceCheckpoint += accepted.length;
    if (this.pendingEvents.length >= this.opts.flushThreshold) this.flush();
    else this.scheduleFlush();
    if (turnEnded || this.eventsSinceCheckpoint >= this.opts.checkpointEvery)
      this.scheduleCheckpoint();
    this.scheduleSummary();
    // Whatever comes shows that the session is not over yet.
    if (this.idleEndTimer) this.armIdleEnd();
    if (endedNow) this.explainAtBoundary(sessionEnded);
    return accepted.length;
  }

  /** What an older reading stored of the same history, before Codex wrote it down again. */
  private storedWords(events: CanonicalEvent[]): Map<string, string[]> {
    const times = events.flatMap(({ id, ts }) => (WRITTEN_AGAIN.test(id) ? [ts] : []));
    const words = new Map<string, string[]>();
    if (times.length === 0) return words;
    const stored = [...this.pendingEvents, ...this.store.wordsAt(this.sessionId, times)];
    // An older version can have stored a secret that this one hides.
    const redactor = createRedactor();
    for (const event of stored) {
      if (WRITTEN_AGAIN.test(event.id)) continue;
      const said = wordsOf(redactEvent(event, redactor).event);
      if (said) words.set(said.place, [...(words.get(said.place) ?? []), said.text]);
    }
    return words;
  }

  /** What is stored instead of an event that does not fit. */
  private warningAbout(candidate: unknown, { issues }: z.ZodError): CanonicalEvent {
    const event = (candidate ?? {}) as Record<string, unknown>;
    const source = EventSourceSchema.safeParse(event.source);
    const ts = CanonicalTimestampSchema.safeParse(event.ts);
    const says = {
      sessionId: this.sessionId,
      tsSource: 'ingest' as const,
      source: source.success
        ? source.data
        : { provider: this.state.provider, channel: 'salidium' as const },
      kind: 'ingest.warning' as const,
      code: 'malformed-record' as const,
      detail: `invalid ${typeof event.kind === 'string' ? event.kind : 'event'}: ${issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join('.') || 'event'} ${issue.message}`)
        .join('; ')}`,
    };
    const former = formerWarningId(this.sessionId, candidate);
    const isStored =
      this.seen.has(former) || this.store.existingEventIds(this.sessionId, [former]).length > 0;
    return {
      ...says,
      id: isStored ? former : warningId(this.sessionId, event.id, { ...says, ts: ts.data }),
      ts: ts.data ?? new Date().toISOString(),
    };
  }

  /**
   * Version 0.9.0 gave the end that a hook told the id of the record. When the person stopped the
   * agent later in that turn, the record tells the stop under the same id, and it would be left out.
   */
  private asStop(event: CanonicalEvent): CanonicalEvent {
    if (event.kind !== 'turn.ended' || event.outcome === 'completed') return event;
    const { channel, ref } = event.source;
    if (channel === 'hook' || !ref?.recordId) return event;
    const isOfHook = this.store.eventById(this.sessionId, event.id)?.source.channel === 'hook';
    return isOfHook ? { ...event, id: `${event.id}:${ref.recordId}` } : event;
  }

  private historyEnds(): string {
    const { explainSince, now } = this.opts;
    const late = new Date(now() - IDLE_END_MS).toISOString();
    return explainSince !== '' && explainSince < late ? late : explainSince;
  }

  /**
   * A failed write must not leave `ingest` half way: the events before it in the batch are already
   * in the live state and marked as seen, so a caller that reads the batch again would skip them,
   * and the ones after it would be skipped by a caller that does not. The write waits for the next
   * flush instead. Later ones queue behind it without trying, because each try can wait for the
   * whole busy timeout.
   */
  private recordFingerprint(event: CanonicalEvent, origin: 'ingest' | 'backfill'): void {
    if (this.pendingFingerprints.length === 0) {
      try {
        this.store.recordRawFingerprint(event, origin);
        return;
      } catch (err) {
        this.onError?.(err);
        this.scheduleFlush();
      }
    }
    this.pendingFingerprints.push({ event, origin });
  }

  /** Also of a command that is read again, so that its result is redacted as the stored one was. */
  private rememberOriginal(event: CanonicalEvent, stored: CanonicalEvent): void {
    if (event.kind !== 'tool.called' || event.input.kind !== 'command') return;
    if (stored.kind !== 'tool.called' || stored.input.kind !== 'command') return;
    if (stored.input.command === event.input.command) return;
    this.originals.delete(event.callId);
    this.originals.set(event.callId, event.input.command);
    const [oldest] = this.originals.keys();
    if (this.originals.size > MAX_ORIGINALS && oldest !== undefined) this.originals.delete(oldest);
  }

  /**
   * The command a call ran, for the redactor's structural suppression of credential dumps.
   *
   * The map alone was not enough, because a call can complete twice. The map is cleared on the
   * first completion, and a second one arrives routinely: the hook channel and the provider's own
   * record use distinct ids so the store keeps both (`…:result:hook` beside `…:result`), and a
   * Codex command that outlived its call gets a late `…:result:final` when the polls come back.
   * Whichever of them landed second was redacted with no command in hand, so
   * `isCredentialDumpCommand` was asked about nothing, and a `printenv` or `cat .env` was stored
   * whole — then written over the suppressed marker in the reduced state by the upgrade path, and
   * served to the UI. Regex redaction is the backstop and the app already says why it is not
   * enough on its own.
   *
   * The reduced state is the durable answer: the `tool.called` is applied before any result, it
   * keeps its input, and it costs no memory that is not already held. It keeps only the start of a
   * long command, though, and what prints the secret may be at the end, so then the stored event
   * is read.
   */
  private commandForCall(callId: string, batch: StoredEvent[]): string | undefined {
    const remembered = this.commands.get(callId);
    if (remembered !== undefined) return remembered;
    const activity = ownEntry(this.state.activities, callId);
    if (activity?.input.kind !== 'command') return undefined;
    if (!activity.input.command.endsWith('…')) return activity.input.command;
    for (const id of activity.eventIds) {
      const event =
        [...batch, ...this.pendingEvents].find((recent) => recent.id === id) ??
        this.store.eventById(this.sessionId, id);
      if (event?.kind === 'tool.called' && event.input.kind === 'command')
        return event.input.command;
    }
    return activity.input.command;
  }

  /**
   * Explain this session now, whatever the stop says.
   *
   * Nothing on the read path calls this any more. `snapshot()` used to, which made a GET generate
   * an explanation and allowed repeated reads to create work without new session evidence. A read
   * cannot implement a scheduling policy either: with the `session` stop chosen, opening the page would
   * have gone straight past it. This stays as the explicit request path, which is what it always
   * described itself as.
   */
  requestExplanation(): void {
    if (this.explanationIsCurrent()) return;
    this.scheduleExplanation();
  }

  /** Adopts a stop chosen while this session was already live. */
  setCadence(cadence: ExplainerCadence): void {
    if (cadence === this.cadence) return;
    const wasOff = this.cadence === 'off';
    this.cadence = cadence;
    if (cadence === 'off') {
      this.clearIdleEnd();
      this.clearOtherWay();
      this.explanationAbort?.abort();
      this.explanationStatus = 'disabled';
    } else if (wasOff) {
      // `disabled` was this coordinator's answer to the old stop, not an outcome it observed.
      this.explanationStatus = undefined;
    }
    this.scheduleSummary();
  }

  /**
   * A turn, or the session, just ended — the two moments a stop can fire on.
   *
   * `turn` fires at both, which is the behaviour that shipped. `session` fires only when the
   * session is over, and a session is over when its end record arrives or when it has been silent
   * for `idleEndMs`: providers do not consistently emit an end record, so waiting for one alone
   * would leave many sessions unexplained.
   *
   * An end that both ways tell is explained when both have told it, or `OTHER_WAY_MS` after the first.
   */
  private explainAtBoundary(sessionEnded: boolean): void {
    if (this.cadence === 'off') return;
    // While one is due, this is the other way telling the last turn of a session that is over.
    if (!sessionEnded && this.cadence === 'session' && !this.otherWayTimer) {
      this.armIdleEnd();
      return;
    }
    this.clearIdleEnd();
    if (!this.hasHooks || this.told.by.size === 2) {
      this.explainTold();
    } else if (!this.otherWayTimer) {
      this.otherWayTimer = setTimeout(() => this.explainTold(), OTHER_WAY_MS);
      this.otherWayTimer.unref?.();
    }
  }

  private noteWhoTold(event: StoredEvent): void {
    const { turns } = this.state;
    const turnId = event.kind === 'turn.ended' ? event.turnId : undefined;
    // Only a hook tells the end of a session, and no hook tells that of its last turn after it.
    const end = (turns.find(({ id }) => id === turnId) ?? turns.at(-1))?.endSeq;
    if (this.told.end !== end) this.told = { end, by: new Set() };
    this.told.by.add(wayOf(event));
  }

  /** Explains what was told, unless a stop hook has sent the agent back to work in that turn. */
  private explainTold(): void {
    this.clearOtherWay();
    const turn = this.state.turns.find(({ endSeq }) => endSeq === this.told.end);
    if (turn?.endedAt || this.state.endedAt) this.scheduleExplanation();
  }

  private clearOtherWay(): void {
    clearTimeout(this.otherWayTimer);
    this.otherWayTimer = undefined;
  }

  private armIdleEnd(): void {
    this.clearIdleEnd();
    this.idleEndTimer = setTimeout(() => {
      this.idleEndTimer = undefined;
      if (!this.closed) this.scheduleExplanation();
    }, this.opts.idleEndMs);
    // Unref'd like every other timer here: a session waiting to be declared over must never be the
    // reason the process stays up.
    this.idleEndTimer.unref?.();
  }

  private clearIdleEnd(): void {
    if (!this.idleEndTimer) return;
    clearTimeout(this.idleEndTimer);
    this.idleEndTimer = undefined;
  }

  private explanationIsCurrent(): boolean {
    return explanationIsCurrent(this.state.latestSeq, this.state.explained?.basedOnSeq);
  }

  /** What would be asked now, as a digest. */
  private question(): string {
    return createHash('sha256').update(buildEvidence(this.state)).digest('hex');
  }

  /**
   * What was asked about a session before it was loaded, as far as the store tells: its last turn
   * that is over was explained, or that was tried. A daemon that ended during the call left
   * `generating` behind.
   */
  private takeOverAsked(): void {
    const { explained, endedAt } = this.state;
    const turn = explainedTurns(this.state).at(-1);
    const stored = this.persistedExplanationStatus;
    if (!turn || !(turn.endedAt ?? endedAt)) return;
    const isAnswered = (explained?.basedOnSeq ?? -1) >= (turn.endSeq ?? turn.startSeq);
    if (!isAnswered && !isTried(stored)) return;
    this.asked = this.question();
    // It stands until something else is asked, as in a session that stays loaded.
    if (isAnswered) this.explanationStatus ??= 'generated';
    else this.explanationStatus ??= stored === 'generating' ? 'failed' : stored;
  }

  /**
   * Asks the agent to explain the session. When it is asked is the stop's business; this is what
   * happens once it is. Guarded four ways: never at the `off` stop, never for the explainer's own
   * sessions, never twice in a row with the same text, and never concurrently. What ends during a
   * call is explained by one more afterwards. A failed call is not repeated, since every observed
   * fact is already on screen without it.
   *
   * Both edges push a summary. The success path would announce itself anyway by ingesting the
   * explanation event, but the failure path ingests nothing, and without a push the client would
   * sit on "generating" for a call that finished minutes ago.
   */
  private scheduleExplanation(): void {
    if (this.cadence === 'off') {
      this.explanationStatus = 'disabled';
      return;
    }
    if (this.state.internal) return;
    if (this.explanationAbort) {
      this.explainAgain = true;
      return;
    }
    if (this.explanationIsCurrent()) return;
    if (this.state.turns.length === 0) return;
    const question = this.question();
    if (question === this.asked) return;
    this.asked = question;
    this.explanationStatus = 'generating';
    this.scheduleSummary();
    // A daemon that starts after this one has to know that the call was made.
    this.scheduleFlush();
    const controller = new AbortController();
    this.explanationAbort = controller;
    void this.opts
      .explainSession(this.state, controller.signal)
      .then((result) => {
        if (controller.signal.aborted || this.closed) return;
        if (result.status === 'generated') this.ingest([result.event]);
        this.explanationStatus = result.status;
      })
      .catch(() => {
        if (controller.signal.aborted || this.closed) return;
        this.explanationStatus = 'failed';
      })
      .finally(() => {
        if (this.explanationAbort === controller) this.explanationAbort = undefined;
        if (this.closed) return;
        this.scheduleSummary();
        if (this.explanationNeedsPersist()) this.scheduleFlush();
        if (!this.explainAgain) return;
        this.explainAgain = false;
        // One that waits for the other way asks by itself.
        if (!this.otherWayTimer) this.scheduleExplanation();
      });
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), this.opts.flushDelayMs);
    this.flushTimer.unref?.();
  }

  private scheduleSummary(): void {
    if (this.closed || this.summaryTimer) return;
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = undefined;
      if (this.closed) return;
      this.listener.onSummary(this.summary);
    }, 100);
    this.summaryTimer.unref?.();
  }

  private checkpointPending = false;
  private discarded = false;
  private scheduleCheckpoint(): void {
    if (this.checkpointPending) return;
    this.checkpointPending = true;
    setTimeout(() => {
      this.checkpointPending = false;
      if (this.closed) return;
      this.checkpoint();
    }, 250).unref?.();
  }

  /**
   * Persists pending events/changes and the session summary in one transaction. On failure the
   * batch is put back and retried later, so a transient store error never loses accepted events.
   */
  flush(): boolean {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.discarded) return true;
    const statusOnly = this.pendingEvents.length === 0 && this.pendingChanges.length === 0;
    if (statusOnly && (!this.explanationNeedsPersist() || this.state.latestSeq < 0))
      return this.flushFingerprints();
    const events = this.pendingEvents;
    const changes = this.pendingChanges;
    this.pendingEvents = [];
    this.pendingChanges = [];
    try {
      this.store.transaction(() => {
        if (events.length > 0) this.store.insertEvents(events);
        if (changes.length > 0) this.store.insertChanges(changes, REDUCER_VERSION);
        this.store.upsertSession(this.summaryForStore());
      });
      this.persistedExplanationStatus = this.explanationStatusForStore();
    } catch (err) {
      this.pendingEvents = [...events, ...this.pendingEvents];
      this.pendingChanges = [...changes, ...this.pendingChanges];
      this.retryFlush(err);
      return false;
    }
    return this.flushFingerprints();
  }

  /** Writes the fingerprints an earlier failure left waiting. Events go first and never wait on it. */
  private flushFingerprints(): boolean {
    const waiting = this.pendingFingerprints;
    if (waiting.length > 0) {
      try {
        this.store.transaction(() => {
          for (const { event, origin } of waiting) this.store.recordRawFingerprint(event, origin);
        });
      } catch (err) {
        this.retryFlush(err);
        return false;
      }
      this.pendingFingerprints = [];
    }
    this.flushFailures = 0;
    this.flushError = undefined;
    return true;
  }

  private retryFlush(err: unknown): void {
    this.flushFailures += 1;
    this.flushError = err;
    this.onError?.(err);
    const backoff = Math.min(30_000, this.opts.flushDelayMs * 2 ** Math.min(this.flushFailures, 8));
    this.flushTimer = setTimeout(() => this.flush(), backoff);
    this.flushTimer.unref?.();
  }

  checkpoint(): void {
    // A checkpoint may never get ahead of the event log it summarizes. If the flush failed, its
    // retry owns persistence and a later scheduled/close checkpoint can capture the state.
    if (!this.flush()) return;
    if (this.state.latestSeq <= this.lastCheckpointSeq) return;
    try {
      this.store.saveCheckpoint(this.sessionId, this.state.latestSeq, REDUCER_VERSION, this.state);
    } catch (err) {
      // The events are stored already, so the next checkpoint makes up for this one. This runs from a
      // timer, where an error nobody catches would end the daemon.
      this.onError?.(err);
      return;
    }
    this.lastCheckpointSeq = this.state.latestSeq;
    this.eventsSinceCheckpoint = 0;
  }

  close(): void {
    this.closed = true;
    this.clearIdleEnd();
    this.clearOtherWay();
    this.explanationAbort?.abort();
    if (this.summaryTimer) clearTimeout(this.summaryTimer);
    this.checkpoint();
    try {
      this.store.keepNewestCheckpoint?.(this.sessionId);
    } catch (err) {
      this.onError?.(err);
    }
    this.listener.onSummary(this.summary);
  }

  /** Stops a coordinator whose session was deleted without writing a final checkpoint or summary. */
  discard(): void {
    this.closed = true;
    this.discarded = true;
    this.clearIdleEnd();
    this.clearOtherWay();
    this.explanationAbort?.abort();
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.summaryTimer) {
      clearTimeout(this.summaryTimer);
      this.summaryTimer = undefined;
    }
    this.pendingEvents = [];
    this.pendingChanges = [];
    this.pendingFingerprints = [];
  }
}
