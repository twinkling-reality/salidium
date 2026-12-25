import {
  type CanonicalEvent,
  type ChangedFile,
  type Facts,
  type Files,
  type Heard,
  PAGE_FORMAT,
  type PageTurn,
  type PageWay,
  type Said,
  type SessionPage,
  type State,
  type StoredEvent,
  type WayEntry,
  type WayHelper,
  type WaySaid,
  type WayStep,
  type Words,
} from '@salidium/protocol';
import { effectiveStatus } from '../projections/summarizeSession.ts';
import type { Activity, FileState, RunState, Turn } from '../state/runState.ts';
import { waitingEpistemic } from '../state/runState.ts';
import { compareRuns } from '../verification/judgeRuns.ts';
import { opening, plain, replaced } from './answerText.ts';
import {
  type Around as AroundRuns,
  allRuns,
  type Checked,
  changedFile,
  changedFiles,
  lastRuns,
  lessOf,
  MOST,
  most,
  pathIn,
  runFacts,
  short,
  sumOf,
  writers,
} from './today.ts';

// The page out of the state of a session. What only the daemon knows comes with `Around`. The daemon
// adds `version`, `ask`, `away` and, while there is no explanation, the state of `written`.

export interface Around extends AroundRuns {
  /** Where no agent can be asked, and where one can: worked out by the daemon. */
  ask?: SessionPage['ask'];
  /** What other agents answered, by request. */
  heard?: ReadonlyMap<string, Heard>;
  /** The last words of the agent on the way, by request, out of the events (`spokeIn`). */
  spoke?: ReadonlyMap<string, Said & { id: string }>;
}

/** The limits of one answer, in characters, entries and bytes. */
const LIMITS = {
  page: 256 * 1024,
  words: 64 * 1024,
  lines: 64 * 1024,
  files: 300,
  turns: 20,
  whole: 4,
  short: 150,
  steps: 200,
  printed: 4_000,
} as const;

/** The size of a text in UTF-8, without the tools of a browser or of Node. */
export function bytesOf(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    // Half of a pair counts two of the four bytes that the pair has.
    bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code < 0xe000) ? 2 : 3;
  }
  return bytes;
}

/** The recorder cuts the middle out of a long text and writes how much it was. */
const HOLE = /\n?… \[(\d+) chars omitted by Salidium\] …\n?/;

/** Recorded words, with their hole as a number instead of a mark in the text. */
export function wordsOf(text: string, raw?: string): Words {
  const hole = HOLE.exec(text);
  if (!hole) return { text };
  const [mark, n] = hole;
  return {
    text: text.slice(0, hole.index) + text.slice(hole.index + mark.length),
    gap: { at: hole.index, n: Number(n), ...(raw ? { raw } : {}) },
  };
}

/** Takes as much of each text as there is room for, and says how much is left. */
function room(bytes: number) {
  let free = bytes;
  return <T extends Words>(words: T, longest = Number.POSITIVE_INFINITY): T => {
    const wanted = words.text.slice(0, longest);
    const text = bytesOf(wanted) <= free ? wanted : wanted.slice(0, Math.floor(free / 4));
    free -= bytesOf(text);
    const left = words.text.length - text.length;
    if (!left) return words;
    const { gap, ...rest } = words;
    return { ...rest, text, left, ...(gap && gap.at <= text.length ? { gap } : {}) } as T;
  };
}

/**
 * The requests of a session. A turn without words of the person is none: the program of the agent
 * told it something, as a rule that a command in the background has ended. It belongs to the request
 * before. A record whose beginning is missing has steps and no request, and still gets a page.
 */
interface Request {
  id: string;
  turns: Turn[];
}
export function requestsOf({ turns }: Pick<RunState, 'turns'>): Request[] {
  const out: Request[] = [];
  for (const turn of turns) {
    const last = out.at(-1);
    if (last && !turn.prompt.trim() && !turn.added?.length) last.turns.push(turn);
    else out.push({ id: turn.id, turns: [turn] });
  }
  return out.length ? out : [{ id: 'start', turns: [] }];
}

