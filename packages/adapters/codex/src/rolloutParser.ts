import { createHash } from 'node:crypto';
import type { RecordParser, RecordParserContext } from '@salidium/adapter-kit';
import {
  asObject,
  asString,
  countLines,
  excerpt,
  hunksFromUnifiedDiff,
  normalizeProviderTimestamp,
  ofSensitiveFile,
  ofSensitivePatch,
  parseMarkdownPlan,
  safeJson,
} from '@salidium/adapter-kit';
import {
  createRedactor,
  inFolder,
  isSensitivePath,
  nativePath,
  patchesSensitiveFile,
  redactEvent,
  SUPPRESSED,
  touchesSensitiveText,
  wholePath,
  withoutSensitiveWrites,
} from '@salidium/core';
import {
  type CanonicalEvent,
  type CanonicalEventOf,
  type EventSource,
  type ExitStatus,
  type FileChange,
  makeEventId,
  type ToolInput,
} from '@salidium/protocol';
import {
  cdTo,
  commandsOfCell,
  type MadeCommand,
  madeCommands,
  tellingFolderIn,
  touchSensitive,
} from './madeCommands.ts';
import {
  answersTo,
  cellTitle,
  codeCellPoll,
  codeCellTexts,
  codexPlanItemsFromRaw,
  extractCodeCellCommands,
  extractCodeCellPlanUpdates,
  goesOnIn,
  imageView,
  leftRunning,
  mayPrintOfTyped,
  onlyAsks,
  type ParsedExecOutput,
  parseExecOutput,
  parseShellFunctionArgs,
  patchPaths,
  polledHandles,
  questionToPerson,
  type RunningHandle,
  runningHandleFromArgs,
  runningHandleKey,
  serverTool,
  type ToolCall,
  typedTexts,
  unknownTool,
  webSearch,
} from './toolMapping.ts';

interface RememberedCall {
  toolName: string;
  input: ToolInput;
  turnId?: string;
  /** For `wait` / `write_stdin`: the cell/session this call polls. */
  polls?: RunningHandle;
  /** The harmless files of a patch that also names a sensitive one. */
  besideSensitive?: string[];
  /** What a question to the person was called with. Its answers name the questions by their ids. */
  asked?: Record<string, unknown>;
  /** A code-mode cell in an item-based rollout: a step whose processes are reported as items. */
  codeCell?: boolean;
  /** The script of such a cell only asks for output or sets the plan, so the cell is no step. */
  asks?: boolean;
  /** How many commands a cell starts, by the calls that its script writes out. */
  starts?: number;
  /** The script of a cell works on a sensitive file, or prints what one on such a file printed. */
  sensitive?: boolean;
  /** It fetches that from an earlier step, so that its own commands say nothing of the file. */
  fetches?: boolean;
  /** Where a cell starts a process, if a name can say there that it is one of a sensitive file. */
  folder?: string;
  /** What its script sets the plan to. It counts once the script has run to its end. */
  plans?: CellPlans;
}

/** What is known of a script from its text. */
type Judged = Pick<RememberedCall, 'starts' | 'sensitive' | 'fetches' | 'folder' | 'plans'>;

type CellPlans = { callId: string; updates: ReturnType<typeof extractCodeCellPlanUpdates> };

/** A command whose tool call yielded while the process was still running. */
interface PendingCommand {
  callId: string;
  toolName: string;
  /**
   * Output already collected, in order. A poll returns the next chunk rather than the whole log,
   * so a command that took several polls has its output spread across several records; keeping
   * only the last would lose earlier chunks.
   */
  chunks: string[];
  /** See `RememberedCall`. */
  fetches?: boolean;
}

/** A code cell whose result has not arrived. */
interface OpenCell {
  /** When it was called. */
  at: string;
  script: string;
  /** The commands its script names, and the exit codes that Codex recorded for each. */
  commands: string[];
  exits: Map<string, number[]>;
  /**
   * Commands that ended since then in this script, or that no open script writes out: it may have put
   * one together. `perhaps`: that more than one writes out, so that nobody knows whose they were.
   */
  others: string[];
  perhaps: string[];
}

/** A call that the person stopped. Codex lets its process go on, and tells its end in an item. */
interface StoppedCall {
  callId: string;
  /** Of a script: the command it had begun, whose process has an id of its own, and when it ran. */
  inScript?: { command: string; from: string; until: string };
}

/** The commands that ended in a script, as far as somebody can tell. */
const endedIn = ({ exits, others }: OpenCell): string[] =>
  [...exits].flatMap(([command, codes]) => codes.map(() => command)).concat(others);

/** Whether a script writes a command out more often than it ended there. */
function awaits(cell: OpenCell, command: string): boolean {
  const times = (commands: string[]) => commands.filter((one) => one === command).length;
  return times(cell.commands) > times(endedIn(cell));
}

/**
 * The first command of a script that has no end yet. It was called for sure, and any later one only
 * perhaps. Nothing where a patch or a command that nobody can tell stands before it, or where it
 * perhaps ended: then it can be the one behind it that was stopped.
 */
function firstOpen(cell: OpenCell): MadeCommand | undefined {
  const ended = endedIn(cell);
  const open = madeCommands(cell.script).find((made) => {
    const at = made ? ended.indexOf(made.command) : -1;
    if (at >= 0) ended.splice(at, 1);
    return at < 0;
  });
  return open && cell.perhaps.includes(open.command) ? undefined : open;
}

/** Envelope builder for one record: id in, everything but `kind` out. */
type BaseFn = (id: string) => Omit<CanonicalEvent, 'kind'> & { turnId?: string };

/** When an item began, and how long it took. */
interface Times {
  started?: string;
  durationMs?: number;
}

/** A path out of a record, where it can stand as an address. */
function asPath(value: unknown): string | undefined {
  const path = asString(value);
  return path && nativePath(path);
}

/** So much of what was typed into a process is read again with each text behind it. */
const MAX_TYPED = 10_000;

/** The number of a line, or for a second file of the same thread also which file it is. */
type LineName = number | string;

/** The two forms in which a rollout tells what was said. See `isToldAlready` for the numbers. */
const EVENT = 1;
const ITEM = -1;
type Form = typeof EVENT | typeof ITEM;

/** What stands for a request without words. Without it the answer would pass for one to the request before. */
function attachedAlone(hasPicture: boolean, hasSound: boolean): string | undefined {
  if (hasPicture) return '[image]';
  return hasSound ? '[audio]' : undefined;
}

function requestInEvent(p: Record<string, unknown>): string | undefined {
  const message = asString(p.message);
  if (message?.trim()) return message;
  const has = (key: string) => Array.isArray(p[key]) && p[key].length > 0;
  return attachedAlone(has('images') || has('local_images'), has('audio') || has('local_audio'));
}

/** Codex itself joins the texts of a request like this, for its hooks and in the older event. */
function requestInItem({ content }: Record<string, unknown>): string | undefined {
  const message = outputText(content);
  if (message.trim()) return message;
  const parts: unknown[] = Array.isArray(content) ? content : [];
  const of = (...types: string[]) =>
    parts.map(asObject).filter((part) => types.includes(asString(part?.type) ?? ''));
  // An app or a skill that the person chose from a list, and wrote nothing beside it.
  const chosen = of('mention', 'skill').flatMap((part) => asString(part?.name) ?? []);
  return (
    attachedAlone(of('image', 'local_image').length > 0, of('audio', 'local_audio').length > 0) ??
    (chosen.length > 0 ? `[${chosen.join(', ')}]` : undefined)
  );
}

/**
 * Whether a session is one of a helper whose requests are the tasks that the agent gave it, or
 * Codex itself, as for a review. A helper with a path gets its tasks as messages between agents, so
 * there a request is one that the person typed.
 */
function isGivenTasks(source: unknown): boolean {
  const helper = asObject(source)?.subagent;
  if (!helper) return false;
  return !asString(asObject(asObject(helper)?.thread_spawn)?.agent_path);
}

/**
 * Parses Codex rollout JSONL (`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`).
 * Every line is `{timestamp, type, payload}`, in the newer of the two forms below with an
 * `ordinal`. The format is Codex-internal (types live in codex-rs/protocol); unknown records are
 * ignored.
 *
 * Codex keeps the history of a session in one of two forms. The older one (`history_mode:
 * "legacy"`) has an event of its own for each request, message and patch. The newer one
 * (`"paginated"`, what `codex exec` and the terminal program begin since 0.151) has a finished item
 * for each (`item_completed`). A session goes on in the form in which it began, and builds since
 * 0.144 write some items beside the older events. So each line is read for what it says, and both
 * forms give the same events (see `itemCompleted`).
 *
 * Since 0.149 a finished item gives the exit code of each process. Before that, codes are frequently
 * unavailable (`exec_command_end` is not persisted; code-mode `exec` prints script status, not shell
 * exit). The parser records exactly what it can observe and marks the rest unknown.
 *
 * Long-running commands: when an `exec` cell or `exec_command` yields with "running with cell ID
 * N" / "session ID N", the real result arrives in a later `wait` / `write_stdin` output. The
 * parser maps that handle back to the original call and emits a second `tool.completed` with the
 * id `tool:<callId>:result:final`, so the store keeps both and the reducer can upgrade the
 * provisional (still-running) result. A cell whose processes are items is only their script. It
 * has one result, at its end (see `scriptPrinted`).
 */
