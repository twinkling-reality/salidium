/**
 * The compilers run in process groups of their own, so that each can be stopped together with what
 * it starts. For that reason a Ctrl-C in the terminal does not reach them. This process stops them
 * when it ends, and removes their folders.
 */
import { rmSync } from 'node:fs';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
/** The folder of each build, with the groups that work in it. */
const running = new Map<string, readonly number[]>();

function endAll(): void {
  for (const [folder, groups] of running) {
    for (const group of groups) {
      try {
        process.kill(-group, 'SIGKILL');
      } catch {
        // It has ended.
      }
    }
    try {
      rmSync(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    } catch {
      // The system empties its folder for temporary files.
    }
  }
}

function onSignal(signal: NodeJS.Signals): void {
  endAll();
  listen(false);
  // Without another listener the signal would have ended this process, so it still does.
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

function listen(on: boolean): void {
  const change = on ? 'on' : 'off';
  process[change]('exit', endAll);
  for (const signal of SIGNALS) process[change](signal, onSignal);
}

/** Call the answer when the build is over. `groups` may grow until then. */
export function endsWithUs(folder: string, groups: readonly number[]): () => void {
  if (running.size === 0) listen(true);
  running.set(folder, groups);
  return () => {
    if (running.delete(folder) && running.size === 0) listen(false);
  };
}
