import { createHash } from 'node:crypto';
import type { RecordParser, RecordParserContext } from '@salidium/adapter-kit';
import {
  asObject,
  asString,
  excerpt,
  normalizeProviderTimestamp,
  ofSensitiveFile,
  safeJson,
} from '@salidium/adapter-kit';
import { createRedactor, inFolder, KnownValues, redactEvent, SUPPRESSED } from '@salidium/core';
import {
  type CanonicalEvent,
  type EventSource,
  makeEventId,
  type PlanItem,
  type ToolResult,
} from '@salidium/protocol';
import { isMachineNotice, isStopNotice, promptIn, readTaskNotice, typedLine } from './prompts.ts';
import {
  CUT,
  mapPlanUpdate,
  mapToolInput,
  mapToolResult,
  parseFailure,
  parseTaskSnapshotItems,
  printedSoFar,
  ranIn,
  wentOn,
} from './toolMapping.ts';
import { secretsShown } from './typedSecrets.ts';
import { withoutTypedSecret } from './typedWords.ts';

/** The request to which a line belongs. `typed`: the command of the person behind which it stands. */
interface OfRequest {
  promptId?: string;
  turnId?: string;
  typed?: string | number;
}

type ToolEvent<Kind extends CanonicalEvent['kind']> = Extract<CanonicalEvent, { kind: Kind }>;

/** A command that the person ran with `!`, as its two lines tell it. */
interface Typed {
  recordId: string | number;
  /** The turn that it is a step of, when the agent was not asked about it. */
  stepOf: string | undefined;
  command: string;
  words: string;
  /** What was left out of the command because it can be a secret. */
  secrets?: string[];
  /** All that is hidden in it, once a title asked for that. */
  hidden?: string[];
  /** The ids that it has as a request, and the line from which it went on. */
  promptId: string;
  turnId: string | undefined;
  from: string | undefined;
  cwd: string | undefined;
  ts: string;
  source: EventSource;
  printed?: { text: string; secrets?: string[]; ts: string; source: EventSource };
}

/** A request with the line from which it goes on, and the turn to which that line belongs. */
interface Asked {
  turnId: string;
  from: string;
  after: string | undefined;
}

/** So many lines back it is known to which request a line belongs. */
const KNOWN_LINES = 10_000;

/** A message of an answer, as far as it is read, and the ids of its events. */
interface AnswerPart {
  id: string | undefined;
  texts: string[];
  events: string[];
}

/**
 * Parses Claude Code session transcript JSONL (`~/.claude/projects/<slug>/<sessionId>.jsonl` and
 * subagent files under `<sessionId>/subagents/`). The format is internal to Claude Code and may
 * change between releases; this parser is deliberately tolerant: unknown record types are
 * ignored, malformed lines become `ingest.warning` events, and every field access is guarded.
 *
 * Transcript records carry their own event ids and source fingerprints so lower-fidelity hooks
 * can be retained without winning reconciliation or pointing evidence at a rewritten line.
 */
export class ClaudeCodeTranscriptParser implements RecordParser {
  private readonly ctx: RecordParserContext;
  private readonly calls = new Map<
    string,
    { toolName: string; input: unknown; agentId?: string; turnId?: string }
  >();
  private readonly taskStatuses = new Map<string, PlanItem['status']>();
  private lastReminderSignature: string | undefined;
  /** The prompt id of the newest request, as its record has it. Ids of events are made of it. */
  private currentPromptId: string | undefined;
  /** The turn of that request, which can have another name. */
  private currentTurnId: string | undefined;
  /** The newest usage already emitted, so an unchanged repeat of it can be dropped (see below). */
  private lastUsage: { messageId: string; figures: string } | undefined;
  /** The folder of the record being read, where its commands start. */
  private cwd: string | undefined;
  private sessionStarted = false;
  private modelSeen: string | undefined;
  private lastBranch: string | undefined;
  private lastTitle: string | undefined;
  /** The person's own name for the session. A generated one does not replace it. */
  private named = false;
  private lastTs: string | undefined;
  /** The messages of the newest answer: more than one when it was cut at its limit and went on. */
  private answer: AnswerPart[] = [];
  /** The turn whose answer was cut last, as long as nothing else followed. */
  private cutIn: string | undefined;
  /** Calls that came back before their work was done, by call id. */
  private readonly inBackground = new Map<
    string,
    { toolName: string; agentId?: string; turnId?: string; printed: string }
  >();
  /** The helpers that a call of this file started or sent on, each with the turn of the last one. */
  private readonly helpers = new Map<string, string | undefined>();
  /** The short ids that are given already. */
  private readonly shortIds = new Set<string>();
  /** The requests that the beginning of a record names, as far as they have not come yet. */
  private snapshotsOf: string[] = [];
  /** What the person ran, as long as nobody knows whether the agent was asked about it. */
  private readonly typed = new Map<string | number, Typed>();
  private lastTyped: string | number = '';
  /** Whether a line of this record that begins a turn counts it. */
  private countsTurns = false;
  /** The requests that go on from each line, without those that were taken back. */
  private readonly askedFrom = new Map<string, Map<string, Asked>>();
  /** The same by the turn to which that line belongs. */
  private readonly askedAfter = new Map<string, Map<string, Asked>>();
  private readonly takenBack = new Map<string, Asked>();
  /** What the person asked or ran last. */
  private newest: { recordId: string | number; from: string; turnId?: string } | undefined;
  /** The request to which each of the last lines belongs. */
  private readonly requestOf = new Map<string, OfRequest>();

  constructor(ctx: RecordParserContext) {
    this.ctx = ctx;
  }

