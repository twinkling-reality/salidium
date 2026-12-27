import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { judgeSession } from './judgeSession.ts';

function start() {
  const b = new EventBuilder();
  const state = createInitialState({
    sessionId: b.sessionId,
    provider: 'claude-code',
    providerSessionId: 'x',
  });
  const add = (events: StoredEvent | StoredEvent[]) => {
    for (const event of [events].flat()) applyEvent(state, event);
  };
  add([b.sessionStarted(), b.turnStarted('fix the cart')]);
  return { b, state, add };
}

it('keeps the judgment of a session until a file or a run changes', () => {
  const { b, state, add } = start();
  add(b.edit('e1', '/repo/app/src/cart.ts', 2, 1));
  add(b.command('c1', 'npx vitest run', 'output', { exitCode: 0 }));
  add(b.turnEnded('Done.'));
  const judged = judgeSession(state);
  expect(judged.covered.size).toBe(1);

  add(b.command('c2', 'ls src', 'output', { exitCode: 0 }));
  add(b.message('Looking around'));
  expect(judgeSession(state)).toBe(judged);

  add(b.edit('e2', '/repo/app/src/cart.ts', 2, 1));
  expect(judgeSession(state).covered.size).toBe(0);
  add(b.command('c3', 'npx vitest run', 'output', { exitCode: 1 }));
  expect(judgeSession(state).failures).toHaveLength(1);
  add(b.command('c4', 'npx vitest run', 'output', { exitCode: 0 }));
  expect(judgeSession(state)).toMatchObject({ failures: [], uncovered: [] });
});

it('asks for a new check of a file that a command renamed', () => {
  const { b, state, add } = start();
  add(b.edit('e1', '/repo/app/src/cart.ts', 2, 1));
  add(b.command('c1', 'npx vitest run', 'output', { exitCode: 0 }));
  expect(judgeSession(state).covered.has('/repo/app/src/cart.ts')).toBe(true);
  add(b.command('c2', 'mv src/cart.ts src/basket.ts', '', { exitCode: 0 }));
  expect(judgeSession(state).uncovered.map((file) => file.path)).toEqual([
    '/repo/app/src/basket.ts',
  ]);
  add(b.command('c3', 'npx vitest run', 'output', { exitCode: 0 }));
  expect(judgeSession(state).covered.has('/repo/app/src/basket.ts')).toBe(true);
});

describe('a check that fails after it passed, with no edit between', () => {
  const PAY = '/repo/app/src/pay.ts';
  const CART = '/repo/app/src/cart.ts';
  /** The files that still count as checked, after an edit of two files and these commands. */
  function checkedAfter(...runs: Array<[command: string, exitCode: number]>): string[] {
    const { b, state, add } = start();
    add([...b.edit('e1', PAY, 2, 1), ...b.edit('e2', CART, 2, 1)]);
    runs.forEach(([command, exitCode], i) => {
      add(b.command(`c${i}`, command, 'output', { exitCode }));
    });
    const judged = judgeSession(state);
    expect(judged).toEqual(judgeSession(structuredClone(state)));
    const files = projectSession(state, Date.parse(state.lastEventAt ?? '')).changes.files;
    expect(files.filter((file) => file.verifiedAfter)).toHaveLength(judged.covered.size);
    return [...judged.covered.keys()].map((path) => path.slice('/repo/app/src/'.length));
  }
  const BOTH = ['pay.ts', 'cart.ts'];

  it.each<[what: string, runs: Array<[string, number]>, checked: string[]]>([
    [
      'the same full run',
      [
        ['npx vitest run', 0],
        ['npx vitest run', 1],
      ],
      [],
    ],
    [
      'tests after a build',
      [
        ['npx tsc --noEmit', 0],
        ['npx vitest run', 1],
      ],
      [],
    ],
    [
      'the build after the types',
      [
        ['npx tsc --noEmit', 0],
        ['npm run build', 1],
      ],
      [],
    ],
    [
      'a part that names no file',
      [
        ['npx vitest run', 0],
        ['npx vitest run -t total', 1],
      ],
      [],
    ],
    [
      'the tests of one file',
      [
        ['npx vitest run', 0],
        ['npx vitest run src/pay.test.ts', 1],
      ],
      ['cart.ts'],
    ],
    [
      'a test file of Python',
      [
        ['pytest', 0],
        ['pytest tests/test_cart.py::test_sum', 1],
      ],
      ['pay.ts'],
    ],
    [
      'the tests of its folder',
      [
        ['npx vitest run', 0],
        ['npx vitest run src/', 1],
      ],
      [],
    ],
    [
      'the tests of another folder',
      [
        ['npx vitest run', 0],
        ['npx vitest run lib/', 1],
      ],
      BOTH,
    ],
    [
      'another package',
      [
        ['npx vitest run', 0],
        ['cd packages/ui && npx vitest run', 1],
      ],
      BOTH,
    ],
    [
      'types after the tests',
      [
        ['npx vitest run', 0],
        ['npx tsc --noEmit', 1],
      ],
      BOTH,
    ],
    [
      'the style after the tests',
      [
        ['npx vitest run', 0],
        ['npx eslint .', 1],
      ],
      BOTH,
    ],
    [
      'a pass that came after it',
      [
        ['npx vitest run', 1],
        ['npx vitest run', 0],
      ],
      BOTH,
    ],
    [
      'a failure that a new run settled',
      [
        ['npx vitest run', 0],
        ['npx vitest run', 1],
        ['npx vitest run', 0],
      ],
      BOTH,
    ],
  ])('%s', (_what, runs, checked) => {
    expect(checkedAfter(...runs)).toEqual(checked);
  });

  it('is not called an edit after the last passing check', () => {
    const { b, state, add } = start();
    add(b.edit('e1', PAY, 2, 1));
    add(b.command('c1', 'npx vitest run', 'output', { exitCode: 0 }));
    add(b.command('c2', 'npx vitest run', 'output', { exitCode: 1 }));
    add(b.turnEnded('Done.'));
    expect(state.review.map((item) => item.rule)).toEqual(['verification-failed']);
    const view = projectSession(state, Date.parse(state.lastEventAt ?? ''));
    expect(view.verified.unverifiedFiles).toEqual([PAY]);
    expect(view.verified.uncoveredBecause).toBe(
      'A check passed and a later one failed: Tests failed (vitest).',
    );
  });
});

