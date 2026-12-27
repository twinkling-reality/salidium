/** What Git itself prints of one commit or push. */
export interface GitLine {
  sha?: string;
  branch?: string;
  /** The first line of the message of the commit. */
  subject?: string;
  /** Another program can have printed it, as a hook with `[lint 20261225] 3 errors`. */
  isGuess?: true;
  /** Git says below it who wrote it or when, as of one that was taken over from somewhere else. */
  isTaken?: true;
  isMerge?: true;
  /** One of the patches that `git am` began to apply. */
  isPatch?: true;
  /** Only tags were pushed. */
  isTag?: true;
  /** There was nothing left to push. */
  isIdle?: true;
  /** Of the same push the other side refused some branches, so it ended badly and sent these. */
  isPart?: true;
  /** It went to another computer. The tests of a program that uses Git push only on this one. */
  isFar?: true;
  /** The program of the agent says it of this call, and not because the output has it. */
  isKnown?: true;
}

/**
 * Its branch and its id: `[main 1a2b3c4] Round it`, `[main (root-commit) 1a2b3c4] Begin`. Any other
 * word in front of the id says, in the language of the person, that there is no branch.
 */
const COMMITTED = /^[ \t]*\[([^\s\]]+)(?: \([^)\n]*\))?( [^\]\n]*)? ([0-9a-f]{7,40})\](.*)$/;
/** What it prints below that line: who made it or when, and what it changed. */
const WRITTEN = /^ \p{L}+ ?: /u;
const CHANGED = /^ \d+ files? changed/;
/** A merge that only went forward makes no commit and prints something else. */
const MERGED = /^Merge made by the /;
const APPLYING = /^Applying: /;
/** The status says this too, also right behind a commit that was made. */
const NOTHING_TO_COMMIT = /nothing (?:added )?to commit|no changes added to commit/i;

/** The branch as Git calls it, or nothing where it has another word for a detached HEAD. */
export const branchNamed = (name = ''): string | undefined =>
  name && !/^(?:HEAD|detached)\b/.test(name) ? name : undefined;

/** Each line of Git about a commit, in their order. Null: it says that there was nothing to commit. */
export function commitsIn(output: string, hasStatus = false): Array<GitLine | null> {
  const lines = output.split('\n');
  /** What stands in front of an id that no number of a day or a task can be. */
  const branches = new Set<string>();
  const told = lines.flatMap((line, n): Array<GitLine | null> => {
    if (MERGED.test(line)) return [{ isMerge: true }];
    if (APPLYING.test(line)) return [{ isPatch: true }];
    const [, name, words, sha, behind = ''] = COMMITTED.exec(line) ?? [];
    if (!sha) return !hasStatus && NOTHING_TO_COMMIT.test(line) ? [null] : [];
    const branch = words ? undefined : branchNamed(name);
    const subject = behind.trim();
    const next = lines[n + 1] ?? '';
    const isTaken = WRITTEN.test(next);
    const isSure = /[a-f]/.test(sha) || isTaken || CHANGED.test(next);
    if (isSure && branch) branches.add(branch);
    return [
      {
        sha,
        ...(branch ? { branch } : {}),
        ...(subject ? { subject } : {}),
        ...(isTaken ? { isTaken } : {}),
        ...(isSure ? {} : { isGuess: true }),
      },
    ];
  });
  for (const one of told) if (one?.branch && branches.has(one.branch)) delete one.isGuess;
  return told;
}

/** A commit in `git log --oneline`, and in `git log`, which names who made it and when. */
const IN_ONE = /^(?:\* )?([0-9a-f]{7,40}) (?:\([^)\n]*\) )?(\S.*)$/gm;
const IN_SEVERAL = /^commit ([0-9a-f]{40})\b.*\n(?:[A-Z]\w*: .*\n)+\n {4}(\S.*)$/gm;

/** The commits that a log names, the newest first. */
export function commitsListed(output: string): Array<{ sha: string; subject: string }> {
  const long = [...output.matchAll(IN_SEVERAL)];
  return (long.length ? long : [...output.matchAll(IN_ONE)]).map(([, sha = '', subject = '']) => ({
    ...{ sha, subject: subject.trim() },
  }));
}

/** A line for each branch or tag: ` + 1a2b3c4...5d6e7f8 fix -> fix (forced update)`. */
const MOVED =
  /^ [ *+] (?:[0-9a-f]{4,40}\.{2,3}[0-9a-f]{4,40}|\[new (?:branch|(tag)|reference)\]) +(\S+) +-> (\S+)(?: +\([^()]*\))?$/;
/** Git writes the address of the other side over what it fetched, in the language of the person. */
const FETCHED = /^\S+ \S*[:/]\S*$/;
/** `To github.com:me/shop.git`, `To https://...`, and not a folder or the drive of one. */
const TO_FAR = /^To (?!file:)(?:\w+:\/\/|[^\s/\\:]{2,}:)/;

/**
 * Each push of which Git tells, in their order. Null: all of it was refused. An arrow alone is none:
 * code, diffs and other programs have it too, and Git writes nearly the same of what it fetched.
 */
export function pushesIn(output: string): Array<GitLine | null> {
  const told: Array<GitLine | null> = [];
  let over: 'pushed' | 'fetched' | undefined;
  /** Where the push stands to which the next line belongs. */
  let at = -1;
  /** What is the same for all of its lines. */
  let all: Pick<GitLine, 'isFar' | 'isPart'> = {};
  for (const line of output.split('\n')) {
    if (/^\S/.test(line)) {
      over = line.startsWith('To ') ? 'pushed' : FETCHED.test(line) ? 'fetched' : undefined;
      at = -1;
      all = TO_FAR.test(line) ? { isFar: true } : {};
      if (line === 'Everything up-to-date') told.push({ isIdle: true });
      continue;
    }
    if (over === 'fetched') continue;
    const [isMoved, isTag, from, to = ''] = MOVED.exec(line) ?? [];
    if (over === 'pushed' && line.startsWith(' ! ')) {
      all = { ...all, isPart: true };
      if (at < 0) at = told.push(null) - 1;
      else if (told[at]) told[at] = { ...told[at], isPart: true };
    }
    if (!isMoved) continue;
    // Without a line over it, a tag or a branch of the other side can be one that Git fetched.
    if (!over && (isTag || to.endsWith(`/${from}`))) continue;
    if (at < 0) at = told.push(null) - 1;
    const { isTag: _, ...push } = { ...told[at], ...all };
    const isOnlyTag = isTag && !push.branch;
    told[at] = isOnlyTag ? { ...push, isTag: true } : isTag ? push : { branch: to, ...push };
  }
  return told;
}
