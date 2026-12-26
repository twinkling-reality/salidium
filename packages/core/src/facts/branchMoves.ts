import { commandWrites } from '../shell/commandWrites.ts';
import type { Activity, RunState } from '../state/runState.ts';
import { isWithinFolder } from '../verification/folders.ts';
import { folderOf, has, isPath, LONGEST, namesIn } from './gitWords.ts';
import { runsForWords } from './whoseError.ts';

// Whether a command left the branch on which the session was. Most records name the branch only when
// the session starts, so after that its commands and what Git printed are all that tells of it.

/**
 * What Git prints when it went to another branch, unless it was told to be quiet. The state keeps how
 * an output begins, and no ends of lines.
 */
const WENT = /(?:^|\s)(?:Switched to (?:a new )?branch|Note: switching to) '/;
/** What it prints when it only took files, or was on that branch before. */
const STAYED = /(?:^|\s)(?:Updated \d+ paths? from |Already on ')/;

/** What a step of Git is about: the words behind its verb, and whether some of them are not sure. */
interface Asked {
  words: readonly string[];
  isUnsure: boolean;
  /** The branch on which the session was. */
  branch: string;
}

/** Whether such a step goes to another branch, or gives this one another name. */
const LEAVES: Record<string, (asked: Asked) => boolean> = {
  switch: () => true,
  checkout({ words, isUnsure }) {
    if (has(words, /^(?:-\w*[bBt]|--(?:orphan|track|detach)\b)/)) return true;
    const end = words.indexOf('--');
    const [first, ...files] = namesIn(end < 0 ? words : words.slice(0, end));
    if (end >= 0) return first !== undefined && end === words.length - 1 && !isUnsure;
    return isUnsure ? !isPath(first) : first !== undefined && !files.length && !isPath(first);
  },
  branch({ words, branch }) {
    if (!has(words, /^(?:-[mM]|--move)$/)) return false;
    const [from = '', to] = namesIn(words);
    return to === undefined ? from !== branch : from === branch;
  },
  stash: ({ words }) => words[0] === 'branch',
};

/** Whether a text has such a step in it, as far as that can be said without telling its steps apart. */
const MAY_LEAVE =
  /\bgit\b[^\n]{0,200}?\s(?:switch|checkout|stash\s+branch|branch\s[^\n]{0,40}?(?:-[mM]|--move))\s|\bgh\s+pr\s+checkout\s/;
/** A program that is given its commands as a text. */
const IS_GIVEN = /^(?:(?:ba|z|da|k)?sh|eval)$/;
/** Where a step prints into a file, that file stands among its words. */
const PRINTS_INTO = />(?!\s*(?:&|\/dev\/null))/;

/** With a step that changes the folder the reader hands out the words of all steps. */
const FIRST = 'cd .; ';
/** The path of a file that is written before a step says in which folder that step runs. */
const HERE = '/.at';
/** For so many steps it is looked where they ran. */
const STEPS = 5;

/** Whether a call left this branch. Also when nobody knows, for then the page names no branch. */
export function leavesBranch(state: RunState, call: Activity, command: string, branch = '') {
  const { input, result, errorExcerpt = '', status } = call;
  const printed = result?.kind === 'command' ? result.outputExcerpt : errorExcerpt;
  // Also a script of the project can go to another one.
  const hasGone = WENT.test(printed);
  if (!MAY_LEAVE.test(command)) return hasGone;
  if (command.length > LONGEST || runsForWords(command)) return true;
  const text = `${FIRST}${command}\n\ntouch .${HERE}`;
  const from = (input.kind === 'command' ? input.cwd : undefined) ?? state.cwd;
  const all = commandWrites(text, from).steps?.filter(({ program }) => program);
  if (!all) return true;
  const steps = all.slice(0, -1).map((step, n) => {
    const own = text.slice(step.place, all[n + 1]?.place);
    const verb = step.words.indexOf(step.program.slice('git '.length), 1);
    return { ...step, own, verb, isLast: n === all.length - 2 };
  });
  if (steps.some(({ program, own }) => IS_GIVEN.test(program) && MAY_LEAVE.test(own))) return true;

  const goes = steps.filter(({ program, words, verb, own, unknown }) => {
    if (program === 'gh') return words[1] === 'pr' && words[2] === 'checkout';
    const isUnsure = unknown === true || PRINTS_INTO.test(own);
    const asked = { words: words.slice(verb + 1), isUnsure, branch };
    return program.startsWith('git ') && LEAVES[words[verb] ?? '']?.(asked);
  });
  if (goes.length > STEPS) return true;
  const folderAt = ({ place, words, verb }: (typeof goes)[number]) => {
    const { files } = commandWrites(`${text.slice(0, place)}touch .${HERE}`, from);
    const at = files.find(({ path }) => path.endsWith(HERE))?.path;
    return at && folderOf(words, verb, at.slice(0, -HERE.length));
  };
  const root = state.worktree?.root ?? state.repoRoot;
  const here = goes.filter((step) => {
    const folder = root && folderAt(step);
    return !folder || isWithinFolder(root, folder);
  });
  if (!here.length) return hasGone && !goes.length;
  if (hasGone) return true;
  const checkouts = steps.filter(({ program }) => /^git (?:switch|checkout)$/.test(program));
  const isAlone = checkouts.length === 1 && goes.length === 1 && goes[0] === checkouts[0];
  if (isAlone && STAYED.test(printed)) return false;
  // When a command failed or was stopped, its last step did.
  return here.some(({ isLast }) => !isLast || status !== 'failed');
}
