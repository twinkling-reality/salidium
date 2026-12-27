/**
 * First-class deterministic, zero-LLM developer CLI commands over `@salidium/engine`:
 * - `salidium review [path]`
 * - `salidium diagnostics [path]`
 * - `salidium graph <overview|expand|trace|impact> [path]`
 * - `salidium explore [path]`
 * - `salidium pack [path]`
 * - `salidium catalog <add|roots|remove|rescan|repos|search|recall>`
 * - `salidium compare <referenceCatalogId> [activePath]`
 * - `salidium tour [path]`
 */
import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  ArchitectureDriftStore,
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  buildComparisonView,
  buildGuidedTour,
  buildSnapshot,
  CURATED_OSS_REFERENCES,
  canMountFromTrustZone,
  computeStructuralMetrics,
  type DiagnosticCategory,
  exportConstraints,
  extractBaselineInvariants,
  fetchRemoteSnapshot,
  folderId,
  formatChangeReviewMarkdown,
  formatChangeReviewSarif,
  formatInvariantsSarif,
  graphExpand,
  graphImpact,
  graphOverview,
  graphTrace,
  importScipFileToRepo,
  inspectScipFile,
  loadCheckpointTools,
  loadPreciseRuntime,
  loadRepoInvariants,
  openSnapshot,
  PortfolioCatalog,
  packChangeReviewContext,
  packContext,
  packDiagnosticContext,
  parseComprehensionLens,
  parseTrustZone,
  REPO_INVARIANTS_PATH,
  resolveGitRefToCommit,
  selectAffectedTests,
  type TrustZone,
  verifyInvariants,
} from '@salidium/engine';
import { type Loc, safeRelPath } from '@salidium/views';
import {
  buildTrustPolicy,
  collectScrubRoots,
  engineDataDirs,
  loadCustomInvariantsFile,
  loadRepoContext,
  loadSessionActivityForRepo,
  parseAttachedRepoArg,
  parseLocSpec,
  resolveVerifiedRepoRoot,
  scrubPayload,
} from './engineRuntime.ts';
import { ALLOWED_SCIP_LANGS, buildScipIndexForRepo, type ScipBuildLangArg } from './scipBuild.ts';
import { ensureDaemon, openBrowser, salidiumHome, uiUrl, VERSION } from './shared.ts';

export interface EngineCliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export interface EngineCliOptions {
  readonly home?: string;
  readonly cwd?: string;
  readonly json?: boolean;
  readonly noOpen?: boolean;
  readonly io?: EngineCliIo;
}

const DEFAULT_IO: EngineCliIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

const VALID_DIAG_CATEGORIES = new Set<DiagnosticCategory>([
  'extension-point',
  'unmatched-contract',
  'soundness-hotspot',
  'complexity-churn-hub',
  'boundary-test-gap',
  'unreferenced-export',
  'boundary-dataflow',
]);

function parseRequiredValueFlag(
  argv: readonly string[],
  name: string,
): { present: false } | { present: true; value: string } | { present: true; error: string } {
  const prefix = `${name}=`;
  let found: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith(prefix)) {
      const value = token.slice(prefix.length);
      if (!value) return { present: true, error: `Missing value for ${name}.` };
      found = value;
    } else if (token === name) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        return { present: true, error: `Missing value for ${name}.` };
      }
      found = next;
    }
  }
  return found === undefined ? { present: false } : { present: true, value: found };
}

function getFlagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith(prefix)) return token.slice(prefix.length);
    if (token === name && i + 1 < argv.length) return argv[i + 1];
  }
  return undefined;
}

function getAllFlagValues(argv: readonly string[], name: string): string[] {
  const prefix = `${name}=`;
  const values: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith(prefix)) {
      values.push(token.slice(prefix.length));
    } else if (token === name && i + 1 < argv.length) {
      values.push(argv[i + 1] ?? '');
      i++;
    }
  }
  return values.filter((v) => v.length > 0);
}

