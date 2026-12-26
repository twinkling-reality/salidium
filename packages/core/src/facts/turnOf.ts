import type { FileSum, Heard, PageCommit, PageTurn, Said } from '@salidium/protocol';
import { likeness } from '../state/accounts.ts';
import { unnumbered } from '../state/changeLog.ts';
import { AGAIN } from '../state/filesBack.ts';
import { ownEntry } from '../state/keyedRecord.ts';
import type { Activity, FileState, RunState, Turn } from '../state/runState.ts';
import { isOneMoment } from '../state/ways.ts';
import { isElsewhere } from '../verification/folders.ts';
import { type Paused, pausedAfter } from './pauses.ts';
import type { PutBack } from './putBack.ts';
import { lessOf, most, type room } from './size.ts';
import {
  type Around as AroundRuns,
  byTime,
  type Checked,
  lastRuns,
  linesOf,
  nameOf,
  pathIn,
  scriptsBesideSteps,
  shortRun,
  sumOf,
  timesChanged,
  type Work,
} from './today.ts';
import { cutAsked, NO_TURN, OPENS, type Told, wordsOf } from './told.ts';
import { isApart } from './trees.ts';

/** What the page of a session needs beside its state. The daemon hands it in. */
export interface Around extends AroundRuns {
  /** What other agents answered, by request. */
  heard?: ReadonlyMap<string, Heard>;
}

/**
 * Commands that the program answers itself, so that the agent never sees them. Today's page has the
 * same list. A skill is called in the same way, and is a request.
 */
const FOR_PROGRAM =
  /^\/(?:add-dir|agents|clear|compact|config|context|copy|cost|doctor|effort|exit|export|fast|feedback|help|hooks|ide|login|logout|mcp|memory|model|permissions|plugin|quit|release-notes|rename|resume|rewind|status|statusline|theme|usage|vim)(?:\s|$)/;

/** Whether the person only typed such a command, and nothing came of the agent. */
const isForProgram = ({ prompt, added, latest, lastMessage, error, activityIds }: Turn) =>
  FOR_PROGRAM.test(prompt.trim()) &&
  !(added?.length || latest || lastMessage || error || activityIds.length);

/**
 * Whether only such a command stands open. Nobody tells its end, so the session seems to be at work,
 * though the agent had come to an end before.
 */
export function awaitsProgram({ turns, running }: Pick<RunState, 'turns' | 'running'>): boolean {
  const open = turns.at(-1);
  if (!open || running.length || !isForProgram(open)) return false;
  const last = turns.findLast((turn) => !isForProgram(turn));
  return !last || (last.endedAt !== undefined && !last.endInferred);
}

/** What ran before the first turn. */
const earlyOf = ({ activities, activityOrder }: Pick<RunState, 'activityOrder' | 'activities'>) =>
  activityOrder.flatMap((id) => {
    const call = activities[id];
    return call && call.turnId === undefined ? [call] : [];
  });

/**
 * A request of the person. A turn that they did not begin is none: the program of the agent told it
 * something, as a rule that a command in the background has ended. It belongs to the request before.
 * One without turns stands for what was recorded before the first of them: its beginning is missing.
 * A command that the person ran before the first needs none.
 */
export interface Request {
  id: string;
  n: number;
  turns: Turn[];
}

/**
 * Whether nobody asked, said or did anything. Version 0.9.0 stored such a turn where the person ran a
 * command of their own in Codex.
 */
const isEmpty = ({ prompt, added, latest, lastMessage, activityIds, outcome }: Turn) =>
  outcome === 'completed' &&
  !(prompt.trim() || added?.length || latest || lastMessage || activityIds.length);

/**
 * Whether a turn of Codex began while recording was paused. Version 0.9.0 stored its steps and its
 * end all the same, without what was asked. That stays out, but they answer no earlier request.
 */
const beganInPause = ({ startedAt }: Turn, { pauses = [], perhapsPaused = [] }: Paused): boolean =>
  [...pauses, ...perhapsPaused].some(({ from, to }) => from <= startedAt && startedAt <= to);

export function requestsOf(
  state: Pick<RunState, 'provider' | 'turns' | 'activityOrder' | 'activities'>,
  told: Told & Paused,
): Request[] {
  const { provider, turns } = state;
  const out: Request[] = [];
  const asked = turns.filter((turn) => !isForProgram(turn));
  if (!turns.length || earlyOf(state).some((call) => !call.byPerson))
    out.push({ id: 'start', n: 1, turns: [] });
  // Where nothing else was asked, such a command is all that there is to show.
  const shown = asked.length ? asked : turns;
  for (const turn of shown) {
    const last = out.at(-1);
    const isRequest =
      turn.prompt.trim() ||
      turn.added?.length ||
      told.wordless?.has(turn.id) ||
      (provider === 'codex' && beganInPause(turn, told));
    if (last?.turns.length && !isRequest) last.turns.push(turn);
    else if (isRequest || !isEmpty(turn) || turn === shown.at(-1))
      out.push({ id: turn.id, n: out.length + 1, turns: [turn] });
  }
  return out;
}

