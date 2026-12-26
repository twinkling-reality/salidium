import type { OtherChange } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { theirsOf } from './theirs.ts';

const change = (session: string, path: string, at: string): OtherChange => ({
  path,
  at: `2026-10-02T12:${at}:00.000Z`,
  session: `claude-code:${session}`,
  tree: 'same',
});
const HIDDEN = 'src/[SECRET#1].ts';

describe('files that other sessions changed', () => {
  it('are no file of this session because both names hide a value', () => {
    const changes = [change('b', HIDDEN, '10'), change('b', 'src/a.ts', '20')];
    const { list } = theirsOf(changes, new Set([HIDDEN]))(5, () => true);
    // One of this session would stand first, whenever it changed.
    expect(list.map(({ path }) => path)).toEqual(['src/a.ts', HIDDEN]);
  });

  it('are not one file because two sessions hide a value in the name', () => {
    const changes = [
      ...[change('b', HIDDEN, '10'), change('c', HIDDEN, '20'), change('c', HIDDEN, '30')],
      ...[change('b', 'src/a.ts', '10'), change('c', 'src/a.ts', '20')],
    ];
    const { list } = theirsOf(changes, new Set())(5, () => true);
    expect(list.map(({ path, session, at }) => [path, session.at(-1), at.slice(14, 16)])).toEqual([
      [HIDDEN, 'c', '30'],
      ['src/a.ts', 'c', '20'],
      [HIDDEN, 'b', '10'],
    ]);
  });
});