  parseRecord(line: string, lineNo: number): CanonicalEvent[] {
    const trimmed = line.trim();
    if (!trimmed) return [];
    const record = asObject(safeJson(trimmed));
    if (!record)
      return [
        this.warning(lineNo, 'malformed-record', `line ${lineNo} is not a JSON object`, trimmed),
      ];
    const type = asString(record.type);
    const own = normalizeProviderTimestamp(record.timestamp);
    const kept = type === 'file-history-snapshot' ? asString(record.messageId) : undefined;
    // Those of two terminals that ask at the same moment come later, and they are no copy.
    if (kept && !this.currentPromptId) this.snapshotsOf.push(kept);
    // A name given with /rename is written without an instant: it was given after the record before.
    // So is the mark that the person went back, which stands behind the request that they made then.
    const wentBack = type === 'last-prompt' && record.explicit === true;
    const ts = own ?? (type === 'custom-title' || wentBack ? this.lastTs : undefined);
    this.lastTs = own ?? this.lastTs;
    if (!ts)
      if (type !== 'user' && type !== 'assistant' && type !== 'system')
        // Claude writes bookkeeping records such as generated titles and file snapshots without
        // an instant. They cannot be placed in canonical history, but they are valid provider data,
        // not a permanent malformed-record warning. Only record families Salidium interprets require
        // a timestamp.
        return [];
      else
        return [
          this.warning(
            lineNo,
            'malformed-record',
            typeof record.timestamp === 'string'
              ? `line ${lineNo} has an invalid RFC 3339 timestamp`
              : `line ${lineNo} has no timestamp`,
            trimmed,
          ),
        ];
    const source: EventSource = {
      provider: 'claude-code',
      channel: 'transcript',
      version: asString(record.version),
      ref: {
        path: this.ctx.path,
        line: lineNo,
        recordId: asString(record.uuid),
        recordHash: recordHash(trimmed),
      },
    };
    const agentId = this.ctx.agentId ?? asString(record.agentId);
    const events: CanonicalEvent[] = [];

    this.cwd = asString(record.cwd);
    if (!this.sessionStarted && asString(record.cwd)) {
      this.sessionStarted = true;
      this.lastBranch = asString(record.gitBranch);
      if (!agentId) {
        events.push({
          ...this.base(
            makeEventId(this.ctx.sessionId, 'session', 'start', 'transcript'),
            ts,
            source,
          ),
          kind: 'session.started',
          cwd: asString(record.cwd) ?? '',
          entrypoint: asString(record.entrypoint),
          gitBranch: this.lastBranch,
          transcriptPath: this.ctx.path,
        });
      } else {
        events.push({
          ...this.base(makeEventId(this.ctx.sessionId, 'subagent', agentId, 'start'), ts, source),
          turnId: asString(record.promptId),
          kind: 'subagent.started',
          subagentId: agentId,
          transcriptPath: this.ctx.path,
        });
      }
    }
    if (!agentId) {
      const branch = asString(record.gitBranch);
      if (branch && branch !== this.lastBranch) {
        this.lastBranch = branch;
        events.push({
          ...this.base(
            makeEventId(this.ctx.sessionId, 'session', 'branch', branch, lineNo),
            ts,
            source,
          ),
          kind: 'session.updated',
          gitBranch: branch,
        });
      }
    }

    const isOwn = !agentId && record.isSidechain !== true;
    const isSpoken = type === 'user' || type === 'assistant';
    if (isOwn && isSpoken) events.push(...this.goesOn(record, ts, source));

    // A session opened again repeats its opening events, which are stored already.
    const opening = events.length;
    switch (type) {
      case 'user':
        events.push(...this.parseUser(record, ts, source, agentId, lineNo));
        break;
      case 'assistant':
        events.push(...this.parseAssistant(record, ts, source, agentId));
        break;
      case 'system':
        events.push(...this.parseSystem(record, ts, source, agentId));
        break;
      case 'attachment':
        events.push(...this.parseAttachment(record, ts, source, agentId, lineNo));
        break;
      case 'custom-title':
      case 'ai-title': {
        if (type === 'custom-title') this.named = true;
        else if (this.named) break;
        const title = asString(record.customTitle) ?? asString(record.aiTitle);
        if (title && !agentId && title !== this.lastTitle) {
          this.lastTitle = title;
          events.push({
            ...this.base(makeEventId(this.ctx.sessionId, 'session', 'title', lineNo), ts, source),
            kind: 'session.updated',
            title,
            secrets: this.hiddenInHeld(),
          });
        }
        break;
      }
      case 'last-prompt':
        if (wentBack && !agentId) events.push(...this.takesBack(ts, source));
        break;
      default:
        // mode, permission-mode, pr-link, file-history-*, bridge-session, session-owner,
        // data-flow-records, ...
        break;
    }
    const uuid = asString(record.uuid);
    // A line of the program itself can stand before the one that it belongs to.
    const request = isSpoken
      ? {
          ...{ promptId: this.currentPromptId, turnId: this.currentTurnId },
          typed: this.typed.has(uuid ?? '') ? uuid : this.typedBefore(record)?.recordId,
        }
      : this.requestBefore(record);
    if (isOwn && uuid && request) {
      const [first = ''] = this.requestOf.size < KNOWN_LINES ? [] : this.requestOf.keys();
      this.requestOf.delete(first);
      this.requestOf.set(uuid, request);
    }
    if (events.length === opening && !agentId && this.sessionStarted && isUse(record, type))
      events.push({
        ...this.base(
          makeEventId(this.ctx.sessionId, 'session', 'used', asString(record.uuid) ?? lineNo),
          ts,
          source,
        ),
        kind: 'session.updated',
      });
    return events;
  }

  private base(id: string, ts: string, source: EventSource) {
    const { sessionId } = this.ctx;
    return { id, sessionId, ts, tsSource: 'provider' as const, source, folder: this.cwd };
  }