export class CodexRolloutParser implements RecordParser {
  private readonly ctx: RecordParserContext;
  private readonly calls = new Map<string, RememberedCall>();
  /** Still-running commands by handle key (`cell:N` / `session:N`). */
  private readonly pending = new Map<string, PendingCommand>();
  /** Fallback target for a `wait` / `write_stdin` whose arguments name no handle. */
  private lastRunning: PendingCommand | undefined;
  /** Turns for which a `turn.started` with the canonical id has been emitted. */
  private readonly startedTurns = new Set<string>();
  private currentTurnId: string | undefined;
  /** The turn that the agent is at work on, until the record tells its end. */
  private openTurnId: string | undefined;
  /** The folder in which the turn works. */
  private folder = '';
  private modelSeen: string | undefined;
  private lastReasoning: string | undefined;
  /** By words of this turn: how much more often the events told them than the items. */
  private readonly ahead = new Map<string, number>();
  /** Whether a review goes on. Its work stands here as items of another thread. */
  private isReviewing = false;
  /** Whether the requests in this rollout are the tasks that an agent gave its helper. */
  private isGivenTasks = false;
  /** The state in which the calls of the main agent last saw a helper of the older kind. */
  private readonly helperStates = new Map<string, string>();
  /** Helpers of the older kind of which an end was told. A later end has an id of its own. */
  private readonly endedHelpers = new Set<string>();
  /** The turn in which a review ended. */
  private reviewedIn: string | undefined;
  /** What a turn came to that ends without a last message: the result of a review, or a plan. */
  private outcome: { turnId: string | undefined; text: string } | undefined;
  /** The last turn in which the person ran something themselves, typed after `!`. */
  private typedIn: string | undefined;
  /** Whether such a command has an item. It stands before the message that the agent gets. */
  private typedHaveItems = false;
  private lastProposedPlanSignature: string | undefined;
  /** Processes left running that may print a sensitive file, by handle key, and those that do not. */
  private readonly sensitive = new Set<string>();
  private readonly harmless = new Set<string>();
  /** Code cells that may have left one of the first kind running without naming it. */
  private readonly unnamed = new Set<string>();
  /** What was typed into each process, behind the folder that it was started in. */
  private readonly typed = new Map<string, string>();
  /** Processes into which a command on a sensitive file was typed. What they are does not tell it. */
  private readonly typedInto = new Set<string>();
  /** Scripts that still run and type one into a process which they do not name. */
  private readonly typing = new Set<string>();
  /** Whether one ended without a name for it. Such a process can print the rest much later. */
  private typedUnnamed = false;
  /** Whether a script that may read such a file has kept something for later ones with `store`. */
  private stored = false;
  /** Plans of code cells that still run, by handle key. */
  private readonly cellPlans = new Map<string, CellPlans>();
  /** Scripts that let go and still run, by handle key, with what they printed so far. */
  private readonly scripts = new Map<string, { callId: string; printed: string }>();
  /**
   * `/root/implementer` → the thread id that lane was started with.
   *
   * Codex names a subagent two different ways: `sub_agent_activity` identifies it by
   * `agent_thread_id` and carries the path only as a label, while an inter-agent message
   * identifies the sender by path and never mentions the thread. Keyed on the wrong one, a
   * subagent's own report opens a second, empty lane beside the one it belongs to, and the lane
   * that did the work stays "running" forever with no result against it.
   */
  private readonly agentThreadByPath = new Map<string, string>();
  /** The short ids that are given already. */
  private readonly shortIds = new Set<string>();
  private readonly openCells = new Map<string, OpenCell>();
  /** Commands of old code cells whose output can hold what stands in a sensitive file. */
  private readonly withheldCells = new Map<string, string>();
  /** Those of which no end is told yet. */
  private stoppedCalls: StoppedCall[] = [];
  /** Exit codes Codex recorded for function-tool commands, by call id. */
  private readonly callExits = new Map<string, number[]>();
  /**
   * Whether this rollout records every process as a `CommandExecution` item (see `nestedCommand`).
   * If not, the script of a code cell is the only record of its commands. The header gives the
   * first guess, and the first line that shows it settles it (see `itemCompleted`).
   */
  private itemBased = false;

  /**
   * What Codex adds to the name of the file in which a thread goes on after a turn was taken back.
   * That file counts its lines from one again.
   */
  private readonly part: string | undefined;

  constructor(ctx: RecordParserContext) {
    this.ctx = ctx;
    this.part = /_([0-9a-f-]{36})\.jsonl$/.exec(ctx.path)?.[1];
  }

  parseRecord(line: string, lineNo: number): CanonicalEvent[] {
    // From where the session stands a name can say that it is one of a sensitive file.
    return inFolder(this.folder, () => this.eventsOf(line, lineNo));
  }

  private eventsOf(line: string, lineNo: number): CanonicalEvent[] {
    const trimmed = line.trim();
    if (!trimmed) return [];
    const record = asObject(safeJson(trimmed));
    if (!record) return [this.warning(lineNo, 'record is not a JSON object', trimmed)];
    const type = asString(record.type);
    const ts = normalizeProviderTimestamp(record.timestamp);
    if (!ts)
      if (
        type !== 'session_meta' &&
        type !== 'turn_context' &&
        type !== 'event_msg' &&
        type !== 'response_item' &&
        type !== 'compacted'
      )
        // Unknown bookkeeping records may legitimately omit an instant. Ignore those records rather
        // than turning a supported forward-compatible shape into a durable malformed warning.
        return [];
      else
        return [
          this.warning(
            lineNo,
            typeof record.timestamp === 'string'
              ? 'record has an invalid RFC 3339 timestamp'
              : 'record has no timestamp',
            trimmed,
          ),
        ];
    const payload = asObject(record.payload) ?? {};
    const source: EventSource = {
      provider: 'codex',
      channel: 'rollout',
      ref: { path: this.ctx.path, line: lineNo, recordHash: recordHash(trimmed) },
    };
    const base = (id: string) => ({
      id,
      sessionId: this.ctx.sessionId,
      ts,
      tsSource: 'provider' as const,
      turnId: this.currentTurnId,
      source,
      folder: this.folder,
    });
    const sid = this.ctx.sessionId;
    const name = this.nameOf(lineNo);

    switch (type) {
      case 'session_meta': {
        const git = asObject(payload.git);
        this.folder = asString(payload.cwd) ?? this.folder;
        // An older session stays in the older form, also when a new version copies it or goes on.
        this.itemBased =
          payload.history_mode !== 'legacy' && writesCommandItems(payload.cli_version);
        // A helper that begins with the history of another session has the header of that one too.
        if (payload.id === this.ctx.providerSessionId)
          this.isGivenTasks = isGivenTasks(payload.source);
        return [
          {
            ...base(makeEventId(sid, 'session', 'start', 'rollout')),
            kind: 'session.started',
            cwd: asString(payload.cwd) ?? '',
            entrypoint: asString(payload.originator) ?? sourceLabel(payload.source),
            gitBranch: asString(git?.branch),
            transcriptPath: this.ctx.path,
            title: asString(asObject(payload.thread_name)?.name),
          },
        ];
      }
      case 'turn_context': {
        const turnId = asString(payload.turn_id);
        if (turnId) this.currentTurnId = turnId;
        this.folder = asString(payload.cwd) ?? this.folder;
        const model = asString(payload.model);
        const events: CanonicalEvent[] = [];
        if (model && model !== this.modelSeen) {
          this.modelSeen = model;
          events.push({
            // With the line, so that going back to an earlier model is a record of its own.
            ...base(makeEventId(sid, 'session', 'model', model, name)),
            kind: 'session.updated',
            model,
            cwd: asString(payload.cwd),
          });
        }
        return events;
      }
      case 'event_msg':
        return this.parseEventMsg(payload, base, name);
      case 'response_item':
        return this.parseResponseItem(payload, base, name);
      case 'compacted':
        return [{ ...base(makeEventId(sid, 'compact', name)), kind: 'compaction' }];
      default:
        return [];
    }
  }

  private nameOf(lineNo: number): LineName {
    return this.part ? `${this.part}:${lineNo}` : lineNo;
  }

  private warning(lineNo: number, detail: string, raw?: string): CanonicalEvent {
    return {
      id: makeEventId(this.ctx.sessionId, 'ingest', 'warning', this.nameOf(lineNo)),
      sessionId: this.ctx.sessionId,
      ts: this.ctx.observedAt,
      tsSource: 'ingest',
      source: {
        provider: 'codex',
        channel: 'rollout',
        ref: {
          path: this.ctx.path,
          line: lineNo,
          recordHash: raw ? recordHash(raw) : undefined,
        },
      },
      kind: 'ingest.warning',
      code: 'malformed-record',
      detail: `line ${lineNo}: ${detail}`,
    };
  }

  private parseEventMsg(
    p: Record<string, unknown>,
    base: BaseFn,
    lineNo: LineName,
  ): CanonicalEvent[] {
    const sid = this.ctx.sessionId;
    const t = asString(p.type);
    switch (t) {
      case 'task_started': {
        const turnId = asString(p.turn_id);
        if (turnId && turnId !== this.currentTurnId) this.lastProposedPlanSignature = undefined;
        if (turnId) this.currentTurnId = turnId;
        this.openTurnId = this.currentTurnId;
        this.ahead.clear();
        return [];
      }
      case 'user_message':
        return this.asked(requestInEvent(p), this.currentTurnId, EVENT, base, lineNo);
      case 'agent_message':
        return this.said(asString(p.message) ?? '', p.phase, EVENT, base, lineNo);
      case 'agent_reasoning':
        return this.thought(asString(p.text) ?? '', EVENT, base, lineNo);
      case 'task_complete': {
        const turnId = asString(p.turn_id) ?? this.currentTurnId;
        this.openTurnId = undefined;
        if (!turnId) return [];
        const outcome = this.outcome?.turnId === turnId ? this.outcome.text : undefined;
        const last = asString(p.last_agent_message) || outcome;
        const err = asObject(p.error);
        if (!last && !err && this.isPersonsOwn(turnId)) return [];
        return [
          {
            ...base(makeEventId(sid, 'turn', turnId, 'end')),
            turnId,
            kind: 'turn.ended',
            outcome: err ? 'failed' : 'completed',
            lastMessage: last ? excerpt(last, 6000, 2000).text : undefined,
            error: asString(err?.message),
          },
        ];
      }
      case 'turn_aborted': {
        const turnId = asString(p.turn_id) ?? this.currentTurnId;
        this.openTurnId = undefined;
        if (!turnId || this.isPersonsOwn(turnId)) return [];
        return [
          {
            ...base(makeEventId(sid, 'turn', turnId, 'end')),
            turnId,
            kind: 'turn.ended',
            outcome: 'interrupted',
            error: asString(p.reason),
          },
        ];
      }
      case 'patch_apply_end': {
        const callId = asString(p.call_id) ?? `patch-${lineNo}`;
        const told = fileChangesFrom(p.changes, p.success !== false);
        return this.patchApplied(callId, told, p.success === false, base);
      }
      case 'item_completed':
        return this.itemCompleted(p, base, lineNo);
      case 'mcp_tool_call_end': {
        const callId = asString(p.call_id) ?? `mcp-${lineNo}`;
        const inv = asObject(p.invocation);
        const server = asString(inv?.server) ?? 'mcp';
        const call = serverTool(server, asString(inv?.tool) ?? 'tool', inv?.arguments ?? {});
        const result = asObject(p.result);
        const isError = result?.Err !== undefined || asObject(result?.Ok)?.isError === true;
        return this.returned(callId, call, JSON.stringify(result ?? {}), isError, base);
      }
      case 'web_search_end': {
        const callId = asString(p.call_id) ?? `web-${lineNo}`;
        return this.returned(callId, webSearch(asString(p.query) ?? ''), undefined, false, base);
      }
      case 'exec_command_end': {
        const callId = asString(p.call_id) ?? `exec-${lineNo}`;
        const code = typeof p.exit_code === 'number' ? p.exit_code : undefined;
        const stdout = asString(p.stdout) ?? asString(p.aggregated_output) ?? '';
        const stderr = asString(p.stderr) ?? '';
        const all = stdout && stderr ? `${stdout}\n${stderr}` : `${stdout}${stderr}`;
        const out = this.withoutTyped(shellCommand(p.command) ?? '', all, p.process_id);
        const ex = excerpt(out);
        // It may name a command that no record before it did, and that says what was printed.
        const command = this.calls.has(callId)
          ? ''
          : (shellCommand(p.command) ?? parseShellFunctionArgs(p));
        const called: CanonicalEvent[] = command
          ? [
              {
                ...base(makeEventId(sid, 'tool', callId, 'call')),
                kind: 'tool.called',
                callId,
                toolName: 'exec_command',
                input: { kind: 'command', command, cwd: asString(p.cwd) },
                title: `Run: ${excerpt(command.split('\n')[0] ?? '', 120, 0).text}`,
              },
            ]
          : [];
        // Its call may have come back while it still ran. This is the end then, as a poll tells it.
        const id = this.isPending(callId)
          ? makeEventId(sid, 'tool', callId, 'result', 'final')
          : makeEventId(sid, 'tool', callId, 'result');
        return [
          ...called,
          {
            ...base(id),
            kind: 'tool.completed',
            callId,
            toolName: 'exec_command',
            result: {
              kind: 'command',
              exit:
                code === undefined ? { observation: 'unknown' } : { code, observation: 'explicit' },
              outputExcerpt: ex.text,
              outputChars: out.length,
              truncated: ex.truncated,
            },
            isError: code !== undefined && code !== 0,
          },
        ];
      }
      case 'context_compacted':
        return [{ ...base(makeEventId(sid, 'compact', lineNo)), kind: 'compaction' }];
      case 'sub_agent_activity':
        return this.helperActivity(p, base, lineNo);
      default:
        return [];
    }
  }

