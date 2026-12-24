import { expect, it } from 'vitest';
import { beganAfter } from '../verification/judgeRuns.ts';
import { createInitialState } from './createInitialState.ts';
import { missesAnEdit } from './editOrder.ts';
import type { FileState, Verification } from './runState.ts';

/** Few moments, calls and places, so that all of them meet each other. */
function madeUp(seed: number) {
  let last = seed * 7919 + 13;
  const next = (below: number) => {
    last = (last * 1664525 + 1013904223) % 4294967296;
    return Math.floor((last / 4294967296) * below);
  };
  const moment = () => `2026-12-01T10:00:0${next(4)}.000Z`;
  const maybe = <T>(value: T) => (next(3) === 0 ? {} : value);
  const files = Array.from({ length: 1 + next(5) }, (_, n) => ({
    path: `/repo/${n}.${next(6) === 0 ? 'md' : 'ts'}`,
    lastChangedAt: moment(),
    lastCallId: `c${next(4)}`,
    ...maybe({ lastChangeSeq: next(6) }),
    ...maybe({ lastChangePlace: next(3) }),
    ...(next(4) === 0 ? { inferred: true } : {}),
  }));
  const runs = Array.from({ length: 6 }, () => ({
    at: '2026-12-01T10:00:09.000Z',
    startedAt: moment(),
    ...maybe({ startSeq: next(6) }),
    ...maybe({ callId: `c${next(4)}` }),
    ...maybe({ place: next(3) }),
  }));
  return { files: files as FileState[], runs: runs as Verification[] };
}

it('says of each run what a look at every file would say', () => {
  let missed = 0;
  for (let seed = 0; seed < 3000; seed++) {
    const { files, runs } = madeUp(seed);
    const state = createInitialState({
      sessionId: 'claude-code:x',
      provider: 'claude-code',
      providerSessionId: 'x',
      cwd: '/repo',
    });
    state.files = Object.fromEntries(files.map((file) => [file.path, file]));
    const code = files.filter(({ path }) => path.endsWith('.ts'));
    const recorded = code.filter(({ inferred }) => !inferred);
    const counted = recorded.length > 0 ? recorded : code;
    const answer = missesAnEdit(state);
    for (const run of runs) {
      const slow = counted.some((file) => !beganAfter(run, file));
      expect(answer(run), `seed ${seed}`).toBe(slow);
      if (slow) missed += 1;
    }
  }
  expect(missed).toBeGreaterThan(3000);
});
