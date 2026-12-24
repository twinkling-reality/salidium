import { describe, expect, it } from 'vitest';
import { createRedactor } from './redactText.ts';

// What stands before, after or around a secret must not bring it out. Every value is made up, and
// the known shapes are put together from parts.
const VALUE = 'q7Rk2mXv9Lp4Wz8T';

const redact = (text: string): string => createRedactor().redact(text).text;

/**
 * How many times longer four times the text takes: about 4 in proportion, 16 for the square. Counts
 * the time of this thread alone, so other work on the machine does not decide.
 */
function growth(unit: string): number {
  const time = (size: number): number => {
    const text = unit.repeat(Math.ceil(size / unit.length));
    let least = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 4; i++) {
      const start = process.threadCpuUsage();
      redact(text);
      least = Math.min(least, process.threadCpuUsage(start).user / 1000);
    }
    return least;
  };
  return time(60_000) / Math.max(time(15_000), 2);
}

describe('many parameters in one web address', () => {
  it.each(['&token=', '&TOKEN=a1', '?TOKEN=', '&token=a1b2c3d4e5f6g7h8'])(
    'are read in linear time: %s',
    (unit) => {
      expect(growth(unit)).toBeLessThan(10);
    },
  );

  it('are hidden each on its own', () => {
    expect(redact(`https://a.test/?token=${VALUE}&x=1&API_TOKEN=${VALUE}#top`)).toBe(
      'https://a.test/?token=[SECRET#1]&x=1&API_TOKEN=[SECRET#1]#top',
    );
  });
});
