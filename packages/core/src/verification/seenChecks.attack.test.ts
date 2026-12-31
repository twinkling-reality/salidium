import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

/** Checks that are seen since J83, and counts that are a floor since J79. `records` is what Claude Code lists. */
type Step =
  | string
  | {
      run: string;
      prints?: string;
      exit?: number;
      records?: string[];
      background?: true;
      cut?: true;
    };

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const PAY = 'src/pay.ts';
const TESTS: Step = { run: 'npx vitest run', prints: PASS };

const whole = (name: string) => (name.startsWith('/') ? name : `${ROOT}/${name}`);

function result(b: EventBuilder, id: string, step: Exclude<Step, string>): StoredEvent {
  const { prints = '', records, cut = false } = step;
  return b.toolCompleted(id, 'Bash', {
    kind: 'command',
    exit: { observation: 'inferred-success' },
    outputExcerpt: prints,
    outputChars: prints.length,
    truncated: cut,
    ...(records
      ? {
          changed: {
            files: records.map((name) => ({
              path: whole(name),
              change: 'update' as const,
              linesAdded: 1,
              linesRemoved: 1,
              applied: true,
            })),
            complete: true as const,
          },
        }
      : {}),
  });
}

function fold(events: readonly StoredEvent[]) {
  const state = createInitialState({
    sessionId: 'claude-code:attack',
    provider: 'claude-code',
    providerSessionId: 'attack',
    cwd: ROOT,
  });
  events.forEach((event, seq) => {
    applyEvent(state, { ...event, seq });
  });
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  const view = projectSession(state, now);
  return {
    view,
    trust: summarizeSession(state, now).trust?.state,
    counts: summarizeSession(state, now).counts,
    files: view.changes.files.map((file) => file.path.replace(`${ROOT}/`, '')).sort(),
  };
}

function session(...steps: Step[]) {
  const b = new EventBuilder('claude-code:attack');
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if (typeof step === 'string') {
      events.push(...b.edit(id, whole(step), 3, 1));
      return;
    }
    events.push(
      b.toolCalled(id, 'Bash', {
        kind: 'command',
        command: step.run,
        ...(step.background ? { background: true } : {}),
      }),
    );
    events.push(
      step.exit ? b.toolFailed(id, 'Bash', step.prints ?? '', step.exit) : result(b, id, step),
    );
  });
  events.push(b.turnEnded('Done.'));
  return fold(events);
}

const DONE = 'BUILD SUCCESSFUL in 1s\n';
const checked = (...steps: Step[]) => {
  const { view } = session(...steps);
  return view.changes.files.filter((file) => file.verifiedAfter).map(({ path }) => path);
};

describe('tests that failed, and whose exit code a later step hid', () => {
  it.each([
    'npm test || (exit 1); git status',
    'npm test > /tmp/o 2>&1 || { tail -5 /tmp/o; false; }; git diff --stat',
    'npm test || (echo $x; exit 1); echo done',
    'npm test || (echo bad >> /tmp/o; exit 1); echo done',
    'npm test || { [ -f x ] && exit 0; echo go on; }',
  ])('are not passed tests: %s', (run) => {
    expect(session(PAY, { run, prints: 'done\n' }).trust).toBe('unchecked');
    expect(session(PAY, { run: 'npm test', exit: 1 }, { run, prints: 'done\n' }).trust).toBe(
      'failed',
    );
  });
});

describe('tests whose failure a word tells that nothing else prints', () => {
  // Read with bash and zsh: `failed` is what each prints when `npm test` fails, and all end with 0.
  it.each([
    ['npm test || (echo bad; exit 1); echo done', 'bad\ndone\n', 'done\n'],
    ['npm test || { [ -f x ] && exit 1; echo go on; }', 'go on\n', ''],
    ['npm test || (echo bad; exit 1) || true', 'bad\n', ''],
  ])(
    'failed when it is there, and passed only when all of the output lacks it: %s',
    (run, failed, passed) => {
      expect(session(PAY, { run, prints: failed }).trust).toBe('failed');
      expect(session(PAY, TESTS, { run, prints: failed }).trust).toBe('failed');
      expect(session(PAY, { run, prints: passed }).trust).toBe('verified');
      expect(session(PAY, { run, prints: passed, cut: true }).trust).toBe('unchecked');
    },
  );
});

