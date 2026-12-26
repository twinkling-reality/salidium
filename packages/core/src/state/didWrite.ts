import type { StoredEvent } from '@salidium/protocol';
import { SUPPRESSED, UNTOLD } from '../redaction/sensitivePaths.ts';
import {
  type CommandStep,
  type CommandWrite,
  GOES,
  type Strayed,
  stopsOnError,
} from '../shell/commandWrites.ts';
import { spend } from '../shell/readingSteps.ts';
import { isWithinFolder } from '../verification/folders.ts';

/**
 * Whether a command took a file away. `yes` and `no` are proven, and after a `no` the file is as it
 * was. `missing`: it did not, but the file may have been gone before. All else is `open`.
 */
export type DidWrite = 'yes' | 'no' | 'missing' | 'open';

/**
 * Judges the moves, the removals and the changes of folder of one command. Each step may have
 * passed, failed or been left out. All ways in which the command can have gone are followed, those
 * that the exit code or the output denies are dropped, and what holds in all that are left is sure.
 */
export function judgeCommand(
  steps: readonly CommandStep[],
  e: StoredEvent,
): {
  did: (write: CommandWrite) => DidWrite;
  /** Whether the step at this place can have done anything. */
  mayWrite: (place: number) => boolean;
  /** Whether it ran and passed for sure. */
  hasPassed: (place: number) => boolean;
  /** Whether it is a step that says so when it fails, and it did, or it did not run. */
  hasFailed: (place: number) => boolean;
  strayed: Strayed;
} {
  const end = endOf(e, steps);
  spend(WEIGHT * (steps.length + end.lines.length));
  const judged = judgeSteps(steps, end);
  const at = new Map(judged.filter(({ program }) => program).map((step) => [step.place, step]));
  const asks = (place: number, isIt: (step: Judged, isGood: boolean) => boolean) =>
    follow(judged, end, [at.get(place)], (step, isGood) =>
      step.place === place && isIt(step, isGood) ? 'yes' : 'no',
    );
  const didNothing = (step: Judged) => wasRefused(step) || IS_WHOLE.test(step.program);
  const mayWrite = (place: number) =>
    end.ran === 'open' ||
    !at.has(place) ||
    (end.ran === 'yes' && asks(place, (step, isGood) => isGood || !didNothing(step)) !== 'no');
  const passed = (place: number) => asks(place, (_, isGood) => isGood);
  const hasPassed = (place: number) => end.ran === 'yes' && passed(place) === 'yes';
  const hasFailed = (place: number) =>
    end.ran === 'yes' && SMALL.test(at.get(place)?.program ?? '') && passed(place) === 'no';
  const strayed = new Map<number, 'no' | 'open'>();
  for (const { program, place } of judged) {
    const went = GOES.test(program) ? passed(place) : 'yes';
    if (went !== 'yes') strayed.set(place, went === 'open' ? 'open' : 'no');
  }
  const did = (write: CommandWrite): DidWrite => {
    const tries = new Map<Judged, string>();
    const goesHere = write.movedFrom === undefined || write.change !== 'update';
    for (const { place, named } of [...(write.tries ?? []), ...(goesHere ? [write] : [])]) {
      const step = at.get(place);
      if (!step) continue;
      const name = nameKey(named ?? write.movedFrom ?? write.path);
      tries.set(step, name);
      // `[ -f a ] && rm a`: a file that is not there for the test is gone as well.
      const before = judged[judged.indexOf(step) - 1];
      if (before && step.joint === '&&' && !step.groups && isTestFor(before, name))
        tries.set(before, name);
    }
    if (end.ran === 'no') return 'no';
    if (tries.size === 0) return 'open';
    const answer = follow(judged, end, [...tries.keys()], (step, isGood) => {
      const name = tries.get(step);
      return name === undefined ? 'no' : didStep(step, isGood, name, write);
    });
    if (end.ran === 'yes') return answer;
    return answer === 'yes' ? 'open' : answer === 'no' ? 'missing' : answer;
  };
  return { did, mayWrite, hasPassed, hasFailed, strayed };
}

