import {
  inFolder,
  isSensitivePath,
  literalValue,
  opensNoSensitive,
  SUPPRESSED,
  scriptTexts,
  TEXT_LITERAL,
  tellsOfFiles,
  touchesSensitiveText,
  withinSteps,
  withoutComments,
  withoutSensitiveWrites,
} from '@salidium/core';
import { codeCellTexts, extractCodeCellCommands } from './toolMapping.ts';

/*
 * The commands that the script of a code cell makes. Versions of Codex before 0.149 record the
 * script and none of its commands, and a script can put one together: `"cat " + file`. Only its
 * texts are joined, and the names that it gives a value once. Nothing of it is run. A command that
 * is told wrong could show a secret, so whatever is in doubt is not told.
 */

/** What a name stands for. A number is kept as one: a plus between two of them makes a sum. */
type Names = ReadonlyMap<string, string | number>;

interface Told {
  text: string | number;
  /** Where the expression ends. */
  to: number;
}

/** Names can double a text again and again, and no command is as long as this. */
const MAX_CHARS = 65_536;
/** What all names of a script, or all its commands, may hold together. */
const MAX_TOGETHER = 1_000_000;

/** Lets texts pass until they are too long together. */
function withRoom(): <T extends string | number>(text: T | undefined) => T | undefined {
  let left = MAX_TOGETHER;
  return (text) => {
    left -= String(text ?? '').length;
    return left < 0 ? undefined : text;
  };
}

/** One part of an expression: a text, a template, a name or a number. */
const PART =
  /\s*(?:("(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*')|`((?:[^`\\]|\\[\s\S])*)`|([A-Za-z_$][\w$]*)|(0|[1-9]\d{0,14})(?![\w.]))/y;
const PLUS = /\s*\+(?![+=])/y;
/** What stands behind an expression that is over. A word on the next line begins another one. */
const END = /\s*(?:[,;)}\]]|$)|[ \t]*\n\s*[\w$]/y;

/** What an expression makes, or nothing where a part of it has to be run to be known. */
function told(script: string, from: number, names: Names): Told | undefined {
  let text: string | number | undefined;
  for (let at = from; ; at = PLUS.lastIndex) {
    PART.lastIndex = at;
    const [whole, quoted, template, name, digits] = PART.exec(script) ?? [];
    if (whole === undefined) return undefined;
    let part: string | number | undefined;
    if (quoted) part = literalValue(quoted);
    else if (template !== undefined) part = filled(template, names);
    else part = digits ? Number(digits) : names.get(name ?? '');
    if (part === undefined || (typeof text === 'number' && typeof part === 'number'))
      return undefined;
    text = text === undefined ? part : `${text}${part}`;
    if (typeof text === 'string' && text.length > MAX_CHARS) return undefined;
    const to = at + whole.length;
    PLUS.lastIndex = to;
    if (PLUS.test(script)) continue;
    END.lastIndex = to;
    return END.test(script) ? { text, to } : undefined;
  }
}

/** The text of a template with its gaps filled. */
function filled(template: string, names: Names): string | undefined {
  let text = '';
  let from = 0;
  for (const { 0: whole, 1: gap, index } of template.matchAll(/\\[\s\S]|\$\{(?:([^{}]*)\})?/g)) {
    if (whole.startsWith('\\')) continue;
    const value = gap === undefined ? undefined : told(gap, 0, names);
    if (value === undefined || text.length > MAX_CHARS) return undefined;
    text += literalValue(`\`${template.slice(from, index)}\``) + value.text;
    from = index + whole.length;
  }
  return text + literalValue(`\`${template.slice(from)}\``);
}

/** A text, a template whose gaps hold no other template and no block, or what could begin more. */
const NO_CODE =
  /"(?:[^"\\\n]|\\[\s\S])*"|'(?:[^'\\\n]|\\[\s\S])*'|`(?:[^`\\$]|\\[\s\S]|\$(?!\{)|\$\{(?:[^`'"{}]|"[^"{}\n]*"|'[^'{}\n]*')*\})*`|["'`/\\]/g;
const blank = (text: string) => ' '.repeat(text.length);

/**
 * A script with its texts left blank and all else in its place. Nothing for one in which a pattern
 * between slashes, or a template within another, could hold what looks like the end of a text.
 */
function codeOf(script: string): string | undefined {
  let code = '';
  let from = 0;
  for (const { 0: part, index } of script.matchAll(NO_CODE)) {
    // One is enough. To look for the end of each that has none would read the rest every time.
    if (part.length === 1) return undefined;
    code += script.slice(from, index);
    from = index + part.length;
    code += part.startsWith('`')
      ? part.replace(/\\[\s\S]|\$\{([^{}]*)\}|[\s\S]/g, (one, gap?: string) =>
          gap === undefined ? blank(one) : ` (${gap.replace(NO_CODE, blank)})`,
        )
      : blank(part);
  }
  return code + script.slice(from);
}

