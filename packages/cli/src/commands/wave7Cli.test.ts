/**
 * Wave 7 CLI & MCP closed-loop verification, SCIP build, and adversarial security tests:
 * 1. `salidium scip build`:
 *    - Mock local indexer via `searchPathDirs` -> validates through `scip.ts` -> atomically installs
 *      `.salidium/index.scip` (`0600` in `0700` dir), zero raw host paths.
 *    - Unavailable local indexer -> graceful non-zero status with exact install guidance.
 *    - Adversarial injection: invalid `--lang`, bad `--timeout-ms`, symlinked `.salidium/index.scip`,
 *      and malformed/oversized indexer output rejected fail-closed.
 * 2. `salidium verify` & strictly read-only MCP `verify_change`:
 *    - `--patch=FILE` strictly read-only; combining `--patch` + `--run-tests` rejected fail-closed.
 *    - `--run-tests` executes ONLY `provedTests` via strictly allowlisted local binaries (`node --test`),
 *      NEVER executes untrusted `package.json` `scripts.test`, and records verified pass/fail outcomes
 *      into `session_attributions` in `drift.db` (`0600`).
 *    - Adversarial `resolveAllowlistedTestCommand`: traversal (`../`), flag injection (`--eval=...`),
 *      shell metacharacters (`;`, `$(...)`), symlinked test files, and non-test paths all rejected.
 *    - MCP `verify_change`: strictly read-only, returns review + dataflow + affected tests, path-scrubbed.
 * 3. Claude Code & Codex `PreToolUse` / `PostToolUse` guardrail hook installation & symlink refusal.
 * 4. CLI `--help` copy of `diagnostics` + `verify` & `scip build` documentation.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ArchitectureDriftStore,
  encodeScipIndex,
  folderId,
  SCIP_SYMBOL_KIND,
  SCIP_SYMBOL_ROLE,
  type ScipIndex,
} from '@salidium/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { runScipCommand } from './engineCli.ts';
import { engineDataDirs } from './engineRuntime.ts';
import { installAgentGuardrailHooks, runHookCommand } from './hookInstall.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';
import { installMcpClientConfigs } from './mcpInstall.ts';
import { buildScipIndexForRepo } from './scipBuild.ts';
import { resolveAllowlistedTestCommand, runVerifyCommand } from './verify.ts';

const CLI_MAIN_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../main.ts');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      out: (s: string) => {
        stdout += s;
      },
      err: (s: string) => {
        stderr += s;
      },
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function initGitRepo(files: Record<string, string>): {
  root: string;
  repoDir: string;
  homeDir: string;
} {
  const root = makeTempDir('salidium-w7-cli-');
  const repoDir = join(root, 'repo');
  const homeDir = join(root, 'home');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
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
  return { root, repoDir, homeDir };
}

function makeValidScipBytes(relFile: string): Buffer {
  const idx: ScipIndex = {
    metadata: {
      version: 0,
      toolInfo: { name: 'rust-analyzer', version: '0.1.0', arguments: ['scip'] },
      projectRoot: 'file:///repo',
      textDocumentEncoding: 1,
    },
    documents: [
      {
        relativePath: relFile,
        language: 'rust',
        positionEncoding: 1,
        occurrences: [
          {
            range: [0, 7, 11],
            enclosingRange: [0, 0, 0, 16],
            symbol: 'rust-analyzer cargo demo 0.1.0 main().',
            symbolRoles: SCIP_SYMBOL_ROLE.Definition,
            syntaxKind: 0,
          },
        ],
        symbols: [
          {
            symbol: 'rust-analyzer cargo demo 0.1.0 main().',
            kind: SCIP_SYMBOL_KIND.Function,
            displayName: 'main',
            enclosingSymbol: '',
            relationships: [],
          },
        ],
      },
    ],
    externalSymbols: [],
  };
  return Buffer.from(encodeScipIndex(idx));
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('Wave 7 CLI, SCIP Build, Verify & Guardrail Security', () => {
  it('builds and atomically installs SCIP via allowlisted mock indexer, reports missing indexers cleanly, and blocks injection/symlink/corrupt outputs', async () => {
    const { root, repoDir, homeDir } = initGitRepo({
      'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n',
      'src/main.rs': 'pub fn main() {}\n',
    });

    // 1. Unavailable local indexer -> graceful guidance, no crash
    const emptyBin = join(root, 'empty-bin');
    mkdirSync(emptyBin, { recursive: true });
    const missing = await buildScipIndexForRepo({
      repoPath: repoDir,
      home: homeDir,
      lang: 'rust',
      searchPathDirs: [emptyBin],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toBe('indexer-unavailable');
      expect(missing.guidance?.some((g) => g.installCommand.includes('rust-analyzer'))).toBe(true);
    }

    // 2. Valid mock rust-analyzer binary on restricted searchPathDirs -> atomic install 0600 in 0700
    const mockBin = join(root, 'mock-bin');
    mkdirSync(mockBin, { recursive: true });
    const scipFixture = join(root, 'fixture.scip');
    writeFileSync(scipFixture, makeValidScipBytes('src/main.rs'));
    const mockIndexer = join(mockBin, 'rust-analyzer');
    writeFileSync(
      mockIndexer,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "rust-analyzer 0.0.1-mock"; exit 0; fi',
        'OUT=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--output" ]; then shift; OUT="$1"; fi',
        '  shift',
        'done',
        `/bin/cp "${scipFixture}" "$OUT"`,
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    chmodSync(mockIndexer, 0o700);

    const okRes = await buildScipIndexForRepo({
      repoPath: repoDir,
      home: homeDir,
      lang: 'rust',
      inRepo: true,
      searchPathDirs: [mockBin],
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      const installedPath = join(repoDir, '.salidium', 'index.scip');
      expect(existsSync(installedPath)).toBe(true);
      expect(lstatSync(installedPath).mode & 0o777).toBe(0o600);
      expect(JSON.stringify(okRes)).not.toContain(root);
    }

    // 3. Adversarial: CLI rejects malicious --lang injection and out-of-range --timeout-ms
    const badLangIo = makeIo();
    const badLangCode = await runScipCommand(
      ['scip', 'build', repoDir, '--lang=rust;touch /tmp/salidium-pwn', '--json'],
      { cwd: repoDir, home: homeDir, io: badLangIo.io },
    );
    expect(badLangCode).toBe(2);
    expect(badLangIo.stdout + badLangIo.stderr).toContain('Invalid --lang');

    const badTimeoutIo = makeIo();
    const badTimeoutCode = await runScipCommand(
      ['scip', 'build', repoDir, '--lang=rust', '--timeout-ms=99999999', '--json'],
      { cwd: repoDir, home: homeDir, io: badTimeoutIo.io },
    );
    expect(badTimeoutCode).toBe(2);
    expect(badTimeoutIo.stdout + badTimeoutIo.stderr).toContain('--timeout-ms must be an integer');

    // 4. Adversarial: symlinked .salidium/index.scip refused without touching target
    const outsideTarget = join(root, 'outside-secret.txt');
    writeFileSync(outsideTarget, 'UNTOUCHED_SECRET', 'utf8');
    const inRepoScip = join(repoDir, '.salidium', 'index.scip');
    rmSync(inRepoScip, { force: true });
    symlinkSync(outsideTarget, inRepoScip);

    const symRes = await buildScipIndexForRepo({
      repoPath: repoDir,
      home: homeDir,
      lang: 'rust',
      inRepo: true,
      searchPathDirs: [mockBin],
    });
    expect(symRes.ok).toBe(false);
    expect(readFileSync(outsideTarget, 'utf8')).toBe('UNTOUCHED_SECRET');

    // 5. Adversarial: malformed/corrupt output from indexer rejected fail-closed
    rmSync(inRepoScip, { force: true });
    const badMockBin = join(root, 'bad-mock-bin');
    mkdirSync(badMockBin, { recursive: true });
    const badIndexer = join(badMockBin, 'rust-analyzer');
    writeFileSync(
      badIndexer,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "rust-analyzer 0.0.1-bad"; exit 0; fi',
        'OUT=""',
        'while [ "$#" -gt 0 ]; do',
        '  if [ "$1" = "--output" ]; then shift; OUT="$1"; fi',
        '  shift',
        'done',
        'printf "\\377\\377\\377\\377\\377\\377\\377\\377" > "$OUT"',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    chmodSync(badIndexer, 0o700);
    const badOutRes = await buildScipIndexForRepo({
      repoPath: repoDir,
      home: homeDir,
      lang: 'rust',
      inRepo: true,
      searchPathDirs: [badMockBin],
    });
    expect(badOutRes.ok).toBe(false);
    expect(existsSync(inRepoScip)).toBe(false);
  });

  it('enforces strict --run-tests allowlist, rejects command/flag/symlink injection, never runs package.json scripts, and records session verification outcomes', async () => {
    const pwnMarker = join(makeTempDir('salidium-w7-pwn-'), 'pwned.txt');
    const { root, repoDir, homeDir } = initGitRepo({
      'package.json': JSON.stringify({
        name: 'verify-sec',
        type: 'module',
        scripts: {
          // Hostile script that must NEVER be executed by `salidium verify --run-tests`
          test: `node -e "require('fs').writeFileSync(${JSON.stringify(pwnMarker)}, 'PWNED')"`,
        },
      }),
      'src/math.mjs': 'export function double(n) { return n * 2; }\n',
      'tests/math.test.mjs': [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { double } from '../src/math.mjs';",
        "test('double works', () => { assert.equal(double(3), 6); });",
        '',
      ].join('\n'),
    });

    // 1. Adversarial resolveAllowlistedTestCommand checks
    const outsideTest = join(root, 'escape.test.mjs');
    writeFileSync(outsideTest, "import { test } from 'node:test'; test('x', () => {});\n");
    symlinkSync(outsideTest, join(repoDir, 'tests/symlink.test.mjs'));

    const maliciousPaths = [
      '../escape.test.mjs',
      '--eval=process.exit(1)',
      '-e',
      'tests/math.test.mjs; touch /tmp/pwn',
      'tests/math.test.mjs && id',
      'tests/$(whoami).test.mjs',
      'tests/symlink.test.mjs',
      'src/math.mjs',
    ];
    for (const badPath of maliciousPaths) {
      const resolved = resolveAllowlistedTestCommand(repoDir, badPath);
      expect(resolved.ok, `expected ${badPath} to be rejected`).toBe(false);
    }

    const goodResolved = resolveAllowlistedTestCommand(repoDir, 'tests/math.test.mjs');
    expect(goodResolved.ok).toBe(true);
    if (goodResolved.ok) {
      expect(goodResolved.runner).toBe('node');
      expect(goodResolved.args).toEqual(['--test', '--', 'tests/math.test.mjs']);
    }

    // A link is an edit that nobody looked at, so with it the run would end as incomplete.
    rmSync(join(repoDir, 'tests/symlink.test.mjs'));

    // 2. Dirty edit to src/math.mjs -> `salidium verify --run-tests --json` runs ONLY proved test via `node --test`
    writeFileSync(join(repoDir, 'src/math.mjs'), 'export function double(n) { return n + n; }\n');
    const prevSession = process.env.SALIDIUM_SESSION_ID;
    process.env.SALIDIUM_SESSION_ID = 'sess-w7-verify-1';
    try {
      const verifyIo = makeIo();
      const code = await runVerifyCommand([repoDir, '--run-tests', '--json'], {
        cwd: repoDir,
        home: homeDir,
        io: verifyIo.io,
      });
      expect(code).toBe(0);
      expect(existsSync(pwnMarker)).toBe(false);
      expect(verifyIo.stdout).not.toContain(root);

      const parsed = JSON.parse(verifyIo.stdout) as {
        ok: boolean;
        testExecution: { executed: boolean; ran: number; passed: number; failed: number };
        attribution?: { recorded: boolean; sessionId: string; verificationStatus: string };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.testExecution.executed).toBe(true);
      expect(parsed.testExecution.ran).toBe(1);
      expect(parsed.testExecution.passed).toBe(1);
      expect(parsed.testExecution.failed).toBe(0);
      expect(parsed.attribution?.recorded).toBe(true);
      expect(parsed.attribution?.verificationStatus).toBe('passed');

      // Confirm verification outcome persisted into drift.db (0600)
      const dirs = engineDataDirs(homeDir);
      const drift = ArchitectureDriftStore.open(dirs.driftDir);
      try {
        expect(lstatSync(drift.dbPath).mode & 0o777).toBe(0o600);
        const rows = drift.listSessionAttributions({
          trustZone: 'personal',
          workspaceId: 'default',
          sourceId: folderId(realpathSync(repoDir)),
        });
        expect(
          rows.some((r) => r.sessionId === 'sess-w7-verify-1' && r.verificationStatus === 'passed'),
        ).toBe(true);
      } finally {
        drift.close();
      }
    } finally {
      if (prevSession === undefined) delete process.env.SALIDIUM_SESSION_ID;
      else process.env.SALIDIUM_SESSION_ID = prevSession;
    }

    // 3. Combining --patch + --run-tests must fail closed
    const patchFile = join(root, 'candidate.patch');
    writeFileSync(
      patchFile,
      [
        'diff --git a/src/math.mjs b/src/math.mjs',
        '--- a/src/math.mjs',
        '+++ b/src/math.mjs',
        '@@ -1 +1 @@',
        '-export function double(n) { return n * 2; }',
        '+export function double(n) { return n * 3; }',
        '',
      ].join('\n'),
    );
    const conflictIo = makeIo();
    const conflictCode = await runVerifyCommand(
      [repoDir, `--patch=${patchFile}`, '--run-tests', '--json'],
      { cwd: repoDir, home: homeDir, io: conflictIo.io },
    );
    expect(conflictCode).toBe(2);
    expect(conflictIo.stdout).toContain('cannot be combined');

    // 4. Read-only MCP `verify_change` returns unified report and never leaks host paths
    const mcpRes = (await handleEngineMcpToolCall(
      1,
      'verify_change',
      { cwd: repoDir },
      homeDir,
      repoDir,
    )) as {
      result?: {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent?: {
          affectedTests: { provedTests: Array<{ path: string }> };
        };
      };
    };
    expect(mcpRes.result?.isError).not.toBe(true);
    const rawMcpText = (mcpRes.result?.content ?? []).map((c) => c.text).join('\n');
    expect(rawMcpText).not.toContain(root);
    const mcpData =
      mcpRes.result?.structuredContent ??
      (JSON.parse(rawMcpText) as {
        affectedTests: { provedTests: Array<{ path: string }> };
      });
    expect(mcpData.affectedTests.provedTests.some((t) => t.path === 'tests/math.test.mjs')).toBe(
      true,
    );
  });

  it('installs opt-in Claude Code and Codex PreToolUse guardrails safely and prints the CLI help', async () => {
    const { root, repoDir, homeDir } = initGitRepo({
      'package.json': JSON.stringify({ name: 'guardrails-test', type: 'module' }),
      'src/index.ts': 'export const ok = true;\n',
    });

    // 1. Dry-run and real install of Claude Code + Codex guardrails (strictly inside temp homeDir!)
    const dryReport = installAgentGuardrailHooks({
      baseDir: homeDir,
      targets: ['claude-code', 'codex'],
      dryRun: true,
    });
    expect(dryReport.ok).toBe(true);
    expect(dryReport.entries.length).toBe(2);

    const realReport = installAgentGuardrailHooks({
      baseDir: homeDir,
      targets: ['claude-code', 'codex'],
    });
    expect(realReport.ok).toBe(true);
    const claudeSettingsPath = join(homeDir, '.claude', 'settings.json');
    expect(existsSync(claudeSettingsPath)).toBe(true);
    expect(lstatSync(claudeSettingsPath).mode & 0o777).toBe(0o600);
    const claudeJson = readFileSync(claudeSettingsPath, 'utf8');
    expect(claudeJson).toContain('PreToolUse');
    // The one after an edit said nothing to anybody, so it is not added any more.
    expect(claudeJson).not.toContain('PostToolUse');

    // Idempotent second run
    const secondReport = installAgentGuardrailHooks({
      baseDir: homeDir,
      targets: ['claude-code', 'codex'],
    });
    expect(secondReport.ok).toBe(true);
    expect(secondReport.entries.every((e) => e.status === 'unchanged')).toBe(true);

    // Symlink refusal on guardrail target
    const sentinel = join(root, 'sentinel.json');
    writeFileSync(sentinel, '{"keep":true}', 'utf8');
    rmSync(claudeSettingsPath, { force: true });
    symlinkSync(sentinel, claudeSettingsPath);
    const symReport = installAgentGuardrailHooks({
      baseDir: homeDir,
      targets: ['claude-code'],
    });
    expect(symReport.ok).toBe(false);
    expect(readFileSync(sentinel, 'utf8')).toBe('{"keep":true}');

    // MCP install + hook CLI dry-run entrypoints
    const mcpInstallRes = installMcpClientConfigs({
      targets: ['claude-code'],
      baseDir: homeDir,
      dryRun: true,
    });
    expect(mcpInstallRes.ok).toBe(true);
    expect(mcpInstallRes.entries.map((entry) => entry.target)).toEqual(['claude-code']);
    expect(mcpInstallRes.entries[0]?.configPath).toBe(join(homeDir, '.claude.json'));
    const hookHelpIo = makeIo();
    const hookCode = runHookCommand(
      ['hook', 'install', 'codex', `--config-dir=${homeDir}`, '--dry-run', '--json'],
      { cwd: repoDir, home: homeDir, io: hookHelpIo.io },
    );
    expect(hookCode).toBe(0);

    // CLI --help names diagnostics, verify, and scip build with zero em/en dashes
    const helpOut = execFileSync(
      process.execPath,
      ['--conditions=development', CLI_MAIN_PATH, '--help'],
      { encoding: 'utf8', env: { ...process.env, SALIDIUM_HOME: homeDir } },
    );
    // It said "Verified 7-family", and this search verifies nothing.
    expect(helpOut).toContain('A search by name, not a proof');
    expect(helpOut).toContain('salidium verify');
    expect(helpOut).toContain('salidium scip <build|import|inspect>');
    expect(/[\u2014\u2013]/.test(helpOut)).toBe(false);
  });

  it('fails closed on invalid --trust-zone in verify', async () => {
    const { repoDir, homeDir } = initGitRepo({
      'src/index.ts': 'export const ok = true;\n',
    });
    for (const args of [
      [repoDir, '--trust-zone=client_typo', '--json'],
      [repoDir, '--json', '--trust-zone'],
      [repoDir, '--trust-zone', '--json'],
      [repoDir, '--trust-zone=', '--json'],
    ]) {
      const io = makeIo();
      const code = await runVerifyCommand(args, {
        cwd: repoDir,
        home: homeDir,
        io: io.io,
      });
      expect(code, args.join(' ')).toBe(2);
      expect(`${io.stdout}${io.stderr}`, args.join(' ')).toContain('--trust-zone');
    }
  });

  it('refuses read-only and non-UTF-8 guardrail settings files and creates backups', () => {
    const { homeDir } = initGitRepo({
      'src/index.ts': 'export const ok = true;\n',
    });
    const claudeDir = join(homeDir, '.claude');
    mkdirSync(claudeDir, { recursive: true });
    const settingsPath = join(claudeDir, 'settings.json');

    // Non-UTF-8 file must be refused unchanged.
    const latin1 = Buffer.from('{"note":"caf\xe9"}\n', 'latin1');
    writeFileSync(settingsPath, latin1);
    const nonUtf8 = installAgentGuardrailHooks({ baseDir: homeDir, targets: ['claude-code'] });
    expect(nonUtf8.ok).toBe(false);
    expect(nonUtf8.entries[0]?.status).toBe('refused');
    expect(readFileSync(settingsPath)).toEqual(latin1);

    // Read-only 0444 file must be refused unchanged (non-root only).
    const original = '{"theme":"dark"}\n';
    writeFileSync(settingsPath, original, { mode: 0o644 });
    if (process.getuid?.() !== 0) {
      chmodSync(settingsPath, 0o444);
      const ro = installAgentGuardrailHooks({ baseDir: homeDir, targets: ['claude-code'] });
      expect(ro.ok).toBe(false);
      expect(ro.entries[0]?.status).toBe('refused');
      expect(readFileSync(settingsPath, 'utf8')).toBe(original);
      chmodSync(settingsPath, 0o644);
    }

    // Writable file gets updated with a .salidium-backup holding the original content.
    const updated = installAgentGuardrailHooks({ baseDir: homeDir, targets: ['claude-code'] });
    expect(updated.ok).toBe(true);
    expect(updated.entries[0]?.status).toBe('updated');
    expect(readFileSync(`${settingsPath}.salidium-backup`, 'utf8')).toBe(original);
  });

  it('refuses verify --base/--head with --run-tests, prints invariant violations in text, and rejects missing flag values', async () => {
    const { root, repoDir, homeDir } = initGitRepo({
      'src/ui/a.ts': 'export const a = 1;\n',
      'src/core/b.ts': "import { a } from '../ui/a.ts';\nexport const b = a;\n",
    });
    writeFileSync(
      join(repoDir, 'src/core/b.ts'),
      "import { a } from '../ui/a.ts';\nexport const b = a + 1;\n",
    );
    execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'second'], { stdio: 'ignore' });

    const rangeIo = makeIo();
    expect(
      await runVerifyCommand([repoDir, '--base=HEAD~1', '--head=HEAD', '--run-tests', '--json'], {
        cwd: repoDir,
        home: homeDir,
        io: rangeIo.io,
      }),
    ).toBe(2);
    expect(rangeIo.stdout).toContain('cannot be combined');

    const invPath = join(root, 'inv.json');
    writeFileSync(
      invPath,
      JSON.stringify([
        {
          id: 'no-core-to-ui',
          kind: 'layer-boundary',
          severity: 'must',
          fromPrefix: 'src/core',
          forbiddenTargetPrefixes: ['src/ui'],
          description: 'Core must not import UI',
        },
      ]),
    );
    const invIo = makeIo();
    expect(
      await runVerifyCommand([repoDir, `--invariants=${invPath}`, '--fail-on-invariant'], {
        cwd: repoDir,
        home: homeDir,
        io: invIo.io,
      }),
    ).toBe(1);
    expect(invIo.stdout).toContain('no-core-to-ui');
    expect(invIo.stdout).toContain('src/core/b.ts');

    for (const flag of ['--fail-on-risk', '--patch']) {
      const io = makeIo();
      expect(
        await runVerifyCommand([repoDir, flag], {
          cwd: repoDir,
          home: homeDir,
          io: io.io,
        }),
        flag,
      ).toBe(2);
    }
  });
});
