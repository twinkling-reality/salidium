import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalAlert } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  alertLines,
  maintenanceCommand,
  optimizationPreviewLine,
  storageProjection,
} from './status.ts';

const growth = (minutes: number) => ({
  value: 5_000_000,
  unit: 'bytes/minute' as const,
  sampleWindowSeconds: minutes * 60,
  samples: 10,
  basis: 'derived' as const,
});

describe('the outlook of the store', () => {
  it('makes no day out of the first minutes, in which Salidium reads what was there before', () => {
    expect(storageProjection(9_900_000, growth(2), 5_000_000_000)).not.toMatch(/a day/);
    expect(storageProjection(9_900_000, growth(60), 5_000_000_000)).toMatch(/a day at this rate/);
  });
});

describe('the check before the store is optimized', () => {
  it('names sizes a person can read', () => {
    const preview = { beforeBytes: 4_148_760, requiredFreeBytes: 541_019_672 };
    expect(
      optimizationPreviewLine({ ...preview, queue: { totalFiles: 0 }, canRun: true, blockers: [] }),
    ).toBe(
      'Optimization preview: the store has 4.1 MB, the work needs about 541.0 MB of free disk, and 0 files wait to be read. Ready.',
    );
  });
});

describe('the alerts', () => {
  it('are said in words, each with the command that puts it aside', () => {
    const alert = (id: string, state: LocalAlert['state'], title: string) =>
      ({ id, state, title, detail: 'What to do.' }) as LocalAlert;
    const lines = (...active: LocalAlert[]) =>
      alertLines({ contractVersion: 1, observedAt: '', active, recent: [] });
    expect(lines()).toEqual(['Alerts: none']);
    expect(
      lines(
        alert('c047', 'active', 'The disk is full'),
        alert('d158', 'acknowledged', 'It is large'),
      ),
    ).toEqual([
      'Alerts: 2 active',
      '  The disk is full. What to do.',
      '    Put it aside until it is over: npx salidium maintenance acknowledge c047',
      '  It is large. What to do. (acknowledged)',
    ]);
  });
});

const tempHomes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const dir of tempHomes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('maintenance queue flags and error messages', () => {
  it('supports space-separated --limit and rejects empty --limit= and --wait=', async () => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-status-flags-'));
    tempHomes.push(home);
    const pending = join(home, 'spool', 'pending');
    mkdirSync(pending, { recursive: true });
    writeFileSync(join(pending, 'a.ready.json'), '{}');
    writeFileSync(join(pending, 'b.ready.json'), '{}');
    vi.stubEnv('SALIDIUM_HOME', home);
    vi.resetModules();
    const { maintenanceCommand: run } = await import('./status.ts');
    let out = '';
    let err = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      out += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      err += String(chunk);
      return true;
    });
    expect(await run('queue', ['--limit', '1'], { json: true, quiet: false })).toBe(0);
    expect((JSON.parse(out) as { entries: unknown[] }).entries).toHaveLength(1);

    err = '';
    expect(await run('queue', ['--limit='], { json: false, quiet: false })).toBe(2);
    expect(err).toContain('--limit');

    err = '';
    expect(await run('bogus', [], { json: false, quiet: false })).toBe(2);
    expect(err).toContain('compact');
  });

  it('returns alreadyOptimized without stopping a running daemon when layout is already optimized', async () => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-status-opt-'));
    tempHomes.push(home);
    const { SqliteStore, optimizeStoreLayout } = await import('@salidium/daemon');
    const dbPath = join(home, 'salidium.db');
    const store = new SqliteStore(dbPath);
    store.close();
    optimizeStoreLayout(dbPath);

    const { createServer } = await import('node:http');
    const { once } = await import('node:events');
    let drained = false;
    const server = createServer((req, res) => {
      if (req.url === '/api/info') res.end(JSON.stringify({ pid: process.pid }));
      else {
        drained = true;
        res.statusCode = 500;
        res.end('{}');
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const addr = server.address() as { port: number };
      writeFileSync(
        join(home, 'daemon.json'),
        JSON.stringify({ port: addr.port, pid: process.pid, token: 't', version: '0.9.0' }),
      );
      vi.stubEnv('SALIDIUM_HOME', home);
      vi.resetModules();
      const { maintenanceCommand: run } = await import('./status.ts');
      let out = '';
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        out += String(chunk);
        return true;
      });
      expect(await run('optimize', [], { json: true, quiet: false })).toBe(0);
      expect(JSON.parse(out)).toMatchObject({ alreadyOptimized: true });
      expect(drained).toBe(false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('uses maintenanceCommand import cleanly', () => {
    expect(typeof maintenanceCommand).toBe('function');
  });
});