/** The turns of a request by their names. The first one also has what was recorded before all turns. */
export const idsOf = ({ n, turns }: Request): ReadonlySet<string> =>
  new Set([...(n === 1 ? [NO_TURN] : []), ...turns.map(({ id }) => id)]);

/** The agent only marks its own list. The list stands among the facts. A plan that it shows is a step. */
const marksList = ({ input, toolName }: Activity) =>
  input.kind === 'plan' && !toolName.endsWith('PlanMode');

/**
 * The steps among some calls, those of other agents too. The call that started another agent is no
 * step beside it: that agent stands on the page itself, with its report and its steps. Nor is a
 * script beside the steps that ran in it, or a mark in the list of the agent.
 */
export function stepsOf({ activities, subagents }: RunState, ids: readonly string[]): Activity[] {
  const calls = ids.flatMap((id) => activities[id] ?? []);
  const scripts = scriptsBesideSteps(calls);
  return calls.filter((call) => {
    const { callId, result } = call;
    const isKnown = result?.kind === 'subagent' && ownEntry(subagents, result.agentId ?? '');
    return !isKnown && !scripts.has(callId) && !marksList(call);
  });
}

export function callsOf(state: RunState, { n, turns }: Request): Activity[] {
  const early = n === 1 ? earlyOf(state).map(({ callId }) => callId) : [];
  return stepsOf(state, [...early, ...turns.flatMap((turn) => turn.activityIds)]);
}

/**
 * The accounts with which the agent ended a request, in their order: the first is its answer, the
 * others it added later. The state keeps one for each turn, the last.
 */
export const saidAtEnd = ({ turns }: Request, { ends }: Told): Said[] =>
  turns.length
    ? turns
        .flatMap(({ id, lastMessage, endedAt, outcome }) => {
          const told = ends?.get(id);
          if (told) return told.map(({ by, begun, ...said }) => said);
          const text = lastMessage?.trim();
          const isOver = endedAt && (outcome ?? 'completed') === 'completed';
          return text && isOver ? [{ at: endedAt, ...wordsOf(text) }] : [];
        })
        .sort((a, b) => byTime(a.at, b.at))
    : (ends?.get(NO_TURN) ?? []);

/**
 * Whether the agent said something on the way that stands neither among its accounts nor as its last
 * words at the top. The first message of a turn tells it, because the account comes last.
 */
export function saidOnTheWay(request: Request, around: Told): boolean {
  const ends = saidAtEnd(request, around);
  return [...idsOf(request)].some((turn) => {
    const [first, last] = [around.opens?.get(turn), around.spoke?.get(turn)];
    if (!first || (!ends.length && first.id === last?.id)) return false;
    const words = unnumbered(first.text);
    return !ends.some(({ at, text }) =>
      at === first.at || first.text.length >= OPENS || around.pieces?.has(first.id)
        ? unnumbered(text).includes(words)
        : unnumbered(text) === words,
    );
  });
}

/**
 * The turn that tells how a request ended. One in which nobody said or did anything, as where the
 * person only had the conversation compacted, began after that end and changes nothing of it.
 */
function lastOf(turns: readonly Turn[], { spoke }: Told): Turn | undefined {
  const last = turns.findLast(
    ({ id, prompt, added, activityIds, outcome }) =>
      prompt.trim() ||
      added?.length ||
      activityIds.length ||
      outcome !== 'completed' ||
      spoke?.has(id),
  );
  return last && !last.endInferred ? last : turns.at(-1);
}

/** How a request ended whose last work has no answer. */
function endOf(last: Turn | undefined): PageTurn['end'] {
  const over = last?.endedAt && !last.endInferred ? { at: last.endedAt } : {};
  const error = last?.error ? { error: last.error } : {};
  // Codex calls an ordinary stop so. Any other reason is not the person.
  if (last?.outcome === 'interrupted' && !last.endInferred)
    return { how: 'stopped', ...over, ...(last.error === 'interrupted' ? {} : error) };
  if (last?.outcome === 'failed') return { how: 'error', ...over, ...error };
  return { how: 'silent', ...over };
}

/**
 * When recording was paused, when nothing of this request came after that, up to the next one. Its end
 * can have been in the pause, and so can its answer.
 */
