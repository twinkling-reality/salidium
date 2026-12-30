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
import { afterEach, describe, expect, it } from 'vitest';
import { resolveTrustedExecutable, trustedPathEntries } from './trustedExecutable.ts';

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const path = mkdtempSync(join(tmpdir(), 'salidium-path-'));
  temporaryDirectories.push(path);
  return path;
}

function executable(path: string): void {
  writeFileSync(path, '#!/bin/sh\nexit 0\n');
  chmodSync(path, 0o700);
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('trusted executable resolution', () => {
  it('ignores relative and project package bins, but accepts a home-local installation', () => {
    const root = temporaryDirectory();
    const home = join(root, 'home');
    const project = join(home, 'project');
    const projectBin = join(project, 'node_modules', '.bin');
    const trustedBin = join(home, '.local', 'bin');
    mkdirSync(projectBin, { recursive: true });
    mkdirSync(trustedBin, { recursive: true });
    executable(join(projectBin, 'claude'));
    executable(join(trustedBin, 'claude'));

    const environment = {
      PATH: ['node_modules/.bin', projectBin, trustedBin].join(delimiter),
      HOME: home,
    };
    const resolvedBin = realpathSync(trustedBin);
    expect(trustedPathEntries({ environment, cwd: home })).toEqual([resolvedBin]);
    expect(resolveTrustedExecutable('claude', { environment, cwd: home })).toBe(
      join(resolvedBin, 'claude'),
    );
  });

  it('does not follow a trusted-directory symlink into node_modules/.bin', () => {
    const root = temporaryDirectory();
    const project = join(root, 'project');
    const projectBin = join(project, 'node_modules', '.bin');
    const trustedBin = join(root, 'installed', 'bin');
    mkdirSync(projectBin, { recursive: true });
    mkdirSync(trustedBin, { recursive: true });
    executable(join(projectBin, 'codex'));
    const linked = join(trustedBin, 'codex');
    // A symlink is how package managers commonly expose commands, so only its target is judged.
    writeFileSync(linked, '');
    rmSync(linked);
    symlinkSync(join(projectBin, 'codex'), linked);

    expect(
      resolveTrustedExecutable('codex', { environment: { PATH: trustedBin } }),
    ).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')(
    'still resolves a private git when the filesystem root is an untrusted root',
    () => {
      const root = temporaryDirectory();
      const bin = join(root, 'bin');
      const project = join(root, 'project');
      mkdirSync(bin, { recursive: true });
      mkdirSync(project, { recursive: true });
      executable(join(bin, 'git'));
      executable(join(project, 'git'));

      const resolved = join(realpathSync(bin), 'git');
      expect(
        resolveTrustedExecutable('git', {
          environment: { PATH: bin },
          untrustedRoots: ['/'],
        }),
      ).toBe(resolved);
      expect(
        resolveTrustedExecutable('git', {
          environment: { PATH: [project, bin].join(delimiter) },
          untrustedRoots: ['/', project],
        }),
      ).toBe(resolved);
    },
  );

  it('rejects project-owned PATH directories and symlink targets outside node_modules', () => {
    const root = temporaryDirectory();
    const project = join(root, 'project');
    const projectBin = join(project, 'bin');
    const installedBin = join(root, 'installed', 'bin');
    mkdirSync(projectBin, { recursive: true });
    mkdirSync(installedBin, { recursive: true });
    executable(join(projectBin, 'codex'));
    symlinkSync(join(projectBin, 'codex'), join(installedBin, 'codex'));

    const environment = { PATH: [projectBin, installedBin].join(delimiter) };
    expect(trustedPathEntries({ environment, untrustedRoots: [project] })).toEqual([
      realpathSync(installedBin),
    ]);
    expect(
      resolveTrustedExecutable('codex', { environment, untrustedRoots: [project] }),
    ).toBeUndefined();
  });

  // Only a POSIX host states access in the mode bits this rule reads. Windows reports 0o777 for
  // any writable directory and keeps the real permission in an ACL, so asserting the rule there
  // would test the fixture's attributes rather than the boundary.
  it.skipIf(process.platform === 'win32')(
    'rejects group- or world-writable executable directories',
    () => {
      const root = temporaryDirectory();
      const writable = join(root, 'shared-bin');
      mkdirSync(writable, { mode: 0o777 });
      chmodSync(writable, 0o777);
      executable(join(writable, 'git'));

      expect(trustedPathEntries({ environment: { PATH: writable }, untrustedRoots: [] })).toEqual(
        [],
      );
      expect(
        resolveTrustedExecutable('git', { environment: { PATH: writable }, untrustedRoots: [] }),
      ).toBeUndefined();
    },
  );

  it('leaves out the bin folder of a project that was opened in one of its folders', () => {
    const root = temporaryDirectory();
    const home = join(root, 'home');
    const project = join(home, 'project');
    const inside = join(project, 'packages', 'one');
    const installedBin = join(home, 'bin');
    for (const folder of [inside, installedBin, join(project, 'bin'), join(project, '.git')])
      mkdirSync(folder, { recursive: true });
    executable(join(project, 'bin', 'claude'));
    executable(join(installedBin, 'claude'));
    const environment = {
      PATH: [join(project, 'bin'), installedBin].join(delimiter),
      HOME: home,
    };
    const installed = join(realpathSync(installedBin), 'claude');
    expect(resolveTrustedExecutable('claude', { environment, untrustedRoots: [inside] })).toBe(
      installed,
    );
    // Some people keep their home folder itself in git. Their own programs stay usable.
    mkdirSync(join(home, '.git'));
    expect(resolveTrustedExecutable('claude', { environment, untrustedRoots: [inside] })).toBe(
      installed,
    );
  });

  it('leaves out the folder in which Yarn puts the programs of a project while it runs', () => {
    const root = temporaryDirectory();
    const made = join(root, 'xfs-4504348d');
    const named = join(root, 'of-yarn');
    const installed = join(root, 'bin');
    for (const folder of [made, named, installed]) {
      mkdirSync(folder);
      executable(join(folder, 'git'));
    }
    const environment = {
      PATH: [made, named, installed].join(delimiter),
      BERRY_BIN_FOLDER: named,
    };
    expect(trustedPathEntries({ environment, untrustedRoots: [] })).toEqual([
      realpathSync(installed),
    ]);
  });

  it.skipIf(process.platform === 'win32')(
    'takes a folder that administrators, or only the group of this person, can write to',
    () => {
      // Homebrew makes its folders like this: 0775 with the group `admin` on a Mac.
      const bin = join(temporaryDirectory(), 'homebrew', 'bin');
      mkdirSync(bin, { recursive: true });
      const user = process.getuid?.() ?? 0;
      try {
        chownSync(bin, user, process.platform === 'darwin' ? 80 : user);
      } catch {
        return; // Not a member of that group here.
      }
      chmodSync(bin, 0o775);
      executable(join(bin, 'claude'));
      const resolved = realpathSync(bin);
      const options = { environment: { PATH: bin }, untrustedRoots: [] };
      expect(trustedPathEntries(options)).toEqual([resolved]);
      expect(resolveTrustedExecutable('claude', options)).toBe(join(resolved, 'claude'));
      chmodSync(bin, 0o777);
      expect(trustedPathEntries(options)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() !== 0)(
    'refuses a folder that another group can write to',
    () => {
      const bin = join(temporaryDirectory(), 'bin');
      mkdirSync(bin);
      chownSync(bin, 0, 4711);
      chmodSync(bin, 0o775);
      executable(join(bin, 'claude'));
      expect(trustedPathEntries({ environment: { PATH: bin }, untrustedRoots: [] })).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'preserves symlinked PATH directories when preserveSymlinks is set',
    () => {
      const root = temporaryDirectory();
      const cellar = join(root, 'Cellar', 'node@24', '24.1.0', 'bin');
      const opt = join(root, 'opt', 'node@24');
      mkdirSync(cellar, { recursive: true });
      mkdirSync(join(root, 'opt'), { recursive: true });
      executable(join(cellar, 'node'));
      symlinkSync(join(root, 'Cellar', 'node@24', '24.1.0'), opt);
      const optBin = join(opt, 'bin');

      expect(
        trustedPathEntries({
          environment: { PATH: optBin },
          untrustedRoots: [],
          preserveSymlinks: true,
        }),
      ).toEqual([optBin]);
    },
  );
});
