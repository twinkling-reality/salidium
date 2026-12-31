import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

/** New forms of the faults that the second stack repairs. `records` is what Claude Code lists. */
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

type Agent = 'claude-code' | 'codex';

function fold(events: readonly StoredEvent[], provider: Agent) {
  const state = createInitialState({
    sessionId: `${provider}:attack`,
    provider,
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

const session = (...steps: Step[]) => sessionOf('claude-code', steps);

function sessionOf(agent: Agent, steps: readonly Step[]) {
  const b = new EventBuilder(`${agent}:attack`);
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
    const prints = step.prints ?? '';
    events.push(
      step.exit ? b.toolFailed(id, 'Bash', prints, step.exit) : result(b, id, prints, step.records),
    );
  });
  events.push(b.turnEnded('Done.'));
  return fold(events, agent);
}

const FAILS: Step = { run: 'npm test', exit: 1 };

describe('set -e and tests in a block whose end decides', () => {
  // The shell stops the block at the failure, and what stands behind the block gives the exit code.
  it.each([
    'set -e; { npm test > /tmp/t.log 2>&1; echo OK; } | tail -1',
    'set -e; { npm test; npm run build; } 2>&1 | tail -20',
    'set -e; { npm test; echo ok; } || echo failed',
    'set -e; { cd web && npm test; echo ok; } || true',
  ])('hides their failure: %s', (run) => {
    expect(session(PAY, { run }).trust).toBe('unchecked');
    expect(session(PAY, FAILS, { run }).trust).toBe('failed');
  });
  // Codex starts a shell for the command alone, which stops there. In the zsh of Claude Code
  // `set -e` does nothing, so the same command ends well there after tests that failed.
  it.each(['set -e; { npm test; echo ok; }', 'set -e; npm test; npm run build | tail -3'])(
    'does not hide it in the shell of Codex, and does in that of Claude Code: %s',
    (run) => {
      expect(sessionOf('codex', [PAY, { run }]).trust).toBe('verified');
      expect(session(PAY, { run }).trust).toBe('unchecked');
    },
  );
});

describe('a build tool told in quotes, or to try only', () => {
  it.each([
    'mvn verify "-DskipTests"',
    "mvn install '-DskipTests=true'",
    "./gradlew check -x 'test'",
    'turbo run test --dry=json',
  ])('ran no tests: %s', (run) => {
    expect(session(PAY, { run }).view.verdict.headline).not.toMatch(/^Tests passed/);
  });
});

describe('a file that was there before the session', () => {
  const WRITE: Step = { run: "cat > src/pay.ts <<'EOF'\nx\nEOF" };
  const REMOVE: Step = { run: 'rm src/pay.ts' };
  it('is still a change when it was written whole and then removed', () => {
    // `cat >` also replaces a file. Nobody knows here that it was new.
    const { view, files } = session(WRITE, REMOVE);
    expect(files).toEqual(['src/pay.ts']);
    expect(view.verdict.headline).not.toBe('No edits recorded');
  });
});

describe('code in a folder named like a report', () => {
  it.each(['src/coverage/styles.css', 'src/coverage/plans.json'])(
    'is not scratch when an edit tool changed it: %s',
    (path) => {
      const made = session(PAY, TESTS, path);
      expect(made.files).toEqual([path, PAY].sort());
      expect(made.trust).toBe('unchecked');
    },
  );
});
