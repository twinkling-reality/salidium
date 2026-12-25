import { isUnchecked, lineDelta, type SessionView } from '../projections/projectSession.ts';
import { basename } from '../state/changeLog.ts';
import { isWithinFolder } from '../verification/folders.ts';
import { openFailures } from '../verification/judgeRuns.ts';
import type { CanvasLinksInput } from './composeCanvasSpec.ts';
import type { SessionDeltaScope, SessionDeltaSummary } from './computeSessionDelta.ts';
import { hasStructuralFindings, type SessionStructuralSummary } from './structuralSummary.ts';

export interface CanvasViewQuery {
  raw: string;
  onlyUnverified: boolean;
  onlyWithUneditedCallers: boolean;
  onlyVerified: boolean;
  onlyFailed?: boolean;
  onlyRegressed?: boolean;
  sinceLastPass: boolean;
  turnIndex?: number;
  subagentId?: string;
  pathTerms: string[];
  recommendedLens?: 'brief' | 'system' | 'sequence' | 'verification' | 'narrative';
  summaryLabel: string;
}

export interface CanvasViewAlgebraResult {
  query: CanvasViewQuery;
  matchedFilePaths: string[];
  matchedCallerPaths: string[];
  inferredDeltaScope?: SessionDeltaScope;
  summaryText: string;
}

export type SteeringActionKind = 'revert-edit' | 'decouple-caller' | 'reroute-via' | 'verify-first';

export interface SteeringIntent {
  id: string;
  action: SteeringActionKind;
  targetPath: string;
  viaPath?: string;
  note?: string;
  epistemic: 'planned';
}

export interface CompiledSteeringBrief {
  sessionId?: string;
  epistemic: 'planned';
  headline: string;
  decoupledCallers: string[];
  remainingExposedCallers: string[];
  pendingVerificationPaths: string[];
  directives: Array<{
    action: SteeringActionKind;
    targetPath: string;
    viaPath?: string;
    rationale: string;
  }>;
  markdown: string;
}

export type SteeringBrief = CompiledSteeringBrief;

const STOP_WORDS = new Set([
  'show',
  'me',
  'what',
  'which',
  'where',
  'the',
  'agent',
  'files',
  'file',
  'that',
  'are',
  'is',
  'with',
  'and',
  'or',
  'in',
  'on',
  'from',
  'to',
  'for',
  'by',
  'all',
  'only',
  'focus',
  'filter',
  'touched',
  'changed',
  'modified',
  'edited',
  'unverified',
  'verified',
  'untested',
  'callers',
  'caller',
  'dependents',
  'blast',
  'radius',
  'downstream',
  'unedited',
  'since',
  'last',
  'pass',
  'passing',
  'check',
  'checks',
  'invalidated',
  'failing',
  'failed',
  'broken',
  'turn',
  'subagent',
  'steps',
  'sequence',
  'why',
  'how',
  'brief',
  'overview',
]);

/** Words that ask for a view, so they are no part of a file name that is looked for. */
const VIEW_WORDS = new Set([
  'everything',
  'edits',
  'code',
  'open',
  'test',
  'tests',
  'matrix',
  'step',
  'timeline',
  'swimlane',
  'rationale',
  'narrative',
  'summary',
]);

/**
 * Deterministically parses a natural-language or keyword view query into a structured
 * `CanvasViewQuery` grounded in the session's observed telemetry.
 */
