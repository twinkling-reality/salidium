import { expect, it } from 'vitest';
import { calledOf, kindOf } from './checkKind.ts';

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
