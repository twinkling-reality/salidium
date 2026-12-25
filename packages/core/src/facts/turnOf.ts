import type { FileSum, Heard, PageTurn, Said } from '@salidium/protocol';
import { ownEntry } from '../state/keyedRecord.ts';
import type { Activity, FileState, RunState, Turn } from '../state/runState.ts';
import { lessOf, most, type room } from './size.ts';
import {
  type Around as AroundRuns,
  byTime,
  type Checked,
  lastRuns,
  linesOf,
  pathIn,
  scriptsWithSteps,
  shortRun,
  sumOf,
  type Work,
} from './today.ts';
import { isSameAccount, type Told, wordsOf } from './told.ts';

/** What the page of a session needs beside its state. The daemon hands it in. */
export interface Around extends AroundRuns {
  /** What other agents answered, by request. */
  heard?: ReadonlyMap<string, Heard>;
}

/**
 * A request of the person. A turn without their words is none: the program of the agent told it
 * something, as a rule that a command in the background has ended. It belongs to the request before.
 * A record whose beginning is missing has steps and no request, and still gets a page.
 */
export interface Request {
  id: string;
  n: number;
  turns: Turn[];
}

export function requestsOf({ turns }: Pick<RunState, 'turns'>): Request[] {
  const out: Request[] = [];
  for (const turn of turns) {
    const last = out.at(-1);
    if (last && !turn.prompt.trim() && !turn.added?.length) last.turns.push(turn);
    else out.push({ id: turn.id, n: out.length + 1, turns: [turn] });
  }
  return out.length ? out : [{ id: 'start', n: 1, turns: [] }];
}

/**
 * The steps among some calls, those of other agents too. The call that started another agent is no
 * step beside it: that agent stands on the page itself, with its report and its steps. Nor is a
 * script beside the steps that ran in it.
 */
export function stepsOf({ activities, subagents }: RunState, ids: readonly string[]): Activity[] {
  const calls = ids.flatMap((id) => activities[id] ?? []);
  const scripts = scriptsWithSteps(calls);
  return calls.filter(({ callId, result }) => {
    const isKnown = result?.kind === 'subagent' && ownEntry(subagents, result.agentId ?? '');
    return !isKnown && !scripts.has(callId);
  });
}

export const callsOf = (state: RunState, { turns }: Request): Activity[] =>
  stepsOf(state, turns.length ? turns.flatMap((turn) => turn.activityIds) : state.activityOrder);

/**
 * The accounts with which the agent ended a request, in their order: the first is its answer, the
 * others it added later. The state keeps one for each turn, the last.
 */
export const saidAtEnd = ({ turns }: Request, { ends }: Told): Said[] =>
  turns.flatMap(({ id, lastMessage, endedAt, outcome }) => {
    const told = ends?.get(id);
    if (told) return told;
    const text = lastMessage?.trim();
    const isOver = endedAt && (outcome ?? 'completed') === 'completed';
    return text && isOver ? [{ at: endedAt, ...wordsOf(text) }] : [];
  });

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
 * What came after the last account of a request, when the agent went on and never came to an end of
 * it: it was stopped, broke off or fell silent. Without words or a step of its own behind that
 * account nothing was left open, except by a turn that failed at once.
 */
function brokenOff(
  { activities }: RunState,
  turns: readonly Turn[],
  account: Said,
  spoke: PageTurn['spoke'],
): Pick<PageTurn, 'end' | 'spoke'> {
  const last = turns.at(-1);
  const words =
    spoke && spoke.at > account.at && !isSameAccount(spoke, account) ? spoke : undefined;
  const steps = turns.flatMap(({ activityIds }) =>
    activityIds.flatMap((id) => {
      const call = activities[id];
      return call && !call.agentId && call.startedAt > account.at ? [call.startedAt] : [];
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

/** What one request changed. In files that others changed too, the lines of its own steps count. */
function changedIn(state: RunState, request: Request, { sure, perhaps, changes }: Work): FileSum {
  const own = new Set(request.turns.map((turn) => turn.id));
  const isMine = (file: FileState) => !own.size || file.turnIds.some((id) => own.has(id));
  const guessed = perhaps.filter(isMine).length;
  if (!own.size)
    return sumOf(
      sure.map((file) => ({ ...file, ...linesOf(file) })),
      guessed,
    );
  const lines = sure.filter(isMine).map((file) => {
    if (file.turnIds.every((id) => own.has(id))) return { ...file, ...linesOf(file) };
    const all = changes.get(pathIn(state, file.path)) ?? [];
    const list = all.flatMap(({ turnId, change }) => (own.has(turnId ?? '') ? [change] : []));
    const total = (of: 'linesAdded' | 'linesRemoved') =>
      list.reduce((sum, one) => sum + one[of], 0);
    const [added, removed] = [total('linesAdded'), total('linesRemoved')];
    const made = file.made === true && own.has(file.turnIds[0] ?? '');
    const isFloor = !list.length || list.some((one) => one.linesUnknown || one.linesRemovedUnknown);
    return {
      made,
      gone: list.at(-1)?.change === 'delete',
      ...(made && !isFloor
        ? { added: Math.max(0, added - removed), removed: 0 }
        : { added, removed }),
      ...(isFloor ? { least: true as const } : {}),
    };
  });
  return sumOf(lines, guessed);
}

/** So many entries of a list stand at a request. The rest is counted. */
const MOST = 50;

/** One request with all of its words. `runs` and `work`: those of the session. */
export function turnOf(
  state: RunState,
  request: Request,
  runs: readonly Checked[],
  work: Work,
  around: Around,
): PageTurn {
  const { id, n, turns } = request;
  const [first, last] = [turns[0], turns.at(-1)];
  const own = new Set(turns.map((turn) => turn.id));
  const [answer, ...said] = saidAtEnd(request, around);
  const spoke = turns
    .flatMap((turn) => around.spoke?.get(turn.id) ?? [])
    .sort((a, b) => byTime(a.at, b.at))
    .at(-1);
  const heard = around.heard?.get(id);
  const added = most(first?.added ?? [], MOST);
  const later = most(said, MOST);
  const checks = lastRuns(turns.length ? runs.filter(({ is }) => own.has(is.turnId ?? '')) : runs);
  const commits = most(
    state.git.commits.filter(
      ({ callId }) => !turns.length || own.has(state.activities[callId ?? '']?.turnId ?? ''),
    ),
    MOST,
  );
  const [at, asked] = [first?.startedAt ?? state.startedAt, first?.prompt.trim()];
  return {
    id,
    n,
    ...(at ? { at } : {}),
    ...(asked ? { asked: wordsOf(asked, around.requests?.get(asked)) } : {}),
    added: added.list.map(({ at, text }) => ({
      at,
      ...wordsOf(text, around.requests?.get(text)),
    })),
    ...(answer
      ? { answer, ...brokenOff(state, turns, said.at(-1) ?? answer, spoke) }
      : { end: endOf(last), ...(spoke ? { spoke } : {}) }),
    later: later.list,
    ...(heard ? { heard } : {}),
    did: {
      steps: callsOf(state, request).length,
      runs: checks.slice(0, 3).map(({ run, tries }) => shortRun(state, run, around, { tries })),
      more: Math.max(0, checks.length - 3),
      files: changedIn(state, request, work),
      commits: commits.list.map(({ sha, at }) => ({
        ...(sha ? { sha: sha.slice(0, 7) } : {}),
        at,
      })),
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
