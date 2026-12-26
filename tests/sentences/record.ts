import { EventBuilder } from '../../packages/core/src/testing/eventBuilders.ts';
import type {
  CommandChanges,
  FileChange,
  OtherChange,
  StoredEvent,
  ToolResult,
} from '../../packages/protocol/src/index.ts';
import {
  type Change,
  changes,
  isFinished,
  type Moment,
  type Played,
  played,
} from './folderModel.ts';
import { CHECKS, CWD, FILES, output, type Part, type Session, testsOf } from './session.ts';

/*
 * What a program writes down of a session, as its adapter hands it over. The three differ in what
 * they leave out: only Claude Code can say which files a command changed, and only its lines name
 * the branch each time. Codex and OpenCode give every command its exit code. A command that a person
 * stopped, or that went on, has no end with them.
 */
const PROGRAMS = {
  'claude-code': { provider: 'claude-code', command: 'Bash', edit: 'Edit', write: 'Write' },
  codex: { provider: 'codex', command: 'exec_command', edit: 'apply_patch', write: 'apply_patch' },
  opencode: { provider: 'salidium/opencode', command: 'shell', edit: 'edit', write: 'write' },
} as const;

/** The words of the person, and of the agent when a step gives it no others. */
export const ASKED = 'Work on the shop';
export const ASKED_AGAIN = 'Go on';
export const SAID = 'Done.';
export const FAILED = 'API error';

/** A step in the plan of the agent, counted from 0. */
export const planned = (n: number) => `Step ${n + 1} of the plan`;

/** Each event has a minute of its own, so that a time in a sentence names one event. */
const BEGIN = Date.parse('2026-08-16T08:00:00.000Z');
/** Nothing here lasts longer than this day, so no sentence may name another one. */
export const DAY = '16 August';
const minute = (n: number) => new Date(BEGIN + n * 60_000).toISOString();

export interface Recorded {
  events: StoredEvent[];
  /** When each step began, and when it was over. */
  times: ReadonlyArray<{ from: string; to: string }>;
  /** What another session changed in this folder. No event says it, the daemon compares. */
  others: OtherChange[];
  /** Since when the person has paused Salidium. */
  paused?: string;
  /** When the page is read: a minute after all of this, or later when nothing more came. */
  now: number;
}

type CommandResult = Extract<ToolResult, { kind: 'command' }>;

/** The call of a step. The number in it is the place of the step in the session. */
const callOf = (step: number) => `c${step}`;
export const stepOf = (call: string | undefined) => Number(/^c(\d+)/.exec(call ?? '')?.[1] ?? -1);

const linesOf = (text = '') => text.split('\n').slice(0, -1);

function fileChange({ path, before, after }: Change): FileChange {
  const [old, now] = [linesOf(before), linesOf(after)];
  const whole = { path, linesAdded: now.length, linesRemoved: old.length, applied: true };
  if (before === undefined) return { ...whole, change: 'add' };
  if (after === undefined) return { ...whole, change: 'delete' };
  const lines = [` ${old[0]}`, `-${old[1]}`, `+${now[1]}`];
  const hunks = [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines }];
  return { path, change: 'update', linesAdded: 1, linesRemoved: 1, applied: true, hunks };
}

/** What Claude Code reads out of the words that Git prints. */
function gitOperation({ command = '', text }: Played['done']): CommandResult['gitOperation'] {
  const [, on = '', sha] = /^\[(.+) ([0-9a-f]{7})\] /m.exec(text) ?? [];
  // On no branch Git says so in two words.
  const branch = on.includes(' ') ? {} : { branch: on };
  const pushed = /^ {3}\w+\.\.\w+ {2}(\S+) -> \S+$/m.exec(text)?.[1];
  const push = pushed && !command.includes('--dry-run') ? { branch: pushed } : undefined;
  if (!sha && !push) return undefined;
  const commit = sha ? { commit: { sha, kind: 'committed', ...branch } } : {};
  return { ...commit, ...(push ? { push } : {}) };
}

/** What was changed while a check ran, alone in its command or beside other steps. */
export function meanwhile({ step, done, before, after }: Played) {
  const parts: readonly Part[] = step.do === 'together' ? step.steps : [step as Part];
  const at = parts.findIndex((part) => part.do === 'check' && !!part.during);
  const check = parts[at];
  if (check?.do !== 'check' || !check.during) return undefined;
  const [was, is] = [done.along?.[at - 1] ?? before, done.along?.[at] ?? after];
  const path = FILES[check.during];
  return {
    changed: changes(was.files, is.files).filter((one) => one.path === path),
    isTheirs: !!check.whose,
    /** Another step of the command names that file too. */
    isNamed: parts.some(
      (part) => part.do !== 'check' && 'file' in part && part.file === check.during,
    ),
  };
}