  private warning(
    lineNo: number,
    code: 'malformed-record' | 'unsupported-record',
    detail: string,
    raw?: string,
  ): CanonicalEvent {
    return {
      ...this.base(
        makeEventId(this.ctx.sessionId, 'ingest', 'warning', this.ctx.agentId ?? 'main', lineNo),
        this.ctx.observedAt,
        {
          provider: 'claude-code',
          channel: 'transcript',
          ref: {
            path: this.ctx.path,
            line: lineNo,
            recordHash: raw ? recordHash(raw) : undefined,
          },
        },
      ),
      tsSource: 'ingest',
      kind: 'ingest.warning',
      code,
      detail,
    };
  }

  private parseUser(
    record: Record<string, unknown>,
    ts: string,
    source: EventSource,
    agentId: string | undefined,
    lineNo: number,
  ): CanonicalEvent[] {
    const message = asObject(record.message);
    if (!message) return [];
    const content = message.content;
    const promptId = asString(record.promptId);
    this.countsTurns ||= record.turnPosition !== undefined;
    const typed =
      typeof content === 'string' && !agentId && isMachineNotice(content, record.origin)
        ? typedLine(content.trim())
        : undefined;
    if (typed) return this.parseTyped(typed, record, ts, source, lineNo);
    const isStop = isStopNotice(contentText(content), record.origin);
    // Only an answer can be stopped. Before anything else that a person does there was none.
    const events =
      agentId || record.isMeta === true ? [] : this.typedEvents(this.typedBefore(record), isStop);
    const named = this.turnNamedBy(record, promptId);
    if (named) this.currentTurnId = named;
    if (promptId) this.currentPromptId = promptId;
    const turnId = this.currentTurnId;

    // Tool results.
    if (Array.isArray(content)) {
      let sawToolResult = false;
      for (const block of content) {
        const b = asObject(block);
        if (b?.type !== 'tool_result') continue;
        sawToolResult = true;
        const callId = asString(b.tool_use_id);
        if (!callId) continue;
        const call = this.calls.get(callId);
        const toolName = call?.toolName ?? 'unknown';
        const text = contentText(b.content);
        const isError = b.is_error === true;
        const structured = record.toolUseResult;
        const durationMs = undefined;
        if (
          isError ||
          (typeof structured === 'string' && /^(Error:|<tool_use_error>)/.test(structured))
        ) {
          const rawError =
            typeof structured === 'string'
              ? structured
              : text || asString(asObject(structured)?.stderr) || '';
          const said = withoutTypedSecret(rawError, asObject(call?.input)?.questions);
          const callInput = asObject(call?.input);
          const targetPath = asString(callInput?.file_path) ?? asString(callInput?.notebook_path);
          const withheld =
            targetPath !== undefined
              ? inFolder(this.cwd, () => ofSensitiveFile(targetPath, said.text))
              : undefined;
          events.push({
            ...this.base(makeEventId(this.ctx.sessionId, 'tool', callId, 'failed'), ts, source),
            agentId,
            turnId: call?.turnId ?? turnId,
            kind: 'tool.failed',
            callId,
            toolName,
            ...parseFailure(said.text, toolName, record),
            durationMs,
            secrets: said.secrets,
            withheld,
          });
        } else {
          const mapped = inFolder(this.cwd, () =>
            mapToolResult(toolName, call?.input, structured, text),
          );
          const sentOn = toolName === 'SendMessage' ? resumedBy(structured) : undefined;
          const helper = mapped.result.kind === 'subagent' ? mapped.result.agentId : sentOn;
          if (helper) this.helpers.set(helper, call?.turnId ?? turnId);
          if (sentOn)
            events.push({
              ...this.base(
                makeEventId(this.ctx.sessionId, 'subagent', sentOn, 'start', callId),
                ts,
                source,
              ),
              turnId: call?.turnId ?? turnId,
              kind: 'subagent.started',
              subagentId: sentOn,
            });
          if (runsOn(mapped.result, structured, text))
            this.inBackground.set(callId, {
              toolName,
              agentId,
              turnId: call?.turnId ?? turnId,
              printed:
                mapped.result.kind === 'command' ? printedSoFar(mapped.result.outputExcerpt) : '',
            });
          events.push({
            ...this.base(makeEventId(this.ctx.sessionId, 'tool', callId, 'result'), ts, source),
            agentId,
            turnId: call?.turnId ?? turnId,
            kind: 'tool.completed',
            callId,
            toolName,
            result: mapped.result,
            isError: false,
            durationMs,
            secrets: mapped.secrets,
            withheld: mapped.withheld,
          });
          const plan = mapPlanUpdate(toolName, call?.input, structured, (id) =>
            this.taskStatuses.get(id),
          );
          if (plan && plan.items.length > 0 && !agentId) {
            this.recordPlanItems(plan.mode, plan.items);
            this.lastReminderSignature = undefined;
            events.push({
              ...this.base(makeEventId(this.ctx.sessionId, 'plan', callId), ts, source),
              agentId,
              turnId: call?.turnId ?? turnId,
              kind: 'plan.updated',
              mode: plan.mode,
              items: plan.items,
              ...(plan.explanation ? { explanation: plan.explanation } : {}),
            });
          }
        }
        this.calls.delete(callId);
      }
      if (sawToolResult) {
        // Beside a result stands what the person wrote while allowing the call. Without a person who
        // decided, it can be words of the program.
        const by = asString(asObject(record.permissionDecision)?.source);
        const texts = content.filter((block) => asObject(block)?.type === 'text');
        if (!agentId && by?.startsWith('user_'))
          events.push(...this.added(contentText(texts), record, ts, source, lineNo));
        return events;
      }
    }

    // A human prompt (string content, or text blocks without tool results).
    if (
      record.isMeta === true ||
      record.isCompactSummary === true ||
      record.isVisibleInTranscriptOnly === true
    )
      return events;
    const text =
      typeof content === 'string' ? content : Array.isArray(content) ? contentText(content) : '';
    if (!text.trim()) return events;
    if (isMachineNotice(text, record.origin)) return this.noticeEvents(text, ts, source, lineNo);
    // The "prompts" of a subagent are the parent's delegation, not user turns.
    if (agentId || record.isSidechain === true) return events;
    const recordId = asString(record.uuid) ?? lineNo;
    if (isStop) {
      if (this.currentPromptId) {
        events.push({
          ...this.base(this.ownId(recordId, 'turn', this.currentPromptId, 'end'), ts, source),
          turnId,
          kind: 'turn.ended',
          outcome: 'interrupted',
        });
      }
      return events;
    }
    if (/<local-command-stdout>|<local-command-caveat>/.test(text)) return events;
    const prompt = promptIn(text);
    if (!prompt) return events;
    // A record without a prompt id is a request of its own, not the one before it again.
    const id = promptId ?? `line${lineNo}`;
    this.currentPromptId = id;
    if (!promptId) this.currentTurnId = id;
    const ex = excerpt(prompt, 4000, 1000);
    const from = lineBefore(record.parentUuid);
    // Where the person went back behind a command that had ended, the agent was not asked about it.
    const left = this.typed.size && from !== undefined ? this.branchAt(from) : [];
    for (const one of this.typed.values()) {
      const isBack = one.from === from || left.some(({ turnId }) => turnId === one.stepOf);
      if (one.printed && isBack) events.push(...this.typedEvents(one, false));
    }
    if (from !== undefined) {
      this.newest = { recordId, from };
      this.isAsked(recordId, from, this.currentTurnId ?? id);
    }
    events.push({
      ...this.base(this.ownId(recordId, 'turn', id, 'start'), ts, source),
      turnId: this.currentTurnId,
      kind: 'turn.started',
      prompt: ex.text,
      promptTruncated: ex.truncated || undefined,
    });
    return events;
  }

