import { describe, expect, it } from 'vitest';
import { isCovered } from './useSkipCovered.ts';

describe('a control under a sheet', () => {
  const sheet = { left: 900, right: 1428 };

  it('is covered when no part of its width shows', () => {
    expect(isCovered({ left: 950, right: 1100 }, sheet)).toBe(true);
    expect(isCovered({ left: 899.6, right: 1428.4 }, sheet)).toBe(true);
  });

  it('stays reachable when a part of it shows', () => {
    expect(isCovered({ left: 300, right: 1100 }, sheet)).toBe(false);
    expect(isCovered({ left: 100, right: 400 }, sheet)).toBe(false);
    expect(isCovered({ left: 1300, right: 1440 }, sheet)).toBe(false);
  });
});
