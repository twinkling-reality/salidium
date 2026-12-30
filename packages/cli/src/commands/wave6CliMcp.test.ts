/**
 * Wave 6 CLI & MCP tests + adversarial security checks:
 * - `salidium scip inspect` & `salidium scip import --in-repo` + `--precise` auto-detect of `.salidium/index.scip`
 * - `salidium tests --base <ref> --json` & MCP `affected_tests`
 * - MCP `check_patch` (read-only pre-write guardrail, path-scrubbed)
 * - `salidium mcp install` (Claude Code / Cursor / Codex / Antigravity, `--dry-run`, idempotency, corrupt/injection refusal)
 * - `salidium hook install` / `uninstall` (pre-commit / pre-push, `--dry-run`, idempotency, symlink/injection refusal)
 * - Verified GitHub Actions SARIF workflow template (`docs/ci/salidium-review.yml`)
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodeScipIndex,
  SCIP_SYMBOL_KIND,
  SCIP_SYMBOL_ROLE,
  type ScipIndex,
} from '@salidium/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { runGraphCommand, runReviewCommand, runScipCommand, runTestsCommand } from './engineCli.ts';
import { installGitHooks, runHookCommand } from './hookInstall.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';
import { installMcpClientConfigs, runMcpInstallCommand } from './mcpInstall.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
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

function initGitRepo(files: Record<string, string>): { repoDir: string; homeDir: string } {
  const root = makeTempDir('salidium-w6-cli-');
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
  return { repoDir, homeDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('Wave 6 CLI: scip import/inspect & --precise auto-detection', () => {
  it('imports a SCIP index into .salidium/index.scip and auto-detects it on --precise review', async () => {
    const { repoDir, homeDir } = initGitRepo({
      'src/core.rs': 'pub fn compute() -> i32 {\n    42\n}\n',
      'src/main.rs': 'mod core;\nfn main() {\n    let _ = core::compute();\n}\n',
    });

    const scipPath = join(makeTempDir('scip-in-'), 'rust.scip');
    const scipIndex: ScipIndex = {
      metadata: {
        version: 0,
        toolInfo: { name: 'rust-analyzer', version: '0.3.2000', arguments: ['scip'] },
        projectRoot: 'file:///repo',
        textDocumentEncoding: 1,
      },
      documents: [
        {
          relativePath: 'src/core.rs',
          language: 'rust',
          positionEncoding: 1,
          occurrences: [
            {
              range: [0, 7, 14],
              enclosingRange: [0, 0, 2, 1],
              symbol: 'rust-analyzer cargo app 0.1.0 core/compute().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'rust-analyzer cargo app 0.1.0 core/compute().',
              kind: SCIP_SYMBOL_KIND.Function,
              displayName: 'compute',
              enclosingSymbol: '',
              relationships: [],
            },
          ],
        },
        {
          relativePath: 'src/main.rs',
          language: 'rust',
          positionEncoding: 1,
          occurrences: [
            {
              range: [1, 3, 7],
              enclosingRange: [1, 0, 3, 1],
              symbol: 'rust-analyzer cargo app 0.1.0 main().',
              symbolRoles: SCIP_SYMBOL_ROLE.Definition,
              syntaxKind: 0,
            },
            {
              range: [2, 18, 25],
              symbol: 'rust-analyzer cargo app 0.1.0 core/compute().',
              symbolRoles: 0,
              syntaxKind: 0,
            },
          ],
          symbols: [
            {
              symbol: 'rust-analyzer cargo app 0.1.0 main().',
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
    writeFileSync(scipPath, encodeScipIndex(scipIndex));

    const inspectIo = makeIo();
    const inspectCode = await runScipCommand(['scip', 'inspect', scipPath, '--json'], {
      home: homeDir,
      cwd: repoDir,
      io: inspectIo.io,
    });
    expect(inspectCode).toBe(0);
    const inspected = JSON.parse(inspectIo.stdout) as { ok: boolean; documentCount: number };
    expect(inspected.ok).toBe(true);
    expect(inspected.documentCount).toBe(2);

    const importIo = makeIo();
    const importCode = await runScipCommand(
      ['scip', 'import', scipPath, repoDir, '--in-repo', '--json'],
      {
        home: homeDir,
        cwd: repoDir,
        io: importIo.io,
      },
    );
    expect(importCode).toBe(0);
    const imported = JSON.parse(importIo.stdout) as { ok: boolean; storedInRepo: boolean };
    expect(imported.ok).toBe(true);
    expect(imported.storedInRepo).toBe(true);
    expect(existsSync(join(repoDir, '.salidium/index.scip'))).toBe(true);

    // Run `salidium review --precise --json` on the pure-Rust repo: auto-detects `.salidium/index.scip`!
    const review = async () => {
      const reviewIo = makeIo();
      const reviewCode = await runReviewCommand(['review', repoDir, '--precise', '--json'], {
        home: homeDir,
        cwd: repoDir,
        io: reviewIo.io,
      });
      expect(reviewCode).toBe(0);
      return (JSON.parse(reviewIo.stdout) as { precise: Record<string, unknown> }).precise;
    };
    expect(await review()).toMatchObject({
      scipLoaded: true,
      scipSource: 'in-repo',
      buildComplete: true,
      notes: [],
    });

    // The index knows nothing of an edit that was made after it, so it is not complete any more.
    writeFileSync(join(repoDir, 'src/core.rs'), 'pub fn compute() -> i32 {\n    43\n}\n');
    expect(await review()).toMatchObject({
      scipLoaded: true,
      scipDocuments: 1,
      buildComplete: false,
      notes: [expect.stringMatching(/^The SCIP index is old for 1 file \(src\/core\.rs\)\./)],
    });

    // Names answer for the files that the index does not speak for, on either side of a call.
    const impact = async () => {
      const io = makeIo();
      const argv = ['graph', 'impact', repoDir, '--symbol=compute', '--precise', '--json'];
      expect(await runGraphCommand(argv, { home: homeDir, cwd: repoDir, io: io.io })).toBe(0);
      return (JSON.parse(io.stdout) as { impact: Record<string, unknown> }).impact;
    };
    const byName = { affectedFiles: ['src/main.rs'], soundness: { complete: false } };
    expect(await impact()).toMatchObject(byName);
    writeFileSync(join(repoDir, 'src/core.rs'), 'pub fn compute() -> i32 {\n    42\n}\n');
    writeFileSync(
      join(repoDir, 'src/main.rs'),
      'mod core;\nfn main() {\n    let _ = core::compute() + 1;\n}\n',
    );
    expect(await impact()).toMatchObject(byName);
  });
});

describe('Wave 6 CLI & MCP: salidium tests, affected_tests, and check_patch', () => {
  it('runs salidium tests --base HEAD~1 --json and MCP affected_tests & check_patch read-only', async () => {
    const { repoDir, homeDir } = initGitRepo({
      'src/calc.ts': 'export function double(n: number) { return n * 2; }\n',
      'src/calc.test.ts': "import { double } from './calc.ts';\nconsole.log(double(2));\n",
      'src/other.test.ts': 'console.log(123);\n',
      'src/index.ts': 'export function boot() { return 1; }\n',
    });

    // Make a second commit modifying src/calc.ts and src/index.ts
    writeFileSync(
      join(repoDir, 'src/calc.ts'),
      'export function double(n: number) { return n * 3; }\n',
    );
    writeFileSync(join(repoDir, 'src/index.ts'), 'export function boot() { return 2; }\n');
    execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'update calc and index'], {
      stdio: 'ignore',
    });

    const testsIo = makeIo();
    const code = await runTestsCommand(['tests', repoDir, '--base', 'HEAD~1', '--json'], {
      home: homeDir,
      cwd: repoDir,
      io: testsIo.io,
    });
    expect(code).toBe(0);
    const cliOut = JSON.parse(testsIo.stdout) as {
      report: {
        provedTests: Array<{ path: string }>;
        uncoveredEntrypoints: Array<{ path: string }>;
      };
    };
    expect(cliOut.report.provedTests.map((t) => t.path)).toContain('src/calc.test.ts');
    expect(cliOut.report.provedTests.map((t) => t.path)).not.toContain('src/other.test.ts');
    expect(cliOut.report.uncoveredEntrypoints.map((u) => u.path)).toContain('src/index.ts');

    // MCP affected_tests
    const mcpTests = (await handleEngineMcpToolCall(
      1,
      'affected_tests',
      { cwd: repoDir, baseRef: 'HEAD~1' },
      homeDir,
      repoDir,
    )) as {
      result: {
        isError: boolean;
        structuredContent: { report: { provedTests: Array<{ path: string }> } };
      };
    };
    expect(mcpTests.result.isError).toBe(false);
    expect(mcpTests.result.structuredContent.report.provedTests.map((t) => t.path)).toContain(
      'src/calc.test.ts',
    );
    expect(JSON.stringify(mcpTests)).not.toContain(repoDir);

    // MCP check_patch (strictly read-only, blocks SQL injection patch)
    const badPatch = [
      '--- a/src/index.ts',
      '+++ b/src/index.ts',
      '@@ -1,1 +1,4 @@',
      '-export function boot() { return 2; }',
      '+export function boot(req: any, db: any) {',
      '+  const id = req.query.id;',
      `+  return db.query(\`SELECT * FROM users WHERE id = \${id}\`);`,
      '+}',
      '',
    ].join('\n');
    const mcpPatch = (await handleEngineMcpToolCall(
      2,
      'check_patch',
      { cwd: repoDir, patch: badPatch },
      homeDir,
      repoDir,
    )) as {
      result: {
        isError: boolean;
        structuredContent: { readOnly: boolean; result: { verdict: string } };
      };
    };
    expect(mcpPatch.result.isError).toBe(false);
    expect(mcpPatch.result.structuredContent.readOnly).toBe(true);
    expect(mcpPatch.result.structuredContent.result.verdict).toBe('block');
    expect(JSON.stringify(mcpPatch)).not.toContain(repoDir);
    // Verify disk file was untouched
    expect(readFileSync(join(repoDir, 'src/index.ts'), 'utf8')).toContain('return 2;');
  });
});

describe('Wave 6 CLI: mcp install, hook install, adversarial config hardening & SARIF CI template', () => {
  it('installs MCP configs idempotently across all 4 clients with --dry-run and refuses corrupt JSON/injection', () => {
    const baseDir = makeTempDir('salidium-mcp-cfg-');

    // Pre-populate existing Claude JSON and Codex TOML to verify preservation
    writeFileSync(
      join(baseDir, '.claude.json'),
      JSON.stringify(
        { theme: 'dark', mcpServers: { existing: { command: 'other', args: [] } } },
        null,
        2,
      ),
    );
    mkdirSync(join(baseDir, '.codex'), { recursive: true });
    writeFileSync(join(baseDir, '.codex/config.toml'), 'model = "o3"\n');

    // 1. Dry-run touches nothing
    const dry = installMcpClientConfigs({ baseDir, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.entries).toHaveLength(4);
    expect(dry.entries.find((e) => e.target === 'claude-code')?.status).toBe('would-update');
    expect(dry.entries.find((e) => e.target === 'cursor')?.status).toBe('would-create');
    expect(existsSync(join(baseDir, '.cursor/mcp.json'))).toBe(false);

    // 2. Real install across all 4 clients
    const applied = installMcpClientConfigs({ baseDir });
    expect(applied.ok).toBe(true);
    const claudeCfg = JSON.parse(readFileSync(join(baseDir, '.claude.json'), 'utf8')) as {
      theme: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(claudeCfg.theme).toBe('dark');
    expect(claudeCfg.mcpServers.existing?.command).toBe('other');
    expect(claudeCfg.mcpServers.salidium).toEqual({ command: 'salidium', args: ['mcp'] });
    expect(statSync(join(baseDir, '.claude.json')).mode & 0o077).toBe(0);

    const codexToml = readFileSync(join(baseDir, '.codex/config.toml'), 'utf8');
    expect(codexToml).toContain('model = "o3"');
    expect(codexToml).toContain('[mcp_servers.salidium]');

    expect(existsSync(join(baseDir, '.cursor/mcp.json'))).toBe(true);
    expect(existsSync(join(baseDir, '.gemini/antigravity/mcp_config.json'))).toBe(true);

    // 3. Idempotency: second run is unchanged for all 4 clients
    const second = installMcpClientConfigs({ baseDir });
    expect(second.ok).toBe(true);
    expect(second.entries.every((e) => e.status === 'unchanged')).toBe(true);

    // 4. Adversarial: corrupt JSON refused without clobbering
    const corruptDir = makeTempDir('salidium-mcp-corrupt-');
    writeFileSync(join(corruptDir, '.claude.json'), '{not valid json');
    const corruptRes = installMcpClientConfigs({ baseDir: corruptDir, targets: ['claude-code'] });
    expect(corruptRes.ok).toBe(false);
    expect(corruptRes.entries[0]?.reason).toContain('is not valid JSON');
    expect(readFileSync(join(corruptDir, '.claude.json'), 'utf8')).toBe('{not valid json');

    // 5. Adversarial: shell injection in --command refused
    const io = makeIo();
    const injCode = runMcpInstallCommand(
      [
        'mcp',
        'install',
        'claude-code',
        `--config-dir=${baseDir}`,
        '--command=salidium;rm -rf /',
        '--json',
      ],
      { io: io.io },
    );
    expect(injCode).toBe(1);
  });

  it('installs/uninstalls git hooks safely, preserves user hooks, and refuses symlinks/injection', () => {
    const { repoDir, homeDir } = initGitRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const preCommitPath = join(repoDir, '.git/hooks/pre-commit');
    mkdirSync(join(repoDir, '.git/hooks'), { recursive: true });
    writeFileSync(preCommitPath, '#!/bin/sh\necho "user hook"\n', { mode: 0o700 });

    // 1. Dry-run leaves file unchanged
    const dry = installGitHooks({ repoRoot: repoDir, hooks: ['pre-commit'], dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.entries[0]?.status).toBe('would-update');
    expect(readFileSync(preCommitPath, 'utf8')).not.toContain('salidium-gate');

    // 2. Real install preserves existing script & adds marker block
    const inst = installGitHooks({
      repoRoot: repoDir,
      hooks: ['pre-commit', 'pre-push'],
      failOnRisk: 'high',
    });
    expect(inst.ok).toBe(true);
    const content = readFileSync(preCommitPath, 'utf8');
    expect(content).toContain('echo "user hook"');
    expect(content).toContain('# >>> salidium-gate >>>');
    expect(content).toContain('--fail-on-risk=high');

    // 3. Idempotent second run
    const inst2 = installGitHooks({
      repoRoot: repoDir,
      hooks: ['pre-commit', 'pre-push'],
      failOnRisk: 'high',
    });
    expect(inst2.entries.every((e) => e.status === 'unchanged')).toBe(true);

    // 4. Uninstall strips ONLY the managed block and keeps user hook intact
    const uninst = installGitHooks({
      repoRoot: repoDir,
      hooks: ['pre-commit', 'pre-push'],
      uninstall: true,
    });
    expect(uninst.ok).toBe(true);
    const afterUninst = readFileSync(preCommitPath, 'utf8');
    expect(afterUninst).toContain('echo "user hook"');
    expect(afterUninst).not.toContain('salidium-gate');
    expect(existsSync(join(repoDir, '.git/hooks/pre-push'))).toBe(false);

    // 5. Adversarial: symlinked hook file refused
    const outside = join(makeTempDir('hook-out-'), 'target.sh');
    writeFileSync(outside, '#!/bin/sh\n');
    symlinkSync(outside, join(repoDir, '.git/hooks/pre-push'));
    const symHook = installGitHooks({ repoRoot: repoDir, hooks: ['pre-push'] });
    expect(symHook.ok).toBe(false);
    expect(symHook.entries[0]?.reason).toBe('symlink-refused');

    // 6. Adversarial: invalid --fail-on-risk refused
    const io = makeIo();
    const badCode = runHookCommand(
      ['hook', 'install', 'pre-commit', repoDir, '--fail-on-risk=high;whoami', '--json'],
      { home: homeDir, cwd: repoDir, io: io.io },
    );
    expect(badCode).toBe(2);
  });

  it('refuses unmatched git hook markers without deleting user lines', () => {
    const { repoDir } = initGitRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const preCommitPath = join(repoDir, '.git/hooks/pre-commit');
    mkdirSync(join(repoDir, '.git/hooks'), { recursive: true });
    const broken = '#!/bin/sh\n# >>> salidium-gate >>>\necho "critical check"\n';
    writeFileSync(preCommitPath, broken, { mode: 0o755 });

    const inst = installGitHooks({ repoRoot: repoDir, hooks: ['pre-commit'] });
    expect(inst.ok).toBe(false);
    expect(inst.entries[0]?.status).toBe('refused');
    expect(readFileSync(preCommitPath, 'utf8')).toBe(broken);

    const uninst = installGitHooks({ repoRoot: repoDir, hooks: ['pre-commit'], uninstall: true });
    expect(uninst.ok).toBe(false);
    expect(uninst.entries[0]?.status).toBe('refused');
    expect(readFileSync(preCommitPath, 'utf8')).toBe(broken);

    // Valid block followed by an extra unclosed start marker must refuse.
    const trailingOpen = [
      '#!/bin/sh',
      '# >>> salidium-gate >>>',
      'echo "old"',
      '# <<< salidium-gate <<<',
      'echo "user line"',
      '# >>> salidium-gate >>>',
      '',
    ].join('\n');
    writeFileSync(preCommitPath, trailingOpen, { mode: 0o755 });
    const trailRes = installGitHooks({ repoRoot: repoDir, hooks: ['pre-commit'] });
    expect(trailRes.ok).toBe(false);
    expect(trailRes.entries[0]?.reason).toBe('unmatched-salidium-marker');
    expect(readFileSync(preCommitPath, 'utf8')).toBe(trailingOpen);

    // Duplicate complete marker blocks must also refuse.
    const dupBlocks = [
      '#!/bin/sh',
      '# >>> salidium-gate >>>',
      'echo "first"',
      '# <<< salidium-gate <<<',
      '# >>> salidium-gate >>>',
      'echo "second"',
      '# <<< salidium-gate <<<',
      '',
    ].join('\n');
    writeFileSync(preCommitPath, dupBlocks, { mode: 0o755 });
    const dupRes = installGitHooks({ repoRoot: repoDir, hooks: ['pre-commit'] });
    expect(dupRes.ok).toBe(false);
    expect(dupRes.entries[0]?.reason).toBe('unmatched-salidium-marker');
    expect(readFileSync(preCommitPath, 'utf8')).toBe(dupBlocks);

    // Extra closing marker must also refuse.
    const extraEnd = [
      '#!/bin/sh',
      '# >>> salidium-gate >>>',
      'echo "only"',
      '# <<< salidium-gate <<<',
      '# <<< salidium-gate <<<',
      '',
    ].join('\n');
    writeFileSync(preCommitPath, extraEnd, { mode: 0o755 });
    const endRes = installGitHooks({ repoRoot: repoDir, hooks: ['pre-commit'] });
    expect(endRes.ok).toBe(false);
    expect(endRes.entries[0]?.reason).toBe('unmatched-salidium-marker');
    expect(readFileSync(preCommitPath, 'utf8')).toBe(extraEnd);
  });

  it('validates hook flags before writing git hooks, prints config paths, and aligns bare hook uninstall', () => {
    const { repoDir, homeDir } = initGitRepo({ 'src/a.ts': 'export const a = 1;\n' });
    const cfgDir = makeTempDir('salidium-hook-cfg-');
    const preCommitPath = join(repoDir, '.git/hooks/pre-commit');
    const prePushPath = join(repoDir, '.git/hooks/pre-push');

    // Invalid --agent-hooks, unknown --dryrun, and missing values must fail before writing git hooks.
    expect(
      runHookCommand(['hook', 'install', 'pre-commit', repoDir, '--agent-hooks=bogus'], {
        home: homeDir,
        cwd: repoDir,
        io: makeIo().io,
      }),
    ).toBe(2);
    expect(existsSync(preCommitPath)).toBe(false);

    expect(
      runHookCommand(['hook', 'install', 'pre-commit', repoDir, '--dryrun'], {
        home: homeDir,
        cwd: repoDir,
        io: makeIo().io,
      }),
    ).toBe(2);
    expect(existsSync(preCommitPath)).toBe(false);

    for (const flag of ['--fail-on-risk', '--agent-hooks']) {
      expect(
        runHookCommand(['hook', 'install', 'pre-commit', repoDir, flag], {
          home: homeDir,
          cwd: repoDir,
          io: makeIo().io,
        }),
      ).toBe(2);
      expect(existsSync(preCommitPath)).toBe(false);
    }

    // Corrupt guardrail config must refuse before writing git hooks, and include [configPath] in text.
    const claudeSettings = join(cfgDir, '.claude', 'settings.json');
    mkdirSync(join(cfgDir, '.claude'), { recursive: true });
    writeFileSync(claudeSettings, '{broken', 'utf8');
    const corruptIo = makeIo();
    expect(
      runHookCommand(
        [
          'hook',
          'install',
          'pre-commit',
          repoDir,
          '--agent-hooks=claude-code',
          `--config-dir=${cfgDir}`,
        ],
        { home: homeDir, cwd: repoDir, io: corruptIo.io },
      ),
    ).toBe(1);
    expect(existsSync(preCommitPath)).toBe(false);
    expect(corruptIo.stdout).toContain(`[${claudeSettings}]`);

    // Read-only guardrail config or parent dir must refuse during preflight before writing git hooks (non-root only).
    if (process.getuid?.() !== 0) {
      writeFileSync(claudeSettings, '{}\n', 'utf8');
      chmodSync(claudeSettings, 0o444);
      const roIo = makeIo();
      try {
        expect(
          runHookCommand(
            [
              'hook',
              'install',
              'pre-commit',
              repoDir,
              '--agent-hooks=claude-code',
              `--config-dir=${cfgDir}`,
            ],
            { home: homeDir, cwd: repoDir, io: roIo.io },
          ),
        ).toBe(1);
        expect(existsSync(preCommitPath)).toBe(false);
        expect(roIo.stdout).toContain('read-only');
      } finally {
        chmodSync(claudeSettings, 0o644);
      }

      // Read-only file on dry-run uninstall (would-remove) must also refuse.
      writeFileSync(
        claudeSettings,
        JSON.stringify({ hooks: { PreToolUse: [{ salidiumManaged: true }] } }, null, 2),
        'utf8',
      );
      chmodSync(claudeSettings, 0o444);
      const roDryUninstallIo = makeIo();
      try {
        expect(
          runHookCommand(
            [
              'hook',
              'install',
              'pre-commit',
              repoDir,
              '--agent-hooks=claude-code',
              `--config-dir=${cfgDir}`,
              '--dry-run',
              '--uninstall',
            ],
            { home: homeDir, cwd: repoDir, io: roDryUninstallIo.io },
          ),
        ).toBe(1);
        expect(roDryUninstallIo.stdout).toContain('read-only');
      } finally {
        chmodSync(claudeSettings, 0o644);
      }

      // Read-only parent directory (missing .claude dir) must refuse before writing git hooks.
      const roCfgDir = makeTempDir('salidium-hook-ro-dir-');
      chmodSync(roCfgDir, 0o555);
      const roDirIo = makeIo();
      try {
        expect(
          runHookCommand(
            [
              'hook',
              'install',
              'pre-commit',
              repoDir,
              '--agent-hooks=claude-code',
              `--config-dir=${roCfgDir}`,
            ],
            { home: homeDir, cwd: repoDir, io: roDirIo.io },
          ),
        ).toBe(1);
        expect(existsSync(preCommitPath)).toBe(false);
        expect(roDirIo.stdout).toContain('read-only');
      } finally {
        chmodSync(roCfgDir, 0o755);
      }
    }

    // Valid install of both git hooks + claude guardrail, then bare `hook uninstall` removes all of them.
    writeFileSync(claudeSettings, '{}\n', 'utf8');
    const instIo = makeIo();
    expect(
      runHookCommand(
        ['hook', 'install', 'all', repoDir, '--agent-hooks=claude-code', `--config-dir=${cfgDir}`],
        { home: homeDir, cwd: repoDir, io: instIo.io },
      ),
    ).toBe(0);
    expect(instIo.stdout).toContain(`[${claudeSettings}]`);
    expect(existsSync(preCommitPath)).toBe(true);
    expect(existsSync(prePushPath)).toBe(true);
    expect(readFileSync(claudeSettings, 'utf8')).toContain('salidium-pre-tool-check-patch');

    const uninstIo = makeIo();
    expect(
      runHookCommand(['hook', 'uninstall', `--config-dir=${cfgDir}`], {
        home: homeDir,
        cwd: repoDir,
        io: uninstIo.io,
      }),
    ).toBe(0);
    expect(existsSync(preCommitPath)).toBe(false);
    expect(existsSync(prePushPath)).toBe(false);
    expect(readFileSync(claudeSettings, 'utf8')).not.toContain('salidium-pre-tool-check-patch');

    // Bare `hook uninstall` also succeeds outside a git repo.
    const outside = makeTempDir('salidium-no-git-');
    expect(
      runHookCommand(['hook', 'uninstall', `--config-dir=${cfgDir}`], {
        home: homeDir,
        cwd: outside,
        io: makeIo().io,
      }),
    ).toBe(0);
  });

  it('ships a verified GitHub Actions SARIF 2.1.0 workflow template with minimal permissions and zero API keys', () => {
    const wfPath = join(REPO_ROOT, 'docs/ci/salidium-review.yml');
    expect(existsSync(wfPath)).toBe(true);
    const text = readFileSync(wfPath, 'utf8');
    expect(text).toContain('contents: read');
    expect(text).toContain('security-events: write');
    expect(text).toContain('--format=sarif');
    expect(text).toContain('github/codeql-action/upload-sarif@v3');
    expect(text).not.toMatch(/API_KEY|ANTHROPIC|OPENAI|GEMINI_API/i);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });
});
