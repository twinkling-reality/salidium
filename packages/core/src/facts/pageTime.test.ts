import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { LOOKED_AT, sessionFrom } from '../testing/examplePagesBuilder.ts';
import { pageOf } from './pageOf.ts';

/** How often a run is held against another one or against a file. It must not grow with the square. */
const work = vi.hoisted(() => ({ comparisons: 0 }));
vi.mock('../verification/judgeRuns.ts', async (original) => {
  const runs = await original<typeof import('../verification/judgeRuns.ts')>();
  return {
    ...runs,
    closes: (...args: Parameters<typeof runs.closes>) => {
      work.comparisons += 1;
      return runs.closes(...args);
    },
    beganAfter: (...args: Parameters<typeof runs.beganAfter>) => {
      work.comparisons += 1;
      return runs.beganAfter(...args);
    },
  };
});

const PASSED = '      Tests  11 passed (11)\n';
type Step = (b: EventBuilder, id: string, n: number) => StoredEvent[];
const SESSIONS: Array<[name: string, step: Step]> = [
  [
    'one check that runs again and again',
    (b, id, n) => b.command(id, 'npx tsc --noEmit', '', { exitCode: n % 2 }),
  ],
  [
    'one check in many folders',
    (b, id, n) => b.command(id, `cd packages/p${n} && npx tsc --noEmit`, '', { exitCode: n % 2 }),
  ],
  [
    'many checks, each with a later try without a result',
    (b, id, n) =>
      b.command(id, `npm run test:${n >> 1}${n % 2 ? ' | tail -1' : ''}`, n % 2 ? '' : PASSED, {
        exitCode: 0,
      }),
  ],
  [
    'checks that cannot be told apart',
    (b, id, n) =>
      b.command(id, `npx vitest run a${n}.test.ts && npx vitest run b${n}.test.ts`, PASSED, {
        exitCode: 1,
      }),
  ],
];

describe('a page of twice as many runs', () => {
  it.each(SESSIONS)('takes about twice the work: %s', (_name, step) => {
    const workFor = (runs: number) => {
      const { state, around } = sessionFrom((b) => [
        b.turnStarted('Do it'),
        ...Array.from({ length: runs }, (_, n) => [
          ...step(b, `c${n}`, n),
          ...b.edit(`e${n}`, `/repo/app/src/f${n}.ts`, 1, 0),
        ]),
        b.turnEnded('Done.'),
      ]);
      work.comparisons = 0;
      pageOf(state, LOOKED_AT, around);
      return work.comparisons;
    };
    const [once, twice] = [workFor(80), workFor(160)];
    expect(once).toBeGreaterThan(80);
    expect(twice / once).toBeLessThan(2.5);
  });
});
