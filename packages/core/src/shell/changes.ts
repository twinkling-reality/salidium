import type { FileChangeKind } from '@salidium/protocol';
import { gitWords, ruleFor, type Started, startedBy, textOf } from '../verification/checkTable.ts';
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
  /** With `from`: nothing was written. The step prints whether the two hold another text. */
  compared?: true;
  /** Nothing stands there any more. */
  gone?: true;
  /** By the words it holds another text than before. */
  other?: true;
  /** With `other`: only if it found what it looks for, and it says nothing where it did not. */
  searched?: true;
  /** What arrives may be a folder, where no file stands in its way. */
  mayBeFolder?: true;
  /** All that lies below it as well. */
  below?: true;
  /** No run reads it: a temporary file, or a copy that its name calls one. */
  aside?: true;
  /** All that `sed -i` did to it: `s/a/b/`. */
  by?: string;
  /** Of a step of Git: what it does to the files as a whole. */
  move?: GitMove;
}

/**
 * What a step of Git does to the files of a working tree, so that they are not what they were, or are
 * again what they were. state/aside.ts follows it from step to step.
 */
export interface GitMove {
  /**
   * `puts`: aside with `git stash`. `brings`: back from there. `drops`: something of what lies there.
   * `goes`: to another branch or commit. `takes`: files as Git has them, or as it makes them.
   */
  does: 'puts' | 'brings' | 'drops' | 'goes' | 'takes';
  place: number;
  /** Where it ran. Null: nobody knows. Absent: where the command began, which is not known. */
  folder?: string | null;
  /** Of `puts`: not all that was changed, or nobody knows what. */
  part?: true;
  /** Of `brings` and `drops`: the number of the entry, 0 for the newest. Absent: nobody knows. */
  entry?: number;
  /** Of `brings`: the entry stays there as well. Of `drops`: all of them go. */
  keeps?: true;
  all?: true;
  /** Of `takes`: the files and folders that it names. Absent: it can be any. */
  files?: string[];
  /** Of `goes`: the name of the branch or commit, or `-`. Absent: nobody knows. */
  to?: string;
  /** Of `goes`: that branch begins here. */
  begins?: true;
  /** Of `goes`: HEAD is detached rather than on a branch. */
  detached?: true;
}