function parseIntFlag(
  argv: readonly string[],
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = getFlagValue(argv, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Flag ${name} must be an integer between ${min} and ${max}.`);
  }
  return n;
}

function positionalArgs(argv: readonly string[]): string[] {
  const valueFlags = new Set([
    '--prefix',
    '--budget-tokens',
    '--invariants',
    '--trust-zone',
    '--workspace-id',
    '--category',
    '--max-per-category',
    '--depth',
    '--audience',
    '--ref-tech',
    '--ref-repo',
    '--node',
    '--symbol',
    '--file',
    '--line',
    '--contract',
    '--direction',
    '--max-hops',
    '--query',
    '--loc',
    '--already-shown',
    '--label',
    '--limit',
    '--topic',
    '--repo',
    '--url',
    '--curated',
    '--ref',
    '--mode',
    '--max-steps',
    '--base',
    '--head',
    '--format',
    '--fail-on-risk',
    '--output',
    '--commit',
    '--expected-commit',
    '--lang',
    '--timeout-ms',
    '--patch',
  ]);
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith('--')) {
      if (!token.includes('=') && valueFlags.has(token)) {
        i++;
      }
      continue;
    }
    if (token === '-y' || token === '-h' || token === '-v') continue;
    out.push(token);
  }
  return out;
}

function formatLoc(loc: Loc): string {
  return loc.startLine === loc.endLine
    ? `${loc.path}:${loc.startLine}`
    : `${loc.path}:${loc.startLine}-${loc.endLine}`;
}

function parsePrefixes(argv: readonly string[]): string[] | undefined {
  const raw = getAllFlagValues(argv, '--prefix');
  if (raw.length === 0) return undefined;
  const clean: string[] = [];
  for (const p of raw) {
    const norm = p.replace(/^\.\//, '').replace(/\/+$/, '');
    const safe = safeRelPath(norm);
    if (!safe) throw new Error(`Invalid --prefix path: ${p}`);
    clean.push(safe);
  }
  return clean;
}

function writeJson(io: EngineCliIo, value: unknown): void {
  io.out(`${JSON.stringify(value, null, 2)}\n`);
}

function parseMultiRepoOptions(argv: readonly string[], cwd: string) {
  const rawRepos = getAllFlagValues(argv, '--repo');
  const attachRepos = rawRepos.map((r) => parseAttachedRepoArg(r, cwd));
  const tzRaw = getFlagValue(argv, '--trust-zone');
  let trustZone: TrustZone | undefined;
  if (tzRaw !== undefined) {
    const parsed = parseTrustZone(tzRaw);
    if (!parsed) {
      throw new Error(
        'Invalid --trust-zone: expected "personal", "oss-reference", or "client:<slug>".',
      );
    }
    trustZone = parsed;
  }
  return {
    ...(attachRepos.length > 0 ? { attachRepos } : {}),
    ...(trustZone ? { trustZone } : {}),
    allowPersonal: argv.includes('--allow-personal'),
    ndaLock: argv.includes('--nda-lock'),
    audit: argv.includes('--audit'),
  };
}

// ---------------------------------------------------------------------------
// 1. salidium review [path]
// ---------------------------------------------------------------------------
export async function runReviewCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const rawFormat = getFlagValue(argv, '--format')?.toLowerCase();
  const format: 'text' | 'json' | 'markdown' | 'sarif' =
    rawFormat === 'text' ||
    rawFormat === 'json' ||
    rawFormat === 'markdown' ||
    rawFormat === 'sarif'
      ? rawFormat
      : options.json || argv.includes('--json')
        ? 'json'
        : 'text';
  if (rawFormat !== undefined && rawFormat !== format) {
    throw new Error(`Invalid --format: ${rawFormat}. Expected text, json, markdown, or sarif.`);
  }

  const failOnInvariant = argv.includes('--fail-on-invariant');
  const riskFlag = parseRequiredValueFlag(argv, '--fail-on-risk');
  if (riskFlag.present && 'error' in riskFlag) {
    if (format === 'json') writeJson(io, { ok: false, error: riskFlag.error });
    else io.err(`${riskFlag.error}\n`);
    return 2;
  }
  const failOnRiskRaw = riskFlag.present ? riskFlag.value.toLowerCase() : undefined;
  if (failOnRiskRaw !== undefined && failOnRiskRaw !== 'medium' && failOnRiskRaw !== 'high') {
    const msg = 'Flag --fail-on-risk must be medium or high.';
    if (format === 'json') writeJson(io, { ok: false, error: msg });
    else io.err(`${msg}\n`);
    return 2;
  }
  const precise = argv.includes('--precise');
  const baseRef = getFlagValue(argv, '--base');
  const headRef = getFlagValue(argv, '--head');

  const pos = positionalArgs(argv);
  const targetPath = resolve(cwd, pos[1] ?? '.');
  const prefixes = parsePrefixes(argv);
  const budgetTokens = parseIntFlag(argv, '--budget-tokens', 2_400, 200, 24_000);
  const wantConstraints = argv.includes('--export-constraints');
  const wantPack = argv.includes('--pack');
  const recordDrift = argv.includes('--record-drift');
  const invariantsFile = getFlagValue(argv, '--invariants');
  const customRules = invariantsFile ? loadCustomInvariantsFile(invariantsFile) : undefined;
  const multiRepo = parseMultiRepoOptions(argv, cwd);

  const ctx = await loadRepoContext(targetPath, home, {
    includeWorkingTree: !baseRef && !headRef,
    prefixes,
    precise,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
    ...multiRepo,
  });

  try {
    const sessions = loadSessionActivityForRepo(home, ctx.repoRoot);
    const report = analyzeChangeReview({
      sourceId: ctx.sourceId,
      baseSnapshot: ctx.baseSnapshot,
      workingTree: ctx.overlay,
      afterSnapshot: ctx.activeSnapshot,
      ...(ctx.baseSymbols ? { baseSymbols: ctx.baseSymbols } : {}),
      afterSymbols: ctx.symbols,
      ...(ctx.basePrecise ? { basePrecise: ctx.basePrecise } : {}),
      ...(ctx.afterPrecise ? { afterPrecise: ctx.afterPrecise } : {}),
      baseLinks: ctx.baseLinks,
      afterLinks: ctx.sourceLinks,
      ...(ctx.workspaceLinksBefore ? { workspaceLinksBefore: ctx.workspaceLinksBefore } : {}),
      ...(ctx.workspaceLinks ? { workspaceLinksAfter: ctx.workspaceLinks } : {}),
      sessions,
      ...(prefixes ? { prefixes } : {}),
      ...(customRules ? { invariants: customRules } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(headRef ? { headRef } : {}),
    });

    const constraints = wantConstraints
      ? exportConstraints(report, { scrubRoots: ctx.scrubRoots })
      : undefined;
    const packed = wantPack
      ? packChangeReviewContext(report, {
          snapshot: ctx.activeSnapshot,
          symbols: ctx.symbols,
          workingTree: ctx.overlay,
          budgetTokens,
        })
      : undefined;

    let driftReport: unknown;
    if (recordDrift) {
      const dirs = engineDataDirs(home);
      const trustZone: TrustZone =
        parseTrustZone(getFlagValue(argv, '--trust-zone') ?? 'personal') ?? 'personal';
      const workspaceId = getFlagValue(argv, '--workspace-id') ?? ctx.sourceId;
      const store = ArchitectureDriftStore.open(dirs.driftDir);
      try {
        const metrics = computeStructuralMetrics({
          snapshot: ctx.activeSnapshot,
          sourceLinks: ctx.sourceLinks,
          precise: ctx.afterPrecise,
          invariants: report.invariantReport,
        });
        store.recordSnapshot({ trustZone, workspaceId, sourceId: ctx.sourceId }, metrics);
        driftReport = store.analyzeDrift({ trustZone, workspaceId, sourceId: ctx.sourceId });
      } finally {
        store.close();
      }
    }

    const riskFailed =
      failOnRiskRaw === 'high'
        ? report.summary.riskLevel === 'high'
        : failOnRiskRaw === 'medium'
          ? report.summary.riskLevel === 'medium' || report.summary.riskLevel === 'high'
          : false;
    const invFailed =
      failOnInvariant &&
      ((report.invariantReport?.failed ?? 0) > 0 || report.summary.invariantViolationsCount > 0);
    const exitCode = riskFailed || invFailed ? 1 : 0;

    if (format === 'json') {
      writeJson(
        io,
        scrubPayload(
          {
            repo: ctx.displayLabel,
            ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
            ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
            review: report,
            ...(constraints ? { constraints } : {}),
            ...(packed ? { pack: packed } : {}),
            ...(driftReport ? { drift: driftReport } : {}),
          },
          ctx.scrubRoots,
        ),
      );
      return exitCode;
    }

    if (format === 'markdown') {
      io.out(
        formatChangeReviewMarkdown(report, {
          repoLabel: ctx.displayLabel,
          scrubRoots: ctx.scrubRoots,
          toolVersion: VERSION,
        }),
      );
      return exitCode;
    }

    if (format === 'sarif') {
      writeJson(
        io,
        formatChangeReviewSarif(report, {
          repoLabel: ctx.displayLabel,
          scrubRoots: ctx.scrubRoots,
          toolVersion: VERSION,
        }),
      );
      return exitCode;
    }

    const s = report.summary;
    const rangeDesc =
      report.diffKind === 'commit-range'
        ? `${report.baseRef ?? report.baseCommit.slice(0, 8)}..${report.headRef ?? report.afterCommit.slice(0, 8)}`
        : `${report.baseCommit.slice(0, 8)}${report.dirty ? ' + working tree' : ''}`;
    io.out(`Change Review: ${ctx.displayLabel} (${rangeDesc})\n`);
    io.out(
      `Risk: ${s.riskLevel.toUpperCase()} (blast score ${s.blastRadiusScore}) | Files: ${s.changedFiles} | Contracts: ${s.contractDiffsCount} | Soundness regressions: ${s.soundnessRegressionsCount} | Invariant violations: ${s.invariantViolationsCount}\n`,
    );
    if (ctx.preciseTelemetry) {
      io.out(
        `Compiler Soundness: backend=compiler buildComplete=${String(ctx.preciseTelemetry.buildComplete)} openSites=${String(ctx.preciseTelemetry.openSites)} checkpointHit=${ctx.preciseTelemetry.checkpointHit}\n`,
      );
    }
    if (ctx.attachedRepos.length > 0) {
      io.out(
        `Workspace Links: ${ctx.attachedRepos.length + 1} repos attached (${ctx.attachedRepos.map((r) => r.displayLabel).join(', ')})\n`,
      );
    }
    io.out(
      `Blast Radius: ${report.blastRadius.impactedFiles.length} impacted files, ${report.blastRadius.impactedSubsystems.length} subsystems, ${report.blastRadius.affectedEntrypoints.length} entrypoints, maxDepth=${report.blastRadius.maxImpactDepth}\n`,
    );

    if (report.invariantReport && report.invariantReport.violations.length > 0) {
      io.out('\nInvariant Violations:\n');
      for (const v of report.invariantReport.violations.slice(0, 12)) {
        const locStr = v.evidence[0] ? ` (${formatLoc(v.evidence[0])})` : '';
        io.out(`  [${v.severity.toUpperCase()}] ${v.ruleId}: ${v.message}${locStr}\n`);
      }
    }

    if (report.soundnessDeltas.length > 0) {
      io.out('\nCompiler Soundness Deltas:\n');
      for (const sd of report.soundnessDeltas.slice(0, 12)) {
        io.out(
          `  [${sd.kind}] ${sd.name} (${formatLoc(sd.loc)}): complete ${String(sd.beforeComplete)} -> ${String(sd.afterComplete)}, open ${sd.beforeOpen} -> ${sd.afterOpen}\n`,
        );
      }
    }

    if (report.contractDiffs.length > 0) {
      io.out('\nContract Boundary Diffs:\n');
      for (const cd of report.contractDiffs.slice(0, 12)) {
        const loc = cd.afterLoc ?? cd.beforeLoc;
        const crossNote =
          cd.impactedCrossRepoTargets.length > 0
            ? ` [cross-repo targets: ${cd.impactedCrossRepoTargets.length}]`
            : '';
        io.out(
          `  [${cd.change}] ${cd.kind} ${cd.key}${loc ? ` (${formatLoc(loc)})` : ''}${crossNote}\n`,
        );
      }
    }

    if (report.blastRadius.affectedEntrypoints.length > 0) {
      io.out('\nAffected Entrypoints & Shortest Impact Paths:\n');
      for (const ep of report.blastRadius.affectedEntrypoints.slice(0, 8)) {
        const pathStr = ep.shortestPath.map((h) => h.symbolName).join(' -> ');
        io.out(`  ${ep.label} (${formatLoc(ep.loc)}) via ${pathStr}\n`);
      }
    }

    if (report.boundaryTestGaps.length > 0) {
      io.out('\nBoundary Test Gaps:\n');
      for (const gap of report.boundaryTestGaps.slice(0, 8)) {
        io.out(`  ${gap.path}: ${gap.reason} (${formatLoc(gap.loc)})\n`);
      }
    }

    if (constraints) {
      io.out(`\nExported Constraints (${constraints.constraints.length}):\n`);
      for (const c of constraints.constraints) {
        io.out(`  [${c.severity.toUpperCase()}][${c.category}] ${c.rule}\n`);
      }
    }

    if (packed) {
      io.out(
        `\nPacked Review Context (${packed.tokens}/${packed.budgetTokens} tokens, ${packed.ranges.length} slices):\n`,
      );
      io.out(`${packed.text}\n`);
    }

    return exitCode;
  } finally {
    ctx.dispose();
  }
}

// ---------------------------------------------------------------------------
// 2. salidium diagnostics [path]
// ---------------------------------------------------------------------------
export async function runDiagnosticsCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  const pos = positionalArgs(argv);
  const targetPath = resolve(cwd, pos[1] ?? '.');
  const prefixes = parsePrefixes(argv);
  const rawCats = getAllFlagValues(argv, '--category');
  const categories: DiagnosticCategory[] | undefined =
    rawCats.length > 0
      ? rawCats.map((c) => {
          if (!VALID_DIAG_CATEGORIES.has(c as DiagnosticCategory)) {
            throw new Error(`Unknown diagnostic category: ${c}`);
          }
          return c as DiagnosticCategory;
        })
      : undefined;
  const maxPerCategory = parseIntFlag(argv, '--max-per-category', 12, 1, 50);
  const budgetTokens = parseIntFlag(argv, '--budget-tokens', 2_000, 200, 24_000);
  const wantPack = argv.includes('--pack');
  const wantDrift = argv.includes('--drift') || argv.includes('--record-drift');
  const precise = argv.includes('--precise');
  const multiRepo = parseMultiRepoOptions(argv, cwd);

  const ctx = await loadRepoContext(targetPath, home, {
    includeWorkingTree: true,
    prefixes,
    precise,
    ...multiRepo,
  });

  try {
    const report = analyzeRepoDiagnostics({
      sourceId: ctx.sourceId,
      snapshot: ctx.activeSnapshot,
      symbols: ctx.symbols,
      ...(ctx.afterPrecise ? { precise: ctx.afterPrecise } : {}),
      sourceLinks: ctx.sourceLinks,
      ...(ctx.workspaceLinks ? { workspaceLinks: ctx.workspaceLinks } : {}),
      repoRoot: ctx.repoRoot,
      ...(prefixes ? { prefixes } : {}),
      ...(categories ? { categories } : {}),
      maxPerCategory,
    });

    let driftReport: unknown;
    if (wantDrift) {
      const dirs = engineDataDirs(home);
      const trustZone: TrustZone =
        parseTrustZone(getFlagValue(argv, '--trust-zone') ?? 'personal') ?? 'personal';
      const workspaceId = getFlagValue(argv, '--workspace-id') ?? ctx.sourceId;
      const store = ArchitectureDriftStore.open(dirs.driftDir);
      try {
        if (argv.includes('--record-drift')) {
          const metrics = computeStructuralMetrics({
            snapshot: ctx.activeSnapshot,
            sourceLinks: ctx.sourceLinks,
            precise: ctx.afterPrecise,
            diagnostics: report,
          });
          store.recordSnapshot({ trustZone, workspaceId, sourceId: ctx.sourceId }, metrics);
        }
        driftReport = store.analyzeDrift({ trustZone, workspaceId, sourceId: ctx.sourceId });
      } finally {
        store.close();
      }
    }

    const packed = wantPack
      ? packDiagnosticContext(report, {
          snapshot: ctx.activeSnapshot,
          symbols: ctx.symbols,
          workingTree: ctx.overlay,
          budgetTokens,
        })
      : undefined;

    if (json) {
      writeJson(
        io,
        scrubPayload(
          {
            repo: ctx.displayLabel,
            ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
            ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
            diagnostics: report,
            ...(driftReport ? { drift: driftReport } : {}),
            ...(packed ? { pack: packed } : {}),
          },
          ctx.scrubRoots,
        ),
      );
      return 0;
    }

    io.out(
      `Repo Diagnostics: ${ctx.displayLabel} (${report.commit.slice(0, 8)}) | Findings: ${report.findings.length} (${report.elapsedMs.toFixed(1)} ms)\n`,
    );
    if (report.unreferencedExports) {
      const ue = report.unreferencedExports;
      io.out(
        `Unreferenced Exports (soundness-honest): ${ue.provedUnusedCount} proved-unused, ${ue.unprovedCount} unproved (compilerBacked=${ue.compilerBacked}, buildComplete=${ue.compilerBuildComplete})\n`,
      );
    }
    for (const item of report.findings.slice(0, 24)) {
      const loc = item.locs[0];
      io.out(
        `  [${item.severity.toUpperCase()}][${item.category}] ${item.title}${loc ? ` (${formatLoc(loc)})` : ''}\n    ${item.detail}\n`,
      );
    }
    if (packed) {
      io.out(`\nPacked Diagnostic Context (${packed.tokens}/${packed.budgetTokens} tokens):\n`);
      io.out(`${packed.text}\n`);
    }
    return 0;
  } finally {
    ctx.dispose();
  }
}

// ---------------------------------------------------------------------------
// 3. salidium graph <overview|expand|trace|impact> [path] & salidium explore
// ---------------------------------------------------------------------------
function buildLensFromArgv(argv: readonly string[], depth: 0 | 1 | 2 | 3) {
  if (argv.includes('--plain')) {
    return parseComprehensionLens({
      depth,
      audience: 'plain',
      reference: { kind: 'plain-framing' },
    });
  }
  const audience = getFlagValue(argv, '--audience');
  const referenceTech = getFlagValue(argv, '--ref-tech');
  const referenceRepo = getFlagValue(argv, '--ref-repo');
  if (!audience && !referenceTech && !referenceRepo) return null;
  const reference = referenceTech
    ? { kind: 'known-tech' as const, tech: referenceTech }
    : referenceRepo
      ? { kind: 'known-repo' as const, catalogId: referenceRepo }
      : undefined;
  return parseComprehensionLens({
    depth,
    audience: audience ?? 'engineer',
    ...(reference ? { reference } : {}),
  });
}

export async function runGraphCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  const pos = positionalArgs(argv);
  const sub = pos[1] ?? 'overview';
  const prefixes = parsePrefixes(argv);
  const precise = argv.includes('--precise');
  const multiRepo = parseMultiRepoOptions(argv, cwd);

  if (sub === 'overview') {
    const targetPath = resolve(cwd, pos[2] ?? '.');
    const depth = parseIntFlag(argv, '--depth', 1, 0, 1) as 0 | 1;
    const lens = buildLensFromArgv(argv, depth);
    const ctx = await loadRepoContext(targetPath, home, {
      includeWorkingTree: true,
      prefixes,
      precise,
      ...multiRepo,
    });
    try {
      const overview = graphOverview(ctx.graph, {
        depth,
        ...(lens ? { lens } : {}),
        profile: 'canvas',
      });

      if (json) {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              overview,
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `UnderstandingGraph Overview (Depth ${overview.depth}): ${ctx.displayLabel} (${overview.commit.slice(0, 8)})\n`,
      );
      io.out(
        `Concepts: ${overview.concepts.length} | Subsystems: ${overview.subsystems.length} | Edges: ${overview.edges.length}\n`,
      );
      if (overview.depth === 0) {
        for (const c of overview.concepts) {
          const proj = overview.projected?.find((p) => p.graphNodeId === c.id);
          const label =
            proj && proj.displayLabel !== proj.engineeringIdentity
              ? `${proj.displayLabel} [${proj.engineeringIdentity}]`
              : c.label;
          io.out(`  ${c.id}  ${label} (${c.graphNodeIds.length} subsystems)\n`);
        }
      } else {
        for (const s of overview.subsystems) {
          const proj = overview.projected?.find((p) => p.graphNodeId === s.id);
          const label =
            proj && proj.displayLabel !== proj.engineeringIdentity
              ? `${proj.displayLabel} [${proj.engineeringIdentity}]`
              : s.label;
          const loc = s.evidenceRefs[0] ? ` (${formatLoc(s.evidenceRefs[0])})` : '';
          io.out(
            `  ${s.id}  ${label} | role=${s.role} files=${s.fileCount} in=${s.metrics.fanIn} out=${s.metrics.fanOut}${loc}\n`,
          );
        }
      }
      return 0;
    } finally {
      ctx.dispose();
    }
  }

  if (sub === 'expand') {
    const nodeFlag = getFlagValue(argv, '--node');
    const nodeId = nodeFlag ?? pos[2];
    const targetPath = resolve(cwd, (nodeFlag ? pos[2] : pos[3]) ?? '.');
    if (!nodeId) {
      io.err('Usage: npx salidium graph expand <nodeId> [path] [--audience=...]\n');
      return 2;
    }
    const ctx = await loadRepoContext(targetPath, home, {
      includeWorkingTree: true,
      prefixes,
      precise,
      ...multiRepo,
    });
    try {
      const lens = buildLensFromArgv(argv, 1);
      const expanded = graphExpand(ctx.graph, nodeId, { ...(lens ? { lens } : {}) });
      if (!expanded) {
        io.err(`Unknown graph node id: ${nodeId}\n`);
        return 1;
      }
      if (json) {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              expanded,
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `Expanded ${expanded.kind} ${expanded.nodeId}: ${expanded.label} [${expanded.engineeringIdentity}] (${expanded.elapsedMs.toFixed(2)} ms)\n`,
      );
      io.out(
        `Soundness: ${expanded.soundness.backend} (buildComplete=${expanded.soundness.buildComplete}, openSites=${expanded.soundness.openSites})\n`,
      );
      for (const f of (expanded.childFiles ?? []).slice(0, 20)) {
        io.out(`  file ${f.path} (${f.lines} lines, ${f.declarations.length} decls)\n`);
      }
      for (const d of (expanded.declarations ?? []).slice(0, 20)) {
        io.out(`  decl ${d.kind} ${d.qualified} (${formatLoc(d.loc)})\n`);
      }
      return 0;
    } finally {
      ctx.dispose();
    }
  }

  if (sub === 'trace') {
    const targetPath = resolve(cwd, pos[2] ?? '.');
    const symbol = getFlagValue(argv, '--symbol');
    const file = getFlagValue(argv, '--file');
    const lineRaw = getFlagValue(argv, '--line');
    const contractKey = getFlagValue(argv, '--contract');
    const maxHops = parseIntFlag(argv, '--max-hops', 6, 1, 16);
    if (!symbol && !file && !contractKey) {
      io.err(
        'Usage: npx salidium graph trace [path] --symbol=NAME | --file=PATH [--line=N] | --contract=KEY\n',
      );
      return 2;
    }
    const ctx = await loadRepoContext(targetPath, home, {
      includeWorkingTree: true,
      prefixes,
      precise,
      ...multiRepo,
    });
    try {
      const trace = graphTrace(ctx.graph, {
        ...(symbol ? { symbol } : {}),
        ...(file ? { file } : {}),
        ...(lineRaw ? { line: Number(lineRaw) } : {}),
        ...(contractKey ? { contractKey } : {}),
        maxHops,
      });
      if (json) {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              trace,
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `Execution Trace (${trace.soundness.complete ? 'compiler-complete' : `${trace.soundness.backend}, open=${trace.soundness.openSites}`}, ${trace.hops.length} hops):\n`,
      );
      for (const h of trace.hops) {
        io.out(
          `  [${h.step}] ${h.kind} -> ${h.label} (${formatLoc(h.loc)}) [${h.backend}, complete=${h.complete}]\n`,
        );
      }
      return 0;
    } finally {
      ctx.dispose();
    }
  }

  if (sub === 'impact') {
    const targetPath = resolve(cwd, pos[2] ?? '.');
    const symbol = getFlagValue(argv, '--symbol');
    const file = getFlagValue(argv, '--file');
    const lineRaw = getFlagValue(argv, '--line');
    const contractKey = getFlagValue(argv, '--contract');
    const dirRaw = getFlagValue(argv, '--direction') ?? 'reverse';
    if (dirRaw !== 'reverse' && dirRaw !== 'forward' && dirRaw !== 'both') {
      throw new Error('Flag --direction must be reverse, forward, or both.');
    }
    const maxHops = parseIntFlag(argv, '--max-hops', 5, 1, 8);
    if (!symbol && !file && !contractKey) {
      io.err(
        'Usage: npx salidium graph impact [path] --symbol=NAME | --file=PATH | --contract=KEY\n',
      );
      return 2;
    }
    const ctx = await loadRepoContext(targetPath, home, {
      includeWorkingTree: true,
      prefixes,
      precise,
      ...multiRepo,
    });
    try {
      const impact = graphImpact(ctx.graph, {
        ...(symbol ? { symbol } : {}),
        ...(file ? { file } : {}),
        ...(lineRaw ? { line: Number(lineRaw) } : {}),
        ...(contractKey ? { contractKey } : {}),
        direction: dirRaw,
        maxHops,
      });
      if (json) {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              impact,
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `Transitive Impact (${impact.direction}, maxDepth=${impact.maxDepthReached}, soundness=${impact.soundness.complete ? 'compiler-complete' : `${impact.soundness.backend}, open=${impact.soundness.openSites}`}):\n`,
      );
      io.out(
        `Affected Files: ${impact.affectedFiles.length} | Subsystems: ${impact.affectedSubsystems.length} | Entrypoints: ${impact.affectedEntrypoints.length}\n`,
      );
      for (const p of impact.shortestPaths.slice(0, 12)) {
        io.out(
          `  [${p.direction}][complete=${p.pathComplete}] ${p.hops.map((h) => h.symbolName).join(' -> ')}\n`,
        );
      }
      return 0;
    } finally {
      ctx.dispose();
    }
  }

  io.err(`Unknown graph subcommand: ${sub}. Expected overview, expand, trace, or impact.\n`);
  return 2;
}

export async function runExploreCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const json = options.json ?? argv.includes('--json');
  const noOpen = options.noOpen ?? argv.includes('--no-open');
  const wantOpen = !json && !noOpen && (argv.includes('--open') || Boolean(process.stdout.isTTY));
  const pos = positionalArgs(argv);
  if (wantOpen && !options.io) {
    const running = await ensureDaemon();
    let repoId: string | undefined;
    try {
      const target = resolve(options.cwd ?? process.cwd(), pos[1] ?? '.');
      repoId = folderId(resolveVerifiedRepoRoot(target, []));
    } catch {
      // Without a repository here, the page chooses one of those it knows.
    }
    openBrowser(uiUrl(running, 'explore', repoId));
    // Without the token, so that it stays out of what a script or an agent keeps of this.
    const address = `http://127.0.0.1:${running.port}/#/explore${repoId ? `?repoId=${repoId}` : ''}`;
    process.stdout.write(`Opened Salidium Explorer at ${address}\n`);
    return 0;
  }
  const rewritten = [
    'graph',
    'overview',
    ...(pos[1] ? [pos[1]] : []),
    ...argv.filter((a) => a.startsWith('--')),
  ];
  return runGraphCommand(rewritten, options);
}

