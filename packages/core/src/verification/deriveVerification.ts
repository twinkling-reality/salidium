import type { ExitStatus } from '@salidium/protocol';
import {
  absentProgram,
  addSummaries,
  parseRunnerSummaries,
  printedFailure,
  RUNNER_METHOD,
  type RunnerSummary,
  stripAnsi,
} from '../redaction/thenParse.ts';
import type { Activity, Verification, VerificationOutcome } from '../state/runState.ts';
import { type PlannedCheck, plannedChecks } from './classifyCommand.ts';
import { MAY_NAME_A_SCRIPT } from './runArguments.ts';

/**
 * Verification methods capable of vouching that modified source code builds, typechecks, or passes
 * behavioral tests. Lint (`biome`, `eslint`) and visual/design checks (`noru`, `palate`) produce
 * their own method receipts and summary rows, never clearing `changes-unverified` or marking code
 * files `verifiedAfter: true`.
 */
export const COVERS_CODE_METHODS = ['test', 'typecheck', 'build'] as const;
export type CoversCodeMethod = (typeof COVERS_CODE_METHODS)[number];

export function isCodeCoveringMethod(method: string): method is CoversCodeMethod {
  return method === 'test' || method === 'typecheck' || method === 'build';
}

export function coversCodeVerification(v: {
  outcome: string;
  scope: string;
  method: string;
}): boolean {
  return v.outcome === 'pass' && v.scope !== 'partial' && isCodeCoveringMethod(v.method);
}

type DerivedOutcome = Pick<Verification, 'outcome' | 'outcomeEpistemic' | 'caveats'>;

/**
 * Turns a finished command into one Verification for each check it ran (tests, typecheck, lint,
 * build). Pure. A pass needs either the runner's own summary or an exit code that nothing after the
 * check could hide; what neither shows stays 'unknown'. `from` is the session's folder.
 */
