import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startDaemon } from '@salidium/daemon';
import { afterEach, expect, it, vi } from 'vitest';

// The commands read their home once, when they are imported.
const home = vi.hoisted(() => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/salidium-forget-attack-${process.pid}`;
  process.env.SALIDIUM_HOME = path;
  return path;
});
const { runStorageCommand } = await import('./ingest.ts');
const pending = join(home, 'spool', 'pending');
afterEach(() => {
  vi.restoreAllMocks();
  chmodSync(pending, 0o700);
  rmSync(home, { recursive: true, force: true });
  delete process.env.SALIDIUM_HOME;
});

it.skipIf(process.getuid?.() === 0)(
  'says what is left when Salidium runs, as it does when it is stopped',
  async () => {
    mkdirSync(home, { recursive: true });
    const daemon = await startDaemon({
      home,
      userHome: home,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    try {
      mkdirSync(pending, { recursive: true });
      const payload = join(pending, '_1-1.ready.json.unattributed');
      writeFileSync(payload, 'a prompt');
      chmodSync(pending, 0o500);
      let said = '';
      vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
        said += text;
        return true;
      });
      vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
        said += text;
        return true;
      });
      const options = { assumeYes: true, json: false, quiet: false };
      await runStorageCommand('forget', ['--all'], options);
      expect(existsSync(payload)).toBe(true);
      expect(said).toContain('Not removed');
    } finally {
      await daemon.stop();
    }
  },
);
