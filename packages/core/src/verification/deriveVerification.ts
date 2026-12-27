import type { Activity, Verification, VerificationOutcome } from '../state/runState.ts';
import { isDirect, mayCheck, type PlannedCheck } from './checkTable.ts';
import { type Caveat, type CheckedRun, judgeCommand } from './judgeCommand.ts';
import { RUNNER_METHOD } from './parseRunnerOutput.ts';
import type { CommandPlan, Step } from './planCommand.ts';
import { stepsIn } from './recordedLines.ts';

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

/** With more checks in one command nobody reads a row for each of them. */
const MAX_CHECKS = 50;
/** So much is kept of what a run printed that did not pass. */
const PRINTED = 800;

/** A run as the judge of its command tells it. What stood before the command says state/unsureTrials.ts. */
export type DerivedRun = Verification & Pick<CheckedRun, 'trial' | 'still'>;

/** Whether only the first words of a long command are left, as in a state of an older version. */
export const lostText = ({ reading, whole }: Activity): boolean =>
  reading !== undefined && whole === undefined;

/**
 * Turns a finished command into one Verification for each check it ran (tests, typecheck, lint,
 * build). How each of them went says judgeCommand.ts. `from` is the folder of the session, and
 * `provider` the program of the agent, because Claude Code tells some ends like others. `earlier`:
 * what the session did before it.
 */
export function deriveVerifications(
  activity: Activity,
  seq: number,
  from: string | undefined,
  provider: string,
  earlier?: () => Iterable<Activity>,
): DerivedRun[] {
  if (activity.kind !== 'command' || activity.input.kind !== 'command') return [];
  const { input, whole = input.command } = activity;
  const isLost = lostText(activity);
  if (!isLost && !mayCheck(whole)) return [];
  const judged = judgeCommand(activity, from, provider, earlier);
  const { runs, exit, plan } = judged;
  const result = activity.result?.kind === 'command' ? activity.result : undefined;
  const output = result?.outputExcerpt ?? activity.errorExcerpt ?? '';
  const isCut = result?.truncated === true;
  const row = (index: number, { runner, method, place }: PlannedCheck) => ({
    id: index === 0 ? activity.callId : `${activity.callId}#${index + 1}`,
    callId: activity.callId,
    turnId: activity.turnId,
    at: activity.endedAt ?? activity.startedAt,
    startedAt: activity.startedAt,
    startSeq: activity.seqCalled,
    seq,
    command: input.command,
    ...{ runner, method, place, exit, stale: false },
  });
  const open = { scope: 'unknown', outcome: 'unknown', outcomeEpistemic: 'inferred' } as const;
  // Which checks it held was read when its text was whole. How they went the rest does not tell.
  if (isLost)
    return (activity.reading?.checks ?? [])
      .slice(0, MAX_CHECKS)
      .map((check, index) => ({ ...row(index, check), ...open, ...namesOf(check), caveats: [] }));
  const [first] = plan.checks;
  if (first && plan.checks.length > MAX_CHECKS)
    return [{ ...row(0, first), ...open, caveats: ['too-many-checks'] }];
  const isRead = exit.observation === 'explicit';
  const steps = runs.length > 0 ? [...stepsIn(plan.body)] : [];
  return runs.flatMap((run, index): DerivedRun[] => {
    const { end, sum, step, broke, behind, trial, still } = run;
    const [check, ...others] = run.checks;
    if (!check) return [];
    const names = namesOf(check);
    const has = (caveat: Caveat) => run.caveats.includes(caveat);
    // Numbers of which nobody knows whose they are stand at no run that has a result without them.
    const summary = end !== 'unknown' && has('result-shared') ? undefined : run.summary;
    const isSeen = isRead && !has('exit-hidden');
    // What a script runs only its output tells. `gradle build -x test` ends as the tests do.
    // Where two of its programs failed, it takes the name of neither, and the pass of one is no answer.
    const inside = summary && !summary.notAlone && !isDirect(check) ? summary.runner : undefined;
    const parsed = runs.length === 1 && inside ? RUNNER_METHOD[inside] : undefined;
    return [
      {
        ...row(index, check),
        ...names,
        ...(inside ? { runner: inside } : {}),
        ...(summary ? { counts: summary.counts } : {}),
        ...(parsed ? { method: parsed as Verification['method'] } : {}),
        // Whichever of them failed is the one that printed it.
        ...(others.length > 0
          ? {
              others: others.map((other) => ({
                ...namesOf(other),
                ...(inside && !isDirect(other) ? { runner: inside } : {}),
              })),
            }
          : {}),
        outcome: end,
        outcomeEpistemic:
          end !== 'unknown' && (isSeen || has('failure-printed')) ? 'observed' : 'inferred',
        caveats: [
          ...(isCut ? ['output-truncated'] : []),
          ...(check.script
            ? ['scope-unknown']
            : names.scope === 'partial'
              ? ['scope-partial']
              : []),
          ...(summary ? [] : ['no-summary-parsed']),
          ...run.caveats,
          ...(end === 'pass' && !summary && !isRead ? ['exit-inferred'] : []),
        ],
        ...(end === 'fail' || end === 'partial' ? { failureExcerpt: tail(output, PRINTED) } : {}),
        ...(sum ? { sum } : {}),
        // Whoever printed a failure of nobody may be no check at all.
        ...(step || has('failure-shared') ? { step: true } : {}),
        ...(broke ? { broke } : {}),
        ...pieceOf(check, plan, steps),
        ...(end === 'pass' ? {} : printedIn(judged.output, isCut, hasOthers(check, plan, steps))),
        ...(behind ? { behind } : {}),
        ...(trial ? { trial } : {}),
        ...(still ? { still } : {}),
      },
    ];
  });
}

