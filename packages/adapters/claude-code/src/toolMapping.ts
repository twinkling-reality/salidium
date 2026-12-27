import {
  asObject,
  asString,
  countHunkLines,
  countLines,
  excerpt,
  ofSensitiveFile,
  parseMarkdownPlan,
  pathArgumentMetadata,
  shownOfSensitiveFile,
  textId,
  toldApart,
} from '@salidium/adapter-kit';
import { givesSensitiveCommand, SUPPRESSED } from '@salidium/core';
import type {
  CommandChanges,
  ExitStatus,
  FileChange,
  GitOperation,
  Hunk,
  PlanItem,
  ToolFailureCause,
  ToolInput,
  ToolResult,
} from '@salidium/protocol';
import { answersIn } from './typedWords.ts';

/**
 * Maps Claude Code tool names + inputs + structured results to canonical tool inputs/results.
 * Shared by the transcript parser and the hook parser so both channels produce identical events.
 * Tool output shapes mirror the Agent SDK's ToolOutputSchemas (BashOutput, FileEditOutput, ...).
 */

const HOME = process.env.HOME ?? '';

function tidyPath(p: string): string {
  return HOME && p.startsWith(`${HOME}/`) ? `~/${p.slice(HOME.length + 1)}` : p;
}

/** The texts that a call gives to a file or looks for in it. */
function textsGiven(input: Record<string, unknown>): unknown[] {
  const edits = Array.isArray(input.edits) ? input.edits.map((edit) => asObject(edit) ?? {}) : [];
  return [input, ...edits].flatMap((edit) => [edit.content, edit.old_string, edit.new_string]);
}

export function mapToolInput(
  toolName: string,
  rawInput: unknown,
): { input: ToolInput; title: string; withheld?: string | undefined } {
  const input = asObject(rawInput) ?? {};
  switch (toolName) {
    case 'Bash':
    case 'PowerShell': {
      const command = asString(input.command) ?? '';
      const description = asString(input.description);
      const background = input.run_in_background === true;
      return {
        input: { kind: 'command', command, description, background },
        title: description ? `${description}` : `Run: ${firstLine(command)}`,
      };
    }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const path = asString(input.file_path) ?? asString(input.notebook_path) ?? '';
      const withheld = ofSensitiveFile(path, ...textsGiven(input));
      return { input: { kind: 'fileEdit', path }, title: `Edit ${tidyPath(path)}`, withheld };
    }
    case 'Write': {
      const path = asString(input.file_path) ?? '';
      const withheld = ofSensitiveFile(path, ...textsGiven(input));
      return { input: { kind: 'fileWrite', path }, title: `Write ${tidyPath(path)}`, withheld };
    }
    case 'Read': {
      const path = asString(input.file_path) ?? '';
      return { input: { kind: 'fileRead', path }, title: `Read ${tidyPath(path)}` };
    }
    case 'Glob':
    case 'Grep': {
      const query = asString(input.pattern) ?? '';
      const path = asString(input.path);
      return {
        input: { kind: 'search', query, path },
        title: `${toolName === 'Grep' ? 'Search' : 'Find files'}: ${query}`,
      };
    }
    case 'WebFetch': {
      const url = asString(input.url) ?? '';
      return { input: { kind: 'webFetch', target: url }, title: `Fetch ${url}` };
    }
    case 'WebSearch': {
      const q = asString(input.query) ?? '';
      return { input: { kind: 'webSearch', target: q }, title: `Web search: ${q}` };
    }
    case 'Agent':
    case 'Task': {
      const description = asString(input.description);
      const agentType = asString(input.subagent_type);
      const background = input.run_in_background === true;
      return {
        input: { kind: 'subagent', description, agentType, background },
        title: `Delegate: ${description ?? agentType ?? 'subagent'}`,
      };
    }
    case 'TaskCreate':
    case 'TaskUpdate':
    case 'TaskList':
    case 'TaskGet':
    case 'TodoWrite':
    case 'ExitPlanMode':
    case 'EnterPlanMode':
      return { input: { kind: 'plan' }, title: planTitle(toolName, input) };
    case 'AskUserQuestion': {
      const qs = Array.isArray(input.questions) ? input.questions : [];
      const questions = qs.map((q) => asString(asObject(q)?.question) ?? '').filter(Boolean);
      return {
        input: { kind: 'question', questions },
        title: `Ask: ${questions[0] ?? 'question'}`,
      };
    }
    default: {
      const mcp = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(toolName);
      if (mcp) {
        const server = mcp[1] ?? '';
        const tool = mcp[2] ?? '';
        const pathMetadata = pathArgumentMetadata(input);
        const argsExcerpt = givesSensitiveCommand(input)
          ? SUPPRESSED
          : excerpt(JSON.stringify(input), 300, 0).text;
        return {
          input: {
            kind: 'mcp',
            server,
            tool,
            pathArgs: pathMetadata.paths.length ? pathMetadata.paths : undefined,
            pathArgsTruncated: pathMetadata.truncated || undefined,
            pathArgsUndecodable: pathMetadata.undecodable || undefined,
            argsExcerpt,
          },
          title: `${server}: ${tool}`,
        };
      }
      return { input: { kind: 'other', summary: toolName }, title: toolName };
    }
  }
}