// ---------------------------------------------------------------------------
// 4. salidium pack [path]
// ---------------------------------------------------------------------------
export async function runPackCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  const pos = positionalArgs(argv);
  const targetPath = resolve(cwd, pos[1] ?? '.');
  const prefixes = parsePrefixes(argv);
  const query = getFlagValue(argv, '--query');
  const symbolNames = getAllFlagValues(argv, '--symbol');
  const rawLocs = getAllFlagValues(argv, '--loc');
  const rawAlreadyShown = getAllFlagValues(argv, '--already-shown');
  const budgetTokens = parseIntFlag(argv, '--budget-tokens', 4_000, 200, 24_000);

  const locs: Loc[] = [];
  for (const r of rawLocs) {
    const parsed = parseLocSpec(r);
    if (!parsed) throw new Error(`Invalid --loc specification: ${r}`);
    locs.push(parsed);
  }
  const alreadyShown: Loc[] = [];
  for (const r of rawAlreadyShown) {
    const parsed = parseLocSpec(r);
    if (!parsed) throw new Error(`Invalid --already-shown specification: ${r}`);
    alreadyShown.push(parsed);
  }

  const ctx = await loadRepoContext(targetPath, home, { includeWorkingTree: true, prefixes });
  const packed = packContext({
    snapshot: ctx.activeSnapshot,
    sourceId: ctx.sourceId,
    symbols: ctx.symbols,
    workingTree: ctx.overlay,
    ...(query ? { query } : {}),
    ...(symbolNames.length > 0 ? { symbolNames } : {}),
    ...(locs.length > 0 ? { locs } : {}),
    ...(alreadyShown.length > 0 ? { alreadyShown } : {}),
    ...(prefixes ? { prefixes } : {}),
    budgetTokens,
  });

  if (json) {
    writeJson(io, scrubPayload({ repo: ctx.displayLabel, pack: packed }, ctx.scrubRoots));
    return 0;
  }

  io.out(
    `Context Pack: ${ctx.displayLabel} (${packed.commit.slice(0, 8)}) | ${packed.tokens}/${packed.budgetTokens} tokens | ${packed.ranges.length} slices | deduped=${packed.dedupedLines} lines\n`,
  );
  if (packed.text.length > 0) {
    io.out(`${packed.text}\n`);
  } else {
    io.out('No new slices remained after budget and already-shown deduplication.\n');
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 5. salidium catalog <add|roots|remove|rescan|repos|search|recall>
// ---------------------------------------------------------------------------
export async function runCatalogCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  const pos = positionalArgs(argv);
  const sub = pos[1] ?? 'repos';
  const dirs = engineDataDirs(home);
  const catalog = PortfolioCatalog.open({ dataDir: dirs.catalogDir, home: homedir() });
  const scrubRoots = collectScrubRoots(home);

  try {
    if (sub === 'add') {
      const target = pos[2];
      if (!target) {
        io.err(
          'Usage: npx salidium catalog add <path> [--trust-zone=personal|oss-reference|client:<id>] [--label=NAME]\n',
        );
        return 2;
      }
      const trustZone = getFlagValue(argv, '--trust-zone') ?? 'personal';
      const label = getFlagValue(argv, '--label');
      const report = catalog.addRoot({
        path: resolve(cwd, target),
        trustZone,
        ...(label ? { label } : {}),
      });
      if (json) {
        writeJson(io, scrubPayload(report, scrubRoots));
        return 0;
      }
      io.out(
        `Registered catalog root ${report.rootId} (zone=${report.trustZone}): discovered=${report.discovered}, scanned=${report.scanned}, reused=${report.reused} (${report.scanMs.toFixed(1)} ms)\n`,
      );
      return 0;
    }

    if (sub === 'roots') {
      const roots = catalog.listRoots();
      if (json) {
        writeJson(io, scrubPayload({ roots }, scrubRoots));
        return 0;
      }
      if (roots.length === 0) {
        io.out(
          'No catalog roots registered. Add one with: npx salidium catalog add <path> --trust-zone=...\n',
        );
        return 0;
      }
      for (const r of roots) {
        io.out(`  ${r.rootId}  ${r.label}  zone=${r.trustZone}  repos=${r.repoCount}\n`);
      }
      return 0;
    }

    if (sub === 'remove') {
      const rootId = pos[2];
      if (!rootId) {
        io.err('Usage: npx salidium catalog remove <rootId>\n');
        return 2;
      }
      const removed = catalog.removeRoot(rootId);
      if (json) {
        writeJson(io, { rootId, removed });
        return removed ? 0 : 1;
      }
      io.out(removed ? `Removed catalog root ${rootId}\n` : `Catalog root not found: ${rootId}\n`);
      return removed ? 0 : 1;
    }

    if (sub === 'rescan') {
      const reports = catalog.rescanAll();
      if (json) {
        writeJson(io, scrubPayload({ reports }, scrubRoots));
        return 0;
      }
      io.out(`Rescanned ${reports.length} catalog root(s).\n`);
      for (const r of reports) {
        io.out(
          `  ${r.rootId} (${r.trustZone}): discovered=${r.discovered} scanned=${r.scanned} removed=${r.removed} (${r.scanMs.toFixed(1)} ms)\n`,
        );
      }
      return 0;
    }

    if (sub === 'repos') {
      const policy = buildTrustPolicy({
        trustZone: getFlagValue(argv, '--trust-zone'),
        allowPersonal: argv.includes('--allow-personal'),
        ndaLock: argv.includes('--nda-lock'),
        audit: argv.includes('--audit'),
      });
      const limit = parseIntFlag(argv, '--limit', 40, 1, 200);
      const listed = catalog.listRepos(policy, { limit });
      if (json) {
        writeJson(io, scrubPayload(listed, scrubRoots));
        return 0;
      }
      if (listed.repos.length === 0) {
        io.out('No cataloged repositories visible under the active TrustZone policy.\n');
        return 0;
      }
      for (const repo of listed.repos) {
        const topLang =
          Object.entries(repo.languages).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'unknown';
        io.out(
          `  ${repo.catalogId}  ${repo.displayName}  zone=${repo.trustZone}  commit=${(repo.headCommit ?? 'none').slice(0, 8)}  lang=${topLang}\n`,
        );
      }
      return 0;
    }

    if (sub === 'search' || sub === 'recall') {
      const query = pos.slice(2).join(' ').trim() || getFlagValue(argv, '--query') || '';
      const policy = buildTrustPolicy({
        trustZone: getFlagValue(argv, '--trust-zone'),
        allowPersonal: argv.includes('--allow-personal'),
        ndaLock: argv.includes('--nda-lock'),
        audit: argv.includes('--audit'),
      });
      const limit = parseIntFlag(argv, '--limit', 10, 1, 50);
      const result = catalog.recall({ query, limit }, policy);
      if (json) {
        writeJson(io, scrubPayload(result, scrubRoots));
        return 0;
      }
      io.out(
        `Catalog Recall (${result.candidates.length} matches, allowedZones=${result.policy.allowedZones.join(',') || 'none'}, ${result.elapsedMs.toFixed(2)} ms):\n`,
      );
      for (const m of result.candidates) {
        io.out(
          `  ${m.catalogId}  ${m.displayName}  zone=${m.trustZone}  score=${m.score.toFixed(2)}  tags=${m.matchedTags.join(',')}\n`,
        );
      }
      return 0;
    }

    io.err(
      `Unknown catalog subcommand: ${sub}. Expected add, roots, remove, rescan, repos, search, or recall.\n`,
    );
    return 2;
  } finally {
    catalog.close();
  }
}

