import {
  LOST,
  type Node,
  nodesOf,
  plain,
  type Script,
  STAR,
  type Word,
} from '../shell/readShell.ts';
import { gitWords, ruleFor, startedBy, textOf } from './checkTable.ts';
import { scriptFailed } from './parseRunnerOutput.ts';
import { mayTell } from './whoPrinted.ts';

/*
 * What stands in an output when a step went wrong: the lines by which a shell or a package manager
 * says that a step never started, and those by which a small program of the system says that it
 * failed. `blame` finds the steps that they are about, and `complains` knows the programs that never
 * fail without such a line.
 */

export interface Complaint {
  /**
   * What did not happen.
   * syntax: the shell could not read the command. Zsh then runs nothing of it, bash the lines before.
   * pattern: no file fits a pattern, or no program `=name`, so the step with it never ran.
   * variable: zsh keeps this name for itself, as `status`, and gives up where a step sets it.
   * into: the shell could not open a file. The step that prints into it, reads or runs it never started.
   * program: a step ran and failed, or there is no such program or script.
   * script: a script of a package manager failed, and may have printed the others itself.
   */
  about: 'syntax' | 'pattern' | 'variable' | 'into' | 'program' | 'script';
  /** Who says it, or which program is not there. */
  program: string;
  /** What it could not find, read or change, as far as it says so. */
  names: string[];
  /** How often it says so. */
  times: number;
}

type Found = Omit<Complaint, 'times'>;

/** A longer line is no complaint. */
const MAX_LINE = 2000;

/**
 * The shell of the command: `(eval):1: `, `zsh:cd:1: `, `/bin/bash: line 3: cd: `. A line that begins
 * with `sh: ` is of a script behind a package manager or make.
 */
