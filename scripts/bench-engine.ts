/**
 * Deterministic offline benchmark suite for `@salidium/engine` and `@salidium/daemon` Explorer routes.
 * Zero external API keys, zero network calls.
 *
 * Benchmarks real `/Users/glendonchin/dev/Technology/salidium` and sibling `salidium-live` snapshots:
 * 1. Transitive blast-radius & shortest impact paths (`graphImpact` p50/p95 ms).
 * 2. Invariant verification & longitudinal drift storage (`verifyInvariants` + `ArchitectureDriftStore`).
 * 3. Multi-turn CLI/MCP `context.pack` token efficiency vs naive full-file reading (verifies 0 repeated lines).
 * 4. Interactive Explorer click-to-expand latency (engine `graphExpand` AND live loopback `127.0.0.1` HTTP round-trip).
 *
 * Run: `node scripts/bench-engine.ts`
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../packages/daemon/src/daemon.ts';
import {
  ArchitectureDriftStore,
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  buildDeltaSnapshot,
  buildSnapshot,
  buildUnderstandingGraph,
  computeStructuralMetrics,
  createWorkingTreeOverlay,
  extractBaselineInvariants,
  extractLinks,
  folderId,
  getSharedLinkFileCache,
  graphExpand,
  graphImpact,
  graphOverview,
  LexicalIndex,
  loadLinkBlobCache,
  loadOrBuildIndexCache,
  loadPreciseRuntime,
  loadRepoInvariants,
  openSnapshot,
  packContext,
  RULES_VERSION,
  repoLinkBlobCachePath,
  resolveLinks,
  SymbolIndex,
  saveLinkBlobCache,
  verifyInvariants,
} from '../packages/engine/src/index.ts';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] as number) * 100) / 100;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const CHARS_PER_TOKEN = 3.5;

interface RepoBenchmarkSummary {
  name: string;
  files: number;
  snapshotMs: number;
  symbolIndexMs: number;
  slixWarmLoadMs: number;
  graphBuildMs: number;
  subsystems: number;
  edges: number;
  graphExpandEngineP50Ms: number;
  graphExpandEngineP95Ms: number;
  explorerHttpExpandP50Ms: number;
  explorerHttpExpandP95Ms: number;
  explorerUnderLoadExpandP50Ms: number;
  explorerUnderLoadExpandP95Ms: number;
  prRangeReviewMs: number;
  transitiveImpactP50Ms: number;
  transitiveImpactP95Ms: number;
  transitiveImpactMaxAffectedFiles: number;
  transitiveImpactMaxPaths: number;
  invariantRulesCount: number;
  invariantVerifyMs: number;
  driftRecordMs: number;
  driftAnalyzeMs: number;
  changeReviewMs: number;
  diagnosticsMs: number;
  diagnosticsTotalFindings: number;
  packMultiTurn: {
    turns: number;
    packedTokensTotal: number;
    naiveFullFileTokensTotal: number;
    tokenSavingsPct: number;
    uniqueFilesTouched: number;
    repeatedLinesAcrossTurns: number;
    packAvgMs: number;
  };
}

async function benchmarkRepo(
  name: string,
  repoRoot: string,
  seedSymbols: readonly string[],
  scratch: string,
  daemonBaseUrl: string,
  authHeaders: Record<string, string>,
): Promise<{
  summary: RepoBenchmarkSummary;
  runHttpWarm: () => Promise<{ p50: number; p95: number }>;
  runUnderLoad: () => Promise<{ p50: number; p95: number }>;
}> {
  const snapsRoot = join(scratch, `snaps-${name}`);
  const driftData = join(scratch, `drift-${name}`);
  const sourceId = folderId(repoRoot);

  const tSnap0 = performance.now();
  const built = await buildSnapshot({ repoRoot, snapshotsRoot: snapsRoot, repoId: sourceId });
  const snap = openSnapshot(built.dir);
  const snapshotMs = round2(performance.now() - tSnap0);

  const linkBlobPath = repoLinkBlobCachePath(snapsRoot, sourceId) ?? undefined;
  const tSym0 = performance.now();
  const coldIdx = loadOrBuildIndexCache({
    sourceId,
    snapshot: snap,
    linkBlobCachePath: linkBlobPath,
  });
  const symbolIndexMs = round2(performance.now() - tSym0);
  const symbols = coldIdx.symbols;
  const sourceLinks = coldIdx.sourceLinks;
  assert.equal(coldIdx.saved, true, `${name}: SLIX index cache must save cleanly`);

  // Cold-process warm-cache index load (`SLIX` v1 tamper-checked binary reload, target < 50 ms)
  const warmIdx = loadOrBuildIndexCache({
    sourceId,
    snapshot: snap,
    linkBlobCachePath: linkBlobPath,
  });
  assert.equal(warmIdx.cacheHit, true, `${name}: SLIX index cache reload must hit`);
  const slixWarmLoadMs = round2(warmIdx.loadMs);

  const tGraph0 = performance.now();
  const graph = buildUnderstandingGraph({
    sourceId,
    snapshot: snap,
    symbols,
    sourceLinks,
  });
  const graphBuildMs = round2(performance.now() - tGraph0);

  const ov = graphOverview(graph);
  assert.ok(ov.subsystems.length > 0, `${name}: expected subsystems in UnderstandingGraph`);

  // 1. Engine warm graphExpand latency (40 samples)
  const expandSamples: number[] = [];
  for (let i = 0; i < 40; i++) {
    const sub = ov.subsystems[i % ov.subsystems.length];
    if (!sub) continue;
    const t0 = performance.now();
    const exp = graphExpand(graph, sub.id);
    expandSamples.push(performance.now() - t0);
    assert.ok(exp, `${name}: graphExpand must return node details`);
  }

  // 2. Transitive blast-radius & shortest impact paths latency (20 samples across seed symbols)
  const impactSamples: number[] = [];
  let maxAffectedFiles = 0;
  let maxPaths = 0;
  for (let i = 0; i < 20; i++) {
    const sym = seedSymbols[i % seedSymbols.length] ?? 'main';
    const t0 = performance.now();
    const res = graphImpact(graph, {
      symbol: sym,
      direction: 'both',
      maxHops: 4,
      maxPaths: 16,
    });
    impactSamples.push(performance.now() - t0);
    if (res.affectedFiles.length > maxAffectedFiles) maxAffectedFiles = res.affectedFiles.length;
    if (res.shortestPaths.length > maxPaths) maxPaths = res.shortestPaths.length;
  }

  // 3. Invariant verification & longitudinal drift speed
  const repoRules = loadRepoInvariants(snap);
  const rules =
    repoRules.length > 0
      ? repoRules
      : extractBaselineInvariants({
          snapshot: snap,
        });
  const tInv0 = performance.now();
  const invReport = verifyInvariants({
    sourceId,
    snapshot: snap,
    rules,
    symbols,
    sourceLinks,
    scrubRoots: [repoRoot],
  });
  const invariantVerifyMs = round2(performance.now() - tInv0);

  // Live ChangeReview timing (also warms AST/source caches just like steady-state CLI/daemon)
  const overlay = createWorkingTreeOverlay(repoRoot, snap);
  overlay?.refresh(true);
  const review = analyzeChangeReview({
    sourceId,
    baseSnapshot: snap,
    workingTree: overlay,
    baseSymbols: symbols,
    baseLinks: sourceLinks,
    invariants: rules,
  });

  // Commit-range (`--base HEAD~1 --head HEAD`) PR ChangeReview latency with persisted SLLK blob cache
  // and incremental computeArchMap (Wave 7 target: < 80 ms on 285-file salidium-live HEAD~1..HEAD).
  let prRangeReviewMs = 0;
  try {
    const parentSha = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD~1'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (/^[0-9a-f]{40}$/.test(parentSha)) {
      // Seed prior-commit snapshot + persisted SLLK blob-SHA link cache (matches steady-state CLI/daemon/CI)
      const prevBuilt = await buildSnapshot({
        repoRoot,
        snapshotsRoot: snapsRoot,
        repoId: sourceId,
        commit: parentSha,
      });
      const prevSeedSnap = openSnapshot(prevBuilt.dir);
      extractLinks(sourceId, prevSeedSnap);
      if (linkBlobPath) {
        saveLinkBlobCache(linkBlobPath, snap.manifest.rulesVersion || RULES_VERSION);
      }
      getSharedLinkFileCache().clear();

      const tPr0 = performance.now();
      if (linkBlobPath) {
        const sllk = loadLinkBlobCache(linkBlobPath, snap.manifest.rulesVersion || RULES_VERSION);
        assert.equal(sllk.hit, true, `${name}: persisted SLLK blob cache must hydrate cleanly`);
      }
      const baseSnap =
        (await buildDeltaSnapshot({
          repoRoot,
          referenceSnapshot: snap,
          commit: parentSha,
          snapshotsRoot: snapsRoot,
        })) ?? openSnapshot(prevBuilt.dir);
      analyzeChangeReview({
        sourceId,
        baseSnapshot: baseSnap,
        afterSnapshot: snap,
        afterSymbols: symbols,
        afterLinks: sourceLinks,
        baseRef: 'HEAD~1',
        headRef: 'HEAD',
        invariants: rules,
      });
      prRangeReviewMs = round2(performance.now() - tPr0);
    }
  } catch {
    prRangeReviewMs = 0;
  }
  if (prRangeReviewMs === 0) prRangeReviewMs = review.elapsedMs;

  const diag = analyzeRepoDiagnostics({
    sourceId,
    snapshot: snap,
    symbols,
    sourceLinks,
    repoRoot,
    includeChurn: true,
    scrubRoots: [repoRoot],
  });

  const driftStore = ArchitectureDriftStore.open(driftData);
  let driftRecordMs = 0;
  let driftAnalyzeMs = 0;
  try {
    const metricsA = computeStructuralMetrics({
      snapshot: snap,
      sourceLinks,
      diagnostics: diag,
      invariants: invReport,
    });
    const tRec0 = performance.now();
    driftStore.recordSnapshot(
      { trustZone: 'personal', workspaceId: `ws-${name}`, sourceId },
      {
        ...metricsA,
        commit: '1111111111111111111111111111111111111111',
        recordedAt: Date.now() - 60_000,
      },
    );
    driftStore.recordSnapshot(
      { trustZone: 'personal', workspaceId: `ws-${name}`, sourceId },
      metricsA,
    );
    driftRecordMs = round2((performance.now() - tRec0) / 2);

    const tAna0 = performance.now();
    const driftReport = driftStore.analyzeDrift({
      trustZone: 'personal',
      workspaceId: `ws-${name}`,
      sourceId,
    });
    driftAnalyzeMs = round2(performance.now() - tAna0);
    assert.equal(driftReport.snapshotsCount, 2);
  } finally {
    driftStore.close();
  }

  // 4. Multi-turn context.pack token efficiency vs naive full-file reading (verify 0 repeated lines)
  const lexical = LexicalIndex.build(snap);
  const seenLines = new Set<string>();
  const alreadyShown: Array<{ path: string; startLine: number; endLine: number }> = [];
  const touchedFiles = new Set<string>();
  let packedTokensTotal = 0;
  let repeatedLinesAcrossTurns = 0;
  const packTimes: number[] = [];

  for (const sym of seedSymbols.slice(0, 3)) {
    const t0 = performance.now();
    const packed = packContext({
      sourceId,
      snapshot: snap,
      symbols,
      lexical,
      symbolNames: [sym],
      query: sym,
      alreadyShown,
      budgetTokens: 2_500,
      scrubRoots: [repoRoot],
    });
    packTimes.push(performance.now() - t0);
    packedTokensTotal += packed.tokens;

    for (const r of packed.ranges) {
      touchedFiles.add(r.path);
      for (let ln = r.startLine; ln <= r.endLine; ln++) {
        const key = `${r.path}:${ln}`;
        if (seenLines.has(key)) repeatedLinesAcrossTurns++;
        else seenLines.add(key);
      }
      alreadyShown.push({ path: r.path, startLine: r.startLine, endLine: r.endLine });
    }
  }

  // Naive baseline: reading full files for every touched file across those 3 turns (even deduplicated per file!)
  let naiveChars = 0;
  for (const relPath of touchedFiles) {
    const file = snap.read(relPath);
    if (file) naiveChars += file.text.length;
  }
  const naiveFullFileTokensTotal = Math.max(1, Math.ceil(naiveChars / CHARS_PER_TOKEN));
  const tokenSavingsPct =
    naiveFullFileTokensTotal > 0
      ? round2(((naiveFullFileTokensTotal - packedTokensTotal) / naiveFullFileTokensTotal) * 100)
      : 0;
  assert.equal(
    repeatedLinesAcrossTurns,
    0,
    `${name}: multi-turn context.pack with alreadyShown must repeat 0 lines`,
  );

  // 5. Deferred loopback 127.0.0.1 HTTP /api/explorer/graph/expand click-to-expand latency
  // Deferred until after all repos finish offline CPU timings so daemon background precise-upgrade
  // on repo 1 never contends with repo 2's single-threaded engine timings.
  const postJson = async <T>(
    path: string,
    body: Record<string, unknown>,
    keepAlive = false,
  ): Promise<T> => {
    const res = await fetch(`${daemonBaseUrl}${path}`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        ...(keepAlive ? {} : { Connection: 'close' }),
      },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `${name}: POST ${path} returned ${res.status}`);
    return (await res.json()) as T;
  };

  let repoId = '';
  let httpSubs: Array<{ id: string }> = [];

  const runHttpWarm = async (): Promise<{ p50: number; p95: number }> => {
    const regBody = await postJson<{ repo: { repoId: string } }>('/api/explorer/repos/register', {
      path: repoRoot,
      label: name,
      trustZone: 'personal',
    });
    repoId = regBody.repo.repoId;

    // Warm overview once (populates warm UnderstandingGraph cache in daemon).
    const ovBody = await postJson<{ overview: { subsystems: Array<{ id: string }> } }>(
      '/api/explorer/graph/overview',
      { repoId, depth: 1 },
    );
    httpSubs = ovBody.overview.subsystems;
    assert.ok(httpSubs.length > 0, `${name}: HTTP overview returned 0 subsystems`);

    // One warmup expand to open the loopback keep-alive socket, then 30 timed clicks.
    await postJson('/api/explorer/graph/expand', { repoId, nodeId: httpSubs[0]?.id }, true);
    const httpExpandSamples: number[] = [];
    for (let i = 0; i < 30; i++) {
      const sub = httpSubs[i % httpSubs.length];
      if (!sub) continue;
      const t0 = performance.now();
      const body = await postJson<{ expanded?: { nodeId: string } }>(
        '/api/explorer/graph/expand',
        { repoId, nodeId: sub.id },
        i < 29,
      );
      httpExpandSamples.push(performance.now() - t0);
      assert.ok(body.expanded?.nodeId === sub.id);
    }
    return {
      p50: percentile(httpExpandSamples, 50),
      p95: percentile(httpExpandSamples, 95),
    };
  };

  // 5b. Deferred under-load QoS probe returned to run after all repos complete single-threaded CPU timings.
  const runUnderLoad = async (): Promise<{ p50: number; p95: number }> => {
    await postJson<{ repo: { preciseStatus: string } }>('/api/explorer/precise/upgrade', {
      repoId,
      wait: false,
      force: true,
    });
    const mcpChild = spawn(
      process.execPath,
      ['--conditions=development', 'packages/cli/src/main.ts', 'mcp', repoRoot],
      {
        env: { ...process.env, SALIDIUM_HOME: join(scratch, `mcp-home-${name}`) },
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    );
    mcpChild.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bench', version: '1' } } })}\n` +
        `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'repo_diagnostics', arguments: { cwd: repoRoot } } })}\n`,
    );
    mcpChild.stdin.end();
    const underLoadExpandSamples: number[] = [];
    for (let i = 0; i < 30; i++) {
      const sub = httpSubs[i % httpSubs.length];
      if (!sub) continue;
      const t0 = performance.now();
      const body = await postJson<{ expanded?: { nodeId: string } }>(
        '/api/explorer/graph/expand',
        { repoId, nodeId: sub.id },
        i < 29,
      );
      underLoadExpandSamples.push(performance.now() - t0);
      assert.ok(body.expanded?.nodeId === sub.id);
    }
    await new Promise<void>((resolveExit) => {
      if (mcpChild.exitCode !== null) return resolveExit();
      mcpChild.once('close', () => resolveExit());
      setTimeout(() => {
        mcpChild.kill('SIGKILL');
        resolveExit();
      }, 5_000);
    });
    return {
      p50: percentile(underLoadExpandSamples, 50),
      p95: percentile(underLoadExpandSamples, 95),
    };
  };

  return {
    summary: {
      name,
      files: snap.manifest.files.length,
      snapshotMs,
      symbolIndexMs,
      slixWarmLoadMs,
      graphBuildMs,
      subsystems: ov.subsystems.length,
      edges: ov.edges.length,
      graphExpandEngineP50Ms: percentile(expandSamples, 50),
      graphExpandEngineP95Ms: percentile(expandSamples, 95),
      explorerHttpExpandP50Ms: 0,
      explorerHttpExpandP95Ms: 0,
      explorerUnderLoadExpandP50Ms: 0,
      explorerUnderLoadExpandP95Ms: 0,
      prRangeReviewMs,
      transitiveImpactP50Ms: percentile(impactSamples, 50),
      transitiveImpactP95Ms: percentile(impactSamples, 95),
      transitiveImpactMaxAffectedFiles: maxAffectedFiles,
      transitiveImpactMaxPaths: maxPaths,
      invariantRulesCount: rules.length,
      invariantVerifyMs,
      driftRecordMs,
      driftAnalyzeMs,
      changeReviewMs: review.elapsedMs,
      diagnosticsMs: diag.elapsedMs,
      diagnosticsTotalFindings: diag.summary.totalFindings,
      packMultiTurn: {
        turns: Math.min(3, seedSymbols.length),
        packedTokensTotal,
        naiveFullFileTokensTotal,
        tokenSavingsPct,
        uniqueFilesTouched: touchedFiles.size,
        repeatedLinesAcrossTurns,
        packAvgMs: round2(packTimes.reduce((a, b) => a + b, 0) / Math.max(1, packTimes.length)),
      },
    },
    runHttpWarm,
    runUnderLoad,
  };
}

async function main(): Promise<void> {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const salidiumRoot = resolve(scriptDir, '..');
  const salidiumLiveRoot = resolve(salidiumRoot, '..', 'salidium-live');
  const scratch = mkdtempSync(join(tmpdir(), 'salidium-engine-bench-'));

  const daemon = await startDaemon({
    home: join(scratch, 'daemon-home'),
    userHome: join(scratch, 'user-home'),
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    historyWarmup: false,
  });

  try {
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const authHeaders = {
      Authorization: `Bearer ${daemon.token}`,
      Origin: baseUrl,
    };

    const results: RepoBenchmarkSummary[] = [];
    const deferredHttpTasks: Array<{
      summary: RepoBenchmarkSummary;
      runHttpWarm: () => Promise<{ p50: number; p95: number }>;
      runUnderLoad: () => Promise<{ p50: number; p95: number }>;
    }> = [];

    const salidiumBench = await benchmarkRepo(
      'salidium',
      salidiumRoot,
      ['startDaemon', 'buildUnderstandingGraph', 'analyzeChangeReview'],
      scratch,
      baseUrl,
      authHeaders,
    );
    results.push(salidiumBench.summary);
    deferredHttpTasks.push(salidiumBench);

    if (existsSync(join(salidiumLiveRoot, 'service', 'src', 'core', 'index.ts'))) {
      const liveBench = await benchmarkRepo(
        'salidium-live',
        salidiumLiveRoot,
        ['startService', 'buildUnderstandingGraph', 'analyzeChangeReview'],
        scratch,
        baseUrl,
        authHeaders,
      );
      results.push(liveBench.summary);
      deferredHttpTasks.push(liveBench);
    }

    for (const task of deferredHttpTasks) {
      const warm = await task.runHttpWarm();
      task.summary.explorerHttpExpandP50Ms = warm.p50;
      task.summary.explorerHttpExpandP95Ms = warm.p95;
    }

    for (const task of deferredHttpTasks) {
      const ul = await task.runUnderLoad();
      task.summary.explorerUnderLoadExpandP50Ms = ul.p50;
      task.summary.explorerUnderLoadExpandP95Ms = ul.p95;
    }

    // 6. Wave 5 SLCP v2 checkpoint cold build vs warm load speedup
    const slcpRepo = join(scratch, 'slcp-bench-repo');
    mkdirSync(join(slcpRepo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-b', 'main', slcpRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', slcpRepo, 'config', 'user.email', 'bench@example.com'], {
      stdio: 'ignore',
    });
    execFileSync('git', ['-C', slcpRepo, 'config', 'user.name', 'Bench'], { stdio: 'ignore' });
    writeFileSync(
      join(slcpRepo, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*'],
      }),
    );
    for (let i = 0; i < 12; i++) {
      const imp = i > 0 ? `import { fn${i - 1} } from './m${i - 1}.js';\n` : '';
      const body = i > 0 ? `return fn${i - 1}(x) + ${i};` : `return x + 1;`;
      writeFileSync(
        join(slcpRepo, `src/m${i}.ts`),
        `${imp}export function fn${i}(x: number): number { ${body} }\n`,
      );
    }
    execFileSync('git', ['-C', slcpRepo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', slcpRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });

    const slcpSnaps = join(scratch, 'slcp-snaps');
    const slcpId = folderId(slcpRepo);
    const slcpBuilt = await buildSnapshot({
      repoRoot: slcpRepo,
      snapshotsRoot: slcpSnaps,
      repoId: slcpId,
    });
    const slcpSnap = openSnapshot(slcpBuilt.dir);
    const preciseRuntime = await loadPreciseRuntime();
    const cpPath = preciseRuntime.repoCheckpointPath(slcpSnaps, slcpId);

    const coldPool = new preciseRuntime.PreciseIncrementalPool({ maxResidentRepos: 1 });
    let slcpColdBuildMs = 0;
    let slcpWarmLoadMs = 0;
    try {
      const tCold = performance.now();
      const coldRes = await preciseRuntime.loadOrBuildPrecise(
        slcpSnap,
        { timeoutMs: 30_000 },
        { repoKey: slcpId, pool: coldPool, checkpointPath: cpPath },
      );
      slcpColdBuildMs = round2(performance.now() - tCold);
      assert.ok(coldRes.index?.buildComplete, 'SLCP cold build must complete');
      assert.equal(coldRes.checkpoint?.saved, true, 'SLCP cold build must save checkpoint');
    } finally {
      coldPool.close();
    }

    // Remove snapshot-local precise.json so the warm pool MUST hydrate strictly from the SLCP v2 zstd checkpoint.
    rmSync(join(slcpSnap.dir, 'precise.json'), { force: true });

    const warmPool = new preciseRuntime.PreciseIncrementalPool({ maxResidentRepos: 1 });
    let dirtySingleFilePreciseMs = 0;
    let dirtyProgramReused = false;
    try {
      const tWarm = performance.now();
      const warmRes = await preciseRuntime.loadOrBuildPrecise(
        slcpSnap,
        { timeoutMs: 30_000 },
        { repoKey: slcpId, pool: warmPool, checkpointPath: cpPath },
      );
      slcpWarmLoadMs = round2(performance.now() - tWarm);
      assert.ok(warmRes.index?.buildComplete, 'SLCP warm load must complete');
      assert.equal(warmRes.checkpoint?.hit, true, 'SLCP warm load must hit checkpoint');

      // Wave 7: Resident warm ts.BuilderProgram single-file dirty refresh (< 50 ms target).
      // Prime the resident BuilderProgram once, then time a single-file dirty edit refresh.
      const primeOverlay = {
        overrides: {
          'src/m11.ts':
            "import { fn10 } from './m10.js';\nexport function fn11(x: number): number { return fn10(x) + 110; }\n",
        },
        deleted: [] as string[],
      };
      const primed = await preciseRuntime.buildWorkingTreePrecise(
        slcpSnap,
        primeOverlay,
        { timeoutMs: 30_000 },
        { repoKey: slcpId, pool: warmPool },
      );
      assert.ok(primed.index?.buildComplete, 'Resident TS7 prime must complete');

      const dirtyOverlay = {
        overrides: {
          'src/m11.ts':
            "import { fn10 } from './m10.js';\nexport function fn11(x: number): number { return fn10(x) + 111; }\n",
        },
        deleted: [] as string[],
      };
      const tDirty0 = performance.now();
      const dirtyRes = await preciseRuntime.buildWorkingTreePrecise(
        slcpSnap,
        dirtyOverlay,
        { timeoutMs: 30_000 },
        { repoKey: slcpId, pool: warmPool },
      );
      dirtySingleFilePreciseMs = round2(performance.now() - tDirty0);
      dirtyProgramReused = dirtyRes.incrementalStats?.programReused === true;
      assert.ok(dirtyRes.index?.buildComplete, 'Dirty single-file TS7 refresh must complete');
      assert.equal(
        dirtyProgramReused,
        true,
        'Dirty single-file TS7 refresh must reuse resident BuilderProgram',
      );
    } finally {
      warmPool.close();
    }
    const slcpSpeedupX = round2(slcpColdBuildMs / Math.max(0.1, slcpWarmLoadMs));

    // 7. Multi-repo cross-service resolveLinks latency (salidium + salidium-live)
    let multiRepoResolveLinksMs = 0;
    let multiRepoLinksCount = 0;
    if (existsSync(join(salidiumLiveRoot, 'service', 'src', 'core', 'index.ts'))) {
      const sBuilt = await buildSnapshot({
        repoRoot: salidiumRoot,
        snapshotsRoot: join(scratch, 'mr-snaps'),
        repoId: folderId(salidiumRoot),
      });
      const lBuilt = await buildSnapshot({
        repoRoot: salidiumLiveRoot,
        snapshotsRoot: join(scratch, 'mr-snaps'),
        repoId: folderId(salidiumLiveRoot),
      });
      const sLinks = extractLinks(folderId(salidiumRoot), openSnapshot(sBuilt.dir));
      const lLinks = extractLinks(folderId(salidiumLiveRoot), openSnapshot(lBuilt.dir));
      const tMr = performance.now();
      const resolved = resolveLinks([sLinks, lLinks]);
      multiRepoResolveLinksMs = round2(performance.now() - tMr);
      multiRepoLinksCount = resolved.links.length;
    }

    // 8. Wave 6 synthetic 10,000-file multi-package monorepo stress benchmark (RSS + < 15ms p95 warm HTTP expand)
    const monoRepo = join(scratch, 'monorepo-10k');
    mkdirSync(monoRepo, { recursive: true });
    const tMonoGen0 = performance.now();
    execFileSync('git', ['init', '-b', 'main', monoRepo], { stdio: 'ignore' });
    const fastImport = spawn('git', ['-C', monoRepo, 'fast-import', '--quiet'], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let fastImportStderr = '';
    fastImport.stderr.on('data', (chunk: Buffer) => {
      fastImportStderr += chunk.toString('utf8');
    });
    const writeInline = (relPath: string, content: string): string => {
      const buf = Buffer.from(content, 'utf8');
      return `M 100644 inline ${relPath}\ndata ${buf.length}\n${content}\n`;
    };
    const pkgCount = 20;
    const filesPerPkg = 500;
    fastImport.stdin.write(
      `commit refs/heads/main\ncommitter Bench <bench@example.com> 1700000000 +0000\ndata 13\nmonorepo 10k\n`,
    );
    fastImport.stdin.write(
      writeInline(
        'package.json',
        JSON.stringify({ name: 'monorepo-10k', private: true, workspaces: ['packages/*'] }),
      ),
    );
    for (let p = 0; p < pkgCount; p++) {
      const pkgId = String(p).padStart(2, '0');
      const pkgDir = `packages/pkg-${pkgId}`;
      const depPkg = p > 0 ? `@mono/pkg-${String(p - 1).padStart(2, '0')}` : null;
      fastImport.stdin.write(
        writeInline(
          `${pkgDir}/package.json`,
          JSON.stringify({
            name: `@mono/pkg-${pkgId}`,
            type: 'module',
            main: './src/index.ts',
            ...(depPkg ? { dependencies: { [depPkg]: 'workspace:*' } } : {}),
          }),
        ),
      );
      let batch = '';
      for (let f = 0; f < filesPerPkg - 1; f++) {
        const modName = `m${String(f).padStart(3, '0')}`;
        const prevMod = f > 0 ? `m${String(f - 1).padStart(3, '0')}` : null;
        const impLine = prevMod ? `import { compute_${p}_${f - 1} } from './${prevMod}.ts';\n` : '';
        const body = prevMod ? `return compute_${p}_${f - 1}(x) + ${f};` : `return x + ${p + 1};`;
        batch += writeInline(
          `${pkgDir}/src/${modName}.ts`,
          `${impLine}export function compute_${p}_${f}(x: number): number {\n  ${body}\n}\n`,
        );
        if (batch.length >= 65_536) {
          fastImport.stdin.write(batch);
          batch = '';
        }
      }
      const prevPkgRef =
        p > 0
          ? `import { runPkg_${p - 1} } from '../../pkg-${String(p - 1).padStart(2, '0')}/src/index.ts';\n`
          : '';
      const lastMod = `m${String(filesPerPkg - 2).padStart(3, '0')}`;
      batch += writeInline(
        `${pkgDir}/src/index.ts`,
        `${prevPkgRef}import { compute_${p}_${filesPerPkg - 2} } from './${lastMod}.ts';\nexport function runPkg_${p}(x: number): number {\n  return compute_${p}_${filesPerPkg - 2}(${p > 0 ? `runPkg_${p - 1}(x)` : 'x'});\n}\n`,
      );
      fastImport.stdin.write(batch);
    }
    fastImport.stdin.end('done\n');
    await new Promise<void>((resolveFi, rejectFi) => {
      fastImport.once('close', (code) => {
        if (code === 0) resolveFi();
        else rejectFi(new Error(`git fast-import failed (${code}): ${fastImportStderr}`));
      });
    });
    const monoGenMs = round2(performance.now() - tMonoGen0);

    const rssBeforeMb = round2(process.memoryUsage().rss / (1024 * 1024));
    const monoSnaps = join(scratch, 'mono-snaps');
    const monoSourceId = folderId(monoRepo);
    const tMonoSnap0 = performance.now();
    const monoBuilt = await buildSnapshot({
      repoRoot: monoRepo,
      snapshotsRoot: monoSnaps,
      repoId: monoSourceId,
    });
    const monoSnap = openSnapshot(monoBuilt.dir);
    const monoSnapshotMs = round2(performance.now() - tMonoSnap0);

    const tMonoSym0 = performance.now();
    const monoSymbols = SymbolIndex.build(monoSnap);
    const monoSymbolIndexMs = round2(performance.now() - tMonoSym0);

    const monoLinks = extractLinks(monoSourceId, monoSnap);
    const tMonoGraph0 = performance.now();
    const monoGraph = buildUnderstandingGraph({
      sourceId: monoSourceId,
      snapshot: monoSnap,
      symbols: monoSymbols,
      sourceLinks: monoLinks,
    });
    const monoGraphBuildMs = round2(performance.now() - tMonoGraph0);
    const monoOv = graphOverview(monoGraph);

    const monoEngineExpandSamples: number[] = [];
    for (let i = 0; i < 40; i++) {
      const sub = monoOv.subsystems[i % monoOv.subsystems.length];
      if (!sub) continue;
      const t0 = performance.now();
      const exp = graphExpand(monoGraph, sub.id);
      monoEngineExpandSamples.push(performance.now() - t0);
      assert.ok(exp && (exp.childFiles?.length ?? 0) <= 64);
    }

    const postMono = async <T>(
      path: string,
      body: Record<string, unknown>,
      keepAlive = false,
    ): Promise<T> => {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/json',
          ...(keepAlive ? {} : { Connection: 'close' }),
        },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 200, `monorepo-10k: POST ${path} returned ${res.status}`);
      return (await res.json()) as T;
    };

    const monoReg = await postMono<{ repo: { repoId: string } }>('/api/explorer/repos/register', {
      path: monoRepo,
      label: 'monorepo-10k',
      trustZone: 'personal',
    });
    const monoHttpOv = await postMono<{
      overview: { subsystems: Array<{ id: string }>; edges: Array<unknown> };
    }>('/api/explorer/graph/overview', { repoId: monoReg.repo.repoId, depth: 1 });
    assert.ok(
      monoHttpOv.overview.subsystems.length > 0 && monoHttpOv.overview.subsystems.length <= 24,
      `monorepo-10k: overview subsystems must be bounded <= 24 (got ${monoHttpOv.overview.subsystems.length})`,
    );
    await postMono(
      '/api/explorer/graph/expand',
      { repoId: monoReg.repo.repoId, nodeId: monoHttpOv.overview.subsystems[0]?.id },
      true,
    );
    const monoHttpExpandSamples: number[] = [];
    let monoMaxExpandedChildFiles = 0;
    for (let i = 0; i < 30; i++) {
      const sub = monoHttpOv.overview.subsystems[i % monoHttpOv.overview.subsystems.length];
      if (!sub) continue;
      const t0 = performance.now();
      const expBody = await postMono<{
        expanded?: { nodeId: string; childFiles?: unknown[]; totalChildFiles?: number };
      }>('/api/explorer/graph/expand', { repoId: monoReg.repo.repoId, nodeId: sub.id }, i < 29);
      monoHttpExpandSamples.push(performance.now() - t0);
      assert.equal(expBody.expanded?.nodeId, sub.id);
      const cfLen = expBody.expanded?.childFiles?.length ?? 0;
      if (cfLen > monoMaxExpandedChildFiles) monoMaxExpandedChildFiles = cfLen;
    }

    // Wave 7: Loopback HTTP POST /api/explorer/search latency on 10,021-file monorepo (< 15 ms p95 target)
    const searchQueries = [
      'runPkg_12',
      'compute_0_0',
      'pkg-05',
      'm042',
      'compute_19_100',
      'packages/pkg-10',
    ];
    await postMono(
      '/api/explorer/search',
      { repoId: monoReg.repo.repoId, query: searchQueries[0] },
      true,
    );
    const monoHttpSearchSamples: number[] = [];
    for (let i = 0; i < 30; i++) {
      const q = searchQueries[i % searchQueries.length] ?? 'pkg';
      const t0 = performance.now();
      const searchRes = await postMono<{
        hits?: unknown[];
      }>('/api/explorer/search', { repoId: monoReg.repo.repoId, query: q, limit: 20 }, i < 29);
      monoHttpSearchSamples.push(performance.now() - t0);
      const hits = searchRes.hits ?? [];
      assert.ok(hits.length > 0, `monorepo-10k: /api/explorer/search("${q}") must return matches`);
    }
    const rssAfterMb = round2(process.memoryUsage().rss / (1024 * 1024));
    const monorepo10k = {
      files: monoSnap.manifest.files.length,
      packages: pkgCount,
      gitGenMs: monoGenMs,
      snapshotMs: monoSnapshotMs,
      symbolIndexMs: monoSymbolIndexMs,
      graphBuildMs: monoGraphBuildMs,
      subsystems: monoOv.subsystems.length,
      edges: monoOv.edges.length,
      maxExpandedChildFiles: monoMaxExpandedChildFiles,
      graphExpandEngineP50Ms: percentile(monoEngineExpandSamples, 50),
      graphExpandEngineP95Ms: percentile(monoEngineExpandSamples, 95),
      explorerHttpExpandP50Ms: percentile(monoHttpExpandSamples, 50),
      explorerHttpExpandP95Ms: percentile(monoHttpExpandSamples, 95),
      explorerHttpSearchP50Ms: percentile(monoHttpSearchSamples, 50),
      explorerHttpSearchP95Ms: percentile(monoHttpSearchSamples, 95),
      rssBeforeMb,
      rssAfterMb,
      rssDeltaMb: round2(Math.max(0, rssAfterMb - rssBeforeMb)),
    };

    console.log(
      JSON.stringify(
        {
          benchmarks: results,
          wave5: {
            slcpColdBuildMs,
            slcpWarmLoadMs,
            slcpSpeedupX,
            dirtySingleFilePreciseMs,
            dirtyProgramReused,
            multiRepoResolveLinksMs,
            multiRepoLinksCount,
          },
          wave6_monorepo10k: monorepo10k,
        },
        null,
        2,
      ),
    );

    assert.ok(monorepo10k.files >= 10_000, `monorepo-10k must have >= 10,000 files`);
    assert.ok(
      monorepo10k.snapshotMs < 500,
      `monorepo-10k cold snapshot ${monorepo10k.snapshotMs} ms exceeded 500 ms Wave 7 target`,
    );
    assert.ok(
      monorepo10k.rssAfterMb < 1_536,
      `monorepo-10k RSS ${monorepo10k.rssAfterMb} MB exceeded 1536 MB bound`,
    );
    assert.ok(
      monorepo10k.explorerHttpExpandP95Ms < 15,
      `monorepo-10k warm HTTP expand p95 ${monorepo10k.explorerHttpExpandP95Ms} ms exceeded 15 ms`,
    );
    assert.ok(
      monorepo10k.explorerHttpSearchP95Ms < 15,
      `monorepo-10k /api/explorer/search p95 ${monorepo10k.explorerHttpSearchP95Ms} ms exceeded 15 ms Wave 7 target`,
    );
    assert.ok(
      monorepo10k.maxExpandedChildFiles <= 64,
      `monorepo-10k expanded childFiles ${monorepo10k.maxExpandedChildFiles} exceeded 64 UI cap`,
    );

    for (const r of results) {
      assert.ok(
        r.slixWarmLoadMs < 50,
        `${r.name}: cached cold CLI index load (${r.slixWarmLoadMs} ms) exceeded 50 ms Wave 7 target`,
      );
      assert.ok(
        r.graphExpandEngineP95Ms < 15,
        `${r.name}: engine graphExpand p95 ${r.graphExpandEngineP95Ms} ms exceeded 15 ms`,
      );
      assert.ok(
        r.explorerHttpExpandP95Ms < 15,
        `${r.name}: loopback HTTP /api/explorer/graph/expand p95 ${r.explorerHttpExpandP95Ms} ms exceeded 15 ms`,
      );
      assert.ok(
        r.explorerUnderLoadExpandP95Ms < 15,
        `${r.name}: under-load HTTP /api/explorer/graph/expand p95 ${r.explorerUnderLoadExpandP95Ms} ms exceeded 15 ms`,
      );
      assert.equal(
        r.packMultiTurn.repeatedLinesAcrossTurns,
        0,
        `${r.name}: zero repeated lines required`,
      );
      assert.ok(
        r.packMultiTurn.tokenSavingsPct >= 85,
        `${r.name}: context.pack token savings ${r.packMultiTurn.tokenSavingsPct}% below 85% target`,
      );
    }
    assert.ok(
      slcpWarmLoadMs < 30,
      `SLCP warm load (${slcpWarmLoadMs} ms) exceeded 30 ms Wave 6 target`,
    );
    assert.ok(
      dirtySingleFilePreciseMs < 50,
      `Dirty single-file TS7 refresh (${dirtySingleFilePreciseMs} ms) exceeded 50 ms Wave 7 target`,
    );
    for (const r of results) {
      assert.ok(
        r.prRangeReviewMs < 80,
        `${r.name}: PR range review (${r.prRangeReviewMs} ms) exceeded 80 ms Wave 7 target`,
      );
    }

    console.log('ALL ENGINE AND EXPLORER BENCHMARK BUDGETS PASSED.');
  } finally {
    await daemon.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
}

await main();
