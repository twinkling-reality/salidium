import { describe, expect, it } from 'vitest';
import { replay, WAYS, type Way } from './testing/recording.ts';

/** The line about Git on the page. */
const line = (name: string, way: Way) => {
  const { page, say } = replay(name, way);
  return [say.branch, say.commits, say.pushed].flatMap((tell) => tell(page) ?? []).join(' ');
};

describe('a commit', () => {
  it.each(WAYS)('stands on the branch, and in the folder, where it was made (%s)', (way) => {
    // Another branch was pushed, and `main` was not.
    expect(line('2.1.346-a-branch-pushed-then-main', way)).toBe(
      'Most recently on branch main. A commit, 11:24. Pushed branch longer-labels at 11:24.',
    );
    // One by a helper in a worktree of its own, and one by the agent after it went to another.
    expect(line('2.1.346-commits-in-worktrees', way)).toBe(
      'Most recently on branch main. 2 commits in other folders, the last in “apart” at 11:51.',
    );
    expect(line('2.1.346-commit-in-another-folder', way)).toBe(
      'Branch main. A commit in another folder, “depot”, 12:00.',
    );
  });

  it.each(WAYS)(
    'of changes in another folder leaves them there, as far as words tell (%s)',
    (way) => {
      const { page, say } = replay('2.1.346-commits-in-worktrees', way);
      expect([say.noFiles(page), say.outside(page.files)]).toEqual([
        'No file changes in this folder are recorded.',
        'Possibly 2 files in other folders, “agent-a9ef9f0023562bf67” and “apart”',
      ]);
    },
  );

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
