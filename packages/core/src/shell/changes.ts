import type { FileChangeKind } from '@salidium/protocol';
import { ruleFor, type Started, startedBy, textOf } from '../verification/checkTable.ts';
import { isWithinFolder, pathBelow, resolveFolder } from '../verification/folders.ts';
import { looksByName, runsUnread, scriptName } from './programsOfTheProject.ts';
import { onlyLooks, scriptOnlyReads } from './programsThatLook.ts';
import {
  blanked,
  CLOSE,
  COMMA,
  END,
  isOnlyValues,
  LOST,
  type Node,
  OPEN,
  plain,
  TEMPORARY,
  VAR,
  type Word,
} from './readShell.ts';
import { looksLikeFile, type ScriptLanguage, scriptWrites } from './scriptWrites.ts';

/*
 * What a step of a command changes, as far as its words tell. This answers one question: can the
 * files of the project be others for the check behind it than they were for the check before it?
 * Which files a session changed is the business of commandWrites.ts and didWrite.ts, which also look
 * at what the record says.
 */

export interface CommandWrite {
  /** Absolute where the folder is known. */
  path: string;
  change: FileChangeKind;
  movedFrom?: string;
}

/** A step that changes files which its words do not name. */
export interface UnreadWrite {
  /** What it runs, as `prettier --write`. Never the text of a script. */
  what: string;
  /** Nobody knows what it does: whether it changes files, or runs other programs. */
  open?: true;
}

/**
 * What a step leaves in a place, temporary files too, to tell whether a file is again what it was.
 * Behind the step nobody knows what stands there, but for what is told here.
 */
export interface Touch {
  /** Absolute where the folder is known. Absent: it may be any file. */
  path?: string;
  /** Where the step went well, it holds to the letter what this file held before. */
  from?: string;
  /** All that lies below it as well. */
  below?: true;
  /** It is nobody's work, as a temporary file. */
  aside?: true;
  /** All that `sed -i` did to it: `s/a/b/`. */
  by?: string;
}

export interface CommandWrites {
  files: CommandWrite[];
  unread: UnreadWrite[];
  /** In the order in which they happen. */
  touches?: Touch[];
}

const MAX_FILES = 200;
/** A longer word is a text and no name. */
const MAX_NAME = 500;

/** Programs that rewrite files of the project, and the word that tells them to. */
const REWRITES: ReadonlyArray<[program: RegExp, word: RegExp]> = [
  [/^prettier$/, /^(?:--write|-w)$/],
  [
    /^(?:eslint|stylelint|oxlint|markdownlint|rubocop|tslint)$/,
    /^(?:--fix|--fix-type|-a|-A|--autocorrect)$/,
  ],
  [/^biome$/, /^(?:--write|--fix|--apply|--apply-unsafe)$/],
  [/^(?:gofmt|goimports|shfmt)$/, /^-w$/],
  [/^ruff$/, /^(?:--fix|format)$/],
  [/^(?:vitest|jest|playwright)$/, /^(?:-u|--update|--updateSnapshot|--update-snapshots)$/],
  [/^cargo$/, /^(?:fmt|fix|add|remove)$/],
  [/^go$/, /^(?:fmt|get)$/],
  [
    /^(?:npm|pnpm|yarn|bun)$/,
    /^(?:install|i|add|remove|rm|uninstall|update|up|upgrade|version|dedupe)$/,
  ],
  [/^(?:tar|bsdtar)$/, /^-?[a-zA-Z]*x[a-zA-Z]*$/],
];
/** These do it with any words. */
const ALWAYS_REWRITES = /^(?:black|isort|autopep8|rustfmt|swiftformat|unzip|rsync)$/;
const ONLY_TELLS =
  /^(?:--check|--diff|--dry-run|-l|--list-different|--help|-h|--version|--frozen-lockfile)$/;
/** A check that was told to repair what it finds, or to take over what the program does now. */
const REPAIRS = /\s(?:-u|--?(?:[a-z]+-)?update\S*|--fix\S*|--write|--apply)(?=\s|$)/;
/** Programs whose next word says what they do. */
const HAS_COMMANDS =
  /^(?:gh|npm|pnpm|yarn|bun|docker|podman|kubectl|cargo|go|dart|dotnet|flutter|mix|rails|php|composer|bundle|terraform|poetry|uv|pip3?|brew|ng|ast-grep|sg)$/;
