/*
 * Whether running a command clears a pause, decided in one place so it can be read and tested.
 *
 * Its own module rather than an export from `main.ts`, because that file runs the CLI on import:
 * the bottom of it calls `main(process.argv.slice(2))` unconditionally. A test that imported the
 * predicate from there would execute a command against whatever `SALIDIUM_HOME` resolves to, which
 * for a developer running the suite is their real one, and the first thing that command does is
 * decide whether to clear their pause.
 */

import type { CollectionPause } from '@salidium/daemon';

/**
 * What each command in `main.ts` is, as far as a pause is concerned. Every `case` label of the
 * command switch has an entry, and `pauseOnRun.test.ts` fails when one is added without a decision,
 * so a new command cannot inherit recovery by default. A command that is not listed, which is a
 * typo printing the help text, clears nothing.
 *
 * - `informational` is not a person returning to Salidium: help and version, and the commands an
 *   agent, a hook, a script or the menu bar runs by itself. An agent that starts `salidium mcp` in a session must
 *   not end the pause its owner set for that session.
 * - `lifecycle` exists to preserve or change collection state itself, which is the ADR's own list.
 * - `worker` is a private entrypoint the daemon spawns itself. `__storage-composition` runs every
 *   time Analyze is pressed, and if it resumed, that press would silently undo a deliberate pause.
 * - `starts-daemon` brings back the process that drains the queue, and so ends a stop.
 * - `daemon` is that process. The login service runs it after a crash or a restart of the computer, and
 *   `storage compact` after its work, so it ends a stop and leaves a person's own pause (`endStop`).
 * - `ordinary` is everything else, and is the recovery step ADR 0003 describes: it ends only a pause
 *   whose time is over or that nobody can read.
 */
export const PAUSE_POLICY = {
  help: 'informational',
  '--help': 'informational',
  '-h': 'informational',
  version: 'informational',
  '--version': 'informational',
  '-v': 'informational',
  pause: 'lifecycle',
  resume: 'lifecycle',
  stop: 'lifecycle',
  service: 'lifecycle',
  uninstall: 'lifecycle',
  '__usage-backfill': 'worker',
  '__storage-composition': 'worker',
  '__explorer-index': 'worker',
  '__login-start': 'worker',
  up: 'starts-daemon',
  start: 'starts-daemon',
  open: 'starts-daemon',
  restart: 'starts-daemon',
  daemon: 'daemon',
  show: 'ordinary',
  config: 'ordinary',
  maintenance: 'ordinary',
  status: 'ordinary',
  explanations: 'ordinary',
  'install-hooks': 'ordinary',
  'uninstall-hooks': 'ordinary',
  'audit-claims': 'ordinary',
  reingest: 'ordinary',
  retention: 'ordinary',
  storage: 'ordinary',
  pin: 'ordinary',
  unpin: 'ordinary',
  forget: 'ordinary',
  map: 'ordinary',
  consumer: 'ordinary',
  companion: 'informational',
  'check-session': 'informational',
  check: 'informational',
  'verify-turn': 'informational',
  mcp: 'informational',
  review: 'informational',
  verify: 'informational',
  diagnostics: 'informational',
  graph: 'informational',
  explore: 'informational',
  pack: 'informational',
  catalog: 'informational',
  compare: 'informational',
  tour: 'informational',
  invariants: 'informational',
  checkpoint: 'informational',
  scip: 'informational',
  tests: 'informational',
  hook: 'informational',
  setup: 'starts-daemon',
  doctor: 'ordinary',
} as const satisfies Record<
  string,
  'informational' | 'lifecycle' | 'worker' | 'starts-daemon' | 'daemon' | 'ordinary'
>;

/**
 * A pause a person set holds until the time they were told, or until `resume`. No other command ends
 * it: a person who looks whether the pause holds, or opens a report during it, must not end it by that.
 *
 * What ADR 0003 calls recovery is for a marker whose only owner has died: the running daemon ends a
 * pause at its time, so a daemon that crashed leaves one that nothing ends. The next command clears
 * it when its time is over. It also clears a marker that nobody can read, which may be of any age.
 *
 * A pause written by `stop` or `service disable` has no such owner. Those commands pause and then
 * remove the daemon on purpose, so the marker is the only thing keeping hooks from spooling into a
 * queue nothing drains, and it is not stale while the daemon is down: it is doing its job. Only a
 * command that starts the daemon again ends it, because that restores what the pause stood in for. A
 * pause a person set before that stop goes on (`implicitlyResumeCollection`). Asking for the status of
 * a stopped Salidium leaves it stopped. The hold that storage work sets for itself (`manualFrom` is
 * null) ends the same way, because one that was killed leaves it behind, also beside a daemon.
 *
 * `--no-resume` is for a caller whose surface cannot show that recovery happened.
 */
export function clearsPauseOnRun(
  command: string,
  argument: string | undefined,
  argv: readonly string[],
  pause: Pick<CollectionPause, 'reason' | 'expiresAt' | 'manualFrom'> | undefined,
  now = new Date(),
): boolean {
  if (argv.includes('--no-resume')) return false;
  const policy = Object.hasOwn(PAUSE_POLICY, command)
    ? PAUSE_POLICY[command as keyof typeof PAUSE_POLICY]
    : undefined;
  if (policy !== 'ordinary' && policy !== 'starts-daemon') return false;
  if (
    (command === 'storage' || command === 'maintenance') &&
    (argument === 'optimize' || argument === 'compact')
  )
    return false;
  if (command === 'setup' && (argument === 'help' || argv.includes('--no-daemon'))) return false;
  if (!pause) return true;
  if (policy === 'starts-daemon' && (pause.reason === 'stop' || pause.manualFrom === null))
    return true;
  if (pause.reason === 'stop') return false;
  return Date.parse(pause.expiresAt) <= now.getTime();
}

/** Whether a command brings the daemon back, so that a person may expect new work to be recorded. */
export function startsDaemon(command: string): boolean {
  return (
    Object.hasOwn(PAUSE_POLICY, command) &&
    PAUSE_POLICY[command as keyof typeof PAUSE_POLICY] === 'starts-daemon'
  );
}
