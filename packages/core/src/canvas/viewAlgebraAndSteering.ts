import type { CanvasBriefSpec, CanvasBriefTokenSegment } from '@salidium/protocol';
import { isUnchecked, lineDelta, type SessionView } from '../projections/projectSession.ts';
import {
  hasStructuralFindings,
  type SessionStructuralSummary,
} from '../query/structuralSummary.ts';
import { basename } from '../state/changeLog.ts';
import { isWithinFolder } from '../verification/folders.ts';
import { openFailures } from '../verification/judgeRuns.ts';
import type { CanvasLinksInput } from './composeCanvasSpec.ts';
import type { SessionDeltaScope, SessionDeltaSummary } from './computeSessionDelta.ts';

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

export interface CanvasViewMatch {
  query: string;
  tokens: string[];
  matchedFiles: string[];
  matchedFilePaths: string[];
  matchedModules: string[];
  matchedClaims: string[];
  matchedVerifications: string[];
  matchedMethods: string[];
  matchedCallers: string[];
  matchedCallerPaths: string[];
  matchedRefs: string[];
  totalMatches: number;
  hasMatches: boolean;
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

const STRUCTURED_FILTER_TOKEN_RE =
  /^(?:drift:(?:invalidated|regressed|blast-expanded)|status:(?:unverified|verified|failed))$/;

/**
 * Evaluates a structured or substring View Algebra query against a `CanvasBriefSpec` and
 * optional `SessionDeltaSummary`.
 *
 * Supported structured tokens (case-insensitive, single or space-separated):
 * - `drift:invalidated`: edited files whose verification was invalidated (`✓ -> ?` in
 *   `delta?.verificationTransitions` or `f.status === 'unverified'` after a prior pass /
 *   `spec.move3Verification.invalidatedCount > 0`)
 * - `drift:regressed`: edited files or verifications with `✓ -> ✗` in `delta?.verificationTransitions`
 *   or `f.status === 'failed'`
 * - `drift:blast-expanded`: edited files (and newly added files in `delta?.filesAdded`) when
 *   `delta ? delta.blastRadiusDelta.unverifiedDependentsAfter > 0 : spec.move2Footprint.blastRadius.unverifiedDependents > 0`
 * - `status:unverified`: edited files where `f.status !== 'verified'`
 * - `status:verified`: edited files where `f.status === 'verified'`
 * - `status:failed`: edited files where `f.status === 'failed'`
 *
 * When a token matches edited files, modules containing those files and claims citing those
 * files are also matched.
 */
export function evaluateViewQuery(
  spec: CanvasBriefSpec,
  rawQuery: string,
  delta?: SessionDeltaSummary | null,
): CanvasViewMatch {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    return {
      query: rawQuery,
      tokens: [],
      matchedFiles: [],
      matchedFilePaths: [],
      matchedModules: [],
      matchedClaims: [],
      matchedVerifications: [],
      matchedMethods: [],
      matchedCallers: [],
      matchedCallerPaths: [],
      matchedRefs: [],
      totalMatches: 0,
      hasMatches: false,
      summaryText: 'No filter query active.',
    };
  }

  // Extract editedFiles from spec.move2Footprint (with fallback to file tokens in spec.moves)
  const editedFiles: Array<{
    path: string;
    status: 'verified' | 'unverified' | 'failed';
    module?: string;
    drift?: string;
  }> = [...(spec.move2Footprint?.editedFiles ?? [])];

  if (editedFiles.length === 0 && spec.moves) {
    const seenPaths = new Set<string>();
    for (const move of spec.moves) {
      for (const seg of move.segments) {
        if (seg.kind === 'token' && seg.tokenKind === 'file' && seg.focusPath) {
          if (seenPaths.has(seg.focusPath)) continue;
          seenPaths.add(seg.focusPath);
          editedFiles.push({
            path: seg.focusPath,
            status: seg.tone === 'bad' ? 'failed' : seg.tone === 'warn' ? 'unverified' : 'verified',
            ...(seg.deltaStatus ? { drift: seg.deltaStatus } : {}),
          });
        }
      }
    }
  }

  const modules = spec.move2Footprint?.modules ?? [];
  const allClaimsMap = new Map<
    string,
    { id: string; text: string; citedFiles?: string[]; files?: string[]; refs?: string[] }
  >();
  const rawClaims = spec.move1Intent?.claims ?? spec.claims ?? [];
  for (const c of rawClaims) {
    allClaimsMap.set(c.id, c);
  }
  if (allClaimsMap.size === 0 && spec.moves) {
    for (const m of spec.moves) {
      const citedFiles = m.segments
        .filter((s): s is CanvasBriefTokenSegment => s.kind === 'token' && Boolean(s.focusPath))
        .map((s) => s.focusPath as string);
      allClaimsMap.set(`move:${m.kind}`, {
        id: `move:${m.kind}`,
        text: m.plainText,
        citedFiles,
        refs: m.refs,
      });
    }
  }
  const allClaims = [...allClaimsMap.values()];
  const verificationMethods = spec.move3Verification?.methods ?? [];