describe('a check that nobody saw end, after one that passed', () => {
  const PAY = '/repo/app/src/pay.ts';
  type Step = [command: string, exitCode: number, output?: string] | 'edit';
  /** What the report and the list say after an edit and these steps. */
  function after(...steps: Step[]) {
    const { b, state, add } = start();
    add(b.edit('e0', PAY, 2, 1));
    steps.forEach((step, i) => {
      if (step === 'edit') add(b.edit(`e${i + 1}`, PAY, 2, 1));
      else add(b.command(`c${i}`, step[0], step[2] ?? '', { exitCode: step[1] }));
    });
    add(b.turnEnded('Done.'));
    expect(judgeSession(state)).toEqual(judgeSession(structuredClone(state)));
    const { headline, because } = projectSession(
      state,
      Date.parse(state.lastEventAt ?? ''),
    ).verdict;
    return { trust: summarizeSession(state).trust?.state, headline, because };
  }
  const TYPES: Step = ['npx tsc --noEmit', 0];
  const VITEST = '      Tests  12 passed (12)\n';
  const TESTS: Step = ['npx vitest run', 0, VITEST];
  const FAILED_WITH_IT: Step = ['npx tsc --noEmit && node pack.mjs', 1];

  it.each<Exclude<Step, 'edit'>>([
    ['npx tsc --noEmit | wc -l', 0, '0\n'],
    ['test -z "$(npx tsc --noEmit)"', 0],
    ['[ -z "$(npx tsc --noEmit 2>&1)" ] && echo clean || echo dirty', 0, 'clean\n'],
    ['npx tsc --noEmit | grep -q "error TS" && echo broken || echo fine', 0, 'fine\n'],
    ['npx tsc --noEmit > /tmp/types.txt; grep -c "error TS" /tmp/types.txt', 1, '0\n'],
    ['n=$(npx tsc --noEmit | wc -l); echo "$n lines"', 0, '0 lines\n'],
    ['npx tsc --noEmit >/dev/null 2>&1; git status --short', 0],
  ])('leaves no earlier pass in place when its output was only asked or counted: %s', (...step) => {
    const { trust, headline, because } = after(TYPES, step);
    expect([trust, headline]).toEqual(['unchecked', '1 file changed, unverified']);
    expect(because).toMatch(/^A check passed, and a later run of it may have failed\. /);
    // It says nothing of another check, and a newer pass answers it.
    expect(after(TESTS, step).trust).toBe('verified');
    expect(after(TYPES, step, TYPES).trust).toBe('verified');
  });

  it('leaves an earlier pass where its errors would have come through', () => {
    expect(after(TYPES, ['npx tsc --noEmit | tail -20', 0])).toMatchObject({ trust: 'verified' });
    expect(after(TYPES, ['npx tsc --noEmit; git status --short', 0]).trust).toBe('verified');
  });

  it.each<[what: string, steps: Step[]]>([
    ['after the tests', [TESTS, FAILED_WITH_IT]],
    ['before the tests', [FAILED_WITH_IT, TESTS]],
  ])('is no verified session when its command failed %s', (_, steps) => {
    expect(after(...steps)).toEqual({
      trust: 'unchecked',
      headline: 'Typecheck result not known (tsc)',
      because: 'The command failed, and its output does not say which of its steps did.',
    });
    expect(after(...steps, TYPES).trust).toBe('verified');
  });

  it('does not count when the files changed after it', () => {
    expect(after(FAILED_WITH_IT, 'edit', TESTS).trust).toBe('verified');
  });

  it('leaves no earlier pass in place when a loop prints a failure of pnpm or npm', () => {
    const pnpmLoop: Step = [
      'for t in typecheck lint test; do pnpm $t 2>&1 | tail -4; done',
      0,
      ' ELIFECYCLE  Command failed with exit code 1.\n',
    ];
    expect(after(TYPES, pnpmLoop).trust).toBe('unchecked');
    expect(after(TESTS, pnpmLoop).trust).toBe('unchecked');
    const npmLoop: Step = [
      'for s in lint test; do npm run $s; done',
      0,
      'npm ERR! code ELIFECYCLE\n',
    ];
    expect(after(['npx eslint .', 0], npmLoop).trust).toBe('failed');
  });

  it('leaves no earlier Go pass in place when its output is only counted', () => {
    expect(
      after(['go test ./...', 0], ['go test ./... > f; grep -c "^ok" f', 0, '3\n']).trust,
    ).toBe('unchecked');
  });

  it('matches output-hidden cancellation symmetrically and spares unrelated code passes', () => {
    expect(after(['npm run typecheck', 0], ['npx tsc --noEmit | wc -l', 0, '5\n']).trust).toBe(
      'unchecked',
    );
    expect(after(['npm run build', 0], ['npx tsc --noEmit | wc -l', 0, '5\n']).trust).toBe(
      'verified',
    );
  });

  it('reopens an answered output-hidden doubt when the answering pass is replaced by a failure', () => {
    const { b, state, add } = start();
    add(b.edit('e0', '/repo/app/src/a.ts', 1, 1));
    add(b.command('t0', 'npx tsc --noEmit', '', { exitCode: 0 }));
    add(b.command('t1', 'npx tsc --noEmit | wc -l', '5\n', { exitCode: 0 }));
    expect(judgeSession(state).doubted.size).toBe(1);
    const [s2, hookPass] = b.command('t2', 'npx tsc --noEmit', '', { exitCode: 0 });
    if (
      !s2 ||
      !hookPass ||
      hookPass.kind !== 'tool.completed' ||
      hookPass.result.kind !== 'command'
    )
      throw new Error('expected command');
    hookPass.source = { ...hookPass.source, channel: 'hook' };
    hookPass.tsSource = 'ingest';
    add([s2, hookPass]);
    expect(judgeSession(state).doubted.size).toBe(0);
    add({
      ...hookPass,
      id: 't2-upgrade',
      seq: 99,
      source: { ...hookPass.source, channel: 'transcript' },
      tsSource: 'provider',
      result: {
        ...hookPass.result,
        exit: { observation: 'explicit', code: 2 },
        outputExcerpt: 'src/a.ts(1,1): error TS2322: bad\n',
      },
    });
    expect(judgeSession(state)).toEqual(judgeSession(structuredClone(state)));
  });
});

