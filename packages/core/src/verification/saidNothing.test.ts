import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { plannedChecks } from './classifyCommand.ts';

/** Checks that said nothing about the code, however their command ended. `records` is what Claude Code lists. */
type Step =
  | string
  | { run: string; prints?: string; exit?: number; records?: string[]; background?: true };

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
    summary: summarizeSession(state, now),
    trust: summarizeSession(state, now).trust?.state,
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
    const { run: command, background } = step;
    events.push(
      b.toolCalled(id, 'Bash', {
        kind: 'command',
        command,
        ...(background ? { background } : {}),
      }),
    );
    const prints = step.prints ?? '';
    events.push(
      step.exit ? b.toolFailed(id, 'Bash', prints, step.exit) : result(b, id, prints, step.records),
    );
  });
  events.push(b.turnEnded('Done.'));
  return fold(events);
}

describe('what stands behind a check that fails', () => {
  /** Read with bash and zsh: each of these commands ends with an error when `npm test` does. */
  it.each([
    'npm test || exit 1; echo done',
    'npm test || { tail log; exit 1; }; echo done',
    'npm test || {\n  cat log\n  exit 1\n}\necho done',
    'npm test || (echo bad && exit 1)',
    'npm test || { echo bad && exit 1; }; echo done',
    'npm test || (exit 1) || exit 1; echo done',
    '(npm test || exit 1) && echo done',
    'npm test && { git add -A; git commit -m x; }',
    'set -e; npm test || (exit 1); echo done',
    'set -euo pipefail\nnpm test | tee log\necho done',
  ])('does not hide it: %s', (run) => {
    expect(plannedChecks(run)[0]).toBeDefined();
    expect(plannedChecks(run)[0]?.hiddenBy).toBeUndefined();
  });

  /** And these can end without one. */
  it.each([
    'npm test || (echo bad; exit 1); echo done',
    'npm test || (exit 1); git status',
    'npm test || { tail log; false; }; git diff --stat',
    'npm test || { [ -f x ] && exit 1; echo go on; }',
    'npm test || {\n  if [ -f x ]; then\n    exit 1\n  fi\n  echo go on\n}',
    'npm test || { tail log || exit 1; echo go on; }',
    'npm test || { (exit 1); echo go on; }',
    'npm test || (echo bad; exit 1) || true',
    'npm test || (exit 1) | cat',
    '(npm test || exit 1); echo done',
    '(cd web && npm test || exit 1; echo x); echo done',
    'set -e; npm test && echo ok; echo done',
    'npm test; set -e; echo done',
    'set -e; set +e; npm test; echo done',
  ])('hides it: %s', (run) => {
    expect(plannedChecks(run)[0]?.hiddenBy).toBeDefined();
    expect(session(PAY, { run, prints: 'done\n' }).trust).toBe('unchecked');
    const failedBefore = session(PAY, { run: 'npm test', exit: 1 }, { run, prints: 'done\n' });
    expect(failedBefore.trust).toBe('failed');
  });
});

describe('gradle told to leave the tests out', () => {
  const prints = 'BUILD SUCCESSFUL in 1s\n';
  it.each([
    './gradlew check -x test',
    './gradlew -x test check',
    './gradlew check --exclude-task test',
    './gradlew check -x :app:test',
  ])('did not test: %s', (run) => {
    const failed: Step = { run: './gradlew test', exit: 1 };
    expect(session(PAY, { run, prints }).trust).toBe('unchecked');
    expect(session(PAY, failed, { run, prints }).trust).toBe('failed');
  });
  it('tested where it leaves out something else', () => {
    expect(plannedChecks('./gradlew test -x lint')).toMatchObject([{ method: 'test' }]);
    expect(plannedChecks('./gradlew build -x test')).toMatchObject([{ method: 'build' }]);
  });
});
