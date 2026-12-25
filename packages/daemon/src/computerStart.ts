import { uptime } from 'node:os';

/** When this computer was started, in milliseconds. A program from before then has ended. */
export const computerStartedAt = (): number => Date.now() - uptime() * 1_000;
