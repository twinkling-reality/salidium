import type { StoredEventOf } from '@salidium/protocol';
import { clip } from './changeLog.ts';
import { joinedWords } from './hiddenWords.ts';
import { ownEntry } from './keyedRecord.ts';
import type { Activity, RunState, WaitingState } from './runState.ts';

/**
 * Who waits for the person. Several agents can wait at once, so each keeps its own request, and
 * `state.waiting` is the newest of them. A request ends only through its own agent: its call
 * finishes, the agent moves on, or its turn ends.
 */

export function startWaiting(state: RunState, wait: WaitingState): void {
  state.waits = [
    ...(state.waits ?? []).filter(
      (w) =>
        w.agentId !== wait.agentId ||
        (w.callId !== undefined && w.callId !== wait.callId) ||
        (w.among !== undefined && w.summary !== wait.summary),
    ),
    wait,
  ];
  showNewest(state);
}

export function stopWaiting(state: RunState, isOver: (wait: WaitingState) => boolean): void {
  if (!state.waits || state.waits.length === 0) return;
  state.waits = state.waits.filter((wait) => !isOver(wait));
  showNewest(state);
}

function showNewest(state: RunState): void {
  let newest: WaitingState | undefined;
  for (const wait of state.waits ?? []) if (!newest || wait.since >= newest.since) newest = wait;
  state.waiting = newest;
}

/** The agent made or finished a call: what it waited for before that is over. */
export function agentMovedOn(
  state: RunState,
  agentId: string | undefined,
  callId: string,
  ts: string,
): void {
  const call = ownEntry(state.activities, callId);
  if (call?.byPerson) return;
  stopWaiting(state, (wait) => {
    if (wait.agentId !== agentId) return false;
    if (wait.callId !== undefined) return wait.callId === callId;
    if (wait.kind === 'permission' && call && isAskedBy(call, wait.summary)) {
      // The request was read just before its own call.
      wait.callId = callId;
      wait.among = undefined;
      return false;
    }
    if (wait.among) {
      // Calls run beside each other, so another one, and the end of one of these, answers nothing.
      wait.among = wait.among.filter((id) => id !== callId);
      return wait.among.length === 0;
    }
    return wait.kind !== 'question' && ts >= wait.since;
  });
}

/** The request comes by a hook, and the call that it names can hide what stands open in it. */
function isCalled({ title }: Activity, words: string): boolean {
  const asked = clip(words, 200);
  const [a, b] = [title, asked].map((one) => one.replace(/…$/, '')) as [string, string];
  return title === asked || joinedWords(a, b, a !== title || b !== asked) !== undefined;
}

const isAskedBy = (a: Activity, words: string) => a.endedAt === undefined && isCalled(a, words);

/** A request of which the call is known tells no more than the call. */
export function hideInWait(state: RunState, { callId, title }: Activity): void {
  for (const wait of state.waits ?? []) {
    if (wait.callId !== callId) continue;
    const words = joinedWords(title.replace(/…$/, ''), wait.summary, title.endsWith('…'));
    if (words) wait.summary = words.text;
  }
}

/** A hook of Codex calls each command tool Bash, and its record has the name of the tool. */
const COMMAND_TOOL = /^(?:Bash|shell|shell_command|exec_command)$/;

const isAskedTool = (a: Activity, toolName: string) =>
  a.toolName === toolName || (a.input.kind === 'command' && COMMAND_TOOL.test(toolName));

/** The calls of one step follow each other faster. A new step needs an answer of the model first. */
const TOGETHER_MS = 3000;

/**
 * A permission request names a tool and not its call, so the call is looked up by its title among
 * those that run. A request that is read after its call or its turn ended was answered long ago.
 */
export function onPermissionRequested(
  state: RunState,
  e: StoredEventOf<'permission.requested'>,
): void {
  const all = [...state.activityOrder]
    .reverse()
    .flatMap((id) => ownEntry(state.activities, id) ?? [])
    .filter((a) => isAskedTool(a, e.toolName));
  const calls = all.filter((a) => a.startedAt <= e.ts);
  const asked = calls.filter((a) => a.agentId === e.agentId);
  const running = asked.filter((a) => a.endedAt === undefined);
  const held = new Set(state.waits?.map(({ callId }) => callId));
  // Of calls with the same words the one with the same input asks. Of several that began together
  // the oldest asks first, and one that asks already does not again. One that began longer ago was
  // left running, and is not asked for now.
  const isOther = (a: Activity) =>
    a.inputMark !== undefined && e.inputMark !== undefined && a.inputMark !== e.inputMark;
  const together = (some: Activity[]) => {
    const began = some.map((a) => Date.parse(a.startedAt));
    const left = began.findIndex((at, i) => i > 0 && (began[i - 1] ?? 0) - at > TOGETHER_MS);
    return left < 0 ? some : some.slice(0, left);
  };
  const next = (some: Activity[]) => {
    const words = some.filter((a) => isAskedBy(a, e.summary) && !isOther(a));
    const exact = words.filter((a) => a.inputMark === e.inputMark);
    const same = exact.length > 0 ? exact : words;
    return together(same.filter((a) => !held.has(a.callId))).at(-1) ?? same[0];
  };
  // The request of a subagent does not always say whose it is. Its words do.
  const call = next(running) ?? (e.agentId ? undefined : next(calls));
  // The record of a command that a script of Codex started begins only after the answer.
  const isOver = (a: Activity) =>
    a.agentId === e.agentId && isCalled(a, e.summary) && (a.endedAt ?? '') >= e.ts;
  if (!call && all.some(isOver)) return;
  // A hook of the person can change the input between the call and its request.
  const like = running.filter((a) => isAskedBy(a, e.summary));
  const among = like.length > 0 ? like : running;
  const agentId = call?.agentId ?? e.agentId;
  if (turnIsOver(state, agentId, e.ts)) return;
  startWaiting(state, {
    kind: 'permission',
    since: e.ts,
    summary: e.summary,
    seq: e.seq,
    epistemic: 'observed',
    ...(agentId ? { agentId } : {}),
    ...(call ? { callId: call.callId } : {}),
    ...(!call && among.length > 0 ? { among: together(among).map((a) => a.callId) } : {}),
  });
  if (call) hideInWait(state, call);
}

/**
 * `idle_prompt` says that nobody typed for a while. After a finished turn that is no news, and it
 * must not replace the result. Without an end it is the only sign that the agent stopped.
 */
export function onNotification(state: RunState, e: StoredEventOf<'notification'>): void {
  if (e.notificationType !== 'idle_prompt' && e.notificationType !== 'agent_needs_input') return;
  const last = state.turns.at(-1);
  if (e.notificationType === 'idle_prompt' && (last?.endedAt || state.waiting)) return;
  if (last?.endedAt && last.endedAt >= e.ts) return;
  startWaiting(state, {
    kind: 'input',
    since: e.ts,
    summary: e.message,
    seq: e.seq,
    epistemic: 'observed',
    ...(e.agentId ? { agentId: e.agentId } : {}),
  });
}

function turnIsOver(state: RunState, agentId: string | undefined, ts: string): boolean {
  if (state.endedAt && state.endedAt >= ts) return true;
  if (agentId) {
    const lane = ownEntry(state.subagents, agentId);
    return lane?.endedAt !== undefined && lane.endedAt >= ts;
  }
  const last = state.turns.at(-1);
  return last?.endedAt !== undefined && !last.endInferred && last.endedAt >= ts;
}
