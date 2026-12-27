import {
  END,
  type Node,
  nodesOf,
  type Output,
  plain,
  type Script,
  VAR,
  type Word,
} from '../shell/readShell.ts';
import {
  type Filter,
  isDirect,
  type PlannedCheck,
  type Shown,
  type Started,
  startedBy,
} from './checkTable.ts';
import {
  letsNoneThrough,
  nameOfReport,
  SAYS_BESIDE,
  SAYS_NOTHING_BESIDE,
  showsLines,
} from './whoPrinted.ts';

/*
 * Where that goes which the steps of a command print. Of `npm test | tail -5` a part comes into the
 * record. Of `npm test > out.log` nothing does, until `tail -5 out.log` shows a part of it.
 */

/** Where a step prints, or where it complains. */
export interface Stream {
  shown: Shown;
  /** The programs behind it in its pipes. */
  through: readonly Filter[];
  into: readonly Target[];
}

/** What a step says, and of what it complains. */
export interface Streams {
  words: Stream;
  errors: Stream;
}

/** A file or a variable into which a step prints. */
interface Target {
  /** The last part of its path, or the variable as the reader writes it. */
  name: string;
  /** The programs before it in the pipe. */
  through: readonly Filter[];
  /** Only one step prints into it. */
  alone: boolean;
  /** It was not emptied before, so it may hold what an earlier command printed. */
  old?: true;
}

export const RECORD: Stream = { shown: 'all', through: [], into: [] };

/** Of a longer pipe nobody says what comes through. The longest that was recorded has five parts. */
const MAX_PARTS = 10;
const NOBODY_KNOWS: Filter = { program: '', words: [], alone: false };

export const least = (a: Shown, b: Shown): Shown =>
  (['none', 'later', 'cut'] as const).find((one) => one === a || one === b) ?? 'all';

export class WhereShown {
  /** Files and variables into which checks print or report. */
  reports = new Set<string>();

  private readonly command: string;
  private readonly tree: Script;
  /** Where checks print that no step has shown yet. */
  private waiting: Array<Target & { check: PlannedCheck }> = [];
  /** Files that this command emptied or removed. */
  private emptied = new Set<string>();
  private names: Record<'files' | 'written', ReadonlyMap<string, number>> | undefined;
  private variables: ReadonlyMap<string, number> | undefined;

  constructor(command: string, tree: Script) {
    this.command = command;
    this.tree = tree;
  }

  /** Where a step or a block prints. `around`: where the part of the command prints that holds it. */
  of(node: Node, around: Streams): Streams {
    let { words, errors } = around;
    if (node.joined) errors = words;
    if (node.beside) words = around.errors;
    const beside = node.outputs.filter(({ isForErrors }) => isForErrors);
    const outputs = node.outputs.filter((output) => !beside.includes(output));
    const [pass, passBeside] = [false, true].map((isForErrors) =>
      node.passes?.findLast((one) => one.isForErrors === isForErrors),
    );
    if (node.noWords)
      words = pass
        ? this.throughScript(node, pass.script, words)
        : this.intoFiles(node, outputs, words);
    // `> out.log 2>&1` names one file for both.
    if (node.noErrors)
      errors = passBeside
        ? this.throughScript(node, passBeside.script, words)
        : pass && beside.length === 0
          ? words
          : this.intoFiles(node, beside.length > 0 ? beside : outputs, errors);
    return { words, errors };
  }

  /** `> >(tee log)`: what a step prints goes through the programs in there, as through a pipe. */
  private throughScript(node: Node, { items }: Script, end: Stream): Stream {
    const [only, another] = items.map((item) => item.node);
    const parts = only?.kind === 'pipe' ? only.parts.flatMap((part) => part.items) : items;
    const nodes = parts.map((item) => item.node);
    // What it writes into a file of its own is not looked for.
    const isPlain = !another && !nodes.some(({ noWords }) => noWords);
    const [first = end] = this.ofPipe([node, ...(isPlain ? nodes : [])], end);
    return isPlain ? first : { ...first, shown: 'none' };
  }

  private intoFiles(node: Node, outputs: readonly Output[], { shown }: Stream): Stream {
    const files = outputs
      .map(({ text, adds = false }) => ({ name: nameOfReport(plain(text)), adds }))
      .filter(({ name }) => !name.startsWith('/dev/'));
    return {
      shown: least(shown, files.some(({ name }) => this.isNamedAgain(name)) ? 'later' : 'none'),
      through: [],
      into: files.map(({ name, adds }) => this.file(name, [], isOneStep(node), adds)),
    };
  }

  private file(name: string, through: readonly Filter[], isAlone: boolean, adds: boolean): Target {
    if (!adds) this.emptied.add(name);
    const target = this.target(name, through, isAlone);
    return this.emptied.has(name) ? target : { ...target, old: true };
  }

