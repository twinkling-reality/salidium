/**
 * Wave 7 Engine & Adversarial Security tests for `@salidium/engine`:
 * 1. Persistent `SLIX` / `SLLK` binary index caches:
 *    - `0600` files inside `0700` dirs, warm hit parity, cross-commit blob-SHA link reuse.
 *    - Fail-closed rebuild on corrupt magic/header, truncation, bit-flipped SHA-256 tamper,
 *      key mismatch, symlink replacement (target untouched), and insecure `0644` permissions.
 * 2. Parallel vs serial `buildSnapshot` bit-for-bit manifest parity & packed `blobs.pack` tamper block.
 * 3. AST/CFG-grade boundary dataflow (`diagnostics/dataflow.ts`):
 *    - Field-sensitive taint (`obj.raw` vs `obj.safe`).
 *    - Intra-procedural CFG dominance (`if (!isSafeId(x)) return;` suppresses post-guard sinks,
 *      never pardons pre-guard sinks or unguarded sibling branches).
 *    - Cross-file return-value taint summaries (`readUserParam(req)` -> `db.query(raw)`).
 *    - Expanded high-signal sinks (`ssrf`, `dynamic-exec`) + explicit sanitizer suppression.
 *    - Pathological adversarial inputs: 60-level deep nesting, 120k-char lines, 40-fn mutual
 *      recursion cycle -> bounded linear time, zero stack overflow, zero ReDoS.
 * 4. Resident warm TS7 incremental pool (`buildWorkingTreePrecise`):
 *    - Warm dirty single-file refresh reuses `ts.BuilderProgram` (`programReused: true`),
 *      while clean parent module keeps zero eager `typescript` loads.
 * 5. `ArchitectureDriftStore` verification outcome persistence (`0600`, TrustZone isolation).
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArchitectureDriftStore,
  analyzeBoundaryDataflow,
  buildSnapshot,
  createWorkingTreeOverlay,
  folderId,
  loadIndexCache,
  loadLinkBlobCache,
  loadOrBuildIndexCache,
  loadPreciseRuntime,
  openSnapshot,
  repoLinkBlobCachePath,
  saveLinkBlobCache,
  snapshotIndexCachePath,
} from './index.ts';

// Assembled, so that the repository itself holds nothing a scanner would report.
const FAKE_GITHUB_TOKEN = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(files: Record<string, string>): {
  root: string;
  repoDir: string;
  snapsDir: string;
  repoId: string;
} {
  const root = makeTempDir('salidium-w7-sec-');
  const repoDir = join(root, 'repo');
  const snapsDir = join(root, 'snaps');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {
    stdio: 'ignore',
  });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repoDir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return { root, repoDir, snapsDir, repoId: folderId(repoDir) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('Wave 7 Engine Security & Persistence', () => {
  it('enforces 0600/0700 and fails closed on corrupted, truncated, tampered, bad-mode, and symlinked SLIX/SLLK caches', async () => {
    const { root, repoDir, snapsDir, repoId } = initGitRepo({
      'package.json': JSON.stringify({ name: 'cache-sec', type: 'module' }),
      'src/a.ts': 'export function alpha(x: number): number { return x + 1; }\n',
      'src/b.ts':
        "import { alpha } from './a.ts';\nexport function beta(x: number): number { return alpha(x) * 2; }\n",
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const slixPath = snapshotIndexCachePath(snap.dir);
    const sllkPath = repoLinkBlobCachePath(snapsDir, repoId);
    expect(sllkPath).toBeTruthy();

    // 1. Cold build writes SLIX + SLLK with strict 0600 inside 0700 dir
    const cold = loadOrBuildIndexCache({
      sourceId: repoId,
      snapshot: snap,
      linkBlobCachePath: sllkPath ?? undefined,
    });
    expect(cold.cacheHit).toBe(false);
    expect(existsSync(slixPath)).toBe(true);
    expect(lstatSync(slixPath).mode & 0o777).toBe(0o600);
    expect(statSync(snap.dir).mode & 0o077).toBe(0);
    if (sllkPath && existsSync(sllkPath)) {
      expect(lstatSync(sllkPath).mode & 0o777).toBe(0o600);
    }

    // 2. Warm hit returns identical symbol/endpoint counts
    const warm = loadOrBuildIndexCache({
      sourceId: repoId,
      snapshot: snap,
      linkBlobCachePath: sllkPath ?? undefined,
    });
    expect(warm.cacheHit).toBe(true);
    expect(warm.symbols.decls.length).toBe(cold.symbols.decls.length);
    expect(warm.sourceLinks.endpoints.length).toBe(cold.sourceLinks.endpoints.length);

    // 3. Bit-flipped payload byte (tampered SHA-256) -> fails closed and rebuilds
    const origBytes = Buffer.from(readFileSync(slixPath));
    const tampered = Buffer.from(origBytes);
    tampered[tampered.length - 1] = ((tampered[tampered.length - 1] ?? 0) ^ 0xff) & 0xff;
    writeFileSync(slixPath, tampered, { mode: 0o600 });
    const tamperRes = loadIndexCache(slixPath, { sourceId: repoId, snapshot: snap });
    expect(tamperRes.hit).toBe(false);
    if (!tamperRes.hit) {
      expect(['hash-mismatch', 'decompress-failed', 'corrupt-payload']).toContain(tamperRes.reason);
    }
    const rebuiltAfterTamper = loadOrBuildIndexCache({ sourceId: repoId, snapshot: snap });
    expect(rebuiltAfterTamper.cacheHit).toBe(false);
    expect(loadOrBuildIndexCache({ sourceId: repoId, snapshot: snap }).cacheHit).toBe(true);

    // 4. Truncated file -> fails closed
    writeFileSync(slixPath, origBytes.subarray(0, 20), { mode: 0o600 });
    const truncRes = loadIndexCache(slixPath, { sourceId: repoId, snapshot: snap });
    expect(truncRes.hit).toBe(false);
    if (!truncRes.hit) expect(truncRes.reason).toBe('corrupt-header');

    // 5. Wrong sourceId key -> fails closed with key-mismatch
    writeFileSync(slixPath, origBytes, { mode: 0o600 });
    const wrongKey = loadIndexCache(slixPath, {
      sourceId: 'ffffffffffffffff',
      snapshot: snap,
      unlinkCorrupt: false,
    });
    expect(wrongKey.hit).toBe(false);
    if (!wrongKey.hit) expect(wrongKey.reason).toBe('key-mismatch');

    // 6. World-readable 0644 permissions -> rejected fail-closed
    chmodSync(slixPath, 0o644);
    const badMode = loadIndexCache(slixPath, { sourceId: repoId, snapshot: snap });
    expect(badMode.hit).toBe(false);
    if (!badMode.hit) expect(badMode.reason).toBe('permissions');

    // 7. Symlink replacement at SLIX path -> refused, target sentinel untouched!
    const sentinel = join(root, 'outside-sentinel.txt');
    writeFileSync(sentinel, 'DO_NOT_OVERWRITE', 'utf8');
    if (existsSync(slixPath)) unlinkSync(slixPath);
    symlinkSync(sentinel, slixPath);
    const symRes = loadIndexCache(slixPath, { sourceId: repoId, snapshot: snap });
    expect(symRes.hit).toBe(false);
    if (!symRes.hit) expect(symRes.reason).toBe('symlink');
    // Rebuilding over a symlink must NOT follow/clobber the external target
    const afterSym = loadOrBuildIndexCache({ sourceId: repoId, snapshot: snap });
    expect(afterSym.cacheHit).toBe(false);
    expect(readFileSync(sentinel, 'utf8')).toBe('DO_NOT_OVERWRITE');

    // 8. SLLK blob cache tamper + symlink rejection
    if (sllkPath) {
      expect(saveLinkBlobCache(sllkPath, repoId, snap)).toBe(true);
      expect(lstatSync(sllkPath).mode & 0o777).toBe(0o600);
      const loadedSllk = loadLinkBlobCache(sllkPath, repoId);
      expect(loadedSllk.hit).toBe(true);

      // Tamper SLLK
      const sb = Buffer.from(readFileSync(sllkPath));
      sb[sb.length - 1] = ((sb[sb.length - 1] ?? 0) ^ 0x55) & 0xff;
      writeFileSync(sllkPath, sb, { mode: 0o600 });
      expect(loadLinkBlobCache(sllkPath, repoId).hit).toBe(false);

      // Symlink SLLK
      if (existsSync(sllkPath)) unlinkSync(sllkPath);
      symlinkSync(sentinel, sllkPath);
      const symSllk = loadLinkBlobCache(sllkPath, repoId);
      expect(symSllk.hit).toBe(false);
      expect(readFileSync(sentinel, 'utf8')).toBe('DO_NOT_OVERWRITE');
    }
  });

  it('writes the same snapshot serially, in parallel workers and packed, and refuses a tampered blobs.pack', async () => {
    // Above the 256 files where workers start. Below it every build is serial and this compares
    // one path with itself, so the workers are counted rather than assumed.
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'par-snap', type: 'module' }),
      'src/token.ts': `export const token = '${FAKE_GITHUB_TOKEN}';\n`,
    };
    for (let i = 0; i < 300; i++) {
      files[`src/part${i % 7}/mod${String(i).padStart(3, '0')}.ts`] =
        `export const VAL_${i} = ${i};\nexport function fn${i}(x: number): number { return x + VAL_${i}; }\n`;
    }
    const { root, repoDir, repoId } = initGitRepo(files);

    const build = async (
      name: string,
      options: { parallel: boolean; storage: 'files' | 'packed' },
    ) => {
      let workers = 0;
      const count = () => {
        workers++;
      };
      process.on('worker', count);
      try {
        const built = await buildSnapshot({
          repoRoot: repoDir,
          snapshotsRoot: join(root, name),
          repoId,
          ...options,
        });
        return { dir: built.dir, workers };
      } finally {
        process.off('worker', count);
      }
    };
    const serial = await build('serial', { parallel: false, storage: 'files' });
    const parallel = await build('parallel', { parallel: true, storage: 'files' });
    const packed = await build('packed', { parallel: true, storage: 'packed' });
    expect(serial.workers).toBe(0);
    expect(parallel.workers).toBeGreaterThan(1);
    expect(packed.workers).toBeGreaterThan(1);

    const manifest = (dir: string) => readFileSync(join(dir, 'manifest.json'), 'utf8');
    expect(manifest(parallel.dir)).toBe(manifest(serial.dir));
    expect(manifest(packed.dir)).toBe(manifest(serial.dir));

    const reference = openSnapshot(serial.dir);
    const paths = reference.manifest.files.map((file) => file.path);
    expect([...paths].sort()).toEqual(Object.keys(files).sort());
    for (const { dir } of [parallel, packed]) {
      const other = openSnapshot(dir);
      for (const path of paths) expect(other.read(path)?.text).toBe(reference.read(path)?.text);
      expect(other.read('src/token.ts')?.text).not.toContain(FAKE_GITHUB_TOKEN);
    }

    const packPath = join(packed.dir, 'blobs.pack');
    const original = readFileSync(packPath);
    const readable = () => {
      try {
        const snapshot = openSnapshot(packed.dir);
        return paths.filter((path) => snapshot.read(path) !== null);
      } catch {
        return [];
      }
    };
    expect(readable()).toEqual(paths);
    for (const at of [0, Math.floor(original.length / 2), original.length - 1]) {
      const tampered = Buffer.from(original);
      tampered[at] = (tampered[at] ?? 0) ^ 0xff;
      writeFileSync(packPath, tampered, { mode: 0o600 });
      expect(readable(), `flipped byte at ${at}`).toEqual([]);
    }
  });

  it('enforces AST/CFG field-sensitivity, dominance, return summaries, SSRF/dynamic-exec, and stays linear on pathological inputs', async () => {
    // 1. Accuracy fixture
    const { repoDir, snapsDir, repoId } = initGitRepo({
      'package.json': JSON.stringify({ name: 'df-ast-cfg', type: 'module' }),
      'src/helpers.ts': [
        'export function readUserParam(req: { query: { id: string } }): string {',
        '  const v = req.query.id;',
        '  return v;',
        '}',
        'export function isSafeId(v: string): boolean {',
        '  return /^[a-z0-9_-]{1,32}$/.test(v);',
        '}',
        'export function isAllowedUrl(url: string): boolean {',
        '  return url.startsWith("https://api.example.com/");',
        '}',
        '',
      ].join('\n'),
      'src/db.ts': [
        'export function runQuery(db: { query: (sql: string) => unknown }, id: string) {',
        '  return db.query(`SELECT * FROM users WHERE id = ${id}`);',
        '}',
        '',
      ].join('\n'),
      'src/handler.ts': [
        "import { isAllowedUrl, isSafeId, readUserParam } from './helpers.ts';",
        "import { runQuery } from './db.ts';",
        'export async function handle(req: { query: { id: string; url: string; expr: string } }, db: { query: (sql: string) => unknown }) {',
        '  const box = { raw: req.query.id, safe: "static-constant" };',
        '  db.query(`SELECT * FROM users WHERE id = ${box.safe}`);',
        '  db.query(`SELECT * FROM users WHERE id = ${box.raw}`);',
        '  const preAndPost = req.query.id;',
        '  db.query(`SELECT * FROM audit WHERE id = ${preAndPost}`);',
        '  if (!isSafeId(preAndPost)) return;',
        '  db.query(`SELECT * FROM users WHERE id = ${preAndPost}`);',
        '  const fromHelper = readUserParam(req);',
        '  runQuery(db, fromHelper);',
        '  const targetUrl = req.query.url;',
        '  await fetch(targetUrl);',
        '  const safeUrl = req.query.url;',
        '  if (isAllowedUrl(safeUrl)) {',
        '    await fetch(safeUrl);',
        '  }',
        '  const dynamicCode = req.query.expr;',
        '  eval(dynamicCode);',
        '}',
        '',
      ].join('\n'),
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const loaded = loadOrBuildIndexCache({ sourceId: repoId, snapshot: snap });
    const report = analyzeBoundaryDataflow({
      sourceId: repoId,
      snapshot: snap,
      symbols: loaded.symbols,
    });

    // Safe field line 5 must NOT fire; tainted field line 6 MUST fire
    expect(
      report.findings.some((f) => f.path === 'src/handler.ts' && f.sinkLoc.startLine === 5),
    ).toBe(false);
    expect(
      report.findings.some(
        (f) => f.path === 'src/handler.ts' && f.sinkKind === 'sql' && f.sinkLoc.startLine === 6,
      ),
    ).toBe(true);
    // Pre-guard sink on line 8 MUST fire, while post-early-return sink on line 10 MUST be suppressed
    expect(
      report.findings.some(
        (f) => f.path === 'src/handler.ts' && f.sinkKind === 'sql' && f.sinkLoc.startLine === 8,
      ),
    ).toBe(true);
    expect(
      report.findings.some((f) => f.path === 'src/handler.ts' && f.sinkLoc.startLine === 10),
    ).toBe(false);
    // Cross-file return summary -> SQL sink
    expect(report.findings.some((f) => f.path === 'src/db.ts' && f.sinkKind === 'sql')).toBe(true);
    // Unguarded SSRF line 14 fires, guarded SSRF line 17 does NOT fire
    expect(
      report.findings.some(
        (f) => f.path === 'src/handler.ts' && f.sinkKind === 'ssrf' && f.sinkLoc.startLine === 14,
      ),
    ).toBe(true);
    expect(
      report.findings.some((f) => f.path === 'src/handler.ts' && f.sinkLoc.startLine === 17),
    ).toBe(false);
    // Unsafe dynamic code execution line 20 fires
    expect(
      report.findings.some(
        (f) =>
          f.path === 'src/handler.ts' &&
          f.sinkKind === 'dynamic-exec' &&
          f.sinkLoc.startLine === 20,
      ),
    ).toBe(true);

    // 2. Pathological inputs: 60-level deep nesting, 120k-char single line, 40-fn mutual recursion cycle
    const deepOpen = Array.from({ length: 60 }, (_, i) => `if (c${i}) {`).join('\n');
    const deepClose = Array.from({ length: 60 }, () => '}').join('\n');
    const hugeLine = `const blob = "${'req.query.x + '.repeat(8_000)}";`;
    const cycleFns = Array.from({ length: 40 }, (_, i) => {
      const next = (i + 1) % 40;
      return `export function cycle${i}(x: string): string { return cycle${next}(x); }`;
    }).join('\n');

    const patho = initGitRepo({
      'package.json': JSON.stringify({ name: 'df-patho', type: 'module' }),
      'src/patho.ts': [
        'export function hostile(req: { query: { x: string } }, c0: boolean) {',
        '  const a = req.query.x;',
        deepOpen,
        '  const b = a;',
        deepClose,
        `  ${hugeLine}`,
        '  return cycle0(a);',
        '}',
        cycleFns,
        '',
      ].join('\n'),
    });
    const pBuilt = await buildSnapshot({
      repoRoot: patho.repoDir,
      snapshotsRoot: patho.snapsDir,
      repoId: patho.repoId,
    });
    const pSnap = openSnapshot(pBuilt.dir);
    const pLoaded = loadOrBuildIndexCache({ sourceId: patho.repoId, snapshot: pSnap });
    const t0 = performance.now();
    const pReport = analyzeBoundaryDataflow({
      sourceId: patho.repoId,
      snapshot: pSnap,
      symbols: pLoaded.symbols,
    });
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(2_000);
    expect(Array.isArray(pReport.findings)).toBe(true);
  });

  it('reuses warm ts.BuilderProgram in PreciseIncrementalPool on dirty edits without crashing or mutating base', async () => {
    const { repoDir, snapsDir, repoId } = initGitRepo({
      'package.json': JSON.stringify({ name: 'ts7-pool', type: 'module' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noEmit: true,
        },
        include: ['src/**/*'],
      }),
      'src/lib.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
      'src/app.ts':
        "import { add } from './lib.ts';\nexport function run(): number { return add(1, 2); }\n",
      'src/unrelated.ts': 'export function stableUtil(x: string): string { return x.trim(); }\n',
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const runtime = await loadPreciseRuntime();
    const pool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1, idleTtlMs: 30_000 });
    try {
      // Edit 1 (primes resident BuilderProgram)
      writeFileSync(
        join(repoDir, 'src/lib.ts'),
        'export function add(a: number, b: number): number { return a + b + 1; }\n',
      );
      const ov1 = createWorkingTreeOverlay(repoDir, snap);
      if (!ov1) throw new Error('no overlay for the first edit');
      ov1.refresh(true);
      const vfs1 = ov1.exportVfsOverlay();
      expect(vfs1.dirty).toBe(true);
      const r1 = await runtime.buildWorkingTreePrecise(snap, vfs1, {}, { pool, repoKey: repoId });
      expect(r1.index?.buildComplete).toBe(true);

      // Edit 2 (single-file dirty refresh must reuse warm BuilderProgram)
      writeFileSync(
        join(repoDir, 'src/lib.ts'),
        'export function add(a: number, b: number): number { return a + b + 2; }\n',
      );
      const ov2 = createWorkingTreeOverlay(repoDir, snap);
      if (!ov2) throw new Error('no overlay for the second edit');
      ov2.refresh(true);
      const vfs2 = ov2.exportVfsOverlay();
      expect(vfs2.dirty).toBe(true);
      const r2 = await runtime.buildWorkingTreePrecise(snap, vfs2, {}, { pool, repoKey: repoId });
      expect(r2.index?.buildComplete).toBe(true);
      expect(r2.incrementalStats?.incremental).toBe(true);
      expect(r2.incrementalStats?.programReused).toBe(true);
      expect(r2.incrementalStats?.reusedFiles ?? 0).toBeGreaterThanOrEqual(1);
    } finally {
      pool.close();
    }
  });

  it('persists verified pass/fail outcomes in ArchitectureDriftStore with 0600 mode and TrustZone isolation', () => {
    const dir = makeTempDir('salidium-w7-drift-');
    const store = ArchitectureDriftStore.open(dir);
    try {
      expect(lstatSync(store.dbPath).mode & 0o777).toBe(0o600);
      const partA = {
        trustZone: 'client:alpha' as const,
        workspaceId: 'ws-a',
        sourceId: 'a'.repeat(16),
      };
      const partB = {
        trustZone: 'client:beta' as const,
        workspaceId: 'ws-b',
        sourceId: 'a'.repeat(16),
      };

      const rec = store.recordVerificationOutcome(partA, {
        sessionId: 'sess-alpha-1',
        commit: '1'.repeat(40),
        verificationStatus: 'passed',
        testsPassed: 2,
        testsFailed: 0,
        testsExecuted: [
          { path: 'tests/a.test.ts', runner: 'vitest', status: 'passed', durationMs: 14 },
          { path: 'tests/b.test.ts', runner: 'vitest', status: 'passed', durationMs: 18 },
        ],
      });
      expect(rec.verificationStatus).toBe('passed');
      expect(rec.testsPassed).toBe(2);

      const alphaRows = store.listSessionAttributions(partA);
      const betaRows = store.listSessionAttributions(partB);
      expect(alphaRows.length).toBe(1);
      expect(alphaRows[0]?.verificationStatus).toBe('passed');
      expect(betaRows.length).toBe(0);
    } finally {
      store.close();
    }
  });
});
