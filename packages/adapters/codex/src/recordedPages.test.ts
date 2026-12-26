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

  it('names the file of a patch that was refused, and counts it nowhere', () => {
    const { page, say, steps } = recordedPage('codex-0.151-refused-patch', how);
    // Live a hook told of the patch itself. Else only its script tells of it.
    expect(steps[0]?.filter((step) => step.includes('cart.mjs'))).toEqual([
      `Edit src/cart.mjs | ${how === 'live' ? 'not applied' : 'failed'}`,
    ]);
    expect(steps[0]?.at(-1)).toBe('npm test -- test/label.test.mjs | failed | 1\u00a0failed');
    expect(page.files.list).toMatchObject([
      { path: 'src/old.mjs', gone: true },
      { path: 'src/gross.mjs', made: true },
      { path: 'src/fruit.mjs', from: 'src/names.mjs' },
    ]);
    expect(say.files(page.files.sum)).toBe('3 files, 1 new, 1 deleted, possibly 2 more');
  });

  it('has no result of a command that still ran when Codex ended', () => {
    const { page, steps } = recordedPage('codex-0.151-left-running', how);
    expect(steps).toEqual([['npm test']]);
    expect(page.facts.runs).toMatchObject([{ check: 'npm test', end: 'unknown' }]);
  });

  it('has what the person answered to each question, and one that they stopped', () => {
    const { page, steps } = recordedPage('codex-0.151-questions', how);
    const [yes, tests] = ['Yes (Recommended)', 'Should I run the tests too?'];
    expect(steps).toEqual([
      [`Ask: Should the label say euro? Your answer: ${yes}; ${tests} ${yes}`],
      ['Ask: Should I push it? | interrupted'],
    ]);
    expect(page.turns).toMatchObject([
      { answer: { text: 'I do both.' } },
      { end: { how: 'stopped' } },
    ]);
  });

  it('has a plan as the answer of the agent', () => {
    const { page } = recordedPage('codex-0.151-question-and-plan', how);
    expect(page.state).toBe('answered');
    expect(page.turns).toMatchObject([
      {
        asked: { text: 'How would you repair the sum?' },
        answer: { text: expect.stringMatching(/^# Repair the sum/) },
      },
    ]);
  });

  it('has a message that the person added at the request in which it came', () => {
    const { page, steps } = recordedPage('codex-0.151-stopped-and-added', how);
    expect(page.turns).toMatchObject([
      { asked: { text: 'Run all the tests.' }, end: { how: 'stopped' } },
      { asked: { text: 'Tell me about the shop.' }, end: { how: 'stopped' } },
      {
        asked: { text: 'Where is the label?' },
        added: [{ text: 'Please also tell me where the names are.' }],
        answer: { text: 'The label stands in label.mjs and the names in names.mjs.' },
      },
    ]);
    expect(steps).toEqual([
      ['npm test | failed | 3\u00a0passed | 1\u00a0failed'],
      [],
      ['sleep 4; cat src/label.mjs'],
    ]);
  });

  it.each(['cells', 'direct'])('has the tools of another server and how they ended, %s', (form) => {
    const name = form === 'cells' ? 'codex-0.151-tools-in-cells' : 'codex-0.151-tools-direct';
    const { page, steps } = recordedPage(name, how);
    expect(steps).toEqual([
      ['store: stock', 'store: broken | failed', 'View /Users/me/shop/leaf.png'],
    ]);
    expect(page.facts.runs).toEqual([]);
  });

  it('counts the runs in the folder in which they were, and a file where it was written', () => {
    const { page, steps } = recordedPage('codex-0.151-folders', how);
    const till = ['npm test', 'npm test', 'cd till && npm test'].map(
      (run) => `${run} | 2\u00a0passed`,
    );
    expect(steps).toEqual([
      [...till, 'echo open > door.txt', 'npm test | failed | 4\u00a0passed | 1\u00a0failed'],
    ]);
    expect(page.files.perhaps).toEqual(['till/door.txt']);
  });

  it('is over when the agent has answered, also after the work of a helper', () => {
    const { page, steps } = recordedPage('codex-0.151-helper-older-kind', how);
    expect(page.state).toBe('answered');
    expect(page.turns).toMatchObject([
      {
        asked: { text: 'Let a helper write euro on the label.' },
        answer: { text: expect.stringMatching(/^The helper wrote euro on the label/) },
      },
    ]);
    // The rollout of the helper is a session of its own. The hooks tell its work here too.
    const its = ['Edit src/label.mjs | 1 file', 'npm test | 1\u00a0passed | 2\u00a0failed'];
    expect(steps).toEqual([
      ['Delegate: agent', ...(how === 'live' ? its : []), 'wait_agent', 'close_agent'],
    ]);
  });
});