/** Whether a program stands where programs are installed. Any other one is the project's own. */
const isInstalled = (program: string) =>
  !program.includes('/') ||
  /^(?:\/(?:usr|bin|sbin|opt)\/|(?:\S*\/)?(?:node_modules\/\.bin|\.?venv\/bin)\/)/.test(program);

const GIT_MOVES = /^(?:pull|merge|rebase|cherry-pick|revert|stash|reset|switch|am)$/;
/** Folders that a build or an install makes. Their files are nobody's work. */
const GENERATED =
  /(?:^|\/)(?:node_modules|\.git|dist|build|out|target|coverage|\.next|\.nuxt|\.cache|\.turbo|__pycache__|\.pytest_cache|\.venv|venv|test-results|playwright-report)(?:\/|$)|\.pyc$|\.DS_Store$/;

const SHELL = /^(?:ba|z|da|k)?sh$/;
const PYTHON = /^python[\d.]*$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=/;
const BRACES = new RegExp(`${OPEN}([^${OPEN}${CLOSE}]*${COMMA}[^${OPEN}${CLOSE}]*)${CLOSE}`);
/** `{1..9}`: how many there are is not worked out. */
const RANGE = new RegExp(`${OPEN}[^${CLOSE}]*\\.\\.`);
const A_VARIABLE = new RegExp(`(${VAR}[^${END}]*${END})`);

const isOption = ({ text }: Word) => /^-./.test(text);
const nameIn = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Goes through the steps of a command in the order in which they run. */
export class Changes {
  private files: CommandWrite[] = [];
  private unread: UnreadWrite[] = [];
  private touches: Touch[] = [];
  private here: string | null | undefined;
  private readonly from: string | undefined;
  /** What each variable can stand for. Undefined: the command does not say it. */
  private readonly variables = new Map<string, string[] | undefined>([
    ['TMPDIR', [TEMPORARY]],
    ['HOME', ['~']],
  ]);
  /**
   * Texts of files that the command wrote itself, by their path, as they stand behind the last step.
   * Who knows that a step may not have run sets here what holds all the same.
   */
  scripts: ReadonlyMap<string, string> = new Map();

  /** `from`: the folder of the session. */
  constructor(from: string | undefined) {
    this.from = from;
  }

  /** What a step changes that stands in the folder `here`. For a block: what it prints into. */
  of(node: Node, here: string | null | undefined): CommandWrites {
    this.files = [];
    this.unread = [];
    this.touches = [];
    this.here = here;
    this.set(node.words);
    const body = node.documents.map(({ text }) => text).join('\n');
    const started = node.kind === 'step' ? startedBy(node.words) : undefined;
    const before = this.scripts;
    this.change(node.outputs, 'update', 'a redirection');
    if (started) this.run(started, body);
    if (started && body) this.keepText(node, started, before);
    const { files, unread, touches } = this;
    if (unread.length > 0) touches.push({});
    return { files, unread, ...(touches.length > 0 ? { touches } : {}) };
  }

  /** Keeps the text of a file that a step writes as it stands in the command: `cat > a.sh <<'E'`. */
  private keepText(
    { documents, outputs }: Node,
    { program, args }: Started,
    before: ReadonlyMap<string, string>,
  ): void {
    const name = nameIn(program);
    const files = args.filter((arg) => !isOption(arg) && arg.text !== '-');
    if (name !== 'tee' && (name !== 'cat' || files.length > 0)) return;
    const adds = args.some(({ raw }) => /^(?:-[a-z]*a|--append$)/.test(raw));
    const targets = [
      ...outputs.filter(({ isForErrors }) => !isForErrors),
      ...(name === 'tee' ? files.map((file) => ({ ...file, adds })) : []),
    ];
    const text = documents.map(textWritten).join('');
    const scripts = new Map(this.scripts);
    for (const target of targets) {
      const [path] = this.pathsOf(target);
      // What stood in a file that it only adds to is known where the command wrote that too.
      const old = path && target.adds ? before.get(path) : '';
      if (path && old !== undefined) scripts.set(path, old + text);
    }
    this.scripts = scripts;
  }

  /** The text of a file, or of all in a folder, is another one now. Undefined: of any file. */
  private forget(changed: string | undefined): void {
    if (this.scripts.size === 0) return;
    const isIts = (path: string) =>
      changed === undefined || path === changed || path.startsWith(`${changed}/`);
    this.scripts = new Map([...this.scripts].filter(([path]) => !isIts(path)));
  }

