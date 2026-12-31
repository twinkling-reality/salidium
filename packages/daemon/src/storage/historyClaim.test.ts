import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claimHistory, historyIsClaimed, waitForHistory } from './historyClaim.ts';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-claim-'));
  homes.push(home);
  return home;
}

describe('the claim on a history', () => {
  it('is held by one, for one home, until it is given up', async () => {
    const home = newHome();
    const release = claimHistory(home);
    expect(release).toBeTypeOf('function');
    expect(claimHistory(home)).toBeUndefined();
    expect(historyIsClaimed(home)).toBe(true);
    expect(historyIsClaimed(newHome())).toBe(false);
    await expect(waitForHistory(home, 0)).rejects.toThrow(home);

    const next = waitForHistory(home, 5_000);
    release?.();
    release?.();
    (await next)();
    expect(historyIsClaimed(home)).toBe(false);
  });

  it('names the process that has it, so that a person can end one that hangs', async () => {
    const home = newHome();
    const release = claimHistory(home);
    await expect(waitForHistory(home, 0)).rejects.toThrow(`(${process.pid})`);
    release?.();
  });

  it.each([
    ['a line of text', 'left here by a tool\n'],
    ['a page of zeros', '\0'.repeat(4096)],
    ['a long text', 'x'.repeat(10_000)],
  ])('starts when the lock file holds %s', (_, content) => {
    const home = newHome();
    writeFileSync(join(home, 'history.lock'), content);
    const release = claimHistory(home);
    expect(release).toBeTypeOf('function');
    expect(claimHistory(home)).toBeUndefined();
    release?.();
  });

  // A backup that was put back can hold it so. SQLite opens it, and then lets everybody in.
  it.skipIf(process.getuid?.() === 0)(
    'is given to one also when the lock file is read only',
    () => {
      const home = newHome();
      writeFileSync(join(home, 'history.lock'), '', { mode: 0o444 });
      const release = claimHistory(home);
      expect(release).toBeTypeOf('function');
      expect(claimHistory(home)).toBeUndefined();
      release?.();
    },
  );

  it.skipIf(process.platform === 'win32')('keeps the lock file to this user', () => {
    const home = newHome();
    const file = join(home, 'history.lock');
    const mode = () => statSync(file).mode & 0o777;
    claimHistory(home)?.();
    expect(mode()).toBe(0o600);
    // As a version up to 0.10.2 left it.
    chmodSync(file, 0o644);
    claimHistory(home)?.();
    expect(mode()).toBe(0o600);
  });

  it('ends with a process that is killed', async () => {
    const home = newHome();
    const holder = spawn(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { claimHistory } from ${JSON.stringify(new URL('./historyClaim.ts', import.meta.url).href)};
        globalThis.release = claimHistory(${JSON.stringify(home)});
        console.log('held');
        setInterval(() => {}, 1000);`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    try {
      await once(holder.stdout, 'data');
      expect(historyIsClaimed(home)).toBe(true);
    } finally {
      holder.kill('SIGKILL');
      if (holder.exitCode === null && holder.signalCode === null) await once(holder, 'exit');
    }
    expect(historyIsClaimed(home)).toBe(false);
  }, 20_000);
});