function planTitle(toolName: string, input: Record<string, unknown>): string {
  switch (toolName) {
    case 'TaskCreate':
      return `Task: ${asString(input.subject) ?? ''}`;
    case 'TaskUpdate':
      return `Task ${asString(input.taskId) ?? ''} → ${asString(input.status) ?? 'updated'}`;
    case 'TodoWrite':
      return 'Update todo list';
    case 'ExitPlanMode':
      return 'Present plan';
    case 'EnterPlanMode':
      return 'Enter plan mode';
    default:
      return toolName;
  }
}

function firstLine(s: string): string {
  const l = s.split('\n')[0] ?? '';
  return l.length > 120 ? `${l.slice(0, 119)}…` : l;
}

export interface MappedResult {
  result: ToolResult;
  isError: boolean;
  /** What was left out of the result because it can be a secret. */
  secrets?: string[] | undefined;
  /** What it read of a sensitive file, or what stands and stood in one. */
  withheld?: string | undefined;
}

/** What Claude Code says itself, after the output so far, when a command goes on in the background. */
const GOES_ON =
  /^Command [^\n]{0,80}\bbackground(?:ed)?\b[^\n]{0,40}\bID: \w+\)?\. Output is being written to: [^\n]*/m;

/** What a command that goes on in the background had printed. */
export const printedSoFar = (output: string) => output.replace(GOES_ON, '').trimEnd();

/**
 * Whether a command came back while it still ran: started that way, or moved there at its time limit,
 * which stands after the output so far. A helper agent's record has only the text to tell it by.
 */
export function wentOn(structured: Record<string, unknown> | undefined, text: string): boolean {
  if (typeof structured?.backgroundTaskId === 'string') return true;
  if (/^Command running in background/i.test(text)) return true;
  return structured === undefined && GOES_ON.test(text);
}

/** Claude Code gives the agent the beginning of a long output, and a failed call without its middle. */
export const CUT = /^(?:<persisted-output>|\.{3} \[\d+ (?:characters|lines) truncated\] \.{3})$/m;

/**
 * With what a command ended that is told as a success. Words such as "No matches found" stand beside
 * its output when that was 1. A result of another shape does not say whether anybody looked.
 */
function answerIn(structured: Record<string, unknown> | undefined): Pick<ExitStatus, 'answer'> {
  if (typeof structured?.stdout !== 'string') return {};
  return { answer: asString(structured.returnCodeInterpretation) ? 1 : 0 };
}

/**
 * Maps a structured tool result. `structured` is the toolUseResult (transcript) or tool_response
 * (hook); `contentText` is the tool_result text the model saw (transcript only).
 */
