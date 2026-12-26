import { expect, it } from 'vitest';
import type { RunState, Turn } from './runState.ts';
import { orderTurns, turnById } from './turns.ts';

/** So many turns, a second apart, that note how often one of them is looked at. */
function counted(length: number) {
  const at = (n: number) => new Date(Date.parse('2026-12-25T10:00:00.000Z') + n * 1000);
  const all = Array.from({ length }, (_, index) => ({ index, startedAt: at(index).toISOString() }));
  const seen = { looks: 0 };
  const turns = new Proxy(all as Turn[], {
    get: (list, key) => {
      if (typeof key === 'string' && /^\d+$/.test(key)) seen.looks += 1;
      return Reflect.get(list, key);
    },
  });
  return { state: { turns } as RunState, all: all as Turn[], seen };
}

it('looks at no more turns of a long session than of a short one while they are in order', () => {
  const looksIn = (length: number) => {
    const { state, all, seen } = counted(length);
    for (const turn of [all[0], all[length / 2], all[length - 1]])
      if (turn) orderTurns(state, turn);
    return seen.looks;
  };
  expect(looksIn(4000)).toBe(looksIn(10));
});

it('finds the newest turn without a look at those before it', () => {
  const looksIn = (length: number) => {
    const { state, all, seen } = counted(length);
    for (const [index, turn] of all.entries()) turn.id = `t${index}`;
    expect(turnById(state, `t${length - 1}`)).toBe(all[length - 1]);
    return seen.looks;
  };
  expect(looksIn(4000)).toBe(looksIn(10));
});

it.each([
  ['earlier', 5, '2026-12-25T10:00:01.500Z', [0, 1, 5, 2, 3, 4]],
  ['later', 0, '2026-12-25T10:00:04.500Z', [1, 2, 3, 4, 0, 5]],
])('puts one that began %s at its place, and numbers them anew', (_, moved, startedAt, order) => {
  const { state, all } = counted(6);
  const before = [...all];
  Object.assign(before[moved] as Turn, { startedAt });
  orderTurns(state, before[moved] as Turn);
  expect(all).toEqual(order.map((was, index) => ({ ...before[was], index })));
  expect(all.map((turn) => before.indexOf(turn))).toEqual(order);
});