/** A name that is given a value: `name =`, `name +=`, `name =>`, `name of`. */
const GIVEN =
  /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:(=(?![=>]))|=>|[-+*%&|^?<>]{1,3}=|\b(?:of|in)\b)/g;
/** Behind brackets whose names are given values: a function's, or of what is taken apart. */
const GIVES_ALL = /(?<=\))\s*(?:=>|\{)|(?<=[\]}])\s*(?:=(?![=>])|(?:of|in)\b)/y;

/** Every word in brackets that give their names a value: `(name) =>`, `const { name } =`. */
function givenInBrackets(code: string): Set<string> {
  const opened: number[] = [];
  const found: Array<[from: number, to: number]> = [];
  for (const { 0: bracket, index } of code.matchAll(/[()[\]{}]/g)) {
    if ('([{'.includes(bracket)) opened.push(index);
    else {
      GIVES_ALL.lastIndex = index + 1;
      const from = opened.pop() ?? 0;
      if (GIVES_ALL.test(code)) found.push([from, index]);
    }
  }
  const words = new Set<string>();
  let read = code.length;
  // The outer ones come last, and hold the inner ones.
  for (const [from, to] of found.reverse()) {
    if (from >= read) continue;
    for (const [word] of code.slice(from, to).matchAll(/[\w$]+/g)) words.add(word);
    read = from;
  }
  return words;
}

interface Declared {
  names: Names;
  /** The names of objects that hold no command, for `{cmd: "ls", ...options}`. */
  options: ReadonlySet<string>;
  /** Where the names get what they stand for. */
  places: Array<[from: number, to: number]>;
  /** The folders that the script names. A command can run in any whose folder nobody can tell. */
  folders: readonly string[];
}

