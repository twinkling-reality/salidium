import { spend, withinSteps } from '../shell/readingSteps.ts';
import { BETWEEN_WORDS, RUNS_A_COMMAND } from '../shell/scriptFlow.ts';
import {
  namesFiles,
  type ScriptLanguage,
  type ScriptText,
  scriptTexts,
} from '../shell/scriptWrites.ts';
import { factsOfCommand, isInAName, mostThatKeeps, sameFacts } from './facts.ts';
import { kindsOfNames } from './kindsOfNames.ts';
import { namesCredential } from './redactText.ts';
import {
  CHANGES_FOLDER,
  folderBehind,
  folderNow,
  goAfter,
  goInto,
  goTo,
  HOLDS_SETTINGS,
  hasOwnPlace,
  inFolder,
  invocation,
  isCredentialDumpCommand,
  isSensitiveByItself,
  isSensitiveFileWord,
  isSensitivePath,
  isSensitivePathInText,
  isSensitiveShellWord,
  type Place,
  SHELL_KEYWORDS,
  SUPPRESSED,
  tellsOfFiles,
  WORDS_OF_RULES,
} from './sensitivePaths.ts';
import { type Calls, type FunctionCall, NO_CALL, ShellNames, withUnknown } from './shellNames.ts';

/**
 * Takes the text out of a command that is on its way into a sensitive file: what an `echo` or a
 * here-document puts into `.env`, the values that `sed -i` sets there, the lines of a patch. The
 * command itself stays readable, with the file it writes.
 */

interface Edit {
  from: number;
  to: number;
  /** What stands there afterwards, if not the usual mark. */
  text?: string;
  /** One text of a script among others, which can also be a part of a file name or a command. */
  inScript?: true;
  /** What a command puts there that is known to write, so it is one in any text. */
  sure?: true;
  /** It is itself what the file gets, so it goes also where a reader takes it for a command. */
  fixed?: true;
  /** What goes instead where a file or a check would go with the whole. */
  parts?: () => Edit[];
  /** It is the value of one setting, so what looks like the name of one in it is a part of it. */
  isValue?: true;
  /** The names of the settings in it stay. */
  keepsNames?: true;
  /** It is only the name of a setting, whose value a command makes. */
  isName?: true;
}

const moved = (list: Edit[], by: number): Edit[] =>
  list.map((edit) => {
    const { parts } = edit;
    const next = { ...edit, from: edit.from + by, to: edit.to + by };
    return parts ? { ...next, parts: () => moved(parts(), by) } : next;
  });

/** A part of a word that may hold a command of its own: in quotes, `$(...)` or backquotes. */
interface Inner {
  from: number;
  to: number;
  kind: "'" | '"' | '(';
}

interface Word {
  text: string;
  from: number;
  to: number;
  quoted: boolean;
  /** Its quotes do more than hold one text, so a place in `text` is not one in the command. */
  joined: boolean;
  inner: Inner[];
  /** The commands in it, also those inside double quotes. */
  runs: Array<{ from: number; to: number }>;
}

interface Given extends Edit {
  word?: Word;
  /** The shell puts its variables into the body, as its end is named without quotes. */
  expands?: boolean;
  /** The body has an end. Without one, what it holds is read as a part of the command. */
  ended?: boolean;
}

/** Puts one more behind those that a list in a map has. */
function addTo<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

interface Stage {
  words: Word[];
  /** The bodies of its here-documents, and the words of its here-strings. */
  given: Given[];
  outputs: string[];
  /** What it prints goes into one of them, and nothing of it on through a pipe. */
  leaves?: true;
  /** Commands whose text it reads, as in `done < <(printf a)`. */
  inputs: Word[];
  /** The files it reads, as in `cat < draft`. */
  reads: string[];
  /** The name of a list whose words these are, as in `FILES=(a b)`. */
  list?: string;
  /** They stand behind those that the list has, as in `FILES+=(a b)`. */
  adds?: boolean;
  /** It runs only if what stands before it went well, or not. */
  maybe?: boolean;
  /** The pipeline it stands in. */
  line: number;
  /** The pipelines that a loop, a group or a condition around it is a part of. */
  within: readonly number[];
  /** The shells in brackets around it, each by a number of its own. A `cd` in one ends with it. */
  shells: readonly number[];
}

/** Nothing is written into a file without one of these. */
const MAY_WRITE =
  />|\btee\b|\s-\w*i|--in-place|\binplace\b|\*\*\* |\+\+\+ |write|append|output|put_contents|dump|save|open|set_key|\b(?:mv|cp|dd|ed|ex|vim?|install|sponge)\b/i;