  /** `for name in a b`: from here on the name stands for each of them. */
  each([name, , ...list]: readonly Word[]): void {
    const values = list.flatMap(spelledOut).map((word) => this.valuesOf(word));
    const isKnown = values.every((value) => value !== undefined);
    const all = values.flatMap((value) => value ?? []).slice(0, MAX_FILES);
    if (name) this.variables.set(plain(name.text), isKnown ? all : undefined);
  }

  /** The text of a script in a file that the command wrote itself. */
  scriptIn(file: Word, here: string | null | undefined): string | undefined {
    this.here = here;
    if (this.scripts.size === 0) return undefined;
    const [path] = this.pathsOf(file);
    return path && this.scripts.get(path);
  }

  /**
   * The text that an interpreter runs, where the command holds it: in its words, in a file that the
   * command wrote, or in a here-document. Behind any other file that document is only read.
   */
  textRunBy(
    name: string,
    args: readonly Word[],
    document: string,
    here: string | null | undefined,
  ): string | undefined {
    const inWords = PYTHON.test(name) ? /^-[a-zA-Z]*c$/ : /^(?:-e|-p|-pe|--eval|--print|eval)$/;
    const at = args.findIndex(({ raw }) => inWords.test(raw));
    if (at >= 0) return plain(args[at + 1]?.text ?? '');
    const file = args.find((arg) => !isOption(arg));
    return file && file.text !== '-' ? this.scriptIn(file, here) : document || undefined;
  }

  /** `name=value`, alone or behind `export`. Before a program it counts for that one only. */
  private set(words: readonly Word[]): void {
    const isExport = /^(?:export|local|declare|readonly|typeset)$/.test(words[0]?.text ?? '');
    if (!isExport && !words.every(({ text }) => ASSIGNMENT.test(text))) return;
    for (const { text } of words) {
      const [all, name, isMore] = ASSIGNMENT.exec(text) ?? [];
      if (all === undefined || !name) continue;
      const value = { text: text.slice(all.length), raw: '', place: 0 };
      this.variables.set(name, isMore ? undefined : this.valuesOf(value));
    }
  }

  /** What a word can stand for. Undefined: the command does not say it. */
  private valuesOf({ text }: Word): string[] | undefined {
    if (text.includes(LOST) || RANGE.test(text)) return undefined;
    if (!text.includes(VAR)) return [text];
    let values = [''];
    for (const piece of text.split(A_VARIABLE)) {
      let all: string[] | undefined = [piece];
      if (piece.startsWith(VAR)) {
        const name = piece.slice(1, -1);
        all = name === 'PWD' ? (this.here ? [this.here] : undefined) : this.variables.get(name);
      }
      if (!all) return undefined;
      const next = all;
      values = values.flatMap((a) => next.map((b) => a + b)).slice(0, MAX_FILES);
      if (values.some((value) => value.length > MAX_NAME)) return undefined;
    }
    return values;
  }

  /** The one text that a word stands for. Undefined: there are several, or it is not known. */
  textOf(word: string): string | undefined {
    const [only, another] = this.valuesOf({ text: word, raw: '', place: 0 }) ?? [];
    return another === undefined ? only : undefined;
  }

  /** The files that a word names, where all of them are known. */
  private pathsOf(word: Word): string[] {
    const paths = this.valuesOf(word)?.map((value) => this.resolve(plain(value))) ?? [];
    return paths.every((path) => path !== undefined) ? (paths as string[]) : [];
  }

