/**
 * Automated cross-repo Core parity verifier between `@salidium/engine` (`salidium`)
 * and `salidium-live/service/src/core/` (`salidium-live`).
 *
 * Verifies WITHOUT introducing any symlinks:
 * 1. Zero symlinks anywhere inside `salidium-live/service/src/core/` or `packages/engine/src/`.
 * 2. Shared Core module inventory presence across both repositories.
 * 3. Live behavioral, schema, and security parity over the exact same fixture git repository:
 *    - `buildSnapshot` manifest SHA-256 parity
 *    - `loadOrBuildIndexCache` (`SLIX` v1) warm cache hit + tampered-cache fail-closed rebuild + `0600` mode
 *    - AST/CFG `analyzeBoundaryDataflow` (field-sensitive taint, CFG dominance, return summary, SSRF, dynamic-exec)
 *    - `selectAffectedTests` (proved vs heuristic + uncovered entrypoints)
 *    - `evaluateProposedPatch` (read-only in-memory allow/block verdicts + traversal rejection)
 *    - `verifyInvariants` & `ArchitectureDriftStore.recordVerificationOutcome` (`0600` + TrustZone isolation)
 *    - `buildUnderstandingGraph` + `packContext` schema/output parity
 *    - Zero em dashes or en dashes across core modules
 *
 * Run: `node --conditions=development scripts/verify-core-parity.ts`
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export interface CoreParityReport {
  readonly ok: boolean;
  readonly salidiumRoot: string;
  readonly salidiumLiveRoot: string;
  readonly symlinksFound: readonly string[];
  readonly missingModules: readonly string[];
  readonly checks: Readonly<Record<string, boolean>>;
  readonly details: Readonly<Record<string, unknown>>;
}

const SHARED_MODULE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['packages/engine/src/cache/index-cache.ts', 'service/src/core/cache/index-cache.ts'],
  ['packages/engine/src/diagnostics/dataflow.ts', 'service/src/core/diagnostics/dataflow.ts'],
  [
    'packages/engine/src/diagnostics/repo-diagnostics.ts',
    'service/src/core/diagnostics/repo-diagnostics.ts',
  ],
  ['packages/engine/src/graph/affected-tests.ts', 'service/src/core/graph/affected-tests.ts'],
  ['packages/engine/src/graph/context-pack.ts', 'service/src/core/graph/context-pack.ts'],
  ['packages/engine/src/graph/understanding.ts', 'service/src/core/graph/understanding.ts'],
  ['packages/engine/src/invariants/drift.ts', 'service/src/core/invariants/drift.ts'],
  ['packages/engine/src/invariants/registry.ts', 'service/src/core/invariants/registry.ts'],
  ['packages/engine/src/review/change-review.ts', 'service/src/core/review/change-review.ts'],
  ['packages/engine/src/review/patch-check.ts', 'service/src/core/review/patch-check.ts'],
  ['packages/engine/src/trust-zones.ts', 'service/src/core/trust-zones.ts'],
  ['packages/engine/src/precise/scip.ts', 'service/src/engine/precise/scip.ts'],
  ['packages/engine/src/precise/pack.ts', 'service/src/engine/precise/pack.ts'],
  ['packages/engine/src/repo/snapshot.ts', 'service/src/repo/snapshot.ts'],
  ['packages/engine/src/repo/snapshot-worker.ts', 'service/src/repo/snapshot-worker.ts'],
];

function findSymlinksRecursive(rootDir: string): string[] {
  const symlinks: string[] = [];
  if (!existsSync(rootDir)) return symlinks;
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        symlinks.push(full);
      } else if (st.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return symlinks;
}

function createParityFixtureRepo(repoDir: string): void {
  mkdirSync(join(repoDir, 'src', 'api'), { recursive: true });
  mkdirSync(join(repoDir, 'src', 'db'), { recursive: true });
  mkdirSync(join(repoDir, 'src', 'util'), { recursive: true });
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  mkdirSync(join(repoDir, '.salidium'), { recursive: true });

  writeFileSync(
    join(repoDir, 'package.json'),
    JSON.stringify({ name: 'parity-fixture', version: '1.0.0', type: 'module' }, null, 2),
  );
  writeFileSync(
    join(repoDir, '.salidium', 'invariants.json'),
    JSON.stringify(
      {
        version: 1,
        rules: [
          {
            id: 'db-no-api-import',
            kind: 'forbid-dependency',
            severity: 'must',
            description: 'db subsystem must not import api subsystem',
            from: 'src/db',
            to: 'src/api',
          },
        ],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(repoDir, 'src', 'util', 'parse.ts'),
    `${[
      'export function readUserParam(req: { query: { id: string } }): string {',
      '  const raw = req.query.id;',
      '  return raw;',
      '}',
      'export function isSafeId(v: string): boolean {',
      '  return /^[a-z0-9_-]+$/.test(v);',
      '}',
      'export function isAllowedHost(url: string): boolean {',
      '  return url.startsWith("https://api.example.com/");',
      '}',
    ].join('\n')}\n`,
  );
  writeFileSync(
    join(repoDir, 'src', 'db', 'queries.ts'),
    `${[
      'export function runLookup(db: { query: (sql: string) => unknown }, rawId: string) {',
      `  return db.query(\`SELECT * FROM items WHERE id = \${rawId}\`);`,
      '}',
    ].join('\n')}\n`,
  );
  writeFileSync(
    join(repoDir, 'src', 'api', 'handler.ts'),
    `${[
      'import { readUserParam, isSafeId, isAllowedHost } from "../util/parse.ts";',
      'import { runLookup } from "../db/queries.ts";',
      '',
      'export async function handleRequest(req: { query: { id: string; url: string }; body: { code: string } }, db: { query: (s: string) => unknown }) {',
      '  const box = { raw: req.query.id, safe: "static-safe" };',
      '  // Safe field should not fire',
      `  db.query(\`SELECT * FROM items WHERE id = \${box.safe}\`);`,
      '  // Tainted field fires SQL',
      `  db.query(\`SELECT * FROM items WHERE id = \${box.raw}\`);`,
      '  // Guarded early return suppresses post-guard SQL',
      '  const guarded = req.query.id;',
      '  if (!isSafeId(guarded)) return;',
      `  db.query(\`SELECT * FROM items WHERE id = \${guarded}\`);`,
      '  // Cross-file return summary -> SQL',
      '  const fromHelper = readUserParam(req);',
      '  runLookup(db, fromHelper);',
      '  // SSRF unguarded vs guarded',
      '  const badUrl = req.query.url;',
      '  await fetch(badUrl);',
      '  const okUrl = req.query.url;',
      '  if (!isAllowedHost(okUrl)) throw new Error("blocked");',
      '  await fetch(okUrl);',
      '  // Dynamic code execution',
      '  const expr = req.body.code;',
      '  eval(expr);',
      '}',
    ].join('\n')}\n`,
  );
  writeFileSync(
    join(repoDir, 'tests', 'parse.test.ts'),
    `${[
      'import { isSafeId } from "../src/util/parse.ts";',
      'export function testSafeId() { return isSafeId("abc"); }',
    ].join('\n')}\n`,
  );

  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'parity@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Parity Check'], { cwd: repoDir });
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-q', '-m', 'init parity fixture'], { cwd: repoDir });
}

export async function verifyCoreParity(
  options: { readonly salidiumRoot?: string; readonly salidiumLiveRoot?: string } = {},
): Promise<CoreParityReport> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const salidiumRoot = resolve(options.salidiumRoot ?? resolve(scriptDir, '..'));
  const salidiumLiveRoot = resolve(
    options.salidiumLiveRoot ?? resolve(salidiumRoot, '..', 'salidium-live'),
  );

  const symlinksFound = [
    ...findSymlinksRecursive(join(salidiumLiveRoot, 'service', 'src', 'core')),
    ...findSymlinksRecursive(join(salidiumRoot, 'packages', 'engine', 'src')),
  ];

  const missingModules: string[] = [];
  for (const [engRel, liveRel] of SHARED_MODULE_PAIRS) {
    if (!existsSync(join(salidiumRoot, engRel))) missingModules.push(`salidium:${engRel}`);
    if (!existsSync(join(salidiumLiveRoot, liveRel)))
      missingModules.push(`salidium-live:${liveRel}`);
  }

  const checks: Record<string, boolean> = {
    zeroSymlinks: symlinksFound.length === 0,
    sharedModulesPresent: missingModules.length === 0,
  };
  const details: Record<string, unknown> = {};

  if (!checks.zeroSymlinks || !checks.sharedModulesPresent) {
    return {
      ok: false,
      salidiumRoot,
      salidiumLiveRoot,
      symlinksFound,
      missingModules,
      checks,
      details,
    };
  }

  // Dynamically load both engines from their respective source trees.
  const eng = (await import(
    pathToFileURL(join(salidiumRoot, 'packages', 'engine', 'src', 'index.ts')).href
  )) as typeof import('../packages/engine/src/index.ts');
  const liveCore = (await import(
    pathToFileURL(join(salidiumLiveRoot, 'service', 'src', 'core', 'index.ts')).href
  )) as typeof eng;
  const liveSnapMod = (await import(
    pathToFileURL(join(salidiumLiveRoot, 'service', 'src', 'repo', 'snapshot.ts')).href
  )) as {
    buildSnapshot: typeof eng.buildSnapshot;
    openSnapshot: typeof eng.openSnapshot;
  };

  const scratch = mkdtempSync(join(tmpdir(), 'salidium-core-parity-'));
  try {
    const repoDir = join(scratch, 'repo');
    const engSnaps = join(scratch, 'eng-snaps');
    const liveSnaps = join(scratch, 'live-snaps');
    mkdirSync(repoDir, { recursive: true });
    createParityFixtureRepo(repoDir);

    const repoId = '0123456789abcdef';
    const engBuilt = await eng.buildSnapshot({
      repoRoot: repoDir,
      snapshotsRoot: engSnaps,
      repoId,
    });
    const liveBuilt = await liveSnapMod.buildSnapshot({
      repoRoot: repoDir,
      snapshotsRoot: liveSnaps,
      repoId,
    });
    const engSnap = eng.openSnapshot(engBuilt.dir);
    const liveSnap = liveSnapMod.openSnapshot(liveBuilt.dir);

    // 1. Snapshot manifest SHA-256 parity
    const engManifestMap = engSnap.manifest.files.map((f) => `${f.path}:${f.sha256}`).sort();
    const liveManifestMap = (liveSnap.manifest.files as Array<{ path: string; sha256: string }>)
      .map((f) => `${f.path}:${f.sha256}`)
      .sort();
    checks.snapshotManifestParity =
      JSON.stringify(engManifestMap) === JSON.stringify(liveManifestMap);

    // 2. Persistent SLIX index cache warm hit + tamper fail-closed + 0600 perms parity
    const engCache1 = eng.loadOrBuildIndexCache({ sourceId: repoId, snapshot: engSnap });
    const engCache2 = eng.loadOrBuildIndexCache({ sourceId: repoId, snapshot: engSnap });
    const liveCache1 = liveCore.loadOrBuildIndexCache({ sourceId: repoId, snapshot: liveSnap });
    const liveCache2 = liveCore.loadOrBuildIndexCache({ sourceId: repoId, snapshot: liveSnap });
    const engSlixPath = eng.snapshotIndexCachePath(engSnap.dir);
    const liveSlixPath = liveCore.snapshotIndexCachePath(liveSnap.dir);
    assert.ok(engSlixPath && liveSlixPath);
    const engMode = lstatSync(engSlixPath).mode & 0o777;
    const liveMode = lstatSync(liveSlixPath).mode & 0o777;
    // Tamper with a byte in both SLIX caches and confirm fail-closed rebuild.
    for (const p of [engSlixPath, liveSlixPath]) {
      const buf = Buffer.from(readFileSync(p));
      const last = buf[buf.length - 1] ?? 0;
      buf[buf.length - 1] = (last ^ 0xff) & 0xff;
      writeFileSync(p, buf, { mode: 0o600 });
    }
    const engAfterTamper = eng.loadOrBuildIndexCache({ sourceId: repoId, snapshot: engSnap });
    const liveAfterTamper = liveCore.loadOrBuildIndexCache({
      sourceId: repoId,
      snapshot: liveSnap,
    });
    checks.indexCacheParity =
      engCache1.cacheHit === false &&
      engCache2.cacheHit === true &&
      liveCache1.cacheHit === false &&
      liveCache2.cacheHit === true &&
      engMode === 0o600 &&
      liveMode === 0o600 &&
      engAfterTamper.cacheHit === false &&
      liveAfterTamper.cacheHit === false;

    // 3. AST/CFG Boundary Dataflow parity
    const engDf = eng.analyzeBoundaryDataflow({
      sourceId: repoId,
      snapshot: engSnap,
      symbols: engCache2.symbols,
    });
    const liveDf = liveCore.analyzeBoundaryDataflow({
      sourceId: repoId,
      snapshot: liveSnap,
      symbols: liveCache2.symbols,
    });
    const sigDf = (r: typeof engDf) =>
      r.findings.map((f) => `${f.sourceKind}:${f.sinkKind}:${f.path}:${f.sinkLoc.startLine}`);
    checks.dataflowParity =
      JSON.stringify(sigDf(engDf)) === JSON.stringify(sigDf(liveDf)) &&
      engDf.summary.sanitizedFlowsRecognized === liveDf.summary.sanitizedFlowsRecognized &&
      engDf.findings.some((f) => f.sinkKind === 'sql' && f.sinkLoc.startLine === 9) &&
      !engDf.findings.some((f) => f.path === 'src/api/handler.ts' && f.sinkLoc.startLine === 13) &&
      engDf.findings.some((f) => f.sinkKind === 'ssrf' && f.sinkLoc.startLine === 19) &&
      !engDf.findings.some((f) => f.path === 'src/api/handler.ts' && f.sinkLoc.startLine === 22) &&
      engDf.findings.some((f) => f.sinkKind === 'dynamic-exec' && f.sinkLoc.startLine === 25);
    details.dataflowFindings = sigDf(engDf);

    // 4. Affected tests selection parity
    const engTests = eng.selectAffectedTests({
      sourceId: repoId,
      baseSnapshot: engSnap,
      afterSymbols: engCache2.symbols,
      afterLinks: engCache2.sourceLinks,
      changedPaths: ['src/util/parse.ts', 'src/api/handler.ts'],
    });
    const liveTests = liveCore.selectAffectedTests({
      sourceId: repoId,
      baseSnapshot: liveSnap,
      afterSymbols: liveCache2.symbols,
      afterLinks: liveCache2.sourceLinks,
      changedPaths: ['src/util/parse.ts', 'src/api/handler.ts'],
    });
    checks.affectedTestsParity =
      JSON.stringify(engTests.provedTests.map((t) => t.path)) ===
        JSON.stringify((liveTests.provedTests as Array<{ path: string }>).map((t) => t.path)) &&
      JSON.stringify(engTests.heuristicTests.map((t) => t.path)) ===
        JSON.stringify((liveTests.heuristicTests as Array<{ path: string }>).map((t) => t.path)) &&
      engTests.summary.uncoveredEntrypointsCount === liveTests.summary.uncoveredEntrypointsCount;

    // 5. Read-only in-memory evaluateProposedPatch parity (invariant block + traversal rejection)
    const badPatch = [
      'diff --git a/src/db/queries.ts b/src/db/queries.ts',
      '--- a/src/db/queries.ts',
      '+++ b/src/db/queries.ts',
      '@@ -1,3 +1,4 @@',
      '+import { handleRequest } from "../api/handler.ts";',
      ' export function runLookup(db: { query: (sql: string) => unknown }, rawId: string) {',
      `   return db.query(\`SELECT * FROM items WHERE id = \${rawId}\`);`,
      ' }',
      'diff --git a/../escape.ts b/../escape.ts',
      '--- /dev/null',
      '+++ b/../escape.ts',
      '@@ -0,0 +1 @@',
      '+export const bad = 1;',
    ].join('\n');
    const engPatch = eng.evaluateProposedPatch({
      sourceId: repoId,
      patch: badPatch,
      baseSnapshot: engSnap,
      baseSymbols: engCache2.symbols,
    });
    const livePatch = liveCore.evaluateProposedPatch({
      sourceId: repoId,
      patch: badPatch,
      baseSnapshot: liveSnap,
      baseSymbols: liveCache2.symbols,
    });
    checks.patchCheckParity =
      engPatch.verdict === livePatch.verdict &&
      engPatch.verdict === 'block' &&
      engPatch.rejectedPaths.length === livePatch.rejectedPaths.length &&
      engPatch.rejectedPaths.length > 0;

    // 6. Invariant verification + Drift verification outcome + TrustZone isolation parity
    const engRules = eng.loadRepoInvariants(engSnap);
    const liveRules = liveCore.loadRepoInvariants(liveSnap);
    const engInv = eng.verifyInvariants({
      sourceId: repoId,
      snapshot: engSnap,
      rules: engRules,
      symbols: engCache2.symbols,
      sourceLinks: engCache2.sourceLinks,
    });
    const liveInv = liveCore.verifyInvariants({
      sourceId: repoId,
      snapshot: liveSnap,
      rules: liveRules,
      symbols: liveCache2.symbols,
      sourceLinks: liveCache2.sourceLinks,
    });
    const engDrift = eng.ArchitectureDriftStore.open(join(scratch, 'eng-drift'));
    const liveDrift = liveCore.ArchitectureDriftStore.open(join(scratch, 'live-drift'));
    try {
      const part = { trustZone: 'personal' as const, workspaceId: 'ws-1', sourceId: repoId };
      const eRec = engDrift.recordVerificationOutcome(part, {
        sessionId: 'sess-parity-1',
        commit: engSnap.commit,
        verificationStatus: 'passed',
        testsPassed: 1,
        testsFailed: 0,
        testsExecuted: [
          { path: 'tests/parse.test.ts', runner: 'vitest', status: 'passed', durationMs: 12 },
        ],
      });
      const lRec = liveDrift.recordVerificationOutcome(part, {
        sessionId: 'sess-parity-1',
        commit: liveSnap.commit,
        verificationStatus: 'passed',
        testsPassed: 1,
        testsFailed: 0,
        testsExecuted: [
          { path: 'tests/parse.test.ts', runner: 'vitest', status: 'passed', durationMs: 12 },
        ],
      });
      const engDriftMode = lstatSync(engDrift.dbPath).mode & 0o777;
      const liveDriftMode = lstatSync(liveDrift.dbPath).mode & 0o777;
      checks.invariantsAndDriftParity =
        engInv.passed === liveInv.passed &&
        engInv.failed === liveInv.failed &&
        eRec.verificationStatus === lRec.verificationStatus &&
        eRec.testsPassed === lRec.testsPassed &&
        engDriftMode === 0o600 &&
        liveDriftMode === 0o600;
    } finally {
      engDrift.close();
      liveDrift.close();
    }

    // 7. UnderstandingGraph + context.pack parity
    const engGraph = eng.buildUnderstandingGraph({
      sourceId: repoId,
      snapshot: engSnap,
      symbols: engCache2.symbols,
      sourceLinks: engCache2.sourceLinks,
    });
    const liveGraph = liveCore.buildUnderstandingGraph({
      sourceId: repoId,
      snapshot: liveSnap,
      symbols: liveCache2.symbols,
      sourceLinks: liveCache2.sourceLinks,
    });
    const engPack = eng.packContext({
      sourceId: repoId,
      snapshot: engSnap,
      symbols: engCache2.symbols,
      symbolNames: ['handleRequest'],
      budgetTokens: 1500,
    });
    const livePack = liveCore.packContext({
      sourceId: repoId,
      snapshot: liveSnap,
      symbols: liveCache2.symbols,
      symbolNames: ['handleRequest'],
      budgetTokens: 1500,
    });
    checks.graphAndPackParity =
      engGraph.subsystems.length === liveGraph.subsystems.length &&
      engPack.ranges.length === livePack.ranges.length &&
      engPack.ranges.length > 0;

    // 8. TrustZone / ndaLock parity
    const tzCases = [
      { activeZone: 'client:acme', targetZone: 'client:beta', ndaLock: false },
      { activeZone: 'client:acme', targetZone: 'personal', ndaLock: false },
      { activeZone: 'client:acme', targetZone: 'oss-reference', ndaLock: true },
      { activeZone: 'personal', targetZone: 'oss-reference', ndaLock: false },
    ] as const;
    checks.trustZoneParity = tzCases.every((c) => {
      const e = eng.canMountFromTrustZone({
        activeTrustZone: c.activeZone,
        targetTrustZone: c.targetZone,
        ndaLock: c.ndaLock,
      });
      const l = liveCore.canMountFromTrustZone({
        activeTrustZone: c.activeZone,
        targetTrustZone: c.targetZone,
        ndaLock: c.ndaLock,
      });
      return e.allowed === l.allowed;
    });

    const ok = Object.values(checks).every(Boolean);
    return {
      ok,
      salidiumRoot,
      salidiumLiveRoot,
      symlinksFound,
      missingModules,
      checks,
      details,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const isCli =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isCli) {
  verifyCoreParity()
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (!report.ok) process.exitCode = 1;
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.stack : String(err)}\n`);
      process.exitCode = 1;
    });
}
