import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveExplainerBackend } from './explainerBackends.ts';

// Every program here is a stand-in named `codex` in a folder of its own. No model is called.
let root: string;
let previousHome: string | undefined;
const strays = new Set<number>();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-model-attack-'));
  previousHome = process.env.SALIDIUM_HOME;
  process.env.SALIDIUM_HOME = join(root, 'state');
});
afterEach(() => {
  for (const pid of strays) if (alive(pid)) process.kill(pid, 'SIGKILL');
  strays.clear();
  if (previousHome === undefined) delete process.env.SALIDIUM_HOME;
  else process.env.SALIDIUM_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const program = (script: string) => {
  writeFileSync(join(root, 'codex'), `#!/bin/sh\n${script}`);
  chmodSync(join(root, 'codex'), 0o700);
};
const backend = () => {
  const found = resolveExplainerBackend('codex', { PATH: root, SALIDIUM_EXPLAINER: 'codex' });
  if (!found) throw new Error('no stand-in');
  return found;
};
const request = { prompt: 'prompt', evidence: 'evidence', schema: {}, timeoutMs: 1_000 };
const noted = async (name: string) => {
  const path = join(root, 'state', name);
  await expect
    .poll(() => existsSync(path) && readFileSync(path, 'utf8') !== '', { timeout: 10_000 })
    .toBe(true);
  const pid = Number(readFileSync(path, 'utf8'));
  strays.add(pid);
  return pid;
};

describe('the processes of a model call', () => {
  it('ends the program when its wrapper is gone and only the program holds the output', async () => {
    program('/bin/sleep 30 &\nprintf %s "$!" > "$SALIDIUM_HOME/child"\nexit 0\n');
    await expect(backend().generate(request)).rejects.toThrow('timed out');
    const pid = await noted('child');
    await expect.poll(() => alive(pid)).toBe(false);
  });

  it('leaves its own process and a neighbour alone when a call is stopped', async () => {
    const neighbour = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    if (neighbour.pid) strays.add(neighbour.pid);
    program('/bin/sleep 30\n');
    const controller = new AbortController();
    const call = backend().generate({ ...request, timeoutMs: 9_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    await expect(call).rejects.toThrow('canceled');
    expect(alive(neighbour.pid ?? 0)).toBe(true);
    expect(neighbour.signalCode).toBeNull();
  });

  it('leaves nothing running after a call that answered', async () => {
    program(
      '/bin/sleep 30 >/dev/null 2>&1 </dev/null &\nprintf %s "$!" > "$SALIDIUM_HOME/child"\necho "{}"\nexit 0\n',
    );
    await backend().generate(request);
    const pid = await noted('child');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(pid)).toBe(false);
  });

  it('ends the call when the terminal of `salidium daemon` is closed', async () => {
    program('printf %s "$$" > "$SALIDIUM_HOME/child"\nexec /bin/sleep 30\n');
    // It ends at the signals at which `salidium daemon` does. That the real one ends at a hangup is
    // asked in daemonLaunch.test.ts of the CLI.
    const module = pathToFileURL(join(import.meta.dirname, 'explainerBackends.ts')).href;
    writeFileSync(
      join(root, 'daemon.mjs'),
      `const { resolveExplainerBackend } = await import(${JSON.stringify(module)});
const backend = resolveExplainerBackend('codex', { PATH: ${JSON.stringify(root)}, SALIDIUM_EXPLAINER: 'codex' });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
await backend.generate({ prompt: 'p', evidence: 'e', schema: {}, timeoutMs: 25000 });
`,
    );
    // Its own group stands for the foreground job of a terminal, which gets the hangup as a whole.
    const daemon = spawn(
      process.execPath,
      ['--conditions=development', '--no-warnings', join(root, 'daemon.mjs')],
      { detached: true, stdio: 'ignore', env: process.env },
    );
    if (!daemon.pid) throw new Error('not started');
    strays.add(daemon.pid);
    const pid = await noted('child');
    const gone = new Promise((resolve) => daemon.once('exit', resolve));
    process.kill(-daemon.pid, 'SIGHUP');
    await gone;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(pid)).toBe(false);
  });

  it('says only fixed words for output that is cut, colored or repeats part of the prompt', async () => {
    const secret = 'Marguerite-merger-file';
    program(
      '/usr/bin/head -c 9000 >&2\nprintf "\\n\\033[31merror\\033[0m near Marguerite-merger-file\\n" >&2\nprintf "Marguerite-merger-file"\nexit 7\n',
    );
    const failure = await backend()
      .generate({ ...request, evidence: `${secret} `.repeat(500), timeoutMs: 5_000 })
      .then(
        () => 'answered',
        (error) => `${String(error)} ${JSON.stringify(error)}`,
      );
    expect(failure).toContain('codex exited 7: ');
    expect(failure).not.toContain('Marguerite');
  });

  it('survives a program that ends before it has read a long input', async () => {
    // Forty statements of 600 characters is what an explanation may send. In Japanese or Chinese
    // that is more than a pipe holds, so the rest is still to be written when the program is gone.
    program('echo "error: unexpected argument" >&2\nexit 2\n');
    const problems: unknown[] = [];
    const note = (error: unknown) => problems.push(error);
    process.on('uncaughtException', note);
    try {
      await expect(
        backend().generate({
          ...request,
          evidence: JSON.stringify({ statements: Array(40).fill('\u65e5'.repeat(600)) }),
          timeoutMs: 5_000,
        }),
      ).rejects.toThrow('exited 2');
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      process.off('uncaughtException', note);
    }
    // The daemon has no handler for this, so it would end here.
    expect(problems.map(String)).toEqual([]);
  });
});
