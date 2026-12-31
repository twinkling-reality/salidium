import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { openFailures } from './judgeRuns.ts';

/** Closer looks at when one check answers another, and at failures read from the output. */
type Step = string | { run: string; prints?: string; exit?: number; cut?: boolean };

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';

function session(steps: readonly Step[]) {
  const b = new EventBuilder('claude-code:attack');
  const state = createInitialState({
    sessionId: 'claude-code:attack',
    provider: 'claude-code',
    providerSessionId: 'attack',
    cwd: ROOT,
  });
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if (typeof step === 'string') {
      events.push(...b.edit(id, `${ROOT}/${step}`, 3, 1));
      return;
    }
    events.push(b.toolCalled(id, 'Bash', { kind: 'command', command: step.run }));
    const prints = step.prints ?? '';
    events.push(
      step.exit
        ? b.toolFailed(id, 'Bash', prints, step.exit)
        : b.toolCompleted(id, 'Bash', {
            kind: 'command',
            exit: { observation: 'inferred-success' },
            outputExcerpt: prints,
            outputChars: prints.length,
            truncated: step.cut === true,
          }),
    );
  });
  events.push(b.turnEnded('Done.'));
  for (const event of events) applyEvent(state, event);
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  return { view: projectSession(state, now), trust: summarizeSession(state, now).trust?.state };
}

/** What npm prints under a script that failed. */
const NPM_FAILED = (script: string) =>
  `npm error Lifecycle script \`${script}\` failed with error:\nnpm error code 1\n`;

describe('a failed check answered by one that runs less, or other tests', () => {
  it.each([
    ['make test', 'npm test'],
    ['npm test', 'make test'],
    ['go test -race ./...', 'go test ./...'],
    ['go test -tags=integration ./...', 'go test ./...'],
    ['cargo test --all-features', 'cargo test'],
    ['cargo test -- --ignored', 'cargo test'],
    ['npm test -- --coverage', 'npm test'],
    ['E2E=1 npm test', 'npm test'],
    ['npm test', 'SUITE=unit npm test'],
  ])('stays open: %s, then %s', (failed, passed) => {
    const { view, trust } = session([
      'src/pay.ts',
      { run: failed, exit: 1 },
      { run: passed, prints: '' },
    ]);
    expect(openFailures(view.verified.runs)).toHaveLength(1);
    expect(trust).toBe('failed');
  });

  it('stays open: eslint without warnings, then eslint that allows them', () => {
    const { trust } = session([
      'src/pay.ts',
      { run: 'npx eslint . --max-warnings 0', exit: 1 },
      { run: 'npx eslint .' },
      { run: 'npx vitest run', prints: PASS },
    ]);
    expect(trust).toBe('failed');
  });
});

describe('a pass beside the printed failure of something else', () => {
  it.each([
    [
      'a script that is no check',
      'npm run clean || true; npm test',
      `${NPM_FAILED('clean')}${PASS}`,
    ],
    ['a test about npm', 'npx vitest run', `${NPM_FAILED('test')}${PASS}`],
    [
      'a test about coverage',
      'npx vitest run',
      `ERROR: Coverage for lines (61%) does not meet global threshold (80%)\n${PASS}`,
    ],
  ])('stays a pass: %s', (_, run, prints) => {
    const { view, trust } = session(['src/pay.ts', { run, prints }]);
    expect(view.verified.runs.find((one) => one.method === 'test')?.outcome).toBe('pass');
    expect(trust).toBe('verified');
  });
});

describe('a check after "||" that may not have run', () => {
  it.each(['npm run lint ||\n  npm test', 'npm run lint || ((npm run fix) && npm test)'])(
    'does not count: %s',
    (run) => {
      expect(session(['src/pay.ts', { run }]).trust).not.toBe('verified');
    },
  );
});

describe('a piped run whose output shows a failure beside its counts', () => {
  it.each([
    [
      'node',
      'node --test | tail -9',
      '# tests 10\n# suites 0\n# pass 9\n# fail 0\n# cancelled 1\n# skipped 0\n# todo 0\n# duration_ms 12\n',
    ],
    [
      'rspec',
      'bundle exec rspec | tail -3',
      '10 examples, 0 failures, 1 error occurred outside of examples\n',
    ],
    [
      'cargo',
      'cargo test 2>&1 | tail -4',
      'test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\nerror: test failed, to rerun pass `--test api`\n',
    ],
    [
      'pytest-cov',
      'pytest --cov 2>&1 | tail -3',
      'FAIL Required test coverage of 80% not reached. Total coverage: 61.00%\n========= 10 passed in 1.20s =========\n',
    ],
  ])('is no pass: %s', (_, run, prints) => {
    expect(session(['src/pay.ts', { run, prints }]).trust).not.toBe('verified');
  });
});
