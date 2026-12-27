import type { StoredEventOf } from '@salidium/protocol';
import { stepsOf } from '../shell/commandWrites.ts';
import { type GitLook, looksAtGit } from '../verification/classifyCommand.ts';
import { resolveFolder } from '../verification/folders.ts';
import { treeOf } from './aside.ts';
import type { ChangeLog } from './changeLog.ts';
import { groupOf } from './fileGroups.ts';
import { readOnceMore } from './filesBack.ts';
import { commitsListed } from './gitLines.ts';
import { recordCommit } from './gitWork.ts';
import { ownEntry } from './keyedRecord.ts';
import type { Activity, FileState, RunState } from './runState.ts';

/*
 * `git commit -qam "Say more"; git push | tail -3`: Git prints nothing of a quiet commit, and the end
 * of the command is that of another step. What Git prints later can show that it was made: the log,
 * a clean status or the next push. Without that the record does not show it, and so it stays.
 */

type Unsure = NonNullable<RunState['git']['unsure']>[number];

/**
 * With one of these words the files or HEAD can be what they are without that commit. A new branch
 * begins where HEAD is.
 */
const MOVES =
  /\bgit(?:\s+-\S+(?:\s+[^\s-]\S*)?){0,6}\s+(?:stash|checkout(?!\s+-[bB]\s)|switch(?!\s+-[cC]\s)|restore|reset|clean|pull|merge|rebase|cherry-pick|revert|am|apply|rm|update-ref)\b|\bgh\s+pr\s+(?:checkout|merge)\b/;

/** Reads what a command printed of Git, for the commits of which nobody knows yet. */
export function findQuiet(state: RunState, a: Activity, output: string, log: ChangeLog): void {
  if (a.input.kind !== 'command') return;
  const { git } = state;
  const command = a.whole ?? a.input.command;
  const at = a.endedAt ?? a.startedAt;
  // A standalone `rm` or `unlink` can clear created/edited files before a clean `git status`.
  if (
    ((git.unsure?.length ?? 0) > 0 || !command.includes('git')) &&
    /\b(?:rm|unlink)\b/.test(command) &&
    stepsOf(command, a.input.cwd)?.steps?.some(({ program }) => /^(?:rm|unlink)$/.test(program)) &&
    at > (git.movedAt ?? '')
  )
    git.movedAt = at;
  if (!command.includes('git')) return;
  if (MOVES.test(command) && at > (git.movedAt ?? '')) git.movedAt = at;

  const from = a.input.cwd ? resolveFolder(state.cwd, a.input.cwd) : state.cwd;
  const looks = looksAtGit(command, from || undefined);
  const hasUnsure = (git.unsure?.length ?? 0) > 0;
  const hasSent = hasUnsure && SENT.test(output);
  if (looks.length === 0 && !hasSent) return;
  const isOwn = ({ folder }: { folder?: string | null }) => isInTree(state, folder);
  // A look at another folder can print the same, and nobody knows which one printed what.
  const isSeen = looks.length > 0 && looks.every((one) => one.folder !== undefined && isOwn(one));
  const listed =
    isSeen && looks.length === 1 && looks[0]?.what === 'log' && !looks[0].isBefore
      ? commitsListed(output)
      : [];
  const clean = isSeen && looks.some((one) => isClean(one, output));
  if (hasUnsure && (listed.length > 0 || hasSent || clean)) {
    const open = (git.unsure ?? []).filter(
      (one) =>
        one.what === 'commit' && isOwn(one) && (one.callId === a.callId || one.at <= a.startedAt),
    );
    for (const commit of open) {
      const sha =
        shaInLog(state, commit, open, listed) ??
        (open.length === 1
          ? ((hasSent ? shaSent(state, commit, a, output) : undefined) ??
            (clean && heldFiles(state, commit).length > 0 ? '' : undefined))
          : undefined);
      if (sha !== undefined) keep(state, log, commit, sha);
    }
  }
  const [head] = listed;
  if (head && at > (git.looked?.at ?? '')) git.looked = { head: head.sha, at };
}

/** Whether a snapshot shows that an unsure commit was made: HEAD moved on and none of its files is left dirty. */
export function findQuietSnapshot(
  state: RunState,
  e: StoredEventOf<'git.snapshot'>,
  log: ChangeLog,
): void {
  const { git } = state;
  const { head } = e;
  if (!head || !e.dirty || e.dirtyTruncated || !git.unsure?.length) return;
  if (!isInTree(state, e.repoRoot)) return;
  const open = git.unsure.filter(
    (one) => one.what === 'commit' && isInTree(state, one.folder) && one.at <= e.ts,
  );
  if (open.length !== 1) return;
  const [commit] = open as [Unsure];
  const { was } = commit;
  if (!was || isSameId(was.head, head) || (git.movedAt ?? '') >= was.at) return;
  if ((lastCommit(state)?.at ?? '') > was.at) return;
  const made = git.made ?? git.commits;
  if (made.some((one) => one.sha && isSameId(one.sha, head))) return;
  const files = heldFiles(state, commit);
  if (files.length === 0) return;
  const dirty = new Set(e.dirty.map(({ path }) => resolveFolder(e.repoRoot, path)));
  if (files.some((file) => dirty.has(resolveFolder(state.cwd, file.path)))) return;
  keep(state, log, commit, head);
}

