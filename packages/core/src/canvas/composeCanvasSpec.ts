import type {
  CanvasBlock,
  CanvasBlockKind,
  CanvasBriefClaim,
  CanvasBriefMove,
  CanvasBriefRhetoricalRelation,
  CanvasBriefSegment,
  CanvasBriefSpec,
  CanvasBriefTokenSegment,
  CanvasFootprintFile,
  CanvasFootprintModule,
  CanvasSpec,
  CanvasVerificationMethodEntry,
  CrossLaneOverlap,
  Epistemic,
  SessionArchetype,
  SessionFreshness,
} from '@salidium/protocol';
import {
  besideChecks,
  besidePass,
  checkableFiles,
  type FileRow,
  isUnchecked,
  lineDelta,
  nothingToCheck,
  type SessionView,
  sourceOf,
  totalLines,
} from '../projections/projectSession.ts';
import { basename } from '../state/changeLog.ts';
import type { Explanation } from '../state/runState.ts';
import { coversFile, isFullCodePass, openFailures } from '../verification/judgeRuns.ts';
import type { SessionDeltaSummary } from './computeSessionDelta.ts';

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

export const VERIFICATION_METHODS = ['test', 'typecheck', 'lint', 'build', 'design'] as const;

/**
 * Minimal structural shape of `@salidium/project-map` `ExecutionLinks` so `@salidium/core`
 * can compose blast-radius blocks without taking a circular package dependency.
 */
export interface CanvasLinksInput {
  repositories: ReadonlyArray<{
    root: string;
    status: string;
  }>;
  files: ReadonlyArray<{
    path: string;
    relativePath: string | null;
    status: string;
    neighbours: ReadonlyArray<{
      direction: 'imports' | 'imported-by';
      edge: string;
      nodeKind: string;
      path: string | null;
      name: string | null;
      changed: boolean;
      role?: { value?: string; kind?: string; rule: string } | null;
    }>;
  }>;
  modules?: ReadonlyArray<{
    dependents: ReadonlyArray<{
      edge: string;
      module: {
        name: string | null;
        manifest: string;
      };
    }>;
  }>;
  crossLaneOverlaps?: ReadonlyArray<CrossLaneOverlap>;
  freshness?: SessionFreshness;
}

export interface ComposeCanvasSpecOptions {
  links?: CanvasLinksInput | null;
  explanation?: Explanation;
  delta?: SessionDeltaSummary | null;
  crossLaneOverlaps?: ReadonlyArray<CrossLaneOverlap>;
  freshness?: SessionFreshness;
}

/**
 * Collects every valid ground-truth reference ID present in the session projection and
 * optional project-map links so model-proposed `refs` can be verified against observed state.
 */
export function collectValidCanvasRefs(
  view: SessionView,
  links?: CanvasLinksInput | null,
): Set<string> {
  const valid = new Set<string>();

  for (const file of view.changes.files) {
    valid.add(`file:${file.path}`);
    if (file.lastCallId) valid.add(`call:${file.lastCallId}`);
  }
  for (const cmd of view.changes.commands) {
    valid.add(`call:${cmd.callId}`);
  }
  for (const run of view.verified.runs) {
    valid.add(`call:${run.callId}`);
  }
  for (const sub of view.subagents) {
    valid.add(`subagent:${sub.id}`);
  }
  for (const turn of view.turns) {
    valid.add(`turn:${turn.index}`);
    for (const act of turn.activities) {
      valid.add(`call:${act.callId}`);
    }
  }
  if (links) {
    for (const file of links.files) {
      if (file.relativePath) valid.add(`file:${file.relativePath}`);
      valid.add(`file:${file.path}`);
      for (const n of file.neighbours) {
        valid.add(`edge:${n.edge}`);
        if (n.path) valid.add(`file:${n.path}`);
      }
    }
    for (const mod of links.modules ?? []) {
      for (const dep of mod.dependents) {
        valid.add(`edge:${dep.edge}`);
      }
    }
  }

  return valid;
}

/**
 * Composes a `salidium.canvas-spec/v1` Declarative Interface Language (DIL) specification
 * from observed session telemetry, `@salidium/project-map` blast-radius links, and optional
 * model-generated `Explanation`.
 *
 * Guarantees:
 * 1. Constrained component primitives (`failure-chain`, `topology`, `blast-radius`,
 *    `subagent-fanout`, `turn-pipeline`, `decisions`).
 * 2. Data binding by reference (`refs`) verified against `collectValidCanvasRefs`:
 *    any unverified model reference is stripped so the UI never renders hallucinated entities.
 * 3. Deterministic signal ranking: failing checks and untouched blast-radius importers are
 *    never buried behind static tabs.
 */
