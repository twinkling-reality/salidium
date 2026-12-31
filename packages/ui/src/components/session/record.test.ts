import { describe, expect, it } from 'vitest';
import { type Unsure, unsureBetween } from './RecordChecks.tsx';

const nothing: Unsure = { wrote: [], perhaps: [], shared: [] };
const ran = (what: string, times = 1) => ({ what, times, step: `step of ${what}` });

describe('what may have changed between two checks', () => {
  it('is all of it when no check came later', () => {
    const own = { ...nothing, wrote: [ran('bin/a')] };
    expect(unsureBetween(own)).toBe(own);
  });

  it('leaves out what came after the later one too, which says it', () => {
    const own = { ...nothing, wrote: [ran('bin/a'), ran('bin/b')], perhaps: ['a.ts', 'b.ts'] };
    const next = { ...nothing, wrote: [ran('bin/b')], perhaps: ['b.ts'] };
    expect(unsureBetween(own, next)).toEqual({
      ...{ wrote: [ran('bin/a')], perhaps: ['a.ts'], shared: [], less: {} },
    });
  });

  it('says of a command that ran before it and after it how often it ran before', () => {
    const [own, next] = [3, 1].map((times) => ({ ...nothing, wrote: [ran('bin/a', times)] }));
    if (!own) throw new Error('nothing');
    expect(unsureBetween(own, next).wrote).toEqual([{ what: 'bin/a', times: 2 }]);
  });

  it('counts what the record names no more, and never less than nothing', () => {
    const own = { ...nothing, perhaps: ['a.ts', 'b.ts'], less: { perhaps: 6 } };
    const next = { ...nothing, perhaps: ['b.ts', 'c.ts'], less: { perhaps: 1 } };
    // Eight in all, three of them later: five between, and one of these has a name.
    expect(unsureBetween(own, next)).toMatchObject({ perhaps: ['a.ts'], less: { perhaps: 4 } });
    expect(unsureBetween(next, own)).toMatchObject({ perhaps: [], less: {} });
  });
});
