import { expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

const ROOT = '/work/shop';

/** The agent edits src/pay.ts, all tests pass, and then the command runs. */
function rowAfter(command: string) {
  const b = new EventBuilder('claude-code:words');
  const state = createInitialState({
    sessionId: 'claude-code:words',
    provider: 'claude-code',
    providerSessionId: 'words',
    cwd: ROOT,
  });
  const done = (id: string, prints: string) =>
    b.toolCompleted(id, 'Bash', {
      kind: 'command',
      exit: { observation: 'inferred-success' },
      outputExcerpt: prints,
      outputChars: prints.length,
      truncated: false,
    });
  const events = [
    b.sessionStarted(ROOT),
    b.turnStarted('Work on the shop'),
    ...b.edit('e', `${ROOT}/src/pay.ts`, 3, 1),
    b.toolCalled('t', 'Bash', { kind: 'command', command: 'npx vitest run' }),
    done('t', '      Tests  12 passed (12)\n'),
    b.toolCalled('c', 'Bash', { kind: 'command', command }),
    done('c', ''),
    b.turnEnded('Done.'),
  ];
  for (const event of events) applyEvent(state, event);
  return projectSession(state, Date.parse(state.lastEventAt ?? '') + 1000).changes.files[0];
}

it.each([
  ['a function that is never called', 'fix() { echo x > src/pay.ts; }\necho done'],
  ['a dry run', 'git rm --dry-run src/pay.ts'],
  ['a step after exit', 'exit 0\necho x > src/pay.ts'],
])('keeps a file checked after %s', (_, command) => {
  expect(rowAfter(command)?.verificationLevel).toBe('test');
});

it.each([
  ['a branch', 'if [ -f nothere ]; then echo x > src/pay.ts; fi'],
  ['a step that may wait', 'test -f nothere && echo x > src/pay.ts || true'],
  ['a replacement that may match nothing', "sed -i 's/nowhere/x/' src/pay.ts"],
])('says of %s that only its words name the change, also in a file edited before', (_, command) => {
  const row = rowAfter(command);
  expect(row?.verificationLevel === 'test' || row?.inferred).toBe(true);
});