describe('gradle told to leave the tests out', () => {
  it.each(['./gradlew check -x test', './gradlew check --exclude-task test'])(
    'did not test: %s',
    (run) => {
      expect(session(PAY, { run, prints: DONE }).trust).toBe('unchecked');
      expect(session(PAY, { run: './gradlew test', exit: 1 }, { run, prints: DONE }).trust).toBe(
        'failed',
      );
    },
  );
});

describe('maven told to go on after failures', () => {
  it('did not pass when it prints failures', () => {
    const run = 'mvn clean verify -Dmaven.test.failure.ignore=true';
    const prints =
      '[ERROR] Tests run: 5, Failures: 2, Errors: 0, Skipped: 0\n[INFO] BUILD SUCCESS\n';
    expect(session(PAY, { run, prints }).trust).not.toBe('verified');
  });
});

describe('a check that does not exist', () => {
  it.each([
    ['npm run check', 'npm error Missing script: "check"\n', 1],
    ['pnpm check', ' ERR_PNPM_NO_SCRIPT  Missing script: check\n', 1],
    ['yarn check', 'error Command "check" not found.\n', 1],
    ['bun run check', 'error: Script not found "check"\n', 1],
    ['mvn clean test', 'zsh: command not found: mvn\n', 127],
    ['./gradlew clean test', 'zsh: no such file or directory: ./gradlew\n', 127],
  ])('did not fail, and leaves the session as it was: %s', (run, prints, exit) => {
    expect(session(PAY, TESTS, { run, prints, exit }).trust).toBe('verified');
  });
});

describe('the mark of a file after a part of the tests failed', () => {
  it.each(['npx vitest run src/pay', 'cd web && npx jest ../src', "npx jest 'src/**/*.test.ts'"])(
    'is gone when that part may hold its tests: %s',
    (run) => expect(checked(PAY, TESTS, { run, exit: 1 })).toEqual([]),
  );
  it.each(['npx vitest run src/cart.test.ts', 'npx tsc --noEmit', 'npx eslint .'])(
    'stays when that part does not: %s',
    (run) => expect(checked(PAY, TESTS, { run, exit: 1 })).toHaveLength(1),
  );
});

describe('a build that is the check itself', () => {
  it.each(['npm run build', 'make', 'npx vite build && npm run build'])(
    'does not run after itself: %s',
    (run) =>
      expect(session(PAY, { run }).view.verdict.because).not.toContain('ran after this check'),
  );
});

describe('a number of files', () => {
  const list: Step = { run: 'python3 gen.py', records: ['src/cart.ts'] };
  it.each<[string, Step]>([
    ['told to go on behind', { run: 'npm run codegen', background: true }],
    ['behind a single &', { run: 'python3 other.py &' }],
    ['in another repository', { run: 'cd ../other && python3 gen.py' }],
  ])('is a floor after a command whose list cannot be there yet: %s', (_what, step) => {
    expect(session(PAY, list, step).view.verdict.headline).toContain('At least');
  });
  it.each(['uv run gen.py', 'python3 -m scripts.gen', 'yarn workspace a run codegen'])(
    'is a floor after a script of the project: %s',
    (run) => expect(session(PAY, { run }).view.verdict.headline).toContain('At least'),
  );
  it('is a floor in the list of sessions too', () => {
    const { view, counts } = session(PAY, { run: 'python3 gen.py' });
    expect(view.changes.atLeast).toBe(true);
    expect(counts).toHaveProperty('filesAtLeast', true);
  });
});
