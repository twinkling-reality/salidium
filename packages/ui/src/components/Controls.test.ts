import { describe, expect, it } from 'vitest';
import { itemAfterKey } from './Controls.tsx';

describe('the keys of a menu', () => {
  it('goes round in both directions and jumps to either end', () => {
    expect([0, 1, 2].map((at) => itemAfterKey('ArrowDown', at, 3))).toEqual([1, 2, 0]);
    expect([0, 1, 2].map((at) => itemAfterKey('ArrowUp', at, 3))).toEqual([2, 0, 1]);
    expect(itemAfterKey('Home', 2, 3)).toBe(0);
    expect(itemAfterKey('End', 0, 3)).toBe(2);
  });

  it('starts at an end when no item has the keyboard yet', () => {
    expect(itemAfterKey('ArrowDown', -1, 3)).toBe(0);
    expect(itemAfterKey('ArrowUp', -1, 3)).toBe(2);
  });

  it('leaves every other key to the browser', () => {
    expect(itemAfterKey('Enter', 1, 3)).toBeUndefined();
    expect(itemAfterKey('ArrowDown', 0, 0)).toBeUndefined();
  });
});
