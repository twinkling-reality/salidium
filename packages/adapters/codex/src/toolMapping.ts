import {
  asObject,
  asString,
  excerpt,
  type Kept,
  labelsOf,
  NOT_KEPT,
  pathArgumentMetadata,
  safeJson,
  withoutSecrets,
} from '@salidium/adapter-kit';
import {
  givesSensitiveCommand,
  literalValue,
  SUPPRESSED,
  scriptTexts,
  stripAnsi,
  TEXT_LITERAL,
  touchesSensitiveText,
} from '@salidium/core';
import type { ExitStatus, FileChange, PlanItem, ToolInput } from '@salidium/protocol';

/** How a call is told. */
export interface ToolCall {
  toolName: string;
  input: ToolInput;
  title: string;
}

/** A call of a tool that another server offers. */
export function serverTool(server: string, tool: string, args: unknown): ToolCall {
  const { paths, truncated, undecodable } = pathArgumentMetadata(args);
  return {
    toolName: `mcp__${server}__${tool}`,
    input: {
      kind: 'mcp',
      server,
      tool,
      pathArgs: paths.length ? paths : undefined,
      pathArgsTruncated: truncated || undefined,
      pathArgsUndecodable: undecodable || undefined,
      argsExcerpt: givesSensitiveCommand(args)
        ? SUPPRESSED
        : excerpt(JSON.stringify(args), 300, 0).text,
    },
    title: `${server}: ${tool}`,
  };
}

/** A tool that is not known here is told by its name, and by whether it names a sensitive file. */
export function unknownTool(name: string, args: unknown): ToolCall {
  const sensitive = touchesSensitiveText(codeCellTexts(JSON.stringify(args ?? {})));
  return {
    toolName: name,
    input: { kind: 'other', summary: name, ...(sensitive ? { sensitive } : {}) },
    title: name,
  };
}

export const webSearch = (target: string): ToolCall => ({
  toolName: 'web_search',
  input: { kind: 'webSearch', target },
  title: `Web search: ${target}`,
});

export const imageView = (path: string): ToolCall => ({
  toolName: 'view_image',
  input: { kind: 'fileRead', path },
  title: `View ${path}`,
});

/** What the agent asks the person. It goes on when they have chosen an answer. */
export function questionToPerson(args: Record<string, unknown>): ToolCall {
  const asked = Array.isArray(args.questions) ? args.questions : [];
  const questions = asked.map((one) => asString(asObject(one)?.question) ?? '').filter(Boolean);
  return {
    toolName: 'request_user_input',
    input: { kind: 'question', questions },
    title: `Ask: ${questions[0] ?? 'question'}`,
  };
}

/** What Codex offers besides the agent, and how it marks what the person typed. */
const NONE = 'None of the above';
const TYPED = /^user_note: /;

/**
 * What the person answered, for the result of the call. The step is named after the first question, so
 * only the others are named. Where they left out some, that is said, or their answer to another one
 * would stand behind the first. An output that holds no answers says itself what became of the question.
 * `secrets`: what was left out because it can be one.
 */
export function answersTo(args: unknown, output: string): Kept {
  const answers = asObject(asObject(safeJson(output))?.answers);
  if (!answers) return { text: output };
  const asked = asObject(args)?.questions;
  const questions = (Array.isArray(asked) ? asked : []).map((one) => asObject(one) ?? {});
  const givenTo = (id: unknown): unknown[] => {
    const given = asObject(answers[String(id)])?.answers;
    return Array.isArray(given) ? given : [];
  };
  if (!questions.some(({ id }) => givenTo(id).length)) return { text: '' };
  const secrets: string[] = [];
  const told = questions.map((one, i) => {
    const { id, question = '', isSecret } = one;
    const given = givenTo(id);
    const isTyped = given.some((one) => TYPED.test(String(one)));
    const offered = labelsOf(one);
    // What the agent offered is no secret.
    const said = given.flatMap((answer) => {
      if (answer === NONE) return isTyped ? [] : [NONE];
      if (offered.includes(answer)) return [String(answer)];
      const typed = String(answer).replace(TYPED, '');
      const kept =
        isSecret === true ? { text: NOT_KEPT, secrets: [typed] } : withoutSecrets(typed, one);
      secrets.push(...(kept?.secrets ?? []));
      return [kept?.text ?? typed];
    });
    const words = said.join(', ') || 'not given';
    return i === 0 ? words : `${question} ${words}`;
  });
  return { text: `Your answer: ${told.join('; ')}`, secrets };
}

/**
 * A command that is still running when the tool call yielded. Codex hands the model a handle
 * (code-mode cell id, unified-exec session id) it later polls with `wait` / `write_stdin`; the
 * real result arrives in that later call's output.
 */
export interface RunningHandle {
  kind: 'cell' | 'session';
  id: string;
}

