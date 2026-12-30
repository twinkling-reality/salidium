/**
 * Switches off the filters of a repository before `git status` runs in it.
 *
 * A filter is a program. `git status` starts it for a changed file, and the settings of a repository
 * can name one, so a folder that came with its own `.git` could run code here. git itself lists the
 * names. Its settings have too many ways to write one (`[filter.a]`, two headings on a line, a file
 * that includes another, the settings of a single worktree) for a reader of our own to know all.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { gitArgs, gitEnv } from './git.ts';

const QUESTION = ['config', '-z', '--name-only', '--get-regexp', '^filter\\.'];
const TIMEOUT_MS = 4_000;
const MAX_ANSWER_BYTES = 1024 * 1024;
/** With more than this nothing is switched off one by one, and the edits are not read. */
const MAX_FILTERS = 400;
const MAX_NAME_CHARS = 64 * 1024;

/** Whether each git reads settings from its environment, which an older one ignores (before 2.31). */
const reads = new Map<string, boolean>();

function readsSettingsFromEnvironment(git: string): boolean {
  const known = reads.get(git);
  if (known !== undefined) return known;
  let answer: string;
  try {
    answer = execFileSync(git, ['--version'], {
      env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return false;
  }
  const [, major, minor] = /(\d+)\.(\d+)/.exec(answer) ?? [];
  const able = Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 31);
  reads.set(git, able);
  return able;
}

/** The names in git's answer, or null when they are not all known. */
function namesIn(code: number | null | undefined, answer: Buffer): Set<string> | null {
  // 1 says that nothing matched.
  if (code === 1) return new Set();
  if (code !== 0) return null;
  const names = new Set<string>();
  let chars = 0;
  for (const key of answer.toString('utf8').split('\0')) {
    const end = key.lastIndexOf('.');
    if (end <= 'filter'.length) continue;
    const name = key.slice('filter.'.length, end);
    // It was not UTF-8, so git would not find it again by what we have.
    if (name.includes('\ufffd')) return null;
    if (names.has(name)) continue;
    names.add(name);
    chars += name.length;
    if (names.size > MAX_FILTERS || chars > MAX_NAME_CHARS) return null;
  }
  return names;
}

/**
 * The names go into the environment and not into `-c name=value`, which ends a name at its first
 * equals sign.
 */
function environmentFor(git: string, names: Set<string> | null): NodeJS.ProcessEnv | null {
  if (names === null) return null;
  if (names.size === 0) return {};
  if (!readsSettingsFromEnvironment(git)) return null;
  const env: NodeJS.ProcessEnv = {};
  let count = 0;
  for (const name of names) {
    for (const [key, value] of [
      ['clean', ''],
      ['smudge', ''],
      ['process', ''],
      ['required', 'false'],
    ]) {
      env[`GIT_CONFIG_KEY_${count}`] = `filter.${name}.${key}`;
      env[`GIT_CONFIG_VALUE_${count}`] = value;
      count++;
    }
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

/**
 * What to add to the environment of git so that it starts no filter in `root`. Null when that is
 * not certain, and then nothing that can start one may run.
 */
export function filtersOff(git: string, root: string): NodeJS.ProcessEnv | null {
  const { status, stdout, error } = spawnSync(git, gitArgs(root, QUESTION), {
    env: gitEnv(root),
    timeout: TIMEOUT_MS,
    maxBuffer: MAX_ANSWER_BYTES,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
  });
  return error ? null : environmentFor(git, namesIn(status, stdout));
}

/** The same without blocking. */
export function filtersOffAsync(git: string, root: string): Promise<NodeJS.ProcessEnv | null> {
  return new Promise((resolve) => {
    execFile(
      git,
      gitArgs(root, QUESTION),
      {
        env: gitEnv(root),
        encoding: 'buffer',
        timeout: TIMEOUT_MS,
        maxBuffer: MAX_ANSWER_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        // A number is an exit code. Anything else says that git did not start or was stopped.
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
        resolve(environmentFor(git, namesIn(code, stdout)));
      },
    );
  });
}