// ---------------------------------------------------------------------------
// 6. salidium compare <referenceCatalogId> [activePath]
// ---------------------------------------------------------------------------
export async function runCompareCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  const pos = positionalArgs(argv);
  const referenceCatalogId = pos[1];
  if (!referenceCatalogId) {
    io.err(
      'Usage: npx salidium compare <referenceCatalogId> [activePath] [--topic=TOPIC] [--trust-zone=ZONE] [--allow-personal] [--nda-lock]\n',
    );
    return 2;
  }
  const activeTarget = resolve(cwd, getFlagValue(argv, '--repo') ?? pos[2] ?? '.');
  const topic = getFlagValue(argv, '--topic');
  const policy = buildTrustPolicy({
    trustZone: getFlagValue(argv, '--trust-zone'),
    allowPersonal: argv.includes('--allow-personal'),
    ndaLock: argv.includes('--nda-lock'),
    audit: argv.includes('--audit'),
  });

  const dirs = engineDataDirs(home);
  const catalog = PortfolioCatalog.open({ dataDir: dirs.catalogDir, home: homedir() });
  try {
    const refMeta = catalog.getRepo(referenceCatalogId, policy);
    if (!refMeta) {
      io.err(
        `Reference repository ${referenceCatalogId} is not accessible under the active TrustZone policy.\n`,
      );
      return 1;
    }
    if (!canMountFromTrustZone(refMeta.trustZone, policy)) {
      io.err(`TrustZone mount refused for zone ${refMeta.trustZone}.\n`);
      return 1;
    }
    const refResolved = catalog.resolveRepoRootForHydration(referenceCatalogId, policy);
    if (!refResolved) {
      io.err(
        `Unable to resolve reference repository ${referenceCatalogId} for read-only hydration.\n`,
      );
      return 1;
    }

    const activeCtx = await loadRepoContext(activeTarget, home, { includeWorkingTree: true });
    const refBuilt = await buildSnapshot({
      repoRoot: refResolved.realRoot,
      snapshotsRoot: dirs.snapshotsRoot,
      repoId: refMeta.catalogId,
    });
    const refSnap = openSnapshot(refBuilt.dir);

    const compared = buildComparisonView({
      active: {
        sourceId: activeCtx.sourceId,
        label: activeCtx.displayLabel,
        snapshot: activeCtx.activeSnapshot,
        symbols: activeCtx.symbols,
      },
      reference: {
        sourceId: refMeta.catalogId,
        label: refMeta.displayName,
        snapshot: refSnap,
      },
      ...(topic ? { topic } : {}),
      profile: 'canvas',
    });
    if (!compared.ok) {
      io.err(`Comparison validation failed: ${compared.reason}\n`);
      return 1;
    }

    const allScrubRoots = [
      ...new Set([...activeCtx.scrubRoots, ...collectScrubRoots(home, refResolved.realRoot)]),
    ];
    const payload = {
      active: {
        sourceId: activeCtx.sourceId,
        label: activeCtx.displayLabel,
        commit: activeCtx.activeSnapshot.commit,
      },
      reference: {
        catalogId: refMeta.catalogId,
        label: refMeta.displayName,
        commit: refSnap.commit,
        trustZone: refMeta.trustZone,
        role: 'reference' as const,
        readOnly: true as const,
      },
      valid: true as const,
      view: compared.view,
    };

    if (json) {
      writeJson(io, scrubPayload(payload, allScrubRoots));
      return 0;
    }

    io.out(
      `Comparison: ${compared.view.activeLabel} vs ${compared.view.referenceLabel} [reference, read-only, zone=${refMeta.trustZone}]\n`,
    );
    for (const entry of compared.view.entries) {
      io.out(`\nTopic: ${entry.topic}\n`);
      io.out(`  Active:    ${entry.active.summary} (${formatLoc(entry.active.loc)})\n`);
      io.out(`  Reference: ${entry.reference.summary} (${formatLoc(entry.reference.loc)})\n`);
      io.out(`  Tradeoff:  ${entry.tradeoff}\n`);
    }
    return 0;
  } finally {
    catalog.close();
  }
}

