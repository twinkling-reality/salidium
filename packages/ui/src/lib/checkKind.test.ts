import type { Run } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { calledOf, kindOf, runOfSaid } from './checkKind.ts';

it('names a check by what it does, and one that it does not know a check', () => {
  const kinds = {
    'vitest run': 'Tests',
    'npm test': 'Tests',
    'pnpm test:e2e': 'Tests',
    'tsc --noEmit': 'Type check',
    'pnpm typecheck': 'Type check',
    'biome check': 'Lint',
    'npm run lint': 'Lint',
    'cargo build': 'Build',
    'vite build': 'Build',
    'cargo test': 'Tests',
    './verify.sh': 'Check',
  };
  for (const [check, kind] of Object.entries(kinds)) expect(kindOf(check), check).toBe(kind);
});

it('does not take the settings in front of a program for what it checks', () => {
  expect(kindOf('TEST_HOME=/tmp/tests ./verify.sh')).toBe('Check');
  expect(calledOf('TEST_HOME="/tmp/my tests" CI=1 ./verify.sh')).toBe('./verify.sh');
  expect(calledOf('HOME=/tmp/build vitest run')).toBe('Tests');
});

it('finds the run of which an answer speaks, and none where two can be meant', () => {
  const run = (check: string, passed?: number): Run => ({
    ...{ check, command: check, at: '2026-08-16T09:50:00.000Z', end: 'passed', after: 0 },
    ...(passed ? { counts: { passed } } : {}),
  });
  const [unit, browser, types] = [run('vitest', 48), run('playwright test', 12), run('tsc')];
  const all = [unit, browser, types];
  const said = { from: 0, to: 1 };
  expect(runOfSaid({ ...said, kind: 'tests', count: 48 }, all)).toBe(unit);
  expect(runOfSaid({ ...said, kind: 'tests' }, all)).toBeUndefined();
  expect(runOfSaid({ ...said, kind: 'tests', count: 7 }, all)).toBeUndefined();
  expect(runOfSaid({ ...said, kind: 'tests' }, [unit, types])).toBe(unit);
  expect(runOfSaid({ ...said, kind: 'typecheck' }, all)).toBe(types);
  expect(runOfSaid({ ...said, kind: 'lint' }, all)).toBeUndefined();
  expect(runOfSaid(said, all)).toBeUndefined();
  expect(runOfSaid(said, [types])).toBe(types);
});