export function parseCanvasViewQuery(rawInput: string, view: SessionView): CanvasViewQuery {
  const raw = rawInput.trim();
  const lower = raw.toLowerCase();

  const onlyFailed = /\bstatus:failed\b|\bfailed (?:checks?|files)\b/.test(lower);
  const onlyRegressed = /\bdrift:regressed\b/i.test(lower);
  const onlyUnverified =
    /\bstatus:unverified\b/i.test(lower) ||
    /\bdrift:invalidated\b/i.test(lower) ||
    /\b(unverified|untested|stale|unchecked|without check|not (?:yet )?(?:verified|tested|checked))\b/.test(
      lower,
    );
  const onlyVerified =
    !onlyUnverified &&
    (/\bstatus:verified\b/i.test(lower) || /\b(verified|proven|tested)\b/.test(lower));
  const onlyWithUneditedCallers =
    /\bdrift:blast-expanded\b/i.test(lower) ||
    /\b(caller|callers|blast|downstream|dependent|dependents|unedited|impact)\b/.test(lower);
  const sinceLastPass =
    /\bdrift:invalidated\b/i.test(lower) ||
    /\b(since pass|since last pass|invalidated|after pass|drifted)\b/.test(lower);

  let turnIndex: number | undefined;
  const turnMatch = /\bturn\s*(\d+)\b/i.exec(lower);
  if (turnMatch?.[1]) {
    const parsed = Number.parseInt(turnMatch[1], 10);
    if (Number.isFinite(parsed) && parsed >= 1) {
      turnIndex = parsed - 1;
    }
  } else if (/\b(latest turn|last turn)\b/.test(lower) && view.turns.length > 0) {
    turnIndex = view.turns[view.turns.length - 1]?.index;
  }

  let subagentId: string | undefined;
  if (/\bsubagent\b/.test(lower) && view.subagents.length > 0) {
    const subMatch = /\bsubagent\s*(\d+)\b/i.exec(lower);
    const subIdx = subMatch?.[1] ? Math.max(0, Number.parseInt(subMatch[1], 10) - 1) : 0;
    subagentId = (view.subagents[subIdx] ?? view.subagents[0])?.id;
  }

  let recommendedLens: CanvasViewQuery['recommendedLens'];
  if (/\b(check|checks|test|tests|failing|failed|matrix)\b/.test(lower)) {
    recommendedLens = 'verification';
  } else if (/\b(step|steps|sequence|timeline|swimlane)\b/.test(lower)) {
    recommendedLens = 'sequence';
  } else if (/\b(why|how|rationale|narrative)\b/.test(lower)) {
    recommendedLens = 'narrative';
  } else if (/\b(brief|summary)\b/.test(lower)) {
    recommendedLens = 'brief';
  }

  const tokens = raw
    .split(/[\s,]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const pathTerms: string[] = [];
  const unknown: string[] = [];
  for (const tok of tokens) {
    const clean = tok.replace(/^['"`]|['"`?!;:]+$/g, '');
    const cleanLower = clean.toLowerCase();
    if (
      !clean ||
      STOP_WORDS.has(cleanLower) ||
      /^\d+$/.test(clean) ||
      /^(?:drift|status):/i.test(cleanLower)
    ) {
      continue;
    }
    if (
      clean.includes('/') ||
      clean.includes('.') ||
      clean.startsWith('@') ||
      view.changes.files.some((f) => f.path.toLowerCase().includes(cleanLower))
    ) {
      pathTerms.push(cleanLower);
    } else if (!VIEW_WORDS.has(cleanLower)) unknown.push(cleanLower);
  }
  // A word that no path holds is left out beside a filter. Alone it finds no file, and not every one.
  const filters =
    onlyUnverified ||
    onlyVerified ||
    onlyFailed ||
    onlyRegressed ||
    onlyWithUneditedCallers ||
    sinceLastPass ||
    turnIndex !== undefined ||
    subagentId !== undefined;
  // A whole sentence is no name of a file.
  if (!filters && pathTerms.length === 0 && tokens.length <= 2) pathTerms.push(...unknown);

  const parts: string[] = [];
  if (onlyFailed || onlyRegressed) parts.push('files a failed check ran on');
  else if (onlyUnverified) parts.push('unverified files');
  else if (onlyVerified) parts.push('verified files');
  if (onlyWithUneditedCallers) parts.push('exposing unedited callers');
  if (sinceLastPass) parts.push('since last passing check');
  if (turnIndex !== undefined) parts.push(`in Turn ${turnIndex + 1}`);
  if (subagentId) parts.push(`by subagent`);
  if (pathTerms.length > 0)
    parts.push(filters ? `matching "${pathTerms.join(', ')}"` : pathTerms.join(', '));

  return {
    raw,
    onlyUnverified,
    onlyWithUneditedCallers,
    onlyVerified,
    ...(onlyFailed ? { onlyFailed } : {}),
    ...(onlyRegressed ? { onlyRegressed } : {}),
    sinceLastPass,
    ...(turnIndex !== undefined ? { turnIndex } : {}),
    ...(subagentId ? { subagentId } : {}),
    pathTerms,
    ...(recommendedLens ? { recommendedLens } : {}),
    summaryLabel: parts.length > 0 ? parts.join(' ') : raw || 'All session files',
  };
}

function resolveCandidatePath(
  rawToken: string,
  view: SessionView,
  links?: CanvasLinksInput | null,
): string {
  const clean = rawToken.trim().replace(/^['"`]|['"`]$/g, '');
  if (!clean) return clean;
  const lower = clean.toLowerCase();

  // 1. Exact or suffix match on edited session files
  for (const f of view.changes.files) {
    const fLower = f.path.toLowerCase();
    if (
      fLower === lower ||
      fLower.endsWith(`/${lower}`) ||
      basename(f.path).toLowerCase() === lower
    ) {
      return f.path;
    }
  }

  // 2. Substring match on edited session files
  for (const f of view.changes.files) {
    if (f.path.toLowerCase().includes(lower)) {
      return f.path;
    }
  }

  // 3. Match on project-map neighbours (unedited callers or upstream imports)
  if (links) {
    for (const lf of links.files) {
      for (const n of lf.neighbours) {
        if (!n.path) continue;
        const nLower = n.path.toLowerCase();
        if (
          nLower === lower ||
          nLower.endsWith(`/${lower}`) ||
          basename(n.path).toLowerCase() === lower
        ) {
          return n.path;
        }
      }
    }
  }

  return clean;
}

/**
 * Deterministically parses a natural-language counterfactual steering command such as:
 * - "revert daemon.ts because keep transport stateless"
 * - "reroute SessionView.tsx via viewAlgebraAndSteering.ts"
 * - "decouple App.tsx"
 * - "verify daemon.ts first"
 * Returns `null` when the input is an ordinary filter query rather than a steering directive.
 */
export function parseSteeringCommand(
  rawInput: string,
  view: SessionView,
  links?: CanvasLinksInput | null,
): SteeringIntent | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  // Extract optional trailing note after "because", "so that", or "--"
  let mainClause = trimmed;
  let note: string | undefined;
  const noteMatch = /\s+(?:because|so that|--)\s+(.+)$/i.exec(trimmed);
  if (noteMatch?.[1]) {
    mainClause = trimmed.slice(0, noteMatch.index).trim();
    note = noteMatch[1].trim();
  }

  // 1. Reroute / route / extract: "reroute <target> [via|through|to|into <boundary>]"
  const rerouteMatch =
    /^(?:reroute|route|extract|adapter|proxy)\s+(?:edits?\s+to\s+|changes?\s+in\s+)?([^\s]+)(?:\s+(?:via|through|to|into)\s+([^\s]+))?$/i.exec(
      mainClause,
    );
  if (rerouteMatch?.[1]) {
    const targetPath = resolveCandidatePath(rerouteMatch[1], view, links);
    const viaRaw = rerouteMatch[2]?.trim();
    const viaPath = viaRaw ? resolveCandidatePath(viaRaw, view, links) : undefined;
    return {
      id: `steer:reroute-via:${targetPath}`,
      action: 'reroute-via',
      targetPath,
      ...(viaPath ? { viaPath } : {}),
      ...(note ? { note } : {}),
      epistemic: 'planned',
    };
  }

  // 2. Revert / undo / drop: "revert <target>"
  const revertMatch =
    /^(?:revert|undo|drop|rollback)\s+(?:edits?\s+to\s+|changes?\s+in\s+)?([^\s]+)$/i.exec(
      mainClause,
    );
  if (revertMatch?.[1]) {
    const targetPath = resolveCandidatePath(revertMatch[1], view, links);
    return {
      id: `steer:revert-edit:${targetPath}`,
      action: 'revert-edit',
      targetPath,
      ...(note ? { note } : {}),
      epistemic: 'planned',
    };
  }

  // 3. Decouple / protect / isolate caller: "decouple <caller>"
  const decoupleMatch =
    /^(?:decouple|protect|isolate|shield)\s+(?:caller\s+|dependent\s+)?([^\s]+)$/i.exec(mainClause);
  if (decoupleMatch?.[1]) {
    const targetPath = resolveCandidatePath(decoupleMatch[1], view, links);
    return {
      id: `steer:decouple-caller:${targetPath}`,
      action: 'decouple-caller',
      targetPath,
      ...(note ? { note } : {}),
      epistemic: 'planned',
    };
  }

  // 4. Verify / check first: "verify <target> [first]"
  const verifyMatch =
    /^(?:verify|test|check)\s+([^\s]+)(?:\s+first|\s+before\s+continuing)?$/i.exec(mainClause);
  if (
    verifyMatch?.[1] &&
    !/^(?:files?|all|checks?|tests?|unverified|verified)$/i.test(verifyMatch[1])
  ) {
    const targetPath = resolveCandidatePath(verifyMatch[1], view, links);
    return {
      id: `steer:verify-first:${targetPath}`,
      action: 'verify-first',
      targetPath,
      ...(note ? { note } : {}),
      epistemic: 'planned',
    };
  }

  return null;
}

/**
 * Evaluates a `CanvasViewQuery` against the observed session projection and optional project-map
 * links, returning the exact set of matching file paths, downstream caller paths, and optional
 * delta scope to highlight on the canvas.
 */
export function evaluateCanvasViewQuery(
  view: SessionView,
  query: CanvasViewQuery,
  links?: CanvasLinksInput | null,
): CanvasViewAlgebraResult {
  const callersByTarget = new Map<string, string[]>();
  if (links) {
    for (const lf of links.files) {
      if (lf.status !== 'linked') continue;
      const rel = lf.relativePath ?? lf.path;
      for (const n of lf.neighbours) {
        if (n.direction === 'imported-by' && !n.changed && n.path && !n.role) {
          const list = callersByTarget.get(lf.path) ?? [];
          if (!list.includes(n.path)) list.push(n.path);
          callersByTarget.set(lf.path, list);
          if (rel !== lf.path) {
            const relList = callersByTarget.get(rel) ?? [];
            if (!relList.includes(n.path)) relList.push(n.path);
            callersByTarget.set(rel, relList);
          }
        }
      }
    }
  }

  const failures = openFailures(view.verified.runs);
  const matchedFilePaths: string[] = [];
  const matchedCallerSet = new Set<string>();

  for (const file of view.changes.files) {
    if (query.onlyUnverified && !isUnchecked(file)) continue;
    if (
      (query.onlyFailed || query.onlyRegressed) &&
      !failures.some((run) => !run.folder || isWithinFolder(run.folder, file.path))
    )
      continue;
    if (query.onlyVerified && !file.verifiedAfter) continue;
    if (query.sinceLastPass && !isUnchecked(file)) continue;
    if (query.turnIndex !== undefined && !file.turnIndexes.includes(query.turnIndex)) continue;
    if (query.subagentId) {
      const sub = view.subagents.find((s) => s.id === query.subagentId);
      const touchedBySub =
        file.lastAgentId === query.subagentId || (sub?.filesChanged?.includes(file.path) ?? false);
      if (!touchedBySub) continue;
    }

    const callers =
      callersByTarget.get(file.path) ?? callersByTarget.get(basename(file.path)) ?? [];
    if (query.onlyWithUneditedCallers && callers.length === 0) continue;

    if (query.pathTerms.length > 0) {
      const lowerPath = file.path.toLowerCase();
      const matchesTerm = query.pathTerms.some(
        (term) => lowerPath.includes(term) || callers.some((c) => c.toLowerCase().includes(term)),
      );
      if (!matchesTerm) continue;
    }

    matchedFilePaths.push(file.path);
    for (const c of callers) {
      matchedCallerSet.add(c);
    }
  }

  let inferredDeltaScope: SessionDeltaScope | undefined;
  if (query.sinceLastPass) {
    inferredDeltaScope = { kind: 'since-last-pass' };
  } else if (query.turnIndex !== undefined) {
    inferredDeltaScope = { kind: 'turn', turnIndex: query.turnIndex };
  } else if (query.subagentId) {
    inferredDeltaScope = { kind: 'subagent', subagentId: query.subagentId };
  }

  const matchedCallerPaths = [...matchedCallerSet];
  const found = matchedFilePaths.length;
  const edited = `${found} edited ${found === 1 ? 'file' : 'files'}`;
  const callers =
    matchedCallerPaths.length > 0
      ? ` and ${matchedCallerPaths.length} unedited downstream ${matchedCallerPaths.length === 1 ? 'caller' : 'callers'}`
      : '';
  const filters =
    query.pathTerms.length > 0 ||
    query.onlyUnverified ||
    query.onlyVerified ||
    query.onlyFailed ||
    query.onlyRegressed ||
    query.onlyWithUneditedCallers ||
    query.sinceLastPass ||
    query.turnIndex !== undefined ||
    query.subagentId !== undefined;
  const summaryText =
    found === 0
      ? `No edited file matches ${query.summaryLabel}.`
      : filters
        ? `${edited}${callers} ${found === 1 && !callers ? 'matches' : 'match'} ${query.summaryLabel}.`
        : `No filter in "${query.raw}", so ${found === 1 ? 'the edited file is' : `all ${edited} are`} shown.`;

  return {
    query,
    matchedFilePaths,
    matchedCallerPaths,
    ...(inferredDeltaScope ? { inferredDeltaScope } : {}),
    summaryText,
  };
}

/** What became of a changed file while a check fails. A pass is named only when that check had one. */
export function failingCheckText(delta: SessionDeltaSummary): string {
  const passedBefore = delta.verificationTransitions.some(
    ({ before, after }) => before === 'passed' && after === 'failed',
  );
  return `changed, and a check ${passedBefore ? 'that passed before ' : ''}fails now`;
}

/** The counts of a delta in words. Only what happened is named, so this is empty when nothing did. */
export function deltaCountsText(delta: SessionDeltaSummary): string {
  const { counts } = delta;
  const files = (count: number) => `${count} ${count === 1 ? 'file' : 'files'}`;
  const parts = [
    counts.invalidated > 0 && `${files(counts.invalidated)} changed after a full check passed`,
    counts.regressed > 0 && `${files(counts.regressed)} ${failingCheckText(delta)}`,
    counts.newlyProven > 0 && `${files(counts.newlyProven)} checked`,
  ].filter((part) => part !== false);
  return parts.join('; ');
}

/**
 * Compiles counterfactual (`planned`) steering intents and observed session telemetry into a
 * structured, evidence-backed Steering Brief ready to paste into an agent session or read via CLI/MCP.
 */
export function compileSteeringBrief(
  view: SessionView,
  intents: ReadonlyArray<SteeringIntent>,
  options: {
    sessionId?: string;
    links?: CanvasLinksInput | null;
    delta?: SessionDeltaSummary | null;
    structural?: SessionStructuralSummary | null;
  } = {},
): CompiledSteeringBrief {
  const { sessionId, links, delta, structural } = options;

  // Map unedited callers per edited target file
  const callersByTarget = new Map<string, Array<{ path: string; rule?: string }>>();
  const allUneditedCallers = new Set<string>();

  if (links) {
    for (const lf of links.files) {
      if (lf.status !== 'linked') continue;
      const targetKey = lf.relativePath ?? lf.path;
      for (const n of lf.neighbours) {
        if (n.direction === 'imported-by' && !n.changed && n.path && !n.role) {
          allUneditedCallers.add(n.path);
          const list = callersByTarget.get(targetKey) ?? [];
          if (!list.some((c) => c.path === n.path)) {
            list.push({ path: n.path });
          }
          callersByTarget.set(targetKey, list);
          if (lf.path !== targetKey) {
            callersByTarget.set(lf.path, list);
          }
        }
      }
    }
  }

  const decoupledCallerSet = new Set<string>();
  const directives: CompiledSteeringBrief['directives'] = [];

  for (const intent of intents) {
    const cleanTarget = intent.targetPath.replace(/^(?:mod:|imp:|up:|file:)/, '');
    const targetCallers =
      callersByTarget.get(cleanTarget) ??
      [...callersByTarget.entries()].find(
        ([k]) => k.endsWith(`/${cleanTarget}`) || cleanTarget.endsWith(`/${k}`),
      )?.[1] ??
      [];

    if (intent.action === 'revert-edit') {
      for (const c of targetCallers) decoupledCallerSet.add(c.path);
      directives.push({
        action: 'revert-edit',
        targetPath: cleanTarget,
        rationale:
          targetCallers.length > 0
            ? `Revert direct edits to \`${cleanTarget}\` to eliminate blast-radius exposure on ${targetCallers.map((c) => `\`${basename(c.path)}\``).join(', ')}.${intent.note ? ` ${intent.note}` : ''}`
            : `Revert edits to \`${cleanTarget}\` and restore prior contract.${intent.note ? ` ${intent.note}` : ''}`,
      });
    } else if (intent.action === 'decouple-caller') {
      decoupledCallerSet.add(cleanTarget);
      directives.push({
        action: 'decouple-caller',
        targetPath: cleanTarget,
        rationale: `Update or decouple downstream caller \`${cleanTarget}\` so it matches the modified interface.${intent.note ? ` ${intent.note}` : ''}`,
      });
    } else if (intent.action === 'reroute-via') {
      for (const c of targetCallers) decoupledCallerSet.add(c.path);
      const via = intent.viaPath?.trim() || 'shared adapter boundary';
      directives.push({
        action: 'reroute-via',
        targetPath: cleanTarget,
        viaPath: via,
        rationale: `Reroute \`${cleanTarget}\` changes through \`${via}\` instead of mutating downstream callers directly.${intent.note ? ` ${intent.note}` : ''}`,
      });
    } else if (intent.action === 'verify-first') {
      directives.push({
        action: 'verify-first',
        targetPath: cleanTarget,
        rationale: `Run the tests, typecheck or build that cover \`${cleanTarget}\` before you change more.${intent.note ? ` ${intent.note}` : ''}`,
      });
    }
  }

  const decoupledCallers = [...decoupledCallerSet];
  const remainingExposedCallers = [...allUneditedCallers].filter((c) => !decoupledCallerSet.has(c));
  const pendingVerificationPaths = view.changes.files.filter(isUnchecked).map((f) => f.path);

  const failingRuns = openFailures(view.verified.runs);
  const lineCounts = lineDelta({
    ...view.strip,
    ...(view.changes.files.some((file) => file.linesUnknown) ? { linesUnknown: true } : {}),
  });
  const preferredVerifyCommand =
    failingRuns[0]?.command ??
    view.verified.runs.find((r) => r.method === 'test')?.command ??
    view.verified.runs.find((r) => r.method !== 'lint' && r.method !== 'design')?.command;

  const lines: string[] = [];
  lines.push(`## Salidium: what is open and what to do next${sessionId ? ` (${sessionId})` : ''}`);
  lines.push('');
  lines.push('### 1. What the record shows');
  lines.push(`- **Verdict**: ${view.verdict.headline}`);
  lines.push(
    `- **Changes**: ${view.changes.atLeast ? 'at least ' : ''}${view.changes.files.length} changed ${view.changes.files.length === 1 ? 'file' : 'files'} ${lineCounts ? `(${lineCounts}) ` : ''}in ${view.turns.length} ${view.turns.length === 1 ? 'turn' : 'turns'}.`,
  );
  const counted = delta ? deltaCountsText(delta) : '';
  if (delta && counted) {
    const since = `${delta.label.charAt(0).toUpperCase()}${delta.label.slice(1)}`;
    lines.push(`- **${since}**: ${counted}.`);
  }
  if (failingRuns.length > 0) {
    for (const fail of failingRuns.slice(0, 2)) {
      lines.push(
        `- **Failing check**: \`${fail.command}\` (${fail.label})${fail.failureExcerpt ? `: \`${fail.failureExcerpt.slice(0, 140)}\`` : ''}`,
      );
    }
  }
  if (pendingVerificationPaths.length > 0) {
    lines.push(
      `- **Not checked since the last change**: ${pendingVerificationPaths.map((p) => `\`${p}\``).join(', ')}`,
    );
  }
  if (allUneditedCallers.size > 0) {
    lines.push(
      `- **Not changed, but import a changed file**: ${[...allUneditedCallers].map((p) => `\`${p}\``).join(', ')}`,
    );
  }
  if (structural && hasStructuralFindings(structural)) {
    const structBits: string[] = [];
    if (structural.invariantViolationsCount > 0) {
      structBits.push(
        `${structural.invariantViolationsCount} broken ${structural.invariantViolationsCount === 1 ? 'invariant' : 'invariants'}`,
      );
    }
    if (structural.contractDiffsCount > 0) {
      structBits.push(
        `${structural.contractDiffsCount} contract ${structural.contractDiffsCount === 1 ? 'diff' : 'diffs'}`,
      );
    }
    if (structural.soundnessRegressions > 0) {
      structBits.push(
        `${structural.soundnessRegressions} soundness ${structural.soundnessRegressions === 1 ? 'regression' : 'regressions'}`,
      );
    }
    if (structural.dataflowFindingsCount > 0) {
      structBits.push(
        `${structural.dataflowFindingsCount} dataflow ${structural.dataflowFindingsCount === 1 ? 'finding' : 'findings'}`,
      );
    }
    if (structural.cyclesDelta > 0) {
      structBits.push(
        `${structural.cyclesDelta} new ${structural.cyclesDelta === 1 ? 'cycle' : 'cycles'}`,
      );
    }
    lines.push(`- **Structural Impact (${structural.riskLevel} risk)**: ${structBits.join(', ')}.`);
  }

  lines.push('');
  lines.push('### 2. What to do next (proposed, not done)');
  if (directives.length > 0) {
    for (const d of directives) {
      const tag =
        d.action === 'revert-edit'
          ? '[REVERT]'
          : d.action === 'decouple-caller'
            ? '[DECOUPLE]'
            : d.action === 'reroute-via'
              ? '[REROUTE]'
              : '[VERIFY]';
      lines.push(`- **${tag}** ${d.rationale}`);
    }
    if (decoupledCallers.length > 0) {
      lines.push(
        `- **Simulated Impact**: Protects/decouples ${decoupledCallers.length} downstream ${decoupledCallers.length === 1 ? 'caller' : 'callers'} (${decoupledCallers.map((c) => `\`${basename(c)}\``).join(', ')}).`,
      );
    }
  } else {
    if (failingRuns.length > 0) {
      lines.push(
        `- **[FIX]** Make \`${failingRuns[0]?.command}\` pass before you change more files.`,
      );
    }
    if (allUneditedCallers.size > 0) {
      lines.push(
        `- **[VERIFY]** See whether the files that import a changed file still fit it: ${[...allUneditedCallers].map((c) => `\`${basename(c)}\``).join(', ')}.`,
      );
    }
    if (pendingVerificationPaths.length > 0) {
      lines.push(
        `- **[VERIFY]** Run the tests, typecheck or build that cover ${pendingVerificationPaths.map((p) => `\`${basename(p)}\``).join(', ')}.`,
      );
    }
  }

  if (structural && hasStructuralFindings(structural)) {
    for (const inv of structural.invariants.slice(0, 3)) {
      const anchor = inv.path ? ` (\`${inv.path}${inv.line ? `:${inv.line}` : ''}\`)` : '';
      lines.push(`- **[INVARIANT]** Fix rule \`${inv.ruleId}\`: ${inv.message}${anchor}`);
    }
    for (const df of structural.dataflow.slice(0, 3)) {
      lines.push(
        `- **[SECURITY]** Sanitize ${df.sourceKind} -> ${df.sinkKind} flow at \`${df.path}${df.line ? `:${df.line}` : ''}\`: ${df.detail}`,
      );
    }
    for (const sd of structural.soundness.slice(0, 2)) {
      lines.push(
        `- **[SOUNDNESS]** Resolve compiler soundness ${sd.kind} on \`${sd.name}\` in \`${sd.path}${sd.line ? `:${sd.line}` : ''}\` (open sites ${sd.beforeOpen} -> ${sd.afterOpen}).`,
      );
    }
    for (const cd of structural.contracts.filter((c) => c.change === 'removed').slice(0, 2)) {
      const anchor = cd.path ? ` (\`${cd.path}${cd.line ? `:${cd.line}` : ''}\`)` : '';
      lines.push(
        `- **[CONTRACT]** Verify removed ${cd.kind} ${cd.role} contract \`${cd.key}\`${anchor} does not break consumers.`,
      );
    }
    for (const cycle of structural.newCycles.slice(0, 2)) {
      lines.push(
        `- **[CYCLE]** Break new dependency cycle: \`${cycle.join(' -> ')} -> ${cycle[0] ?? ''}\`.`,
      );
    }
  }

  lines.push('');
  lines.push('### 3. Before the turn ends');
  lines.push(
    `- Run ${preferredVerifyCommand ? `\`${preferredVerifyCommand}\`` : 'the tests of this project'} and see that every check passes.`,
  );
  if (structural?.affectedTests && structural.affectedTests.length > 0) {
    const testPaths = structural.affectedTests
      .slice(0, 4)
      .map((t) => `\`${t.path}\``)
      .join(', ');
    lines.push(`- See that the tests of what was changed pass: ${testPaths}.`);
  }

  return {
    ...(sessionId ? { sessionId } : {}),
    epistemic: 'planned',
    headline:
      directives.length > 0
        ? `${directives.length} counterfactual steering ${directives.length === 1 ? 'directive' : 'directives'} (${decoupledCallers.length} downstream ${decoupledCallers.length === 1 ? 'caller' : 'callers'} protected)`
        : 'Automated verification & blast-radius steering brief',
    decoupledCallers,
    remainingExposedCallers,
    pendingVerificationPaths,
    directives,
    markdown: lines.join('\n'),
  };
}