  /** Plans a step that never ran, which left all files as they were. */
  aside(plan: () => void): void {
    const { waiting, reports, emptied } = this;
    this.waiting = [...waiting];
    this.reports = new Set(reports);
    this.emptied = new Set(emptied);
    plan();
    Object.assign(this, { waiting, reports, emptied });
  }

  /** A variable has another value from here on, and a file that is named by it is another file. */
  renew(name: string | undefined): void {
    if (name === undefined) return;
    const isOther = (known: string) => !known.includes(`${VAR}${name}${END}`);
    this.waiting = this.waiting.filter((one) => isOther(one.name));
    this.reports = new Set([...this.reports].filter(isOther));
    this.emptied = new Set([...this.emptied].filter(isOther));
  }

  /** Where each part of a pipe prints. `end`: where the last one does. */
  ofPipe(nodes: readonly Node[], end: Stream): Stream[] {
    const filters = nodes.length > MAX_PARTS ? [] : nodes.map(filterOf);
    return nodes.map((_, index) => {
      if (index === nodes.length - 1) return end;
      let alone = true;
      const behind = filters.slice(index + 1).map((filter, i) => {
        alone &&= isOneStep(nodes[index + i]);
        return { ...filter, alone };
      });
      return this.through(behind.length > 0 ? behind : [NOBODY_KNOWS], end);
    });
  }

  private through(behind: readonly Filter[], end: Stream): Stream {
    const files = behind.flatMap(({ program, words, alone }, i) =>
      program === 'tee'
        ? words
            .filter((word) => !word.startsWith('-'))
            .map((word) =>
              this.file(nameOfReport(word), behind.slice(0, i), alone, words.includes('-a')),
            )
        : [],
    );
    // Only these let every line through, and each where it stood.
    const isWhole = behind.every(
      ({ program, words }) => program === 'tee' || (program === 'cat' && words.length === 0),
    );
    const shown = behind.some(letsNoneThrough)
      ? 'none'
      : isWhole
        ? end.shown
        : least(end.shown, 'cut');
    const isLater = shown === 'none' && files.some(({ name }) => this.isNamedAgain(name));
    return {
      shown: isLater ? 'later' : shown,
      through: [...behind, ...end.through],
      into: [
        ...files,
        ...end.into.map((one) => ({ ...one, through: [...behind, ...one.through] })),
      ],
    };
  }

  /** Where the steps in the `$( )` of a step print. `name`: the variable that takes only that. */
  ofValue(inner: Script, name: string | undefined): Stream {
    if (name === undefined) return { shown: 'later', through: [], into: [] };
    const target = { name: `${VAR}${name}${END}`, through: [], alone: isOneStep(inner.items) };
    return {
      shown: this.isNamedAgain(name) ? 'later' : 'none',
      through: [],
      into: [target],
    };
  }

  /** Notes where the result of a check goes that prints there. */
  note(check: PlannedCheck, words: readonly Word[], streams: Streams): void {
    const { shown, through, into } = streamOf(check, streams);
    check.shown = shown;
    if (streams.words.shown === 'none') check.wordsHidden = true;
    if (through.length > 0) check.through = through;
    if (isMuted(check, streams)) check.muted = true;
    // What stands in an old file may be of another run, so a step that shows it tells for itself.
    if (shown === 'later')
      this.waiting.push(...into.filter(({ old }) => !old).map((one) => ({ ...one, check })));
    for (const { name, old } of [...streams.words.into, ...streams.errors.into])
      if (!old) this.reports.add(name);
    for (const name of reportsOf(words)) this.reports.add(name);
  }

  /** The checks whose file or variable a step shows, in the order in which it does. */
  show({ input }: Node, { program, args }: Started, { words }: Streams): PlannedCheck[] {
    if (program === 'rm') for (const { text } of args) this.emptied.add(nameOfReport(plain(text)));
    const isEcho = /^(?:echo|printf|print)$/.test(program);
    if (words.shown === 'later' || !(isEcho || showsLines(program))) return [];
    const namesOf = ({ text }: Word) =>
      isEcho ? (text.match(VARIABLES) ?? []) : [nameOfReport(plain(text))];
    const names = new Set([...args, ...(input ? [input] : [])].flatMap(namesOf));
    const shown = [...names].flatMap((name) => this.waiting.filter((one) => one.name === name));
    // In a loop each round prints into it anew. Of several files `grep` names each before its lines.
    const isInOrder = isEcho || /^(?:cat|tail|head)$/.test(program);
    if (shown.some(({ check }) => check.again) || (shown.length > 1 && !isInOrder)) return [];
    const rest = args.flatMap((word) =>
      shown.some(({ name }) => namesOf(word).includes(name)) ? [] : plain(word.text),
    );
    for (const { check, alone, through, name } of shown) {
      // `echo "a: $a"` puts its own words into the first line.
      const isBare = args.some(({ text }) => text === name);
      const filter: Filter = !isEcho
        ? { program, words: rest, alone }
        : isBare
          ? { program: 'cat', words: [], alone }
          : NOBODY_KNOWS;
      if (letsNoneThrough(filter)) return [];
      check.through = [...through, filter, ...words.through];
      check.shown = 'cut';
      check.elsewhere = true;
    }
    this.waiting = this.waiting.filter((one) => !shown.some(({ check }) => check === one.check));
    return shown.map(({ check }) => check);
  }