export function mapToolResult(
  toolName: string,
  rawInput: unknown,
  structured: unknown,
  contentText: string | undefined,
): MappedResult {
  const input = asObject(rawInput) ?? {};
  const s = asObject(structured);
  switch (toolName) {
    case 'Bash':
    case 'PowerShell': {
      const stdout = asString(s?.stdout) ?? contentText ?? '';
      const stderr = asString(s?.stderr) ?? '';
      const merged =
        stderr && !stdout.includes(stderr) ? `${stdout}${stdout ? '\n' : ''}${stderr}` : stdout;
      const ex = excerpt(merged);
      const interrupted = s?.interrupted === true;
      const timedOut = typeof s?.timedOutAfterMs === 'number';
      // A backgrounded command has not run yet: its stub result says nothing about the outcome.
      const background = input.run_in_background === true || wentOn(s, stdout);
      const exit: ExitStatus =
        interrupted || background
          ? { observation: 'unknown' }
          : { observation: 'inferred-success', ...(timedOut ? {} : answerIn(s)) };
      const gitOperation = mapGitOperation(s?.gitOperation);
      return {
        result: {
          kind: 'command',
          exit,
          outputExcerpt: ex.text,
          outputChars: merged.length,
          // Beside the first 30,000 characters nothing but the size of all of them tells of the rest.
          truncated: ex.truncated || CUT.test(merged) || s?.persistedOutputSize !== undefined,
          interrupted,
          timedOut,
          ...(background ? { background } : {}),
          gitOperation,
          changed: mapCommandChanges(s?.bashEditDiff),
        },
        isError: false,
      };
    }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
    case 'Write': {
      const path =
        asString(s?.filePath) ?? asString(input.file_path) ?? asString(input.notebook_path) ?? '';
      const hunks = toHunks(s?.structuredPatch);
      const counts = countHunkLines(hunks);
      const isCreate =
        s?.type === 'create' ||
        (toolName === 'Write' &&
          s?.type !== 'update' &&
          (s?.originalFile === null || s?.originalFile === undefined) &&
          s?.structuredPatch !== undefined &&
          hunks.length === 0);
      let linesAdded = counts.added;
      let linesRemoved = counts.removed;
      if (isCreate) {
        const content = asString(s?.content) ?? asString(input.content) ?? '';
        linesAdded = countLines(content);
        linesRemoved = 0;
      } else if (toolName === 'Write' && !Array.isArray(s?.structuredPatch)) {
        // Overwrite without a patch (older versions): count from content vs originalFile. An empty
        // patch is not that: the file was written again as it was.
        const content = asString(s?.content) ?? asString(input.content) ?? '';
        const original = asString(s?.originalFile) ?? '';
        linesAdded = content === original ? 0 : countLines(content);
        linesRemoved = content === original ? 0 : countLines(original);
      }
      const change: FileChange = {
        path,
        change: isCreate ? 'add' : 'update',
        hunks: hunks.length ? hunks : undefined,
        linesAdded,
        linesRemoved,
        ...(toolName === 'NotebookEdit' ? countCell({ ...input, ...s }) : {}),
        applied: true,
        userModifiedBefore: s?.userModified === true ? true : undefined,
      };
      const written =
        typeof s?.content === 'string' && s.content !== '' ? [s.content] : textsGiven(input);
      return {
        result: { kind: 'fileChanges', changes: [change] },
        isError: false,
        // The person can have changed what the call gave, and its hook can have been left out.
        withheld: ofSensitiveFile(path, s?.originalFile, ...written),
      };
    }
    case 'Read': {
      const path = asString(input.file_path) ?? asString(asObject(s?.file)?.filePath) ?? '';
      const content = asString(asObject(s?.file)?.content);
      return {
        result: { kind: 'fileRead', path },
        isError: false,
        withheld: ofSensitiveFile(path, content) ?? shownOfSensitiveFile(path, contentText),
      };
    }
    case 'Agent':
    case 'Task': {
      const status = asString(s?.status);
      const contentArr = Array.isArray(s?.content) ? s.content : [];
      const text =
        contentArr
          .map((b) => asString(asObject(b)?.text) ?? '')
          .filter(Boolean)
          .join('\n') ||
        contentText ||
        '';
      return {
        result: {
          kind: 'subagent',
          agentId: asString(s?.agentId),
          status:
            status === 'completed'
              ? 'completed'
              : status === 'async_launched' || status === 'remote_launched'
                ? 'launched'
                : status
                  ? 'unknown'
                  : 'completed',
          summaryExcerpt: text ? excerpt(text, 1500, 500).text : undefined,
          toolCalls: typeof s?.totalToolUseCount === 'number' ? s.totalToolUseCount : undefined,
          durationMs: typeof s?.totalDurationMs === 'number' ? s.totalDurationMs : undefined,
        },
        isError: false,
      };
    }
    default: {
      const answer = toolName === 'AskUserQuestion' ? answersIn(input, s, contentText) : undefined;
      const text =
        answer?.text ??
        contentText ??
        (typeof structured === 'string'
          ? structured
          : structured !== undefined
            ? JSON.stringify(structured)
            : '');
      return {
        result: { kind: 'generic', excerpt: text ? excerpt(text, 800, 400).text : undefined },
        isError: false,
        secrets: answer?.secrets,
      };
    }
  }
}

