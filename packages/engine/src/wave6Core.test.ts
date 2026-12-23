/**
 * Wave 6 Core Engine tests & adversarial security audit for `@salidium/engine`:
 * 1. Polyglot SCIP binary importer (Rust including `app/src-tauri` layout, Python, Go),
 *    PreciseIndex integration, impact.ts, dead-code soundness honesty, and adversarial SCIP inputs.
 * 2. Deterministic boundary dataflow (HTTP/IPC/CLI -> SQL/shell/fs-path/raw-html),
 *    explicit sanitizer recognition, SARIF 2.1.0 output, and ReDoS / call-cycle depth bombs.
 * 3. Minimal affected test selection (`selectAffectedTests`: proved vs heuristic vs uncovered entrypoints).
 * 4. Strictly read-only `evaluateProposedPatch` (`check_patch`) + adversarial diff hardening.
 * 5. `ArchitectureDriftStore` session/turn structural attribution & TrustZone partitioning.
 * 6. Zero `typescript` loads during clean warm SLCP load (verified via subprocess hooks).
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArchitectureDriftStore,
  analyzeBoundaryDataflow,
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  analyzeTransitiveImpact,
  analyzeUnreferencedExports,
  buildSnapshot,
  createWorkingTreeOverlay,
  decodeScipIndex,
  encodeScipIndex,
  evaluateProposedPatch,
  exportConstraints,
  folderId,
  formatChangeReviewMarkdown,
  formatChangeReviewSarif,
  inspectScipFile,
  loadPreciseRuntime,
  openSnapshot,
  readScipFileSafe,
  SCIP_SYMBOL_KIND,
  SCIP_SYMBOL_ROLE,
  type ScipIndex,
  SymbolIndex,
  scipToPreciseFacts,
  selectAffectedTests,
} from './index.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(files: Record<string, string>): {
  repoDir: string;
  snapsDir: string;
  repoId: string;
} {
  const root = makeTempDir('salidium-w6-core-');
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
  return { repoDir, snapsDir, repoId: folderId(repoDir) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('Wave 6 Workstream 2: Sandboxed SCIP Importer & Polyglot Precision', () => {
  it('resolves Rust cross-file calls, trait implementations, and soundness-honest dead code (including src-tauri layout)', async () => {
    const { repoDir, snapsDir, repoId } = initGitRepo({
      'app/src-tauri/src/repo.rs':
        [
          'pub trait RepoStore {',
          '    fn load_state(&self) -> String;',
          '}',
          '',
          'pub struct LocalStore;',
          'impl RepoStore for LocalStore {',
          '    fn load_state(&self) -> String {',
          '        helper_used()',
          '    }',
          '}',
          '',
          'pub fn helper_used() -> String {',
          '    String::from("ok")',
          '}',
          '',
          'pub fn helper_dead() -> String {',
          '    String::from("unused")',
          '}',
          '',
          'pub fn helper_callback() -> String {',
          '    String::from("cb")',
          '}',
        ].join('\n') + '\n',
      'app/src-tauri/src/lib.rs':
        [
          'mod repo;',
          'use repo::{helper_used, helper_callback};',
          '',
          'pub fn boot_app() -> String {',
          '    let _f = helper_callback;',
          '    helper_used()',
          '}',
        ].join('\n') + '\n',
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const symbols = SymbolIndex.build(snap);

    const scipData: ScipIndex = {
      metadata: {
        version: 0,
        toolInfo: { name: 'rust-analyzer', version: '0.3.2000', arguments: ['scip'] },
        projectRoot: 'file:///app/src-tauri',
        textDocumentEncoding: 1,
      },
      documents: [
        {
          relativePath: 'src/repo.rs',
          language: 'rust',
          positionEncoding: 1,
          occurrences: [
            {
              range: [0, 10, 19],
              enclosingRange: [0, 0, 2, 1],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/RepoStore#',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [1, 7, 17],
              enclosingRange: [1, 4, 1, 35],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/RepoStore#load_state().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [4, 11, 21],
              enclosingRange: [4, 0, 4, 22],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/LocalStore#',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [6, 7, 17],
              enclosingRange: [6, 4, 8, 5],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/LocalStore#load_state().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [7, 8, 19],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_used().',
              symbolRoles: 0,
              syntaxKind: 0,
            },
            {
              range: [11, 7, 18],
              enclosingRange: [11, 0, 13, 1],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_used().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [15, 7, 18],
              enclosingRange: [15, 0, 17, 1],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_dead().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [19, 7, 22],
              enclosingRange: [19, 0, 21, 1],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_callback().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/RepoStore#',
              kind: SCIP_SYMBOL_KIND.Trait,
              displayName: 'RepoStore',
              enclosingSymbol: '',
              relationships: [],
            },
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/RepoStore#load_state().',
              kind: SCIP_SYMBOL_KIND.TraitMethod,
              displayName: 'load_state',
              enclosingSymbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/RepoStore#',
              relationships: [],
            },
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/LocalStore#',
              kind: SCIP_SYMBOL_KIND.Struct,
              displayName: 'LocalStore',
              enclosingSymbol: '',
              relationships: [
                {
                  symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/RepoStore#',
                  isReference: true,
                  isImplementation: true,
                  isTypeDefinition: false,
                  isDefinition: false,
                },
              ],
            },
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/LocalStore#load_state().',
              kind: SCIP_SYMBOL_KIND.Method,
              displayName: 'load_state',
              enclosingSymbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/LocalStore#',
              relationships: [
                {
                  symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/RepoStore#load_state().',
                  isReference: true,
                  isImplementation: true,
                  isTypeDefinition: false,
                  isDefinition: false,
                },
              ],
            },
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_used().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'helper_used',
              enclosingSymbol: '',
              relationships: [],
            },
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_dead().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'helper_dead',
              enclosingSymbol: '',
              relationships: [],
            },
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_callback().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'helper_callback',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
        {
          relativePath: 'src/lib.rs',
          language: 'rust',
          positionEncoding: 1,
          occurrences: [
            {
              range: [3, 7, 15],
              enclosingRange: [3, 0, 6, 1],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 boot_app().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [4, 13, 28],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_callback().',
              symbolRoles: 0,
              syntaxKind: 0,
            },
            {
              range: [5, 4, 15],
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 repo/helper_used().',
              symbolRoles: 0,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'rust-analyzer cargo salidium_live 0.1.0 boot_app().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'boot_app',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
      ],
      externalSymbols: [],
    };

    const wire = encodeScipIndex(scipData);
    const decoded = decodeScipIndex(wire);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;

    const converted = scipToPreciseFacts(decoded.index, snap, { pathPrefix: 'app/src-tauri' });
    expect(converted.summary.buildComplete).toBe(true);
    expect(converted.summary.matchedDocuments).toBe(2);
    expect(converted.summary.resolvedCalls).toBe(2);
    expect(converted.summary.implementationLinks).toBe(2);

    const runtime = await loadPreciseRuntime();
    const precise = runtime.PreciseIndex.fromPacked(converted.packed);
    expect(precise.buildComplete).toBe(true);

    // Cross-file compiler-proved callers for helper_used
    const usedDecl = precise.defs('helper_used')[0];
    expect(usedDecl).toBeDefined();
    const usedCallers = precise.callers(usedDecl!.id);
    expect(usedCallers.tier.complete).toBe(true);
    expect(usedCallers.tier.found).toBe(2);
    expect(usedCallers.sites.some((s) => s.path === 'app/src-tauri/src/lib.rs')).toBe(true);

    // Function-pointer reference keeps helper_callback open (used-as-value -> complete: false!)
    const cbDecl = precise.defs('helper_callback')[0];
    expect(cbDecl).toBeDefined();
    const cbCallers = precise.callers(cbDecl!.id);
    expect(cbCallers.tier.complete).toBe(false);
    expect(cbCallers.tier.reasons).toContain('used-as-value');

    // Trait implementation resolution
    const traitDecl = precise.defs('RepoStore')[0];
    expect(traitDecl).toBeDefined();
    const impls = precise.implementations(traitDecl!.id);
    expect(impls.some((i) => i.name === 'LocalStore')).toBe(true);

    // Impact analysis uses compiler backend
    const impact = analyzeTransitiveImpact({
      sourceId: repoId,
      snapshot: snap,
      symbols,
      precise,
      symbol: 'helper_used',
      direction: 'reverse',
    });
    expect(impact.soundness.backend).toBe('compiler');
    expect(impact.affectedFiles).toContain('app/src-tauri/src/lib.rs');

    // Proved-unused dead-code honesty: helper_dead is proved-unused, helper_callback is NOT!
    const deadFull = analyzeUnreferencedExports({
      sourceId: repoId,
      snapshot: snap,
      symbols,
      precise,
    });
    const deadItem = deadFull.items.find((i) => i.name === 'helper_dead');
    expect(deadItem?.status).toBe('proved-unused');
    expect(deadFull.items.find((i) => i.name === 'helper_callback')?.status).not.toBe(
      'proved-unused',
    );

    // Partial SCIP coverage honesty: omit src/lib.rs -> buildComplete MUST become false and dead code stays unproved!
    const partialScip: ScipIndex = {
      ...scipData,
      documents: [scipData.documents[0]!],
    };
    const partialConv = scipToPreciseFacts(partialScip, snap, { pathPrefix: 'app/src-tauri' });
    expect(partialConv.summary.buildComplete).toBe(false);
    expect(partialConv.summary.uncoveredSourceFiles).toBe(1);
    const partialPrecise = runtime.PreciseIndex.fromPacked(partialConv.packed);
    const deadPartial = analyzeUnreferencedExports({
      sourceId: repoId,
      snapshot: snap,
      symbols,
      precise: partialPrecise,
    });
    expect(deadPartial.provedUnusedCount).toBe(0);
    expect(deadPartial.items.find((i) => i.name === 'helper_dead')?.status).toBe('unproved');
  });

  it('resolves Python and Go cross-file compiler graphs through SCIP', async () => {
    const { repoDir, snapsDir, repoId } = initGitRepo({
      'pkg/calc.py': 'def compute_tax(amount):\n    return amount * 2\n',
      'pkg/api.py':
        'from calc import compute_tax\n\ndef handle_order(total):\n    return compute_tax(total)\n',
      'svc/store.go': 'package svc\n\nfunc SaveRecord(v string) string {\n\treturn v\n}\n',
      'svc/handler.go':
        'package svc\n\nfunc HandleSave(v string) string {\n\treturn SaveRecord(v)\n}\n',
    });
    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const symbols = SymbolIndex.build(snap);

    const scip: ScipIndex = {
      metadata: {
        version: 0,
        toolInfo: { name: 'scip-polyglot', version: '1.0.0', arguments: [] },
        projectRoot: 'file:///repo',
        textDocumentEncoding: 1,
      },
      documents: [
        {
          relativePath: 'pkg/calc.py',
          language: 'python',
          positionEncoding: 1,
          occurrences: [
            {
              range: [0, 4, 15],
              enclosingRange: [0, 0, 1, 21],
              symbol: 'scip-python python pkg 0.1.0 calc/compute_tax().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'scip-python python pkg 0.1.0 calc/compute_tax().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'compute_tax',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
        {
          relativePath: 'pkg/api.py',
          language: 'python',
          positionEncoding: 1,
          occurrences: [
            {
              range: [2, 4, 16],
              enclosingRange: [2, 0, 3, 29],
              symbol: 'scip-python python pkg 0.1.0 api/handle_order().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [3, 11, 22],
              symbol: 'scip-python python pkg 0.1.0 calc/compute_tax().',
              symbolRoles: 0,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'scip-python python pkg 0.1.0 api/handle_order().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'handle_order',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
        {
          relativePath: 'svc/store.go',
          language: 'go',
          positionEncoding: 1,
          occurrences: [
            {
              range: [2, 5, 15],
              enclosingRange: [2, 0, 4, 1],
              symbol: 'scip-go gomod example.com/svc v0.1.0 svc/SaveRecord().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'scip-go gomod example.com/svc v0.1.0 svc/SaveRecord().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'SaveRecord',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
        {
          relativePath: 'svc/handler.go',
          language: 'go',
          positionEncoding: 1,
          occurrences: [
            {
              range: [2, 5, 15],
              enclosingRange: [2, 0, 4, 1],
              symbol: 'scip-go gomod example.com/svc v0.1.0 svc/HandleSave().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [3, 8, 18],
              symbol: 'scip-go gomod example.com/svc v0.1.0 svc/SaveRecord().',
              symbolRoles: 0,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'scip-go gomod example.com/svc v0.1.0 svc/HandleSave().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'HandleSave',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
      ],
      externalSymbols: [],
    };

    const conv = scipToPreciseFacts(scip, snap);
    const runtime = await loadPreciseRuntime();
    const precise = runtime.PreciseIndex.fromPacked(conv.packed);
    expect(precise.buildComplete).toBe(true);

    const pyImpact = analyzeTransitiveImpact({
      sourceId: repoId,
      snapshot: snap,
      symbols,
      precise,
      symbol: 'compute_tax',
      direction: 'reverse',
    });
    expect(pyImpact.affectedFiles).toContain('pkg/api.py');
    expect(pyImpact.soundness.backend).toBe('compiler');

    const goImpact = analyzeTransitiveImpact({
      sourceId: repoId,
      snapshot: snap,
      symbols,
      precise,
      symbol: 'SaveRecord',
      direction: 'reverse',
    });
    expect(goImpact.affectedFiles).toContain('svc/handler.go');
    expect(goImpact.soundness.backend).toBe('compiler');
  });

  it('rejects adversarial malformed, oversized, depth-bomb, path-escaping, and symlinked SCIP files', () => {
    // 1. Empty payload
    expect(decodeScipIndex(new Uint8Array(0)).ok).toBe(false);

    // 2. Oversized payload
    const big = new Uint8Array(2048);
    const bigRes = decodeScipIndex(big, { maxBytes: 1024 });
    expect(bigRes.ok).toBe(false);
    if (!bigRes.ok) expect(bigRes.reason).toBe('file-too-large');

    // 3. Varint overflow (> 10 continuation bytes)
    const overflow = new Uint8Array([
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01,
    ]);
    const ovRes = decodeScipIndex(overflow);
    expect(ovRes.ok).toBe(false);
    if (!ovRes.ok) expect(ovRes.reason).toBe('varint-overflow');

    // 4. Deprecated group wire type (wire type 3)
    const groupWire = new Uint8Array([(1 << 3) | 3]);
    const grpRes = decodeScipIndex(groupWire);
    expect(grpRes.ok).toBe(false);
    if (!grpRes.ok) expect(grpRes.reason).toBe('unsupported-wire-type');

    // 5. Truncated length-delimited field
    const trunc = new Uint8Array([(2 << 3) | 2, 50, 0x0a, 0x01, 0x61]);
    const trRes = decodeScipIndex(trunc);
    expect(trRes.ok).toBe(false);
    if (!trRes.ok) expect(trRes.reason).toBe('truncated-length-delimited');

    // 6. Nesting depth cap exceeded
    const tinyDepth = encodeScipIndex({
      metadata: {
        version: 0,
        toolInfo: { name: 'rust-analyzer', version: '1', arguments: [] },
        projectRoot: '',
        textDocumentEncoding: 1,
      },
      documents: [],
      externalSymbols: [],
    });
    const depthRes = decodeScipIndex(tinyDepth, { maxDepth: 1 });
    expect(depthRes.ok).toBe(false);
    if (!depthRes.ok) expect(depthRes.reason).toBe('max-depth-exceeded');

    // 7. Path-escaping Document.relative_path (`../etc/passwd`, `/etc/passwd`, `a\b.rs`)
    for (const evilPath of ['../etc/passwd', '/etc/passwd', 'src\\evil.rs', 'src/../secret.rs']) {
      const evilBytes = encodeScipIndex({
        metadata: {
          version: 0,
          toolInfo: { name: 'x', version: '1', arguments: [] },
          projectRoot: '',
          textDocumentEncoding: 1,
        },
        documents: [
          {
            relativePath: evilPath,
            language: 'rust',
            positionEncoding: 1,
            occurrences: [],
            symbols: [],
          },
        ],
        externalSymbols: [],
      });
      const res = decodeScipIndex(evilBytes);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe('path-escape');
    }

    // 8. Symlinked SCIP file refused via O_NOFOLLOW
    const dir = makeTempDir('salidium-scip-sym-');
    const realFile = join(dir, 'real.scip');
    const symFile = join(dir, 'link.scip');
    writeFileSync(
      realFile,
      encodeScipIndex({
        metadata: {
          version: 0,
          toolInfo: { name: 't', version: '1', arguments: [] },
          projectRoot: '',
          textDocumentEncoding: 1,
        },
        documents: [],
        externalSymbols: [],
      }),
    );
    symlinkSync(realFile, symFile);
    const symRead = readScipFileSafe(symFile);
    expect(symRead.ok).toBe(false);
    if (!symRead.ok) expect(symRead.reason).toBe('symlink-refused');
    expect(inspectScipFile(symFile).ok).toBe(false);
  });
});

describe('Wave 6 Workstream 3: Deterministic Boundary Dataflow & Minimal Affected Tests', () => {
  it('traces inter-procedural HTTP/IPC/CLI inputs to SQL/shell/fs-path/raw-html sinks, recognizes sanitizers, and emits SARIF 2.1.0', async () => {
    const { repoDir, snapsDir, repoId } = initGitRepo({
      'src/db.ts':
        [
          'export function runUnsafeQuery(db: any, userId: string) {',
          '  const sql = `SELECT * FROM users WHERE id = ${userId}`;',
          '  return db.query(sql);',
          '}',
          'export function runSafeQuery(db: any, userId: string) {',
          '  return db.query("SELECT * FROM users WHERE id = ?", [userId]);',
          '}',
        ].join('\n') + '\n',
      'src/routes.ts':
        [
          "import { runUnsafeQuery, runSafeQuery } from './db.ts';",
          "import { execSync, execFileSync } from 'node:child_process';",
          "import { readFileSync } from 'node:fs';",
          "import { safeRelPath } from '@salidium/views';",
          '',
          'export function handleRequest(req: any, db: any, el: any) {',
          '  const uid = req.query.id;',
          '  runUnsafeQuery(db, uid);',
          '  runSafeQuery(db, uid);',
          '  const cmd = req.body.cmd;',
          '  execSync("sh -c " + cmd);',
          '  execFileSync("git", [cmd]);',
          '  const rawFile = req.params.file;',
          '  readFileSync(rawFile);',
          '  const cleanFile = safeRelPath(rawFile);',
          '  readFileSync(cleanFile);',
          '  const bio = req.body.bio;',
          '  el.innerHTML = bio;',
          '}',
        ].join('\n') + '\n',
      'src/ipc.rs':
        [
          '#[tauri::command]',
          'pub fn run_shell_cmd(cmd: String) {',
          '    std::process::Command::new("sh").arg("-c").arg(cmd);',
          '}',
        ].join('\n') + '\n',
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const symbols = SymbolIndex.build(snap);

    const flow = analyzeBoundaryDataflow({ sourceId: repoId, snapshot: snap, symbols });
    expect(flow.summary.bySink.sql).toBeGreaterThanOrEqual(1);
    expect(flow.summary.bySink.shell).toBeGreaterThanOrEqual(2); // TS execSync + Rust tauri::command
    expect(flow.summary.bySink['fs-path']).toBe(1); // rawFile flagged, safeRelPath(rawFile) suppressed!
    expect(flow.summary.bySink['raw-html']).toBe(1);
    expect(flow.summary.sanitizedFlowsRecognized).toBeGreaterThanOrEqual(2);

    // Inter-procedural SQL hop recorded across src/routes.ts -> src/db.ts
    const sqlFinding = flow.findings.find((f) => f.sinkKind === 'sql');
    expect(sqlFinding?.hopCount).toBe(1);
    expect(sqlFinding?.sourceLoc.path).toBe('src/routes.ts');
    expect(sqlFinding?.sinkLoc.path).toBe('src/db.ts');

    // Surfaced in RepoDiagnostics
    const diag = analyzeRepoDiagnostics({ sourceId: repoId, snapshot: snap, symbols });
    expect(diag.summary.byCategory['boundary-dataflow']).toBeGreaterThanOrEqual(4);

    // Surfaced in ChangeReview, exportConstraints, Markdown, and SARIF 2.1.0
    writeFileSync(
      join(repoDir, 'src/routes.ts'),
      readFileSync(join(repoDir, 'src/routes.ts'), 'utf8') + '\nexport const touched = true;\n',
    );
    const overlay = createWorkingTreeOverlay(repoDir, snap);
    overlay?.refresh(true);
    const review = analyzeChangeReview({
      sourceId: repoId,
      baseSnapshot: snap,
      workingTree: overlay,
    });
    expect((review.dataflowFindings ?? []).length).toBeGreaterThanOrEqual(3);
    expect(review.summary.riskLevel).toBe('high');

    const constraints = exportConstraints(review);
    expect(constraints.constraints.some((c) => c.category === 'security')).toBe(true);

    const md = formatChangeReviewMarkdown(review);
    expect(md).toContain('Boundary Dataflow Findings');
    expect(md).not.toMatch(/[\u2013\u2014]/);

    const sarif = formatChangeReviewSarif(review);
    expect(sarif.version).toBe('2.1.0');
    const dfRules = sarif.runs[0].results.filter((r) => r.ruleId.startsWith('salidium/dataflow/'));
    expect(dfRules.length).toBeGreaterThanOrEqual(3);
    expect(dfRules.every((r) => r.locations.length === 1)).toBe(true);
  });

  it('survives ReDoS long-line inputs and mutually recursive call-graph depth bombs in bounded time', async () => {
    const redosLine = `const x = ${'('.repeat(1200)}req.body.a${')'.repeat(1200)} + "${'a'.repeat(50_000)}";`;
    const cycleFuncs: string[] = [];
    for (let i = 0; i < 16; i++) {
      const next = (i + 1) % 16;
      cycleFuncs.push(`export function f${i}(v: string) { return f${next}(v); }`);
    }
    cycleFuncs.push('export function entry(req: any) { const q = req.query.x; return f0(q); }');

    const { repoDir, snapsDir, repoId } = initGitRepo({
      'src/redos.ts': `export function evil(req: any) {\n${redosLine}\nreturn x;\n}\n`,
      'src/cycle.ts': `${cycleFuncs.join('\n')}\n`,
    });
    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const symbols = SymbolIndex.build(snap);

    const t0 = performance.now();
    const res = analyzeBoundaryDataflow({ sourceId: repoId, snapshot: snap, symbols, maxHops: 4 });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(250);
    expect(res.summary.filesAnalyzed).toBe(2);
  });

  it('selects proved vs heuristic affected tests and flags uncovered changed entrypoints', async () => {
    const { repoDir, snapsDir, repoId } = initGitRepo({
      'src/math.ts': 'export function add(a: number, b: number) { return a + b; }\n',
      'src/service.ts':
        "import { add } from './math.ts';\nexport function calcTotal(a: number) { return add(a, 10); }\n",
      'src/service.test.ts':
        "import { calcTotal } from './service.ts';\nconsole.log(calcTotal(1));\n",
      'src/unrelated.ts': 'export function noop() { return 1; }\n',
      'src/unrelated.test.ts': "import { noop } from './unrelated.ts';\nconsole.log(noop());\n",
      'src/server.ts': 'export function startServer() { return true; }\n',
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);

    // Edit src/math.ts (covered transitively by src/service.test.ts) AND src/server.ts (uncovered entrypoint!)
    writeFileSync(
      join(repoDir, 'src/math.ts'),
      'export function add(a: number, b: number) { return a + b + 1; }\n',
    );
    writeFileSync(
      join(repoDir, 'src/server.ts'),
      'export function startServer() { return false; }\n',
    );
    const overlay = createWorkingTreeOverlay(repoDir, snap);
    overlay?.refresh(true);

    const report = selectAffectedTests({
      sourceId: repoId,
      baseSnapshot: snap,
      workingTree: overlay,
    });
    expect(report.provedTests.map((t) => t.path)).toContain('src/service.test.ts');
    expect(report.provedTests.map((t) => t.path)).not.toContain('src/unrelated.test.ts');
    expect(report.uncoveredEntrypoints.map((u) => u.path)).toContain('src/server.ts');
    expect(report.summary.reductionRatio).toBeGreaterThan(0);
    expect(report.suggestedCommand).toContain('src/service.test.ts');
  });
});

describe('Wave 6 Workstream 4: Read-Only check_patch Guardrail & Drift Session Attribution', () => {
  it('evaluates proposed diffs strictly in memory without touching disk and blocks invariant/dataflow regressions', async () => {
    const { repoDir, snapsDir, repoId } = initGitRepo({
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'no-ui-to-db',
            kind: 'layer-boundary',
            severity: 'must',
            fromPrefix: 'src/ui',
            forbiddenTargetPrefixes: ['src/db'],
            description: 'UI layer cannot import DB layer directly',
          },
        ],
      }),
      'src/db/query.ts': 'export function fetchUsers(id: string) { return id; }\n',
      'src/ui/view.ts': 'export function renderView() { return "ok"; }\n',
      'src/ui/view.test.ts':
        "import { renderView } from './view.ts';\nconsole.log(renderView());\n",
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const originalView = readFileSync(join(repoDir, 'src/ui/view.ts'), 'utf8');

    // 1. Clean patch -> allow
    const cleanPatch = [
      '--- a/src/ui/view.ts',
      '+++ b/src/ui/view.ts',
      '@@ -1,1 +1,1 @@',
      '-export function renderView() { return "ok"; }',
      '+export function renderView() { return "ready"; }',
      '',
    ].join('\n');
    const cleanRes = evaluateProposedPatch({
      sourceId: repoId,
      patch: cleanPatch,
      baseSnapshot: snap,
    });
    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.verdict).toBe('allow');
    expect(readFileSync(join(repoDir, 'src/ui/view.ts'), 'utf8')).toBe(originalView);

    // 2. Patch violating must invariant -> block, still 0 disk writes
    const badInvPatch = [
      '--- a/src/ui/view.ts',
      '+++ b/src/ui/view.ts',
      '@@ -1,1 +1,2 @@',
      '-export function renderView() { return "ok"; }',
      "+import { fetchUsers } from '../db/query.ts';",
      '+export function renderView() { return fetchUsers("1"); }',
      '',
    ].join('\n');
    const badRes = evaluateProposedPatch({
      sourceId: repoId,
      patch: badInvPatch,
      baseSnapshot: snap,
    });
    expect(badRes.ok).toBe(true);
    expect(badRes.verdict).toBe('block');
    expect(badRes.review?.invariantReport?.mustFailed).toBe(1);
    expect(readFileSync(join(repoDir, 'src/ui/view.ts'), 'utf8')).toBe(originalView);

    // 3. Adversarial diffs: path traversal, .env, .git/config, oversize, malformed hunk
    const traversal = evaluateProposedPatch({
      sourceId: repoId,
      patch: '--- /dev/null\n+++ b/../outside.ts\n@@ -0,0 +1,1 @@\n+evil\n',
      baseSnapshot: snap,
    });
    expect(traversal.ok).toBe(false);
    expect(traversal.verdict).toBe('block');

    const sensitive = evaluateProposedPatch({
      sourceId: repoId,
      patch: '--- /dev/null\n+++ b/.env\n@@ -0,0 +1,1 @@\n+SECRET=1\n',
      baseSnapshot: snap,
    });
    expect(sensitive.ok).toBe(false);
    expect(sensitive.verdict).toBe('block');

    const gitCfg = evaluateProposedPatch({
      sourceId: repoId,
      patch: '--- a/.git/config\n+++ b/.git/config\n@@ -1,1 +1,1 @@\n-a\n+b\n',
      baseSnapshot: snap,
    });
    expect(gitCfg.ok).toBe(false);

    const oversized = evaluateProposedPatch({
      sourceId: repoId,
      patch: `--- a/src/ui/view.ts\n+++ b/src/ui/view.ts\n@@ -1,1 +1,1 @@\n+${'x'.repeat(600_000)}\n`,
      baseSnapshot: snap,
    });
    expect(oversized.ok).toBe(false);

    const mismatch = evaluateProposedPatch({
      sourceId: repoId,
      patch:
        '--- a/src/ui/view.ts\n+++ b/src/ui/view.ts\n@@ -1,1 +1,1 @@\n-wrong line\n+new line\n',
      baseSnapshot: snap,
    });
    expect(mismatch.ok).toBe(false);
    expect(readFileSync(join(repoDir, 'src/ui/view.ts'), 'utf8')).toBe(originalView);
  });

  it('persists TrustZone-partitioned session/turn structural attributions with 0600 permissions', () => {
    const driftDir = makeTempDir('salidium-w6-drift-');
    const store = ArchitectureDriftStore.open(driftDir);
    try {
      const saved = store.recordSessionAttribution(
        { trustZone: 'personal', workspaceId: 'ws-1', sourceId: '0123456789abcdef' },
        {
          sessionId: 'sess-alpha',
          provider: 'claude-code',
          title: 'Refactor query layer',
          commit: '1234567890abcdef1234567890abcdef12345678',
          couplingDelta: 0.5,
          edgesDelta: 1,
          cyclesDelta: 0,
          soundnessDelta: -2,
          soundnessRegressions: 0,
          invariantViolations: 1,
          contractDiffs: 2,
          dataflowFindings: 0,
          riskLevel: 'medium',
          changedFiles: ['src/db.ts'],
          turnBadges: [
            {
              turnIndex: 1,
              seq: 4,
              label: 'Add safe query helper',
              touchedFiles: ['src/db.ts'],
              couplingDelta: 1,
              soundnessDelta: 0,
              invariantViolations: 1,
              contractDiffs: 2,
              dataflowFindings: 0,
            },
          ],
        },
      );
      expect(saved.sessionId).toBe('sess-alpha');
      expect(saved.turnBadges).toHaveLength(1);
      expect(store.getSessionAttribution('sess-alpha')?.invariantViolations).toBe(1);

      // Strict TrustZone partition isolation
      const otherZone = store.listSessionAttributions({
        trustZone: 'client:acme',
        workspaceId: 'ws-1',
        sourceId: '0123456789abcdef',
      });
      expect(otherZone).toEqual([]);

      const st = statSync(store.dbPath);
      expect(st.mode & 0o077).toBe(0);
    } finally {
      store.close();
    }
  });

  it('loads clean warm SLCP checkpoints in < 30 ms with 0 typescript module loads', async () => {
    const { repoDir, snapsDir, repoId } = initGitRepo({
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
      'src/a.ts': 'export function addOne(n: number): number { return n + 1; }\n',
      'src/b.ts':
        "import { addOne } from './a.js';\nexport function runB(n: number): number { return addOne(n); }\n",
    });

    const built = await buildSnapshot({ repoRoot: repoDir, snapshotsRoot: snapsDir, repoId });
    const snap = openSnapshot(built.dir);
    const runtime = await loadPreciseRuntime();
    const cpPath = runtime.repoCheckpointPath(snapsDir, repoId);

    const coldPool = new runtime.PreciseIncrementalPool({ maxResidentRepos: 1 });
    try {
      const cold = await runtime.loadOrBuildPrecise(
        snap,
        { timeoutMs: 30_000 },
        { repoKey: repoId, pool: coldPool, checkpointPath: cpPath },
      );
      expect(cold.index?.buildComplete).toBe(true);
      expect(cold.checkpoint?.saved).toBe(true);
    } finally {
      coldPool.close();
    }

    // Remove snapshot-local precise.json so warm load MUST come strictly from SLCP fast-path.
    rmSync(join(snap.dir, 'precise.json'), { force: true });

    const probeDir = makeTempDir('salidium-slcp-zero-ts-');
    const probePath = join(probeDir, 'probe.mjs');
    const cacheEntry = join(import.meta.dirname, 'precise/cache.ts');
    const snapEntry = join(import.meta.dirname, 'repo/snapshot.ts');
    writeFileSync(
      probePath,
      `
import { registerHooks } from 'node:module';
import { performance } from 'node:perf_hooks';
let tsLoads = 0;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'typescript' || specifier.startsWith('typescript/')) {
      if (specifier !== 'typescript/package.json') {
        tsLoads++;
        throw new Error('UNEXPECTED_TS_LOAD: ' + specifier);
      }
    }
    return nextResolve(specifier, context);
  },
});
const { openSnapshot } = await import(${JSON.stringify(snapEntry)});
const { loadOrBuildPrecise } = await import(${JSON.stringify(cacheEntry)});
const s = openSnapshot(${JSON.stringify(snap.dir)});
const t0 = performance.now();
const res = await loadOrBuildPrecise(s, { timeoutMs: 30_000 }, { repoKey: ${JSON.stringify(repoId)}, checkpointPath: ${JSON.stringify(cpPath)} });
const ms = Math.round((performance.now() - t0) * 100) / 100;
console.log(JSON.stringify({ tsLoads, ms, hit: res.checkpoint?.hit === true, buildComplete: res.index?.buildComplete === true }));
`,
    );
    const raw = execFileSync(process.execPath, ['--conditions=development', probePath], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(raw.trim()) as {
      tsLoads: number;
      ms: number;
      hit: boolean;
      buildComplete: boolean;
    };
    expect(parsed.tsLoads).toBe(0);
    expect(parsed.hit).toBe(true);
    expect(parsed.buildComplete).toBe(true);
    expect(parsed.ms).toBeLessThan(30);
  });
});
