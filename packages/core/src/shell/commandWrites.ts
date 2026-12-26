import type { FileChangeKind } from '@salidium/protocol';
import { maskHeredocs } from '../heredocs.ts';
import { isWithinFolder, pathBelow } from '../verification/folders.ts';
import {
  BUILT,
  type GitSource,
  type Leaves,
  type MakesAgain,
  makerOf,
  makesOf,
  type Shows,
} from './makesAgain.ts';
import { moduleName, runsUnread, scriptName } from './programsOfTheProject.ts';
import { spend } from './readingSteps.ts';
import { looksLikeFile, type ScriptLanguage, scriptWrites } from './scriptWrites.ts';

/**
 * Which files a command changes, read from its words. Agents edit with `sed`, here-documents and
 * short scripts as often as with an edit tool, and no record says what those wrote.
 */

export interface CommandWrite {
  /** Absolute where the folder is known. A glob stands as it was written. */
  path: string;
  change: FileChangeKind;
  movedFrom?: string;
  /** What a move or a removal calls the file that goes, when that is not its path. */
  named?: string;
  /** Steps before that already move, remove or write it. `rm a; rm a` tries it twice. */
  tries?: Array<Pick<CommandWrite, 'place' | 'named'>>;
  /** Where in the command it stands, to tell a check before it from one after it. */
  place: number;
  /** It runs only when all steps since this place passed (`npm test && cp a b`). */
  needs?: number;
  /** A move or a removal that may not have happened: in a branch, behind `||`, with `-n`. */
  maybe?: true;
  /** The command holds all of its text, so the agent made it. */
  whole?: true;
  /** What goes is called `src/[ab].ts` without quotes: other files, unless one has that name. */
  pattern?: true;
  /** Git took it away itself, so what is staged does not hold it any more. */
  staged?: true;
  /** It is only told of a file that the session knows: of others it is nobody's work. */
  aside?: true;
  /** The step changes a file that is there, as `sed -i` does, and makes none. */
  edits?: true;
  /** That the step passed does not show that the file is there. */
  unproven?: true;
  /** The command made the file itself before it moved it here, so nobody ever had its old name. */
  fresh?: true;
  /** `mv a.ts tmp`: the folder can be the new name of the file as well. */
  guess?: true;
  /** Its name in the folder for temporary files that it went to, or that it comes from. */
  into?: string;
  outOf?: string;
  /** Set where the state tells it: that the step passed does not prove what became of the file. */
  doubtful?: true;
  /** Set there too: it did not happen. */
  failed?: true;
}

export interface UnreadWrite {
  /** The program, as `prettier --write`. Never the text of a script. */
  what: string;
  place: number;
  needs?: number;
  /** A generator, a build or a script of the project: what it does is not in the words at all. */
  guess?: true;
}

export interface CommandWrites {
  files: CommandWrite[];
  /** Steps that write, but whose files the words do not name. */
  unread: UnreadWrite[];
  /** Steps that can make a file again that went, though they do not name it. */
  makes?: MakesAgain[];
  leaves?: Leaves[];
  shows?: Shows[];
  /** All steps, when it depends on them which file is moved, removed or written. */
  steps?: CommandStep[];
}

/** A step of a command: what tells from the output and the exit code how it went. */
export interface CommandStep {
  /** The place that a write of this step has. */
  place: number;
  /** What joins it to the step before it. */
  joint: string;
  /**
   * The groups that end or begin before it: `)` ends one, `(` is a shell of its own, `{` runs once,
   * and `?` stands for a branch or a loop, which may not run.
   */
  groups: string;
  /** Of Git with its command, as `git rm`. Empty when there is only the end of a group. */
  program: string;
  /** Its words and the files it prints into, with the values of variables. */
  words: string[];
  /** Not all of its words are known. */
  unknown?: true;
  /** It may pass without having moved or removed what its words name, as `mv -n`. */
  maybe?: true;
  /** It stands behind `!`. */
  not?: true;
  /** What it complains of goes to a file or into a pipe, or nobody waits for it. */
  mute?: true;
}

const MAX_COMMAND = 400_000;
const MAX_FILES = 200;
const MAX_UNREAD = 20;
const MAX_MAKES = 40;
const MAX_LEAVES = 200;
/** A longer command is not judged by its steps. A loop over many files names them in each step. */
const MAX_STEPS = 300;
const MAX_NAMES = 2000;
const MAX_DEPTH = 3;
const MAX_WORD = 100_000;

/*
 * A word keeps what the shell would still replace as a mark, so a `*` in quotes stays a letter.
 * These code points are for private use and stand in no command.
 */
const mark = (n: number) => String.fromCharCode(0xe010 + n);
const STAR = mark(0);
const OPEN = mark(1);
const COMMA = mark(2);
const CLOSE = mark(3);
const VAR = mark(4);
const END = mark(5);
const LOST = mark(6);
const SET = mark(7);
const BARE = mark(8);

const TO_EXPAND = new RegExp(`[${LOST}${VAR}${BARE}${OPEN}]`);
const MARKS = new RegExp(`[${STAR}${SET}${OPEN}${CLOSE}${COMMA}]`);

interface Word {
  text: string;
  place: number;
}

interface Step {
  words: Word[];
  /** Targets of `>` and its like. */
  outputs: Word[];
  place: number;
  /** What stands before it. */
  joint: string;
  /** Brackets opened and closed just before it. */
  opened: number;
  closed: number;
  isMute: boolean;
  /** What stands in `$(...)` and moves or removes something. */
  inner: string[];
}

const TEMPORARY = '/tmp/_';

/** What `$(...)` gives where that is plain, as a word. */
function substituted(script: string): string {
  const text = script.trim();
  if (/^mktemp\b/.test(text)) return TEMPORARY;
  if (/^git rev-parse --show-toplevel$/.test(text)) return `${VAR}TOP${END}`;
  if (text === 'pwd') return `${VAR}PWD${END}`;
  return LOST;
}

