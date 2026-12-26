import { describe, expect, it } from 'vitest';
import { recordedPage } from './testing/recordedPage.ts';

/*
 * What the page says of sessions that Codex 0.151 really recorded, each with its hooks as it went on and
 * from its rollout alone. Both have to say the same, and what is known to have happened.
 */
describe.each(['live', 'imported'] as const)('the page of a recorded session, %s', (how) => {
  it('has each command that the person typed after an exclamation mark, and says whose it is', () => {
    const { page, say, steps } = recordedPage('codex-0.151-typed-command', how);
    const check = 'npm test -- test/label.test.mjs | run by you | 1\u00a0passed';
    expect(steps).toEqual([
      [
        ...[check, 'echo open > door.txt | run by you'],
        'sleep 15; cat src/label.mjs',
        ...[check, 'echo closed > gate.txt | run by you'],
      ],
    ]);
    expect(page.turns).toMatchObject([
      {
        asked: { text: 'Where is the label?' },
        answer: { text: 'The label stands in label.mjs.' },
      },
    ]);
    const [run] = page.facts.runs;
    expect(run && say.notes(page, run)[0]).toBe('You ran this, not the agent.');
  });
});