it('never differs from a judgment made afresh', () => {
  const { b, state, add } = start();
  const steps: Array<() => StoredEvent | StoredEvent[]> = [
    () => b.edit('a', '/repo/app/src/a.ts', 2, 1),
    () => b.command('t1', 'npx vitest run', 'output', { exitCode: 1 }),
    () => b.edit('a2', '/repo/app/src/a.ts', 2, 1),
    () => b.command('t2', 'cd packages/x && npx tsc --noEmit', 'output', { exitCode: 0 }),
    () => b.command('t3', 'npx vitest run', 'output', { exitCode: 0 }),
    () => b.command('w', 'echo x > src/named.ts; echo y > src/a.ts', '', { exitCode: 0 }),
    () => b.turnEnded('All tests pass.'),
    () => b.command('t4', 'git status', 'output', { exitCode: 0 }),
    () => b.edit('b', '/repo/app/src/b.ts', 2, 1),
    () => b.command('t5', 'npx eslint .', 'output', { exitCode: 0 }),
    () => b.toolFailed('t5', 'Bash', 'it failed after all'),
    () => b.command('t6', 'npx vitest run src/b.test.ts', 'output', { exitCode: 0 }),
  ];
  for (const step of steps) {
    add(step());
    expect(judgeSession(state)).toEqual(judgeSession(structuredClone(state)));
  }
});
