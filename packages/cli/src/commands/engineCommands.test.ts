/**
 * Integration and adversarial security tests for Salidium CLI engine commands
 * (`review`, `diagnostics`, `graph`, `explore`, `pack`, `catalog`, `compare`, `tour`)
 * and all 10 read-only local stdio MCP engine tools.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PortfolioCatalog } from '@salidium/engine';
import { afterEach, describe, expect, it } from 'vitest';
import {
  runCatalogCommand,
  runCompareCommand,
  runDiagnosticsCommand,
  runExploreCommand,
  runGraphCommand,
  runPackCommand,
  runReviewCommand,
  runTourCommand,
} from './engineCli.ts';
import { engineDataDirs } from './engineRuntime.ts';
import { handleMcpRequestAsync } from './mcp.ts';

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function initRepo(dir: string, files: Record<string, string>): void {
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
}

function captureIo() {
  let stdout = '';
  let stderr = '';
  return {
    io: {
      out: (text: string) => {
        stdout += text;
      },
      err: (text: string) => {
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

describe('Salidium developer CLI engine commands', () => {
  it('runs review, diagnostics, graph, explore, pack, and tour in JSON and text modes', async () => {
    const tmp = makeTempDir('salidium-cli-eng-');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');

    initRepo(repo, {
      'package.json': JSON.stringify({ name: 'cli-fixture', exports: { '.': './src/api.ts' } }),
      'src/db/repo.ts':
        'export function fetchItem(id: string): string { return id; }\nexport function unusedExport(): number { return 7; }\n',
      'src/service/items.ts':
        "import { fetchItem } from '../db/repo.ts';\nexport function getItem(id: string): string { return fetchItem(id); }\n",
      'src/api.ts':
        "import { getItem } from './service/items.ts';\nexport function handleItem(id: string): string { return getItem(id); }\n",
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'db-no-api',
            kind: 'layer-boundary',
            severity: 'must',
            description: 'db layer must not depend on api layer',
            fromPrefix: 'src/db',
            forbiddenTargetPrefixes: ['src/api.ts'],
          },
        ],
      }),
    });

    // Introduce a working-tree invariant violation
    writeFileSync(
      join(repo, 'src/db/repo.ts'),
      "import { handleItem } from '../api.ts';\nexport function fetchItem(id: string): string { return handleItem(id); }\nexport function unusedExport(): number { return 7; }\n",
    );

    // 1. salidium review --export-constraints --pack --record-drift --json
    const reviewCap = captureIo();
    const reviewCode = await runReviewCommand(
      ['review', repo, '--export-constraints', '--pack', '--record-drift', '--json'],
      { home, cwd: tmp, io: reviewCap.io },
    );
    expect(reviewCode).toBe(0);
    expect(reviewCap.stdout).not.toContain(repo);
    expect(reviewCap.stdout).not.toContain(home);
    const reviewJson = JSON.parse(reviewCap.stdout) as {
      review: { dirty: boolean; invariantReport?: { violations: { ruleId: string }[] } };
      constraints: { constraints: { category: string }[] };
      pack: { ranges: unknown[] };
      drift: { snapshotsCount: number };
    };
    expect(reviewJson.review.dirty).toBe(true);
    expect(
      reviewJson.review.invariantReport?.violations.some((v) => v.ruleId === 'db-no-api'),
    ).toBe(true);
    expect(reviewJson.constraints.constraints.some((c) => c.category === 'invariant')).toBe(true);
    expect(reviewJson.pack.ranges.length).toBeGreaterThan(0);
    expect(reviewJson.drift.snapshotsCount).toBe(1);

    // Human-readable review output contains zero em/en dashes
    const reviewTxt = captureIo();
    expect(
      await runReviewCommand(['review', repo, '--export-constraints'], {
        home,
        cwd: tmp,
        io: reviewTxt.io,
      }),
    ).toBe(0);
    expect(reviewTxt.stdout).toContain('Change Review:');
    expect(reviewTxt.stdout).not.toMatch(/[\u2013\u2014]/);

    // 2. salidium diagnostics --drift --json
    const diagCap = captureIo();
    expect(
      await runDiagnosticsCommand(['diagnostics', repo, '--drift', '--json'], {
        home,
        cwd: tmp,
        io: diagCap.io,
      }),
    ).toBe(0);
    const diagJson = JSON.parse(diagCap.stdout) as {
      diagnostics: { unreferencedExports?: { provedUnusedCount: number; unprovedCount: number } };
      drift: { snapshotsCount: number };
    };
    expect(diagJson.diagnostics.unreferencedExports?.provedUnusedCount).toBe(0);
    expect(diagJson.diagnostics.unreferencedExports?.unprovedCount).toBeGreaterThan(0);
    expect(diagJson.drift.snapshotsCount).toBe(1);

    // 3. salidium graph overview / expand / trace / impact + explore
    const ovCap = captureIo();
    expect(
      await runGraphCommand(
        [
          'graph',
          'overview',
          repo,
          '--depth=1',
          '--audience=onboarding',
          '--ref-tech=django',
          '--json',
        ],
        { home, cwd: tmp, io: ovCap.io },
      ),
    ).toBe(0);
    const ovJson = JSON.parse(ovCap.stdout) as {
      overview: { subsystems: { id: string }[]; projected?: { engineeringIdentity: string }[] };
    };
    expect(ovJson.overview.subsystems.length).toBeGreaterThan(0);
    expect(ovJson.overview.projected?.every((p) => p.engineeringIdentity.length > 0)).toBe(true);

    const firstNode = ovJson.overview.subsystems[0]?.id ?? '';
    const expCap = captureIo();
    expect(
      await runGraphCommand(['graph', 'expand', firstNode, repo, '--json'], {
        home,
        cwd: tmp,
        io: expCap.io,
      }),
    ).toBe(0);
    expect(JSON.parse(expCap.stdout).expanded.nodeId).toBe(firstNode);

    const trCap = captureIo();
    expect(
      await runGraphCommand(['graph', 'trace', repo, '--symbol=handleItem', '--json'], {
        home,
        cwd: tmp,
        io: trCap.io,
      }),
    ).toBe(0);
    expect(JSON.parse(trCap.stdout).trace.hops.length).toBeGreaterThanOrEqual(1);

    const impCap = captureIo();
    expect(
      await runGraphCommand(
        ['graph', 'impact', repo, '--symbol=fetchItem', '--direction=reverse', '--json'],
        { home, cwd: tmp, io: impCap.io },
      ),
    ).toBe(0);
    expect(JSON.parse(impCap.stdout).impact.affectedFiles).toContain('src/service/items.ts');

    const exploreCap = captureIo();
    expect(
      await runExploreCommand(['explore', repo, '--no-open', '--json'], {
        home,
        cwd: tmp,
        io: exploreCap.io,
      }),
    ).toBe(0);
    expect(JSON.parse(exploreCap.stdout).overview.subsystems.length).toBeGreaterThan(0);

    // 4. salidium pack with --already-shown deduplication
    const pack1Cap = captureIo();
    expect(
      await runPackCommand(['pack', repo, '--query=getItem', '--budget-tokens=600', '--json'], {
        home,
        cwd: tmp,
        io: pack1Cap.io,
      }),
    ).toBe(0);
    const pack1 = JSON.parse(pack1Cap.stdout) as {
      pack: { locs: { path: string; startLine: number; endLine: number }[]; ranges: unknown[] };
    };
    expect(pack1.pack.ranges.length).toBeGreaterThan(0);

    const shownFlags = pack1.pack.locs.map(
      (l) => `--already-shown=${l.path}:${l.startLine}-${l.endLine}`,
    );
    const pack2Cap = captureIo();
    expect(
      await runPackCommand(
        ['pack', repo, '--query=getItem', '--budget-tokens=600', ...shownFlags, '--json'],
        { home, cwd: tmp, io: pack2Cap.io },
      ),
    ).toBe(0);
    expect(JSON.parse(pack2Cap.stdout).pack.ranges).toHaveLength(0);

    // 5. salidium tour --list-curated & local commit-pinned tour
    const curCap = captureIo();
    expect(
      await runTourCommand(['tour', '--list-curated', '--json'], { home, cwd: tmp, io: curCap.io }),
    ).toBe(0);
    expect(JSON.parse(curCap.stdout).curated.length).toBeGreaterThan(0);

    const localTourCap = captureIo();
    expect(
      await runTourCommand(['tour', repo, '--max-steps=5', '--json'], {
        home,
        cwd: tmp,
        io: localTourCap.io,
      }),
    ).toBe(0);
    const tourJson = JSON.parse(localTourCap.stdout) as {
      valid: boolean;
      readOnly: boolean;
      view: { kind: string; steps: unknown[] };
    };
    expect(tourJson.valid).toBe(true);
    expect(tourJson.readOnly).toBe(true);
    expect(tourJson.view.kind).toBe('tour');
    expect(tourJson.view.steps.length).toBeGreaterThan(0);
  });

  it('runs catalog and compare with fail-closed TrustZone and NDA lock enforcement', async () => {
    const tmp = makeTempDir('salidium-cli-cat-');
    const home = join(tmp, 'home');
    const activeRepo = join(tmp, 'active');
    const ossRepo = join(tmp, 'oss-ref');
    const clientBetaRepo = join(tmp, 'client-beta');

    initRepo(activeRepo, {
      'src/router.ts': 'export function route(path: string): string { return path; }\n',
    });
    initRepo(ossRepo, {
      'src/dispatch.ts': 'export function dispatch(path: string): string { return path; }\n',
    });
    initRepo(clientBetaRepo, {
      'src/proprietary.ts': 'export const BETA_INTERNAL = 12345;\n',
    });

    // Seed catalog via PortfolioCatalog with tmp as home (so tmpdir roots pass home-containment)
    const dirs = engineDataDirs(home);
    const cat = PortfolioCatalog.open({ dataDir: dirs.catalogDir, home: tmp });
    let ossCatalogId = '';
    let betaCatalogId = '';
    try {
      cat.addRoot({ path: ossRepo, trustZone: 'oss-reference', label: 'OSS Reference' });
      cat.addRoot({ path: clientBetaRepo, trustZone: 'client:beta', label: 'Client Beta' });
      cat.rescanAll();
      const ossRepos = cat.listRepos({ workspaceTrustZone: 'oss-reference' }).repos;
      ossCatalogId = ossRepos[0]?.catalogId ?? '';
      const betaRepos = cat.listRepos({ workspaceTrustZone: 'client:beta' }).repos;
      betaCatalogId = betaRepos.find((r) => r.trustZone === 'client:beta')?.catalogId ?? '';
    } finally {
      cat.close();
    }
    expect(ossCatalogId).toMatch(/^[0-9a-f]{16}$/);
    expect(betaCatalogId).toMatch(/^[0-9a-f]{16}$/);

    // Recall from client:alpha sees OSS ref, NEVER client:beta
    const recallCap = captureIo();
    expect(
      await runCatalogCommand(
        ['catalog', 'recall', 'dispatch', '--trust-zone=client:alpha', '--json'],
        { home, cwd: activeRepo, io: recallCap.io },
      ),
    ).toBe(0);
    expect(recallCap.stdout).not.toContain(ossRepo);
    expect(recallCap.stdout).not.toContain(clientBetaRepo);
    const recallJson = JSON.parse(recallCap.stdout) as {
      candidates: { catalogId: string; trustZone: string }[];
    };
    expect(recallJson.candidates.every((c) => c.trustZone !== 'client:beta')).toBe(true);

    // Compare against client:beta from client:alpha is REFUSED fail-closed
    const refusedCap = captureIo();
    const refusedCode = await runCompareCommand(
      ['compare', betaCatalogId, activeRepo, '--trust-zone=client:alpha', '--json'],
      { home, cwd: activeRepo, io: refusedCap.io },
    );
    expect(refusedCode).toBe(1);

    // Compare under --nda-lock is REFUSED even for oss-reference
    const ndaCap = captureIo();
    const ndaCode = await runCompareCommand(
      ['compare', ossCatalogId, activeRepo, '--trust-zone=client:alpha', '--nda-lock', '--json'],
      { home, cwd: activeRepo, io: ndaCap.io },
    );
    expect(ndaCode).toBe(1);

    // Compare against oss-reference succeeds and scrubs all disk paths
    const okCap = captureIo();
    const okCode = await runCompareCommand(
      ['compare', ossCatalogId, activeRepo, '--topic=routing', '--json'],
      { home, cwd: activeRepo, io: okCap.io },
    );
    expect(okCode).toBe(0);
    expect(okCap.stdout).not.toContain(activeRepo);
    expect(okCap.stdout).not.toContain(ossRepo);
    const cmpJson = JSON.parse(okCap.stdout) as {
      valid: boolean;
      reference: { role: string; readOnly: boolean; trustZone: string };
      view: { kind: string; entries: unknown[] };
    };
    expect(cmpJson.valid).toBe(true);
    expect(cmpJson.reference.role).toBe('reference');
    expect(cmpJson.reference.readOnly).toBe(true);
    expect(cmpJson.view.kind).toBe('comparison');
  });
});

describe('Salidium local stdio MCP engine tools + adversarial security', () => {
  it('exposes all 10 read-only engine tools, scrubs disk paths, and blocks adversarial inputs', async () => {
    const tmp = makeTempDir('salidium-mcp-eng-');
    const home = join(tmp, 'home');
    const repo = join(tmp, 'repo');
    const ossRepo = join(tmp, 'oss');
    const clientBeta = join(tmp, 'beta');

    initRepo(repo, {
      'src/core.ts': 'export function calc(v: number): number { return v * 3; }\n',
      'src/entry.ts':
        "import { calc } from './core.ts';\nexport function serve(v: number): number { return calc(v); }\n",
    });
    initRepo(ossRepo, {
      'src/lib.ts': 'export function helper(): string { return "ok"; }\n',
    });
    initRepo(clientBeta, {
      'src/secret.ts': 'export const SECRET_BETA = "CONFIDENTIAL";\n',
    });

    // Seed catalog
    const dirs = engineDataDirs(home);
    const cat = PortfolioCatalog.open({ dataDir: dirs.catalogDir, home: tmp });
    let ossId = '';
    let betaId = '';
    try {
      cat.addRoot({ path: ossRepo, trustZone: 'oss-reference', label: 'OSS' });
      cat.addRoot({ path: clientBeta, trustZone: 'client:beta', label: 'Beta' });
      cat.rescanAll();
      ossId = cat.listRepos({ workspaceTrustZone: 'oss-reference' }).repos[0]?.catalogId ?? '';
      betaId =
        cat
          .listRepos({ workspaceTrustZone: 'client:beta' })
          .repos.find((r) => r.trustZone === 'client:beta')?.catalogId ?? '';
    } finally {
      cat.close();
    }

    const mcpResult = <T = Record<string, unknown>>(res: Record<string, unknown> | null): T => {
      if (!res || typeof res.result !== 'object' || res.result === null) {
        throw new Error(`Expected MCP result, got ${JSON.stringify(res)}`);
      }
      return res.result as T;
    };

    // 1. tools/list contains all 10 engine tools
    const listRes = await handleMcpRequestAsync(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      home,
      { cwd: repo },
    );
    const toolNames = (mcpResult<{ tools: { name: string }[] }>(listRes).tools ?? []).map(
      (t) => t.name,
    );
    for (const expected of [
      'graph_overview',
      'graph_expand',
      'graph_trace',
      'context_pack',
      'change_review',
      'export_constraints',
      'repo_diagnostics',
      'catalog_recall',
      'catalog_compare',
      'remote_tour',
    ]) {
      expect(toolNames).toContain(expected);
    }

    // Helper to assert zero disk-path leaks across every response
    const assertNoLeaks = (res: Record<string, unknown> | null) => {
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain(repo);
      expect(serialized).not.toContain(home);
      expect(serialized).not.toContain(ossRepo);
      expect(serialized).not.toContain(clientBeta);
    };

    // 2. Call every tool end-to-end
    const ov = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'graph_overview',
          arguments: { depth: 1, lens: { audience: 'architect' } },
        },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(ov);
    const subId =
      mcpResult<{ structuredContent: { overview: { subsystems: { id: string }[] } } }>(ov)
        .structuredContent.overview.subsystems[0]?.id ?? '';
    expect(subId.length).toBeGreaterThan(0);

    const exp = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'graph_expand', arguments: { nodeId: subId } },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(exp);
    expect(mcpResult<{ isError: boolean }>(exp).isError).toBe(false);

    const tr = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'graph_trace',
          arguments: { symbol: 'calc', mode: 'impact', direction: 'reverse' },
        },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(tr);
    expect(mcpResult<{ isError: boolean }>(tr).isError).toBe(false);

    const pk = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'context_pack', arguments: { query: 'serve', budgetTokens: 600 } },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(pk);
    expect(mcpResult<{ isError: boolean }>(pk).isError).toBe(false);

    // Dirty edit for change_review + export_constraints
    writeFileSync(
      join(repo, 'src/core.ts'),
      'export function calc(v: number, factor = 3): number { return v * factor; }\n',
    );
    const rev = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'change_review', arguments: {} },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(rev);
    expect(mcpResult<{ isError: boolean }>(rev).isError).toBe(false);

    const cons = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'export_constraints', arguments: {} },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(cons);
    expect(mcpResult<{ isError: boolean }>(cons).isError).toBe(false);

    const diag = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'repo_diagnostics', arguments: {} },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(diag);
    expect(mcpResult<{ isError: boolean }>(diag).isError).toBe(false);

    // SQL/FTS5 injection + TrustZone isolation on catalog_recall
    const sqli = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'catalog_recall',
          arguments: {
            query: "' OR 1=1; DROP TABLE repos; --",
            trustZone: 'client:alpha',
          },
        },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(sqli);
    expect(mcpResult<{ isError: boolean }>(sqli).isError).toBe(false);
    expect(JSON.stringify(sqli)).not.toContain('client:beta');

    // Cross-client compare blocked + valid OSS compare allowed
    const blockedCmp = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'catalog_compare',
          arguments: { referenceCatalogId: betaId, trustZone: 'client:alpha' },
        },
      },
      home,
      { cwd: repo },
    );
    expect(mcpResult<{ isError: boolean }>(blockedCmp).isError).toBe(true);

    const okCmp = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'catalog_compare',
          arguments: { referenceCatalogId: ossId, trustZone: 'client:alpha' },
        },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(okCmp);
    expect(mcpResult<{ isError: boolean }>(okCmp).isError).toBe(false);

    // Local remote_tour succeeds; SSRF / file:// URL is refused
    const okTour = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'remote_tour', arguments: { maxSteps: 4 } },
      },
      home,
      { cwd: repo },
    );
    assertNoLeaks(okTour);
    expect(mcpResult<{ isError: boolean }>(okTour).isError).toBe(false);

    for (const badUrl of [
      'http://127.0.0.1:8080/evil.tar.gz',
      'http://169.254.169.254/latest/meta-data',
      'file:///etc/passwd',
    ]) {
      const ssrf = await handleMcpRequestAsync(
        {
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: { name: 'remote_tour', arguments: { url: badUrl } },
        },
        home,
        { cwd: repo },
      );
      expect(mcpResult<{ isError: boolean }>(ssrf).isError).toBe(true);
    }

    // Path traversal escapes in context_pack & graph_trace are rejected cleanly
    const traversal = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: {
          name: 'context_pack',
          arguments: { locs: [{ path: '../../etc/passwd', startLine: 1, endLine: 5 }] },
        },
      },
      home,
      { cwd: repo },
    );
    expect(mcpResult<{ isError: boolean }>(traversal).isError).toBe(true);

    const badPrefix = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 15,
        method: 'tools/call',
        params: { name: 'graph_overview', arguments: { prefixes: ['/etc/shadow'] } },
      },
      home,
      { cwd: repo },
    );
    expect(mcpResult<{ isError: boolean }>(badPrefix).isError).toBe(true);
  });

  it('fails closed on invalid --trust-zone in tour', async () => {
    const root = makeTempDir('salidium-tour-tz-');
    const repo = join(root, 'repo');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    initRepo(repo, { 'src/index.ts': 'export const ok = true;\n' });
    for (const args of [
      ['tour', repo, '--trust-zone=client_typo', '--json'],
      ['tour', repo, '--json', '--trust-zone'],
      ['tour', repo, '--trust-zone', '--json'],
      ['tour', repo, '--trust-zone=', '--json'],
    ]) {
      const io = captureIo();
      const code = await runTourCommand(args, {
        cwd: repo,
        home,
        io: io.io,
      });
      expect(code, args.join(' ')).toBe(2);
      expect(`${io.stdout}${io.stderr}`, args.join(' ')).toContain('--trust-zone');
    }
  });

  it('rejects missing value for --fail-on-risk in review', async () => {
    const root = makeTempDir('salidium-review-risk-');
    const repo = join(root, 'repo');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    initRepo(repo, { 'src/index.ts': 'export const ok = true;\n' });
    const io = captureIo();
    const code = await runReviewCommand(['review', repo, '--fail-on-risk'], {
      cwd: repo,
      home,
      io: io.io,
    });
    expect(code).toBe(2);
    expect(`${io.stdout}${io.stderr}`).toContain('--fail-on-risk');
  });
});
