import type {
  Epistemic,
  GroundedClaimItem,
  GroundedPlanItem,
  SessionAskCitationKind,
} from '@salidium/protocol';
import type { CanvasLinksInput } from '../canvas/composeCanvasSpec.ts';
import { computeSessionDelta, type SessionDeltaSummary } from '../canvas/computeSessionDelta.ts';
import type {
  CommandRow,
  FileRow,
  ReviewGroup,
  SessionView,
  TurnRow,
  VerificationRow,
} from '../projections/projectSession.ts';
import { isCredentialDumpCommand, isSensitivePath } from '../redaction/sensitivePaths.ts';
import { basename, clip } from '../state/changeLog.ts';
import { ownEntry } from '../state/keyedRecord.ts';
import type { RunState } from '../state/runState.ts';
import { openFailures } from '../verification/judgeRuns.ts';
import {
  buildExplorerDeepLink,
  hasStructuralFindings,
  type SessionStructuralSummary,
} from './structuralSummary.ts';

export type SessionQueryIntent =
  | 'structural'
  | 'failure'
  | 'verification'
  | 'grounding'
  | 'blast-radius'
  | 'file'
  | 'review'
  | 'remaining'
  | 'commands'
  | 'commits'
  | 'subagents'
  | 'delta'
  | 'approach'
  | 'changes'
  | 'general';

export type SessionQueryCoverage = 'direct' | 'partial' | 'needs-synthesis';

export interface SessionQueryEvidenceItem {
  id: string;
  kind: SessionAskCitationKind;
  label: string;
  detail?: string;
  meta?: string;
  tone?: 'good' | 'warn' | 'bad' | 'neutral' | 'accent';
  epistemic: Epistemic;
  ref?: string;
  path?: string;
  explorerHref?: string;
}

export interface SessionQuerySuggestedAction {
  label: string;
  kind: 'checks' | 'steps' | 'overview' | 'steer' | 'filter' | 'explorer';
  filterQuery?: string;
  explorerHref?: string;
}

export interface SessionCallerMatch {
  callerPath: string;
  targetPath: string;
}

export interface SessionQueryResult {
  query: string;
  intent: SessionQueryIntent;
  coverage: SessionQueryCoverage;
  epistemic: Epistemic;
  tone: 'good' | 'warn' | 'bad' | 'neutral';
  summary: string;
  detail?: string;
  evidence: SessionQueryEvidenceItem[];
  matchedFiles: FileRow[];
  matchedRuns: VerificationRow[];
  matchedReviews: ReviewGroup[];
  matchedTurns: TurnRow[];
  matchedCommands: CommandRow[];
  matchedClaims: GroundedClaimItem[];
  matchedCallers: SessionCallerMatch[];
  suggestedActions: SessionQuerySuggestedAction[];
  looksLikeQuestion: boolean;
}

export interface SessionStarterQuestion {
  label: string;
  query: string;
  tone?: 'good' | 'warn' | 'bad' | 'neutral';
}

export interface EvidenceCatalogItem {
  id: string;
  kind: SessionAskCitationKind;
  label: string;
  detail?: string;
  ref?: string;
  path?: string;
  epistemic: Epistemic;
  snippet: string;
}

export interface QuerySessionOptions {
  files?: ReadonlyArray<FileRow>;
  links?: CanvasLinksInput | null;
  delta?: SessionDeltaSummary | null;
  structural?: SessionStructuralSummary | null;
  cwd?: string;
}

const QUESTION_STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'any',
  'are',
  'about',
  'after',
  'all',
  'also',
  'as',
  'at',
  'be',
  'been',
  'being',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'explain',
  'file',
  'files',
  'for',
  'from',
  'get',
  'had',
  'has',
  'have',
  'how',
  'in',
  'into',
  'is',
  'it',
  'its',
  'me',
  'of',
  'on',
  'or',
  'please',
  'session',
  'should',
  'show',
  'still',
  'summarize',
  'tell',
  'that',
  'the',
  'their',
  'them',
  'there',
  'these',
  'they',
  'this',
  'to',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'who',
  'why',
  'will',
  'with',
  'would',
  'agent',
]);

const SYNTHESIS_CUES =
  /\b(why|explain|reason|compare|difference|actually|instead|intent|cause|root\s+cause|decide|decided|tradeoff|trade-off|should\s+i|safe\s+to\s+merge|ready\s+to\s+merge|summarize)\b/i;

const QUESTION_LEAD =
  /^(?:why|what|which|where|when|who|how|did|does|do|is|are|was|were|can|could|should|has|have|explain|compare|summarize|tell\s+me)\b/i;

function normalizePath(path: string): string {
  return path.replaceAll('\\', '/');
}

function relativeDisplayPath(path: string, cwd?: string): string {
  const norm = normalizePath(path);
  if (!cwd) return norm;
  const base = normalizePath(cwd).replace(/\/+$/, '');
  if (base && norm.startsWith(`${base}/`)) return norm.slice(base.length + 1);
  return norm;
}