export interface ParsedExecOutput {
  exit: ExitStatus;
  body: string;
  truncated: boolean;
  /** Set when the header says the process/script is still running (no result yet). */
  running?: RunningHandle;
}

/**
 * Parses the text Codex writes as command output. Three formats exist:
 *  - `shell` function tool:  "Exit code: N\nWall time: X seconds\n[Total output lines: N\n]Output:\n…"
 *  - unified exec:           "Chunk ID: …\nWall time: X seconds\nProcess exited with code N\n…Output:\n…"
 *                            or "…\nProcess running with session ID N\n…" while still running
 *  - code-mode `exec`:       "Script completed|failed|terminated\nWall time X seconds\nOutput:\n…"
 *                            or "Script running with cell ID N\n…" while still running
 * The last one reports *script* status, not a shell exit code — but the script's own printed
 * output usually carries `exec_command`'s result object, which does; see `decodeChunkResults`.
 */
export function parseExecOutput(output: string): ParsedExecOutput {
  const truncated = TRUNCATION.test(output);
  const outputMarker = /(?:^|\n)Output:\n/.exec(output);
  const header = (outputMarker ? output.slice(0, outputMarker.index) : output).slice(0, 400);
  const explicit =
    /^Exit code:\s*(-?\d+)/m.exec(header) ?? /Process exited with code (-?\d+)/.exec(header);
  const body = stripHeader(output);
  if (explicit)
    return { exit: { code: Number(explicit[1]), observation: 'explicit' }, body, truncated };
  const chunks = decodeChunkResults(body);
  if (chunks) {
    const t = truncated || chunks.truncated;
    if (chunks.running)
      return {
        exit: { observation: 'unknown' },
        body: chunks.body,
        truncated: t,
        running: chunks.running,
      };
    if (chunks.exitCode !== undefined)
      return {
        exit: { code: chunks.exitCode, observation: 'explicit' },
        body: chunks.body,
        truncated: t,
      };
    return { exit: { observation: 'unknown' }, body: chunks.body, truncated: t };
  }
  if (/^Script failed|^Script error/m.test(header))
    return { exit: { observation: 'inferred-failure' }, body, truncated };
  if (/^Script (completed|terminated)/m.test(header))
    return { exit: { observation: 'unknown' }, body, truncated };
  const cell = /^Script running with cell ID (\S+)/m.exec(header);
  if (cell?.[1])
    return {
      exit: { observation: 'unknown' },
      body,
      truncated,
      running: { kind: 'cell', id: cell[1] },
    };
  const session = /^Process running with session ID (\S+)/m.exec(header);
  if (session?.[1])
    return {
      exit: { observation: 'unknown' },
      body,
      truncated,
      running: { kind: 'session', id: session[1] },
    };
  return { exit: { observation: 'unknown' }, body, truncated };
}

/** The cell/session a `wait` / `write_stdin` call polls, from its JSON arguments. */
export function runningHandleFromArgs(
  name: string,
  args: Record<string, unknown>,
): RunningHandle | undefined {
  const raw = name === 'wait' ? args.cell_id : name === 'write_stdin' ? args.session_id : undefined;
  if (typeof raw === 'number')
    return { kind: name === 'wait' ? 'cell' : 'session', id: String(raw) };
  if (typeof raw === 'string' && raw)
    return { kind: name === 'wait' ? 'cell' : 'session', id: raw };
  return undefined;
}

export function runningHandleKey(h: RunningHandle): string {
  return `${h.kind}:${h.id}`;
}