const MAX_NESTED = 4;
const OPENS = new Set(['if', 'for', 'while', 'until', 'case', 'select', '{']);
/** What stands deeper than this counts as a part of the last of them. */
const MAX_GROUPS = 50;
const CLOSES = new Set(['fi', 'done', 'esac', '}']);
const PLAIN = /[^\s\\'"$`|;&()<>]+/y;
const DELIMITER = /<<-?[ \t]*(?:(['"])([^\n]*?)\1|\\?([^\s'"|;&<>()`$\\]+))/y;
/** Stands for a backslash inside double quotes, so that every other place stays where it was. */
const ESCAPED = '\u0001';

const at = (pattern: RegExp, text: string, from: number) => {
  pattern.lastIndex = from;
  return pattern.exec(text);
};

/**
 * Where a line that ends a here-document stands, at or after a place. One that is set in ends it
 * only when none stands at the margin, as where the whole command is set in.
 */
function lineFinder(command: string) {
  let lines: Map<string, Array<{ from: number; to: number }>> | undefined;
  const reached = new Map<string, number>();
  const find = (key: string, after: number) => {
    const same = lines?.get(key) ?? [];
    // The places asked for only grow, apart from a part of the command that is read again.
    let i = reached.get(key) ?? 0;
    if (i > 0 && (same[i - 1]?.from ?? 0) >= after) i = 0;
    while (i < same.length && (same[i]?.from ?? 0) < after) i++;
    reached.set(key, i);
    return same[i];
  };
  return (word: string, after: number, isSetIn = false) => {
    if (!lines) {
      lines = new Map();
      for (const m of command.matchAll(/[^\n\r]+/g)) {
        const text = m[0].trim();
        const line = { from: m.index, to: m.index + m[0].length };
        const keys = [text];
        if (!/^\s/.test(m[0])) keys.push(`\n${text}`);
        // `<<-` is ended by a line that is set in with tabs.
        if (/^\t*\S/.test(m[0])) keys.push(`\t${text}`);
        for (const key of keys) {
          const same = lines.get(key);
          if (same) same.push(line);
          else lines.set(key, [line]);
        }
      }
    }
    return find(`${isSetIn ? '\t' : '\n'}${word}`, after) ?? find(word, after);
  };
}

interface Reading {
  stages: Stage[];
  /** The functions it defines, with the pipeline that their body is a part of. */
  functions: Map<string, number>;
  /** The loops, each by the pipeline it is a part of. */
  loops: Set<number>;
  /** Where one command ends and the next begins, outside of quotes and here-documents. */
  ends: number[];
  /** A quote or a bracket was never closed: the command was cut, or read wrongly. */
  leftOpen: boolean;
}

function read(command: string): Reading {
  spend(command.length);
  const lineOf = lineFinder(command);
  const stages: Stage[] = [];
  const functions = new Map<string, number>();
  const loops = new Set<number>();
  const ends: number[] = [];
  let leftOpen = false;

  /** The place of the character that closes what opens at `from`. */
  const closing = (from: number): number => {
    const first = command[from] ?? '';
    const open: string[] = [first];
    let waiting: Array<{ word: string; isSetIn: boolean }> = [];
    for (let i = from + 1; i < command.length; i++) {
      const char = command[i];
      const inside = open.at(-1);
      if (char === '\\') i++;
      else if (inside === '"') {
        if (char === '"') open.pop();
        else if (char === '`') open.push('`');
        else if (char === '$' && command[i + 1] === '(') {
          open.push('(');
          i++;
        }
      } else if (char === (inside === '(' ? ')' : '`')) open.pop();
      else if (char === '"' || char === '`' || char === '(') open.push(char);
      else if (char === "'") {
        const end = command.indexOf("'", i + 1);
        if (end < 0) break;
        i = end;
      } else if (char === '#' && /\s/.test(command[i - 1] ?? '')) {
        const end = command.indexOf('\n', i);
        if (end < 0) break;
        i = end - 1;
      } else if (char === '<' && command[i + 1] === '<') {
        const m = command[i + 2] === '<' ? null : at(DELIMITER, command, i);
        if (m) waiting.push({ word: m[2] ?? m[3] ?? '', isSetIn: m[0][2] === '-' });
        i += m ? m[0].length - 1 : 2;
      } else if (char === '\n' && waiting.length > 0) {
        for (const { word, isSetIn } of waiting)
          i = Math.max(i, (lineOf(word, i, isSetIn)?.to ?? 0) - 1);
        waiting = [];
      }
      if (open.length === 0) return i;
    }
    leftOpen = true;
    return command.length;
  };

  const wordAt = (from: number): Word => {
    const word: Word = {
      text: '',
      from,
      to: from,
      quoted: false,
      joined: false,
      inner: [],
      runs: [],
    };
    let i = from;
    while (i < command.length) {
      const plain = at(PLAIN, command, i)?.[0];
      if (plain) {
        word.text += plain;
        i += plain.length;
        continue;
      }
      const char = command[i] ?? '';
      const next = command[i + 1];
      if (char === '\\') {
        if (next === '\n') i += 2;
        else {
          word.text += next ?? '';
          word.joined ||= next === "'" || next === '"';
          i += 2;
        }
        continue;
      }
      if (char === '$' && next === "'") {
        let end = i + 2;
        while (end < command.length && command[end] !== "'") end += command[end] === '\\' ? 2 : 1;
        leftOpen ||= end >= command.length;
        word.text += command.slice(i + 2, end);
        word.quoted = true;
        word.joined = true;
        i = end + 1;
        continue;
      }
      if (char === '$' && next === '"') {
        i++;
        continue;
      }
      if (char === "'") {
        const found = command.indexOf("'", i + 1);
        leftOpen ||= found < 0;
        const end = found < 0 ? command.length : found;
        word.inner.push({ from: i + 1, to: end, kind: "'" });
        word.text += command.slice(i + 1, end);
        word.quoted = true;
        i = end + 1;
        continue;
      }
      if (char === '"') {
        const end = closing(i);
        word.inner.push({ from: i + 1, to: end, kind: '"' });
        for (let k = i + 1; k < end; k++) {
          if (command[k] === '\\') k++;
          else if (command[k] === '`' || (command[k] === '$' && command[k + 1] === '(')) {
            const from = command[k] === '`' ? k : k + 1;
            k = closing(from);
            word.runs.push({ from: from + 1, to: Math.min(k, end) });
          }
        }
        word.text += command.slice(i + 1, end).replace(/\\(["\\$`])/g, '$1');
        word.quoted = true;
        i = end + 1;
        continue;
      }
      const bracket = char === '`' ? i : next === '(' && '$<>'.includes(char) ? i + 1 : -1;
      if (bracket >= 0) {
        const end = closing(bracket);
        word.inner.push({ from: bracket + 1, to: end, kind: '(' });
        word.runs.push({ from: bracket + 1, to: end });
        word.text += command.slice(i, end + 1);
        i = end + 1;
        continue;
      }
      if (char !== '$') break;
      word.text += char;
      i++;
    }
    word.to = Math.min(i, command.length);
    word.joined ||= word.inner.filter((part) => part.kind !== '(').length > 1;
    return word;
  };

  let lines = 0;
  /** The loops, groups and conditions that are open here, with the pipeline each is a part of. */
  const open: Array<{ line: number; shell?: number }> = [];
  let within: readonly number[] = [];
  let shells: readonly number[] = [];
  const newStage = (line: number): Stage => ({
    words: [],
    given: [],
    outputs: [],
    inputs: [],
    reads: [],
    line,
    within,
    shells,
  });
  let stage = newStage(0);
  /** Whether the next word is the name of a command. */
  let leads = true;
  let piped = false;
  let expects: 'output' | 'input' | 'given' | undefined;
  /** Not what a command prints goes there, but its errors: `2> errors.txt`. */
  let isOther = false;
  let waiting: Array<{ word: string; isSetIn: boolean; expands: boolean; stage: Stage }> = [];
  /** The name of a function whose body comes next, which can be on another line. */
  let defines: string | undefined;
  const endStage = (line = stage.line) => {
    expects = undefined;
    leads = true;
    const { words, given, outputs } = stage;
    if (words.length > 0)
      defines = words.length === 2 && words[0]?.text === 'function' ? words[1]?.text : undefined;
    if (words.length + given.length + outputs.length > 0 || waiting.at(-1)?.stage === stage)
      stages.push(stage);
    stage = newStage(line);
  };
  const endLine = () => {
    lines += 1;
    endStage(lines);
  };
  const isIn = () => {
    within = open.map(({ line }) => line);
    shells = open.flatMap(({ shell }) => shell ?? []);
  };
  const enter = (bracket: boolean) => {
    if (defines !== undefined) functions.set(defines, stage.line);
    defines = undefined;
    lines += 1;
    open.push({ line: stage.line, ...(bracket ? { shell: lines } : {}) });
    if (open.length <= MAX_GROUPS) isIn();
  };
  /** Goes on in the pipeline that the last loop, group or condition is a part of. */
  const leave = (): number => {
    const { line } = open.pop() ?? stage;
    if (open.length < MAX_GROUPS) isIn();
    return line;
  };

  let i = 0;
  while (i < command.length) {
    const char = command[i] ?? '';
    const next = command[i + 1];
    if (/[\n;|]/.test(char) || (char === '&' && next !== '>')) ends.push(i);
    if (char === '\n') {
      i++;
      const goesOn = piped && stage.words.length === 0;
      for (const body of waiting) {
        const last = lineOf(body.word, i, body.isSetIn);
        const end = last ? last.from - 1 : command.length;
        const { expands, stage } = body;
        if (end > i)
          stage.given.push({ from: i, to: end, text: SUPPRESSED, expands, ended: !!last });
        if (last) i = last.to;
      }
      waiting = [];
      if (!goesOn) endLine();
    } else if (/\s/.test(char)) i++;
    else if (char === '\\' && next === '\n') i += 2;
    else if (char === '#' && /[\s;&|()]/.test(command[i - 1] ?? ' ')) {
      const end = command.indexOf('\n', i);
      i = end < 0 ? command.length : end;
    } else if (char === '&' && next === '>') i++;
    else if (char === '|' && next !== '|') {
      endStage();
      piped = true;
      i += next === '&' ? 2 : 1;
    } else if (char === ';' || char === '&' || char === '|') {
      endLine();
      if (next === char && char !== ';') stage.maybe = true;
      i += next === char ? 2 : 1;
    } else if (char === '(') {
      const last = stage.words.at(-1)?.text ?? '';
      const [, list, adds] = (command[i - 1] === '=' && /^(\w+)(\+?)=$/.exec(last)) || [];
      const isNamed = stage.words.length === 1 || stage.words[0]?.text === 'function';
      const brackets = /^\(\s*\)/.exec(command.slice(i, i + 20))?.[0];
      if (brackets && isNamed && !list) {
        // What defines a function is no call of it.
        stage = newStage(stage.line);
        leads = true;
        defines = last;
        i += brackets.length;
        continue;
      }
      endStage();
      enter(true);
      stage = newStage(lines);
      if (list) stage.list = list;
      if (adds) stage.adds = true;
      i++;
    } else if (char === ')') {
      // In a `case` it ends a pattern, and nothing that was opened.
      if (open.at(-1)?.shell !== undefined) endStage(leave());
      else endLine();
      i++;
    } else if ((char === '>' || char === '<') && next !== '(') {
      if (char === '<' && next === '<' && command[i + 2] !== '<') {
        const m = at(DELIMITER, command, i);
        const expands = !/['"\\]/.test(m?.[0] ?? '');
        const isSetIn = m?.[0][2] === '-';
        if (m) waiting.push({ word: m[2] ?? m[3] ?? '', isSetIn, expands, stage });
        i += m?.[0].length ?? 2;
        continue;
      }
      const sign = at(/>>|>\||>&|><|>|<<<|<&|<>|</y, command, i)?.[0] ?? char;
      i += sign.length;
      expects = sign === '<<<' ? 'given' : sign.startsWith('>') ? 'output' : 'input';
      // `2>&1` names a descriptor, not a file.
      if (sign.endsWith('&')) {
        const descriptor = at(/[\d-]+/y, command, i)?.[0];
        if (descriptor) {
          expects = undefined;
          isOther = false;
        }
        i += descriptor?.length ?? 0;
      }
    } else {
      const word = wordAt(i);
      i = Math.max(word.to, i + 1);
      if (/^\d$/.test(word.text) && !word.quoted && /[<>]/.test(command[i] ?? '')) {
        isOther = word.text !== '1';
        continue;
      }
      piped = false;
      if (expects === 'given') stage.given.push({ from: word.from, to: word.to, word });
      else if (expects === 'output') {
        stage.outputs.push(word.text);
        if (!isOther) stage.leaves = true;
      } else if (expects === 'input' && word.runs.length > 0) stage.inputs.push(word);
      else if (expects === 'input') stage.reads.push(word.text);
      else if (expects === undefined) {
        stage.words.push(word);
        if (word.text === '{' && stage.words.length === 3 && stage.words[0]?.text === 'function') {
          defines = stage.words[1]?.text;
          stage.words = [word];
          leads = true;
        }
        if (leads && !word.quoted) {
          if (OPENS.has(word.text)) {
            if (/^(?:for|while|until|select)$/.test(word.text)) loops.add(stage.line);
            enter(false);
            stage = { ...stage, line: lines, within };
          } else if (CLOSES.has(word.text)) stage = { ...stage, line: leave(), within };
        }
        leads &&= SHELL_KEYWORDS.has(word.text);
      }
      expects = undefined;
      isOther = false;
    }
  }
  endStage();
  return { stages, functions, loops, ends, leftOpen };
}

/** The words of a text as a shell hands them on: without their quotes, and each put together. */
export const shellWords = (text: string): string[] =>
  read(text).stages.flatMap(({ words, given }) =>
    [...words, ...given.flatMap(({ word }) => word ?? [])].map((word) => word.text),
  );

const WRITERS = new Set(['echo', 'printf', 'print']);
const STREAM_EDITORS = /^(?:g?sed|perl|ruby|g?awk|yq)$/;
const IN_PLACE = /^(?:-[a-zA-Z0-9]*i|--in-place|\binplace\b|inplace$)/;
/** An address and `d`, `p` or `q`, which sets nothing. */
const ONLY_DELETES = /^(?:[\d$,]*|\/[^/]*\/I?)[dpq]$/;
/** A value behind the name of a setting, as in `^KEY=abc`. */
const HAS_VALUE = /[=:]\s*["']?[\w+@!#%-]/;
/** A name alone, or what stands between a name and its value. */
const NO_VALUE = /^(?:[A-Z][A-Z0-9_]*|(?:[\s=:,;|#]|\\[nt])*)$/;
/** Programs that write the file they are given. */
const FILE_WRITERS = new Set([
  'tee',
  'sponge',
  'ed',
  'ex',
  'vi',
  'vim',
  'nvim',
  'patch',
  'dd',
  'install',
]);
/** Programs whose words are the names of files, apart from their options. */
const OF_FILES_ONLY = /^(?:tee|patch|install|cp|mv|rm|ln|cat|head|tail|touch|mkdir|cd|ls)$/;
/** Programs whose words say what they print. */
const PRINTS_ITS_TEXT = /^(?:jq|g?awk|(?:ba|z|da|k)?sh|python[\d.]*|node|ruby|perl|php)$/;
const COPIES = new Set(['mv', 'cp', 'ln', 'install', 'scp', 'rsync']);
/** The same in a script: `os.replace("draft", ".env")` and `Path("draft").rename(".env")`. */
const COPIES_IN_SCRIPT =
  /\b(?:(?:replace|rename|move|copy\w*|(?:sym)?link)(?:Sync)?\(|Path\()\s*["']([^"'\n]{1,300})["'](?:\s*,|\)\.(?:replace|rename)\()\s*["']([^"'\n]{1,300})["']/g;

interface Call {
  executable: string;
  args: Word[];
  /** The words of a `find` that runs the call for each file. */
  files?: Word[];
  /** It takes its files from what stands before it, as `xargs` hands them on. */
  viaXargs?: boolean;
  /** The folders to which it goes first, as `env -C` and `docker exec -w` are told. */
  folders?: string[];
}

/** What stands before a command in a Dockerfile, a workflow, a Makefile or a table of cron. */
const BEFORE_A_COMMAND = /^(?:RUN|-|[\w-]+:|[\d*/,-]+)$/;

function callOf(stage: Stage): Call | undefined {
  const writer = stage.words.findIndex((word) => !BEFORE_A_COMMAND.test(word.text));
  const name = stage.words[writer]?.text.replace(/^[@+-]+/, '') ?? '';
  if (WRITERS.has(name)) return { executable: name, args: stage.words.slice(writer + 1) };
  const call = invocation(stage.words.map((word) => word.text));
  if (!call) return undefined;
  const { executable, viaXargs, folders } = call;
  const args = call.args.length > 0 ? stage.words.slice(-call.args.length) : [];
  const runs =
    executable === 'find' ? args.findIndex(({ text }) => /^-(?:exec|ok)/.test(text)) : -1;
  if (runs < 0) return { executable, args, viaXargs, folders };
  const inner = callOf({ ...stage, words: args.slice(runs + 1) });
  // `-not -name .env` leaves a file out.
  const isOut = (i: number) => /^(?:!|-not)$/.test(args[i - 2]?.text ?? '');
  return inner && { ...inner, files: args.slice(0, runs).filter((_, i) => !isOut(i)) };
}

/** Of the calls from one place, one for all whose arguments no rule can tell apart in any word. */
function oneOfEachCall(calls: readonly FunctionCall[]): FunctionCall[] {
  return [...Map.groupBy(calls, ({ from }) => from).values()].flatMap((some) => {
    // A function can put other texts before and behind each of them.
    const given = new Map(
      some.map((call) => [call.args.map(({ text }) => `}${text}$`).join(' '), call]),
    );
    return oneOfEachKind([...given.keys()]).flatMap((one) => given.get(one) ?? []);
  });
}

/**
 * For each command the calls of the function around it, one for each time that it is called, also
 * from another function, and its texts with the arguments as `shift` left them there. `isShort`: one
 * call stands for all of its kind.
 */
function callsAround(
  { stages, functions, loops }: Reading,
  calls: ReadonlyArray<Call | undefined>,
  isShort: boolean,
): {
  callsAt: (k: number) => Calls;
  textAt: (k: number, text: string) => string;
  /** Whether a call was left out. */
  leavesOut: () => boolean;
} {
  const bodies = new Set(functions.values());
  const bodyAt = (k: number) => stages[k]?.within.findLast((line) => bodies.has(line)) ?? -1;
  const calledFrom = new Map<number, number[]>();
  const shifts = new Map<number, number[]>();
  if (functions.size > 0)
    for (const [k, call] of calls.entries()) {
      const body = functions.get(call?.executable ?? '');
      if (body !== undefined) addTo(calledFrom, body, k);
      if (call?.executable === 'shift') addTo(shifts, bodyAt(k), k);
    }

  /** How many arguments are gone there, or nothing where that is not sure. */
  const movedAt = (k: number): number | undefined => {
    let moved = 0;
    for (const at of shifts.get(bodyAt(k)) ?? []) {
      const { within = [], maybe } = stages[at] ?? {};
      spend(1 + within.length);
      const again = within.some((line) => loops.has(line) && stages[k]?.within.includes(line));
      if (at > k && !again) continue;
      const count = Number(calls[at]?.args[0]?.text ?? 1);
      if (maybe || Number.isNaN(count) || !bodies.has(within.at(-1) ?? -1)) return undefined;
      moved += count;
    }
    return moved;
  };
  const textAt = (k: number, text: string): string => {
    spend(1 + text.length);
    const own = text.replaceAll(ESCAPED, '');
    if (shifts.size === 0 || !/\$\{?\d/.test(own)) return own;
    const moved = movedAt(k);
    return own.replace(/\$\{(\d+)|\$(\d)/g, (_, braced?: string, plain?: string) => {
      const nth = moved === undefined ? '@' : Number(braced ?? plain) + moved;
      return `\${${nth}${braced ? '' : '}'}`;
    });
  };

  let isLeftOut = false;
  const found = new Map<number, Calls>([[-1, NO_CALL]]);
  const callsOf = (body: number, depth = 0): Calls => {
    const known = found.get(body);
    if (known || depth > MAX_GROUPS) return known ?? NO_CALL;
    // One that calls itself is read there as if nobody had called it.
    found.set(body, NO_CALL);
    const list = (calledFrom.get(body) ?? []).flatMap((k) =>
      callsOf(bodyAt(k), depth + 1).map((from): FunctionCall => {
        const args = (calls[k]?.args ?? []).flatMap(({ text }) =>
          ALL_ARGUMENTS.test(text) ? (from?.args ?? []) : [{ text: textAt(k, text), call: from }],
        );
        spend(100 + args.length);
        return { at: k, args, from };
      }),
    );
    const kept = isShort ? oneOfEachCall(list) : list;
    isLeftOut ||= kept.length < list.length;
    if (kept.length > 0) found.set(body, kept);
    return found.get(body) ?? NO_CALL;
  };
  return { callsAt: (k) => callsOf(bodyAt(k)), textAt, leavesOut: () => isLeftOut };
}

/** When a command is run: the places of the calls around it, the outermost first, and its own. */
type Turn = readonly number[];
const turnOf = (k: number, call: FunctionCall | undefined): Turn =>
  call ? [...turnOf(call.at, call.from), k] : [k];
/** Above nothing when the first is run behind the second, as far as the text of the command tells. */
const compareTurns = (one: Turn, other: Turn): number => {
  let i = 0;
  while (i < one.length && one[i] === other[i]) i++;
  return (one[i] ?? -1) - (other[i] ?? -1);
};

/** A file that is copied or moved: when, whether into a sensitive one, and whether it is gone then. */
interface Move {
  turn: Turn;
  sensitive: boolean;
  isLast: boolean;
  /** The files it goes into, which can be drafts themselves. */
  into: readonly string[];
}

/** A path without the parts that lead nowhere, as `./draft` and `out//draft`. */
const plainPath = (path: string): string =>
  path.replace(/\/(?:\.?\/)+/g, '/').replace(/^(?:\.\/)+/, '');

const OPEN_IN_PATTERN = /\[[^\]]*\]|\{[^{}]*\}|[*?]/;

/** Whether a name can be one of those that a pattern such as `out/*.part` stands for. */
function fitsPattern(pattern: string, name: string): boolean {
  const parts = pattern.split(OPEN_IN_PATTERN);
  spend(parts.length);
  let from = 0;
  for (const [i, part] of parts.entries()) {
    const at = i === parts.length - 1 ? name.length - part.length : name.indexOf(part, from);
    if (at < from || !name.startsWith(part, at) || (i === 0 && at > 0)) return false;
    from = at + part.length;
  }
  return pattern.split('/').length === name.split('/').length;
}

/**
 * Whether what is written into a file at some turn gets into a sensitive one: by a copy behind it,
 * up to the one that takes the file away. Where none stands behind it, as in a loop that moves the
 * file first, each counts.
 */
function draftsAmong(moves: Map<string, Move[]>): (name: string, turn: Turn) => boolean {
  const all = [...moves].flatMap(([name, list]) => list.map((move) => ({ name, ...move })));
  if (!all.some(({ sensitive }) => sensitive)) return () => false;
  spend(all.length * (1 + Math.ceil(Math.log2(all.length))));
  /** For each file its moves, the last one first, and whether what it holds before gets there. */
  const orders = new Map<string, Array<{ turn: Turn; gets: boolean }>>();
  /** The files that get there at any time. */
  const drafts = new Set<string>();
  const patterns = [...moves.keys()].filter((name) => OPEN_IN_PATTERN.test(name));
  /** Whether it is so for a file, or for a pattern that stands for it. */
  const isSoFor = (name: string, isSo: (name: string) => boolean): boolean =>
    isSo(name) || patterns.some((one) => fitsPattern(one, name) && isSo(one));
  /** Whether it gets there by a copy behind a turn, or nothing where none stands behind it. */
  const isMovedBehind = (name: string, turn: Turn): boolean | undefined => {
    const order = orders.get(name) ?? [];
    let [from, to] = [0, order.length];
    while (from < to) {
      spend(1);
      const middle = (from + to) >> 1;
      if (compareTurns(order[middle]?.turn ?? [], turn) > 0) from = middle + 1;
      else to = middle;
    }
    return order[from - 1]?.gets;
  };
  // From the last on, since a copy can be a draft itself: `cp draft next; mv next .env`.
  for (const { name, turn, sensitive, isLast, into } of all.sort((a, b) =>
    compareTurns(b.turn, a.turn),
  )) {
    const goesOn =
      sensitive || into.some((other) => isSoFor(other, (one) => !!isMovedBehind(one, turn)));
    const isKept = !isLast && !!orders.get(name)?.at(-1)?.gets;
    addTo(orders, name, { turn, gets: goesOn || isKept });
    if (goesOn) drafts.add(name);
  }
  return (name, turn) => isSoFor(name, (one) => isMovedBehind(one, turn) ?? drafts.has(one));
}

/** An argument that hands on all that a function was given. */
const ALL_ARGUMENTS = /^\$(?:[@*]|\{[@*]\})$/;

/** The words in `$(find . -name .env)`. */
const wordsIn = (word: string): string[] =>
  /^(?:\$\(|`)/.test(word) ? word.split(/[\s"'`()$]+/).filter(Boolean) : [word];
const isOption = (word: Word) => word.text.startsWith('-') && word.text !== '-';
const editsInPlace = ({ executable, args }: Call) =>
  STREAM_EDITORS.test(executable) && args.some((arg) => IN_PLACE.test(arg.text));

/** The words of a call to `sed` or its like that say what to change: the rest are files. */
function editScripts({ args }: Call): Word[] {
  const given = args.filter(
    (arg, i) =>
      /^(?:-[a-zA-Z]*e|--expression)$/.test(args[i - 1]?.text ?? '') ||
      /^(?:-e|--expression=)./.test(arg.text),
  );
  // `yq eval -i ...` names what it does first.
  // So does `gawk -i inplace ...`.
  const first = args.find(
    (arg) => !/^(?:|e|eval|eval-all|inplace)$/.test(arg.text) && !isOption(arg),
  );
  return given.length > 0 || !first ? given : [first];
}

/** Whether a call writes a sensitive file that it names. */
function writesNamed(call: Call, isTarget: (name: string) => boolean): boolean {
  const inPlace = editsInPlace(call);
  if (!inPlace && !FILE_WRITERS.has(call.executable)) return false;
  const scripts = inPlace ? editScripts(call) : [];
  // `dd if=.env` only reads it.
  const files = call.args.filter(
    (arg) => !isOption(arg) && !scripts.includes(arg) && !/^if=/.test(arg.text),
  );
  return [...files, ...(call.files ?? [])].some((arg) => isTarget(arg.text));
}

/** Whether a word only says which lines of a file to take, as in `grep -v "^OLD_FLAG="`. */
function onlyPicks({ executable, args }: Call, word: Word): boolean {
  const { text } = word;
  if (/^[efz]?grep$/.test(executable))
    return !HAS_VALUE.test(text) && (/^\^?#/.test(text) || !/\s/.test(text));
  if (!/^g?awk$/.test(executable) || word !== args.find((arg) => /[{}/$]/.test(arg.text)))
    return false;
  const parts = [...text.matchAll(/"((?:[^"\\]|\\.)*)"|\/((?:[^/\\\n]|\\.)+)\//g)];
  return parts.every(([, said, pattern = '']) =>
    said === undefined ? !HAS_VALUE.test(pattern) : NO_VALUE.test(said),
  );
}

/** The words of a call that may hold what goes into the file. */
function textsOf(
  command: string,
  call: Call | undefined,
  stage: Stage,
  mark: string,
  partsOf: (word: Word) => Edit[],
): Edit[] {
  const out: Edit[] = [];
  if (call && WRITERS.has(call.executable)) {
    let line: Word[] = [];
    for (const [i, word] of call.args.entries()) {
      line.push(word);
      const next = call.args[i + 1];
      if (next && command.slice(word.to, next.from).trim() === '') continue;
      const words = line;
      line = [];
      const parts = words.some(({ runs }) => runs.length > 0)
        ? () => [...aroundItsCommands(command, words), ...words.flatMap(partsOf)]
        : undefined;
      out.push({ from: words[0]?.from ?? word.from, to: word.to, sure: true, fixed: true, parts });
    }
  } else if (call && (editsInPlace(call) || printsEdited(call))) {
    for (const { text, from, to } of editScripts(call))
      if (!ONLY_DELETES.test(text) || HAS_VALUE.test(text))
        out.push({ from, to, text: mark, sure: true, fixed: true });
  } else if (!call || !OF_FILES_ONLY.test(call.executable)) {
    const prints = PRINTS_ITS_TEXT.test(call?.executable ?? '');
    const options = optionValues(command, call?.args ?? []);
    for (const { from, to, value } of options) {
      const fixed = IN_NO_NAME.test(value) || undefined;
      out.push({ from, to, text: mark, sure: true, fixed, isValue: true });
    }
    for (const word of stage.words)
      if (
        word.quoted &&
        !options.some(({ to }) => to === word.to) &&
        (/[\s=:]/.test(word.text) || (prints && /["'][^"']+["']/.test(word.text))) &&
        !isSensitiveShellWord(word.text) &&
        !namesFiles(word.text) &&
        !(call && onlyPicks(call, word))
      ) {
        const { from, to } = word;
        out.push({ from, to, text: mark, sure: prints || undefined, parts: () => partsOf(word) });
      }
  }
  return out;
}

/** `sed` and `perl -p` print the file they are given with their changes. */
const printsEdited = ({ executable, args }: Call): boolean =>
  /^g?sed$/.test(executable) ||
  (executable === 'perl' && args.some(({ text }) => /^-\w*p\w*$/.test(text)));

/** What a program is told to put in for a name, as in `jq --arg name value` and `awk -v name=value`. */
function optionValues(
  command: string,
  args: Word[],
): Array<{ from: number; to: number; value: string }> {
  return args.flatMap((word, i) => {
    const { text, from, to, quoted } = word;
    const before = args[i - 1]?.text ?? '';
    if (isOnlyNames(text, isLiteral(command, word))) return [];
    if (/^--arg(?:json)?$/.test(args[i - 2]?.text ?? '')) return [{ from, to, value: text }];
    const isNamed = /^(?:-v|--var|--set|--set-string|--from-literal)$/.test(before);
    const own = isNamed
      ? /^[\w.-]+=/.exec(text)
      : /^(?:-v|--(?:var|set|set-string|from-literal)=)[\w.-]+=/.exec(text);
    if (!own) return [];
    const value = text.slice(own[0].length);
    return [{ from: quoted ? from : from + own[0].length, to, value }];
  });
}

const SETTING = String.raw`(?:export )?[A-Z]+(?:_[A-Z0-9]+)*=`;
const ONLY_A_SETTING = new RegExp(String.raw`^["']?${SETTING}$`);

/**
 * What stands around the commands in the words of an `echo`, as in `echo "A=$(npm test)"`, from
 * `start` on. A quote that ends behind a command or began before it stays, since without it all that
 * follows is read as a text.
 */
function aroundItsCommands(command: string, words: Word[], start = words[0]?.from ?? 0): Edit[] {
  const out: Edit[] = [];
  let from = start;
  let at = words[0]?.from ?? start;
  let open = '';
  const openAt = (to: number): string => {
    for (; at < to; at += 1) {
      const char = command[at] ?? '';
      if (char === '\\' && open !== "'") at += 1;
      else if (char === open) open = '';
      else if (open === '' && /["']/.test(char)) open = char;
    }
    return open;
  };
  const add = (to: number) => {
    const [before, after] = [openAt(from), openAt(to)];
    const said = command.slice(from, to);
    if (!/[^\s'"]/.test(said)) return;
    const text = `${before ? '' : after}${SUPPRESSED}${after ? '' : before}`;
    const isName = ONLY_A_SETTING.test(said) || undefined;
    out.push({ from, to, text, sure: true, fixed: true, isName });
  };
  for (const run of words.flatMap((word) => word.runs)) {
    add(command[run.from - 1] === '`' ? run.from - 1 : run.from - 2);
    from = run.to + 1;
    at = from;
  }
  add(words.at(-1)?.to ?? from);
  return out;
}

/** A script in a command that writes a sensitive file, with what it is given to work with. */
interface OwnScript {
  /** The command that runs it, by its place. */
  at: number;
  /** The variables and arguments that can go into the file. */
  uses: readonly string[];
  /** Those of them that the shell itself puts into its text. */
  expanded: ReadonlySet<string>;
  args: Word[];
}

interface Pipelines {
  stages: Stage[];
  calls: Array<Call | undefined>;
  functions: Map<string, number>;
  loops: Set<number>;
  /** Those that write a sensitive file, and those with a script in quotes that does. */
  direct: Set<number>;
  nested: Set<number>;
  scripts: OwnScript[];
  mark: string;
  /** What goes of a word, or of a here-document, when it is a script that prints into the file. */
  partsOf: (k: number, text: Word | Given) => Edit[] | undefined;
  /** The calls of the function around a command. */
  callsAt: (k: number) => Calls;
  /** Whether a word can stand for a sensitive file in one of them, or for one moved to its place. */
  isTarget: (k: number, word: string, call: FunctionCall) => boolean;
}

/** The variables that a text asks for, and the arguments, as `1` and `@`. */
const namesIn = (text: string): string[] =>
  [...text.matchAll(/\$\{?[!#]?(\w+|[@*])/g)].map(([, name = '']) => name);
/** Those that the shell puts into a word: not those in single quotes, in `$'...'` or behind a `\\`. */
function expandedIn(command: string, word: Word): Set<string> {
  let text = '';
  let from = word.from;
  for (const inner of word.inner)
    if (inner.kind === "'") {
      text += command.slice(from, inner.from);
      from = inner.to;
    }
  text += command.slice(from, word.to);
  return expanded(text.replace(/\$'(?:\\[\s\S]|[^'\\])*'/g, ''));
}
/** Whether the shell hands a word on as it stands, so that a `$` in it is only a sign. */
const isLiteral = (command: string, word: Word): boolean =>
  word.runs.length === 0 && expandedIn(command, word).size === 0;
const expanded = (text: string) => new Set(namesIn(text.replace(/\\[\s\S]/g, '')));
const IS_ARGUMENT = /^(?:\d+|[@*])$/;
/** Only variables, of which one can also lose an end, as in `${LINE#*=}`. */
const ONLY_NAMES = /^(?:\$(?:\w+|\{\w+(?:\[[^\]]*\])?(?:[#%^,][^{}]*)?\})|[/:=.,_-])+$/;
const IS_SETTING = /^[A-Z]+(?:_[A-Z0-9]+)*$/;
const SAYS_LITTLE = /^(?:.{0,2}|\d+|true|false|none|null)$/i;

const isOnlyNames = (text: string, isLiteral: boolean): boolean =>
  ONLY_NAMES.test(text) && !(isLiteral && text.includes('$'));
/** A text with one of these is no name of a file, a check or a program. */
const IN_NO_NAME = /[\s=:'"`\\;|&<>()]/;

/** Whether a word can be what is set in a file, and not a name or a number. */
const isValue = (text: string, isLiteral: boolean): boolean =>
  !isOnlyNames(text, isLiteral) &&
  !IS_SETTING.test(text) &&
  !SAYS_LITTLE.test(text) &&
  !isSensitiveShellWord(text) &&
  !namesFiles(text);

/** The name at the end of what stands before a value: `NAME="`, `"name": "`, `[NAME]=`, `:name => '`. */
const NAME_BEFORE =
  /(?:^|[^\w.-])([a-z_][\w.-]*)["']?\]?[ \t]*(?:=>|[=:])[ \t]*(?:[bfru]{0,2}["'`]{1,3})?$/i;
/** A name that is given with its value: `put NAME value`, `set_key(file, "NAME", "value")`. */
const NAME_GIVEN = /(?:^|[^\w.-])([A-Z][A-Z0-9_]*)["']?(?:[ \t]+|[ \t]*,[ \t]*)["'`]?$/;

/** A variable that is a whole value: `NAME=$value`. */
const OF_A_NAME =
  /(?<![\w.-])([A-Za-z_][\w.-]*)=["']?\$\{?([A-Za-z_]\w*)\}?(?=["']?(?:[\s;,)\\]|$))/g;

/** The name of the setting whose value stands at a place, if the text before it says so. */
export function nameBefore(text: string, at: number, value: string): string | undefined {
  const before = text.slice(Math.max(0, at - 80), at);
  const [, given = ''] = NAME_GIVEN.exec(before) ?? [];
  return NAME_BEFORE.exec(before)?.[1] ?? (namesCredential(given, value) ? given : undefined);
}

/** Whether a value belongs to the name of a secret, so that it is one whatever it looks like. */
function isSecretAt(text: string, at: number, value: string): boolean {
  if (/^(?:true|false|none|null|undefined)?$/i.test(value)) return false;
  const name = nameBefore(text, at, value) ?? '';
  // `key = "PORT"` holds the name of a setting.
  return namesCredential(name, value) && !(/^key$/i.test(name) && IS_SETTING.test(value));
}

/** Where a variable is given its value, or its values. */
interface Source {
  at: number;
  words: Array<{ word: Word; from: number }>;
  /** What is read from the input of a loop, or printed into the variable. */
  takes?: 'input' | 'text';
  /** `NAME=value command` counts for that command alone. */
  once?: boolean;
  /** `NAME+=value` and `NAME[a]=value` leave the rest as it was. */
  adds?: boolean;
}

const isInQuotes = (word: Word) => word.inner[0]?.from === word.from + 1;

function sourcesOf(
  command: string,
  stages: Stage[],
  calls: Array<Call | undefined>,
): Map<string, Source[]> {
  const out = new Map<string, Source[]>();
  const add = (name: string, source: Source) => {
    const list = out.get(name);
    if (list) list.push(source);
    else out.set(name, [source]);
  };
  const whole = (words: Word[]) => words.map((word) => ({ word, from: 0 }));
  for (const [at, stage] of stages.entries()) {
    const { executable = '', args = [] } = calls[at] ?? {};
    if (stage.list) add(stage.list, { at, words: whole(stage.words), adds: stage.adds });
    const loop = stage.words.findIndex((word) => word.text === 'for') + 1;
    if (loop > 0)
      add(stage.words[loop]?.text ?? '', { at, words: whole(stage.words.slice(loop + 2)) });
    if (/^(?:read|mapfile|readarray)$/.test(executable))
      for (const { text } of args) add(text, { at, words: [], takes: 'input' });
    if (executable === 'printf' && args[0]?.text === '-v')
      add(args[1]?.text ?? '', { at, words: [], takes: 'text' });
    // Also behind the program, as in `ssh host NAME=value 'sh -s'`.
    // A list gets `[name]=a/b`, which ends like the path of a program.
    const program = stage.words.at(-1 - args.length)?.text ?? '';
    const once =
      !/^(?:|export|local|declare|typeset|readonly)$/.test(executable) &&
      !/^\w+(?:\[.*)?\+?=/s.test(program);
    for (const word of stage.list ? [] : stage.words) {
      // `ssh host "NAME=value; echo $NAME"` is a script, `docker exec -e "NAME=value"` is none.
      if (once && isInQuotes(word) && /[;&|\n]/.test(word.text)) continue;
      const [start = '', name] =
        /^(?:--env=|-e)?(\w+)(?:\[[^\]]*\])?\+?=/.exec(word.text.slice(0, 200)) ?? [];
      if (!name) continue;
      const isPlain = command.startsWith(start, word.from);
      const adds = /[\]+]=$/.test(start);
      add(name, { at, words: [{ word, from: isPlain ? start.length : 0 }], once, adds });
    }
  }
  return out;
}

/** Whether the programs that a command starts are given a variable. */
function exportsOf(calls: Array<Call | undefined>): (name: string) => boolean {
  const names = new Set<string>();
  let isAll = false;
  for (const { executable, args } of calls.flatMap((call) => call ?? [])) {
    if (executable === 'set') isAll ||= args.some(({ text }) => /^-\w*a\w*$|allexport/.test(text));
    if (executable !== 'export' && !args.some(({ text }) => /^-\w*x/.test(text))) continue;
    for (const { text } of args) names.add(text.slice(0, 200).split(/\+?=/, 1)[0] ?? '');
  }
  return (name) => isAll || names.has(name);
}

/** Where each function is called for the last time, by the pipeline of its body. */
function lastCalls(
  stages: readonly Stage[],
  calls: ReadonlyArray<Call | undefined>,
  functions: ReadonlyMap<string, number>,
): Map<number, number> {
  const out = new Map<number, number>();
  const list = calls.flatMap((call, k) => {
    const body = functions.get(call?.executable ?? '');
    return body === undefined ? [] : [{ body, k }];
  });
  // One that is called by another is called where that one is.
  for (let round = 0; round <= Math.min(functions.size, 8); round += 1)
    for (const { body, k } of list) {
      const from = stages[k]?.within.findLast((line) => out.has(line) && line !== body);
      out.set(body, Math.max(out.get(body) ?? 0, k, out.get(from ?? -1) ?? 0));
    }
  // One that nobody calls can be called by its name in a text, and one for `trap` at the end.
  const traps = calls.flatMap((call) => (call?.executable === 'trap' ? call.args : []));
  for (const [name, body] of functions)
    if (!out.has(body) || traps.some(({ text }) => text.split(/[^\w-]+/).includes(name)))
      out.set(body, stages.length);
  return out;
}

/** The sources from which a variable can have its value where the command at `at` asks for it. */
function* reaching(
  sources: readonly Source[],
  at: number,
  stages: readonly Stage[],
  {
    calledAt,
    loops,
    bodyOf,
  }: {
    calledAt: ReadonlyMap<number, number>;
    loops: ReadonlySet<number>;
    /** The body of the function that a command calls. */
    bodyOf: (at: number) => number | undefined;
  },
): Generator<Source> {
  const { within = [] } = stages[at] ?? {};
  const body = within.findLast((line) => calledAt.has(line));
  const isInBody = (source: Source) =>
    body === undefined || !!stages[source.at]?.within.includes(body);
  const sharesLoop = (source: Source) =>
    stages[source.at]?.within.some((line) => loops.has(line) && within.includes(line)) ?? false;
  let isSet = false;
  let later: Source[] = [];
  for (let i = sources.length - 1; i >= 0; i -= 1) {
    spend(1 + within.length);
    const source = sources[i] as Source;
    const stage = stages[source.at];
    if (source.once) {
      const isForBody = body !== undefined && bodyOf(source.at) === body;
      if (source.at === at || isForBody) yield source;
    } else if (!isInBody(source)) {
      // A function is called later than it is written.
      if (!isSet && source.at < (calledAt.get(body ?? -1) ?? 0)) later.push(source);
    } else if (source.at > at) {
      if (sharesLoop(source)) later.push(source);
    } else if (!isSet && source.at < at) {
      yield source;
      isSet =
        !source.adds && !stage?.maybe && !!stage?.within.every((line) => within.includes(line));
      // What a loop sets behind the use is there in its next turn, if it is not set again before.
      if (isSet) later = later.filter((one) => isInBody(one) && !sharesLoop(source));
    }
  }
  yield* later;
}

/**
 * What the pipelines that write a sensitive file put into it: their own texts, and what comes in
 * from elsewhere, as a variable, as the argument of a function, or as what a loop reads. `uses` are
 * the variables and arguments that the command itself was given for it.
 */
function ownTexts(command: string, pipelines: Pipelines): { edits: Edit[]; uses: string[] } {
  const { stages, calls, functions, loops, direct, nested, scripts, mark, partsOf } = pipelines;
  const isIn = ({ line, within }: Stage) => direct.has(line) || within.some((l) => direct.has(l));
  const bodyOf = (k: number) => functions.get(calls[k]?.executable ?? '');
  const reaches = callsThatReach(pipelines, bodyOf);
  // What a function prints goes where its call does, which stands behind it.
  for (const [k, stage] of [...stages.entries()].reverse()) {
    const body = bodyOf(k);
    if (body !== undefined && isIn(stage)) direct.add(body);
  }
  const out: Edit[] = [];
  /** Where each function is called for the last time, by the pipeline of its body. */
  const calledAt = lastCalls(stages, calls, functions);
  const sources = sourcesOf(command, stages, calls);
  const isExported = exportsOf(calls);
  /** The functions that move their arguments on. */
  const shifts = new Set(
    stages.flatMap(({ within }, k) => (calls[k]?.executable === 'shift' ? within : [])),
  );
  /** The pipelines whose text a group takes in. */
  const feeds = new Set<number>();
  /** The functions whose text a command takes in, as in `echo "A=$(make)"`. */
  const called = new Set<number>();
  /** The arguments that go into the file, for each function. */
  const taken = new Map<number, Set<string>>();
  const uses = new Set<string>();
  let areArgumentsAsked = false;
  const waiting: Array<{ name: string; at: number }> = [];
  /** The variables that are the value of a secret, whatever they are called. */
  const ofSecrets = new Set(
    [...command.matchAll(OF_A_NAME)].flatMap(([, name = '', variable = '']) =>
      namesCredential(name, '') ? [variable] : [],
    ),
  );
  const met = new Set<string>();
  const use = (name: string, at: number) => {
    const key = `${name} ${at}`;
    if (met.has(key)) return;
    met.add(key);
    uses.add(name);
    if (!IS_ARGUMENT.test(name)) waiting.push({ name, at });
    else {
      for (const line of stages[at]?.within ?? [])
        if (calledAt.has(line)) {
          const asked = taken.get(line) ?? new Set();
          taken.set(line, asked.add(shifts.has(line) ? '@' : name));
        }
      areArgumentsAsked = true;
    }
  };
  let seen = 0;
  const texts = (k: number): Edit[] => {
    const stage = stages[k] as Stage;
    const own = isIn(stage);
    // The commands in `cat <(echo a)` and `done < <(echo a)`.
    if (own || feeds.has(stage.line))
      for (const word of [...stage.inputs, ...stage.words.filter(isFromCommands)])
        out.push(...(partsOf(k, word) ?? []));
    const list = [
      ...stage.given.map((one): Edit => {
        const parts = own && partsOf(k, one) ? () => partsOf(k, one) ?? [] : undefined;
        const { from, to, text = mark } = one;
        return { from, to, text, sure: true, fixed: parts ? undefined : true, parts };
      }),
      ...(own || WRITERS.has(calls[k]?.executable ?? '')
        ? textsOf(command, calls[k], stage, mark, (word) => partsOf(k, word) ?? [])
        : []),
    ];
    for (const { from, to } of list) {
      // A here-document without an end goes over all that follows, which is looked at once.
      const isOpen = to === command.length;
      for (const name of namesIn(command.slice(isOpen ? Math.max(from, seen) : from, to)))
        use(name, k);
      if (own) followCalls(from, to);
      if (isOpen) seen = to;
    }
    return list;
  };
  for (const [k, stage] of stages.entries()) {
    const { executable = '', args = [] } = calls[k] ?? {};
    if (!isIn(stage) && !nested.has(stage.line)) continue;
    const own = texts(k);
    out.push(...own);
    // `{ cat > .env; } <<EOF` takes in what is given to the group.
    const reads = /^(?:cat|tee)$/.test(executable) && own.length === 0;
    if (reads && stages[k - 1]?.line !== stage.line)
      for (const line of stage.within) feeds.add(line);
    if (!isIn(stage)) continue;
    // `NAME=value envsubst < draft > .env`, and all that is exported or that it names.
    const isGivenAll = /^(?:envsubst|env|printenv)$/.test(executable);
    if (executable === 'printenv') for (const { text } of args) use(text, k);
    spend(2 * sources.size);
    const asked = isGivenAll ? args.flatMap(({ text }) => [text, ...namesIn(text)]) : [];
    for (const [name, list] of sources)
      if (
        list.some(
          ({ at, once, words }) => once && at === k && !words.some((one) => isInQuotes(one.word)),
        )
      )
        use(name, k);
      else if (isGivenAll && isExported(name) && (args.length === 0 || asked.includes(name)))
        use(name, k);
  }
  for (const { at, uses: names, expanded, args } of scripts) {
    const given = names.filter((name) => !expanded.has(name));
    for (const name of names) {
      const isGiven =
        isExported(name) || sources.get(name)?.some((one) => one.once && one.at === at);
      if (isGiven || expanded.has(name)) use(name, at);
      else uses.add(name);
    }
    if (given.some((name) => IS_ARGUMENT.test(name)))
      addAll(
        args.map((word) => ({ word, from: 0 })),
        at,
      );
  }

  function followCalls(from: number, to: number): void {
    if (functions.size === 0) return;
    for (const [, name = ''] of command.slice(from, to).matchAll(/(?:\$\(|`)\s*([\w-]+)/g)) {
      const body = functions.get(name);
      if (body !== undefined) called.add(body);
    }
  }

  /** Takes out the values among some words, and follows the variables they are made of. */
  function addAll(words: Source['words'], at: number, isOfSecret = false): void {
    for (const { word, from: start } of words) {
      const text = word.text.slice(start);
      const from = word.from + start;
      for (const name of namesIn(command.slice(from, word.to))) use(name, at);
      if (word.runs.length > 0) {
        followCalls(from, word.to);
        out.push(...aroundItsCommands(command, [word], from), ...(partsOf(at, word) ?? []));
        continue;
      }
      // `[NAME]=value` in a list.
      const key = /^\[[^\]]*\]=/.exec(text)?.[0].length ?? 0;
      const value = text.slice(key);
      const isLit = isLiteral(command, word);
      const isSecret =
        !isOnlyNames(value, isLit) && (isOfSecret || isSecretAt(command, from + key, value));
      if (!isSecret && !isValue(value, isLit)) continue;
      // One word can also be a part of a name, as in `mkdir $NAME`.
      const isInList = !!stages[at]?.list || command.slice(word.from, from).includes('[');
      const fixed = isInList || IN_NO_NAME.test(text) || undefined;
      out.push({ from: from + key, to: word.to, text: mark, sure: true, fixed, isValue: true });
    }
  }
  const done = new Set<Source | number>();
  const once = (key: Source | number, take: () => void) => {
    if (!done.has(key)) take();
    done.add(key);
  };
  for (;;) {
    spend(stages.length);
    for (let next = waiting.pop(); next; next = waiting.pop())
      for (const source of reaching(sources.get(next.name) ?? [], next.at, stages, {
        calledAt,
        loops,
        bodyOf,
      }))
        once(source, () => {
          const { line, within } = stages[source.at] as Stage;
          if (source.takes === 'text') out.push(...texts(source.at));
          else if (source.takes) for (const l of [line, ...within]) feeds.add(l);
          else addAll(source.words, source.at, ofSecrets.has(next.name));
        });
    // `save .env <<EOF` and `echo a | save` give a text to what a function writes.
    for (let count = -1; count !== feeds.size; ) {
      count = feeds.size;
      spend(stages.length);
      for (const [k, { line }] of stages.entries())
        if (feeds.has(bodyOf(k) ?? -1) && reaches(k)) feeds.add(line);
    }
    for (const [k, stage] of stages.entries()) {
      // `set -- a b` gives the arguments anew.
      const { executable, args = [] } = calls[k] ?? {};
      if (areArgumentsAsked && executable === 'set' && args[0]?.text === '--')
        once(k, () => addAll(argumentsOf(args.slice(1), new Set('@')), k));
      const asked = reaches(k) ? taken.get(bodyOf(k) ?? -1) : undefined;
      if (asked) once(k, () => addAll(argumentsOf(calls[k]?.args ?? [], asked), k));
      const isTaken = feeds.has(stage.line) || stage.within.some((line) => called.has(line));
      if (isTaken && !done.has(-1 - k)) once(-1 - k, () => out.push(...texts(k)));
    }
    if (waiting.length === 0) break;
  }
  return { edits: out, uses: [...uses] };
}

/** `<(echo a)`, which stands for a file with what the command prints. */
const isFromCommands = ({ text, quoted }: Word) => !quoted && text.startsWith('<(');

/** Which calls of a function of the command can put something into a sensitive file. */
function callsThatReach(
  { stages, calls, direct, nested, scripts, callsAt, isTarget }: Pipelines,
  bodyOf: (k: number) => number | undefined,
): (k: number) => boolean {
  const first = new Set(direct);
  const isDirect = ({ line, within }: Stage) => first.has(line) || within.some((l) => first.has(l));
  const isScript = new Set([...nested, ...scripts.map(({ at }) => stages[at]?.line ?? -1)]);
  const lines = new Map<number, number[]>();
  for (const [k, { line }] of stages.entries())
    if (isScript.has(line) || first.has(line)) addTo(lines, line, k);
  const reaching = new Set<number>();
  for (const [line, at] of lines) {
    const writesOneOf = (isIt: (file: string) => boolean) =>
      at.some((k) => {
        const call = calls[k];
        return stages[k]?.outputs.some(isIt) || (call !== undefined && writesNamed(call, isIt));
      });
    // Into which file is not said there, so every call counts.
    const isAny =
      isScript.has(line) || at.some((k) => calls[k]?.viaXargs) || !writesOneOf(() => true);
    const [k = 0] = at;
    for (const call of callsAt(k)) {
      spend(at.length);
      if (!call || !(isAny || writesOneOf((file) => isTarget(k, file, call)))) continue;
      for (let one: FunctionCall | undefined = call; one; one = one.from) reaching.add(one.at);
    }
  }
  return (k) => {
    const stage = stages[k];
    return bodyOf(k) === undefined || !stage || isDirect(stage) || reaching.has(k);
  };
}

/** Those of the arguments of a function that it puts into the file. */
function argumentsOf(args: Word[], asked: ReadonlySet<string>): Source['words'] {
  const isAll =
    asked.has('@') || asked.has('*') || args.some(({ text }) => ALL_ARGUMENTS.test(text));
  return args.flatMap((word, i) => (isAll || asked.has(String(i + 1)) ? [{ word, from: 0 }] : []));
}

/** What becomes of a text that a command is given. */
type Reader =
  /** A shell runs it. */
  | 'shell'
  /** Python, Node or the like does. */
  | 'script'
  /** Nobody knows, or it is a file with commands among other text, as a Makefile. */
  | 'commands'
  /** It is only a text. */
  | 'nothing';

const RUNS_SHELL =
  /^(?:(?:ba|z|da|k|mk|a|c|tc|fi)?sh|ssh|autossh|su|eval|crontab|at|batch|xargs|parallel|watch|tmux|screen)$/;
/** Programs that hand on what they are given. */
const PASSES_ON = /^(?:cat|tee|echo|printf|print|envsubst|g?sed)$/;
/** Programs that print what stands in the files they are given. */
const PRINTS_FILES =
  /^(?:cat|tac|nl|envsubst|base64|iconv|paste|g?sed|[jy]q|[efgz]?grep|rg|g?awk|sort|uniq|head|tail|cut)$/;
const OF_DATA =
  /^(?:apply_patch|patch|git|gh|glab|hub|psql|mysql|mariadb|sqlite3|mongosh|redis-cli|jq|yq|curl|wget|[efgz]?grep|rg|g?awk|pbcopy|mail|sendmail|diff|sort|uniq|wc|head|tail|cut|tr)$/;
const SHELL_FILE =
  /\.(?:sh|bash|zsh|ksh|fish|command|bats)$|(?:^|\/)\.(?:(?:bash|zsh|sh)?(?:rc|_?profile|login|_aliases)|zshenv)$|(?:^|\/)(?:\.husky|hooks)\/[\w-]+$/;
const FILE_OF_COMMANDS =
  /(?:^|\/)(?:[\w-]+|[\w-]*(?:Docker|Container|Make|Just|Jenkins|Vagrant|Proc)file[\w.-]*)$|\.(?:ya?ml|mk|dockerfile)$/i;
/** Of names that stand for the same to every rule here. */
const oneOfEachKind = kindsOfNames(
  [WORDS_OF_RULES, SHELL_FILE.source, FILE_OF_COMMANDS.source].join('\n'),
);
const SHELL_HEAD = /^#!.*\b(?:ba|z|da|k)?sh\b/;

/** Who reads the text that a file of one of these names is given. */
function readerOfFile(names: string[], text: string): Reader {
  if (text.startsWith('#!')) return SHELL_HEAD.test(text) ? 'shell' : 'nothing';
  if (names.some((name) => SHELL_FILE.test(name))) return 'shell';
  return names.some((name) => FILE_OF_COMMANDS.test(name)) ? 'commands' : 'nothing';
}

/** Only what a known command writes, in a text that is not a shell script as a whole. */
const surely = (list: Edit[], reader: Reader): Edit[] =>
  reader === 'shell'
    ? list
    : reader === 'commands'
      ? list.filter((edit) => edit.sure || edit.inScript)
      : [];

const INTERPRETERS = /^(?:python[\d.]*|node|bun|deno|tsx|ts-node|ruby|perl|php|osascript)$/;
const SCRIPT_WRITES = /write|dump|append|save|put|print|open|set_key|>|\b(?:cp|mv|install|tee)\b/i;
/** All that the script prints goes into a file. */
const PRINTS_INTO_FILE = /\binplace\s*=\s*True|redirect_stdout|\bstdout\s*=(?!=)/;
/** Calls that take the name of a file first, or names only. */
const OF_A_FILE =
  /(?:^|\.)(?:open(?:Sync)?|(?:Pure|Posix)?Path|(?:read|write|append|output)File(?:Sync)?|create(?:Read|Write)Stream|exists(?:Sync)?|is_?(?:file|dir)|mkdir(?:Sync)?|makedirs|unlink(?:Sync)?|rm(?:Sync|tree)?|r?glob(?:Sync)?|dirname|basename|file_[gp][eu]t_contents|with_name|URL|require)$|^os\.remove$|^(?:Bun|File)\.\w+$/;
const OF_FILES =
  /(?:^|\.)(?:joinpath|(?:rename|copy|symlink)\w*|move)$|^(?:os\.)?(?:path\.)?(?:join|resolve)$|^os\.replace$/;
/** What a script writes elsewhere can still be moved to its place. */
const MOVES =
  /\b(?:rename|move|copy|symlink|os\.replace)\w*\s*\(|(?:["'`;(]|&&)\s*(?:cp|mv|install|ln)["'` ]/i;

const isGivenAsFile = ({ text, call, nth }: ScriptText) =>
  !text.includes('\n') && ((nth === 0 && OF_A_FILE.test(call)) || OF_FILES.test(call));

const languageOf = (executable: string): ScriptLanguage =>
  executable.startsWith('python')
    ? 'python'
    : /^(?:node|bun|deno|tsx|ts-node)$/.test(executable)
      ? 'javascript'
      : 'other';

/** `mv draft .env` or `echo {text} > .env`, as a script gives it to a shell. */
const commandNamesTarget = ({ text, call }: ScriptText): boolean =>
  RUNS_A_COMMAND.test(call) &&
  /\b(?:cp|mv|install|tee)\s|>/.test(text) &&
  text.split(BETWEEN_WORDS).some(isSensitiveInScript);

/** As in `open F, ">>.env"`. */
const PERL_MODE = /^\+?>{1,2} ?/;
const fileInScript = (name: string): string => name.replaceAll(ESCAPED, '').replace(PERL_MODE, '');
const isSensitiveInScript = (name: string): boolean => isSensitiveByItself(fileInScript(name));

const ENCODING = /^(?:utf-?(?:8|16)|ascii|latin-?1|ignore|strict)$/i;

/** Whether a text of a script says enough to be what it sets, and is no key such as `route: "a"`. */
function canBeValue({ text, from, to }: ScriptText, script: string): boolean {
  if (/[\s=:]|^\S{8,}$/.test(text)) return /[^\W_]/.test(text.replace(/\\[nrt0]/g, ''));
  if (IS_SETTING.test(text) || SAYS_LITTLE.test(text) || ENCODING.test(text)) return false;
  const isKey =
    (/^\s*:/.test(script.slice(to + 1, to + 10)) &&
      /[{,(]\s*$/.test(script.slice(Math.max(0, from - 40), from - 1))) ||
    /[\w)\]]\[$/.test(script.slice(from - 3, from - 1));
  return text.length > 3 && /[^\W\d_]/.test(text) && !isKey;
}

/** What a script sets in a sensitive file that it names, or prints into one, among its texts. */
function literals(
  script: string,
  from: number,
  texts: readonly ScriptText[],
  { prints, isNamed, isDraft = () => false }: Into,
): Omit<Found, 'texts' | 'uses'> {
  const sensitive = new Set(texts.filter(({ text }) => isSensitiveInScript(text) || isDraft(text)));
  const uses = [...sensitive].map((one) => one.use()).filter((use) => use !== 'named');
  const isInCommand = texts.some(commandNamesTarget);
  const isPrinted = sensitive.size > 0 && PRINTS_INTO_FILE.test(script);
  if (uses.length === 0 && !isInCommand && !isPrinted && !prints && !isNamed)
    return { edits: [], writes: false };
  const isMoved = isInCommand || uses.includes('unknown') || MOVES.test(script);
  const out: Edit[] = [];
  for (const one of texts) {
    if (sensitive.has(one) || isGivenAsFile(one)) continue;
    const isSecret = isSecretAt(script, one.from, one.text);
    if (isSecret) {
      // `credentials = "draft.txt"` names a file when the script writes that.
      if (namesFiles(one.text) && one.use() === 'written') continue;
    } else if (!canBeValue(one, script) || namesFiles(one.text)) continue;
    if (commandNamesTarget(one)) continue;
    // An open quote is the end of a script that was cut, or none at all.
    if (!one.closed && one.to < script.length) continue;
    const files = one.files();
    if (files && (files.length === 0 || !isMoved)) continue;
    const fixed = isSecret || undefined;
    out.push({ from: one.from, to: one.to, inScript: true, fixed });
  }
  const files = [...sensitive].map(({ text }) => fileInScript(text));
  return { edits: moved(keepingNames(script, out, files), from), writes: true };
}

/** What a script sets in a sensitive file itself, and what a command does that it holds as a text. */
function given(
  script: string,
  from: number,
  executable: string,
  depth: number,
  into: Into = {},
): Omit<Found, 'texts'> {
  if (!SCRIPT_WRITES.test(script)) return { edits: [], uses: [], writes: false };
  const isSensitive = (name: string) => isSensitiveInScript(name) || !!into.isDraft?.(name);
  const { texts, inputs } = scriptTexts(script, languageOf(executable), {
    isSensitive,
    prints: into.prints || PRINTS_INTO_FILE.test(script),
  });
  // `open("config", "w")` names a file of the folder that the script runs in. Only what is given as
  // one is asked, since any other text can be the value that goes there.
  const ofFolder = new Set(
    texts.flatMap((one) =>
      isGivenAsFile(one) && !isSensitive(one.text) && isSensitivePath(fileInScript(one.text))
        ? one.text
        : [],
    ),
  );
  if (ofFolder.size > 0) {
    const isDraft = (name: string) => ofFolder.has(name) || !!into.isDraft?.(name);
    return given(script, from, executable, depth, { ...into, isDraft });
  }
  const whole = texts.map((one) =>
    one.text.endsWith(ESCAPED) ? { ...one, text: one.text.slice(0, -1), to: one.to - 1 } : one,
  );
  const { edits: out, writes } = literals(script, from, whole, into);
  // In double quotes the shell puts its own variables into the script.
  const own = out.flatMap((edit) => namesIn(script.slice(edit.from - from, edit.to - from)));
  const found = { edits: out, uses: writes ? [...inputs(), ...own] : [], writes };
  if (depth >= MAX_NESTED || !MAY_WRITE.test(script)) return found;
  for (const one of texts) {
    if (!/\s/.test(one.text) || !MAY_WRITE.test(one.text)) continue;
    const isRun = RUNS_A_COMMAND.test(one.call);
    const files = isRun ? undefined : one.files();
    const reader = isRun ? 'shell' : files ? readerOfFile(files, one.text) : 'commands';
    if (reader === 'nothing') continue;
    const inner = edits(one.text, depth + 1, '');
    if (reader === 'shell') found.writes ||= inner.writes;
    out.push(...moved(surely(inner.edits, reader), from + one.from));
  }
  return found;
}

/** How a script gets to the sensitive file, if it does not name it. */
interface Into {
  /** All that it prints goes there. */
  prints?: boolean;
  /** One of its arguments or variables names it. */
  isNamed?: boolean;
  /** Whether the command moves a file of this name into a sensitive one. */
  isDraft?: (name: string) => boolean;
}

interface Found {
  edits: Edit[];
  /** The variables and arguments that it was given, and that can go into the file. */
  uses: string[];
  /** It writes a sensitive file. */
  writes: boolean;
  /** The here-documents that are the text of another file. */
  texts: Array<{ from: number; to: number }>;
  /** Where its commands run, if one is a folder that can tell. */
  folders?: FolderFrom[];
}

/** The folder in which a command runs, from where its words begin, or a here-document of it. */
interface FolderFrom {
  from: number;
  folder: string;
  /** It applies a patch that it is given. Another one can hand it to a command behind it. */
  isPatching: boolean;
}
const PATCHES = /^(?:git|patch|apply_patch)$/;

const NOTHING: Readonly<Found> = { edits: [], uses: [], writes: false, texts: [] };

/** Who reads a text, and which interpreter. */
interface Read {
  reader: Reader;
  by?: string;
  /** It becomes a file of its own first. */
  file?: true;
}

/** What goes of a word that holds a script, or commands as `$(...)`. */
function ofWord(
  command: string,
  word: Word,
  { reader, by = '' }: Read,
  depth: number,
  quotes: string,
  into: Into = {},
): Found {
  const { prints } = into;
  // A script in the words of a program that is not known writes for itself if it begins so.
  const isScript =
    reader === 'shell' || reader === 'script' || /^\s*(?:sudo\s+)?(?:cat|tee)\b/.test(word.text);
  if (word.joined && reader !== 'nothing') {
    const inner =
      reader === 'script'
        ? given(word.text, 0, by, depth, into)
        : edits(word.text, depth + 1, `'"`, prints);
    const kept = reader === 'script' ? inner.edits : surely(inner.edits, reader);
    const writes = isScript && inner.writes;
    const uses = writes ? inner.uses : [];
    if (kept.length === 0) return { edits: [], uses, writes, texts: [] };
    const { from, to } = word;
    const text = `'${apply(word.text, kept).replaceAll("'", "'\\''")}'`;
    const sure = kept.every((edit) => edit.sure) || undefined;
    return { edits: [{ from, to, text, sure }], uses, writes, texts: [] };
  }
  const out: Edit[] = [];
  const texts: Found['texts'] = [];
  const uses: string[] = [];
  let writes = false;
  for (const { from, to } of word.runs) {
    const inner = edits(command.slice(from, to), depth + 1, word.quoted ? "'" : quotes, prints);
    writes ||= inner.writes;
    uses.push(...inner.uses);
    out.push(...moved(inner.edits, from));
    texts.push(...inner.texts.map((one) => ({ from: one.from + from, to: one.to + from })));
  }
  for (const { from, to, kind } of word.inner) {
    if (kind === '(' || reader === 'nothing') continue;
    const written = command.slice(from, to);
    const raw = kind === '"' ? written.replace(/\\(?=["\\$`])/g, ESCAPED) : written;
    const inner =
      reader === 'script'
        ? given(raw, 0, by, depth, into)
        : edits(raw, depth + 1, quotes.replace(kind, ''), prints);
    if (isScript && inner.writes) {
      writes = true;
      uses.push(...inner.uses);
    }
    out.push(...moved(reader === 'script' ? inner.edits : surely(inner.edits, reader), from));
  }
  return { edits: out, uses, writes, texts };
}

/**
 * `quotes` are those that a word may be put in here: a mark of several words must stay one, or a
 * reader of the command takes each of them for a file. `prints`: all that the command prints goes
 * into a sensitive file.
 */
function edits(command: string, depth = 0, quotes = `'"`, prints = false): Found {
  if (!prints && !MAY_WRITE.test(command)) return NOTHING;
  const reading = read(command);
  // What was written by which call, and when, matters only where one gets to a sensitive file. So
  // first one call is read for all of its kind, and many calls of a function take no longer.
  return inFolder(
    undefined,
    () =>
      editsOf(command, reading, true, depth, quotes, prints) ??
      (editsOf(command, reading, false, depth, quotes, prints) as Found),
  );
}

/** As above. Nothing where some calls were left out (`isShort`) and one gets to a sensitive file. */
function editsOf(
  command: string,
  reading: Reading,
  isShort: boolean,
  depth: number,
  quotes: string,
  prints: boolean,
): Found | undefined {
  const { stages, functions, loops, leftOpen } = reading;
  const out: Edit[] = [];
  const mark = `${quotes.slice(0, 1)}${SUPPRESSED}${quotes.slice(0, 1)}`;
  const calls = stages.map((stage) => (stage.list ? undefined : callOf(stage)));

  const { callsAt, textAt, leavesOut } = callsAround(reading, calls, isShort);
  const names = new ShellNames(oneOfEachKind);
  const learn = (stage: Stage, k: number) => {
    const words = stage.words.map(({ text }) => textAt(k, text));
    const around = callsAt(k);
    if (stage.list)
      names.learnAll(stage.list, stage.adds ? [`\${${stage.list}}`, ...words] : words, around);
    const loop = words.indexOf('for') + 1;
    if (loop > 0) names.learnAll(words[loop] ?? '', words.slice(loop + 2).flatMap(wordsIn), around);
    else if (calls[k]?.executable === 'read') {
      // `find . -name .env | while read file`.
      spend(k);
      const before = stages.slice(0, k).filter(({ line }) => stage.within.includes(line));
      const listed = before.flatMap((one) => one.words.slice(1).map(({ text }) => textAt(k, text)));
      if (listed.length > 0) names.learnAll(words.at(-1) ?? '', listed, around);
    } else for (const word of words) names.learn(word, around);
  };
  const namesAt = (k: number, word: string): string[] => names.ofEach(textAt(k, word), callsAt(k));
  /** Where the program of each stage is, and where the shell is that writes its output. */
  const folders: string[] = [];
  const around: string[] = [];
  /** Where the shell is by now, also each one in brackets. */
  const places = new Map<number, Place>();
  const start = folderNow();
  const follow = ({ shells }: Stage, k: number) => {
    const own = shells.findLast((shell) => places.has(shell)) ?? 0;
    const place = places.get(own) ?? { folder: start };
    const { executable = '', args = [], folders: goes } = calls[k] ?? {};
    around[k] = place.folder;
    folders[k] = goes ? inFolder(place.folder, () => folderBehind(goes)) : place.folder;
    if (!CHANGES_FOLDER.test(executable)) return;
    const to = args.map(({ text }) => namesAt(k, text)[0] ?? text);
    places.set(shells.at(-1) ?? 0, goTo(place, executable, to));
  };
  const known = new Map<string, boolean>();
  const isSensitiveName = (k: number, name: string, folder = folders[k] ?? start): boolean => {
    const key = folder ? `${folder}\n${name}` : name;
    const isUnknown = hasOwnPlace(name) ? isSensitiveShellWord : isSensitiveFileWord;
    const sensitive =
      known.get(key) ??
      inFolder(folder, () => isSensitiveFileWord(name) || isUnknown(withUnknown(name)));
    known.set(key, sensitive);
    return sensitive;
  };
  const moves = new Map<string, Move[]>();
  /** One of so many files goes into a sensitive one that nobody can say which. */
  let isAnyDraft = false;
  let isAnyMoved = false;
  const namedIn = (k: number) =>
    (calls[k]?.args ?? []).filter((arg) => !isOption(arg)).map(({ text }) => text);
  const outputsOf = (k: number, outputs: string[]) =>
    calls[k]?.executable === 'tee' ? [...outputs, ...namedIn(k)] : outputs;
  /** All that is written within a pipeline, as by the commands of a loop. */
  const written = new Map<number, string[]>();
  for (const [k, { within, outputs }] of stages.entries()) {
    const own = outputsOf(k, outputs);
    spend(own.length * within.length);
    for (const name of own) for (const one of within) addTo(written, one, name);
  }
  /** For a command that prints a file: which one, and where that goes. */
  const printed = new Map<number, { files: string[]; to: string[] }>();
  /** Where goes what a function prints, by its body: where its calls do. */
  const fromCalls = new Map<number, Set<string>>();
  // Twice, as a function can stand behind the one that calls it.
  for (let round = 0; round < (functions.size > 0 ? 2 : 1); round += 1) {
    /** Where goes what comes in from before, by pipeline. */
    const behind = new Map<number, string[]>();
    for (const [k, stage] of [...stages.entries()].reverse()) {
      const { line, within, outputs, leaves, reads, words } = stage;
      const { executable = '' } = calls[k] ?? {};
      const own = outputsOf(k, outputs);
      const next = leaves ? own : [...own, ...(behind.get(line) ?? [])];
      behind.set(line, next);
      // What a loop, a group or a function prints goes where that goes.
      const around = (leaves ? [] : within).flatMap((one) => [
        ...(behind.get(one) ?? []),
        ...(fromCalls.get(one) ?? []),
      ]);
      const to = [...next, ...around];
      const body = functions.get(executable);
      if (body !== undefined) fromCalls.set(body, new Set([...(fromCalls.get(body) ?? []), ...to]));
      // `sort draft > .env`
      const files = [
        ...reads,
        ...words.flatMap(({ runs }) =>
          runs.flatMap(({ from, to }) => command.slice(from, to).split(/[\s"'`()$<>|;&]+/)),
        ),
        ...(PRINTS_FILES.test(executable) ? namedIn(k) : []),
      ];
      spend(to.length + files.length + (fromCalls.get(body ?? -1)?.size ?? 0));
      if (files.length > 0) printed.set(k, { files, to: [...to, ...(written.get(line) ?? [])] });
    }
  }
  const addMoves = (
    k: number,
    given: string[],
    to: string[],
    isLast: boolean,
    folder?: string,
  ): void => {
    if (given.length === 0 || to.length === 0) return;
    for (const call of callsAt(k)) {
      const namesOf = (word: string) => names.of(textAt(k, word), call);
      const into = to.flatMap(namesOf);
      const sensitive = into.some((name) => isSensitiveName(k, name, folder));
      const { leftOut } = names;
      const sources = given.flatMap(namesOf);
      isAnyDraft ||= sensitive && names.leftOut > leftOut;
      isAnyMoved ||= sensitive;
      const turn = turnOf(k, call);
      const move = { turn, sensitive, isLast, into: sensitive ? [] : into.map(plainPath) };
      // Each of them is kept, so what they take in memory counts, too.
      spend(20 * (sources.length + move.into.length) + 4 * turn.length);
      for (const source of sources) {
        if (source === '/dev/stdin') continue;
        const name = plainPath(source);
        if (sensitive) names.tellApart(name);
        addTo(moves, name, move);
      }
    }
  };
  for (const [k, stage] of stages.entries()) {
    learn(stage, k);
    follow(stage, k);
    const { executable = '', args = [] } = calls[k] ?? {};
    const isInBox = /^(?:docker|podman|kubectl)$/.test(executable) && args[0]?.text === 'cp';
    const files = args.slice(isInBox ? 1 : 0).filter((arg) => !isOption(arg));
    const given = files.map(({ text }) => text);
    if (COPIES.has(executable) || isInBox)
      addMoves(k, given, given.splice(-1), executable === 'mv');
    const { files: read = [], to = [] } = printed.get(k) ?? {};
    addMoves(k, read, to, false, around[k]);
  }
  for (const { 1: from = '', 2: to = '', index } of command.matchAll(COPIES_IN_SCRIPT)) {
    spend(stages.length);
    const k = stages.findLastIndex(({ words }) => (words[0]?.from ?? command.length) < index);
    addMoves(Math.max(k, 0), [from], [to], false);
  }
  /** What is moved or copied into a sensitive file was written for it. */
  const isMovedThere = draftsAmong(moves);
  const isDraft = (k: number, name: string, call: FunctionCall | undefined): boolean =>
    isAnyDraft || isMovedThere(plainPath(name), turnOf(k, call));
  const isTargetIn = (
    k: number,
    text: string,
    call: FunctionCall | undefined,
    isOpen = false,
    folder?: string,
  ) =>
    names
      .of(text, call)
      .some(
        (name) =>
          (isOpen && /[$`*?]/.test(name)) ||
          isSensitiveName(k, name, folder) ||
          isDraft(k, name, call),
      );
  const targetAt = (k: number, folder?: string) => (word: string) => {
    const text = textAt(k, word);
    const around = callsAt(k);
    spend(around.length);
    return around.some((call) => isTargetIn(k, text, call, false, folder));
  };

  /** Who reads what a pipeline is given at one of its places. */
  const readers = new Map<number, Read>();
  const readerOf = (k: number, text: string): Read => {
    if (text.startsWith('#!')) return findReader(k, text);
    const reader = readers.get(k) ?? findReader(k, text);
    readers.set(k, reader);
    return reader;
  };
  const findReader = (k: number, text: string): Read => {
    for (let n = k; stages[n]?.line === stages[k]?.line; n++) {
      spend(1);
      const { words = [], outputs = [] } = stages[n] ?? {};
      const { executable, args } = calls[n] ?? { executable: '', args: [] };
      if (INTERPRETERS.test(executable)) return { reader: 'script', by: executable };
      // `ssh host python3 -` and `ssh host "python3 -"`.
      const remote = /^(?:auto)?ssh$/.test(executable) || words[0]?.text === 'ssh' ? words : [];
      const by = remote
        .map(({ text: said }) => /^\s*(?:[\w./-]*\/)?([\w.-]+)/.exec(said.slice(0, 200))?.[1] ?? '')
        .find((word) => INTERPRETERS.test(word));
      if (by) return { reader: 'script', by };
      if (words.some((word) => !word.quoted && RUNS_SHELL.test(word.text.replace(/^.*\//s, ''))))
        return { reader: 'shell' };
      if (!PASSES_ON.test(executable))
        return { reader: OF_DATA.test(executable) ? 'nothing' : 'commands' };
      const files =
        executable === 'tee' ? args.filter((arg) => !isOption(arg)).map((arg) => arg.text) : [];
      const reader = readerOfFile(
        [...outputs, ...files].flatMap((name) => namesAt(n, name)),
        text,
      );
      if (reader !== 'nothing' || outputs.length > 0) return { reader, file: true };
    }
    return { reader: 'nothing' };
  };

  const readerOfWord = (k: number, word: Word): Read => {
    const { executable = '' } = calls[k] ?? {};
    const isAFile = PASSES_ON.test(executable) && !WRITERS.has(executable);
    return isAFile ? { reader: 'nothing' } : readerOf(k, word.text);
  };

  let writes = false;
  const uses: string[] = [];
  const texts: Found['texts'] = [];
  /** The pipelines that write a sensitive file, and those with a script in quotes that does. */
  const direct = new Set<number>();
  const nested = new Set<number>();
  const scripts: OwnScript[] = [];
  /** How a script at a place gets to a sensitive file that it does not name. */
  const intoAt = (k: number, text: string): Into => {
    const isTarget = targetAt(k);
    const isAsked = /environ|getenv|\benv\b|argv/i.test(text);
    spend(text.length + stages.length);
    const said = isAsked
      ? stages.flatMap(({ line, words }, n) =>
          line === stages[k]?.line || calls[n]?.executable === 'export' ? words : [],
        )
      : [];
    const isNamed = said.some(({ text, quoted }) => {
      const value = text.slice(0, 500).replace(/^\w+=/, '');
      // In quotes these signs are a text or a pattern, and the name of no file.
      return !(quoted && /[\s*^]/.test(value)) && isTarget(value);
    });
    return { isNamed, isDraft: (name) => callsAt(k).some((call) => isDraft(k, name, call)) };
  };
  for (const [k, stage] of stages.entries()) {
    const call = calls[k];
    learn(stage, k);
    // What a text in it does, it does from here as well.
    goInto(folders[k] ?? start);
    const isTarget = targetAt(k);
    const handsOn = (one: Stage, n: number) =>
      n < k && one.line === stage.line && !/^-\w*v/.test(calls[n]?.args[0]?.text ?? '');
    if (call?.viaXargs) spend(stages.length);
    const files = call?.viaXargs ? stages.filter(handsOn).flatMap(({ words }) => words) : undefined;
    if (
      (prints && stage.outputs.length === 0) ||
      stage.outputs.some(targetAt(k, around[k])) ||
      (call !== undefined && writesNamed(files ? { ...call, files } : call, isTarget))
    )
      direct.add(stage.line);
    if (depth >= MAX_NESTED) continue;
    for (const { from, to, ended, word, expands } of stage.given) {
      const text = word ? '' : command.slice(from, to);
      const { reader, by = '' } = readerOf(k, text);
      // As in `python3 - "A=1" <<E` and `bash -s -- "A=1" <<E`.
      const args = stage.words.slice(stage.words.findIndex(({ text }) => /^-s?$/.test(text)) + 1);
      // Only of a script that writes: a text without an end goes up to the end of the command.
      const own = (uses: string[]): OwnScript => ({
        at: k,
        uses,
        expanded: expanded(expands ? text : ''),
        args: args.length < stage.words.length ? args : [],
      });
      if (reader === 'script') {
        const inner = given(text, from, by, depth, intoAt(k, text));
        out.push(...inner.edits);
        if (inner.writes) scripts.push(own(inner.uses));
      } else if (reader !== 'nothing' && ended) {
        const inner = edits(text, depth + 1);
        if (inner.writes && reader === 'shell') scripts.push(own(inner.uses));
        out.push(...moved(surely(inner.edits, reader), from));
        texts.push(...inner.texts.map((one) => ({ from: one.from + from, to: one.to + from })));
      }
      if (
        ended &&
        reader === 'nothing' &&
        !stage.outputs.some((name) => /\.(?:patch|diff)$/.test(name))
      )
        if (/^(?:cat|tee)$/.test(calls[k]?.executable ?? '')) texts.push({ from, to });
    }
    for (const [i, word] of stage.words.entries()) {
      const who = readerOfWord(k, word);
      const into = who.reader === 'script' ? intoAt(k, word.text) : {};
      const inner = ofWord(command, word, who, depth, quotes, into);
      out.push(...inner.edits);
      texts.push(...inner.texts);
      if (!inner.writes) continue;
      nested.add(stage.line);
      scripts.push({
        at: k,
        uses: inner.uses,
        expanded: expandedIn(command, word),
        args: stage.words.slice(i + 1),
      });
    }
    for (const { word } of stage.given) {
      if (!word) continue;
      const inner = ofWord(command, word, readerOf(k, word.text), depth, quotes);
      out.push(...inner.edits);
      writes ||= inner.writes;
    }
  }
  goInto(start);
  const isWriting = direct.size + scripts.length > 0;
  if (leavesOut() && (isWriting || writes || isAnyMoved || out.length > 0)) return undefined;
  if (isWriting) {
    const partsOf = (k: number, one: Word | Given): Edit[] | undefined =>
      inFolder(folders[k], () => partsFrom(k, one));
    const partsFrom = (k: number, one: Word | Given): Edit[] | undefined => {
      const word = 'inner' in one ? one : one.word;
      const who = 'inner' in one ? readerOfWord(k, one) : readerOf(k, word?.text ?? '');
      if (word && who.reader === 'nothing' && word.runs.length === 0) return undefined;
      if (word) return ofWord(command, word, who, depth, quotes, { prints: true }).edits;
      const text = command.slice(one.from, one.to);
      if (who.reader === 'script')
        return given(text, one.from, who.by ?? '', depth, { prints: true }).edits;
      if (who.reader !== 'shell' || who.file) return undefined;
      return moved(edits(text, depth + 1, `'"`, true).edits, one.from);
    };
    // The files that it writes, as nothing else was asked for yet.
    const files = [...known].flatMap(([key, isOne]) => (isOne ? key.replace(/^.*\n/s, '') : []));
    const own = ownTexts(command, {
      stages,
      calls,
      functions,
      loops,
      direct,
      nested,
      scripts,
      mark,
      partsOf,
      callsAt,
      isTarget: (k, word, call) => isTargetIn(k, textAt(k, word), call, true),
    });
    out.push(...keepingNames(command, own.edits, files));
    uses.push(...own.uses);
  }
  // Then what comes after the open quote was taken for a text, so each line is read alone as well.
  if (leftOpen && depth <= MAX_NESTED && command.includes('\n'))
    for (const { 0: line, index } of command.matchAll(/[^\n]+/g)) {
      spend(texts.length);
      if (texts.some(({ from, to }) => from <= index && index < to)) continue;
      out.push(...moved(surely(edits(line, depth + 1, quotes).edits, 'commands'), index));
      goAfter(line);
    }
  const from = folders.some(tellsOfFiles)
    ? stages.flatMap(({ words, given }, k) =>
        [...words.slice(0, 1), ...given].map(
          ({ from }): FolderFrom => ({
            from,
            folder: folders[k] ?? start,
            isPatching: PATCHES.test(calls[k]?.executable ?? ''),
          }),
        ),
      )
    : [];
  return { edits: out, uses, writes: writes || isWriting, texts, folders: from };
}

/** A line that gives a setting its value. A key in Base64 ends in `=`, and nothing stands behind it. */
const SETS = new RegExp(String.raw`^[+ -]?${SETTING}(?=["']?[^\s"'=\\]*[\p{L}\p{N}])`, 'u');
/** What stands before the value in `s/^NAME=.*\/NAME=value/`. */
const SETS_ANEW = new RegExp(
  String.raw`^s([/|#,@])\^?(${SETTING})(?:\.\*)?\$?\1\2(?=[^\s"'=\\])(?!\1)`,
);

/** The names of the settings in some lines. A value in quotes can go on over several of them. */
function namesOfSettings(lines: readonly string[]): Array<string | undefined> {
  let open = '';
  return lines.map((line) => {
    if (open !== '') {
      if (line.includes(open)) open = '';
      return undefined;
    }
    const [, quote = '', rest = ''] = /^[^=]*=\s*\\*(["'])(.*)$/s.exec(line) ?? [];
    if (!rest.includes(quote)) open = quote;
    return SETS.exec(line)?.[0];
  });
}

/** What stands in the place of a text: a mark, behind the name of each setting that gets a value. */
function inPlaceOf(whole: string, given?: string): string {
  const quote = /^\\*["']/.exec(whole)?.[0] ?? '';
  const around = whole.endsWith(quote) ? quote : '';
  const mark = given ?? `${around}${SUPPRESSED}${around}`;
  const text = whole.slice(quote.length);
  const [anew, sign] = SETS_ANEW.exec(text) ?? [];
  if (anew) return mark.replace(SUPPRESSED, () => `${anew}${SUPPRESSED}${sign}`);
  // Another one ends in a sign, which looks like a value behind a key in Base64.
  if (/^s[^\w\s]/.test(text)) return given ?? SUPPRESSED;
  const lines = text.split(/\\n|\n/);
  const names = namesOfSettings(lines);
  const first = names.findIndex((name) => name !== undefined);
  if (first < 0) return given ?? SUPPRESSED;
  // What stands between two of them goes with the value of the first.
  const said = names.slice(first).flatMap((name) => (name ? [`${name}${SUPPRESSED}`] : []));
  if (first > 0) said.unshift(lines.slice(0, first).some((line) => line.trim()) ? SUPPRESSED : '');
  return mark.replace(SUPPRESSED, () => said.join(text.includes('\n') ? '\n' : '\\n'));
}

function apply(command: string, list: Edit[]): string {
  spend(command.length + list.length);
  let out = '';
  let cursor = 0;
  for (const edit of [...list].sort((a, b) => a.from - b.from || b.to - a.to)) {
    const { from, to, text, keepsNames } = edit;
    if (from >= cursor)
      out +=
        command.slice(cursor, from) +
        (keepsNames ? inPlaceOf(command.slice(from, to), text) : (text ?? SUPPRESSED));
    cursor = Math.max(cursor, to);
  }
  return out + command.slice(cursor);
}

/**
 * The same edits, with the names of the settings that they give a value to, where all `files` that
 * get it hold a setting on each line. A password in another one can look like a setting as well.
 */
function keepingNames(command: string, list: Edit[], files: readonly string[]): Edit[] {
  if (files.length === 0 || !files.every((name) => HOLDS_SETTINGS.test(name))) return list;
  const named = (edit: Edit): Edit[] => {
    const { from, isValue, isName, parts } = edit;
    if (isName) return [];
    if (isValue || nameBefore(command, from, '') !== undefined) return [edit];
    return [{ ...edit, keepsNames: true, ...(parts && { parts: () => parts().flatMap(named) }) }];
  };
  return list.flatMap(named);
}

const withoutNames = ({ parts, ...edit }: Edit): Edit => ({
  ...edit,
  keepsNames: undefined,
  ...(parts && { parts: () => parts().map(withoutNames) }),
});

/**
 * The state of a session keeps the first 1,200 letters of a command. Behind the names of many
 * settings the commands that follow them would be lost.
 */
const LONGEST_WITH_NAMES = 1000;

const PATCH_HEAD = /\*\*\* (?:(?:Add|Update|Delete) File|Move to): /g;
const DIFF_FILE = /^(?:---|\+\+\+) (?:[ab]\/)?(\S+)/;

/** The files a patch names, also where it stands in the text of a script with its line ends written. */
function patchedFiles(text: string): string[] {
  return [...text.matchAll(PATCH_HEAD)].map((head) => {
    const from = head.index + head[0].length;
    const rest = text.slice(from, from + 4096);
    return rest.split(/["'`\n]|(?<!\\)\\+[nr]/, 1)[0]?.trim() ?? '';
  });
}

/** Whether a text holds a patch of a sensitive file. */
export function patchesSensitiveFile(text: string): boolean {
  return patchedFiles(text).some(isSensitivePath);
}

/**
 * The lines that a patch sets in a sensitive file. A patch in one of `texts` is only the text of
 * another file.
 */
function patchedLines(
  command: string,
  texts: Array<{ from: number; to: number }>,
  folders: readonly FolderFrom[],
): Edit[] {
  if (!/\*\*\* |^\+\+\+ /m.test(command)) return [];
  const isSensitive = (name: string, at: number): boolean => {
    const own = Math.max(
      folders.findLastIndex(({ from }) => from <= at),
      0,
    );
    const asked = folders[own]?.isPatching ? folders.slice(own, own + 1) : folders.slice(own);
    spend(asked.length);
    return (
      isSensitivePath(name) ||
      asked.some(({ folder }) => inFolder(folder, () => isSensitivePath(name)))
    );
  };
  const out: Edit[] = [];
  let kind: 'patch' | 'diff' | undefined;
  let sensitive = false;
  /** Whether both the old file and the new one hold a setting on each line. */
  let keepsNames: true | undefined;
  const holds = (name: string) => name === '/dev/null' || HOLDS_SETTINGS.test(name);
  /** What the patch sets in a file with commands, which can write a sensitive one themselves. */
  let script = { name: '', from: 0, text: '' };
  const endScript = () => {
    const { name, from, text } = script;
    const reader = name === '' || text === '' ? 'nothing' : readerOfFile([name], text);
    if (reader !== 'nothing' && MAY_WRITE.test(text))
      out.push(...moved(surely(edits(text, 1).edits, reader), from));
    script = { name: '', from: 0, text: '' };
  };
  let last: Edit | undefined;
  let next = 0;
  let t = 0;
  for (const line of command.split('\n')) {
    const from = next;
    next += line.length + 1;
    while (t < texts.length && (texts[t]?.to ?? 0) <= from) t++;
    if ((texts[t]?.from ?? next) <= from) {
      kind = undefined;
      continue;
    }
    const patched = patchedFiles(line);
    const diff = DIFF_FILE.exec(line);
    if (patched.length > 0) {
      sensitive =
        patched.some((name) => isSensitive(name, from)) ||
        (sensitive && line.includes('Move to: '));
      if (!line.includes('Move to: ')) keepsNames = true;
      if (!patched.every(holds)) keepsNames = undefined;
      kind = 'patch';
      endScript();
      if (!sensitive) script.name = patched.at(-1) ?? '';
    } else if (diff && kind !== 'patch') {
      sensitive = isSensitive(diff[1] ?? '', from) || (sensitive && line.startsWith('+'));
      if (line.startsWith('-')) keepsNames = true;
      if (!holds(diff[1] ?? '')) keepsNames = undefined;
      kind = 'diff';
      endScript();
      if (!sensitive) script.name = diff[1] ?? '';
    } else if (
      kind === 'patch'
        ? line.startsWith('*** End')
        : kind === 'diff' && !/^(?:[ +@\\-]|$)/.test(line)
    )
      kind = undefined;
    else if (kind && sensitive) {
      if (last) last.to = next - 1;
      else {
        last = { from, to: next - 1, sure: true, fixed: true, keepsNames };
        out.push(last);
      }
      continue;
    } else if (kind && script.name) {
      // Its first letter only says whether the line is set or taken out.
      if (script.text === '') script.from = from;
      script.text += ` ${line.slice(1)}\n`;
    }
    if (!kind) endScript();
    last = undefined;
  }
  endScript();
  return out;
}

/** Where the commands in a text end, or nothing when it cannot be told. */
export function commandEnds(text: string): number[] {
  const { ends, leftOpen } = read(text);
  return leftOpen ? [] : ends;
}

/** How often a long command is read again to find what may be hidden in it. */
const triesFor = (command: string): number => Math.max(8, Math.min(200, 400_000 / command.length));

/**
 * Where a command holds the text that it writes into a sensitive file. What a file or a check would
 * go with stays, as a word of a script in `for name in ["storefront"]: open(name + "/.env", "w")`,
 * unless it is itself what the file gets.
 */
export function sensitiveEdits(command: string): Edit[] {
  if (!MAY_WRITE.test(command)) return [];
  const isPatch = command.trimStart().startsWith('*** Begin Patch');
  const found = isPatch ? NOTHING : edits(command);
  const texts = [...found.texts].sort((a, b) => a.from - b.from);
  const folders = [...(found.folders ?? [])]
    .sort((a, b) => a.from - b.from)
    .filter(({ folder, isPatching }, i, all) => {
      const before = all[i - 1];
      return folder !== before?.folder || isPatching !== before.isPatching;
    });
  const edited = [...found.edits, ...patchedLines(command, texts, folders)];
  if (edited.length === 0) return [];
  const isShort = apply(command, edited).length <= LONGEST_WITH_NAMES;
  const all = isShort ? edited : edited.map(withoutNames);
  const facts = factsOfCommand(command);
  const isHidden = ({ from, to, fixed }: Edit) =>
    fixed || !isInAName(command.slice(from, to), facts);
  const factsWithout = (some: Edit[]) => factsOfCommand(apply(command, some));
  const keepsFacts = (some: Edit[]) => sameFacts(facts, factsWithout(some));
  let list = all.filter(isHidden);
  if (keepsFacts(list)) return list;

  const tries = triesFor(command);
  for (let depth = 0; depth < MAX_NESTED && list.some(({ parts }) => parts); depth++) {
    const whole = new Set(
      mostThatKeeps(
        list.filter(({ parts }) => parts),
        keepsFacts,
        tries,
      ),
    );
    const next = list.flatMap((edit) =>
      edit.parts && !whole.has(edit) ? edit.parts().filter(isHidden) : edit,
    );
    if (next.length === list.length && next.every((edit, i) => edit === list[i])) break;
    list = next;
  }
  const fixed = list.filter((edit) => edit.fixed);
  const left = keepsFacts(fixed) ? facts : factsWithout(fixed);
  const others = list.filter((edit) => !edit.fixed);
  const keepsLeft = (some: Edit[]) => sameFacts(left, factsWithout([...fixed, ...some]));
  return [...fixed, ...mostThatKeeps(others, keepsLeft, tries)];
}

/** A command without the text it writes into a sensitive file. One that cannot be read is hidden. */
export function withoutSensitiveWrites(command: string): string {
  try {
    return withinSteps(command.length, () => apply(command, sensitiveEdits(command)));
  } catch {
    return SUPPRESSED;
  }
}

/** The rule for paths takes a longer one for sensitive, but a longer text in a script is none. */
const MAX_PATH_CHARS = 4096;

/**
 * Whether a command, or a text of a script, names, reads or writes a sensitive file. Several texts
 * of one call may take as many steps together as one command. One that cannot be read counts as one
 * that does.
 */
export function touchesSensitiveText(given: string | readonly string[]): boolean {
  const texts = typeof given === 'string' ? [given] : given;
  const touches = (text: string) =>
    isCredentialDumpCommand(text) ||
    (text.length <= MAX_PATH_CHARS && isSensitivePathInText(text)) ||
    patchesSensitiveFile(text) ||
    // Also one that was stored before, without what it wrote.
    sensitiveEdits(text).length > 0;
  try {
    return withinSteps(
      texts.reduce((sum, { length }) => sum + length, 0),
      () => texts.some(touches),
    );
  } catch {
    return true;
  }
}

/** Programs that print nothing of a file that they are given: they make it, remove it or look for it. */
const OPENS_NOTHING = /^(?:touch|rm|chmod|test|\[\[?|ls|mkdir|echo|printf)$/;

/** How often a text names a sensitive file. */
const timesNamed = (text: string): number =>
  text.split(/[\s'"`()<>|;&,=]+/).filter((name) => name !== '' && isSensitiveShellWord(name))
    .length;

/** Whether a call leaves every file closed that is named like a sensitive one. */
function leavesClosed({ executable, args }: Call, isNamed: (word: Word) => boolean): boolean {
  const last = args.at(-1);
  if (COPIES.has(executable)) return last !== undefined && isNamed(last);
  if (OPENS_NOTHING.test(executable)) return true;
  // The name of a script in `npm run credentials` is none of a file.
  if (/^(?:p?npm|yarn|bun)$/.test(executable))
    return args[0]?.text === 'run' && !args.some((word, i) => i !== 1 && isNamed(word));
  return /sed$/.test(executable) && editsInPlace({ executable, args });
}

/** How often the words of a stage name one, where it is known to print nothing of it. */
function timesUnopened(stage: Stage, isPiped: boolean): number {
  const isNamed = ({ text }: Word) => timesNamed(text) > 0 || isSensitiveShellWord(text);
  const named = stage.words.filter(isNamed);
  if (named.length > 0) {
    const call = callOf(stage);
    // Its words can go on to a program that opens them, as in `echo .env | xargs cat`.
    if (!call || isPiped || named.some(({ runs }) => runs.length > 0))
      return Number.NEGATIVE_INFINITY;
    if (!leavesClosed(call, isNamed)) return Number.NEGATIVE_INFINITY;
  }
  const names = [...named.map(({ text }) => text), ...stage.outputs];
  return names.reduce((sum, name) => sum + timesNamed(name), 0);
}

/**
 * Whether a command is known to print nothing of the sensitive files that it names, since it only
 * writes them, copies into them or looks for them. A program that is not known here may print them,
 * and so may whatever names one in another place, such as a script or `< .env`.
 */
export function opensNoSensitive(command: string): boolean {
  try {
    return withinSteps(command.length, () => {
      const { stages } = read(command);
      const pipelines = Map.groupBy(stages, ({ line }) => line);
      const isPiped = ({ line }: Stage) => (pipelines.get(line)?.length ?? 0) > 1;
      const unopened = stages.map((stage) => timesUnopened(stage, isPiped(stage)));
      return timesNamed(command) <= unopened.reduce((sum, times) => sum + times, 0);
    });
  } catch {
    return false;
  }
}
