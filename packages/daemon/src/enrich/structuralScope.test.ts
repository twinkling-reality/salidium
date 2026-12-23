import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { structuralFindingsAllowed } from './structuralScope.ts';

let home: string;
let work: string;
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-scope-')));
  work = join(home, 'work');
  mkdirSync(join(home, 'engine'));
  for (const name of ['library/src', 'library/vendored', 'billing', 'library-two'])
    mkdirSync(join(work, name), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const register = (...repos: Array<{ at: string; ndaLock?: boolean; trustZone?: string }>) =>
  writeFileSync(
    join(home, 'engine', 'explorer-repos.json'),
    JSON.stringify(
      repos.map(({ at, ...rest }) => ({
        realRoot: join(work, at),
        trustZone: 'personal',
        ...rest,
      })),
    ),
  );
const allowed = (folder: string) => structuralFindingsAllowed(home, join(work, folder));

describe('whose Explorer findings are told about a session', () => {
  it('are those of the repository it runs in', () => {
    register({ at: 'library' }, { at: 'billing', ndaLock: true, trustZone: 'client:acme' });
    expect(allowed('library')).toBe(true);
    expect(allowed('library/src')).toBe(true);
  });

  it('are never those of a repository below the folder it runs in', () => {
    register({ at: 'library' }, { at: 'billing', trustZone: 'client:acme' });
    expect(allowed('.')).toBe(false);
    register({ at: 'library' }, { at: 'library/vendored' });
    expect(allowed('library')).toBe(false);
  });

  it('are never those of a locked repository, or of two trust zones', () => {
    register({ at: 'billing', ndaLock: true });
    expect(allowed('billing')).toBe(false);
    register({ at: 'library' }, { at: 'library/vendored', trustZone: 'client:acme' });
    expect(allowed('library/vendored')).toBe(false);
  });

  it('are none when nothing is registered, or the folder only shares a prefix', () => {
    expect(allowed('library')).toBe(false);
    register({ at: 'library' });
    expect(allowed('library-two')).toBe(false);
    expect(structuralFindingsAllowed(home, undefined)).toBe(false);
  });
});
