import type { ChildProcess } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

/** How long a program has to end by itself. Killed at once, Claude Code leaves a file behind. */
const GRACE_MS = 2_000;

/**
 * Whether the signal reached the group that a program leads: the program and what it started. One
 * that was started without a group of its own, as on Windows, gets the signal alone. 0 only asks.
 */
export function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (child.pid === undefined) return false;
  try {
    return process.kill(-child.pid, signal);
  } catch {
    return signal === 0 ? false : child.kill(signal);
  }
}

/**
 * Ends a program and what it started, first politely. An npm install of Codex is a small wrapper
 * around the real program, and ending the wrapper alone leaves the program running with the prompt.
 * What moved itself to another group is not reached.
 */
export async function endGroup(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    signalGroup(child, signal);
    const last = performance.now() + GRACE_MS;
    while (performance.now() < last) {
      const ended = child.exitCode !== null || child.signalCode !== null;
      if (ended && !signalGroup(child, 0)) return;
      await sleep(20);
    }
  }
}