// ---------------------------------------------------------------------------
// 7. salidium tour [path] | --curated=<id> | --url=https://...
// ---------------------------------------------------------------------------
export async function runTourCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  if (argv.includes('--list-curated')) {
    if (json) {
      writeJson(io, { curated: CURATED_OSS_REFERENCES });
      return 0;
    }
    io.out('Curated Read-Only OSS Reference Repositories:\n');
    for (const item of CURATED_OSS_REFERENCES) {
      io.out(`  ${item.id}  ${item.name} (${item.language}, ${item.domain}) - ${item.summary}\n`);
    }
    return 0;
  }

  const maxSteps = parseIntFlag(argv, '--max-steps', 8, 1, 24);
  const curatedId = getFlagValue(argv, '--curated');
  const rawUrl = getFlagValue(argv, '--url');
  const ref = getFlagValue(argv, '--ref');
  const modeRaw = getFlagValue(argv, '--mode') ?? 'tarball';
  if (modeRaw !== 'tarball' && modeRaw !== 'git') {
    throw new Error('Flag --mode must be tarball or git.');
  }

  const dirs = engineDataDirs(home);
  const scrubRoots = collectScrubRoots(home);

  if (curatedId || rawUrl) {
    const curated = curatedId
      ? CURATED_OSS_REFERENCES.find((c) => c.id === curatedId || c.name === curatedId)
      : undefined;
    if (curatedId && !curated) {
      io.err(`Unknown curated OSS reference: ${curatedId}. Use --list-curated to list options.\n`);
      return 2;
    }
    const url = curated ? (modeRaw === 'git' ? curated.url : curated.tarballUrl) : (rawUrl ?? '');
    const remote = await fetchRemoteSnapshot({
      url,
      mode: modeRaw,
      ...(ref ? { ref } : curated ? { ref: curated.defaultRef } : {}),
      ...(curated ? { displayName: curated.name } : {}),
      snapshotsRoot: dirs.remoteSnapshotsRoot,
    });
    const tour = buildGuidedTour({
      sourceId: remote.sourceId,
      title: `${remote.displayName} Architecture Tour`,
      snapshot: remote.snapshot,
      trustZone: remote.trustZone,
      profile: 'canvas',
      maxSteps,
    });
    const payload = {
      sourceId: remote.sourceId,
      displayName: remote.displayName,
      commit: remote.commit,
      trustZone: remote.trustZone,
      readOnly: remote.readOnly,
      valid: tour.valid,
      view: tour.view,
    };
    if (json) {
      writeJson(io, scrubPayload(payload, scrubRoots));
      return 0;
    }
    io.out(
      `Guided Tour: ${tour.view.title} (${remote.commit.slice(0, 8)}, ${remote.trustZone}, read-only)\n`,
    );
    for (const [idx, step] of tour.view.steps.entries()) {
      io.out(
        `  ${String(idx + 1).padStart(2, '0')}. ${step.title} [${step.role ?? 'module'}] (${formatLoc(step.loc)})\n      ${step.summary}\n`,
      );
    }
    return 0;
  }

  // Local repository commit-pinned tour
  const tzFlag = parseRequiredValueFlag(argv, '--trust-zone');
  if (tzFlag.present && 'error' in tzFlag) {
    if (json) writeJson(io, { ok: false, error: tzFlag.error });
    else io.err(`${tzFlag.error}\n`);
    return 2;
  }
  let trustZone: TrustZone = 'personal';
  if (tzFlag.present) {
    const parsed = parseTrustZone(tzFlag.value);
    if (!parsed) {
      const msg = 'Invalid --trust-zone: expected "personal", "oss-reference", or "client:<slug>".';
      if (json) writeJson(io, { ok: false, error: msg });
      else io.err(`${msg}\n`);
      return 2;
    }
    trustZone = parsed;
  }
  const pos = positionalArgs(argv);
  const targetPath = resolve(cwd, pos[1] ?? '.');
  const ctx = await loadRepoContext(targetPath, home, { includeWorkingTree: false });
  const tour = buildGuidedTour({
    sourceId: ctx.sourceId,
    title: `${ctx.displayLabel} Architecture Tour`,
    snapshot: ctx.baseSnapshot,
    symbols: ctx.symbols,
    trustZone,
    profile: 'canvas',
    maxSteps,
  });

  const payload = {
    sourceId: ctx.sourceId,
    displayName: ctx.displayLabel,
    commit: ctx.baseSnapshot.commit,
    trustZone,
    readOnly: true as const,
    valid: tour.valid,
    view: tour.view,
  };
  if (json) {
    writeJson(io, scrubPayload(payload, ctx.scrubRoots));
    return 0;
  }
  io.out(`Guided Tour: ${tour.view.title} (${ctx.baseSnapshot.commit.slice(0, 8)}, read-only)\n`);
  for (const [idx, step] of tour.view.steps.entries()) {
    io.out(
      `  ${String(idx + 1).padStart(2, '0')}. ${step.title} [${step.role ?? 'module'}] (${formatLoc(step.loc)})\n      ${step.summary}\n`,
    );
  }
  ctx.dispose();
  return 0;
}