  private requestBefore({ parentUuid }: Record<string, unknown>): OfRequest | undefined {
    return this.requestOf.get(asString(parentUuid) ?? '');
  }

  /**
   * The command of the person behind which a line stands. The lines of another terminal and those of
   * a step at which the agent still was can stand between. Where no line is known before it, it is
   * the newest.
   */
  private typedBefore(record: Record<string, unknown>): Typed | undefined {
    const before = this.requestBefore(record);
    return this.typed.get(before ? (before.typed ?? '') : this.lastTyped);
  }

  /**
   * Goes back to the request to which a line belongs. A session can be open in two terminals, and then
   * the lines of both stand in one record, each behind the line from which it goes on. A request that
   * was taken back in one of them stands again where the other one goes on from it.
   */
  private goesOn(
    { parentUuid, promptId, uuid }: Record<string, unknown>,
    ts: string,
    source: EventSource,
  ): CanonicalEvent[] {
    const request = this.requestBefore({ parentUuid });
    if (!request?.turnId) return [];
    if (!promptId || promptId === request.promptId) {
      this.currentPromptId = request.promptId;
      this.currentTurnId = request.turnId;
    }
    const wentOn: string[] = [];
    let back = this.takenBack.get(request.turnId);
    while (back) {
      wentOn.push(back.turnId);
      this.takenBack.delete(back.turnId);
      this.stands(back);
      back = this.takenBack.get(back.after ?? '');
    }
    if (!wentOn.length) return [];
    const id = makeEventId(this.ctx.sessionId, 'session', 'went-on', asString(uuid) ?? ts);
    return [{ ...this.base(id, ts, source), kind: 'session.updated', wentOn }];
  }

  /** Notes that a request stands behind a line. */
  private isAsked(recordId: string | number, from: string, turnId: string): void {
    if (this.newest?.recordId === recordId) this.newest.turnId = turnId;
    this.stands({ turnId, from, after: this.requestOf.get(from)?.turnId });
  }

  private stands(one: Asked): void {
    for (const [all, at] of [
      [this.askedFrom, one.from],
      [this.askedAfter, one.after],
    ] as const) {
      if (at === undefined) continue;
      const beside = all.get(at) ?? new Map<string, Asked>();
      all.set(at, beside.set(one.turnId, one));
    }
  }

  /**
   * The requests that stand behind a line, each on the one before it. None where more than one goes on
   * from there: a second terminal has the session open too, and nobody knows which of them is whose.
   * `but`: a request that is not looked for.
   */
  private branchAt(from: string, but?: string): Asked[] {
    const branch = new Map<string, Asked>();
    let next = this.askedFrom.get(from);
    while (next) {
      const isBeside = but !== undefined && next.has(but);
      if (next.size - (isBeside ? 1 : 0) > 1) return [];
      const one = [...next.values()].find(({ turnId }) => turnId !== but && !branch.has(turnId));
      if (!one) break;
      branch.set(one.turnId, one);
      next = this.askedAfter.get(one.turnId);
    }
    return [...branch.values()];
  }

  /**
   * What the person took back with their newest request: those that stood behind the line from which
   * it goes on. That line alone does not tell it, because another terminal can have asked from there.
   */
  private takesBack(ts: string, source: EventSource): CanonicalEvent[] {
    if (!this.newest) return [];
    const { recordId, from, turnId } = this.newest;
    const branch = this.branchAt(from, turnId);
    if (!branch.length) return [];
    for (const one of branch) {
      this.askedFrom.get(one.from)?.delete(one.turnId);
      this.askedAfter.get(one.after ?? '')?.delete(one.turnId);
      this.takenBack.set(one.turnId, one);
    }
    const id = makeEventId(this.ctx.sessionId, 'session', 'took-back', recordId);
    const takesBack = branch.map((one) => one.turnId);
    return [{ ...this.base(id, ts, source), kind: 'session.updated', takesBack }];
  }