export function deriveVerifications(
  activity: Activity,
  seq: number,
  from?: string,
): Verification[] {
  if (activity.kind !== 'command' || activity.input.kind !== 'command') return [];
  const { command, cwd = from } = activity.input;
  const kept = activity.reading?.checks;
  const checks = kept?.filter((check) => !check.script) ?? plannedChecks(command, cwd);
  const result = activity.result?.kind === 'command' ? activity.result : undefined;
  const exit: ExitStatus = activity.exit ?? result?.exit ?? { observation: 'unknown' };
  const output = result?.outputExcerpt ?? activity.errorExcerpt ?? '';
  const planned = withScripts(
    checks.filter((check) => !check.watch),
    () => kept ?? (MAY_NAME_A_SCRIPT.test(command) ? plannedChecks(command, cwd, true) : []),
    output,
  );
  if (planned.length === 0) return [];
  const stopped = result?.interrupted ? 'interrupted' : result?.timedOut ? 'timed-out' : undefined;
  // An exit code of its own means the command came to its end, wherever it ran.
  const inBackground =
    exit.observation !== 'explicit' &&
    (activity.input.background === true || /^Command running in background/i.test(output));
  const runs = withSummaries(planned, output);
  const exitFails =
    exit.observation === 'inferred-failure' ||
    (exit.observation === 'explicit' && (exit.code ?? 0) !== 0);
  const exitPasses =
    exit.observation === 'inferred-success' || (exit.observation === 'explicit' && exit.code === 0);
  const read: Verification['outcomeEpistemic'] =
    exit.observation === 'explicit' ? 'observed' : 'inferred';

  // The step that failed a command: one that says so, or the first after the last printed pass,
  // because `&&` goes on only after a step that passed.
  const saysPass = (run: CheckedRun) => run.summary?.outcome === 'pass';
  const explained = runs.some((run) => run.summary?.outcome === 'fail' && !run.check.hiddenBy);
  const lastPass = runs.findLastIndex(saysPass);
  const failsCommand = exitFails && !explained;
  const suspect = failsCommand
    ? runs.slice(lastPass + 1).find((run) => !run.check.hiddenBy && !run.summary)
    : undefined;
  // The output can say that a step failed where a pipe hid the exit code.
  const printed = printedFailure(output);
  const saidBefore = printed && withSummaries(planned, stripAnsi(output).slice(0, printed.at));
  const blamed =
    printed && saidBefore && !runs.some((run) => run.summary?.outcome === 'fail') && !suspect
      ? blame(runs, saidBefore, printed.coverage)
      : undefined;

  const absent = failsCommand ? absentProgram(output, exit.code) : undefined;

  const out: Verification[] = [];
  for (const [index, run] of runs.entries()) {
    const { check, summary } = run;
    const caveats: string[] = [];
    if (result?.truncated) caveats.push('output-truncated');
    if (check.script) caveats.push('scope-unknown');
    else if (check.scope === 'partial') caveats.push('scope-partial');
    if (!summary) caveats.push('no-summary-parsed');
    let derived: DerivedOutcome = { outcome: 'unknown', outcomeEpistemic: 'inferred', caveats };
    const unseenEnd = result?.truncated === true && check.hiddenBy !== undefined;

    if (activity.status === 'running') caveats.push('still-running');
    else if (inBackground || check.hiddenBy === 'background') caveats.push('background');
    else if (stopped) caveats.push(stopped);
    else if (summary && summary.outcome === 'unknown') {
      caveats.push('no-tests-ran');
    } else if (absent && (run === suspect || run === blamed)) {
      // Nothing was checked, so nothing failed: a script or a program is not there.
      const itself = absent.name !== undefined && namesProgram(check.check, absent.name);
      caveats.push(itself ? 'not-started' : 'program-absent');
    } else if (run === blamed && check.hiddenBy) {
      derived = { outcome: summary ? 'partial' : 'fail', outcomeEpistemic: 'observed', caveats };
      caveats.push(summary ? 'exit-summary-mismatch' : 'failure-printed');
    } else if (summary?.outcome === 'pass' && unseenEnd) {
      // Another package may have failed in the part that is missing.
      caveats.push('exit-hidden', `hidden-by-${check.hiddenBy}`);
    } else if (summary && summary.outcome !== 'unknown') {
      derived = { outcome: summary.outcome, outcomeEpistemic: read, caveats };
      if (summary.outcome === 'pass' && failsCommand && !suspect && index === lastPass) {
        if (check.hiddenBy) caveats.push('exit-hidden');
        else {
          derived.outcome = 'partial';
          caveats.push('exit-summary-mismatch');
        }
      } else if (summary.outcome === 'fail' && exitPasses) caveats.push('exit-masked');
      if (check.hiddenBy) derived.outcomeEpistemic = 'inferred';
    } else if (check.hiddenBy) {
      caveats.push('exit-hidden', `hidden-by-${check.hiddenBy}`);
    } else if (check.maybeSkipped && run !== suspect) {
      caveats.push('maybe-skipped');
    } else if (exitFails && runs.slice(index + 1).some((later) => later.summary)) {
      // The shell went on to the next check, so this one passed.
      derived = { outcome: 'pass', outcomeEpistemic: 'inferred', caveats };
    } else if (exitFails) {
      // What stands after the failed step never ran, so it has no result and no row.
      if (run !== suspect) continue;
      derived = { outcome: 'fail', outcomeEpistemic: read, caveats };
      if (check.afterOtherWork || runs.length > 1) caveats.push('failure-not-attributed');
    } else if (exitPasses) {
      derived = { outcome: 'pass', outcomeEpistemic: read, caveats };
      if (exit.observation !== 'explicit') caveats.push('exit-inferred');
    } else if (exit.observation === 'unknown')
      caveats.push(result?.background ? 'background' : 'not-finished');

    const parsedMethod = runs.length === 1 && summary ? RUNNER_METHOD[summary.runner] : undefined;
    const method = (parsedMethod ?? check.method) as Verification['method'];
    const failed = derived.outcome === 'fail' || derived.outcome === 'partial';
    // Any step after it that said nothing may be the one that failed.
    const others =
      derived.outcome === 'fail' && !summary && (run === suspect || run === blamed)
        ? runs
            .slice(index + 1)
            .filter((later) => !later.summary && (run === blamed || !later.check.hiddenBy))
            .map(({ check: { method, runner, scope, check, folder } }) => ({
              method,
              runner,
              scope,
              check,
              ...(folder === undefined ? {} : { folder }),
            }))
        : [];
    out.push({
      id: out.length === 0 ? activity.callId : `${activity.callId}#${out.length + 1}`,
      callId: activity.callId,
      turnId: activity.turnId,
      at: activity.endedAt ?? activity.startedAt,
      startedAt: activity.startedAt,
      startSeq: activity.seqCalled,
      seq,
      command: activity.input.command,
      check: check.check,
      place: check.place,
      ...(check.folder === undefined ? {} : { folder: check.folder }),
      runner: summary?.runner ?? check.runner,
      method,
      ...(others.length > 0 ? { others } : {}),
      outcome: derived.outcome,
      counts: summary?.counts,
      scope: check.scope,
      exit,
      outcomeEpistemic: derived.outcomeEpistemic,
      caveats,
      failureExcerpt: failed ? tail(output, 800) : undefined,
      stale: false,
    });
  }
  return out;
}