const POLL_SESSION = /tools\.write_stdin\s*\(\s*\{[^}]*?["']?session_id["']?\s*:\s*["']?(\d+)/;
const POLL_CELL = /tools\.wait\s*\(\s*\{[^}]*?["']?cell_id["']?\s*:\s*["']?(\d+)/;
const RUNS_COMMAND = /tools\.exec_command\s*\(/;

/**
 * The cell/session a code-mode cell polls, when polling is all it does.
 *
 * A command that outlives its call hands the model a handle, and the model collects the rest by
 * calling `write_stdin` / `wait` again. Codex records that second call two different ways: as a
 * `function_call` named `wait`, which this parser already understood, or as another code cell whose
 * whole body is the poll. Read as a cell it becomes a command of its own, named after the
 * JavaScript that fetched it, and the command that actually ran keeps the empty stub it yielded
 * with.
 *
 * A cell that polls *and* runs something is a command cell: the poll is incidental to it.
 */
export function codeCellPoll(script: string): RunningHandle | undefined {
  if (RUNS_COMMAND.test(script)) return undefined;
  const session = POLL_SESSION.exec(script);
  if (session?.[1]) return { kind: 'session', id: session[1] };
  const cell = POLL_CELL.exec(script);
  if (cell?.[1]) return { kind: 'cell', id: cell[1] };
  return undefined;
}

const POLL = /\bwrite_stdin\b|\btools[?.["']+wait\b/g;
/**
 * The number of a process or a cell in the code of a script: given as it is or as that of a
 * result, read from a result, or used in any other way.
 */
const NUMBER =
  /\b(session|cell)_id\s*:\s*(?:(\d+)|[\w$.?[\]()]+\.session_id)\s*(?=[,}])|\.session_id\b(?!\s*[-+*/%&|^?<>]{0,3}=(?!=))|\b(?:session|cell)_id\b/g;

/**
 * The processes and cells of earlier steps whose output a script fetches, undefined when they can
 * be any. A script tells them when each poll writes its number out or takes it from a result,
 * `session_id: r.session_id`. Each script runs on its own, so it got that result itself.
 */
export function polledHandles(script: string): RunningHandle[] | undefined {
  // Only a wait for a cell names one, however the script writes the wait itself.
  const polls = Math.max(
    script.match(POLL)?.length ?? 0,
    script.match(/\bcell_id\b/g)?.length ?? 0,
  );
  if (polls === 0) return [];
  const code = script.replace(TEXT_LITERAL, (text) =>
    /^.(?:(?:session|cell)_id|\d+|write_stdin|wait).$/.test(text) ? text.slice(1, -1) : ' ',
  );
  // A text can hold code of its own, `${await tools.write_stdin(...)}`. What that polls is not told.
  if (
    (script.match(/\bwrite_stdin\b/g)?.length ?? 0) > (code.match(/\bwrite_stdin\b/g)?.length ?? 0)
  )
    return undefined;
  // Only the store of all scripts, or a text that is taken apart, can hold a result of another.
  if (/\b(?:load|parse|eval|Function|globalThis)\b/.test(code)) return undefined;
  const written: RunningHandle[] = [];
  let told = 0;
  for (const [use, kind, id] of code.matchAll(NUMBER)) {
    if (use.startsWith('.')) continue;
    if (!kind) return undefined;
    if (id) written.push({ kind: kind === 'cell' ? 'cell' : 'session', id });
    told++;
  }
  return told < polls ? undefined : written;
}

/** They fetch what a running process prints, or keep the plan and the goal. */
const ASKS = /^(?:write_stdin|update_plan|(?:get|create|update)_goal)$/;

/**
 * Whether a script does nothing but ask for output, or set the plan or the goal. A script reaches
 * every tool through `tools`, so wherever the word stands, the name of such a tool has to follow.
 */
export function onlyAsks(script: string): boolean {
  const named = [...script.matchAll(/\btools\b(?:\s*\.\s*(\w+))?/g)];
  return named.length > 0 && named.every(([, name = '']) => ASKS.test(name));
}

/**
 * What a cell is called. Codex records no item for a patch that it refused, so then only the script
 * names the files, and they are what the cell was for when the script does nothing else.
 */
export function cellTitle(script: string): string {
  const named = [...script.matchAll(/\btools\b(?:\s*\.\s*(\w+))?/g)];
  const isPatch = named.length > 0 && named.every(([, name]) => name === 'apply_patch');
  const paths = isPatch ? patchPaths(scriptTexts(script).join('\n')) : [];
  if (paths.length > 1) return `Edit ${paths.length} files`;
  return paths.length ? `Edit ${paths[0]}` : 'Code cell';
}

/** The cell in which a script goes on after it let go. Only the first line can say so. */
export function goesOnIn(output: string): RunningHandle | undefined {
  const id = /^\s*Script running with cell ID (\S+)/.exec(output)?.[1];
  return id ? { kind: 'cell', id } : undefined;
}

/** Every process and cell that the output of a cell says is still running. */
export function leftRunning(output: string): RunningHandle[] {
  const named = output.matchAll(/\b(session|cell)(?:_id\\*["']?\s*:\s*\\*["']?| ID )(\d+)/g);
  return [...named].map(([, kind, id = '']) => ({
    kind: kind === 'cell' ? 'cell' : 'session',
    id,
  }));
}

/**
 * Codex truncates a long command's output in the middle. The wrappers announce it differently:
 * the shell tool with a warning line, the code-mode result object with an inline `…N tokens
 * truncated…` marker inside the text it kept.
 *
 * A bare `Original token count: N` used to count as a marker and is not one — the unified-exec
 * header prints it on every result, truncated or not. It appears in the real warning too
 * (`Warning: truncated output (original token count: N)`), which is what made it look
 * load-bearing.
 */
const TRUNCATION =
  /Warning: truncated output|\[Total output lines: \d+\]|…\s*[\d,]+ tokens truncated\s*…/i;

interface ChunkResults {
  body: string;
  exitCode?: number;
  running?: RunningHandle;
  truncated: boolean;
}

/**
 * Decodes `exec_command`'s own result objects out of what a code-mode script printed.
 *
 * A code cell's wrapper only reports whether the *script* ran, so read that way a code-mode
 * command's exit status is never observable. But the model's cells almost always end
 * `text(JSON.stringify(r))`, and `r` is Codex's result: `{chunk_id, wall_time_seconds,
 * exit_code | session_id, original_token_count, output}`. Reading it is reading the record, not
 * inferring: the keys are `exec_command`'s, and the real stdout lives in `output`, JSON-escaped.
 * Left escaped it defeats every runner parser, since a summary line matched at the start of a
 * line has no line to start.
 *
 * A cell may run several commands and print several objects, separated by whatever the script
 * wrote between them, so they are found by brace matching rather than by line. One still running
 * makes the whole cell unfinished — a sibling's exit code must not be read as the cell's verdict.
 */
function decodeChunkResults(body: string): ChunkResults | undefined {
  const found: Array<{ exit_code?: number; session_id?: number | string; output?: string }> = [];
  let i = 0;
  for (;;) {
    const start = body.indexOf('{"chunk_id"', i);
    if (start < 0) break;
    const end = endOfObject(body, start);
    if (end < 0) break;
    i = end + 1;
    try {
      found.push(JSON.parse(body.slice(start, end + 1)));
    } catch {
      /* not the object we are looking for */
    }
  }
  if (!found.length) return undefined;
  const texts = found.map((f) => f.output).filter((o): o is string => typeof o === 'string');
  // Nothing carried output: keep what the script printed rather than replacing it with nothing.
  const text = texts.length ? texts.join('\n') : body;
  const truncated = TRUNCATION.test(text);
  const running = found.find(
    (f) =>
      f.exit_code === undefined &&
      (typeof f.session_id === 'number' || typeof f.session_id === 'string'),
  );
  if (running)
    return { body: text, truncated, running: { kind: 'session', id: String(running.session_id) } };
  const codes = found.map((f) => f.exit_code).filter((c): c is number => typeof c === 'number');
  if (!codes.length) return { body: text, truncated };
  // One cell can run several commands, and a verification is about exactly one of them. All
  // zero means the one we classified passed, whichever it was; a single result is its own. A
  // mixed cell says something failed without saying which, so it says nothing here — the
  // summary in the output can still decide, and inventing an attribution is the failure mode
  // this whole layer exists to avoid.
  if (codes.length === 1 || codes.every((c) => c === 0))
    return { body: text, truncated, exitCode: codes[0] === 0 ? 0 : codes[0] };
  return { body: text, truncated };
}

/** Index of the `}` closing the object that starts at `start`, or -1. String-aware. */
function endOfObject(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

function stripHeader(output: string): string {
  const idx = output.indexOf('Output:\n');
  if (idx >= 0 && idx < 400) return output.slice(idx + 'Output:\n'.length);
  return output;
}

/** Shell function args: {command: string | string[]} or {cmd: string}. */
export function parseShellFunctionArgs(args: Record<string, unknown>): string {
  const cmd = args.cmd ?? args.command;
  if (Array.isArray(cmd)) {
    const parts = cmd.map(String);
    // ["bash","-lc","actual command"] or ["/bin/bash","-c","actual command"] -> actual command
    if (
      parts.length >= 3 &&
      /^(?:(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh))$/.test(parts[0] ?? '') &&
      (parts[1] === '-lc' || parts[1] === '-c')
    )
      return parts.slice(2).join(' ');
    return parts.join(' ');
  }
  return asString(cmd) ?? '';
}

const EXEC_CALL = /tools\.exec_command\s*\(\s*\{([\s\S]*?)\}\s*\)/g;
// The key is written bare (`cmd:`) or, as in a fifth of real cells, quoted like JSON (`"cmd":`).
const CMD_LITERAL =
  /(?:\bcmd|"cmd"|'cmd')\s*:\s*("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|`(?:[^`\\]|\\[\s\S])*`)/;

/** Best-effort extraction of shell commands from a code-mode JS cell. */
export function extractCodeCellCommands(script: string): string[] {
  const out: string[] = [];
  for (const m of script.matchAll(EXEC_CALL)) {
    const lit = CMD_LITERAL.exec(m[1] ?? '')?.[1];
    if (!lit) continue;
    out.push(literalValue(lit));
  }
  return out;
}

/**
 * The commands of a code cell and the texts its script writes out, since a script can also build a
 * command from parts: `const file = ".env"`. For the rules about sensitive files only.
 */
export function codeCellTexts(script: string): string[] {
  return [...new Set([...extractCodeCellCommands(script), ...scriptTexts(script)])];
}

/**
 * The same for what is typed into a program that runs. It can be a line of a script itself,
 * `print(open(".env").read())`, so its own texts count as well.
 */
export function typedTexts(typed: readonly string[]): string[] {
  return [...typed, ...typed.flatMap((text) => scriptTexts(text))];
}

const SHELL = /^(?:(?:ba|z|da|k|c|tc|fi)?sh|pwsh)$/;
/** They ask for commands, also with a host or a database behind them. */
const ASKS_FOR_COMMANDS = /^(?:ssh|su|psql|mysql|sqlite3|redis-cli|mongosh)$/;
/** These do it when nothing stands behind them that they should run. */
const RUNS_WHAT_IT_IS_GIVEN = /^(?:sudo|python[\d.]*|ipython|node|deno|bun|irb|php)$/;
/** A line that somebody typed behind the prompt of a program. `# pass 3` is how a test run counts. */
const TYPED_LINE = /^(?!# pass \d+$)[^\n]{0,200}?[$%#>] +(\S.*)$/gm;

/**
 * Whether the output of a command can hold what another one printed that was typed into it, as in a
 * shell, and that one may have read a sensitive file.
 */
export function mayPrintOfTyped(command: string, output: string): boolean {
  const last = command.split(/[;&|\n]+/).findLast((step) => step.trim()) ?? '';
  const names = last
    .trim()
    .split(/\s+/)
    .filter((word) => !/^-|=/.test(word));
  const [first = '', ...rest] = names.map((name) => name.replace(/^.*[\\/]/, ''));
  if (SHELL.test(rest.at(-1) ?? first) || ASKS_FOR_COMMANDS.test(first)) return true;
  if (rest.length === 0 && RUNS_WHAT_IT_IS_GIVEN.test(first)) return true;
  const typed = [...stripAnsi(output).replaceAll('\r', '').matchAll(TYPED_LINE)];
  return touchesSensitiveText(typedTexts(typed.map(([, line = '']) => line)));
}

/** Paths named in an apply_patch payload ("*** Update File: path", "*** Add File:", "*** Delete File:"). */
export function patchPaths(patch: string): string[] {
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Update|Add|Delete) File: (.+)$/gm)) {
    const p = m[1]?.trim();
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * What a patch does with each file, as its record says it later. Only the lines of a deleted file
 * are not in it. A path that a patch names twice is one change.
 */
export function patchChanges(patch: string): Array<Omit<FileChange, 'applied'>> {
  const changes = new Map<string, Omit<FileChange, 'applied'>>();
  let now: Omit<FileChange, 'applied'> | undefined;
  for (const line of patch.split('\n')) {
    const [, verb, name] = /^\*\*\* (Update|Add|Delete) File: (.*\S)/.exec(line) ?? [];
    if (verb && name) {
      const path = name.trim();
      const change = verb === 'Add' ? 'add' : verb === 'Delete' ? 'delete' : 'update';
      const before = changes.get(path);
      now =
        before && before.change === change
          ? before
          : { path, change, linesAdded: 0, linesRemoved: 0 };
      changes.set(path, now);
      continue;
    }
    if (!now) continue;
    const to = /^\*\*\* Move to: (.*\S)/.exec(line)?.[1]?.trim();
    if (to) Object.assign(now, { path: to, change: 'move', movedFrom: now.path });
    else if (line.startsWith('+')) now.linesAdded += 1;
    else if (line.startsWith('-')) now.linesRemoved += 1;
  }
  return [...changes.values()];
}

const MAX_CODE_CELL_SCAN_CHARS = 65_536;
const MAX_PLAN_OBJECT_CHARS = 16_384;
const MAX_STATIC_PARSE_DEPTH = 8;
const MAX_PLAN_ARRAY_ITEMS = 128;
const MAX_PLAN_STEPS = 64;

export function normalizeCodexPlanStatus(
  status: unknown,
): 'pending' | 'in_progress' | 'completed' | undefined {
  switch (status) {
    case 'inProgress':
    case 'in_progress':
      return 'in_progress';
    case 'completed':
    case 'complete':
      return 'completed';
    case 'pending':
      return 'pending';
    default:
      return undefined;
  }
}

export function codexPlanItemsFromRaw(rawPlan: unknown): PlanItem[] {
  if (!Array.isArray(rawPlan)) return [];
  const items: PlanItem[] = [];
  for (const rawStep of rawPlan) {
    if (items.length >= MAX_PLAN_STEPS) break;
    const stepObj = asObject(rawStep);
    if (!stepObj) continue;
    const stepText = asString(stepObj.step)?.trim() ?? '';
    if (!stepText) continue;
    // A state nobody can read is an open step. Without the step, the plan could look finished.
    const status = normalizeCodexPlanStatus(stepObj.status) ?? 'pending';
    items.push({
      id: `step-${items.length}`,
      text: excerpt(stepText, 500, 0).text,
      status,
    });
  }
  return items;
}

export interface CellPlan {
  items: PlanItem[];
  explanation?: string;
  /** A line before it may have thrown, so it counts only when the script says that it completed. */
  behindThrow?: true;
}

/**
 * Deterministically extracts `tools.update_plan({ explanation, plan: [{ step, status }] })`
 * arguments from a Codex code-mode `exec` JS cell without `eval`.
 *
 * Only a call that runs whenever the script does counts: at the top level, with no early exit
 * before it. One inside a branch, a block or a function may never have run.
 */
export function extractCodeCellPlanUpdates(script: string): CellPlan[] {
  if (typeof script !== 'string' || !script.includes('update_plan')) return [];
  const src =
    script.length > MAX_CODE_CELL_SCAN_CHARS ? script.slice(0, MAX_CODE_CELL_SCAN_CHARS) : script;
  const updates: CellPlan[] = [];
  let prevSigChar = '';
  let i = 0;
  let depth = 0;
  // Each open brace, and whether it stands in a function: a `return` there ends no script.
  const open: boolean[] = [];
  // The code of the statement being read, without its comments and texts.
  let statement = '';
  let brokeLine = false;
  // The parentheses of an `if` or a loop. The statement goes on behind them.
  let inHead = false;
  let afterHead = false;
  let mayHaveLeft = false;
  let mayHaveThrown = false;

  while (i < src.length) {
    const ch = src[i] ?? '';
    if (/\s/.test(ch)) {
      if (ch === '\n') brokeLine = true;
      if (!statement.endsWith(' ')) statement += ' ';
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl < 0 ? src.length : nl;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    // Without semicolons a line break ends a statement, unless one of the two lines leads on.
    if (
      brokeLine &&
      depth === 0 &&
      !afterHead &&
      /[\w$"'`{]/.test(ch) &&
      /[\w$"'`/)\]}]/.test(prevSigChar) &&
      !LEADS_ON.test(statement.slice(-14))
    )
      statement = '';
    brokeLine = false;
    if (
      ch === '"' ||
      ch === "'" ||
      ch === '`' ||
      (ch === '/' && canStartRegexLiteral(prevSigChar))
    ) {
      if (ch === '`') i = skipTemplateLiteral(src, i).end;
      else i = ch === '/' ? skipRegexLiteral(src, i) : skipQuotedString(src, i, ch);
      prevSigChar = ch;
      statement += '"';
      afterHead = false;
      continue;
    }

    if (
      ch === 't' &&
      open.length === 0 &&
      !mayHaveLeft &&
      src.startsWith('tools', i) &&
      (i === 0 || !/[A-Za-z0-9_$.]/.test(src[i - 1] ?? '')) &&
      !/[A-Za-z0-9_$]/.test(src[i + 5] ?? '')
    ) {
      let cursor = skipWsAndComments(src, i + 5);
      if (src[cursor] === '.') {
        cursor = skipWsAndComments(src, cursor + 1);
        if (
          src.startsWith('update_plan', cursor) &&
          !/[A-Za-z0-9_$]/.test(src[cursor + 11] ?? '')
        ) {
          cursor = skipWsAndComments(src, cursor + 11);
          if (src[cursor] === '(') {
            const argStart = skipWsAndComments(src, cursor + 1);
            if (src[argStart] === '{') {
              const objEnd = endOfJsObject(src, argStart, MAX_PLAN_OBJECT_CHARS);
              if (objEnd >= argStart) {
                const parsed = isUnconditional(statement)
                  ? parseStaticJsObject(src.slice(argStart, objEnd + 1))
                  : undefined;
                if (parsed) {
                  const items = codexPlanItemsFromRaw(parsed.plan);
                  if (items.length > 0) {
                    const rawExp = asString(parsed.explanation)?.trim();
                    updates.push({
                      items,
                      ...(rawExp ? { explanation: excerpt(rawExp, 400, 0).text } : {}),
                      ...(mayHaveThrown ? { behindThrow: true as const } : {}),
                    });
                  }
                }
                i = objEnd + 1;
                prevSigChar = '}';
                depth++; // the parenthesis of this call
                statement += 'call(';
                afterHead = false;
                continue;
              }
            }
          }
        }
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const word = /^[\w$]+/.exec(src.slice(i, i + 256))?.[0] ?? ch;
      const leaves =
        word === 'exit'
          ? src[skipWsAndComments(src, i + word.length)] === '('
          : /^(?:return|throw)$/.test(word) && prevSigChar !== '.' && open.at(-1) !== true;
      if (leaves && word === 'throw') mayHaveThrown = true;
      else if (leaves) mayHaveLeft = true;
      statement += word;
      prevSigChar = word.at(-1) ?? ch;
      afterHead = false;
      i += word.length;
      continue;
    }
    if (ch === '(' && depth === 0) inHead = /\b(?:if|while|for|await|with) ?$/.test(statement);
    if (ch === '{') open.push(open.at(-1) === true || opensFunction(statement.slice(-400)));
    else if (ch === '}') open.pop();
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    afterHead = ch === ')' && depth === 0 && inHead;
    if (depth === 0) inHead = false;
    if (depth === 0 && (ch === ';' || ch === '}')) statement = '';
    else statement += ch;
    prevSigChar = ch;
    i++;
  }

  return updates;
}

/** Words that need what follows them, also on the next line. */
const LEADS_ON = /\b(?:else|do|await|new|typeof|void|delete|in|of|instanceof|return|throw|case) ?$/;

/** Whether the brace after this code opens the body of a function or a method. */
function opensFunction(before: string): boolean {
  const named = /(?:=>|([\w$]+) ?\((?:[^()]|\([^()]*\))*\)) ?$/.exec(before);
  return named !== null && !/^(?:if|for|await|while|switch|catch|with)$/.test(named[1] ?? '');
}

/** Whether nothing that stands before a call in its statement could skip the call. */
function isUnconditional(before: string): boolean {
  return !/\b(?:if|else|for|while|do|switch|case|catch|function|class)\b|=>|&&|\|\||\?/.test(
    before,
  );
}

function canStartRegexLiteral(prev: string): boolean {
  return prev === '' || '([{:;,=!?&|+-*~^%<>'.includes(prev);
}

function skipWsAndComments(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i] ?? '';
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl < 0 ? src.length : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function skipQuotedString(src: string, start: number, quote: '"' | "'"): number {
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return src.length;
}

function skipTemplateLiteral(src: string, start: number): { end: number; interpolated: boolean } {
  let i = start + 1;
  let interpolated = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') return { end: i + 1, interpolated };
    if (ch === '$' && src[i + 1] === '{') {
      interpolated = true;
      const exprEnd = endOfJsObject(src, i + 1, MAX_CODE_CELL_SCAN_CHARS);
      if (exprEnd < 0) return { end: src.length, interpolated: true };
      i = exprEnd + 1;
      continue;
    }
    i++;
  }
  return { end: src.length, interpolated };
}

function skipRegexLiteral(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') return i + 1;
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i++;
      while (i < src.length && /[a-z]/i.test(src[i] ?? '')) i++;
      return i;
    }
    i++;
  }
  return src.length;
}

function endOfJsObject(src: string, openBraceIndex: number, maxSpan: number): number {
  const limit = Math.min(src.length, openBraceIndex + maxSpan);
  let depth = 0;
  let i = openBraceIndex;
  while (i < limit) {
    const ch = src[i] ?? '';
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i + 2);
      i = nl < 0 ? limit : nl + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? limit : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      i = skipQuotedString(src, i, ch);
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(src, i).end;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return i;
    i++;
  }
  return -1;
}

function parseStaticJsObject(slice: string): Record<string, unknown> | undefined {
  try {
    const json = JSON.parse(slice);
    const asObj = asObject(json);
    if (asObj) return asObj;
  } catch {
    // Fall through to static JS object-literal parser (unquoted keys, single quotes, trailing commas).
  }

  let pos = 0;

  const parseStringToken = (): string | undefined => {
    const q = slice[pos];
    if (q === '"' || q === "'") {
      const next = skipQuotedString(slice, pos, q);
      if (next > slice.length || slice[next - 1] !== q) return undefined;
      const raw = slice.slice(pos, next);
      pos = next;
      return decodeJsString(raw);
    }
    if (q === '`') {
      const tpl = skipTemplateLiteral(slice, pos);
      if (tpl.end > slice.length || slice[tpl.end - 1] !== '`') return undefined;
      const inner = slice.slice(pos + 1, tpl.end - 1);
      pos = tpl.end;
      if (tpl.interpolated) return undefined;
      return decodeEscapes(inner);
    }
    return undefined;
  };

  const skipDynamicExpression = (): void => {
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    while (pos < slice.length) {
      pos = skipWsAndComments(slice, pos);
      const ch = slice[pos];
      if (!ch) break;
      if (paren === 0 && bracket === 0 && brace === 0 && (ch === ',' || ch === '}' || ch === ']')) {
        return;
      }
      if (ch === '"' || ch === "'") {
        pos = skipQuotedString(slice, pos, ch);
        continue;
      }
      if (ch === '`') {
        pos = skipTemplateLiteral(slice, pos).end;
        continue;
      }
      if (ch === '(') paren++;
      else if (ch === ')' && paren > 0) paren--;
      else if (ch === '[') bracket++;
      else if (ch === ']' && bracket > 0) bracket--;
      else if (ch === '{') brace++;
      else if (ch === '}' && brace > 0) brace--;
      pos++;
    }
  };

  const parseValue = (depth: number): unknown => {
    if (depth > MAX_STATIC_PARSE_DEPTH) {
      skipDynamicExpression();
      return undefined;
    }
    pos = skipWsAndComments(slice, pos);
    const ch = slice[pos];
    if (!ch) return undefined;
    if (ch === '"' || ch === "'" || ch === '`') {
      let str = parseStringToken();
      for (;;) {
        const after = skipWsAndComments(slice, pos);
        if (slice[after] !== '+') break;
        const rhsStart = skipWsAndComments(slice, after + 1);
        const rhsCh = slice[rhsStart];
        if (rhsCh !== '"' && rhsCh !== "'" && rhsCh !== '`') {
          pos = after;
          skipDynamicExpression();
          return undefined;
        }
        pos = rhsStart;
        const part = parseStringToken();
        str = str !== undefined && part !== undefined ? str + part : undefined;
      }
      return str;
    }
    if (ch === '{') return parseObject(depth + 1);
    if (ch === '[') return parseArray(depth + 1);
    const ident = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(slice.slice(pos))?.[0];
    if (ident) {
      const afterIdent = skipWsAndComments(slice, pos + ident.length);
      const nextCh = slice[afterIdent];
      if (!nextCh || nextCh === ',' || nextCh === '}' || nextCh === ']') {
        pos = afterIdent;
        if (ident === 'true') return true;
        if (ident === 'false') return false;
        if (ident === 'null') return null;
        return undefined;
      }
    }
    const numMatch = /^-?\d+(?:\.\d+)?/.exec(slice.slice(pos))?.[0];
    if (numMatch) {
      const afterNum = skipWsAndComments(slice, pos + numMatch.length);
      const nextCh = slice[afterNum];
      if (!nextCh || nextCh === ',' || nextCh === '}' || nextCh === ']') {
        pos = afterNum;
        return Number(numMatch);
      }
    }
    skipDynamicExpression();
    return undefined;
  };

  const parseArray = (depth: number): unknown[] | undefined => {
    if (slice[pos] !== '[') return undefined;
    pos++;
    const arr: unknown[] = [];
    let turn = -1;
    while (pos < slice.length) {
      if (pos === turn) return undefined; // stopped at a bracket this array cannot close
      turn = pos;
      pos = skipWsAndComments(slice, pos);
      if (slice[pos] === ']') {
        pos++;
        return arr;
      }
      if (slice[pos] === ',') {
        pos++;
        continue;
      }
      const val = parseValue(depth);
      if (arr.length < MAX_PLAN_ARRAY_ITEMS) arr.push(val);
      pos = skipWsAndComments(slice, pos);
      if (slice[pos] === ',') pos++;
      else if (slice[pos] === ']') {
        pos++;
        return arr;
      } else {
        skipDynamicExpression();
      }
    }
    return undefined;
  };

  const parseObject = (depth: number): Record<string, unknown> | undefined => {
    if (slice[pos] !== '{') return undefined;
    pos++;
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let turn = -1;
    while (pos < slice.length) {
      if (pos === turn) return undefined; // stopped at a bracket this object cannot close
      turn = pos;
      pos = skipWsAndComments(slice, pos);
      if (slice[pos] === '}') {
        pos++;
        return { ...out };
      }
      if (slice[pos] === ',') {
        pos++;
        continue;
      }
      let key: string | undefined;
      const ch = slice[pos];
      if (ch === '"' || ch === "'") {
        key = parseStringToken();
      } else {
        const ident = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(slice.slice(pos))?.[0];
        if (ident) {
          key = ident;
          pos += ident.length;
        }
      }
      if (key === undefined) {
        skipDynamicExpression();
        if (slice[pos] === ',') pos++;
        continue;
      }
      pos = skipWsAndComments(slice, pos);
      if (slice[pos] !== ':') {
        skipDynamicExpression();
        if (slice[pos] === ',') pos++;
        continue;
      }
      pos++;
      const value = parseValue(depth);
      if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') {
        out[key] = value;
      }
      pos = skipWsAndComments(slice, pos);
      if (slice[pos] === ',') pos++;
      else if (slice[pos] === '}') {
        pos++;
        return { ...out };
      }
    }
    return undefined;
  };

  return parseObject(0);
}

function decodeJsString(raw: string): string {
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string;
    } catch {
      // Fall through to escape decoder.
    }
  }
  return decodeEscapes(raw.slice(1, -1));
}

function decodeEscapes(inner: string): string {
  return inner.replace(
    /\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[nrtbfv0'"`\\$]|.)/g,
    (_, esc: string) => {
      switch (esc) {
        case 'n':
          return '\n';
        case 'r':
          return '\r';
        case 't':
          return '\t';
        case 'b':
          return '\b';
        case 'f':
          return '\f';
        case 'v':
          return '\v';
        case '0':
          return '\0';
        default:
          if (esc.startsWith('u{') && esc.endsWith('}')) {
            const cp = Number.parseInt(esc.slice(2, -1), 16);
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
              ? String.fromCodePoint(cp)
              : esc;
          }
          if (esc.startsWith('u') && esc.length === 5) {
            return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
          }
          if (esc.startsWith('x') && esc.length === 3) {
            return String.fromCharCode(Number.parseInt(esc.slice(1), 16));
          }
          return esc;
      }
    },
  );
}