export interface CommandWrites {
  files: CommandWrite[];
  unread: UnreadWrite[];
  /** In the order in which they happen. */
  touches?: Touch[];
  /** One of these stands in the output where the step went wrong. Absent: nobody knows its words. */
  complains?: string[];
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

/** Folders for temporary files. */
/** Stands for `$$`, the number of the shell: nobody knows it, and it is the same in all steps. */
const OWN_NUMBER = '+its number+';
const TEMPORARY_FOLDER = /^\/(?:tmp|var\/folders|var\/tmp)(?:\/|$)/;
/** `a.js.bak`, `.env.off`, `a.js~`: whoever writes it keeps what stood there. */
const A_COPY = /(?:[._-](?:bak|backup|orig|original|old|off|disabled|hidden|saved?|te?mp)\d*|~)$/i;
/** What Git keeps of the files stands below this name, which no path has. */
export const KEPT_BY_GIT = 'git:';

/**
 * Programs that surely change no file, whatever stands in their words. `onlyLooks` is a good guess
 * about many more. Here it has to be certain, because a real failure would be put aside otherwise.
 */
const ONLY_LOOKS = new Set(
  `ls cat head tail grep egrep fgrep zgrep rg ag ack find fd stat file wc du df sort tree
  uniq cut tr diff cmp comm paste join column fold nl tac rev od hexdump strings jq yq awk gawk
  basename dirname realpath readlink md5 md5sum shasum sha1sum sha256sum cksum
  pwd which whereis type command echo printf print true false : test [ [[ date cal sleep seq expr bc let
  uname hostname whoami id ps pgrep lsof nproc sw_vers mkdir mktemp
  cd pushd popd set unset export local declare readonly typeset shift return break continue exit wait`
    .trim()
    .split(/\s+/),
);
const GIT_ONLY_LOOKS =
  /^(?:status|log|diff|show|blame|rev-parse|rev-list|ls-files|ls-tree|merge-base|describe|shortlog|reflog|cat-file|check-ignore|grep|clean)$/;

const SHELL = /^(?:ba|z|da|k)?sh$/;
const PYTHON = /^python[\d.]*$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=/;
const BRACES = new RegExp(`${OPEN}([^${OPEN}${CLOSE}]*${COMMA}[^${OPEN}${CLOSE}]*)${CLOSE}`);
/** `{1..9}`: how many there are is not worked out. */
const RANGE = new RegExp(`${OPEN}[^${CLOSE}]*\\.\\.`);
const A_VARIABLE = new RegExp(`(${VAR}[^${END}]*${END})`);

/** Behind them the files can be those of another commit. */
const TAKES_OTHERS =
  /^(?:pull|merge|rebase|cherry-pick|revert|am|bisect|read-tree|checkout-index|update-ref|filter-branch)$/;
/** Behind `git checkout`: a file or a folder, and no branch. */
const IS_FILE = (word: string) => looksLikeFile(word) || /^\.{1,2}(?:\/|$)|\/$/.test(word);

const isOption = ({ text }: Word) => /^-./.test(text);
const nameIn = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Goes through the steps of a command in the order in which they run. */
export class Changes {
  private files: CommandWrite[] = [];
  private unread: UnreadWrite[] = [];
  private touches: Touch[] = [];
  private complains: string[] | undefined;
  private here: string | null | undefined;
  /** Settings (such as `GIT_WORK_TREE=...` or `GIT_DIR=...`) for the current step. */
  private settings: readonly string[] = [];
  /** Repository folder override from `--work-tree`/`--git-dir`/`GIT_WORK_TREE`/`GIT_DIR`. */
  private gitFolder: string | null | undefined;
  /** Where the step stands in the command. */
  private place = 0;
  private readonly from: string | undefined;
  /** Folders that the command made. */
  private readonly folders = new Set<string>();
  /** What each variable can stand for. Undefined: the command does not say it. */
  private readonly variables = new Map<string, string[] | undefined>([
    ['TMPDIR', [TEMPORARY]],
    ['$', [OWN_NUMBER]],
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
    this.complains = undefined;
    this.here = here;
    this.settings = [];
    this.gitFolder = undefined;
    this.place = node.place;
    this.set(node.words);
    const body = node.documents.map(({ text }) => text).join('\n');
    const started = node.kind === 'step' ? startedBy(node.words) : undefined;
    const before = this.scripts;
    for (const output of node.outputs) {
      const isOther = !output.isForErrors && started !== undefined && this.prints(started, body);
      const isSearch = isOther && /^g?sed$/.test(nameIn(started.program));
      this.noting(isSearch ? SEARCHED : isOther ? { other: true } : {}, () =>
        this.change([output], 'update', 'a redirection'),
      );
    }
    if (started) this.run(started, body);
    if (started && body) this.keepText(node, started, before);
    const { files, unread, touches } = this;
    if (touches.length === 0) return { files, unread };
    return { files, unread, touches, ...(this.complains ? { complains: this.complains } : {}) };
  }

  /** Says the same of all files that are changed meanwhile. */
  private noting(more: Partial<Touch>, change: () => void): void {
    const { length } = this.touches;
    change();
    for (const touch of this.touches.slice(length)) Object.assign(touch, more);
  }

  /** Whether a step prints a text that stands in the command, or one that `sed` made another. */
  private prints({ program, args }: Started, body: string): boolean {
    const names = args.filter((arg) => !isOption(arg) && arg.text !== '-');
    switch (nameIn(program)) {
      case ':':
      case 'true':
        return true;
      case 'echo':
      case 'printf':
        return names.length > 0;
      case 'cat':
        return names.length === 0 && body !== '';
      case 'sed':
        return this.textsOfSed(args).some(changesText);
    }
    return false;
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
      const [sets, name, isMore] = ASSIGNMENT.exec(text) ?? [];
      if (sets === undefined || !name) continue;
      const value = { text: text.slice(sets.length), raw: '', place: 0 };
      const all = isMore ? undefined : this.valuesOf(value);
      // Whether that step ran is asked of its text, and of this one there is none to compare.
      const isKnown = !all?.some((one) => one.includes(OWN_NUMBER));
      this.variables.set(name, isKnown ? all : undefined);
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
    return another === undefined && !only?.includes(OWN_NUMBER) ? only : undefined;
  }

  /** The files that a word names, where all of them are known. */
  private pathsOf(word: Word): string[] {
    const paths = this.valuesOf(word)?.map((value) => this.resolve(plain(value))) ?? [];
    return paths.every((path) => path !== undefined) ? (paths as string[]) : [];
  }

  /** A path seen from where the step stands. Undefined for a pattern, or when that is not known. */
  private resolve(path: string): string | undefined {
    if (/[*?]/.test(path)) return undefined;
    // A file of the project would get a name on the page that it does not have.
    if (path.includes(OWN_NUMBER) && !TEMPORARY_FOLDER.test(path)) return undefined;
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

  private touch(path: string, how: Omit<Touch, 'path' | 'aside' | 'by'> = {}): void {
    const isOwn = this.from !== undefined && isWithinFolder(this.from, path);
    const isSpare = A_COPY.test(path) || (!isOwn && TEMPORARY_FOLDER.test(path));
    this.touches.push({ path, ...how, ...(isSpare ? { aside: true } : {}) });
  }

  /** `where`: what of the files it may have changed, where that is not all of them. */
  private note(what: string, isOpen = false, where: Touch = {}): void {
    this.touches.push(where);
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

  /** `-i.bak` keeps each file as it was beside it. `how`: what is known of the file itself. */
  private changeInPlace(
    args: readonly Word[],
    files: readonly Word[],
    what: string,
    how: Partial<Touch>,
  ): void {
    for (const { text } of args) {
      const [, ending] = /^(?:-[a-zA-Z0-9]{0,9}?i|--in-place=)([\w.-]+)$/.exec(text) ?? [];
      for (const path of ending ? files.flatMap((file) => this.pathsOf(file)) : [])
        this.touch(path + ending, { from: path });
    }
    this.noting(how, () => this.change(files, 'update', what));
  }

  /** The texts that say what `sed` does. None: an option gives them another sense, or one is not known. */
  private textsOfSed(args: readonly Word[]): string[] {
    if (args.some(({ raw }) => /^(?:-[a-zA-Z]*[nf]|--(?:quiet|silent|file).*)$/.test(raw)))
      return [];
    const given = args.flatMap(({ text }, at) =>
      /^(?:-[a-zA-Z]*e|--expression)$/.test(args[at - 1]?.raw ?? '') ? [text] : [],
    );
    const first = args.find((arg) => !isOption(arg) && arg.text !== '');
    const texts = given.length > 0 ? given : first ? [first.text] : [];
    return texts.flatMap((text) => this.textOf(text) ?? []).map(plain);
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
    const fixed = isName ? name.replace(/[^/]*[*?].*$/, '') : name;
    const path = isName ? this.resolve(fixed || '.') : undefined;
    this.forget(path?.replace(/\/$/, ''));
    const isGone = change === 'delete';
    if (path !== undefined)
      this.touch(path, fixed !== name ? { below: true } : isGone ? { gone: true } : {});
    if (path !== undefined && this.isAside(path)) return;
    if (path === undefined || fixed !== name || this.files.length >= MAX_FILES) this.note(what);
    else this.files.push({ path, change, ...(movedFrom ? { movedFrom } : {}) });
  }

  private run(started: Started, body: string): void {
    const { program, args, folders, settings } = started;
    this.settings = settings;
    this.gitFolder = undefined;
    for (const folder of folders) this.here = resolveFolder(this.here, folder);
    const isCheck = ruleFor(textOf(started)) !== undefined;
    // `\cp` is `cp`, whatever else that name stands for in this shell.
    const name = nameIn(program).replace(/^\\/, '');
    if (!isCheck && isInstalled(program)) {
      if (this.namesItsFiles(name, args, body)) return;
    } else {
      const own = this.scriptIn({ text: program, raw: program, place: 0 }, this.here);
      if (own !== undefined && isOfShell(own)) return;
    }
    const unread = unreadBy(started);
    // What works on a temporary folder is no change to the project, and can still reach any file.
    if (unread && !this.worksAside(args)) this.note(unread.what, unread.open);
    else if (unread || !(isCheck || ONLY_LOOKS.has(name))) this.touches.push({});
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
    if (/^(?:cp|mv|rm|g?sed|tee|cat)$/.test(name)) this.complains = [`${name}: `];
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
        this.noting(body ? { other: true } : {}, () => this.change(names, 'update', name));
        return true;
      case 'touch':
      case 'truncate':
        this.change(withoutValues(args, '-s -t -d -r'), 'update', name);
        return true;
      case 'rm':
      case 'unlink':
        this.remove(names, has(/^-[a-zA-Z]*[rR]|^--recursive$/), name);
        return true;
      case 'sed':
      case 'gsed': {
        // `w b.js` and `s/a/b/w b.js` write into a file.
        if (args.some(({ text }) => /(?:^|[^a-zA-Z])[gpI\d]{0,9}w\s/.test(text)))
          this.touches.push({});
        if (!has(/^-[a-zA-Z]*i|^--in-place/)) return true;
        const own = withEnding(args);
        const files = withoutValues(own, '-e -f -l --expression --file').filter(({ text }) => text);
        const isGiven = has(/^-[a-zA-Z]*[ef]$|^--(?:expression|file)/);
        const by = this.textOfSed(own);
        this.changeInPlace(own, isGiven ? files : files.slice(1), 'sed -i', {
          ...(this.textsOfSed(own).some(changesText) ? SEARCHED : {}),
          ...(by ? { by } : {}),
        });
        return true;
      }
      case 'perl':
      case 'ruby': {
        if (!has(/^-[a-zA-Z0-9]*i/)) return this.script(name, 'other', args, body);
        const isGiven = has(/^-[a-zA-Z0-9.]*e$/);
        const files = withoutValues(args, '-e');
        const text = this.textOf(isGiven ? (args[lastTold(args)]?.text ?? '') : LOST);
        // Such a text can end the program, or reach other files.
        if (/\b(?:die|exit|kill|open|system|exec|unlink|rename)\b|`/.test(text ?? '`'))
          this.touches.push({});
        const isOther = text !== undefined && changesText(text);
        if (name === 'perl') this.complains = saidBy(name, '-e');
        const how = isOther ? SEARCHED : {};
        this.changeInPlace(args, isGiven ? files : files.slice(1), `${name} -i`, how);
        return true;
      }
      case 'uniq':
        // The second name is that of the file into which it prints.
        if (withoutValues(args, '-f -s -w').length > 1) this.touches.push({});
        return true;
      case 'diff':
      case 'cmp': {
        const [path, from] = names.flatMap((word) => this.pathsOf(word));
        if (path && from) this.touches.push({ path, from, compared: true });
        return true;
      }
      case 'mkdir':
        for (const path of names.flatMap(spelledOut).flatMap((word) => this.pathsOf(word)))
          this.folders.add(path);
        return true;
      case 'awk':
      case 'gawk':
        if (args.some(({ text }) => /\bsystem\s*\(|\|\s*"/.test(text))) this.touches.push({});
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
          name !== 'install' && args.every((arg) => !isOption(arg) || /^-[pfv]+$/.test(arg.raw)),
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
      case 'git': {
        const { length } = this.touches;
        const isRead = this.git(args, body);
        const [sub = '', ...rest] = gitWords(args.map(({ raw }) => raw));
        const move = this.moveOf(sub, args.slice(args.length - rest.length));
        this.complains = ['fatal: ', 'error: pathspec ', 'error: unable to '];
        if (has(/^--output/)) this.touches.push({});
        // It may change what Git keeps, and with that what `git restore` brings back.
        else if (this.touches.length === length && !GIT_ONLY_LOOKS.test(sub))
          this.touches.push({ path: KEPT_BY_GIT, below: true });
        const last = this.touches.at(-1);
        if (move && last && this.touches.length > length) {
          last.move = move;
          if (sub === 'stash') {
            const branch = stashBranchOf(
              args.slice(args.length - rest.length).map(({ text }) => plain(text)),
            );
            if (branch)
              this.touches.push({
                path: KEPT_BY_GIT,
                below: true,
                move: {
                  does: 'goes',
                  place: this.place,
                  ...(move.folder !== undefined ? { folder: move.folder } : {}),
                  to: branch,
                },
              });
          }
        }
        return isRead;
      }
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
    if (body || !file || this.scriptIn(file, this.here)) return true;
    this.noteOwn(names);
    return true;
  }

  /** A script in a file of the project. That its name says that it only looks is no proof. */
  private noteOwn(names: readonly Word[]): void {
    const script = scriptName(names.map(({ text }) => plain(text)));
    if (script) this.note(script, true);
    else this.touches.push({});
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
      else for (const path of paths) this.touch(path, { below: true });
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
    const place = this.resolve(target);
    const isFolder = place !== undefined && this.folders.has(place);
    const isInto = isMany || isFolder || goesInto(target, source);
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
    if (to === undefined) this.touches.push({});
    // `mv /tmp/old a.js` also moves a folder. `cp` does not.
    const mayBeFolder =
      what === 'mv' && (!isNameOfFile(source ?? '') || this.folders.has(from ?? ''));
    const how: Partial<Touch> =
      isExact && from !== undefined ? { from, ...(mayBeFolder ? { mayBeFolder } : {}) } : {};
    // Whether `/tmp/old` is a folder is not in the words. The wrong one of the two is not there, so
    // a step that reads it fails.
    const other = isInto && !isMany && !isFolder && !IS_FOLDER.test(target) ? place : undefined;
    for (const path of [other, to]) if (path !== undefined) this.touch(path, how);
    if (old) this.touch(old, { gone: true });
  }

  /** Whether the command of Git is one of those that change files, or that surely change none. */
  private git(args: readonly Word[], body: string): boolean {
    let at = 0;
    let workTree: string | null | undefined;
    let gitDir: string | null | undefined;
    const resolveSetting = (value: string) =>
      this.resolve(plain(value.replace(/^(['"])(.*)\1$/, '$2'))) ?? null;
    for (const setting of this.settings) {
      if (setting.startsWith('GIT_WORK_TREE='))
        workTree = resolveSetting(setting.slice('GIT_WORK_TREE='.length));
      else if (setting.startsWith('GIT_DIR='))
        gitDir = resolveSetting(setting.slice('GIT_DIR='.length));
    }
    if (workTree === undefined && this.variables.has('GIT_WORK_TREE')) {
      const value = this.variables.get('GIT_WORK_TREE')?.[0];
      workTree = value ? (this.resolve(plain(value)) ?? null) : null;
    }
    if (gitDir === undefined && this.variables.has('GIT_DIR')) {
      const value = this.variables.get('GIT_DIR')?.[0];
      gitDir = value ? (this.resolve(plain(value)) ?? null) : null;
    }
    for (; args[at]?.raw.startsWith('-'); at += 1) {
      const option = args[at]?.raw ?? '';
      if (option.startsWith('--work-tree=')) {
        workTree =
          this.resolve(plain((args[at] as Word).text.slice('--work-tree='.length))) ?? null;
        continue;
      }
      if (option.startsWith('--git-dir=')) {
        gitDir = this.resolve(plain((args[at] as Word).text.slice('--git-dir='.length))) ?? null;
        continue;
      }
      if (!/^(?:-C|-c|--git-dir|--work-tree)$/.test(option)) continue;
      at += 1;
      const folder = args[at];
      if (option === '-C') this.here = (folder && this.pathsOf(folder)[0]) ?? null;
      else if (option === '--work-tree') workTree = (folder && this.pathsOf(folder)[0]) ?? null;
      else if (option === '--git-dir') gitDir = (folder && this.pathsOf(folder)[0]) ?? null;
    }
    if (workTree !== undefined || gitDir !== undefined) {
      if (workTree === null || gitDir === null) this.gitFolder = null;
      else if (gitDir !== undefined)
        this.gitFolder = workTree !== undefined && gitDir === `${workTree}/.git` ? workTree : null;
      else this.gitFolder = workTree;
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
          this.restore(withoutValues(rest, '-s --source'), what, rest);
        return true;
      case 'checkout': {
        const from = rest.findIndex(({ raw }) => raw === '--');
        const files = names.filter(({ text }) => looksLikeFile(plain(text)));
        if (from >= 0) this.restore(rest.slice(from + 1), what, rest);
        else if (files.length > 0) this.restore(files, what, rest);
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

  /** What a command of Git does to the files as a whole. `rest`: the words behind it. */
  private moveOf(sub: string, rest: readonly Word[]): GitMove | undefined {
    const { place } = this;
    const folder = this.gitFolder === undefined ? this.here : this.gitFolder;
    const words = rest.map(({ text }) => plain(text));
    const has = (form: RegExp) => words.some((word) => form.test(word));
    const at = { place, ...(folder === undefined ? {} : { folder }) };
    const takes = (named: readonly Word[]): GitMove => {
      const files = named.flatMap((word) => this.pathsOf(word));
      return { does: 'takes', ...at, ...(files.length === named.length ? { files } : {}) };
    };
    const names = rest.filter((word) => !isOption(word));
    const [first] = names.map(({ text }) => plain(text));
    switch (sub) {
      case 'stash': {
        const move = stashOf(words);
        return move && { ...at, ...move };
      }
      case 'restore':
        if (has(/^(?:--staged|-S)$/) && !has(/^(?:--worktree|-W)$/)) return undefined;
        return takes(withoutValues(rest, '-s --source'));
      case 'checkout': {
        const end = words.indexOf('--');
        if (end >= 0) return takes(rest.slice(end + 1));
        if (names.some(({ text }) => IS_FILE(plain(text))))
          return takes(names.filter(({ text }) => IS_FILE(plain(text))));
        if (has(/^-[bB]$|^--orphan$/)) return { does: 'goes', ...at, ...whereTo(names) };
        if (has(/^(?:-d|--detach)$/))
          return { does: 'goes', ...at, ...(first ? { to: first, detached: true } : {}) };
        if (names.length === 1) return { does: 'goes', ...at, ...(first ? { to: first } : {}) };
        return names.length > 0 || has(/^(?:-f|--force)$/) ? { does: 'takes', ...at } : undefined;
      }
      case 'switch':
        if (has(/^(?:-c|-C|--(?:force-)?create|--orphan)$/))
          return { does: 'goes', ...at, ...whereTo(names) };
        if (has(/^(?:-d|--detach)$/))
          return { does: 'goes', ...at, ...(first ? { to: first, detached: true } : {}) };
        return { does: 'goes', ...at, ...(first ? { to: first } : {}) };
      case 'reset':
        return has(/^--(?:hard|merge|keep)$/) ? { does: 'takes', ...at } : undefined;
      case 'apply':
        return has(/^(?:-R|--reverse)$/) ? { does: 'takes', ...at } : undefined;
      case 'clean':
        return has(/^-[a-zA-Z]*f/) && !has(/^-[a-zA-Z]*n/) ? { does: 'takes', ...at } : undefined;
    }
    return TAKES_OTHERS.test(sub) ? { does: 'takes', ...at } : undefined;
  }

  /** `args`: all words behind `restore`. Those that name no file say from where Git takes it. */
  private restore(words: readonly Word[], what: string, args: readonly Word[]): void {
    const isPlain = (arg: Word) => /^(?:--|-q|--quiet|-W|--worktree)$/.test(arg.raw);
    const said = args.filter((arg) => !words.includes(arg) && !isPlain(arg));
    const source = said.map(({ raw }) => raw).join(' ');
    const keptOf = (path: string) => `${KEPT_BY_GIT}/${source}${path}`;
    for (const word of words) {
      if (looksLikeFile(plain(word.text))) {
        const { length } = this.touches;
        this.change([word], 'update', what);
        for (const touch of this.touches.slice(length))
          if (touch.path !== undefined && !touch.below) touch.from = keptOf(touch.path);
        continue;
      }
      const [path] = this.pathsOf(word);
      this.note(what, false, path === undefined ? {} : { path, below: true, from: keptOf('') });
    }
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
    const names = args.filter((arg) => !isOption(arg));
    if (!text) {
      // `bun run build`: these have commands of their own.
      if (/^(?:bun|deno)$/.test(name)) return false;
      if (names.length > 0) this.noteOwn(names);
      return true;
    }
    const what = `a ${language === 'python' ? language : name} script`;
    const { paths, unknown } = scriptWrites(text, language);
    const [file] = lastTold(args) < 0 ? names : [];
    this.complains = saidBy(name, file ? plain(file.text) : lastTold(args) < 0 ? '-' : '-e');
    const code = codeOf(text, language);
    const how =
      SEARCHES.test(code) && !/\bassert\b/.test(code) ? SEARCHED : { other: true as const };
    this.noting(CHANGES_TEXT.test(code) ? how : {}, () => {
      for (const path of paths) this.put(path, 'update', what);
    });
    if (unknown) {
      this.note(what);
      this.forget(undefined);
    }
    const isTold = this.files.length + this.unread.length > 0;
    const isAll = scriptOnlyReads(`${name} - <<\n${text}`);
    if (!isTold && !isAll) this.note(name, true);
    // It may start another program, or give up before it writes.
    else if (!isAll || (paths.length > 0 && MAY_NOT_WRITE.test(code))) this.touches.push({});
    return true;
  }
}

/**
 * The words of a script without its texts and remarks: `s.replace('if (a)', 'if (b)')` asks nothing.
 * Of a very long one nothing is said.
 */
function codeOf(script: string, language: ScriptLanguage): string {
  if (script.length > MAX_CODE) return 'if';
  return script
    .replace(/'''[\s\S]*?'''|"""[\s\S]*?"""|(["'`])(?:\\[\s\S]|(?!\1)[^\\\n])*\1/g, "''")
    .replace(language === 'javascript' ? /\/\/.*/g : /(?<=^|\s)#.*/gm, '');
}
const MAX_CODE = 20_000;
/**
 * Ways past a statement of a script without a complaint of its interpreter. `assert` is none, and
 * neither is an error that nobody catches.
 */
const MAY_NOT_WRITE =
  /\b(?:if|elif|else|for|while|until|unless|do|try|except|catch|finally|rescue|switch|case|match|def|function|lambda|class|sub|and|or|raise|throw|return|yield|then|await|async|_?exit|quit|die|abort|kill|process|chdir|exec|eval)\b|=>|\?|&&|\|\|/;
/** It makes another text of what it read, or writes one that stands in it. What it only copies does not. */
const CHANGES_TEXT =
  /\breplace\w*\(|\bsubn?\(|\+|\]\s*=(?!=)|\bwrite(?:_text|_bytes|lines)?\(\s*''|\bwriteFile\w*\([^,()]*,\s*''/;

const SEARCHES = /\breplace\w*\(|\bsubn?\(/;
const SEARCHED = { other: true, searched: true } as const;

/**
 * What stands in the output where an interpreter complains of a text that it was given. `from`: `-e`
 * where that stands in its words, `-` where it reads it, or the name of the file that holds it.
 * Undefined: nobody knows.
 */
function saidBy(program: string, from: string): string[] | undefined {
  const own = `${program}: `;
  if (!from.startsWith('-')) return [own, nameIn(from)];
  if (PYTHON.test(program)) return [own, from === '-' ? '<stdin' : '<string'];
  if (program === 'node') return [own, from === '-' ? '[stdin' : '[eval'];
  if (program === 'perl')
    return [own, ` at ${from} line `, "Can't open ", "Can't do inplace ", "Can't rename "];
  return undefined;
}

/** Where the text stands that an interpreter is told to run. -1: not in its words. */
const lastTold = (args: readonly Word[]): number =>
  args.findIndex((_, at) =>
    /^(?:-[a-zA-Z0-9.]*[ce]|-p|--eval|--print|eval)$/.test(args[at - 1]?.raw ?? ''),
  );

const A_SUBSTITUTION =
  /^(?:[\d$,]+|\/[^/]*\/)?\s*s([^\w\s\\])((?:\\.|(?!\1)[^\\])*)\1((?:\\.|(?!\1)[^\\])*)\1\w*;?\s*$/;
/** Whether a text of `sed` puts something else into the place of what it finds. */
function changesText(text: string): boolean {
  const [all, , of = '', to = ''] = A_SUBSTITUTION.exec(text) ?? [];
  const said = (part: string) => part.replace(/\\(.)/g, '$1');
  return all === undefined || (to !== '&' && said(of) !== said(to));
}

/** On a Mac the ending of the copy stands behind `-i` as a word of its own, and `''` is none. */
function withEnding(args: readonly Word[]): Word[] {
  const at = args.findIndex(
    ({ raw }, i) => /^-[a-zA-Z]*i$/.test(raw) && /^(?:|\.[\w.-]+)$/.test(args[i + 1]?.text ?? '-'),
  );
  const [option, ending] = at < 0 ? [] : args.slice(at, at + 2);
  if (!option || !ending) return [...args];
  const joined = { ...option, text: option.text + ending.text, raw: option.raw + ending.text };
  return [...args.slice(0, at), joined, ...args.slice(at + 2)];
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
  const words = filled(end < 0 ? given : given.slice(0, end));
  // `fd` puts the file behind the words where none of them has a place for it.
  return name === 'fd' && !words.includes(file) ? [...words, file] : words;
}

/** `src/`, `.` and `..` */
const IS_FOLDER = /(?:^|\/)\.{0,2}$/;

/** A new branch begins here, or at the commit that is named behind it. */
function whereTo(names: readonly Word[]): Pick<GitMove, 'to' | 'begins'> {
  const [to, from] = names.map(({ text }) => plain(text));
  return { ...(to ? { to } : {}), ...(from === undefined ? { begins: true as const } : {}) };
}

/** What the words behind `git stash` do. Undefined: they only look. */
function stashOf(words: readonly string[]): Omit<GitMove, 'place'> | undefined {
  const [first = '-'] = words;
  const verb = first.startsWith('-') ? 'push' : first;
  const rest = verb === first ? words.slice(1) : words;
  // `-m` and the message behind it, also in `-um`.
  const own = rest.filter(
    (word, n) =>
      !/^(?:-[a-z]*m|--message)$/.test(rest[n - 1] ?? '') && !/^(?:-m|--message)./.test(word),
  );
  const names = own.filter((word) => !word.startsWith('-'));
  /** The number of an entry: `stash@{1}`, or `1` alone. */
  const entryOf = (name?: string): Pick<GitMove, 'entry'> => {
    const number = name === undefined ? '0' : /^(?:stash@\{)?(\d+)\}?$/.exec(name)?.[1];
    return number === undefined ? {} : { entry: Number(number) };
  };
  switch (verb) {
    case 'push':
    case 'save': {
      const isPart = own.some((word) =>
        /^(?:-[a-z]*[kpS][a-z]*|--(?:keep-index|patch|staged|pathspec-from-file.*))$/.test(word),
      );
      // The words behind `save` are its message.
      return { does: 'puts', ...(isPart || (verb === 'push' && names.length > 0) ? PART : {}) };
    }
    case 'store':
      return { does: 'puts', ...PART };
    case 'pop':
      return { does: 'brings', ...entryOf(names[0]) };
    case 'apply':
      return { does: 'brings', keeps: true, ...entryOf(names[0]) };
    case 'branch':
      return { does: 'brings', ...entryOf(names[1]) };
    case 'drop':
      return { does: 'drops', ...entryOf(names[0]) };
    case 'clear':
      return { does: 'drops', all: true };
  }
  return undefined;
}
const PART = { part: true } as const;

/** The branch name created by `git stash branch <name>`, if present. */
function stashBranchOf(words: readonly string[]): string | undefined {
  if (words[0] !== 'branch') return undefined;
  return words.slice(1).find((word) => !word.startsWith('-'));
}

/** `pay.log` and `pay.ts.bak` are files, `conf.d` and `Shop.app` folders. */
const HAS_ENDING = /[^/.]\.(?!(?:d|app|bundle|framework|xcodeproj)$)[a-z]\w{0,7}$/i;
const isNameOfFile = (name: string): boolean =>
  looksLikeFile(name) || HAS_ENDING.test(name) || /(?:^|\/)\.env(?:\.[\w-]+)*$/.test(name);

/** Whether a file is copied into a folder of this name, and not to a file of this name. */
const goesInto = (target: string, source: string | undefined): boolean =>
  IS_FOLDER.test(target) ||
  ((source === undefined || looksLikeFile(source)) &&
    !looksLikeFile(target) &&
    !HAS_ENDING.test(target));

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
