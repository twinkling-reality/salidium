/** The files that git does not know yet, asked for in a few folders and without a look at the rest. */
import { realpathSync } from 'node:fs';
import { checkRepoRoot, gitArgs, gitEnv } from './git.ts';
import { gitProgram } from './gitProgram.ts';
import { runGit, type Steps, stepsNow } from './gitRun.ts';
import { personalQuestion, personalSettings } from './gitSettings.ts';

const TIMEOUT_MS = 4_000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

/**
 * The new files and links at or below `paths`, without what the repository or the person leaves out.
 * Null when git did not say.
 */
export function newFilesBelow(repoRoot: string, paths: readonly string[]): string[] | null {
  if (paths.length === 0) return [];
  let root: string;
  try {
    root = realpathSync.native(repoRoot);
  } catch {
    return null;
  }
  if (checkRepoRoot(root) !== 'ok') return null;
  return stepsNow(answer(root, paths));
}

function* answer(root: string, paths: readonly string[]): Steps<string[] | null> {
  const personal = personalSettings(
    yield* runGit(gitProgram(root), personalQuestion(root, TIMEOUT_MS)),
  );
  if (!personal) return null;
  const { code, out } = yield* runGit(gitProgram(root), {
    args: gitArgs(root, [
      ...personal.args,
      '--literal-pathspecs',
      'ls-files',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      ...paths,
    ]),
    env: gitEnv(root),
    timeoutMs: TIMEOUT_MS,
    maxBytes: MAX_ANSWER_BYTES,
  });
  return code === 0 ? out.toString('utf8').split('\0').filter(Boolean) : null;
}
