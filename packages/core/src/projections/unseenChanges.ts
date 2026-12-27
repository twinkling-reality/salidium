import { tellsItsChanges } from '../state/commandWrites.ts';
import type { Activity, RunState } from '../state/runState.ts';
import { unnamedWriters } from '../verification/classifyCommand.ts';

/** A call that may have changed files, and neither a record nor its words tell which. */
export interface UnseenChange {
  /** The program or the tool, as `jscodeshift` or `write_file`. */
  what: string;
  callId: string;
  /** It is no command. */
  tool?: true;
}

/** Per input, which is a new object when a better record of the call comes. */
const writersIn = new WeakMap<Activity['input'], readonly string[]>();

/** What the result of a script says of a process that it left running. */
const GOES_ON = /\bProcess running with session ID \d/;

/** What in a call may have changed files that its words do not name. */
export function writersOf(state: RunState, a: Activity): readonly string[] {
  if (a.input.kind === 'mcp') return changesFiles(a.input.tool) ? [a.input.tool] : [];
  if (a.input.kind === 'other') {
    // A script of Codex changes no file itself. Each command, patch and tool that it starts is
    // recorded on its own, but only at its end. So one counts that never came back, or that left a
    // process running.
    const cameBack = a.input.summary === 'code cell' && a.seqCompleted !== undefined;
    const isOver =
      cameBack && !(a.result?.kind === 'generic' && GOES_ON.test(a.result.excerpt ?? ''));
    return changesFiles(a.toolName) && !isOver ? [a.toolName] : [];
  }
  if (a.input.kind !== 'command') return [];
  let writers = writersIn.get(a.input);
  if (writers === undefined) {
    writers = a.reading
      ? (a.reading.writers ?? [])
      : unnamedWriters(a.input.command, a.input.cwd || state.cwd || undefined, a.writes);
    writersIn.set(a.input, writers);
  }
  return writers;
}

/** Whether a tool that is no command changes files, by its name: `write_file`, `replaceSymbolBody`. */
function changesFiles(tool: string): boolean {
  const words = tool.replace(/(?<=[a-z\d])(?=[A-Z])/g, '_').toLowerCase();
  return (
    /(?:^|[^a-z])(?:write|edit|create|replace|insert|delete|remove|rename|move|patch|apply|refactor|format|append|update|exec|execute|run|shell|terminal)(?![a-z])/.test(
      words,
    ) &&
    // A service keeps these, and they are no files of the project.
    !/(?:^|[^a-z])(?:issues?|pull|pr|comments?|messages?|pages?|events?|tickets?|branch|repository|releases?|labels?|reviews?|threads?|emails?|drafts?|records?|rows?|tables?|query|sql|database|cards?|tests?|todos?|tasks?|plans?)(?![a-z])/.test(
      words,
    )
  );
}

/** Whether the agent's own tool lists every file that a call changed. It never does of another tool. */
export function listsAllIn(state: RunState): (a: Activity | undefined) => boolean {
  const calls = Object.values(state.activities);
  const first = calls.findIndex((a) => a.result?.kind === 'command' && a.result.changed);
  if (first < 0) return () => false;
  // With the first list of a turn it is known that the tool gives one, as in `takeBackGuesses`.
  const listing = new Set(calls.slice(first));
  const turn = calls[first]?.turnId;
  return (a) =>
    a?.input.kind === 'command' && tellsItsChanges(state, a, listing.has(a) || a.turnId === turn);
}

/** The calls that may have changed files of which nothing tells, in the order they were made. */
export function unseenChanges(state: RunState): UnseenChange[] {
  const listsAll = listsAllIn(state);
  const unseen: UnseenChange[] = [];
  for (const a of Object.values(state.activities)) {
    // A call that was refused never ran.
    if (a.failureCause === 'rejected' || a.failureCause === 'denied') continue;
    const writers = writersOf(state, a);
    if (writers.length === 0) continue;
    if (listsAll(a)) continue;
    const tool = a.input.kind === 'command' ? {} : { tool: true as const };
    unseen.push(...writers.map((what) => ({ what, callId: a.callId, ...tool })));
  }
  return unseen;
}

/**
 * What else says that more files changed than the session knows: a subagent that left no record, and
 * Git, which counts them in a commit or in the folder.
 */
export function signsOfMore(state: RunState): string[] {
  const out: string[] = [];
  const silent = Object.values(state.subagents).filter(
    ({ id, toolCalls, endedAt }) =>
      toolCalls === 0 &&
      !Object.hasOwn(state.usage.lastByLane, id) &&
      (endedAt !== undefined || state.status !== 'working'),
  ).length;
  if (silent > 0)
    out.push(`Nothing was recorded of ${silent === 1 ? 'a subagent' : `${silent} subagents`}.`);
  const known = Object.keys(state.files).length;
  const dirty = state.git.newlyDirty ?? 0;
  if (dirty > known) out.push(`Git shows ${dirty} changed files.`);
  const held = Math.max(0, ...state.git.commits.map((commit) => filesOf(state, commit.callId)));
  if (held > known) out.push(`A commit holds ${held} files.`);
  return out;
}

/** How many files a commit says it holds. */
function filesOf(state: RunState, callId: string | undefined): number {
  const result = callId === undefined ? undefined : state.activities[callId]?.result;
  const printed = result?.kind === 'command' ? result.outputExcerpt : '';
  return Number(/(?:^|\s)(\d+) files? changed(?=,|\s|$)/.exec(printed)?.[1] ?? 0);
}
