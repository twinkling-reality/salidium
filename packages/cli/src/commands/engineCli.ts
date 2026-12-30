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
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import {
  ArchitectureDriftStore,
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  buildComparisonView,
  buildGuidedTour,
  buildSnapshot,
  byNameOnly,
  CURATED_OSS_REFERENCES,
  commitLabel,
  computeStructuralMetrics,
  cutShort,
  type DiagnosticCategory,
  exportConstraints,
  extractBaselineInvariants,
  fetchRemoteSnapshot,
  firstNames,
  folderId,
  foldersNotThere,
  formatChangeReviewMarkdown,
  formatChangeReviewSarif,
  formatInvariantsSarif,
  GATE_EXIT_CODES,
  gateStatus,
  graphExpand,
  graphImpact,
  graphOverview,
  graphTrace,
  importScipFileToRepo,
  inspectScipFile,
  loadCheckpointTools,
  loadPreciseRuntime,
  manyBreaches,
  markUncommitted,
  mayHoldCode,
  moreText,
  noStartText,
  nothingToBuildText,
  notReadIn,
  notReadList,
  notReadText,
  openSnapshot,
  type PortfolioCatalog,
  packChangeReviewContext,
  packContext,
  packDiagnosticContext,
  parseComprehensionLens,
  parseTrustZone,
  REPO_INVARIANTS_PATH,
  readRepoRules,
  resolveGitRefToCommit,
  rulesNotes,
  rulesNotRead,
  selectAffectedTests,
  type TrustZone,
  uncertainTestsText,
  verifyInvariants,
  verifyInvariantsOfChange,
} from '@salidium/engine';
import type { Loc } from '@salidium/views';
import {
  buildTrustPolicy,
  cleanPrefixes,
  collectScrubRoots,
  dataFlowLines,
  engineDataDirs,
  fileInRepo,
  formatLoc,
  indexFields,
  loadCustomInvariantsFile,
  loadRepoContext,
  loadSessionActivityForRepo,
  nameInFile,
  notReadLines,
  notSearchedLines,
  parseAttachedRepoArg,
  parseLocSpec,
  resolveVerifiedRepoRoot,
  rulesNotSeenBut,
  sayPreciseNotes,
  scrubPayload,
  unknownNames,
  withCatalog,
  workingPolicy,
} from './engineRuntime.ts';
import { wrongGateFlag } from './gateFlags.ts';
import {
  firstCommitInOlderHook,
  isInGitHook,
  olderHookNote,
  unreadInOlderHook,
} from './hookInstall.ts';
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

/** The most lines of one kind that the text of an answer names. */
const SHOWN = 20;

/** The line below a list that was cut, or nothing. */
function notShown(all: number, shown: number, one: string, where = ''): string {
  const more = all - shown;
  if (more <= 0) return '';
  return `  ${more} more ${one}${more === 1 ? ' is' : 's are'} not named here.${where ? ` ${where}` : ''}\n`;
}

function parsePrefixes(argv: readonly string[]): string[] | undefined {
  return cleanPrefixes(getAllFlagValues(argv, '--prefix'));
}

function writeJson(io: EngineCliIo, value: unknown): void {
  io.out(`${JSON.stringify(value, null, 2)}\n`);
}

