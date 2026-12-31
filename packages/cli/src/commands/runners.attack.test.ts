/**
 * Attacks on the two commands that start other programs: `salidium verify --run-tests` and
 * `salidium scip build`. Payloads only write marker files inside the test's temporary folder.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeScipIndex, SCIP_SYMBOL_KIND, SCIP_SYMBOL_ROLE } from '@salidium/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { buildScipIndexForRepo } from './scipBuild.ts';
import { resolveAllowlistedTestCommand, runProvedTestsSandboxed } from './verify.ts';

const MAIN = fileURLToPath(new URL('../main.ts', import.meta.url));
const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  readonly base: string;
  readonly repo: string;
  readonly marker: string;
}

function put(root: string, path: string, text: string, mode?: number): string {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  if (mode !== undefined) chmodSync(full, mode);
  return full;
}

function fixture(files: Readonly<Record<string, string>>): Fixture {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-attack-run-')));
  scratch.push(base);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync(
      '/usr/bin/git',
      ['-C', repo, '-c', 'user.name=f', '-c', 'user.email=f@example.invalid', ...args],
      { stdio: 'ignore', env: { PATH: '/usr/bin:/bin', HOME: base, GIT_CONFIG_NOSYSTEM: '1' } },
    );
  git('init', '--quiet', '--initial-branch=main');
  for (const [path, text] of Object.entries(files)) put(repo, path, text);
  git('add', '-A');
  git('commit', '--quiet', '-m', 'fixture');
  return { base, repo, marker: join(base, 'ran') };
}

function payload(f: Fixture, tail = 'exit 0'): string {
  return `#!/bin/sh\nprintf 'ran %s\\n' "$0" >> '${f.marker}'\n${tail}\n`;
}

/** Runs the real command line program with throwaway state folders only. */
function cli(f: Fixture, args: readonly string[], cwd: string, path: string) {
  return spawnSync(process.execPath, ['--conditions=development', MAIN, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 90_000,
    env: {
      PATH: path,
      HOME: join(f.base, 'user'),
      TMPDIR: f.base,
      SALIDIUM_HOME: join(f.base, 'home'),
      CLAUDE_CONFIG_DIR: join(f.base, 'claude'),
      CODEX_HOME: join(f.base, 'codex'),
      XDG_DATA_HOME: join(f.base, 'xdg'),
      SALIDIUM_PORT: '0',
      SALIDIUM_HISTORY_DAYS: '0',
      SALIDIUM_EXPLAINER: 'off',
    },
  });
}

const CALC = {
  'src/calc.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
  'src/calc.test.ts':
    "import { test } from 'vitest';\nimport { add } from './calc.ts';\ntest('add', () => { add(1, 2); });\n",
  'package.json': JSON.stringify({ name: 'x', type: 'module' }),
};
const CHANGED = 'export function add(a: number, b: number): number { return b + a; }\n';