  /**
   * One of the two lines of a command that the person ran with `!`. Newer versions ask the agent about
   * it at once, and then a turn begins with the line of its output. Older ones do not count turns:
   * there only what comes next tells it.
   */
  private parseTyped(
    typed: NonNullable<ReturnType<typeof typedLine>>,
    record: Record<string, unknown>,
    ts: string,
    source: EventSource,
    lineNo: number,
  ): CanonicalEvent[] {
    const known = this.typedBefore(record);
    const request = this.requestBefore(record);
    if (request) {
      this.currentPromptId = request.promptId;
      this.currentTurnId = request.turnId;
    }
    if ('command' in typed) {
      const before = this.typedEvents(known, false);
      const promptId = asString(record.promptId);
      const line = `line${lineNo}`;
      const recordId = asString(record.uuid) ?? lineNo;
      const from = lineBefore(record.parentUuid);
      this.lastTyped = recordId;
      this.typed.set(recordId, {
        ...typed,
        ...{ recordId, cwd: this.cwd, ts, source, stepOf: this.currentTurnId, from },
        promptId: promptId ?? line,
        turnId: promptId ? this.turnNamedBy(record, promptId) : line,
      });
      if (from !== undefined) this.newest = { recordId, from };
      return before;
    }
    // Without the line before it nobody knows which command printed this.
    if (!known) return [];
    const secrets = known.secrets ? [] : secretsShown(known.command, typed.printed);
    const text = secrets && typed.printed.trim() ? SUPPRESSED : typed.printed;
    known.printed = { text, ts, source, ...(secrets ? { secrets } : {}) };
    known.hidden = undefined;
    known.turnId = asString(record.turnPromptId) ?? known.turnId;
    if (record.turnPosition !== undefined) return this.typedEvents(known, true);
    return this.countsTurns ? this.typedEvents(known, false) : [];
  }

  /** Flushes any buffered typed `!` command when the end of a legacy transcript is reached. */
  flush(): CanonicalEvent[] {
    return [...this.typed.values()].flatMap((typed) => this.typedEvents(typed, false));
  }

  /**
   * What the person ran. When the agent was asked about it, it is a request of its own. Else it is a
   * step behind the request before.
   */
  private typedEvents(typed: Typed | undefined, isRequest: boolean): CanonicalEvent[] {
    if (!typed) return [];
    this.typed.delete(typed.recordId);
    if (isRequest) {
      this.currentPromptId = typed.promptId;
      this.currentTurnId = typed.turnId ?? this.currentTurnId;
      if (typed.from !== undefined)
        this.isAsked(typed.recordId, typed.from, this.currentTurnId ?? typed.promptId);
    }
    const events = this.stepOf(typed, isRequest ? this.currentTurnId : typed.stepOf);
    if (!isRequest) return events;
    const words = excerpt(typed.words, 4000, 1000);
    return [
      {
        ...this.base(
          this.ownId(typed.recordId, 'turn', typed.promptId, 'start'),
          typed.ts,
          typed.source,
        ),
        turnId: this.currentTurnId,
        kind: 'turn.started',
        prompt: words.text,
        promptTruncated: words.truncated || undefined,
      },
      ...events,
    ];
  }

  /**
   * What is hidden in the commands that wait for the line that tells whether the agent was asked about
   * them. A title can stand before that line and name it.
   */
  private hiddenInHeld(): string[] | undefined {
    const hidden = [...this.typed.values()].flatMap((typed) => {
      typed.hidden ??= this.hiddenIn(typed);
      return typed.hidden;
    });
    return hidden.length ? hidden : undefined;
  }

  private hiddenIn(typed: Typed): string[] {
    const known = new KnownValues();
    const redactor = createRedactor(0, known);
    const [called, ended] = this.stepOf(typed, undefined);
    redactEvent(called, redactor);
    redactEvent(ended, redactor, {
      commandForCall: () => typed.command,
      inputForCall: () => called.input,
    });
    return known.newest(known.size);
  }

  /** The call of a command that the person ran, and its end. */
  private stepOf(
    typed: Typed,
    turnId: string | undefined,
  ): [ToolEvent<'tool.called'>, ToolEvent<'tool.completed'>] {
    const { recordId, ts, source } = typed;
    const printed: NonNullable<Typed['printed']> = typed.printed ?? { text: '', ts, source };
    const callId = `typed:${recordId}`;
    const sid = this.ctx.sessionId;
    const call = { turnId, callId, toolName: 'Bash' };
    const { input, title } = mapToolInput('Bash', { command: typed.command });
    const output = excerpt(printed.text);
    return [
      {
        ...this.base(makeEventId(sid, 'tool', callId, 'call'), ts, source),
        ...call,
        kind: 'tool.called',
        input: ranIn(input, typed.cwd),
        title,
        byPerson: true,
        secrets: typed.secrets,
      },
      {
        ...this.base(makeEventId(sid, 'tool', callId, 'result'), printed.ts, printed.source),
        ...call,
        secrets: printed.secrets,
        kind: 'tool.completed',
        result: {
          kind: 'command',
          exit: { observation: 'unknown' },
          outputExcerpt: output.text,
          outputChars: printed.text.length,
          truncated: output.truncated || CUT.test(printed.text),
        },
        isError: false,
      },
    ];
  }