const tail = (text: string, n: number): string => text.slice(-n);

/** `test/*.test.js`: it may leave tests out, so the run speaks only for what it names. */
const HAS_PATTERN = / \S*[*?]/;

/** What a script of the project covers nobody knows, so it is no run of all tests. */
const namesOf = ({ method, runner, scope, check, folder, script }: PlannedCheck) => ({
  ...{ method, runner, check },
  scope: script || (scope === 'unknown' && HAS_PATTERN.test(check)) ? ('partial' as const) : scope,
  ...(folder === undefined ? {} : { folder }),
});

const placeOf = (check: PlannedCheck, { checks }: CommandPlan, steps: readonly Step[]): number =>
  steps.findIndex((step) => step.check !== undefined && checks[step.check] === check);

/** Where the words of a check stand in its command. */
function pieceOf(
  check: PlannedCheck,
  plan: CommandPlan,
  steps: readonly Step[],
): Pick<Verification, 'piece'> {
  const { place: from, to, again } = check;
  if (to === undefined) return {};
  // Other checks, and a line that is printed, leave the shell as it was.
  const isAlone =
    !again &&
    steps
      .slice(0, placeOf(check, plan, steps))
      .every((step) => step.check !== undefined || step.says !== undefined);
  return { piece: { from, to, ...(isAlone ? { alone: true } : {}) } };
}

/** Whether another step may have printed something. A way to a folder prints nothing. */
function hasOthers(check: PlannedCheck, plan: CommandPlan, steps: readonly Step[]): boolean {
  const at = placeOf(check, plan, steps);
  const isOwn = (index: number) => index >= at && index <= at + (check.through?.length ?? 0);
  return steps.some(({ loud }, index) => !isOwn(index) && loud !== 'cd');
}

/** The last lines of an output, whole ones where a line is not longer than all that is kept. */
function printedIn(
  output: string,
  isCut: boolean,
  isMixed: boolean,
): Pick<Verification, 'printed'> {
  if (output.trim() === '') return {};
  const end = output.slice(-PRINTED);
  const isWhole = end === output || output.at(-PRINTED - 1) === '\n';
  const line = isWhole ? 0 : end.indexOf('\n') + 1;
  const text = end.slice(line);
  return {
    printed: {
      text,
      ...(isMixed ? { mixed: true } : {}),
      ...(isCut || text.length < output.length ? { cut: true } : {}),
    },
  };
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
