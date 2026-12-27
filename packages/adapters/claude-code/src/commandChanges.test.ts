import { describe, expect, it } from 'vitest';
import { mapToolResult } from './toolMapping.ts';

const changed = (bashEditDiff: unknown) => {
  const { result } = mapToolResult('Bash', { command: 'x' }, { stdout: '', bashEditDiff }, '');
  return result.kind === 'command' ? result.changed : undefined;
};
const hunks = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: ['-a', '+b', '+c'] }];

describe('the files Claude Code found changed after a command', () => {
  it('are listed with their kind and their lines, unknown where nothing counted them', () => {
    expect(
      changed({
        files: [{ filePath: '/r/a.ts', hunks }],
        moreFiles: 2,
        changedFiles: ['/r/a.ts', '/r/b.ts', '/r/c.png'],
        changedLines: [{ added: 2, removed: 1 }, { added: 9, removed: 0 }, null],
        createdFiles: ['/r/b.ts'],
        screened: false,
      }),
    ).toEqual({
      complete: true,
      files: [
        { path: '/r/a.ts', change: 'update', hunks, linesAdded: 2, linesRemoved: 1, applied: true },
        { path: '/r/b.ts', change: 'add', linesAdded: 9, linesRemoved: 0, applied: true },
        {
          path: '/r/c.png',
          change: 'update',
          linesAdded: 0,
          linesRemoved: 0,
          linesUnknown: true,
          applied: true,
        },
      ],
    });
  });

  it('say how many are missing, for a version that lists only those with a diff', () => {
    expect(changed({ files: [{ filePath: '/r/a.ts', hunks }], moreFiles: 7 })).toMatchObject({
      more: 7,
      files: [{ path: '/r/a.ts', linesAdded: 2, linesRemoved: 1 }],
    });
  });

  it('reports remaining files when changedFiles exceeds 200', () => {
    const changedFiles = Array.from({ length: 250 }, (_, i) => `/r/file-${i}.ts`);
    const result = changed({ files: [{ filePath: '/r/file-0.ts', hunks }], changedFiles });
    expect(result?.files).toHaveLength(200);
    expect(result?.more).toBe(50);
    expect(result?.complete).toBeUndefined();
  });

  it.each<[string, unknown, unknown]>([
    ['no record', undefined, undefined],
    ['a checkout', { skipped: 'git checkout', files: [], moreFiles: 0 }, undefined],
    ['a look that failed', { unavailable: true, files: [], moreFiles: 0 }, undefined],
    ['nothing changed', { files: [], moreFiles: 0 }, { files: [], complete: true }],
    ['others at work', { files: [], shared: true }, { files: [], complete: true, shared: true }],
  ])('%s', (_, record, expected) => {
    expect(changed(record)).toEqual(expected);
  });
});
