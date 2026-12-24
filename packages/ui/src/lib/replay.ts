import { projectSession, type RunState, type SessionView } from '@salidium/core';

/**
 * The report as it stood at a moment that was rewound to. It is read with the clock of its own last
 * event: by today's clock a test run of last week is long over, and the session it ran in idle.
 */
export function projectReplay(state: RunState, now: number): SessionView {
  return projectSession(state, Date.parse(state.lastEventAt ?? '') || now);
}
