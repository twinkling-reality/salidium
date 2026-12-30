/**
 * Running git against a registered repository, and checking that the repository git finds is the
 * folder the owner picked.
 *
 * Every call: argv only, no shell; system and global config off; no prompts, no lazy fetch, no
 * transport (`protocol.allow=never`); fsmonitor and hooks off; and `GIT_CEILING_DIRECTORIES` set
 * to the folder's parent so discovery can never climb into an enclosing repository.
 *
 * `HOME` is a place where no file can be. Without one, git stops at a repository whose settings
 * include a file under `~`. With this one it goes on without that file, as it does for a person who
 * does not have it. What the person's own settings say about edits is asked for in `gitSettings.ts`.
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitProgram } from './gitProgram.ts';

/**
 * The only transport that git may use, and there is none of this name. The settings of a repository
 * can allow one again over `protocol.allow=never`, and not over this. The name is new each time
 * Salidium starts, because those settings can also define a transport of any name they know. An empty
 * list would still allow the one without a name (`url = ::x`).
 */
const NO_TRANSPORT = randomBytes(16).toString('hex');

export function gitEnv(root: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: '/dev/null',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CEILING_DIRECTORIES: dirname(root),
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    // An older git does not know the line above, and would fetch a missing object with a program.
    GIT_ALLOW_PROTOCOL: NO_TRANSPORT,
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_ASKPASS: '/usr/bin/false',
    SSH_ASKPASS: '/usr/bin/false',
  };
}

export function gitArgs(root: string, args: string[]): string[] {
  return [
    '--no-pager',
    '-C',
    root,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'protocol.allow=never',
    '-c',
    'core.hooksPath=/dev/null',
    // `log` and `show` would start the program that the repository names for signatures.
    '-c',
    'log.showSignature=false',
    ...args,
  ];
}