export function composeCanvasSpec(
  view: SessionView,
  options: ComposeCanvasSpecOptions = {},
): CanvasSpec {
  const { links, explanation = view.explained, delta } = options;
  const validRefs = collectValidCanvasRefs(view, links);

  const files = view.changes.files;
  const recommendedDensity: 'files' | 'modules' = files.length >= 7 ? 'modules' : 'files';

  const failingRuns = openFailures(view.verified.runs);
  const openAttentionGroups = view.review.groups.filter(
    (g) => g.severity === 'high' || g.severity === 'medium',
  );

  // Inspect project-map blast radius signals
  const mappedRepos = links?.repositories.filter((r) => r.status === 'mapped') ?? [];
  const linkedFiles = links?.files.filter((f) => f.status === 'linked') ?? [];
  const untouchedImporterPaths = new Set<string>();
  const coModifiedEdgeIds = new Set<string>();
  const blastEdgeIds = new Set<string>();

  for (const lf of linkedFiles) {
    for (const n of lf.neighbours) {
      blastEdgeIds.add(`edge:${n.edge}`);
      if (n.direction === 'imported-by' && n.nodeKind === 'file' && n.path) {
        if (!n.changed) untouchedImporterPaths.add(n.path);
        else coModifiedEdgeIds.add(`edge:${n.edge}`);
      }
      if (n.direction === 'imports' && n.changed) {
        coModifiedEdgeIds.add(`edge:${n.edge}`);
      }
    }
  }
  const ring2Count = (links?.modules ?? []).reduce((acc, m) => acc + m.dependents.length, 0);
  for (const mod of links?.modules ?? []) {
    for (const dep of mod.dependents) {
      blastEdgeIds.add(`edge:${dep.edge}`);
    }
  }

  const deterministicBlocks: CanvasBlock[] = [];

  // 1. Failure Causal Chain (promoted to #1 whenever a verification gate fails)
  if (failingRuns.length > 0) {
    const unverifiedFileRefs = files
      .filter(isUnchecked)
      .slice(0, 6)
      .map((f) => `file:${f.path}`);
    const checkRefs = failingRuns.slice(0, 4).map((r) => `call:${r.callId}`);
    deterministicBlocks.push({
      kind: 'failure-chain',
      priority: 'primary',
      reason: `${failingRuns.length} ${failingRuns.length === 1 ? 'check' : 'checks'} failing after ${files.length} modified ${files.length === 1 ? 'file' : 'files'}`,
      refs: [...checkRefs, ...unverifiedFileRefs].slice(0, 16),
    });
  }

  // 2. Approach Pivot / Decisions (when model explanation includes an explicit approachChange pivot)
  if (explanation?.approachChange) {
    deterministicBlocks.push({
      kind: 'decisions',
      priority: 'primary',
      reason: `Approach pivot: ${explanation.approachChange.from} -> ${explanation.approachChange.to}`,
      refs: view.turns.slice(0, 6).map((t) => `turn:${t.index}`),
    });
  }

  // 3. System & Component Topology
  const topFileRefs = files.slice(0, 12).map((f) => `file:${f.path}`);
  const unverifiedCount = files.filter(isUnchecked).length;
  const countedCount = checkableFiles(files).length;
  deterministicBlocks.push({
    kind: 'topology',
    priority: 'primary',
    reason:
      files.length > 0
        ? `${view.changes.atLeast ? 'At least ' : ''}${files.length} modified ${files.length === 1 ? 'file' : 'files'} · ${countedCount > 0 ? `${countedCount - unverifiedCount}/${countedCount} verified` : 'no check has to cover them'}`
        : `${view.turns.length} ${view.turns.length === 1 ? 'turn' : 'turns'} · ${view.changes.commands.length} ${view.changes.commands.length === 1 ? 'command' : 'commands'}`,
    refs: topFileRefs,
    density: recommendedDensity,
  });

  // 4. Dependency Edges & Blast Radius
  if (mappedRepos.length > 0 && (blastEdgeIds.size > 0 || ring2Count > 0)) {
    const untouchedCount = untouchedImporterPaths.size;
    const reasonParts: string[] = [];
    if (untouchedCount > 0) {
      reasonParts.push(
        `${untouchedCount} untouched ${untouchedCount === 1 ? 'importer' : 'importers'}`,
      );
    }
    if (coModifiedEdgeIds.size > 0) {
      reasonParts.push(
        `${coModifiedEdgeIds.size} co-modified ${coModifiedEdgeIds.size === 1 ? 'edge' : 'edges'}`,
      );
    }
    if (ring2Count > 0) {
      reasonParts.push(`${ring2Count} Ring 2 ${ring2Count === 1 ? 'module' : 'modules'}`);
    }
    if (reasonParts.length === 0) {
      reasonParts.push(
        `${blastEdgeIds.size} dependency ${blastEdgeIds.size === 1 ? 'edge' : 'edges'}`,
      );
    }

    deterministicBlocks.push({
      kind: 'blast-radius',
      priority: untouchedCount > 0 || coModifiedEdgeIds.size > 0 ? 'primary' : 'secondary',
      reason: reasonParts.join(' · '),
      refs: [
        ...[...untouchedImporterPaths].slice(0, 8).map((p) => `file:${p}`),
        ...[...blastEdgeIds].slice(0, 8),
      ].slice(0, 16),
    });
  }

  // 5. Subagent Fan-Out Tree
  if (view.subagents.length > 0) {
    const totalCalls = view.subagents.reduce((sum, s) => sum + s.toolCalls, 0);
    deterministicBlocks.push({
      kind: 'subagent-fanout',
      priority: view.subagents.length >= 2 ? 'primary' : 'secondary',
      reason: `${view.subagents.length} delegated ${view.subagents.length === 1 ? 'subagent' : 'subagents'} · ${totalCalls} tool ${totalCalls === 1 ? 'call' : 'calls'}`,
      refs: view.subagents.slice(0, 12).map((s) => `subagent:${s.id}`),
    });
  }

  // 6. Turn Execution Pipeline
  if (view.turns.length > 0) {
    deterministicBlocks.push({
      kind: 'turn-pipeline',
      priority: view.turns.length >= 2 ? 'primary' : 'secondary',
      reason: `${view.turns.length} ${view.turns.length === 1 ? 'turn' : 'turns'} across Explore, Mutate, and Verify phases`,
      refs: view.turns.slice(0, 12).map((t) => `turn:${t.index}`),
    });
  }

  // 7. Decisions (when not already promoted at #2)
  if (!explanation?.approachChange) {
    deterministicBlocks.push({
      kind: 'decisions',
      priority: explanation ? 'primary' : 'secondary',
      reason: explanation
        ? `Causal Why & How (${explanation.why.chain.length} ${explanation.why.chain.length === 1 ? 'step' : 'steps'})`
        : openAttentionGroups.length > 0
          ? `${openAttentionGroups.length} review ${openAttentionGroups.length === 1 ? 'group' : 'groups'} open`
          : 'Observed causal progression',
      refs: view.turns.slice(0, 6).map((t) => `turn:${t.index}`),
    });
  }

  // If the model supplied `canvasBlocks`, validate all refs against ground truth and merge
  let finalBlocks = deterministicBlocks;
  let composer: 'deterministic' | 'model' = 'deterministic';

  if (explanation?.canvasBlocks && explanation.canvasBlocks.length > 0) {
    composer = 'model';
    const seen = new Set<CanvasBlockKind>();
    const sanitizedModelBlocks: CanvasBlock[] = [];

    // Safety invariant: if a verification check is failing, `failure-chain` stays visible
    if (
      failingRuns.length > 0 &&
      !explanation.canvasBlocks.some((b) => b.kind === 'failure-chain')
    ) {
      const failBlock = deterministicBlocks.find((b) => b.kind === 'failure-chain');
      if (failBlock) {
        sanitizedModelBlocks.push(failBlock);
        seen.add('failure-chain');
      }
    }

    for (const block of explanation.canvasBlocks) {
      if (seen.has(block.kind)) continue;
      seen.add(block.kind);
      const verifiedRefs = block.refs.filter((r) => validRefs.has(r));
      const fallbackBlock = deterministicBlocks.find((b) => b.kind === block.kind);
      sanitizedModelBlocks.push({
        kind: block.kind,
        priority: block.priority,
        reason: block.reason,
        refs: verifiedRefs.length > 0 ? verifiedRefs : (fallbackBlock?.refs ?? []),
        ...(block.density ? { density: block.density } : {}),
      });
    }

    for (const det of deterministicBlocks) {
      if (sanitizedModelBlocks.length >= 6) break;
      if (!seen.has(det.kind)) {
        seen.add(det.kind);
        sanitizedModelBlocks.push(det);
      }
    }

    if (sanitizedModelBlocks.length > 0) {
      finalBlocks = sanitizedModelBlocks.slice(0, 6);
    }
  } else {
    finalBlocks = deterministicBlocks.slice(0, 6);
  }

  // Derive a zero-filler headline summarizing the session's dominant structural shape
  const headlineParts: string[] = [];
  if (failingRuns.length > 0) {
    headlineParts.push(
      `${failingRuns.length} Failing ${failingRuns.length === 1 ? 'Check' : 'Checks'}`,
    );
  } else if (files.length > 0) {
    headlineParts.push(
      `${view.changes.atLeast ? 'At Least ' : ''}${files.length} Modified ${files.length === 1 ? 'File' : 'Files'}`,
    );
  } else {
    headlineParts.push(`${view.turns.length} ${view.turns.length === 1 ? 'Turn' : 'Turns'}`);
  }

  if (untouchedImporterPaths.size > 0) {
    headlineParts.push(
      `${untouchedImporterPaths.size} Untouched ${untouchedImporterPaths.size === 1 ? 'Importer' : 'Importers'}`,
    );
  } else if (coModifiedEdgeIds.size > 0) {
    headlineParts.push(
      `${coModifiedEdgeIds.size} Co-Modified ${coModifiedEdgeIds.size === 1 ? 'Edge' : 'Edges'}`,
    );
  }

  if (view.subagents.length > 0) {
    headlineParts.push(
      `${view.subagents.length} ${view.subagents.length === 1 ? 'Subagent' : 'Subagents'}`,
    );
  }

  const brief = composeCanvasBrief(view, {
    links,
    explanation,
    delta,
    crossLaneOverlaps: options.crossLaneOverlaps,
    freshness: options.freshness,
  });

  return {
    format: 'salidium.canvas-spec/v1',
    composer,
    ...(composer === 'model' && explanation ? { model: explanation.model } : {}),
    headline: headlineParts.join(' · '),
    recommendedDensity,
    blocks: finalBlocks,
    brief,
  };
}

/**
 * Sanitizes externally sourced or model-written prose for use in the Typographic Brief:
 * - Replaces any em-dash (`\u2014`) with a colon-space to obey Salidium's voice rules.
 * - Normalizes en-dashes and whitespace.
 * - Strips conversational filler prefixes ("In this session,", "The agent", "I have").
 */
