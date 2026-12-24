import { describe, expect, it } from 'vitest';
import { extractClaims } from './classifyAgentMessage.ts';

const left = (message: string) =>
  extractClaims(message, 'final')
    .filter(({ kind, confidence }) => kind === 'remaining' && confidence >= 0.8)
    .map(({ text }) => text);

describe('what an agent leaves open', () => {
  it.each([
    'None',
    'None.',
    'Nothing',
    'N/A',
    'n/a for now',
    'Nothing left to do here.',
    'Nothing, everything is in.',
    'none needed',
    'No open items',
    'No known issues.',
    'No further action is required',
    'No migration needed',
    'There is nothing left to do.',
    'Everything is done.',
    '**None**',
  ])('is nothing when the agent says so: %s', (item) => {
    for (const message of [
      `The page works.\n\n## Remaining work\n\n- ${item}`,
      `Next steps:\r\n1. ${item}\r\n`,
      `The page works. Remaining: ${item}`,
      `Still to do: ${item}`,
    ])
      expect([message, left(message)]).toEqual([message, []]);
  });

  it.each([
    '✅ Update the docs',
    '✔️ Update the docs',
    'Update the docs ✅',
    '~~Update the docs~~',
    'Update the docs (done)',
    'Update the docs (fixed in 1a2b3c4)',
    'DONE: update the docs',
    '**Done**: update the docs',
    'Update the docs - done',
    '[x] Update the docs',
  ])('is not what the list itself calls done: %s', (item) => {
    expect(left(`The page works.\n\nTo do:\n- ${item}\n- Check the dates`)).toEqual([
      'Check the dates',
    ]);
    expect(left(`The page works.\n\nTo do:\n- ${item}`)).toEqual([]);
  });

  it.each([
    'None of the tests cover the dates',
    'No tests cover the dates yet',
    'Nothing checks the dates yet',
    'Nothing except the docs',
    'None, but the docs need a look',
    'No migration for old rows',
    'Everything in the old folder',
    'Decide what done means',
    'Update the docs (not done)',
    'Update the docs (done by Friday)',
    'Finish the export',
  ])('is an item that only begins or ends like that: %s', (item) => {
    expect(left(`The page works.\n\nRemaining work:\n- ${item}`)).toEqual([item]);
  });
});
