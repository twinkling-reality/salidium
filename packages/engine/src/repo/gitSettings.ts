/**
 * What the person's own `git status` depends on beside the repository: their ignore file, their
 * attributes file, their line ends, and whether they want to see new files.
 *
 * Salidium runs git without the settings of the machine and of the person (`gitEnv`). It asks for the
 * few that decide which files are edits, takes them as data, and hands them on by value. `git config`
 * starts no program, and what it says about a filter is used only to know that there is one.
 */
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { gitArgs, gitEnv } from './git.ts';
import type { GitResult, GitRun } from './gitRun.ts';

export interface PersonalSettings {
  /** `-c key=value` for a git call that has to see the files as the person's git does. */
  readonly args: readonly string[];
  /** The filters that would start a program. */
  readonly filters: ReadonlySet<string>;
  /** `status.showUntrackedFiles=no` */
  readonly hidesNewFiles: boolean;
}

const WANTED =
  '^(filter\\..*\\.(clean|process)|core\\.(excludesfile|attributesfile|autocrlf|eol|filemode)|status\\.showuntrackedfiles)$';
const MAX_ANSWER_BYTES = 1024 * 1024;

function configFolder(): string {
  const own = process.env.XDG_CONFIG_HOME;
  return own && isAbsolute(own) ? own : join(homedir(), '.config');
}

/** The question, in the only environment that sees the settings of the person. */
export function personalQuestion(root: string, timeoutMs: number): GitRun {
  const env: NodeJS.ProcessEnv = {
    ...gitEnv(root),
    HOME: homedir(),
    XDG_CONFIG_HOME: configFolder(),
  };
  delete env.GIT_CONFIG_NOSYSTEM;
  delete env.GIT_CONFIG_GLOBAL;
  if (process.env.GIT_CONFIG_GLOBAL) env.GIT_CONFIG_GLOBAL = process.env.GIT_CONFIG_GLOBAL;
  return {
    args: gitArgs(root, ['config', '-z', '--get-regexp', WANTED]),
    env,
    timeoutMs,
    maxBytes: MAX_ANSWER_BYTES,
  };
}

/** The settings in git's answer, or null when it gave none that can be relied on. */
export function personalSettings({ code, out }: GitResult): PersonalSettings | null {
  // 1 says that nothing matched.
  if (code !== 0 && code !== 1) return null;
  const last = new Map<string, string>();
  const filters = new Set<string>();
  for (const item of out.toString('utf8').split('\0')) {
    if (item === '') continue;
    const end = item.indexOf('\n');
    const key = end < 0 ? item : item.slice(0, end);
    const value = end < 0 ? 'true' : item.slice(end + 1);
    if (!key.startsWith('filter.')) last.set(key, value);
    else if (value !== '') filters.add(key.slice('filter.'.length, key.lastIndexOf('.')));
  }

  // git runs without this home folder, so it could not find a `~` or its own default file there.
  const path = (key: string, name: string): string =>
    (last.get(key) ?? join(configFolder(), 'git', name)).replace(
      /^(:\(optional\))?~(?=\/)/,
      (_, optional: string | undefined) => `${optional ?? ''}${homedir()}`,
    );
  const args = [
    '-c',
    `core.excludesFile=${path('core.excludesfile', 'ignore')}`,
    '-c',
    `core.attributesFile=${path('core.attributesfile', 'attributes')}`,
  ];
  for (const key of ['core.autocrlf', 'core.eol', 'core.filemode']) {
    const value = last.get(key);
    if (value !== undefined) args.push('-c', `${key}=${value}`);
  }
  // Newer versions of git take every way to write false for `no`.
  const shown = last.get('status.showuntrackedfiles');
  const hidesNewFiles = shown !== undefined && /^(?:no|false|off|0|)$/i.test(shown);
  return { args, filters, hidesNewFiles };
}
