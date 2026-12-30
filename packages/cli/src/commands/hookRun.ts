/**
 * `salidium hook run pre-commit|pre-push`: what the git hooks of `salidium hook install` start.
 *
 * It judges what git is about to record or to send, and never the files in the folder: the index
 * that git names for the commit, or the lines that git gives a pre-push hook. A broken rule, or the
 * risk that the hook was installed with, ends with `GATE_FIRED`. When something could not be
 * checked it says so in a sentence and lets git go on. The documentation promises a check while
 * working, and a pull request is the place where one can be required.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import {
  analyzeChangeReview,
  gitSync,
  type InvariantRule,
  mayHoldCode,
  notReadText,
  type OpenSnapshot,
  REPO_INVARIANTS_PATH,
  readRepoRules,
  resolveGitRefToCommit,
} from '@salidium/engine';
import { scrubText } from '@salidium/views';
import type { EngineCliIo } from './engineCli.ts';
import {
  collectScrubRoots,
  type LoadRepoContextOptions,
  loadCustomInvariantsFile,
  loadRepoContext,
  loadSessionActivityForRepo,
  resolveVerifiedRepoRoot,
} from './engineRuntime.ts';
import type { GitHookKind } from './hookInstall.ts';
import { salidiumHome } from './shared.ts';

/**
 * Not 1 and not 2: Node ends with 1 when a program breaks, and an older Salidium answers a command
 * it does not know with 2. Neither says anything about the code.
 */
export const GATE_FIRED = 20;

/** A push of more branches and tags than this is a mirror, and each one takes a second or more. */
const MAX_RANGES = 20;
const MAX_REFS_BYTES = 8 * 1024 * 1024;

export interface HookRunOptions {
  readonly home?: string;
  readonly cwd?: string;
  readonly io?: EngineCliIo;
  readonly env?: NodeJS.ProcessEnv;
  /** For tests: what git writes to the pre-push hook. */
  readonly stdin?: string;
}

type Risk = 'medium' | 'high' | null;

/** One change that is judged, with the words for it. */
interface Subject {
  readonly what: string;
  readonly state: Pick<LoadRepoContextOptions, 'stagedIndex' | 'baseRef' | 'headRef'>;
}

interface Ready {
  readonly subjects: readonly Subject[];
  /** What is not judged, a sentence each. */
  readonly notes: readonly string[];
}

function toCommit(repoRoot: string, env: NodeJS.ProcessEnv): Ready {
  const index =
    env.GIT_INDEX_FILE ||
    gitSync(repoRoot, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
  if (!index) throw new Error('git did not say where the staged files are');
  if (resolveGitRefToCommit(repoRoot, 'HEAD') === null)
    return {
      subjects: [],
      notes: ['This is the first commit here, so there is nothing to compare it with.'],
    };
  // The variable of a hook is relative to the top of the working tree.
  const stagedIndex = isAbsolute(index) ? index : resolve(repoRoot, index);
  return { subjects: [{ what: 'What is staged', state: { stagedIndex } }], notes: [] };
}

const PUSHED = /^(.+) ([0-9a-f]{40,64}) (\S+) ([0-9a-f]{40,64})$/;
const NOTHING = /^0+$/;

function toPush(repoRoot: string, lines: string, remote: string | undefined): Ready {
  const subjects = new Map<string, Subject>();
  const notes: string[] = [];
  const known =
    remote && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,200}$/.test(remote) && !remote.includes('..')
      ? (gitSync(repoRoot, [
          'for-each-ref',
          '--sort=-committerdate',
          '--count=1000',
          '--format=%(objectname)',
          `refs/remotes/${remote}/`,
        ])
          ?.split('\n')
          .filter((id) => /^[0-9a-f]{40}$/.test(id)) ?? [])
      : [];

  for (const line of lines.split('\n')) {
    if (line === '') continue;
    const [, , local = '', name = '', there = ''] = PUSHED.exec(line) ?? [];
    if (local === '') {
      notes.push('Git named something to push in a form that Salidium does not know.');
      continue;
    }
    // A branch or tag that is deleted on the other side brings no code.
    if (NOTHING.test(local)) continue;
    const head = resolveGitRefToCommit(repoRoot, local);
    if (head === null) {
      notes.push(`${name} is not a commit that Salidium can read.`);
      continue;
    }
    // A branch that only moves forward is compared with what the other side has. For a new one, and
    // for one whose history was changed, that is the last commit of any branch over there.
    const old = NOTHING.test(there) ? null : resolveGitRefToCommit(repoRoot, there);
    const forward =
      old !== null && gitSync(repoRoot, ['merge-base', '--is-ancestor', old, head]) !== null;
    const others = old === null ? known : [old, ...known];
    const base = forward
      ? old
      : others.length > 0
        ? gitSync(repoRoot, ['merge-base', head, ...others])
        : null;
    if (base === head) continue;
    const baseRef = base || head;
    if (!base)
      notes.push(
        `Nothing on the other side is known yet to compare ${name} with, so only the rules were checked and not the risk.`,
      );
    subjects.set(`${baseRef} ${head}`, { what: name, state: { baseRef, headRef: head } });
  }
  const all = [...subjects.values()];
  if (all.length > MAX_RANGES)
    notes.push(
      `Only the first ${MAX_RANGES} of ${all.length} branches and tags were checked. Push the others on their own to check them.`,
    );
  return { subjects: all.slice(0, MAX_RANGES), notes };
}

