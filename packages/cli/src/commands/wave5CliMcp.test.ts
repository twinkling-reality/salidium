/**
 * Wave 5 CLI & MCP integration and adversarial security tests:
 * - Commit-range review (`--base`, `--head`), `--format markdown | sarif`, `--fail-on-invariant`,
 *   `--fail-on-risk`, secret redaction & injection safety.
 * - Opt-in `--precise` CLI + MCP compiler soundness (`proved-unused`, `complete: true -> false`).
 * - `salidium invariants init | check | drift --record`.
 * - `salidium checkpoint build | inspect | export | import` + tampered/zip-bomb rejection.
 * - Multi-repo `--repo` cross-service `resolveLinks` + fail-closed `TrustZone` & `--nda-lock`.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EngineCliIo,
  runCheckpointCommand,
  runDiagnosticsCommand,
  runInvariantsCommand,
  runReviewCommand,
} from './engineCli.ts';
import { handleMcpRequestAsync } from './mcp.ts';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function captureIo(): { io: EngineCliIo; readonly stdout: string; readonly stderr: string } {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      out: (text) => {
        stdout += text;
      },
      err: (text) => {
        stderr += text;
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

function initRepo(dir: string, files: Record<string, string>): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'dev@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Dev'], { stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

describe('Wave 5 CI/PR review, invariants CLI, checkpoint CLI, precise mode, and multi-repo workspaces', () => {
  it('supports --base/--head commit-range review, Markdown & SARIF 2.1.0 with redaction, and CI exit codes', async () => {
    const tmp = makeTempDir('salidium-w5-ci-');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'service');

    initRepo(repo, {
      'src/db/store.ts': 'export function getUser(id: string): string { return id; }\n',
      'src/api/routes.ts':
        "import { getUser } from '../db/store.ts';\nexport function handleGet(id: string): string { return getUser(id); }\n",
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'db-no-api',
            kind: 'layer-boundary',
            severity: 'must',
            description:
              'db must not import api | <script>alert(1)</script> ghp_1234567890abcdefghij1234567890abcd',
            fromPrefix: 'src/db',
            forbiddenTargetPrefixes: ['src/api'],
          },
        ],
      }),
    });

    // Create a PR feature branch that violates db-no-api
    execFileSync('git', ['-C', repo, 'checkout', '-b', 'feature/bad-import'], { stdio: 'ignore' });
    writeFileSync(
      join(repo, 'src/db/store.ts'),
      "import { handleGet } from '../api/routes.ts';\nexport function getUser(id: string): string { return handleGet(id); }\n",
      'utf8',
    );
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repo, 'commit', '-m', 'introduce boundary leak'], {
      stdio: 'ignore',
    });

    // Markdown output + --fail-on-invariant -> exit code 1, sanitized HTML, redacted secret, zero em/en dashes
    const mdCap = captureIo();
    const mdCode = await runReviewCommand(
      [
        'review',
        repo,
        '--base=main',
        '--head=feature/bad-import',
        '--format=markdown',
        '--fail-on-invariant',
      ],
      { home, cwd: tmp, io: mdCap.io },
    );
    expect(mdCode).toBe(1);
    expect(mdCap.stdout).toContain('## Salidium Change Review:');
    expect(mdCap.stdout).toContain('main..feature/bad-import');
    expect(mdCap.stdout).toContain('db-no-api');
    expect(mdCap.stdout).not.toContain('<script>');
    expect(mdCap.stdout).not.toContain('ghp_1234567890');
    expect(mdCap.stdout).not.toMatch(/[\u2013\u2014]/);

    // SARIF 2.1.0 output + --fail-on-risk=high -> exit code 1
    const sarifCap = captureIo();
    const sarifCode = await runReviewCommand(
      [
        'review',
        repo,
        '--base',
        'main',
        '--head',
        'feature/bad-import',
        '--format',
        'sarif',
        '--fail-on-risk',
        'high',
      ],
      { home, cwd: tmp, io: sarifCap.io },
    );
    expect(sarifCode).toBe(1);
    const sarif = JSON.parse(sarifCap.stdout) as {
      $schema: string;
      version: string;
      runs: Array<{
        tool: { driver: { name: string; rules: unknown[] } };
        results: Array<{
          ruleId: string;
          level: string;
          message: { text: string };
          locations: Array<{
            physicalLocation: { artifactLocation: { uri: string }; region: { startLine: number } };
          }>;
        }>;
      }>;
    };
    expect(sarif.version).toBe('2.1.0');
    expect(sarif.runs[0]?.tool.driver.name).toBe('Salidium');
    expect(sarif.runs[0]?.results.some((r) => r.ruleId === 'salidium/invariant/db-no-api')).toBe(
      true,
    );
    expect(sarifCap.stdout).not.toContain(repo);
    expect(sarifCap.stdout).not.toContain('ghp_1234567890');
    expect(sarifCap.stdout).not.toMatch(/[\u2013\u2014]/);
  });

  it('runs salidium invariants init | check | drift and checkpoint build | inspect | export | import', async () => {
    const tmp = makeTempDir('salidium-w5-inv-cp-');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'typed-app');
    const exportFile = join(tmp, 'ci-cache.slcp');

    const commit = initRepo(repo, {
      'package.json': JSON.stringify({ name: 'typed-app', private: true }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
        },
        include: ['src/**/*.ts'],
      }),
      'src/core.ts': [
        'export function multiply(n: number): number { return n * 2; }',
        'export function deadUnused(): number { return 7; }',
        '',
      ].join('\n'),
      'src/index.ts': [
        "import { multiply } from './core.js';",
        'export function run(n: number): number { return multiply(n); }',
        '',
      ].join('\n'),
    });

    // 1. salidium invariants init -> writes .salidium/invariants.json
    const initCap = captureIo();
    expect(
      await runInvariantsCommand(['invariants', 'init', repo, '--json'], {
        home,
        cwd: tmp,
        io: initCap.io,
      }),
    ).toBe(0);
    expect(existsSync(join(repo, '.salidium/invariants.json'))).toBe(true);

    // Second init without --force refuses overwrite cleanly
    const initAgain = captureIo();
    expect(
      await runInvariantsCommand(['invariants', 'init', repo], {
        home,
        cwd: tmp,
        io: initAgain.io,
      }),
    ).toBe(1);

    // 2. salidium invariants check + drift --record
    const checkCap = captureIo();
    expect(
      await runInvariantsCommand(['invariants', 'check', repo, '--json'], {
        home,
        cwd: tmp,
        io: checkCap.io,
      }),
    ).toBe(0);

    const driftCap = captureIo();
    expect(
      await runInvariantsCommand(['invariants', 'drift', repo, '--record', '--json'], {
        home,
        cwd: tmp,
        io: driftCap.io,
      }),
    ).toBe(0);
    const driftJson = JSON.parse(driftCap.stdout) as {
      recorded: boolean;
      drift: { snapshotsCount: number };
    };
    expect(driftJson.recorded).toBe(true);
    expect(driftJson.drift.snapshotsCount).toBe(1);

    // 3. salidium checkpoint build | inspect | export | import
    const buildCap = captureIo();
    expect(
      await runCheckpointCommand(['checkpoint', 'build', repo, '--json'], {
        home,
        cwd: tmp,
        io: buildCap.io,
      }),
    ).toBe(0);
    const buildJson = JSON.parse(buildCap.stdout) as {
      ok: boolean;
      commit: string;
      buildComplete: boolean;
    };
    expect(buildJson.ok).toBe(true);
    expect(buildJson.commit).toBe(commit);
    expect(buildJson.buildComplete).toBe(true);

    const inspCap = captureIo();
    expect(
      await runCheckpointCommand(['checkpoint', 'inspect', repo, '--json'], {
        home,
        cwd: tmp,
        io: inspCap.io,
      }),
    ).toBe(0);
    expect(JSON.parse(inspCap.stdout).ok).toBe(true);

    const expCap = captureIo();
    expect(
      await runCheckpointCommand(
        ['checkpoint', 'export', repo, `--output=${exportFile}`, '--json'],
        {
          home,
          cwd: tmp,
          io: expCap.io,
        },
      ),
    ).toBe(0);
    expect(existsSync(exportFile)).toBe(true);
    chmodSync(exportFile, 0o644);

    // Import into a brand-new Salidium home (simulating CI cache restore)
    const ciHome = join(tmp, 'ci-home');
    const impCap = captureIo();
    expect(
      await runCheckpointCommand(
        ['checkpoint', 'import', exportFile, repo, `--expected-commit=${commit}`, '--json'],
        { home: ciHome, cwd: tmp, io: impCap.io },
      ),
    ).toBe(0);
    const impJson = JSON.parse(impCap.stdout) as { ok: boolean; repoId: string };
    expect(impJson.ok).toBe(true);
    const restoredCp = join(
      ciHome,
      'engine',
      'snapshots',
      impJson.repoId,
      'precise-checkpoint.zst',
    );
    expect(statSync(restoredCp).mode & 0o777).toBe(0o600);

    // One of another repository is refused with the reason, and leaves nothing behind.
    const other = join(tmp, 'other');
    initRepo(other, { 'a.ts': 'export const other = 1;\n' });
    const otherHome = join(tmp, 'other-home');
    const refused = captureIo();
    expect(
      await runCheckpointCommand(['checkpoint', 'import', exportFile, other], {
        home: otherHome,
        cwd: tmp,
        io: refused.io,
      }),
    ).toBe(1);
    expect(refused.stderr).toContain(
      `it is for the commit ${commit.slice(0, 12)}, which this repository does not have`,
    );
    const refusedJson = captureIo();
    await runCheckpointCommand(['checkpoint', 'import', exportFile, other, '--json'], {
      home: otherHome,
      cwd: tmp,
      io: refusedJson.io,
    });
    expect(JSON.parse(refusedJson.stdout)).toMatchObject({
      ok: false,
      reason: 'commit-not-in-repository',
      commit,
    });
    const snapshots = join(otherHome, 'engine', 'snapshots');
    expect(existsSync(snapshots) ? readdirSync(snapshots) : []).toEqual([]);

    // Tampered import fails closed cleanly
    const badFile = join(tmp, 'corrupt.slcp');
    const tampered = Buffer.from(readFileSync(exportFile));
    tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff;
    writeFileSync(badFile, tampered);
    const badImp = captureIo();
    expect(
      await runCheckpointCommand(['checkpoint', 'import', badFile, repo, '--json'], {
        home: ciHome,
        cwd: tmp,
        io: badImp.io,
      }),
    ).toBe(1);

    // 4. Opt-in --precise diagnostics (CLI + MCP) proves deadUnused!
    const diagCap = captureIo();
    expect(
      await runDiagnosticsCommand(['diagnostics', repo, '--precise', '--json'], {
        home: ciHome,
        cwd: tmp,
        io: diagCap.io,
      }),
    ).toBe(0);
    const diagJson = JSON.parse(diagCap.stdout) as {
      precise: { buildComplete: boolean };
      diagnostics: {
        unreferencedExports: {
          provedUnusedCount: number;
          items: Array<{ name: string; status: string }>;
        };
      };
    };
    expect(diagJson.precise.buildComplete).toBe(true);
    expect(diagJson.diagnostics.unreferencedExports.provedUnusedCount).toBeGreaterThanOrEqual(1);
    expect(
      diagJson.diagnostics.unreferencedExports.items.some(
        (i) => i.name === 'deadUnused' && i.status === 'proved-unused',
      ),
    ).toBe(true);

    const mcpDiag = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: { name: 'repo_diagnostics', arguments: { precise: true } },
      },
      ciHome,
      { cwd: repo },
    );
    const mcpRes = (
      mcpDiag as {
        result: { isError: boolean; structuredContent: { precise: { buildComplete: boolean } } };
      }
    ).result;
    expect(mcpRes.isError).toBe(false);
    expect(mcpRes.structuredContent.precise.buildComplete).toBe(true);
  }, 45_000);

  it('resolves cross-service contracts across multiple attached repos and enforces TrustZone & NDA isolation', async () => {
    const tmp = makeTempDir('salidium-w5-multi-');
    const home = join(tmp, 'home');
    const backendRepo = join(tmp, 'backend');
    const frontendRepo = join(tmp, 'frontend');
    const clientBetaRepo = join(tmp, 'client-beta');

    initRepo(backendRepo, {
      'src/server.ts': [
        'export function register(app: { get: (p: string, fn: () => string) => void }) {',
        "  app.get('/api/v1/orders', () => 'ok');",
        '}',
        '',
      ].join('\n'),
    });

    initRepo(frontendRepo, {
      'src/client.ts': [
        'export async function fetchOrders(): Promise<Response> {',
        "  return fetch('/api/v1/orders');",
        '}',
        '',
      ].join('\n'),
    });

    initRepo(clientBetaRepo, {
      'src/secret.ts': 'export const BETA = 1;\n',
    });

    // Remove the /api/v1/orders endpoint in backend working tree -> cross-repo contract diff impacts frontend!
    writeFileSync(
      join(backendRepo, 'src/server.ts'),
      [
        'export function register(app: { get: (p: string, fn: () => string) => void }) {',
        "  app.get('/api/v2/orders', () => 'ok');",
        '}',
        '',
      ].join('\n'),
      'utf8',
    );

    const revCap = captureIo();
    expect(
      await runReviewCommand(
        ['review', backendRepo, `--repo=${frontendRepo}`, '--trust-zone=client:alpha', '--json'],
        { home, cwd: tmp, io: revCap.io },
      ),
    ).toBe(0);
    const revJson = JSON.parse(revCap.stdout) as {
      attachedRepos: Array<{ displayLabel: string }>;
      review: {
        contractDiffs: Array<{
          change: string;
          key: string;
          impactedCrossRepoTargets: Array<{ path: string }>;
        }>;
      };
    };
    expect(revJson.attachedRepos.length).toBe(1);
    const removedOrder = revJson.review.contractDiffs.find(
      (c) => c.change === 'removed' && c.key.includes('/api/v1/orders'),
    );
    expect(removedOrder).toBeDefined();
    expect(removedOrder?.impactedCrossRepoTargets.some((t) => t.path === 'src/client.ts')).toBe(
      true,
    );

    // Cross-client TrustZone attachment (client:alpha attaching client:beta) fails closed!
    await expect(
      runReviewCommand(
        [
          'review',
          backendRepo,
          `--repo=${clientBetaRepo}@client:beta`,
          '--trust-zone=client:alpha',
          '--json',
        ],
        { home, cwd: tmp, io: captureIo().io },
      ),
    ).rejects.toThrow(/TrustZone/);

    // --nda-lock refuses ANY external multi-repo attachment fail-closed!
    await expect(
      runReviewCommand(
        [
          'review',
          backendRepo,
          `--repo=${frontendRepo}`,
          '--trust-zone=client:alpha',
          '--nda-lock',
          '--json',
        ],
        { home, cwd: tmp, io: captureIo().io },
      ),
    ).rejects.toThrow(/NDA lock/);
  });
});