function stateOf(state: RunState, now: number, answered: boolean): State {
  const status = effectiveStatus(state, now);
  // A question that core only read out of the last answer is no waiting: it stands in the answer.
  if (status === 'waiting' && state.waiting && waitingEpistemic(state.waiting) === 'observed')
    return 'waits';
  if (status === 'working') return 'works';
  return answered ? 'answered' : 'ended';
}

const WAITS = { permission: 'permission', question: 'answer', input: 'person' } as const;

function turnOf(
  state: RunState,
  { id, turns }: Request,
  n: number,
  files: readonly FileState[],
  runs: readonly Checked[],
): PageTurn {
  const [first, last] = [turns[0], turns.at(-1)];
  const mine = new Set(turns.map((turn) => turn.id));
  const said = turns.flatMap(({ lastMessage, endedAt }) =>
    lastMessage?.trim() && endedAt ? [{ at: endedAt, ...wordsOf(lastMessage.trim()) }] : [],
  );
  const [answer, ...later] = said;
  const added = most(first?.added ?? []);
  const own = lastRuns(runs);
  const commits = most(
    state.git.commits.filter(({ callId }) =>
      mine.has(state.activities[callId ?? '']?.turnId ?? ''),
    ),
  );
  const [at, asked] = [first?.startedAt ?? state.startedAt, first?.prompt.trim()];
  const over = last?.endedAt ? { at: last.endedAt } : {};
  const end: PageTurn['end'] =
    last?.outcome === 'interrupted' && !last.endInferred
      ? { how: 'stopped', ...over }
      : last?.outcome === 'failed'
        ? { how: 'error', ...over, ...(last.error ? { error: last.error } : {}) }
        : { how: 'silent', ...over };
  return {
    id,
    n,
    ...(at ? { at } : {}),
    ...(asked ? { asked: wordsOf(asked) } : {}),
    added: added.list.map((one) => ({ at: one.at, ...wordsOf(one.text) })),
    ...(answer ? { answer } : { end }),
    later: most(later).list,
    did: {
      steps: turns.length
        ? turns.reduce((sum, turn) => sum + turn.activityIds.length, 0)
        : state.activityOrder.length,
      runs: own.slice(0, 3).map(({ run }) => short({ ...run, after: 0, late: 0 })),
      more: Math.max(0, own.length - 3),
      files: sumOf(
        turns.length ? files.filter((file) => file.turnIds.some((one) => mine.has(one))) : files,
        0,
      ),
      commits: commits.list.map(({ sha, at }) => ({
        ...(sha ? { sha: sha.slice(0, 7) } : {}),
        at,
      })),
    },
    ...lessOf({ added: added.left, later: most(later).left, commits: commits.left }),
  };
}

