/**
 * HTTP API, performance, and security tests for `/api/explorer/*` on `@salidium/daemon`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';

const tempDirs: string[] = [];
const daemons: DaemonHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    const d = daemons.pop();
    if (d) await d.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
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

describe('daemon /api/explorer/* routes', () => {
  it('serves Depth 0..3 graph, < 15ms warm expand, ChangeReview, Diagnostics, Compare with NDA lock, and GuidedTour', async () => {
    const tmp = makeTempDir('salidium-daemon-exp-');
    const home = join(tmp, 'home');
    const activeRepo = join(tmp, 'active');
    const ossRepo = join(tmp, 'oss');
    const betaRepo = join(tmp, 'beta');

    initRepo(activeRepo, {
      'src/db/store.ts': 'export function loadRecord(id: string): string { return id; }\n',
      'src/api/routes.ts':
        "import { loadRecord } from '../db/store.ts';\nexport function getRecord(id: string): string { return loadRecord(id); }\n",
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'db-no-api',
            kind: 'layer-boundary',
            severity: 'must',
            description: 'db must not import api',
            fromPrefix: 'src/db',
            forbiddenTargetPrefixes: ['src/api'],
          },
        ],
      }),
    });
    initRepo(ossRepo, {
      'src/router.ts': 'export function dispatch(path: string): string { return path; }\n',
    });
    initRepo(betaRepo, {
      'src/secret.ts': 'export const BETA_KEY = "client-beta-only";\n',
    });

    const handle = await startDaemon({
      home,
      userHome: tmp,
      port: 0,
      historyDays: 0,
      gitEnrichment: false,
      historyWarmup: false,
    });
    daemons.push(handle);

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const authHeaders = {
      Authorization: `Bearer ${handle.token}`,
      'Content-Type': 'application/json',
    };

    // Unauthenticated request rejected with 401
    const unauth = await fetch(`${baseUrl}/api/explorer/repos`);
    expect(unauth.status).toBe(401);

    // Register active repo
    const regRes = await fetch(`${baseUrl}/api/explorer/repos/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        path: activeRepo,
        trustZone: 'client:alpha',
        label: 'Active Alpha',
      }),
    });
    expect(regRes.status).toBe(200);
    const regBody = (await regRes.json()) as { repo: { repoId: string } };
    const repoId = regBody.repo.repoId;
    expect(repoId).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(regBody)).not.toContain(activeRepo);

    // Overview Depth 1 with ComprehensionLens
    const ovRes = await fetch(`${baseUrl}/api/explorer/graph/overview`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoId,
        depth: 1,
        lens: { audience: 'onboarding', referenceTech: 'django' },
      }),
    });
    expect(ovRes.status).toBe(200);
    const ovBody = (await ovRes.json()) as {
      overview: { subsystems: { id: string }[]; projected?: { engineeringIdentity: string }[] };
    };
    expect(ovBody.overview.subsystems.length).toBeGreaterThan(0);
    expect(ovBody.overview.projected?.length).toBeGreaterThan(0);
    expect(JSON.stringify(ovBody)).not.toContain(activeRepo);

    // Warm click-to-expand (< 15 ms target). The precise index is being built behind these requests,
    // on the same event loop, so any one of them can wait for a slice of that work. The middle of
    // several is what a click costs; a single sample is a draw.
    const nodeId = ovBody.overview.subsystems[0]?.id ?? '';
    const roundTrips: number[] = [];
    const insideRoute: number[] = [];
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      const expRes = await fetch(`${baseUrl}/api/explorer/graph/expand`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoId, nodeId }),
      });
      roundTrips.push(performance.now() - t0);
      expect(expRes.status).toBe(200);
      const expBody = (await expRes.json()) as { expanded: { elapsedMs: number; nodeId: string } };
      expect(expBody.expanded.nodeId).toBe(nodeId);
      insideRoute.push(expBody.expanded.elapsedMs);
    }
    for (const samples of [roundTrips, insideRoute]) {
      samples.sort((a, b) => a - b);
      expect(samples[7]).toBeLessThan(15);
    }

    // Dirty edit breaking invariant -> ChangeReview + ExportConstraints
    writeFileSync(
      join(activeRepo, 'src/db/store.ts'),
      "import { getRecord } from '../api/routes.ts';\nexport function loadRecord(id: string): string { return getRecord(id); }\n",
    );
    const revRes = await fetch(`${baseUrl}/api/explorer/review/change`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId }),
    });
    expect(revRes.status).toBe(200);
    const revBody = (await revRes.json()) as {
      review: { dirty: boolean; invariantReport?: { violations: { ruleId: string }[] } };
      constraints: { constraints: { category: string }[] };
    };
    expect(revBody.review.dirty).toBe(true);
    expect(revBody.review.invariantReport?.violations.some((v) => v.ruleId === 'db-no-api')).toBe(
      true,
    );
    expect(revBody.constraints.constraints.some((c) => c.category === 'invariant')).toBe(true);

    // Diagnostics (including soundness-honest unreferencedExports)
    const diagRes = await fetch(`${baseUrl}/api/explorer/diagnostics/repo`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId }),
    });
    expect(diagRes.status).toBe(200);
    const diagBody = (await diagRes.json()) as {
      diagnostics: { unreferencedExports?: { provedUnusedCount: number } };
    };
    expect(diagBody.diagnostics.unreferencedExports?.provedUnusedCount).toBe(0);

    // Context pack
    const packRes = await fetch(`${baseUrl}/api/explorer/context/pack`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId, query: 'getRecord', budgetTokens: 600 }),
    });
    expect(packRes.status).toBe(200);
    const packBody = (await packRes.json()) as { pack: { ranges: unknown[] } };
    expect(packBody.pack.ranges.length).toBeGreaterThan(0);

    // Catalog roots + fail-closed TrustZone + NDA lock compare
    expect(
      (
        await fetch(`${baseUrl}/api/explorer/catalog/roots`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ path: ossRepo, trustZone: 'oss-reference', label: 'OSS Ref' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/explorer/catalog/roots`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ path: betaRepo, trustZone: 'client:beta', label: 'Client Beta' }),
        })
      ).status,
    ).toBe(200);

    const ossList = (await (
      await fetch(`${baseUrl}/api/explorer/catalog/repos?trustZone=oss-reference`, {
        headers: authHeaders,
      })
    ).json()) as { repos: { catalogId: string }[] };
    const ossId = ossList.repos[0]?.catalogId ?? '';
    const betaList = (await (
      await fetch(`${baseUrl}/api/explorer/catalog/repos?trustZone=client:beta`, {
        headers: authHeaders,
      })
    ).json()) as { repos: { catalogId: string; trustZone: string }[] };
    const betaId = betaList.repos.find((r) => r.trustZone === 'client:beta')?.catalogId ?? '';

    // Cross-client compare blocked with 403
    const crossClient = await fetch(`${baseUrl}/api/explorer/catalog/compare`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId, referenceCatalogId: betaId, trustZone: 'client:alpha' }),
    });
    expect(crossClient.status).toBe(403);

    // NDA lock blocks even oss-reference with 403
    const ndaBlocked = await fetch(`${baseUrl}/api/explorer/catalog/compare`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoId,
        referenceCatalogId: ossId,
        trustZone: 'client:alpha',
        ndaLock: true,
      }),
    });
    expect(ndaBlocked.status).toBe(403);

    // Valid OSS comparison succeeds with zero disk-path leaks
    const okCmp = await fetch(`${baseUrl}/api/explorer/catalog/compare`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId, referenceCatalogId: ossId, trustZone: 'client:alpha' }),
    });
    expect(okCmp.status).toBe(200);
    const cmpText = await okCmp.text();
    expect(cmpText).not.toContain(activeRepo);
    expect(cmpText).not.toContain(ossRepo);

    // Guided tour over local repo + curated list
    const curated = await fetch(`${baseUrl}/api/explorer/remote/catalog`, { headers: authHeaders });
    expect(curated.status).toBe(200);
    const tourRes = await fetch(`${baseUrl}/api/explorer/remote/tour`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId, maxSteps: 4 }),
    });
    expect(tourRes.status).toBe(200);
    const tourBody = (await tourRes.json()) as {
      readOnly: boolean;
      valid: boolean;
      view: { kind: string; steps: unknown[] };
    };
    expect(tourBody.readOnly).toBe(true);
    expect(tourBody.valid).toBe(true);
    expect(tourBody.view.kind).toBe('tour');
    expect(tourBody.view.steps.length).toBeGreaterThan(0);
  });
});
