import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { indexMadeAside } from './indexAside.ts';

vi.mock('node:worker_threads', () => ({
  Worker: class {
    constructor() {
      throw new Error('ERR_WORKER_INIT_FAILED');
    }
  },
}));
vi.mock('@salidium/engine', async (original) => ({
  ...(await original<typeof import('@salidium/engine')>()),
  openSnapshot: () => ({}),
  loadIndexCache: () => ({ hit: false, reason: 'missing', loadMs: 0 }),
}));

const dir = mkdtempSync(join(tmpdir(), 'salidium-no-worker-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('leaves the index to the caller when no other thread can be started', async () => {
  const job = { snapshotDir: dir, snapshotsRoot: dir, repoId: '00000000000000a1' };
  const running = new Set<never>();
  await expect(indexMadeAside(job, running)).resolves.toBeNull();
  expect(running.size).toBe(0);
});
