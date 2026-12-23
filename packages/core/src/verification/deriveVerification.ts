import type { ExitStatus } from '@salidium/protocol';
import type { Activity, Verification, VerificationOutcome } from '../state/runState.ts';
import { classifyCommand } from './classifyCommand.ts';
import { parseRunnerOutput, RUNNER_METHOD } from './parseRunnerOutput.ts';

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

/**
 * Turns a completed command activity into a Verification when the command is a recognized
 * check (tests, typecheck, lint, build). Pure. Honest about how the outcome was established:
 * an explicit exit code is observed; a parsed summary is inferred; an inferred exit code is
 * inferred; nothing recognizable → 'unknown'.
 */
export function deriveVerification(activity: Activity, seq: number): Verification | undefined {
  if (activity.input.kind !== 'command') return undefined;
  const cls = classifyCommand(activity.input.command);
  if (!cls || cls.watch) return undefined;
  // A backgrounded run has not produced a result yet; its stub output must not read as a pass.
  if (activity.input.background) return undefined;
  const result = activity.result?.kind === 'command' ? activity.result : undefined;
  const exit: ExitStatus = activity.exit ?? result?.exit ?? { observation: 'unknown' };
  const output = result?.outputExcerpt ?? activity.errorExcerpt ?? '';
  const summary = parseRunnerOutput(cls.runner, output, cls.method);
  // What the output says it was outranks what the command looked like. A compound command is
  // classified by its first recognisable segment, so `pnpm build && pnpm lint` is typed "build";
  // when the summary that actually parsed belongs to another method, that reading wins, and the
  // scope caveat is kept because we still only recorded one run for the whole pipeline.
  const parsedMethod = summary ? RUNNER_METHOD[summary.runner] : undefined;
  const method = (parsedMethod ?? cls.method) as typeof cls.method;
  const caveats: string[] = [];
  if (result?.truncated) caveats.push('output-truncated');
  if (cls.scope === 'partial') caveats.push('scope-partial');
  if (!summary) caveats.push('no-summary-parsed');

  let outcome: VerificationOutcome = 'unknown';
  let outcomeEpistemic: Verification['outcomeEpistemic'] = 'inferred';

  const exitSaysFail =
    exit.observation === 'inferred-failure' ||
    (exit.observation === 'explicit' && (exit.code ?? 0) !== 0);
  const exitSaysPass =
    exit.observation === 'inferred-success' || (exit.observation === 'explicit' && exit.code === 0);

  if (summary && summary.outcome !== 'unknown') {
    outcome = summary.outcome;
    if (summary.outcome === 'pass' && exitSaysFail) {
      outcome = 'partial';
      caveats.push('exit-summary-mismatch');
    } else if (summary.outcome === 'fail' && exitSaysPass) {
      caveats.push('exit-masked');
    }
    outcomeEpistemic = exit.observation === 'explicit' ? 'observed' : 'inferred';
  } else if (exitSaysFail) {
    outcome = 'fail';
    outcomeEpistemic = exit.observation === 'explicit' ? 'observed' : 'inferred';
  } else if (exitSaysPass) {
    outcome = 'pass';
    outcomeEpistemic = exit.observation === 'explicit' ? 'observed' : 'inferred';
    if (exit.observation !== 'explicit') caveats.push('exit-inferred');
  } else {
    outcome = 'unknown';
  }
  if (activity.status === 'running') outcome = 'unknown';
  if (result?.interrupted || result?.timedOut) {
    outcome = 'unknown';
    caveats.push(result.interrupted ? 'interrupted' : 'timed-out');
  }

  const failureExcerpt =
    outcome === 'fail' || outcome === 'partial' ? tail(output, 800) : undefined;

  return {
    id: activity.callId,
    callId: activity.callId,
    turnId: activity.turnId,
    at: activity.endedAt ?? activity.startedAt,
    seq,
    command: activity.input.command,
    runner: summary?.runner ?? cls.runner,
    method,
    outcome,
    counts: summary?.counts,
    scope: cls.scope,
    exit,
    outcomeEpistemic,
    caveats,
    failureExcerpt,
    stale: false,
  };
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
 * Turns a completed or failed Palate `check_design` or Noru Flow (`get_latest_capture`,
 * `get_capture`, `list_captures`) MCP activity into a first-class `'design'` Verification receipt.
 */
export function deriveMcpVerification(
  activity: Activity | LegacyMcpActivityLike,
  seq: number,
  touchedFiles?: string[],
): Verification | undefined {
  const mcp = resolveMcpServerAndTool(activity);
  if (!mcp) return undefined;
  const { server, tool, baseTool } = mcp;

  const matchesCheckDesign =
    tool === 'check_design' ||
    tool.endsWith('__check_design') ||
    (server.toLowerCase().includes('palate') && tool.toLowerCase().includes('check_design'));
  const matchesNoru = isNoruMcpTool(server, tool);

  if (!matchesCheckDesign && !matchesNoru) return undefined;

  if (activity.status !== 'completed' && activity.status !== 'failed') {
    return undefined;
  }

  const resultSummary = extractActivitySummaryText(activity);

  const summaryFailed =
    typeof resultSummary === 'string' &&
    (/\b(fail|failed|violation|error)\b/i.test(resultSummary) ||
      /"passed":\s*false/i.test(resultSummary));
  const passed = activity.status === 'completed' && !summaryFailed;
  const timestamp = activity.endedAt ?? activity.startedAt;
  const id = (activity as LegacyMcpActivityLike).id ?? activity.callId ?? `mcp-${seq}`;
  const callId = activity.callId ?? id;
  const outcome: VerificationOutcome = passed ? 'pass' : 'fail';

  if (matchesNoru) {
    const noruMeta = extractNoruCaptureMetadata(activity);
    const metaParts = [
      noruMeta?.captureId,
      noruMeta?.target,
      noruMeta?.dimensions,
      noruMeta?.ocrSummary,
    ].filter(Boolean);
    const formattedSummary =
      metaParts.length > 0 ? metaParts.join(' · ') : (resultSummary ?? `noru:${baseTool}`);

    return {
      id,
      callId,
      turnId: activity.turnId,
      at: timestamp,
      timestamp,
      seq,
      method: 'design',
      command: `noru:${baseTool}`,
      runner: 'noru',
      scope: 'full',
      targets: touchedFiles ?? [],
      passed,
      outcome,
      exitCode: passed ? 0 : 1,
      summary: formattedSummary,
      visualObservation: {
        ...(noruMeta?.captureId ? { captureId: noruMeta.captureId } : {}),
        ...(noruMeta?.target ? { target: noruMeta.target } : {}),
        ...(noruMeta?.dimensions ? { dimensions: noruMeta.dimensions } : {}),
        hasOcrOrAx: Boolean(noruMeta?.ocrSummary),
        ...(noruMeta?.ocrSummary
          ? { ocrSummary: noruMeta.ocrSummary, ocrOrAxSummary: noruMeta.ocrSummary }
          : {}),
      },
      exit: { code: passed ? 0 : 1, observation: 'explicit' },
      outcomeEpistemic: 'observed',
      caveats: [],
      failureExcerpt: !passed && resultSummary ? tail(resultSummary, 800) : undefined,
      stale: false,
    };
  }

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
    passed,
    outcome,
    exitCode: passed ? 0 : 1,
    summary: resultSummary,
    exit: { code: passed ? 0 : 1, observation: 'explicit' },
    outcomeEpistemic: 'observed',
    caveats: [],
    failureExcerpt: !passed && resultSummary ? tail(resultSummary, 800) : undefined,
    stale: false,
  };
}
