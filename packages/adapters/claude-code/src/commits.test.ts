import { describe, expect, it } from 'vitest';
import { replay, WAYS } from './testing/recording.ts';

describe('a commit', () => {
  it.each(WAYS)('keeps the branch that Git named with it (%s)', (way) => {
    const { events } = replay('2.1.346-a-branch-pushed-then-main', way);
    const operations = events.flatMap((event) =>
      event.kind === 'tool.completed' && event.result.kind === 'command'
        ? (event.result.gitOperation ?? [])
        : [],
    );
    expect(operations.find(({ commit }) => commit)).toEqual({
      commit: { sha: '68878e3', kind: 'committed', branch: 'longer-labels' },
    });
  });

  it.each(WAYS)('is left open when a hook of Git refused it before another step (%s)', (way) => {
    const { page, say } = replay('2.1.346-commit-refused-by-its-hook', way);
    expect(say.commits(page)).toBe(
      'The record does not show whether the commit at 11:59 was made.',
    );
  });
});