/** The lines of a cell that differ: those between what stands first and what stands last in both. */
function countCell(cell: Record<string, unknown>) {
  const linesOf = (text = '') => (text ? text.replace(/\n$/, '').split('\n') : []);
  const before = cell.edit_mode === 'insert' ? '' : asString(cell.old_source);
  const old = linesOf(before);
  const now = linesOf(cell.edit_mode === 'delete' ? '' : asString(cell.new_source));
  const least = Math.min(old.length, now.length);
  let same = 0;
  while (same < least && old[same] === now[same]) same += 1;
  const first = same;
  while (same < least && old.at(first - same - 1) === now.at(first - same - 1)) same += 1;
  return {
    linesAdded: now.length - same,
    linesRemoved: old.length - same,
    // Older versions do not tell what stood there.
    ...(before === undefined ? { linesRemovedUnknown: true as const } : {}),
  };
}

function toHunks(v: unknown): Hunk[] {
  if (!Array.isArray(v)) return [];
  const out: Hunk[] = [];
  for (const h of v) {
    const o = asObject(h);
    if (!o) continue;
    const lines = Array.isArray(o.lines)
      ? o.lines.filter((l): l is string => typeof l === 'string')
      : [];
    out.push({
      oldStart: Number(o.oldStart ?? 0),
      oldLines: Number(o.oldLines ?? 0),
      newStart: Number(o.newStart ?? 0),
      newLines: Number(o.newLines ?? 0),
      lines,
    });
  }
  return out;
}

/** The folder a command started in, which is not the session's once the shell moved. */
export function ranIn(input: ToolInput, cwd: string | undefined): ToolInput {
  return input.kind === 'command' && cwd && !input.cwd ? { ...input, cwd } : input;
}

const MAX_CHANGED = 200;

