import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { issueCompanionCredential } from '../companion/credentials.ts';
import { startDaemon } from '../daemon.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';

function rawHttpGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: '127.0.0.1', port, method: 'GET', path: rawPath },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function initRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'sec@salidium.local'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Salidium Sec'], { cwd: dir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

describe('Daemon security hardening: static boundary, companion privilege isolation, and redaction canaries', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('blocks static symlink escapes, sibling-prefix traversal, and NUL bytes while keeping non-hashed assets uncached', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-sec-static-'));
    dirs.push(root);
    const home = join(root, 'home');
    const uiDist = join(root, 'dist');
    const siblingSecret = join(root, 'dist-secret');
    mkdirSync(join(uiDist, 'assets'), { recursive: true });
    mkdirSync(siblingSecret, { recursive: true });
    writeFileSync(join(uiDist, 'index.html'), '<!doctype html><html><body>ok</body></html>');
    writeFileSync(join(uiDist, 'theme-init.js'), 'console.log("ok");');
    writeFileSync(join(uiDist, 'assets', 'app-abc123.js'), 'export const ok = 1;');
    writeFileSync(join(siblingSecret, 'leak.txt'), 'TOP_SECRET_SIBLING');
    symlinkSync(join(siblingSecret, 'leak.txt'), join(uiDist, 'escape.txt'));

    const daemon = await startDaemon({
      home,
      port: 0,
      uiDist,
      userHome: join(root, 'user'),
      historyDays: 0,
      gitEnrichment: false,
      providers: [],
      logLevel: 'silent',
    });

    try {
      const base = `http://127.0.0.1:${daemon.port}`;

      // Symlink inside uiDist pointing outside uiDist must be refused with 403
      const symRes = await fetch(`${base}/escape.txt`);
      expect(symRes.status).toBe(403);
      expect(await symRes.text()).not.toContain('TOP_SECRET_SIBLING');

      // Encoded slash traversal survives WHATWG URL normalization and must be refused with 403
      const travRes = await rawHttpGet(daemon.port, '/%2e%2e%2fdist-secret%2fleak.txt');
      expect(travRes.status).toBe(403);
      expect(travRes.body).not.toContain('TOP_SECRET_SIBLING');

      // Dot-segment URL traversal must never disclose sibling files
      const dotRes = await rawHttpGet(daemon.port, '/%2e%2e/dist-secret/leak.txt');
      expect(dotRes.body).not.toContain('TOP_SECRET_SIBLING');

      // Wire-level NUL byte in path must be refused with 400
      const nulRes = await rawHttpGet(daemon.port, '/index.html%00.js');
      expect(nulRes.status).toBe(400);

      // Non-hashed root JS should use no-cache, hashed /assets/* should be immutable
      const rootJs = await fetch(`${base}/theme-init.js`);
      expect(rootJs.status).toBe(200);
      expect(rootJs.headers.get('cache-control')).toBe('no-cache');

      const assetJs = await fetch(`${base}/assets/app-abc123.js`);
      expect(assetJs.status).toBe(200);
      expect(assetJs.headers.get('cache-control')).toContain('immutable');

      // A part of the interface from before an update is not there any more, and no page stands in
      // for it. Every other address opens the interface.
      const gone = await fetch(`${base}/assets/Explorer-old123.js`);
      expect(gone.status).toBe(404);
      expect(gone.headers.get('content-type')).toContain('application/json');
      expect(gone.headers.get('cache-control')).toBe('no-store');
      expect((await fetch(`${base}/some/address`)).headers.get('content-type')).toContain('html');
    } finally {
      await daemon.stop();
    }
  });

  it('denies companion-readonly credentials across all Explorer, Ask, Hook, and Consumer endpoints and redacts secret canaries in structural attribution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-sec-realm-'));
    dirs.push(root);
    const home = join(root, 'home');
    const repoDir = join(root, 'repo');

    initRepo(repoDir, {
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'ui-no-db',
            kind: 'layer-boundary',
            fromPrefix: 'src/ui',
            forbiddenTargetPrefixes: ['src/db'],
            severity: 'must',
            description: 'UI must not import DB directly',
          },
        ],
      }),
      'src/db/store.ts': 'export function readRow() { return 1; }\n',
      'src/ui/view.ts': 'export function render() { return "ok"; }\n',
    });
    writeFileSync(
      join(repoDir, 'src/ui/view.ts'),
      'import { readRow } from "../db/store.ts";\nexport function render() { return readRow(); }\n',
      'utf8',
    );

    const daemon = await startDaemon({
      home,
      port: 0,
      userHome: join(root, 'user'),
      historyDays: 0,
      gitEnrichment: false,
      providers: [],
      logLevel: 'silent',
    });

    try {
      const secretCanary = 'AKIAIOSFODNN7EXAMPLE';
      const store = new SqliteStore(join(home, 'salidium.db'));
      const now = new Date().toISOString();
      try {
        store.upsertSession({
          id: 'sec-canary-sess',
          provider: 'claude-code',
          providerSessionId: 'p-sec-1',
          cwd: repoDir,
          repoRoot: repoDir,
          title: `Debug with key ${secretCanary}`,
          status: 'ended',
          startedAt: now,
          lastEventAt: now,
          counts: {
            turns: 1,
            toolCalls: 1,
            filesChanged: 1,
            linesAdded: 1,
            linesRemoved: 1,
            reviewOpen: 0,
            remaining: 0,
          },
          latestSeq: 2,
        });
        store.insertEvents([
          {
            seq: 1,
            id: 'sec-ev-1',
            sessionId: 'sec-canary-sess',
            ts: now,
            tsSource: 'provider',
            source: { channel: 'transcript', provider: 'claude-code' },
            kind: 'turn.started',
            prompt: `Investigate failure using ${secretCanary}`,
          },
          {
            seq: 2,
            id: 'sec-ev-2',
            sessionId: 'sec-canary-sess',
            ts: now,
            tsSource: 'provider',
            source: { channel: 'transcript', provider: 'claude-code' },
            kind: 'tool.completed',
            callId: 'c-sec-1',
            toolName: 'Edit',
            isError: false,
            result: {
              kind: 'fileChanges',
              changes: [
                {
                  path: join(repoDir, 'src/ui/view.ts'),
                  change: 'update',
                  linesAdded: 1,
                  linesRemoved: 1,
                  applied: true,
                },
              ],
            },
          },
        ]);
      } finally {
        store.close();
      }

      const companion = issueCompanionCredential(home, 'sec-test-ipad');
      const base = `http://127.0.0.1:${daemon.port}`;
      const compHeaders = {
        Authorization: `Bearer ${companion.token}`,
        Origin: base,
      };

      const forbiddenChecks: Array<[string, string, string?]> = [
        ['GET', '/api/explorer/repos'],
        ['GET', '/api/explorer/qos'],
        ['GET', '/api/explorer/drift?repoId=0123456789abcdef'],
        ['GET', '/api/explorer/search?repoId=0123456789abcdef&q=render'],
        ['GET', '/api/explorer/sessions/sec-canary-sess/attribution'],
        ['POST', '/api/explorer/repos/register', JSON.stringify({ path: repoDir })],
        ['POST', '/api/sessions/sec-canary-sess/another-agent', JSON.stringify({})],
        ['POST', '/hooks/claude-code', JSON.stringify({})],
        ['GET', '/consumer/v1/sessions'],
      ];

      for (const [method, path, body] of forbiddenChecks) {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: {
            ...compHeaders,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body ? { body } : {}),
        });
        expect(res.status, `${method} ${path} must reject companion-readonly`).toBe(403);
      }

      // Owner attribution response must redact both the AWS secret canary and the raw host disk path
      const ownerAttr = await fetch(`${base}/api/explorer/sessions/sec-canary-sess/attribution`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${daemon.token}`,
          Origin: base,
        },
      });
      expect(ownerAttr.status).toBe(200);
      const rawBody = await ownerAttr.text();
      expect(rawBody).not.toContain(secretCanary);
      expect(rawBody).not.toContain(repoDir);
      const parsed = JSON.parse(rawBody) as {
        available: boolean;
        summary?: { invariants: Array<{ ruleId: string }> };
      };
      expect(parsed.available).toBe(true);
      expect(parsed.summary?.invariants[0]?.ruleId).toBe('ui-no-db');
    } finally {
      await daemon.stop();
    }
  });
});
