/**
 * Deterministic RepoDiagnostics analyzer.
 *
 * Surfaces five verified, Loc-anchored diagnostic categories across a repository (and optional
 * cross-repo `WorkspaceLinks` scope), with zero LLM calls:
 * 1. `extension-point`: TS interfaces/abstract classes, Rust traits, Python Protocols, Go interfaces.
 * 2. `unmatched-contract`: 1-sided HTTP/IPC/bridge/gRPC/env contracts and ambiguous candidate links.
 * 3. `soundness-hotspot`: `PreciseIndex` declarations with `open > 0` compiler uncertainty.
 * 4. `complexity-churn-hub`: high fan-in symbols + large files + optional bounded git churn hubs.
 * 5. `boundary-test-gap`: protocol handlers and high-fan-in exports with no detected test coverage.
 */

import { inPrefixes, isTestPath, type Loc, scrubText } from '@salidium/views';
import { computeArchMap } from '../analytics/analytics.ts';
import { type ContextPackResult, packContext } from '../graph/context-pack.ts';
import { analyzeTransitiveImpact, type ImpactHop } from '../graph/impact.ts';
import { buildPolyglotStructuralIndex } from '../graph/polyglot.ts';
import { extractLinks } from '../links/extract.ts';
import { handlesEvents, isListener, type WorkspaceLinks } from '../links/resolve.ts';
import type { Endpoint, SourceLinks } from '../links/types.ts';
import type { PreciseIndex, TierReason } from '../precise/index.ts';
import { gitSync } from '../repo/git.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import type { WorkingTreeOverlay } from '../repo/working-tree.ts';
import { type Decl, SymbolIndex } from '../symbols/symbols.ts';
import { counted } from '../util/counted.ts';
import { analyzeBoundaryDataflow, type BoundaryDataflowReport } from './dataflow.ts';
import { analyzeUnreferencedExports, type UnreferencedExportsReport } from './dead-code.ts';

export type DiagnosticCategory =
  | 'extension-point'
  | 'unmatched-contract'
  | 'soundness-hotspot'
  | 'complexity-churn-hub'
  | 'boundary-test-gap'
  | 'unreferenced-export'
  | 'boundary-dataflow';

export type DiagnosticSeverity = 'high' | 'medium' | 'info';

export interface DiagnosticBlastRadius {
  fanIn: number;
  callerFiles: number;
  complete: boolean;
  openSites: number;
  transitiveCallers?: number;
  affectedEntrypoints?: number;
  shortestEntrypointPath?: ImpactHop[];
}

export interface DiagnosticItem {
  id: string;
  category: DiagnosticCategory;
  severity: DiagnosticSeverity;
  title: string;
  detail: string;
  subsystem: string;
  path: string;
  locs: Loc[];
  blastRadius: DiagnosticBlastRadius;
  metrics: Record<string, number | string | boolean>;
}

export interface RepoDiagnosticsSummary {
  /**
   * Everything that was found, as in `byCategory` and `bySeverity`. `findings` holds the first ones
   * of each category, the serious ones before the rest, and `notShown` says how many are missing there.
   */
  totalFindings: number;
  notShown: number;
  byCategory: Record<DiagnosticCategory, number>;
  bySeverity: Record<DiagnosticSeverity, number>;
  subsystemsAnalyzed: number;
  filesAnalyzed: number;
  compilerBacked: boolean;
  compilerBuildComplete: boolean | null;
  churnIncluded: boolean;
  provedUnusedCount: number;
  unprovedUnusedCount: number;
  dataflowFindingsCount?: number;
}

export interface RepoDiagnosticsReport {
  sourceId: string;
  commit: string;
  generatedAt: number;
  elapsedMs: number;
  summary: RepoDiagnosticsSummary;
  findings: DiagnosticItem[];
  unreferencedExports?: UnreferencedExportsReport;
  dataflowReport?: BoundaryDataflowReport;
}

export interface RepoDiagnosticsInput {
  sourceId: string;
  snapshot: OpenSnapshot;
  symbols?: SymbolIndex | null;
  precise?: PreciseIndex | null;
  sourceLinks?: SourceLinks | null;
  workspaceLinks?: WorkspaceLinks | null;
  /** Optional local git root for bounded churn lookup (`protocol.allow=never`, max 160 commits). */
  repoRoot?: string | null;
  includeChurn?: boolean;
  prefixes?: readonly string[];
  archDepth?: number;
  /** Optional filter to specific categories. */
  categories?: readonly DiagnosticCategory[];
  /** Max findings per category (default 25, hard max 60). */
  maxPerCategory?: number;
}