export function record(session: Session): Recorded {
  const { provider, ...tools } = PROGRAMS[session.program];
  const isClaude = session.program === 'claude-code';
  const b = new EventBuilder(`${provider}:made-up`);
  const steps = played(session);
  const events: StoredEvent[] = [];
  const others = new Map<string, OtherChange>();
  let clock = 0;
  const push = (...list: StoredEvent[]) => {
    for (const one of list) {
      clock += 1;
      const source = { ...one.source, provider };
      events.push({ ...one, ts: minute(clock), source } as StoredEvent);
    }
  };

  /** What Salidium looks up itself while the agent works. */
  const look = (trigger: 'session.started' | 'turn.ended' | 'commit', at: Moment | undefined) => {
    if (!session.watched || !at) return;
    const head = at.head.sha.padEnd(40, '0');
    const id = `git:${events.length}`;
    push(b.raw({ id, kind: 'git.snapshot', trigger, repoRoot: CWD, head, branch: at.branch }));
  };

  const edit = (call: string, change: Change) => {
    const { path } = change;
    const isNew = change.before === undefined;
    const tool = isNew ? tools.write : tools.edit;
    const isWrite = isNew && session.program !== 'codex';
    push(
      b.toolCalled(call, tool, { kind: isWrite ? 'fileWrite' : 'fileEdit', path }, `Edit ${path}`),
      b.toolCompleted(call, tool, { kind: 'fileChanges', changes: [fileChange(change)] }),
    );
  };

  /** Codex names the patch that it could not apply. The others say that the tool failed. */
  const editInVain = (call: string, path: string) => {
    const lines = { linesAdded: 1, linesRemoved: 1 };
    const changes: FileChange[] = [{ path, change: 'update', ...lines, applied: false }];
    push(
      b.toolCalled(call, tools.edit, { kind: 'fileEdit', path }, `Edit ${path}`),
      session.program === 'codex'
        ? b.toolCompleted(call, tools.edit, { kind: 'fileChanges', changes }, true)
        : b.toolFailed(call, tools.edit, 'String to replace not found in file.'),
    );
  };

  /**
   * Claude Code compares the repository before and after a command, but not when it puts changes
   * aside or goes to another commit. One file that Git takes back is in the list.
   */
  const listed = ({ step, done, before, after }: Played): CommandChanges | undefined => {
    const files = changes(before.files, after.files).filter(({ path }) =>
      path.startsWith(`${CWD}/`),
    );
    const isLeftOut =
      ('by' in step && step.by) || /git (?:stash|switch|checkout (?!-- ))/.test(done.command ?? '');
    if (!session.lists || isLeftOut || files.length === 0) return undefined;
    return { files: files.map(fileChange), complete: true };
  };

  const completed = (
    call: string,
    text: string,
    exit: CommandResult['exit'],
    more: Partial<CommandResult> = {},
  ) =>
    b.toolCompleted(
      call,
      tools.command,
      {
        kind: 'command',
        exit,
        outputExcerpt: text,
        outputChars: text.length,
        truncated: false,
        ...more,
      },
      exit.code !== undefined && exit.code !== 0,
    );

  /** How a command came to its end. */
  const ended = (call: string, one: Played): StoredEvent => {
    const { text, code } = one.done;
    if (!isClaude) return completed(call, text, { code, observation: 'explicit' });
    if (code !== 0) return b.toolFailed(call, tools.command, `Exit code ${code}\n${text}`, code);
    const [changed, git] = [listed(one), gitOperation(one.done)];
    return completed(
      call,
      text,
      // It writes no code for a good end, and says when a program answered "no" with a 1.
      { observation: 'inferred-success', answer: 0 },
      {
        ...(changed ? { changed } : {}),
        ...(git ? { gitOperation: git } : {}),
      },
    );
  };

  /** Claude Code goes on beside a command and says so. The others write nothing before its end. */
  const wentOn = (call: string): StoredEvent[] =>
    isClaude ? [completed(call, '', { observation: 'unknown' }, { background: true })] : [];

  /** What stands there of a check that did not come to its end. */
  const unfinished = (call: string, part: Part & { do: 'check' }, at: number): StoredEvent[] => {
    const printed =
      part.end === 'hung' ? output(CHECKS[part.run].kind, 'pass', testsOf(at)).text : '';
    const unknown = { observation: 'unknown' } as const;
    const failed = (
      errorExcerpt: string,
      cause: 'timeout' | 'interrupted' | 'rejected',
      more: { maybeRefused?: true } = {},
    ) =>
      b.raw({
        id: `failed:${call}`,
        kind: 'tool.failed',
        callId: call,
        toolName: tools.command,
        errorExcerpt,
        cause,
        interrupted: cause === 'interrupted',
        ...(cause === 'timeout' ? { exit: { code: 143, observation: 'explicit' } } : {}),
        ...more,
      });
    switch (part.end) {
      case 'timeout':
      case 'hung':
        if (isClaude)
          return [failed(`Exit code 143\nCommand timed out after 2m 0s\n${printed}`, 'timeout')];
        if (session.program === 'opencode')
          return [completed(call, printed, unknown, { timedOut: true })];
        return [
          completed(call, `command timed out after 120000 milliseconds\n${printed}`, {
            code: 124,
            observation: 'explicit',
          }),
        ];
      case 'stopped':
        // It writes the same sentence as for a refusal, and beside it that this was none.
        if (isClaude) return [failed('', 'interrupted')];
        if (session.program === 'opencode')
          return [completed(call, '', unknown, { interrupted: true })];
        // Codex has the same words for a command that was not permitted.
        return [failed('aborted by user after 2.1s', 'interrupted', { maybeRefused: true })];
      case 'open':
        return wentOn(call);
      default:
        return [
          failed(
            "The user doesn't want to proceed with this tool use. It was rejected.",
            'rejected',
          ),
        ];
    }
  };

  const called = (call: string, command: string) => {
    const input = { kind: 'command', command, ...(isClaude ? {} : { cwd: CWD }) } as const;
    push(b.toolCalled(call, tools.command, input, `Run: ${command}`));
  };
  /** A question for permission names no call. Its words are those of the call that waits. */
  const waits = (command: string) => {
    called('waits', command);
    push(b.permission(tools.command, `Run: ${command}`));
  };

  const start = b.raw({
    id: 'session:start',
    kind: 'session.started',
    cwd: CWD,
    reason: 'startup',
    ...(session.program === 'opencode' ? {} : { gitBranch: 'main' }),
  });
  push(start);
  look('session.started', steps[0]?.before);
  push(b.turnStarted(ASKED));
  let said = SAID;
  let branch: string | undefined = 'main';
  const endTurn = (at: Moment | undefined) => {
    push(b.turnEnded(said));
    look('turn.ended', at);
    said = SAID;
  };

  /** Another session changed these files. No event of this one says it. */
  const byOther = (changed: readonly Change[]) => {
    clock += 1;
    for (const { path } of changed) {
      const below = path.slice(CWD.length + 1);
      others.set(below, { path: below, at: minute(clock), session: 'other', tree: 'same' });
    }
  };

  const times = steps.map((one, i) => {
    const { step, done, before, after } = one;
    const call = callOf(i);
    const helper = 'by' in step && step.by ? `h${i}` : undefined;
    if (helper) push(b.subagentStarted(helper, 'general', 'Help with the shop'));
    const from = clock + 1;
    const own = events.length;
    const changed = changes(before.files, after.files);
    const beside = meanwhile(one);
    switch (step.do) {
      case 'theirs':
        byOther(changed);
        break;
      case 'plan':
        push(
          b.plan(
            Array.from({ length: step.all }, (_, n) => ({
              id: `todo:${n}`,
              text: planned(n),
              status: n < step.done ? 'completed' : 'pending',
            })),
          ),
        );
        break;
      case 'turn':
        endTurn(before);
        push(b.turnStarted(ASKED_AGAIN));
        break;
      case 'say':
        said = step.text;
        break;
      default:
        if (step.do === 'edit' && step.fails) editInVain(call, FILES[step.file]);
        else if (done.command === undefined) for (const change of changed) edit(call, change);
        else {
          called(call, done.command);
          if (beside?.isTheirs) byOther(beside.changed);
          else for (const change of beside?.changed ?? []) edit(`${call}d`, change);
          if (step.do === 'serve') push(...wentOn(call));
          else if (step.do === 'check' && !isFinished(step.end)) push(...unfinished(call, step, i));
          else push(ended(call, one));
        }
    }
    const to = clock;
    if (helper) {
      const list = events.splice(own).map((event) => ({ ...event, agentId: helper }));
      events.push(...(list as StoredEvent[]));
      push(b.subagentEnded(helper, 'Helped.'));
    }
    // The daemon compares the lists of commands with what other sessions changed in that time.
    if (beside?.isTheirs && !beside.isNamed && listed(one))
      push(
        b.raw({
          id: `shared:${call}`,
          kind: 'file.located',
          files: [],
          shared: { callId: call, paths: beside.changed.map(({ path }) => path) },
        }),
      );
    if (isClaude && after.branch !== branch) {
      branch = after.branch;
      // The lines of its record name the branch, and without one they say HEAD.
      const gitBranch = branch ?? 'HEAD';
      push(b.raw({ id: `branch:${i}`, kind: 'session.updated', gitBranch }));
    }
    if (after.head !== before.head && /git commit/.test(done.command ?? '')) look('commit', after);
    return { from: minute(from), to: minute(Math.max(from, to)) };
  });

  const last = steps.at(-1)?.after;
  switch (session.end) {
    case 'waiting':
      waits('npm publish');
      break;
    case 'asks':
    case 'left':
      waits(CHECKS.test.command);
      break;
    case 'working':
    case 'silent':
    case 'paused':
      // It says nothing while it waits for a command.
      if (events.at(-1)?.kind !== 'tool.called') push(b.message(said));
      break;
    case 'stopped':
      push(b.turnEnded(undefined, 'interrupted'));
      break;
    case 'failed':
      push(b.turnEnded(undefined, 'failed', FAILED));
      break;
    default:
      endTurn(last);
      if (session.end === 'ended') push(b.sessionEnded());
  }
  if (session.end === 'paused') clock += 1;
  const paused = session.end === 'paused' ? { paused: minute(clock) } : {};
  const later = { silent: 60, left: 4 * 24 * 60 }[session.end as string] ?? 1;
  const now = Date.parse(minute(clock + later));
  return { events, times, others: [...others.values()], ...paused, now };
}
