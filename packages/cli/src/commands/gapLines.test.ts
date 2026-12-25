import { localTime } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { gapLines } from './shared.ts';

describe('a time in which Salidium did not record', () => {
  const gap = (reason: string, firstDroppedAt: string | null, recoveredAt: string | null) => ({
    reason,
    provider: null,
    event: null,
    pressure: null,
    firstDroppedAt,
    recoveredAt,
    exactCount: null,
  });
  const from = '2026-12-01T08:00:00.000Z';
  const to = '2026-12-01T09:30:00.000Z';

  it('is told by when it was and what it means for the reports', () => {
    expect(
      gapLines({ active: [gap('hook-pressure', from, null)], recovered: [], omittedEpisodes: 0 }),
    ).toEqual([
      `Salidium cannot record everything since ${localTime(from)}. Reports of that time may lack something.`,
    ]);
    expect(
      gapLines({
        active: [],
        recovered: [
          gap('hook-pressure', null, from),
          gap('collection-stopped-past-history', from, to),
          // A person asked for this one, and it is no gap.
          gap('collection-paused', from, to),
        ],
        omittedEpisodes: 3,
      }),
    ).toEqual([
      `Salidium could not record everything at 2 times, the last from ${localTime(from)} to ${localTime(to)}. Reports of these times may lack something. All of them: npx salidium open --storage`,
      '3 older times are no longer listed.',
    ]);
  });

  it('is not mentioned when there was none', () => {
    expect(
      gapLines({
        active: [],
        recovered: [gap('collection-paused', from, to)],
        omittedEpisodes: 0,
      }),
    ).toEqual([]);
  });
});
