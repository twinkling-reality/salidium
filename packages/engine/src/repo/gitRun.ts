/** One git call that is written once and can be waited for or not. */
import { execFile, spawnSync } from 'node:child_process';

export interface GitRun {
  readonly args: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly input?: string;
}

export interface GitResult {
  /** The exit code. Null when git did not start, was stopped, or wrote more than `maxBytes`. */
  readonly code: number | null;
  readonly out: Buffer;
}

/** A step of a longer look at a repository, with both ways to do it. */
export interface Step {
  now(): unknown;
  later(): Promise<unknown>;
}
export type Steps<T> = Generator<Step, T, unknown>;

export function* step<T>(now: () => T, later: () => Promise<T>): Steps<T> {
  return (yield { now, later }) as T;
}

export function stepsNow<T>(steps: Steps<T>): T {
  let at = steps.next();
  while (!at.done) at = steps.next(at.value.now());
  return at.value;
}

export async function stepsLater<T>(steps: Steps<T>): Promise<T> {
  let at = steps.next();
  while (!at.done) at = steps.next(await at.value.later());
  return at.value;
}

function runNow(git: string, run: GitRun): GitResult {
  const { status, stdout, error } = spawnSync(git, run.args, {
    env: run.env,
    input: run.input ?? '',
    timeout: run.timeoutMs,
    maxBuffer: run.maxBytes,
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  return { code: error ? null : status, out: stdout ?? Buffer.alloc(0) };
}

function runLater(git: string, run: GitRun): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      git,
      run.args,
      {
        env: run.env,
        encoding: 'buffer',
        timeout: run.timeoutMs,
        maxBuffer: run.maxBytes,
        windowsHide: true,
      },
      (error, stdout) => {
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
        resolve({ code, out: stdout });
      },
    );
    // git may end before it has read everything. Its exit code says so.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(run.input ?? '');
  });
}

export function runGit(git: string, run: GitRun): Steps<GitResult> {
  return step(
    () => runNow(git, run),
    () => runLater(git, run),
  );
}
