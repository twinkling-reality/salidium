/** The engine cannot use the rule of adapter-kit, so it has its own. The two must agree. */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { resolveTrustedExecutable } from '@salidium/adapter-kit';
import { findGit, gitOfTools } from '@salidium/engine';
import { afterEach, describe, expect, it } from 'vitest';

const made: string[] = [];
afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

function place(): { home: string; project: string; inside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-git-')));
  made.push(root);
  const home = join(root, 'home');
  const project = join(home, 'work', 'project');
  const inside = join(project, 'packages', 'one');
  mkdirSync(inside, { recursive: true });
  mkdirSync(join(project, '.git'));
  return { home, project, inside };
}

function git(folder: string): string {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'git');
  writeFileSync(file, '#!/bin/sh\n');
  chmodSync(file, 0o755);
  return file;
}

type Place = ReturnType<typeof place>;

/** What both rules say for a PATH, with a project that was opened in one of its folders. */
function chosen({ home, inside }: Place, folders: string[], more: NodeJS.ProcessEnv = {}) {
  const environment = { HOME: home, PATH: folders.join(delimiter), ...more };
  const found = findGit({ environment, repoRoot: inside, usualPlaces: [] });
  const engine = 'git' in found ? found.git : undefined;
  const kit = resolveTrustedExecutable('git', {
    environment,
    untrustedRoots: [process.cwd(), inside],
  });
  expect(engine).toBe(kit);
  return found;
}

describe.skipIf(process.platform === 'win32')('the git that the engine starts', () => {
  it('is the first one of the usual places, whatever the PATH says', () => {
    const at = place();
    const usual = git(join(at.home, 'usual'));
    const environment = { HOME: at.home, PATH: join(at.home, 'bin') };
    git(join(at.home, 'bin'));
    expect(findGit({ environment, usualPlaces: [join(at.home, 'no'), usual] })).toEqual({
      git: usual,
    });
  });

  it('can be in a bin folder of this person, also when the home folder is in git', () => {
    const at = place();
    const own = git(join(at.home, 'bin'));
    expect(chosen(at, [join(at.home, 'bin')])).toEqual({ git: own });
    mkdirSync(join(at.home, '.git'));
    expect(chosen(at, [join(at.home, 'bin')])).toEqual({ git: own });
  });

  it('can be a link, as Homebrew, Nix and Scoop make them', () => {
    const at = place();
    const kept = git(join(at.home, 'Cellar', 'git', 'bin'));
    mkdirSync(join(at.home, 'brew', 'bin'), { recursive: true });
    symlinkSync(kept, join(at.home, 'brew', 'bin', 'git'));
    expect(chosen(at, [join(at.home, 'brew', 'bin')])).toEqual({ git: kept });
  });

  it.each<[string, (at: Place) => { folder: string; more?: NodeJS.ProcessEnv }]>([
    ['node_modules/.bin', ({ project }) => ({ folder: join(project, 'node_modules', '.bin') })],
    ['a .bin folder of npx', ({ home }) => ({ folder: join(home, '_npx/1/node_modules/.bin') })],
    ['the bin folder of the project', ({ project }) => ({ folder: join(project, 'bin') })],
    ['the folder of a running Yarn', ({ home }) => ({ folder: join(home, 'xfs-0a1b2c3d') })],
    [
      'the folder that Yarn names',
      ({ home }) => {
        const folder = join(home, 'of-yarn');
        return { folder, more: { BERRY_BIN_FOLDER: folder } };
      },
    ],
  ])('is never the one in %s', (_, where) => {
    const at = place();
    const { folder, more } = where(at);
    const planted = git(folder);
    expect(chosen(at, [folder], more)).toEqual({ why: expect.stringContaining(planted) });
    const own = git(join(at.home, 'bin'));
    expect(chosen(at, [folder, join(at.home, 'bin')], more)).toEqual({ git: own });
  });

  it('is never one that a link outside the project leads to inside it', () => {
    const at = place();
    mkdirSync(join(at.home, 'bin'));
    symlinkSync(git(join(at.project, 'tools')), join(at.home, 'bin', 'git'));
    expect(chosen(at, [join(at.home, 'bin')])).toHaveProperty('why');
  });

  it('is never one that somebody else could have put there', () => {
    const at = place();
    const folder = join(at.home, 'shared');
    git(folder);
    chmodSync(folder, 0o777);
    expect(chosen(at, [folder])).toHaveProperty('why');
    if (process.getuid?.() !== 0) return;
    chownSync(folder, 0, 4711);
    chmodSync(folder, 0o775);
    expect(chosen(at, [folder])).toHaveProperty('why');
    chownSync(folder, 0, 0);
    chmodSync(folder, 0o775);
    expect(chosen(at, [folder])).toEqual({ git: join(folder, 'git') });
  });

  it('says in a sentence what is missing', () => {
    const at = place();
    expect(chosen(at, [join(at.home, 'nothing')])).toEqual({
      why: 'Salidium needs git, and there is none in the PATH. Install git with the package manager of your system or from git-scm.com, and run this again.',
    });
  });
});

describe.skipIf(process.platform === 'win32')('the git of the developer tools on a Mac', () => {
  const mine = process.getuid?.() ?? 0;

  it('is the one that was chosen, and the first usual one when none was', () => {
    const at = place();
    const [chosen, usual] = [join(at.home, 'chosen'), join(at.home, 'usual')];
    const own = git(join(usual, 'usr', 'bin'));
    expect(gitOfTools([chosen, usual], mine)).toBe(own);
    // Nothing else is taken when git is missing in the tools that were chosen.
    mkdirSync(chosen);
    expect(gitOfTools([chosen, usual], mine)).toBeUndefined();
    expect(gitOfTools([join(chosen, 'no')], mine)).toBeUndefined();
  });

  it('is not started when somebody else can change it', () => {
    const at = place();
    const tools = join(at.home, 'tools');
    const own = git(join(tools, 'usr', 'bin'));
    expect(gitOfTools([tools], mine + 1)).toBeUndefined();
    chmodSync(own, 0o775);
    expect(gitOfTools([tools], mine)).toBeUndefined();
    chmodSync(own, 0o755);
    chmodSync(join(tools, 'usr', 'bin'), 0o777);
    expect(gitOfTools([tools], mine)).toBeUndefined();
  });

  it.skipIf(process.platform !== 'darwin')('is the same program that /usr/bin/git starts', () => {
    const [direct, asked] = [gitOfTools(), '/usr/bin/git'];
    if (!direct) return;
    const at = (program: string) =>
      execFileSync(program, ['--exec-path'], { env: {}, encoding: 'utf8' });
    expect(at(direct)).toBe(at(asked));
  });
});
