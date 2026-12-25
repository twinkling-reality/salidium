import { describe, expect, it } from 'vitest';
import { basename, shortHome } from './format.ts';

describe('portable display paths', () => {
  it('shortens the home directory of Windows too', () => {
    expect(shortHome('C:\\Users\\Alice\\repo')).toBe('~\\repo');
  });

  it('finds names across separator styles', () => {
    expect(basename('C:\\Users\\Alice\\repo\\src\\a.ts')).toBe('a.ts');
    expect(basename('src/nested\\a.ts')).toBe('a.ts');
  });
});