// ---------------------------------------------------------------------------
// 8. salidium invariants <init|check|drift> [path]
// ---------------------------------------------------------------------------
export async function runInvariantsCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const rawFormat = getFlagValue(argv, '--format')?.toLowerCase();
  const format: 'text' | 'json' | 'sarif' =
    rawFormat === 'text' || rawFormat === 'json' || rawFormat === 'sarif'
      ? rawFormat
      : options.json || argv.includes('--json')
        ? 'json'
        : 'text';
  if (rawFormat !== undefined && rawFormat !== format) {
    throw new Error(`Invalid --format: ${rawFormat}. Expected text, json, or sarif.`);
  }

  const pos = positionalArgs(argv);
  const sub = pos[1] ?? 'check';
  const targetPath = resolve(cwd, pos[2] ?? '.');
  const prefixes = parsePrefixes(argv);
  const precise = argv.includes('--precise');
  const multiRepo = parseMultiRepoOptions(argv, cwd);

  if (sub === 'init') {
    const force = argv.includes('--force');
    const ctx = await loadRepoContext(targetPath, home, {
      includeWorkingTree: true,
      prefixes,
      precise,
      ...multiRepo,
    });
    try {
      const rules = extractBaselineInvariants({
        snapshot: ctx.activeSnapshot,
        precise: ctx.afterPrecise,
        ...(prefixes ? { prefixes } : {}),
      });
      const destFile = resolve(ctx.repoRoot, REPO_INVARIANTS_PATH);
      const relCheck = relative(ctx.repoRoot, destFile);
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        throw new Error('Invariants output path escaped repository root.');
      }
      const destDir = dirname(destFile);
      if (existsSync(destDir)) {
        const dirSt = lstatSync(destDir);
        if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
          throw new Error('Refusing to write invariants into a symlinked .salidium directory.');
        }
      } else {
        mkdirSync(destDir, { recursive: true, mode: 0o755 });
      }
      if (existsSync(destFile)) {
        const st = lstatSync(destFile);
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error('Refusing to overwrite symlinked invariants target.');
        }
        if (!force) {
          io.err(
            `${REPO_INVARIANTS_PATH} already exists. Re-run with --force to regenerate baseline invariants.\n`,
          );
          return 1;
        }
      }
      const config = {
        version: 1,
        generatedAt: new Date().toISOString(),
        commit: ctx.activeSnapshot.commit,
        rules,
      };
      writeFileSync(destFile, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
      if (format === 'json') {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              path: REPO_INVARIANTS_PATH,
              rulesCount: rules.length,
              rules,
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `Initialized ${REPO_INVARIANTS_PATH} for ${ctx.displayLabel} with ${rules.length} deterministic baseline rule(s).\n`,
      );
      for (const r of rules) {
        io.out(`  [${r.severity.toUpperCase()}][${r.kind}] ${r.id}: ${r.description}\n`);
      }
      return 0;
    } finally {
      ctx.dispose();
    }
  }

  if (sub === 'check') {
    const invariantsFile = getFlagValue(argv, '--invariants');
    const customRules = invariantsFile ? loadCustomInvariantsFile(invariantsFile) : undefined;
    const ctx = await loadRepoContext(targetPath, home, {
      includeWorkingTree: true,
      prefixes,
      precise,
      ...multiRepo,
    });
    try {
      const repoRules = loadRepoInvariants(ctx.activeSnapshot);
      const rules = customRules ? [...repoRules, ...customRules] : repoRules;
      const report = verifyInvariants({
        sourceId: ctx.sourceId,
        snapshot: ctx.activeSnapshot,
        rules,
        symbols: ctx.symbols,
        precise: ctx.afterPrecise,
        sourceLinks: ctx.sourceLinks,
        workspaceLinks: ctx.workspaceLinks,
        ...(prefixes ? { prefixes } : {}),
        scrubRoots: ctx.scrubRoots,
      });
      const exitCode = report.mustFailed > 0 ? 1 : 0;

      if (format === 'sarif') {
        writeJson(
          io,
          formatInvariantsSarif(report, {
            repoLabel: ctx.displayLabel,
            scrubRoots: ctx.scrubRoots,
            toolVersion: VERSION,
          }),
        );
        return exitCode;
      }
      if (format === 'json') {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              report,
            },
            ctx.scrubRoots,
          ),
        );
        return exitCode;
      }

      io.out(
        `Invariants Check: ${ctx.displayLabel} (${report.commit.slice(0, 8)}) | total=${report.totalRules} pass=${report.passed} fail=${report.failed} mustFailed=${report.mustFailed} unverified=${report.unverified} (${report.elapsedMs.toFixed(1)} ms)\n`,
      );
      for (const r of report.results) {
        io.out(
          `  [${r.status.toUpperCase()}][${r.severity.toUpperCase()}] ${r.ruleId}: ${r.summary}\n`,
        );
        for (const v of r.violations.slice(0, 5)) {
          const locStr = v.evidence[0] ? ` (${formatLoc(v.evidence[0])})` : '';
          io.out(`    - ${v.message}${locStr}\n`);
        }
      }
      return exitCode;
    } finally {
      ctx.dispose();
    }
  }

  if (sub === 'drift') {
    const record = argv.includes('--record');
    const trustZone: TrustZone =
      parseTrustZone(getFlagValue(argv, '--trust-zone') ?? 'personal') ?? 'personal';
    const ctx = await loadRepoContext(targetPath, home, {
      includeWorkingTree: true,
      prefixes,
      precise,
      ...multiRepo,
    });
    try {
      const workspaceId = getFlagValue(argv, '--workspace-id') ?? ctx.sourceId;
      const dirs = engineDataDirs(home);
      const store = ArchitectureDriftStore.open(dirs.driftDir);
      try {
        if (record) {
          const rules = loadRepoInvariants(ctx.activeSnapshot);
          const inv =
            rules.length > 0
              ? verifyInvariants({
                  sourceId: ctx.sourceId,
                  snapshot: ctx.activeSnapshot,
                  rules,
                  symbols: ctx.symbols,
                  precise: ctx.afterPrecise,
                  sourceLinks: ctx.sourceLinks,
                  workspaceLinks: ctx.workspaceLinks,
                })
              : null;
          const metrics = computeStructuralMetrics({
            snapshot: ctx.activeSnapshot,
            sourceLinks: ctx.sourceLinks,
            precise: ctx.afterPrecise,
            invariants: inv,
            ...(prefixes ? { prefixes } : {}),
          });
          store.recordSnapshot({ trustZone, workspaceId, sourceId: ctx.sourceId }, metrics);
        }
        const drift = store.analyzeDrift({ trustZone, workspaceId, sourceId: ctx.sourceId });
        const snapshots = store.listSnapshots(
          { trustZone, workspaceId, sourceId: ctx.sourceId },
          20,
        );
        if (format === 'json') {
          writeJson(
            io,
            scrubPayload(
              {
                repo: ctx.displayLabel,
                recorded: record,
                drift,
                snapshots,
              },
              ctx.scrubRoots,
            ),
          );
          return 0;
        }
        io.out(
          `Architecture Drift: ${ctx.displayLabel} | zone=${drift.trustZone} snapshots=${drift.snapshotsCount} severity=${drift.driftSeverity}\n`,
        );
        if (drift.latest) {
          io.out(
            `  Latest (${drift.latest.commit.slice(0, 8)}): files=${drift.latest.filesCount} subsystems=${drift.latest.subsystemsCount} edges=${drift.latest.edgesCount} cycles=${drift.latest.cyclesCount} avgCoupling=${drift.latest.avgCoupling} openSoundness=${String(drift.latest.openSoundnessSites)} invariantFailures=${drift.latest.invariantFailures}\n`,
          );
        }
        for (const h of drift.highlights) {
          io.out(`  - ${h}\n`);
        }
        return 0;
      } finally {
        store.close();
      }
    } finally {
      ctx.dispose();
    }
  }

  io.err(`Unknown invariants subcommand: ${sub}. Expected init, check, or drift.\n`);
  return 2;
}