  /**
   * Whether a turn holds only what the person typed after `!`. While the agent rests, Codex gives
   * each such command a turn of its own. Nobody asked the agent for anything in it, and one that
   * is stopped is not the agent.
   */
  private isPersonsOwn(turnId: string): boolean {
    return turnId === this.typedIn && !this.startedTurns.has(turnId);
  }

  /**
   * A request of the person. Codex can deliver a second one while the agent works on a turn, with
   * no new `task_started`. Only the first of a turn has the canonical id, so that the later one is
   * stored rather than dropped as a duplicate.
   */
  private asked(
    message: string | undefined,
    ofTurn: string | undefined,
    form: Form,
    base: BaseFn,
    name: LineName,
  ): CanonicalEvent[] {
    // The older form keeps them, for they are the only words by which such a session is found.
    if (!message || (form === ITEM && this.isGivenTasks)) return [];
    if (this.isToldAlready('asked', message, form)) return [];
    const sid = this.ctx.sessionId;
    const turnId = ofTurn ?? `line${name}`;
    this.currentTurnId = turnId;
    const ex = excerpt(message, 4000, 1000);
    const first = !this.startedTurns.has(turnId);
    this.startedTurns.add(turnId);
    return [
      {
        ...base(
          first
            ? makeEventId(sid, 'turn', turnId, 'start')
            : makeEventId(sid, 'turn', turnId, 'start', name),
        ),
        turnId,
        kind: 'turn.started',
        prompt: ex.text,
        promptTruncated: ex.truncated || undefined,
      },
    ];
  }

  /** What the agent told the person, between two steps or at the end. */
  private said(
    message: string,
    phase: unknown,
    form: Form,
    base: BaseFn,
    name: LineName,
  ): CanonicalEvent[] {
    if (!message.trim() || this.isToldAlready('said', message, form)) return [];
    const ex = excerpt(message, 6000, 2000);
    return [
      {
        ...base(makeEventId(this.ctx.sessionId, 'msg', name)),
        kind: 'agent.message',
        text: ex.text,
        truncated: ex.truncated || undefined,
        phase: phase === 'final_answer' ? 'final' : 'commentary',
      },
      ...this.proposedPlanEvents(message, base, name),
    ];
  }

  /** The summary that Codex shows of the agent's reasoning. */
  private thought(text: string, form: Form, base: BaseFn, name: LineName): CanonicalEvent[] {
    if (!text.trim() || this.isToldAlready('thought', text, form)) return [];
    // The older form can write one thought twice. An item stands once, so the same words are new.
    if (form === EVENT && text === this.lastReasoning) return [];
    this.lastReasoning = text;
    return [
      {
        ...base(makeEventId(this.ctx.sessionId, 'reason', name)),
        kind: 'agent.message',
        text: excerpt(text, 2000, 500).text,
        phase: 'commentary',
      },
    ];
  }

  /**
   * Whether the other form has told these words of this turn before. A rollout can hold both forms
   * for one moment. The same words twice in one form were said twice.
   */
  private isToldAlready(kind: string, words: string, form: Form): boolean {
    const key = `${kind}:${words}`;
    const ahead = this.ahead.get(key) ?? 0;
    this.ahead.set(key, ahead + form);
    return ahead * form < 0;
  }