function pausedIn(state: RunState, request: Request, around: Around): string | undefined {
  const last = request.turns.at(-1);
  const next = last && state.turns[state.turns.indexOf(last) + 1]?.startedAt;
  const signs = callsOf(state, request).flatMap((call) => [call.startedAt, call.endedAt ?? '']);
  for (const { id, startedAt, added = [] } of request.turns)
    signs.push(startedAt, around.spoke?.get(id)?.at ?? '', ...added.map(({ at }) => at));
  if (!next) signs.push(state.lastEventAt ?? '');
  const paused = pausedAfter(
    signs.reduce((a, b) => (a > b ? a : b), ''),
    around,
  );
  return next && paused && paused > next ? undefined : paused;
}

/**
 * What came after the last account of a request, when the agent went on and never came to an end of
 * it: it was stopped, broke off or fell silent. Without words or a step of its own behind that
 * account nothing was left open, except by a turn that failed at once.
 */
function brokenOff(
  { activities }: RunState,
  turns: readonly Turn[],
  last: Turn | undefined,
  account: Said,
  spoke: PageTurn['spoke'],
): Pick<PageTurn, 'end' | 'spoke'> {
  const isAnswer = ({ at, ...said }: Said) =>
    likeness(said, account, isOneMoment(at, account.at)).like;
  const words = spoke && spoke.at > account.at && !isAnswer(spoke) ? spoke : undefined;
  const steps = turns.flatMap(({ activityIds }) =>
    activityIds.flatMap((id) => {
      const call = activities[id];
      const isAgents = call && !call.agentId && !call.byPerson;
      return isAgents && call.startedAt > account.at ? [call.startedAt] : [];
    }),
  );
  const latest = steps.reduce((a, b) => (a > b ? a : b), words?.at ?? '');
  const failedAtOnce = last?.outcome === 'failed' && last.startedAt > account.at;
  if (!latest && !failedAtOnce) return {};
  // An end without words closes it too, when it came after all of that.
  const isOver = last?.outcome === 'completed';
  if (isOver && (last.endedAt ?? '') >= latest) return {};
  return { end: isOver ? { how: 'silent' } : endOf(last), ...(words ? { spoke: words } : {}) };
}

/** The step of these turns that may have brought back a file that the step `wentBy` removed. */
function mayBeBack(
  { activities, unreadChanges = [] }: RunState,
  file: string,
  wentBy: string,
  own: ReadonlySet<string>,
): string | undefined {
  const since = activities[wentBy]?.seqCompleted ?? 0;
  return unreadChanges.find(
    ({ what, path, seq, callId }) =>
      what === AGAIN &&
      path === file &&
      seq >= since &&
      own.has(activities[callId]?.turnId ?? NO_TURN),
  )?.callId;
}

/** What one request changed. In files that others changed too, the lines of its own steps count. */
function changedIn(state: RunState, request: Request, work: Work): FileSum {
  const { sure, named, shared, changes, back: later } = work;
  const own = idsOf(request);
  const allOf = (file: FileState) => changes.get(pathIn(state, file.path)) ?? [];
  // The state names neither what came before all turns, nor the turn whose command moved or deleted
  // a file without a list of its changes.
  const lastOf = (file: FileState) => {
    const call = state.activities[file.lastCallId];
    return call ? [call.turnId ?? NO_TURN] : [];
  };
  const turnsOf = (file: FileState) => {
    const isEarly = !file.turnIds.length || allOf(file).some(({ turnId }) => !turnId);
    return [...(isEarly ? [NO_TURN] : []), ...file.turnIds, ...lastOf(file)];
  };
  const isMine = (file: FileState) => turnsOf(file).some((id) => own.has(id));
  const guessed = [...named, ...shared].filter(isMine).length;
  const lines = sure.filter(isMine).map((file) => {
    // A later request that puts it back changes nothing of what this one did.
    const by = later.get(file.path);
    const call = state.activities[by?.step ?? ''];
    const back = call && own.has(call.turnId ?? NO_TURN) ? by : undefined;
    const wasGone = file.gone === true || by?.gone === true;
    if (turnsOf(file).every((id) => own.has(id))) {
      const changes = timesChanged(allOf(file), file.changeCount);
      return { ...file, ...linesOf(file), gone: wasGone, back, changes };
    }
    const mine = allOf(file).filter(({ turnId }) => own.has(turnId ?? NO_TURN));
    const list = mine.map(({ change }) => change);
    const total = (of: 'linesAdded' | 'linesRemoved') =>
      list.reduce((sum, one) => sum + one[of], 0);
    const [added, removed] = [total('linesAdded'), total('linesRemoved')];
    const made = file.made === true && own.has(turnsOf(file)[0] ?? NO_TURN);
    const last = mine.at(-1);
    const wentBy = last?.change.change === 'delete' ? last.callId : undefined;
    // Of a file that a later request changed again the state still has the note.
    const step = wentBy && mayBeBack(state, file.path, wentBy, own);
    const again: PutBack | undefined = step
      ? { step, ...(made ? { lost: true } : { gone: true }) }
      : undefined;
    const isFloor = !list.length || list.some((one) => one.linesUnknown || one.linesRemovedUnknown);
    return {
      made,
      back: back ?? again,
      changes: timesChanged(mine),
      gone: wentBy ? !again?.lost : wasGone && lastOf(file).some((id) => own.has(id)),
      ...(made && !isFloor
        ? { added: Math.max(0, added - removed), removed: 0 }
        : { added, removed }),
      ...(isFloor ? { least: true as const } : {}),
    };
  });
  return sumOf(lines, guessed);
}

