import { describe, expect, it } from 'vitest';
import { replay, WAYS } from './testing/recording.ts';

describe('a commit', () => {
  it.each(WAYS)('is left open when a hook of Git refused it before another step (%s)', (way) => {
    const { page, say } = replay('2.1.346-commit-refused-by-its-hook', way);
    expect(say.commits(page)).toBe(
      'The record does not show whether the commit at 11:59 was made.',
    );
  });
});