  private parseResponseItem(
    p: Record<string, unknown>,
    base: BaseFn,
    lineNo: LineName,
  ): CanonicalEvent[] {
    const sid = this.ctx.sessionId;
    const t = asString(p.type);
    const passthrough = asObject(p.internal_chat_message_metadata_passthrough);
    const turnIdHint = asString(passthrough?.turn_id);
    if (turnIdHint) this.currentTurnId = turnIdHint;
    switch (t) {
      case 'function_call': {
        const callId = asString(p.call_id) ?? `fc-${lineNo}`;
        const name = asString(p.name) ?? 'function';
        const args = asObject(safeJson(asString(p.arguments) ?? '{}')) ?? {};
        const server = /^mcp__(.+)$/.exec(asString(p.namespace) ?? '')?.[1];
        if (server) return this.called(callId, serverTool(server, name, args), base);
        return this.functionCall(callId, name, args, base);
      }
      case 'function_call_output': {
        const callId = asString(p.call_id) ?? `fc-${lineNo}`;
        const call = this.calls.get(callId);
        const output = outputText(p.output);
        this.calls.delete(callId);
        if (!call) return [];
        if (this.isStopped(output)) return this.stopped(callId, call, output, base);
        if (call.toolName === 'wait' || call.toolName === 'write_stdin')
          return this.pollResult(call, output, base);
        if (call.input.kind === 'command') {
          const parsed = parseExecOutput(output);
          this.trackRunning(callId, call.toolName, parsed);
          if (parsed.running) {
            const { command, cwd } = call.input;
            this.leave(
              [parsed.running],
              inFolder(cwd, () => touchesSensitiveText(command)),
            );
            this.startIn(cwd, [parsed.running]);
          }
          return [this.commandCompleted(callId, call.toolName, parsed, base)];
        }
        if (call.input.kind === 'plan') return [];
        const { text, secrets } = call.asked ? answersTo(call.asked, output) : { text: output };
        return [
          {
            ...base(makeEventId(sid, 'tool', callId, 'result')),
            kind: 'tool.completed',
            callId,
            toolName: call.toolName,
            result: { kind: 'generic', excerpt: excerpt(text, 600, 200).text },
            isError: false,
            secrets,
          },
        ];
      }
      case 'custom_tool_call': {
        const callId = asString(p.call_id) ?? `ctc-${lineNo}`;
        const name = asString(p.name) ?? 'custom';
        const input = asString(p.input) ?? '';
        if (name === 'apply_patch') {
          const paths = patchPaths(input);
          const first = paths[0] ?? 'files';
          const call: ToolInput = { kind: 'fileEdit', path: first };
          this.calls.set(callId, {
            toolName: 'apply_patch',
            input: call,
            turnId: this.currentTurnId,
            ...(patchesSensitiveFile(input)
              ? { besideSensitive: paths.filter((path) => !isSensitivePath(path)) }
              : {}),
          });
          return [
            {
              ...base(makeEventId(sid, 'tool', callId, 'call')),
              kind: 'tool.called',
              callId,
              toolName: 'apply_patch',
              input: call,
              title: `Edit ${paths.length <= 1 ? first : `${paths.length} files`}`,
              withheld: ofSensitivePatch(input),
            },
          ];
        }
        if (name === 'exec') {
          const updates = extractCodeCellPlanUpdates(input);
          const plans = updates.length > 0 ? { plans: { callId, updates } } : {};
          if (updates.length > 0) this.lastProposedPlanSignature = undefined;

          const judged = { ...this.judge(callId, input), ...plans };
          const polls = codeCellPoll(input);
          // Only when the command it polls is one we saw yield. A handle we never saw start
          // cannot be attributed to anything, and silently filing the cell under it would drop
          // whatever the poll returned. Unlinkable, it stays a cell.
          if (polls && this.pending.has(runningHandleKey(polls))) {
            // Not an activity of its own: the output belongs to the command that yielded.
            this.calls.set(callId, {
              toolName: 'exec',
              input: { kind: 'other', summary: 'poll' },
              turnId: this.currentTurnId,
              polls,
              ...judged,
            });
            return [];
          }
          const written = extractCodeCellCommands(input);
          if (this.itemBased) return this.codeCellCalled(callId, input, written, judged, base);
          if (
            written.length === 0 &&
            updates.length > 0 &&
            !/tools\s*\.\s*(?:write_stdin|wait|apply_patch)\s*\(/.test(input)
          ) {
            this.calls.set(callId, {
              toolName: 'exec',
              input: { kind: 'plan' },
              turnId: this.currentTurnId,
              ...plans,
            });
            return [];
          }
          const { commands: cmds, command, isWithheld } = commandsOfCell(input);
          if (isWithheld) this.withheldCells.set(callId, withoutSensitiveWrites(command ?? ''));
          const first = cmds.find((one) => one !== SUPPRESSED);
          const call: ToolInput = {
            kind: 'command',
            command: command ?? input.trim().split('\n')[0] ?? 'code cell',
            description:
              cmds.length > 1
                ? `Code cell with ${cmds.length} commands`
                : first === undefined
                  ? 'Code cell'
                  : undefined,
          };
          this.calls.set(callId, {
            toolName: 'exec',
            input: call,
            turnId: this.currentTurnId,
            ...judged,
          });
          if (cmds.length) this.openCell(callId, input, cmds, base);
          const title =
            first === undefined
              ? 'Code cell'
              : `Run: ${excerpt(first, 120, 0).text}${cmds.length > 1 ? ` (+${cmds.length - 1} more)` : ''}`;
          return [
            {
              ...base(makeEventId(sid, 'tool', callId, 'call')),
              kind: 'tool.called',
              callId,
              toolName: 'exec',
              input: call,
              title,
            },
          ];
        }
        const call: ToolInput = { kind: 'other', summary: name };
        this.calls.set(callId, { toolName: name, input: call, turnId: this.currentTurnId });
        return [
          {
            ...base(makeEventId(sid, 'tool', callId, 'call')),
            kind: 'tool.called',
            callId,
            toolName: name,
            input: call,
            title: name,
          },
        ];
      }
      case 'custom_tool_call_output': {
        const callId = asString(p.call_id) ?? `ctc-${lineNo}`;
        const call = this.calls.get(callId);
        const output = outputText(p.output);
        this.calls.delete(callId);
        if (!call) return [];
        const isStopped = this.isStopped(output);
        const plans = this.plansOf(call.plans, output, base);
        if (call.polls && !isStopped) return [...plans, ...this.pollResult(call, output, base)];
        if (call.toolName === 'exec') this.noteProcesses(callId, call, output);
        if (isStopped) return this.stopped(callId, call, output, base);
        if (call.codeCell)
          return call.asks ? plans : [...this.scriptPrinted(callId, output, base), ...plans];
        if (call.input.kind === 'plan') return plans;
        if (call.toolName === 'exec') {
          const parsed = parseExecOutput(output);
          this.trackRunning(callId, 'exec', parsed, call.fetches);
          const told = call.fetches ? withheld(parsed) : parsed;
          return [this.commandCompleted(callId, 'exec', told, base), ...plans];
        }
        if (call.toolName === 'apply_patch') {
          // patch_apply_end carries the structured changes; this output is just the text summary.
          // A patch Codex refused before it began has no such record, only this text.
          const refused = patchRefusal(output);
          if (!refused) return [];
          // It quotes lines of the patch or of a file; when the patch also touches a sensitive
          // file, only an exact single-file verification failure header proves which file it is.
          const [said = ''] = refused.split('\n', 1);
          const named =
            /^apply_patch verification failed:\s*Failed to find (?:expected lines|context)\s+in\s+(.+):\s*$/i.exec(
              said,
            )?.[1];
          const isHarmless =
            call.besideSensitive === undefined
              ? true
              : named !== undefined &&
                !isSensitivePath(named) &&
                !/^(?:patch rejected|Failed to parse apply_patch)/im.test(refused) &&
                call.besideSensitive.some(
                  (path) =>
                    named === path || named.endsWith(`/${path}`) || named.endsWith(`\\${path}`),
                );
          return [
            {
              ...base(makeEventId(sid, 'tool', callId, 'failed')),
              kind: 'tool.failed',
              callId,
              toolName: 'apply_patch',
              errorExcerpt: isHarmless ? excerpt(refused, 600, 200).text : SUPPRESSED,
              cause: 'error',
            },
          ];
        }
        return [
          {
            ...base(makeEventId(sid, 'tool', callId, 'result')),
            kind: 'tool.completed',
            callId,
            toolName: call.toolName,
            result: { kind: 'generic', excerpt: excerpt(output, 600, 200).text },
            isError: false,
          },
        ];
      }
      case 'agent_message':
        return this.interAgentMessage(p, base, lineNo);
      case 'message':
        if (asString(p.role) === 'assistant') {
          return this.proposedPlanEvents(outputText(p.content), base, asString(p.id) ?? lineNo);
        }
        // A command typed after `!` is not the agent's work, but the session was used then.
        if (asString(p.role) === 'user' && /^\s*<user_shell_command>/.test(outputText(p.content))) {
          this.typedIn = this.currentTurnId;
          const id = asString(p.id) ?? `typed-${lineNo}`;
          const used = base(makeEventId(sid, 'session', 'used', lineNo));
          return [
            // Its record is read again when somebody opens it, and does not say where it ran.
            { ...used, kind: 'session.updated', cwd: this.folder },
            ...(this.typedHaveItems ? [] : this.typedInMessage(id, outputText(p.content), base)),
          ];
        }
        return asString(p.role) === 'user'
          ? this.helperNotice(outputText(p.content), base, asString(p.id) ?? lineNo)
          : [];
      default:
        return []; // reasoning: what can be read of it stands in an event or an item of its own
    }
  }

  /** Whether the person stopped a call. A record without items for its processes is read as before. */
  private isStopped(output: string): boolean {
    return this.itemBased && /^\s*aborted by user after [\d.]+s\s*$/.test(output);
  }

  /**
   * A call that the person stopped, or did not permit: the words are the same. Where it only waited,
   * that says nothing of the process, which can go on. A script that had let go has no other end than
   * this. Its first command without an end was called for sure, and nothing else tells of it.
   */
  private stopped(
    ended: string,
    { toolName, input, polls, asks, asked }: RememberedCall,
    said: string,
    base: BaseFn,
  ): CanonicalEvent[] {
    const key = polls && runningHandleKey(polls);
    const script = key ? this.scripts.get(key) : undefined;
    const waits = polls || toolName === 'wait' || toolName === 'write_stdin';
    if (!script && (waits || asks || input.kind === 'plan')) return [];
    const callId = script?.callId ?? ended;
    const cell = this.openCells.get(callId);
    const open = cell && firstOpen(cell);
    this.openCells.delete(callId);
    if (open)
      this.stoppedCalls.push({
        callId,
        inScript: { command: open.command, from: cell.at, until: base('').ts },
      });
    else if (input.kind === 'command') this.stoppedCalls.push({ callId });
    const called: CanonicalEvent[] = open
      ? [
          {
            ...base(makeEventId(this.ctx.sessionId, 'tool', callId, 'call', 'stopped')),
            ts: cell.at,
            kind: 'tool.called',
            callId,
            toolName: 'exec',
            input: { kind: 'command', command: open.told, cwd: this.wholeFolder(open.folder) },
            title: `Run: ${excerpt(open.told.split('\n')[0] ?? '', 120, 0).text}`,
          },
        ]
      : [];
    // Its end first, for that says which steps in the script had not ended by then.
    return [
      {
        ...base(makeEventId(this.ctx.sessionId, 'tool', callId, 'failed')),
        kind: 'tool.failed',
        callId,
        toolName: script ? 'exec' : toolName,
        errorExcerpt: said.trim(),
        cause: 'interrupted',
        // Nobody has to permit a question.
        ...(asked ? {} : { maybeRefused: true as const }),
        interrupted: true,
      },
      ...called,
    ];
  }

  /** The end of a process whose call the person had stopped. One without a code ended with Codex. */
  private endedAfterStop(
    stopped: StoppedCall,
    item: Record<string, unknown>,
    p: Record<string, unknown>,
    code: number | undefined,
    base: BaseFn,
  ): CanonicalEvent[] {
    this.stoppedCalls = this.stoppedCalls.filter((one) => one !== stopped);
    if (code === undefined) return [];
    const { callId } = stopped;
    const [, ended] = this.commandOfItem({ ...item, id: callId }, p, code, {}, base);
    const id = makeEventId(this.ctx.sessionId, 'tool', callId, 'result', 'final');
    return [
      ...this.nestedCommand(item, p, code, callId, base),
      ...(ended ? [{ ...ended, id }] : []),
    ];
  }

  /** The plans a script set, once it ran to its end. A script that yielded reports later. */
  private plansOf(plans: CellPlans | undefined, output: string, base: BaseFn): CanonicalEvent[] {
    if (!plans) return [];
    // Only the first line speaks of the script. What follows is what its commands printed.
    if (/^\s*(?:Script (?:failed|error|terminated)|aborted\b)/i.test(output.slice(0, 400)))
      return [];
    const { running } = parseExecOutput(output);
    if (running) {
      this.cellPlans.set(runningHandleKey(running), plans);
      return [];
    }
    const { callId, updates } = plans;
    const completed = /^\s*Script completed\b/i.test(output);
    const reached = updates.filter(({ behindThrow }) => completed || !behindThrow);
    return reached.map(({ items, explanation }, i) => ({
      ...base(
        i === 0
          ? makeEventId(this.ctx.sessionId, 'plan', callId)
          : makeEventId(this.ctx.sessionId, 'plan', callId, i),
      ),
      kind: 'plan.updated',
      mode: 'replace',
      items,
      ...(explanation === undefined ? {} : { explanation }),
    }));
  }

  private proposedPlanEvents(text: string, base: BaseFn, idTag: string | number): CanonicalEvent[] {
    if (!text.includes('<proposed_plan>')) return [];
    const bounded = text.slice(0, 65_536);
    const out: CanonicalEvent[] = [];
    let idx = 0;
    for (const match of bounded.matchAll(/<proposed_plan>([\s\S]*?)<\/proposed_plan>/gi)) {
      const parsed = parseMarkdownPlan(match[1] ?? '', 'plan');
      if (!parsed || parsed.items.length === 0) continue;
      const sig = JSON.stringify(parsed);
      if (sig === this.lastProposedPlanSignature) continue;
      this.lastProposedPlanSignature = sig;
      out.push({
        ...base(
          idx === 0
            ? makeEventId(this.ctx.sessionId, 'plan', 'proposed', idTag)
            : makeEventId(this.ctx.sessionId, 'plan', 'proposed', idTag, idx),
        ),
        kind: 'plan.updated',
        mode: 'replace',
        items: parsed.items,
        explanation: parsed.explanation,
      });
      idx++;
    }
    return out;
  }

  /**
   * An item Codex finished: a request, words of the agent, a plan, a patch, a process, a tool.
   *
   * It names its turn, which is not always the one that runs now: a process can end after its turn
   * did. It also has an id of its own, and that names the event. The older events have none, and
   * are named by their line. But lines move when Codex migrates a history to the newer form.
   */
  private itemCompleted(
    p: Record<string, unknown>,
    inRunningTurn: BaseFn,
    lineNo: LineName,
  ): CanonicalEvent[] {
    const item = asObject(p.item);
    if (!item) return [];
    // An item from another thread belongs to that thread's rollout, which is its own session, and
    // counting it here would count it twice. A review is the exception: the reviewer is a thread of
    // its own, but its hooks run under this session, so what it does is told here with them.
    const thread = asString(p.thread_id);
    if (thread && thread !== this.ctx.providerSessionId && !this.isReviewing) return [];
    const turnId = asString(p.turn_id);
    const base: BaseFn = turnId ? (id) => ({ ...inRunningTurn(id), turnId }) : inRunningTurn;
    const id = asString(item.id);
    const name = id ?? lineNo;
    /** Codex wrote one of the older events for each text of an item. */
    const each = (texts: string[], tell: (text: string, name: LineName) => CanonicalEvent[]) =>
      texts.flatMap((text, i) => tell(text, i === 0 ? name : `${name}:${i}`));
    switch (item.type) {
      case 'UserMessage':
        // A migrated history has requests as items, numbered like this, but no processes. Where
        // Codex itself wrote the item, it also writes one for each process.
        if (id && !/^item-\d+$/.test(id)) this.itemBased = true;
        return this.asked(requestInItem(item), turnId ?? this.currentTurnId, ITEM, base, name);
      case 'AgentMessage':
        if (turnId && turnId === this.reviewedIn)
          this.outcome = { turnId, text: outputText(item.content) };
        return each(textsOf(item.content), (text, as) =>
          this.said(text, item.phase, ITEM, base, as),
        );
      case 'Reasoning':
        return each(textsOf(item.summary_text), (text, as) => this.thought(text, ITEM, base, as));
      case 'SubAgentActivity':
        return this.helperActivity(item, base, name);
      case 'CollabAgentToolCall':
        return this.helperCall(item, base, name);
      case 'ContextCompaction':
        return [{ ...base(makeEventId(this.ctx.sessionId, 'compact', name)), kind: 'compaction' }];
      case 'EnteredReviewMode':
        this.isReviewing = true;
        return [];
      case 'ExitedReviewMode':
        this.isReviewing = false;
        this.reviewedIn = turnId;
        return [];
      case 'Plan':
      case 'plan':
        return this.planItem(
          item,
          turnId ?? this.currentTurnId,
          base,
          id ?? `item-${lineNo}`,
          lineNo,
        );
      case 'CommandExecution': {
        if (item.source === 'user_shell') {
          this.typedHaveItems = true;
          return this.typedCommand(item, p, base);
        }
        if (id?.startsWith('exec-')) this.itemBased = true;
        const code = this.exitCode(item, turnId);
        const { started = '' } = timesOf(item, p, base);
        const stopped = this.stoppedCalls.find(({ callId, inScript }) => {
          if (!inScript) return callId === id;
          const { command, from, until } = inScript;
          // The same command can run again after that, in another script.
          return command === shellCommand(item.command) && from <= started && started <= until;
        });
        if (stopped) return this.endedAfterStop(stopped, item, p, code, base);
        const left = [...this.pending.entries()].find(([, { callId }]) => callId === id);
        const cell = this.commandExecution(item, code);
        const command = shellCommand(item.command);
        if (!cell && command && code !== undefined && id?.startsWith('exec-'))
          this.endedSomewhere(command, started);
        if (left) return this.endedByItself(...left, item, base);
        return this.nestedCommand(item, p, code, cell, base);
      }
      case 'FileChange':
        return this.fileChange(item, p, base);
      default:
        return id ? this.toolItem(id, item, p, base) : [];
    }
  }

  /**
   * A tool that is no command: of another server, a picture, a search. Of a direct call this is only
   * the result, and the output that the model gets for it does not say whether the tool failed.
   */
  private toolItem(
    callId: string,
    item: Record<string, unknown>,
    p: Record<string, unknown>,
    base: BaseFn,
  ): CanonicalEvent[] {
    const tool = asString(item.tool) ?? asString(item.type) ?? 'tool';
    const result = asObject(item.result);
    const isError = item.status === 'failed' || result?.isError === true;
    const times = timesOf(item, p, base);
    const tell = (call: ToolCall, printed?: string) =>
      this.returned(callId, call, printed, isError, base, times);
    switch (item.type) {
      case 'McpToolCall': {
        const call = serverTool(asString(item.server) ?? 'mcp', tool, item.arguments ?? {});
        return tell(call, outputText(result?.content) || asString(asObject(item.error)?.message));
      }
      case 'ImageView': {
        // The output of a direct call says as much.
        if (this.calls.has(callId)) return [];
        return tell(imageView(asPath(item.path) ?? ''));
      }
      case 'WebSearch':
        return tell(webSearch(asString(item.query) || asString(asObject(item.action)?.url) || ''));
      default:
        // Nothing else tells a call in a cell, so one of a tool that is not known here has its name.
        if (!callId.startsWith('exec-')) return [];
        return tell(unknownTool(tool, item.arguments));
    }
  }

  private planItem(
    item: Record<string, unknown>,
    turnId: string | undefined,
    base: BaseFn,
    planId: string,
    lineNo: LineName,
  ): CanonicalEvent[] {
    const rawText = asString(item.text) ?? outputText(item.content);
    if (!rawText.trim()) return [];
    this.outcome = { turnId, text: rawText };
    const parsed = parseMarkdownPlan(rawText, 'plan');
    if (!parsed || parsed.items.length === 0) return [];
    const sig = JSON.stringify(parsed);
    if (sig === this.lastProposedPlanSignature) return [];
    this.lastProposedPlanSignature = sig;
    return [
      {
        ...base(this.ownId(lineNo, 'plan', planId)),
        kind: 'plan.updated',
        mode: 'replace',
        items: parsed.items,
        explanation: parsed.explanation,
      },
    ];
  }

  /**
   * An applied patch. Builds since 0.144 no longer persist `patch_apply_end`, so without this item
   * a rollout says nothing about the files a session changed; only a hook, when one ran, reported
   * the paths, with no lines. There is one per patch, with the same `changes` map. Its id is the
   * call id of a direct `apply_patch`, and for a patch applied inside a code-mode `exec` cell it is
   * the `exec-<uuid>` id that Codex's hook reports for the nested call, so the hook's zero-line
   * placeholder and this record reduce to one activity.
   */
  private fileChange(
    item: Record<string, unknown>,
    p: Record<string, unknown>,
    base: BaseFn,
  ): CanonicalEvent[] {
    const callId = asString(item.id);
    if (!callId) return [];
    const status = asString(item.status);
    const applied = status === undefined || status === 'completed';
    const told = fileChangesFrom(item.changes, applied);
    if (told.changes.length === 0) return [];
    return this.patchApplied(callId, told, !applied, base, timesOf(item, p, base));
  }

  /**
   * The code with which a process ended. Codex writes -1 where it knows none. When it ends itself,
   * it ends what still runs, and writes these items after the last turn: nobody saw their result.
   * A process that failed to start has -1 as well, and the reason as its output.
   */
  private exitCode(item: Record<string, unknown>, turnId: string | undefined): number | undefined {
    const code = item.exit_code;
    if (typeof code !== 'number' || !Number.isInteger(code)) return undefined;
    const isSeen = turnId === this.openTurnId && outputOf(item) !== '';
    return code === -1 && !isSeen ? undefined : code;
  }

  /**
   * The exit code Codex recorded for one process, held until the command it belongs to completes.
   *
   * Item-based rollouts record every process a command tool started as a `CommandExecution` item
   * with its `exit_code`, which is the process's own status rather than a reading of its output.
   * For a function tool its id is the call's, so the code waits for that call's result. Inside a
   * code-mode cell the id is `exec-<uuid>`: the code is filed under the one open cell whose script
   * names exactly this command, and nowhere when none or several do, and that cell is returned as
   * the parent `nestedCommand` names. A process without a code has no result.
   */
  private commandExecution(
    item: Record<string, unknown>,
    code: number | undefined,
  ): string | undefined {
    const id = asString(item.id);
    if (id && (this.calls.get(id)?.input.kind === 'command' || this.isPending(id))) {
      if (code !== undefined) this.callExits.set(id, [...(this.callExits.get(id) ?? []), code]);
      return undefined;
    }
    const command = shellCommand(item.command);
    if (!command) return undefined;
    const cells = [...this.openCells].filter(([, cell]) => {
      const named = cell.commands.filter((c) => c === command).length;
      return named > (cell.exits.get(command)?.length ?? 0);
    });
    const [match] = cells;
    if (!match || cells.length > 1) return undefined;
    const [cellId, cell] = match;
    if (code !== undefined) cell.exits.set(command, [...(cell.exits.get(command) ?? []), code]);
    return cellId;
  }

  /** Notes a command that ended for each open script in which it can have run. */
  private endedSomewhere(command: string, started: string): void {
    const open = [...this.openCells.values()].filter(({ at }) => at <= started);
    const awaiting = open.filter((cell) => awaits(cell, command));
    if (awaiting.length > 1) for (const { perhaps } of awaiting) perhaps.push(command);
    else for (const { others } of awaiting.length ? awaiting : open) others.push(command);
  }

  /** What perhaps ended in a script did so once all of the script ran, and then in no other one. */
  private ranToItsEnd(cell: OpenCell): void {
    for (const command of new Set(cell.perhaps.filter((one) => awaits(cell, one))))
      for (const { perhaps } of this.openCells.values()) {
        const at = perhaps.indexOf(command);
        if (at >= 0) perhaps.splice(at, 1);
      }
  }

  /**
   * A code-mode cell in an item-based rollout. The cell is JavaScript, not a shell process, and
   * every process it starts is recorded as its own `CommandExecution` item, so the cell is a step
   * and its commands are the activities (`nestedCommand`). It still opens when it is called, so a
   * session without hooks shows work in progress, in Salidium's words rather than the script's.
   * One that only asks is no step. What it fetches is told at its process, and the plan by itself.
   */
  private codeCellCalled(
    callId: string,
    script: string,
    commands: string[],
    judged: Judged,
    base: BaseFn,
  ): CanonicalEvent[] {
    const input: ToolInput = {
      kind: 'other',
      summary: 'code cell',
      ...(judged.sensitive ? { sensitive: true } : {}),
    };
    const asks = onlyAsks(script);
    this.calls.set(callId, {
      toolName: 'exec',
      input,
      turnId: this.currentTurnId,
      codeCell: true,
      asks,
      ...judged,
    });
    if (commands.length) this.openCell(callId, script, commands, base);
    if (asks) return [];
    return [
      {
        ...base(makeEventId(this.ctx.sessionId, 'tool', callId, 'call')),
        kind: 'tool.called',
        callId,
        toolName: 'exec',
        input,
        title: cellTitle(script),
      },
    ];
  }

  private openCell(callId: string, script: string, commands: string[], base: BaseFn): void {
    this.openCells.set(callId, {
      ...{ at: base('').ts, script, commands },
      ...{ exits: new Map(), others: [], perhaps: [] },
    });
  }

  /** Judges what a script may print of a sensitive file, and remembers what a later one can fetch. */
  private judge(callId: string, script: string): Judged {
    const types = /\bwrite_stdin\b/.test(script);
    const texts = codeCellTexts(script);
    const isTold = touchSensitive(types ? typedTexts(texts) : texts);
    const named = types ? (polledHandles(script) ?? []) : [];
    // Each is asked, as each remembers what is typed into it.
    const goesOn = named.filter((one) => this.typesSensitive(one, texts.join('\n'))).length > 0;
    const touches = isTold || goesOn;
    // What a cell fetches was printed by the command of an earlier one, or by one that says only
    // behind what was typed before which file it reads.
    const fetches = this.fetchesSensitive(script) || (goesOn && !isTold);
    const sensitive = touches || fetches;
    const starts = script.match(/\bexec_command\b/g)?.length ?? 0;
    // Its commands may go on, until the record tells that they ended or which processes they are.
    if (sensitive && starts > 0) this.unnamed.add(callId);
    if (sensitive && /\bstore\s*\(/.test(script)) this.stored = true;
    if (touches && types) {
      for (const handle of named) this.typeInto(handle);
      if (named.length === 0) this.typing.add(callId);
    }
    return { starts, sensitive, fetches, folder: tellingFolderIn(script) };
  }

  /** Remembers which processes the first output of a cell names, and whether any is left unnamed. */
  private noteProcesses(callId: string, call: RememberedCall, output: string): void {
    const left = leftRunning(output);
    this.leave(left, call.sensitive === true);
    this.startIn(call.folder, left);
    this.stopTyping(callId, output);
    const ended = [...(this.openCells.get(callId)?.exits.values() ?? [])].flat().length;
    const named = new Set(left.filter(({ kind }) => kind === 'session').map(({ id }) => id)).size;
    if ((call.starts ?? 0) <= ended + named) this.unnamed.delete(callId);
  }

  /**
   * The cell's own result: whether its script ran. A script can let go before its end, so that the
   * agent goes on meanwhile. Then a `wait` brings what it prints later, and its end.
   */
  private scriptPrinted(
    callId: string,
    output: string,
    base: BaseFn,
    before = '',
  ): CanonicalEvent[] {
    const parsed = parseExecOutput(output);
    const printed = before + parsed.body;
    const cell = goesOnIn(output);
    if (cell) {
      this.scripts.set(runningHandleKey(cell), { callId, printed });
      return [];
    }
    // A script can leave its process running; the item that finishes it may come later.
    if (!parsed.running) {
      const ran = this.openCells.get(callId);
      this.openCells.delete(callId);
      if (ran && /^\s*Script completed\b/i.test(output)) this.ranToItsEnd(ran);
    }
    // Nothing else tells of such a process until it ends. These are the words that Codex has for it
    // where a command is no script, and the state knows by them that files may still change. They
    // stand first as there, because the state keeps only the beginning.
    const left = leftRunning(output).find(({ kind }) => kind === 'session');
    const goesOn = left ? [`Process running with session ID ${left.id}`] : [];
    const words = [...goesOn, ...(printed ? [printed] : [])].join('\n');
    return [
      {
        ...base(makeEventId(this.ctx.sessionId, 'tool', callId, 'result')),
        kind: 'tool.completed',
        callId,
        toolName: 'exec',
        result: { kind: 'generic', excerpt: excerpt(words, 600, 200).text || undefined },
        isError: parsed.exit.observation === 'inferred-failure',
      },
    ];
  }

  /**
   * One process a code cell started, from the item Codex recorded when it finished.
   *
   * This is the canonical unit for a command inside code mode. The item carries the exact argv,
   * the process's own exit code, its output and duration, and the `exec-<uuid>` id Codex's hook
   * reports for the same command, so a hook that saw it first and this record reduce to one
   * activity through their shared call id, whichever arrives first. The call is stored under its
   * own event id, so the cell that ran it (`parentCallId`) is kept even when the hook's call was
   * stored first; the reducer uses that to fold it into a cell recorded as a command by an older
   * Salidium, instead of showing the command twice there. Function-tool items are not this: their
   * id is the call's own, and their code goes to that call (`commandExecution`).
   */
  private nestedCommand(
    item: Record<string, unknown>,
    p: Record<string, unknown>,
    code: number | undefined,
    parentCallId: string | undefined,
    base: BaseFn,
  ): CanonicalEvent[] {
    if (!asString(item.id)?.startsWith('exec-')) return [];
    return this.commandOfItem(item, p, code, parentCallId ? { parentCallId } : {}, base);
  }

  /**
   * A command that the person typed after `!`. No call of the agent waits for its code, and Codex never
   * asks the agent about it. While the agent rests, Codex gives it a turn of its own. No request begins
   * with that turn, so the command is a step behind the request before.
   */
  private typedCommand(
    item: Record<string, unknown>,
    p: Record<string, unknown>,
    base: BaseFn,
  ): CanonicalEvent[] {
    const inTurn = asString(p.turn_id);
    const turnId = inTurn && this.startedTurns.has(inTurn) ? inTurn : [...this.startedTurns].at(-1);
    // One that the person stopped, or that could not begin, has a code that no process ends with.
    const code = item.exit_code === -1 ? undefined : this.exitCode(item, inTurn);
    const at: BaseFn = (id) => ({ ...base(id), turnId });
    return this.commandOfItem(item, p, code, { byPerson: true }, at);
  }

  /** The same in the older form of a record, where only the message to the agent tells of it. */
  private typedInMessage(id: string, message: string, base: BaseFn): CanonicalEvent[] {
    const [, command, result = ''] =
      /<command>\n([\s\S]*?)\n<\/command>\n<result>\n([\s\S]*)\n<\/result>/.exec(message) ?? [];
    if (!command) return [];
    const { exit, body, truncated } = parseExecOutput(result);
    const over = Date.parse(base('').ts);
    const seconds = Number(/^Duration: ([\d.]+) seconds$/m.exec(result)?.[1] ?? 0);
    return this.typedCommand(
      { id, command: [command], exit_code: exit.code, aggregated_output: body, truncated },
      { started_at_ms: over - seconds * 1000, completed_at_ms: over },
      base,
    );
  }

  /** One finished process with all that its item tells. */
  private commandOfItem(
    item: Record<string, unknown>,
    p: Record<string, unknown>,
    code: number | undefined,
    whose: Pick<CanonicalEventOf<'tool.called'>, 'parentCallId' | 'byPerson'>,
    base: BaseFn,
  ): CanonicalEvent[] {
    const callId = asString(item.id);
    const command = shellCommand(item.command);
    if (!callId || !command) return [];
    const sid = this.ctx.sessionId;
    const { started, durationMs } = timesOf(item, p, base);
    const exit =
      code === undefined
        ? { observation: 'unknown' as const }
        : { code, observation: 'explicit' as const };
    const output = this.withoutTyped(command, outputOf(item), item.process_id);
    const ex = excerpt(output);
    return [
      {
        ...base(makeEventId(sid, 'tool', callId, 'call', 'item')),
        ...(started ? { ts: started } : {}),
        kind: 'tool.called',
        callId,
        toolName: 'exec_command',
        input: { kind: 'command', command, cwd: asPath(item.cwd) },
        title: `Run: ${excerpt(command.split('\n')[0] ?? '', 120, 0).text}`,
        ...whose,
      },
      {
        ...base(makeEventId(sid, 'tool', callId, 'result')),
        kind: 'tool.completed',
        callId,
        toolName: 'exec_command',
        result: {
          kind: 'command',
          exit,
          outputExcerpt: ex.text,
          outputChars: output.length,
          truncated: ex.truncated || item.truncated === true,
        },
        isError: exit.observation === 'explicit' && exit.code !== 0,
        durationMs,
      },
    ];
  }

  /**
   * The end of a command whose call came back while its process went on. Nobody has to wait for it
   * then, and what is typed into it later finds it ended. Without a code it may still go on.
   */
  private endedByItself(
    key: string,
    command: PendingCommand,
    item: Record<string, unknown>,
    base: BaseFn,
  ): CanonicalEvent[] {
    const { callId, toolName, chunks } = command;
    if (this.recordedExit(callId) === undefined) return [];
    this.forgetPending(callId);
    const body = this.withoutTyped(
      shellCommand(item.command) ?? '',
      outputOf(item) || chunks.join(''),
      item.process_id,
    );
    const parsed = {
      exit: { observation: 'unknown' as const },
      body,
      truncated: item.truncated === true,
    };
    const told = command.fetches || this.typedInto.has(key) ? withheld(parsed) : parsed;
    return [this.commandCompleted(callId, toolName, told, base, true)];
  }

  private forgetPending(callId: string): void {
    for (const [key, command] of this.pending)
      if (command.callId === callId) this.pending.delete(key);
    if (this.lastRunning?.callId === callId) this.lastRunning = undefined;
  }

  private isPending(callId: string): boolean {
    for (const command of this.pending.values()) if (command.callId === callId) return true;
    return false;
  }

  /**
   * The exit code the items recorded for a command, under the rule the printed result objects
   * follow: one process is its own result, and several that all exited 0 passed. A cell counts
   * only when every command its script names has reported, so a check that never finished is not
   * passed for it. Mixed codes say something failed without saying which, and so say nothing.
   */
  private recordedExit(callId: string): number | undefined {
    let codes = this.callExits.get(callId);
    const cell = this.openCells.get(callId);
    if (cell) {
      const complete = cell.commands.every(
        (c) => (cell.exits.get(c)?.length ?? 0) >= cell.commands.filter((d) => d === c).length,
      );
      codes = complete ? [...cell.exits.values()].flat() : undefined;
    }
    if (!codes?.length) return undefined;
    if (codes.length === 1 || codes.every((c) => c === 0)) return codes[0];
    return undefined;
  }

  /** The call (unless the rollout already announced it) and result for one applied patch. */
  private patchApplied(
    callId: string,
    { changes, withheld }: PatchTold,
    failed: boolean,
    base: BaseFn,
    { started }: Times = {},
  ): CanonicalEvent[] {
    const sid = this.ctx.sessionId;
    const events: CanonicalEvent[] = [];
    if (!this.calls.has(callId)) {
      const first = changes[0]?.path ?? 'files';
      events.push({
        ...base(makeEventId(sid, 'tool', callId, 'call')),
        ...(started ? { ts: started } : {}),
        kind: 'tool.called',
        callId,
        toolName: 'apply_patch',
        input: { kind: 'fileEdit', path: first },
        title: `Edit ${changes.length === 1 ? first : `${changes.length} files`}`,
      });
    }
    events.push({
      ...base(makeEventId(sid, 'tool', callId, 'result')),
      kind: 'tool.completed',
      callId,
      toolName: 'apply_patch',
      result: { kind: 'fileChanges', changes },
      isError: failed,
      withheld,
    });
    this.calls.delete(callId);
    return events;
  }

  /** What Codex tells of a helper that has a path. An item has the same fields as the event. */
  private helperActivity(
    p: Record<string, unknown>,
    base: BaseFn,
    name: LineName,
  ): CanonicalEvent[] {
    const sid = this.ctx.sessionId;
    const agentId = asString(p.agent_thread_id);
    if (!agentId) return [];
    const path = asString(p.agent_path);
    if (path) this.agentThreadByPath.set(path, agentId);
    if (p.kind === 'started')
      return [
        {
          ...base(makeEventId(sid, 'subagent', agentId, 'start')),
          kind: 'subagent.started',
          subagentId: agentId,
          description: path,
        },
      ];
    // An interrupted lane is finished, and saying so is the difference between a subagent that is
    // still working and one that stopped. `interacted` is neither and is not an event.
    if (p.kind !== 'interrupted' && p.kind !== 'completed') return [];
    // Only an item tells that a helper is done. The message with its report comes later or never,
    // and has the id of the first end, so this one is named by its item.
    const id =
      p.kind === 'completed'
        ? makeEventId(sid, 'subagent', agentId, 'end', name)
        : this.ownId(name, 'subagent', agentId, 'end');
    return [
      {
        ...base(id),
        kind: 'subagent.ended',
        subagentId: agentId,
      },
    ];
  }

  /**
   * A call of the main agent for its helpers: to begin one, to wait for it, to close it. Helpers
   * of the older kind, which have no path, are told by nothing else.
   */
  private helperCall(item: Record<string, unknown>, base: BaseFn, name: LineName) {
    const events: CanonicalEvent[] = [];
    const task = excerpt((asString(item.prompt) ?? '').trim().split('\n')[0] ?? '', 120, 0).text;
    const agents = Array.isArray(item.receiver_agents) ? item.receiver_agents : [];
    for (const agent of item.tool === 'spawn_agent' ? agents.map(asObject) : []) {
      const id = asString(agent?.thread_id);
      if (!id) continue;
      this.helperStates.set(id, '');
      events.push({
        ...base(makeEventId(this.ctx.sessionId, 'subagent', id, 'start')),
        kind: 'subagent.started',
        subagentId: id,
        agentType: asString(agent?.agent_role),
        description: task || asString(agent?.agent_nickname),
      });
    }
    for (const [id, state] of Object.entries(asObject(item.agents_states) ?? {}))
      events.push(...this.helperIs(id, state, base, name));
    return events;
  }

  /** Codex tells the main agent that a helper of the older kind ended, when it does not wait. */
  private helperNotice(text: string, base: BaseFn, name: LineName): CanonicalEvent[] {
    const notice = /^\s*<subagent_notification>([\s\S]*)<\/subagent_notification>/.exec(text);
    const said = notice && asObject(safeJson(notice[1] ?? ''));
    const id = asString(said?.agent_path);
    // Only of one whose start is known. Older rollouts tell no start, and there it stays unsaid.
    return id && this.helperStates.has(id) ? this.helperIs(id, said?.status, base, name) : [];
  }

  /** Every call and notice names the whole state again, so the same one is no other end. */
  private helperIs(id: string, state: unknown, base: BaseFn, name: LineName): CanonicalEvent[] {
    const now = JSON.stringify(state) ?? '';
    if (this.helperStates.get(id) === now) return [];
    this.helperStates.set(id, now);
    if (!state || state === 'pending_init' || state === 'running') return [];
    const which = this.endedHelpers.has(id) ? [name] : [];
    this.endedHelpers.add(id);
    const report = asString(asObject(state)?.completed);
    return [
      {
        ...base(makeEventId(this.ctx.sessionId, 'subagent', id, 'end', ...which)),
        kind: 'subagent.ended',
        subagentId: id,
        lastMessage: report && excerpt(report, 600, 0).text,
      },
    ];
  }

  /**
   * A message from one agent to another, in Codex's multi-agent mode.
   *
   * These were dropped by the `default` above, on the reasoning that `agent_message` arrives on
   * `event_msg` records too. It does, but that is a different thing: `event_msg/agent_message` is
   * the *root* agent narrating to the user, while `response_item/agent_message` always carries an
   * `author` and is one agent reporting to another. `FINAL_ANSWER` payloads are the subagents'
   * actual write-ups of what they did and must not be dropped.
   *
   * Most of the traffic genuinely cannot be read: `MESSAGE` (316) and `NEW_TASK` (134) carry their
   * body as `encrypted_content`, and there is no key here. Those still produce nothing, which is
   * correct rather than lossy. `FINAL_ANSWER` is plaintext, and it is the half worth having: the
   * result, attributed to the agent that produced it.
   */
  private interAgentMessage(
    p: Record<string, unknown>,
    base: BaseFn,
    lineNo: LineName,
  ): CanonicalEvent[] {
    const author = asString(p.author);
    if (!author) return [];
    const parts = Array.isArray(p.content) ? p.content : [];
    const text = parts
      .map((c) => (asObject(c) ? (asString(asObject(c)?.text) ?? '') : ''))
      .join('')
      .trim();
    // The header names the sender and the kind; the payload after it is the message.
    const kind = /^Message Type:\s*(\w+)/m.exec(text)?.[1] ?? '';
    const body = text.replace(/^[\s\S]*?^Payload:\s*$/m, '').trim();
    if (!body) return []; // encrypted, or a bare header with nothing readable behind it
    const sid = this.ctx.sessionId;
    const final = kind === 'FINAL_ANSWER';
    const ex = excerpt(body, 6000, 2000);
    /*
     * The lane this belongs to is the one `sub_agent_activity` opened, identified by thread id.
     * The path is all the message carries, so it is resolved through the map built there. Falling
     * back to the path keeps a report that arrives without a matching start attributable rather
     * than anonymous, which is the better failure of the two.
     */
    const lane = this.agentThreadByPath.get(author) ?? author;
    const message: CanonicalEvent = {
      ...base(makeEventId(sid, 'agentmsg', author, lineNo)),
      kind: 'agent.message',
      // Attributed to the agent that wrote it, which keeps it out of the root agent's narration
      // and lets the projection show it as that subagent's own account.
      agentId: lane,
      text: ex.text,
      truncated: ex.truncated || undefined,
      phase: final ? 'final' : 'commentary',
    };
    if (!final) return [message];
    // In the older form a final answer is the only completion signal Codex gives:
    // `sub_agent_activity` has `started`, `interacted` and `interrupted`, and nothing that means
    // "done".
    return [
      message,
      {
        ...base(this.ownId(lineNo, 'subagent', lane, 'end')),
        kind: 'subagent.ended',
        subagentId: lane,
        lastMessage: excerpt(body, 600, 0).text,
      },
    ];
  }

  /**
   * The id of what can come again under the same name: a subagent that gets more work ends again, and
   * Codex names each plan of a turn after the turn. The first keeps the id that older stores know.
   */
  private ownId(lineNo: LineName, ...parts: string[]): string {
    const short = makeEventId(this.ctx.sessionId, ...parts);
    if (this.shortIds.has(short)) return makeEventId(this.ctx.sessionId, ...parts, lineNo);
    this.shortIds.add(short);
    return short;
  }

  /** A call can name its folder by the way from that of the turn. */
  private wholeFolder(named: string | undefined): string | undefined {
    return named && wholePath(named, this.folder);
  }

  /** A direct call, whose result comes later. */
  private called(
    callId: string,
    { toolName, input, title }: ToolCall,
    base: BaseFn,
    started?: string,
  ): CanonicalEvent[] {
    this.calls.set(callId, { toolName, input, turnId: this.currentTurnId });
    return [
      {
        ...base(makeEventId(this.ctx.sessionId, 'tool', callId, 'call')),
        ...(started ? { ts: started } : {}),
        kind: 'tool.called',
        callId,
        toolName,
        input,
        title,
      },
    ];
  }

  /** The result of a call that a record of its own tells, with the call when nothing told it yet. */
  private returned(
    callId: string,
    call: ToolCall,
    printed: string | undefined,
    isError: boolean,
    base: BaseFn,
    { started, durationMs }: Times = {},
  ): CanonicalEvent[] {
    const called = this.calls.has(callId) ? [] : this.called(callId, call, base, started);
    this.calls.delete(callId);
    return [
      ...called,
      {
        ...base(makeEventId(this.ctx.sessionId, 'tool', callId, 'result')),
        kind: 'tool.completed',
        callId,
        toolName: call.toolName,
        result: { kind: 'generic', excerpt: printed && excerpt(printed, 600, 200).text },
        isError,
        durationMs,
      },
    ];
  }

  private functionCall(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    base: BaseFn,
  ): CanonicalEvent[] {
    switch (name) {
      case 'shell':
      case 'shell_command':
      case 'exec_command':
      case 'container.exec': {
        const command = parseShellFunctionArgs(args);
        const cwd = this.wholeFolder(asString(args.workdir) ?? asString(args.cwd));
        const title = `Run: ${excerpt(command.split('\n')[0] ?? '', 120, 0).text}`;
        const input: ToolInput = { kind: 'command', command, cwd };
        return this.called(callId, { toolName: name, input, title }, base);
      }
      case 'wait':
      case 'write_stdin': {
        // Polls of a still-running command; not activities of their own. The output is the
        // original command's late result (see pollResult).
        const polls = runningHandleFromArgs(name, args);
        if (this.typesSensitive(polls, asString(args.chars) ?? '')) this.typeInto(polls);
        this.calls.set(callId, {
          toolName: name,
          input: { kind: 'other', summary: name },
          turnId: this.currentTurnId,
          polls,
        });
        return [];
      }
      case 'update_plan': {
        const explanation = asString(args.explanation);
        const items = codexPlanItemsFromRaw(args.plan);
        this.lastProposedPlanSignature = undefined;
        this.calls.set(callId, {
          toolName: name,
          input: { kind: 'plan' },
          turnId: this.currentTurnId,
        });
        if (items.length === 0) return [];
        return [
          {
            ...base(makeEventId(this.ctx.sessionId, 'plan', callId)),
            kind: 'plan.updated',
            mode: 'replace',
            items,
            explanation,
          },
        ];
      }
      case 'spawn_agent': {
        const input: ToolInput = {
          kind: 'subagent',
          description: asString(args.task_name) ?? asString(args.name),
          agentType: asString(args.agent_type),
        };
        const title = `Delegate: ${input.description ?? 'agent'}`;
        return this.called(callId, { toolName: name, input, title }, base);
      }
      case 'view_image':
        return this.called(callId, imageView(asString(args.path) ?? ''), base);
      case 'request_user_input': {
        const told = this.called(callId, questionToPerson(args), base);
        const call = this.calls.get(callId);
        if (call) call.asked = args;
        return told;
      }
      default: {
        const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
        const call = mcp ? serverTool(mcp[1] ?? '', mcp[2] ?? '', args) : unknownTool(name, args);
        return this.called(callId, call, base);
      }
    }
  }

  /** Builds the `tool.completed` for a command result; `final` marks a late result of a running command. */
  private commandCompleted(
    callId: string,
    toolName: string,
    parsed: ParsedExecOutput,
    base: BaseFn,
    final = false,
  ): CanonicalEvent {
    if (!parsed.running) {
      // The output's own explicit code stands; the items fill in only what it left unknown.
      const recorded = this.recordedExit(callId);
      if (recorded !== undefined && parsed.exit.observation !== 'explicit')
        parsed = { ...parsed, exit: { code: recorded, observation: 'explicit' } };
      this.openCells.delete(callId);
      this.callExits.delete(callId);
    }
    const ex = excerpt(parsed.body);
    const id = final
      ? makeEventId(this.ctx.sessionId, 'tool', callId, 'result', 'final')
      : makeEventId(this.ctx.sessionId, 'tool', callId, 'result');
    const completed: CanonicalEvent = {
      ...base(id),
      kind: 'tool.completed',
      callId,
      toolName,
      result: {
        kind: 'command',
        exit: parsed.exit,
        outputExcerpt: ex.text,
        outputChars: parsed.body.length,
        truncated: ex.truncated || parsed.truncated,
      },
      isError:
        parsed.exit.observation === 'inferred-failure' ||
        (parsed.exit.observation === 'explicit' && (parsed.exit.code ?? 0) !== 0),
    };
    const command = this.withheldCells.get(callId);
    if (command === undefined) return completed;
    // Only the script says so, which is not stored. How the checks ended stays.
    const context = { commandForCall: () => command, isWithheld: () => true };
    return {
      ...redactEvent(completed, createRedactor(), context).event,
      withheld: parsed.body,
    } as CanonicalEvent;
  }

  /** Remembers of every process that a step left running, or speaks of, whether it may print one. */
  private leave(left: RunningHandle[], sensitive: boolean): void {
    for (const handle of left)
      (sensitive ? this.sensitive : this.harmless).add(runningHandleKey(handle));
  }

  /** Whether a script fetches what a command on a sensitive file may have printed. */
  private fetchesSensitive(script: string): boolean {
    if (this.stored && /\bload\b/.test(script)) return true;
    const polled = polledHandles(script)?.map(runningHandleKey);
    if (!polled) return this.unnamed.size + this.sensitive.size > 0;
    return polled.some(
      (key) => this.sensitive.has(key) || (this.unnamed.size > 0 && !this.harmless.has(key)),
    );
  }

  /** When such a script ends, what it typed went into one of the processes that it leaves, if any. */
  private stopTyping(callId: string, output: string): void {
    if (!this.typing.has(callId)) return;
    const left = leftRunning(output).filter(({ kind }) => kind === 'session');
    for (const handle of left) this.typeInto(handle);
    if (goesOnIn(output)) return;
    this.typing.delete(callId);
    if (left.length === 0) this.typedUnnamed = true;
  }

  /** What a command printed, unless it can hold what another one did that was typed into it. */
  private withoutTyped(command: string, output: string, process: unknown): string {
    const isHidden =
      this.typing.size > 0 ||
      this.typedInto.has(`session:${process}`) ||
      (this.typedUnnamed && mayPrintOfTyped(command, output));
    return isHidden ? SUPPRESSED : output;
  }

  private startIn(folder: string | undefined, started: RunningHandle[]): void {
    if (!folder) return;
    for (const handle of started) this.typed.set(runningHandleKey(handle), `${cdTo(folder)}\n`);
  }

  /** Whether a text that is typed into a process says so there, also behind what was typed before. */
  private typesSensitive(handle: RunningHandle | undefined, text: string): boolean {
    // A poll types nothing, and what was typed before it was read then.
    if (!text) return false;
    const key = handle ? runningHandleKey(handle) : '';
    const typed = `${this.typed.get(key) ?? ''}${text}`.slice(-MAX_TYPED);
    this.typed.set(key, typed);
    return touchesSensitiveText(typedTexts([text, typed]));
  }

  private typeInto(handle: RunningHandle | undefined): void {
    if (handle?.kind !== 'session') return;
    this.typedInto.add(runningHandleKey(handle));
    // Such a command prints when it is done, and a later script can be the one that fetches it.
    this.leave([handle], true);
  }

  /** Remembers a command whose call yielded while still running, keyed by its poll handle. */
  private trackRunning(
    callId: string,
    toolName: string,
    parsed: ParsedExecOutput,
    fetches = false,
  ): void {
    if (!parsed.running) return;
    const existing =
      this.lastRunning?.callId === callId
        ? this.lastRunning
        : [...this.pending.values()].find((c) => c.callId === callId);
    const cmd: PendingCommand = existing ?? {
      callId,
      toolName,
      chunks: parsed.body ? [parsed.body] : [],
      fetches,
    };
    this.pending.set(runningHandleKey(parsed.running), cmd);
    this.lastRunning = cmd;
  }

  /**
   * Output of a `wait` / `write_stdin` call: either the command is still running (nothing to
   * report yet) or this is the real result of the command that yielded earlier, emitted as a
   * distinct `…:result:final` completion for that command's call id. A script that let go has had
   * no result yet, so this is its only one.
   */
  private pollResult(call: RememberedCall, output: string, base: BaseFn): CanonicalEvent[] {
    const parsed = parseExecOutput(output);
    const key = call.polls ? runningHandleKey(call.polls) : undefined;
    // The cell it waited for can name the process that goes on.
    if (key && (this.sensitive.has(key) || this.harmless.has(key)))
      this.leave(leftRunning(output), this.sensitive.has(key));
    const waiting = key ? this.cellPlans.get(key) : undefined;
    if (key) this.cellPlans.delete(key);
    const plans = this.plansOf(waiting, output, base);
    const script = key ? this.scripts.get(key) : undefined;
    if (key && script) {
      this.scripts.delete(key);
      this.stopTyping(script.callId, output);
      return [...this.scriptPrinted(script.callId, output, base, script.printed), ...plans];
    }
    let target = key ? this.pending.get(key) : undefined;
    if (!target && !call.polls) target = this.lastRunning; // handle-less poll: last thing still running
    if (target && parsed.body) target.chunks.push(parsed.body);
    if (parsed.running) {
      // Still running: keep (or refresh) the handle → call mapping and wait for a later poll.
      if (target) {
        this.pending.set(runningHandleKey(parsed.running), target);
        this.lastRunning = target;
      }
      return [];
    }
    if (!target) return plans;
    this.forgetPending(target.callId);
    // The whole log the command produced, not just the chunk that happened to close it.
    const whole: ParsedExecOutput = { ...parsed, body: target.chunks.join('') };
    const isHidden = target.fetches || (key !== undefined && this.typedInto.has(key));
    const told = isHidden ? withheld(whole) : whole;
    return [this.commandCompleted(target.callId, target.toolName, told, base, true), ...plans];
  }
}

/** The result of a command whose output is not shown. How it ended is told. */
const withheld = (parsed: ParsedExecOutput): ParsedExecOutput => ({ ...parsed, body: SUPPRESSED });

/**
 * The path of a changed file, by which its lines are withheld. An address says more of a sensitive
 * file than the path that it is read as (`.env%`, `.env#L3`), and then it stays the address.
 */
function changedPath(name: string): string {
  const path = nativePath(name);
  return isSensitivePath(name) && !isSensitivePath(path) ? name : path;
}

interface PatchTold {
  changes: FileChange[];
  /** Whole files that it made or removed, where they are sensitive ones. */
  withheld: string | undefined;
}

/**
 * Codex's `changes` map, shared by `patch_apply_end` and `FileChange` items: path to
 * `{type: 'add' | 'delete', content}` or `{type: 'update', unified_diff, move_path}`, where a move
 * is keyed by its source path.
 */
function fileChangesFrom(raw: unknown, applied: boolean): PatchTold {
  const changes: FileChange[] = [];
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(asObject(raw) ?? {})) {
    const c = asObject(value);
    if (!c) continue;
    const path = changedPath(name);
    const kind = asString(c.type);
    if (kind === 'add' || kind === 'delete') {
      const content = asString(c.content) ?? '';
      const lines = countLines(content);
      withheld.push(ofSensitiveFile(path, content) ?? '');
      changes.push({
        path,
        change: kind,
        linesAdded: kind === 'add' ? lines : 0,
        linesRemoved: kind === 'delete' ? lines : 0,
        applied,
      });
      continue;
    }
    const hunks = hunksFromUnifiedDiff(asString(c.unified_diff) ?? '');
    let added = 0;
    let removed = 0;
    for (const h of hunks)
      for (const l of h.lines)
        if (l.startsWith('+')) added++;
        else if (l.startsWith('-')) removed++;
    const moved = asString(c.move_path);
    const movedTo = moved && changedPath(moved);
    changes.push({
      path: movedTo ?? path,
      change: movedTo ? 'move' : 'update',
      movedFrom: movedTo ? path : undefined,
      hunks: hunks.length ? hunks : undefined,
      linesAdded: added,
      linesRemoved: removed,
      applied,
    });
  }
  return { changes, withheld: withheld.join('\n').trim() || undefined };
}

/**
 * Codex builds from 0.149 on, prereleases included, record every process a code cell starts as a
 * `CommandExecution` item. Builds from 0.144 already write `item_completed` records, but only for
 * file changes: their code cells run commands that no item records, so there the cell is still the
 * only record of its commands.
 */
export function writesCommandItems(version: unknown): boolean {
  const match = typeof version === 'string' ? /^(\d+)\.(\d+)\.\d+/.exec(version) : null;
  if (!match) return false;
  const major = Number(match[1]);
  return major > 0 || Number(match[2]) >= 149;
}

/**
 * The record's own time bounds the item's: a start or end after it, or one no date can hold, is not
 * used, so an item cannot date a session into the future or fail the record.
 */
function timesOf(item: Record<string, unknown>, p: Record<string, unknown>, base: BaseFn): Times {
  const recorded = Date.parse(base('').ts);
  const at = (field: unknown) =>
    typeof field === 'number' && Number.isFinite(field) && field >= 0 && field <= recorded
      ? new Date(field).toISOString()
      : undefined;
  const started = at(p.started_at_ms);
  const completed = at(p.completed_at_ms);
  const durationMs =
    started && completed ? Date.parse(completed) - Date.parse(started) : durationOf(item.duration);
  return {
    started,
    durationMs: durationMs === undefined || durationMs < 0 ? undefined : durationMs,
  };
}

const outputOf = (item: Record<string, unknown>) =>
  asString(item.aggregated_output) ?? asString(item.stdout) ?? '';

function durationOf(value: unknown): number | undefined {
  const d = asObject(value);
  const secs = d?.secs;
  const nanos = d?.nanos;
  if (typeof secs !== 'number' || typeof nanos !== 'number') return undefined;
  return Math.round(secs * 1000 + nanos / 1e6);
}

/** What Codex says when it refuses a patch without trying it, or nothing. */
function patchRefusal(output: string): string | undefined {
  const text = (asString(asObject(safeJson(output))?.output) ?? output).trim();
  return /^(?:apply_patch verification failed|Failed to parse apply_patch|patch rejected)/i.test(
    text,
  )
    ? text
    : undefined;
}

/**
 * The command a `CommandExecution` item ran, in the form a code cell's script names it: the
 * argument of a `sh -c` or `sh -lc` wrapper, otherwise the argument vector joined by spaces.
 */
function shellCommand(argv: unknown): string | undefined {
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string')) return undefined;
  const [shell, flag, script] = argv as string[];
  if (argv.length === 3 && /(^|\/)(ba|z|da|k)?sh$/.test(shell ?? '') && /^-l?c$/.test(flag ?? ''))
    return script;
  return argv.length ? argv.join(' ') : undefined;
}

function recordHash(line: string): string {
  return `sha256:${createHash('sha256').update(line).digest('hex')}`;
}

/** The texts of an item, each in a part of its own or as it is. */
function textsOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((part) => asString(part) ?? asString(asObject(part)?.text) ?? '');
}

function outputText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map((b) => asString(asObject(b)?.text) ?? '').join('');
  return '';
}

function sourceLabel(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  const o = asObject(v);
  if (!o) return undefined;
  return Object.keys(o)[0];
}

export type { ExitStatus };