const isTestFor = ({ program, words: [, option, of = ''], not }: CommandStep, name: string) =>
  /^(?:test|\[)$/.test(program) && /^-[ef]$/.test(option ?? '') && nameKey(of) === name && !not;

/** They take no time and print next to nothing, but say so when they fail. */
const SMALL =
  /^(?:cd|pushd|popd|rm|unlink|mv|mkdir|rmdir|touch|cp|ln|chmod|git (?:add|rm|mv|checkout|restore|switch|reset))$/;
/** They say so too, and can print much. */
const SAYS =
  /^(?:ls|cat|head|tail|wc|sort|uniq|cut|tr|tee|sed|gsed|pwd|git (?:apply|status|log|show|branch|ls-files))$/;
const NEVER_FAILS = /^(?:=|:|true|echo|print|printf|set|setopt|shopt|unset|trap|for|case|select)$/;
/** Whether the words of a step are names of files and folders that the output can be about. */
export const namesFiles = ({ program }: Pick<CommandStep, 'program'>) =>
  SMALL.test(program) || /^(?:test|\[)$/.test(program);
/** Of any other program nothing is known: what it prints, how long it runs, whether it says why. */
const isKnown = (program: string) =>
  [SMALL, SAYS, NEVER_FAILS, /^(?:|test|\[)$/].some((kind) => kind.test(program));

/** What the shell does itself, and what it says of a step and goes on. */
const OF_THE_SHELL =
  /^(?:=|:|true|echo|print|printf|for|select|case|test|\[|cd|pushd|set|unset|source|\.|eval)$/;
const OF_A_STEP =
  /command not found|no such file|permission denied|(?:is|not) a directory|file exists/i;

/** Codex records a command twice, and its hook does not know whether it ran or how it ended. */
export const isEarly = (e: StoredEvent) =>
  e.kind === 'tool.completed' &&
  e.source?.channel === 'hook' &&
  e.result.kind === 'command' &&
  e.result.exit.observation === 'unknown';

/** One step of the command costs here as much as so many letters where a command is read. */
const WEIGHT = 3;

interface End {
  lines: string[];
  /** Absent when it is not known. */
  code: number | undefined;
  /** It was stopped, or nobody saw how it ended. */
  isStopped: boolean;
  /** The middle of the output is missing. */
  isCut: boolean;
  /** All of it is, and what a step complained of can have been in it. */
  isWithheld: boolean;
  /** Whether the shell ran it. A call can be refused, and a line that the shell cannot read is not run. */
  ran: 'yes' | 'no' | 'open';
}

function endOf(e: StoredEvent, steps: readonly CommandStep[]): End {
  const result = e.kind === 'tool.completed' && e.result.kind === 'command' ? e.result : undefined;
  const failed = e.kind === 'tool.failed' ? e : undefined;
  const printed = result?.outputExcerpt ?? failed?.errorExcerpt ?? '';
  const { observation, code } = result?.exit ?? failed?.exit ?? { observation: 'unknown' };
  const wasStopped = result?.interrupted || result?.timedOut || failed?.cause === 'timeout';
  const isTold = !wasStopped && observation === 'explicit';
  const isGood = !wasStopped && observation === 'inferred-success';
  // Claude Code does not tell that a search found nothing when it is the last step.
  const last = steps.findLast(({ program }) => program)?.program ?? '';
  const isZero = isTold ? code === 0 : isGood && !/^(?:grep|rg|find|diff|test|\[)$/.test(last);
  // Without an exit code a call that failed may never have run.
  const mayBeRefused = failed ? !isTold && failed.cause !== 'timeout' : isEarly(e);
  const all = printed.replace(LISTED, (whole) => whole.replace(/\n\s+/g, ': ')).split('\n');
  const lines = all.slice(0, MAX_LINES);
  // Then zsh runs nothing, and bash the lines before.
  const unread = isZero ? undefined : lines.find((line) => UNREADABLE.test(line));
  const isOwn = !steps.some(({ program }) => /^(?:zsh|eval)$/.test(program));
  return {
    lines,
    code: isZero ? 0 : isTold ? code : undefined,
    isStopped: !isTold && !isGood,
    isCut:
      result?.truncated === true ||
      all.length > MAX_LINES ||
      /\b(?:omitted|truncated)\b/.test(printed),
    isWithheld: printed === UNTOLD || (printed === SUPPRESSED && !isTold && !isGood),
    ran: unread && isOwn && /^\(|zsh/.test(unread) ? 'no' : unread || mayBeRefused ? 'open' : 'yes',
  };
}

const MAX_LINES = 5000;

/** Git names the files below its message, each in a line of its own. */
const LISTED = /^error: the following files? .*(?:\n.*HEAD:)?(?:\n[ \t]+\S.*)+/gm;

const UNREADABLE =
  /^(?:\(eval\)|(?:\S*\/)?(?:ba|z|da|k)?sh):.*(?:\b(?:parse|syntax) error(?: near| on|:)|: unmatched .$|: unexpected EOF )/;

/** A step, and what the record says about it for the case that it ran. */
interface Judged extends CommandStep {
  passes: boolean;
  fails: boolean;
  /** The record shows that it ran. */
  ran: boolean;
  /** All that it complains of would be in the output. */
  isSeen: boolean;
  /** What it complains of for sure, and what it or another step complains of. */
  denied: Complaint[];
  doubted: Complaint[];
  /** The shell may have given up there. */
  ends: boolean;
  /** It stands in a branch or a loop. */
  inBlock: boolean;
}

function judgeSteps(steps: readonly CommandStep[], end: End): Judged[] {
  const isLoud = ({ program }: CommandStep) => SAYS.test(program) || !isKnown(program);
  const [firstLoud, lastLoud] = [steps.findIndex(isLoud), steps.findLastIndex(isLoud)];
  const groups: string[] = [];
  const judged = steps.map((step, index): Judged => {
    const { program } = step;
    for (const sign of step.groups)
      if (sign === ')') groups.pop();
      else groups.push(sign);
    const inBlock = groups.includes('?');
    // The middle that is missing is what the steps that print much have printed.
    const isOutside = firstLoud >= 0 && !inBlock && (index < firstLoud || index > lastLoud);
    const isSeen = !step.mute && !end.isWithheld && (!end.isCut || isOutside);
    const saysWhy = isSeen && !step.maybe && (SMALL.test(program) || SAYS.test(program));
    return {
      ...step,
      passes: program !== 'false',
      fails: NEVER_FAILS.test(program) ? program === '=' && step.unknown === true : !saysWhy,
      ran: false,
      isSeen,
      denied: [],
      doubted: [],
      ends: false,
      inBlock,
    };
  });
  readOutput(judged, end);
  return judged;
}

/** Notes for each step what the output says of it. */
function readOutput(judged: readonly Judged[], { lines }: End): void {
  const holders = new Map<string, Set<Judged>>();
  for (const step of judged)
    for (const word of step.words) {
      const key = nameKey(word);
      holders.set(key, (holders.get(key) ?? new Set()).add(step));
    }
  /** The steps that can be meant: those with most of the names, and those whose names are not known. */
  const meant = (names: readonly string[], by: Complaint['by']) => {
    const ofKind = judged.filter(({ program }) => program && (by === 'shell' || by.test(program)));
    const held = new Map<Judged, number>();
    for (const name of new Set(names))
      for (const step of holders.get(name) ?? []) held.set(step, (held.get(step) ?? 0) + 1);
    const most = Math.max(1, ...ofKind.map((step) => held.get(step) ?? 0));
    const named = ofKind.filter((step) => held.get(step) === most);
    const isNamed = named.length > 0;
    const isOpen = ({ unknown, words }: Judged) =>
      unknown || (!isNamed && words.some((word) => /[*?[]/.test(word)));
    const steps = [...named, ...ofKind.filter((step) => isOpen(step) && !named.includes(step))];
    return { steps: steps.length > 0 ? steps : ofKind, isNamed };
  };

  const hasOthers = judged.some(({ program }) => !isKnown(program));
  const complaints = new Map<string, Complaint>();
  const worked = new Set<Judged>();
  for (const line of lines) {
    const [, removed, commit] = GIT_DID.exec(line) ?? [];
    if (removed || commit) {
      const by = removed ? /^git rm$/ : /^git commit$/;
      const [step, another] = meant(removed ? [nameKey(removed)] : [], by).steps;
      if (step && !another && !step.inBlock) worked.add(step);
    }
    const asked = questionsOf(line.slice(0, 1000));
    const text = line.slice(asked.length, 1000);
    if (asked !== '')
      for (const step of judged)
        if (MAY_ASK.test(step.program)) Object.assign(step, { maybe: true, fails: true });
    const alone = readComplaint(text);
    const complaint = alone ?? readComplaint(BEHIND.exec(text)?.[1] ?? '');
    if (!complaint) continue;
    const key = `${complaint.by} ${complaint.names.join('\n')}`;
    if (complaints.has(key)) continue;
    const about = meant(complaint.names, complaint.by);
    if (!alone && !about.isNamed) continue;
    // What a script of the project runs complains in the same words, and as `sh`.
    const isOthers = hasOthers && (complaint.isForeign || !alone || !about.isNamed);
    // `echo "rm: a.ts: is gone"`
    const isForeign = isOthers || holders.has(nameKey(line));
    complaints.set(key, { ...complaint, ...about, isForeign });
  }
  for (const complaint of complaints.values()) {
    const { by, text, isNamed } = complaint;
    const isPattern = text.startsWith('no matches found');
    const isOfAll = by === 'shell' && !isPattern && !OF_A_STEP.test(text);
    // `fork failed: resource temporarily unavailable` can be about any step.
    const steps = isOfAll && !isNamed ? judged : complaint.steps;
    const isSure = steps.length === 1 && !complaint.isForeign;
    for (const step of steps) {
      step.fails = true;
      step[isSure ? 'denied' : 'doubted'].push(complaint);
      if (isOfAll || (isPattern && OF_THE_SHELL.test(step.program))) step.ends = true;
      if (isSure && !step.inBlock) Object.assign(step, { passes: false, ran: true });
    }
  }
  for (const step of worked) if (step.passes) Object.assign(step, { ran: true, fails: false });
}

/** Some shells call `rm -i` for `rm`. It asks, and what it was told is not in the record. */
const ASKS = /^(?:\w+: )?(?:remove|overwrite|override|replace) .+?\?(?: |$)/;

/** The questions that a line begins with. What was typed is not there, so the next stands behind. */
export function questionsOf(line: string): string {
  let asked = 0;
  for (let one = ASKS.exec(line); one; one = ASKS.exec(line.slice(asked))) {
    spend(line.length);
    asked += one[0].length;
  }
  return line.slice(0, asked);
}

/**
 * The record without lines that end with a question that no step asks: a list of things to do has them
 * too, as in `remove the old rates?`. Behind the question of a program stands the answer or what it
 * prints next, so nobody can tell those apart. Redaction does not leave such lines out, so this is no
 * part of `judgeCommand`.
 */
export function withoutOthersQuestions(e: StoredEvent, steps: readonly CommandStep[]): StoredEvent {
  const isAsked = asksOf(steps);
  const isOfOthers = (line: string) =>
    line.endsWith('?') && questionsOf(line.slice(0, 1000)) === line && !isAsked(line);
  const read = (text: string) =>
    text.includes('?')
      ? text
          .split('\n')
          .map((line) => (isOfOthers(line) ? '' : line))
          .join('\n')
      : text;
  if (e.kind === 'tool.failed') return { ...e, errorExcerpt: read(e.errorExcerpt) };
  if (e.kind !== 'tool.completed' || e.result.kind !== 'command') return e;
  return { ...e, result: { ...e.result, outputExcerpt: read(e.result.outputExcerpt) } };
}

const MAY_ASK = /^(?:rm|mv|cp)$/;
const partsOf = (text: string) => text.split(/[\s'"`‘’?/]+/).filter(Boolean);

/** Whether a question can be of a step that asks: it has one of its names, or one that is hidden. */
function asksOf(steps: readonly CommandStep[]): (asked: string) => boolean {
  const asking = steps.filter(({ program }) => MAY_ASK.test(program));
  const words = asking.flatMap((step) => step.words.slice(1)).filter((word) => !/^-/.test(word));
  if (asking.some(({ unknown }) => unknown) || words.some((word) => /[*?[]/.test(word)))
    return () => true;
  const names = new Set(words.map((word) => partsOf(word).at(-1)));
  return (asked) =>
    asked.includes('[contents suppressed]') || partsOf(asked).some((part) => names.has(part));
}

/** Git tells each file that it removes, and the commit it made, whose number redaction can hide. */
const GIT_DID =
  /^rm '(.+)'$|^\[[\w./-]+(?: \(root-commit\))? ([0-9a-f]{7,40}\] |\[contents suppressed\])/;

/** A name as it is compared: without `./` before and `/` behind it, and `?` as `*`. */
const nameKey = (name: string) =>
  name
    .slice(0, 200)
    .replace(/^\.\//, '')
    .replace(/(?<=.)\/+$/, '')
    .replaceAll('?', '*');

/** Something that the output says went wrong. */
interface Complaint {
  /** The shell itself, or the programs that say so. */
  by: 'shell' | RegExp;
  text: string;
  /** The pieces of its text, of which one or two are names. */
  names: string[];
  /** It may come from another shell, or be a part of another text. */
  isForeign: boolean;
  /** The steps that it fits, by a name of theirs or not. */
  steps: readonly Judged[];
  isNamed: boolean;
}

/** `(eval):1: `, `zsh:cd:1: `, `bash: line 1: cd: `, and `name:cd:1: ` in a function of zsh. */
const SHELL_SAYS =
  /^(?:(\(eval\)|(?:\S*\/)?(?:ba|z|da|k)?sh):(?:(cd|pushd|popd):)?|[\w-]+:(cd|pushd|popd):) ?(?:(?:line )?\d+: ?)?(?:(cd|pushd|popd): )?(?! ?warning: )(.+)$/;

const ANY_GIT = /^git /;
/** The commands of Git that say it so. Others have an `error:` too, as `cargo`. */
const GIT_SAYS: ReadonlyArray<[RegExp, RegExp]> = [
  [/source=|^fatal: (?:renaming|destination) /, /^git mv$/],
  [/^error: the following file|^fatal: (?:git rm|not removing)/, /^git rm$/],
  [/^\w+: pathspec/, /^git (?!mv$)/],
  [/^error: (?!unknown (?:option|switch) )/, /^git (?!rm$|mv$)/],
];

/** What stands before a name and behind it. */
const BETWEEN = /: |, |['"`‘’]|\brename | to | and | for | is not a |source=|destination=/;

const bare = (names: RegExp) => names.source.slice(1, -1);
/** A complaint behind the text of a program that does not end its last line. */
const BEHIND = new RegExp(
  `^(?!\\S+: line \\d+: ).+?((?:\\(eval\\)|(?:ba|z|da|k)?sh|fatal|error|${bare(SMALL)}|${bare(SAYS)}):(?:[ \\d]|cd:).*)`,
);

function readComplaint(line: string) {
  const say = (by: Complaint['by'], text: string, isForeign = false) => {
    const names = text.split(BETWEEN).flatMap((piece) => piece.trim() || []);
    return { by, text, names: names.map(nameKey), isForeign };
  };
  if (/^The following paths are ignored by /.test(line)) return say(/^git add$/, line);
  if (!/:\s/.test(line)) return undefined;
  const [, shell = '', at, within, bash, told] = SHELL_SAYS.exec(line) ?? [];
  if (told) return say(at || within || bash ? GOES : 'shell', told, /(?:^|\/)sh$/.test(shell));
  const [, git] = /^(?:xcrun: error|fatal|error): (.+)$/.exec(line) ?? [];
  if (git) return say(GIT_SAYS.find(([form]) => form.test(line))?.[1] ?? ANY_GIT, git);
  const [, program = '', text = ''] =
    /^usage:\s+((?:git )?\w+)(.*)$/.exec(line) ??
    /^(?:\S*\/)?([\w.+-]+)(?:\[\d+\])?: (.+)$/.exec(line) ??
    [];
  if (!SMALL.test(program) && !SAYS.test(program)) return undefined;
  const alike = [GOES, /^(?:rm|unlink)$/].find((kind) => kind.test(program));
  return say(alike ?? new RegExp(`^${program}$`), text);
}

/** Git does all of such a step or nothing. */
const IS_WHOLE = /^git (?:rm|mv|checkout|restore|switch|reset)$/;

/** The shell did not start it. */
const wasRefused = ({ inBlock, denied }: Judged) =>
  !inBlock && denied.some(({ by }) => by === 'shell');

/** What a program says of a file that it finds and cannot take away. */
const IS_THERE =
  /permission denied|not permitted|read-only|is not a directory|modifications|staged|not under version control|destination (?:exists|directory does not exist)/i;

/** Whether a step took this file away, when it ran and passed or failed. */
function didStep(step: Judged, isGood: boolean, name: string, write: CommandWrite): DidWrite {
  if (isTestFor(step, name)) return isGood ? 'no' : 'yes';
  if (!isGood && wasRefused(step)) return 'no';
  const folder = write.path.replace(/\/[^/]*$/, '');
  const isGit = step.program.startsWith('git ');
  const isAbout = ({ names }: Complaint) =>
    names.some(
      (one) =>
        one === name ||
        (isGit && one.endsWith(`/${name}`)) ||
        // Of a folder it names the file for which it took nothing.
        (isGit && isWithinFolder(name, one)) ||
        (write.movedFrom !== undefined &&
          (one === folder ||
            folder.endsWith(`/${one}`) ||
            one === nameKey(step.words.at(-1) ?? ''))),
    );
  const said = step.denied.find(isAbout);
  // A loop can try it again.
  if (said) return IS_THERE.test(said.text) && !step.inBlock ? 'no' : 'missing';
  if (isGood) return step.maybe ? 'open' : 'yes';
  if (step.doubted.some(isAbout)) return 'missing';
  const all = [...step.denied, ...step.doubted];
  const isClear = all.length > 0 && all.every(({ isNamed }) => isNamed);
  // Git did not begin, because of another name.
  if (isGit && !step.inBlock) return isClear && step.denied.length > 0 ? 'no' : 'missing';
  return isClear && step.isSeen && !write.maybe ? 'yes' : 'open';
}

/*
 * One way in which a command can have gone, up to some step: whether the step before failed and
 * whether it ran, whether what is asked for has happened or found nothing to take away, and the group
 * whose end it skips to.
 */
const FAILED = 1;
const RAN = 2;
const DONE = 4;
const MISSING = 8;
const SKIPS = 16;
const TO_THE_END = 1000 * SKIPS;

/**
 * Asks whether something happened in the command. `did` tells whether a step did it, when it ran and
 * passed or failed, and `asked` are the steps that can have done it.
 */
function follow(
  steps: readonly Judged[],
  end: End,
  asked: ReadonlyArray<Judged | undefined>,
  did: (step: Judged, isGood: boolean) => DidWrite,
  isStrict = true,
): DidWrite {
  spend(WEIGHT * steps.length);
  let ways = new Set([RAN]);
  const each = (next: (way: number) => number[]) => {
    const all = new Set<number>();
    for (const way of ways) for (const one of next(way)) all.add(one);
    ways = all;
  };
  const goesOn = (joint: string, way: number) =>
    joint === '&&' ? !(way & FAILED) : joint === '||' ? way & FAILED : joint !== '|' || way & RAN;
  const groups: string[] = [];
  let mayEnd = false;
  let countsPipes = false;
  for (const step of steps) {
    const { program, words } = step;
    let { joint } = step;
    const leave = (groups.lastIndexOf('(') + 1) * SKIPS || TO_THE_END;
    // With `set -e` a step that failed ends the shell, except where another one asks for it.
    if (mayEnd && !/^(?:&&|\|\|?)$/.test(joint))
      each((way) => (way < SKIPS && way & FAILED ? [way, way + leave] : [way]));
    if (joint === '&') each((way) => [way & ~FAILED]);
    for (const sign of step.groups) {
      const depth = groups.length * SKIPS;
      if (sign === ')') {
        const isBlock = groups.pop() === '?';
        each((way) => {
          if (way >= SKIPS && way - (way % SKIPS) !== depth) return [way];
          const here = way < SKIPS ? way | RAN : way % SKIPS;
          return isBlock ? [here | FAILED, here & ~FAILED] : [here];
        });
      } else {
        groups.push(sign);
        const from = joint;
        each((way) => (way < SKIPS && !goesOn(from, way) ? [(way & ~RAN) + depth + SKIPS] : [way]));
        joint = '';
      }
    }
    if (!program) continue;
    each((way) => {
      if (way >= SKIPS || !goesOn(joint, way))
        return step.ran ? [] : [way >= SKIPS ? way : way & ~RAN];
      const out: number[] = [];
      const isGiven = GOES.test(program) && asked.includes(step);
      if (step.inBlock && !isGiven && !step.ran) out.push(way | FAILED, way & ~FAILED);
      if (end.isStopped && step.fails && !isKnown(program)) out.push(way + TO_THE_END);
      if (program === 'exit' || program === 'return') {
        if (words[1] !== '0') out.push((way | RAN | FAILED) + leave);
        if (!/^[1-9]/.test(words[1] ?? '')) out.push(((way | RAN) & ~FAILED) + leave);
        if (program === 'return') out.push(way);
        return out;
      }
      for (const isGood of [true, false]) {
        if (!(isGood ? step.passes || !isStrict : step.fails)) continue;
        const hasFailed = step.not
          ? isGood
          : !isGood || (countsPipes && joint === '|' && way & FAILED);
        const next = (way & ~FAILED) | RAN | (hasFailed ? FAILED : 0);
        const answer = did(step, isGood);
        const after = answer === 'open' ? [next, next | DONE] : [next | AFTER[answer]];
        out.push(...after);
        if (!isGood && step.ends) out.push(...after.map((one) => one + leave));
      }
      return out;
    });
    mayEnd ||= stopsOnError(step);
    countsPipes ||= program === 'set' && words.includes('pipefail');
  }
  const ends = [...ways].filter(
    (way) => end.code === undefined || Boolean(way & FAILED) === (end.code !== 0),
  );
  // The exit code proves more than a complaint, which a script may have printed.
  if (ends.length === 0) return isStrict ? follow(steps, end, asked, did, false) : 'open';
  const done = ends.filter((way) => way & DONE);
  if (done.length > 0 && done.length < ends.length) return 'open';
  return done.length > 0 ? 'yes' : ends.some((way) => way & MISSING) ? 'missing' : 'no';
}

const AFTER = { yes: DONE, missing: MISSING, no: 0 };
