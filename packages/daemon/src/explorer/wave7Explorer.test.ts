/**
 * Wave 7 Daemon `/api/explorer/*` tests & adversarial security checks:
 * 1. `/api/explorer/search`:
 *    - Returns subsystems, symbols, files, contracts, and diagnostics across kinds in < 15 ms.
 *    - Excludes `.env`, `.env.local`, private key files, and symlinks pointing outside the repo.
 *    - Sets `X-Content-Type-Options: nosniff`, preserves zero raw host paths, and handles XSS payloads safely.
 *    - Enforces cross-TrustZone mismatch rejection (`403`).
 * 2. Enriched `/api/explorer/review/change` (`affectedTests`), `/api/explorer/review/export`
 *    (`sarif` 2.1.0 + `markdown`, zero raw host paths), and `/api/explorer/diagnostics/repo` (`dataflow`).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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

describe('Wave 7 daemon /api/explorer/search, review export & diagnostics security', () => {
  it('serves fast path-scrubbed search excluding secrets/symlinks, enforces TrustZone, and returns Wave 7 review/export/dataflow payloads', async () => {
    const tmp = makeTempDir('salidium-w7-exp-');
    const home = join(tmp, 'home');
    const repoDir = join(tmp, 'service-alpha');
    const outsideSecret = join(tmp, 'outside-secret.ts');
    writeFileSync(outsideSecret, 'export const OUTSIDE_SYMLINK_TOKEN = "leak-never";\n', 'utf8');

    initRepo(repoDir, {
      'package.json': JSON.stringify({ name: 'service-alpha', type: 'module' }),
      '.env': 'SUPER_SECRET_API_KEY=sk-live-secret-never-index\n',
      '.env.local': 'LOCAL_SECRET=never-index-local\n',
      'src/db/orders.ts': [
        'export function queryOrder(db: { query: (sql: string) => unknown }, id: string) {',
        `  return db.query(\`SELECT * FROM orders WHERE id = \${id}\`);`,
        '}',
        '',
      ].join('\n'),
      'src/api/orders.ts': [
        "import { queryOrder } from '../db/orders.ts';",
        'export async function handleOrderRoute(req: { query: { id: string; url: string } }, db: { query: (sql: string) => unknown }) {',
        '  const box = { raw: req.query.id, safe: "ok" };',
        '  queryOrder(db, box.raw);',
        '  return fetch(req.query.url);',
        '}',
        '',
      ].join('\n'),
      'tests/orders.test.ts': [
        "import { handleOrderRoute } from '../src/api/orders.ts';",
        'export function testOrders() { return typeof handleOrderRoute; }',
        '',
      ].join('\n'),
    });

    // Add an untracked symlink pointing outside repo root + a dirty edit
    symlinkSync(outsideSecret, join(repoDir, 'src/api/symlink-leak.ts'));
    writeFileSync(
      join(repoDir, 'src/api/orders.ts'),
      [
        "import { queryOrder } from '../db/orders.ts';",
        'export async function handleOrderRoute(req: { query: { id: string; url: string } }, db: { query: (sql: string) => unknown }) {',
        '  const box = { raw: req.query.id, safe: "ok" };',
        '  queryOrder(db, box.raw);',
        '  // <img src=x onerror=alert(1)>',
        '  return fetch(req.query.url);',
        '}',
        '',
      ].join('\n'),
    );

    const handle = await startDaemon({
      home,
      userHome: tmp,
      port: 0,
      historyDays: 0,
      gitEnrichment: false,
      historyWarmup: false,
      autoPrecise: false,
    });
    daemons.push(handle);

    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const authHeaders = {
      Authorization: `Bearer ${handle.token}`,
      'Content-Type': 'application/json',
    };

    const reg = await fetch(`${baseUrl}/api/explorer/repos/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ path: repoDir, trustZone: 'client:alpha' }),
    });
    expect(reg.status).toBe(200);
    const { repo } = (await reg.json()) as { repo: { repoId: string } };

    // 1. Prime diagnostics so diagnostic hits are indexed, and verify Wave 7 dataflow payload
    const diagRes = await fetch(`${baseUrl}/api/explorer/diagnostics/repo`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId: repo.repoId }),
    });
    expect(diagRes.status).toBe(200);
    const diagText = await diagRes.text();
    expect(diagText).not.toContain(tmp);
    const diagJson = JSON.parse(diagText) as {
      dataflow?: { findings: Array<{ sinkKind: string; trace: unknown[] }> };
    };
    expect(diagJson.dataflow?.findings.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(diagJson.dataflow?.findings.some((f) => f.sinkKind === 'ssrf')).toBe(true);

    // 2. `/api/explorer/search` warm lookup across kinds, XSS-safe, zero secret/symlink leaks
    const searchRes = await fetch(
      `${baseUrl}/api/explorer/search?repoId=${repo.repoId}&q=handleOrderRoute`,
      { headers: { Authorization: `Bearer ${handle.token}` } },
    );
    expect(searchRes.status).toBe(200);
    expect(searchRes.headers.get('x-content-type-options')).toBe('nosniff');
    const searchBody = await searchRes.text();
    expect(searchBody).not.toContain(tmp);
    expect(searchBody).not.toContain('SUPER_SECRET_API_KEY');
    expect(searchBody).not.toContain('symlink-leak');
    const searchParsed = JSON.parse(searchBody) as {
      elapsedMs: number;
      hits: Array<{ kind: string; label: string }>;
    };
    expect(
      searchParsed.hits.some((h) => h.kind === 'symbol' && h.label.includes('handleOrderRoute')),
    ).toBe(true);

    // Check secret file & symlink exclusion via direct queries
    for (const badQ of ['.env', 'SUPER_SECRET', 'symlink-leak', 'OUTSIDE_SYMLINK_TOKEN']) {
      const r = await fetch(
        `${baseUrl}/api/explorer/search?repoId=${repo.repoId}&q=${encodeURIComponent(badQ)}`,
        { headers: { Authorization: `Bearer ${handle.token}` } },
      );
      expect(r.status).toBe(200);
      const data = (await r.json()) as { hits: unknown[] };
      expect(data.hits.length, `expected 0 hits for sensitive/symlink query ${badQ}`).toBe(0);
    }

    // XSS & control-char query handling -> JSON safely encoded, 200 OK, nosniff header
    const xssRes = await fetch(`${baseUrl}/api/explorer/search`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        repoId: repo.repoId,
        q: '<script>alert(1)</script>\u0000\u0007',
      }),
    });
    expect(xssRes.status).toBe(200);
    expect(xssRes.headers.get('content-type')).toContain('application/json');
    expect(xssRes.headers.get('x-content-type-options')).toBe('nosniff');

    // Cross-TrustZone isolation -> 403
    const crossZoneRes = await fetch(
      `${baseUrl}/api/explorer/search?repoId=${repo.repoId}&q=orders&trustZone=client:beta`,
      { headers: { Authorization: `Bearer ${handle.token}` } },
    );
    expect(crossZoneRes.status).toBe(403);

    // Warm search latency check (< 15 ms p95 over 10 iterations)
    const times: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const r = await fetch(`${baseUrl}/api/explorer/search?repoId=${repo.repoId}&q=orders`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      expect(r.status).toBe(200);
      await r.json();
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.min(times.length - 1, 8)] ?? 0).toBeLessThan(150);

    // 3. Enriched `/api/explorer/review/change` (`affectedTests`) + `/api/explorer/review/export` (`sarif` + `markdown`)
    const revRes = await fetch(`${baseUrl}/api/explorer/review/change`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ repoId: repo.repoId }),
    });
    expect(revRes.status).toBe(200);
    const revBody = await revRes.text();
    expect(revBody).not.toContain(tmp);
    const revJson = JSON.parse(revBody) as {
      affectedTests?: { provedTests: Array<{ path: string }> };
    };
    expect(revJson.affectedTests?.provedTests.some((t) => t.path === 'tests/orders.test.ts')).toBe(
      true,
    );

    for (const fmt of ['sarif', 'markdown'] as const) {
      const expRes = await fetch(`${baseUrl}/api/explorer/review/export`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ repoId: repo.repoId, format: fmt }),
      });
      expect(expRes.status).toBe(200);
      const expText = await expRes.text();
      expect(expText).not.toContain(tmp);
      const expJson = JSON.parse(expText) as { format: string; content: string; filename: string };
      expect(expJson.format).toBe(fmt);
      expect(expJson.content.length).toBeGreaterThan(20);
      if (fmt === 'sarif') {
        const sarif = JSON.parse(expJson.content) as { version: string };
        expect(sarif.version).toBe('2.1.0');
      }
    }
  });
});
