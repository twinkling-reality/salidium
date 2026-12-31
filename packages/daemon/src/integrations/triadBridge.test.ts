import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TriadBridge } from './triadBridge.ts';

describe('TriadBridge (Seorak + Palate + Noru Flow loopback integration)', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'salidium-triad-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('never throws when Seorak is offline and discovers Palate and Noru Flow configuration files and capture bundles', async () => {
    const userHome = makeTempDir();
    const palateHome = join(userHome, '.palate');
    const noruHome = join(userHome, '.noru');
    const noruApp = join(userHome, 'Applications', 'Noru.app');

    mkdirSync(palateHome, { recursive: true });
    mkdirSync(join(noruHome, 'captures', 'capture_20261107_01'), { recursive: true });
    mkdirSync(join(noruHome, 'captures', 'capture_20261107_02'), { recursive: true });
    mkdirSync(noruApp, { recursive: true });

    writeFileSync(join(palateHome, 'taste.json'), '{"profile":"editorial"}\n', 'utf8');
    writeFileSync(
      join(userHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          palate: { command: 'palate-mcp' },
          noru: { command: 'noru-mcp' },
        },
      }),
      'utf8',
    );
    mkdirSync(join(userHome, '.codex'), { recursive: true });
    writeFileSync(
      join(userHome, '.codex', 'config.toml'),
      '[mcp_servers.noru-mcp]\ncommand = "noru-mcp"\n',
      'utf8',
    );

    const bridge = new TriadBridge({
      userHome,
      noruHome,
      noruAppPaths: [noruApp],
      seorakUrl: 'http://127.0.0.1:59999', // closed port
      timeoutMs: 100,
    });

    const status = await bridge.getStatus({
      designChecksCount: 4,
      visualCapturesCount: 1,
    });
    expect(status.checkedAt).toBe(status.updatedAt);
    expect(status.seorak.reachable).toBe(false);
    expect(status.seorak.activeSessions).toBeNull();
    expect(status.seorak.totalCostUsd).toBeNull();

    expect(status.palate.installed).toBe(true);
    expect(status.palate.discovered).toBe(true);
    expect(status.palate.mcpConfigured).toBe(true);
    expect(status.palate.configuredIn).toContain('claude-code');
    expect(status.palate.tasteProfileFound).toBe(true);
    expect(status.palate.designChecksCount).toBe(4);

    expect(status.noru.installed).toBe(true);
    expect(status.noru.detected).toBe(true);
    expect(status.noru.discovered).toBe(true);
    expect(status.noru.mcpConfigured).toBe(true);
    expect(status.noru.appPath).toBe(noruApp);
    expect(status.noru.configuredIn).toContain('claude-code');
    expect(status.noru.configuredIn).toContain('codex');
    expect(status.noru.configuredIn).toContain('macos-app');
    expect(status.noru.configuredIn).toContain('noru-home');
    // 1 passed from active session + 2 capture_* bundles on disk
    expect(status.noru.visualCapturesCount).toBe(3);
  });

  it('fetches Seorak health and summary metrics and caches for the 10s TTL window', async () => {
    const userHome = makeTempDir();
    const seorakHome = join(userHome, '.seorak');
    mkdirSync(seorakHome, { recursive: true });

    let healthCalls = 0;
    let summaryCalls = 0;
    const mockSeorak = createServer((req, res) => {
      if (req.url === '/api/v1/health') {
        healthCalls++;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.url === '/api/v1/summary') {
        summaryCalls++;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            activeSessions: 3,
            totalCostUsd: 1.42,
            rateLimitHeadroomPct: 84,
            lineSurvivalPct: 91.5,
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    let port = 0;
    await new Promise<void>((resolve) => {
      mockSeorak.listen(0, '127.0.0.1', () => {
        port = (mockSeorak.address() as AddressInfo).port;
        resolve();
      });
    });

    try {
      let clock = 1_700_000_000_000;
      const bridge = new TriadBridge({
        userHome,
        seorakHome,
        noruAppPaths: [],
        seorakUrl: `http://127.0.0.1:${port}`,
        ttlMs: 10_000,
        now: () => clock,
      });

      const first = await bridge.getStatus();
      expect(first.seorak.reachable).toBe(true);
      expect(first.seorak.installed).toBe(true);
      expect(first.seorak.discovered).toBe(true);
      expect(first.seorak.activeSessions).toBe(3);
      expect(first.seorak.totalCostUsd).toBe(1.42);
      expect(first.seorak.rateLimitHeadroomPct).toBe(84);
      expect(first.seorak.lineSurvivalPct).toBe(91.5);
      expect(first.noru.installed).toBe(false);
      // Nobody counted the sessions here, which is not the same as none.
      expect(first.palate.designChecksCount).toBeNull();
      expect(healthCalls).toBe(1);
      expect(summaryCalls).toBe(1);

      // Within 10-second TTL cache: should not re-fetch
      clock += 3_000;
      const second = await bridge.getStatus();
      expect(second.seorak.activeSessions).toBe(3);
      expect(healthCalls).toBe(1);

      // Force refresh bypasses TTL
      const forced = await bridge.getStatus({ force: true });
      expect(forced.seorak.activeSessions).toBe(3);
      expect(healthCalls).toBe(2);
    } finally {
      await new Promise<void>((resolve) => mockSeorak.close(() => resolve()));
    }
  });

  it('asks for what the recorded sessions hold each time, and says when nobody knows', async () => {
    const userHome = makeTempDir();
    let recorded: { designChecks: number; visualCaptures: number } | undefined = {
      designChecks: 2,
      visualCaptures: 5,
    };

    const bridge = new TriadBridge({
      userHome,
      noruAppPaths: [],
      seorakUrl: 'http://127.0.0.1:59999',
      timeoutMs: 50,
      recordedChecks: () => recorded,
    });

    const first = await bridge.getStatus({ force: true });
    expect(first.palate.designChecksCount).toBe(2);
    expect(first.noru.visualCapturesCount).toBe(5);

    recorded = { designChecks: 7, visualCaptures: 9 };
    const second = await bridge.getStatus({ force: true });
    expect(second.palate.designChecksCount).toBe(7);
    expect(second.noru.visualCapturesCount).toBe(9);

    recorded = undefined;
    const third = await bridge.getStatus({ force: true });
    expect(third.palate.designChecksCount).toBeNull();
    expect(third.noru.visualCapturesCount).toBeUndefined();
  });

  it('says nothing of captures that it cannot count', async () => {
    const userHome = makeTempDir();
    const captures = join(userHome, '.noru', 'captures');
    mkdirSync(join(captures, 'capture_1'), { recursive: true });
    const options = { userHome, noruAppPaths: [], seorakUrl: 'http://127.0.0.1:59999' };
    const count = async (more: Partial<ConstructorParameters<typeof TriadBridge>[0]> = {}) =>
      (await new TriadBridge({ ...options, timeoutMs: 50, ...more }).getStatus()).noru
        .visualCapturesCount;
    const recordedChecks = () => ({ designChecks: 0, visualCaptures: 4 });
    expect([await count(), await count({ recordedChecks })]).toEqual([1, 5]);

    // Without the sessions, none on the disk is not none at all.
    rmSync(join(captures, 'capture_1'), { recursive: true });
    expect([await count(), await count({ recordedChecks })]).toEqual([undefined, 4]);

    rmSync(captures, { recursive: true });
    symlinkSync(captures, captures);
    expect([await count(), await count({ recordedChecks })]).toEqual([undefined, undefined]);
  });
});
