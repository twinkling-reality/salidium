/**
 * Runs a test runner or an indexer, which works with the code of a repository: never through a shell,
 * with a limit for its time and for what it prints, and without leaving its process group running.
 */
import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { devNull } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { endGroup, signalGroup } from '@salidium/adapter-kit';

/** A program that left its group can hold the output open for as long as it likes. */
const OUTPUT_WAIT_MS = 1_000;
/** npx passes on a Ctrl+C that the terminal sent here too. Two so close together are one press. */
const ONE_PRESS_MS = 500;

export interface ProgramEnd {
  /** Null when it did not start, or a signal ended it. */
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** It printed more than `maxBytes` and was stopped for that. */
  readonly tooMuch: boolean;
  /** Why it did not start. */
  readonly failed?: NodeJS.ErrnoException;
}

export interface ProgramOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBytes: number;
}

/**
 * Where a system has process groups, the program gets one of its own, and all signals go to the whole
 * group: what it started ends with it, and one that ignores the polite signal is ended all the same.
 * On Windows only the program itself is ended, which cannot be ignored there.
 */
const HAS_GROUPS = process.platform !== 'win32';
/** What a terminal or a service manager sends to this process alone, now that the program has a group. */
const PASSED_ON = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

const start = (file: string, args: readonly string[], { cwd, env }: ProgramOptions) =>
  spawn(file, [...args], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    detached: HAS_GROUPS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

const notStarted = (failed: NodeJS.ErrnoException): ProgramEnd => ({
  code: null,
  signal: null,
  stdout: '',
  stderr: '',
  timedOut: false,
  tooMuch: false,
  failed,
});

/** Node aborts when it begins to listen for a signal without two free file descriptors. This throws. */
function needsTwoDescriptors(): void {
  const first = openSync(devNull, 'r');
  try {
    closeSync(openSync(devNull, 'r'));
  } finally {
    closeSync(first);
  }
}

export async function runProgram(
  file: string,
  args: readonly string[],
  options: ProgramOptions,
): Promise<ProgramEnd> {
  let child: ReturnType<typeof start>;
  let ending: Promise<void> | undefined;
  const endAll = (): Promise<void> => {
    ending ??= endGroup(child);
    return ending;
  };

  let leftAt: number | undefined;
  const passOn = (signal: NodeJS.Signals): void => {
    if (leftAt !== undefined) {
      // A person who presses Ctrl+C again does not want to wait any longer.
      if (performance.now() - leftAt > ONE_PRESS_MS) signalGroup(child, 'SIGKILL');
      return;
    }
    leftAt = performance.now();
    signalGroup(child, signal);
    void endAll().then(() => {
      leaveSignals();
      // Without another listener this process ends by the signal, as it would have without this one.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    });
  };
  const atExit = (): void => void signalGroup(child, 'SIGKILL');
  const leaveSignals = (): void => {
    for (const signal of PASSED_ON) process.off(signal, passOn);
    process.off('exit', atExit);
  };
  // Before the program starts: a Ctrl+C that nobody hears yet would end this process and leave it running.
  if (HAS_GROUPS) {
    try {
      needsTwoDescriptors();
    } catch (error) {
      return notStarted(error as NodeJS.ErrnoException);
    }
    for (const signal of PASSED_ON) process.on(signal, passOn);
    process.on('exit', atExit);
  }

  try {
    child = start(file, args, options);
  } catch (error) {
    // Some reasons are thrown, and others come as an event below.
    leaveSignals();
    return notStarted(error as NodeJS.ErrnoException);
  }
  if (child.pid === undefined) {
    leaveSignals();
    return notStarted(await new Promise((done) => child.once('error', done)));
  }

  let timedOut = false;
  let tooMuch = false;
  const printed = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  for (const name of ['stdout', 'stderr'] as const) {
    let bytes = 0;
    child[name].on('data', (part: Buffer) => {
      bytes += part.length;
      if (bytes <= options.maxBytes) {
        printed[name].push(part);
        return;
      }
      tooMuch = true;
      void endAll();
    });
  }
  const limit = setTimeout(() => {
    timedOut = true;
    void endAll();
  }, options.timeoutMs);

  try {
    const closed = new Promise((done) => child.once('close', done));
    const failed = await new Promise<NodeJS.ErrnoException | undefined>((done) => {
      child.once('error', done);
      child.once('exit', () => done(undefined));
    });
    clearTimeout(limit);
    if (failed) return notStarted(failed);
    await endAll();
    await Promise.race([closed, sleep(OUTPUT_WAIT_MS, undefined, { ref: false })]);
    child.stdout.destroy();
    child.stderr.destroy();
    return {
      code: child.exitCode,
      signal: child.signalCode,
      stdout: Buffer.concat(printed.stdout).toString('utf8'),
      stderr: Buffer.concat(printed.stderr).toString('utf8'),
      timedOut,
      tooMuch,
    };
  } finally {
    clearTimeout(limit);
    leaveSignals();
  }
}