const BY_SHELL =
  /^(?:\(eval\)|(?:\S*\/)?(?:zsh|bash)): ?(?:-c: )?(?:line )?(?:([a-z.[]\w*):(?=\d))?(?:\d+: ?)?(?:(cd|pushd|return|export|local|declare|readonly|typeset): )?(.*)$/;
const REASON =
  '(?:no such file or directory|not a directory|is a directory|permission denied|file exists|cannot overwrite existing file|directory not empty|operation not permitted)';
/** Zsh names the file or the program behind the reason, bash before it. */
const NOT_OPENED = new RegExp(`^${REASON}: (.+)$|^(.+): ${REASON}$`, 'i');
const NOT_FOUND = /^command not found: (\S+)$|^(\S+): command not found$/;

const OF_THE_SYSTEM =
  'rm|mv|unlink|cp|ln|mkdir|rmdir|touch|chmod|ls|cat|head|tail|sed|sort|uniq|cut|wc|tee';
/** These begin a line with their name only when they fail. */
const BY_PROGRAM = new RegExp(`^(?:\\S*/)?(${OF_THE_SYSTEM}): (.+)$`);
/** What they say a script may say as well. The shell of the command names itself. */
const MAY_BE_QUOTED = new RegExp(`^(?:${OF_THE_SYSTEM}|git)$`);
/** `x: No such file or directory`, `rename x to y: Permission denied`, `cannot remove 'x': ...` */
const NAMED: readonly RegExp[] = [
  /^rename (.+?) to /,
  /(?:^| )['‘](.+?)['’]/,
  new RegExp(`^(.+?): (?:open: )?${REASON}$`, 'i'),
  /^(.+?) (?:is (?:not )?a directory|and .+ are (?:identical|the same file))/,
];
const BY_MAKE = /^g?make(?:\[\d+\])?: \*\*\* (.+)$/;
/** A package manager has no script of this name. */
const NO_SCRIPT: ReadonlyArray<readonly [manager: string, form: RegExp]> = [
  ['npm', /^npm (?:ERR!|error) missing script: "?([\w:./-]+)/i],
  ['pnpm', /^\s*\[?ERR_PNPM_NO_SCRIPT\w*\]?\s+missing script: "?([\w:./-]+)/i],
  ['yarn', /^error Command "([\w:./-]+)" not found/],
  ['bun', /^error: Script not found "([\w:./-]+)"/],
];

/** All complaints in an output, each once. */
export function complaintsIn(lines: readonly string[]): Complaint[] {
  const out = new Map<string, Complaint>();
  for (const [at, line] of lines.entries()) {
    if (line.length > MAX_LINE || !/: |^error /.test(line)) continue;
    const found = ofShell(line) ?? ofProgram(line) ?? ofManager(line) ?? ofGit(line, lines, at);
    if (!found) continue;
    const key = [found.about, found.program, ...found.names].join('\n');
    const known = out.get(key);
    if (known) known.times += 1;
    else out.set(key, { ...found, times: 1 });
  }
  if (out.size > 0 && lines.some(scriptFailed))
    out.set('script', { about: 'script', program: '', names: [], times: 1 });
  return [...out.values()];
}

const failed = (program: string, name?: string): Found => ({
  about: 'program',
  program,
  names: name === undefined ? [] : [name],
});

function ofShell(line: string): Found | undefined {
  // In a function its name stands before it instead of that of the shell.
  const variable = /^\S+: read-only variable: (\w+)$/.exec(line)?.[1];
  if (variable) return { about: 'variable', program: 'zsh', names: [variable] };
  const [all, zsh, bash, said = ''] = BY_SHELL.exec(line) ?? [];
  if (all === undefined) return undefined;
  const [, behind, before] = NOT_OPENED.exec(said) ?? [];
  const file = behind ?? before;
  const word = zsh ?? bash;
  if (word) return failed(word, file);
  if (/^exit: .*: numeric argument required$/.test(said)) return failed('exit');
  if (/^(?:parse error near|unmatched .$)/.test(said))
    return { about: 'syntax', program: 'zsh', names: [] };
  if (/\bsyntax error(?: near| on|:)|\bunexpected EOF\b/.test(said))
    return { about: 'syntax', program: 'bash', names: [] };
  const pattern = /^(?:no matches found|bad pattern): (.+)$/.exec(said)?.[1];
  if (pattern) return { about: 'pattern', program: '', names: [pattern] };
  const [, absent, unknown] = NOT_FOUND.exec(said) ?? [];
  if (absent ?? unknown) return failed(absent ?? unknown ?? '');
  // `echo ===`: zsh takes a word that begins with `=` for the place of a program.
  const place = /^(\S+) not found$/.exec(said)?.[1];
  if (place) return { about: 'pattern', program: '', names: [`=${place}`] };
  return file === undefined ? undefined : { about: 'into', program: '', names: [file] };
}

function ofProgram(line: string): Found | undefined {
  const [, program, said = ''] = BY_PROGRAM.exec(line) ?? [];
  if (!program) return undefined;
  for (const form of NAMED) {
    const name = form.exec(said)?.[1];
    if (name) return failed(program, name);
  }
  return failed(program);
}

function ofManager(line: string): Found | undefined {
  if (BY_MAKE.test(line)) return failed('make');
  for (const [manager, form] of NO_SCRIPT) {
    const name = form.exec(line)?.[1];
    if (name) return failed(manager, name);
  }
  return undefined;
}

/** Git does not say its name. Other programs begin with `error: ` too, so only its own words count. */
function ofGit(line: string, lines: readonly string[], at: number): Found | undefined {
  if (!/^(?:fatal|error): /.test(line)) return undefined;
  if (
    /not a git repository|index\.lock|files would be overwritten by (?:merge|checkout):/.test(line)
  )
    return failed('git');
  if (/^error: the following file/.test(line)) {
    const names: string[] = [];
    for (let i = at + 1; /^\s+\S/.test(lines[i] ?? ''); i += 1) names.push(lines[i]?.trim() ?? '');
    return names.length > 0 ? { about: 'program', program: 'git', names } : undefined;
  }
  const name =
    /pathspec '(.+)' did not match/.exec(line) ??
    /, source=(.+), destination=/.exec(line) ??
    /^fatal: (?:git rm: |renaming |destination )'(.+?)'/.exec(line);
  return name ? failed('git', name[1]) : undefined;
}

/**
 * What a complaint means for a step. failed: it ended badly, whether it ran or its program was not
 * there. perhaps: this one failed, or another one. never: the shell gave it up before it began.
 * ends: the shell itself ended there.
 */
export type Fate = 'failed' | 'perhaps' | 'never' | 'ends';

export interface Blame {
  fates: ReadonlyMap<Node, Fate>;
  /** Steps to which the shell came for sure, because only they can have said the complaint. */
  reached: ReadonlySet<Node>;
  /** The shell complains of something, and nothing tells of which step. */
  lost: boolean;
  /** Programs of which each complaint belongs to a step, so that no other step complained. */
  explained: string[];
}

/** With more of them nobody looks for the steps. */
const MAX_COMPLAINTS = 100;
const MAX_NODES = 2000;

const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=/;
/** Zsh ends where it cannot make out the words of these, because it runs them itself. */
const RUN_BY_ZSH =
  /^(?:echo|print|printf|test|\[|cd|pushd|popd|export|local|typeset|declare|readonly|set|unset|shift|source|\.|eval|exec|builtin|:|true|false|read|let|trap|umask|wait|kill|type|which|alias|pwd|exit|return)$/;

/** Finds the steps that the complaints are about. With more steps than complaints nothing follows. */
export function blame(tree: Script, complaints: readonly Complaint[]): Blame {
  const fates = new Map<Node, Fate>();
  const all = complaints.length > 0 ? [...nodesOf(tree)] : [];
  if (all.length === 0 || all.length > MAX_NODES || complaints.length > MAX_COMPLAINTS)
    return {
      ...{ fates, reached: new Set(), explained: [] },
      lost: complaints.some(({ about }) => about !== 'program' && about !== 'script'),
    };
  const reached = new Set<Node>();
  const explained = new Set(complaints.map(({ program }) => program));
  let lost = false;
  const nodes = all.map((node) => {
    const words = node.words.map(({ text }) => plain(text));
    // `builtin cd` and `command cd` are told as `cd`.
    const program =
      words.find((word) => !ASSIGNMENT.test(word) && !/^(?:builtin|command)$/.test(word)) ?? '';
    return { node, words: new Set(words), program: node.kind === 'step' ? program : '' };
  });
  const functions = new Set(
    nodes.flatMap(({ node }) =>
      node.kind === 'function' ? [plain(node.words[0]?.text ?? '')] : [],
    ),
  );
  const mayEnd = nodes.some(({ program }) => /^(?:exit|return|set)$/.test(program));
  /** Steps that run whatever became of those before them. */
  const always = new Set(
    tree.items.flatMap(({ node }, i) =>
      !mayEnd && /^[;&]?$/.test(tree.items[i - 1]?.joint ?? '') ? node : [],
    ),
  );
  const isSaid = (by: 'script' | 'make') =>
    complaints.some(({ about, program }) => about === by || program === by);
  const strangers = nodes.flatMap((one, at) => {
    const from = mayQuote(one.node, isSaid);
    return from ? [{ one, at, from }] : [];
  });
  for (const { about, program, names, times } of complaints) {
    if (about === 'script') continue;
    const [name = ''] = names;
    const endsZsh = ({ program: own }: (typeof nodes)[number]) =>
      name.startsWith('=') || own === '' || RUN_BY_ZSH.test(own) || functions.has(own);
    const isNamed = ({ words }: (typeof nodes)[number]) => words.has(name);
    let found: typeof nodes = [];
    /** Steps that may have said it as well, as `cd $d`. */
    let others: typeof nodes = [];
    if (about === 'program') {
      const own = nodes.filter((one) => one.program === program);
      found = own.filter(isNamed);
      const rest = own.filter((one) => !found.includes(one));
      // After `cd a; cd a` it is the second that found nothing.
      if (/^(?:cd|pushd)$/.test(program) && found.every(({ node }) => always.has(node)))
        found = found.slice(-times);
      if (found.length === 0) found = rest.filter(({ node }) => mayName(node.words, name));
      else others = rest.filter(({ node }) => node.words.some(({ text }) => UNKNOWN.test(text)));
    } else if (about === 'pattern' || about === 'variable') {
      found = nodes.filter(about === 'pattern' ? isNamed : ({ node }) => sets(node, name));
      const [first] = found;
      // It came to the first of them, and to no other.
      if (first && always.has(first.node) && endsZsh(first)) found = [first];
    } else if (about === 'into')
      found = nodes.filter(
        ({ node, words, program: own }) =>
          isOpenedFor(node, name) ||
          own === name ||
          (/^(?:source|\.|bash|zsh)$/.test(own) && words.has(name)),
      );
    // A script says the same of a step of its own.
    const first = nodes.indexOf(found[0] as (typeof nodes)[number]);
    const isQuoted =
      MAY_BE_QUOTED.test(program) &&
      strangers.some(
        ({ one, at, from }) =>
          !found.includes(one) && (from === 'anywhere' || (at > first && always.has(one.node))),
      );
    if (found.length === 0 || found.length > times || others.length > 0 || isQuoted) {
      explained.delete(program);
      if (about !== 'program') lost = true;
      else
        for (const { node } of [...found, ...others])
          if (!fates.has(node)) fates.set(node, 'perhaps');
      continue;
    }
    for (const one of found) {
      const { node } = one;
      if (about !== 'program' || isNamed(one)) reached.add(node);
      if (about === 'pattern' || about === 'variable')
        fates.set(node, endsZsh(one) ? 'ends' : 'never');
      else fates.set(node, about === 'into' && isOpenedFor(node, name) ? 'never' : 'failed');
    }
  }
  return { fates, reached, lost, explained: [...explained] };
}

/**
 * Whether a step may print the complaint of another program: a program that nobody knows, or a log. A
 * package manager and make say when a script of theirs failed. Where they do not, one that stands
 * before the step went well, and one that hangs on the step did not run.
 */
function mayQuote(
  node: Node,
  isSaid: (by: 'script' | 'make') => boolean,
): 'anywhere' | 'behind it' | undefined {
  if (node.kind !== 'step' || (node.noWords && node.noErrors)) return undefined;
  const started = startedBy(node.words);
  if (!started) return undefined;
  const by = /^(?:npm|pnpm|yarn|bun)$/.test(started.program)
    ? 'script'
    : /^g?make$/.test(started.program) && 'make';
  if (by) return isSaid(by) ? 'anywhere' : 'behind it';
  if (ruleFor(textOf(started))) return undefined;
  const tells = mayTell(started, node, { reports: new Set(), telling: new Map() });
  return tells === 'program' || tells === 'record' ? 'anywhere' : undefined;
}

/** Whether a step gives a value to this variable. */
const sets = ({ kind, words }: Node, name: string): boolean =>
  words.some(({ text }) => ASSIGNMENT.exec(text)?.[1] === name) ||
  ((kind === 'for' || words[0]?.text === 'read') && words.some(({ text }) => text === name));

/** Whether the shell opens a file of this name before the step begins. */
const isOpenedFor = ({ outputs, input }: Node, name: string) =>
  [...outputs, ...(input ? [input] : [])].some(({ text }) => plain(text) === name);

/** Its value is not in the command, or the shell writes it otherwise. */
const UNKNOWN = new RegExp(`[${STAR}-${LOST}]|^~`);

/**
 * Whether a program that was given these words can complain of this name: of a file in a folder that
 * it was given, or of a value that the command does not tell. A script may say the same of a file of
 * its own, and then the step here is not the one that failed.
 */
const mayName = (words: readonly Word[], name: string): boolean =>
  name === '' ||
  words.some(({ text }) => {
    const path = plain(text).replace(/\/+$/, '');
    return UNKNOWN.test(text) || name.startsWith(`${path}/`) || path.startsWith(`${name}/`);
  });

/** They nearly always say so when they fail. */
const LOUD =
  /^(?:cd|pushd|popd|pwd|export|local|declare|readonly|typeset|cp|mv|rm|rmdir|mkdir|touch|ln|ls|cat|chmod|head|tail|wc|sort|uniq|cut|tee|sed|date|sleep|g?make)$/;
/** With such a word they may end badly and say nothing: `cp -n` when the file is there. */
const SILENT_WITH: Readonly<Record<string, RegExp>> = {
  cp: /^-[a-zA-Z]*[in]|^--(?:no-clobber|interactive)/,
  mv: /^-[a-zA-Z]*[in]|^--(?:no-clobber|interactive)/,
  sort: /^-C$|^--check=/,
  make: /^-[a-zA-Z]*q|^--question/,
  // A script of `sed` may end with a number of its own.
  sed: /[qQ]\d/,
};
const LOUD_GIT =
  /^(?:add|status|log|show|diff|reset|checkout|switch|restore|stash|branch|rev-parse|ls-files|mv|rm|fetch|tag)$/;

/** What Python sets a shell up with. It ends well, and when it is not there the shell says so. */
const SETS_UP = /(?:^|\/)bin\/activate$/;

/** Whether a program that was started with these words says so when it fails. */
export function complains(program: string, words: readonly string[]): boolean {
  if (/^(?:source|\.)$/.test(program)) return SETS_UP.test(words[0] ?? '');
  if (program !== 'git')
    return LOUD.test(program) && !words.some((word) => SILENT_WITH[program]?.test(word));
  // With these an end of 1 is an answer.
  const asks = words.some((word) => /^(?:--quiet|--exit-code|--check|--verify)$/.test(word));
  return LOUD_GIT.test(gitWords(words)[0] ?? '') && !asks;
}