  /** A path seen from where the step stands. Undefined for a pattern, or when that is not known. */
  private resolve(path: string): string | undefined {
    if (/[*?]/.test(path)) return undefined;
    if (this.here === undefined && !/^[/~]/.test(path)) return path.replace(/^\.\//, '');
    // Whose home it is does not matter: nothing in it is the project's.
    return resolveFolder(this.here, path) ?? (/^~\/[^$`]*$/.test(path) ? path : undefined);
  }

  /** Temporary files and what a build makes are nobody's change to the project. */
  private isAside(path: string): boolean {
    if (this.from && isWithinFolder(this.from, path))
      return GENERATED.test(pathBelow(this.from, path));
    return GENERATED.test(path) || /^\/(?:tmp|var\/folders|var\/tmp)(?:\/|$)/.test(path);
  }

  private touch(path: string, how: Pick<Touch, 'from' | 'below'> = {}): void {
    this.touches.push({ path, ...how, ...(this.isAside(path) ? { aside: true } : {}) });
  }

  private note(what: string, isOpen = false): void {
    if (this.unread.some((known) => known.what === what)) return;
    this.unread.push({ what, ...(isOpen ? { open: true as const } : {}) });
  }

  /** These words name files that the step changes. `what`: how it is told where they do not. */
  private change(words: readonly Word[], change: FileChangeKind, what: string): void {
    for (const word of words.flatMap(spelledOut)) {
      const values = this.valuesOf(word);
      if (!values) {
        this.note(what);
        this.forget(undefined);
      }
      for (const value of values ?? []) this.put(plain(value), change, what);
    }
  }

  /** `-i.bak` keeps each file as it was beside it. */
  private changeInPlace(args: readonly Word[], files: readonly Word[], what: string): void {
    for (const { text } of args) {
      const [, ending] = /^(?:-[a-zA-Z0-9]*?i|--in-place=)([\w.-]+)$/.exec(text) ?? [];
      for (const path of ending ? files.flatMap((file) => this.pathsOf(file)) : [])
        this.touch(path + ending, { from: path });
    }
    this.change(files, 'update', what);
  }

  /** The one text that says what `sed` does. Undefined: an option gives its signs another sense. */
  private textOfSed(args: readonly Word[]): string | undefined {
    const words = args.flatMap(spelledOut).map(({ text }) => this.textOf(text));
    if (words.includes(undefined)) return;
    const options = words.filter((word) => word?.startsWith('-'));
    if (!options.every((option) => option === '-e' || /^-i[\w.]*$/.test(option ?? ''))) return;
    const at = words.indexOf('-e');
    if (at !== words.lastIndexOf('-e')) return;
    const text = at >= 0 ? words[at + 1] : words.find((word) => word && !options.includes(word));
    return text === undefined ? undefined : plain(text);
  }

  private put(name: string, change: FileChangeKind, what: string, movedFrom?: string): void {
    if (name === '' || name === '-' || name.startsWith('/dev/')) return;
    // A name that was cut or masked, or that is none at all.
    const isName =
      name.length <= MAX_NAME && !/[\n\r…]|\[redacted|\[contents suppressed/i.test(name);
    // How many files a pattern stands for is not known, but the folder before it is.
    const fixed = name.replace(/[^/]*[*?].*$/, '');
    const path = isName ? this.resolve(fixed || '.') : undefined;
    this.forget(path?.replace(/\/$/, ''));
    if (path !== undefined) this.touch(path, fixed === name ? {} : { below: true });
    if (path !== undefined && this.isAside(path)) return;
    if (path === undefined || fixed !== name || this.files.length >= MAX_FILES) this.note(what);
    else this.files.push({ path, change, ...(movedFrom ? { movedFrom } : {}) });
  }

  private run(started: Started, body: string): void {
    const { program, args, folders } = started;
    for (const folder of folders) this.here = resolveFolder(this.here, folder);
    const isCheck = ruleFor(textOf(started)) !== undefined;
    if (!isCheck && isInstalled(program)) {
      if (this.namesItsFiles(nameIn(program), args, body)) return;
    } else {
      const own = this.scriptIn({ text: program, raw: program, place: 0 }, this.here);
      if (own !== undefined && isOfShell(own)) return;
    }
    const unread = unreadBy(started);
    // What works on a temporary folder is no change to the project, and can still reach any file.
    if (unread && this.worksAside(args)) this.touches.push({});
    else if (unread) this.note(unread.what, unread.open);
  }

  /** Whether it was told to work in a folder that is none of the project, as `tar -C /tmp/a`. */
  private worksAside(args: readonly Word[]): boolean {
    const at = args.findIndex(({ raw }) => /^(?:-[a-zA-Z]*C|-d|--directory)$/.test(raw));
    const [folder] = args[at + 1] && at >= 0 ? this.pathsOf(args[at + 1] as Word) : [];
    const place = folder ?? this.here;
    return typeof place === 'string' && this.isAside(place);
  }

  /** Notes what a program changes that is told its files by name. False: it is none of these. */
  private namesItsFiles(name: string, args: readonly Word[], body: string): boolean {
    const names = args.filter((arg) => !isOption(arg));
    const has = (form: RegExp) => args.some((arg) => isOption(arg) && form.test(arg.raw));
    if (has(/^--dry-run$/)) return true;
    switch (name) {
      // The text of a script that stands in the command is read as steps of their own.
      case 'eval':
        return !args.every(({ text }) => isOnlyValues(text));
      case 'trap':
        return true;
      case 'read':
        for (const { text } of names) this.variables.set(plain(text), undefined);
        return true;
      case 'tee':
        this.change(names, 'update', name);
        return true;
      case 'touch':
      case 'truncate':
        this.change(withoutValues(args, '-s -t -d -r'), 'update', name);
        // A file that is there keeps what it holds, and only a new one is empty.
        if (name === 'touch') this.touches.push({});
        return true;
      case 'rm':
      case 'unlink':
        this.remove(names, has(/^-[a-zA-Z]*[rR]|^--recursive$/), name);
        return true;
      case 'sed':
      case 'gsed': {
        if (!has(/^-[a-zA-Z]*i|^--in-place/)) return true;
        // On a Mac `''` stands behind `-i`, and is the ending of no copy.
        const files = withoutValues(args, '-e -f -l --expression --file').filter(
          ({ text }) => text,
        );
        const isGiven = has(/^-[a-zA-Z]*[ef]$|^--(?:expression|file)/);
        const { length } = this.touches;
        this.changeInPlace(args, isGiven ? files : files.slice(1), 'sed -i');
        const by = this.textOfSed(args);
        // The copy that `-i.bak` leaves is no work of these words.
        for (const touch of this.touches.slice(length)) if (by && !touch.from) touch.by = by;
        return true;
      }
      case 'perl':
      case 'ruby': {
        if (!has(/^-[a-zA-Z0-9]*i/)) return this.script(name, 'other', args, body);
        const isGiven = has(/^-[a-zA-Z0-9.]*e$/);
        const files = withoutValues(args, '-e');
        this.changeInPlace(args, isGiven ? files : files.slice(1), `${name} -i`);
        return true;
      }
      case 'awk':
      case 'gawk':
        if (!args.some(({ text }) => text === 'inplace')) return false;
        this.change(withoutValues(args, '-i -v -F -f').slice(1), 'update', 'awk -i inplace');
        return true;
      case 'mv':
      case 'cp':
      case 'install':
        this.copy(
          name,
          withoutValues(args, '-m -o -g -S').flatMap(spelledOut),
          has(/^-[a-zA-Z]*[rRa]/),
          // With `-n` or `-u` it may leave the file as it is.
          args.every((arg) => !isOption(arg) || /^-[pfv]+$/.test(arg.raw)),
        );
        return true;
      case 'dd':
        for (const arg of args)
          if (arg.text.startsWith('of='))
            this.change([{ ...arg, text: arg.text.slice(3) }], 'update', name);
        return true;
      case 'curl':
      case 'wget': {
        const form = name === 'curl' ? /^(?:-[a-zA-Z]*o|--output)$/ : /^(?:-O|--output-document)$/;
        const at = args.findIndex(({ raw }) => form.test(raw));
        this.change(at < 0 ? [] : args.slice(at + 1, at + 2), 'update', name);
        return at >= 0;
      }
      case 'xargs':
      case 'find':
      case 'fd': {
        const deletes = has(/^-delete$/);
        if (deletes) this.note(`${name} -delete`);
        const started = startedBy(givenFiles(name, args));
        if (!started) return deletes;
        // One that starts another one is read no further: a chain of them would take the square.
        if (/^(?:xargs|find|fd)$/.test(started.program)) this.note(started.program, true);
        else this.run(started, '');
        return true;
      }
      case 'apply_patch':
      case 'applypatch':
        this.patch(body || plain(names[0]?.text ?? ''), 'apply_patch');
        return true;
      case 'patch':
        this.patch(body, name);
        return true;
      case 'git':
        return this.git(args, body);
      case 'node':
      case 'bun':
      case 'deno':
      case 'tsx':
      case 'ts-node':
        return this.script(name, 'javascript', args, body);
    }
    if (PYTHON.test(name)) return this.script(name, 'python', args, body);
    if (!SHELL.test(name)) return false;
    const at = args.findIndex(({ raw }) => /^-[a-z]*c$/.test(raw));
    if (at >= 0) return !isOnlyValues(args[at + 1]?.text ?? '');
    const [file] = names;
    if (body || !file) return true;
    const script = this.scriptIn(file, this.here)
      ? undefined
      : scriptName(names.map(({ text }) => plain(text)));
    if (script) this.note(script, true);
    return true;
  }

  private remove(words: readonly Word[], isRecursive: boolean, what: string): void {
    const [folders, files] = [[] as Word[], [] as Word[]];
    for (const word of words.flatMap(spelledOut))
      (isRecursive && !looksLikeFile(plain(word.text)) ? folders : files).push(word);
    this.change(files, 'delete', what);
    // The names in a folder that goes are not known.
    for (const folder of folders) {
      const paths = this.pathsOf(folder);
      for (const path of paths.length > 0 ? paths : [undefined]) this.forget(path);
      if (paths.length === 0 || paths.some((path) => !this.isAside(path))) this.note(`${what} -r`);
    }
  }

  /** `isExact`: what arrives is to the letter what left. */
  private copy(what: string, words: readonly Word[], isRecursive: boolean, isExact = false): void {
    const last = words.at(-1);
    if (!last || words.length < 2) return;
    const targets = this.valuesOf(last)?.map(plain);
    for (const word of words.slice(0, -1)) {
      const sources = this.valuesOf(word)?.map(plain);
      if (!targets) {
        // Where it went is not known, and what it left is.
        if (what === 'mv') this.change([word], 'delete', what);
        this.note(what);
      }
      // In a loop the first name goes to the first place, and so on.
      const isPaired = sources?.length === targets?.length;
      const isOne = isExact && sources?.length === 1 && targets?.length === 1;
      for (const [index, target] of targets?.entries() ?? [])
        for (const source of isPaired ? [sources?.[index]] : (sources ?? [undefined]))
          this.copyOne(what, source, target, words.length > 2, isRecursive, isOne);
    }
  }

  private copyOne(
    what: string,
    source: string | undefined,
    target: string,
    isMany: boolean,
    isRecursive: boolean,
    isExact: boolean,
  ): void {
    const isInto = isMany || goesInto(target, source);
    const from = source === undefined ? undefined : this.resolve(source);
    const old = what === 'mv' ? from : undefined;
    // Nobody knows what went.
    if (what === 'mv' && !old) this.touches.push({});
    // Which names appear in the folder is in no word.
    if (source === undefined ? isInto : isRecursive && !looksLikeFile(source)) {
      const folder = this.resolve(target);
      this.forget(folder);
      if (folder) this.touch(folder, { below: true });
      if (!folder || !this.isAside(folder)) this.note(what);
      return;
    }
    const path = isInto ? `${target.replace(/\/+$/, '')}/${nameIn(source ?? '')}` : target;
    const { length } = this.touches;
    const to = this.resolve(path);
    for (const changed of [to, ...(old ? [old] : [])]) this.forget(changed);
    if (!old || this.isAside(old)) this.put(path, 'update', what);
    else if (to && this.isAside(to)) this.put(source ?? '', 'delete', what);
    else this.put(path, 'move', what, old);
    this.touches.length = length;
    // Of a folder that moves the files in it are not followed.
    const isCopy =
      isExact && (what !== 'mv' || looksLikeFile(source ?? '') || looksLikeFile(target));
    // Whether `/tmp/old` is a folder is not in the words. The wrong one of the two is not there, so
    // a step that reads it fails.
    const other = isInto && !isMany && !IS_FOLDER.test(target) ? this.resolve(target) : undefined;
    for (const place of [other, to])
      if (place !== undefined) this.touch(place, isCopy && from !== undefined ? { from } : {});
    if (old) this.touch(old);
  }

  /** Whether the command of Git is one of those that change files, or that surely change none. */
  private git(args: readonly Word[], body: string): boolean {
    let at = 0;
    for (; args[at]?.raw.startsWith('-'); at += 1) {
      const option = args[at]?.raw ?? '';
      if (!/^(?:-C|-c|--git-dir|--work-tree)$/.test(option)) continue;
      at += 1;
      const folder = args[at];
      if (option === '-C') this.here = (folder && this.pathsOf(folder)[0]) ?? null;
    }
    const sub = args[at]?.raw ?? '';
    const rest = args.slice(at + 1);
    const names = rest.filter((arg) => !isOption(arg));
    const has = (form: RegExp) => rest.some((arg) => isOption(arg) && form.test(arg.raw));
    const what = `git ${sub}`;
    if (/^(?:rm|mv|clean)$/.test(sub) && has(/^-[a-zA-Z]*n/)) return true;
    switch (sub) {
      case 'rm':
        if (!has(/^--cached$/)) this.remove(names, has(/^-[a-z]*r/), what);
        return true;
      case 'mv':
        this.copy('mv', names.flatMap(spelledOut), false);
        return true;
      case 'restore':
        if (!has(/^(?:--staged|-S)$/) || has(/^(?:--worktree|-W)$/))
          this.restore(withoutValues(rest, '-s --source'), what);
        return true;
      case 'checkout': {
        const from = rest.findIndex(({ raw }) => raw === '--');
        const files = names.filter(({ text }) => looksLikeFile(plain(text)));
        if (from >= 0) this.restore(rest.slice(from + 1), what);
        else if (files.length > 0) this.restore(files, what);
        else if (!has(/^-[bB]$|^--orphan$/)) this.note(what);
        return true;
      }
      case 'apply':
        if (!has(/^--(?:check|stat|numstat|cached)$/)) this.patch(body, what);
        return true;
      case 'clean':
        if (has(/^-[a-zA-Z]*f/)) this.note(what);
        return true;
    }
    if (!GIT_MOVES.test(sub)) {
      if (!onlyLooks(`git ${blanked(args.slice(at))}`)) this.note(what, true);
      return true;
    }
    const movesNothing =
      (sub === 'reset' && !has(/^--(?:hard|merge|keep)$/)) ||
      (sub === 'stash' && /^(?:list|show|drop|clear)$/.test(names[0]?.raw ?? '')) ||
      (sub === 'switch' && has(/^(?:-c|-C|--create)$/));
    if (!movesNothing) this.note(what);
    return true;
  }

  private restore(words: readonly Word[], what: string): void {
    for (const word of words)
      if (looksLikeFile(plain(word.text))) this.change([word], 'update', what);
      else this.note(what);
  }

  /** The files that a patch names, in the form of `diff` or of `apply_patch`. */
  private patch(text: string, what: string): void {
    const without = (path = '') => path.trim().replace(/^[ab]\//, '');
    let old = '';
    let isRead = false;
    for (const [, how, file, moved, before, after] of text.matchAll(PATCHED)) {
      isRead = true;
      if (file) {
        old = file.trim();
        this.put(old, how === 'Add' ? 'add' : how === 'Delete' ? 'delete' : 'update', what);
      } else if (moved) this.put(moved.trim(), 'move', what, this.resolve(old));
      else if (before) old = before;
      else if (after === '/dev/null') this.put(without(old), 'delete', what);
      else this.put(without(after), old === '/dev/null' ? 'add' : 'update', what);
    }
    if (!isRead) this.note(what);
  }

  /** What an interpreter runs: a text in the command, or a script of the project. */
  private script(name: string, language: ScriptLanguage, args: readonly Word[], body: string) {
    const text = this.textRunBy(name, args, body, this.here);
    if (!text) {
      // `bun run build`: these have commands of their own.
      if (/^(?:bun|deno)$/.test(name)) return false;
      const names = args.filter((arg) => !isOption(arg));
      const own = scriptName(names.map((word) => plain(word.text)));
      if (own) this.note(own, true);
      return true;
    }
    const what = `a ${language === 'python' ? language : name} script`;
    const { paths, unknown } = scriptWrites(text, language);
    for (const path of paths) this.put(path, 'update', what);
    if (unknown) {
      this.note(what);
      this.forget(undefined);
    }
    const isTold = this.files.length + this.unread.length > 0;
    const isAll = scriptOnlyReads(`${name} - <<\n${text}`);
    if (!isTold && !isAll) this.note(name, true);
    // It may start another program, or give up before it writes.
    else if (!isAll || /\bexit\b|\bquit\b/.test(text)) this.touches.push({});
    return true;
  }
}

/** What the shell gives to a step as this document. Where it puts a value into it, some is not known. */
function textWritten({ text: given, isFilled }: Node['documents'][number]): string {
  // Behind `<<<` the shell adds the end of the line. One more says nothing in a script.
  const text = `${given}\n`;
  if (!isFilled) return text;
  const written = text.replace(/\\([$`\\\n])/g, (_, sign: string) => (sign === '\n' ? '' : sign));
  return /(?<!\\)(?:\\\\)*[$`]/.test(text) ? written + LOST : written;
}

const PATCHED =
  /^(?:\*\*\* (Update|Add|Delete) File: (.+)|\*\*\* Move to: (.+)|--- (\S+)[^\n]*|\+\+\+ (\S+)[^\n]*)$/gm;

/** Whether a script is one of the shell. Without a first line that says otherwise it is. */
export const isOfShell = (script: string): boolean => !/^#!(?!.*\b(?:ba|z|da|k)?sh\b)/.test(script);

/** `a.{js,ts}` is two words. */
function spelledOut(word: Word): Word[] {
  let texts = [word.text];
  if (word.text.length > MAX_NAME) return [word];
  while (texts.length < MAX_FILES && BRACES.test(texts[0] ?? ''))
    texts = texts.flatMap((text) => {
      const found = BRACES.exec(text);
      if (!found) return [text];
      const [before, behind] = [
        text.slice(0, found.index),
        text.slice(found.index + found[0].length),
      ];
      return (found[1] ?? '').split(COMMA).map((part) => before + part + behind);
    });
  return [...new Set(texts)].map((text) => ({ ...word, text }));
}

/** The program that `find -exec` or `xargs` starts. The files that it gets are in no word. */
export function givenFiles(name: string, args: readonly Word[]): Word[] {
  const file: Word = { text: LOST, raw: '', place: 0 };
  const filled = (words: readonly Word[]) =>
    words.map((word) => (plain(word.text).includes('{}') ? file : word));
  if (name === 'xargs') {
    let at = 0;
    while (args[at]?.raw.startsWith('-')) at += /^-[nPILsdE]$/.test(args[at]?.raw ?? '') ? 2 : 1;
    return at < args.length ? [...filled(args.slice(at)), file] : [];
  }
  const at = args.findIndex(({ raw }) => /^-(?:exec(?:dir)?|ok(?:dir)?|x|X)$/.test(raw));
  if (at < 0) return [];
  const given = args.slice(at + 1);
  const end = given.findIndex(({ text }) => text === ';' || text === '+');
  return filled(end < 0 ? given : given.slice(0, end));
}

/** `src/`, `.` and `..` */
const IS_FOLDER = /(?:^|\/)\.{0,2}$/;

/** Whether a file is copied into a folder of this name, and not to a file of this name. */
const goesInto = (target: string, source: string | undefined): boolean =>
  IS_FOLDER.test(target) ||
  ((source === undefined || looksLikeFile(source)) &&
    !looksLikeFile(target) &&
    // `pay.log` and `pay.ts.bak` are files, `conf.d` and `Shop.app` folders.
    !/[^/.]\.(?!(?:d|app|bundle|framework|xcodeproj)$)[a-z]\w{0,7}$/i.test(target));

/** The words that are neither options nor their values. */
export function withoutValues(args: readonly Word[], valued: string): Word[] {
  const options = valued.split(' ').filter(Boolean);
  const out: Word[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at] as Word;
    // The last letter of `-pie` takes a value like `-e`.
    const isJoined = /^-[a-zA-Z0-9]{2,}$/.test(word.raw) && options.includes(`-${word.raw.at(-1)}`);
    if (isJoined || options.includes(word.raw)) at += 1;
    else if (!isOption(word)) out.push(word);
  }
  return out;
}

/** What a program may change that its words do not name. Nothing for one that only looks or checks. */
function unreadBy(started: Started): UnreadWrite | undefined {
  const { program, args } = started;
  const name = nameIn(program);
  const words = args.map(({ text }) => plain(text));
  if (words.some((word) => ONLY_TELLS.test(word))) return undefined;
  const [, form] = REWRITES.find(([rewrites]) => rewrites.test(name)) ?? [];
  const word = form && words.find((one) => form.test(one));
  if (word) return { what: `${name} ${word}` };
  if (ALWAYS_REWRITES.test(name)) return { what: name };
  const isOwn = !isInstalled(program);
  const inProject = runsUnread(isOwn ? program : name, words);
  if (inProject) return { what: inProject, open: true };
  const text = textOf(started);
  // A build writes its own output, and any other check only what it was told to repair.
  const looks = ruleFor(text)
    ? !REPAIRS.test(text)
    : looksByName([program, ...words]) || (!isOwn && onlyLooks(`${name} ${blanked(args)}`, text));
  return looks ? undefined : { what: nameOf(started), open: true };
}

/** What a step runs, for a person: `jscodeshift`, `dart fix`, `bin/export`. */
function nameOf({ program, args }: Started): string {
  const path = program.replace(/^(["'])(.*)\1$/, '$2');
  const name = isInstalled(program) || path !== program ? nameIn(path) : path;
  if (!/^[\w@.~/][\w@.+/ -]{0,80}$/.test(name)) return 'a command';
  const word = args[0]?.raw ?? '';
  return HAS_COMMANDS.test(name) && /^[\w:.-]+$/.test(word) ? `${name} ${word}` : name;
}