const SPECIAL: Readonly<Record<string, string | undefined>> = {
  '*': STAR,
  '?': STAR,
  '[': SET,
  '{': OPEN,
  '}': CLOSE,
  ',': COMMA,
};
const LETTERS = /[\w./:=@%+~^!-]+/y;
const BLANK = /[^\S\n]+/y;
const QUOTED = /[^"\\$]+/y;

/** Blanks the text of each here-document. Lengths and places stay. */
function withoutDocuments(command: string, found?: (text: string, place: number) => void): string {
  return maskHeredocs(command, (whole, at) => {
    const opener = /^<<-?\s*(['"]?)\w+\1/.exec(whole)?.[0] ?? '';
    const first = whole.indexOf('\n');
    if (first < 0) return whole;
    found?.(whole.slice(first + 1, Math.max(first + 1, whole.lastIndexOf('\n'))), at);
    return (
      ' '.repeat(opener.length) +
      whole.slice(opener.length, first + 1) +
      ' '.repeat(whole.length - first - 1)
    );
  });
}

/** Splits a command whose here-documents are blanked into steps. Lengths and places stay. */
function steps(command: string): Step[] {
  spend(command.length);
  const out: Step[] = [];
  let words: Word[] = [];
  let outputs: Word[] = [];
  let text = '';
  let begun = -1;
  let start = -1;
  let redirect: 'out' | 'drop' | undefined;
  let joint = '';
  let opened = 0;
  let closed = 0;
  let prints: 'out' | 'away' = 'out';
  let complains: 'out' | 'along' | 'away' = 'out';
  let inner: string[] = [];
  const begin = (at: number) => {
    if (begun < 0) begun = at;
    if (start < 0) start = at;
  };
  const endWord = () => {
    if (begun >= 0) {
      if (redirect === 'out') outputs.push({ text, place: begun });
      else if (redirect === undefined) words.push({ text, place: begun });
      redirect = undefined;
    }
    text = '';
    begun = -1;
  };
  const endStep = (next: string) => {
    endWord();
    redirect = undefined;
    if (start >= 0) {
      const isPiped = next === '|&' || (complains === 'along' && next === '|');
      const isMute = complains === 'away' || isPiped;
      const isBare = words.length + outputs.length === 0;
      const place = (isBare ? out.at(-1)?.place : undefined) ?? start;
      out.push({ words, outputs, place, joint, opened, closed, isMute, inner });
      joint = next === '|&' ? '|' : next;
      opened = 0;
      closed = 0;
    } else if (next && next !== '\n') joint = next;
    words = [];
    outputs = [];
    inner = [];
    start = -1;
    prints = 'out';
    complains = 'out';
  };
  let at = 0;
  const ofScript = (script: string) => {
    if (/\b(?:rm|mv|unlink)\b/.test(script)) inner.push(script);
    return substituted(script);
  };
  /** `$name`, `${name}`, `$(...)` and what the shell puts there, or nothing when it is a plain `$`. */
  const variable = (sign = VAR): boolean => {
    const rest = /\$(?:([A-Za-z_]\w*|[0-9@*#?])|\{([A-Za-z_]\w*)\}|(\{))/y;
    rest.lastIndex = at;
    const m = rest.exec(command);
    if (m) {
      if (m[3]) {
        const end = command.indexOf('}', at);
        text += LOST;
        at = end < 0 ? command.length : end + 1;
      } else {
        text += `${sign}${m[1] ?? m[2]}${END}`;
        at += m[0].length;
      }
      return true;
    }
    if (command[at + 1] === '(') {
      const end = closing(command, at + 1);
      text += ofScript(command.slice(at + 2, end));
      at = end + 1;
      return true;
    }
    return false;
  };
  while (at < command.length) {
    const char = command[at] ?? '';
    const next = command[at + 1] ?? '';
    const compared =
      next === char && begun < 0 && (char === '(' || char === '[') ? comparison(command, at) : 0;
    if (char === ' ' || char === '\t' || char === '\r') {
      endWord();
      BLANK.lastIndex = at;
      at += BLANK.exec(command)?.[0].length ?? 1;
    } else if (char === '\\') {
      if (next === '\n') at += 2;
      else {
        begin(at);
        text += next;
        at += 2;
      }
    } else if (char === "'") {
      begin(at);
      const end = command.indexOf("'", at + 1);
      text += command.slice(at + 1, end < 0 ? command.length : end);
      at = end < 0 ? command.length : end + 1;
    } else if (char === '"') {
      begin(at);
      at += 1;
      while (at < command.length && command[at] !== '"') {
        if (command[at] === '\\') {
          const escaped = command[at + 1] ?? '';
          text += /[$`"\\\n]/.test(escaped) ? escaped : `\\${escaped}`;
          at += 2;
        } else if (command[at] === '$' && variable()) continue;
        else {
          QUOTED.lastIndex = at;
          const run = QUOTED.exec(command)?.[0] ?? command[at] ?? '';
          text += run;
          at += run.length;
        }
      }
      at += 1;
    } else if (char === '$') {
      begin(at);
      if (!variable(BARE)) {
        text += char;
        at += 1;
      }
    } else if (char === '`') {
      begin(at);
      const end = command.indexOf('`', at + 1);
      text += ofScript(command.slice(at + 1, end < 0 ? command.length : end));
      at = end < 0 ? command.length : end + 1;
    } else if (char === '#' && begun < 0) {
      const end = command.indexOf('\n', at);
      at = end < 0 ? command.length : end;
    } else if (char === '\n' || char === ';') {
      endStep(char);
      at += 1;
    } else if (char === '&' && next === '>') {
      endWord();
      begin(at);
      begun = -1;
      redirect = 'out';
      prints = 'away';
      complains = 'away';
      at += command[at + 2] === '>' ? 3 : 2;
    } else if (char === '&' || char === '|') {
      const joined = next === char || (char === '|' && next === '&') ? char + next : char;
      endStep(joined);
      at += joined.length;
    } else if (compared > 0) {
      // What is compared in `[[ a > b ]]` and `(( 3 > 2 ))` is no file.
      begin(at);
      text = 'test';
      at = compared;
    } else if (char === '(') {
      const empty = /\(\s*\)/y;
      empty.lastIndex = at;
      // `name() {` is a function; anything else is a shell of its own.
      if (start >= 0 && empty.test(command)) {
        endWord();
        words = [{ text: 'function', place: start }, ...words.slice(-1)];
        at = empty.lastIndex;
      } else {
        endStep('');
        opened += 1;
        at += 1;
      }
    } else if (char === ')') {
      endStep('');
      closed += 1;
      at += 1;
    } else if (char === '<') {
      endWord();
      redirect = 'drop';
      at += command.startsWith('<<<', at) ? 3 : next === '(' ? 1 : 1;
      if (next === '(') {
        at = closing(command, at) + 1;
        redirect = undefined;
      }
    } else if (char === '>') {
      // `2>` belongs to the redirection, and `>&2` names no file.
      const from = /^\d$/.test(text) ? text : '1';
      if (/^\d$/.test(text)) {
        text = '';
        begun = -1;
      }
      endWord();
      if (start < 0) start = at;
      at += 1;
      if (command[at] === '(') {
        at = closing(command, at) + 1;
        continue;
      }
      while (command[at] === '>' || command[at] === '|') at += 1;
      const to = command[at] === '&' ? (command[at + 1] ?? '') : '';
      redirect = /[\d-]/.test(to) ? 'drop' : 'out';
      if (to) at += 1;
      if (from === '2') complains = to === '1' && prints === 'out' ? 'along' : 'away';
      else if (from === '1' && to !== '2') prints = 'away';
      if (redirect === 'out' && to) complains = 'away';
    } else {
      begin(at);
      const special = SPECIAL[char];
      if (special) {
        text += special;
        at += 1;
      } else {
        // Letters come in runs, and most of a command is letters.
        LETTERS.lastIndex = at;
        const run = LETTERS.exec(command)?.[0] ?? char;
        text += run;
        at += run.length;
      }
    }
  }
  endStep('');
  // The code of the command is not that of what goes on behind it.
  if (joint === '&') {
    const place = out.at(-1)?.place ?? 0;
    out.push({ words: [], outputs: [], place, joint, opened, closed, isMute: false, inner });
  }
  return out;
}

/** Where the `[[ ... ]]` or `(( ... ))` that begins here ends, or 0 when it is something else. */
function comparison(command: string, open: number): number {
  spend(MAX_COMPARISON);
  const text = command.slice(open, open + MAX_COMPARISON);
  if (text.startsWith('[')) {
    const whole = /^\[\[\s(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^'"\\])*?\s\]\](?=[\s;&|)]|$)/;
    return open + (whole.exec(text)?.[0].length ?? -open);
  }
  // `((cd a; make); ls)` is a shell in a shell.
  const end = closing(text, 0);
  return end < text.length && closing(text, 1) === end - 1 ? open + end + 1 : 0;
}
const MAX_COMPARISON = 1000;

/** The place of the bracket that closes the one at `open`, past quotes. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    const char = text[at];
    if (char === '\\') at += 1;
    else if (char === "'") {
      const end = text.indexOf("'", at + 1);
      if (end < 0) return text.length;
      at = end;
    } else if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return text.length;
}

type Variables = Map<string, string[] | undefined>;

/** The words a word can stand for, or nothing when it holds a value the command does not say. */
function expand(word: string, variables: Variables): string[] | undefined {
  // A long word is a script or a text, and no list of names to spell out.
  if (word.length > 4000 && (word.includes(VAR) || word.includes(OPEN))) return undefined;
  if (!TO_EXPAND.test(word)) return [word];
  let out = [''];
  let at = 0;
  const put = (values: string[]) => {
    spend(out.length * values.length);
    const next: string[] = [];
    for (const a of out)
      for (const b of values)
        if (next.length < MAX_FILES && a.length + b.length < MAX_WORD) next.push(a + b);
    out = next;
  };
  while (at < word.length) {
    const char = word[at] ?? '';
    if (char === LOST) return undefined;
    if (char === VAR || char === BARE) {
      const end = word.indexOf(END, at);
      const values = variables.get(word.slice(at + 1, end));
      // Without quotes one shell takes `a b` for two names, and another for one.
      if (!values || (char === BARE && values.some((value) => /\s/.test(value)))) return undefined;
      put(values);
      at = end + 1;
      continue;
    }
    if (char === OPEN) {
      const end = word.indexOf(CLOSE, at);
      const inner = end < 0 ? '' : word.slice(at + 1, end);
      if (inner.includes(COMMA) && !inner.includes(OPEN)) {
        const values = inner.split(COMMA).map((part) => expand(part, variables));
        if (values.some((value) => value === undefined)) return undefined;
        put(values.flatMap((value) => value ?? []));
        at = end + 1;
        continue;
      }
    }
    let end = at + 1;
    while (end < word.length && ![LOST, VAR, BARE, OPEN].includes(word[end] ?? '')) end += 1;
    put([word.slice(at, end)]);
    at = end;
  }
  return out;
}

/** Puts the shell's own marks back as they were written. */
function plain(text: string): string {
  if (!MARKS.test(text)) return text;
  return text
    .replaceAll(STAR, '*')
    .replaceAll(SET, '[')
    .replaceAll(OPEN, '{')
    .replaceAll(CLOSE, '}')
    .replaceAll(COMMA, ',');
}

const KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'time']);
/** Programs that run the one after them, with the options of theirs that take a value. */
const PREFIXES: Readonly<Record<string, string>> = {
  sudo: '-u -g',
  env: '-u -C',
  command: '',
  builtin: '',
  exec: '-a',
  nohup: '',
  nice: '-n',
  time: '',
  timeout: '-k -s',
  gtimeout: '-k -s',
  npx: '-p --package',
  bunx: '',
  shx: '',
  caffeinate: '-t -w',
};
const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=/;
const SHELL = /^(?:ba|z|da|k)?sh$/;

const FORMATTERS: ReadonlyArray<[program: RegExp, writes: RegExp]> = [
  [/^prettier$/, /^(?:--write|-w)$/],
  [
    /^(?:eslint|stylelint|oxlint|markdownlint|rubocop|tslint)$/,
    /^(?:--fix|--fix-type|-a|-A|--autocorrect)$/,
  ],
  [/^biome$/, /^(?:--write|--fix|--apply|--apply-unsafe)$/],
  [/^(?:gofmt|goimports|shfmt)$/, /^-w$/],
  [/^ruff$/, /^(?:--fix|format)$/],
  [/^(?:black|isort|autopep8|rustfmt|swiftformat)$/, /^/],
  [/^(?:vitest|jest|playwright)$/, /^(?:-u|--update|--updateSnapshot|--update-snapshots)$/],
  [/^cargo$/, /^(?:fmt|fix|add|remove)$/],
  [/^go$/, /^(?:fmt|get)$/],
  [
    /^(?:npm|pnpm|yarn|bun)$/,
    /^(?:install|i|add|remove|rm|uninstall|update|up|upgrade|version|dedupe)$/,
  ],
  [/^(?:tar|bsdtar)$/, /^-?[a-zA-Z]*x[a-zA-Z]*$/],
  [/^unzip$/, /^/],
  [/^rsync$/, /^/],
];
const ONLY_LOOKS =
  /^(?:--check|--diff|--dry-run|-l|--list-different|--help|-h|--version|--frozen-lockfile)$/;
/** Folders a build or an install makes. Their files are nobody's work. */
const GENERATED =
  /(?:^|\/)(?:node_modules|\.git|dist|build|out|target|coverage|\.next|\.nuxt|\.cache|\.turbo|__pycache__|\.pytest_cache|\.venv|venv|test-results|playwright-report)(?:\/|$)|\.pyc$|\.DS_Store$/;

const SHOWS: Readonly<Record<string, Shows['how']>> = {
  commit: 'kept',
  ...{ merge: 'merged', pull: 'merged', 'cherry-pick': 'merged', revert: 'merged' },
  ...{ checkout: 'switched', switch: 'switched', reset: 'switched' },
  // Behind what it takes out of a stash Git prints the status.
  ...{ status: 'now', 'stash pop': 'now', 'stash apply': 'now', 'stash branch': 'now' },
};
/** With these every other step of Git lists files in the same words. */
const COMPARES = /^--(?:name-status|summary)$/;

/** A word that can write, or a redirection to a file. Most commands of an agent only look. */
const MAY_WRITE =
  />(?!\s*(?:&\d|\/dev\/null))|(?:^|[\n;&|(][ \t]*)[\w./-]+\.(?:sh|bash|py|rb|pl|js|mjs|cjs|ts)\b|\b(?:generate|codegen|uv|poetry|pipenv|alembic|rimraf|del|trash|shx|gh|expo|turbo|nx|lerna|mvnw?|bazel|cmake|ninja|meson|sbt|swift|xcodebuild|orval|buf|kubb|vite|next|nuxt|astro|pytest|pod|bundler?|composer|docker|g?make|just|rake|task|gradlew?|rails|dotnet|prisma|protoc|sed|tee|perl|ruby|awk|mv|cp|rm|unlink|mkdir|rmdir|touch|truncate|install|dd|curl|wget|xargs|find|patch|apply_?patch|git|python[\d.]*|node|bun|deno|tsx|ts-node|sh|bash|zsh|dash|ksh|prettier|eslint|stylelint|oxlint|markdownlint|rubocop|tslint|biome|gofmt|goimports|shfmt|ruff|black|isort|autopep8|rustfmt|swiftformat|vitest|jest|playwright|cargo|go|npm|pnpm|yarn|tar|bsdtar|unzip|rsync)\b/;

/**
 * `strayed`: where a `cd` did not lead to its folder, or where nobody knows. The steps behind it ran
 * where the command stood before, or in a folder that is not known.
 */
export function commandWrites(
  command: string,
  from?: string,
  strayed: Strayed = new Map(),
): CommandWrites {
  // A command that does no more than link is only told of a file that the session knows.
  const onlyLinks = !MAY_WRITE.test(command);
  if (onlyLinks && !/\bln\b/.test(command)) return { files: [], unread: [] };
  if (command.length > MAX_COMMAND) {
    const place = 0;
    return {
      files: [],
      unread: [{ what: 'a very long command', place }],
      makes: [{ by: 'any', place }],
    };
  }
  const reader = new Reading(from || undefined, strayed);
  reader.read(command, 0, from || undefined, 0);
  const files: CommandWrite[] = [];
  const found = [...reader.earlier, ...reader.files.values()].sort((a, b) => a.place - b.place);
  // `src/*.js` is not a file, and how many it stood for is not known.
  for (const write of found) {
    if (!write.path.includes('*')) files.push(onlyLinks ? { ...write, aside: true } : write);
    else if (reader.unread.length < MAX_UNREAD) {
      const { place, needs } = write;
      const name =
        from && isWithinFolder(from, write.path) ? pathBelow(from, write.path) : write.path;
      reader.unread.push({
        what: `a command on ${name}`,
        place,
        ...(needs === undefined ? {} : { needs }),
      });
    }
  }
  const { steps } = reader;
  const unread = onlyLinks ? [] : reader.unread;
  const more = {
    ...(reader.makes.length > 0 ? { makes: reader.makes } : {}),
    ...(reader.leaves.length > 0 ? { leaves: reader.leaves } : {}),
    ...(reader.shows.length > 0 ? { shows: reader.shows } : {}),
  };
  const depends =
    canBeJudged(reader) &&
    files.some(
      ({ change, movedFrom }) =>
        movedFrom || change === 'delete' || steps.some(({ program }) => GOES.test(program)),
    );
  if (depends) return { files, unread, ...more, steps };
  // Steps that nobody can judge are not kept, so where else a file was written is of no use.
  const kept = canBeJudged(reader) ? files : files.map(({ tries, ...write }) => write);
  return { files: kept, unread, ...more };
}

const canBeJudged = ({ steps, names }: Reading) => steps.length <= MAX_STEPS && names <= MAX_NAMES;

/** All steps of a command and what they show, for a question that its files do not raise. */
export function stepsOf(
  command: string,
  from?: string,
): Pick<CommandWrites, 'steps' | 'shows'> | undefined {
  if (command.length > MAX_COMMAND) return undefined;
  const reader = new Reading(from || undefined, new Map());
  reader.read(command, 0, from || undefined, 0);
  const { steps, shows } = reader;
  return canBeJudged(reader) ? { steps, shows } : undefined;
}

/** Steps that did not lead to the folder they name, for sure or perhaps. */
export type Strayed = ReadonlyMap<number, 'no' | 'open'>;

/** Leads the rest of the command to another folder. */
export const GOES = /^(?:cd|pushd|popd)$/;

export const stopsOnError = ({ program, words }: CommandStep) =>
  program === 'set' && words.some((word) => /^-[a-zA-Z]*e|^errexit$/.test(word));

const BLOCK_BEGINS = new Set(['if', 'for', 'while', 'until', 'case', 'select', OPEN]);
const BLOCK_ENDS = new Set(['fi', 'done', 'esac', CLOSE]);

/** Blanks the body of each function that the command defines and never calls. Places stay. */
function withoutUncalled(text: string): string {
  if (!/\)\s*\{/.test(text)) return text;
  const trapped = new Set([...text.matchAll(/\btrap\s+["']?([\w-]+)/g)].map(([, name]) => name));
  const defined = /(?<=^|[\n;&|])[ \t]*(?:function\s+)?([\w-]{1,80})[ \t]*\([ \t]*\)\s*\{/g;
  let out = '';
  let copied = 0;
  let at = 0;
  let quote = '';
  for (const found of text.matchAll(defined)) {
    if (found.index < copied) continue;
    // A script in quotes has functions of its own language.
    for (; at < found.index; at += 1) {
      const char = text[at] ?? '';
      if (char === '\\' && quote !== "'") at += 1;
      else if (quote) quote = char === quote ? '' : quote;
      else if (char === '"' || char === "'") quote = char;
    }
    if (quote) continue;
    const begin = found.index + found[0].length;
    const line = text.slice(begin, (text.indexOf('\n', begin) + 1 || text.length + 1) - 1);
    const short = line.search(/[;\s]\}(?=[\s;&|)]|$)/);
    const long = text.indexOf('\n}', begin);
    const end = short >= 0 ? begin + short + 1 : long + 1;
    if (end === 0 || trapped.has(found[1])) continue;
    spend(text.length);
    const called = new RegExp(
      `(?:^|[\\n;&|({]|\\b(?:then|do|else|if|while)\\s)\\s*${found[1]}(?=[\\s;&|)]|$)(?!\\s*\\()`,
    );
    if (called.test(text.slice(0, found.index)) || called.test(text.slice(end + 1))) continue;
    out += text.slice(copied, begin) + text.slice(begin, end).replace(/[^\n]/g, ' ');
    copied = end;
  }
  return out + text.slice(copied);
}

/** A group that is open, with the first of its steps and what holds again behind a bracket. */
interface Group {
  sign: string;
  first: number;
  here: string | null | undefined;
  isUnsure: boolean;
  list: List;
}

/** Steps that go together with `&&`, `||` or `|`: the first of them, and where it began. */
interface List {
  first: number;
  here: string | null | undefined;
}

/** What is known of a write beside its file. */
type More = Pick<CommandWrite, 'aside' | 'edits' | 'unproven' | 'guess' | 'into' | 'outOf'>;
/** It passes also when the file is not there. */
const PASSES_WITHOUT: More = { edits: true, unproven: true };

class Reading {
  readonly files = new Map<string, CommandWrite>();
  /** Moves and removals of a name that comes once more: `mv a b; mv b c`, `rm a; cp b a`. */
  readonly earlier: CommandWrite[] = [];
  readonly unread: UnreadWrite[] = [];
  readonly makes: MakesAgain[] = [];
  readonly shows: Shows[] = [];
  readonly leaves: Leaves[] = [];
  readonly steps: CommandStep[] = [];
  /** How many names all steps have. */
  names = 0;
  readonly #from: string | undefined;
  /** Scripts the command wrote itself, by the path it gave them. */
  readonly #scripts = new Map<string, string>();
  readonly #variables: Variables = new Map();
  /** What the command defines itself. `rm() { echo "$@"; }` removes nothing. */
  readonly #functions = new Set<string>();
  #here: string | null | undefined;
  /** Where it stood before the last `cd`, and before each `pushd`. */
  #before: string | null | undefined = null;
  readonly #left: Array<string | null | undefined> = [];
  readonly #strayed: Strayed;
  /** A `cd` before may have failed. What waits for it with `&&` runs only when it did not. */
  #isUnsure = false;
  #place = 0;
  #needs: number | undefined;
  #maybe = false;
  #noted: CommandStep = { place: 0, joint: '', groups: '', program: '', words: [] };
  /** The step of the command whose own script is read. */
  #outer: CommandStep | undefined;

  constructor(from: string | undefined, strayed: Strayed) {
    this.#from = from;
    this.#strayed = strayed;
    for (const name of ['TMPDIR', 'TMP', 'TEMP']) this.#variables.set(name, [TEMPORARY]);
    this.#variables.set('HOME', ['~']);
    if (from) this.#variables.set('TOP', [from]);
  }

  read(command: string, offset: number, here: string | null | undefined, depth: number): void {
    this.#here = here;
    const bodies: Array<{ place: number; text: string }> = [];
    const text = withoutDocuments(command, (body, place) => bodies.push({ place, text: body }));
    const all = steps(withoutUncalled(text));
    const groups: Group[] = [];
    let body = 0;
    let chain: number | undefined;
    let otherwise = false;
    let isFunction = false;
    let list: List = { first: this.steps.length, here };
    /** Where it stood before the last step or group. */
    let stood = [this.#here, this.#isUnsure] as const;
    /** The groups that were open where `exec` took the place of the shell. */
    let replaced = -1;
    const muteFrom = (first: number) => {
      spend(this.steps.length - first);
      for (const step of this.steps.slice(first)) step.mute = true;
    };
    for (const [index, step] of all.entries()) {
      spend(50 + groups.length);
      const place = offset + step.place;
      const { joint } = step;
      const noted: CommandStep = { place, joint, groups: '', program: '', words: [] };
      if (step.isMute) noted.mute = true;
      const open = (sign: string) => {
        const [here, isUnsure] = [this.#here, this.#isUnsure];
        groups.push({ sign, first: this.steps.length, here, isUnsure, list });
        noted.groups += sign;
      };
      const end = () => {
        const group = groups.pop();
        if (!group) return;
        noted.groups += ')';
        list = group.list;
        stood = [group.here, group.isUnsure];
        if (group.sign === '(') [this.#here, this.#isUnsure] = stood;
        else if (group.sign !== '{' && this.#here !== group.here) this.#here = null;
        // `{ ...; } 2>/dev/null` holds for all that is in it.
        if (step.isMute) muteFrom(group.first);
      };
      // The bracket behind a pattern of `case` is no end.
      for (let i = 0; i < step.closed; i += 1) if (groups.at(-1)?.sign === '(') end();
      // A `cd` in a pipe goes nowhere.
      if (joint === '|') [this.#here, this.#isUnsure] = stood;
      stood = [this.#here, this.#isUnsure];
      if (joint === '&') {
        // In `cd a && b & c` the `cd` holds for `c` too in zsh, and in bash it does not.
        if (this.#here !== list.here) this.#here = null;
        // Nobody waits for them, so what they complain of can come too late.
        muteFrom(list.first);
      }
      const goesOn = joint === '&&' || joint === '|';
      if (this.#isUnsure && !goesOn) [this.#here, this.#isUnsure] = [null, false];
      if (!goesOn && joint !== '||') list = { first: this.steps.length, here: this.#here };
      if (replaced === groups.length) open('?');
      for (let i = 0; i < step.opened; i += 1) open('(');
      let { words } = step;
      for (let begins = true; begins && words.length > 0; ) {
        const first = words[0]?.text ?? '';
        begins = !/^(?:for|case|select)$/.test(first);
        if (BLOCK_BEGINS.has(first)) open(first === OPEN && !isFunction ? '{' : '?');
        else if (BLOCK_ENDS.has(first)) end();
        else if (first === '!') noted.not = noted.not ? undefined : true;
        else if (first === 'function') {
          words = words.slice(1);
          this.#functions.add(words[0]?.text ?? '');
        } else if (!KEYWORDS.has(first)) break;
        // The other branch begins in the folder from before, and which one ran is not known.
        else if (first.startsWith('el') && this.#here !== groups.at(-1)?.here) this.#here = null;
        isFunction = first === 'function';
        if (begins) {
          spend(words.length);
          words = words.slice(1);
        }
      }
      replaced = words[0]?.text === 'exec' ? groups.length : -1;
      if (joint === '|' && this.steps.at(-1)?.not) noted.not = true;
      if (!goesOn) chain = undefined;
      else if (joint === '&&') chain ??= offset + (all[index - 1]?.place ?? step.place);
      if (joint === '||') otherwise = true;
      else if (!goesOn) otherwise = false;
      if (depth === 0) {
        this.#place = place;
        this.#needs = chain;
        this.steps.push(noted);
      }
      this.#noted = noted;
      this.#maybe = depth > 0 || otherwise || groups.some(({ sign }) => sign === '?');
      const next = all[index + 1]?.place ?? text.length;
      const documents: string[] = [];
      while (body < bodies.length && (bodies[body]?.place ?? 0) < next) {
        documents.push(bodies[body]?.text ?? '');
        body += 1;
      }
      this.#step({ ...step, words }, documents.join('\n'), depth);
      // Nothing behind a plain `exit` runs.
      if (noted.program === 'exit' && groups.length === 0 && !/^[&|]+$/.test(joint)) return;
    }
  }

  #values(word: Word | undefined): string[] | undefined {
    if (!word) return undefined;
    this.#variables.set('PWD', this.#here ? [this.#here] : undefined);
    return expand(word.text, this.#variables);
  }

  /** `~` as the shell writes it out, where the folder of the person is known. */
  #atHome(path: string): string {
    const home = /^\/(?:Users|home)\/[^/]+/.exec(this.#from ?? '')?.[0];
    return home ? path.replace(/^~(?=\/|$)/, home) : path;
  }

  /** A path seen from where the command stands, or nothing when that is not known. */
  #resolve(path: string): string | undefined {
    if (/^(?:\/|~)/.test(path)) return this.#climb('', this.#atHome(path));
    if (this.#here === null) return undefined;
    if (this.#here === undefined) return path.replace(/^\.\//, '');
    return this.#climb(this.#here, path);
  }

  #climb(base: string, path: string): string {
    if (path.startsWith('~')) return path;
    spend(base.length + path.length);
    const parts = base.split('/');
    for (const part of path.split('/'))
      if (part === '..') parts.pop();
      else if (part !== '.' && part !== '') parts.push(part);
    return parts.join('/');
  }

  #folder(target: string): string | null {
    if (/[*?]/.test(target)) return null;
    return this.#resolve(target)?.replace(/(?<=.)\/+$/, '') ?? null;
  }

  /** `by`: what the step can make again, when it is not what such steps mostly do. */
  #lost(
    what: string,
    guess = false,
    by: MakesAgain['by'] | 'nothing' = makesOf(what),
    within?: string[],
  ): void {
    if (by !== 'nothing') this.#makes({ by }, within);
    if (this.unread.length >= MAX_UNREAD) return;
    if (this.unread.some((known) => known.what === what && known.place === this.#place)) return;
    this.unread.push({
      what,
      place: this.#place,
      ...(this.#needs === undefined ? {} : { needs: this.#needs }),
      ...(guess ? { guess: true as const } : {}),
    });
  }

  /** Notes what this step can make again. Of a long command the last steps count. */
  #makes(one: Omit<MakesAgain, 'place' | 'needs' | 'within'>, within?: string[]): void {
    const place = this.#place;
    const { tool = this.#noted.program } = one;
    const isSame = (known: MakesAgain) =>
      known.place === place && known.by === one.by && known.tool === tool && !known.within;
    if (this.makes.some(isSame)) return;
    if (this.makes.length >= MAX_MAKES) this.makes.shift();
    const needs = this.#needs === undefined ? {} : { needs: this.#needs };
    this.makes.push({ ...one, tool, ...(within?.length ? { within } : {}), place, ...needs });
  }

  /** Without the names of files it is about all, and one that is not known is not told. */
  #leaves(does: Leaves['does'], words: readonly Word[] = [], isKnown = false): void {
    const within = this.#places(words);
    if (!within || this.leaves.length >= MAX_LEAVES) return;
    const needs = this.#needs === undefined ? {} : { needs: this.#needs };
    this.leaves.push({
      does,
      ...(within.length > 0 ? { within } : {}),
      ...(within.length > 0 || this.#here === this.#from ? {} : { folder: this.#here ?? null }),
      ...(isKnown ? { known: true as const } : {}),
      place: this.#place,
      ...needs,
    });
  }

  /** Without a name, or when it may not run, nobody knows on which branch Git is then. */
  #switches(to?: string, begins?: Leaves['begins']): void {
    const isKnown = to !== undefined && !this.#maybe && this.#here;
    // Of so many steps the ones before it are not all known.
    const isFull = this.leaves.length >= MAX_LEAVES;
    if (isFull) this.leaves.pop();
    this.leaves.push({
      does: 'switches',
      ...(this.#here ? { within: [this.#here] } : {}),
      ...(isKnown && !isFull ? { to } : {}),
      ...(begins ? { begins } : {}),
      place: this.#place,
      ...(this.#needs === undefined ? {} : { needs: this.#needs }),
    });
  }

  #write(
    value: string,
    change: FileChangeKind,
    what: string,
    movedFrom?: string,
    maybe = false,
    named = value,
    { aside, edits, unproven, guess, into, outOf }: More = {},
  ): void {
    const text = plain(value);
    if (text === '' || text === '-' || text.startsWith('/dev/')) return;
    // A name that was cut or masked, or that is no name at all.
    if (/[\n\r]|\[redacted|…/i.test(text) || text.length > 500) return void this.#lost(what);
    const path = this.#resolve(text);
    if (path === undefined) return void this.#lost(what);
    if (this.#isAside(path) && !aside) return;
    const known = this.files.get(path);
    if (!known && this.files.size >= MAX_FILES) return void this.#lost(what);
    if (change === 'delete' && known?.whole && !maybe) return void this.files.delete(path);
    // A file that was moved or made here, and then written again, still is that file.
    const isOther = movedFrom !== undefined || known?.maybe || known?.change === 'delete';
    const again = change === 'update' && !isOther ? known : undefined;
    const from = movedFrom ?? again?.movedFrom;
    const needs = again && again.needs === undefined ? undefined : this.#needs;
    const goes = movedFrom ?? (change === 'delete' ? path : undefined);
    // How the steps of a script went is not in the record.
    if (goes !== undefined && this.#outer) this.#outer.maybe = true;
    const isTry = known?.change === change && known.movedFrom === movedFrom;
    const tries = isTry || again?.movedFrom ? (known?.tries ?? []) : [];
    if (known && (isTry || again?.movedFrom))
      tries.push({ place: known.place, ...(known.named ? { named: known.named } : {}) });
    else if (known?.movedFrom || known?.change === 'delete') {
      if (this.earlier.length < MAX_FILES) this.earlier.push(known);
      else this.#lost(what);
    }
    this.files.set(path, {
      path,
      change,
      place: this.#place,
      ...(from ? { movedFrom: from } : {}),
      ...(goes !== undefined && goes !== plain(named) ? { named: plain(named) } : {}),
      ...(goes !== undefined && named.includes(SET) ? { pattern: true as const } : {}),
      ...(tries.length > 0 ? { tries } : {}),
      ...(maybe ? { maybe: true as const } : {}),
      ...(again?.whole ? { whole: true as const } : {}),
      ...(needs === undefined ? {} : { needs }),
      ...(goes !== undefined && this.#noted.program.startsWith('git ')
        ? { staged: true as const }
        : {}),
      ...(aside ? { aside } : {}),
      // What a step before has written is there for this one.
      ...(edits && (!again || again.edits) ? { edits } : {}),
      ...(unproven && (!again || again.unproven) ? { unproven } : {}),
      ...(guess ? { guess } : {}),
      ...(into ? { into } : {}),
      ...(outOf ? { outOf } : {}),
    });
  }

  /** These files have their whole text from the command. */
  #wrote(words: readonly Word[]): void {
    for (const word of words)
      for (const value of this.#values(word) ?? []) {
        const path = this.#resolve(plain(value));
        const write = path === undefined ? undefined : this.files.get(path);
        if (write) write.whole = true;
      }
  }

  /** Temporary files and what a build makes are nobody's change to the project. */
  #isAside(path: string): boolean {
    const from = this.#from;
    const inside = from !== undefined && isWithinFolder(from, path);
    if (GENERATED.test(inside && from ? path.slice(from.length) : path)) return true;
    return !inside && /^(?:\/private)?\/(?:tmp|var\/folders|var\/tmp)(?:\/|$)/.test(path);
  }

  #targets(words: readonly Word[], change: FileChangeKind, what: string, more?: More): void {
    for (const word of words) {
      const values = this.#values(word);
      if (values)
        for (const value of values)
          this.#write(value, change, what, undefined, undefined, undefined, more);
      else this.#lost(what);
    }
  }

  /** Reads a script that a step runs, and gives the folder in which it ends. */
  #inside(script: string, depth: number): string | null | undefined {
    const before = [this.#here, this.#isUnsure, this.#noted, this.#outer] as const;
    this.#outer ??= this.#noted;
    if (depth < MAX_DEPTH) this.read(script, 0, this.#here, depth + 1);
    const here = this.#here;
    [this.#here, this.#isUnsure, this.#noted, this.#outer] = before;
    return here;
  }

  #step(step: Step, body: string, depth: number): void {
    for (const script of step.inner) this.#inside(script, depth);
    const noted = this.#noted;
    let words = step.words;
    let guard = 0;
    for (;;) {
      const word = words[0];
      if (!word || guard++ > 20) break;
      const bare = plain(word.text);
      const set = ASSIGNMENT.exec(bare);
      if (set?.[1]) {
        const value = expand(word.text.slice(set[0].length), this.#variables);
        this.#variables.set(set[1], value);
        noted.program = '=';
        if (!value) noted.unknown = true;
        words = words.slice(1);
      } else if (/^(?:export|local|declare|readonly)$/.test(bare)) words = words.slice(1);
      else if (Object.hasOwn(PREFIXES, bare) && words.length > 1) {
        // `sudo` and `timeout` fail in words of their own.
        if (!/^(?:env|command|builtin|time)$/.test(bare)) noted.mute = true;
        // As with `rimraf`, it is a program of the project that says what its words mean.
        if (bare === 'shx') noted.maybe = true;
        const valued = (PREFIXES[bare] ?? '').split(' ');
        let i = 1;
        while (words[i]?.text.startsWith('-')) i += valued.includes(words[i]?.text ?? '') ? 2 : 1;
        if (/^g?timeout$/.test(bare)) i += 1;
        words = words.slice(i);
      } else if (bare === 'bun' && words[1]?.text === 'x') words = words.slice(2);
      else if (/^(?:uv|poetry|pipenv)$/.test(bare) && words[1]?.text === 'run') {
        for (const one of makerOf(bare, ['run'])) this.#makes(one);
        let i = 2;
        while (words[i]?.text.startsWith('-'))
          i += /^(?:--with|--python|-p|--project|--extra|--group)$/.test(words[i]?.text ?? '')
            ? 2
            : 1;
        words = words.slice(i);
      } else if (
        /^(?:pnpm|npm|yarn|bun)$/.test(bare) &&
        /^(?:exec|dlx|x|run)$/.test(words[1]?.text ?? '') &&
        /^(?:prettier|eslint|biome|vitest|jest|playwright|python[\d.]*|node|tsx|ruff|black|isort|trash|shx|(?:rimraf|del-cli)(?:@.*)?)$/.test(
          words[2]?.text ?? '',
        )
      )
        words = words.slice(2);
      else break;
    }
    // A script the command writes to a file, for a later step that runs it.
    if (body)
      for (const output of step.outputs)
        for (const value of this.#values(output) ?? []) {
          const path = this.#resolve(plain(value));
          if (path) this.#scripts.set(path, body);
        }
    for (const output of step.outputs) this.#targets([output], 'update', 'a redirection');
    if (body) this.#wrote(step.outputs);
    for (const word of [...words, ...step.outputs])
      for (const value of this.#values(word) ?? [undefined]) {
        this.names += 1;
        if (value === undefined) noted.unknown = true;
        else if (this.names <= MAX_NAMES)
          noted.words.push(this.#atHome(plain(value)).slice(0, 200));
      }
    const program = plain(words[0]?.text ?? '')
      .replace(/^.*\//, '')
      // `npx rimraf@5`
      .replace(/^(rimraf|del-cli)@.*$/, '$1');
    if (!program) return;
    noted.program = program;
    if (this.#functions.has(program)) noted.maybe = true;
    this.#program(program, words.slice(1), body, depth);
  }

  #program(program: string, args: Word[], body: string, depth: number): void {
    const options = args.filter((arg) => /^-./.test(arg.text)).map((arg) => plain(arg.text));
    const plainArgs = args.filter((arg) => !/^-./.test(arg.text));
    if (options.includes('--dry-run')) return;
    switch (program) {
      case 'cd':
      case 'pushd':
      case 'popd': {
        const went = depth > 0 ? 'open' : this.#strayed.get(this.#place);
        if (went === 'no') return;
        const here = this.#here;
        const [target = '~', another] =
          plainArgs.length > 0 ? (this.#values(plainArgs[0]) ?? [LOST]) : [];
        if (program === 'popd') this.#here = this.#left.length > 0 ? this.#left.pop() : null;
        else if (target === '-') this.#here = this.#before;
        // A loop goes to each of them.
        else this.#here = target === LOST || another ? null : this.#folder(plain(target));
        if (program === 'pushd') this.#left.push(here);
        this.#before = here;
        this.#isUnsure = went === 'open';
        return;
      }
      case 'for': {
        const name = plain(args[0]?.text ?? '');
        if (args[1]?.text !== 'in') return;
        const values = args.slice(2).map((word) => this.#values(word));
        this.#variables.set(
          name,
          values.some((value) => value === undefined)
            ? undefined
            : values.flatMap((value) => value ?? []).slice(0, MAX_FILES),
        );
        return;
      }
      case 'read':
        for (const arg of plainArgs) this.#variables.set(plain(arg.text), undefined);
        return;
      case 'cat':
      case 'head':
      case 'wc':
        return void this.#reads(withoutValues(args, '-n -c'));
      case 'ls':
        return void this.#lists(plainArgs, options);
      case 'tail':
        if (options.some((option) => /^-\w*[fF]|^--follow/.test(option)))
          this.#noted.program = 'tail -f';
        return void this.#reads(withoutValues(args, '-n -c'));
      case 'tee':
        return void this.#targets(plainArgs, 'update', 'tee');
      case 'touch':
      case 'truncate': {
        const makesNone = options.some((option) => /^-[a-zA-Z]*c|^--no-create$/.test(option));
        const more = makesNone ? PASSES_WITHOUT : {};
        return void this.#targets(withoutValues(args, '-s -t -d -r'), 'update', program, more);
      }
      case 'rm':
      case 'unlink': {
        // The names in a folder that goes are not known.
        const whole = options.some((option) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(option));
        if (options.some((option) => /^-[a-zA-Z]*[iI]|^--interactive/.test(option)))
          this.#noted.maybe = true;
        if (whole) this.#leaves('no folder', plainArgs);
        return void this.#removes(plainArgs, whole, program);
      }
      case 'rmdir':
        return void this.#leaves('no folder', plainArgs);
      case 'mkdir':
        return void (this.#maybe || this.#leaves('folder', withoutValues(args, '-m')));
      case 'sed':
      case 'gsed': {
        const bare = withoutValues(args, '-e -f -l --expression --file').filter(
          (arg) => arg.text !== '',
        );
        const given = options.some((option) =>
          /^-[a-zA-Z]*[ef]$|^--(?:expression|file)/.test(option),
        );
        const names = given ? bare : bare.slice(1);
        if (!options.some((option) => /^-[a-zA-Z]*i|^--in-place/.test(option)))
          return void this.#reads(names);
        return void this.#targets(names, 'update', 'sed -i', { edits: true });
      }
      case 'perl':
      case 'ruby': {
        if (options.some((option) => /^-[a-zA-Z0-9]*i/.test(option))) {
          const given = options.some((option) => /^-[a-zA-Z0-9.]*e$/.test(option));
          const bare: Word[] = [];
          for (let i = 0; i < args.length; i += 1) {
            const text = args[i]?.text ?? '';
            if (/^-[a-zA-Z0-9.]*e$/.test(text)) i += 1;
            else if (!text.startsWith('-')) bare.push(args[i] as Word);
          }
          const names = given ? bare : bare.slice(1);
          return void this.#targets(names, 'update', `${program} -i`, PASSES_WITHOUT);
        }
        return void this.#script(program, 'other', args, body, depth);
      }
      case 'awk':
      case 'gawk':
        if (/\binplace\b/.test(args.map((arg) => arg.text).join(' '))) {
          const names = withoutValues(args, '-i -v -F -f').slice(1);
          this.#targets(names, 'update', 'awk -i inplace', PASSES_WITHOUT);
        }
        return;
      case 'mv':
      case 'cp':
      case 'ln':
      case 'install': {
        const names = withoutValues(args, '-m -o -g -S -t --target-directory');
        // `mv -t folder a b` names the folder first.
        const at = args.findIndex(({ text }) => /^(?:-[a-zA-Z]*t|--target-directory)$/.test(text));
        const [, given] = /^--target-directory=(.+)$/.exec(options.join('\n')) ?? [];
        const into = at >= 0 ? args[at + 1]?.text : given;
        if (into) names.push({ text: `${into}/`, place: this.#place });
        return void this.#copies(names, options, program);
      }
      case 'dd':
        for (const arg of args)
          if (arg.text.startsWith('of='))
            this.#targets([{ ...arg, text: arg.text.slice(3) }], 'update', 'dd');
        return;
      case 'curl':
      case 'wget': {
        const at = args.findIndex((arg) =>
          (program === 'curl' ? /^(?:-[a-zA-Z]*o|--output)$/ : /^(?:-O|--output-document)$/).test(
            arg.text,
          ),
        );
        if (at >= 0) this.#targets(args.slice(at + 1, at + 2), 'update', program);
        return;
      }
      case 'xargs': {
        const rest = withoutValues(args, '-n -P -I -L -s -d').map((arg) => plain(arg.text));
        if (
          /^(?:g?sed|perl)$/.test(rest[0] ?? '') &&
          args.some((arg) => /^-\w*i|^--in-place/.test(arg.text))
        )
          this.#lost(`xargs ${rest[0]} -i`);
        else if (/^git (?:checkout|restore)\b/.test(rest.join(' ')))
          this.#lost(`xargs git ${rest[1]}`, false, 'staged');
        else if (/^(?:git )?(?:rm|mv|cp|touch)\b/.test(rest.join(' ')))
          this.#lost(`xargs ${rest.slice(0, rest[0] === 'git' ? 2 : 1).join(' ')}`);
        return;
      }
      case 'rimraf':
      case 'del-cli':
      case 'del':
      case 'trash':
        for (const word of plainArgs) {
          const values = this.#values(word);
          if (values) for (const value of values) this.#mayRemove(value, program, true);
          else this.#lost(program);
        }
        return;
      case 'gh':
        if (/^pr checkout\b/.test(plainArgs.map(({ text }) => text).join(' '))) {
          this.#makes({ by: 'other' });
          this.#switches();
        }
        return;
      case 'find': {
        if (options.includes('-delete')) return void this.#lost('find -delete');
        const at = args.findIndex((arg) => /^-exec(?:dir)?$/.test(arg.text));
        const run = plain(args[at + 1]?.text ?? '').replace(/^.*\//, '');
        if (
          at >= 0 &&
          (/^(?:rm|mv|cp|touch)$/.test(run) ||
            (/^(?:g?sed|perl)$/.test(run) &&
              options.some(
                (option) => /^-\w*i/.test(option) && !/^-(?:iname|ipath|inum|iregex)$/.test(option),
              )))
        )
          this.#lost(`find -exec ${run}`);
        return;
      }
      case 'apply_patch':
      case 'applypatch':
        return void this.#patch(body || plain(args[0]?.text ?? ''), 'apply_patch');
      case 'patch':
        if (body) this.#patch(body, 'patch');
        else this.#lost('patch');
        return;
      case 'git':
        return void this.#git(args, body);
      case 'bun':
      case 'deno': {
        const [first, second] = plainArgs;
        const file = first?.text === 'run' ? second : first;
        const isGiven = body !== '' || args.some(({ text }) => IS_SCRIPT.javascript.test(text));
        // `bun run build` runs what the project calls so, and `bun add` is work of `bun` itself.
        if (!isGiven && !looksLikeFile(plain(file?.text ?? ''))) break;
        const rest = file === second ? args.filter((arg) => arg !== first) : args;
        return void this.#script(program, 'javascript', rest, body, depth);
      }
      case 'node':
        if (options.some((option) => /^(?:-c|--check)$/.test(option))) return;
        return void this.#script(program, 'javascript', args, body, depth);
      case 'python':
      case 'tsx':
      case 'ts-node':
        return void this.#script(
          program,
          program === 'python' ? 'python' : 'javascript',
          args,
          body,
          depth,
        );
    }
    if (/^python[\d.]+$/.test(program))
      return void this.#script('python', 'python', args, body, depth);
    const given = program === 'eval' ? args : program === 'trap' ? args.slice(0, 1) : undefined;
    if (SHELL.test(program) || given) {
      const at = args.findIndex((arg) => /^-[a-z]*c$/.test(arg.text));
      const named = this.#written(plainArgs[0]);
      const inner = given
        ? given.map((arg) => plain(this.#values(arg)?.join(' ') ?? '')).join(' ')
        : at >= 0
          ? plain(args[at + 1]?.text ?? '')
          : (named ?? body);
      // `echo "rm a" | sh`
      const piped = this.#noted.joint === '|' ? program : undefined;
      const script =
        !inner && at < 0 && !given
          ? (scriptName(plainArgs.map((arg) => plain(arg.text))) ?? piped)
          : undefined;
      if (script) return void this.#lost(script, true);
      const here = inner ? this.#inside(inner, depth) : this.#here;
      if (program === 'eval' && here !== this.#here) this.#here = null;
      return;
    }
    // A script of its own, run by its path.
    const own = this.#written({ text: program, place: 0 });
    if (own) return;
    const all = args.map((arg) => plain(arg.text));
    if (all.some((arg) => ONLY_LOOKS.test(arg))) return;
    const formatter = FORMATTERS.find(([name]) => name.test(program));
    // Work in a temporary folder, or put there, is not in the project.
    const place = args.findIndex((arg) =>
      /^(?:-[a-zA-Z]*C|-d|--directory|--dir|--prefix)$/.test(arg.text),
    );
    const [into] = place < 0 ? [] : (this.#values(args[place + 1]) ?? []);
    const folder = into === undefined ? this.#here : this.#folder(plain(into));
    if (folder && this.#isAside(folder)) return;
    for (const one of makerOf(program, all)) this.#makes(one);
    const flag = all.find((arg) => formatter?.[1].test(arg));
    if (!formatter || flag === undefined) {
      const what = runsUnread(program, all);
      if (what) this.#lost(what, true);
      return;
    }
    const what =
      formatter[1].source === '(?:)' || formatter[1].source === '^'
        ? program
        : `${program} ${flag}`;
    if (!/^(?:tar|bsdtar|unzip|rsync)$/.test(program)) return void this.#lost(what);
    const [from, to] = program === 'rsync' ? plainArgs.slice(-2) : [];
    if (from && to) {
      // `rsync a/ b` takes what is in the folder, and `rsync a b` the folder.
      const name = /(?:\/|^)([^/]*)$/.exec(from.text)?.[1];
      this.#brings(from.text, name ? `${to.text}/${name}` : to.text, false);
    } else this.#makes({ by: 'copy' }, folder ? [folder] : []);
    this.#lost(what, false, 'nothing');
  }

  #written(word: Word | undefined): string | undefined {
    const [path] = this.#values(word) ?? [];
    const resolved = path === undefined ? undefined : this.#resolve(plain(path));
    return resolved === undefined ? undefined : this.#scripts.get(resolved);
  }

  #removes(words: readonly Word[], whole: boolean, what: string): void {
    for (const word of words) {
      const values = this.#values(word);
      if (!values) {
        this.#lost(what);
        continue;
      }
      for (const value of values) {
        const text = plain(value);
        const path = this.#resolve(text) ?? text;
        const isFile = looksLikeFile(text.replaceAll('*', 'x'));
        if (this.#isAside(path)) {
          // Some projects keep their own files in a folder of this name.
          if (isFile && !text.includes('*') && BUILT.test(path))
            this.#write(value, 'delete', what, undefined, this.#maybe, value, { aside: true });
          continue;
        }
        if (!whole || isFile) {
          this.#write(value, 'delete', what, undefined, this.#maybe);
          continue;
        }
        this.#lost(`${what} -r`);
        // Of the files in it the state knows some. `src/*` leaves those whose names begin with a dot.
        const folder = text === '*' ? '.' : text.replace(/\/+\*?$/, '');
        const maybe = this.#maybe || text.endsWith('*');
        if (!folder.includes('*'))
          this.#write(folder, 'delete', what, undefined, maybe, `${folder}/`);
      }
    }
  }

  /**
   * Takes away this file or folder, and no record tells whether it did. `takesFolders`: such a step
   * takes a folder with all that is in it.
   */
  #mayRemove(value: string, what: string, takesFolders: boolean, more: More = {}): void {
    const text = plain(value);
    if (this.#isAside(this.#resolve(text) ?? text)) return;
    this.#noted.maybe = true;
    const isFile = looksLikeFile(text.replaceAll('*', 'x'));
    // Nobody knows which files a folder held.
    if (!isFile && takesFolders && !more.aside) this.#lost(what);
    const named = isFile ? value : `${value.replace(/\/+$/, '')}/`;
    this.#write(value, 'delete', what, undefined, true, named, more);
  }

  /** Files whose names nobody knows go from one folder to another. */
  #brings(from: string | undefined, to: string, moves: boolean): void {
    const folder =
      from === undefined ? null : this.#folder(from.replace(/\/?[^/]*\*.*$/, '') || '.');
    const place = this.#folder(to);
    this.#makes(
      { by: 'copy', ...(folder ? { from: folder } : {}), ...(moves ? { moves } : {}) },
      place === null ? [] : [place],
    );
  }

  #copies(words: readonly Word[], options: readonly string[], program: string): void {
    const last = words.at(-1);
    if (!last) return;
    if (words.length === 1) {
      // `mv a.ts{,.bak}`
      const names = (this.#values(last) ?? []).map((text) => ({ text, place: last.place }));
      if (names.length === 2) this.#copies(names, options, program);
      else if (names.length > 2) this.#lost(program);
      return;
    }
    const move = program === 'mv';
    const kept = options.some((option) =>
      /^-[a-zA-Z]*[iknu]|^--(?:no-clobber|update)/.test(option),
    );
    if (kept) this.#noted.maybe = true;
    const targets = this.#values(last);
    const whole = options.some((option) => /^-[a-zA-Z]*[rRa]/.test(option));
    for (const word of words.slice(0, -1)) {
      const sources = this.#values(word);
      if (!targets) {
        // The place it went to is not known, and what it left is.
        for (const source of (move && sources) || [])
          this.#write(source, 'delete', program, undefined, kept || this.#maybe);
        this.#lost(program);
        continue;
      }
      for (const [index, target] of targets.entries()) {
        const place = this.#folder(plain(target));
        if (!move && place !== null && this.#isAside(place)) continue;
        const names = sources ?? [undefined];
        for (const source of targets.length === names.length ? [names[index]] : names) {
          const to = plain(target);
          const from = source === undefined ? undefined : plain(source);
          const folder =
            to.endsWith('/') ||
            to === '.' ||
            to === '..' ||
            words.length > 2 ||
            (!isShorterName(to, from) &&
              !looksLikeFile(to.replaceAll('*', 'x')) &&
              // `pay.log` and `pay.ts.bak` are files, `conf.d` and `Shop.app` folders.
              !/[^/.]\.(?!(?:d|app|bundle|framework|xcodeproj)$)[a-z]\w{0,7}$/i.test(to) &&
              from !== undefined &&
              looksLikeFile(from.replaceAll('*', 'x')));
          // Which files a `*` stands for is not known.
          const isMany = from?.includes('*') || to.includes('*');
          const name = from?.replace(/\/+$/, '').replace(/^.*\//, '') ?? '';
          const path = folder ? `${to.replace(/\/+$/, '')}/${name}` : to;
          // On a Mac `cp -R a/ b` copies what is in the folder, and elsewhere the folder.
          const isOpened = !move && from?.endsWith('/') === true;
          const old = move && from !== undefined ? this.#resolve(from) : undefined;
          const isFile = old !== undefined && looksLikeFile(to) && this.#wasFile(old);
          if (
            !isFile &&
            !to.includes('*') &&
            (from === undefined ? folder : isMany || !looksLikeFile(from))
          )
            this.#brings(from, isMany || isOpened || /^\.*$/.test(name) ? to : path, move);
          if (isMany || (from === undefined ? folder : whole && !looksLikeFile(from))) {
            this.#lost(program, false, 'nothing');
            continue;
          }
          const gone = old !== undefined && !this.#isAside(old);
          const now = this.#resolve(path) ?? path;
          if (gone && this.#isAside(now)) {
            this.#mayRemove(source ?? '', program, false, { aside: true, into: now });
            continue;
          }
          const isGuess = move && folder && words.length === 2 && !/(?:^|\/)\.{0,2}$/.test(to);
          this.#write(
            path,
            gone ? 'move' : 'update',
            program,
            gone ? old : undefined,
            gone && (kept || this.#maybe),
            source,
            { ...(isGuess ? { guess: true } : {}), ...(old && !gone ? { outOf: old } : {}) },
          );
          // What the command made itself and moved on was never there for anybody.
          const made = gone && old !== undefined ? this.files.get(old) : undefined;
          if (!made || made.change !== 'update' || made.movedFrom) continue;
          this.files.delete(made.path);
          const write = this.files.get(now);
          if (write) write.fresh = true;
        }
      }
    }
  }

  /** Whether `mv a.ts tmp` gave a file this name. It was read as a move into a folder. */
  #wasFile(name: string): boolean {
    const write = [...this.files.values()].find(
      ({ path, guess }) => guess && path.replace(/\/[^/]*$/, '') === name,
    );
    if (!write) return false;
    this.files.delete(write.path);
    const { guess: _, ...rest } = write;
    this.files.set(name, { ...rest, path: name });
    return true;
  }

  #git(args: Word[], body: string): void {
    let i = 0;
    let folder: string | null | undefined = this.#here;
    while (args[i]?.text.startsWith('-')) {
      if (args[i]?.text === '-C') {
        const [value] = this.#values(args[i + 1]) ?? [];
        folder = value === undefined ? null : this.#folder(plain(value));
      }
      i += /^(?:-C|-c|--git-dir|--work-tree)$/.test(args[i]?.text ?? '') ? 2 : 1;
    }
    const sub = args[i]?.text ?? '';
    this.#noted.program = `git ${sub}`;
    const rest = args.slice(i + 1);
    const names = rest.filter((arg) => !/^-./.test(arg.text));
    const verb = sub === 'stash' ? `${sub} ${names[0]?.text ?? 'push'}` : sub;
    const lists = rest.some(({ text }) => COMPARES.test(text)) ? 'compared' : undefined;
    const how = Object.hasOwn(SHOWS, verb) ? SHOWS[verb] : lists;
    const isWhole = how !== 'now' || rest.some(({ text }) => text.startsWith('--porcelain'));
    if (how && folder) this.#shows({ how, folder, ...(isWhole ? {} : { fromHere: true }) });
    const here = this.#here;
    this.#here = folder;
    this.#gitStep(sub, rest, names, body);
    this.#here = here;
  }

  #gitStep(sub: string, rest: Word[], names: Word[], body: string): void {
    const has = (pattern: RegExp) => rest.some((arg) => pattern.test(arg.text));
    if (/^(?:rm|mv|clean)$/.test(sub) && has(/^-[a-zA-Z]*n/)) return;
    if (has(/^--ignore-unmatch$/)) this.#noted.maybe = true;
    /** Out of what the files come: the commit that is named, or what is taken without one. */
    const outOf = (commit: string | undefined, otherwise: GitSource): GitSource =>
      commit === undefined ? otherwise : /^(?:HEAD|@)$/.test(commit) ? 'last' : 'other';
    const what = `git ${sub}`;
    const [first, second] = names.map(({ text }) => plain(text));
    switch (sub) {
      case 'rm':
        if (!has(/^--cached$/)) this.#removes(names, has(/^-[a-z]*r/), what);
        return;
      case 'add':
        if (!this.#maybe && !has(/^(?:-[a-zA-Z]*[nNpi]|--dry-run|--patch|--intent-to-add)$/))
          this.#leaves('stages', names, has(/^(?:-u|--update)$/));
        return;
      case 'commit': {
        if (this.#maybe) return;
        const valued =
          '-m --message -F --file -C -c -t --template --author --date --fixup --squash';
        const files = withoutValues(rest, valued);
        // It takes the files that it names as they are, and with `-a` all.
        if (files.length > 0 || has(/^(?:-[b-ln-z]*a[a-z]*|--all)$/))
          this.#leaves('stages', files, true);
        return void this.#leaves('commits', files);
      }
      case 'mv': {
        const options = rest.map((arg) => arg.text);
        return void this.#copies(names, options, 'mv');
      }
      case 'restore': {
        const isStaged = has(/^(?:--staged|-S)$/);
        if (isStaged) this.#leaves('unstages');
        if (isStaged && !has(/^(?:--worktree|-W)$/)) return;
        const at = rest.findIndex(({ text }) => /^(?:-s|--source)(?:=|$)/.test(text));
        const commit = at < 0 ? undefined : (rest[at]?.text.split('=')[1] ?? rest[at + 1]?.text);
        const by = outOf(commit, isStaged ? 'last' : 'staged');
        return void this.#restores(withoutValues(rest, '-s --source'), what, by);
      }
      case 'checkout': {
        const at = rest.findIndex((arg) => arg.text === '--');
        const before = names.filter((arg) => at < 0 || rest.indexOf(arg) < at);
        if (at >= 0) {
          const by = outOf(before[0]?.text, 'staged');
          return void this.#restores(rest.slice(at + 1), what, by);
        }
        // A new branch begins here, or at the commit that is named behind it.
        if (has(/^-[bB]$|^--orphan$/)) {
          this.#switches(first, second === undefined ? 'here' : 'elsewhere');
          return void (second !== undefined && !has(/^--orphan$/) && this.#makes({ by: 'other' }));
        }
        if (first === undefined) {
          if (has(/^(?:-f|--force)$/)) this.#lost(what, false, 'last');
          return;
        }
        const isPath = looksLikeFile(plain(first)) || /^\.{1,2}(?:\/|$)|\/$/.test(first);
        if (isPath) this.#restores(names, what, 'staged');
        else if (second !== undefined) this.#restores(names.slice(1), what, outOf(first, 'staged'));
        else {
          const folder = this.#folder(plain(first));
          this.#makes({ by: 'other', ...(folder ? { folder } : {}) });
          this.#switches(has(/^(?:-t|--track|--detach)$/) ? undefined : plain(first));
          this.#lost(what, false, 'nothing');
          if (has(/^(?:-f|--force)$/)) this.#makes({ by: 'last' });
        }
        return;
      }
      case 'checkout-index':
        if (names.length > 0) this.#restores(names, what, 'staged');
        else if (has(/^(?:-a|--all|-[a-z]*a[a-z]*)$/)) this.#lost(what, false, 'staged');
        return;
      case 'read-tree':
        if (has(/^-[a-z]*u/)) this.#lost(what, false, outOf(first, 'other'));
        return;
      case 'bisect':
        if (first !== undefined && !/^(?:log|view|visualize|terms|help)$/.test(first))
          this.#makes({ by: 'other' });
        return;
      case 'apply':
        if (has(/^(?:--check|--stat|--numstat|--cached)$/)) return;
        if (body) this.#patch(body, what);
        else this.#lost(what);
        return;
      case 'clean':
        if (has(/^-[a-zA-Z]*f/)) this.#lost(what);
        return;
      case 'stash': {
        const verb = /^-/.test(rest[0]?.text ?? '-') ? 'push' : (first ?? 'push');
        if (/^(?:drop|clear|pop|branch)$/.test(verb)) this.#leaves('drops the stash');
        if (verb === 'branch') this.#switches();
        if (/^(?:drop|clear)$/.test(verb)) return;
        if (/^(?:list|show|create|store)$/.test(verb)) return;
        if (/^(?:pop|apply|branch)$/.test(verb)) return void this.#lost(what, false, 'pop');
        const given = withoutValues(rest, '-m --message');
        const files = given[0]?.text === 'push' ? given.slice(1) : given;
        this.#lost(what, false, 'stash', verb === 'push' ? this.#places(files) : []);
        const made = this.makes.at(-1);
        if (made && has(/^(?:-[a-z]*[ua]|--include-untracked|--all)$/)) made.takesNew = true;
        return;
      }
      case 'reset':
        this.#leaves(outOf(first, 'last') === 'last' ? 'unstages' : 'rewinds');
        if (has(/^--(?:hard|merge|keep)$/)) this.#lost(what, false, outOf(first, 'last'));
        return;
      case 'switch':
        if (has(/^(?:-c|-C|--(?:force-)?create|--orphan)$/)) {
          this.#switches(first, second === undefined ? 'here' : 'elsewhere');
          if (second !== undefined) this.#makes({ by: 'other' });
        } else {
          this.#switches(has(/^(?:-t|--track|-d|--detach)$/) ? undefined : first);
          this.#lost(what, false, 'other');
        }
        if (has(/^(?:-f|--force|--discard-changes)$/)) this.#makes({ by: 'last' });
        return;
      case 'branch':
        // Then a branch can be at another commit than when Git left it.
        if (has(/^(?:-[fmMC]|--force|--move)$/)) this.#switches();
        return;
      case 'fetch':
        if (names.some(({ text }) => text.includes(':') && !/^\w+:\/\/|@/.test(text)))
          this.#switches();
        return;
      case 'pull':
      case 'merge':
      case 'rebase':
      case 'cherry-pick':
      case 'revert':
      case 'am':
        if (sub === 'rebase' && second !== undefined) this.#switches();
        // It goes back to where it began.
        if (has(/^--abort$/)) this.#makes({ by: 'other' });
        else if (!has(/^--quit$/)) this.#lost(what, false, sub === 'revert' ? 'other' : 'newer');
    }
  }

  #shows(one: Omit<Shows, 'place'>): void {
    if (this.shows.length < MAX_MAKES) this.shows.push({ ...one, place: this.#place });
  }

  #reads(names: readonly Word[]): void {
    // Whether a step of an inner script passed is not known.
    const files = this.#outer ? undefined : this.#places(names);
    if (files?.length) this.#shows({ how: 'read', folder: this.#here ?? '', files });
  }

  /** Of several names `ls` tells each folder under a line of its own. */
  #lists(names: readonly Word[], options: readonly string[]): void {
    const [name, another] = names.map(({ text }) => plain(text));
    if (another !== undefined || (name && looksLikeFile(name))) return void this.#reads(names);
    const folder = this.#folder(name ?? '.');
    const isDeep = options.some((option) => /^-[a-zA-Z]*R|^--recursive$/.test(option));
    if (folder && !isDeep) this.#shows({ how: 'listed', folder });
  }

  /** The files and folders of these words, or nothing when one of them is not known. */
  #places(words: readonly Word[]): string[] | undefined {
    const all = words.map((word) =>
      this.#values(word)?.map((value) =>
        /[*?]/.test(plain(value)) ? null : this.#folder(plain(value)),
      ),
    );
    const found = all.flatMap((places) => places ?? [null]);
    return found.every((place) => place !== null) ? (found as string[]) : undefined;
  }

  #restores(words: readonly Word[], what: string, by: GitSource): void {
    for (const word of words) {
      const values = this.#values(word);
      if (!values) this.#lost(what, false, by);
      for (const value of values ?? [])
        if (looksLikeFile(plain(value).replaceAll('*', 'x'))) this.#write(value, 'update', what);
        else this.#lost(what, false, by, this.#places([word]));
    }
  }

  #patch(text: string, what: string): void {
    let found = false;
    let old = '';
    for (const m of text.matchAll(
      /^(?:\*\*\* (Update|Add|Delete) File: (.+)|\*\*\* Move to: (.+)|--- (\S+)[^\n]*|\+\+\+ (\S+)[^\n]*)$/gm,
    )) {
      found = true;
      const bare = (path: string) => path.trim().replace(/^[ab]\//, '');
      if (m[2]) {
        old = m[2].trim();
        this.#write(old, m[1] === 'Add' ? 'add' : m[1] === 'Delete' ? 'delete' : 'update', what);
      } else if (m[3]) this.#write(m[3].trim(), 'move', what, this.#resolve(old));
      else if (m[4]) old = m[4];
      else if (m[5] === '/dev/null') this.#write(bare(old), 'delete', what);
      else if (m[5]) this.#write(bare(m[5]), old === '/dev/null' ? 'add' : 'update', what);
    }
    if (!found) this.#lost(what);
  }

  #script(
    program: string,
    language: ScriptLanguage,
    args: readonly Word[],
    body: string,
    depth: number,
  ): void {
    const at = args.findIndex((arg) => IS_SCRIPT[language].test(arg.text));
    const file = args.find((arg) => !arg.text.startsWith('-'));
    const text = at >= 0 ? plain(args[at + 1]?.text ?? '') : (file && this.#written(file)) || body;
    const module = args.findIndex((arg) => arg.text === '-m');
    const tests = module >= 0 || args.some((arg) => arg.text === '--test');
    if (module >= 0 && at < 0) {
      const name = moduleName(plain(args[module + 1]?.text ?? ''));
      if (name) return void this.#lost(name, true);
    }
    const own =
      text || tests || at >= 0 || !file
        ? undefined
        : scriptName(args.filter((arg) => !arg.text.startsWith('-')).map((arg) => plain(arg.text)));
    if (own) return void this.#lost(own, true);
    if (!text) return;
    const writes = scriptWrites(text, language);
    const what = `a ${program} script`;
    const { taken, rest } = takenAway(text, language);
    const written = new Set(taken.size > 0 ? scriptWrites(rest, language).paths : writes.paths);
    for (const [path, how] of taken) {
      // What it writes beside a file, to put it in its place, was never there for anybody.
      const isItsOwn = how === 'move' && written.delete(path);
      this.#mayRemove(path, what, how === 'folder', isItsOwn ? { aside: true } : {});
    }
    // It may take a file away and then write one of the same name, or it only holds the name.
    const isSure = writtenForSure(text, language);
    for (const path of writes.paths)
      if (!taken.has(path) || written.has(path)) {
        const more = isSure.has(path) && !taken.has(path) ? {} : { unproven: true as const };
        this.#targets([{ text: path, place: this.#place }], 'update', what, more);
      }
    for (const script of commandsIn(text, language)) this.#inside(script, depth);
    if (writes.unknown) this.#lost(what);
  }
}

/** How a statement begins that writes the file whose name stands in it. */
const WRITES_FILE: Partial<Record<ScriptLanguage, RegExp>> = {
  python:
    /^\s*(?:with |\w+ ?= ?)?(?:open|(?:pathlib\.)?Path)\(\s*(['"])([^'"]+)\1\s*(?:,\s*['"][wxa]|\)\.write_)/,
  javascript:
    /^\s*(?:require\((?:'(?:node:)?fs'|"(?:node:)?fs")\)|\w+)\.writeFileSync\(\s*(['"])([^'"]+)\1/,
};
const LEAVES_EARLY = /\b(?:exit|quit|return|SystemExit)\b/;
/** Inside of a block, or the head of one. */
const WAITS =
  /^(?:\s|[})]|(?:if|elif|else|for|while|def|class|try|except|finally|async|function|do|switch|match)\b)/;

/** The files that a script has written when it passed: in a line that waits for no condition. */
function writtenForSure(text: string, language: ScriptLanguage): Set<string> {
  const names = new Set<string>();
  const form = WRITES_FILE[language];
  spend(text.length);
  if (!form || LEAVES_EARLY.test(text)) return names;
  let depth = 0;
  for (const line of text.replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|`[^`]*`/g, '``').split('\n')) {
    if (depth === 0 && !WAITS.test(line))
      for (const statement of line.split(';')) {
        const [, , name] = form.exec(statement) ?? [];
        if (name) names.add(name);
      }
    const signs = line.replace(/'[^']*'|"[^"]*"/g, '');
    depth += signs.split(/[{(]/).length - signs.split(/[})]/).length;
  }
  return names;
}

/** Behind such a word stands the script itself. */
const IS_SCRIPT: Record<ScriptLanguage, RegExp> = {
  python: /^-[a-zA-Z]*c$/,
  javascript: /^(?:-e|-p|-pe|--eval|--print|eval)$/,
  other: /^(?:-e|-p|-pe|--eval|--print|eval)$/,
};

/** Where a call of a script begins that takes away what its first words name. */
const TAKES_AWAY: Record<ScriptLanguage, RegExp> = {
  python:
    /\b(?:os\.(?:remove|unlink|renames?|replace)|shutil\.(?:move|rmtree))\s*\(|\bPath\((?=[^()\n]*\)\.unlink\()/,
  javascript: /\b(?:unlink|rm|rename)(?:Sync)?\s*\(/,
  other: /\b(?:unlink|rename|FileUtils\.(?:rm\w*|mv)|File\.(?:delete|rename))\b[\s(]/,
};
const MOVES = /rename|replace|\bmove|\bmv/;
const TAKES_FOLDERS = /rmtree|\brm|rm_/;

/** Where a call of a script begins that runs a command. */
const RUNS: Partial<Record<ScriptLanguage, RegExp>> = {
  python: /\b(?:os\.system|subprocess\.(?:run|call|check_call|check_output|Popen))\s*\(/g,
  javascript: /\b(?:execSync|exec|execFileSync|spawnSync|spawn)\s*\(/g,
};

/** The commands that a script runs to move or remove something, as far as it holds their text. */
function commandsIn(text: string, language: ScriptLanguage): string[] {
  const runs = RUNS[language];
  if (!runs || !/\b(?:rm|mv|unlink)\b/.test(text)) return [];
  return [...text.matchAll(runs)].slice(0, MAX_CALLS).flatMap(({ index, 0: call }) => {
    const given = text.slice(index + call.length, index + call.length + MAX_GIVEN);
    // `execFileSync('rm', ['-f', 'a'])`
    const [first, ...more] = textsIn(given.replace(/^(\s*(['"`])[\w./-]+\2\s*,\s*)\[/, '$1'));
    if (first === undefined) return [];
    const isList = more.length > 0 || /^\s*\[/.test(given);
    const words = isList ? [first, ...more.map((word) => `'${word}'`)] : [first];
    return /^(?:.*[;&|]\s*)?(?:git )?(?:rm|mv|unlink)\b/.test(words.join(' '))
      ? words.join(' ')
      : [];
  });
}
/** Texts and remarks. They can hold the same words, and call nothing. */
const CALLS_NOTHING =
  /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`|#[^\n]*|\/\/[^\n]*|\\[\s\S]/;
/** Texts, one behind the other, that nothing is added to. */
const TEXTS = /^\s*[[(]?\s*((?:r?(['"`])[^'"`\n]+\2[ \t]*(?:,\s*|(?=[\]);}\n]|or\b|$)))+)/;
const VARIABLE = /^\s*([A-Za-z_]\w*)\s*[,);:]/;
const MAX_CALLS = 100;
/** As far behind a call or a `=` its names are looked for. */
const MAX_GIVEN = 2000;

/** How a script takes a name away: it moves it, or removes a file or a whole folder. */
type Taking = 'move' | 'file' | 'folder';

/** The names that a script takes away, as far as they stand in it as plain text, and what else it does. */
function takenAway(
  text: string,
  language: ScriptLanguage,
): { taken: Map<string, Taking>; rest: string } {
  const taken = new Map<string, Taking>();
  let rest = '';
  let from = 0;
  const calls = new RegExp(`(${TAKES_AWAY[language].source})|${CALLS_NOTHING.source}`, 'g');
  let count = 0;
  for (const { index, 0: whole, 1: call } of text.matchAll(calls)) {
    if (!call) continue;
    count += 1;
    if (count > MAX_CALLS) break;
    const given = text.slice(index + whole.length, index + whole.length + MAX_GIVEN);
    const texts = textsIn(given);
    const how = MOVES.test(call) ? 'move' : TAKES_FOLDERS.test(call) ? 'folder' : 'file';
    // `unlink "a", "b"` of Perl takes all of them. Another call moves the first to the second.
    const names = language === 'other' && how !== 'move' ? texts : texts.slice(0, 1);
    for (const name of names.length > 0 ? names : valuesOf(text, given)) taken.set(name, how);
    rest += text.slice(from, index);
    from = index + whole.length + given.length - given.replace(/^[^,)\n]*/, '').length;
  }
  return { taken, rest: rest + text.slice(from) };
}

const textsIn = (text: string) =>
  [...(TEXTS.exec(text)?.[1] ?? '').matchAll(/(['"`])([^'"`\n]+)\1/g)]
    .map(([, , name = '']) => name)
    .filter((name) => !name.includes('${'));

/** What the variable that is given stands for: a text, or each of some in `for f in ['a', 'b']`. */
function valuesOf(text: string, given: string, depth = 0): string[] {
  const [, name] = VARIABLE.exec(given) ?? [];
  if (name === undefined || depth > 2) return [];
  spend(text.length);
  const set = new RegExp(`(?<![\\w.])${name}\\s*(?:=(?!=)|\\bin\\b|\\bof\\b)`).exec(text);
  if (!set) return [];
  const begin = set.index + set[0].length;
  const value = text.slice(begin, begin + MAX_GIVEN);
  const texts = textsIn(value);
  return texts.length > 0 ? texts : valuesOf(text, value, depth + 1);
}

/** The words that are neither options nor their values. */
function withoutValues(args: readonly Word[], valued: string): Word[] {
  const names = valued.split(' ');
  const out: Word[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const text = args[i]?.text ?? '';
    if (names.includes(text) || (/^-[a-zA-Z]{2,}$/.test(text) && names.includes(`-${text.at(-1)}`)))
      i += 1;
    else if (!/^-./.test(text)) out.push(args[i] as Word);
  }
  return out;
}

/** `.env` for `.env.example`: the new name is the old one without its ending, so it is no folder. */
function isShorterName(to: string, from = ''): boolean {
  const last = (path: string) => path.replace(/^.*\//, '');
  const name = last(to);
  if (name === '' || !last(from).startsWith(`${name}.`)) return false;
  // `cp config.json config` copies into a folder of that name.
  return (
    name.startsWith('.') ||
    /\.(?:example|sample|template|tmpl|dist|default|bak|backup|orig|old|new|tmp)$/.test(from)
  );
}