function cleanProse(text: string): string {
  return text
    .replace(/[\u2014\u2013]/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTerms(query: string): string[] {
  const raw = query
    .toLowerCase()
    .replace(/[?!,;()[\]{}'"`]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const filtered = raw.filter((t) => !QUESTION_STOP_WORDS.has(t));
  return filtered.length > 0 ? filtered : raw;
}

function collectUneditedCallers(links?: CanvasLinksInput | null): SessionCallerMatch[] {
  if (!links) return [];
  const out: SessionCallerMatch[] = [];
  const seen = new Set<string>();
  for (const lf of links.files) {
    if (lf.status !== 'linked') continue;
    const targetPath = lf.relativePath ?? lf.path;
    for (const n of lf.neighbours) {
      if (n.direction === 'imported-by' && !n.changed && n.path && !n.role) {
        const key = `${n.path}->${targetPath}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ callerPath: n.path, targetPath });
      }
    }
  }
  return out;
}

function fileMatchesTerm(filePath: string, term: string): boolean {
  const norm = normalizePath(filePath).toLowerCase();
  const base = basename(norm).toLowerCase();
  const stem = base.replace(/\.[^.]+$/, '');
  if (norm === term || base === term || stem === term) return true;
  if (term.includes('/') || term.includes('.')) {
    return norm.includes(term);
  }
  return term.length >= 3 && (base.includes(term) || norm.includes(`/${term}`));
}

function findNamedFiles(
  terms: ReadonlyArray<string>,
  rawLower: string,
  files: ReadonlyArray<FileRow>,
): FileRow[] {
  const exact: FileRow[] = [];
  const partial: FileRow[] = [];
  const seen = new Set<string>();

  for (const f of files) {
    const norm = normalizePath(f.path).toLowerCase();
    const base = basename(norm).toLowerCase();
    const stem = base.replace(/\.[^.]+$/, '');
    const isExact =
      rawLower.includes(base) ||
      terms.some((t) => t === base || (t.length >= 4 && t === stem) || norm.endsWith(`/${t}`));
    if (isExact) {
      seen.add(f.path);
      exact.push(f);
    } else if (terms.some((t) => fileMatchesTerm(f.path, t))) {
      partial.push(f);
    }
  }

  return exact.length > 0 ? exact : partial.filter((f) => !seen.has(f.path));
}

function fileVerificationText(file: FileRow): string {
  if (file.verificationLevel === 'test') {
    return file.verifiedBy ? `verified by ${file.verifiedBy}` : 'verified by tests';
  }
  if (file.verificationLevel === 'static-check') {
    return file.verifiedBy
      ? `static check only (${file.verifiedBy})`
      : 'verified by static check only';
  }
  if (file.verifiedAfter) {
    return file.verifiedBy ? `verified (${file.verifiedBy})` : 'verified after edit';
  }
  return 'no full check after the last edit';
}

function fileToEvidence(file: FileRow, cwd?: string): SessionQueryEvidenceItem {
  const rel = relativeDisplayPath(file.path, cwd);
  const delta = `+${file.linesAdded}${file.linesRemoved > 0 ? ` -${file.linesRemoved}` : ''}`;
  const turnsNote =
    file.turnIndexes.length > 0
      ? `Turn ${file.turnIndexes.map((idx) => idx + 1).join(', ')}`
      : undefined;
  const detailParts = [
    fileVerificationText(file),
    turnsNote,
    file.reason?.text ? cleanProse(clip(file.reason.text, 140)) : undefined,
  ].filter(Boolean);
  return {
    id: `file:${file.path}`,
    kind: 'file',
    label: basename(file.path),
    detail: detailParts.join(' · '),
    meta: `${delta} · ${rel}`,
    tone: file.verifiedAfter ? 'good' : 'warn',
    epistemic: file.verifiedAfter ? 'inferred' : 'observed',
    ref: file.lastCallId,
    path: file.path,
  };
}

function runToEvidence(run: VerificationRow): SessionQueryEvidenceItem {
  const counts =
    run.counts?.total !== undefined ? ` (${run.counts.passed ?? 0}/${run.counts.total})` : '';
  const detailParts = [
    `${run.method} ${run.outcome}${counts}`,
    run.stale ? 'stale after later edit' : undefined,
    run.scope === 'partial' ? 'partial scope' : undefined,
    run.failureExcerpt ? cleanProse(clip(run.failureExcerpt, 160)) : undefined,
    run.failureExcerpt ? undefined : run.note,
  ].filter(Boolean);
  return {
    id: `check:${run.id}`,
    kind: 'check',
    label: run.label || run.command || run.method,
    detail: detailParts.join(' · '),
    meta: run.command ? clip(run.command, 64) : undefined,
    tone:
      run.outcome === 'fail' || run.outcome === 'partial'
        ? 'bad'
        : run.stale
          ? 'warn'
          : run.outcome === 'pass'
            ? 'good'
            : 'neutral',
    epistemic: run.epistemic,
    ref: run.callId,
  };
}

function reviewToEvidence(group: ReviewGroup): SessionQueryEvidenceItem {
  const first = group.items[0];
  return {
    id: `review:${group.rule}`,
    kind: 'review',
    label: group.label,
    detail: first?.detail
      ? cleanProse(clip(first.detail, 150))
      : first?.instance
        ? first.instance
        : first?.summary && first.summary !== group.label
          ? cleanProse(clip(first.summary, 150))
          : undefined,
    meta: group.occurrences > 1 ? `${group.occurrences}x` : group.severity,
    tone: group.severity === 'high' ? 'bad' : 'warn',
    epistemic: first?.epistemic ?? 'inferred',
    ref: first?.refs[0],
  };
}

function claimToEvidence(claim: GroundedClaimItem): SessionQueryEvidenceItem {
  const statusLabel: Record<GroundedClaimItem['grounding'], string> = {
    corroborated: 'Proven by test',
    'static-checked': 'Static check only',
    'implemented-unverified': 'Edited, unchecked',
    'announced-only': 'Announced, no edit observed',
    contradicted: 'Contradicted by observed checks',
    superseded: 'Superseded later',
    unverifiable: 'Unverifiable',
  };
  return {
    id: `claim:${claim.id}`,
    kind: 'claim',
    label: cleanProse(clip(claim.text, 120)),
    detail: `${statusLabel[claim.grounding]}${claim.reason ? ` · ${cleanProse(clip(claim.reason, 120))}` : ''}`,
    tone:
      claim.grounding === 'contradicted'
        ? 'bad'
        : claim.grounding === 'announced-only' || claim.grounding === 'implemented-unverified'
          ? 'warn'
          : claim.grounding === 'corroborated'
            ? 'good'
            : 'neutral',
    epistemic: claim.epistemic,
    ref: claim.refs[0] ?? claim.id,
    path: claim.matchedFiles[0],
  };
}

function planItemToEvidence(item: GroundedPlanItem): SessionQueryEvidenceItem {
  return {
    id: `plan:${item.id}`,
    kind: 'claim',
    label: cleanProse(clip(item.text, 120)),
    detail: item.reason ? `${item.status} · ${cleanProse(item.reason)}` : item.status,
    tone:
      item.grounding === 'announced-only' || item.grounding === 'implemented-unverified'
        ? 'warn'
        : item.grounding === 'corroborated'
          ? 'good'
          : 'neutral',
    epistemic: item.epistemic,
    ref: item.refs[0],
    path: item.matchedFiles[0],
  };
}

function commandToEvidence(cmd: CommandRow): SessionQueryEvidenceItem {
  const exitText =
    cmd.exit?.code !== undefined
      ? `exit ${cmd.exit.code}`
      : cmd.status === 'failed'
        ? 'failed'
        : cmd.status;
  return {
    id: `cmd:${cmd.callId}`,
    kind: 'command',
    label: clip(cmd.command, 96),
    detail: [cmd.description ? cleanProse(clip(cmd.description, 100)) : undefined, exitText]
      .filter(Boolean)
      .join(' · '),
    meta: cmd.turnIndex !== undefined ? `Turn ${cmd.turnIndex + 1}` : undefined,
    tone:
      cmd.status === 'failed' || (cmd.exit?.code !== undefined && cmd.exit.code !== 0)
        ? 'bad'
        : 'neutral',
    epistemic: 'observed',
    ref: cmd.callId,
  };
}

function turnToEvidence(turn: TurnRow): SessionQueryEvidenceItem {
  const label = cleanProse(clip(turn.headline || turn.prompt || `Turn ${turn.index + 1}`, 110));
  const detailParts = [
    turn.files.length > 0
      ? `${turn.files.length} ${turn.files.length === 1 ? 'file' : 'files'} (+${turn.linesAdded} -${turn.linesRemoved})`
      : 'No file edits',
    turn.verifications.length > 0
      ? `${turn.verifications.length} ${turn.verifications.length === 1 ? 'check' : 'checks'}`
      : undefined,
  ].filter(Boolean);
  return {
    id: `turn:${turn.index}`,
    kind: 'turn',
    label: `Turn ${turn.index + 1}: ${label}`,
    detail: detailParts.join(' · '),
    meta: turn.outcome,
    tone: turn.outcome === 'failed' ? 'bad' : 'neutral',
    epistemic: 'observed',
    ref: turn.activities[0]?.callId ?? turn.claims[0]?.refs[0],
  };
}

function subagentToEvidence(sub: SessionView['subagents'][number]): SessionQueryEvidenceItem {
  return {
    id: `subagent:${sub.id}`,
    kind: 'subagent',
    label: cleanProse(sub.description || sub.agentType || sub.id),
    detail: sub.lastMessage
      ? cleanProse(clip(sub.lastMessage, 150))
      : sub.endedAt
        ? 'Finished without a final message'
        : 'Still running',
    meta: `${sub.toolCalls} ${sub.toolCalls === 1 ? 'tool call' : 'tool calls'}`,
    tone: sub.endedAt ? 'neutral' : 'accent',
    epistemic: sub.lastMessage ? 'reported' : 'observed',
    ref: sub.eventId,
  };
}

function callerToEvidence(match: SessionCallerMatch, cwd?: string): SessionQueryEvidenceItem {
  return {
    id: `caller:${match.callerPath}:${match.targetPath}`,
    kind: 'caller',
    label: basename(match.callerPath),
    detail: `Unedited caller importing ${basename(match.targetPath)}`,
    meta: relativeDisplayPath(match.callerPath, cwd),
    tone: 'warn',
    epistemic: 'inferred',
    path: match.callerPath,
  };
}

function isSafeCommand(cmd: CommandRow): boolean {
  return !isCredentialDumpCommand(cmd.command);
}

function dedupeEvidence(items: SessionQueryEvidenceItem[], limit = 10): SessionQueryEvidenceItem[] {
  const out: SessionQueryEvidenceItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Pure, deterministic session Q&A engine shared across the UI command palette, Answer sheet,
 * and daemon evidence catalog builder. Runs in under 5 ms with zero model calls.
 */
function structuralToEvidence(
  structural: SessionStructuralSummary,
  filterTerms: ReadonlyArray<string> = [],
): SessionQueryEvidenceItem[] {
  const items: SessionQueryEvidenceItem[] = [];
  const matchesFilter = (hay: string): boolean => {
    if (filterTerms.length === 0) return true;
    const low = hay.toLowerCase();
    return filterTerms.some((t) => low.includes(t));
  };

  for (const inv of structural.invariants) {
    const locMeta = inv.path ? `${inv.path}${inv.line ? `:${inv.line}` : ''}` : undefined;
    if (!matchesFilter(`${inv.ruleId} ${inv.message} ${inv.path ?? ''}`)) continue;
    items.push({
      id: `struct-inv:${inv.ruleId}:${inv.path ?? ''}:${inv.line ?? 0}`,
      kind: 'review',
      label: `Invariant broken: ${inv.ruleId}`,
      detail: cleanProse(clip(inv.message, 160)),
      meta: locMeta,
      tone: inv.severity === 'must' ? 'bad' : 'warn',
      epistemic: 'observed',
      path: inv.path,
      explorerHref: buildExplorerDeepLink(structural.repoId, {
        tab: 'edits',
        path: inv.path,
        line: inv.line,
      }),
    });
  }

  for (const df of structural.dataflow) {
    const locMeta = `${df.path}${df.line ? `:${df.line}` : ''}`;
    if (!matchesFilter(`${df.sourceKind} ${df.sinkKind} ${df.detail} ${df.path}`)) continue;
    items.push({
      id: `struct-df:${df.id}`,
      kind: 'review',
      label: `Dataflow (${df.sourceKind} -> ${df.sinkKind})`,
      detail: cleanProse(clip(df.detail, 160)),
      meta: locMeta,
      tone: df.severity === 'high' ? 'bad' : 'warn',
      epistemic: 'observed',
      path: df.path,
      explorerHref: buildExplorerDeepLink(structural.repoId, {
        tab: 'health',
        path: df.path,
        line: df.line,
      }),
    });
  }

  for (const sd of structural.soundness) {
    const locMeta = `${sd.path}${sd.line ? `:${sd.line}` : ''}`;
    if (!matchesFilter(`${sd.name} ${sd.kind} ${sd.path}`)) continue;
    items.push({
      id: `struct-sound:${sd.path}:${sd.name}`,
      kind: 'review',
      label: `Soundness ${sd.kind}: ${sd.name}`,
      detail: `Open compiler sites ${sd.beforeOpen} -> ${sd.afterOpen}`,
      meta: locMeta,
      tone: sd.kind === 'regression' ? 'bad' : 'warn',
      epistemic: 'observed',
      path: sd.path,
      explorerHref: buildExplorerDeepLink(structural.repoId, {
        tab: 'edits',
        path: sd.path,
        line: sd.line,
      }),
    });
  }

  for (const cd of structural.contracts) {
    const locMeta = cd.path ? `${cd.path}${cd.line ? `:${cd.line}` : ''}` : undefined;
    if (!matchesFilter(`${cd.change} ${cd.kind} ${cd.role} ${cd.key} ${cd.path ?? ''}`)) continue;
    const crossNote =
      cd.crossRepoCount && cd.crossRepoCount > 0
        ? ` (${cd.crossRepoCount} cross-repo ${cd.crossRepoCount === 1 ? 'target' : 'targets'})`
        : '';
    items.push({
      id: `struct-contract:${cd.change}:${cd.kind}:${cd.key}`,
      kind: 'review',
      label: `Contract ${cd.change}: ${cd.kind} ${cd.key}`,
      detail: `${cd.role} contract${crossNote}`,
      meta: locMeta,
      tone: cd.change === 'removed' ? 'bad' : 'warn',
      epistemic: 'observed',
      path: cd.path,
      explorerHref: buildExplorerDeepLink(structural.repoId, {
        tab: 'edits',
        path: cd.path,
        line: cd.line,
      }),
    });
  }

  for (const cycle of structural.newCycles.slice(0, 3)) {
    const cycleText = `${cycle.join(' -> ')} -> ${cycle[0] ?? ''}`;
    if (!matchesFilter(`cycle ${cycleText}`)) continue;
    items.push({
      id: `struct-cycle:${cycle.join(':')}`,
      kind: 'review',
      label: 'New dependency cycle',
      detail: cleanProse(clip(cycleText, 160)),
      tone: 'bad',
      epistemic: 'observed',
      explorerHref: buildExplorerDeepLink(structural.repoId, { tab: 'edits' }),
    });
  }

  for (const test of structural.affectedTests ?? []) {
    if (!matchesFilter(`test ${test.path} ${test.reason ?? ''}`)) continue;
    items.push({
      id: `struct-test:${test.path}`,
      kind: 'check',
      label: basename(test.path),
      detail: test.reason ? cleanProse(clip(test.reason, 120)) : `${test.confidence} affected test`,
      meta: `${test.confidence} · ${test.path}`,
      tone: test.confidence === 'proved' ? 'accent' : 'neutral',
      epistemic: test.confidence === 'proved' ? 'observed' : 'inferred',
      path: test.path,
      explorerHref: buildExplorerDeepLink(structural.repoId, {
        tab: 'edits',
        path: test.path,
      }),
    });
  }

  return items;
}

function summarizeStructuralHeadline(structural: SessionStructuralSummary): string {
  const parts: string[] = [];
  if (structural.invariantViolationsCount > 0) {
    parts.push(
      `${structural.invariantViolationsCount} broken ${structural.invariantViolationsCount === 1 ? 'invariant' : 'invariants'}`,
    );
  }
  if (structural.dataflowFindingsCount > 0) {
    parts.push(
      `${structural.dataflowFindingsCount} dataflow ${structural.dataflowFindingsCount === 1 ? 'finding' : 'findings'}`,
    );
  }
  if (structural.soundnessRegressions > 0) {
    parts.push(
      `${structural.soundnessRegressions} soundness ${structural.soundnessRegressions === 1 ? 'regression' : 'regressions'}`,
    );
  }
  if (structural.contractDiffsCount > 0) {
    parts.push(
      `${structural.contractDiffsCount} contract ${structural.contractDiffsCount === 1 ? 'diff' : 'diffs'}`,
    );
  }
  if (structural.cyclesDelta > 0) {
    parts.push(
      `${structural.cyclesDelta} new dependency ${structural.cyclesDelta === 1 ? 'cycle' : 'cycles'}`,
    );
  }
  if (parts.length > 0) {
    return `Engine analysis flagged ${parts.join(', ')} (${structural.riskLevel} structural risk).`;
  }
  if (structural.edgesDelta !== 0 || structural.couplingDelta !== 0) {
    return `Engine analysis shows ${structural.couplingDelta >= 0 ? '+' : ''}${structural.couplingDelta.toFixed(2)} coupling delta (${structural.edgesDelta >= 0 ? '+' : ''}${structural.edgesDelta} cross-subsystem edges) with no broken invariants or contract regressions.`;
  }
  return 'Engine analysis found no broken invariants, contract diffs, soundness regressions, or boundary dataflow issues.';
}

const ASKS_OUTCOME =
  /\b(clean|ok|okay|succeed(?:s|ed)?|works?|run|ran|result|complain\w*|report(?:s|ed)?|find|found|say|said|output)\b/i;
/** A file named with its ending. "Next.js" looks the same, so it only stops an assurance. */
const FILE_WITH_ENDING =
  /[\w@/-][\w@./-]*\.(?:[cm]?[jt]sx?|py|go|rs|rb|java|kts?|swift|cs|c|cc|cpp|h|hpp|php|vue|svelte|css|scss|html|sql|sh|json|ya?ml|toml|md)\b/i;
const ASKS_WHY = /\b(why|reasons?|what\s+for)\b/i;
const ASKS_FAILURE =
  /\b(fail(?:s|ed|ing|ure|ures)?|error(?:s)?|broke|broken|violat\w*|red|crash(?:ed|es|ing)?|bug(?:s)?|exception(?:s)?|stack\s*trace)\b/i;
const ASKS_VERIFICATION =
  /\b(unverif(?:ied|y)?|uncheck(?:ed)?|untested|not\s+check(?:ed)?|not\s+test(?:ed)?|not\s+verif(?:ied)?|verif(?:y|ied|ication|ying)?|test(?:s|ed|ing)?|suite(?:s)?|check(?:s|ed|ing)?|pass(?:es|ed|ing)?|green|coverage|stale)\b/i;

const METHOD_WORDS: ReadonlyArray<[VerificationRow['method'], RegExp]> = [
  ['lint', /\b(?:lint|linter|linting|eslint|biome|ruff|clippy|stylelint)\b/i],
  ['typecheck', /\b(?:type[\s-]?checks?|type[\s-]?checked|typings|tsc|mypy|pyright)\b/i],
  ['build', /\b(?:builds?|built|compiles?|compiled|compilation)\b/i],
  ['test', /\b(?:tests?|test\s+suites?|suites?|vitest|jest|pytest)\b/i],
];
const METHOD_NAMES: Partial<Record<VerificationRow['method'], string>> = {
  lint: 'lint',
  typecheck: 'type check',
  build: 'build',
  test: 'test',
};

/** The kinds of check a question is about. None for a question for files, which is a wider one. */
function methodsAskedAbout(q: string): VerificationRow['method'][] {
  if (/\b(?:files?|which|untested|affected|add(?:ed)?|wrote|written)\b/i.test(q)) return [];
  return METHOD_WORDS.filter(([, words]) => words.test(q)).map(([method]) => method);
}

/** What the runs of one kind show. `runs` and `failing` are newest first. */
function answerForMethod(
  method: VerificationRow['method'],
  runs: readonly VerificationRow[],
  failing: readonly VerificationRow[],
): Pick<SessionQueryResult, 'summary' | 'tone' | 'detail'> {
  const name = METHOD_NAMES[method] ?? method;
  const [failure] = failing;
  const [newest] = runs;
  if (failure)
    return {
      tone: 'bad',
      summary: `The last ${name} run that showed a result failed: ${failure.label}.`,
      detail: failure.failureExcerpt ? cleanProse(clip(failure.failureExcerpt, 180)) : failure.note,
    };
  if (!newest) return { tone: 'neutral', summary: `No ${name} run was observed in this session.` };
  if (newest.outcome === 'unknown')
    return {
      tone: 'neutral',
      summary: `A ${name} run was observed, but not its result.`,
      detail: newest.note,
    };
  const open = [
    newest.scope === 'partial' ? 'It ran only a part.' : '',
    newest.stale ? 'Files changed after it began.' : '',
  ].filter(Boolean);
  return {
    tone: open.length > 0 ? 'warn' : 'good',
    summary: [`The last ${name} run passed: ${newest.label}.`, ...open].join(' '),
  };
}

const WORST_FIRST: ReadonlyArray<SessionQueryResult['tone']> = ['bad', 'warn', 'neutral', 'good'];

/** Each kind on its own, the worst first, so a pass of one never speaks for the other. */
function answerForMethods(
  methods: readonly VerificationRow['method'][],
  runs: readonly VerificationRow[],
  failing: readonly VerificationRow[],
): Pick<SessionQueryResult, 'summary' | 'tone' | 'detail'> {
  const answers = methods
    .map((method) =>
      answerForMethod(
        method,
        runs.filter((run) => run.method === method),
        failing.filter((run) => run.method === method),
      ),
    )
    .sort((a, b) => WORST_FIRST.indexOf(a.tone) - WORST_FIRST.indexOf(b.tone));
  return {
    tone: answers[0]?.tone ?? 'neutral',
    summary: answers.map((answer) => answer.summary).join(' '),
    detail: answers.find((answer) => answer.detail)?.detail,
  };
}

/** Whether a check was run on a file, or named it in what it printed about a failure. */
function mentionsFile(run: VerificationRow, file: string): boolean {
  const said = `${run.command ?? ''} ${run.label} ${run.failureExcerpt ?? ''}`.toLowerCase();
  const name = basename(file).toLowerCase();
  return said.split(/[^\w@.-]+/).some((word) => word === name);
}

/** What the runs that mention one file show. A run of that file alone is all that was asked for. */
function answerForFile(
  runs: readonly VerificationRow[],
  openFailing: readonly VerificationRow[],
): Pick<SessionQueryResult, 'summary' | 'tone' | 'detail'> {
  const answer = answerForMethods(
    [...new Set(runs.map((run) => run.method))],
    runs.map((run) => ({ ...run, scope: 'full' as const })),
    openFailing.filter((run) => runs.includes(run)),
  );
  // Which tests of the file ran is in the command.
  const command = runs[0]?.command;
  return { ...answer, detail: answer.detail ?? (command && `Command: ${clip(command, 160)}`) };
}

export function querySession(
  rawQuery: string,
  view: SessionView,
  options: QuerySessionOptions = {},
): SessionQueryResult {
  const query = rawQuery.trim();
  const q = query.toLowerCase();
  const terms = extractTerms(query);
  const files = options.files && options.files.length > 0 ? options.files : view.changes.files;
  const structural = options.structural ?? null;
  const openReviews = view.review.groups.filter((g) => g.severity !== 'info');
  const askedMethods = methodsAskedAbout(q);
  const openFailing = openFailures(view.verified.runs);
  // "Did lint fail?" is about lint, also while a test fails.
  const failingRuns =
    askedMethods.length > 0
      ? openFailing.filter((run) => askedMethods.includes(run.method))
      : openFailing;
  const unverifiedFiles = files.filter((f) => !f.verifiedAfter);
  const allCallers = collectUneditedCallers(options.links);
  const groundingClaims = view.grounding?.claims ?? [];
  const groundingPlan = view.grounding?.planItems ?? [];
  const safeCommands = view.changes.commands.filter(isSafeCommand);
  const namedFiles = findNamedFiles(terms, q, files);

  const looksLikeQuestion = query.endsWith('?') || QUESTION_LEAD.test(query);
  const asksSynthesis = SYNTHESIS_CUES.test(q);

  const asksStructural =
    /\b(invariant(?:s)?|broken\s+rule(?:s)?|architectur(?:e|al)\s+rule(?:s)?|rule(?:s)?\s+(?:(?:are|were|got|is|was|have\s+been)\s+)?(?:broken|violat(?:ed|ion|ions)|fail(?:ed|ing))|contract(?:s)?|api\s+diff(?:s)?|boundary\s+diff(?:s)?|dataflow|taint|ssrf|sql\s+injection|security\s+(?:finding|issue|risk)(?:s)?|soundness|open\s+site(?:s)?|coupling|cycle(?:s)?|circular|structural|affected\s+test(?:s)?)\b/i.test(
      q,
    );
  const asksFailure = ASKS_FAILURE.test(q);
  const asksBlastRadius =
    /\b(caller(?:s)?|depend(?:s|ed|ing|ent|ents|ency|encies)?|downstream|blast|impact(?:ed|s)?|break(?:s|ing)?|imported\s+by|import\s+this|(?:who|what)\s+(?:calls|uses|imports)|(?:called|used)\s+by|unedited)\b/i.test(
      q,
    );
  const asksGrounding =
    /\b(contradict(?:s|ed|ing|ion|ions)?|announced|claim(?:s|ed|ing)?|lie(?:s|d)?|lying|hallucinat(?:e|ed|es|ing|ion|ions)?|plan|todo(?:s)?|stale\s+plan|accurate|truth)\b/i.test(
      q,
    );
  const asksVerification = ASKS_VERIFICATION.test(q);
  const asksReview =
    /\b(review(?:s|ed)?|flag(?:s|ged)?|warn(?:s|ing|ings|ed)?|risk(?:s|y)?|destructive|attention)\b/i.test(
      q,
    );
  const asksRemaining =
    /\b(left|remaining|next\s+step(?:s)?|pending|unfinished|waiting|blocked|open\s+items)\b/i.test(
      q,
    );
  const asksSubagents = /\b(subagent(?:s)?|delegat(?:e|ed|ing|ion)?|worker(?:s)?)\b/i.test(q);
  const asksCommits = /\b(commit|commits|committed|sha|git|branch|push|pushed)\b/i.test(q);
  const asksCommands = /\b(command|commands|ran|run\s+any|shell|bash|terminal|script)\b/i.test(q);
  const turnMatch = /\bturn\s*#?(\d+)\b/i.exec(q);
  const asksDelta =
    Boolean(turnMatch) ||
    /\b(since\s+last\s+pass|since\s+pass|last\s+turn|latest\s+turn|invalidated|regressed|drifted|drift)\b/i.test(
      q,
    );
  const asksApproach =
    /\b(approach|abandoned|pivot|pivoted|switched|why\s+did\s+(?:it|the\s+agent)|how\s+does|how\s+did)\b/i.test(
      q,
    );
  const asksChanges =
    /\b(what\s+changed|changed|edits|edited|modified|diff|touched|summary)\b/i.test(q);
  // "Did you break anything?" is about the checks first, and only then about who uses the files.
  const asksIfItBroke =
    /\bbreak(?:s|ing)?\b/i.test(q) &&
    !/\b(?:callers?|depend\w*|downstream|blast|impact\w*|import\w*|unedited)\b/i.test(q);
  const namesFile = namedFiles.some((file) => q.includes(basename(file.path).toLowerCase()));

  const matchedRuns = view.verified.runs
    .filter((r) => {
      if (asksFailure) return failingRuns.includes(r);
      const hay =
        `${r.label ?? ''} ${r.command ?? ''} ${r.method} ${r.outcome} ${r.failureExcerpt ?? ''}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    })
    .slice(0, 6);

  const matchedReviews = openReviews
    .filter((g) => {
      if (asksReview) return true;
      const hay = `${g.label} ${g.rule} ${g.items.map((i) => i.summary).join(' ')}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    })
    .slice(0, 6);

  const matchedCommands = safeCommands
    .filter((c) => {
      const hay = `${c.command} ${c.description ?? ''}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    })
    .slice(0, 6);

  const matchedTurns = view.turns
    .filter((t) => {
      if (turnMatch?.[1]) {
        return t.index === Number.parseInt(turnMatch[1], 10) - 1;
      }
      const hay =
        `${t.headline ?? ''} ${t.prompt ?? ''} ${t.lastMessage ?? ''} ${t.files.join(' ')} ${t.claims.map((c) => c.text).join(' ')}`.toLowerCase();
      return terms.some((term) => hay.includes(term));
    })
    .slice(0, 6);

  const matchedClaims = groundingClaims
    .filter((c) => {
      const hay =
        `${c.text} ${c.reason ?? ''} ${c.citedFiles.join(' ')} ${c.matchedFiles.join(' ')} ${c.grounding}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    })
    .slice(0, 6);

  const matchedCallers = allCallers
    .filter((c) => {
      if (namedFiles.length > 0) {
        return namedFiles.some(
          (nf) =>
            normalizePath(nf.path).endsWith(normalizePath(c.targetPath)) ||
            basename(nf.path) === basename(c.targetPath),
        );
      }
      if (asksBlastRadius) return true;
      const hay = `${c.callerPath} ${c.targetPath}`.toLowerCase();
      return terms.some((t) => hay.includes(t));
    })
    .slice(0, 8);

  // 0. Structural attribution (invariants, contracts, dataflow, soundness, coupling, affected tests)
  if (asksStructural) {
    if (!structural) {
      return {
        query,
        intent: 'structural',
        coverage: 'partial',
        epistemic: 'observed',
        tone: 'neutral',
        summary:
          'No repository structural analysis is linked to this session yet. Open the repository in Explorer to compute invariants, contract diffs, soundness, and boundary dataflow.',
        evidence: dedupeEvidence([
          ...openReviews.slice(0, 3).map(reviewToEvidence),
          ...namedFiles.slice(0, 3).map((f) => fileToEvidence(f, options.cwd)),
        ]),
        matchedFiles: namedFiles,
        matchedRuns,
        matchedReviews: openReviews.slice(0, 4),
        matchedTurns,
        matchedCommands,
        matchedClaims,
        matchedCallers,
        suggestedActions: [
          { label: 'Open Explorer', kind: 'explorer', explorerHref: '#/explore?tab=edits' },
          { label: 'Open Checks', kind: 'checks' },
        ],
        looksLikeQuestion,
      };
    }

    const allStructEvidence = structuralToEvidence(structural);
    const hasFindings = hasStructuralFindings(structural);
    const tone: SessionQueryResult['tone'] =
      structural.invariantViolationsCount > 0 ||
      structural.soundnessRegressions > 0 ||
      structural.cyclesDelta > 0 ||
      structural.dataflow.some((d) => d.severity === 'high') ||
      structural.contracts.some((c) => c.change === 'removed')
        ? 'bad'
        : hasFindings
          ? 'warn'
          : 'good';

    const defaultTab: 'edits' | 'health' | 'drift' =
      structural.dataflowFindingsCount > 0 && structural.invariantViolationsCount === 0
        ? 'health'
        : hasFindings
          ? 'edits'
          : 'drift';
    const explorerHref = buildExplorerDeepLink(structural.repoId, { tab: defaultTab });

    return {
      query,
      intent: 'structural',
      coverage: asksSynthesis && hasFindings ? 'partial' : 'direct',
      epistemic: 'observed',
      tone,
      summary: summarizeStructuralHeadline(structural),
      detail:
        structural.affectedTests && structural.affectedTests.length > 0
          ? `Affected tests: ${structural.affectedTests
              .slice(0, 4)
              .map((t) => basename(t.path))
              .join(', ')}.`
          : undefined,
      evidence: dedupeEvidence(allStructEvidence.slice(0, 8)),
      matchedFiles: namedFiles.length > 0 ? namedFiles : unverifiedFiles.slice(0, 4),
      matchedRuns,
      matchedReviews: openReviews.slice(0, 3),
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions: [
        { label: 'Open in Explorer', kind: 'explorer', explorerHref },
        ...(hasFindings ? [{ label: 'Draft steer', kind: 'steer' as const }] : []),
      ],
      looksLikeQuestion,
    };
  }

  // The state of other files is no answer to a question about a file that was not edited.
  const otherFile = namedFiles.length === 0 ? FILE_WITH_ENDING.exec(query)?.[0] : undefined;
  // "What changed in Next.js?" names no file.
  const asksForItsEdit =
    /\b(?:chang|edit|touch|modif)\w*/i.test(q) && !/^[^/]*\.js$/i.test(otherFile ?? '');
  if (otherFile && (asksFailure || asksBlastRadius || asksVerification || asksForItsEdit)) {
    // A file called pay.test.ts asks for no test by its name alone.
    const rest = q.replace(otherFile.toLowerCase(), ' ');
    const asksWhatFailed = ASKS_FAILURE.test(rest) || asksIfItBroke;
    const asksForAResult = !asksForItsEdit && (asksWhatFailed || ASKS_VERIFICATION.test(rest));
    const itsRuns = asksForAResult
      ? view.verified.runs.filter((run) => mentionsFile(run, otherFile))
      : [];
    if (itsRuns.length > 0)
      return {
        query,
        intent: asksWhatFailed ? 'failure' : 'verification',
        coverage: asksSynthesis ? 'partial' : 'direct',
        epistemic: itsRuns[0]?.epistemic ?? 'observed',
        ...answerForFile(itsRuns, openFailing),
        evidence: dedupeEvidence(itsRuns.slice(0, 6).map(runToEvidence)),
        matchedFiles: [],
        matchedRuns: itsRuns.slice(0, 6),
        matchedReviews: [],
        matchedTurns,
        matchedCommands,
        matchedClaims,
        matchedCallers: [],
        suggestedActions: [{ label: 'Open Checks', kind: 'checks' }],
        looksLikeQuestion,
      };
    // An open failure is no secret, whatever file the question names.
    const isAboutTheChecks =
      asksForAResult &&
      ((asksWhatFailed && failingRuns.length > 0) || methodsAskedAbout(rest).length > 0);
    if (!isAboutTheChecks)
      return {
        query,
        intent: 'file',
        coverage: 'needs-synthesis',
        epistemic: 'observed',
        tone: 'neutral',
        summary: `No edit of ${otherFile} was recorded in this session.`,
        evidence: [],
        matchedFiles: [],
        matchedRuns: matchedRuns.slice(0, 6),
        matchedReviews: [],
        matchedTurns,
        matchedCommands,
        matchedClaims,
        matchedCallers: [],
        suggestedActions: [],
        looksLikeQuestion,
      };
  }

  // 1. Named kinds of check, answered from the runs of those kinds alone
  if (
    askedMethods.length > 0 &&
    (askedMethods.includes('lint') || !namesFile) &&
    (asksVerification || asksFailure || ASKS_OUTCOME.test(q)) &&
    !(asksFailure && failingRuns.length > 0)
  ) {
    const runs = view.verified.runs.filter((run) => askedMethods.includes(run.method));
    const answer = answerForMethods(askedMethods, runs, failingRuns);
    return {
      query,
      intent: 'verification',
      coverage: 'direct',
      epistemic: runs[0]?.epistemic ?? 'observed',
      ...answer,
      evidence: dedupeEvidence([...failingRuns, ...runs].slice(0, 6).map(runToEvidence)),
      matchedFiles: unverifiedFiles.slice(0, 6),
      matchedRuns: runs.slice(0, 6),
      matchedReviews: openReviews.slice(0, 4),
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions: [{ label: 'Open Checks', kind: 'checks' }],
      looksLikeQuestion,
    };
  }

  // 1b. Failure diagnosis
  if (asksFailure || (asksIfItBroke && failingRuns.length > 0)) {
    const failedCmds = safeCommands.filter(
      (c) => c.status === 'failed' || (c.exit?.code !== undefined && c.exit.code !== 0),
    );
    const evidence: SessionQueryEvidenceItem[] = [
      ...failingRuns.slice(0, 4).map(runToEvidence),
      ...failedCmds.slice(-3).reverse().map(commandToEvidence),
      ...openReviews.slice(0, 2).map(reviewToEvidence),
      ...namedFiles.slice(0, 3).map((f) => fileToEvidence(f, options.cwd)),
    ];
    if (failingRuns.length > 0) {
      const latest = failingRuns[0];
      const excerpt = latest?.failureExcerpt ? cleanProse(clip(latest.failureExcerpt, 180)) : '';
      return {
        query,
        intent: 'failure',
        coverage: asksSynthesis ? 'partial' : 'direct',
        epistemic: latest?.epistemic ?? 'observed',
        tone: 'bad',
        summary: `${latest?.label || latest?.method || 'A check'} failed${latest?.command ? ` (${clip(latest.command, 72)})` : ''}.`,
        detail: excerpt || latest?.caveats[0],
        evidence: dedupeEvidence(evidence),
        matchedFiles: namedFiles.length > 0 ? namedFiles : unverifiedFiles.slice(0, 6),
        matchedRuns: failingRuns.slice(0, 4),
        matchedReviews: openReviews.slice(0, 4),
        matchedTurns,
        matchedCommands: failedCmds.slice(-4).reverse(),
        matchedClaims,
        matchedCallers,
        suggestedActions: [
          { label: 'Open Checks', kind: 'checks' },
          { label: 'Filter failed', kind: 'filter', filterQuery: 'status:failed' },
          { label: 'Draft steer', kind: 'steer' },
        ],
        looksLikeQuestion,
      };
    }
    if (failedCmds.length > 0) {
      const latestCmd = failedCmds[failedCmds.length - 1];
      return {
        query,
        intent: 'failure',
        coverage: asksSynthesis ? 'partial' : 'direct',
        epistemic: 'observed',
        tone: 'bad',
        summary: `No test or build check failed, but ${failedCmds.length} shell ${failedCmds.length === 1 ? 'command' : 'commands'} exited non-zero (latest: ${clip(latestCmd?.command ?? '', 64)}).`,
        evidence: dedupeEvidence(evidence),
        matchedFiles: namedFiles,
        matchedRuns: view.verified.runs.slice(0, 4),
        matchedReviews: openReviews.slice(0, 4),
        matchedTurns,
        matchedCommands: failedCmds.slice(-4).reverse(),
        matchedClaims,
        matchedCallers,
        suggestedActions: [
          { label: 'Open Steps', kind: 'steps' },
          { label: 'Open Checks', kind: 'checks' },
        ],
        looksLikeQuestion,
      };
    }
    const unseen = view.verified.runs.filter((run) => run.outcome === 'unknown').length;
    return {
      query,
      intent: 'failure',
      coverage: 'direct',
      epistemic: 'observed',
      tone:
        unverifiedFiles.length > 0
          ? 'warn'
          : view.verified.runs.length > unseen
            ? 'good'
            : 'neutral',
      summary:
        view.verified.runs.length > 0
          ? `No failing checks or failed commands were observed across ${view.verified.runs.length} check ${view.verified.runs.length === 1 ? 'run' : 'runs'}.${unseen > 0 ? ` The result of ${unseen} was not seen.` : ''}`
          : 'No failing checks were observed, though no verification checks ran in this session.',
      evidence: dedupeEvidence([
        ...view.verified.runs.slice(0, 3).map(runToEvidence),
        ...unverifiedFiles.slice(0, 3).map((f) => fileToEvidence(f, options.cwd)),
      ]),
      matchedFiles: unverifiedFiles.slice(0, 6),
      matchedRuns: view.verified.runs.slice(0, 4),
      matchedReviews: openReviews.slice(0, 4),
      matchedTurns,
      matchedCommands: [],
      matchedClaims,
      matchedCallers,
      suggestedActions: [{ label: 'Open Checks', kind: 'checks' }],
      looksLikeQuestion,
    };
  }

  // 2. Blast radius and downstream callers
  if (asksBlastRadius) {
    const scopeFiles = namedFiles.length > 0 ? namedFiles : files;
    const callers = matchedCallers;
    const evidence: SessionQueryEvidenceItem[] = [
      ...callers.slice(0, 6).map((c) => callerToEvidence(c, options.cwd)),
      ...scopeFiles.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
    ];
    if (!options.links) {
      return {
        query,
        intent: 'blast-radius',
        coverage: 'partial',
        epistemic: 'inferred',
        tone: 'neutral',
        summary:
          'Dependency map links are not loaded for this session yet. Open Overview to inspect or allow repository mapping.',
        evidence: dedupeEvidence(scopeFiles.slice(0, 5).map((f) => fileToEvidence(f, options.cwd))),
        matchedFiles: scopeFiles.slice(0, 6),
        matchedRuns,
        matchedReviews,
        matchedTurns,
        matchedCommands,
        matchedClaims,
        matchedCallers: [],
        suggestedActions: [{ label: 'Open Overview', kind: 'overview' }],
        looksLikeQuestion,
      };
    }
    const targetPhrase =
      namedFiles.length === 1
        ? ` ${basename(namedFiles[0]?.path ?? '')}`
        : ` the edited ${scopeFiles.length === 1 ? 'file' : 'files'}`;
    const inMap = new Set(
      options.links.files
        .filter((file) => file.status === 'linked')
        .map((file) => normalizePath(file.path)),
    );
    const outsideMap = scopeFiles.filter((file) => !inMap.has(normalizePath(file.path))).length;
    const uncovered = asksIfItBroke ? scopeFiles.filter((file) => !file.verifiedAfter).length : 0;
    let summary: string;
    if (scopeFiles.length === 0) summary = 'No edits were recorded in this session.';
    else if (callers.length > 0)
      summary = `${callers.length} unedited downstream ${callers.length === 1 ? 'caller imports' : 'callers import'}${targetPhrase}.`;
    else if (outsideMap === scopeFiles.length)
      summary = `Which files use${targetPhrase} is not known, because no project map covers ${scopeFiles.length === 1 ? 'it' : 'them'}.`;
    else
      summary = `No unedited downstream callers were found importing${targetPhrase} in the project map.${
        outsideMap > 0 ? ` ${outsideMap} of ${scopeFiles.length} files are not in it.` : ''
      }`;
    if (uncovered > 0)
      summary += ` ${uncovered} of ${scopeFiles.length} ${scopeFiles.length === 1 ? 'file has' : 'files have'} no passing check that covers the last edit.`;
    return {
      query,
      intent: 'blast-radius',
      coverage: asksSynthesis && callers.length > 0 ? 'partial' : 'direct',
      epistemic: 'inferred',
      tone:
        callers.length > 0 || uncovered > 0
          ? 'warn'
          : scopeFiles.length === 0 || outsideMap > 0
            ? 'neutral'
            : 'good',
      summary,
      evidence: dedupeEvidence(evidence),
      matchedFiles: scopeFiles.slice(0, 6),
      matchedRuns,
      matchedReviews,
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers: callers,
      suggestedActions:
        callers.length > 0
          ? [
              { label: 'Open Overview', kind: 'overview' },
              { label: 'Filter blast radius', kind: 'filter', filterQuery: 'drift:blast-expanded' },
              { label: 'Draft steer', kind: 'steer' },
            ]
          : [{ label: 'Open Overview', kind: 'overview' }],
      looksLikeQuestion,
    };
  }

  // 3. Specific file inquiry (takes priority over generic verification when a file is named). A word
  // that is only a part of a path names no file when the question is about something else.
  if (
    namedFiles.length > 0 &&
    !asksGrounding &&
    !asksCommits &&
    (namesFile || !(asksSubagents || asksRemaining))
  ) {
    const primary = namedFiles[0];
    const primaryNorm = primary ? normalizePath(primary.path) : '';
    const fileClaims = groundingClaims.filter(
      (c) =>
        c.matchedFiles.some((p) => normalizePath(p) === primaryNorm) ||
        c.citedFiles.some((cf) => primary && basename(cf) === basename(primary.path)),
    );
    const fileTurns = view.turns.filter(
      (t) =>
        primary &&
        (primary.turnIndexes.includes(t.index) ||
          t.files.some((fp) => normalizePath(fp) === primaryNorm)),
    );
    const fileCallers = allCallers.filter(
      (c) =>
        primary &&
        (normalizePath(primary.path).endsWith(normalizePath(c.targetPath)) ||
          basename(primary.path) === basename(c.targetPath)),
    );
    const evidence: SessionQueryEvidenceItem[] = [
      ...namedFiles.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
      ...fileCallers.slice(0, 3).map((c) => callerToEvidence(c, options.cwd)),
      ...fileClaims.slice(0, 3).map(claimToEvidence),
      ...fileTurns.slice(-2).map(turnToEvidence),
    ];

    const summary =
      namedFiles.length === 1 && primary
        ? `${basename(primary.path)} changed (+${primary.linesAdded} -${primary.linesRemoved}, ${fileVerificationText(primary)})${fileCallers.length > 0 ? ` with ${fileCallers.length} unedited ${fileCallers.length === 1 ? 'caller' : 'callers'}` : ''}.`
        : `Matched ${namedFiles.length} edited files (${namedFiles
            .slice(0, 3)
            .map((f) => basename(f.path))
            .join(', ')}).`;

    const latestFileTurn = fileTurns[fileTurns.length - 1];
    const detail = primary?.reason?.text
      ? `Agent note: ${cleanProse(clip(primary.reason.text, 200))}`
      : latestFileTurn?.prompt
        ? `Turn ${latestFileTurn.index + 1} prompt: ${cleanProse(clip(latestFileTurn.prompt, 160))}`
        : undefined;

    return {
      query,
      intent: 'file',
      coverage: asksSynthesis ? (primary?.reason?.text ? 'partial' : 'needs-synthesis') : 'direct',
      epistemic: primary?.verifiedAfter ? 'inferred' : 'observed',
      tone: namedFiles.some((f) => !f.verifiedAfter) || fileCallers.length > 0 ? 'warn' : 'good',
      summary,
      detail,
      evidence: dedupeEvidence(evidence),
      matchedFiles: namedFiles.slice(0, 6),
      matchedRuns,
      matchedReviews,
      matchedTurns: fileTurns.slice(-4),
      matchedCommands,
      matchedClaims: fileClaims.slice(0, 4),
      matchedCallers: fileCallers,
      suggestedActions: [
        {
          label: `Filter to ${basename(primary?.path ?? '')}`,
          kind: 'filter',
          filterQuery: basename(primary?.path ?? ''),
        },
        { label: 'Draft steer', kind: 'steer' },
        { label: 'Open Overview', kind: 'overview' },
      ],
      looksLikeQuestion,
    };
  }

  // 4. Claim and plan grounding
  if (asksGrounding) {
    const flaggedClaims = groundingClaims.filter(
      (c) =>
        c.grounding === 'contradicted' ||
        c.grounding === 'announced-only' ||
        c.grounding === 'implemented-unverified',
    );
    const flaggedPlan = groundingPlan.filter(
      (p) => p.grounding === 'announced-only' || p.grounding === 'implemented-unverified',
    );
    const counts = view.grounding?.counts;
    const issuesTotal = (counts?.contradicted ?? 0) + (counts?.announcedOnly ?? 0);
    const evidence: SessionQueryEvidenceItem[] = [
      ...flaggedClaims.slice(0, 5).map(claimToEvidence),
      ...flaggedPlan.slice(0, 3).map(planItemToEvidence),
      ...(flaggedClaims.length === 0 ? groundingClaims.slice(0, 4).map(claimToEvidence) : []),
    ];

    let summary: string;
    if (issuesTotal > 0) {
      const parts: string[] = [];
      if (counts && counts.contradicted > 0) {
        parts.push(`${counts.contradicted} contradicted`);
      }
      if (counts && counts.announcedOnly > 0) {
        parts.push(`${counts.announcedOnly} announced without observed edits`);
      }
      summary = `Claim grounding found ${parts.join(' and ')}${view.grounding?.stalePlan ? ', plus a stale plan' : ''}.`;
    } else if (groundingClaims.length > 0 || groundingPlan.length > 0) {
      summary = `No contradicted or unedited claims were found across ${groundingClaims.length} grounded ${groundingClaims.length === 1 ? 'claim' : 'claims'} and ${groundingPlan.length} plan ${groundingPlan.length === 1 ? 'item' : 'items'}.`;
    } else {
      summary = 'No asserted claims or plan items were recorded in this session.';
    }

    return {
      query,
      intent: 'grounding',
      coverage: asksSynthesis && issuesTotal > 0 ? 'partial' : 'direct',
      epistemic: 'inferred',
      tone:
        (counts?.contradicted ?? 0) > 0
          ? 'bad'
          : (counts?.announcedOnly ?? 0) > 0 || view.grounding?.stalePlan
            ? 'warn'
            : 'good',
      summary,
      evidence: dedupeEvidence(evidence),
      matchedFiles: namedFiles,
      matchedRuns,
      matchedReviews: openReviews.filter((g) => g.rule === 'claim-without-evidence'),
      matchedTurns,
      matchedCommands,
      matchedClaims:
        flaggedClaims.length > 0 ? flaggedClaims.slice(0, 6) : groundingClaims.slice(0, 6),
      matchedCallers,
      suggestedActions: [{ label: 'Open Checks', kind: 'checks' }],
      looksLikeQuestion,
    };
  }

  // 5. Verification status (explicit verification terms only; never hijacked by bare "why")
  if (asksVerification) {
    const passingRuns = view.verified.runs.filter((r) => r.outcome === 'pass');
    const staticOnly =
      files.length > 0 &&
      unverifiedFiles.length === 0 &&
      files.every((f) => f.verificationLevel === 'static-check');

    let summary: string;
    let tone: SessionQueryResult['tone'] = 'neutral';
    if (failingRuns.length > 0) {
      const latestFail = failingRuns[0];
      summary = `${failingRuns.length} ${failingRuns.length === 1 ? 'check' : 'checks'} failed (latest: ${latestFail?.label || latestFail?.method || 'check'}).${unverifiedFiles.length > 0 ? ` ${unverifiedFiles.length} of ${files.length} edited ${files.length === 1 ? 'file has' : 'files have'} no passing check that covers the last edit.` : ''}`;
      tone = 'bad';
    } else if (files.length === 0) {
      summary =
        passingRuns.length > 0
          ? `No edits were recorded; ${passingRuns.length} ${passingRuns.length === 1 ? 'check' : 'checks'} ran and passed.`
          : 'No edits were recorded and no verification checks ran.';
      tone = passingRuns.length > 0 ? 'good' : 'neutral';
    } else if (unverifiedFiles.length > 0 && passingRuns.length > 0) {
      summary = `${unverifiedFiles.length} of ${files.length} edited ${files.length === 1 ? 'file has' : 'files have'} no passing check that covers the last edit.${view.verified.uncoveredBecause ? ` ${view.verified.uncoveredBecause}` : ''}`;
      tone = 'warn';
    } else if (unverifiedFiles.length > 0) {
      summary = `No covering test, typecheck, or build ran after editing ${unverifiedFiles.length} ${unverifiedFiles.length === 1 ? 'file' : 'files'}.`;
      tone = 'warn';
    } else if (staticOnly) {
      summary = `${files.length === 1 ? 'The edited file' : `All ${files.length} edited files`} passed static checks only; no behavioral test suite ran after the last edit.`;
      tone = 'neutral';
    } else {
      const staticFiles = files.filter((f) => f.verificationLevel === 'static-check').length;
      summary = `${files.length === 1 ? 'The edited file was' : `All ${files.length} edited files were`} verified by passing checks after the last edit.${
        staticFiles > 0
          ? ` ${staticFiles} of them only by a type check or a build, not by a test.`
          : ''
      }`;
      tone = 'good';
    }

    const structVerifyEvidence = structural
      ? structuralToEvidence(structural).filter(
          (e) =>
            e.id.startsWith('struct-sound:') ||
            e.id.startsWith('struct-inv:') ||
            e.id.startsWith('struct-test:'),
        )
      : [];
    const evidence: SessionQueryEvidenceItem[] = [
      ...unverifiedFiles.slice(0, 5).map((f) => fileToEvidence(f, options.cwd)),
      ...view.verified.runs.slice(0, 4).map(runToEvidence),
      ...structVerifyEvidence.slice(0, 3),
      ...openReviews.slice(0, 2).map(reviewToEvidence),
    ];

    return {
      query,
      intent: 'verification',
      coverage: 'direct',
      epistemic: 'inferred',
      tone,
      summary,
      evidence: dedupeEvidence(evidence),
      matchedFiles: unverifiedFiles.length > 0 ? unverifiedFiles.slice(0, 6) : files.slice(0, 6),
      matchedRuns: view.verified.runs.slice(0, 6),
      matchedReviews: openReviews.slice(0, 4),
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions:
        unverifiedFiles.length > 0
          ? [
              { label: 'Filter unverified', kind: 'filter', filterQuery: 'status:unverified' },
              { label: 'Open Checks', kind: 'checks' },
            ]
          : [{ label: 'Open Checks', kind: 'checks' }],
      looksLikeQuestion,
    };
  }

  // 6. Review flags and warnings
  if (asksReview) {
    const structRiskEvidence = structural
      ? structuralToEvidence(structural).filter((e) => !e.id.startsWith('struct-test:'))
      : [];
    const totalRisks = openReviews.length + structRiskEvidence.length;
    const hasHighStruct = Boolean(
      structural &&
        (structural.invariantViolationsCount > 0 ||
          structural.soundnessRegressions > 0 ||
          structural.dataflow.some((d) => d.severity === 'high')),
    );
    return {
      query,
      intent: 'review',
      coverage: 'direct',
      epistemic: 'inferred',
      tone:
        openReviews.some((g) => g.severity === 'high') || hasHighStruct
          ? 'bad'
          : totalRisks > 0
            ? 'warn'
            : 'good',
      summary:
        openReviews.length > 0 && structRiskEvidence.length > 0
          ? `${openReviews.length} review ${openReviews.length === 1 ? 'warning' : 'warnings'} and ${structRiskEvidence.length} structural ${structRiskEvidence.length === 1 ? 'finding' : 'findings'} are open.`
          : openReviews.length > 0
            ? `${openReviews.length} review ${openReviews.length === 1 ? 'warning is' : 'warnings are'} open (${openReviews
                .slice(0, 2)
                .map((g) => g.label)
                .join(', ')}).`
            : structRiskEvidence.length > 0 && structural
              ? summarizeStructuralHeadline(structural)
              : 'No open review warnings are flagged in this session.',
      evidence: dedupeEvidence([
        ...structRiskEvidence.slice(0, 4),
        ...openReviews.slice(0, 6).map(reviewToEvidence),
      ]),
      matchedFiles: unverifiedFiles.slice(0, 4),
      matchedRuns: failingRuns.slice(0, 4),
      matchedReviews: openReviews.slice(0, 6),
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions: [
        { label: 'Open Checks', kind: 'checks' },
        ...(structural && structRiskEvidence.length > 0
          ? [
              {
                label: 'Open in Explorer',
                kind: 'explorer' as const,
                explorerHref: buildExplorerDeepLink(structural.repoId, { tab: 'edits' }),
              },
            ]
          : []),
      ],
      looksLikeQuestion,
    };
  }

  // 7. Remaining work and blockers
  if (asksRemaining) {
    const waiting = view.strip.waiting;
    const leftItems = view.left.items;
    const evidence: SessionQueryEvidenceItem[] = [
      ...leftItems.slice(0, 5).map((item) => ({
        id: `left:${item.id}`,
        kind: (item.source === 'verification' ? 'check' : 'claim') as SessionAskCitationKind,
        label: cleanProse(clip(item.text, 120)),
        detail: `${item.source} · ${item.status}`,
        tone: (item.status === 'failing' ? 'bad' : 'warn') as SessionQueryEvidenceItem['tone'],
        epistemic: item.epistemic,
        ref: item.refs[0],
      })),
      ...unverifiedFiles.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
    ];
    const parts: string[] = [];
    if (waiting)
      parts.push(`waiting on ${waiting.kind} (${cleanProse(clip(waiting.summary, 80))})`);
    if (leftItems.length > 0) {
      parts.push(`${leftItems.length} remaining ${leftItems.length === 1 ? 'item' : 'items'}`);
    }
    if (unverifiedFiles.length > 0) {
      parts.push(
        `${unverifiedFiles.length} unverified ${unverifiedFiles.length === 1 ? 'file' : 'files'}`,
      );
    }
    return {
      query,
      intent: 'remaining',
      coverage: 'direct',
      epistemic: waiting?.epistemic ?? 'inferred',
      tone: waiting || failingRuns.length > 0 ? 'bad' : parts.length > 0 ? 'warn' : 'good',
      summary:
        parts.length > 0
          ? `Still open: ${parts.join(', ')}.`
          : 'No remaining items, active waits, or unverified edits are open.',
      evidence: dedupeEvidence(evidence),
      matchedFiles: unverifiedFiles.slice(0, 6),
      matchedRuns: failingRuns.slice(0, 4),
      matchedReviews: openReviews.slice(0, 4),
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions: [
        { label: 'Open Checks', kind: 'checks' },
        { label: 'Draft steer', kind: 'steer' },
      ],
      looksLikeQuestion,
    };
  }

  // 8. Subagents
  if (asksSubagents) {
    const subs = view.subagents;
    return {
      query,
      intent: 'subagents',
      coverage: asksSynthesis && subs.length > 1 ? 'partial' : 'direct',
      epistemic: 'observed',
      tone: 'neutral',
      summary:
        subs.length > 0
          ? `${subs.length} delegated ${subs.length === 1 ? 'subagent ran' : 'subagents ran'} in this session.`
          : 'No delegated subagents were observed in this session.',
      evidence: dedupeEvidence(subs.slice(0, 8).map(subagentToEvidence)),
      matchedFiles: files.filter((f) => Boolean(f.lastAgentId)).slice(0, 6),
      matchedRuns,
      matchedReviews,
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions: [{ label: 'Open Steps', kind: 'steps' }],
      looksLikeQuestion,
    };
  }

  // 9. Git commits and branches
  if (asksCommits) {
    const commits = view.changes.commits;
    const evidence: SessionQueryEvidenceItem[] = commits
      .slice(-6)
      .reverse()
      .map((c) => ({
        id: `commit:${c.sha || c.callId}`,
        kind: 'commit',
        label: c.sha ? `Commit ${c.sha.slice(0, 7)}` : 'Commit, id not shown in the output',
        detail: c.at,
        epistemic: 'observed',
        ref: c.callId,
      }));
    return {
      query,
      intent: 'commits',
      coverage: 'direct',
      epistemic: 'observed',
      tone: commits.length > 0 ? 'good' : 'neutral',
      summary:
        commits.length > 0
          ? `${commits.length} ${commits.length === 1 ? 'commit was' : 'commits were'} observed (latest ${commits[commits.length - 1]?.sha.slice(0, 7) || 'id not shown in the output'}).`
          : 'No git commits were observed in this session.',
      evidence: dedupeEvidence(evidence),
      matchedFiles: files.slice(0, 4),
      matchedRuns,
      matchedReviews,
      matchedTurns,
      matchedCommands: safeCommands.filter((c) => /\bgit\b/i.test(c.command)).slice(-4),
      matchedClaims,
      matchedCallers,
      suggestedActions: [{ label: 'Open Steps', kind: 'steps' }],
      looksLikeQuestion,
    };
  }

  // 10. Commands
  if (asksCommands) {
    const cmds = matchedCommands.length > 0 ? matchedCommands : safeCommands.slice(-8).reverse();
    return {
      query,
      intent: 'commands',
      coverage: 'direct',
      epistemic: 'observed',
      tone: cmds.some((c) => c.status === 'failed' || (c.exit?.code ?? 0) !== 0)
        ? 'bad'
        : 'neutral',
      summary:
        safeCommands.length > 0
          ? `${safeCommands.length} shell ${safeCommands.length === 1 ? 'command ran' : 'commands ran'} in this session${matchedCommands.length > 0 && matchedCommands.length < safeCommands.length ? ` (${matchedCommands.length} matched)` : ''}.`
          : 'No shell commands were observed in this session.',
      evidence: dedupeEvidence(cmds.slice(0, 8).map(commandToEvidence)),
      matchedFiles: namedFiles,
      matchedRuns,
      matchedReviews,
      matchedTurns,
      matchedCommands: cmds.slice(0, 6),
      matchedClaims,
      matchedCallers,
      suggestedActions: [{ label: 'Open Steps', kind: 'steps' }],
      looksLikeQuestion,
    };
  }

  // 11. Delta and turn-specific inspection
  if (asksDelta) {
    const latestTurn = view.turns[view.turns.length - 1];
    const idx = turnMatch?.[1]
      ? Number.parseInt(turnMatch[1], 10) - 1
      : /\b(?:last|latest)\s+turn\b/i.test(q)
        ? (latestTurn?.index ?? 0)
        : undefined;
    if (idx !== undefined) {
      const turn = view.turns.find((t) => t.index === idx);
      if (!turn)
        return {
          query,
          intent: 'delta',
          coverage: 'direct',
          epistemic: 'observed',
          tone: 'neutral',
          summary: latestTurn
            ? `There is no turn ${idx + 1}. This session has ${view.turns.length} ${view.turns.length === 1 ? 'turn' : 'turns'}.`
            : 'No turns were recorded in this session.',
          evidence: dedupeEvidence(view.turns.slice(-2).map(turnToEvidence)),
          matchedFiles: [],
          matchedRuns: [],
          matchedReviews: [],
          matchedTurns: view.turns.slice(-2),
          matchedCommands: [],
          matchedClaims: [],
          matchedCallers: [],
          suggestedActions: [{ label: 'Open Steps', kind: 'steps' }],
          looksLikeQuestion,
        };
      {
        const turnFiles = files.filter((f) => f.turnIndexes.includes(turn.index));
        return {
          query,
          intent: 'delta',
          coverage: asksSynthesis ? 'partial' : 'direct',
          epistemic: 'observed',
          tone: turn.outcome === 'failed' ? 'bad' : 'neutral',
          summary: `Turn ${turn.index + 1} touched ${turn.files.length} ${turn.files.length === 1 ? 'file' : 'files'} (+${turn.linesAdded} -${turn.linesRemoved}) and ran ${turn.verifications.length} ${turn.verifications.length === 1 ? 'check' : 'checks'}.`,
          detail: turn.prompt ? `Prompt: ${cleanProse(clip(turn.prompt, 180))}` : undefined,
          evidence: dedupeEvidence([
            turnToEvidence(turn),
            ...turnFiles.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
            ...turn.verifications.slice(0, 3).map(runToEvidence),
          ]),
          matchedFiles: turnFiles.slice(0, 6),
          matchedRuns: turn.verifications.slice(0, 4),
          matchedReviews,
          matchedTurns: [turn],
          matchedCommands: safeCommands.filter((c) => c.turnIndex === turn.index).slice(0, 4),
          matchedClaims: groundingClaims.filter((c) => c.turnId === turn.id).slice(0, 4),
          matchedCallers,
          suggestedActions: [
            { label: 'Open Steps', kind: 'steps' },
            {
              label: `Filter Turn ${turn.index + 1}`,
              kind: 'filter',
              filterQuery: `Turn ${turn.index + 1}`,
            },
          ],
          looksLikeQuestion,
        };
      }
    }
    const delta =
      options.delta ?? computeSessionDelta(view, { kind: 'since-last-pass' }, options.links);
    const activePaths = new Set(delta.activeFiles.map((af) => af.path));
    const deltaFiles = files.filter((f) => activePaths.has(f.path));
    return {
      query,
      intent: 'delta',
      coverage: 'direct',
      epistemic: 'inferred',
      tone:
        delta.counts.regressed > 0
          ? 'bad'
          : delta.counts.invalidated > 0 || delta.counts.blastExpanded > 0
            ? 'warn'
            : 'good',
      summary:
        delta.activeFiles.length > 0
          ? `${delta.label}: ${delta.activeFiles.length} active ${delta.activeFiles.length === 1 ? 'file' : 'files'} (${delta.counts.invalidated} invalidated, ${delta.counts.regressed} regressed, ${delta.counts.newlyProven} newly proven).`
          : `${delta.label}: no file edits detected in this window.`,
      evidence: dedupeEvidence(deltaFiles.slice(0, 6).map((f) => fileToEvidence(f, options.cwd))),
      matchedFiles: deltaFiles.slice(0, 6),
      matchedRuns: view.verified.runs.slice(0, 4),
      matchedReviews,
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions: [
        { label: 'Filter invalidated', kind: 'filter', filterQuery: 'drift:invalidated' },
        { label: 'Open Overview', kind: 'overview' },
      ],
      looksLikeQuestion,
    };
  }

  // 12. Approach change and high-level why/how
  if (asksApproach) {
    const ex = view.explained;
    if (ex?.approachChange && /\b(approach|abandoned|pivot|switched)\b/i.test(q)) {
      return {
        query,
        intent: 'approach',
        coverage: 'partial',
        epistemic: 'explained',
        tone: 'neutral',
        summary: `Approach shifted from "${cleanProse(ex.approachChange.from)}" to "${cleanProse(ex.approachChange.to)}".`,
        detail: cleanProse(ex.approachChange.why),
        evidence: dedupeEvidence([
          ...files.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
          ...view.turns.slice(-2).map(turnToEvidence),
        ]),
        matchedFiles: files.slice(0, 6),
        matchedRuns,
        matchedReviews,
        matchedTurns: view.turns.slice(-3),
        matchedCommands,
        matchedClaims,
        matchedCallers,
        suggestedActions: [{ label: 'Open Steps', kind: 'steps' }],
        looksLikeQuestion,
      };
    }
    const evidence: SessionQueryEvidenceItem[] = [
      ...files.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
      ...failingRuns.slice(0, 2).map(runToEvidence),
      ...view.turns.slice(-3).map(turnToEvidence),
    ];
    return {
      query,
      intent: 'approach',
      coverage: ex ? 'partial' : 'needs-synthesis',
      epistemic: ex ? 'explained' : 'observed',
      tone: failingRuns.length > 0 ? 'bad' : unverifiedFiles.length > 0 ? 'warn' : 'neutral',
      summary: ex
        ? cleanProse(ex.why.summary || ex.how.summary || ex.what.summary)
        : `Observed ${files.length} edited ${files.length === 1 ? 'file' : 'files'} across ${view.turns.length} ${view.turns.length === 1 ? 'turn' : 'turns'}. Use model synthesis to explain cross-turn reasoning from these records.`,
      detail: ex?.how.summary ? cleanProse(ex.how.summary) : undefined,
      evidence: dedupeEvidence(evidence),
      matchedFiles: files.slice(0, 6),
      matchedRuns: view.verified.runs.slice(0, 4),
      matchedReviews: openReviews.slice(0, 3),
      matchedTurns: view.turns.slice(-4),
      matchedCommands: safeCommands.slice(-4),
      matchedClaims: groundingClaims.slice(0, 4),
      matchedCallers,
      suggestedActions: [{ label: 'Open Steps', kind: 'steps' }],
      looksLikeQuestion,
    };
  }

  // 13. Why it was changed: the explanation, else only the request, which is no reason
  if (asksChanges && ASKS_WHY.test(q)) {
    const ex = view.explained;
    const before = ex && files.some((f) => (f.lastChangeSeq ?? 0) > ex.basedOnSeq);
    const asked = view.turns.filter((t) => t.prompt).at(-1);
    return {
      query,
      intent: 'approach',
      coverage: ex ? 'partial' : 'needs-synthesis',
      epistemic: ex ? 'explained' : 'observed',
      tone: 'neutral',
      summary: ex
        ? `${cleanProse(ex.why.summary)}${before ? ' (Written before the last edit.)' : ''}`
        : 'No reason was recorded for the changes.',
      detail: asked ? `The request was: ${cleanProse(clip(asked.prompt, 200))}` : undefined,
      evidence: dedupeEvidence([
        ...view.turns.slice(-3).reverse().map(turnToEvidence),
        ...files.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
      ]),
      matchedFiles: files.slice(0, 6),
      matchedRuns: view.verified.runs.slice(0, 4),
      matchedReviews: openReviews.slice(0, 3),
      matchedTurns: view.turns.slice(-3),
      matchedCommands,
      matchedClaims: groundingClaims.slice(0, 4),
      matchedCallers,
      suggestedActions: [{ label: 'Open Steps', kind: 'steps' }],
      looksLikeQuestion,
    };
  }

  // 13b. General changes summary
  if (asksChanges && files.length > 0) {
    const added = files.reduce((s, f) => s + f.linesAdded, 0);
    const removed = files.reduce((s, f) => s + f.linesRemoved, 0);
    return {
      query,
      intent: 'changes',
      coverage: asksSynthesis ? 'partial' : 'direct',
      epistemic: 'observed',
      tone: failingRuns.length > 0 ? 'bad' : unverifiedFiles.length > 0 ? 'warn' : 'good',
      summary: `Edited ${files.length} ${files.length === 1 ? 'file' : 'files'} (+${added} -${removed}); ${files.length - unverifiedFiles.length} of ${files.length} verified after edit.`,
      evidence: dedupeEvidence(files.slice(0, 8).map((f) => fileToEvidence(f, options.cwd))),
      matchedFiles: files.slice(0, 6),
      matchedRuns: view.verified.runs.slice(0, 4),
      matchedReviews: openReviews.slice(0, 3),
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions: [{ label: 'Open Overview', kind: 'overview' }],
      looksLikeQuestion,
    };
  }

  // 14. Multi-facet search fallback
  const fallbackEvidence = dedupeEvidence([
    ...namedFiles.slice(0, 4).map((f) => fileToEvidence(f, options.cwd)),
    ...matchedRuns.slice(0, 3).map(runToEvidence),
    ...matchedReviews.slice(0, 3).map(reviewToEvidence),
    ...matchedClaims.slice(0, 3).map(claimToEvidence),
    ...matchedCommands.slice(0, 3).map(commandToEvidence),
    ...matchedCallers.slice(0, 3).map((c) => callerToEvidence(c, options.cwd)),
    ...matchedTurns.slice(0, 3).map(turnToEvidence),
  ]);

  if (fallbackEvidence.length > 0) {
    const parts: string[] = [];
    if (namedFiles.length > 0)
      parts.push(`${namedFiles.length} ${namedFiles.length === 1 ? 'file' : 'files'}`);
    if (matchedRuns.length > 0)
      parts.push(`${matchedRuns.length} ${matchedRuns.length === 1 ? 'check' : 'checks'}`);
    if (matchedCommands.length > 0)
      parts.push(
        `${matchedCommands.length} ${matchedCommands.length === 1 ? 'command' : 'commands'}`,
      );
    if (matchedReviews.length > 0)
      parts.push(
        `${matchedReviews.length} ${matchedReviews.length === 1 ? 'warning' : 'warnings'}`,
      );
    if (matchedClaims.length > 0)
      parts.push(`${matchedClaims.length} ${matchedClaims.length === 1 ? 'claim' : 'claims'}`);
    if (matchedTurns.length > 0)
      parts.push(`${matchedTurns.length} ${matchedTurns.length === 1 ? 'turn' : 'turns'}`);
    return {
      query,
      intent: 'general',
      coverage: asksSynthesis || looksLikeQuestion ? 'partial' : 'direct',
      epistemic: 'observed',
      tone: failingRuns.length > 0 ? 'bad' : unverifiedFiles.length > 0 ? 'warn' : 'neutral',
      summary: `Matched ${parts.join(', ')} in this session.`,
      evidence: fallbackEvidence,
      matchedFiles: namedFiles.slice(0, 6),
      matchedRuns,
      matchedReviews,
      matchedTurns,
      matchedCommands,
      matchedClaims,
      matchedCallers,
      suggestedActions:
        namedFiles.length > 0
          ? [{ label: 'Draft steer', kind: 'steer' }]
          : matchedTurns.length > 0
            ? [{ label: 'Open Steps', kind: 'steps' }]
            : [],
      looksLikeQuestion,
    };
  }

  return {
    query,
    intent: 'general',
    coverage: looksLikeQuestion || asksSynthesis ? 'needs-synthesis' : 'partial',
    epistemic: 'observed',
    tone: 'neutral',
    summary: `No direct match for "${query}" in observed files, checks, commands, or turns.`,
    evidence: [],
    matchedFiles: [],
    matchedRuns: [],
    matchedReviews: [],
    matchedTurns: [],
    matchedCommands: [],
    matchedClaims: [],
    matchedCallers: [],
    suggestedActions:
      unverifiedFiles.length > 0
        ? [{ label: 'Filter unverified', kind: 'filter', filterQuery: 'status:unverified' }]
        : [],
    looksLikeQuestion,
  };
}

/**
 * Contextual starter questions derived strictly from observed session state.
 */
export function buildSessionStarterQuestions(
  view: SessionView,
  options: {
    links?: CanvasLinksInput | null;
    files?: ReadonlyArray<FileRow>;
    structural?: SessionStructuralSummary | null;
  } = {},
): SessionStarterQuestion[] {
  const files = options.files && options.files.length > 0 ? options.files : view.changes.files;
  const failingRuns = openFailures(view.verified.runs);
  const unverifiedFiles = files.filter((f) => !f.verifiedAfter);
  const callers = collectUneditedCallers(options.links);
  const contradicted =
    (view.grounding?.counts.contradicted ?? 0) + (view.grounding?.counts.announcedOnly ?? 0);
  const openReviews = view.review.groups.filter((g) => g.severity !== 'info');
  const structural = options.structural ?? null;

  const out: SessionStarterQuestion[] = [];
  if (failingRuns.length > 0) {
    const latest = failingRuns[0];
    out.push({
      label: `Why did ${latest?.label || latest?.method || 'the check'} fail?`,
      query: `Why did ${latest?.label || latest?.method || 'the check'} fail?`,
      tone: 'bad',
    });
  }
  if (structural && hasStructuralFindings(structural)) {
    const structCount =
      structural.invariantViolationsCount +
      structural.contractDiffsCount +
      structural.soundnessRegressions +
      structural.dataflowFindingsCount +
      structural.cyclesDelta;
    out.push({
      label: `What structural rules or contracts changed (${structCount})?`,
      query: 'What structural invariants, contracts, or dataflow rules were affected?',
      tone:
        structural.invariantViolationsCount > 0 ||
        structural.soundnessRegressions > 0 ||
        structural.dataflowFindingsCount > 0
          ? 'bad'
          : 'warn',
    });
  }
  if (unverifiedFiles.length > 0) {
    out.push({
      label: `Which files are unverified (${unverifiedFiles.length})?`,
      query: 'Which files are unverified?',
      tone: 'warn',
    });
  }
  if (callers.length > 0) {
    out.push({
      label: `Which unedited callers could break (${callers.length})?`,
      query: 'Which unedited callers depend on the edited files?',
      tone: 'warn',
    });
  }
  if (contradicted > 0) {
    out.push({
      label: `Which claims lack evidence (${contradicted})?`,
      query: 'Which claims were contradicted or announced without edits?',
      tone: 'bad',
    });
  }
  if (openReviews.length > 0 && out.length < 4) {
    out.push({
      label: `What warnings need review (${openReviews.length})?`,
      query: 'What warnings need review?',
      tone: 'warn',
    });
  }
  if (view.subagents.length > 0 && out.length < 4) {
    out.push({
      label: `What did delegated subagents do (${view.subagents.length})?`,
      query: 'What did the delegated subagents do?',
      tone: 'neutral',
    });
  }
  if (files.length > 0 && out.length < 4) {
    out.push({
      label: 'What changed in this session?',
      query: 'What changed in this session?',
      tone: 'neutral',
    });
  }
  if (view.left.items.length > 0 && out.length < 4) {
    out.push({
      label: 'What work is left?',
      query: 'What work is left?',
      tone: 'warn',
    });
  }
  if (out.length === 0) {
    out.push({
      label: 'What commands ran in this session?',
      query: 'What commands ran in this session?',
      tone: 'neutral',
    });
  }
  return out.slice(0, 4);
}

/**
 * Builds a bounded, numbered EvidenceCatalog (`E1..En`) from `RunState` + `SessionView` +
 * optional `ExecutionLinks`, excluding sensitive paths and suppressed records structurally.
 * Shared by the daemon's Layer 2 model synthesis endpoint so the model can cite only real records.
 */
export function buildSessionEvidenceCatalog(
  state: RunState,
  view: SessionView,
  query: string,
  options: {
    links?: CanvasLinksInput | null;
    structural?: SessionStructuralSummary | null;
    focusPath?: string;
    priorRefs?: ReadonlyArray<string>;
    maxItems?: number;
  } = {},
): EvidenceCatalogItem[] {
  const maxItems = Math.max(1, Math.min(options.maxItems ?? 24, 24));
  const local = querySession(query, view, {
    links: options.links,
    structural: options.structural,
    cwd: state.cwd,
  });
  const items: EvidenceCatalogItem[] = [];
  const seenKeys = new Set<string>();

  const push = (dedupeKey: string, entry: Omit<EvidenceCatalogItem, 'id'>): void => {
    if (items.length >= maxItems || seenKeys.has(dedupeKey)) return;
    if (entry.path && isSensitivePath(entry.path)) return;
    seenKeys.add(dedupeKey);
    items.push({
      id: `E${items.length + 1}`,
      ...entry,
    });
  };

  const formatFileSnippet = (f: FileRow): string => {
    const fileState = ownEntry(state.files, f.path);
    const firstHunk = fileState?.lastHunks?.[0];
    const addedPreview = firstHunk
      ? firstHunk.lines
          .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
          .slice(0, 3)
          .join(' ')
          .slice(0, 160)
      : '';
    const hunkPreview = addedPreview ? clip(addedPreview, 160) : '';
    return cleanProse(
      [
        `File ${relativeDisplayPath(f.path, state.cwd)} (+${f.linesAdded} -${f.linesRemoved}, ${fileVerificationText(f)})`,
        f.turnIndexes.length > 0 ? `turns: ${f.turnIndexes.map((i) => i + 1).join(',')}` : '',
        f.reason?.text ? `agent rationale: ${clip(f.reason.text, 180)}` : '',
        hunkPreview && !hunkPreview.includes('[contents suppressed')
          ? `latest addition excerpt: ${hunkPreview}`
          : '',
      ]
        .filter(Boolean)
        .join('; '),
    );
  };

  // 0. Explicit focusPath or priorRefs get top priority
  if (options.focusPath) {
    const focusFile = view.changes.files.find(
      (f) => f.path === options.focusPath || f.path.endsWith(`/${options.focusPath}`),
    );
    if (focusFile) {
      push(`file:${focusFile.path}`, {
        kind: 'file',
        label: basename(focusFile.path),
        detail: `${relativeDisplayPath(focusFile.path, state.cwd)} (+${focusFile.linesAdded} -${focusFile.linesRemoved})`,
        ref: focusFile.lastCallId,
        path: focusFile.path,
        epistemic: focusFile.verifiedAfter ? 'inferred' : 'observed',
        snippet: formatFileSnippet(focusFile),
      });
    }
  }

  if (options.priorRefs && options.priorRefs.length > 0) {
    const priorSet = new Set(options.priorRefs);
    for (const f of view.changes.files) {
      if (priorSet.has(f.lastCallId) || priorSet.has(`file:${f.path}`)) {
        push(`file:${f.path}`, {
          kind: 'file',
          label: basename(f.path),
          detail: `${relativeDisplayPath(f.path, state.cwd)} (+${f.linesAdded} -${f.linesRemoved})`,
          ref: f.lastCallId,
          path: f.path,
          epistemic: f.verifiedAfter ? 'inferred' : 'observed',
          snippet: formatFileSnippet(f),
        });
      }
    }
    for (const r of view.verified.runs) {
      if (priorSet.has(r.callId) || priorSet.has(r.id)) {
        push(`check:${r.id}`, {
          kind: 'check',
          label: r.label || r.method,
          detail: `${r.method} ${r.outcome}`,
          ref: r.callId,
          epistemic: r.epistemic,
          snippet: cleanProse(
            `Check ${r.label || r.method} (${r.method}, ${r.outcome}, scope=${r.scope}, stale=${r.stale}): cmd=${clip(r.command, 140)}${r.failureExcerpt ? `; failure=${clip(r.failureExcerpt, 320)}` : ''}`,
          ),
        });
      }
    }
  }

  // 1. The newest runs, failing checks and matched verification runs
  for (const r of [
    ...view.verified.runs.slice(0, 2),
    ...local.matchedRuns,
    ...openFailures(view.verified.runs),
    ...view.verified.runs.slice(0, 3),
  ]) {
    if (isCredentialDumpCommand(r.command)) continue;
    push(`check:${r.id}`, {
      kind: 'check',
      label: r.label || r.method,
      detail: `${r.method} ${r.outcome}${r.stale ? ' (stale)' : ''}`,
      ref: r.callId,
      epistemic: r.epistemic,
      snippet: cleanProse(
        `Check ${r.label || r.method} (${r.method}, outcome=${r.outcome}, scope=${r.scope}, stale=${r.stale}): cmd=${clip(r.command, 140)}${r.failureExcerpt ? `; failure=${clip(r.failureExcerpt, 360)}` : ''}${r.caveats.length > 0 ? `; caveat=${clip(r.caveats[0] ?? '', 120)}` : ''}`,
      ),
    });
  }

  // 2. Matched files, then unverified files, then top churn files
  const rankedFiles = [
    ...local.matchedFiles,
    ...view.changes.files.filter((f) => !f.verifiedAfter),
    ...[...view.changes.files].sort(
      (a, b) => b.linesAdded + b.linesRemoved - (a.linesAdded + a.linesRemoved),
    ),
  ];
  for (const f of rankedFiles) {
    push(`file:${f.path}`, {
      kind: 'file',
      label: basename(f.path),
      detail: `${relativeDisplayPath(f.path, state.cwd)} (+${f.linesAdded} -${f.linesRemoved})`,
      ref: f.lastCallId,
      path: f.path,
      epistemic: f.verifiedAfter ? 'inferred' : 'observed',
      snippet: formatFileSnippet(f),
    });
  }

  // 3. Structural findings from @salidium/engine (invariants, dataflow, soundness, contracts, cycles)
  if (options.structural && hasStructuralFindings(options.structural)) {
    const struct = options.structural;
    for (const inv of struct.invariants.slice(0, 4)) {
      push(`struct-inv:${inv.ruleId}:${inv.path ?? ''}:${inv.line ?? 0}`, {
        kind: 'review',
        label: `Invariant ${inv.ruleId}`,
        detail: inv.path ? `${inv.path}${inv.line ? `:${inv.line}` : ''}` : inv.severity,
        path: inv.path,
        epistemic: 'observed',
        snippet: cleanProse(
          `Broken architectural invariant (${inv.severity}) [${inv.ruleId}]: ${clip(inv.message, 200)}${inv.path ? ` at ${inv.path}${inv.line ? `:${inv.line}` : ''}` : ''}`,
        ),
      });
    }
    for (const df of struct.dataflow.slice(0, 3)) {
      push(`struct-df:${df.id}`, {
        kind: 'review',
        label: `Dataflow ${df.sourceKind} -> ${df.sinkKind}`,
        detail: `${df.path}${df.line ? `:${df.line}` : ''}`,
        path: df.path,
        epistemic: 'observed',
        snippet: cleanProse(
          `Boundary dataflow finding (${df.severity}, ${df.sourceKind} -> ${df.sinkKind}): ${clip(df.detail, 200)} at ${df.path}${df.line ? `:${df.line}` : ''}`,
        ),
      });
    }
    for (const sd of struct.soundness.slice(0, 3)) {
      push(`struct-sound:${sd.path}:${sd.name}`, {
        kind: 'review',
        label: `Soundness ${sd.kind}: ${sd.name}`,
        detail: `${sd.path}${sd.line ? `:${sd.line}` : ''}`,
        path: sd.path,
        epistemic: 'observed',
        snippet: cleanProse(
          `Compiler soundness ${sd.kind} on ${sd.name} in ${sd.path}${sd.line ? `:${sd.line}` : ''}: open sites ${sd.beforeOpen} -> ${sd.afterOpen}`,
        ),
      });
    }
    for (const cd of struct.contracts.slice(0, 3)) {
      push(`struct-contract:${cd.change}:${cd.kind}:${cd.key}`, {
        kind: 'review',
        label: `Contract ${cd.change}: ${cd.key}`,
        detail: cd.path ? `${cd.path}${cd.line ? `:${cd.line}` : ''}` : `${cd.kind} ${cd.role}`,
        path: cd.path,
        epistemic: 'observed',
        snippet: cleanProse(
          `Contract ${cd.change} (${cd.kind} ${cd.role}): ${cd.key}${cd.path ? ` at ${cd.path}${cd.line ? `:${cd.line}` : ''}` : ''}`,
        ),
      });
    }
  }

  // 4. Open review groups
  for (const g of [
    ...local.matchedReviews,
    ...view.review.groups.filter((rg) => rg.severity !== 'info'),
  ]) {
    const first = g.items[0];
    push(`review:${g.rule}`, {
      kind: 'review',
      label: g.label,
      detail: first?.instance ?? (g.occurrences > 1 ? `${g.occurrences}x` : g.severity),
      ref: first?.refs[0],
      epistemic: first?.epistemic ?? 'inferred',
      snippet: cleanProse(
        `Review warning (${g.severity}, ${g.occurrences}x): ${g.label}${first?.detail ? `; ${clip(first.detail, 200)}` : first?.summary ? `; ${clip(first.summary, 200)}` : ''}`,
      ),
    });
  }

  // 4. Grounding contradictions / announced-only / matched claims
  const allClaims = [
    ...local.matchedClaims,
    ...(view.grounding?.claims.filter(
      (c) => c.grounding === 'contradicted' || c.grounding === 'announced-only',
    ) ?? []),
  ];
  for (const c of allClaims) {
    push(`claim:${c.id}`, {
      kind: 'claim',
      label: cleanProse(clip(c.text, 90)),
      detail: c.grounding,
      ref: c.refs[0] ?? c.id,
      path: c.matchedFiles[0],
      epistemic: c.epistemic,
      snippet: cleanProse(
        `Agent claim (${c.kind}, grounding=${c.grounding}): "${clip(c.text, 220)}"${c.reason ? `; assessment: ${clip(c.reason, 160)}` : ''}`,
      ),
    });
  }

  // 5. Unedited downstream callers
  for (const caller of [...local.matchedCallers, ...collectUneditedCallers(options.links)].slice(
    0,
    4,
  )) {
    push(`caller:${caller.callerPath}:${caller.targetPath}`, {
      kind: 'caller',
      label: basename(caller.callerPath),
      detail: `Imports ${basename(caller.targetPath)}`,
      path: caller.callerPath,
      epistemic: 'inferred',
      snippet: cleanProse(
        `Unedited downstream caller ${relativeDisplayPath(caller.callerPath, state.cwd)} imports edited file ${basename(caller.targetPath)}`,
      ),
    });
  }

  // 6. Relevant turns (prompt + headline + lastMessage)
  for (const t of [...local.matchedTurns, ...view.turns.slice(-3).reverse()]) {
    push(`turn:${t.index}`, {
      kind: 'turn',
      label: `Turn ${t.index + 1}`,
      detail: cleanProse(clip(t.headline || t.prompt || `Turn ${t.index + 1}`, 100)),
      ref: t.activities[0]?.callId ?? t.claims[0]?.refs[0],
      epistemic: 'observed',
      snippet: cleanProse(
        `Turn ${t.index + 1} (${t.outcome ?? 'active'}): prompt="${clip(t.prompt, 240)}"; files=${
          t.files
            .filter((fp) => !isSensitivePath(fp))
            .map((fp) => basename(fp))
            .slice(0, 6)
            .join(', ') || 'none'
        }${t.lastMessage ? `; final reply="${clip(t.lastMessage, 240)}"` : ''}`,
      ),
    });
  }

  // 7. Subagents
  for (const sub of view.subagents.slice(0, 3)) {
    push(`subagent:${sub.id}`, {
      kind: 'subagent',
      label: cleanProse(sub.description || sub.agentType || sub.id),
      detail: sub.endedAt ? 'Completed' : 'Running',
      ref: sub.eventId,
      epistemic: sub.lastMessage ? 'reported' : 'observed',
      snippet: cleanProse(
        `Subagent ${sub.description || sub.agentType || sub.id} (${sub.toolCalls} tool calls): ${sub.lastMessage ? clip(sub.lastMessage, 260) : 'no message reported'}`,
      ),
    });
  }

  // 8. Relevant non-suppressed commands
  for (const cmd of [...local.matchedCommands, ...view.changes.commands.slice(-3).reverse()]) {
    if (!isSafeCommand(cmd)) continue;
    const act = ownEntry(state.activities, cmd.callId);
    const outExcerpt =
      act?.result?.kind === 'command' &&
      !act.result.outputExcerpt.startsWith('[contents suppressed')
        ? clip(act.result.outputExcerpt, 220)
        : '';
    push(`cmd:${cmd.callId}`, {
      kind: 'command',
      label: clip(cmd.command, 80),
      detail: cmd.exit?.code !== undefined ? `exit ${cmd.exit.code}` : cmd.status,
      ref: cmd.callId,
      epistemic: 'observed',
      snippet: cleanProse(
        `Command "${clip(cmd.command, 140)}" (${cmd.status}${cmd.exit?.code !== undefined ? `, exit=${cmd.exit.code}` : ''})${outExcerpt ? `: output="${outExcerpt}"` : ''}`,
      ),
    });
  }

  // 9. Commits
  for (const c of view.changes.commits.slice(-2).reverse()) {
    const id = c.sha ? c.sha.slice(0, 7) : 'without a printed id';
    push(`commit:${c.sha || c.callId}`, {
      kind: 'commit',
      label: `Commit ${id}`,
      detail: c.at,
      ref: c.callId,
      epistemic: 'observed',
      snippet: `Git commit ${id} recorded at ${c.at}`,
    });
  }

  return items;
}