/**
 * The checks of a command with the scripts of the project that printed the results of tests. Without
 * printed results nothing says that a script checked something. Beside a run of all tests a script
 * adds nothing, and a failure beside a named check is the failure of that one, as far as is known.
 */
function withScripts(
  checks: PlannedCheck[],
  withThem: () => PlannedCheck[],
  output: string,
): PlannedCheck[] {
  const tests = checks.filter((check) => check.method === 'test');
  if (output === '' || tests.some((check) => check.scope !== 'partial')) return checks;
  const all = withThem();
  if (!all.some((check) => check.script)) return checks;
  const printed = addSummaries(
    parseRunnerSummaries('script', output, 'test').filter(
      ({ runner }) => RUNNER_METHOD[runner] === 'test',
    ),
  );
  if (!printed || printed.outcome === 'unknown') return checks;
  if (tests.length > 0 && printed.outcome !== 'pass') return checks;
  return all.filter((check) => !check.watch);
}

/** Whether a check is run by this program, or is this script. */
function namesProgram(check: string, name: string): boolean {
  const words = check.split(/\s+/);
  const base = (word: string | undefined) => word?.replace(/^.*\//, '');
  return words.some((word) => base(word) === base(name));
}

interface CheckedRun {
  check: PlannedCheck;
  summary?: RunnerSummary;
}

/** Which run a printed failure belongs to, from what had passed when it was printed. */
function blame(
  runs: readonly CheckedRun[],
  before: readonly CheckedRun[],
  coverage: boolean,
): CheckedRun | undefined {
  const passed = before.findLast((run) => run.summary?.outcome === 'pass');
  const at = passed ? runs.findIndex((run) => run.check.check === passed.check.check) : -1;
  const next = runs.slice(at + 1).find((run) => run.summary?.outcome !== 'pass');
  return (coverage ? undefined : next) ?? runs[at] ?? runs.at(-1);
}

/**
 * Gives each check the summary it printed. Checks of one kind whose summaries cannot be told apart
 * become one run with the sum, in no particular folder when they ran in several.
 */
function withSummaries(checks: readonly PlannedCheck[], output: string): CheckedRun[] {
  if (checks.length === 1 && checks[0]) {
    const summary = addSummaries(parseRunnerSummaries(checks[0].runner, output, checks[0].method));
    return [{ check: checks[0], ...(summary ? { summary } : {}) }];
  }
  const out: CheckedRun[] = [];
  const done = new Set<PlannedCheck>();
  for (const check of checks) {
    if (done.has(check)) continue;
    const alike = checks.filter((c) => c.method === check.method);
    for (const c of alike) done.add(c);
    const byRunner = new Map<string, RunnerSummary[]>();
    for (const c of alike) {
      const found = parseRunnerSummaries(c.runner, output, c.method).filter(
        (s) => (RUNNER_METHOD[s.runner] ?? c.method) === c.method,
      );
      if (found[0]) byRunner.set(found[0].runner, found);
    }
    const summaries = [...byRunner.values()].flat();
    if (summaries.length === 0) for (const c of alike) out.push({ check: c });
    else if (summaries.length === alike.length && byRunner.size === 1)
      alike.forEach((c, i) => {
        const summary = summaries[i];
        out.push({ check: c, ...(summary ? { summary } : {}) });
      });
    else {
      const last = alike.at(-1) ?? check;
      const folders = new Set(alike.map((c) => c.folder));
      const { folder: _folder, ...rest } = last;
      const summary = addSummaries(summaries);
      out.push({
        check: {
          ...rest,
          ...(folders.size === 1
            ? last.folder === undefined
              ? {}
              : { folder: last.folder }
            : { folder: null }),
          check: alike.map((c) => c.check).join(' + '),
          scope: alike.some((c) => c.scope === 'partial') ? 'partial' : last.scope,
          ...(alike.some((c) => c.script) ? { script: true as const } : {}),
        },
        ...(summary ? { summary } : {}),
      });
    }
  }
  return out.sort((a, b) => checks.indexOf(a.check) - checks.indexOf(b.check));
}

function tail(text: string, n: number): string {
  return text.length <= n ? text : text.slice(text.length - n);
}

export interface LegacyMcpActivityLike {
  id?: string;
  callId?: string;
  turnId?: string;
  toolName?: string;
  kind?: Activity['kind'] | { type: string; server: string; tool: string };
  input?: Activity['input'];
  status: Activity['status'];
  startedAt: string;
  endedAt?: string;
  result?: Activity['result'];
  resultSummary?: string;
  summary?: string;
  errorExcerpt?: string;
  isError?: boolean;
}

export interface NoruCaptureMetadata {
  captureId?: string;
  target?: 'main_display' | 'frontmost_window';
  dimensions?: string;
  ocrSummary?: string;
  ocrOrAxSummary?: string;
}

function resolveMcpServerAndTool(
  activity: Activity | LegacyMcpActivityLike,
): { server: string; tool: string; baseTool: string } | undefined {
  let server = '';
  let tool = '';

  const rawKind = activity.kind;
  if (typeof rawKind === 'object' && rawKind !== null && 'type' in rawKind) {
    if (rawKind.type !== 'mcp') return undefined;
    server = rawKind.server ?? '';
    tool = rawKind.tool ?? '';
  } else if (rawKind === 'mcp' || activity.input?.kind === 'mcp') {
    if (activity.input?.kind === 'mcp') {
      server = activity.input.server;
      tool = activity.input.tool;
    } else if (activity.toolName) {
      const mcpMatch = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(activity.toolName);
      if (mcpMatch) {
        server = mcpMatch[1] ?? '';
        tool = mcpMatch[2] ?? '';
      } else if (activity.toolName.includes(':')) {
        const [srv, tl] = activity.toolName.split(':', 2);
        server = srv ?? '';
        tool = tl ?? '';
      } else {
        tool = activity.toolName;
      }
    }
  } else {
    return undefined;
  }

  const baseTool = tool.includes('__') ? (tool.split('__').pop() ?? tool) : tool;
  return { server, tool, baseTool };
}

function extractActivitySummaryText(
  activity: Activity | LegacyMcpActivityLike,
): string | undefined {
  return (
    (activity as LegacyMcpActivityLike).resultSummary ??
    (activity as LegacyMcpActivityLike).summary ??
    (activity.result?.kind === 'generic'
      ? activity.result.excerpt
      : activity.result?.kind === 'command'
        ? activity.result.outputExcerpt
        : undefined) ??
    activity.errorExcerpt
  );
}

function isNoruMcpTool(server: string, tool: string): boolean {
  const lowerServer = server.toLowerCase();
  const lowerTool = tool.toLowerCase();
  return (
    tool === 'get_latest_capture' ||
    tool === 'get_capture' ||
    tool.endsWith('__get_latest_capture') ||
    tool.endsWith('__get_capture') ||
    (lowerServer.includes('noru') &&
      (lowerTool.includes('get_latest_capture') ||
        lowerTool.includes('get_capture') ||
        lowerTool.includes('list_captures')))
  );
}

/**
 * Pure helper that extracts Noru Flow visual capture metadata (`captureId`, `target`,
 * `dimensions`, and `ocrSummary`) from a Noru Flow MCP activity.
 */
export function extractNoruCaptureMetadata(
  activity: Activity | LegacyMcpActivityLike,
): NoruCaptureMetadata | undefined {
  const mcp = resolveMcpServerAndTool(activity);
  if (!mcp || !isNoruMcpTool(mcp.server, mcp.tool)) {
    return undefined;
  }

  const rawText = extractActivitySummaryText(activity) ?? '';
  if (!rawText) {
    return {};
  }

  const captureMatch = /\b(capture_[A-Za-z0-9_-]+)\b/.exec(rawText);
  const captureId = captureMatch?.[1];
  const targetMatch = /\b(frontmost_window|main_display)\b/.exec(rawText);
  const target = targetMatch?.[1] as 'frontmost_window' | 'main_display' | undefined;
  const dimMatch = /\b(\d{2,5}x\d{2,5})\b/.exec(rawText);
  const dimensions = dimMatch?.[1];

  const remaining = rawText
    .replace(/\b(capture_[A-Za-z0-9_-]+)\b/g, '')
    .replace(/\b(frontmost_window|main_display)\b/g, '')
    .replace(/\b(\d{2,5}x\d{2,5})\b/g, '')
    .replace(/^[\s|,:\-;()[\]]+|[\s|,:\-;()[\]]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  const ocrSummary = remaining.length > 0 ? remaining.slice(0, 240) : undefined;

  return {
    ...(captureId ? { captureId } : {}),
    ...(target ? { target } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(ocrSummary ? { ocrSummary, ocrOrAxSummary: ocrSummary } : {}),
  };
}

/**
 * Turns a finished Palate `check_design` call into a `'design'` Verification. A screenshot is a look
 * at the screen and no check, so a capture tool never gets one.
 */
export function deriveMcpVerification(
  activity: Activity | LegacyMcpActivityLike,
  seq: number,
  touchedFiles?: string[],
): Verification | undefined {
  const mcp = resolveMcpServerAndTool(activity);
  if (!mcp) return undefined;
  const { server, tool } = mcp;

  const matchesCheckDesign =
    tool === 'check_design' ||
    tool.endsWith('__check_design') ||
    (server.toLowerCase().includes('palate') && tool.toLowerCase().includes('check_design'));

  if (!matchesCheckDesign) return undefined;

  if (activity.status !== 'completed' && activity.status !== 'failed') {
    return undefined;
  }

  const resultSummary = extractActivitySummaryText(activity);
  // Only the tool's own answer counts. Words such as "failed" in a description prove nothing.
  const said = /\\?"passed\\?"\s*:\s*(true|false)/.exec(resultSummary ?? '')?.[1];
  const outcome: VerificationOutcome =
    said === undefined ? 'unknown' : said === 'true' ? 'pass' : 'fail';
  const timestamp = activity.endedAt ?? activity.startedAt;
  const id = (activity as LegacyMcpActivityLike).id ?? activity.callId ?? `mcp-${seq}`;
  const callId = activity.callId ?? id;

  return {
    id,
    callId,
    turnId: activity.turnId,
    at: timestamp,
    timestamp,
    seq,
    method: 'design',
    command: `${server}:${tool}`,
    runner: server || 'palate',
    scope: 'full',
    targets: touchedFiles ?? [],
    ...(outcome === 'unknown' ? {} : { passed: outcome === 'pass' }),
    outcome,
    summary: resultSummary,
    exit: { observation: 'unknown' },
    outcomeEpistemic: outcome === 'unknown' ? 'inferred' : 'observed',
    caveats: outcome === 'unknown' ? ['no-summary-parsed'] : [],
    failureExcerpt: outcome === 'fail' && resultSummary ? tail(resultSummary, 800) : undefined,
    stale: false,
  };
}
