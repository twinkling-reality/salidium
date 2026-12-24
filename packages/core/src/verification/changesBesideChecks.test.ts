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
    sessionId: 'claude-code:shop',
    provider: 'claude-code',
    providerSessionId: 'shop',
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
  const b = new EventBuilder('claude-code:shop');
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

describe('a change that a record gives, beside the checks of its command', () => {
  const after = (run: string, records = [PAY]) =>
    session(PAY, TESTS, { run, prints: PASS, records }).trust;

  it.each([
    'git apply fix.patch',
    'git stash pop; python3 gen.py',
    'git merge main && python3 gen.py',
  ])('is the work of the agent, though Git is in the command: %s', (run) => {
    expect(after(run)).toBe('unchecked');
  });

  it.each(['git pull', 'git merge main && npm ci', 'git switch main && git pull && pnpm install'])(
    'is the work of Git where nothing else writes: %s',
    (run) => expect(after(run)).toBe('verified'),
  );

  it('is counted, and not named, where Git or the agent may have made it', () => {
    const { view, files } = session(PAY, TESTS, {
      run: 'git merge main && python3 gen.py',
      records: ['src/a.ts', 'src/b.ts'],
    });
    expect(files).toEqual([PAY]);
    expect(view.verdict.because).toContain('changed 2 more files');
  });

  it.each([
    'npx vitest run && npx eslint --fix .',
    'npx vitest run && npx biome check --write .',
    'npx vitest run && git add -A && git commit -m x && git push -u origin main',
    "npm ci && npm test && find . -name '*.ts' -exec sed -i '' s/a/b/ {} +",
    `npm ci && npm test && for f in src/*.ts; do sed -i '' s/a/b/ "$f"; done`,
    'npm ci && npm test && for f in $(ls src); do echo x > "src/$f"; done',
    'npm ci && npm test && cd "$(cat place)" && echo x > src/pay.ts',
    'npm ci && npm test && echo x > /link/shop/src/pay.ts',
    "npm ci && npm test && sh -c 'python3 fix.py; git status'",
    'npm ci && npm test; npm run lint:fix',
    'npm ci && npm test; make gen',
    'npm ci && npm test && if [ -f x ]; then python3 fix.py; fi',
    'npm ci && npm test && (python3 fix.py)',
    'npm ci && npm test && echo "$(python3 fix.py)"',
  ])('came after the tests: %s', (run) => {
    expect(session(PAY, { run, prints: PASS, records: [PAY] }).trust).toBe('unchecked');
  });

  it.each([
    'npx eslint --fix . && npx vitest run',
    'python3 gen.py && npm test 2>&1 | tail -20',
    'npx vitest run -u',
    'python3 gen.py && npm test && (git status) && for f in src/*.ts; do wc -l "$f"; done',
    `python3 gen.py && npm test && echo "$(git log -1)" && echo done > /dev/null`,
    'python3 gen.py && npm test && git commit -m "$(cat <<\'EOF\'\nRepair the sum\nEOF\n)"',
    'make build && make test 2>&1 | tail -15; git status --short',
    'npm run fmt; npm run build | tail -5; npm test | tail; npm run fmt:check | tail -3',
    'make build && make test; T=$(mktemp -d); cp .git/index $T/i; GIT_INDEX_FILE=$T/i sh -c "git add -A; git diff"',
    'python3 gen.py && npm test; echo done > notes.txt; rm -f old.ts; make help',
  ])('came before the tests: %s', (run) => {
    expect(session(PAY, { run, prints: PASS, records: [PAY] }).trust).toBe('verified');
  });
});

it('names the build for what the build itself wrote after the tests', () => {
  const { view } = session(PAY, { run: 'npm test; npm run build', prints: PASS, records: [PAY] });
  expect(view.verdict.because).toBe('Built after the last edit, no full test run covers it.');
});

it('says so when files changed in the command of the check', () => {
  const run = 'python3 gen.py; npx vitest run; python3 gen.py';
  const { view } = session({ run, prints: PASS, records: [PAY, 'src/tax.ts'] });
  expect(view.verdict).toMatchObject({
    headline: '2 files changed, unverified',
    because:
      '2 files changed in the same command as the last passing check, maybe after it began (12/12 tests passed (vitest)).',
  });
});

describe('a move that only words tell of', () => {
  it.each([
    'mv src/new.ts src/pay.ts',
    'if [ -f gone ]; then mv src/new.ts src/pay.ts; fi',
    'test -f gone || mv src/new.ts src/pay.ts',
    'mv -n src/new.ts src/pay.ts',
  ])('leaves an unchecked edit unchecked: %s', (run) => {
    expect(session(PAY, TESTS, 'src/new.ts', { run }).trust).toBe('unchecked');
  });

  it('keeps the edited file where it may not have happened', () => {
    const run = 'if [ -f gone ]; then mv src/pay.ts src/bill.ts; fi';
    expect(session(PAY, TESTS, { run }).files).toContain(PAY);
    expect(session(PAY, TESTS, { run: 'mv src/pay.ts src/bill.ts' }).files).toEqual([
      'src/bill.ts',
    ]);
    const failed = session(PAY, TESTS, { run: 'mv src/pay.ts src/bill.ts', exit: 1 });
    expect(failed.files).toContain(PAY);
  });
});

describe('a check that fails', () => {
  it.each([
    'NODE_OPTIONS="--experimental-vm-modules --no-warnings" npx jest',
    `PYTEST_ADDOPTS='-q -x' pytest`,
    'mvn clean test',
    'mvn -q clean verify',
    './mvnw clean install',
    './gradlew clean test',
    './gradlew :app:testDebugUnitTest',
    './gradlew build',
    'npm t',
    'npm run -s test',
    'npm run check',
    'pnpm check',
    'yarn verify',
    'npm run ci',
    'npx turbo test',
    'npx turbo run build test --filter=ui',
    'deno test',
    'deno check main.ts',
    'npm test || exit 1',
    'npm test || { echo bad; exit 1; }',
    'npm test || (cat test.log && exit 1)',
  ])('is seen: %s', (run) => {
    expect(session(PAY, TESTS, { run, exit: 1 }).trust).toBe('failed');
  });

  it.each([
    ['mvn clean test', 'mvn test'],
    ['mvn test', './mvnw -q clean verify'],
    ['./gradlew test', './gradlew clean check'],
    ['npm t', 'npm test'],
    ['npm run -s test', 'npm test'],
  ])('is answered when the same check passes: %s, then %s', (failed, passed) => {
    const { view } = session(PAY, { run: failed, exit: 1 }, { run: passed });
    expect(openFailures(view.verified.runs)).toEqual([]);
  });

  it('stays open after a command that leaves the tests out', () => {
    for (const passed of ['mvn package -DskipTests', './gradlew build -x test', 'npm run check']) {
      const failed = passed.startsWith('mvn') ? 'mvn test' : './gradlew test';
      const { view } = session(PAY, { run: failed, exit: 1 }, { run: passed });
      expect(openFailures(view.verified.runs).map(({ command }) => command)).toEqual([failed]);
    }
  });

  it('says nothing about the code when only the project knows what was checked', () => {
    expect(session(PAY, { run: 'npm run check' }).trust).toBe('unchecked');
    expect(session(PAY, { run: 'npm run check', prints: PASS }).trust).toBe('verified');
  });
});