/** Says what is wrong with the options of a command. The command then ends with 2. */
function refused(
  command: Parameters<typeof wrongGateFlag>[0],
  argv: readonly string[],
  options: EngineCliOptions,
): boolean {
  const wrong = wrongGateFlag(command, argv);
  if (wrong === undefined) return false;
  const io = options.io ?? DEFAULT_IO;
  if (options.json || argv.includes('--json')) writeJson(io, { ok: false, error: wrong });
  else io.err(`${wrong}\n`);
  return true;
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
  if (refused('review', argv, options)) return 2;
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

  const top = isInGitHook(process.env)
    ? resolveVerifiedRepoRoot(targetPath, collectScrubRoots(home, targetPath))
    : undefined;
  const older = top ? olderHookNote(top) : '';
  const first = top ? firstCommitInOlderHook(top, argv) : '';
  if (first) {
    io.err(older + first);
    return 0;
  }
  const ctx = await loadRepoContext(targetPath, home, {
    includeWorkingTree: !baseRef && !headRef,
    prefixes,
    precise,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
    ...multiRepo,
    gate: failOnInvariant || failOnRiskRaw !== undefined,
  });

  try {
    if (older) io.err(older);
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
      rulesNotSeen: rulesNotSeenBut(ctx, invariantsFile),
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
    const hasGate = failOnInvariant || failOnRiskRaw !== undefined;
    const status = gateStatus(riskFailed || invFailed, report.notRead);
    const exitCode = hasGate ? GATE_EXIT_CODES[status] : 0;
    // At the end, where the person who waits for git looks.
    const end = (): number => {
      if (!older || exitCode !== GATE_EXIT_CODES.incomplete) return exitCode;
      const { goesOn, note } = unreadInOlderHook(ctx.repoRoot, argv);
      io.err(note);
      return goesOn ? 0 : exitCode;
    };

    if (format === 'json') {
      writeJson(
        io,
        scrubPayload(
          {
            repo: ctx.displayLabel,
            status,
            gates: { failOnInvariant, failOnRisk: failOnRiskRaw ?? null },
            ...indexFields(ctx),
            ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
            review: report,
            ...(constraints ? { constraints } : {}),
            ...(packed ? { pack: packed } : {}),
            ...(driftReport ? { drift: driftReport } : {}),
          },
          ctx.scrubRoots,
        ),
      );
      return end();
    }

    if (format === 'markdown') {
      io.out(
        formatChangeReviewMarkdown(report, {
          repoLabel: ctx.displayLabel,
          scrubRoots: ctx.scrubRoots,
          toolVersion: VERSION,
        }),
      );
      sayPreciseNotes(io.err, ctx);
      return end();
    }

    if (format === 'sarif') {
      sayPreciseNotes(io.err, ctx);
      writeJson(
        io,
        formatChangeReviewSarif(report, {
          repoLabel: ctx.displayLabel,
          scrubRoots: ctx.scrubRoots,
          toolVersion: VERSION,
        }),
      );
      return end();
    }

    const s = report.summary;
    const rangeDesc =
      report.diffKind === 'commit-range'
        ? `${report.baseRef ?? report.baseCommit.slice(0, 8)}..${report.headRef ?? report.afterCommit.slice(0, 8)}`
        : `${report.baseCommit.slice(0, 8)}${report.dirty ? ' + working tree' : ''}`;
    const more = (all: number, shown: number): void => {
      if (all > shown) io.out(`  ${moreText(all, shown)}\n`);
    };
    io.out(`Change Review: ${ctx.displayLabel} (${rangeDesc})\n`);
    io.out(
      `Risk: ${s.riskLevel.toUpperCase()} (blast score ${s.blastRadiusScore}) | Files: ${s.changedFiles} | Contracts: ${s.contractDiffsCount} | Data flows: ${s.dataflowFindingsCount ?? 0} | Soundness regressions: ${s.soundnessRegressionsCount} | Invariant violations: ${s.invariantViolationsCount}\n`,
    );
    if (s.riskReasons.length > 0) io.out(`Risk is high: ${s.riskReasons.join(', ')}.\n`);
    io.out(notReadLines(report.notRead, ctx.scrubRoots));
    if (report.invariantReport?.rulesChange) {
      io.out(`Rules: ${report.invariantReport.rulesChange.text}\n`);
    }
    for (const note of report.rulesNotes) io.out(`Rules: ${note}\n`);
    sayPreciseNotes(io.out, ctx);
    if (ctx.preciseTelemetry && ctx.afterPrecise) {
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
      `Blast Radius: ${report.blastRadius.impactedFiles.length} impacted files${byNameOnly(report)}, ${report.blastRadius.impactedSubsystems.length} subsystems, ${s.affectedEntrypointsCount} entrypoints, maxDepth=${report.blastRadius.maxImpactDepth}\n`,
    );
    for (const note of report.blastRadius.notes) io.out(`${note}\n`);

    if (report.invariantReport && report.invariantReport.violations.length > 0) {
      io.out('\nInvariant Violations:\n');
      for (const v of report.invariantReport.violations.slice(0, 12)) {
        const locStr = v.evidence[0] ? ` (${formatLoc(v.evidence[0])})` : '';
        io.out(`  [${v.severity.toUpperCase()}] ${v.ruleId}: ${v.message}${locStr}\n`);
      }
      more(report.invariantReport.violations.length, 12);
      const many = manyBreaches(report);
      if (many) io.out(`  ${many}\n`);
    }

    if (report.blastRadius.stillUsed.length > 0) {
      io.out('\nGone But Still Used:\n');
      for (const gone of report.blastRadius.stillUsed.slice(0, 12)) {
        const others = gone.uses.length - 3;
        io.out(
          `  ${gone.name === gone.path ? gone.path : `${gone.name} of ${gone.path}`} is used in ${gone.uses.slice(0, 3).map(formatLoc).join(', ')}${others > 0 ? `, and ${others} more` : ''}\n`,
        );
      }
      more(report.blastRadius.stillUsed.length, 12);
    }

    const flows = dataFlowLines(report.dataflowFindings, s.dataflowFindingsCount);
    if (flows) {
      io.out(`\nData Flows:\n${flows}`);
    } else if (s.dataflowScope) {
      io.out(`No data flow was found. ${s.dataflowScope}\n`);
    }
    io.out(notSearchedLines(report.dataflowNotRead, ctx.scrubRoots));

    if (report.soundnessDeltas.length > 0) {
      io.out('\nCompiler Soundness Deltas:\n');
      for (const sd of report.soundnessDeltas.slice(0, 12)) {
        io.out(
          `  [${sd.kind}] ${sd.name} (${formatLoc(sd.loc)}): complete ${String(sd.beforeComplete)} -> ${String(sd.afterComplete)}, open ${sd.beforeOpen} -> ${sd.afterOpen}\n`,
        );
      }
      more(s.soundnessDeltasCount, 12);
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
      more(s.contractDiffsCount, 12);
    }

    if (report.blastRadius.affectedEntrypoints.length > 0) {
      io.out('\nAffected Entrypoints & Shortest Impact Paths:\n');
      for (const ep of report.blastRadius.affectedEntrypoints.slice(0, 8)) {
        const pathStr = ep.shortestPath.map((h) => h.symbolName).join(' -> ');
        io.out(`  ${ep.label} (${formatLoc(ep.loc)}) via ${pathStr}\n`);
      }
      more(s.affectedEntrypointsCount, 8);
    }

    if (report.boundaryTestGaps.length > 0) {
      io.out('\nBoundary Test Gaps:\n');
      for (const gap of report.boundaryTestGaps.slice(0, 8)) {
        io.out(`  ${gap.path}: ${gap.reason} (${formatLoc(gap.loc)})\n`);
      }
      more(s.testGapsCount, 8);
    }
    if (report.uncertainTests.length > 0) {
      io.out('\nTests That Only A Name Points To, So Whether They Cover The File Is Not Known:\n');
      for (const u of report.uncertainTests.slice(0, 8)) io.out(`  ${uncertainTestsText(u)}\n`);
      more(report.uncertainTests.length, 8);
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

    return end();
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
  if (refused('diagnostics', argv, options)) return 2;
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
            ...indexFields(ctx),
            ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
            diagnostics: markUncommitted(report, ctx.overlay),
            ...(driftReport ? { drift: driftReport } : {}),
            ...(packed ? { pack: markUncommitted(packed, ctx.overlay) } : {}),
          },
          ctx.scrubRoots,
        ),
      );
      return 0;
    }

    io.out(
      `Repo Diagnostics: ${ctx.displayLabel} (${commitLabel(report.commit, ctx.overlay)}) | Findings: ${report.summary.totalFindings} (${report.elapsedMs.toFixed(1)} ms)\n`,
    );
    sayPreciseNotes(io.out, ctx);
    if (report.unreferencedExports) {
      const ue = report.unreferencedExports;
      io.out(
        `Unreferenced Exports (soundness-honest): ${ue.provedUnusedCount} proved-unused, ${ue.unprovedCount} unproved (compilerBacked=${ue.compilerBacked}, buildComplete=${ue.compilerBuildComplete})\n`,
      );
      const all = ue.provedUnusedCount + ue.unprovedCount;
      if (ue.items.length < all) io.out(`This report names ${ue.items.length} of these ${all}.\n`);
    }
    // Who asks for one category or for more of each gets all that was asked for.
    const asked = categories !== undefined || argv.some((a) => a.startsWith('--max-per-category'));
    const listed = asked ? report.findings : report.findings.slice(0, 24);
    for (const item of listed) {
      const loc = item.locs[0];
      io.out(
        `  [${item.severity.toUpperCase()}][${item.category}] ${item.title}${loc ? ` (${formatLoc(loc)})` : ''}\n    ${item.detail}\n`,
      );
    }
    const more = report.summary.totalFindings - listed.length;
    if (more > 0) {
      io.out(
        `  ${more} more ${more === 1 ? 'finding is' : 'findings are'} not listed. --category=NAME and --max-per-category=50 list more.\n`,
      );
    }
    const flows = report.dataflowReport?.summary;
    if (flows?.totalFindings === 0) io.out(`  No data flow was found. ${flows.scope}\n`);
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
  if (refused('graph', argv, options)) return 2;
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
              ...indexFields(ctx),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              overview: markUncommitted(overview, ctx.overlay),
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `UnderstandingGraph Overview (Depth ${overview.depth}): ${ctx.displayLabel} (${commitLabel(overview.commit, ctx.overlay)})\n`,
      );
      io.out(
        `Concepts: ${overview.concepts.length} | Subsystems: ${overview.subsystems.length} | Edges: ${overview.edges.length}\n`,
      );
      if (overview.leftOut) io.out(`${overview.leftOut.text}\n`);
      sayPreciseNotes(io.out, ctx);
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
              ...indexFields(ctx),
              expanded: markUncommitted(expanded, ctx.overlay),
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `Expanded ${expanded.kind} ${expanded.nodeId}: ${expanded.label} [${expanded.engineeringIdentity}] (${expanded.elapsedMs.toFixed(2)} ms)\n`,
      );
      sayPreciseNotes(io.out, ctx);
      io.out(
        `Soundness: ${expanded.soundness.backend} (buildComplete=${expanded.soundness.buildComplete}, openSites=${expanded.soundness.openSites})\n`,
      );
      const declsIn = (path: string): number =>
        ctx.symbols.declsOfFile(path).filter((d) => !d.local).length;
      const childFiles = expanded.childFiles ?? [];
      for (const f of childFiles.slice(0, SHOWN)) {
        io.out(`  file ${f.path} (${f.lines} lines, ${declsIn(f.path)} decls)\n`);
      }
      io.out(notShown(expanded.totalChildFiles ?? childFiles.length, SHOWN, 'file'));
      for (const d of (expanded.declarations ?? []).slice(0, SHOWN)) {
        io.out(`  decl ${d.kind} ${d.qualified} (${formatLoc(d.loc)})\n`);
      }
      if (expanded.kind === 'file') io.out(notShown(declsIn(expanded.label), SHOWN, 'declaration'));
      return 0;
    } finally {
      ctx.dispose();
    }
  }

  if (sub === 'trace') {
    const targetPath = resolve(cwd, pos[2] ?? '.');
    const symbol = getFlagValue(argv, '--symbol');
    const fileRaw = getFlagValue(argv, '--file');
    const lineRaw = getFlagValue(argv, '--line');
    const contractKey = getFlagValue(argv, '--contract');
    const maxHops = parseIntFlag(argv, '--max-hops', 6, 1, 16);
    if (!symbol && !fileRaw && !contractKey) {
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
      const file = fileInRepo(ctx.repoRoot, fileRaw);
      const named = symbol && file && !lineRaw ? nameInFile(ctx.graph, symbol, file) : undefined;
      if (named && 'error' in named) {
        io.err(`${named.error}\n`);
        return 1;
      }
      const line = named?.line ?? (lineRaw ? Number(lineRaw) : undefined);
      const trace = graphTrace(ctx.graph, {
        ...(symbol && !(file && lineRaw) ? { symbol } : {}),
        ...(file ? { path: file } : {}),
        ...(line ? { line } : {}),
        ...(contractKey ? { contractKey } : {}),
        maxHops,
      });
      if (trace.hops.length === 0) {
        io.err(`${noStartText(ctx.graph, { symbol, path: file, contractKey })}\n`);
        return 1;
      }
      if (json) {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...indexFields(ctx),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              trace: markUncommitted(trace, ctx.overlay),
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `Execution Trace (${trace.soundness.complete ? 'compiler-complete' : `${trace.soundness.backend}, open=${trace.soundness.openSites}`}, ${trace.hops.length} hops):\n`,
      );
      sayPreciseNotes(io.out, ctx);
      for (const note of trace.notes) io.out(`${note}\n`);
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
    const fileRaw = getFlagValue(argv, '--file');
    const lineRaw = getFlagValue(argv, '--line');
    const contractKey = getFlagValue(argv, '--contract');
    const dirRaw = getFlagValue(argv, '--direction') ?? 'reverse';
    if (dirRaw !== 'reverse' && dirRaw !== 'forward' && dirRaw !== 'both') {
      throw new Error('Flag --direction must be reverse, forward, or both.');
    }
    const maxHops = parseIntFlag(argv, '--max-hops', 5, 1, 8);
    if (!symbol && !fileRaw && !contractKey) {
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
      const file = fileInRepo(ctx.repoRoot, fileRaw);
      const named = symbol && file && !lineRaw ? nameInFile(ctx.graph, symbol, file) : undefined;
      if (named && 'error' in named) {
        io.err(`${named.error}\n`);
        return 1;
      }
      const impact = graphImpact(ctx.graph, {
        ...(symbol ? { symbol } : {}),
        ...(file ? { path: file } : {}),
        ...(lineRaw ? { line: Number(lineRaw) } : {}),
        ...(contractKey ? { contractKey } : {}),
        direction: dirRaw,
        maxHops,
      });
      if (impact.seeds.length === 0) {
        io.err(`${noStartText(ctx.graph, { symbol, path: file, contractKey })}\n`);
        return 1;
      }
      if (json) {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...indexFields(ctx),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              impact: markUncommitted(impact, ctx.overlay),
            },
            ctx.scrubRoots,
          ),
        );
        return 0;
      }
      io.out(
        `Transitive Impact (${impact.direction}, maxDepth=${impact.maxDepthReached}, soundness=${impact.soundness.complete ? 'compiler-complete' : `${impact.soundness.backend}, open=${impact.soundness.openSites}`}):\n`,
      );
      // What calls and imports reach comes first. The rest may only share a name with it.
      const reached = new Set([...impact.sureFiles, ...impact.seeds.map((seed) => seed.path)]);
      const sure = impact.affectedFiles.filter((path) => reached.has(path));
      const byName = impact.affectedFiles.filter((path) => !reached.has(path));
      const onlyByName = byName.length > 0 ? ` (${byName.length} by name only)` : '';
      io.out(
        `Affected Files: ${impact.affectedFiles.length}${onlyByName} | Subsystems: ${impact.affectedSubsystems.length} | Entrypoints: ${impact.affectedEntrypointCount}\n`,
      );
      sayPreciseNotes(io.out, ctx);
      const apart = impact.testLikeFiles;
      if (apart.length > 0)
        io.out(
          `Not in this list and not followed: ${apart.length} ${apart.length === 1 ? 'file' : 'files'} with the path of a test, an example or documentation (${firstNames(apart)}).\n`,
        );
      for (const note of impact.notes) io.out(`${note}\n`);
      if (maxHops < 8 && impact.cut.some((c) => c.what === 'steps'))
        io.out('To follow more steps, add --max-hops=8.\n');
      for (const path of sure.slice(0, SHOWN)) io.out(`  ${path}\n`);
      io.out(notShown(sure.length, SHOWN, 'file', '--json has them.'));
      if (byName.length > 0) {
        io.out('By name only. They may use something else that has the same name:\n');
        for (const path of byName.slice(0, SHOWN)) io.out(`  ${path}\n`);
        io.out(notShown(byName.length, SHOWN, 'file', '--json has them.'));
      }
      for (const p of impact.shortestPaths) {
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
  if (refused('explore', argv, options)) return 2;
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
    ...argv.filter((a) => a.startsWith('--') && a !== '--open'),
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
  if (refused('pack', argv, options)) return 2;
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
  if (!query && symbolNames.length === 0 && rawLocs.length === 0) {
    const usage =
      'Usage: npx salidium pack [path] --query=Q | --symbol=NAME | --loc=PATH:START-END [--budget-tokens=N]';
    if (json) writeJson(io, { ok: false, error: usage });
    else io.err(`${usage}\n`);
    return 2;
  }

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

  const notThere = unknownNames(ctx, symbolNames);
  if (notThere.length > 0 && packed.ranges.length === 0) {
    if (json) writeJson(io, { ok: false, error: notThere.join(' ') });
    else io.err(`${notThere.join('\n')}\n`);
    return 1;
  }

  if (json) {
    const pack = markUncommitted(packed, ctx.overlay);
    const notes = notThere.length > 0 ? { notes: notThere } : {};
    writeJson(
      io,
      scrubPayload({ repo: ctx.displayLabel, ...indexFields(ctx), ...notes, pack }, ctx.scrubRoots),
    );
    return 0;
  }
  for (const note of notThere) io.err(`${note}\n`);

  io.out(
    `Context Pack: ${ctx.displayLabel} (${commitLabel(packed.commit, ctx.overlay)}) | ${packed.tokens}/${packed.budgetTokens} tokens | ${packed.ranges.length} slices | deduped=${packed.dedupedLines} lines\n`,
  );
  sayPreciseNotes(io.out, ctx);
  if (packed.text.length > 0) {
    io.out(`${packed.text}\n`);
  } else if (alreadyShown.length > 0) {
    io.out('No new slices remained after budget and already-shown deduplication.\n');
  } else {
    io.out('Salidium found no place for this. Nothing was packed.\n');
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 5. salidium catalog <add|roots|remove|rescan|repos|search|recall>
// ---------------------------------------------------------------------------
/** What an update changed in the catalog, or cannot repair by itself. Not on stdout, for `--json`. */
function sayNoticeOnce(catalog: PortfolioCatalog, io: EngineCliIo): void {
  const notice = catalog.updateNotice();
  if (!notice) return;
  io.err(`${notice}\n\n`);
  catalog.dismissUpdateNotice();
}

/** The folder may be gone from the disk already. */
function realPathOrSame(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export async function runCatalogCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  if (refused('catalog', argv, options)) return 2;
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io = options.io ?? DEFAULT_IO;
  const json = options.json ?? argv.includes('--json');

  const pos = positionalArgs(argv);
  const sub = pos[1] ?? 'repos';
  const scrubRoots = collectScrubRoots(home);

  return withCatalog(home, (catalog) => {
    sayNoticeOnce(catalog, io);
    const sayHeldBack = (count: number | undefined) => {
      if (!count) return;
      io.out(
        `${count} more ${count === 1 ? 'repository is' : 'repositories are'} held back by an NDA lock or a narrower trust zone. See npx salidium catalog roots, and npx salidium catalog rescan for the reasons.\n`,
      );
    };

    if (sub === 'add') {
      const target = pos[2];
      const lock = argv.includes('--nda-lock');
      const unlock = argv.includes('--no-nda-lock');
      if (!target || (lock && unlock)) {
        io.err(
          'Usage: npx salidium catalog add <path> [--trust-zone=personal|oss-reference|client:<id>] [--label=NAME] [--nda-lock | --no-nda-lock] [--widen]\n',
        );
        return 2;
      }
      const trustZone = getFlagValue(argv, '--trust-zone');
      const label = getFlagValue(argv, '--label');
      const report = catalog.addRoot({
        path: resolve(cwd, target),
        ...(trustZone !== undefined ? { trustZone } : {}),
        ...(label ? { label } : {}),
        ...(lock || unlock ? { ndaLock: lock } : {}),
        widen: argv.includes('--widen'),
      });
      if (json) {
        writeJson(io, scrubPayload(report, scrubRoots));
        return 0;
      }
      io.out(
        `Registered catalog root ${report.rootId} (zone=${report.trustZone}${report.ndaLock ? ', NDA lock' : ''}): discovered=${report.discovered}, scanned=${report.scanned}, reused=${report.reused} (${report.scanMs.toFixed(1)} ms)\n`,
      );
      for (const note of report.notes) io.out(`${note}\n`);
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
        io.out(
          `  ${r.rootId}  ${r.label}  zone=${r.trustZone}  repos=${r.repoCount}${r.ndaLock ? '  NDA lock' : ''}\n`,
        );
      }
      return 0;
    }

    if (sub === 'remove') {
      const named = pos[2];
      if (!named) {
        io.err('Usage: npx salidium catalog remove <id or path>\n');
        return 2;
      }
      const folders = catalog.listRoots();
      const rootId = folders.some((folder) => folder.rootId === named)
        ? named
        : folderId(realPathOrSame(resolve(cwd, named)));
      const removal = catalog.removeRoot(rootId);
      const removed = removal !== null;
      const left = removal?.leftBehind ?? [];
      const code = removed && left.length === 0 ? 0 : 1;
      if (json) {
        writeJson(io, { ...removal, rootId: removed ? rootId : named, removed });
        return code;
      }
      if (left.length > 0) io.err(`Not removed: ${left.join('; ')}.\n`);
      if (removal) {
        const one = removal.repositories === 1;
        const what = `Removed catalog root ${rootId} (${removal.label})`;
        io.out(
          removal.repositories === 0
            ? `${what}. No repository left the catalog with it.\n`
            : `${what} with ${one ? 'one repository' : `${removal.repositories} repositories`}${removal.copies > 0 ? `, and the copies of ${one ? 'its' : 'their'} code` : ''}.\n`,
        );
      } else {
        const ids = folders.map((folder) => `${folder.rootId} (${folder.label})`).join(', ');
        io.out(
          `Not in the catalog: ${named}. ${ids ? `Give the path of a folder or its id: ${ids}` : 'The catalog holds no folder.'}\n`,
        );
      }
      for (const note of removal?.notes ?? []) io.out(`${note}\n`);
      return code;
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
        for (const note of r.notes) io.out(`    ${note}\n`);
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
        sayHeldBack(listed.heldBack);
        return 0;
      }
      for (const repo of listed.repos) {
        const topLang =
          Object.entries(repo.languages).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'unknown';
        io.out(
          `  ${repo.catalogId}  ${repo.displayName}  zone=${repo.trustZone}  commit=${(repo.headCommit ?? 'none').slice(0, 8)}  lang=${topLang}\n`,
        );
      }
      sayHeldBack(listed.heldBack);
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
      sayHeldBack(result.heldBack);
      return 0;
    }

    io.err(
      `Unknown catalog subcommand: ${sub}. Expected add, roots, remove, rescan, repos, search, or recall.\n`,
    );
    return 2;
  });
}

