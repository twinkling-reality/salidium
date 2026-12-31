import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { acquireMaintenanceLock, maintenanceRuns } from '../operations/maintenance.ts';
import { claimHistory } from './historyClaim.ts';

let home = '';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-claim-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it.each([
  ['a line of text', Buffer.from('pid 123\n')],
  ['a page of zeros', Buffer.alloc(4096)],
])('claims the history although the lock file holds %s', (_, content) => {
  writeFileSync(join(home, 'history.lock'), content);
  const release = claimHistory(home);
  expect(release).toBeTypeOf('function');
  release?.();
});

it('lets one process have the history when the lock file is read only', () => {
  writeFileSync(join(home, 'history.lock'), '');
  chmodSync(join(home, 'history.lock'), 0o444);
  const first = claimHistory(home);
  const second = claimHistory(home);
  expect(second).toBeUndefined();
  first?.();
});

/** After a power cut the number of the process that did the work belongs to another program. */
function interruptedWork() {
  // An hour before this start of the computer, whenever that was.
  const at = new Date(Date.now() - uptime() * 1000 - 3_600_000).toISOString();
  mkdirSync(join(home, 'maintenance.lock'));
  writeFileSync(
    join(home, 'maintenance.lock', 'owner.json'),
    JSON.stringify({ version: 1, operationId: 'x', pid: 1, acquiredAt: at }),
  );
}

it('starts storage work again when the lock of the last is older than this start of the computer', () => {
  interruptedWork();
  expect(() => acquireMaintenanceLock(home).release()).not.toThrow();
  expect(maintenanceRuns(home)).toBe(false);
});