// ---------------------------------------------------------------------------
// 9. salidium checkpoint <build|inspect|export|import>
// ---------------------------------------------------------------------------
export async function runCheckpointCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  const pos = positionalArgs(argv);
  const sub = pos[1] ?? 'inspect';
  const dirs = engineDataDirs(home);

  if (sub === 'build') {
    const targetPath = resolve(cwd, pos[2] ?? '.');
    const preScrub = collectScrubRoots(home, targetPath);
    const repoRoot = resolveVerifiedRepoRoot(targetPath, preScrub);
    const scrubRoots = collectScrubRoots(home, repoRoot);
    const repoId = folderId(repoRoot);
    const commitFlag = getFlagValue(argv, '--commit');
    const resolvedCommit = commitFlag ? resolveGitRefToCommit(repoRoot, commitFlag) : undefined;
    if (commitFlag && !resolvedCommit) {
      io.err(`Invalid or unknown git ref for --commit: ${commitFlag}\n`);
      return 2;
    }

    const built = await buildSnapshot({
      repoRoot,
      snapshotsRoot: dirs.snapshotsRoot,
      repoId,
      ...(resolvedCommit ? { commit: resolvedCommit } : {}),
    });
    const snap = openSnapshot(built.dir);
    const runtime = await loadPreciseRuntime();
    const cpPath = runtime.repoCheckpointPath(dirs.snapshotsRoot, repoId);
    const pool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1 });
    try {
      const loaded = await runtime.loadOrBuildPrecise(
        snap,
        { timeoutMs: 60_000 },
        { repoKey: repoId, pool, checkpointPath: cpPath },
      );
      if (loaded.failure || !loaded.index) {
        const msg = `Precise checkpoint build failed: ${loaded.failure ?? 'unknown'}`;
        if (json) writeJson(io, { ok: false, error: msg });
        else io.err(`${msg}\n`);
        return 1;
      }
      const inspected = runtime.inspectPreciseCheckpoint(cpPath);
      const payload = {
        ok: true,
        repoId,
        commit: snap.commit,
        buildComplete: loaded.index.buildComplete,
        ms: loaded.ms,
        checkpointHit: loaded.checkpoint?.hit === true,
        checkpointSaved: loaded.checkpoint?.saved === true,
        checkpoint: inspected.ok ? inspected : null,
      };
      if (json) {
        writeJson(io, scrubPayload(payload, scrubRoots));
        return 0;
      }
      io.out(
        `Built SLCP checkpoint for ${repoId} (${snap.commit.slice(0, 8)}) in ${loaded.ms} ms | buildComplete=${loaded.index.buildComplete} | hit=${payload.checkpointHit}\n`,
      );
      if (inspected.ok) {
        io.out(
          `  v${inspected.version} schema=${inspected.schema} files=${inspected.fileCount} projects=${inspected.completeProjects}/${inspected.projectCount} size=${inspected.compressedBytes} B (${inspected.compressionRatio}x) sha256=${inspected.sha256Hex.slice(0, 16)}\n`,
        );
      }
      return 0;
    } finally {
      pool.close();
    }
  }

  if (sub === 'inspect') {
    const targetArg = pos[2] ?? '.';
    const candidate = resolve(cwd, targetArg);
    const cpTools = await loadCheckpointTools();
    let cpPath = candidate;
    let scrubRoots = collectScrubRoots(home);

    if (existsSync(candidate) && lstatSync(candidate).isDirectory()) {
      const repoRoot = resolveVerifiedRepoRoot(candidate, collectScrubRoots(home, candidate));
      scrubRoots = collectScrubRoots(home, repoRoot);
      const repoId = folderId(repoRoot);
      cpPath = cpTools.repoCheckpointPath(dirs.snapshotsRoot, repoId);
    }

    const strictAnalyzer = argv.includes('--strict-analyzer');
    const result = cpTools.inspectPreciseCheckpoint(cpPath, {
      requireExactAnalyzer: strictAnalyzer,
    });
    if (json) {
      writeJson(io, scrubPayload(result, scrubRoots));
      return result.ok ? 0 : 1;
    }
    if (!result.ok) {
      io.err(`SLCP checkpoint invalid or absent: ${result.reason}\n`);
      return 1;
    }
    io.out(
      `SLCP v${result.version} Checkpoint (schema=${result.schema}, commit=${result.commit.slice(0, 12)}, analyzerMatchesLocal=${result.analyzerMatchesLocal})\n`,
    );
    io.out(
      `  Files: ${result.fileCount} | Projects: ${result.completeProjects}/${result.projectCount} complete | Size: ${result.compressedBytes} B compressed / ${result.uncompressedBytes} B raw (${result.compressionRatio}x)\n`,
    );
    io.out(`  SHA-256: ${result.sha256Hex}\n`);
    return 0;
  }

  if (sub === 'export') {
    const outputArg = getFlagValue(argv, '--output') ?? pos[3];
    const repoArg = pos[2] ?? '.';
    if (!outputArg) {
      io.err(
        'Usage: npx salidium checkpoint export [repoPath] --output=<destFile> [--commit=REF]\n',
      );
      return 2;
    }
    const repoRoot = resolveVerifiedRepoRoot(
      resolve(cwd, repoArg),
      collectScrubRoots(home, repoArg),
    );
    const scrubRoots = collectScrubRoots(home, repoRoot);
    const repoId = folderId(repoRoot);
    const cpTools = await loadCheckpointTools();
    const srcPath = cpTools.repoCheckpointPath(dirs.snapshotsRoot, repoId);
    const destPath = resolve(cwd, outputArg);
    const commitFlag = getFlagValue(argv, '--commit');
    const expectedCommit = commitFlag
      ? (resolveGitRefToCommit(repoRoot, commitFlag) ?? commitFlag)
      : undefined;

    const outcome = cpTools.exportPreciseCheckpoint(srcPath, destPath, {
      ...(expectedCommit ? { expectedCommit } : {}),
    });
    if (json) {
      writeJson(io, scrubPayload({ repoId, ...outcome }, scrubRoots));
      return outcome.ok ? 0 : 1;
    }
    if (!outcome.ok) {
      io.err(`SLCP checkpoint export failed: ${outcome.reason}\n`);
      return 1;
    }
    io.out(
      `Exported verified SLCP checkpoint (${outcome.commit.slice(0, 12)}, ${outcome.bytes} B, sha256=${outcome.sha256Hex.slice(0, 16)})\n`,
    );
    return 0;
  }

  if (sub === 'import') {
    const artifactArg = pos[2];
    const repoArg = pos[3] ?? '.';
    if (!artifactArg) {
      io.err(
        'Usage: npx salidium checkpoint import <artifactFile> [repoPath] [--expected-commit=SHA] [--allow-foreign-analyzer]\n',
      );
      return 2;
    }
    const repoRoot = resolveVerifiedRepoRoot(
      resolve(cwd, repoArg),
      collectScrubRoots(home, repoArg),
    );
    const scrubRoots = collectScrubRoots(home, repoRoot);
    const repoId = folderId(repoRoot);
    const cpTools = await loadCheckpointTools();
    const destPath = cpTools.repoCheckpointPath(dirs.snapshotsRoot, repoId);
    const expectedCommit = getFlagValue(argv, '--expected-commit');
    const allowForeign = argv.includes('--allow-foreign-analyzer');

    const outcome = cpTools.importPreciseCheckpoint(resolve(cwd, artifactArg), destPath, {
      confineDestRoot: dirs.snapshotsRoot,
      ...(expectedCommit ? { expectedCommit } : {}),
      requireExactAnalyzer: !allowForeign,
    });
    if (json) {
      writeJson(io, scrubPayload({ repoId, ...outcome }, scrubRoots));
      return outcome.ok ? 0 : 1;
    }
    if (!outcome.ok) {
      io.err(`SLCP checkpoint import rejected: ${outcome.reason}\n`);
      return 1;
    }
    io.out(
      `Imported verified SLCP checkpoint for ${repoId} (${outcome.commit.slice(0, 12)}, ${outcome.bytes} B, mode 0600, sha256=${outcome.sha256Hex.slice(0, 16)})\n`,
    );
    return 0;
  }

  io.err(`Unknown checkpoint subcommand: ${sub}. Expected build, inspect, export, or import.\n`);
  return 2;
}

