import { describe, expect, it } from 'vitest';
import { ageOf } from './age.ts';

const now = Date.parse('2026-08-20T12:00:00.000Z');
const ago = (minutes: number) => ageOf(new Date(now - minutes * 60_000).toISOString(), now);

describe('the age at the end of a row', () => {
  it('is as short as it can be, and becomes a day when nobody counts any more', () => {
    expect([0.5, 1, 59, 60, 23 * 60, 24 * 60, 13 * 1440].map(ago)).toEqual([
      'now',
      '1m',
      '59m',
      '1h',
      '23h',
      '1d',
      '13d',
    ]);
    expect(ago(20 * 1440)).toBe('31 Jul');
    expect(ago(300 * 1440)).toBe('Oct 2025');
  });

  it('calls nothing older than it is when a clock runs ahead', () => {
    expect(ago(-5)).toBe('now');
  });
});