/** `bashEditDiff`: what Claude Code found changed in the repository after a command. */
function mapCommandChanges(v: unknown): CommandChanges | undefined {
  const o = asObject(v);
  // `skipped` stands for a checkout or a stash, where the files are Git's work and not listed.
  if (!o || (o.skipped !== undefined && o.skipped !== false)) return undefined;
  const strings = (list: unknown) =>
    Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
  const withDiff = new Map<string, Hunk[]>();
  for (const item of Array.isArray(o.files) ? o.files : []) {
    const file = asObject(item);
    const path = asString(file?.filePath);
    if (path) withDiff.set(path, toHunks(file?.hunks));
  }
  // Before the list of names there were only the files with a diff.
  const listed = Array.isArray(o.changedFiles) ? strings(o.changedFiles) : [...withDiff.keys()];
  const lines = Array.isArray(o.changedLines) ? o.changedLines : [];
  const created = new Set(strings(o.createdFiles));
  const deleted = new Set(strings(o.deletedFiles));
  const count = (n: unknown) =>
    typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : undefined;
  const files = listed.slice(0, MAX_CHANGED).map((path, index): FileChange => {
    const hunks = withDiff.get(path) ?? [];
    const counted = asObject(lines[index]);
    const inHunks = hunks.length > 0 ? countHunkLines(hunks) : undefined;
    const added = count(counted?.added) ?? inHunks?.added;
    const removed = count(counted?.removed) ?? inHunks?.removed;
    return {
      path,
      change: created.has(path) ? 'add' : deleted.has(path) ? 'delete' : 'update',
      ...(hunks.length > 0 ? { hunks } : {}),
      linesAdded: added ?? 0,
      linesRemoved: removed ?? 0,
      ...(added === undefined || removed === undefined ? { linesUnknown: true as const } : {}),
      applied: true,
    };
  });
  const more = Array.isArray(o.changedFiles)
    ? Math.max(0, listed.length - files.length)
    : Math.max(0, withDiff.size + (count(o.moreFiles) ?? 0) - files.length);
  const incomplete = o.unavailable !== undefined && o.unavailable !== false;
  if (incomplete && files.length === 0) return undefined;
  return {
    files,
    ...(more > 0 ? { more } : {}),
    ...(o.shared === true ? { shared: true as const } : {}),
    ...(incomplete || more > 0 ? {} : { complete: true as const }),
  };
}

function mapGitOperation(v: unknown): GitOperation | undefined {
  const o = asObject(v);
  if (!o) return undefined;
  const commit = asObject(o.commit);
  const push = asObject(o.push);
  const branch = asObject(o.branch);
  const pr = asObject(o.pr);
  const out: Record<string, unknown> = {};
  if (commit && asString(commit.sha))
    out.commit = {
      sha: asString(commit.sha),
      kind: asString(commit.kind),
      branch: asString(commit.branch),
    };
  if (push) out.push = { branch: asString(push.branch) };
  if (branch) out.branch = { ref: asString(branch.ref), action: asString(branch.action) };
  if (pr)
    out.pr = {
      number: typeof pr.number === 'number' ? pr.number : undefined,
      url: asString(pr.url),
      action: asString(pr.action),
    };
  return Object.keys(out).length ? (out as GitOperation) : undefined;
}

/** Why a call has no result of its own. */
interface Unfinished {
  cause: ToolFailureCause;
  maybeRefused?: true;
  byHook?: true;
}

const EITHER: Unfinished = { cause: 'interrupted', maybeRefused: true };

/**
 * What the line of a result says itself of a call that did not run to its end. The sentence in it is
 * the same for a command that the person stopped and for one that they refused, and only newer
 * versions tell the two apart beside it.
 */
function unfinishedBy(line: Record<string, unknown>): Unfinished | undefined {
  const kind = asString(line.toolDenialKind);
  if (kind === 'interrupted' || line.toolCallEnded === 'stopped_during_run')
    return { cause: 'interrupted' };
  const decision = asObject(line.permissionDecision);
  if (decision?.decision === 'reject') {
    const source = asString(decision.source) ?? '';
    if (source.startsWith('user_')) return { cause: 'rejected' };
    return source === 'hook' ? { cause: 'denied', byHook: true } : { cause: 'denied' };
  }
  if (kind === 'permission-rule') return { cause: 'denied' };
  if (line.toolDenialBeforeRun === true) return { cause: 'rejected' };
  return kind === 'user-rejected' ? EITHER : undefined;
}

/** The same as far as the sentence tells it. */
function unfinishedIn(body: string): Unfinished | undefined {
  if (/^User rejected|user doesn't want to proceed|The user doesn't want/i.test(body))
    // Only somebody who was asked could answer with words.
    return /the user said:/.test(body) ? { cause: 'rejected' } : EITHER;
  if (/^PreToolUse:\S+ hook error: |hook blocked|blocked by hook/i.test(body))
    return { cause: 'denied', byHook: true };
  if (
    /^This command requires approval$|^Permission (?:for this action was |to use [\s\S]* )?denied|denied by the Claude Code|Blocked by classifier/i.test(
      body,
    )
  )
    return { cause: 'denied' };
  return body.startsWith('[Tool call interrupted: ') ? { cause: 'interrupted' } : undefined;
}