  private parseAssistant(
    record: Record<string, unknown>,
    ts: string,
    source: EventSource,
    agentId: string | undefined,
  ): CanonicalEvent[] {
    const message = asObject(record.message);
    if (!message) return [];
    const events =
      agentId || record.isSidechain === true
        ? []
        : this.typedEvents(this.typedBefore(record), true);
    const uuid = asString(record.uuid) ?? `l${source.ref?.line ?? 0}`;
    const promptId = this.currentPromptId;
    const turnId = this.currentTurnId;
    // API error records can carry empty usage objects and a placeholder model. They are not
    // completed model responses, so do not treat their counters or error text as ordinary assistant
    // evidence. They do say that the turn ended here, which only a hook says otherwise.
    if (record.isApiErrorMessage === true) {
      if (agentId || !promptId) return events;
      return [
        ...events,
        {
          // An id of its own: the agent may go on, and then the turn ends once more.
          ...this.base(
            makeEventId(this.ctx.sessionId, 'turn', promptId, 'error', uuid),
            ts,
            source,
          ),
          turnId,
          kind: 'turn.ended',
          outcome: 'failed',
          error: excerpt(contentText(message.content).trim() || 'API error', 300, 0).text,
        },
      ];
    }
    const model = asString(message.model);
    // Words of the program: "No response requested." when a session goes on after it was cut.
    if (model === '<synthetic>') return events;
    if (model && model !== this.modelSeen && !agentId) {
      this.modelSeen = model;
      events.push({
        // With the record, so that going back to an earlier model is an event of its own.
        ...this.base(makeEventId(this.ctx.sessionId, 'session', 'model', model, uuid), ts, source),
        kind: 'session.updated',
        model,
      });
    }
    events.push(...this.usageEvents(message, ts, source, agentId, uuid, model));
    const content = Array.isArray(message.content) ? message.content : [];
    const texts: string[] = [];
    const said: string[] = [];
    content.forEach((block, i) => {
      const b = asObject(block);
      if (!b) return;
      switch (b.type) {
        case 'text': {
          const text = asString(b.text) ?? '';
          if (!text.trim()) return;
          texts.push(text);
          const id = makeEventId(this.ctx.sessionId, 'msg', uuid, i);
          said.push(id);
          const ex = excerpt(text, 6000, 2000);
          events.push({
            ...this.base(id, ts, source),
            agentId,
            turnId,
            kind: 'agent.message',
            text: ex.text,
            truncated: ex.truncated || undefined,
            phase: 'commentary',
            messageId: asString(message.id),
          });
          return;
        }
        case 'tool_use': {
          const callId = asString(b.id);
          const toolName = asString(b.name) ?? 'unknown';
          if (!callId) return;
          // What was said before a step is no part of the answer.
          if (!agentId) this.cutIn = undefined;
          const mapped = inFolder(this.cwd, () => mapToolInput(toolName, b.input));
          this.calls.set(callId, { toolName, input: b.input, agentId, turnId });
          events.push({
            ...this.base(makeEventId(this.ctx.sessionId, 'tool', callId, 'call'), ts, source),
            agentId,
            turnId,
            kind: 'tool.called',
            callId,
            toolName,
            input: ranIn(mapped.input, this.cwd),
            title: mapped.title,
            withheld: mapped.withheld,
          });
          return;
        }
        default:
          return; // thinking, redacted_thinking, server_tool_use, ...
      }
    });
    const isCut = message.stop_reason === 'max_tokens';
    if ((isCut || message.stop_reason === 'end_turn') && !agentId && promptId) {
      // Claude Code writes each content block of the final message as its own record, all
      // stamped end_turn, and each gets its own event id. The reducer ends the turn on the first
      // and keeps the longest account, so each brings all that the message has said so far.
      const id = asString(message.id);
      let part = this.answer.at(-1);
      if (!part || id === undefined || id !== part.id) {
        if (this.cutIn === undefined || this.cutIn !== turnId) this.answer = [];
        part = { id, texts: [], events: [] };
        this.answer.push(part);
      }
      part.texts.push(...texts);
      part.events.push(...said);
      this.cutIn = isCut ? turnId : undefined;
      if (isCut) return events;
      // One that was cut goes on in the middle of a word.
      const last = this.answer.map(({ texts }) => texts.join('\n\n')).join('');
      const ex = excerpt(last, 6000, 2000);
      events.push({
        ...this.base(makeEventId(this.ctx.sessionId, 'turn', promptId, 'end', uuid), ts, source),
        turnId,
        kind: 'turn.ended',
        outcome: 'completed',
        lastMessage: last ? ex.text : undefined,
        parts: this.answer.length > 1 ? this.answer.flatMap(({ events }) => events) : undefined,
      });
    }
    return events;
  }