const DEFAULT_MAX_PER_CATEGORY = 25;
const HARD_MAX_PER_CATEGORY = 60;
const COMMON_ENV_SKIP = new Set([
  'PATH',
  'HOME',
  'USER',
  'NODE_ENV',
  'PORT',
  'HOST',
  'CI',
  'DEBUG',
  'LOG_LEVEL',
  'TMPDIR',
  'PWD',
]);
const ABSTRACT_CLASS_RE = /\babstract\s+class\s+[A-Za-z_][A-Za-z0-9_]*/;
const PYTHON_PROTOCOL_RE = /\bclass\s+[A-Za-z_][A-Za-z0-9_]*\s*\([^)]*\b(?:Protocol|ABC)\b[^)]*\)/;
const GO_INTERFACE_RE = /\btype\s+[A-Za-z_][A-Za-z0-9_]*\s+interface\s*\{/;
const RUST_TRAIT_RE = /\b(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+[A-Za-z_][A-Za-z0-9_]*/;

function cleanText(raw: string): string {
  return (
    scrubText(raw, [], 2_000)
      .replace(/[\u2014\u2013]/g, '-')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ')
      .trim()
  );
}

function subsystemOfPath(path: string, depth: number): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  const dirs = parts.slice(0, -1);
  return dirs.slice(0, Math.min(depth, dirs.length)).join('/');
}

function makeLoc(
  sourceId: string,
  commit: string,
  path: string,
  startLine: number,
  endLine: number,
  maxLines: number,
): Loc {
  const safeMax = Math.max(1, maxLines);
  const s = Math.max(1, Math.min(safeMax, Math.floor(startLine)));
  const e = Math.max(s, Math.min(safeMax, Math.floor(endLine)));
  return { sourceId, commit, path, startLine: s, endLine: e };
}

function allowedPath(path: string, prefixes?: readonly string[]): boolean {
  if (!prefixes || prefixes.length === 0) return true;
  return inPrefixes(path, prefixes);
}

function collectBoundedGitChurn(repoRoot: string): Map<string, number> {
  const counts = new Map<string, number>();
  // Bounded git log under hardened gitSync (`protocol.allow=never`, `core.hooksPath=/dev/null`, 1.5s cap).
  const out = gitSync(
    repoRoot,
    ['log', '-n', '160', '--no-merges', '--name-only', '--pretty=format:'],
    1_500,
  );
  if (!out) return counts;
  for (const rawLine of out.split('\n')) {
    const path = rawLine.trim();
    if (path.length === 0 || path.length > 512) continue;
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
}

function severityRank(s: DiagnosticSeverity): number {
  return s === 'high' ? 0 : s === 'medium' ? 1 : 2;
}

/**
 * Runs deterministic repository diagnostics across extension points, unmatched contracts,
 * compiler soundness hotspots, complexity/churn hubs, and boundary test gaps.
 */
export function analyzeRepoDiagnostics(input: RepoDiagnosticsInput): RepoDiagnosticsReport {
  const t0 = performance.now();
  const depth = Math.max(1, Math.min(4, input.archDepth ?? 2));
  const maxPerCat = Math.max(
    1,
    Math.min(HARD_MAX_PER_CATEGORY, input.maxPerCategory ?? DEFAULT_MAX_PER_CATEGORY),
  );
  const enabledCategories = new Set<DiagnosticCategory>(
    input.categories && input.categories.length > 0
      ? input.categories
      : [
          'extension-point',
          'unmatched-contract',
          'soundness-hotspot',
          'complexity-churn-hub',
          'boundary-test-gap',
          'unreferenced-export',
          'boundary-dataflow',
        ],
  );

  const snapshot = input.snapshot;
  const symbols = input.symbols ?? SymbolIndex.build(snapshot);
  const precise = input.precise ?? null;
  const sourceLinks = input.sourceLinks ?? extractLinks(input.sourceId, snapshot);
  const workspaceLinks = input.workspaceLinks ?? null;
  const polyglot = buildPolyglotStructuralIndex({
    sourceId: input.sourceId,
    snapshot,
    symbols,
    prefixes: input.prefixes,
  });

  const lineCounts = new Map<string, number>();
  const analyzedFiles = snapshot.manifest.files.filter((f) => allowedPath(f.path, input.prefixes));
  for (const f of analyzedFiles) lineCounts.set(f.path, Math.max(1, f.lines));

  const arch = computeArchMap(snapshot, '', depth, input.prefixes);

  // Index declarations by path.
  const declsByPath = new Map<string, Decl[]>();
  for (const d of symbols.decls) {
    if (d.local || symbols.isOutdated(d)) continue;
    const p = symbols.pathOf(d);
    if (!allowedPath(p, input.prefixes)) continue;
    const list = declsByPath.get(p);
    if (list) list.push(d);
    else declsByPath.set(p, [d]);
  }

  // Optional bounded git churn.
  const churnMap =
    input.includeChurn !== false && input.repoRoot
      ? collectBoundedGitChurn(input.repoRoot)
      : new Map<string, number>();
  const churnIncluded = churnMap.size > 0;

  const findings: DiagnosticItem[] = [];
  const byCategory: Record<DiagnosticCategory, number> = {
    'extension-point': 0,
    'unmatched-contract': 0,
    'soundness-hotspot': 0,
    'complexity-churn-hub': 0,
    'boundary-test-gap': 0,
    'unreferenced-export': 0,
    'boundary-dataflow': 0,
  };
  const bySeverity: Record<DiagnosticSeverity, number> = { high: 0, medium: 0, info: 0 };
  /** Counts all of a category and lists its first ones. The items come sorted, serious ones first. */
  const report = (items: readonly DiagnosticItem[]): void => {
    for (const item of items) {
      byCategory[item.category]++;
      bySeverity[item.severity]++;
    }
    findings.push(...items.slice(0, maxPerCat));
  };
  let seq = 1;
  const nextId = (prefix: string): string => `${prefix}-${String(seq++).padStart(3, '0')}`;

  // 1. Extension points (TS interfaces / abstract classes, Rust traits, Python Protocols, Go interfaces).
  if (enabledCategories.has('extension-point')) {
    const extItems: DiagnosticItem[] = [];
    const seenExt = new Set<string>();

    for (const f of analyzedFiles) {
      if (isTestPath(f.path)) continue;
      const decls = declsByPath.get(f.path) ?? [];
      if (decls.length === 0) continue;
      const maxLines = lineCounts.get(f.path) ?? 1;
      let fileLines: string[] | null = null;
      const lineText = (ln: number): string => {
        if (fileLines === null) {
          const read = snapshot.read(f.path);
          fileLines = read ? read.text.split('\n') : [];
        }
        // A whole file can stand in one line, and it is asked for each declaration in it.
        return (fileLines[ln - 1] ?? '').slice(0, 2_000);
      };

      for (const d of decls) {
        let extKind: 'interface' | 'trait' | 'abstract-class' | 'protocol' | null = null;
        const polyExt = polyglot.extensionsByDeclId.get(d.id);
        if (polyExt) {
          extKind = polyExt.extensionKind === 'abc' ? 'protocol' : polyExt.extensionKind;
        } else if (d.kind === 'interface') {
          extKind = f.path.endsWith('.rs')
            ? 'trait'
            : f.path.endsWith('.py')
              ? 'protocol'
              : 'interface';
        } else if (d.kind === 'trait') {
          extKind = 'trait';
        } else if (d.kind === 'class') {
          const header = `${lineText(d.line)} ${lineText(d.line + 1)}`;
          if (ABSTRACT_CLASS_RE.test(header)) extKind = 'abstract-class';
          else if (f.path.endsWith('.py') && PYTHON_PROTOCOL_RE.test(header)) extKind = 'protocol';
        } else if (d.kind === 'type' && f.path.endsWith('.go')) {
          if (GO_INTERFACE_RE.test(lineText(d.line))) extKind = 'interface';
        } else if (f.path.endsWith('.rs') && RUST_TRAIT_RE.test(lineText(d.line))) {
          extKind = 'trait';
        }
        if (!extKind) continue;

        const dedupKey = `${f.path}\u0000${d.name}\u0000${d.line}`;
        if (seenExt.has(dedupKey)) continue;
        seenExt.add(dedupKey);

        const locs: Loc[] = [
          makeLoc(input.sourceId, snapshot.commit, f.path, d.line, d.endLine, maxLines),
        ];
        let implCount = 0;
        let implBackend: 'compiler' | 'polyglot' = 'compiler';
        let fanIn = 0;
        let callerFiles = 0;
        let complete = false;
        let openSites = 0;

        if (precise) {
          const pMatch = precise
            .declsInFile(f.path)
            .find((pd) => pd.name === d.name && Math.abs(pd.line - d.line) <= 2);
          if (pMatch) {
            const impls = precise.implementations(pMatch.id).filter((im) => !isTestPath(im.path));
            implCount = impls.length;
            for (const im of impls.slice(0, 4)) {
              locs.push(
                makeLoc(
                  input.sourceId,
                  snapshot.commit,
                  im.path,
                  im.line,
                  im.endLine,
                  lineCounts.get(im.path) ?? 1,
                ),
              );
            }
            const { sites, tier } = precise.callers(pMatch.id);
            fanIn = tier.found;
            complete = tier.complete;
            openSites = tier.open;
            callerFiles = new Set(sites.map((s) => s.path)).size;
          }
        }
        if (implCount === 0 && polyExt && polyExt.implementations.length > 0) {
          implCount = polyExt.implementations.length;
          implBackend = 'polyglot';
          for (const im of polyExt.implementations.slice(0, 4)) {
            locs.push(im.loc);
          }
        }
        if (fanIn === 0) {
          const symCallers = symbols.callers(d.id);
          const allSites = [...symCallers.resolved, ...symCallers.possible];
          fanIn = allSites.length;
          callerFiles = new Set(allSites.map((s) => s.path)).size;
        }

        const implLabel =
          implBackend === 'polyglot' ? 'found by its form' : 'found by the compiler';
        extItems.push({
          id: nextId('EXT'),
          category: 'extension-point',
          severity: 'info',
          title: `${extKind} ${d.qualified}`,
          detail: cleanText(
            `Other code builds on this ${extKind} in ${f.path}: ${counted(implCount, 'implementation')} (${implLabel}) and ${counted(fanIn, 'use')}.`,
          ),
          subsystem: subsystemOfPath(f.path, depth),
          path: f.path,
          locs,
          blastRadius: { fanIn, callerFiles, complete, openSites },
          metrics: {
            extensionKind: extKind,
            exported: d.exported,
            implementations: implCount,
            implBackend,
            fanIn,
          },
        });
      }
    }

    extItems.sort(
      (a, b) =>
        Number(b.metrics.implementations ?? 0) - Number(a.metrics.implementations ?? 0) ||
        b.blastRadius.fanIn - a.blastRadius.fanIn ||
        a.path.localeCompare(b.path),
    );
    report(extItems);
  }

  // 2. Unmatched cross-service or single-repo contracts + ambiguous candidate links.
  if (enabledCategories.has('unmatched-contract')) {
    const contractItems: DiagnosticItem[] = [];
    const seenContract = new Set<string>();

    // Track keys that ARE matched across workspaceLinks so we do not false-positive on multi-repo pairs.
    const matchedWorkspaceKeys = new Set<string>();
    const candidateWorkspaceLinks = new Map<
      string,
      { key: string; kind: string; targets: number; from: Endpoint | null; loc: Loc; rule: string }
    >();

    if (workspaceLinks) {
      for (const l of workspaceLinks.links) {
        const lk = `${l.kind}\u0000${l.key}`;
        if (l.evidence === 'resolved' || l.evidence === 'matched') {
          matchedWorkspaceKeys.add(lk);
        } else if (
          l.evidence === 'candidate' &&
          l.from.sourceId === input.sourceId &&
          allowedPath(l.from.path, input.prefixes)
        ) {
          if (!candidateWorkspaceLinks.has(lk)) {
            candidateWorkspaceLinks.set(lk, {
              key: l.key,
              kind: l.kind,
              targets: l.targets,
              from: null,
              loc: makeLoc(
                input.sourceId,
                snapshot.commit,
                l.from.path,
                l.from.line,
                l.from.line,
                lineCounts.get(l.from.path) ?? 1,
              ),
              rule: l.rule,
            });
          }
        }
      }
    }

    // Group intra-source endpoints by (kind, key) across provide vs use.
    const byKey = new Map<
      string,
      { kind: Endpoint['kind']; key: string; provides: Endpoint[]; uses: Endpoint[] }
    >();
    for (const ep of sourceLinks.endpoints) {
      if (!allowedPath(ep.path, input.prefixes) || isTestPath(ep.path)) continue;
      if (ep.kind === 'package') continue;
      if (ep.kind === 'name' && ep.key.startsWith('env:')) {
        const envName = ep.key.slice(4);
        if (COMMON_ENV_SKIP.has(envName)) continue;
      }
      if (ep.role === 'peer') continue;
      const gk = `${ep.kind}\u0000${ep.key}`;
      let grp = byKey.get(gk);
      if (!grp) {
        grp = { kind: ep.kind, key: ep.key, provides: [], uses: [] };
        byKey.set(gk, grp);
      }
      if (ep.role === 'provide') grp.provides.push(ep);
      else if (ep.role === 'use') grp.uses.push(ep);
    }

    // The labels of each switch, to tell one that handles events from any other.
    const labels = new Map<string, Set<string>>();
    for (const { uses, kind, key } of byKey.values()) {
      if (kind !== 'bridge' || !key.startsWith('event:')) continue;
      for (const { group = '' } of uses)
        labels.set(group, (labels.get(group) ?? new Set()).add(key));
    }
    const isEmitted = (key: string): boolean => {
      const gk = `bridge\u0000${key}`;
      return matchedWorkspaceKeys.has(gk) || (byKey.get(gk)?.provides.length ?? 0) > 0;
    };
    /** A listener for an event, or a case of a switch whose other cases are events. */
    const waitsForEvent = ({ group = '' }: Endpoint): boolean => {
      if (isListener(group)) return true;
      const names = [...(labels.get(group) ?? [])];
      return handlesEvents(group, names.filter(isEmitted).length, names.length);
    };

    for (const [gk, grp] of [...byKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (matchedWorkspaceKeys.has(gk)) continue;
      // 1-sided use with no local provider and no cross-repo match is higher severity than an unconsumed server route.
      if (grp.uses.length > 0 && grp.provides.length === 0) {
        if (grp.kind === 'bridge' && grp.key.startsWith('event:')) {
          grp.uses = grp.uses.filter(waitsForEvent);
          if (grp.uses.length === 0) continue;
        }
        const ep = grp.uses[0] as Endpoint;
        if (seenContract.has(`use:${gk}`)) continue;
        seenContract.add(`use:${gk}`);
        const locs = grp.uses
          .slice(0, 4)
          .map((u) =>
            makeLoc(
              input.sourceId,
              snapshot.commit,
              u.path,
              u.line,
              u.line,
              lineCounts.get(u.path) ?? 1,
            ),
          );
        contractItems.push({
          id: nextId('CTR'),
          category: 'unmatched-contract',
          severity:
            grp.kind === 'http' || grp.kind === 'bridge' || grp.kind === 'interface'
              ? 'high'
              : 'medium',
          title: `Called but not found (${grp.kind}): ${grp.key}`,
          detail: cleanText(
            `${counted(grp.uses.length, 'place')} ${grp.uses.length === 1 ? 'calls' : 'call'} "${grp.key}" (${grp.kind}), and nothing was found that answers.`,
          ),
          subsystem: subsystemOfPath(ep.path, depth),
          path: ep.path,
          locs,
          blastRadius: {
            fanIn: grp.uses.length,
            callerFiles: new Set(grp.uses.map((u) => u.path)).size,
            complete: false,
            openSites: grp.uses.length,
          },
          metrics: {
            contractKind: grp.kind,
            key: grp.key,
            side: 'use-only',
            sites: grp.uses.length,
          },
        });
      } else if (grp.provides.length > 0 && grp.uses.length === 0) {
        const ep = grp.provides[0] as Endpoint;
        if (seenContract.has(`provide:${gk}`)) continue;
        seenContract.add(`provide:${gk}`);
        const locs = grp.provides
          .slice(0, 4)
          .map((p) =>
            makeLoc(
              input.sourceId,
              snapshot.commit,
              p.path,
              p.line,
              p.line,
              lineCounts.get(p.path) ?? 1,
            ),
          );
        contractItems.push({
          id: nextId('CTR'),
          category: 'unmatched-contract',
          severity: 'medium',
          title: `Offered but not called (${grp.kind}): ${grp.key}`,
          detail: cleanText(
            `${counted(grp.provides.length, 'place')} ${grp.provides.length === 1 ? 'offers' : 'offer'} "${grp.key}" (${grp.kind}), and nothing was found that calls it.`,
          ),
          subsystem: subsystemOfPath(ep.path, depth),
          path: ep.path,
          locs,
          blastRadius: { fanIn: 0, callerFiles: 0, complete: false, openSites: 0 },
          metrics: {
            contractKind: grp.kind,
            key: grp.key,
            side: 'provide-only',
            sites: grp.provides.length,
          },
        });
      }
    }

    // Ambiguous candidate-only cross-service links.
    for (const [lk, cand] of candidateWorkspaceLinks) {
      if (matchedWorkspaceKeys.has(lk)) continue;
      contractItems.push({
        id: nextId('CTR'),
        category: 'unmatched-contract',
        severity: 'medium',
        title: `Not sure what answers (${cand.kind}): ${cand.key}`,
        detail: cleanText(
          `"${cand.key}" may lead to ${counted(cand.targets, 'place')} (${cand.rule}). Which one answers is not proved.`,
        ),
        subsystem: subsystemOfPath(cand.loc.path, depth),
        path: cand.loc.path,
        locs: [cand.loc],
        blastRadius: {
          fanIn: cand.targets,
          callerFiles: 1,
          complete: false,
          openSites: cand.targets,
        },
        metrics: {
          contractKind: cand.kind,
          key: cand.key,
          side: 'ambiguous-candidate',
          targets: cand.targets,
          rule: cand.rule,
        },
      });
    }

    contractItems.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) || a.title.localeCompare(b.title),
    );
    report(contractItems);
  }

  // 3. Compiler-unsound hotspots (`PreciseIndex` declarations with `open > 0`).
  if (enabledCategories.has('soundness-hotspot') && precise) {
    const hotspotItems: DiagnosticItem[] = [];
    for (const f of analyzedFiles) {
      if (isTestPath(f.path)) continue;
      const decls = precise.declsInFile(f.path);
      if (decls.length === 0) continue;
      const maxLines = lineCounts.get(f.path) ?? 1;
      for (const d of decls) {
        if (d.overload) continue;
        const { sites, tier } = precise.callers(d.id);
        if (tier.open <= 0 && tier.complete) continue;
        if (tier.open <= 0) continue;
        const reasons: TierReason[] = [...tier.reasons];
        hotspotItems.push({
          id: nextId('SND'),
          category: 'soundness-hotspot',
          severity:
            tier.open >= 5 ||
            reasons.includes('unresolved-import') ||
            reasons.includes('computed-key')
              ? 'high'
              : 'medium',
          title: `Uses not traced: ${d.kind} ${d.name}`,
          detail: cleanText(
            `${d.path}:${d.line}: ${counted(tier.found, 'use')} found. ${counted(tier.open, 'more place')} may use it, but could not be traced (reasons: ${reasons.join(', ')}; buildComplete=${precise.buildComplete}).`,
          ),
          subsystem: subsystemOfPath(d.path, depth),
          path: d.path,
          locs: [makeLoc(input.sourceId, snapshot.commit, d.path, d.line, d.endLine, maxLines)],
          blastRadius: {
            fanIn: tier.found,
            callerFiles: new Set(sites.map((s) => s.path)).size,
            complete: tier.complete,
            openSites: tier.open,
          },
          metrics: {
            openSites: tier.open,
            foundCallers: tier.found,
            reasons: reasons.join(','),
            buildComplete: precise.buildComplete,
          },
        });
      }
    }

    hotspotItems.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        b.blastRadius.openSites - a.blastRadius.openSites ||
        a.path.localeCompare(b.path),
    );
    report(hotspotItems);
  }

  // 4. Complexity / fan-in / churn hubs.
  if (enabledCategories.has('complexity-churn-hub')) {
    const hubItems: DiagnosticItem[] = [];
    for (const f of analyzedFiles) {
      if (isTestPath(f.path)) continue;
      const decls = declsByPath.get(f.path) ?? [];
      const churn = churnMap.get(f.path) ?? 0;
      let totalFanIn = 0;
      let topDecl: Decl | null = null;
      let topDeclFanIn = 0;
      let topComplete = false;
      let topOpen = 0;
      const callerFileSet = new Set<string>();

      for (const d of decls) {
        if (!d.exported && decls.length > 40) continue;
        let df = 0;
        let dComplete = false;
        let dOpen = 0;
        if (precise) {
          const pm = precise
            .declsInFile(f.path)
            .find((pd) => pd.name === d.name && Math.abs(pd.line - d.line) <= 2);
          if (pm) {
            const { sites, tier } = precise.callers(pm.id);
            df = tier.found;
            dComplete = tier.complete;
            dOpen = tier.open;
            for (const s of sites) if (s.path !== f.path) callerFileSet.add(s.path);
          }
        }
        if (df === 0) {
          const symCallers = symbols.callers(d.id);
          const allSites = [...symCallers.resolved, ...symCallers.possible];
          df = allSites.length;
          for (const s of allSites) {
            const cp = s.path;
            if (cp && cp !== f.path) callerFileSet.add(cp);
          }
        }
        totalFanIn += df;
        if (df > topDeclFanIn) {
          topDeclFanIn = df;
          topDecl = d;
          topComplete = dComplete;
          topOpen = dOpen;
        }
      }

      const complexityScore = Math.round(
        f.lines / 60 + totalFanIn * 1.5 + churn * 3 + decls.length / 8,
      );
      // Threshold: flag genuine structural hubs (either high fan-in, high churn, or large complex file).
      if (complexityScore < 10 && f.lines < 450 && totalFanIn < 6 && churn < 5) continue;

      const maxLines = lineCounts.get(f.path) ?? 1;
      const locs: Loc[] = [
        makeLoc(input.sourceId, snapshot.commit, f.path, 1, Math.min(maxLines, 25), maxLines),
      ];
      if (topDecl) {
        locs.push(
          makeLoc(input.sourceId, snapshot.commit, f.path, topDecl.line, topDecl.endLine, maxLines),
        );
      }
      hubItems.push({
        id: nextId('HUB'),
        category: 'complexity-churn-hub',
        severity:
          complexityScore >= 40 ||
          (f.lines >= 700 && totalFanIn >= 10) ||
          (churn >= 10 && totalFanIn >= 6)
            ? 'high'
            : 'medium',
        title: `Large and much used: ${f.path}`,
        detail: cleanText(
          `${f.path} has ${counted(f.lines, 'line')} and ${counted(decls.length, 'declaration')}. It is used in ${counted(totalFanIn, 'place')} in ${counted(callerFileSet.size, 'file')}${churn > 0 ? `, and ${counted(churn, 'recent commit')} changed it` : ''}.`,
        ),
        subsystem: subsystemOfPath(f.path, depth),
        path: f.path,
        locs,
        blastRadius: {
          fanIn: totalFanIn,
          callerFiles: callerFileSet.size,
          complete: topComplete,
          openSites: topOpen,
        },
        metrics: {
          score: complexityScore,
          lines: f.lines,
          declarations: decls.length,
          fanIn: totalFanIn,
          callerFiles: callerFileSet.size,
          churnCommits: churn,
          ...(topDecl ? { topSymbol: topDecl.qualified } : {}),
        },
      });
    }

    hubItems.sort(
      (a, b) =>
        severityRank(a.severity) - severityRank(b.severity) ||
        Number(b.metrics.score ?? 0) - Number(a.metrics.score ?? 0) ||
        a.path.localeCompare(b.path),
    );
    // Enrich top complexity/churn hubs with bounded multi-hop transitive impact paths.
    for (const hub of hubItems.slice(0, Math.min(6, maxPerCat))) {
      const topSym =
        typeof hub.metrics.topSymbol === 'string'
          ? hub.metrics.topSymbol.split('.').pop()
          : undefined;
      const impact = analyzeTransitiveImpact({
        sourceId: input.sourceId,
        snapshot,
        symbols,
        precise,
        sourceLinks,
        workspaceLinks,
        polyglot,
        ...(topSym ? { symbol: topSym } : {}),
        path: hub.path,
        direction: 'reverse',
        onlyCalls: true,
        maxHops: 4,
        maxPaths: 4,
        archDepth: depth,
        prefixes: input.prefixes,
      });
      hub.blastRadius.transitiveCallers = impact.affectedFiles.length;
      hub.blastRadius.affectedEntrypoints = impact.affectedEntrypointCount;
      const shortest = impact.affectedEntrypoints[0]?.shortestPath;
      if (shortest && shortest.length > 0) hub.blastRadius.shortestEntrypointPath = shortest;
    }
    report(hubItems);
  }

  // 5. Untested boundary handlers (protocol providers or high-fan-in exports with zero test references).
  if (enabledCategories.has('boundary-test-gap')) {
    const gapItems: DiagnosticItem[] = [];
    const testPaths = snapshot.manifest.files.filter((f) => isTestPath(f.path)).map((f) => f.path);
    const providersByPath = new Map<string, Endpoint[]>();
    for (const ep of sourceLinks.endpoints) {
      if (!allowedPath(ep.path, input.prefixes) || isTestPath(ep.path)) continue;
      if (ep.role !== 'provide') continue;
      if (ep.kind !== 'http' && ep.kind !== 'bridge' && ep.kind !== 'interface') continue;
      const list = providersByPath.get(ep.path);
      if (list) list.push(ep);
      else providersByPath.set(ep.path, [ep]);
    }

    for (const [path, eps] of [...providersByPath.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      const decls = (declsByPath.get(path) ?? []).filter((d) => d.exported);
      let hasTestCaller = false;
      let totalFanIn = 0;
      const callerFiles = new Set<string>();
      for (const d of decls) {
        const callers = symbols.callers(d.id);
        for (const s of [...callers.resolved, ...callers.possible]) {
          const cp = s.path;
          if (cp && cp !== path) callerFiles.add(cp);
          if (isTestPath(cp)) hasTestCaller = true;
          totalFanIn++;
        }
      }
      const stem =
        path
          .split('/')
          .pop()
          ?.replace(/\.[^.]+$/, '') ?? '';
      const hasStemTest =
        stem.length >= 3 && testPaths.some((tp) => tp.toLowerCase().includes(stem.toLowerCase()));
      if (hasTestCaller || hasStemTest) continue;

      const maxLines = lineCounts.get(path) ?? 1;
      const locs = eps
        .slice(0, 4)
        .map((ep) => makeLoc(input.sourceId, snapshot.commit, ep.path, ep.line, ep.line, maxLines));
      gapItems.push({
        id: nextId('TST'),
        category: 'boundary-test-gap',
        severity: eps.length >= 3 ? 'high' : 'medium',
        title: `No test found: ${path}`,
        detail: cleanText(
          `${path} answers ${counted(eps.length, 'call')} from outside (${eps
            .slice(0, 3)
            .map((e) => e.key)
            .join(', ')}), and no test was found for it.`,
        ),
        subsystem: subsystemOfPath(path, depth),
        path,
        locs,
        blastRadius: {
          fanIn: totalFanIn,
          callerFiles: callerFiles.size,
          complete: false,
          openSites: 0,
        },
        metrics: {
          endpointCount: eps.length,
          exportedSymbols: decls.length,
        },
      });
    }

    gapItems.sort(
      (a, b) =>
        Number(b.metrics.endpointCount ?? 0) - Number(a.metrics.endpointCount ?? 0) ||
        a.path.localeCompare(b.path),
    );
    report(gapItems);
  }

  // 6. Soundness-honest unreferenced-export / dead-code analysis.
  let unreferencedExports: UnreferencedExportsReport | undefined;
  if (enabledCategories.has('unreferenced-export')) {
    unreferencedExports = analyzeUnreferencedExports({
      sourceId: input.sourceId,
      snapshot,
      symbols,
      precise,
      sourceLinks,
      workspaceLinks,
      prefixes: input.prefixes,
      archDepth: depth,
      maxItems: maxPerCat,
    });
    // These two lists come cut, with the totals beside them.
    byCategory['unreferenced-export'] +=
      unreferencedExports.provedUnusedCount + unreferencedExports.unprovedCount;
    bySeverity.medium += unreferencedExports.provedUnusedCount;
    bySeverity.info += unreferencedExports.unprovedCount;
    for (const item of unreferencedExports.items) {
      const isProved = item.status === 'proved-unused';
      findings.push({
        id: nextId('UNU'),
        category: 'unreferenced-export',
        severity: isProved ? 'medium' : 'info',
        title: isProved
          ? `Proved unused export: ${item.kind} ${item.qualified}`
          : `Unproved unreferenced export (not flagged dead): ${item.kind} ${item.qualified}`,
        detail: cleanText(
          isProved
            ? `${item.path}:${item.loc.startLine} has no use in this repository: the compiler index is complete, and no framework file, published package or package.json command that Salidium knows gives it out.`
            : `${item.path}:${item.loc.startLine} has zero resolved callers but stays unproved (reasons: ${item.reasons.join(', ')}; open=${item.openSites}; buildComplete=${item.buildComplete}).`,
        ),
        subsystem: item.subsystem,
        path: item.path,
        locs: [item.loc],
        blastRadius: {
          fanIn: 0,
          callerFiles: 0,
          complete: isProved,
          openSites: item.openSites,
        },
        metrics: {
          status: item.status,
          provedUnused: isProved,
          buildComplete: item.buildComplete,
          reasons: item.reasons.join(','),
        },
      });
    }
  }

  // 7. Deterministic boundary dataflow (source-to-sink taint) analysis.
  let dataflowReport: BoundaryDataflowReport | undefined;
  if (enabledCategories.has('boundary-dataflow')) {
    dataflowReport = analyzeBoundaryDataflow({
      sourceId: input.sourceId,
      snapshot,
      symbols,
      precise,
      prefixes: input.prefixes,
      archDepth: depth,
      maxFindings: maxPerCat,
    });
    byCategory['boundary-dataflow'] += dataflowReport.summary.totalFindings;
    bySeverity.high += dataflowReport.summary.bySeverity.high;
    bySeverity.medium += dataflowReport.summary.bySeverity.medium;
    for (const df of dataflowReport.findings) {
      findings.push({
        id: df.id,
        category: 'boundary-dataflow',
        severity: df.severity,
        title: df.title,
        detail: df.detail,
        subsystem: df.subsystem,
        path: df.path,
        locs: [df.sourceLoc, df.sinkLoc],
        blastRadius: {
          fanIn: 0,
          callerFiles: 0,
          complete: df.backend === 'compiler',
          openSites: 0,
        },
        metrics: {
          sourceKind: df.sourceKind,
          sinkKind: df.sinkKind,
          hopCount: df.hopCount,
          backend: df.backend,
          confidence: df.confidence,
        },
      });
    }
  }

  // Final deterministic ordering.
  findings.sort(
    (a, b) =>
      severityRank(a.severity) - severityRank(b.severity) ||
      a.category.localeCompare(b.category) ||
      a.id.localeCompare(b.id),
  );

  const totalFindings = Object.values(bySeverity).reduce((sum, n) => sum + n, 0);
  return {
    sourceId: input.sourceId,
    commit: snapshot.commit,
    generatedAt: Date.now(),
    elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    summary: {
      totalFindings,
      notShown: totalFindings - findings.length,
      byCategory,
      bySeverity,
      subsystemsAnalyzed: arch.modules.length,
      filesAnalyzed: analyzedFiles.length,
      compilerBacked: precise !== null,
      compilerBuildComplete: precise ? precise.buildComplete : null,
      churnIncluded,
      provedUnusedCount: unreferencedExports?.provedUnusedCount ?? 0,
      unprovedUnusedCount: unreferencedExports?.unprovedCount ?? 0,
      dataflowFindingsCount: dataflowReport?.summary.totalFindings ?? 0,
    },
    findings,
    ...(unreferencedExports ? { unreferencedExports } : {}),
    ...(dataflowReport ? { dataflowReport } : {}),
  };
}

/**
 * Packs deduplicated surgical code slices for selected (or top-severity) diagnostic findings.
 */
export function packDiagnosticContext(
  report: RepoDiagnosticsReport,
  input: {
    snapshot: OpenSnapshot;
    symbols: SymbolIndex;
    precise?: PreciseIndex | null;
    workingTree?: WorkingTreeOverlay | null;
    findingIds?: readonly string[];
    budgetTokens?: number;
  },
): ContextPackResult {
  const idSet = input.findingIds && input.findingIds.length > 0 ? new Set(input.findingIds) : null;
  const chosen = idSet
    ? report.findings.filter((f) => idSet.has(f.id))
    : report.findings.slice(0, 10);

  const locs: Loc[] = [];
  for (const item of chosen) {
    for (const loc of item.locs) {
      locs.push(loc);
      if (locs.length >= 24) break;
    }
    if (locs.length >= 24) break;
  }

  return packContext({
    sourceId: report.sourceId,
    snapshot: input.snapshot,
    symbols: input.symbols,
    precise: input.precise,
    workingTree: input.workingTree,
    locs,
    budgetTokens: input.budgetTokens ?? 4_000,
  });
}
