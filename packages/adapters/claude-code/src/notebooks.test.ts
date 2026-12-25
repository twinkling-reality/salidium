import { describe, expect, it } from 'vitest';
import { replay, WAYS } from './testing/recording.ts';
import { mapToolResult } from './toolMapping.ts';

describe('the lines of a changed notebook', () => {
  const NOTEBOOK = '/Users/me/shop/notes.ipynb';
  const changed = (told: object) => {
    const input = { notebook_path: NOTEBOOK, new_source: 'x' };
    const { result } = mapToolResult('NotebookEdit', input, told, 'Updated cell');
    return result.kind === 'fileChanges' ? result.changes[0] : undefined;
  };

  it.each(WAYS)('are those of its cell (%s)', (way) => {
    const { events } = replay('2.1.346-a-notebook', way);
    const changes = events.flatMap((e) =>
      e.kind === 'tool.completed' && e.result.kind === 'fileChanges' ? e.result.changes : [],
    );
    const one = { path: NOTEBOOK, change: 'update', linesAdded: 1, linesRemoved: 1 };
    expect(changes[0]).toMatchObject(one);
  });

  it.each([
    ['replace', 'a\nb\nc\nd', 'a\nB\nand more\nc\nd', 2, 1],
    ['replace', 'a\na\na', 'a\na', 0, 1],
    ['replace', 'a\nb', 'a\nb', 0, 0],
    ['replace', '', 'a\nb', 2, 0],
    ['delete', 'a\nb', 'a', 0, 2],
    ['insert', undefined, 'a\nb', 2, 0],
  ])(
    'are only those that differ (%s %j %j)',
    (edit_mode, old_source, new_source, added, removed) => {
      expect(changed({ edit_mode, old_source, new_source })).toMatchObject({
        linesAdded: added,
        linesRemoved: removed,
      });
    },
  );

  it('are not known where an older version does not tell what stood there', () => {
    const one = { linesAdded: 1, linesRemovedUnknown: true };
    expect(changed({ edit_mode: 'replace' })).toMatchObject(one);
    expect(changed({ edit_mode: 'insert' })).not.toHaveProperty('linesRemovedUnknown');
  });
});
