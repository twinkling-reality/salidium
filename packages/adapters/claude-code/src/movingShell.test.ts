import { describe, expect, it } from 'vitest';
import { replay, WAYS } from './testing/recording.ts';

// The shell of Claude Code stays where a `cd` took it. The session does not go along.

describe('a shell that moves', () => {
  it.each(WAYS)('leaves the project where the session began (%s)', (way) => {
    const { page, say } = replay('2.1.346-the-shell-moves', way);
    expect([page.project, page.cwd]).toEqual(['shop', '/Users/me/shop']);
    expect(page.files.list.map(({ path }) => path)).toEqual(['src/label.mjs']);
    expect(page.facts.runs.map((run) => say.place(run))).toEqual([
      'Run in the folder “src”.',
      undefined,
    ]);
  });
});
