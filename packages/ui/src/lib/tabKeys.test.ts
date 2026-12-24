import { describe, expect, it } from 'vitest';
import { tabAfterKey } from './tabKeys.ts';

describe('the keys of a tab list', () => {
  it('goes round in both directions and jumps to either end', () => {
    expect([0, 1, 2, 3].map((at) => tabAfterKey('ArrowRight', at, 4))).toEqual([1, 2, 3, 0]);
    expect([0, 1, 2, 3].map((at) => tabAfterKey('ArrowLeft', at, 4))).toEqual([3, 0, 1, 2]);
    expect(tabAfterKey('Home', 2, 4)).toBe(0);
    expect(tabAfterKey('End', 0, 4)).toBe(3);
  });

  it('leaves every other key to the browser', () => {
    expect(tabAfterKey('Enter', 1, 4)).toBeUndefined();
    expect(tabAfterKey('ArrowDown', 1, 4)).toBeUndefined();
    expect(tabAfterKey('ArrowRight', 0, 0)).toBeUndefined();
  });
});