  private target(name: string, through: readonly Filter[], isAlone: boolean): Target {
    return { name, through, alone: isAlone && this.namesIn().written.get(name) === 1 };
  }

  /** Whether the command names a file or a variable a second time, so that a step may show it. */
  private isNamedAgain(name: string): boolean {
    if (!/\W/.test(name)) {
      this.variables ??= countOf(this.text().match(/[A-Za-z_]\w*/g) ?? []);
      if ((this.variables.get(name) ?? 0) > 1) return true;
    }
    const file = asWritten(name.slice(name.lastIndexOf('/') + 1));
    return (this.namesIn().files.get(file) ?? 0) > 1;
  }

  /** The command, and behind it what the rounds of a loop name that was written out. */
  private text(): string {
    const rounds = [...nodesOf(this.tree)].flatMap(({ round, words, outputs }) =>
      round ? [...words, ...outputs].map(({ raw }) => raw) : [],
    );
    return asWritten([this.command, ...rounds].join('\n'));
  }

  /** How often each name stands in the command, and how many steps print into it. */
  private namesIn() {
    if (this.names) return this.names;
    const targets = [...nodesOf(this.tree)].flatMap(({ words, outputs }) =>
      words[0]?.text === 'tee' ? [...outputs, ...words.slice(1)] : outputs,
    );
    this.names = {
      files: countOf(this.text().match(NAMES) ?? []),
      written: countOf(targets.map(({ text }) => nameOfReport(plain(text)))),
    };
    return this.names;
  }
}

/** The names in a text, each part of a path for itself. */
const NAMES = /[^\s"'`/;|&<>(){}=]+/g;

const VARIABLES = new RegExp(`${VAR}[^${END}]*${END}`, 'g');
/**
 * `${name}` as `$name`, because one step may write it so and the next one otherwise. So is a variable
 * as the reader of the shell marks it.
 */
const asWritten = (text: string) =>
  text.replace(/\$\{(\w+)\}/g, '$$$1').replace(VARIABLES, (name) => `$${name.slice(1, -1)}`);

function countOf(names: readonly string[]): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const name of names) out.set(name, (out.get(name) ?? 0) + 1);
  return out;
}

/** Whether only one step prints there. Of a pipe that is the last one. */
function isOneStep(part: Node | Script['items'] | undefined): boolean {
  if (!part) return false;
  if (Array.isArray(part)) return part.length === 1 && isOneStep(part[0]?.node);
  const { kind, parts } = part;
  return (
    kind === 'step' || ((parts.length === 1 || kind === 'pipe') && isOneStep(parts.at(-1)?.items))
  );
}

/** A part of a pipe, as what it lets through of the part before it. */
function filterOf({ kind, words }: Node): Omit<Filter, 'alone'> {
  const { program = '', args = [] } = (kind === 'step' && startedBy(words)) || {};
  return {
    program: program.slice(program.lastIndexOf('/') + 1),
    words: args.map(({ text }) => plain(text)),
  };
}

/** Where the result of a check goes, which is only a part of what it prints. */
function streamOf(check: PlannedCheck, { words, errors }: Streams): Stream {
  if (SAYS_BESIDE.test(check.runner)) return errors;
  if (SAYS_NOTHING_BESIDE.test(check.runner)) return words;
  if (words.shown !== 'none')
    // Without its complaints an output is only a part.
    return { ...words, shown: least(words.shown, errors.shown === 'all' ? 'all' : 'cut') };
  // Which runner a script starts is not known, and some print their result beside the words.
  const isHidden = isDirect(check) || errors.shown === 'none';
  return isHidden ? words : { ...errors, shown: least(errors.shown, 'cut') };
}

/** Whether the words of a check are shown, and what it complains of went somewhere else. */
const isMuted = ({ runner }: PlannedCheck, { words, errors }: Streams) =>
  !SAYS_BESIDE.test(runner) &&
  !SAYS_NOTHING_BESIDE.test(runner) &&
  words.shown !== 'none' &&
  /^(?:none|later)$/.test(errors.shown) &&
  !errors.into.some(({ name }) => words.into.some((one) => one.name === name));

/** Options of runners that name a file for the report. */
const REPORT =
  /^--?(?:outputFile(?:\.\w+)?|output-file|junit-?xml|coverprofile|cpuprofile|memprofile|report-file|o)(?:=(.+))?$/i;

function* reportsOf(words: readonly Word[]): Generator<string> {
  for (const [index, { text }] of words.entries()) {
    const [all, inline] = REPORT.exec(plain(text)) ?? [];
    const next = words[index + 1];
    if (all && (inline || next)) yield nameOfReport(inline ?? plain(next?.text ?? ''));
  }
}
