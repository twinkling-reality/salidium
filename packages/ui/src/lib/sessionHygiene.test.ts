import { describe, expect, it } from 'vitest';
import { cleanModelLabel, isNoisePath } from './sessionHygiene.ts';

describe('sessionHygiene', () => {
  it('filters <synthetic> and sentinel model placeholders', () => {
    expect(cleanModelLabel('<synthetic>')).toBeUndefined();
    expect(cleanModelLabel('synthetic')).toBeUndefined();
    expect(cleanModelLabel('<unknown>')).toBeUndefined();
    expect(cleanModelLabel('  ')).toBeUndefined();
    expect(cleanModelLabel('claude-sonnet-4-5-20250929')).toBe('claude-sonnet-4-5-20250929');
  });

  it('classifies scratch and agent memory paths as noise', () => {
    expect(isNoisePath('/private/tmp/claude-123/scratch.txt')).toBe(true);
    expect(isNoisePath('/tmp/test-output.json')).toBe(true);
    expect(isNoisePath('/Users/alice/.claude/projects/-Users-alice-app/memory/MEMORY.md')).toBe(
      true,
    );
    expect(isNoisePath('/Users/alice/.claude/plans/plan-1.md')).toBe(true);
    expect(isNoisePath('/Users/alice/dev/salidium/packages/ui/src/App.tsx')).toBe(false);
  });

  it('counts the files of a clone in a temporary directory as the work it is', () => {
    const files = ['/private/tmp/fix/src/a.ts', '/private/tmp/notes.md', '/repo/b.ts'];
    const repo = (root?: string) => files.filter((path) => !isNoisePath(path, root));
    expect(repo('/tmp/fix')).toEqual(['/private/tmp/fix/src/a.ts', '/repo/b.ts']);
    expect(repo('/repo')).toEqual(['/repo/b.ts']);
    // The temporary directory itself is no project, and neither is a name that only starts alike.
    expect(repo('/private/tmp')).toEqual(['/repo/b.ts']);
    expect(repo('/tmp/fi')).toEqual(['/repo/b.ts']);
    expect(isNoisePath('/tmp/fix/.claude/plans/x.md', '/tmp/fix')).toBe(true);
    expect(isNoisePath('/var/folders/k4/x1/T/fix/a.ts', '/var/folders/k4/x1/T/fix')).toBe(false);
    expect(isNoisePath('/var/folders/k4/x1/T/a.ts', '/var/folders/k4/x1/T')).toBe(true);
  });
});
