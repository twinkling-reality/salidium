import { expect, it } from 'vitest';
import { outcomeOf, writtenCommands } from '../testing/writtenCommands.ts';

/*
 * A rule that hides a value and has no test is one that the next change takes out. A line above a
 * command that says that it shows the value is a known limit: it may go, and none may be added.
 */
it('keeps of every command what the table says', () => {
  const commands = writtenCommands();
  expect(commands.length).toBeGreaterThan(770);
  const changed = commands.flatMap(({ command, outcome }) => {
    const now = outcomeOf(command);
    return now === outcome ? [] : [{ command, outcome, now }];
  });
  expect(changed).toEqual([]);
}, 120_000);