// ---------------------------------------------------------------------------
// 6. salidium compare <referenceCatalogId> [activePath]
// ---------------------------------------------------------------------------
export async function runCompareCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  if (refused('compare', argv, options)) return 2;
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
  const { trustZone, allowPersonal, ndaLock } = parseMultiRepoOptions(argv, cwd);

  return withCatalog(home, async (catalog, dirs) => {
    sayNoticeOnce(catalog, io);
    const active = catalog.standingOf(
      resolveVerifiedRepoRoot(activeTarget, collectScrubRoots(home, activeTarget)),
    );
    const policy = workingPolicy(active, {
      ...(trustZone ? { trustZone } : {}),
      allowPersonal,
      ndaLock,
      audit: argv.includes('--audit'),
    });
    const refMeta = catalog.getRepo(referenceCatalogId, policy);
    if (!refMeta) {
      io.err(
        `Reference repository ${referenceCatalogId} is not accessible under the active TrustZone policy.\n`,
      );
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
  });
}

// ---------------------------------------------------------------------------
// 7. salidium tour [path] | --curated=<id> | --url=https://...
// ---------------------------------------------------------------------------
export async function runTourCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  if (refused('tour', argv, options)) return 2;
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
  if (refused('invariants', argv, options)) return 2;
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
      const wanted = extractBaselineInvariants({
        snapshot: ctx.activeSnapshot,
        precise: ctx.afterPrecise,
        ...(prefixes ? { prefixes } : {}),
      });
      // With a rule that is broken from the start, a gate and a hook would stop every change.
      const { results } = verifyInvariants({
        sourceId: ctx.sourceId,
        snapshot: ctx.activeSnapshot,
        symbols: ctx.symbols,
        precise: ctx.afterPrecise,
        sourceLinks: ctx.sourceLinks,
        workspaceLinks: ctx.workspaceLinks,
        rules: wanted,
        ...(prefixes ? { prefixes } : {}),
        scrubRoots: ctx.scrubRoots,
      });
      const leftOut = results.filter((r) => r.status !== 'pass');
      const rules = wanted.filter((rule) => !leftOut.some((r) => r.ruleId === rule.id));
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
              leftOut: leftOut.map((r) => ({ id: r.ruleId, summary: r.summary })),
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
      for (const r of leftOut) {
        io.out(
          `  Left out, because it does not hold now: [${r.severity.toUpperCase()}][${r.kind}] ${r.ruleId}: ${r.summary}\n`,
        );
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
      gate: true,
    });
    try {
      const check = {
        sourceId: ctx.sourceId,
        snapshot: ctx.activeSnapshot,
        symbols: ctx.symbols,
        precise: ctx.afterPrecise,
        sourceLinks: ctx.sourceLinks,
        workspaceLinks: ctx.workspaceLinks,
        ...(prefixes ? { prefixes } : {}),
        scrubRoots: ctx.scrubRoots,
      };
      const found = verifyInvariantsOfChange({
        ...check,
        before: ctx.baseSnapshot,
        ...(customRules ? { extraRules: customRules } : {}),
        rulesNotSeen: rulesNotSeenBut(ctx, invariantsFile),
      });
      const report = found ?? verifyInvariants({ ...check, rules: [] });
      // Without a rule there is nothing that an edit could break.
      const notRead = found
        ? notReadList([
            ...foldersNotThere(prefixes, [ctx.baseSnapshot, ctx.activeSnapshot]),
            ...report.notRead,
            ...notReadIn(ctx.overlay, prefixes),
            ...cutShort(ctx.symbols),
          ])
        : [];
      const status = gateStatus(report.mustFailed > 0, notRead);
      const exitCode = GATE_EXIT_CODES[status];

      if (format === 'sarif') {
        sayPreciseNotes(io.err, ctx);
        writeJson(
          io,
          formatInvariantsSarif(
            { ...report, notRead },
            {
              repoLabel: ctx.displayLabel,
              scrubRoots: ctx.scrubRoots,
              toolVersion: VERSION,
            },
          ),
        );
        return exitCode;
      }
      if (format === 'json') {
        writeJson(
          io,
          scrubPayload(
            {
              repo: ctx.displayLabel,
              ...indexFields(ctx),
              ...(found ? { status, notRead } : {}),
              report: markUncommitted(report, ctx.overlay),
            },
            ctx.scrubRoots,
          ),
        );
        return exitCode;
      }

      io.out(
        `Invariants Check: ${ctx.displayLabel} (${commitLabel(report.commit, ctx.overlay)}) | total=${report.totalRules} pass=${report.passed} fail=${report.failed} mustFailed=${report.mustFailed} unverified=${report.unverified} (${report.elapsedMs.toFixed(1)} ms)${found ? ` | Status: ${status.toUpperCase()}` : ''}\n`,
      );
      if (!found) {
        const empty = readRepoRules(ctx.activeSnapshot).state === 'read';
        io.out(
          `  Nothing was checked: there is no ${empty ? 'rule in ' : ''}${REPO_INVARIANTS_PATH}${empty ? '' : ' here'}.\n`,
        );
      }
      if (report.rulesChange) io.out(`  ${report.rulesChange.text}\n`);
      for (const note of rulesNotes(ctx.activeSnapshot)) io.out(`  ${note}\n`);
      for (const n of notRead) io.out(`  Not checked: ${notReadText(n)}\n`);
      sayPreciseNotes(io.out, ctx);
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
          const found = readRepoRules(ctx.activeSnapshot);
          const rules = found.state === 'read' ? found.rules : [];
          for (const n of rulesNotRead(found)) {
            io.err(`Not checked: ${notReadText(n)}. The recorded number of broken rules is 0.\n`);
          }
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
  if (refused('checkpoint', argv, options)) return 2;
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

    const runtime = await loadPreciseRuntime();
    if (!runtime.compilerInThisVersion) {
      const error = nothingToBuildText('not-in-this-version');
      if (json) writeJson(io, { ok: false, failure: 'not-in-this-version', error });
      else io.err(`${error}\n`);
      return 1;
    }
    const built = await buildSnapshot({
      repoRoot,
      snapshotsRoot: dirs.snapshotsRoot,
      repoId,
      ...(resolvedCommit ? { commit: resolvedCommit } : {}),
    });
    const snap = openSnapshot(built.dir);
    const cpPath = runtime.repoCheckpointPath(dirs.snapshotsRoot, repoId);
    const pool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1 });
    try {
      const loaded = await runtime.loadOrBuildPrecise(
        snap,
        { timeoutMs: 60_000 },
        { repoKey: repoId, pool, checkpointPath: cpPath },
      );
      if (loaded.failure || !loaded.index) {
        const failure = loaded.failure ?? 'failed';
        const error = nothingToBuildText(failure);
        if (json) writeJson(io, { ok: false, failure, error });
        else io.err(`${error}\n`);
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
      hasCommit: (commit) => resolveGitRefToCommit(repoRoot, commit) !== null,
      requireExactAnalyzer: !allowForeign,
    });
    if (json) {
      writeJson(io, scrubPayload({ repoId, ...outcome }, scrubRoots));
      return outcome.ok ? 0 : 1;
    }
    if (!outcome.ok) {
      const why = outcome.commit
        ? `it is for the commit ${outcome.commit.slice(0, 12)}, which this repository does not have. Name the repository it was made from, or fetch that commit first.`
        : outcome.reason;
      io.err(`SLCP checkpoint import rejected: ${why}\n`);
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
  if (refused('scip', argv, options)) return 2;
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
    if (outcome.notInRepo.count > 0) {
      const { count, first } = outcome.notInRepo;
      io.out(
        scrubPayload(
          `  ${count} of its ${outcome.documentCount} files ${count === 1 ? 'is' : 'are'} not in this repository${first.length > 0 ? ` (${first.join(', ')}${count > first.length ? ` and ${count - first.length} more` : ''})` : ''}. If the index was made in a folder of it, name that folder with --prefix.\n`,
          scrubRoots,
        ),
      );
    }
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
  if (refused('tests', argv, options)) return 2;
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
    const unsure = report.notRead.some(mayHoldCode);
    const reduction =
      s.complete && !unsure ? `${Math.round(s.reductionRatio * 100)}% reduction` : 'not complete';
    io.out(
      `Affected Tests: ${ctx.displayLabel} (${rangeLabel}) | ${s.selectedTestFiles}/${s.totalTestFiles} tests (${s.provedCount} proved, ${s.heuristicCount} heuristic, ${reduction})\n`,
    );
    io.out(notReadLines(report.notRead, ctx.scrubRoots));
    if (unsure) io.out('  So more tests can be affected. To be sure, run all of them.\n');
    sayPreciseNotes(io.out, ctx);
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
      io.out('  Changed entrypoints no affected test was found for:\n');
      for (const u of report.uncoveredEntrypoints) {
        io.out(`    [${u.kind}] ${formatLoc(u.loc)} - ${u.reason}\n`);
      }
    }
    if (report.gaps.length > 0) {
      io.out('  A test can be missing from this list:\n');
      for (const gap of report.gaps) io.out(`    ${gap}\n`);
    }
    if (report.suggestedCommand) {
      io.out(`  Suggested command (not executed): ${report.suggestedCommand}\n`);
    }
    return 0;
  } finally {
    ctx.dispose();
  }
}
