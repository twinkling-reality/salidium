import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  2 failed | 10 passed (12)\n';

type Step = { edit: string } | { run: string; prints?: string; exit?: number; refused?: true };

function view(...steps: Step[]) {
  const b = new EventBuilder('claude-code:writes');
  const state = createInitialState({
    sessionId: 'claude-code:writes',
    provider: 'claude-code',
    providerSessionId: 'writes',
    cwd: ROOT,
  });
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')];
  steps.forEach((step, index) => {
    const id = `c${index}`;
    if ('edit' in step) {
      events.push(...b.edit(id, `${ROOT}/${step.edit}`, 3, 1));
      return;
    }
    events.push(b.toolCalled(id, 'Bash', { kind: 'command', command: step.run }));
    const prints = step.prints ?? '';
    if (step.refused) {
      const failed = b.toolFailed(id, 'Bash', 'Refused');
      events.push({ ...failed, cause: 'rejected' } as StoredEvent);
    } else if (step.exit) events.push(b.toolFailed(id, 'Bash', prints, step.exit));
    else
      events.push(
        b.toolCompleted(id, 'Bash', {
          kind: 'command',
          exit: { observation: 'inferred-success' },
          outputExcerpt: prints,
          outputChars: prints.length,
          truncated: false,
        }),
      );
  });
  events.push(b.turnEnded('Done.'));
  for (const event of events) applyEvent(state, event);
  return projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000);
}
const paths = (of: ReturnType<typeof view>) =>
  of.changes.files.map((file) => file.path.replace(`${ROOT}/`, '')).sort();

describe('files changed by a command', () => {
  it('are changed files, read from its words and with no line counts', () => {
    const seen = view({ run: "sed -i '' 's/a/b/' src/pay.ts" });
    expect(seen.changes.files).toMatchObject([
      { path: `${ROOT}/src/pay.ts`, inferred: true, linesUnknown: true, verifiedAfter: false },
    ]);
    expect(seen.changes.glance).toBe('1 file changed · 1 command');
    expect(seen.verdict.headline).toBe('1 file changed, unverified');
  });

  it('are the same file an edit tool changed, whose lines are then the least there are', () => {
    const seen = view({ edit: 'src/pay.ts' }, { run: "sed -i '' 's/a/b/' src/pay.ts" });
    expect(seen.changes.files).toHaveLength(1);
    expect(seen.changes.files[0]).toMatchObject({ changeCount: 2, linesUnknown: true });
    expect(seen.changes.files[0]?.inferred).toBeUndefined();
    expect(seen.changes.glance).toContain('(at least +3 −1)');
  });

  it('go along under a new name', () => {
    expect(paths(view({ edit: 'a.ts' }, { run: 'mv a.ts b.ts' }))).toEqual(['b.ts']);
    expect(paths(view({ run: 'jq . b.json > c.json; mv c.json b.json' }))).toEqual(['b.json']);
  });

  it.each<[string, Step[], string[]]>([
    ['refused', [{ run: 'echo a > a.ts', refused: true }], []],
    ['failed', [{ run: 'echo a > a.ts; cp b.ts c.ts', exit: 1 }], ['a.ts', 'c.ts']],
    [
      'waiting for a check that failed',
      [{ run: 'echo a > a.ts; npx vitest run && cp b.ts c.ts', prints: FAIL, exit: 1 }],
      ['a.ts'],
    ],
  ])('of a command that was %s', (_, steps, expected) => {
    expect(paths(view(...steps))).toEqual(expected);
  });
});

describe('a check and a change in one command', () => {
  const covered = (run: string, prints = PASS) =>
    view({ edit: 'src/a.ts' }, { run, prints }).changes.files.map(({ path, verifiedAfter }) => [
      path.replace(`${ROOT}/src/`, ''),
      verifiedAfter,
    ]);

  it.each<[string, Array<[string, boolean]>]>([
    [
      'echo a > src/b.ts && npx vitest run',
      [
        ['b.ts', true],
        ['a.ts', true],
      ],
    ],
    [
      'npx vitest run; echo a > src/b.ts',
      [
        ['b.ts', false],
        ['a.ts', true],
      ],
    ],
    ['echo a > src/a.ts; npx vitest run; echo b > src/a.ts', [['a.ts', false]]],
  ])('%s', (run, expected) => {
    expect(covered(run)).toEqual(expected);
  });
});

describe('a command that writes files it does not name', () => {
  it('is told with the list, and at a pass that came before it', () => {
    const seen = view(
      { edit: 'src/a.ts' },
      { run: 'npx vitest run', prints: PASS },
      { run: 'npx prettier --write .' },
    );
    expect(seen.changes.unread?.text).toBe(
      'A command may have changed more files: prettier --write.',
    );
    expect(seen.verdict).toMatchObject({
      headline: '12/12 tests passed (vitest)',
      because: 'prettier --write ran after this check and may have changed files.',
    });
  });

  it('is also one that names them with a glob', () => {
    const seen = view(
      { edit: 'src/a.ts' },
      { run: 'npx vitest run', prints: PASS },
      { run: "sed -i '' s/a/b/ src/pages/*.js" },
    );
    expect(paths(seen)).toEqual(['src/a.ts']);
    expect(seen.verdict.because).toBe(
      'A command on src/pages/*.js ran after this check and may have changed files.',
    );
  });

  it('is not told at a pass that came after it', () => {
    const seen = view(
      { edit: 'src/a.ts' },
      { run: 'npx prettier --write . && npx vitest run', prints: PASS },
    );
    expect(seen.verdict.because).toBe('Ran after the last of 1 file changed.');
  });

  it('is why a session without a named file does not say that nothing changed', () => {
    const seen = view({ run: 'npm install left-pad' });
    expect(seen.verdict.headline).toBe('No edits recorded');
    expect(seen.changes.unrecorded).toBe(
      'No edits recorded by edit tools. Commands ran that change files without naming them: npm install.',
    );
  });
});
