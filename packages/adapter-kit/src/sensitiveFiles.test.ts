import { inFolder } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { ofSensitiveFile, ofSensitivePatch, shownOfSensitiveFile } from './sensitiveFiles.ts';

describe('what a call has of a sensitive file', () => {
  it('is all of its texts, and nothing of another file', () => {
    expect(ofSensitiveFile('/shop/.env', 'A=1', undefined, '', 4, 'B=2')).toBe('A=1\nB=2');
    expect(ofSensitiveFile('/shop/.env', 'A=1', 'A=1', 'B=2', 'B=2')).toBe('A=1\nB=2');
    expect(ofSensitiveFile('/shop/.env', undefined, '')).toBeUndefined();
    expect(ofSensitiveFile('/shop/src/env.ts', 'A=1')).toBeUndefined();
    expect(ofSensitiveFile('config', 'route = a')).toBeUndefined();
    expect(inFolder('/home/anna/.aws', () => ofSensitiveFile('config', 'route = a'))).toBe(
      'route = a',
    );
  });

  it.each([
    ['     1\tA=1\n     2\tmango\n    10\tC: 3', 'A=1\nmango\nC: 3'],
    ['     1→A=1\n     2→mango', 'A=1\nmango'],
    [
      'Read file /shop/.env, lines 1-2\n1: A=1\n2: mango',
      'Read file /shop/.env, lines 1-2\nA=1\nmango',
    ],
  ])('is read without the numbers of its lines', (shown, text) => {
    expect(shownOfSensitiveFile('/shop/.env', shown)).toBe(text);
    expect(shownOfSensitiveFile('/shop/src/a.ts', shown)).toBeUndefined();
  });
});

describe('what a patch has for a sensitive file', () => {
  const patch = (...lines: string[]) => ['*** Begin Patch', ...lines, '*** End Patch'].join('\n');

  it('is without the lines for the other files in it', () => {
    const lines = [
      ...['*** Update File: src/a.ts', '@@', '-const a = 1;', '+const a = 2;'],
      ...['*** Update File: .env', '@@ here', ' A=1', '-B=2', '+B=3'],
      ...['*** Add File: src/b.ts', '+const b = 1;'],
    ];
    expect(ofSensitivePatch(patch(...lines))?.split('\n')).toEqual(
      expect.arrayContaining(['A=1', 'B=2', 'B=3']),
    );
    expect(ofSensitivePatch(patch(...lines))).not.toContain('const');
    expect(ofSensitivePatch(patch('*** Add File: src/b.ts', '+A=1'))).toBeUndefined();
    expect(ofSensitivePatch(patch('*** Delete File: .env', '*** Add File: b.ts', '+A=1'))).toBe(
      undefined,
    );
  });

  it.each([
    ['*** Update File: .env', '*** Move to: old.txt'],
    ['*** Update File: old.txt', '*** Move to: .env'],
  ])('is there when the file is moved: %s, %s', (from, to) => {
    expect(ofSensitivePatch(patch(from, to, '@@', '+B=3'))).toContain('B=3');
  });
});