/** A short synchronous git call; null when git fails. */
export function gitSync(root: string, args: string[], timeoutMs = 10_000): string | null {
  try {
    return execFileSync(gitProgram(root), gitArgs(root, args), {
      env: gitEnv(root),
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 4 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}

/** The same call as `gitSync`, in a child process the event loop does not wait on (contract v3 part b, unit b1). */
export function gitAsync(root: string, args: string[], timeoutMs = 10_000): Promise<string | null> {
  return new Promise((resolve) => {
    // Unit 30f (auditor-2 note 1): arguments execFile refuses before starting (a NUL) give null, as in gitSync.
    try {
      execFile(
        gitProgram(root),
        gitArgs(root, args),
        { env: gitEnv(root), encoding: 'utf8', timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => resolve(error ? null : String(stdout).trim()),
      );
    } catch {
      resolve(null);
    }
  });
}

/**
 * Unit b1: a check written once, as a generator that yields each git call it needs (`[root, args]`)
 * and receives its output. `runSync` answers with `gitSync` (the callers and tests that are
 * synchronous), `runAsync` with `gitAsync` (every route), so the two can never disagree.
 */
export type GitCall = [root: string, args: string[]];
export type GitSteps<T> = Generator<GitCall, T, string | null>;
export function runSync<T>(steps: GitSteps<T>): T {
  let r = steps.next();
  while (!r.done) r = steps.next(gitSync(r.value[0], r.value[1]));
  return r.value;
}
export async function runAsync<T>(steps: GitSteps<T>): Promise<T> {
  let r = steps.next();
  while (!r.done) r = steps.next(await gitAsync(r.value[0], r.value[1]));
  return r.value;
}

function nativeReal(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/**
 * The top of the working tree that `folder` is in, or null when it is in none. The answer still has
 * to pass `checkRepoRoot`. Throws a sentence for the person when there is no git to ask.
 */
export function workingTreeTop(folder: string): string | null {
  const git = gitProgram(folder);
  // The only call that looks in the folders above.
  const { GIT_CEILING_DIRECTORIES: _, ...env } = gitEnv(folder);
  try {
    const top = execFileSync(git, gitArgs(folder, ['rev-parse', '--show-toplevel']), {
      env,
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return realpathSync.native(top.replace(/\r?\n$/, ''));
  } catch {
    return null;
  }
}

export type RepoCheck = 'ok' | 'not-a-git-repository' | 'not-a-worktree' | 'unsafe-git-folder';

function inside(parent: string, path: string): boolean {
  return path === parent || path.startsWith(`${parent}/`);
}

/** Any symlink among a git folder's ref and object entry points, or anywhere under `refs/`. */
function hasGitSymlinks(gitDir: string): boolean {
  for (const name of ['HEAD', 'packed-refs', 'commondir', 'objects', 'refs', 'config']) {
    try {
      if (lstatSync(join(gitDir, name)).isSymbolicLink()) return true;
    } catch {
      // absent is fine
    }
  }
  const stack = [join(gitDir, 'refs')];
  let seen = 0;
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (++seen > 100_000) return true;
      const stat = lstatSync(join(dir, name));
      if (stat.isSymbolicLink()) return true;
      if (stat.isDirectory()) stack.push(join(dir, name));
    }
  }
  return false;
}

/** Whether a git folder's objects or refs come from elsewhere. */
function borrows(gitDir: string, commonDir: string): boolean {
  for (const dir of new Set([gitDir, commonDir])) {
    if (hasGitSymlinks(dir)) return true;
    for (const alt of ['objects/info/alternates', 'objects/info/http-alternates']) {
      if (existsSync(join(dir, alt))) return true;
    }
  }
  return false;
}

/**
 * Whether `root` (already a native real path) is itself the top of a repository whose git data is
 * its own.
 *
 * - `.git` must be a folder or a file; a symlink is refused.
 * - `git rev-parse --show-toplevel` must resolve to `root` exactly, so an empty or broken `.git`
 *   cannot hand discovery to a parent repository.
 * - A `.git` folder must be its own git dir and its own common dir (a `commondir` file pointing
 *   elsewhere is refused), and its objects folder must be its own.
 * - A `.git` file (a linked worktree, or a forged `gitdir:` pointer) is accepted only when its git
 *   dir lives inside the common dir and the common dir's `git worktree list` names `root`.
 * - In both, no alternates file, and no symlink at `HEAD`, `packed-refs`, `commondir`, `objects`,
 *   `refs`, `config` or anywhere under `refs/` of the git dir or the common dir.
 */
export function checkRepoRoot(root: string): RepoCheck {
  return runSync(checkRepoRootSteps(root));
}

/** `checkRepoRoot` without blocking the event loop on its git calls (unit b1). */
export function checkRepoRootAsync(root: string): Promise<RepoCheck> {
  return runAsync(checkRepoRootSteps(root));
}

export function* checkRepoRootSteps(root: string): GitSteps<RepoCheck> {
  let dotGit: ReturnType<typeof lstatSync>;
  try {
    dotGit = lstatSync(join(root, '.git'));
  } catch {
    return 'not-a-git-repository';
  }
  if (dotGit.isSymbolicLink() || (!dotGit.isDirectory() && !dotGit.isFile()))
    return 'not-a-git-repository';
  const combined = yield [
    root,
    [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--absolute-git-dir',
      '--git-common-dir',
      '--git-path',
      'objects',
    ],
  ];
  if (!combined) return 'not-a-git-repository';
  const lines = combined.split('\n');
  if (lines.length !== 4) return 'not-a-git-repository';
  const [topRaw, gitDirRaw, commonDirRaw, objectsRaw] = lines;
  if (!topRaw || nativeReal(topRaw) !== root) return 'not-a-git-repository';
  const gitDir = nativeReal(gitDirRaw ?? '');
  const commonDir = nativeReal(commonDirRaw ?? '');
  const objects = nativeReal(objectsRaw ?? '');
  if (!gitDir || !commonDir || !objects) return 'not-a-git-repository';
  if (dotGit.isDirectory()) {
    if (gitDir !== join(root, '.git') || commonDir !== gitDir) return 'unsafe-git-folder';
  } else {
    if (!inside(join(commonDir, 'worktrees'), gitDir)) return 'not-a-worktree';
    const listing = yield [root, ['--git-dir', commonDir, 'worktree', 'list', '--porcelain']];
    if (!listing) return 'not-a-worktree';
    const worktrees = listing
      .split('\n')
      .filter((line) => line.startsWith('worktree '))
      .map((line) => nativeReal(line.slice('worktree '.length)));
    if (!worktrees.includes(root)) return 'not-a-worktree';
  }
  if (objects !== join(commonDir, 'objects')) return 'unsafe-git-folder';
  if (borrows(gitDir, commonDir)) return 'unsafe-git-folder';
  return 'ok';
}

export function gitVersion(): string {
  try {
    return execFileSync(gitProgram(), ['--version'], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 5_000,
    }).trim();
  } catch {
    return 'unknown';
  }
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^~+-]{1,256}$/;
const FULL_COMMIT_RE = /^[0-9a-f]{40}$/;

/**
 * Safely resolves an untrusted git ref (branch, tag, commit SHA, or relative spec like `HEAD~1`)
 * into an immutable 40-character lowercase hex commit SHA using `protocol.allow=never` and
 * `--end-of-options` so flag injection is impossible. Returns `null` when invalid or absent.
 */
export function resolveGitRefToCommit(repoRoot: string, ref: string): string | null {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 256 ||
    trimmed.startsWith('-') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    !SAFE_GIT_REF_RE.test(trimmed)
  ) {
    return null;
  }
  const out = gitSync(repoRoot, [
    'rev-parse',
    '--verify',
    '--quiet',
    '--end-of-options',
    `${trimmed}^{commit}`,
  ]);
  if (!out || !FULL_COMMIT_RE.test(out)) return null;
  return out;
}