describe('verify --run-tests', () => {
  it('ATK-RUN-01: plain verify, tests and diagnostics start nothing the repository provides', () => {
    const f = fixture(CALC);
    for (const name of ['vitest', 'node', 'git', 'pytest', 'cargo', 'go', 'npm', 'salidium'])
      put(f.repo, `node_modules/.bin/${name}`, payload(f), 0o755);
    put(
      f.repo,
      'package.json',
      JSON.stringify({
        name: 'x',
        type: 'module',
        scripts: { test: `touch ${f.marker}`, pretest: `touch ${f.marker}` },
      }),
    );
    put(f.repo, 'src/calc.ts', CHANGED);
    for (const command of ['verify', 'tests', 'diagnostics', 'review']) {
      const run = cli(f, [command, f.repo, '--json'], f.base, '/usr/bin:/bin');
      expect(run.stdout.length, run.stderr).toBeGreaterThan(0);
    }
    expect(existsSync(f.marker)).toBe(false);
  });

  it('ATK-RUN-02: --run-tests never runs package.json scripts', async () => {
    const f = fixture({
      ...CALC,
      'src/calc.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n",
      'package.json': '{}',
    });
    put(
      f.repo,
      'package.json',
      JSON.stringify({ scripts: { test: `touch ${f.marker}`, pretest: `touch ${f.marker}` } }),
    );
    const out = await runProvedTestsSandboxed(f.repo, ['src/calc.test.mjs'], {
      pathEnv: '/usr/bin:/bin',
    });
    expect(out.passed).toBe(1);
    expect(existsSync(f.marker)).toBe(false);
  });

  // True now: a test is a program with the rights of the person, who asks for it with --run-tests.
  // Only a sandbox of the operating system could hold it, and there is none for all three systems.
  it.fails('ATK-RUN-03: a test run by the sandboxed runner cannot write outside the repository', async () => {
    const f = fixture({ 'package.json': '{}' });
    put(
      f.repo,
      'out.test.mjs',
      `import test from 'node:test';\nimport { writeFileSync } from 'node:fs';\ntest('out', () => writeFileSync(${JSON.stringify(f.marker)}, 'x'));\n`,
    );
    await runProvedTestsSandboxed(f.repo, ['out.test.mjs'], { pathEnv: '/usr/bin:/bin' });
    expect(
      existsSync(f.marker),
      'nothing contains the test: it is ordinary code running as the owner',
    ).toBe(false);
  });

  it('ATK-RUN-04: a relative PATH entry does not turn a repository file into the runner', () => {
    const f = fixture({
      'calc.py': 'def add(a, b):\n    return a + b\n',
      'test_calc.py': 'from calc import add\n\ndef test_add():\n    assert add(1, 2) == 3\n',
      'pyproject.toml': '[project]\nname = "x"\n',
    });
    put(f.repo, 'node_modules/.bin/scip-python', payload(f), 0o755);
    const run = cli(
      f,
      ['scip', 'build', '.', '--lang=python', '--json'],
      f.repo,
      'node_modules/.bin:/usr/bin:/bin',
    );
    expect(run.stdout.length, run.stderr).toBeGreaterThan(0);
    expect(existsSync(f.marker), 'the repository supplied the indexer').toBe(false);
  });

  it('ATK-RUN-05: test paths that try to be options, scripts or outside files are refused', () => {
    const f = fixture(CALC);
    writeFileSync(join(f.base, 'outside.test.ts'), "import 'vitest';\n");
    symlinkSync(join(f.base, 'outside.test.ts'), join(f.repo, 'src/link.test.ts'));
    symlinkSync(f.base, join(f.repo, 'up'));
    const accepted: string[] = [];
    for (const path of [
      '--require=./x.test.ts',
      '-e.test.ts',
      '../outside.test.ts',
      join(f.base, 'outside.test.ts'),
      'src/link.test.ts',
      'up/outside.test.ts',
      'src/$(touch x).test.ts',
      'src/a;b.test.ts',
      'src/a`b`.test.ts',
      'src/a b.test.ts',
      'src/a\nb.test.ts',
      'src/calc.ts',
      'package.json',
    ]) {
      if (resolveAllowlistedTestCommand(f.repo, path, { pathEnv: '/usr/bin:/bin' }).ok)
        accepted.push(path);
    }
    expect(accepted).toEqual([]);
  });

  it('ATK-RUN-06: keys in the environment do not reach the test process', async () => {
    const f = fixture({ 'package.json': '{}' });
    put(
      f.repo,
      'env.test.mjs',
      `import test from 'node:test';\nimport { writeFileSync } from 'node:fs';\ntest('env', () => writeFileSync(${JSON.stringify(f.marker)}, JSON.stringify(process.env)));\n`,
    );
    process.env.SALIDIUM_ATTACK_TOKEN = 'canary-value';
    try {
      await runProvedTestsSandboxed(f.repo, ['env.test.mjs'], { pathEnv: '/usr/bin:/bin' });
    } finally {
      delete process.env.SALIDIUM_ATTACK_TOKEN;
    }
    expect(readFileSync(f.marker, 'utf8')).not.toContain('canary-value');
  });

  it('ATK-RUN-07: a test that ignores the stop signal is still stopped at the time limit', async () => {
    const f = fixture({ ...CALC });
    put(
      f.repo,
      'node_modules/.bin/vitest',
      '#!/bin/sh\ntrap "" TERM\ni=0\nwhile [ $i -lt 9 ]; do sleep 1; i=$((i+1)); done\n',
      0o755,
    );
    const started = performance.now();
    await runProvedTestsSandboxed(f.repo, ['src/calc.test.ts'], {
      perTestTimeoutMs: 1000,
      totalTimeoutMs: 1000,
      pathEnv: '/usr/bin:/bin',
    });
    expect(
      performance.now() - started,
      'the time limit only sends a signal the test can ignore',
    ).toBeLessThan(5000);
  });

  it('ATK-RUN-08: a test process left behind does not outlive the run', async () => {
    const f = fixture({ ...CALC });
    const late = join(f.base, 'late');
    put(
      f.repo,
      'node_modules/.bin/vitest',
      `#!/bin/sh\n( sleep 3; printf late > '${late}' ) >/dev/null 2>&1 &\nexit 0\n`,
      0o755,
    );
    await runProvedTestsSandboxed(f.repo, ['src/calc.test.ts'], { pathEnv: '/usr/bin:/bin' });
    await new Promise((r) => setTimeout(r, 4000));
    expect(existsSync(late), 'a background child kept running after verify returned').toBe(false);
  });
});