  /**
   * What the API response this record belongs to consumed.
   *
   * Claude Code writes one record per content block and stamps the whole response's usage onto
   * every one of them, so the id is the record's. It is deterministic and unique, so a re-ingest
   * regenerates exactly this set, while `messageId` names the response, and the reducer replaces
   * per response rather than adding. Keying the id on the message id instead would look tidier and
   * be wrong: the store inserts events OR IGNORE, so the first write would win and keep an early
   * partial snapshot.
   *
   * A record whose usage is identical to the one just emitted is dropped. That is not an
   * optimisation the reducer needs, because replacing is idempotent. It is a volume decision. What
   * makes the drop safe is one layer up: `TranscriptTailer` only ever hands a parser byte 0. A file whose size and inode
   * still match its cursor is skipped without being parsed at all, and every other path resets the
   * offset to zero and builds a fresh parser, so this slot is always continuous from the file's
   * first record and a re-ingest regenerates exactly the ids the store already holds. Resume a
   * parser mid-file and the arithmetic moves instead: the records this slot would have dropped are
   * emitted under ids nobody has seen, and the reducer's per-lane memory has long left their
   * response, so they add a second time rather than replacing. A mid-file restart can therefore
   * overcount response usage unless the parser's identity remains stable.
   */
  private usageEvents(
    message: Record<string, unknown>,
    ts: string,
    source: EventSource,
    agentId: string | undefined,
    uuid: string,
    model: string | undefined,
  ): CanonicalEvent[] {
    const usage = asObject(message.usage);
    if (!usage) return [];
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
    const inputTokens = num(usage.input_tokens);
    const outputTokens = num(usage.output_tokens);
    const cacheReadTokens = num(usage.cache_read_input_tokens);
    const cacheWriteTokens = num(usage.cache_creation_input_tokens);
    // Without a response id every record is its own response, which is the honest reading: with
    // nothing to group by there is no evidence that two records describe one call.
    const messageId = asString(message.id) ?? uuid;
    const figures = `${inputTokens}/${outputTokens}/${cacheReadTokens}/${cacheWriteTokens}`;
    if (this.lastUsage?.messageId === messageId && this.lastUsage.figures === figures) return [];
    this.lastUsage = { messageId, figures };
    return [
      {
        ...this.base(makeEventId(this.ctx.sessionId, 'usage', uuid), ts, source),
        agentId,
        turnId: this.currentTurnId,
        kind: 'agent.usage',
        messageId,
        model,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
      },
    ];
  }

  private parseSystem(
    record: Record<string, unknown>,
    ts: string,
    source: EventSource,
    agentId: string | undefined,
  ): CanonicalEvent[] {
    const subtype = asString(record.subtype);
    if (subtype === 'compact_boundary' && !agentId) {
      const meta = asObject(record.compactMetadata);
      return [
        {
          ...this.base(
            makeEventId(this.ctx.sessionId, 'compact', asString(record.uuid) ?? ts),
            ts,
            source,
          ),
          kind: 'compaction',
          trigger: asString(meta?.trigger),
        },
      ];
    }
    if (subtype === 'api_error' && !agentId) {
      const err = asObject(record.error);
      const message = asString(err?.message) ?? asString(record.content) ?? 'API error';
      const attempt = typeof record.retryAttempt === 'number' ? record.retryAttempt : undefined;
      const max = typeof record.maxRetries === 'number' ? record.maxRetries : undefined;
      if (attempt !== undefined && max !== undefined && attempt < max) return [];
      return [
        {
          ...this.base(
            makeEventId(this.ctx.sessionId, 'notif', 'api-error', asString(record.uuid) ?? ts),
            ts,
            source,
          ),
          kind: 'notification',
          notificationType: 'api_error',
          message: excerpt(message, 300, 0).text,
        },
      ];
    }
    return [];
  }

  private parseAttachment(
    record: Record<string, unknown>,
    ts: string,
    source: EventSource,
    agentId: string | undefined,
    lineNo: number,
  ): CanonicalEvent[] {
    const attachment = asObject(record.attachment) ?? record;
    if (asString(attachment.type) === 'queued_command')
      return this.queuedMessage(attachment, record, ts, source, agentId, lineNo);
    if (agentId || asString(attachment.type) !== 'task_reminder') return [];
    const rawTasks = Array.isArray(attachment.content)
      ? attachment.content
      : Array.isArray(attachment.tasks)
        ? attachment.tasks
        : [];
    const items = parseTaskSnapshotItems(rawTasks);
    if (items.length === 0) return [];
    const signature = JSON.stringify(items);
    if (signature === this.lastReminderSignature) return [];
    this.lastReminderSignature = signature;
    this.recordPlanItems('merge', items);
    return [
      {
        ...this.base(
          makeEventId(this.ctx.sessionId, 'plan', 'reminder', asString(record.uuid) ?? lineNo),
          ts,
          source,
        ),
        turnId: this.currentTurnId,
        kind: 'plan.updated',
        mode: 'merge',
        items,
      },
    ];
  }

  /** What reached the agent while it worked: the person's next message, or a notice. */
  private queuedMessage(
    attachment: Record<string, unknown>,
    record: Record<string, unknown>,
    ts: string,
    source: EventSource,
    agentId: string | undefined,
    lineNo: number,
  ): CanonicalEvent[] {
    if (attachment.isMeta === true || record.isMeta === true) return [];
    const text = contentText(attachment.prompt);
    const mode = asString(attachment.commandMode);
    if (mode === 'task-notification' || isMachineNotice(text, attachment.origin ?? record.origin))
      return this.noticeEvents(text, ts, source, lineNo);
    if (agentId || (mode !== undefined && mode !== 'prompt')) return [];
    return this.added(text, record, ts, source, lineNo);
  }

  /** Words of the person that belong to the request at which the agent works. */
  private added(
    text: string,
    record: Record<string, unknown>,
    ts: string,
    source: EventSource,
    lineNo: number,
  ): CanonicalEvent[] {
    const prompt = promptIn(text);
    if (!prompt) return [];
    const id = this.currentPromptId ?? `line${lineNo}`;
    this.currentPromptId = id;
    this.currentTurnId ??= id;
    const ex = excerpt(prompt, 4000, 1000);
    const recordId = asString(record.uuid) ?? lineNo;
    return [
      {
        ...this.base(makeEventId(this.ctx.sessionId, 'turn', id, 'start', recordId), ts, source),
        turnId: this.currentTurnId,
        kind: 'turn.started',
        prompt: ex.text,
        promptTruncated: ex.truncated || undefined,
      },
    ];
  }

  /**
   * The id of a request or of an end, where another can have the same one. The first keeps the short
   * id, by which older stores know it, and the others are named after their own record.
   */
  private ownId(recordId: string | number, ...parts: string[]): string {
    const short = makeEventId(this.ctx.sessionId, ...parts);
    if (this.shortIds.has(short)) return makeEventId(this.ctx.sessionId, ...parts, recordId);
    this.shortIds.add(short);
    return short;
  }