// ---------------------------------------------------------------------------
// 11. salidium scip <import|inspect> <file> [path]
// ---------------------------------------------------------------------------
export async function runScipCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = Boolean(options.json || argv.includes('--json'));
  const pos = positionalArgs(argv);
  const sub = pos[1] ?? '';
  const dirs = engineDataDirs(home);

  if (sub === 'inspect') {
    const fileArg = pos[2];
    if (!fileArg) {
      io.err('Usage: npx salidium scip inspect <index.scip> [--json]\n');
      return 2;
    }
    const scrubRoots = collectScrubRoots(home, cwd);
    const inspected = inspectScipFile(resolve(cwd, fileArg));
    if (json) {
      writeJson(io, scrubPayload(inspected, scrubRoots));
      return inspected.ok ? 0 : 1;
    }
    if (!inspected.ok) {
      io.err(`SCIP index rejected (${inspected.reason}): ${inspected.detail}\n`);
      return 1;
    }
    io.out(
      `SCIP Index (${inspected.toolName}@${inspected.toolVersion}, ${inspected.bytes} B, ${inspected.decodeMs} ms)\n`,
    );
    io.out(
      `  Documents: ${inspected.documentCount} | Symbols: ${inspected.symbolCount} | Occurrences: ${inspected.occurrenceCount} | Relationships: ${inspected.relationshipCount}\n`,
    );
    io.out(
      `  Languages: ${inspected.languages.join(', ') || '(unspecified)'} | SHA-256: ${inspected.sha256Hex.slice(0, 16)}\n`,
    );
    return 0;
  }

  if (sub === 'import') {
    const fileArg = pos[2];
    const repoArg = pos[3] ?? '.';
    if (!fileArg) {
      io.err(
        'Usage: npx salidium scip import <index.scip> [repoPath] [--in-repo] [--prefix=SUBDIR] [--json]\n',
      );
      return 2;
    }
    const repoRoot = resolveVerifiedRepoRoot(
      resolve(cwd, repoArg),
      collectScrubRoots(home, repoArg),
    );
    const scrubRoots = collectScrubRoots(home, repoRoot);
    const repoId = folderId(repoRoot);
    const prefix = getFlagValue(argv, '--prefix');
    const inRepo = argv.includes('--in-repo');

    const outcome = importScipFileToRepo({
      scipPath: resolve(cwd, fileArg),
      repoRoot,
      snapshotsRoot: dirs.snapshotsRoot,
      repoId,
      inRepo,
      ...(prefix ? { pathPrefix: prefix } : {}),
    });
    if (json) {
      writeJson(io, scrubPayload({ repoId, ...outcome }, scrubRoots));
      return outcome.ok ? 0 : 1;
    }
    if (!outcome.ok) {
      io.err(`SCIP import rejected (${outcome.reason}): ${outcome.detail}\n`);
      return 1;
    }
    io.out(
      `Imported SCIP index for ${repoId} (${outcome.toolName}@${outcome.toolVersion}, ${outcome.documentCount} docs, ${outcome.occurrenceCount} occurrences, sha256=${outcome.sha256Hex.slice(0, 16)})\n`,
    );
    if (outcome.storedInRepo) {
      io.out('  Also stored verified copy at .salidium/index.scip (auto-detected by --precise).\n');
    }
    return 0;
  }

  if (sub === 'build') {
    const repoArg = pos[2] ?? '.';
    const rawLang = getFlagValue(argv, '--lang') ?? 'auto';
    if (!ALLOWED_SCIP_LANGS.has(rawLang)) {
      const msg = `Invalid --lang "${rawLang}". Expected rust, python, go, ts, or auto.`;
      if (json) {
        writeJson(io, { ok: false, reason: 'invalid-arguments', detail: msg });
      } else {
        io.err(`${msg}\n`);
      }
      return 2;
    }
    let timeoutMs = 60_000;
    try {
      timeoutMs = parseIntFlag(argv, '--timeout-ms', 60_000, 1_000, 300_000);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (json) {
        writeJson(io, { ok: false, reason: 'invalid-arguments', detail: msg });
      } else {
        io.err(`${msg}\n`);
      }
      return 2;
    }
    const prefix = getFlagValue(argv, '--prefix');
    const inRepo = !argv.includes('--no-in-repo');
    const targetPath = resolve(cwd, repoArg);
    const scrubRoots = collectScrubRoots(home, targetPath);

    const outcome = await buildScipIndexForRepo({
      repoPath: targetPath,
      home,
      lang: rawLang as ScipBuildLangArg,
      timeoutMs,
      inRepo,
      ...(prefix ? { pathPrefix: prefix } : {}),
    });

    if (json) {
      writeJson(io, scrubPayload(outcome, scrubRoots));
      return outcome.ok ? 0 : outcome.reason === 'invalid-arguments' ? 2 : 1;
    }
    if (!outcome.ok) {
      io.err(`SCIP build unavailable (${outcome.reason}): ${outcome.detail}\n`);
      if (outcome.guidance && outcome.guidance.length > 0) {
        io.err('Local indexer install guidance:\n');
        for (const g of outcome.guidance) {
          io.err(`  [${g.lang}] ${g.binary}: ${g.installCommand} (${g.docsNote})\n`);
        }
      }
      return outcome.reason === 'invalid-arguments' ? 2 : 1;
    }
    const imp = outcome.importOutcome;
    io.out(
      `Built and verified ${outcome.language} SCIP index via ${outcome.binary} (${imp.toolName}@${imp.toolVersion}, ${imp.documentCount} docs, ${imp.occurrenceCount} occurrences, ${outcome.elapsedMs} ms, sha256=${imp.sha256Hex.slice(0, 16)})\n`,
    );
    if (outcome.installedInRepo) {
      io.out('  Atomically installed verified index at .salidium/index.scip (0600 inside 0700).\n');
    }
    return 0;
  }

  io.err(`Unknown scip subcommand: ${sub || '(none)'}. Expected build, import, or inspect.\n`);
  return 2;
}

// ---------------------------------------------------------------------------
// 12. salidium tests [path] --base <ref> [--head <ref>] [--precise] [--json]
// ---------------------------------------------------------------------------
export async function runTestsCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = Boolean(options.json || argv.includes('--json'));
  const pos = positionalArgs(argv);
  const target = pos[1] ? resolve(cwd, pos[1]) : cwd;
  const prefixes = parsePrefixes(argv);
  const precise = argv.includes('--precise');
  const baseRef = getFlagValue(argv, '--base');
  const headRef = getFlagValue(argv, '--head');
  const maxHops = parseIntFlag(argv, '--max-hops', 5, 1, 8);

  const ctx = await loadRepoContext(target, home, {
    includeWorkingTree: !baseRef && !headRef,
    prefixes,
    precise,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
  });
  try {
    const report = selectAffectedTests({
      sourceId: ctx.sourceId,
      baseSnapshot: ctx.baseSnapshot,
      ...(ctx.overlay ? { workingTree: ctx.overlay } : {}),
      ...(!ctx.overlay && ctx.activeSnapshot !== ctx.baseSnapshot
        ? { afterSnapshot: ctx.activeSnapshot }
        : {}),
      afterSymbols: ctx.symbols,
      afterPrecise: ctx.afterPrecise,
      afterLinks: ctx.sourceLinks,
      prefixes,
      maxHops,
      ...(baseRef ? { baseRef } : {}),
      ...(headRef ? { headRef } : {}),
    });

    if (json) {
      writeJson(
        io,
        scrubPayload(
          {
            displayLabel: ctx.displayLabel,
            ...(ctx.preciseTelemetry ? { preciseTelemetry: ctx.preciseTelemetry } : {}),
            report,
          },
          ctx.scrubRoots,
        ),
      );
      return 0;
    }

    const s = report.summary;
    const rangeLabel =
      report.diffKind === 'commit-range'
        ? `${report.baseRef ?? report.baseCommit.slice(0, 8)}..${report.headRef ?? report.afterCommit.slice(0, 8)}`
        : `${report.baseCommit.slice(0, 8)} + working tree`;
    io.out(
      `Affected Tests: ${ctx.displayLabel} (${rangeLabel}) | ${s.selectedTestFiles}/${s.totalTestFiles} tests (${s.provedCount} proved, ${s.heuristicCount} heuristic, ${Math.round(s.reductionRatio * 100)}% reduction)\n`,
    );
    if (report.provedTests.length > 0) {
      io.out('  Proved affected tests:\n');
      for (const t of report.provedTests) {
        io.out(
          `    [proved/${t.backend}, hops=${t.minHops}] ${t.path} (${t.reasons.slice(0, 2).join(', ')})\n`,
        );
      }
    }
    if (report.heuristicTests.length > 0) {
      io.out('  Heuristic affected tests:\n');
      for (const t of report.heuristicTests) {
        io.out(
          `    [heuristic/${t.backend}, hops=${t.minHops}] ${t.path} (${t.reasons.slice(0, 2).join(', ')})\n`,
        );
      }
    }
    if (report.uncoveredEntrypoints.length > 0) {
      io.out('  Changed entrypoints with 0 test coverage:\n');
      for (const u of report.uncoveredEntrypoints) {
        io.out(`    [${u.kind}] ${formatLoc(u.loc)} - ${u.reason}\n`);
      }
    }
    if (report.suggestedCommand) {
      io.out(`  Suggested command (not executed): ${report.suggestedCommand}\n`);
    }
    return 0;
  } finally {
    ctx.dispose();
  }
}
