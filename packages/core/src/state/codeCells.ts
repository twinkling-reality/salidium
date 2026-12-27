import type { Activity } from './runState.ts';

/*
 * A script of Codex changes no file itself. Each command, patch and tool that it starts is recorded
 * on its own, but only at its end.
 */

/** What the result of a script says of a process that it left running. */
const GOES_ON = /\bProcess running with session ID \d/;

export const isCell = ({ input }: Activity): boolean =>
  input.kind === 'other' && input.summary === 'code cell';

export const leftRunning = ({ result }: Activity): boolean =>
  result?.kind === 'generic' && GOES_ON.test(result.excerpt ?? '');