  const rawTokens = trimmed
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const structuredTokens = rawTokens
    .map((t) => t.toLowerCase())
    .filter((t) => STRUCTURED_FILTER_TOKEN_RE.test(t));
  const textTokens = rawTokens
    .filter((t) => !STRUCTURED_FILTER_TOKEN_RE.test(t.toLowerCase()))
    .map((t) => t.toLowerCase());

  const matchedFilesSet = new Set<string>();
  const matchedModulesSet = new Set<string>();
  const matchedClaimsSet = new Set<string>();
  const matchedVerificationsSet = new Set<string>();
  const matchedCallersSet = new Set<string>();

  const hasInvalidatedTransition = Boolean(
    delta?.verificationTransitions?.some(
      (t) => t.transition === '✓ -> ?' || (t.transition as string) === '✓→?',
    ),
  );
  const hasRegressedTransition = Boolean(
    delta?.verificationTransitions?.some(
      (t) => t.transition === '✓ -> ✗' || (t.transition as string) === '✓→✗',
    ),
  );
  const hasPriorPassOrInvalidated =
    hasInvalidatedTransition ||
    (spec.move3Verification?.invalidatedCount ?? 0) > 0 ||
    (delta?.counts?.invalidated ?? 0) > 0 ||
    verificationMethods.some(
      (m) => m.stale === true || m.status === 'stale' || m.outcome === 'pass',
    );

  if (structuredTokens.length > 0) {
    for (const tok of structuredTokens) {
      if (tok === 'drift:invalidated') {
        for (const f of editedFiles) {
          const fileDrift = f.drift ?? delta?.driftByPath?.[f.path];
          if (
            fileDrift === 'invalidated' ||
            (f.status === 'unverified' && hasPriorPassOrInvalidated) ||
            (hasInvalidatedTransition && f.status !== 'verified')
          ) {
            matchedFilesSet.add(f.path);
          }
        }
        if (matchedFilesSet.size === 0 && hasInvalidatedTransition) {
          for (const p of delta?.filesModified ?? []) {
            matchedFilesSet.add(p);
          }
          for (const af of delta?.activeFiles ?? []) {
            if (af.drift === 'invalidated') matchedFilesSet.add(af.path);
          }
        }
        for (const t of delta?.verificationTransitions ?? []) {
          if (t.transition === '✓ -> ?' || (t.transition as string) === '✓→?') {
            matchedVerificationsSet.add(t.method);
          }
        }
      } else if (tok === 'drift:regressed') {
        for (const f of editedFiles) {
          const fileDrift = f.drift ?? delta?.driftByPath?.[f.path];
          if (
            f.status === 'failed' ||
            fileDrift === 'regressed' ||
            (hasRegressedTransition && f.status !== 'verified')
          ) {
            matchedFilesSet.add(f.path);
          }
        }
        if (hasRegressedTransition && matchedFilesSet.size === 0) {
          for (const f of editedFiles) {
            matchedFilesSet.add(f.path);
          }
          for (const p of delta?.filesModified ?? []) {
            matchedFilesSet.add(p);
          }
        }
        for (const t of delta?.verificationTransitions ?? []) {
          if (t.transition === '✓ -> ✗' || (t.transition as string) === '✓→✗') {
            matchedVerificationsSet.add(t.method);
          }
        }
        for (const m of verificationMethods) {
          if (m.status === 'failed' || m.outcome === 'fail') {
            matchedVerificationsSet.add(m.method);
          }
        }
      } else if (tok === 'drift:blast-expanded') {
        const blastExpanded = delta
          ? (delta.blastRadiusDelta?.unverifiedDependentsAfter ?? 0) > 0
          : (spec.move2Footprint?.blastRadius?.unverifiedDependents ?? 0) > 0;
        if (blastExpanded) {
          for (const f of editedFiles) {
            matchedFilesSet.add(f.path);
          }
          for (const added of delta?.filesAdded ?? []) {
            matchedFilesSet.add(added);
          }
          for (const caller of delta?.blastRadiusDelta?.newlyExposedDependents ??
            spec.move2Footprint?.blastRadius?.untouchedCallers ??
            []) {
            matchedCallersSet.add(caller);
          }
        } else {
          for (const f of editedFiles) {
            const fileDrift = f.drift ?? delta?.driftByPath?.[f.path];
            if (fileDrift === 'blast-expanded') {
              matchedFilesSet.add(f.path);
            }
          }
        }
      } else if (tok === 'status:unverified') {
        for (const f of editedFiles) {
          if (f.status !== 'verified') {
            matchedFilesSet.add(f.path);
          }
        }
      } else if (tok === 'status:verified') {
        for (const f of editedFiles) {
          if (f.status === 'verified') {
            matchedFilesSet.add(f.path);
          }
        }
      } else if (tok === 'status:failed') {
        for (const f of editedFiles) {
          if (f.status === 'failed') {
            matchedFilesSet.add(f.path);
          }
        }
        for (const m of verificationMethods) {
          if (m.status === 'failed' || m.outcome === 'fail') {
            matchedVerificationsSet.add(m.method);
          }
        }
      }
    }

    // If additional text tokens were provided alongside structured tokens, narrow matched files
    if (textTokens.length > 0) {
      const textQuery = textTokens.join(' ');
      for (const fp of [...matchedFilesSet]) {
        const lowerFp = fp.toLowerCase();
        const matchesText =
          textTokens.every((tt) => lowerFp.includes(tt)) || lowerFp.includes(textQuery);
        if (!matchesText) {
          matchedFilesSet.delete(fp);
        }
      }
    }
  } else {
    // Substring matching across files, modules, claims, verification methods, and callers
    const queryLower = trimmed.toLowerCase();
    for (const f of editedFiles) {
      if (
        f.path.toLowerCase().includes(queryLower) ||
        f.module?.toLowerCase().includes(queryLower) ||
        textTokens.every((tt) => f.path.toLowerCase().includes(tt))
      ) {
        matchedFilesSet.add(f.path);
      }
    }
    for (const m of modules) {
      const modId = m.id || m.name || '';
      const modName = m.name ?? m.id;
      if (modId.toLowerCase().includes(queryLower) || modName.toLowerCase().includes(queryLower)) {
        matchedModulesSet.add(modId);
        for (const fp of m.files ?? []) {
          matchedFilesSet.add(fp);
        }
      }
    }
    for (const c of allClaims) {
      if (c.text.toLowerCase().includes(queryLower) || c.id.toLowerCase().includes(queryLower)) {
        matchedClaimsSet.add(c.id);
      }
    }
    for (const vm of verificationMethods) {
      if (
        vm.method.toLowerCase().includes(queryLower) ||
        vm.label?.toLowerCase().includes(queryLower) ||
        vm.command?.toLowerCase().includes(queryLower)
      ) {
        matchedVerificationsSet.add(vm.method);
      }
    }
    for (const caller of spec.move2Footprint?.blastRadius?.untouchedCallers ?? []) {
      if (caller.toLowerCase().includes(queryLower)) {
        matchedCallersSet.add(caller);
      }
    }
  }

