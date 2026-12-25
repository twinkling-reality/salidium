import { describe, expect, it } from 'vitest';
import { nativePath, wholePath } from './nativePath.ts';

describe('a path that Codex wrote as an address', () => {
  it.each([
    ['file:///Users/me/shop', '/Users/me/shop'],
    ['file:///', '/'],
    ['file:///Users/me/my%20shop/100%25/a%23b%3Fc', '/Users/me/my shop/100%/a#b?c'],
    ['file:///Users/me/M%C3%BCller/%E5%BA%97', '/Users/me/Müller/店'],
    // Written once with percent signs, so read once.
    ['file:///Users/me/50%2525', '/Users/me/50%25'],
    ['file://localhost/Users/me/shop', '/Users/me/shop'],
    // Windows: a drive, and a folder on another computer.
    ['file:///C:/Users/me/my%20shop', 'C:\\Users\\me\\my shop'],
    ['file:///C:/', 'C:\\'],
    ['file://server/share/shop', '\\\\server\\share\\shop'],
  ])('%s is %s', (address, path) => {
    expect(nativePath(address)).toBe(path);
  });

  it('is read as far as it can be: a sign that stands for no letter, and one that stands alone', () => {
    expect(nativePath('file:///Users/me/caf%E9/x')).toBe('/Users/me/caf\ufffd/x');
    expect(nativePath('file:///Users/me/100%/%zz')).toBe('/Users/me/100%/%zz');
  });

  it.each([
    '/Users/me/my%20shop',
    'C:\\Users\\me\\shop',
    'till',
    '',
    'https://example.com/a%20b',
    'file:shop',
    // What Codex writes for a path that no address can hold.
    'file:///%00/bad/path/L1VzZXJzL21l',
  ])('"%s" is no such address and stays as it is', (path) => {
    expect(nativePath(path)).toBe(path);
  });
});

describe('a name that is told from a folder', () => {
  it.each([
    ['src/a.ts', '/repo', '/repo/src/a.ts'],
    ['./src/../routes/$id.ts', '/repo', '/repo/routes/$id.ts'],
    ['../lib/a.ts', '/repo/app', '/repo/lib/a.ts'],
    ['.', '/repo', '/repo'],
    ['src/a.ts', '/', '/src/a.ts'],
    // Codex opens no `~`, and here a backslash is a letter of the name.
    ['~/a\\b.ts', '/repo', '/repo/~/a\\b.ts'],
    // Windows: a drive, and a folder on another computer.
    ['src/a.ts', 'C:\\repo', 'C:\\repo\\src\\a.ts'],
    ['..\\lib/a.ts', 'C:\\repo\\app', 'C:\\repo\\lib\\a.ts'],
    ['..', 'C:\\repo', 'C:\\'],
    ['src/a.ts', '\\\\server\\share', '\\\\server\\share\\src\\a.ts'],
  ])('%s in %s is %s', (name, folder, path) => {
    expect(wholePath(name, folder)).toBe(path);
  });

  it.each(['/lib/a.ts', 'D:\\lib\\a.ts', '\\\\server\\share\\a.ts'])(
    '%s is whole already',
    (path) => {
      expect(wholePath(path, '/repo')).toBe(path);
      expect(wholePath(path, 'C:\\repo')).toBe(path);
    },
  );

  it('stays in short when the folder is not known', () => {
    expect(wholePath('src/a.ts', '')).toBe('src/a.ts');
    expect(wholePath('file:///repo/a%20b.ts', '')).toBe('/repo/a b.ts');
  });
});
