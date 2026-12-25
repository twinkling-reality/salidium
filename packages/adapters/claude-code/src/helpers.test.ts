import { describe, expect, it } from 'vitest';
import { replay, WAYS } from './testing/recording.ts';

describe('a helper', () => {
  it.each(WAYS)('stands once, at the request that it worked for (%s)', (way) => {
    const { events, helpers } = replay('2.1.346-a-helper-stopped', way);
    expect(helpers.map(({ what, steps }) => [what, steps.length])).toEqual([['Test the shop', 2]]);
    const starts = events.filter(({ kind }) => kind === 'subagent.started');
    expect(new Set(starts.map(({ turnId }) => turnId))).toEqual(new Set(['p1']));
  });
});
