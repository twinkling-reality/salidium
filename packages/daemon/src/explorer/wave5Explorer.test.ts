/**
 * Wave 5 Explorer daemon tests:
 * - Authenticated SSE `/api/explorer/events` (401 unauth, 403 bad Origin, 403 companion-readonly)
 * - Debounced working-tree file watcher + symlink-escape resistance
 * - Lazy background PreciseIndex upgrade, SLCP v2 checkpoint reuse, proved-unused, and soundness deltas
 * - QoS scheduler isolation (< 15 ms warm graph/expand while background compiler upgrade runs)
 * - Longitudinal Drift Studio endpoints (`/api/explorer/drift`) with TrustZone partitioning
 * - Multi-repo cross-service linking (`workspaceRepoIds`) with fail-closed TrustZone and NDA lock
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it } from 'vitest';
import { issueCompanionCredential } from '../companion/credentials.ts';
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

interface ParsedSseEvent {
  event: string;
  data: unknown;
}

async function openSseCollector(
  url: string,
  headers: Record<string, string>,
): Promise<{
  events: ParsedSseEvent[];
  waitFor: (
    predicate: (e: ParsedSseEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<ParsedSseEvent>;
  close: () => void;
}> {
  const controller = new AbortController();
  const res = await fetch(url, { headers, signal: controller.signal });
  if (!res.ok || !res.body) {
    throw new Error(`SSE connect failed with status ${res.status}`);
  }
  const events: ParsedSseEvent[] = [];
  const waiters: Array<{
    predicate: (e: ParsedSseEvent) => boolean;
    resolve: (e: ParsedSseEvent) => void;
  }> = [];

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  const pump = async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx = buf.indexOf('\n\n');
        while (idx >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            let parsed: unknown = dataLines.join('\n');
            try {
              parsed = JSON.parse(dataLines.join('\n'));
            } catch {
              // keep raw string
            }
            const ev: ParsedSseEvent = { event: eventName, data: parsed };
            events.push(ev);
            for (let i = waiters.length - 1; i >= 0; i--) {
              const w = waiters[i];
              if (w?.predicate(ev)) {
                waiters.splice(i, 1);
                w.resolve(ev);
              }
            }
          }
          idx = buf.indexOf('\n\n');
        }
      }
    } catch {
      // Closed via AbortController
    }
  };
  void pump();

  return {
    events,
    waitFor(predicate, timeoutMs = 15_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for SSE event. Seen: ${events.map((e) => e.event).join(', ')}`,
            ),
          );
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (ev) => {
            clearTimeout(timer);
            resolve(ev);
          },
        });
      });
    },
    close() {
      controller.abort();
    },
  };
}

describe('Wave 5 daemon Explorer routes: SSE, PreciseIndex, QoS, Drift, and Multi-Repo', () => {
  it('enforces SSE auth/Origin/companion-readonly, streams working-tree and precise-upgraded events, resists symlink escapes, and preserves < 15ms warm expand under QoS', async () => {
    const tmp = makeTempDir('salidium-w5-sse-');
    const home = join(tmp, 'home');
    const repoDir = join(tmp, 'app-repo');
    const outsideDir = join(tmp, 'outside-secret');
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'secret.ts'), 'export const SECRET = 1;\n', 'utf8');

    initRepo(repoDir, {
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
      'src/core/calc.ts':
        'export function computeTotal(x: number): number { return x * 2; }\n' +
        'export function orphanedExport(y: number): number { return y + 1; }\n',
      'src/api/handler.ts':
        "import { computeTotal } from '../core/calc.js';\n" +
        'export function handleOrder(n: number): number { return computeTotal(n); }\n',
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'core-no-api',
            kind: 'layer-boundary',
            severity: 'must',
            description: 'core must not import api',
            fromPrefix: 'src/core',
            forbiddenTargetPrefixes: ['src/api'],
          },
        ],
      }),
    });

    // Add a symlink inside repo pointing to an outside directory to verify watcher resistance.
    symlinkSync(outsideDir, join(repoDir, 'src/escaped-link'));

    const handle = await startDaemon({
      home,
      userHome: tmp,
      port: 0,
      historyDays: 0,
      gitEnrichment: false,
      historyWarmup: false,
    });
    daemons.push(handle);

    const companion = issueCompanionCredential(home, 'Companion ReadOnly');
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const authHeaders = {
      Authorization: `Bearer ${handle.token}`,
      'Content-Type': 'application/json',
    };

    const regRes = await fetch(`${baseUrl}/api/explorer/repos/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        path: repoDir,
        trustZone: 'client:alpha',
        label: 'Alpha Service',
      }),
    });
    expect(regRes.status).toBe(200);
    const { repo } = (await regRes.json()) as { repo: { repoId: string } };
    const repoId = repo.repoId;

    // Security checks on SSE endpoint
    expect((await fetch(`${baseUrl}/api/explorer/events?repoId=${repoId}`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/explorer/events?repoId=${repoId}`, {
          headers: {
            Authorization: `Bearer ${handle.token}`,
            Origin: 'https://evil.example',
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/api/explorer/events?repoId=${repoId}`, {
          headers: {
            Authorization: `Bearer ${companion.token}`,
          },
        })
      ).status,
    ).toBe(403);

    // Connect SSE with owner token
    const sse = await openSseCollector(`${baseUrl}/api/explorer/events?repoId=${repoId}`, {
      Authorization: `Bearer ${handle.token}`,
    });
    try {
      const connected = await sse.waitFor((e) => e.event === 'connected', 5_000);
      expect(JSON.stringify(connected.data)).not.toContain(repoDir);
      expect((connected.data as { watching: boolean }).watching).toBe(true);

      // Fetch overview + verify warm expand stays < 15 ms even while background precise upgrade runs
      const ovRes = await fetch(`${baseUrl}/api/explorer/graph/overview`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoId, depth: 1 }),
      });
      expect(ovRes.status).toBe(200);
      const ovBody = (await ovRes.json()) as {
        overview: { subsystems: Array<{ id: string }> };
      };
      const firstSub = ovBody.overview.subsystems[0]?.id ?? '';
      expect(firstSub.length).toBeGreaterThan(0);

      const expandLatencies: number[] = [];
      for (let i = 0; i < 10; i++) {
        const t0 = performance.now();
        const expRes = await fetch(`${baseUrl}/api/explorer/graph/expand`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({ repoId, nodeId: firstSub }),
        });
        expect(expRes.status).toBe(200);
        const expBody = (await expRes.json()) as { expanded: { elapsedMs: number } };
        expandLatencies.push(expBody.expanded.elapsedMs);
        expect(performance.now() - t0).toBeLessThan(1_000);
      }
      expandLatencies.sort((a, b) => a - b);
      const p95 = expandLatencies[Math.floor(expandLatencies.length * 0.95)] ?? 0;
      expect(p95).toBeLessThan(15);

      // Wait for compiler upgrade to complete (either via background auto-upgrade or explicit wait)
      const upRes = await fetch(`${baseUrl}/api/explorer/precise/upgrade`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoId, wait: true }),
      });
      expect(upRes.status).toBe(200);
      const upBody = (await upRes.json()) as {
        repo: {
          preciseStatus: string;
          compilerBacked: boolean;
          compilerBuildComplete: boolean | null;
        };
      };
      expect(upBody.repo.preciseStatus).toBe('ready');
      expect(upBody.repo.compilerBacked).toBe(true);
      expect(upBody.repo.compilerBuildComplete).toBe(true);

      // Diagnostics should now surface compiler-proved unused export (`orphanedExport`)
      const diagRes = await fetch(`${baseUrl}/api/explorer/diagnostics/repo`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoId }),
      });
      expect(diagRes.status).toBe(200);
      const diagBody = (await diagRes.json()) as {
        diagnostics: {
          unreferencedExports?: {
            provedUnusedCount: number;
            items: Array<{ name: string; status: string }>;
          };
        };
      };
      expect(diagBody.diagnostics.unreferencedExports?.provedUnusedCount).toBeGreaterThanOrEqual(1);
      expect(
        diagBody.diagnostics.unreferencedExports?.items.some(
          (f) => f.name === 'orphanedExport' && f.status === 'proved-unused',
        ),
      ).toBe(true);

      // Symlink escape resistance: editing file inside outsideDir must NOT trigger watcher event
      const beforeEventCount = sse.events.filter((e) => e.event === 'working-tree-changed').length;
      writeFileSync(join(outsideDir, 'secret.ts'), 'export const SECRET = 2;\n', 'utf8');
      await new Promise((r) => setTimeout(r, 350));
      const afterOutsideCount = sse.events.filter((e) => e.event === 'working-tree-changed').length;
      expect(afterOutsideCount).toBe(beforeEventCount);

      // Edit a tracked TS file on disk introducing `eval()` + breaking layer invariant -> SSE fires
      writeFileSync(
        join(repoDir, 'src/core/calc.ts'),
        "import { handleOrder } from '../api/handler.js';\n" +
          'export function computeTotal(x: number): number { return Number(eval("x * 2")) + handleOrder(0); }\n' +
          'export function orphanedExport(y: number): number { return y + 1; }\n',
        'utf8',
      );
      const wtEv = await sse.waitFor(
        (e) => e.event === 'working-tree-changed' && (e.data as { dirty?: boolean }).dirty === true,
        5_000,
      );
      expect(JSON.stringify(wtEv.data)).not.toContain(repoDir);

      // Wait for compiler re-upgrade on dirty working tree -> ChangeReview surfaces soundness delta
      const upDirty = await fetch(`${baseUrl}/api/explorer/precise/upgrade`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoId, wait: true }),
      });
      expect(upDirty.status).toBe(200);

      const revRes = await fetch(`${baseUrl}/api/explorer/review/change`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoId }),
      });
      expect(revRes.status).toBe(200);
      const revBody = (await revRes.json()) as {
        repo: { compilerBacked: boolean };
        review: {
          dirty: boolean;
          blastRadius: {
            transitiveSoundness: { backend: 'compiler' | 'syntax'; complete: boolean };
          };
          soundnessDeltas?: Array<{ beforeComplete: boolean; afterComplete: boolean }>;
          invariantReport?: { violations: Array<{ ruleId: string }> };
        };
      };
      expect(revBody.repo.compilerBacked).toBe(true);
      expect(revBody.review.dirty).toBe(true);
      expect(revBody.review.blastRadius.transitiveSoundness.backend).toBe('compiler');
      expect(
        revBody.review.invariantReport?.violations.some((v) => v.ruleId === 'core-no-api'),
      ).toBe(true);
      expect(
        revBody.review.soundnessDeltas?.some(
          (d) => d.beforeComplete === true && d.afterComplete === false,
        ),
      ).toBe(true);
    } finally {
      sse.close();
    }
  }, 30_000);

  it('tracks longitudinal Drift snapshots with TrustZone partitioning and enforces multi-repo TrustZone/NDA isolation', async () => {
    const tmp = makeTempDir('salidium-w5-drift-');
    const home = join(tmp, 'home');
    const apiRepo = join(tmp, 'svc-api');
    const webRepo = join(tmp, 'svc-web');
    const betaRepo = join(tmp, 'client-beta');

    initRepo(apiRepo, {
      'src/server.ts':
        "const app = { get: (_p: string, _fn: unknown) => {} };\napp.get('/api/v1/orders', () => ({ ok: true }));\n",
    });
    initRepo(webRepo, {
      'src/client.ts': "export async function fetchOrders() { return fetch('/api/v1/orders'); }\n",
    });
    initRepo(betaRepo, {
      'src/beta.ts': 'export const CLIENT_BETA_SECRET = "beta-only";\n',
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

    const reg = async (path: string, trustZone: string, label: string, ndaLock = false) => {
      const r = await fetch(`${baseUrl}/api/explorer/repos/register`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ path, trustZone, label, ndaLock }),
      });
      expect(r.status).toBe(200);
      return ((await r.json()) as { repo: { repoId: string } }).repo.repoId;
    };

    const apiId = await reg(apiRepo, 'client:alpha', 'Alpha API');
    const webId = await reg(webRepo, 'client:alpha', 'Alpha Web');
    const betaId = await reg(betaRepo, 'client:beta', 'Beta Private');

    // Drift Studio: record baseline snapshot -> mutate repo -> record second snapshot -> verify trend
    const snap1 = await fetch(`${baseUrl}/api/explorer/drift`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId: apiId, record: true }),
    });
    expect(snap1.status).toBe(200);
    const snap1Body = (await snap1.json()) as {
      snapshots: unknown[];
      drift: { snapshotsCount: number };
    };
    expect(snap1Body.drift.snapshotsCount).toBe(1);
    expect(snap1Body.snapshots.length).toBe(1);

    writeFileSync(
      join(apiRepo, 'src/server.ts'),
      "const app = { get: (_p: string, _fn: unknown) => {} };\napp.get('/api/v1/orders', () => ({ ok: true }));\napp.get('/api/v1/invoices', () => ({ ok: true }));\n",
      'utf8',
    );
    const snap2 = await fetch(`${baseUrl}/api/explorer/drift`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId: apiId, record: true }),
    });
    expect(snap2.status).toBe(200);
    const snap2Body = (await snap2.json()) as {
      snapshots: unknown[];
      drift: {
        snapshotsCount: number;
        latestDelta: { contractsAdded: string[] } | null;
      };
    };
    expect(snap2Body.drift.snapshotsCount).toBe(2);
    expect(snap2Body.snapshots.length).toBe(2);
    expect(snap2Body.drift.latestDelta?.contractsAdded.length).toBeGreaterThan(0);

    // Cross-TrustZone drift access blocked fail-closed (403)
    const crossDrift = await fetch(
      `${baseUrl}/api/explorer/drift?repoId=${apiId}&trustZone=client:beta`,
      { headers: authHeaders },
    );
    expect(crossDrift.status).toBe(403);

    // Multi-repo cross-service review: breaking `/api/v1/orders` in apiRepo impacts webRepo
    writeFileSync(
      join(apiRepo, 'src/server.ts'),
      "const app = { get: (_p: string, _fn: unknown) => {} };\napp.get('/api/v2/orders', () => ({ ok: true }));\n",
      'utf8',
    );
    const multiRev = await fetch(`${baseUrl}/api/explorer/review/change`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId: apiId, workspaceRepoIds: [webId] }),
    });
    expect(multiRev.status).toBe(200);
    const multiRevBody = (await multiRev.json()) as {
      attachedRepos?: Array<{ repoId: string }>;
      review: {
        contractDiffs: Array<{
          change: string;
          impactedCrossRepoTargets: Array<{ sourceId: string }>;
        }>;
      };
    };
    expect(multiRevBody.attachedRepos?.some((r) => r.repoId === webId)).toBe(true);
    expect(
      multiRevBody.review.contractDiffs.some(
        (c) =>
          c.change === 'removed' && c.impactedCrossRepoTargets.some((t) => t.sourceId === webId),
      ),
    ).toBe(true);
    expect(JSON.stringify(multiRevBody)).not.toContain(apiRepo);
    expect(JSON.stringify(multiRevBody)).not.toContain(webRepo);

    // Cross-client multi-repo attach blocked fail-closed (403)
    const crossAttach = await fetch(`${baseUrl}/api/explorer/review/change`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId: apiId, workspaceRepoIds: [betaId] }),
    });
    expect(crossAttach.status).toBe(403);

    // NDA-locked repo refuses all multi-repo attachment (403)
    const ndaApiId = await reg(apiRepo, 'client:alpha', 'Alpha API NDA', true);
    const ndaAttach = await fetch(`${baseUrl}/api/explorer/review/change`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId: ndaApiId, workspaceRepoIds: [webId] }),
    });
    expect(ndaAttach.status).toBe(403);
  });
});
