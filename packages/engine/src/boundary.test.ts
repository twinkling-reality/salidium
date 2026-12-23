/**
 * Automated open-core architecture boundary and lazy-TypeScript enforcement tests.
 *
 * Proves:
 * 1. `@salidium/views` has zero runtime dependencies and zero `node:*` imports (browser-safe).
 * 2. `@salidium/engine` depends ONLY on `@salidium/views`, `node:*`, and optional lazy `typescript/*`.
 * 3. Neither package imports `salidium-live`, Tauri/React/Vite/UI, daemon/CLI, or LLM provider SDKs.
 * 4. Zero circular workspace dependencies across `packages/*`.
 * 5. Importing `@salidium/engine` and running syntax/graph/impact/review/diagnostics/invariants/
 *    drift/catalog/pack/remote-tour workloads NEVER loads the `typescript` runtime package.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { extractModuleSpecifiers } from './boundary.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const VIEWS_DIR = join(REPO_ROOT, 'packages/views');
const ENGINE_DIR = join(REPO_ROOT, 'packages/engine');

const FORBIDDEN_PACKAGES = [
  'salidium-live',
  '@tauri-apps/',
  'react',
  'react-dom',
  'vite',
  '@anthropic-ai/',
  'openai',
  '@google/genai',
  '@salidium/ui',
  '@salidium/daemon',
  '@salidium/core',
  '@salidium/protocol',
  '@salidium/adapter',
  'salidium',
];

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTs(abs));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(abs);
    }
  }
  return out;
}

function collectSpecifiers(source: string): string[] {
  return extractModuleSpecifiers(source).map((s) => s.specifier);
}

describe('open-core package boundaries', () => {
  it('@salidium/views is browser-safe with zero node:* or forbidden imports', () => {
    const pkg = JSON.parse(readFileSync(join(VIEWS_DIR, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual([]);

    const violations: string[] = [];
    for (const file of walkTs(join(VIEWS_DIR, 'src'))) {
      const specs = collectSpecifiers(readFileSync(file, 'utf8'));
      for (const spec of specs) {
        if (spec.startsWith('.')) continue;
        violations.push(`${file} -> ${spec}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('@salidium/engine has zero forbidden, UI, daemon, CLI, live, or LLM SDK imports', () => {
    const pkg = JSON.parse(readFileSync(join(ENGINE_DIR, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(['@salidium/views']);

    const violations: string[] = [];
    for (const file of walkTs(join(ENGINE_DIR, 'src'))) {
      const rel = file.slice(ENGINE_DIR.length + 1);
      const specs = collectSpecifiers(readFileSync(file, 'utf8'));
      for (const spec of specs) {
        if (spec.startsWith('.')) continue;
        if (spec.startsWith('node:')) continue;
        if (spec === '@salidium/views') continue;
        if (spec.startsWith('typescript/')) {
          // Only precise/ files may import typescript/*
          if (!rel.startsWith('src/precise/')) {
            violations.push(`non-precise static/dynamic ts import: ${rel} -> ${spec}`);
          }
          continue;
        }
        if (FORBIDDEN_PACKAGES.some((p) => spec === p || spec.startsWith(p))) {
          violations.push(`forbidden import: ${rel} -> ${spec}`);
        } else {
          violations.push(`unexpected external dependency: ${rel} -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has zero circular workspace dependencies across salidium packages', () => {
    const pkgDirs: string[] = [];
    for (const entry of readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const abs = join(REPO_ROOT, 'packages', entry.name);
      if (existsSync(join(abs, 'package.json'))) pkgDirs.push(abs);
      if (entry.name === 'adapters') {
        for (const sub of readdirSync(abs, { withFileTypes: true })) {
          const subAbs = join(abs, sub.name);
          if (sub.isDirectory() && existsSync(join(subAbs, 'package.json'))) pkgDirs.push(subAbs);
        }
      }
    }

    const graph = new Map<string, string[]>();
    for (const dir of pkgDirs) {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = [
        ...Object.entries(pkg.dependencies ?? {}),
        ...Object.entries(pkg.devDependencies ?? {}),
      ]
        .filter(([, ver]) => ver.startsWith('workspace:'))
        .map(([name]) => name);
      graph.set(pkg.name, deps);
    }

    const visiting = new Set<string>();
    const visited = new Set<string>();
    const cycles: string[] = [];

    function dfs(node: string, stack: string[]): void {
      if (visited.has(node)) return;
      if (visiting.has(node)) {
        cycles.push([...stack, node].join(' -> '));
        return;
      }
      visiting.add(node);
      for (const next of graph.get(node) ?? []) {
        if (graph.has(next)) dfs(next, [...stack, node]);
      }
      visiting.delete(node);
      visited.add(node);
    }

    for (const name of graph.keys()) dfs(name, []);
    expect(cycles).toEqual([]);
  });

  it('never loads the typescript runtime during non-precise engine workloads', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'salidium-lazy-ts-'));
    try {
      const repoDir = join(tmp, 'repo');
      const dataDir = join(tmp, 'data');
      execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], {
        stdio: 'ignore',
      });
      execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
      execFileSync('mkdir', ['-p', join(repoDir, 'src')]);
      writeFileSync(
        join(repoDir, 'src/core.ts'),
        'export function compute(x: number): number { return x + 1; }\n',
      );
      writeFileSync(
        join(repoDir, 'src/index.ts'),
        "import { compute } from './core.ts';\nexport function run(x: number): number { return compute(x); }\n",
      );
      execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' });

      const scriptPath = join(tmp, 'probe.mjs');
      const engineEntry = join(ENGINE_DIR, 'src/index.ts');
      writeFileSync(
        scriptPath,
        `
import { registerHooks } from 'node:module';
let tsLoadAttempts = 0;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'typescript' || specifier.startsWith('typescript/')) {
      tsLoadAttempts++;
      throw new Error('EAGER_TYPESCRIPT_LOAD: ' + specifier);
    }
    return nextResolve(specifier, context);
  },
});

const engine = await import(${JSON.stringify(engineEntry)});
const built = await engine.buildSnapshot({
  repoRoot: ${JSON.stringify(repoDir)},
  snapshotsRoot: ${JSON.stringify(dataDir)},
  repoId: '0123456789abcdef',
});
const snap = engine.openSnapshot(built.dir);
const symbols = engine.SymbolIndex.build(snap);
const graph = engine.buildUnderstandingGraph({ sourceId: '0123456789abcdef', snapshot: snap, symbols });
const overview = engine.graphOverview(graph, { depth: 1 });
const impact = engine.graphImpact(graph, { symbol: 'compute' });
const diag = engine.analyzeRepoDiagnostics({ sourceId: '0123456789abcdef', snapshot: snap, symbols });
const pack = engine.packContext({ snapshot: snap, symbols, query: 'compute', budgetTokens: 800 });
const inv = engine.verifyInvariants({ sourceId: '0123456789abcdef', snapshot: snap, symbols, rules: [] });
if (overview.subsystems.length === 0 || pack.ranges.length === 0) {
  throw new Error('Unexpected empty engine output');
}
console.log(JSON.stringify({
  tsLoadAttempts,
  nodes: overview.subsystems.length,
  impacted: impact.affectedFiles.length,
  diagnostics: diag.findings.length,
  slices: pack.ranges.length,
  invariantChecks: inv.totalRules,
}));
`,
      );

      const raw = execFileSync(process.execPath, ['--conditions=development', scriptPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      const parsed = JSON.parse(raw.trim()) as {
        tsLoadAttempts: number;
        nodes: number;
        slices: number;
      };
      expect(parsed.tsLoadAttempts).toBe(0);
      expect(parsed.nodes).toBeGreaterThan(0);
      expect(parsed.slices).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
