import { describe, expect, it } from 'vitest';
import { extractClaims } from './classifyAgentMessage.ts';

const left = (message: string) =>
  extractClaims(message, 'final')
    .filter(({ kind }) => kind === 'remaining')
    .map(({ text }) => text);

describe('a list of what is left', () => {
  it.each([
    '## Remaining work\n\n- None',
    'All done.\n\nRemaining:\n- Nothing',
    'Next steps:\n- N/A',
    "What's left:\n1. Nothing, everything is in.",
    'Open items:\n- No open items',
    '**Follow-ups:**\n- none needed',
    'The page works. Remaining: nothing.',
    'It works. Out of scope: none.',
  ])('that says nothing is left names no open item: %j', (message) => {
    expect(left(message)).toEqual([]);
  });

  it.each([
    'Next steps:\n- ✅ Update the docs',
    'To do:\n- ~~Update the docs~~',
    'Follow-ups:\n- Update the docs (done)',
    'TODO:\n- DONE: update the docs',
  ])('does not call open what it says is done: %j', (message) => {
    expect(left(message)).toEqual([]);
  });
});