/** Whether a folder is in the working tree of the session. Another one of the project has its own HEAD. */
function isInTree(state: RunState, folder: string | null | undefined): boolean {
  const own = treeOf(state, undefined);
  return own !== undefined && treeOf(state, folder)?.root === own.root;
}

const isSameId = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
const beganAt = (state: RunState, { callId, at }: Unsure) =>
  ownEntry(state.activities, callId)?.startedAt ?? at;
const lastCommit = ({ git, ...state }: RunState) =>
  (git.made ?? git.commits).findLast(({ folder }) => isInTree({ git, ...state }, folder));

/** The last commit on which HEAD surely was, for a commit that comes now. */
export function headBefore(state: RunState): { head: string; at: string } | undefined {
  const { looked, head, snapshotAt = '' } = state.git;
  const last = lastCommit(state)?.at ?? '';
  const at = last > snapshotAt ? last : snapshotAt;
  if (looked && looked.at >= at) return looked;
  return head && at ? { head, at } : undefined;
}

/**
 * The id of that commit in the log. Its message alone is no proof: the one before it can have the same.
 * So its id is new, and not more stand above it than were made after it.
 */
function shaInLog(
  state: RunState,
  commit: Unsure,
  open: readonly Unsure[],
  listed: ReturnType<typeof commitsListed>,
): string | undefined {
  const { git } = state;
  const { subject, was, kind } = commit;
  const isIt = (one: { subject?: string }) => one.subject === subject;
  const n = subject === undefined ? -1 : listed.findIndex(isIt);
  const sha = listed[n]?.sha;
  if (!sha || listed.findLastIndex(isIt) !== n || open.filter(isIt).length > 1) return undefined;
  const made = git.made ?? git.commits;
  // Without a prior known HEAD, a subject match in git log can be the pre-existing commit.
  if (!was && made.length === 0) return undefined;
  // One that was amended often keeps its words.
  if ((kind && !was) || (was && isSameId(was.head, sha))) return undefined;
  const began = beganAt(state, commit);
  if ((git.movedAt ?? '') >= began) return undefined;
  if (made.some((one) => one.sha && isSameId(one.sha, sha))) return undefined;
  const above = [...made, ...open].filter((one) => one !== commit && one.at >= began);
  return n <= above.length ? sha : undefined;
}

/** `1a2b3c4..5d6e7f8  main -> main` */
const SENT = /^ {3}([0-9a-f]{7,40})\.\.([0-9a-f]{7,40}) +\S+ +-> \S+$/m;

/** The id that a push sent on top of the commit on which HEAD was before. */
function shaSent(state: RunState, commit: Unsure, { callId }: Activity, output: string) {
  const { was } = commit;
  const push = state.git.pushes.findLast((one) => one.callId === callId);
  const own = state.worktree?.branch ?? state.gitBranch;
  if (!was || !push?.branch || push.branch !== own) return undefined;
  const [, from, to] = SENT.exec(output) ?? [];
  if (!from || !isSameId(was.head, from) || (state.git.movedAt ?? '') >= was.at) return undefined;
  return (lastCommit(state)?.at ?? '') > was.at ? undefined : to;
}

const CLEAN = /^nothing to commit, working tree clean$/m;
/** Whether Git says that nothing is changed. A list says so with no line but that of the branch. */
const isClean = ({ what, isList, isAlone, isBefore }: GitLook, output: string): boolean =>
  what === 'status' &&
  !isBefore &&
  (isList ? isAlone && /^## .+\s*$/.test(output) && !/\n./.test(output) : CLEAN.test(output));

/** What Git is often told to leave out, so that it never calls it changed. */
const LEFT_OUT =
  /(?:^|\/)(?:\.env|dist\/|build\/|out\/|target\/|coverage\/|node_modules\/|tmp\/|logs?\/)|\.(?:local|log|tmp|cache|tsbuildinfo|pyc|swp|bak)$|\.local\b|local\.config$/;

/** Files that Git would still call changed without that commit. */
function heldFiles(state: RunState, commit: Unsure): FileState[] {
  const began = beganAt(state, commit);
  const [moved, last] = [state.git.movedAt ?? '', lastCommit(state)?.at ?? ''];
  return Object.values(state.files).filter(
    (file) =>
      !file.made &&
      !file.gone &&
      !file.inferred &&
      file.lastChangedAt < began &&
      file.lastChangedAt > moved &&
      file.lastChangedAt > last &&
      !LEFT_OUT.test(file.path) &&
      groupOf(state, file) === 'judged' &&
      isInTree(state, resolveFolder(state.cwd, file.path)),
  );
}

function keep(state: RunState, log: ChangeLog, commit: Unsure, sha: string): void {
  const { git, activities } = state;
  const { at, callId, folder, kind } = commit;
  git.unsure = git.unsure?.filter((one) => one !== commit);
  recordCommit(state, log, { sha, at, callId, folder, ...(kind ? { kind } : {}) });
  const by = ownEntry(activities, callId);
  if (!by) return;
  if (!git.unsure?.some((one) => one.callId === callId)) by.gitWork = 'read';
  // That it was made decides what Git can bring back.
  readOnceMore(state, by);
}