/** The folders among some texts from which a name can say that it is one of a sensitive file. */
const foldersIn = (texts: readonly string[]): string[] => [
  ...new Set(texts.filter((text) => !/[\n*?[]/.test(text) && tellsOfFiles(text))),
];

/**
 * Whether some texts name a sensitive file, from the folder of the session or from one that is among
 * them: which command runs where, a script can say in more ways than are read here.
 */
export function touchSensitive(texts: readonly string[]): boolean {
  const touches = (folder?: string) => inFolder(folder, () => touchesSensitiveText(texts));
  try {
    return withinSteps(
      texts.reduce((sum, { length }) => sum + length, 0),
      () => [undefined, ...foldersIn(texts)].some(touches),
    );
  } catch {
    return true;
  }
}
/** An object without another one in it. */
const OBJECT = /\s*\{[^{}]*\}/y;

/** The names that a script gives one text, and nothing else anywhere in it. */
function declaredIn(script: string, code: string): Declared {
  const names = new Map<string, string | number>();
  const options = new Set<string>();
  const places: Declared['places'] = [];
  const others = givenInBrackets(code);
  const given = [...code.matchAll(GIVEN)];
  const seen = new Set<string>();
  const kept = withRoom();
  for (const [, name = ''] of given) (seen.has(name) ? others : seen).add(name);
  for (const { 0: whole, 1: name = '', 2: gives, index } of given) {
    if (!gives || others.has(name)) continue;
    const from = index + whole.length;
    const value = told(script, from, names);
    if (value && kept(value.text) !== undefined) {
      names.set(name, value.text);
      places.push([index, value.to]);
      continue;
    }
    OBJECT.lastIndex = from;
    const [object] = OBJECT.exec(script) ?? [];
    if (object && !/\bcmd\b|\.{3}|\[/.test(object)) options.add(name);
  }
  return { names, options, places, folders: foldersIn(scriptTexts(script)) };
}

/** The key of the command with the brace or the comma before it, or what a key can stand in. */
const KEY = new RegExp(
  String.raw`([{,]\s*(?:cmd|"cmd"|'cmd')\s*(?::|(?=[,}])))|[{}/]|\.{3}([\w$]*)|${TEXT_LITERAL.source}`,
  'g',
);
const ONE_TEXT = new RegExp(String.raw`\s*(${TEXT_LITERAL.source})\s*[,}]`, 'y');

/** A call that starts a command, or one that patches a file. */
interface Call {
  isPatch: boolean;
  from: number;
  to: number;
  /** The command that the script makes. */
  made?: string;
  /** The same as the script gives it, and the folder that `made` begins with, if it does. */
  given?: string;
  folder?: string;
  /** What the script writes out as the command, with its gaps, where nobody can tell what it makes. */
  written?: string;
  /** Where it may run, of the folders that can say of a file in them that it is a sensitive one. */
  folders: readonly string[];
  /** It works on a sensitive file if it runs in one of them, and nobody can tell whether it does. */
  isDoubtful?: boolean;
}

/** The folder that such an object gives the command, also before it. */
const WORKDIR = /[{,]\s*(?:(workdir|cwd)|"(?:workdir|cwd)"|'(?:workdir|cwd)')\s*(?::|(?=[,}]))/g;

/** The folder that an object gives its command, or null where it gives one that nobody can tell. */
function folderIn(object: string, { names }: Declared): string | null | undefined {
  const key = [...object.matchAll(WORKDIR)].at(-1);
  const [whole = '', name = ''] = key ?? [];
  const from = (key?.index ?? 0) + whole.length;
  const folder = whole.endsWith(':') ? told(object, from, names)?.text : names.get(name);
  if (typeof folder === 'string') return folder;
  return /\b(?:workdir|cwd)\b|\.{3}/.test(object) ? null : undefined;
}

/**
 * A command as its folder makes it, where only that says what it does with a sensitive file. The
 * step is stored without the folders of its commands, of which each can have its own.
 */
function fromItsFolder(
  command: string,
  folders: readonly string[],
  isDoubtful: boolean,
): Pick<Call, 'made' | 'folder' | 'isDoubtful'> {
  const folder = folders.find((one) => inFolder(one, () => touchesSensitiveText(command)));
  if (folder === undefined) return { made: command };
  if (isDoubtful) {
    const made = inFolder(folder, () => withoutSensitiveWrites(command));
    return { made, isDoubtful };
  }
  const end = TAKES_THE_REST.test(command) ? '\n)' : ')';
  return { made: `(${cdTo(folder)} && ${command}${end}`, folder };
}

export const cdTo = (folder: string): string => `cd '${folder.replaceAll("'", "'\\''")}'`;

/** The command in an object, and where the object ends. The last one counts, and `...` can hold another. */
function commandIn(object: string, given: Declared): Omit<Call, 'isPatch' | 'from'> {
  const { names, options, folders } = given;
  let made: string | undefined;
  let written: string | undefined;
  let depth = 0;
  for (const { 0: whole, 1: key, 2: spread, index } of object.matchAll(KEY)) {
    // A comment, or a pattern, which could hold what looks like a text.
    if (whole === '/') break;
    if (whole.startsWith('{')) depth += 1;
    else if (whole === '}') depth -= 1;
    if (depth === 0) {
      const to = index + 1;
      const folder = folderIn(object.slice(0, to), given);
      const from = folder === null ? folders : foldersIn([folder ?? '']);
      const whole = made === undefined ? {} : fromItsFolder(made, from, folder === null);
      return { ...whole, given: made, written, to, folders: from };
    }
    if (depth > 1) continue;
    if (spread !== undefined) made = options.has(spread) ? made : undefined;
    else if (key) {
      const from = index + key.length;
      const value = key.endsWith(':') ? told(object, from, names)?.text : names.get('cmd');
      made = value === undefined ? undefined : String(value);
      ONE_TEXT.lastIndex = from;
      const [, literal] = ONE_TEXT.exec(object) ?? [];
      written = literal && literalValue(literal);
    }
  }
  return { to: 0, folders };
}

const CALL = /\bexec_command\b(\s*\(\s*(?=\{))?|\btools\s*\.\s*apply_patch\b(\s*\()?/g;

function callsIn(script: string, declared: Declared): Call[] {
  const calls = [...script.matchAll(CALL)];
  const kept = withRoom();
  return calls.map(({ 0: whole, 1: opens, 2: patches, index }, i) => {
    const [at, isPatch] = [index + whole.length, !whole.startsWith('exec')];
    const end = calls[i + 1]?.index;
    if (opens) {
      const { to, made, ...told } = commandIn(script.slice(at, end), declared);
      return { isPatch, from: index, to: at + to, made: kept(made), ...told };
    }
    const patch = patches ? told(script, at, declared.names) : undefined;
    const { folders } = declared;
    return {
      isPatch,
      from: index,
      to: patch?.to ?? at,
      made: patch && String(patch.text),
      folders,
    };
  });
}

/** A script as it is read here: without comments, and with the names that it declares. */
function reading(script: string): { text: string; code: string; declared: Declared } {
  const plain = withoutComments(script);
  const code = codeOf(plain);
  // In doubt, what was taken for a comment could hold a call.
  if (code === undefined) {
    const folders = foldersIn(scriptTexts(script));
    const declared = { names: new Map(), options: new Set<string>(), places: [], folders };
    return { text: script, code: script, declared };
  }
  return { text: plain, code, declared: declaredIn(plain, code) };
}

/** A command that a script starts. */
export interface MadeCommand {
  /** As the record of its process tells it. */
  command: string;
  /** As it may be told: without what it writes, where nobody can say into which folder. */
  told: string;
  /** Its folder, where only that says what the command does with a sensitive file. */
  folder?: string;
}

/** The command of each call in turn, or undefined for one that nobody can tell, and for a patch. */
export function madeCommands(script: string): Array<MadeCommand | undefined> {
  const { text, declared } = reading(script);
  const calls = callsIn(text, declared);
  // The tool can be reached in another way.
  if (calls.length === 0) return [undefined];
  return calls.map(({ isPatch, made, given, folder, isDoubtful }) => {
    if (isPatch || made === undefined || given === undefined) return undefined;
    return { command: given, told: isDoubtful ? made : given, ...(folder ? { folder } : {}) };
  });
}

/**
 * The folder in which a script starts a command, where it can say that a file there is a sensitive
 * one. Null for another folder, and nothing where the script does not start this command.
 */
export function folderInCell(script: string, command: string): string | null | undefined {
  const { text, declared } = reading(script);
  const calls = callsIn(text, declared).filter(
    ({ isPatch, made }) => !isPatch && (made === undefined || made.includes(command)),
  );
  if (calls.length === 0) return undefined;
  const folders = [...new Set(calls.flatMap((call) => call.folders))];
  const touches = (folder: string) => inFolder(folder, () => touchesSensitiveText(command));
  try {
    return withinSteps(script.length, () => folders.find(touches)) ?? null;
  } catch {
    return folders[0];
  }
}

/** The first folder where a script starts a command and a name can say that it is a sensitive file. */
export function tellingFolderIn(script: string): string | undefined {
  if (!/\b(?:workdir|cwd)\b/.test(script)) return undefined;
  const { text, declared } = reading(script);
  return callsIn(text, declared).flatMap(({ folders }) => folders)[0];
}

const GAP = /\$\{(?:[^{}]|\{[^{}]*\})*\}/g;

/** The texts that stand in the gaps of templates, and each template with one word for a gap. */
function textsAroundGaps(texts: readonly string[]): string[] {
  return texts.flatMap((text) => {
    const [, ...gaps] = text.split('${');
    // Read as a part of the command, the code in a gap would hide what follows it.
    return gaps.length ? [text.replace(GAP, '_'), ...scriptTexts(gaps.join('\n'))] : [];
  });
}

const PATCHED = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to):(.*)$/gm;
/** A line of a patch, or a whole one, as a script writes it in a text of its own. */
const PATCH_LINE = /^\s*(?:\*\*\* |@@)|^[-+ ]/;

/** Whether every file is known that a patch changes, and none of them is a sensitive one. */
function patchesNoSensitive(texts: readonly string[]): boolean {
  const files = texts.flatMap((text) =>
    [...text.matchAll(PATCHED)].map(([, file = '']) => file.trim()),
  );
  return (
    files.length > 0 &&
    files.every((file) => file !== '' && !file.includes('${') && !isSensitivePath(file))
  );
}

/** Another tool that a script calls, apart from the one for its plan, or a file that it opens itself. */
const ANOTHER_TOOL =
  /\btools\s*(?:\.\s*(?!update_plan\b)\w|\[)|\b(?:read|write|append|copy|open)\w*\s*\(/;

/** Whether a command writes nothing into a sensitive file, whatever its gaps stand for. */
const writesNothing = (text: string): boolean =>
  ['.env', ' > .env '].every((gap) => {
    const command = text.replace(GAP, gap);
    return withoutSensitiveWrites(command) === command;
  });

/** One of these in a command takes in what stands behind it on its line. */
const TAKES_THE_REST = /(?:^|\s)#|<</;

const asOne = (commands: readonly string[]): string =>
  commands
    .map((one, i) => {
      const before = commands[i - 1];
      if (before === undefined) return one;
      return `${TAKES_THE_REST.test(before) ? '\n' : ' && '}${one}`;
    })
    .join('');

export interface CellCommands {
  commands: string[];
  /** All of them as one. */
  command?: string;
  /** The output can hold what stands in a sensitive file, and no command says so. */
  isWithheld: boolean;
}

/**
 * The commands of a code cell as they are stored: as its script writes them out, and as it makes them
 * where it works on a sensitive file. The mark stands for one that nobody can tell, and for another
 * tool that is given such a file. It says that a file may have changed.
 */
export function commandsOfCell(script: string): CellCommands {
  const written = extractCodeCellCommands(script);
  const { text, code, declared } = reading(script);
  const calls = callsIn(text, declared);
  const commands = calls.filter(({ isPatch }) => !isPatch);
  const isWrittenOut =
    calls.length > 0 &&
    commands.length === written.length &&
    commands.every(({ made }, i) => made === written[i]);
  const asWritten = {
    commands: written,
    command: written.length ? written.join(' && ') : undefined,
    isWithheld: false,
  };
  const texts = codeCellTexts(script);
  const made = commands.flatMap((call) => call.made ?? []);
  const named = [...declared.names.values()].map(String);
  const all = [...new Set([...texts, ...textsAroundGaps(texts), ...named, ...made])];
  const unmade = commands.flatMap(({ made, folders }) => (made === undefined ? folders : []));
  const touches = (folder?: string) => inFolder(folder, () => touchesSensitiveText(all));
  try {
    // A short script can make many long commands, so all of them count together.
    return withinSteps(script.length, () =>
      touches() || [...new Set(unmade)].some(touches) || calls.some((call) => call.isDoubtful)
        ? sensitiveCell(text, code, declared, calls, isWrittenOut)
        : asWritten,
    );
  } catch {
    return isWrittenOut
      ? asWritten
      : { commands: [SUPPRESSED], command: SUPPRESSED, isWithheld: true };
  }
}

/** A text with spaces at these places, which stand in their order. */
function without(text: string, places: Declared['places']): string {
  let left = '';
  for (const [from, to] of places) left += text.slice(left.length, from) + ' '.repeat(to - from);
  return left + text.slice(left.length);
}

function sensitiveCell(
  script: string,
  code: string,
  declared: Declared,
  calls: readonly Call[],
  isWrittenOut: boolean,
): CellCommands {
  const { names, places } = declared;
  const sensitive = new Set(
    [...names].flatMap(([name, value]) => (touchesSensitiveText(String(value)) ? name : [])),
  );
  // Any other name stays as it is written: what it stands for can be a secret.
  const inPart = callsIn(script, {
    ...declared,
    names: new Map(
      [...names].map(([name, value]) => [name, sensitive.has(name) ? value : `\${${name}}`]),
    ),
  });
  const patches = calls.some(({ isPatch }) => isPatch);
  const texts = scriptTexts(script);
  let isWithheld = false;
  const commands: string[] = [];
  const tell = (command: string) => {
    if (command !== SUPPRESSED || commands.at(-1) !== SUPPRESSED) commands.push(command);
  };

  // What a name stands for counts where the name is used.
  const [restOfScript, restOfCode] = [without(script, places), without(code, places)];
  const usesOne = (from: number, to?: number): boolean => {
    const between = restOfCode.slice(from, to);
    if (isWrittenOut && !ANOTHER_TOOL.test(between)) return false;
    if (between.match(/[\w$]+/g)?.some((word) => sensitive.has(word))) return true;
    const others = scriptTexts(restOfScript.slice(from, to)).filter(
      (one) => !patches || !PATCH_LINE.test(one),
    );
    return touchesSensitiveText([...others, ...textsAroundGaps(others)]);
  };

  let from = 0;
  for (const [i, call] of calls.entries()) {
    if (usesOne(from, call.from)) tell(SUPPRESSED);
    from = call.to;
    if (call.isPatch) {
      if (!patchesNoSensitive(call.made === undefined ? texts : [call.made])) tell(SUPPRESSED);
    } else if (call.made === undefined) {
      // It says what may have run, and its output can be anything.
      const canBeTold = call.written !== undefined && writesNothing(call.written);
      tell(canBeTold ? (call.written ?? '') : SUPPRESSED);
      isWithheld = true;
    } else {
      const { made } = call;
      const part = inPart[i]?.made ?? made;
      const left = withoutSensitiveWrites(made);
      // What goes into the file is told, since it is found in the output by that, and stored nowhere.
      const isTold = touchesSensitiveText(part)
        ? left === withoutSensitiveWrites(part)
        : touchesSensitiveText(made);
      tell(isTold ? made : part);
      isWithheld ||= (!isTold && left !== made) || !(isWrittenOut || opensNoSensitive(made));
      isWithheld ||= call.isDoubtful === true;
    }
  }
  if (usesOne(from) || calls.length === 0) tell(SUPPRESSED);
  isWithheld ||= commands.includes(SUPPRESSED);
  return { commands, command: asOne(commands), isWithheld };
}