const TEST_FILE = /(?:^|[/._-])(?:tests?|specs?|__tests__)(?:[/._-]|$)|_test\.\w+$/i;
/** The title of a test in the languages that are met most. */
const TITLE =
  /\b(?:test|it|specify)(?:\.\w+)*\(\s*(['"`])(.+?)\1|\bdef (test_\w+)|\bfunc (Test\w+)|\bfn (\w+)\(/;

/** Lines in test files in which only a number changed. Not a version, and not the title of a test. */
function changedNumbers(state: RunState, files: readonly FileState[]): Facts['numbers'] {
  const shape = (line: string) => line.replace(/[\d.]+/g, '#');
  const deep = (line: string) => line.slice(1).search(/\S|$/);
  return files
    .filter((file) => TEST_FILE.test(file.path) && !file.made && file.changeCount === 1)
    .flatMap((file) =>
      (file.lastHunks ?? []).flatMap(({ lines }) =>
        replaced(lines).flatMap(({ old, now, to }) => {
          if (!/\d/.test(old) || shape(old) !== shape(now) || /\d\.\d+\.\d/.test(old)) return [];
          if (old.replace(TITLE, '') === now.replace(TITLE, '')) return [];
          const own = lines[to] ?? '';
          const above = lines.slice(0, to).toReversed();
          const line = [own, ...above.filter((one) => one[0] !== '-')].find((one) =>
            TITLE.test(one),
          );
          const title = line && (line === own || deep(line) < deep(own)) ? TITLE.exec(line) : null;
          const test = title?.slice(2).find((one) => one);
          const path = pathIn(state, file.path);
          return [{ path, ...(test ? { test } : {}), before: old.trim(), now: now.trim() }];
        }),
      ),
    );
}

function gitOf(state: RunState, files: readonly FileState[]): Facts['git'] {
  const { commits, pushes } = state.git;
  const last = commits.at(-1);
  const pushed = pushes.at(-1)?.at;
  const seq = state.activities[last?.callId ?? '']?.seqCompleted ?? 0;
  const later = files.filter(
    ({ lastChangedAt: at, lastChangeSeq }) =>
      last && (at > last.at || (at === last.at && lastChangeSeq > seq)),
  );
  return {
    commits: commits.length,
    ...(last
      ? {
          last: {
            ...(last.sha ? { sha: last.sha.slice(0, 7) } : {}),
            at: last.at,
            changedAfter: later.length,
          },
        }
      : {}),
    ...(pushed ? { pushed } : {}),
  };
}

function planOf({ plan }: RunState): Pick<Facts, 'plan'> {
  const items = plan.items.filter(({ status }) => status !== 'cancelled');
  const open = items.filter(({ status }) => status !== 'completed').map(({ text }) => text);
  return items.length
    ? { plan: { done: items.length - open.length, all: items.length, open: open.slice(0, 3) } }
    : {};
}

/** The sentence with which the agent reports passing tests, when no run passed in the record. */
function claimOf(state: RunState, runs: readonly Checked[]): Pick<Facts, 'claim'> {
  if (runs.some(({ run }) => run.end === 'passed')) return {};
  const open = state.review.find(
    ({ rule, resolvedSeq }) => rule === 'claim-without-evidence' && resolvedSeq === undefined,
  );
  const claim =
    open &&
    state.claims.findLast(
      ({ turnId, kind, agentId }) =>
        kind === 'verification' && !agentId && open.id.endsWith(`:${turnId}`),
    );
  return claim ? { claim: { quote: claim.text, at: claim.ts } } : {};
}

function writtenOf({ explained }: RunState): SessionPage['written'] {
  if (!explained) return { state: 'none' };
  const { at, model, what, why, how, approachChange } = explained;
  return { state: 'ready', at, model, what, why, how, approachChange };
}

/** Keeps the lines of the newest changes, as many as there is room for. */
function withLines(files: ChangedFile[]): ChangedFile[] {
  let free: number = LIMITS.lines;
  return files.map((file) => {
    if (!file.hunks) return file;
    const size = file.hunks.reduce((sum, { lines }) => sum + bytesOf(lines.join('\n')) + 60, 0);
    if (size <= free) {
      free -= size;
      return file;
    }
    const { hunks, ...rest } = file;
    return { ...rest, left: hunks.length };
  });
}

/** A page that is still too large gives up lines first, then the ends of its longest lists. */
function fitting(page: SessionPage): SessionPage {
  const fits = (one: SessionPage) => bytesOf(JSON.stringify(one)) <= LIMITS.page;
  if (fits(page)) return page;
  const list = page.files.list.map(({ hunks, ...file }) =>
    hunks ? { ...file, left: hunks.length } : file,
  );
  const bare = { ...page, files: { ...page.files, list } };
  if (fits(bare)) return bare;
  const after = page.facts.after.map((one) => ({
    ...one,
    changed: one.changed.slice(0, 5),
    more: (one.more ?? 0) + Math.max(0, one.changed.length - 5),
    perhaps: one.perhaps.slice(0, 5),
    wrote: one.wrote.slice(0, 5),
    others: one.others.slice(0, 5),
    ...lessOf({
      perhaps: (one.less?.perhaps ?? 0) + Math.max(0, one.perhaps.length - 5),
      wrote: (one.less?.wrote ?? 0) + Math.max(0, one.wrote.length - 5),
      others: (one.less?.others ?? 0) + Math.max(0, one.others.length - 5),
    }),
  }));
  return {
    ...bare,
    facts: { ...page.facts, after },
    files: {
      ...page.files,
      list: list.slice(0, MOST),
      more: page.files.more + Math.max(0, list.length - MOST),
    },
  };
}

export function pageOf(state: RunState, now: number, around: Around = {}): SessionPage {
  const files = changedFiles(state);
  const { sure, perhaps, beyond } = files;
  const runs = allRuns(state);
  const facts = runFacts(state, files, around);
  const all = requestsOf(state);
  const byRequest = new Map<string, Checked[]>();
  const requestOf = new Map(all.flatMap(({ id, turns }) => turns.map((turn) => [turn.id, id])));
  for (const run of runs) {
    const id = requestOf.get(run.is.turnId ?? '') ?? 'start';
    byRequest.set(id, [...(byRequest.get(id) ?? []), run]);
  }
  const take = room(LIMITS.words);
  const kept = all.slice(-LIMITS.turns);
  const turns = kept
    .map((one, index) => {
      const n = all.length - kept.length + index + 1;
      const turn = turnOf(state, one, n, sure, byRequest.get(one.id) ?? []);
      const [spoke, heard] = [around.spoke?.get(one.id), around.heard?.get(one.id)];
      return {
        ...turn,
        ...(spoke && !turn.answer ? { spoke } : {}),
        ...(heard ? { heard } : {}),
      };
    })
    .toReversed()
    .map((turn, back): PageTurn => {
      const longest = back < LIMITS.whole ? undefined : LIMITS.short;
      const { asked, answer, spoke, added, later } = turn;
      return {
        ...turn,
        ...(asked ? { asked: take(asked, longest) } : {}),
        ...(answer ? { answer: take(answer, longest) } : {}),
        ...(spoke ? { spoke: take(spoke, longest) } : {}),
        added: added.map((one) => take(one, longest)),
        later: later.map((one) => take(one, longest)),
      };
    })
    .toReversed();
  const [first, last] = [all[0]?.turns[0]?.prompt.trim(), turns.at(-1)];
  const status = stateOf(state, now, Boolean(last?.answer));
  const open = status === 'works' || status === 'waits';
  if (last && open) delete last.end;
  const given = (state.title ?? '').replace(/\s+/g, ' ').trim();
  const begins = (first ?? '').replace(/\s+/g, ' ').toLowerCase();
  const steps = state.activityOrder.flatMap((id) => state.activities[id] ?? []);
  const commands = steps.flatMap(({ input }) => (input.kind === 'command' ? [input.command] : []));
  const list = most(sure, LIMITS.files);
  const named = most(perhaps.map((file) => pathIn(state, file.path)));
  const wrote = most(writers(state.unreadChanges ?? []));
  const numbers = most(changedNumbers(state, sure));
  const pauses = most(around.pauses ?? []);
  const started = most(facts.started);
  const taken = most(
    facts.runs.length
      ? []
      : (around.others ?? []).filter((one) =>
          sure.some((file) => pathIn(state, file.path) === one.path && file.lastChangedAt < one.at),
        ),
  );
  const { waiting, usage } = state;
  const command = waiting?.callId ? state.activities[waiting.callId]?.input : undefined;
  const home = /^\/(?:Users|home)\/[^/]+/.exec(state.cwd)?.[0];
  const root = state.worktree?.mainRoot ?? state.repoRoot ?? state.cwd;
  const branch = state.worktree?.branch ?? state.gitBranch ?? state.git.branch;
  const ended = steps.reduce((end, step) => {
    const at = step.endedAt ?? step.startedAt;
    return at > end ? at : end;
  }, '');
  const files_: Files = {
    sum: sumOf(sure, perhaps.length),
    list: withLines(list.list.map((file) => changedFile(state, file, facts.late.get(file.path)))),
    more: list.left,
    perhaps: named.list,
    wrote: wrote.list,
    ...lessOf({ perhaps: named.left, wrote: wrote.left }),
    ...((state.counters.unreadChanges ?? 0) > (state.unreadChanges?.length ?? 0)
      ? { wroteMore: true as const }
      : {}),
    ...(beyond.files ? { outside: { ...beyond, paths: beyond.paths.slice(0, MOST) } } : {}),
  };
  return fitting({
    format: PAGE_FORMAT,
    version: String(state.revision),
    id: state.sessionId,
    ...(given && !begins.startsWith(given.replace(/…$/, '').toLowerCase()) ? { name: given } : {}),
    ...(first ? { first: plain(opening(wordsOf(first).text)) } : {}),
    project: root.slice(root.lastIndexOf('/') + 1),
    cwd: state.cwd,
    ...(home ? { home } : {}),
    ...(branch ? { branch } : {}),
    program: state.provider,
    ...(state.entrypoint ? { app: state.entrypoint } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(state.startedAt ? { from: state.startedAt } : {}),
    ...(state.lastEventAt ? { to: state.lastEventAt, last: state.lastEventAt } : {}),
    state: status,
    ...(status === 'waits' && waiting
      ? {
          waits: {
            for: WAITS[waiting.kind],
            since: waiting.since,
            ...(waiting.summary ? { words: waiting.summary } : {}),
            ...(command?.kind === 'command' ? { command: command.command } : {}),
          },
        }
      : {}),
    requests: all.length,
    turns,
    facts: {
      known:
        facts.runs.length || facts.started.length
          ? 'runs'
          : commands.length
            ? 'no-check'
            : steps.length || sure.length
              ? 'no-command'
              : 'nothing',
      runs: facts.runs,
      more: facts.more,
      after: facts.after,
      started: started.list,
      // Trials and runs beside `git stash` wait for the new judges.
      apart: [],
      others: taken.list,
      cut: facts.runs.length ? 0 : commands.filter((one) => one.endsWith('…')).length,
      numbers: numbers.list,
      git: gitOf(state, sure),
      pauses: pauses.list,
      ...planOf(state),
      ...claimOf(state, runs),
      ...lessOf({
        started: started.left,
        others: taken.left,
        numbers: numbers.left,
        pauses: pauses.left,
      }),
    },
    files: files_,
    way: {
      steps: steps.length,
      ...(steps[0] ? { from: steps[0].startedAt, to: ended } : {}),
    },
    written: writtenOf(state),
    ask: status === 'answered' ? (around.ask ?? { can: 'none' }) : { can: 'none' },
    ...(usage.messages
      ? {
          usage: {
            messages: usage.messages,
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens,
            cacheWriteTokens: usage.cacheWriteTokens,
          },
        }
      : {}),
  });
}

// ---- The steps of one request

type Message = Extract<CanonicalEvent, { kind: 'agent.message' }>;
const isWords = (event: StoredEvent): event is StoredEvent & Message =>
  event.kind === 'agent.message' && !event.agentId && Boolean(event.text.trim());

/** What the agent said on the way, out of the events of a request. */
function saidIn(events: readonly StoredEvent[], answer: string | undefined): WaySaid[] {
  return events.flatMap((event) =>
    isWords(event) && event.text.trim() !== answer
      ? [{ is: 'said', id: event.id, at: event.ts, ...wordsOf(event.text.trim(), event.id) }]
      : [],
  );
}

/** Its last words in a request that has no answer. */
export function spokeIn(events: readonly StoredEvent[]): (Said & { id: string }) | undefined {
  const last = saidIn(events, undefined).at(-1);
  if (!last) return undefined;
  const { is: _, ...said } = last;
  return said;
}

const HOW: Record<Activity['status'], WayStep['how']> = {
  running: 'open',
  completed: 'done',
  failed: 'failed',
  unknown: 'unknown',
};

function stepOf(state: RunState, call: Activity, runs: readonly Checked[]): WayStep {
  const { input, result, status, failureCause, exit } = call;
  const raw = call.eventIds.at(-1);
  const refused = failureCause === 'rejected' || failureCause === 'denied';
  const isEdit = input.kind === 'fileEdit' || input.kind === 'fileWrite';
  const text = result?.kind === 'command' ? result.outputExcerpt : call.errorExcerpt;
  const of = result?.kind === 'command' ? result.outputChars : (text?.length ?? 0);
  const files =
    result?.kind === 'command'
      ? (result.changed?.files.length ?? 0)
      : result?.kind === 'fileChanges'
        ? result.changes.length
        : 0;
  const commit = state.git.commits.find(({ callId }) => callId === call.callId);
  const description = 'description' in input ? input.description : undefined;
  return {
    is: 'step',
    id: call.callId,
    ...(raw ? { raw } : {}),
    at: call.startedAt,
    ...(call.endedAt ? { end: call.endedAt } : {}),
    ...(description ? { title: description } : {}),
    ...(input.kind === 'command' ? { command: input.command } : {}),
    ...('path' in input && input.path ? { path: pathIn(state, input.path) } : {}),
    how: refused ? 'refused' : status === 'failed' && isEdit ? 'not-applied' : HOW[status],
    ...(exit?.code ? { exit: exit.code } : {}),
    runs: runs.map(({ run }) => short({ ...run, after: 0, late: 0 })),
    files,
    ...(commit ? { commit: commit.sha ? { sha: commit.sha.slice(0, 7) } : {} } : {}),
    ...(text ? { printed: { text: text.slice(0, LIMITS.printed), of } } : {}),
  };
}

/**
 * The steps of one request with what the agent said between them, in their order. `events`: those of
 * the request. The steps of another agent stand together, with its report.
 */
export function wayOf(
  state: RunState,
  events: readonly StoredEvent[],
  request: string,
  skip = 0,
): PageWay {
  const { turns } = requestsOf(state).find(({ id }) => id === request) ?? { turns: [] };
  const ids = turns.length ? turns.flatMap((turn) => turn.activityIds) : state.activityOrder;
  const calls = ids.flatMap((id) => state.activities[id] ?? []);
  const checked = new Map<string, Checked[]>();
  for (const run of allRuns(state).toSorted((a, b) => compareRuns(a.is, b.is)))
    checked.set(run.is.callId, [...(checked.get(run.is.callId) ?? []), run]);
  const step = (call: Activity) => stepOf(state, call, checked.get(call.callId) ?? []);
  const answer = turns.find((turn) => turn.lastMessage?.trim())?.lastMessage?.trim();
  const helpers = Object.values(state.subagents).flatMap((one): WayHelper[] => {
    const own = calls.filter((call) => call.agentId === one.id);
    const mine = events.some((event) => event.id === one.eventId);
    if (!own.length && !mine) return [];
    const steps = most(own, LIMITS.steps);
    const report = one.lastMessage?.trim();
    return [
      {
        is: 'helper',
        id: one.id,
        at: one.startedAt,
        ...((one.description ?? one.agentType) ? { what: one.description ?? one.agentType } : {}),
        ...(report ? { report: wordsOf(report) } : {}),
        steps: steps.list.map(step),
        ...(steps.left ? { more: steps.left } : {}),
      },
    ];
  });
  const known = new Set(helpers.map(({ id }) => id));
  const entries: WayEntry[] = [
    ...saidIn(events, answer),
    ...helpers,
    ...calls.filter((call) => !known.has(call.agentId ?? '')).map(step),
  ].sort((a, b) => a.at.localeCompare(b.at));
  const shown = most(entries.slice(skip), LIMITS.steps);
  return { turn: request, entries: shown.list, more: shown.left };
}
