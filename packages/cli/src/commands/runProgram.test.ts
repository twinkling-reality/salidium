import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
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

  it('says so when there is no free file descriptor for it', () => {
    // Its own process, because everything else in this one needs file descriptors too.
    const code = `
      import { openSync } from 'node:fs';
      import { runProgram } from ${JSON.stringify(new URL('./runProgram.ts', import.meta.url).href)};
      try { for (;;) openSync('/dev/null'); } catch {}
      const end = await runProgram('/bin/sh', ['-c', 'true'], ${JSON.stringify(options)});
      process._rawDebug(end.failed.code);`;
    const { stderr } = spawnSync(
      '/bin/sh',
      [
        '-c',
        'ulimit -n 128; exec "$0" --no-warnings --input-type=module -e "$1"',
        process.execPath,
        code,
      ],
      { encoding: 'utf8' },
    );
    expect(stderr).toBe('EMFILE\n');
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

  /** Presses Ctrl+C as often as given, and tells how the command and its program ended. */
  async function pressed(script: string, waits: number[], first = '') {
    const [pid, last] = [join(base, 'pid'), join(base, 'last')];
    const code = `
      ${first}
      const { runProgram } = await import(${JSON.stringify(new URL('./runProgram.ts', import.meta.url).href)});
      await runProgram('/bin/sh', ['-c', ${JSON.stringify(script)}, ${JSON.stringify(base)}],
        ${JSON.stringify(options)});`;
    const command = spawn(
      process.execPath,
      ['--conditions=development', '--input-type=module', '-e', code],
      { stdio: 'ignore' },
    );
    const ended = new Promise((done) => command.once('exit', (_, signal) => done(signal)));
    await expect
      .poll(() => existsSync(pid) && readFileSync(pid, 'utf8').trim(), { timeout: 15_000 })
      .toMatch(/^\d+$/);
    const start = performance.now();
    command.kill('SIGINT');
    for (const ms of waits) {
      await sleep(ms);
      command.kill('SIGINT');
    }
    expect(await ended).toBe('SIGINT');
    const took = performance.now() - start;
    await expect.poll(() => gone(Number(readFileSync(pid, 'utf8')))).toBe(true);
    return { took, saidGoodbye: existsSync(last) };
  }

  const STUBBORN = 'trap "" INT TERM; echo $$ > "$0/pid"; while :; do sleep 0.1; done';

  it.each([
    ['ends', 'echo $$ > "$0/pid"; exec sleep 60'],
    ['ends, although it ignores that,', STUBBORN],
  ])(
    '%s with the command that started it, when a person presses Ctrl+C',
    async (_, script) => {
      await pressed(script, []);
    },
    30_000,
  );

  it('has its time to end when npx passes the same Ctrl+C on once more', async () => {
    const script =
      'trap "sleep 0.3; echo > \\"$0/last\\"; exit" INT TERM; echo $$ > "$0/pid"; while :; do sleep 0.1; done';
    expect((await pressed(script, [20])).saidGoodbye).toBe(true);
  }, 30_000);

  it('ends also when a person presses Ctrl+C while it is being started', async () => {
    // The program runs already, and the command that starts it has not gone on yet.
    const slow = `
      import programs from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawn } = programs;
      programs.spawn = (...of) => {
        const child = spawn(...of);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
        return child;
      };
      syncBuiltinESMExports();`;
    await pressed(STUBBORN, [], slow);
  }, 30_000);

  it('ends at once when a person presses Ctrl+C again', async () => {
    expect((await pressed(STUBBORN, [700])).took).toBeLessThan(1_900);
  }, 30_000);
});
