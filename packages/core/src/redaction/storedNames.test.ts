import { describe, expect, it } from 'vitest';
import { StoredNames } from './storedNames.ts';

const [EARLY, LATE] = ['2026-10-02T12:00:00.000Z', '2026-10-02T13:00:00.000Z'];
const BETWEEN = '2026-10-02T12:30:00.000Z';

const stored = (...paths: Array<[path: string, at: string]>) => {
  const names = new StoredNames();
  for (const path of paths) names.add(...path);
  return names;
};

describe('the names that a session has stored', () => {
  it('has each path with the folders that it is in', () => {
    const names = stored(['/shop/src/mango/part.ts', EARLY]);
    for (const path of ['/shop/src/mango/part.ts', '/shop/src/mango', '/shop/./src/', '/'])
      expect(names.hasPath(path, LATE), path).toBe(true);
    for (const path of ['src/mango', '/src/mango', '/shop/mango', '/shop/src/man', '/shop/src/x'])
      expect(names.hasPath(path, LATE), path).toBe(false);
    expect(stored(['C:\\shop\\part.ts', EARLY]).hasPath('C:/shop/part.ts', LATE)).toBe(true);
  });

  it('asks only for the folders and files that hold a text, when one is given', () => {
    const names = stored(['/shop/src/mango/part.ts', EARLY]);
    expect(names.hasPath('/shop/src/mango/new.ts', LATE, 'mango')).toBe(true);
    expect(names.hasPath('/shop/other/mango/part.ts', LATE, 'mango')).toBe(false);
    expect(names.hasPath('/shop/src/mango/mango.ts', LATE, 'mango')).toBe(false);
  });

  it('knows each only from the first entry on that has it', () => {
    const names = stored(['src/part.ts', LATE], ['src/other.ts', EARLY]);
    expect(names.hasPath('src/part.ts', BETWEEN)).toBe(false);
    expect([...names.namesWith('part', BETWEEN)]).toEqual([]);
    names.add('src/part.ts', EARLY);
    names.add('src/part.ts', LATE);
    expect(names.hasPath('src/part.ts', BETWEEN)).toBe(true);
    expect([...names.namesWith('part', BETWEEN)]).toEqual(['part.ts']);
  });

  it('finds every name that holds a text, and nothing over two of them', () => {
    const names = stored(['src/part-1.ts', EARLY], ['part/a-part.ts', EARLY], ['b/tail', EARLY]);
    expect([...names.namesWith('part', LATE)]).toEqual(['part-1.ts', 'part', 'a-part.ts']);
    for (const text of ['ts\npart', '\n', 'src/part'])
      expect([...names.namesWith(text, LATE)], text).toEqual([]);
  });
});
