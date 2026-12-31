import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { openFailures } from './judgeRuns.ts';

/** Files that commands change, against the checks around them. `records` is what Claude Code lists. */
type Step = string | { run: string; prints?: string; exit?: number; records?: string[] };

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const PAY = 'src/pay.ts';
const TESTS: Step = { run: 'npx vitest run', prints: PASS };

const whole = (name: string) => (name.startsWith('/') ? name : `${ROOT}/${name}`);

function result(b: EventBuilder, id: string, prints: string, records?: string[]): StoredEvent {
  return b.toolCompleted(id, 'Bash', {
    kind: 'command',
    exit: { observation: 'inferred-success' },
    outputExcerpt: prints,
    outputChars: prints.length,
    truncated: false,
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
    events.push(b.toolCalled(id, 'Bash', { kind: 'command', command: step.run }));
    const prints = step.prints ?? '';
    events.push(
      step.exit ? b.toolFailed(id, 'Bash', prints, step.exit) : result(b, id, prints, step.records),
    );
  });
  events.push(b.turnEnded('Done.'));
  return fold(events);
}

describe('a recorded change that came after the tests', () => {
  it.each([
    'git apply fix.patch',
    'git stash pop; python3 gen.py',
    'git merge main && python3 gen.py',
  ])('takes the check away, though Git is in the command: %s', (run) => {
    expect(session(PAY, TESTS, { run, records: [PAY] }).trust).toBe('unchecked');
  });

  it.each([
    'npx vitest run && npx eslint --fix .',
    'npx vitest run && npx biome check --write .',
    'npx vitest run && git add -A && git commit -m x && git push -u origin main',
  ])('is not the work of the tests that ran before it: %s', (run) => {
    expect(session(PAY, { run, prints: PASS, records: [PAY] }).trust).toBe('unchecked');
  });

  it.each([
    "npm ci && npm test && find . -name '*.ts' -exec sed -i '' s/a/b/ {} +",
    `npm ci && npm test && for f in src/*.ts; do sed -i '' s/a/b/ "$f"; done`,
    'npm ci && npm test && if [ -f x ]; then python3 fix.py; fi',
    'npm ci && npm test && (python3 fix.py)',
    'npm ci && npm test && echo "$(python3 fix.py)"',
  ])('is not the work of a step before the tests: %s', (run) => {
    expect(session(PAY, { run, prints: PASS, records: [PAY] }).trust).toBe('unchecked');
  });

  it('is after them too when the result is read before the call', () => {
    const b = new EventBuilder('claude-code:attack');
    const before = [
      b.sessionStarted(ROOT),
      b.turnStarted('Work on the shop'),
      ...b.edit('e', whole(PAY), 3, 1),
    ];
    const call = b.toolCalled('g', 'Bash', { kind: 'command', command: 'python3 gen.py' });
    const tests = [
      b.toolCalled('t', 'Bash', { kind: 'command', command: 'npx vitest run' }),
      result(b, 't', PASS),
    ];
    const changed = result(b, 'g', '', [PAY]);
    const end = b.turnEnded('Done.');
    expect(fold([...before, call, ...tests, changed, end]).trust).toBe('unchecked');
    expect(fold([...before, ...tests, changed, call, end]).trust).toBe('unchecked');
  });
});

describe('what only words say', () => {
  it.each([
    'mv src/new.ts src/pay.ts',
    'if [ -f gone ]; then mv src/new.ts src/pay.ts; fi',
    'mv -n src/new.ts src/pay.ts',
  ])('does not take an unchecked edit out of the list: %s', (run) => {
    expect(session(PAY, TESTS, 'src/new.ts').trust).toBe('unchecked');
    expect(session(PAY, TESTS, 'src/new.ts', { run }).trust).toBe('unchecked');
  });

  it('counts the same with a note outside of the project beside it', () => {
    const write = { run: `cat > ${PAY} <<'X'\nx\nX` };
    expect(session(write, TESTS, write).trust).toBe('unchecked');
    expect(session('/tmp/notes.md', write, TESTS, write).trust).toBe('unchecked');
  });

  it.each(['[[ a > b ]] && echo x', 'if (( 3 > 2 )); then echo x; fi'])(
    'names no file in a comparison: %s',
    (run) => expect(session(PAY, TESTS, { run }).files).toEqual([PAY]),
  );
});

describe('the output file of a check', () => {
  it.each(['npx vitest run > test.log 2>&1; cat test.log', 'npx vitest run | tee test.log'])(
    'does not make that check old: %s',
    (run) => {
      expect(session(PAY, { run, prints: PASS, records: ['test.log'] }).trust).toBe('verified');
    },
  );
});

describe('a failed check and a later pass that checks less', () => {
  it.each([
    ['go test ./...', 'go test .'],
    ['go test ./...', 'go test'],
    ['go vet ./...', 'go vet .'],
    ['npx jest', 'npx jest -o'],
    ['npx jest', 'npx jest -f'],
    ['npm test', 'npm test -- --project ui'],
    ['go test -tags api,db ./...', 'go test -tags api,web ./...'],
    ['cargo test --features api,db', 'cargo test --features api,web'],
    ['npx eslint . --ext .ts,.tsx', 'npx eslint . --ext .js'],
  ])('stays open: %s, then %s', (failed, passed) => {
    const { view } = session(PAY, { run: failed, exit: 1 }, { run: passed });
    expect(openFailures(view.verified.runs)).toHaveLength(1);
  });
});

describe('a run without a single test', () => {
  it.each([
    ['npx jest --passWithNoTests', 'No tests found, exiting with code 0\n'],
    ['npx playwright test', '\n  12 skipped\n'],
    ['mvn test', '[INFO] Tests are skipped.\n[INFO] BUILD SUCCESS\n'],
    ['./gradlew test', '> Task :test NO-SOURCE\n\nBUILD SUCCESSFUL in 1s\n'],
    ['dotnet test', 'No test is available in shop.dll.\n'],
  ])('is no pass: %s', (run, prints) => {
    expect(session(PAY, { run, prints }).trust).toBe('unchecked');
  });
});

describe('a failure that is not seen at all', () => {
  it.each([
    'NODE_OPTIONS="--experimental-vm-modules --no-warnings" npx jest',
    `PYTEST_ADDOPTS='-q -x' pytest`,
    'mvn clean test',
    './gradlew clean test',
    'npm run -s test',
    'npm test || { echo bad; exit 1; }',
  ])('is shown: %s', (run) => {
    expect(session(PAY, TESTS, { run, exit: 1 }).trust).toBe('failed');
  });
});

describe('a failed check and a later pass that checks as much or more', () => {
  it.each([
    ['npx vitest run --project ui', 'npx vitest run'],
    ['npx playwright test --project=chromium', 'npx playwright test'],
    ['npx eslint . --max-warnings 50', 'npx eslint . --max-warnings 0'],
    ['npx vitest run', 'NODE_OPTIONS=--max-old-space-size=4096 npx vitest run'],
    ['pytest', 'PYTHONPATH=. pytest'],
    ['pytest', 'pytest --no-header'],
    ['npx jest', 'npx jest --forceExit'],
    ['go test ./...', 'go test -coverprofile=c.out ./...'],
    ['cargo test', 'cargo test -- --test-threads=1'],
    ['npx vitest run src/pay.test.ts', 'npx vitest run src/pay.test.ts --reporter=verbose'],
  ])('is settled: %s, then %s', (failed, passed) => {
    const { view } = session(PAY, { run: failed, exit: 1 }, { run: passed });
    expect(openFailures(view.verified.runs)).toEqual([]);
  });
});