  // Propagate matched files to modules containing those files and claims citing those files
  if (matchedFilesSet.size > 0) {
    for (const m of modules) {
      const modId = m.id || m.name || '';
      const containsMatchedFile = (m.files ?? []).some(
        (mf) =>
          matchedFilesSet.has(mf) ||
          [...matchedFilesSet].some((fp) => fp.endsWith(`/${mf}`) || mf.endsWith(`/${fp}`)),
      );
      if (containsMatchedFile && modId) {
        matchedModulesSet.add(modId);
      }
    }
    for (const ef of editedFiles) {
      if (matchedFilesSet.has(ef.path) && ef.module) {
        matchedModulesSet.add(ef.module);
      }
    }
    for (const c of allClaims) {
      const citedList = c.citedFiles ?? c.files ?? [];
      const citesMatchedFile =
        citedList.some(
          (cf) =>
            matchedFilesSet.has(cf) ||
            [...matchedFilesSet].some((fp) => fp.endsWith(`/${cf}`) || cf.endsWith(`/${fp}`)),
        ) ||
        (c.refs ?? []).some((r) => {
          const cleanRef = r.replace(/^file:/, '');
          return (
            matchedFilesSet.has(cleanRef) ||
            [...matchedFilesSet].some(
              (fp) => fp.endsWith(`/${cleanRef}`) || cleanRef.endsWith(`/${fp}`),
            )
          );
        }) ||
        [...matchedFilesSet].some((fp) => c.text.includes(fp) || c.text.includes(basename(fp)));
      if (citesMatchedFile) {
        matchedClaimsSet.add(c.id);
      }
    }
  }

  const matchedFiles = [...matchedFilesSet];
  const matchedModules = [...matchedModulesSet];
  const matchedClaims = [...matchedClaimsSet];
  const matchedVerifications = [...matchedVerificationsSet];
  const matchedCallers = [...matchedCallersSet];
  const matchedRefs = [
    ...matchedFiles.map((f) => `file:${f}`),
    ...matchedCallers.map((c) => `file:${c}`),
    ...matchedClaims,
  ];
  const totalMatches =
    matchedFiles.length +
    matchedModules.length +
    matchedClaims.length +
    matchedVerifications.length +
    matchedCallers.length;

  return {
    query: rawQuery,
    tokens: rawTokens,
    matchedFiles,
    matchedFilePaths: matchedFiles,
    matchedModules,
    matchedClaims,
    matchedVerifications,
    matchedMethods: matchedVerifications,
    matchedCallers,
    matchedCallerPaths: matchedCallers,
    matchedRefs,
    totalMatches,
    hasMatches: totalMatches > 0,
    summaryText:
      totalMatches === 0
        ? `0 matches for "${trimmed}".`
        : `${matchedFiles.length} ${matchedFiles.length === 1 ? 'file' : 'files'}, ${matchedModules.length} ${matchedModules.length === 1 ? 'module' : 'modules'}, ${matchedClaims.length} ${matchedClaims.length === 1 ? 'claim' : 'claims'} match "${trimmed}".`,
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