/** The branch that the record names last. */
export const branchOf = (state: RunState): string | undefined =>
  state.worktree?.branch ?? state.gitBranch ?? state.git.branch;

/**
 * A commit with its folder, or with its branch where that is not `page`, the one that the page names.
 */
export function commitOf(
  state: RunState,
  { sha, at, branch, folder }: RunState['git']['commits'][number],
  work: Work,
  page: string | undefined,
): PageCommit {
  const isOutside = isElsewhere(state, folder);
  return {
    ...(sha ? { sha: sha.slice(0, 7) } : {}),
    at,
    ...(isOutside || isApart(state, work.folder, folder)
      ? { where: { name: isOutside ? nameOf(folder ?? '') : '', inside: !isOutside } }
      : branch && branch !== page
        ? { branch }
        : {}),
  };
}

/** So many entries of a list stand at a request. The rest is counted. */
const MOST = 50;

/** One request with all of its words. `runs`, `work` and `branch`: those of the session. */
export function turnOf(
  state: RunState,
  request: Request,
  runs: readonly Checked[],
  work: Work,
  around: Around,
  branch: string | undefined,
): PageTurn {
  const { id, n, turns } = request;
  const [first, last] = [turns[0], lastOf(turns, around)];
  const own = idsOf(request);
  const isOwn = (turnId: string | undefined) => own.has(turnId ?? NO_TURN);
  const [answer, ...said] = saidAtEnd(request, around);
  const spoke = [...own]
    .flatMap((turn) => around.spoke?.get(turn) ?? [])
    .sort((a, b) => byTime(a.at, b.at))
    .at(-1);
  // It can have ended with an answer that stands further up already.
  const over = [answer, ...said, ...[...own].map((turn) => ({ at: around.endedAt?.get(turn) }))]
    .map((one) => one?.at ?? '')
    .reduce((a, b) => (a > b ? a : b));
  const heard = around.heard?.get(id);
  const added = most(first?.added ?? [], MOST);
  const later = most(said, MOST);
  const checks = lastRuns(runs.filter(({ is }) => isOwn(is.turnId)));
  const commits = most(
    state.git.commits.filter(({ callId }) => isOwn(state.activities[callId ?? '']?.turnId)),
    MOST,
  );
  const [at, asked] = [first?.startedAt ?? state.startedAt, first?.prompt.trim()];
  const ends: Pick<PageTurn, 'answer' | 'end' | 'spoke'> = answer
    ? { answer, ...brokenOff(state, turns, last, { ...(said.at(-1) ?? answer), at: over }, spoke) }
    : { end: endOf(last), ...(spoke ? { spoke } : {}) };
  // An end without a time is only a record that goes no further.
  const isOpen = ends.end?.how === 'silent' && !ends.end.at;
  const paused = isOpen ? pausedIn(state, request, around) : undefined;
  return {
    id,
    n,
    ...(at ? { at } : {}),
    ...(asked ? { asked: wordsOf(asked, cutAsked(around, asked, id)) } : {}),
    added: added.list.map(({ at, text }) => ({
      at,
      ...wordsOf(text, cutAsked(around, text, id)),
    })),
    ...ends,
    ...(paused ? { end: { how: 'silent', paused } } : {}),
    later: later.list,
    ...(first?.takenBack ? { takenBack: true } : {}),
    ...(heard ? { heard } : {}),
    did: {
      steps: callsOf(state, request).length,
      runs: checks.slice(0, 3).map(({ run, tries }) => shortRun(state, run, around, { tries })),
      more: Math.max(0, checks.length - 3),
      files: changedIn(state, request, work),
      commits: commits.list.map((one) => commitOf(state, one, work, branch)),
    },
    ...lessOf({ added: added.left, later: later.left, commits: commits.left }),
  };
}

/** A request with as many of its words as there is room for. An older one has the first ones only. */
export function shortened(
  turn: PageTurn,
  take: ReturnType<typeof room>,
  longest?: number,
): PageTurn {
  const { asked, answer, spoke, added, later } = turn;
  return {
    ...turn,
    ...(asked ? { asked: take(asked, longest) } : {}),
    ...(answer ? { answer: take(answer, longest) } : {}),
    ...(spoke ? { spoke: take(spoke, longest) } : {}),
    added: added.map((one) => take(one, longest)),
    later: later.map((one) => take(one, longest)),
  };
}
