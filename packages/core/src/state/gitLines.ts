/**
 * What Git itself prints of one commit or push. `isGuess`: another program can have printed it, as a
 * hook with `[lint 20261225] 3 errors`.
 */
export type GitLine = { sha?: string; branch?: string; isGuess?: true };

/**
 * Its branch and its id: `[main 1a2b3c4] Round it`, `[main (root-commit) 1a2b3c4] Begin`. Any other
 * word in front of the id says, in the language of the person, that there is no branch.
 */
const COMMITTED = /^[ \t]*\[([^\s\]]+)(?: \([^)\n]*\))?( [^\]\n]*)? ([0-9a-f]{7,40})\]/;
/** What it prints below that line: who made it or when, and what it changed. */
const ITS_SUMMARY = /^ (?:\d+ files? changed|\p{L}+ ?: )/u;
/** The status says this too, also right behind a commit that was made. */
const NOTHING_TO_COMMIT = /nothing (?:added )?to commit|no changes added to commit/i;

/** The branch as Git calls it, or nothing where it has another word for a detached HEAD. */
export const branchNamed = (name = ''): string | undefined =>
  name && !/^(?:HEAD|detached)\b/.test(name) ? name : undefined;

/** Each line of Git about a commit, in their order. Null: it says that there was nothing to commit. */
export function commitsIn(output: string, hasStatus = false): Array<GitLine | null> {
  const lines = output.split('\n');
  const told = lines.flatMap((line, n): Array<GitLine | null> => {
    const [, name, words, sha] = COMMITTED.exec(line) ?? [];
    if (!sha) return !hasStatus && NOTHING_TO_COMMIT.test(line) ? [null] : [];
    const branch = words ? undefined : branchNamed(name);
    const isSure = /[a-f]/.test(sha) || ITS_SUMMARY.test(lines[n + 1] ?? '');
    return [{ sha, ...(branch ? { branch } : {}), ...(isSure ? {} : { isGuess: true }) }];
  });
  return told.some((one) => one && !one.isGuess) ? told.filter((one) => !one?.isGuess) : told;
}

/** A line for each branch or tag: ` + 1a2b3c4...5d6e7f8 fix -> fix (forced update)`. */
const MOVED =
  /^ [ *+] (?:[0-9a-f]{4,40}\.{2,3}[0-9a-f]{4,40}|\[new (?:branch|(tag)|reference)\]) +(\S+) +-> (\S+)(?: +\([^()]*\))?$/;
/** Git writes the address of the other side over what it fetched, in the language of the person. */
const FETCHED = /^\S+ \S*[:/]\S*$/;

/**
 * Each push of which Git tells, in their order. Null: it refused all of it. An arrow alone is none:
 * code, diffs and other programs have it too, and Git writes nearly the same of what it fetched.
 */
export function pushesIn(output: string): Array<GitLine | null> {
  const told: Array<GitLine | null> = [];
  let over: 'pushed' | 'fetched' | undefined;
  /** Where the push stands to which the next line belongs. */
  let at = -1;
  for (const line of output.split('\n')) {
    if (/^\S/.test(line)) {
      over = line.startsWith('To ') ? 'pushed' : FETCHED.test(line) ? 'fetched' : undefined;
      at = -1;
      if (line === 'Everything up-to-date') told.push({});
      continue;
    }
    if (over === 'fetched') continue;
    const [isMoved, isTag, from, to = ''] = MOVED.exec(line) ?? [];
    if (over === 'pushed' && line.startsWith(' ! ') && at < 0) at = told.push(null) - 1;
    if (!isMoved) continue;
    // Without a line over it, a tag or a branch of the other side can be one that Git fetched.
    if (!over && (isTag || to.endsWith(`/${from}`))) continue;
    if (at < 0) at = told.push(null) - 1;
    const push = told[at] ?? {};
    told[at] = isTag ? push : { branch: to, ...push };
  }
  return told;
}
