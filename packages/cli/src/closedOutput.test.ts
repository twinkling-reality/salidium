import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-output-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A guard against a command that never ends, not a budget. */
const NEVER_MS = 60_000;

/** Runs the real command with its output going to `stdout`, and gives its end and what it complains. */
async function salidium(
  args: string[],
  stdout: 'closed' | number,
  stderr: 'read' | 'closed' = 'read',
) {
  const child = spawn(
    process.execPath,
    ['--conditions=development', join(import.meta.dirname, 'main.ts'), ...args],
    {
      stdio: ['pipe', stdout === 'closed' ? 'pipe' : stdout, 'pipe'],
      timeout: NEVER_MS,
      killSignal: 'SIGKILL',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: root,
        SALIDIUM_HOME: join(root, 'salidium'),
        CLAUDE_CONFIG_DIR: join(root, 'claude'),
        CODEX_HOME: join(root, 'codex'),
        XDG_DATA_HOME: join(root, 'share'),
        SALIDIUM_PORT: '0',
        SALIDIUM_HISTORY_DAYS: '0',
        SALIDIUM_EXPLAINER: 'off',
        SALIDIUM_NO_GIT: '1',
      },
    },
  );
  child.stdout?.destroy();
  if (stderr === 'closed') child.stderr?.destroy();
  // The input stays open, as the terminal of a person or an agent keeps it.
  child.stdin?.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
  let complaint = '';
  child.stderr?.setEncoding('utf8').on('data', (text) => {
    complaint += text;
  });
  child.stdin?.on('error', () => {});
  const [status, signal] = await once(child, 'close');
  return { status, signal, complaint };
}

it('ends without a word when its reader stopped early', async () => {
  expect(await salidium(['help'], 'closed')).toEqual({
    status: 0,
    signal: null,
    complaint: '',
  });
});

it.each([
  ['a watched status', ['status', '--watch', '--interval=0.5'], 'read'],
  ['the server of an agent', ['mcp'], 'read'],
  ['a daemon in a terminal', ['daemon'], 'closed'],
] as const)(
  'ends %s, which runs until it is stopped, when nobody reads it any more',
  async (_what, args, stderr) => {
    const { signal, complaint } = await salidium([...args], 'closed', stderr);
    expect(signal).toBeNull();
    expect(complaint).toBe('');
    // A daemon that ends in order takes the file with it that says where it runs.
    expect(existsSync(join(root, 'salidium', 'daemon.json'))).toBe(false);
  },
  NEVER_MS + 10_000,
);

it('says so when what it printed could not be written down', async () => {
  // A full disk answers in the same way as a file that is open for reading only.
  const path = join(root, 'help.txt');
  writeFileSync(path, '');
  const file = openSync(path, 'r');
  const { status, complaint } = await salidium(['help'], file);
  closeSync(file);
  expect(status).toBe(1);
  expect(complaint).toMatch(/^The output is not complete: EBADF.*\n$/);
});