export function sanitizeBriefProse(raw: string, maxChars = 220): string {
  const cleaned = raw
    .replace(/\s*\u2014\s*/g, ': ')
    .replace(/\s*\u2013\s*/g, ' - ')
    .replace(/^(?:in this session,?\s*|the agent\s+|i have\s+|i've\s+)+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const firstChar = cleaned.charAt(0).toUpperCase();
  const capitalized = `${firstChar}${cleaned.slice(1)}`;
  const clipped =
    capitalized.length > maxChars
      ? `${capitalized.slice(0, maxChars - 1).trimEnd()}…`
      : capitalized;
  return /[.!?…]$/.test(clipped) ? clipped : `${clipped}.`;
}

function sanitizeClauseProse(raw: string, maxChars = 180): string {
  const full = sanitizeBriefProse(raw, maxChars);
  return full.replace(/\.$/, '');
}

function isTestPath(path: string, roleKind?: string | null): boolean {
  if (roleKind === 'test') return true;
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) || /(?:^|\/)__tests__\//.test(path);
}

/**
 * Ranks a modified file by supervisory salience so inline prose names the top 1 to 2 spine files
 * rather than dumping an unranked list of filenames.
 *
 * A recorded change whose lines nobody counted may be the largest, so it weighs as much as the
 * largest one that was counted, and stands after it.
 */
export function scoreFileSalience(
  file: FileRow,
  untouchedByTarget: ReadonlyMap<string, number>,
  coModifiedByTarget: ReadonlyMap<string, number>,
  largestChurn = 0,
): number {
  const counted = file.linesAdded + file.linesRemoved;
  const churn = counted === 0 && file.linesUnknown && !file.aside ? largestChurn : counted;
  const unverifiedBoost = isUnchecked(file) ? 40 : 0;
  const untouchedCallers = untouchedByTarget.get(file.path) ?? 0;
  const coModPeers = coModifiedByTarget.get(file.path) ?? 0;
  const testPenalty = isTestPath(file.path) ? 20 : 0;
  return churn + unverifiedBoost + 25 * untouchedCallers + 15 * coModPeers - testPenalty;
}

function disambiguateFileLabel(targetPath: string, allPaths: ReadonlyArray<string>): string {
  const base = basename(targetPath);
  const hasCollision = allPaths.some((p) => p !== targetPath && basename(p) === base);
  if (!hasCollision) return base;
  const parts = targetPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${base}`;
  }
  return base;
}

function inferPrimaryClusterLabel(paths: ReadonlyArray<string>): string | null {
  if (paths.length === 0) return null;
  const counts = new Map<string, number>();
  for (const p of paths) {
    const clean = p.replace(/\\/g, '/');
    const pkgMatch = clean.match(/(?:^|\/)(packages\/[^/]+|apps\/[^/]+)/);
    if (pkgMatch?.[1]) {
      counts.set(pkgMatch[1], (counts.get(pkgMatch[1]) ?? 0) + 1);
      continue;
    }
    const parts = clean.split('/').filter(Boolean);
    if (parts.length >= 2) {
      const parent = parts[parts.length - 2] ?? 'root';
      counts.set(parent, (counts.get(parent) ?? 0) + 1);
    }
  }
  if (counts.size === 1) {
    const only = counts.keys().next().value;
    return only ?? null;
  }
  return null;
}

interface ExtractedCallerInfo {
  path: string;
  edge: string;
  targetPath: string;
  targetCallId?: string;
  isTest: boolean;
}

interface ExtractedCoModInfo {
  fromPath: string;
  toPath: string;
  edge: string;
}

function finalizeBriefMove(
  kind: CanvasBriefMove['kind'],
  relation: CanvasBriefRhetoricalRelation,
  epistemic: Epistemic,
  rawSegments: CanvasBriefSegment[],
  validRefs: ReadonlySet<string>,
): CanvasBriefMove {
  const merged: CanvasBriefSegment[] = [];
  const moveRefSet = new Set<string>();

  const pushText = (text: string) => {
    if (!text) return;
    const safeText = text.replace(/\s*\u2014\s*/g, ': ');
    const last = merged[merged.length - 1];
    if (last && last.kind === 'text') {
      last.text = `${last.text}${safeText}`;
    } else {
      merged.push({ kind: 'text', text: safeText });
    }
  };

  for (const seg of rawSegments) {
    if (seg.kind === 'text') {
      pushText(seg.text);
      continue;
    }
    const verified = seg.refs.filter((r) => validRefs.has(r)).slice(0, 16);
    if (verified.length === 0) {
      pushText(seg.detail ? `${seg.label} (${seg.detail})` : seg.label);
      continue;
    }
    for (const r of verified) {
      if (moveRefSet.size < 24) moveRefSet.add(r);
    }
    merged.push({
      ...seg,
      label: seg.label.replace(/\s*\u2014\s*/g, ': ').slice(0, 160),
      ...(seg.detail ? { detail: seg.detail.replace(/\s*\u2014\s*/g, ': ').slice(0, 80) } : {}),
      refs: verified,
    });
  }

  if (merged.length === 0) {
    merged.push({ kind: 'text', text: 'Observed session record.' });
  }

  const plainText = merged
    .map((s) => (s.kind === 'text' ? s.text : s.detail ? `${s.label} (${s.detail})` : s.label))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);

  return {
    kind,
    relation,
    epistemic,
    segments: merged.slice(0, 24),
    plainText,
    refs: [...moveRefSet],
  };
}

/**
 * Deterministic 3-stage NLG Discourse Planner & Brief Composer (`salidium.canvas-spec/v1`).
 *
 * Composes a 2-to-4 move engineering supervision brief (`Action & Scope`, `Mechanism & Blast Radius`,
 * `Epistemic Verification`, and `Next Focus`) with inline word-sized provenance tokens verified
 * against `collectValidCanvasRefs`.
 */
export function composeCanvasBrief(
  view: SessionView,
  options: ComposeCanvasSpecOptions = {},
): CanvasBriefSpec {
  const { links, explanation = view.explained, delta } = options;
  const validRefs = collectValidCanvasRefs(view, links);
  const files = view.changes.files;
  const failingRuns = openFailures(view.verified.runs);
  const checkOutcomes = view.verified.runs
    .slice(0, 8)
    .reverse()
    .map((r) => r.outcome);

  // Build lookup of file paths to canonical FileRow
  const fileByPath = new Map<string, FileRow>();
  for (const f of files) {
    fileByPath.set(f.path, f);
    fileByPath.set(basename(f.path), f);
  }

  const linkedFiles = links?.files.filter((f) => f.status === 'linked') ?? [];
  const untouchedByTarget = new Map<string, number>();
  const coModifiedByTarget = new Map<string, number>();
  const untouchedCallers: ExtractedCallerInfo[] = [];
  const untouchedTests: ExtractedCallerInfo[] = [];
  const coModEdges: ExtractedCoModInfo[] = [];
  const seenCallerPaths = new Set<string>();
  const seenCoModEdges = new Set<string>();

  for (const lf of linkedFiles) {
    const matchedFile =
      fileByPath.get(lf.path) ??
      (lf.relativePath ? fileByPath.get(lf.relativePath) : undefined) ??
      fileByPath.get(basename(lf.path));
    const canonicalTarget = matchedFile?.path ?? lf.path;

    for (const n of lf.neighbours) {
      if (n.direction === 'imported-by' && n.nodeKind === 'file' && n.path) {
        const testFlag = isTestPath(n.path, n.role?.value ?? n.role?.kind);
        if (!n.changed) {
          if (!testFlag) {
            untouchedByTarget.set(
              canonicalTarget,
              (untouchedByTarget.get(canonicalTarget) ?? 0) + 1,
            );
          }
          if (!seenCallerPaths.has(n.path)) {
            seenCallerPaths.add(n.path);
            const info: ExtractedCallerInfo = {
              path: n.path,
              edge: n.edge,
              targetPath: canonicalTarget,
              targetCallId: matchedFile?.lastCallId,
              isTest: testFlag,
            };
            if (testFlag) untouchedTests.push(info);
            else untouchedCallers.push(info);
          }
        } else {
          coModifiedByTarget.set(
            canonicalTarget,
            (coModifiedByTarget.get(canonicalTarget) ?? 0) + 1,
          );
          if (!seenCoModEdges.has(n.edge)) {
            seenCoModEdges.add(n.edge);
            coModEdges.push({
              fromPath: n.path,
              toPath: canonicalTarget,
              edge: n.edge,
            });
          }
        }
      } else if (n.direction === 'imports' && n.changed && n.path) {
        coModifiedByTarget.set(canonicalTarget, (coModifiedByTarget.get(canonicalTarget) ?? 0) + 1);
        if (!seenCoModEdges.has(n.edge)) {
          seenCoModEdges.add(n.edge);
          coModEdges.push({
            fromPath: canonicalTarget,
            toPath: n.path,
            edge: n.edge,
          });
        }
      }
    }
  }

  const ring2Modules = (links?.modules ?? []).flatMap((m) =>
    m.dependents.map((d) => ({
      edge: d.edge,
      name: d.module.name ?? d.module.manifest,
    })),
  );

  // Rank modified files by salience (prioritizing active delta files when delta mode is engaged)
  const largestChurn = Math.max(0, ...files.map((f) => f.linesAdded + f.linesRemoved));
  const salience = (file: FileRow) =>
    scoreFileSalience(file, untouchedByTarget, coModifiedByTarget, largestChurn);
  const rankedFiles = [...files].sort((a, b) => {
    if (delta) {
      const aDrift = delta.driftByPath[a.path] ?? 'unchanged';
      const bDrift = delta.driftByPath[b.path] ?? 'unchanged';
      const aActive = aDrift !== 'unchanged' ? 1 : 0;
      const bActive = bDrift !== 'unchanged' ? 1 : 0;
      if (bActive !== aActive) return bActive - aActive;
    }
    const diff =
      salience(b) - salience(a) ||
      Number(a.linesUnknown ?? false) - Number(b.linesUnknown ?? false);
    if (diff !== 0) return diff;
    return b.lastChangedAt.localeCompare(a.lastChangedAt);
  });

  const allKnownPaths = [
    ...files.map((f) => f.path),
    ...untouchedCallers.map((c) => c.path),
    ...untouchedTests.map((t) => t.path),
  ];

  const makeFileToken = (
    file: FileRow,
    opts?: { includeDelta?: boolean; tone?: CanvasBriefTokenSegment['tone'] },
  ): CanvasBriefTokenSegment => {
    const includeDelta = opts?.includeDelta ?? true;
    const refs = [`file:${file.path}`];
    if (file.lastCallId) refs.push(`call:${file.lastCallId}`);
    const drift = delta?.driftByPath[file.path];
    const deltaStatus = drift && drift !== 'unchanged' ? drift : undefined;
    const lines = lineDelta(file);
    const defaultTone: CanvasBriefTokenSegment['tone'] =
      deltaStatus === 'regressed'
        ? 'bad'
        : deltaStatus === 'invalidated' || deltaStatus === 'blast-expanded'
          ? 'warn'
          : deltaStatus === 'newly-proven'
            ? 'good'
            : 'neutral';
    return {
      kind: 'token',
      tokenKind: 'file',
      label: disambiguateFileLabel(file.path, allKnownPaths),
      ...(includeDelta && lines ? { detail: lines } : {}),
      epistemic: file.inferred ? 'inferred' : 'observed',
      tone: opts?.tone ?? defaultTone,
      refs,
      ...(file.lastCallId ? { actionRef: file.lastCallId } : {}),
      focusPath: file.path,
      ...(includeDelta && lines && !file.linesUnknown
        ? { additions: file.linesAdded, deletions: file.linesRemoved }
        : {}),
      ...(deltaStatus ? { deltaStatus } : {}),
    };
  };

  const makeFileRollupToken = (tailFiles: ReadonlyArray<FileRow>): CanvasBriefTokenSegment => {
    const tail = totalLines(tailFiles);
    const tailLines = lineDelta(tail);
    const cluster = inferPrimaryClusterLabel(tailFiles.map((f) => f.path));
    const count = tailFiles.length;
    const label = cluster
      ? `+${count} more in ${cluster}`
      : `+${count} more ${count === 1 ? 'file' : 'files'}`;
    const refs: string[] = [];
    for (const f of tailFiles) {
      if (refs.length < 16) refs.push(`file:${f.path}`);
      if (f.lastCallId && refs.length < 16) refs.push(`call:${f.lastCallId}`);
    }
    const firstCall = tailFiles.find((f) => Boolean(f.lastCallId))?.lastCallId;
    const focusPaths = tailFiles.slice(0, 16).map((f) => f.path);
    return {
      kind: 'token',
      tokenKind: 'file-rollup',
      label,
      ...(tailLines ? { detail: tailLines } : {}),
      epistemic: 'observed',
      tone: 'neutral',
      refs,
      ...(firstCall ? { actionRef: firstCall } : {}),
      ...(tailFiles[0] ? { focusPath: tailFiles[0].path } : {}),
      ...(focusPaths.length > 0 ? { focusPaths } : {}),
      ...(tailLines && !tail.linesUnknown
        ? { additions: tail.linesAdded, deletions: tail.linesRemoved }
        : {}),
    };
  };

  const buildSpineFilePhrase = (targetFiles: ReadonlyArray<FileRow>): CanvasBriefSegment[] => {
    if (targetFiles.length === 0) return [];
    const first = targetFiles[0];
    if (!first) return [];
    if (targetFiles.length === 1) {
      return [makeFileToken(first)];
    }
    const second = targetFiles[1];
    if (!second) return [makeFileToken(first)];
    if (targetFiles.length === 2) {
      return [makeFileToken(first), { kind: 'text', text: ' and ' }, makeFileToken(second)];
    }
    const tail = targetFiles.slice(2);
    return [
      makeFileToken(first),
      { kind: 'text', text: ', ' },
      makeFileToken(second),
      { kind: 'text', text: ', and ' },
      makeFileRollupToken(tail),
    ];
  };

  // Classify session archetype
  const archetype: SessionArchetype =
    view.strip.status === 'working' || view.strip.status === 'waiting'
      ? 'active-mid-flight'
      : files.length === 0
        ? 'read-only-exploration'
        : failingRuns.length > 0 || view.verified.unverifiedFiles.length > 0
          ? 'failing-or-unverified-edit'
          : untouchedCallers.length > 0
            ? 'blast-radius-edit'
            : 'verified-edit';

  let usedExplained = false;
  const moves: CanvasBriefMove[] = [];

  // ============================================================================
  // MOVE 1: Nucleus (Action & Scope)
  // ============================================================================
  const lastTurn = view.turns[view.turns.length - 1];
  const lastActivity = lastTurn?.activities[lastTurn.activities.length - 1];

  if (archetype === 'active-mid-flight') {
    const segs: CanvasBriefSegment[] = [];
    if (view.strip.status === 'waiting') {
      const waitKind = view.strip.waiting?.kind ?? 'input';
      segs.push({ kind: 'text', text: `Paused waiting for ${waitKind}` });
      if (lastTurn) {
        segs.push(
          { kind: 'text', text: ' on ' },
          {
            kind: 'token',
            tokenKind: 'turn',
            label: `Turn ${lastTurn.index + 1}`,
            epistemic: 'observed',
            tone: 'warn',
            refs: [`turn:${lastTurn.index}`],
            ...(lastActivity ? { actionRef: lastActivity.callId } : {}),
          },
        );
      }
      if (rankedFiles.length > 0) {
        segs.push(
          { kind: 'text', text: ' after modifying ' },
          ...buildSpineFilePhrase(rankedFiles),
        );
      }
      segs.push({ kind: 'text', text: '.' });
    } else {
      segs.push({ kind: 'text', text: 'Active on ' });
      if (lastTurn) {
        segs.push({
          kind: 'token',
          tokenKind: 'turn',
          label: `Turn ${lastTurn.index + 1}`,
          epistemic: 'observed',
          tone: 'accent',
          refs: [`turn:${lastTurn.index}`],
          ...(lastActivity ? { actionRef: lastActivity.callId } : {}),
        });
      } else {
        segs.push({ kind: 'text', text: 'current turn' });
      }
      const activeTitle = view.strip.activeTitle ?? lastActivity?.title;
      if (activeTitle && lastActivity) {
        segs.push(
          { kind: 'text', text: ' executing ' },
          {
            kind: 'token',
            tokenKind: 'command',
            label: sanitizeClauseProse(activeTitle, 64),
            epistemic: 'observed',
            tone: 'accent',
            refs: [`call:${lastActivity.callId}`],
            actionRef: lastActivity.callId,
          },
        );
      }
      if (rankedFiles.length > 0) {
        segs.push({ kind: 'text', text: ', touching ' }, ...buildSpineFilePhrase(rankedFiles));
      }
      segs.push({ kind: 'text', text: '.' });
    }
    moves.push(finalizeBriefMove('action-scope', 'nucleus', 'observed', segs, validRefs));
  } else if (archetype === 'read-only-exploration') {
    const segs: CanvasBriefSegment[] = [];
    const turnCount = view.turns.length;
    const cmdCount = view.changes.commands.length;
    const firstCmd = view.changes.commands[0];
    const readSearchCount = view.turns.reduce(
      (sum, t) =>
        sum + t.activities.filter((a) => a.kind === 'fileRead' || a.kind === 'search').length,
      0,
    );

    if (explanation?.what.summary) {
      usedExplained = true;
      segs.push({
        kind: 'text',
        text: `${sanitizeClauseProse(explanation.what.summary, 160)} across `,
      });
    } else {
      const across = view.changes.unrecorded ? 'Worked across ' : 'Read-only investigation across ';
      segs.push({ kind: 'text', text: across });
    }

    if (lastTurn) {
      segs.push({
        kind: 'token',
        tokenKind: 'turn',
        label: `${turnCount} ${turnCount === 1 ? 'turn' : 'turns'}`,
        epistemic: 'observed',
        tone: 'neutral',
        refs: view.turns.slice(0, 8).map((t) => `turn:${t.index}`),
        ...(lastActivity ? { actionRef: lastActivity.callId } : {}),
      });
    } else {
      segs.push({ kind: 'text', text: `${turnCount} turns` });
    }

    segs.push({
      kind: 'text',
      text: view.changes.unrecorded ? ' without a recorded edit' : ' with 0 file edits',
    });
    if (cmdCount > 0 && firstCmd) {
      segs.push(
        { kind: 'text', text: ', running ' },
        {
          kind: 'token',
          tokenKind: 'command',
          label: `${cmdCount} ${cmdCount === 1 ? 'command' : 'commands'}`,
          epistemic: 'observed',
          tone: 'neutral',
          refs: view.changes.commands.slice(0, 8).map((c) => `call:${c.callId}`),
          actionRef: firstCmd.callId,
        },
      );
    }
    if (readSearchCount > 0) {
      segs.push({
        kind: 'text',
        text: ` and ${readSearchCount} file or search ${readSearchCount === 1 ? 'read' : 'reads'}`,
      });
    }
    segs.push({ kind: 'text', text: '.' });
    moves.push(
      finalizeBriefMove(
        'action-scope',
        'nucleus',
        usedExplained ? 'explained' : 'observed',
        segs,
        validRefs,
      ),
    );
  } else {
    // Mutating session (files.length > 0)
    const segs: CanvasBriefSegment[] = [];
    const allLines = lineDelta(totalLines(files));
    const primaryCluster = inferPrimaryClusterLabel(files.map((f) => f.path));

    if (explanation?.what.summary) {
      usedExplained = true;
      segs.push(
        { kind: 'text', text: `${sanitizeClauseProse(explanation.what.summary, 160)} across ` },
        ...buildSpineFilePhrase(rankedFiles),
      );
    } else {
      const topFile = rankedFiles[0];
      const verb =
        topFile && topFile.kinds.length === 1 && topFile.kinds[0] === 'add'
          ? 'Added'
          : topFile && topFile.kinds.length === 1 && topFile.kinds[0] === 'delete'
            ? 'Removed'
            : 'Modified';
      segs.push({ kind: 'text', text: `${verb} ` }, ...buildSpineFilePhrase(rankedFiles));
      if (primaryCluster && files.length <= 2) {
        segs.push({ kind: 'text', text: ` in ${primaryCluster}` });
      }
    }

    if (files.length > 1) {
      segs.push({
        kind: 'text',
        text: ` across ${view.changes.atLeast ? 'at least ' : ''}${files.length} files${allLines ? ` (${allLines})` : ''}.`,
      });
    } else {
      segs.push({ kind: 'text', text: '.' });
    }

    moves.push(
      finalizeBriefMove(
        'action-scope',
        'nucleus',
        usedExplained ? 'explained' : 'observed',
        segs,
        validRefs,
      ),
    );
  }

  // ============================================================================
  // MOVE 2: Satellite (Mechanism, Coupling & Blast Radius)
  // ============================================================================
  if (untouchedCallers.length > 0) {
    const segs: CanvasBriefSegment[] = [];
    if (explanation?.approachChange) {
      usedExplained = true;
      segs.push({
        kind: 'text',
        text: `Shifted from ${sanitizeClauseProse(explanation.approachChange.from, 60)} to ${sanitizeClauseProse(explanation.approachChange.to, 60)}; `,
      });
    }

    const firstCaller = untouchedCallers[0];
    const targetFile = firstCaller ? fileByPath.get(firstCaller.targetPath) : rankedFiles[0];
    if (targetFile) {
      segs.push(makeFileToken(targetFile, { includeDelta: false }), {
        kind: 'text',
        text: ' is imported by ',
      });
    } else {
      segs.push({ kind: 'text', text: 'Modified surface is imported by ' });
    }

    const makeCallerToken = (c: ExtractedCallerInfo): CanvasBriefTokenSegment => ({
      kind: 'token',
      tokenKind: 'caller',
      label: disambiguateFileLabel(c.path, allKnownPaths),
      detail: 'unedited',
      epistemic: 'observed',
      tone: 'warn',
      refs: [`file:${c.path}`, `edge:${c.edge}`],
      ...(c.targetCallId ? { actionRef: c.targetCallId } : {}),
      focusPath: c.path,
    });

    if (untouchedCallers.length === 1 && firstCaller) {
      segs.push(makeCallerToken(firstCaller), {
        kind: 'text',
        text: ' (unedited downstream caller)',
      });
    } else if (untouchedCallers.length === 2 && firstCaller && untouchedCallers[1]) {
      segs.push(
        makeCallerToken(firstCaller),
        { kind: 'text', text: ' and ' },
        makeCallerToken(untouchedCallers[1]),
      );
    } else if (firstCaller && untouchedCallers[1]) {
      const tailCallers = untouchedCallers.slice(2);
      const tailRefs: string[] = [];
      for (const tc of tailCallers) {
        if (tailRefs.length < 16) tailRefs.push(`file:${tc.path}`);
        if (tailRefs.length < 16) tailRefs.push(`edge:${tc.edge}`);
      }
      const callerFocusPaths = tailCallers.slice(0, 16).map((tc) => tc.path);
      segs.push(
        makeCallerToken(firstCaller),
        { kind: 'text', text: ', ' },
        makeCallerToken(untouchedCallers[1]),
        { kind: 'text', text: ', and ' },
        {
          kind: 'token',
          tokenKind: 'caller-rollup',
          label: `+${tailCallers.length} more unedited ${tailCallers.length === 1 ? 'caller' : 'callers'}`,
          epistemic: 'observed',
          tone: 'warn',
          refs: tailRefs,
          ...(firstCaller.targetCallId ? { actionRef: firstCaller.targetCallId } : {}),
          ...(tailCallers[0] ? { focusPath: tailCallers[0].path } : {}),
          ...(callerFocusPaths.length > 0 ? { focusPaths: callerFocusPaths } : {}),
        },
      );
    }

    if (ring2Modules.length > 0) {
      segs.push({
        kind: 'text',
        text: ` across ${ring2Modules.length} dependent ${ring2Modules.length === 1 ? 'module' : 'modules'}.`,
      });
    } else {
      segs.push({ kind: 'text', text: '.' });
    }

    moves.push(
      finalizeBriefMove(
        'mechanism-blast',
        'causal-result',
        explanation?.approachChange ? 'explained' : 'observed',
        segs,
        validRefs,
      ),
    );
  } else if (coModEdges.length > 0 && rankedFiles.length >= 2 && rankedFiles[0] && rankedFiles[1]) {
    const segs: CanvasBriefSegment[] = [
      makeFileToken(rankedFiles[0], { includeDelta: false }),
      { kind: 'text', text: ' and ' },
      makeFileToken(rankedFiles[1], { includeDelta: false }),
      { kind: 'text', text: ' were updated together along ' },
      {
        kind: 'token',
        tokenKind: 'metric',
        label: `${coModEdges.length} linked ${coModEdges.length === 1 ? 'import' : 'imports'}`,
        epistemic: 'observed',
        tone: 'neutral',
        refs: coModEdges.slice(0, 8).map((e) => `edge:${e.edge}`),
        ...(rankedFiles[0].lastCallId ? { actionRef: rankedFiles[0].lastCallId } : {}),
      },
    ];
    const firstTest = untouchedTests[0];
    if (firstTest) {
      segs.push(
        { kind: 'text', text: ', with ' },
        {
          kind: 'token',
          tokenKind: 'file',
          label: disambiguateFileLabel(firstTest.path, allKnownPaths),
          detail: 'test suite',
          epistemic: 'observed',
          tone: 'neutral',
          refs: [`file:${firstTest.path}`, `edge:${firstTest.edge}`],
          ...(firstTest.targetCallId ? { actionRef: firstTest.targetCallId } : {}),
          focusPath: firstTest.path,
        },
        { kind: 'text', text: ' covering the boundary.' },
      );
    } else {
      const callers = untouchedCallers.length;
      segs.push({
        kind: 'text',
        text: ` with ${callers} unedited production ${callers === 1 ? 'caller' : 'callers'}.`,
      });
    }
    moves.push(finalizeBriefMove('mechanism-blast', 'elaboration', 'observed', segs, validRefs));
  } else if (explanation?.approachChange) {
    usedExplained = true;
    const ac = explanation.approachChange;
    const turnRefs = view.turns.slice(0, 6).map((t) => `turn:${t.index}`);
    const segs: CanvasBriefSegment[] = [
      {
        kind: 'text',
        text: `Shifted approach from ${sanitizeClauseProse(ac.from, 70)} to ${sanitizeClauseProse(ac.to, 70)}`,
      },
      ...(ac.why ? [{ kind: 'text' as const, text: `: ${sanitizeClauseProse(ac.why, 110)}` }] : []),
      ...(turnRefs.length > 0
        ? [
            { kind: 'text' as const, text: ' (' },
            {
              kind: 'token' as const,
              tokenKind: 'turn' as const,
              label: `${view.turns.length} ${view.turns.length === 1 ? 'turn' : 'turns'}`,
              epistemic: 'observed' as const,
              tone: 'accent' as const,
              refs: turnRefs,
              ...(lastActivity ? { actionRef: lastActivity.callId } : {}),
            },
            { kind: 'text' as const, text: ').' },
          ]
        : [{ kind: 'text' as const, text: '.' }]),
    ];
    moves.push(finalizeBriefMove('mechanism-blast', 'elaboration', 'explained', segs, validRefs));
  } else if (explanation?.how.summary && files.length > 0 && rankedFiles[0]) {
    usedExplained = true;
    const segs: CanvasBriefSegment[] = [
      { kind: 'text', text: `${sanitizeClauseProse(explanation.how.summary, 160)} (` },
      makeFileToken(rankedFiles[0], { includeDelta: false }),
      { kind: 'text', text: ').' },
    ];
    moves.push(finalizeBriefMove('mechanism-blast', 'elaboration', 'explained', segs, validRefs));
  } else if (view.subagents.length > 0) {
    const firstSub = view.subagents[0];
    const totalCalls = view.subagents.reduce((s, sub) => s + sub.toolCalls, 0);
    if (firstSub) {
      const segs: CanvasBriefSegment[] = [
        { kind: 'text', text: 'Delegated ' },
        {
          kind: 'token',
          tokenKind: 'subagent',
          label: `${view.subagents.length} ${view.subagents.length === 1 ? 'subagent' : 'subagents'}`,
          detail: `${totalCalls} calls`,
          epistemic: 'observed',
          tone: 'accent',
          refs: view.subagents.slice(0, 8).map((s) => `subagent:${s.id}`),
          actionRef: firstSub.eventId,
        },
        ...(firstSub.description
          ? [{ kind: 'text' as const, text: ` (${sanitizeClauseProse(firstSub.description, 80)})` }]
          : []),
        { kind: 'text', text: '.' },
      ];
      moves.push(finalizeBriefMove('mechanism-blast', 'elaboration', 'observed', segs, validRefs));
    }
  }

  // ============================================================================
  // MOVE 3: Satellite (Epistemic Verification — Strictly Deterministic)
  // ============================================================================
  const unverifiedFiles = files.filter(isUnchecked);
  const countedCount = checkableFiles(files).length;
  const unneeded = nothingToCheck(files, view.changes);
  const claimConflictGroup = view.review.groups.find((g) => g.rule === 'claim-without-evidence');
  const verSegs: CanvasBriefSegment[] = [];
  const coversNo = (file: FileRow, why = ', so no recorded check covers ') => {
    const more = unverifiedFiles.length - 1;
    verSegs.push(
      { kind: 'text', text: why },
      makeFileToken(file, { includeDelta: false, tone: 'warn' }),
    );
    if (more > 0)
      verSegs.push({
        kind: 'text',
        text: ` and ${more} other edited ${more === 1 ? 'file' : 'files'}`,
      });
  };
  let verRelation: CanvasBriefRhetoricalRelation = 'evidence';
  let verEpistemic: Epistemic = 'observed';

  if (failingRuns.length > 0) {
    verRelation = 'concession';
    const [failRun] = failingRuns;
    if (failRun) {
      verEpistemic = failRun.epistemic;
      // The label is a sentence of its own: "Tests failed (vitest)".
      verSegs.push({
        kind: 'token',
        tokenKind: 'check',
        label: failRun.label,
        epistemic: failRun.epistemic,
        tone: 'bad',
        refs: [`call:${failRun.callId}`],
        actionRef: failRun.callId,
        checkOutcomes,
      });
      if (claimConflictGroup) {
        verSegs.push({
          kind: 'text',
          // The item says which it was: no run, a failed one, a part, or edits after it.
          text: `; ${lowerFirst(claimConflictGroup.items[0]?.label ?? claimConflictGroup.label)}.`,
        });
      } else if (unverifiedFiles.length > 0) {
        verSegs.push({
          kind: 'text',
          text: `. ${countedCount === 1 ? 'The edited file' : `${unverifiedFiles.length} of ${countedCount} edited files`} ${unverifiedFiles.length === 1 ? 'has no recorded passing check that covers its' : 'have no recorded passing check that covers their'} last edit.`,
        });
      } else {
        verSegs.push({ kind: 'text', text: '.' });
      }
    }
  } else if (unneeded && !view.verified.runs.some(isFullCodePass)) {
    verSegs.push({ kind: 'text', text: unneeded.because });
  } else if (files.length > 0 && view.verified.runs.length === 0) {
    verRelation = 'concession';
    const topUnver = unverifiedFiles[0] ?? rankedFiles[0];
    verSegs.push({
      kind: 'text',
      text: 'No test, build or typecheck run was observed in this session',
    });
    if (topUnver) coversNo(topUnver);
    if (claimConflictGroup) {
      verSegs.push({
        kind: 'text',
        text: ', although the agent reported checks passing.',
      });
    } else {
      verSegs.push({ kind: 'text', text: '.' });
    }
  } else if (files.length > 0 && unverifiedFiles.length > 0) {
    verRelation = 'concession';
    const [latestRun] = view.verified.runs;
    const topUnver = unverifiedFiles[0];
    if (latestRun && topUnver) {
      verEpistemic = latestRun.epistemic;
      // Nobody saw a result of it, and it may never have begun.
      const unseen = latestRun.outcome === 'unknown';
      const notStarted = unseen && latestRun.caveats.includes('not-started');
      const runner = latestRun.runner === 'npm-script' ? undefined : latestRun.runner;
      verSegs.push({
        kind: 'token',
        tokenKind: 'check',
        label: notStarted ? `${runner ?? 'The check'} did not start` : latestRun.label,
        epistemic: latestRun.epistemic,
        tone: latestRun.outcome === 'pass' ? 'good' : 'warn',
        refs: [`call:${latestRun.callId}`],
        actionRef: latestRun.callId,
        checkOutcomes,
      });
      if (unseen) {
        coversNo(topUnver);
        verSegs.push({ kind: 'text', text: '.' });
      } else if (latestRun.outcome === 'pass' && latestRun.caveats.includes('scope-unknown')) {
        coversNo(
          topUnver,
          ', but what it covers is not known, so no recorded check is sure to cover ',
        );
        verSegs.push({ kind: 'text', text: '.' });
      } else {
        verSegs.push(
          { kind: 'text', text: ' ran, but ' },
          makeFileToken(topUnver, { includeDelta: false, tone: 'warn' }),
          {
            kind: 'text',
            text:
              unverifiedFiles.length > 1
                ? ` and +${unverifiedFiles.length - 1} more (${countedCount - unverifiedFiles.length}/${countedCount} files verified) lack a recorded full-scope passing check after their latest edit.`
                : ` has no recorded full-scope check after its last edit that covers it (${countedCount - 1}/${countedCount} files verified).`,
          },
        );
      }
    }
  } else if (files.length > 0) {
    // All edited files are verified
    const passRun =
      view.verified.runs.find((r) => r.method === 'test' && !r.stale && isFullCodePass(r)) ??
      view.verified.runs.find(isFullCodePass) ??
      view.verified.runs[0];
    if (passRun) {
      verEpistemic = passRun.epistemic;
      const byIt = checkableFiles(files).filter((f) => coversFile(passRun, f)).length;
      const beside = unneeded ? besideChecks(files) : besidePass(view, files);
      const later = files.filter((f) => f.aside && !f.verifiedAfter);
      // Of what a command may have changed, no record says when it was edited last.
      const maybe = view.verified.mayHaveChanged || later.some(sourceOf);
      const last = later.some((f) => !sourceOf(f)) ? 'code change' : 'edit';
      verSegs.push(
        ...(countedCount > 0
          ? [
              {
                kind: 'text' as const,
                text: maybe
                  ? `Verified after the last recorded ${last} by `
                  : beside
                    ? `Verified after the last ${last} by `
                    : 'Verified after the final edit by ',
              },
            ]
          : []),
        {
          kind: 'token',
          tokenKind: 'check',
          label: passRun.label,
          epistemic: passRun.epistemic,
          tone: 'good',
          refs: [`call:${passRun.callId}`],
          actionRef: passRun.callId,
          checkOutcomes,
        },
        {
          kind: 'text',
          text:
            countedCount === 0
              ? ' earlier'
              : `, covering ${byIt === files.length ? 'all ' : `${byIt} of `}${files.length}${view.changes.atLeast ? ' known' : ''} modified ${files.length === 1 ? 'file' : 'files'}`,
        },
      );
      if (passRun.epistemic === 'inferred') {
        verSegs.push({
          kind: 'text',
          text: ' (outcome inferred from runner output).',
        });
      } else {
        verSegs.push({ kind: 'text', text: '.' });
      }
      if (byIt < countedCount)
        verSegs.push({ kind: 'text', text: ` Other checks cover ${countedCount - byIt} more.` });
      if (beside) verSegs.push({ kind: 'text', text: ` ${beside}` });
      const more = unneeded && view.changes.unread?.text;
      if (more) verSegs.push({ kind: 'text', text: ` ${more}` });
    }
  } else if (view.verified.runs.length > 0) {
    const [latestRun] = view.verified.runs;
    if (latestRun) {
      verEpistemic = latestRun.epistemic;
      verSegs.push(
        { kind: 'text', text: 'Observed ' },
        {
          kind: 'token',
          tokenKind: 'check',
          label: latestRun.label,
          epistemic: latestRun.epistemic,
          tone: latestRun.outcome === 'pass' ? 'good' : 'warn',
          refs: [`call:${latestRun.callId}`],
          actionRef: latestRun.callId,
          checkOutcomes,
        },
        {
          kind: 'text',
          text: view.changes.unrecorded
            ? `. ${view.changes.unrecorded}`
            : ' during the read-only investigation.',
        },
      );
    }
  } else {
    verSegs.push({
      kind: 'text',
      text: view.changes.unrecorded
        ? `No verification commands were executed. ${view.changes.unrecorded}`
        : 'No verification commands were executed during this read-only session.',
    });
  }

  const grounding = view.grounding;
  if (verSegs.length > 0) {
    moves.push(
      finalizeBriefMove('epistemic-verification', verRelation, verEpistemic, verSegs, validRefs),
    );
  }

  // ============================================================================
  // MOVE 4: Satellite (Next Focus / Open Risk — Strictly Deterministic)
  // ============================================================================
  const focusSegs: CanvasBriefSegment[] = [];
  let focusEpistemic: Epistemic = 'observed';
  const openAttentionGroups = view.review.groups.filter(
    (g) => g.severity === 'high' || g.severity === 'medium',
  );

  if (view.strip.status === 'waiting' && view.strip.waiting) {
    focusEpistemic = view.strip.waiting.epistemic;
    const turnRef = lastTurn ? `turn:${lastTurn.index}` : undefined;
    focusSegs.push({
      kind: 'text',
      text: `Action required: respond to ${view.strip.waiting.kind} prompt (${sanitizeClauseProse(view.strip.waiting.summary, 110)})`,
    });
    if (turnRef) {
      focusSegs.push(
        { kind: 'text', text: ' on ' },
        {
          kind: 'token',
          tokenKind: 'turn',
          label: `Turn ${(lastTurn?.index ?? 0) + 1}`,
          epistemic: 'observed',
          tone: 'warn',
          refs: [turnRef],
          ...(lastActivity ? { actionRef: lastActivity.callId } : {}),
        },
      );
    }
    focusSegs.push({ kind: 'text', text: '.' });
  } else if (failingRuns.length > 0) {
    const [failRun] = failingRuns;
    const topUnver = unverifiedFiles[0];
    if (failRun) {
      focusSegs.push(
        { kind: 'text', text: 'Next focus: inspect ' },
        {
          kind: 'token',
          tokenKind: 'check',
          label: failRun.label,
          epistemic: failRun.epistemic,
          tone: 'bad',
          refs: [`call:${failRun.callId}`],
          actionRef: failRun.callId,
        },
      );
      if (topUnver) {
        focusSegs.push(
          { kind: 'text', text: ' and review unverified edits in ' },
          makeFileToken(topUnver, { includeDelta: false, tone: 'warn' }),
        );
      }
      focusSegs.push({ kind: 'text', text: '.' });
    }
  } else if (openAttentionGroups.length > 0) {
    const topGroup = openAttentionGroups[0];
    if (topGroup) {
      const groupActionRef = topGroup.items[0]?.refs[0];
      const fallbackValidRef = rankedFiles[0]
        ? `file:${rankedFiles[0].path}`
        : lastTurn
          ? `turn:${lastTurn.index}`
          : undefined;
      const candidateRef =
        groupActionRef && validRefs.has(`call:${groupActionRef}`)
          ? `call:${groupActionRef}`
          : fallbackValidRef;

      focusSegs.push({ kind: 'text', text: 'Next focus: review flagged ' });
      if (candidateRef) {
        focusSegs.push({
          kind: 'token',
          tokenKind: 'review',
          label: topGroup.label,
          detail: `${topGroup.occurrences}x`,
          epistemic: topGroup.items[0]?.epistemic ?? 'observed',
          tone: topGroup.severity === 'high' ? 'bad' : 'warn',
          refs: [candidateRef],
          ...(groupActionRef ? { actionRef: groupActionRef } : {}),
        });
      } else {
        focusSegs.push({ kind: 'text', text: topGroup.label });
      }
      if (untouchedCallers[0]) {
        const caller = untouchedCallers[0];
        focusSegs.push(
          { kind: 'text', text: ' and verify unedited caller ' },
          {
            kind: 'token',
            tokenKind: 'caller',
            label: disambiguateFileLabel(caller.path, allKnownPaths),
            epistemic: 'observed',
            tone: 'warn',
            refs: [`file:${caller.path}`, `edge:${caller.edge}`],
            ...(caller.targetCallId ? { actionRef: caller.targetCallId } : {}),
            focusPath: caller.path,
          },
        );
      }
      focusSegs.push({ kind: 'text', text: '.' });
    }
  } else if (untouchedCallers.length > 0 && untouchedCallers[0]) {
    const caller = untouchedCallers[0];
    const targetFile = fileByPath.get(caller.targetPath) ?? rankedFiles[0];
    focusSegs.push(
      { kind: 'text', text: 'Next focus: verify contract compatibility in unedited caller ' },
      {
        kind: 'token',
        tokenKind: 'caller',
        label: disambiguateFileLabel(caller.path, allKnownPaths),
        epistemic: 'observed',
        tone: 'warn',
        refs: [`file:${caller.path}`, `edge:${caller.edge}`],
        ...(caller.targetCallId ? { actionRef: caller.targetCallId } : {}),
        focusPath: caller.path,
      },
    );
    if (targetFile) {
      focusSegs.push(
        { kind: 'text', text: ' against ' },
        makeFileToken(targetFile, { includeDelta: false }),
      );
    }
    focusSegs.push({ kind: 'text', text: '.' });
  } else if (unverifiedFiles.length > 0 && unverifiedFiles[0]) {
    focusSegs.push(
      { kind: 'text', text: 'Next focus: run verification and inspect unverified changes in ' },
      makeFileToken(unverifiedFiles[0], { includeDelta: false, tone: 'warn' }),
      { kind: 'text', text: '.' },
    );
  } else if (view.left.items.length > 0 && view.left.items[0]) {
    const topLeft = view.left.items[0];
    focusEpistemic = topLeft.epistemic;
    focusSegs.push({
      kind: 'text',
      text: `Remaining (${topLeft.source}): ${sanitizeBriefProse(topLeft.text, 140)}`,
    });
  } else if (rankedFiles.length > 0 && rankedFiles[0]) {
    focusSegs.push(
      {
        kind: 'text',
        // Without a map nobody looked for callers.
        text:
          linkedFiles.length > 0
            ? 'No open review items or unedited callers remain; start diff review at '
            : 'No open review items remain; start diff review at ',
      },
      makeFileToken(rankedFiles[0], { includeDelta: false }),
      { kind: 'text', text: '.' },
    );
  } else if (view.report.whatNow?.text) {
    focusEpistemic = 'reported';
    focusSegs.push({
      kind: 'text',
      text: `Agent summary: "${sanitizeClauseProse(view.report.whatNow.text, 140)}."`,
    });
  }

  if (focusSegs.length > 0 && moves.length < 4) {
    moves.push(finalizeBriefMove('next-focus', 'enablement', focusEpistemic, focusSegs, validRefs));
  }

  // Build structured move2Footprint, move3Verification, claims, and crossLaneOverlaps
  const inferModuleForPath = (p: string): string => {
    const clean = p.replace(/\\/g, '/');
    const pkgMatch = clean.match(/(?:^|\/)(packages\/[^/]+|apps\/[^/]+)/);
    if (pkgMatch?.[1]) return pkgMatch[1];
    const parts = clean.split('/').filter(Boolean);
    if (parts.length >= 2) return parts[parts.length - 2] ?? 'root';
    return 'root';
  };

  const modulesMap = new Map<string, string[]>();
  const editedFilesFootprint: CanvasFootprintFile[] = files.map((f) => {
    const modId = inferModuleForPath(f.path);
    const list = modulesMap.get(modId) ?? [];
    list.push(f.path);
    modulesMap.set(modId, list);
    const drift = delta?.driftByPath[f.path];
    const status: CanvasFootprintFile['status'] =
      isUnchecked(f) && failingRuns.length > 0
        ? 'failed'
        : f.verifiedAfter
          ? 'verified'
          : 'unverified';
    return {
      path: f.path,
      status,
      linesAdded: f.linesAdded,
      linesRemoved: f.linesRemoved,
      module: modId,
      ...(drift ? { drift } : {}),
    };
  });

  const footprintModules: CanvasFootprintModule[] = [...modulesMap.entries()].map(
    ([id, modFiles]) => ({
      id,
      name: id,
      files: modFiles,
    }),
  );

  // `view.verified.runs` is ordered newest-first
  const methodEntries: CanvasVerificationMethodEntry[] = VERIFICATION_METHODS.map((method) => {
    // A failure stays open until a check closes it, and a run nobody saw end changes nothing.
    const ofMethod = view.verified.runs.filter((r) => r.method === method);
    const latestRun =
      failingRuns.find((r) => r.method === method) ??
      ofMethod.find((r) => r.outcome !== 'unknown') ??
      ofMethod[0];
    if (!latestRun) {
      return {
        method,
        status: files.length > 0 ? 'unverified' : 'none',
        stale: false,
      };
    }
    const status: CanvasVerificationMethodEntry['status'] =
      latestRun.outcome === 'fail' || latestRun.outcome === 'partial'
        ? 'failed'
        : latestRun.stale || latestRun.scope === 'partial'
          ? 'unverified'
          : latestRun.outcome === 'pass'
            ? 'verified'
            : 'unverified';
    return {
      method,
      status,
      outcome: latestRun.outcome,
      label: latestRun.label,
      command: latestRun.command,
      stale: latestRun.stale,
      lastRunAt: latestRun.at,
    };
  });

  const hasPriorPass = view.verified.runs.some((r) => r.outcome === 'pass');
  const invalidatedCount = delta?.counts.invalidated ?? (hasPriorPass ? unverifiedFiles.length : 0);

  const briefClaims: CanvasBriefClaim[] = [];
  for (const f of files) {
    if (f.reason?.text) {
      briefClaims.push({
        id: f.reason.refs[0] ?? `claim:${f.path}`,
        text: f.reason.text,
        citedFiles: [f.path],
        refs: [`file:${f.path}`, ...f.reason.refs],
      });
    }
  }
  for (const m of moves) {
    const citedFiles = m.segments
      .filter((s): s is CanvasBriefTokenSegment => s.kind === 'token' && Boolean(s.focusPath))
      .map((s) => s.focusPath as string);
    briefClaims.push({
      id: `move:${m.kind}`,
      text: m.plainText,
      citedFiles,
      refs: m.refs,
    });
  }

  const crossLaneOverlaps = options.crossLaneOverlaps ?? links?.crossLaneOverlaps;
  const freshness = options.freshness ?? links?.freshness;

  if (grounding) {
    for (const gc of grounding.claims) {
      if (gc.grounding === 'unverifiable') continue;
      if (briefClaims.some((bc) => bc.id === gc.id)) continue;
      briefClaims.push({
        id: gc.id,
        text: gc.text,
        citedFiles: gc.citedFiles,
        refs: gc.refs,
        grounding: gc.grounding,
        ...(gc.supersededBySeq !== undefined ? { supersededBySeq: gc.supersededBySeq } : {}),
      });
    }
  }

  return {
    archetype,
    mode: usedExplained ? 'hybrid-explained' : 'deterministic',
    moves: moves.slice(0, 4),
    ...(crossLaneOverlaps ? { crossLaneOverlaps: [...crossLaneOverlaps] } : {}),
    ...(grounding ? { grounding } : {}),
    ...(freshness ? { freshness } : {}),
    move1Intent: {
      claims: briefClaims,
    },
    move2Footprint: {
      editedFiles: editedFilesFootprint,
      modules: footprintModules,
      blastRadius: {
        unverifiedDependents: untouchedCallers.length,
        untouchedCallers: untouchedCallers.map((c) => c.path),
      },
    },
    move3Verification: {
      methods: methodEntries,
      invalidatedCount,
      unverifiedCount: unverifiedFiles.length,
      verifiedCount: countedCount - unverifiedFiles.length,
      failedCount: failingRuns.length,
    },
    claims: briefClaims,
  };
}
