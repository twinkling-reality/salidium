import { describe, expect, it } from 'vitest';
import { lastExchange } from './lastExchange.ts';

const requestOf = (text: string) =>
  lastExchange({ turns: [], report: { runtimeMs: 0, ask: { text } } } as never).request?.text;

describe('the last request', () => {
  it('holds what a person pasted, without the tags of the client', () => {
    expect(
      requestOf('Why?\n<pasted_content id="4c51">\nTypeError: x\n</pasted_content>\nFix it.'),
    ).toBe('Why?\nTypeError: x\nFix it.');
  });

  it('keeps the tag of a reminder, so its words do not pass for those of the person', () => {
    const cut = 'Fix the tax.\n<system-reminder>\nThe date has changed.';
    expect(requestOf(cut)).toBe(cut);
  });
});
