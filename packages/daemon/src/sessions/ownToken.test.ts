import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startDaemon } from '../daemon.ts';

it('never stores its own access token, wherever an agent wrote it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'salidium-own-token-'));
  const project = join(root, 'user', '.claude', 'projects', '-repo');
  mkdirSync(project, { recursive: true });
  const daemon = await startDaemon({
    home: join(root, 'salidium'),
    userHome: join(root, 'user'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 30,
    logLevel: 'silent',
  });
  try {
    const session = 'dddddddd-0000-4000-8000-000000000001';
    const record = {
      type: 'user',
      uuid: 'own-token',
      promptId: 'own-token',
      sessionId: session,
      cwd: '/repo',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: `It printed ${daemon.token} for the daemon` },
    };
    writeFileSync(join(project, `${session}.jsonl`), `${JSON.stringify(record)}\n`);
    const stored = () =>
      JSON.stringify(daemon.registry.snapshot(`claude-code:${session}`, 0) ?? null);
    await expect.poll(stored, { timeout: 5000 }).toContain('It printed');
    expect(stored()).toContain('It printed [SALIDIUM_TOKEN#1] for the daemon');
    expect(stored()).not.toContain(daemon.token);
  } finally {
    await daemon.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
