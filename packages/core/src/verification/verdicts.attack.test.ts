import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { querySession } from '../query/querySession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

/** Sessions in which something failed, or nobody can know, and which must not read as passed. */
type Step = string | { run: string; prints?: string; exit?: number; cut?: boolean };

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)\n';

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
  return { view: projectSession(state, now), trust: summarizeSession(state, now).trust.state };
}

describe('a failure that is lost inside one command', () => {
  it.each([
    'npx eslint . && npx vitest run && npx vite build',
    'pnpm lint && pnpm typecheck && pnpm test && pnpm build',
  ])('keeps the failed build of: %s', (run) => {
    const { view, trust } = session([
      'src/pay.ts',
      { run, exit: 1, prints: `${PASS}error during build:\nCould not resolve "./gone"\n` },
    ]);
    expect(trust).toBe('failed');
    expect(view.verified.runs.some((row) => row.outcome !== 'pass')).toBe(true);
  });
});

describe('a failure that another check closes', () => {
  it.each([
    ['test:e2e', 'npm run test:e2e', 'npm run test:unit'],
    ['the whole suite', 'npm test', 'npm run test:unit'],
    ['cargo test', 'cargo test', 'npm test'],
    ['go vet', 'go vet ./...', 'go build ./...'],
  ])('keeps the failure of %s open', (_name, failing, passing) => {
    const { trust } = session(['src/pay.ts', { run: failing, exit: 1 }, { run: passing }]);
    expect(trust).toBe('failed');
  });

  it.each([
    ['pnpm --filter api test', 'pnpm --filter web test'],
    ['npm test -w api', 'npm test -w web'],
    ['yarn workspace api test', 'yarn workspace web test'],
  ])('keeps the failure of one package open: %s, then %s', (failing, passing) => {
    const { trust } = session([
      'api/pay.ts',
      { run: failing, exit: 1, prints: FAIL },
      { run: passing, prints: PASS },
      { run: 'npx tsc --noEmit' },
    ]);
    expect(trust).toBe('failed');
  });
});

describe('a check that did not run, or whose success means a failure', () => {
  it.each(['npm run lint || npm test', '[ -f .tested ] || npm test', '! npm test'])(
    'does not count: %s',
    (run) => expect(session(['src/pay.ts', { run }]).trust).toBe('unchecked'),
  );

  it.each(['npx vitest run --project ui', 'npx vitest run --project=ui'])(
    'is only a part: %s',
    (run) => expect(session(['src/pay.ts', { run, prints: PASS }]).trust).toBe('unchecked'),
  );
});

describe('a piped run whose output shows a failure beside its counts', () => {
  it.each([
    ['vitest file', ' Test Files  1 failed | 3 passed (4)\n      Tests  10 passed (10)\n'],
    [
      'jest suite',
      'Test Suites: 1 failed, 3 passed, 4 total\nTests:       10 passed, 10 total\nSnapshots:   0 total\n',
    ],
    [
      'vitest error',
      ' Test Files  4 passed (4)\n      Tests  10 passed (10)\n     Errors  1 error\n',
    ],
    ['pnpm', `${PASS} ELIFECYCLE  Test failed. See above for more details.\n`],
    ['npm', `${PASS}npm error Lifecycle script \`test\` failed with error:\nnpm error code 1\n`],
    [
      'playwright error',
      '  1 error was not a part of any test, see above for details\n  10 passed (3s)\n',
    ],
  ])('is no pass: %s', (_name, prints) => {
    const { trust } = session(['src/pay.ts', { run: 'npm test 2>&1 | tail -20', prints }]);
    expect(trust).not.toBe('verified');
  });

  it('is no pass when the middle of the output is missing', () => {
    const { trust } = session([
      'src/pay.ts',
      { run: 'pnpm -r --no-bail test 2>&1 | cat', prints: `${PASS}\n…\n${PASS}`, cut: true },
    ]);
    expect(trust).not.toBe('verified');
  });
});

describe('the sentence about a result that was not seen', () => {
  it.each([
    ['mvn test | tail', '[ERROR] Tests run: 5, Failures: 2\n[INFO] BUILD FAILURE'],
    ['mypy . || true', 'Found 2 errors in 1 file (checked 9 source files)'],
    ['./gradlew test | tail', '3 tests completed, 1 failed\nBUILD FAILED in 4s'],
  ])('does not say that no errors were printed: %s', (run, prints) => {
    const { view } = session(['src/pay.ts', { run, prints }]);
    expect(view.verified.runs[0]?.note).not.toContain('printed no errors');
  });
});

describe('a question about two kinds of check', () => {
  it('does not answer yes when one of them never ran', () => {
    const { view } = session(['src/pay.ts', { run: 'npm test', prints: PASS }]);
    expect(querySession('Did tests and lint pass?', view, {}).tone).not.toBe('good');
  });
});