/** `Command timed out after 2m 0s`. Other programs name a number of milliseconds, or nothing. */
const ITS_TIME_LIMIT = /^Command timed out after (?:\d+h )?(?:\d+m )?\d+(?:\.\d+)?s(?!\S)/;
/** The exit codes of a command that Claude Code ended itself: with SIGKILL and with SIGTERM. */
const ENDED_BY_IT = new Set(['137', '143']);

/** These two only wait for the person, so whoever ended one has refused it. */
const ONLY_WAITS = new Set(['AskUserQuestion', 'ExitPlanMode']);

/**
 * Parses the failure string Claude Code stores for a failed tool call ("Error: Exit code 1\n…",
 * "User rejected tool use", "Error: Permission for this action was denied…"), with the line of the
 * record that holds it.
 */
export function parseFailure(
  text: string,
  toolName: string,
  line: Record<string, unknown> = {},
): Unfinished & {
  errorExcerpt: string;
  truncated?: true;
  exit?: ExitStatus;
  interrupted: boolean;
} {
  const body = text
    .replace(/^Error:\s*/, '')
    .replace(/^<tool_use_error>/, '')
    .replace(/<\/tool_use_error>$/, '');
  const m = /^Exit code (\d+)/.exec(body);
  // A command with an exit code ran. Whatever stands below it is what the command printed.
  const byLine = unfinishedBy(line);
  const told =
    byLine && !byLine.maybeRefused ? byLine : ((m ? undefined : unfinishedIn(body)) ?? byLine);
  const unfinished: Unfinished | undefined =
    told?.maybeRefused && ONLY_WAITS.has(toolName) ? { cause: 'rejected' } : told;
  // Of a command with an exit code the program puts its own words in front of the output.
  const words = body.slice(m ? m[0].length : 0).trimStart();
  const isItsOwn = !m || ENDED_BY_IT.has(m[1] ?? '');
  const interrupted =
    isItsOwn && (m ? /^\[Request interrupted/ : /^.*interrupted by user/i).test(words);
  const timeout = isItsOwn && (m ? ITS_TIME_LIMIT : /^Command timed out/i).test(words);
  const cause = unfinished?.cause ?? (interrupted ? 'interrupted' : timeout ? 'timeout' : 'error');
  // The program's own words for a call that was interrupted are no output of it.
  const ex = excerpt(unfinished?.cause === 'interrupted' ? '' : body, 3000, 3000);
  const exit: ExitStatus | undefined = m
    ? { code: Number(m[1]), observation: 'explicit' }
    : cause === 'error'
      ? { observation: 'inferred-failure' }
      : undefined;
  return {
    ...unfinished,
    errorExcerpt: ex.text,
    ...(ex.truncated || CUT.test(body) ? { truncated: true } : {}),
    cause,
    exit,
    interrupted: interrupted || cause === 'interrupted',
  };
}

/**
 * The id of a new task that the program told none for. One whose words are stored the same as those
 * of a task before it would be that task on the page. Only the record knows the ones before, so two
 * such tasks that a hook told first are one.
 */
function newTaskId(text: string, isKnown: (id: string) => boolean): string {
  const first = textId('task', text);
  let id = first;
  for (let n = 1; isKnown(id); n += 1) id = `${first}#${n}`;
  return id;
}

/** Plan/task tools → plan items (mode replace/merge). */
export function mapPlanUpdate(
  toolName: string,
  rawInput: unknown,
  structured: unknown,
  knownTaskStatus?: (id: string) => PlanItem['status'] | undefined,
): { mode: 'replace' | 'merge'; items: PlanItem[]; explanation?: string } | undefined {
  const input = asObject(rawInput) ?? {};
  const s = asObject(structured);
  switch (toolName) {
    case 'TodoWrite': {
      const todos = Array.isArray(input.todos)
        ? input.todos
        : Array.isArray(s?.newTodos)
          ? s.newTodos
          : [];
      const items: PlanItem[] = [];
      todos.forEach((t) => {
        const o = asObject(t);
        if (!o) return;
        const text = asString(o.content) ?? '';
        if (!text) return;
        // Stable identity: an explicit id if the tool gave one, else the normalized text (so
        // reordering does not look like completion), told apart when texts repeat.
        items.push({
          id: asString(o.id) ?? textId('todo', text),
          text,
          status: normalizeStatus(asString(o.status)),
          activeForm: asString(o.activeForm),
        });
      });
      return { mode: 'replace', items: toldApart(items) };
    }
    case 'ExitPlanMode': {
      const planText = asString(s?.plan) ?? asString(input.plan);
      if (!planText) return undefined;
      const parsed = parseMarkdownPlan(planText, 'plan');
      if (!parsed || parsed.items.length === 0) return undefined;
      return {
        mode: 'replace',
        items: parsed.items,
        explanation: parsed.explanation,
      };
    }
    case 'TaskCreate': {
      const task = asObject(s?.task);
      const id = asString(task?.id) ?? '';
      const text = asString(task?.subject) ?? asString(input.subject) ?? '';
      if (!text) return undefined;
      const told = asString(task?.status);
      const status = told ? normalizeStatus(told) : undefined;
      return {
        mode: 'merge',
        items: [
          {
            id: id || newTaskId(text, (known) => knownTaskStatus?.(known) !== undefined),
            text,
            status: status ?? 'pending',
            // It was made. A hook can tell that after what became of it.
            ...(status ? {} : { statusKnown: false as const }),
            activeForm: asString(task?.activeForm) ?? asString(input.activeForm),
          },
        ],
      };
    }
    case 'TaskUpdate': {
      const task = asObject(s?.task);
      const id = asString(input.taskId) ?? asString(s?.taskId) ?? asString(task?.id) ?? '';
      if (!id) return undefined;
      const rawStatus =
        asString(input.status) ??
        asString(asObject(s?.statusChange)?.to) ??
        asString(task?.status) ??
        asString(s?.status);
      const text = asString(input.subject) ?? asString(task?.subject) ?? '';
      const activeForm = asString(input.activeForm) ?? asString(task?.activeForm);
      if (!rawStatus && !text && !activeForm) return undefined;
      const known = rawStatus ? normalizeStatus(rawStatus) : knownTaskStatus?.(id);
      return {
        mode: 'merge',
        items: [
          {
            id,
            text,
            status: known ?? 'pending',
            ...(known ? {} : { statusKnown: false as const }),
            ...(activeForm ? { activeForm } : {}),
          },
        ],
      };
    }
    case 'TaskList': {
      const rawTasks = Array.isArray(s?.tasks)
        ? s.tasks
        : Array.isArray(structured)
          ? structured
          : [];
      const items = parseTaskSnapshotItems(rawTasks);
      return items.length > 0 ? { mode: 'merge', items } : undefined;
    }
    default:
      return undefined;
  }
}

export function parseTaskSnapshotItems(rawTasks: unknown[]): PlanItem[] {
  const items: PlanItem[] = [];
  for (const rawTask of rawTasks) {
    if (items.length >= 128) break;
    const t = asObject(rawTask);
    if (!t) continue;
    const id = asString(t.id) ?? (typeof t.id === 'number' ? String(t.id) : '');
    const text = asString(t.subject) ?? asString(t.content) ?? asString(t.title) ?? '';
    if (!id && !text) continue;
    const activeForm = asString(t.activeForm);
    items.push({
      id: id || textId('task', text),
      text,
      status: normalizeStatus(asString(t.status)),
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return toldApart(items);
}

function normalizeStatus(s: string | undefined): PlanItem['status'] {
  switch (s) {
    case 'in_progress':
      return 'in_progress';
    case 'completed':
      return 'completed';
    case 'deleted':
    case 'cancelled':
      return 'cancelled';
    default:
      return 'pending';
  }
}