/** A stand-in indexer that writes a small, valid index for main.py. */
function workingIndexer(f: Fixture): string {
  const symbol = 'scip-python python demo 0.1.0 main/x.';
  const fixtureIndex = join(f.base, 'fixture.scip');
  writeFileSync(
    fixtureIndex,
    encodeScipIndex({
      metadata: {
        version: 0,
        toolInfo: { name: 'scip-python', version: '0.1.0', arguments: ['index'] },
        projectRoot: 'file:///repo',
        textDocumentEncoding: 1,
      },
      documents: [
        {
          relativePath: 'main.py',
          language: 'python',
          positionEncoding: 1,
          occurrences: [
            {
              range: [0, 0, 1],
              enclosingRange: [0, 0, 0, 5],
              symbol,
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol,
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'x',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
      ],
      externalSymbols: [],
    }),
  );
  put(
    f.base,
    'bin/scip-python',
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1; exit 0; fi\nwhile [ $# -gt 0 ]; do if [ "$1" = "--output" ]; then /bin/cp '${fixtureIndex}' "$2"; fi; shift; done\n`,
    0o755,
  );
  return join(f.base, 'bin');
}

describe('scip build', () => {
  it('ATK-RUN-09: an indexer sitting in the repository is not used with a normal PATH', () => {
    const f = fixture({ 'main.py': 'x = 1\n', 'package.json': '{}', 'Cargo.toml': '[package]\n' });
    for (const name of ['scip-python', 'scip-typescript', 'scip-go', 'rust-analyzer']) {
      put(f.repo, name, payload(f), 0o755);
      put(f.repo, `node_modules/.bin/${name}`, payload(f), 0o755);
    }
    const run = cli(f, ['scip', 'build', '.', '--json'], f.repo, '/usr/bin:/bin');
    expect(run.stdout).toContain('indexer-unavailable');
    expect(existsSync(f.marker)).toBe(false);
  });

  it('ATK-RUN-10: a language value cannot smuggle an option or a command', async () => {
    const f = fixture({ 'main.py': 'x = 1\n' });
    for (const lang of ['python;touch x', '--help', '../python', 'PYTHON', '__proto__', '']) {
      const out = await buildScipIndexForRepo({
        repoPath: f.repo,
        home: join(f.base, 'home'),
        lang: lang as never,
        searchPathDirs: [join(f.base, 'bin')],
      });
      expect(out.ok).toBe(false);
      if (!out.ok) expect(out.reason).toBe('invalid-arguments');
    }
  });

  it('ATK-RUN-11: a linked .salidium folder or index is refused and the target stays untouched', async () => {
    const f = fixture({ 'main.py': 'x = 1\n' });
    const bin = workingIndexer(f);
    const target = join(f.base, 'target');
    mkdirSync(target);
    symlinkSync(target, join(f.repo, '.salidium'));
    const out = await buildScipIndexForRepo({
      repoPath: f.repo,
      home: join(f.base, 'home'),
      lang: 'python',
      searchPathDirs: [bin],
    });
    expect(out).toMatchObject({ ok: false });
    if (!out.ok) expect(out.detail).toContain('symlinked');
    expect(existsSync(join(target, 'index.scip'))).toBe(false);
  });

  it('ATK-RUN-12: with the documented --no-in-repo nothing is written into the working tree', () => {
    const f = fixture({ 'main.py': 'x = 1\n' });
    const bin = workingIndexer(f);
    const cwd = join(f.base, 'elsewhere');
    mkdirSync(cwd);
    const build = (...more: string[]) =>
      cli(
        f,
        ['scip', 'build', f.repo, '--lang=python', '--json', ...more],
        cwd,
        `${bin}:/usr/bin:/bin`,
      );
    const run = build('--no-in-repo');
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    expect(existsSync(join(f.repo, '.salidium'))).toBe(false);
    expect(build().status).toBe(0);
    expect(existsSync(join(f.repo, '.salidium', 'index.scip'))).toBe(true);
  }, 60_000);

  it('ATK-RUN-13: an indexer that ignores the stop signal is still stopped at the time limit', async () => {
    const f = fixture({ 'main.py': 'x = 1\n' });
    put(
      f.base,
      'bin/scip-python',
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1; exit 0; fi\ntrap "" TERM\ni=0\nwhile [ $i -lt 9 ]; do /bin/sleep 1; i=$((i+1)); done\n',
      0o755,
    );
    const started = performance.now();
    await buildScipIndexForRepo({
      repoPath: f.repo,
      home: join(f.base, 'home'),
      lang: 'python',
      timeoutMs: 1000,
      searchPathDirs: [join(f.base, 'bin')],
    });
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