/** The rules for a state: the ones in it, or a file in the folder that git does not have yet. */
export function rulesFor(
  repoRoot: string,
  state: OpenSnapshot,
): { extra?: InvariantRule[]; why?: string } {
  const notChecked = (reason: string) => ({
    why: `The rules in ${REPO_INVARIANTS_PATH} were not checked: ${reason}.`,
  });
  const file = join(repoRoot, REPO_INVARIANTS_PATH);
  try {
    const found = readRepoRules(state);
    if (found.state === 'read') return {};
    if (found.state === 'unusable') return notChecked(found.reason);
    if (!existsSync(file) || gitSync(repoRoot, ['ls-files', '--', REPO_INVARIANTS_PATH]) !== '')
      return {};
    return { extra: loadCustomInvariantsFile(file) };
  } catch (error) {
    // What the parser says quotes the file.
    if (error instanceof SyntaxError) return notChecked('not valid JSON');
    return notChecked(error instanceof Error ? error.message : String(error));
  }
}

/** Whether the change is stopped. What is found is said on the way. */
async function judge(
  subject: Subject,
  repoRoot: string,
  home: string,
  failOnRisk: Risk,
  say: (text: string) => void,
): Promise<boolean> {
  const ctx = await loadRepoContext(repoRoot, home, subject.state);
  try {
    const rules = rulesFor(repoRoot, ctx.activeSnapshot);
    const report = analyzeChangeReview({
      sourceId: ctx.sourceId,
      baseSnapshot: ctx.baseSnapshot,
      afterSnapshot: ctx.activeSnapshot,
      ...(ctx.baseSymbols ? { baseSymbols: ctx.baseSymbols } : {}),
      afterSymbols: ctx.symbols,
      baseLinks: ctx.baseLinks,
      afterLinks: ctx.sourceLinks,
      sessions: loadSessionActivityForRepo(home, repoRoot),
      ...(rules.extra ? { invariants: rules.extra } : {}),
    });
    const { riskLevel, riskReasons, changedFiles } = report.summary;
    const violations = report.invariantReport?.violations ?? [];
    const risky =
      failOnRisk !== null &&
      (riskLevel === 'high' || (failOnRisk === 'medium' && riskLevel === 'medium'));
    // The same as `review --fail-on-invariant`.
    const broken =
      (report.invariantReport?.failed ?? 0) > 0 || report.summary.invariantViolationsCount > 0;
    const count = `${changedFiles} changed ${changedFiles === 1 ? 'file' : 'files'}`;
    const ruled = broken
      ? 'a rule is broken'
      : rules.why || (report.invariantReport?.mustUnverified ?? 0) > 0
        ? 'not every rule was checked'
        : report.invariantReport
          ? 'no rule is broken'
          : 'no rules to check';
    say(`Salidium: ${subject.what}: ${count}, risk ${riskLevel}, ${ruled}.`);
    if (risky && riskReasons.length > 0) say(`  The risk is high: ${riskReasons.join(', ')}.`);
    for (const v of violations.slice(0, 12)) {
      const at = v.evidence[0] ? ` (${v.evidence[0].path}:${v.evidence[0].startLine})` : '';
      say(`  [${v.severity.toUpperCase()}] ${v.ruleId}: ${v.message}${at}`);
    }
    if (violations.length > 12) say(`  ... and ${violations.length - 12} more`);
    if (rules.why) say(rules.why);
    const { rulesChange } = report.invariantReport ?? {};
    if (rulesChange) say(rulesChange.text);
    // Said, and no reason to stop: a hook lets through what it cannot judge. `verify` ends with 3.
    const unread = report.notRead
      .filter((edit) => mayHoldCode(edit) && !(rules.why && edit.path === REPO_INVARIANTS_PATH))
      .map(notReadText);
    if (unread.length > 0)
      say(
        `Not read, so not checked: ${unread.slice(0, 5).join(', ')}${unread.length > 5 ? ` and ${unread.length - 5} more` : ''}.`,
      );
    return broken || risky;
  } finally {
    ctx.dispose();
  }
}

export async function readStdin(limit: number, missing: string): Promise<string> {
  if (process.stdin.isTTY) throw new Error(missing);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of process.stdin) {
    size += (part as Buffer).length;
    if (size > limit) throw new Error('there is too much to read');
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts).toString('utf8');
}

export async function runGitHookGate(
  hook: GitHookKind,
  flags: { readonly failOnRisk: Risk; readonly remote?: string | undefined },
  options: HookRunOptions = {},
): Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const roots = collectScrubRoots(home, cwd);
  const out = options.io?.err ?? ((text: string) => process.stderr.write(text));
  const say = (text: string) => out(`${scrubText(text, roots, 2_000)}\n`);
  const doing = hook === 'pre-commit' ? 'commit' : 'push';
  try {
    const repoRoot = resolveVerifiedRepoRoot(cwd, roots);
    const { subjects, notes } =
      hook === 'pre-commit'
        ? toCommit(repoRoot, options.env ?? process.env)
        : toPush(
            repoRoot,
            options.stdin ??
              (await readStdin(
                MAX_REFS_BYTES,
                'git gives it the branches to push, and it got none',
              )),
            flags.remote,
          );
    let fired = false;
    for (const subject of subjects)
      if (await judge(subject, repoRoot, home, flags.failOnRisk, say)) fired = true;
    if (subjects.length === 0 && notes.length > 0)
      say(`Salidium did not check this ${doing}. ${notes.join(' ')}`);
    else for (const note of notes) say(note);
    if (!fired) return 0;
    say(`Salidium stopped this ${doing}. Add --no-verify to go on without the check.`);
    return GATE_FIRED;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    say(`Salidium did not check this ${doing}: ${reason.replace(/\.$/, '')}.`);
    return 0;
  }
}