  /**
   * The turn of a line in the person's place, when it is another one than before. A session that goes
   * on in a copy has one prompt id in all that was copied. A request names its turn beside it, and
   * what follows up to the next request belongs to that one.
   */
  private turnNamedBy(record: Record<string, unknown>, promptId: string | undefined) {
    return (
      asString(record.turnPromptId) ??
      this.turnInCopy(asString(record.uuid), promptId) ??
      (promptId === this.currentPromptId ? undefined : promptId)
    );
  }

  /**
   * The turn of a request in a version that does not name it. Of all requests in a copied session
   * only the last one was made there, and the hooks know it by the id that all of them have. The
   * files were kept before each request, and a copy begins with these records of all of them: so a
   * request was copied when that of a later one is there already.
   */
  private turnInCopy(recordId: string | undefined, promptId: string | undefined) {
    const at = recordId ? this.snapshotsOf.indexOf(recordId) : -1;
    if (at < 0) return undefined;
    this.snapshotsOf = this.snapshotsOf.slice(at + 1);
    return this.snapshotsOf.length ? recordId : promptId;
  }

  /** What a notice says about work that went on after its call came back. */
  private noticeEvents(
    text: string,
    ts: string,
    source: EventSource,
    lineNo: number,
  ): CanonicalEvent[] {
    const notice = readTaskNotice(text);
    const { callId, taskId } = notice;
    const call = callId ? this.inBackground.get(callId) : undefined;
    const sid = this.ctx.sessionId;
    const isLaunch = call?.toolName === 'Agent' || call?.toolName === 'Task';
    // One that was sent on reports again, under the call that did it or under the one before.
    if (taskId && (isLaunch || this.helpers.has(taskId))) {
      if (!notice.over) return [];
      const recordId = source.ref?.recordId ?? lineNo;
      const id = isLaunch
        ? this.ownId(recordId, 'subagent', taskId, 'end')
        : makeEventId(sid, 'subagent', taskId, 'end', recordId);
      return [
        {
          ...this.base(id, ts, source),
          turnId: call ? call.turnId : this.helpers.get(taskId),
          kind: 'subagent.ended',
          subagentId: taskId,
          lastMessage: notice.result ? excerpt(notice.result, 1500, 500).text : undefined,
        },
      ];
    }
    if (!callId || !call || notice.exitCode === undefined) return [];
    const base = (id: string) => ({ ...this.base(id, ts, source), turnId: call.turnId });
    this.inBackground.delete(callId);
    // The notice shows nothing of the output, and its own words can repeat the whole command. So
    // what was printed after the call came back is not known.
    const { printed } = call;
    if (notice.exitCode)
      return [
        {
          ...base(makeEventId(sid, 'tool', callId, 'failed', 'final')),
          agentId: call.agentId,
          kind: 'tool.failed',
          callId,
          toolName: call.toolName,
          errorExcerpt: [printed, `Command failed with exit code ${notice.exitCode}`]
            .filter(Boolean)
            .join('\n'),
          truncated: true,
          cause: 'error',
          exit: { code: notice.exitCode, observation: 'explicit' },
        },
      ];
    return [
      {
        ...base(makeEventId(sid, 'tool', callId, 'result', 'final')),
        agentId: call.agentId,
        kind: 'tool.completed',
        callId,
        toolName: call.toolName,
        result: {
          kind: 'command',
          exit: { code: 0, observation: 'explicit' },
          outputExcerpt: printed,
          outputChars: printed.length,
          truncated: true,
        },
        isError: false,
      },
    ];
  }

  private recordPlanItems(mode: 'replace' | 'merge', items: readonly PlanItem[]): void {
    if (mode === 'replace') this.taskStatuses.clear();
    for (const item of items) {
      this.taskStatuses.set(item.id, item.status);
    }
  }
}

/** The line from which one goes on. The first one goes on from none. Without the field nobody knows. */
const lineBefore = (parentUuid: unknown) => (parentUuid === null ? '' : asString(parentUuid));

/**
 * Whether a record shows that somebody used the session at its time, also when nothing in it is
 * worth telling: a slash command, a shell command typed after `!`, a notice, a queued message. The limit
 * on how long history is kept counts from the last use, so this time must not be lost.
 */
function isUse(record: Record<string, unknown>, type: string | undefined): boolean {
  if (record.isMeta === true || record.isSidechain === true) return false;
  if (type === 'queue-operation') return asString(record.operation) === 'enqueue';
  if (type === 'user') return true;
  if (type === 'system') return asString(record.subtype) === 'local_command';
  const attachment = type === 'attachment' ? asObject(record.attachment) : undefined;
  return attachment?.isMeta !== true && asString(attachment?.type) === 'queued_command';
}

function recordHash(line: string): string {
  return `sha256:${createHash('sha256').update(line).digest('hex')}`;
}

/** The words of a message, in the form in which they are stored. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const isMarked = content.some((b) => /\[Image #\d+\]/.test(asString(asObject(b)?.text) ?? ''));
  return content
    .map((b) => {
      const o = asObject(b);
      if (!o) return '';
      if (o.type === 'text') return asString(o.text) ?? '';
      if (o.type === 'image') return isMarked ? '' : '[image]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/** The helper that a message woke after its end. One that still works only gets the message. */
const resumedBy = (structured: unknown) => asString(asObject(structured)?.resumedAgentId);

/** Whether a call came back while its work went on. */
function runsOn(result: ToolResult, structured: unknown, text: string): boolean {
  if (result.kind === 'subagent') return result.status === 'launched';
  return result.kind === 'command' && wentOn(asObject(structured), text);
}
