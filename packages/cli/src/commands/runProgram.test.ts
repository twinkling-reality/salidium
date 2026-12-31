import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runProgram } from './runProgram.ts';

const options = {
  cwd: tmpdir(),
  env: { PATH: '/usr/bin:/bin' },
  timeoutMs: 20_000,
  maxBytes: 4096,
};
const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'salidium-program-'));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe.skipIf(process.platform === 'win32')('a program of a repository', () => {
  it('gives back what it printed and how it ended', async () => {
    const end = await runProgram('/bin/sh', ['-c', 'echo out; echo err >&2; exit 3'], options);
    expect(end).toEqual({
      code: 3,
      signal: null,
      stdout: 'out\n',
      stderr: 'err\n',
      timedOut: false,
      tooMuch: false,
    });
  });

  it('says why it did not start', async () => {
    const end = await runProgram(join(base, 'missing'), [], options);
    expect(end).toMatchObject({ code: null, timedOut: false, failed: { code: 'ENOENT' } });
  });

  it('is stopped when it prints too much, which is not a time limit', async () => {
    const end = await runProgram('/bin/sh', ['-c', 'while :; do echo 0123456789; done'], options);
    expect(end).toMatchObject({ code: null, tooMuch: true, timedOut: false });
    expect(end.stdout.length).toBeLessThanOrEqual(options.maxBytes);
  });

  it('ends what it left running with the output still open', async () => {
    const end = await runProgram('/bin/sh', ['-c', 'sleep 60 & echo $!'], options);
    expect(end).toMatchObject({ code: 0, timedOut: false });
    expect(gone(Number(end.stdout))).toBe(true);
  });

  it.each([
    ['ends', 'exec sleep 60'],
    ['ends, although it ignores that,', 'trap "" INT TERM; while :; do sleep 1; done'],
  ])(
    '%s with the command that started it, when a person presses Ctrl+C',
    async (_, script) => {
      const file = join(base, 'pid');
      const code = `
      import { runProgram } from ${JSON.stringify(fileURLToPath(new URL('./runProgram.ts', import.meta.url)))};
      await runProgram('/bin/sh', ['-c', ${JSON.stringify(`echo $$ > "$0"; ${script}`)}, ${JSON.stringify(file)}],
        ${JSON.stringify(options)});`;
      const command = spawn(
        process.execPath,
        ['--conditions=development', '--input-type=module', '-e', code],
        { stdio: 'ignore' },
      );
      const ended = new Promise((done) => command.once('exit', (_, signal) => done(signal)));
      await expect
        .poll(() => existsSync(file) && readFileSync(file, 'utf8').trim(), { timeout: 15_000 })
        .toMatch(/^\d+$/);
      command.kill('SIGINT');
      expect(await ended).toBe('SIGINT');
      await expect.poll(() => gone(Number(readFileSync(file, 'utf8')))).toBe(true);
    },
    30_000,
  );
});
