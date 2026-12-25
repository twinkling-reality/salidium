import { spend } from './readingSteps.ts';
import type { ScriptLanguage, Token } from './scriptWrites.ts';

/**
 * Follows a value of a script through its variables, lists, loops and own functions to what is done
 * with it. Nothing is run. What cannot be followed counts as written to a sensitive file.
 */

/** Calls that only look at a file, or at a text. */
const LOOKS =
  /(?:^|\.)(?:exists(?:Sync)?|is_?(?:file|dir)|l?stat(?:Sync)?|access(?:Sync)?|getsize|getmtime|readFile(?:Sync)?|createReadStream|file_get_contents|load_dotenv|dotenv_values|loadEnvFile|read_env|starts_?with|ends_?with|includes|has|index_?of|index|count|fnmatch|ignore_patterns|match|fullmatch|search|findall|test)$|^(?:len|any|all|isinstance)$/i;
/** Calls that give the text of a file. */
const READS = /^read(?:_text|_bytes|lines|File(?:Sync)?|TextFile(?:Sync)?)?$/;
/** Calls that take a file away, or change nothing in it. */
const TOUCHES =
  /(?:^|\.)(?:unlink|remove|rm|rmtree|rmdir|chmod|chown|mkdir|makedirs|touch|utimes)(?:Sync)?$/;
const PRINTS = /^(?:print|puts)$|(?:^|\.)(?:log|info|debug|stdout\.write)$/;
const COMPLAINS =
  /(?:^|\.)(?:warn(?:ing)?|error|exit|fail|abort|assert\w*|ok|equal|stderr\.write|[A-Z]?\w*(?:Error|Exception|Warning|Exit))$/;
const OPENS = /^(?:open|openSync|createWriteStream|fopen)$/;
/** A file and its text, one behind the other. */
const WRITES_SECOND =
  /(?:^|\.)(?:(?:write|append|output)(?:Text)?(?:File|Json)(?:Sync)?|file_put_contents)$|^(?:Bun|File)\.write$/;
/** A text for the file before the point. */
const WRITES_ALL = /\.(?:write|writelines|writerows?|write_text|write_bytes)$/;
/** A value and the file that is open. */
const DUMPS = /(?:^|\.)(?:safe_)?dump$/;
const COPIES =
  /(?:^|\.)(?:copy(?:2|file|tree|File)?|cp|move|rename|link|symlink)(?:Sync)?$|^os\.replace$/;
const ADDS = /^(?:append|push|add|extend|insert|unshift|update|set|setdefault)$/;
/** Calls that hand each value, or the only one, to a function. */
const HANDS_OVER = /^(?:forEach|map|flatMap|filter|some|every|find|then)$/;
/** Calls whose name says that they write, so what they are given can be in a file. */
const MAY_WRITE =
  /writ|save|dump|put|set|append|add|store|update|export|patch|create|edit|replace/i;
/** Calls that give a text to a shell, or start a program. */
export const RUNS_A_COMMAND =
  /(?:^|\.)(?:run|call|check_call|check_output|getoutput|getstatusoutput|[Pp]open|system|exec(?:File)?(?:Sync)?|spawn(?:Sync)?|execa(?:Command)?(?:Sync)?|sh|shell)$/;
/** Programs that set no text in a file they are given. */
const ONLY_USES =
  /^(?:git|gh|docker|podman|kubectl|[efz]?grep|rg|cat|ls|rm|chmod|chown|touch|diff|stat|wc|head|tail|npm|npx|pnpm|yarn|node|make|python3?)$/;
/** Calls whose value is made of what they are given, or holds it. */
const KEEPS =
  /^set$|(?:^|\.)(?:(?:Pure|Posix)?Path|URL|fileURLToPath|join|joinpath|resolve|normalize|relative|abspath|expanduser|realpath|dirname|with_\w+|str|String|Set|Map|frozenset|dict|list|tuple|sorted|reversed|enumerate|entries|fromEntries|assign|keys|values|items|from|split|splitlines|r?strip|lstrip|trim(?:End|Start)?|lower|upper|toLowerCase|toUpperCase|filter|map|flatMap|flat|concat|slice|replace(?:All)?|g?subn?|format|encode|decode|dedent|indent|stringify|dumps|parse|loads|safe_load|compile|zip|chain|next|pop|get|at|int|choice|zfill|[lr]just|center|pad(?:Start|End)|title|capitalize|remove(?:prefix|suffix)|r?partition|substr(?:ing)?|repeat|copy|deepcopy|r?glob|iglob|globSync|cwd|getcwd)$/;
/** Puts the values behind the first one into it. */
const ASSIGNS = /(?:^|\.)(?:assign|merge|defaultsDeep|update)$/;
/** Calls whose value holds nothing of the lists and objects that they are given. */
const MAKES_NEW =
  /^(?:open|loads?|safe_load|parse|read\w*|splitlines|split|r?strip|replace|join|Path|str|String|dumps|stringify|len|sub|format)$/i;
/** Python that reaches a variable by its name in a text. */
const BY_NAME = /^(?:globals|locals|vars|getattr|eval|exec)$/;
/** The name of a setting with a value behind it. */
const SAYS_A_VALUE = /\w["']?\s*[=:]\s*["']?[^\s"'=:]{3}/;
/** What a script is given, in the text of one of its strings. */
const INPUT_IN_TEXT =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: it stands for a backslash of the shell.
  /\b(?:argv|(?:environ|getenv|env|server)(?:\.(?:get|fetch))?(?:[[({][\\'"\u0001]*(\w+)|\.(\w+)))/gi;
/** Makes a list or an object that is nothing but that. */
const CONTAINERS =
  /^(?:Array|Object|create|defaultdict|OrderedDict|Counter|deque|Headers|FormData|URLSearchParams|SimpleNamespace)$/;
/** Before the bracket of a condition or a loop, and not of a function. */
const CONTROLS = /^(?:if|for|while|switch|catch|with|function|return|await|of|in)$/;
/** Asked of a value, what has nothing more of it. */
const ASKED =
  /^(?:exists|is_file|is_dir|stat|has|includes|indexOf|index|count|startswith|endswith|startsWith|endsWith|length|size|some|every|test)$/;
/** Asked of the name of a file, what is no name of it any more. */
const ASKED_OF_A_FILE =
  /^(?:read_text|read_bytes|text|json|name|stem|suffix|parent|touch|unlink|chmod|mkdir|close|read|readlines)$/;
const WORDS_BEFORE = /^(?:if|elif|while|assert|not|typeof|case|del|raise|throw|delete|is)$/;
const CONSTANT =
  /^(?:True|False|None|null|undefined|true|false|if|else|or|and|not|new|await|for|in|of|lambda|async)$/;
/** Words with a value behind them, which is not asked of them, as in `const [a, b] = c`. */
const BEGINS = /^(?:const|let|var|return|yield|throw|raise|case|typeof|delete|assert|elif|while)$/;

/** Between the words of a command that stands in a text. */
export const BETWEEN_WORDS = /[\s"'`=><|;&()]+/;

/** Leaves out what the condition holds for, as in `if name == ".env": continue`. */
const SKIPS = /^(?:continue|return|break|raise|throw|next|sys|process)$/;
/** Does nothing to a file. */
const IS_IDLE = /^(?:pass|print|console)$/;
const COMPARES = /(?:^|\.)(?:starts_?with|ends_?with|includes|has|fnmatch|match|fullmatch)$/i;
/** Stands among the files of a name that others are compared with. */
const COMPARED = '=';

const MAX_DEPTH = 200;
const MAX_WORK = 400_000;
/** So that the values which names are given take no more than a few megabytes. */
const WORK_OF_A_VALUE = 4;

/** A name that is given a value: the place of the name, and from where to where the value stands. */
interface Def {
  name: string;
  at: number;
  from: number;
  to: number;
  /** After it the name has no other value any more. */
  sets: boolean;
  /** The end of the loop that sets it, in which it has no other value. */
  until?: number;
  /** The bracket of the call that gives it to a function of the script. */
  call?: number;
  /** Only a part of it is set, as in `name["a"] = value`. */
  part?: true;
  /** The end of the value behind which the name has another one for sure, once it was asked for. */
  over?: number;
}

/** A line of Python, or the code between two curly brackets. */
interface Block {
  /** Where the outermost loop around it begins, or -1. */
  loop: number;
  /** The function it stands in, by the place of its name, or -1. */
  inside: number;
}

/** `handle`: what a call that is not known made of the name of a file, and that may write into it. */
type Aim = 'name' | 'handle' | 'text';
interface Ends {
  /** It ends in no sensitive file. */
  ok: boolean;
  /** The files that it is written into. */
  files: Set<string>;
  /** It is still looked for, so who meets it again has come round in a circle. */
  isOpen?: boolean;
}

/**
 * What a script does to a file that it names. `compared`: it looks for that name among others, as in
 * `if name == ".env"`, so a file that is not known can be this one.
 */
export type FileUse = 'named' | 'compared' | 'written' | 'unknown';

export interface FlowOptions {
  isSensitive: (name: string) => boolean;
  /** All that the script prints goes into a sensitive file. */
  prints: boolean;
}

/** The three points of `[...values]` stand for one part of a value, as `*` does in Python. */
function withSpreads(tokens: readonly Token[]): Token[] {
  const isPoint = (i: number) => {
    const token = tokens[i];
    return token?.kind === 'mark' && token.text === '.';
  };
  const out = [...tokens];
  for (let i = 0; i < tokens.length; i += 1)
    if (isPoint(i) && isPoint(i + 1) && isPoint(i + 2)) {
      for (const k of [i, i + 1, i + 2]) out[k] = { ...(tokens[k] as Token), text: '*' } as Token;
      i += 2;
    }
  return out;
}

export class ScriptFlow {
  readonly #tokens: readonly Token[];
  readonly #js: boolean;
  /** Ruby, Perl and PHP, of which only the call around a name is read, and no text is followed. */
  readonly #isOther: boolean;
  readonly #options: FlowOptions;
  /** The bracket around each place, and the one that belongs to each bracket. */
  readonly #around: number[] = [];
  readonly #other = new Map<number, number>();
  /** Where each name stands, and `.name` for one behind a point. */
  readonly #places = new Map<string, number[]>();
  /** The line of each place, by its first place, and how far a line of Python is set in. */
  readonly #first: number[] = [];
  readonly #column: number[] = [];
  readonly #blocks: Block[] = [];
  readonly #defs = new Map<string, Def[]>();
  /** Those of them that a loop sets. */
  readonly #loops = new Map<string, Def[]>();
  readonly #given = new Map<number, Def[]>();
  /** Places where a name is only set, or is the name of a value that a call is given. */
  readonly #setting = new Set<number>();
  /** Values that are set on something which the script never uses again. */
  readonly #unused = new Set<number>();
  readonly #functions = new Map<string, number>();
  /** The brackets in which functions of the script name their values. */
  readonly #heads = new Set<number>();
  /** Methods and classes of the script, and functions with one name: what they do is not known. */
  readonly #unclear = new Set<string>();
  readonly #isByName: boolean;
  /** Where a name means one variable of its own: a function, a block or a loop. */
  readonly #scopes = new Map<string, Array<[from: number, to: number]>>();
  /** The last place of what a line of Python is the head of. */
  readonly #last = new Map<number, number>();
  readonly #known = new Map<string, Ends>();
  /** A name was met again on the way back to it, so what is known of it is not yet all. */
  #isCycle = false;
  /** A sensitive file is written by a call that is known to do so, with a text that can be seen. */
  #isWritten = false;
  #asked: string[] = [];
  /** The call of a function of the script that is looked into, so two calls are not mixed up. */
  #call: number | undefined;
  #done = 0;
  #keys: Set<string> | undefined;
  #drafts: Set<string> | undefined;
  readonly #shared = new Map<string, boolean>();

  constructor(
    source: string,
    tokens: readonly Token[],
    language: ScriptLanguage,
    options: FlowOptions,
  ) {
    this.#js = language === 'javascript';
    this.#tokens = this.#js ? withSpreads(tokens) : tokens;
    this.#isOther = language === 'other';
    this.#options = options;
    this.#readBrackets();
    this.#isByName = !this.#js && [...this.#places.keys()].some((name) => BY_NAME.test(name));
    // No name is followed in the other languages.
    if (this.#isOther) return;
    this.#readLines(source);
    this.#readBlocks();
    this.#readFunctions();
    this.#readDefs();
    this.#readScopes();
  }

  get #work(): number {
    return this.#done;
  }

  set #work(work: number) {
    spend(work - this.#done);
    this.#done = work;
  }

  /** The script is too long to be followed, so nothing of it is known. */
  get #isTooLong(): boolean {
    return this.#work > MAX_WORK;
  }

  /** What a script does to the file that is named at a place: not known counts as a move to it. */
  useOf(at: number): FileUse {
    if (this.#isOther) return this.#useInCall(at);
    this.#isWritten = false;
    const { ok, files } = this.#ask(at, 'name');
    if (ok) return files.has(COMPARED) ? 'compared' : 'named';
    return this.#isWritten ? 'written' : 'unknown';
  }

  /** The variables that a script is given and that can go into a sensitive file, `@` for arguments. */
  inputs(): string[] {
    const out = new Set<string>();
    for (const i of this.#tokens.keys()) {
      const word = this.#name(i)?.replace(/^\$_?/, '') ?? '';
      if (!/^(?:environ|getenv|env|server|argv)$/i.test(word)) continue;
      const isGet = this.#mark(i + 1) === '.' && /^(?:get|fetch)$/.test(this.#name(i + 2) ?? '');
      const bracket = isGet ? i + 3 : i + 1;
      const isAsked = /^[[({]$/.test(this.#mark(bracket) ?? '');
      let name = isAsked ? (this.#text(bracket + 1) ?? this.#name(bracket + 1)) : undefined;
      let to = isAsked ? this.#closes(bracket) : i;
      if (/^argv$/i.test(word)) [name, to] = ['@', i];
      else if (!isAsked && this.#mark(i + 1) === '.') [name, to] = [this.#name(i + 2), i + 2];
      if (!name || out.has(name)) continue;
      if (this.#isOther || !this.#ask(this.#valueFrom(i), 'text', to).ok) out.add(name);
    }
    // As in `${process.env.NAME}` and `{os.environ["NAME"]}` inside a text.
    for (const [i, token] of this.#tokens.entries()) {
      if (token.kind !== 'string') continue;
      const holes = token.parts.map((part) => ('hole' in part ? part.hole : '')).join(' ');
      const names = [...holes.matchAll(INPUT_IN_TEXT)].map(([said, a, b]) =>
        /^argv/i.test(said) ? '@' : (a ?? b),
      );
      if (names.length > 0 && (this.#isOther || !this.#ask(i, 'text').ok))
        for (const name of names) if (name) out.add(name);
    }
    return [...out];
  }

  /** The files that a text is written into, or nothing when it can be in a sensitive one. */
  filesOf(at: number): string[] | undefined {
    if (this.#isOther) return undefined;
    const { ok, files } = this.#ask(at, 'text');
    if (!ok || files.size === 0) return ok ? [] : undefined;
    this.#drafts ??= this.#readBack();
    return [...files].some((file) => this.#drafts?.has(file)) ? undefined : [...files];
  }

  /** The files that the script reads and whose text can go into a sensitive one. */
  #readBack(): Set<string> {
    const out = new Set<string>();
    for (const i of this.#tokens.keys()) {
      if (!READS.test(this.#name(i) ?? '') || this.#mark(i + 1) !== '(') continue;
      const from = this.#valueFrom(i);
      const files = new Set<string>();
      const isOfPath = this.#mark(i + 2) === ')';
      const [start, stop] = isOfPath ? [from, i - 2] : this.#firstOf(i + 1);
      // `function edit(file) { write(file, read(file)...) }` reads another one with each call.
      const isGiven = (k: number) =>
        (this.#defs.get(this.#name(k) ?? '') ?? []).some(({ call }) => call !== undefined);
      if (Array.from({ length: stop - start + 1 }, (_, k) => start + k).some(isGiven)) continue;
      this.#fileOf(start, stop, 0, files);
      if (files.size === 0 || [...files].every((file) => out.has(file))) continue;
      if (!this.#ask(from, 'text', this.#closes(i + 1)).ok) for (const file of files) out.add(file);
    }
    return out;
  }

  /** The same as far as the call around the name tells it, as `File.exist?(name)` or `-e name`. */
  #useInCall(at: number): FileUse {
    const bracket = this.#around[at] ?? -1;
    if (this.#mark(at - 2) === '-' && /^[efrsdwxz]$/.test(this.#name(at - 1) ?? '')) return 'named';
    if (this.#mark(bracket) !== '(') return 'unknown';
    const callee = this.#calleeOf(bracket);
    if (this.#mark(bracket - 1) === '?' || LOOKS.test(callee) || TOUCHES.test(callee))
      return 'named';
    if (!OPENS.test(callee.slice(callee.lastIndexOf('.') + 1))) return 'unknown';
    const said = this.#values(bracket).map(([from]) => this.#text(from) ?? '');
    return said.some((text) => /^\+?[>wax]|^r\+/.test(text)) ? 'written' : 'named';
  }

  #ask(at: number, aim: Aim, to = at): Ends {
    this.#asked = [];
    this.#call = undefined;
    this.#isCycle = false;
    const files = new Set<string>();
    const ok = this.#ends(at, to, aim, 0, files);
    // What was taken for harmless on the way back to a name that turned out not to be.
    if (!ok || this.#isCycle)
      for (const key of this.#asked) if (this.#known.get(key)?.ok) this.#known.delete(key);
    return { ok, files };
  }

  #mark(i: number): string | undefined {
    spend(1);
    const token = this.#tokens[i];
    return token?.kind === 'mark' ? token.text : undefined;
  }

  #name(i: number): string | undefined {
    spend(1);
    const token = this.#tokens[i];
    return token?.kind === 'name' ? token.text : undefined;
  }

  /** A text without gaps, or with a sign for each. */
  #text(i: number): string | undefined {
    const token = this.#tokens[i];
    spend(1);
    if (token?.kind !== 'string') return undefined;
    const text = token.parts.map((part) => ('text' in part ? part.text : 'x')).join('');
    spend(token.parts.length + text.length);
    return text;
  }

  #readBrackets(): void {
    const open: number[] = [];
    const stands = (name: string, i: number) => {
      const list = this.#places.get(name);
      if (list) list.push(i);
      else this.#places.set(name, [i]);
    };
    for (const [i, token] of this.#tokens.entries()) {
      if (token.kind === 'mark' && /^[)\]}]$/.test(token.text)) {
        const from = open.pop();
        if (from !== undefined) {
          this.#other.set(from, i);
          this.#other.set(i, from);
        }
      }
      this.#around[i] = open.at(-1) ?? -1;
      if (token.kind === 'mark' && /^[([{]$/.test(token.text)) open.push(i);
      if (token.kind === 'name')
        stands(this.#mark(i - 1) === '.' ? `.${token.text}` : token.text, i);
      if (token.kind === 'string')
        for (const part of token.parts)
          if ('hole' in part)
            for (const [name] of part.hole.matchAll(/\.?[A-Za-z_$][\w$]*/g)) stands(name, i);
    }
  }

  /** In which line each place stands. A line of Python goes on in brackets. */
  #readLines(source: string): void {
    let first = 0;
    let line = 0;
    let end = source.indexOf('\n');
    for (const [i, token] of this.#tokens.entries()) {
      let isNew = i === 0;
      while (end >= 0 && end < token.from) {
        line = end + 1;
        end = source.indexOf('\n', line);
        isNew = true;
      }
      const goesOn = /^[.,)\]}+=/*%?:&|]$/.test(this.#mark(i) ?? '');
      const isOpen = /^[=+(,.[/*%?:&|]$/.test(this.#mark(i - 1) ?? '');
      if (isNew && !goesOn && (this.#js ? !isOpen : this.#around[i] === -1)) {
        first = i;
        this.#column[i] = token.from - line;
      }
      this.#first[i] = first;
    }
  }

  #readBlocks(): void {
    if (this.#js) return;
    const open: Array<Block & { column: number; at: number }> = [];
    const close = (to: number) => this.#last.set(open.pop()?.at ?? 0, to);
    for (const i of this.#tokens.keys()) {
      if (this.#first[i] !== i) continue;
      const column = this.#column[i] ?? 0;
      while ((open.at(-1)?.column ?? -1) >= column) close(i - 1);
      const around = open.at(-1) ?? { loop: -1, inside: -1 };
      const word = this.#name(i) === 'async' ? this.#name(i + 1) : this.#name(i);
      const loops = around.loop < 0 && (word === 'for' || word === 'while');
      const block = { loop: loops ? i : around.loop, inside: around.inside };
      this.#blocks[i] = block;
      open.push({ ...block, column, at: i, inside: word === 'def' ? i : around.inside });
    }
    while (open.length > 0) close(this.#tokens.length - 1);
  }

  #blockOf(i: number): Block {
    if (!this.#js) return this.#blocks[this.#first[i] ?? 0] ?? { loop: -1, inside: -1 };
    const block: Block = { loop: -1, inside: -1 };
    for (let at = this.#around[i] ?? -1; at >= 0; at = this.#around[at] ?? -1) {
      this.#work += 1;
      if (this.#mark(at) !== '{') continue;
      const before = this.#mark(at - 1);
      if (before === '>') {
        const bracket = this.#around[at] ?? -1;
        const callee = bracket < 0 ? '' : this.#calleeOf(bracket);
        // `(async () => { ... })()` runs once.
        if (bracket >= 0 && callee === '') continue;
        if (callee) block.loop = at;
        else if (block.inside < 0) block.inside = at;
      } else if (before === ')') {
        const word = this.#name((this.#other.get(at - 1) ?? 0) - 1) ?? '';
        if (/^(?:for|while)$/.test(word)) block.loop = this.#other.get(at - 1) ?? at;
        else if (!/^(?:if|switch|catch|with)$/.test(word) && block.inside < 0) block.inside = at;
      }
    }
    return block;
  }

  /** Every function of the script by its name, with the place where its values are named. */
  #readFunctions(): void {
    const learn = (name: string, at: number) => {
      const isMethod = !this.#js && /^(?:self|cls)$/.test(this.#name(at + 1) ?? '');
      if (isMethod || this.#functions.has(name)) this.#unclear.add(name);
      if (isMethod) return;
      this.#functions.set(name, at);
      this.#heads.add(at);
    };
    for (const [i, token] of this.#tokens.entries()) {
      if (token.kind !== 'name') continue;
      const next = this.#name(i + 1);
      if (token.text === 'class' && next) this.#unclear.add(next);
      if (/^(?:def|function)$/.test(token.text) && next && this.#mark(i + 2) === '(')
        learn(next, i + 2);
      // `name(a) { ... }` in a class or an object.
      const isBlock = this.#js && this.#mark(i + 1) === '(' && this.#mark(this.#closes(i + 1) + 1);
      if (isBlock === '{' && !CONTROLS.test(token.text) && this.#name(i - 1) !== 'function')
        this.#unclear.add(token.text);
      if (this.#mark(i + 1) !== '=' || this.#mark(i + 2) === '=') continue;
      const at = this.#name(i + 2) === 'async' ? i + 3 : i + 2;
      const close = this.#other.get(at) ?? -1;
      if (this.#mark(at) === '(' && this.#mark(close + 1) === '=' && this.#mark(close + 2) === '>')
        learn(token.text, at);
      if (this.#name(at) === 'function' && this.#mark(at + 1) === '(') learn(token.text, at + 1);
    }
  }

  #scope(name: string | undefined, from: number, to: number): void {
    if (name === undefined) return;
    const list = this.#scopes.get(name);
    if (list) list.push([from, to]);
    else this.#scopes.set(name, [[from, to]]);
  }

  #readScopes(): void {
    if (!this.#js && this.#sharesNames()) return;
    for (const [i, token] of this.#tokens.entries()) {
      if (this.#isTooLong) return;
      const next = this.#mark(i + 1);
      if (this.#js && token.kind === 'name' && /^(?:const|let)$/.test(token.text)) {
        const bracket = this.#around[i] ?? -1;
        const isLoop = this.#mark(bracket) === '(';
        const to = bracket < 0 ? this.#tokens.length : this.#closes(bracket);
        for (const at of this.#names(next === '[' ? i + 2 : i + 1, next === '[' ? 5 : 1))
          this.#scope(this.#name(at), bracket, isLoop ? this.#bodyEnd(to) : to);
      }
      if (this.#js && token.kind === 'mark' && token.text === '=' && next === '>') {
        const from = this.#mark(i - 1) === ')' ? (this.#other.get(i - 1) ?? i) : i - 1;
        const to = this.#mark(i + 2) === '{' ? this.#closes(i + 2) : this.#end(i + 2);
        const names = from === i - 1 ? [from] : this.#values(from).map(([at]) => at);
        for (const at of names) this.#scope(this.#name(at), from, to);
      }
      if (this.#js && token.kind === 'name' && token.text === 'function') {
        const bracket = next === '(' ? i + 1 : i + 2;
        const to = this.#closes(this.#closes(bracket) + 1);
        for (const [at] of this.#values(bracket)) this.#scope(this.#name(at), bracket, to);
      }
      if (this.#js || token.kind !== 'name' || token.text !== 'def') continue;
      const to = this.#last.get(this.#first[i] ?? i) ?? this.#tokens.length;
      for (const [at] of this.#values(i + 2)) this.#scope(this.#name(at), i, to);
    }
    if (this.#js) return;
    for (const [name, defs] of this.#defs)
      for (const { at, until } of defs) {
        const bracket = this.#around[at] ?? -1;
        const { inside } = this.#blockOf(at);
        if (until !== undefined && bracket >= 0) this.#scope(name, bracket, until);
        else if (inside >= 0) this.#scope(name, inside, this.#last.get(inside) ?? inside);
      }
  }

  /** The end of what is done for a bracket that closes at `i`, as of `if (a) { }`. */
  #bodyEnd(i: number): number {
    if (this.#mark(i + 1) === '{') return this.#closes(i + 1);
    return this.#end(i + 1);
  }

  /** Where the variable begins that a name means at `i`. */
  #scopeOf(name: string, i: number): number {
    let inner = -2;
    const scopes = this.#scopes.get(name) ?? [];
    this.#work += scopes.length;
    for (const [from, to] of scopes) if (from <= i && i <= to && from > inner) inner = from;
    return inner;
  }

  #define(def: Def): void {
    this.#work += WORK_OF_A_VALUE;
    if (this.#isTooLong) return;
    const list = this.#defs.get(def.name);
    if (list) list.push(def);
    else this.#defs.set(def.name, [def]);
    if (def.until !== undefined) {
      const loops = this.#loops.get(def.name);
      if (loops) loops.push(def);
      else this.#loops.set(def.name, [def]);
    }
    const given = this.#given.get(def.from);
    if (given) given.push(def);
    else this.#given.set(def.from, [def]);
  }

  #readDefs(): void {
    for (const [i, token] of this.#tokens.entries()) {
      if (this.#isTooLong) return;
      const next = this.#mark(i + 1);
      if (token.kind === 'mark' && token.text === '=') this.#readSet(i);
      if (token.kind !== 'name') continue;
      if (token.text === 'as' && this.#name(i + 1) !== undefined) {
        const from = this.#start(i - 1);
        const sets = !this.#js && this.#name(this.#first[i] ?? 0) === 'with';
        this.#setting.add(i + 1);
        this.#define({ name: this.#name(i + 1) ?? '', at: i + 1, from, to: i - 1, sets });
      }
      if (token.text === 'in' || token.text === 'of') this.#readLoop(i);
      if (HANDS_OVER.test(token.text) && next === '(' && this.#mark(i - 1) === '.') {
        const from = this.#valueFrom(i - 2);
        for (const at of this.#namesOfCallback(i + 2)) {
          this.#setting.add(at);
          this.#define({ name: this.#name(at) ?? '', at, from, to: i - 2, sets: false });
        }
      }
      if (this.#js && next === ':' && /^[{,]$/.test(this.#mark(i - 1) ?? '')) this.#setting.add(i);
      const names = this.#functions.get(token.text);
      // `file.write(text)` is no call of a function `write` of the script.
      if (names === undefined || next !== '(' || this.#mark(i - 1) === '.') continue;
      if (names === i + 1) {
        for (const [from] of this.#values(names)) this.#setting.add(from);
        continue;
      }
      if (this.#unclear.has(token.text)) continue;
      // `write(*pair)` and `write(...pair)`.
      if (this.#values(i + 1).some(([from]) => /^[*.]$/.test(this.#mark(from) ?? ''))) continue;
      const own = this.#values(names).map(([from]) => from);
      for (const [nth, [from, to]] of this.#values(i + 1).entries()) {
        const isNamed = this.#mark(from + 1) === '=' && this.#mark(from + 2) !== '=';
        const at = isNamed ? own.find((n) => this.#name(n) === this.#name(from)) : own[nth];
        const name = this.#name(at ?? -1);
        if (at === undefined || name === undefined) continue;
        this.#define({ name, at, from: isNamed ? from + 2 : from, to, sets: false, call: i + 1 });
      }
    }
  }

  /** The names of the values of a function that begins at `i`, as `(a, b) =>`, `a =>` or `function (a) {`. */
  #namesOfCallback(i: number): number[] {
    let at = this.#name(i) === 'async' ? i + 1 : i;
    const isFunction = this.#name(at) === 'function';
    if (isFunction) at += this.#name(at + 1) === undefined ? 1 : 2;
    const close = this.#closes(at);
    if (!isFunction && !this.#isArrow(close + 1)) return [];
    if (this.#mark(at) !== '(') return [at];
    const names: number[] = [];
    for (let k = at + 1; k < close && !this.#isTooLong; k += 1) {
      this.#work += 1;
      if (this.#mark(k) === '=') k = this.#end(k + 1);
      else if (this.#name(k) !== undefined && this.#mark(k + 1) !== ':') names.push(k);
    }
    return names;
  }

  #isArrow(i: number): boolean {
    return this.#mark(i) === '=' && this.#mark(i + 1) === '>';
  }

  /** `name = value`, `name: type = value`, `name += value` and `name.a['b'] = value`. */
  #readSet(i: number): void {
    const before = this.#mark(i - 1);
    if (/^[=!<>*-]$/.test(before ?? '') && this.#touches(i - 1)) return;
    if (/^[=>]$/.test(this.#mark(i + 1) ?? '') && this.#touches(i)) return;
    const adds = before === '+' || before === ':';
    let end = i - (adds ? 2 : 1);
    if (!this.#js && this.#around[i] === -1 && before !== ':') {
      const colon = this.#first[i] ?? 0;
      if (this.#mark(colon + 1) === ':' && colon + 1 < i) end = colon;
    }
    const bracket = this.#around[i] ?? -1;
    // `call(name=value)`.
    if (before !== ':' && this.#mark(bracket) === '(' && this.#name(end) !== undefined) {
      if (/^[(,]$/.test(this.#mark(end - 1) ?? '')) {
        this.#setting.add(end);
        if (this.#heads.has(bracket))
          this.#define({
            name: this.#name(end) ?? '',
            at: end,
            from: i + 1,
            to: this.#end(i + 1),
            sets: false,
          });
        return;
      }
    }
    const from = i + 1;
    const to = this.#end(from);
    const start = this.#valueFrom(end);
    const name = this.#name(start);
    if (name === undefined) return;
    // In JavaScript `let a = value, b = other` gives each name its own.
    const isOneOfMany = !this.#js && /^[,*]$/.test(this.#mark(start - 1) ?? '');
    if (isOneOfMany && this.#around[start] === -1) this.#defineMany(start, from);
    else if (start === end) {
      this.#setting.add(end);
      this.#define({ name, at: end, from, to, sets: !adds && this.#isAlways(end) });
      // `a = b = value`, read once from the last of its names.
      const goesOn = this.#name(from) !== undefined && this.#mark(from + 1) === '=';
      const isInner = goesOn && !/^[=>]$/.test(this.#mark(from + 2) ?? '');
      for (let k = isInner ? 0 : end - 1; this.#mark(k) === '=' && this.#name(k - 1); k -= 2) {
        this.#setting.add(k - 1);
        this.#define({ name: this.#name(k - 1) ?? '', at: k - 1, from, to, sets: false });
      }
      // The field of a class, which is asked for behind a point.
      if (this.#places.has('class') && this.#places.has(`.${name}`))
        this.#define({ name: `.${name}`, at: end, from, to, sets: false });
    } else if (/^(?:self|this)$/.test(name) && this.#mark(start + 1) === '.')
      this.#define({ name: `.${this.#name(start + 2)}`, at: start, from, to, sets: false });
    else if (!/^(?:process|os|module)$/.test(name)) {
      this.#setting.add(start);
      if (this.#isUnused(name)) this.#unused.add(from);
      else this.#define({ name, at: start, from, to, sets: false, part: true });
    }
  }

  #isUnused(name: string): boolean {
    return (this.#places.get(name)?.length ?? 0) < 2 && !this.#places.has(`.${name}`);
  }

  /** `a, b = value, other`: each its own when they are as many, or any of them. */
  #defineMany(last: number, start: number): void {
    const names: number[] = [];
    let isEven = true;
    for (let k = last; k >= (this.#first[last] ?? 0); k -= 1) {
      this.#work += 1;
      if (/^[*.]$/.test(this.#mark(k) ?? '') || (this.#around[k] ?? -1) >= 0) isEven = false;
      if (this.#name(k) !== undefined && this.#around[k] === -1) names.push(k);
    }
    const values: Array<[from: number, to: number]> = [];
    for (let from = start; !this.#isTooLong; ) {
      const to = this.#end(from);
      if (this.#mark(from) === '*') isEven = false;
      values.push([from, to]);
      if (this.#mark(to + 1) !== ',') break;
      from = to + 2;
    }
    isEven &&= names.length === values.length;
    for (const [nth, at] of names.reverse().entries()) {
      this.#setting.add(at);
      const name = this.#name(at) ?? '';
      for (const [from, to] of isEven ? values.slice(nth, nth + 1) : values) {
        if (this.#isTooLong) return;
        this.#define({ name, at, from, to, sets: false });
      }
    }
  }

  /** `for name, other in values`, also in a list, and `for (const [name] of values)`. */
  #readLoop(i: number): void {
    let k = i - 1;
    const names: number[] = [];
    for (; k >= 0 && i - k < 14; k -= 1) {
      const word = this.#name(k);
      if (word === 'for') break;
      if (word === undefined ? !/^[,()[\]]$/.test(this.#mark(k) ?? '') : this.#isConstant(word))
        return;
      if (word !== undefined && !/^(?:const|let|var)$/.test(word)) names.push(k);
    }
    if (this.#name(k) !== 'for') return;
    const to = this.#end(i + 1);
    const bracket = this.#around[k] ?? -1;
    const until = this.#js
      ? this.#bodyEnd(this.#closes(k + 1))
      : bracket < 0
        ? this.#last.get(k)
        : this.#closes(bracket);
    for (const at of names) {
      this.#setting.add(at);
      this.#define({ name: this.#name(at) ?? '', at, from: i + 1, to, sets: false, until });
    }
  }

  /** The names in `a, b)` or `[a, b]`, the first few. */
  #names(from: number, count: number): number[] {
    const out: number[] = [];
    for (let i = from; out.length < count; i += 1) {
      if (this.#name(i) !== undefined) {
        out.push(i);
        if (this.#mark(i + 1) !== ',') return out;
      } else if (!/^[,[]$/.test(this.#mark(i) ?? '')) return out;
    }
    return out;
  }

  /** From where to where each value in a bracket stands. */
  #values(bracket: number): Array<[from: number, to: number]> {
    const close = this.#other.get(bracket) ?? this.#tokens.length;
    const out: Array<[number, number]> = [];
    let from = bracket + 1;
    for (let i = from; i <= close; i += 1) {
      this.#work += 1;
      if (i < close && this.#mark(i) !== ',') {
        i = Math.max(i, this.#closes(i));
        continue;
      }
      if (i > from) out.push([from, i - 1]);
      from = i + 1;
    }
    return out;
  }

  #closes(i: number): number {
    return /^[([{]$/.test(this.#mark(i) ?? '') ? (this.#other.get(i) ?? this.#tokens.length) : i;
  }

  /** Whether a name is set here whenever the script comes by, and not only if something holds. */
  #isAlways(at: number): boolean {
    const word = this.#name(at - 1) ?? '';
    const from = /^(?:const|let|var)$/.test(word) ? at - 1 : at;
    if (this.#mark(from - 1) === ';') return this.#js || !this.#opensHere(from);
    return this.#first[at] === from || (this.#js && /^[{}]$/.test(this.#mark(from - 1) ?? ''));
  }

  /** `if a: b = 1; c = 2` in one line. */
  #opensHere(i: number): boolean {
    const word = this.#name(this.#first[i] ?? 0) ?? '';
    return /^(?:if|elif|else|for|while|with|try|except|finally|def)$/.test(word);
  }

  /** Whether a name that was set at `at` has another value for sure once `other` was passed. */
  #isOver(at: number, other: Def): boolean {
    if (!other.sets || other.at <= at) return false;
    if (this.#js) {
      const bracket = this.#around[other.at] ?? -1;
      const head = this.#mark(bracket - 1) === ')' ? (this.#other.get(bracket - 1) ?? 0) : 0;
      // Only one of the cases runs.
      if (this.#name(head - 1) === 'switch') return false;
      if (this.#mark(this.#first[other.at] ?? 0) === undefined) {
        const word = this.#name((this.#first[other.at] ?? 0) - 1);
        const before = this.#mark((this.#first[other.at] ?? 0) - 1);
        if (word === 'else' || before === ')') return false;
      }
      for (let k = this.#around[at] ?? -1; ; k = this.#around[k] ?? -1) {
        if (k === bracket) return true;
        if (k < 0) return false;
      }
    }
    const column = this.#column[this.#first[other.at] ?? 0] ?? 0;
    for (let i = this.#first[other.at] ?? 0; i >= (this.#first[at] ?? 0); ) {
      this.#work += 1;
      if ((this.#column[i] ?? 0) < column) return false;
      if (i === 0) return true;
      i = this.#first[i - 1] ?? 0;
    }
    return true;
  }

  /** Whether the name at `use` can have the value that it is given at `def`. */
  #reaches(def: Def, use: number): boolean {
    if (def.name.startsWith('.')) return true;
    this.#work += 1;
    if (this.#scopeOf(def.name, def.at) !== this.#scopeOf(def.name, use)) return false;
    if (this.#isSetInLoop(def, use)) return false;
    const [here, there] = [this.#blockOf(def.at), this.#blockOf(use)];
    if (here.inside !== there.inside) return true;
    // `s = s + 'a'` reads what it had before.
    if (def.from <= use && use <= def.to && this.#runsOnce(def, here, use)) return false;
    if (use <= def.at) {
      // `[open(name, "w") for name in names]`.
      const bracket = this.#around[def.at] ?? -1;
      return (bracket >= 0 && bracket < use) || (here.loop >= 0 && here.loop <= use);
    }
    return use <= this.#overAt(def);
  }

  /** Whether a value is made once up to a place in it, and not in a loop or a function in it. */
  #runsOnce(def: Def, { loop, inside }: Block, use: number): boolean {
    if (loop >= 0 || this.#around[def.at] !== -1) return false;
    if (inside >= 0 && (this.#js || this.#sharesNames())) return false;
    for (let k = def.from; k < use; k += 1) {
      this.#work += 1;
      if (this.#name(k) === 'lambda' || (this.#js && this.#isArrow(k))) return false;
    }
    return true;
  }

  /** Where the value ends that takes the place of this one for sure. */
  #overAt(def: Def): number {
    if (def.over !== undefined) return def.over;
    def.over = Number.POSITIVE_INFINITY;
    for (const other of this.#defs.get(def.name) ?? []) {
      this.#work += 1;
      if (other === def || !this.#isOver(def.at, other)) continue;
      def.over = other.to;
      break;
    }
    return def.over;
  }

  /** Whether functions of a Python script can give a value to a name that stands outside of them. */
  #sharesNames(): boolean {
    return this.#places.has('global') || this.#places.has('nonlocal');
  }

  /** Whether a loop within which `use` stands gives the name another value. */
  #isSetInLoop(def: Def, use: number): boolean {
    const loops = this.#loops.get(def.name) ?? [];
    this.#work += loops.length;
    return loops.some(
      ({ at, to, until = -1 }) => at !== def.at && def.at < at && to < use && use <= until,
    );
  }

  /** In Python a bracket that begins a line calls nothing of the line before. */
  #beginsLine(bracket: number): boolean {
    return !this.#js && this.#first[bracket] === bracket;
  }

  /** Where the value begins that ends at `i`, as `a` in `a.b(c)[d]`. */
  #valueFrom(i: number): number {
    let from = i;
    for (;;) {
      this.#work += 1;
      const bracket = /^[)\]}]$/.test(this.#mark(from) ?? '')
        ? (this.#other.get(from) ?? from)
        : from;
      if (bracket !== from) {
        if (this.#beginsLine(bracket)) return bracket;
        const word = this.#name(bracket - 1);
        const isCalled = word !== undefined && !this.#isConstant(word) && !BEGINS.test(word);
        const isAsked = /^[)\]]$/.test(this.#mark(bracket - 1) ?? '');
        if (this.#mark(from) === '}' || !(isCalled || isAsked)) return bracket;
        from = bracket - 1;
      } else if (this.#mark(from - 1) === '.') from -= this.#mark(from - 2) === '?' ? 3 : 2;
      else return from;
      if (from < 0) return 0;
    }
  }

  /** Where the whole expression around `i` begins, and where the one ends that begins there. */
  #start(i: number): number {
    let k = i;
    for (; k > 0; k -= 1) {
      this.#work += 1;
      if (/^[)\]}]$/.test(this.#mark(k) ?? '')) k = this.#other.get(k) ?? k;
      if (this.#first[k] === k) return k;
      const before = this.#mark(k - 1);
      const word = this.#name(k - 1);
      if (word !== undefined && /^(?:return|yield|in|of|case|with|as|print)$/.test(word)) return k;
      if (before === undefined) continue;
      if (/^[;,([{]$/.test(before)) return k;
      if (before === '=' && !/^[=!<>]$/.test(this.#mark(k - 2) ?? '') && this.#mark(k) !== '=')
        return k;
      if (before === '>' && this.#mark(k - 2) === '=') return k;
      if (before !== ':') continue;
      const bracket = this.#around[k] ?? -1;
      if (!this.#js || this.#mark(bracket) === '{') return k;
    }
    return k;
  }

  #end(from: number): number {
    for (let k = from; k < this.#tokens.length; k += 1) {
      this.#work += 1;
      const text = this.#mark(k);
      if (text !== undefined && /^[;,)\]}]$/.test(text)) return k - 1;
      if (text === ':' && !this.#js) return k - 1;
      if (this.#name(k) === 'as' || (k > from && this.#first[k] === k)) return k - 1;
      k = this.#closes(k);
    }
    return this.#tokens.length - 1;
  }

  /** The name of a call whose bracket opens at `i`, as `os.path.join`, and `.a` behind a value. */
  #calleeOf(i: number): string {
    let text = '';
    for (let k = i - 1; this.#name(k) !== undefined; k -= 2) {
      if (
        text === '' &&
        /^(?:in|of|return|and|or|not|if|else|for|while|switch|catch|await)$/.test(
          this.#name(k) ?? '',
        )
      )
        return '';
      text = `${this.#name(k)}${text}`;
      if (this.#mark(k - 1) !== '.') return text;
      text = `.${text}`;
    }
    return text;
  }

  /** What file an expression stands for: a sensitive one, another one, or nobody knows. */
  #fileOf(from: number, to: number, depth: number, files: Set<string>): boolean | undefined {
    if (depth > MAX_DEPTH) return undefined;
    /** Whether it is known to be another file. */
    let known: boolean | undefined;
    let isOpen = false;
    for (let i = from; i <= to; i += 1) {
      this.#work += 1;
      if (this.#isTooLong) return undefined;
      const token = this.#tokens[i];
      if (token?.kind === 'string') {
        const text = this.#text(i) ?? '';
        if (this.#options.isSensitive(text)) return false;
        known = true;
        for (const part of token.parts) {
          if ('text' in part) {
            if (part.text !== '') known = true;
            continue;
          }
          const inner = /^[\w$]+$/.test(part.hole)
            ? this.#fileOfName(part.hole, i, depth, files)
            : undefined;
          if (inner === false) return false;
          known = inner;
        }
        // `glob("*")` finds any file.
        const star = text.indexOf('*');
        if (star >= 0 && !/^.*\.\w+$/.test(text.slice(star))) known = undefined;
        if (known) files.add(text);
        continue;
      }
      // What stands in `files["a"]` says which one, and is no name of a file itself.
      if (this.#mark(i) === '[' && i > from && this.#isValueEnd(i - 1)) {
        i = this.#closes(i);
        continue;
      }
      const name = token?.kind === 'name' ? token.text : undefined;
      // One of two values, of which the first is not known.
      if (/^(?:or|else)$/.test(name ?? '') || /^[|?:]$/.test(this.#mark(i) ?? ''))
        isOpen ||= known === undefined && this.#mark(i + 1) !== '.';
      if (name === undefined || this.#isConstant(name) || this.#mark(i + 1) === '=') continue;
      const isCall = this.#mark(i + 1) === '(';
      if (this.#mark(i - 1) === '.') {
        if (!isCall) {
          const own = this.#defs.has(`.${name}`)
            ? this.#fileOfName(`.${name}`, i, depth, files)
            : known;
          if (own === false) return false;
          known = own;
        } else if (/^(?:get|pop)$/.test(name)) {
          // `files.get("a", other)`.
          const other = this.#values(i + 1)[1];
          const file = other && this.#fileOf(...other, depth + 1, files);
          if (file === false) return false;
          known = known && (other === undefined || file);
          i = this.#closes(i + 1);
        } else if (OPENS.test(name) && known === undefined) {
          known = this.#fileOf(...this.#firstOf(i + 1), depth + 1, files);
          if (known === false) return false;
          i = this.#closes(i + 1);
        } else if (OPENS.test(name)) i = this.#closes(i + 1);
        else if (!KEEPS.test(name)) {
          // `os.walk(".")` gives names that nobody knows.
          const close = this.#closes(i + 1);
          if (this.#fileOf(i + 2, close - 1, depth + 1, files) === false) return false;
          known = undefined;
          i = close;
        }
      } else if (isCall && OPENS.test(name)) {
        known = this.#fileOf(...this.#firstOf(i + 1), depth + 1, files);
        if (known === false) return false;
        i = this.#closes(i + 1);
      } else if (this.#defs.has(name)) {
        known = this.#fileOfName(name, i, depth, files);
        if (known === false) return false;
      } else if (!isCall && this.#mark(i + 1) !== '.') known = undefined;
      else if (isCall && (this.#functions.has(name) || !KEEPS.test(name))) {
        // What a function of the script gives back is not looked at.
        const close = this.#closes(i + 1);
        if (this.#fileOf(i + 2, close - 1, depth + 1, files) === false) return false;
        known = undefined;
        i = close;
      }
    }
    return isOpen ? undefined : known;
  }

  /** `new` is a word of JavaScript, and a name in Python. */
  #isConstant(name: string): boolean {
    return CONSTANT.test(name) && (this.#js || name !== 'new');
  }

  #isValueEnd(i: number): boolean {
    const name = this.#name(i);
    return name === undefined
      ? /^[)\]]$/.test(this.#mark(i) ?? '')
      : !this.#isConstant(name) && !BEGINS.test(name);
  }

  #firstOf(bracket: number): [number, number] {
    const [from, to] = this.#values(bracket)[0] ?? [bracket + 1, bracket];
    return this.#mark(from + 1) === '=' ? [from + 2, to] : [from, to];
  }

  #fileOfName(name: string, use: number, depth: number, files: Set<string>): boolean | undefined {
    let known: boolean | undefined;
    let count = 0;
    for (const def of this.#defs.get(name) ?? []) {
      if (!this.#reaches(def, use) || this.#isOfAnotherCall(def)) continue;
      // A name that is made of itself.
      if (def.from <= use && use <= def.to) continue;
      const file = this.#fileOf(def.from, def.to, depth + 1, files);
      if (file === false) return false;
      known = count === 0 ? file : known && file;
      count += 1;
    }
    return known;
  }

  /** Whether a value is given by a call of the function that is looked into, but not by this one. */
  #isOfAnotherCall({ call }: Def): boolean {
    if (call === undefined || this.#call === undefined || call === this.#call) return false;
    return this.#name(call - 1) === this.#name(this.#call - 1);
  }

  /** The same with a function of the script looked into as it is called at `call`. */
  #within<T>(call: number | undefined, ask: () => T): T {
    const before = this.#call;
    this.#call = call;
    const answer = ask();
    this.#call = before;
    return answer;
  }

  /** What becomes of a name from where it is given a value. */
  #endsOfName(def: Def, aim: Aim, depth: number, files: Set<string>): boolean {
    if (def.call !== undefined && def.call !== this.#call)
      return this.#within(def.call, () => this.#endsOfName(def, aim, depth, files));
    // What is collected outside of the function is there in its next call too.
    if (this.#call !== undefined && def.call === undefined && this.#isShared(def))
      return this.#within(undefined, () => this.#endsOfName(def, aim, depth, files));
    const key = `${aim} ${def.name} ${def.at} ${this.#call}`;
    const before = this.#known.get(key);
    if (before) {
      this.#isCycle ||= before.isOpen === true;
      for (const file of before.files) files.add(file);
      return before.ok;
    }
    const ends: Ends = { ok: true, files: new Set(), isOpen: true };
    this.#known.set(key, ends);
    this.#asked.push(key);
    let isUsed = false;
    for (const use of this.#usesOf(def)) {
      isUsed = true;
      if (this.#ends(use, use, aim, depth + 1, ends.files)) continue;
      ends.ok = false;
      break;
    }
    // `settings["a"] = value` uses the settings, which can write themselves.
    const isSetIn = !isUsed && this.#isSetIn(def);
    if (aim === 'handle' && (isSetIn || this.#isSetIn(def))) ends.ok = false;
    // A value that seems to be used nowhere is used in a way that is not known.
    ends.ok &&= isUsed || isSetIn || (aim !== 'text' && this.#isUnused(def.name));
    if ((aim === 'text' && this.#isByName) || this.#isTooLong) ends.ok = false;
    ends.isOpen = false;
    for (const file of ends.files) files.add(file);
    return ends.ok;
  }

  /** Whether a function of the script changes a variable that stands outside of it. */
  #isShared(def: Def): boolean {
    const inside = this.#functionAround(def.at)?.names;
    if (inside === undefined) return true;
    const scope = this.#scopeOf(def.name, def.at);
    const key = `${def.name} ${scope} ${inside}`;
    const isShared =
      this.#shared.get(key) ??
      (this.#defs.get(def.name) ?? []).some(
        ({ at }) =>
          this.#scopeOf(def.name, at) === scope && this.#functionAround(at)?.names !== inside,
      );
    this.#shared.set(key, isShared);
    return isShared;
  }

  /** Where a name is used that can have the value of `def`. */
  *#usesOf(def: Def): Generator<number> {
    for (const use of this.#places.get(def.name) ?? []) {
      spend(1);
      if (this.#isTooLong) return;
      if (!this.#setting.has(use) && use !== def.at && this.#reaches(def, use)) yield use;
    }
  }

  #isSetIn(def: Def): boolean {
    const places = this.#places.get(def.name) ?? [];
    spend(places.length);
    return places.some(
      (use) =>
        use !== def.at &&
        this.#setting.has(use) &&
        /^[.[]$/.test(this.#mark(use + 1) ?? '') &&
        this.#reaches(def, use),
    );
  }

  /** What becomes of a text that is put into the list or the object that begins at `at`. */
  #endsInside(at: number, aim: Aim, depth: number, files: Set<string>): boolean {
    this.#work += 1;
    if (depth > MAX_DEPTH || this.#isTooLong) return false;
    const isField = /^(?:self|this)$/.test(this.#name(at) ?? '') && this.#mark(at + 1) === '.';
    const name = isField ? `.${this.#name(at + 2)}` : (this.#name(at) ?? '');
    const made = (this.#defs.get(name) ?? []).filter(
      (def) => !def.part && this.#reaches(def, at) && !this.#isOfAnotherCall(def),
    );
    return (
      made.length > 0 &&
      made.every((def) => {
        const key = `inside ${aim} ${def.name} ${def.at} ${this.#call}`;
        const before = this.#known.get(key);
        if (before) {
          this.#isCycle ||= before.isOpen === true;
          for (const file of before.files) files.add(file);
          return before.ok;
        }
        const ends: Ends = { ok: true, files: new Set(), isOpen: true };
        this.#known.set(key, ends);
        this.#asked.push(key);
        // It can be a part of another one, as in `users = data["users"]`.
        const wholes = this.#wholesOf(def);
        ends.ok =
          wholes !== undefined &&
          (wholes.length > 0 || !this.#usesOf(def).next().done) &&
          this.#endsOfName(def, aim, depth + 1, ends.files) &&
          this.#within(def.call === undefined ? this.#call : undefined, () =>
            wholes.every((whole) => this.#endsInside(whole, aim, depth + 1, ends.files)),
          );
        ends.isOpen = false;
        for (const file of ends.files) files.add(file);
        return ends.ok;
      })
    );
  }

  /** The names in the value of another one that this can be a part of, if it is known what made it. */
  #wholesOf({ from, to }: { from: number; to: number }, depth = 0): number[] | undefined {
    const out: number[] = [];
    for (let i = from; i <= to; i += 1) {
      this.#work += 1;
      // What stands in `users[name]` only says which one.
      if (this.#mark(i) === '[' && i > from && this.#isValueEnd(i - 1)) i = this.#closes(i);
      const name = this.#name(i);
      if (name === undefined || this.#isConstant(name)) continue;
      const made = this.#madeNew(i);
      if (made > i) {
        i = made;
        continue;
      }
      if (this.#mark(i + 1) === '(') {
        const isOwn = this.#mark(i - 1) !== '.' && this.#functions.has(name);
        if (!isOwn && (KEEPS.test(name) || HANDS_OVER.test(name) || CONTAINERS.test(name)))
          continue;
        // `user = find_user("a")` can be a part of what that function looks through.
        const results = this.#mark(i - 1) === '.' ? undefined : this.#resultsOf(name);
        if (!results || depth > 4) return undefined;
        for (const [start, stop] of results) {
          const wholes = this.#wholesOf({ from: start, to: stop }, depth + 1);
          if (!wholes) return undefined;
          out.push(...wholes);
        }
        i = this.#closes(i + 1);
        continue;
      }
      if (this.#mark(i - 1) === '.' || this.#setting.has(i)) continue;
      const isField = /^(?:self|this)$/.test(name) && this.#mark(i + 1) === '.';
      if (isField || this.#defs.has(name)) out.push(i);
    }
    return out;
  }

  /** From where to where each value stands that a function of the script gives back. */
  #resultsOf(name: string): Array<[from: number, to: number]> | undefined {
    const names = this.#functions.get(name);
    if (names === undefined || this.#unclear.has(name)) return undefined;
    const close = this.#closes(names);
    const body = this.#isArrow(close + 1) ? close + 3 : close + 1;
    if (this.#isArrow(close + 1) && this.#mark(body) !== '{') return [[body, this.#end(body)]];
    const last = this.#js ? this.#closes(body) : (this.#last.get(this.#first[names] ?? 0) ?? 0);
    const out: Array<[number, number]> = [];
    for (let i = body; i < last; i += 1) {
      this.#work += 1;
      if (!/^(?:return|yield)$/.test(this.#name(i) ?? '')) continue;
      if (this.#functionAround(i + 1)?.names === names) out.push([i + 1, this.#end(i + 1)]);
    }
    return out.length > 0 ? out : undefined;
  }

  /** The end of a chain of calls that begins at `i` and makes something new, as `fs.readFile(a)`. */
  #madeNew(i: number): number {
    for (let k = i; this.#name(k) !== undefined; k += 2) {
      let end = k + 1;
      if (this.#mark(end) === '(' && MAKES_NEW.test(this.#name(k) ?? '')) return this.#closes(end);
      while (/^[([]$/.test(this.#mark(end) ?? '')) end = this.#closes(end) + 1;
      if (this.#mark(end) !== '.') return i;
      k = end - 1;
    }
    return i;
  }

  /** Whether the value that stands from `from` to `to` ends in no sensitive file. */
  #ends(start: number, stop: number, sought: Aim, depth: number, files: Set<string>): boolean {
    let aim = sought;
    let from = this.#mark(start - 1) === '.' ? this.#valueFrom(start) : start;
    let to = stop;
    for (;;) {
      this.#work += 1;
      if (depth > MAX_DEPTH || this.#isTooLong) return false;
      // What is asked of the value.
      const point = this.#mark(to + 1) === '?' && this.#mark(to + 2) === '.' ? to + 2 : to + 1;
      const asked = this.#mark(point) === '.' ? this.#name(point + 1) : undefined;
      if (asked !== undefined) {
        const bracket = this.#mark(point + 2) === '(' ? point + 2 : undefined;
        // What a method of the script does with it is not known.
        if (bracket !== undefined && this.#unclear.has(asked)) return false;
        if (bracket !== undefined && HANDS_OVER.test(asked)) {
          const names = this.#givenAt(from, (end) => end === to);
          if (!this.#endsOfAll(names, aim, depth, files)) return false;
          to = this.#closes(bracket);
          continue;
        }
        // `keys.test` can be a setting of the script, and is then no question.
        const isAsked =
          bracket !== undefined || (/^(?:length|size)$/.test(asked) && !this.#isKey(asked));
        if (isAsked && ASKED.test(asked)) return this.#compares(from, to, aim, files);
        if (aim !== 'text' && ASKED_OF_A_FILE.test(asked)) return true;
        if (bracket === undefined) {
          to = point + 1;
          continue;
        }
        // What is added to it is followed from there.
        if (ADDS.test(asked)) return aim !== 'handle';
        if (asked === 'open' && aim !== 'text')
          return !this.#opensToWrite(this.#modeOf(this.#values(bracket), 0)) || this.#writes();
        if (WRITES_ALL.test(`.${asked}`) || /^(?:save|dump|to_\w+)$/.test(asked)) {
          if (aim !== 'text') return this.#writes();
          const [value] = this.#values(bracket);
          return value !== undefined && this.#fileOf(...value, depth + 1, files) === true;
        }
        if (aim !== 'text' && COPIES.test(asked)) return false;
        if (!KEEPS.test(asked) && bracket + 1 !== this.#other.get(bracket)) return false;
        to = this.#closes(bracket);
        continue;
      }
      const isLast = this.#first[to + 1] === to + 1;
      const behind = isLast ? undefined : this.#mark(to + 1);
      const wordBehind = isLast ? '' : (this.#name(to + 1) ?? '');
      if (behind === '[') {
        to = this.#closes(to + 1);
        continue;
      }
      if (behind === '(') return false;
      if (/^(?:in|not|is)$/.test(wordBehind)) return this.#compares(from, to, aim, files);
      if (/^[=!]$/.test(behind ?? '') && this.#mark(to + 2) === '=')
        return this.#compares(from, to, aim, files);

      const before = this.#mark(from - 1);
      const word = this.#name(from - 1) ?? '';
      if (before === '=' && /^[=!<>]$/.test(this.#mark(from - 2) ?? '') && this.#touches(from - 2))
        return this.#compares(from, to, aim, files);
      // `dedent`...`` and `$`...`` hand their text to a function.
      if (this.#js && word !== '' && this.#text(from) !== undefined && this.#touches(from - 1)) {
        if (/^(?:\$|sh|exec\w*)$/.test(word) && this.#mayWriteAsCommand(from)) return false;
        from = this.#valueFrom(from - 1);
        continue;
      }
      if (this.#js && this.#text(from) !== undefined && /^(?:from|import)$/.test(word)) return true;
      const isPart = /^[+/%*|&?:-]$/;
      const goesOn = isPart.test(behind ?? '') && !(behind === ':' && !this.#isTernary(to + 1));
      const cameFrom = isPart.test(before ?? '') && !(before === ':' && !this.#isTernary(from - 1));
      if (
        goesOn ||
        cameFrom ||
        /^(?:else|or|and|await)$/.test(word) ||
        (word === 'new' && this.#js) ||
        /^(?:if|or|and)$/.test(wordBehind)
      ) {
        const [first, last] = [this.#start(from), this.#end(from)];
        if (first === from && last <= to) return false;
        from = first;
        to = Math.max(to, last);
        continue;
      }
      // Not the names of a callback that was given only the first part of the value.
      const names = this.#givenAt(from, (end) => end >= to);
      if (names.length > 0) return this.#endsOfAll(names, aim, depth, files);
      if (word === 'in')
        return !this.#isInLoopHead(from - 1) && this.#compares(from, to, aim, files);
      if (word === 'case' && !this.#skipsAt(to + 2)) files.add(COMPARED);
      if (WORDS_BEFORE.test(word)) return true;
      // `lambda name: value`.
      const lambda = before === ':' ? this.#lambdaBefore(from - 1) : undefined;
      if (lambda !== undefined) {
        from = lambda;
        continue;
      }
      if (this.#isAlone(from, to)) return true;
      if (word === 'return' || word === 'yield' || (before === '>' && this.#mark(from - 2) === '='))
        return this.#endsOfResult(from, aim, depth, files);
      if (before === '=' && this.#mark(this.#around[from] ?? -1) !== '(')
        return aim !== 'text' && this.#unused.has(from);

      const bracket = this.#around[from] ?? -1;
      if (bracket < 0) return this.#name(this.#first[from] ?? 0) === 'assert';
      const callee = this.#mark(bracket) === '(' ? this.#calleeOf(bracket) : '';
      if (callee === '') {
        // `write(name)(text)`.
        const isCalled = /^[)\]]$/.test(this.#mark(bracket - 1) ?? '');
        if (this.#mark(bracket) === '(' && isCalled && !this.#beginsLine(bracket)) return false;
        from = bracket;
        to = this.#other.get(bracket) ?? this.#tokens.length;
        // The bracket around the names in `for a in (b, c)` and `if (a)`.
        continue;
      }
      const isDone = this.#endsInCall(callee, bracket, from, aim, depth, files);
      if (typeof isDone === 'boolean') return isDone;
      aim = isDone ?? aim;
      from = this.#valueFrom(bracket - 1);
      to = this.#other.get(bracket) ?? this.#tokens.length;
    }
  }

  /** What a call does with a value, or, when its own value is made of it, what that is then. */
  #endsInCall(
    callee: string,
    bracket: number,
    from: number,
    aim: Aim,
    depth: number,
    files: Set<string>,
  ): boolean | 'handle' | undefined {
    const values = this.#values(bracket);
    const nth = values.findIndex(([a, b]) => a <= from && from <= b);
    const others = values.filter((_, n) => n !== nth);
    const isKnown = (value: [number, number] | undefined) =>
      value !== undefined && this.#fileOf(...value, depth + 1, files) === true;
    const last = callee.slice(callee.lastIndexOf('.') + 1);
    const receiver: [number, number] = [this.#valueFrom(bracket - 1), bracket - 3];

    // `write(...entry)` can give it the file as well as the text.
    if (WRITES_SECOND.test(callee) && values.some(([a]) => this.#mark(a) === '*')) return false;
    // One of the script itself, which takes the value in a way that is not known.
    if (this.#functions.has(callee) || this.#unclear.has(last)) return false;
    // `map(write, files)`.
    if (!/^(?:subn?|replace(?:All)?)$/.test(last) && others.some(([a]) => this.#isFunction(a)))
      return false;
    if (last === 'map' && others.some(([a, b]) => a < b && MAY_WRITE.test(this.#name(b) ?? '')))
      return false;
    const isAlone = () => this.#isAlone(receiver[0], this.#closes(bracket));
    if (RUNS_A_COMMAND.test(callee)) {
      const isUsed = this.#isOnlyUsed(bracket, aim, depth);
      // What `echo` prints can be read by the script.
      return isUsed === 'printed' ? (isAlone() ? true : undefined) : isUsed;
    }
    if (WRITES_SECOND.test(callee))
      return aim !== 'text' ? nth > 0 || this.#writes() : nth === 0 || isKnown(values[0]);
    if (PRINTS.test(callee)) {
      if (aim !== 'text') return true;
      const into = others.find(([a]) => this.#name(a) === 'file' && this.#mark(a + 1) === '=');
      if (this.#name(into?.[1] ?? -1) === 'stderr') return true;
      // `new Console(createWriteStream(name))` prints into a file.
      const isOwn = callee.includes('.') && this.#defs.has(this.#name(receiver[0]) ?? '');
      if (isOwn && this.#fileOf(...receiver, depth + 1, new Set()) === false) return false;
      const isPrinted = !into || this.#name(into[1]) === 'stdout';
      return isPrinted ? !this.#options.prints : isKnown([into[0] + 2, into[1]]);
    }
    if (last === 'add_argument') {
      const isValue = this.#mark(from - 1) === '=' && this.#name(from - 2) !== 'help';
      return aim === 'text' && !isValue;
    }
    if (COMPLAINS.test(callee)) return true;
    if (WRITES_ALL.test(callee)) return aim !== 'text' || isKnown(receiver);
    const file = others.find(([a]) => this.#mark(a + 1) !== '=');
    if (DUMPS.test(callee) && file) return aim !== 'text' ? nth === 0 : isKnown(file);
    if (OPENS.test(last)) {
      const mode = nth === 0 ? this.#modeOf(values, 1) : undefined;
      const isRead = last !== 'createWriteStream' && !this.#opensToWrite(mode);
      return aim === 'text' || nth > 0 || isRead || this.#writes();
    }
    if (COPIES.test(callee) && aim !== 'text')
      return values.length > 1 && (nth === 0 || this.#isFromElsewhere(values[0]));
    // `path.replace(other)` moves a file, `text.replace(a, b)` does not.
    if (last === 'replace' && aim !== 'text' && values.length === 1) return false;
    // `re.search(pattern, "text").group(1)` is a part of the text.
    if (aim === 'text' && nth > 0 && /^re\.(?:match|fullmatch|search|findall)$/.test(callee))
      return undefined;
    if (/^Promise\.\w+$/.test(callee)) return undefined;
    if (aim === 'text' && (COMPARES.test(callee) || LOOKS.test(callee)))
      return this.#looksElsewhere(from, receiver[0], this.#closes(bracket));
    if (COMPARES.test(callee)) return this.#compares(from, from, aim, files);
    if (TOUCHES.test(callee) || LOOKS.test(callee)) return true;
    if (ADDS.test(last) && callee.includes('.')) {
      const isDone = this.#isUnused(this.#name(receiver[0]) ?? '')
        ? aim !== 'text'
        : this.#endsInside(receiver[0], aim, depth, files);
      // `values.setdefault(a, b)` and `map.set(a, b)` also give it back.
      const isGiven = /^(?:set|setdefault|add)$/.test(last) && this.#mark(receiver[0] - 1) !== '>';
      return isDone && isGiven && !isAlone() ? undefined : isDone;
    }
    if (ASSIGNS.test(callee) && nth > 0) {
      const [into = -1] = values[0] ?? [];
      if (this.#mark(into) !== '{' && !this.#endsInside(into, aim, depth, files)) return false;
    }
    if (KEEPS.test(callee)) return undefined;
    if (aim === 'text') return false;
    // `settings = load(".env")` takes the name and nothing that could be written.
    return MAY_WRITE.test(last) || others.some(([a, b]) => this.#holdsText(a, b))
      ? false
      : 'handle';
  }

  /** Whether a value is a function of the script, or one that is written there. */
  #isFunction(at: number): boolean {
    const name = this.#name(at) ?? '';
    if (/^(?:lambda|function)$/.test(name)) return true;
    if (this.#functions.has(name)) return this.#mark(at + 1) !== '(';
    return this.#isArrow(this.#closes(name === 'async' ? at + 1 : at) + 1);
  }

  /** The mode of `open(name, mode)`, also as `open(name, encoding="utf-8", mode="w")`. */
  #modeOf(values: Array<[number, number]>, nth: number): [number, number] | undefined {
    const isMode = ([from]: [number, number]) =>
      this.#name(from) === 'mode' && this.#mark(from + 1) === '=';
    return values.find(isMode) ?? values[nth];
  }

  #holdsText(from: number, to: number): boolean {
    for (let i = from; i <= to; i += 1) if (this.#tokens[i]?.kind === 'string') return true;
    return false;
  }

  /** Remembers a name that others are compared with, unless those that are the same are left out. */
  #compares(from: number, to: number, aim: Aim, files: Set<string>): boolean {
    if (aim === 'text') return this.#looksElsewhere(from, this.#start(from), this.#end(from), to);
    if (!this.#leavesOut(from, to)) files.add(COMPARED);
    return true;
  }

  /** A text is looked for in another file, and not in the sensitive one. */
  #looksElsewhere(from: number, start: number, stop: number, to = from): boolean {
    let said = '';
    for (let i = from; i <= to; i += 1) said += this.#text(i) ?? '';
    const saysAValue = SAYS_A_VALUE.test(said);
    for (let i = start; i <= stop; i += 1) {
      if (i >= from && i <= to) continue;
      if (this.#options.isSensitive(this.#text(i) ?? '')) return !saysAValue;
      if (this.#mark(i - 1) === '.' || !this.#defs.has(this.#name(i) ?? '')) continue;
      const file = this.#fileOf(i, i, 0, new Set());
      if (file === false || (saysAValue && !file)) return false;
    }
    return true;
  }

  /** Whether nothing is done to a file whose name is the one that is asked for, as in `if name == ".env": continue`. */
  #leavesOut(from: number, to: number): boolean {
    let isNot = false;
    let start = from;
    let bracket = this.#around[from] ?? -1;
    for (; start > 0 && this.#first[start] !== start; start -= 1) {
      if (/^(?:if|elif|while|assert)$/.test(this.#name(start) ?? '')) break;
      isNot ||= this.#mark(start) === '!' || this.#name(start) === 'not';
      if (start <= bracket) bracket = this.#around[bracket] ?? -1;
    }
    for (let i = to + 1; i < to + 4; i += 1)
      isNot ||= this.#mark(i) === '!' || this.#name(i) === 'not';
    const isStatement = this.#js
      ? /^(?:if|while)$/.test(this.#name(start) ?? '')
      : this.#first[start] === start && /^(?:if|elif|while)$/.test(this.#name(start) ?? '');
    // `[name for name in names if name != ".env"]` and `names.filter((name) => name !== ".env")`.
    if (!isStatement) {
      // `"a" if name != ".env" else "b"` takes one of two values, and leaves nothing out.
      const last = this.#end(from);
      for (let i = to + 1; i <= last; i = this.#closes(i) + 1)
        if (this.#name(i) === 'else' || (this.#mark(i) === '?' && this.#mark(i + 1) !== '.'))
          return false;
      return isNot;
    }

    let stop = this.#js ? this.#closes(start + 1) : start;
    if (!this.#js)
      while (stop < this.#tokens.length && this.#mark(stop) !== ':') stop = this.#closes(stop) + 1;
    const isBlock = this.#mark(stop + 1) === '{';
    const next = isBlock ? stop + 2 : stop + 1;
    const end = this.#endOfBlock(start, stop, isBlock);
    const hasOther = /^(?:else|elif)$/.test(this.#name(isBlock ? end + 2 : end + 1) ?? '');
    if (isNot) {
      // What stands behind `if name != ".env": continue` is for that file.
      for (let i = next; i <= end; i += 1) {
        const isLeft = /^(?:continue|return|break|raise|throw|exit)$/.test(this.#name(i) ?? '');
        if (isLeft && this.#mark(i + 1) !== ':') return false;
      }
      return !hasOther;
    }
    let isSkipped = false;
    for (let i = next; i <= end; ) {
      isSkipped = this.#skipsAt(i);
      if (!isSkipped && !IS_IDLE.test(this.#name(i) ?? '')) return false;
      do i = this.#closes(i) + 1;
      while (i <= end && this.#first[i] !== i && this.#mark(i - 1) !== ';');
    }
    return isSkipped || hasOther;
  }

  /** Whether nothing more is done from here, and nothing is given back or done on the way out. */
  #skipsAt(i: number): boolean {
    const word = this.#name(i) ?? '';
    if (/^(?:sys|process)$/.test(word)) return this.#name(i + 2) === 'exit';
    if (word !== 'return') return SKIPS.test(word);
    const isLast = i + 1 >= this.#tokens.length || this.#first[i + 1] === i + 1;
    if (isLast || /^[;}]$/.test(this.#mark(i + 1) ?? '')) return true;
    return /^(?:None|null|undefined|[Tt]rue|[Ff]alse)$/.test(this.#name(i + 1) ?? '');
  }

  /** The last place of what is done for a condition that begins at `start` and ends at `stop`. */
  #endOfBlock(start: number, stop: number, isBlock: boolean): number {
    if (isBlock) return this.#closes(stop + 1) - 1;
    if (this.#js) {
      const end = this.#end(stop + 1);
      return this.#mark(end + 1) === ';' ? end + 1 : end;
    }
    return this.#last.get(start) ?? this.#tokens.length - 1;
  }

  /** A write that is known as one. */
  #writes(): false {
    this.#isWritten = true;
    return false;
  }

  /** A program that a script starts, which sets no text in the files that it is given. */
  #isOnlyUsed(bracket: number, aim: Aim, depth: number): boolean | 'printed' {
    const close = this.#other.get(bracket) ?? this.#tokens.length - 1;
    const said: string[] = [];
    let isIntoFile = false;
    for (let i = bracket; i <= close; i += 1) {
      const text = this.#text(i);
      if (text) said.push(text);
      const isNamed = /^[=:]$/.test(this.#mark(i + 1) ?? '');
      if (isNamed && /^(?:stdout|stdio)$/.test(this.#name(i) ?? ''))
        isIntoFile ||= this.#text(i + 2) === undefined && !this.#isPipe(i + 2);
    }
    const [program = '', ...rest] = said;
    if (isIntoFile) return false;
    if (aim === 'text') {
      if (said.some((text) => text.split(BETWEEN_WORDS).some(this.#options.isSensitive)))
        return false;
      const file = this.#fileOf(bracket + 1, close - 1, depth + 1, new Set());
      if (file === false) return false;
      if (ONLY_USES.test(program.split(' ')[0] ?? '')) return true;
      return file === true && 'printed';
    }
    if (ONLY_USES.test(program)) return true;
    if (!/^(?:cp|mv|install|ln)$/.test(program)) return false;
    const source = rest.find((text) => !text.startsWith('-')) ?? '';
    return this.#isNamedOnce(source);
  }

  /** Whether a command in a text, as in `$`echo ${a} > ${b}``, can write a sensitive file. */
  #mayWriteAsCommand(at: number): boolean {
    const text = this.#text(at) ?? '';
    if (text.split(BETWEEN_WORDS).some(this.#options.isSensitive)) return true;
    const token = this.#tokens[at];
    const hasHole = token?.kind === 'string' && token.parts.some((part) => 'hole' in part);
    return hasHole && />|\btee\b/.test(text) && this.#fileOf(at, at, 0, new Set()) !== true;
  }

  /** Whether the next mark or name stands right behind this one. */
  #touches(i: number): boolean {
    const [token, next] = [this.#tokens[i], this.#tokens[i + 1]];
    if (!token || token.kind === 'string' || !next) return false;
    // The place of a text is the one behind its quote.
    return token.from + token.text.length === next.from - (next.kind === 'string' ? 1 : 0);
  }

  /** Whether the script gives a value to something of that name, as in `{ size: 'a' }`. */
  #isKey(name: string): boolean {
    this.#keys ??= new Set(
      this.#tokens.flatMap((_, i) =>
        /^[:=]$/.test(this.#mark(i + 1) ?? '') ? (this.#name(i) ?? this.#text(i) ?? []) : [],
      ),
    );
    return this.#keys.has(name);
  }

  /** `subprocess.PIPE`, or one that is imported. */
  #isPipe(i: number): boolean {
    return /^(?:PIPE|DEVNULL|STDOUT)$/.test(
      this.#name(this.#mark(i + 1) === '.' ? i + 2 : i) ?? '',
    );
  }

  /** Whether a file that is copied is named only there, so the script did not write it. */
  #isFromElsewhere([from, to]: [number, number] = [0, -1]): boolean {
    return from === to && this.#isNamedOnce(this.#text(from) ?? '');
  }

  #isNamedOnce(name: string): boolean {
    if (name === '') return false;
    const last = name.slice(name.lastIndexOf('/') + 1);
    return this.#tokens.filter((_, i) => this.#text(i)?.includes(last)).length === 1;
  }

  /** Whether the mode of `open(name, mode)` is one that writes. */
  #opensToWrite([from, to]: [number, number] = [0, -1]): boolean {
    if (to < from) return false;
    const isNamed = this.#mark(from + 1) === '=';
    if (isNamed && this.#name(from) !== 'mode') return false;
    const mode = this.#text(to);
    return mode === undefined || /[wax+]/.test(mode);
  }

  #givenAt(from: number, isIt: (end: number) => boolean): Def[] {
    return (this.#given.get(from) ?? []).filter(({ to }) => isIt(to));
  }

  /** What becomes of the names that are given a value. */
  #endsOfAll(given: Def[], aim: Aim, depth: number, files: Set<string>): boolean {
    // Of the names in `for name, text in files` one can be there for nothing.
    const used = given.filter((def) => def.part || !this.#usesOf(def).next().done);
    return (
      given.length > 0 &&
      (used.length > 0 ? used : given).every((def) =>
        def.part
          ? this.#endsInside(def.at, aim, depth, files)
          : this.#endsOfName(def, aim, depth, files),
      )
    );
  }

  /** Where the values of the function are named around `from`, and where it begins. */
  #functionAround(from: number): { names: number; start: number } | undefined {
    if (!this.#js) {
      const { inside } = this.#blockOf(from);
      const names = this.#name(inside) === 'async' ? inside + 3 : inside + 2;
      return inside < 0 ? undefined : { names, start: inside };
    }
    const isArrow = this.#mark(from - 1) === '>' && this.#mark(from - 2) === '=';
    let body = isArrow ? from : (this.#around[from] ?? -1);
    for (; body >= 0; body = this.#around[body] ?? -1) {
      if (this.#mark(body - 1) === '>' && this.#mark(body - 2) === '=') {
        const names = this.#other.get(body - 3) ?? body - 3;
        return { names, start: this.#name(names - 1) === 'async' ? names - 1 : names };
      }
      if (this.#mark(body) !== '{' || this.#mark(body - 1) !== ')') continue;
      const names = this.#other.get(body - 1) ?? 0;
      const word = this.#name(names - 1) ?? '';
      if (word !== 'function' && CONTROLS.test(word)) continue;
      const start = word === 'function' ? names - 1 : names - 2;
      if (this.#name(start) !== 'function') return undefined;
      return { names, start: this.#name(start - 1) === 'async' ? start - 1 : start };
    }
    return undefined;
  }

  /** What becomes of what a function gives back. */
  #endsOfResult(from: number, aim: Aim, depth: number, files: Set<string>): boolean {
    const around = this.#functionAround(from);
    if (!around) return false;
    const own = [...this.#functions].find(([, at]) => at === around.names)?.[0];
    const bracket = this.#around[around.start] ?? -1;
    if (own === undefined) {
      if (!this.#js || this.#mark(bracket) !== '(') return false;
      const callee = this.#calleeOf(bracket);
      if (/\.(?:filter|some|every|find|findIndex|forEach|sort)$/.test(callee)) return true;
      if (this.#functions.has(callee)) {
        const values = this.#values(bracket);
        const start = values.find(([a, b]) => a <= from && from <= b)?.[0] ?? -1;
        return this.#endsOfCalled(this.#given.get(start), aim, depth, files);
      }
      if (!/\.(?:map|flatMap|then|from|replace(?:All)?)$/.test(callee)) return false;
      return this.#ends(this.#valueFrom(bracket - 1), this.#closes(bracket), aim, depth + 1, files);
    }
    if (this.#unclear.has(own)) return false;
    const call = this.#call;
    const isThis = call !== undefined && this.#name(call - 1) === own;
    const isNamed = (use: number) => this.#setting.has(use) || this.#functions.get(own) === use + 1;
    const uses = [...(this.#places.get(own) ?? []), ...(this.#places.get(`.${own}`) ?? [])];
    const calls = uses.filter((use) => !isNamed(use));
    return (
      calls.length > 0 &&
      this.#within(undefined, () =>
        calls.every(
          (use) =>
            (isThis && use + 1 !== call) ||
            (this.#mark(use + 1) === '(' &&
              this.#ends(use, this.#closes(use + 1), aim, depth + 1, files)),
        ),
      )
    );
  }

  /** What becomes of the values of a function that is given to one of the script, as `edit(f, (s) => s)`. */
  #endsOfCalled(given: Def[] | undefined, aim: Aim, depth: number, files: Set<string>): boolean {
    if (!given) return false;
    return given.every(({ name, at, call }) =>
      this.#within(call, () =>
        (this.#places.get(name) ?? []).every(
          (use) =>
            use === at ||
            this.#setting.has(use) ||
            !this.#reaches({ name, at, from: at, to: at, sets: false }, use) ||
            (this.#mark(use + 1) === '(' &&
              this.#ends(use, this.#closes(use + 1), aim, depth + 1, files)),
        ),
      ),
    );
  }

  /** A statement of its own, whose value nobody takes. */
  #isAlone(from: number, to: number): boolean {
    const before = this.#mark(from - 1);
    const begins =
      from === 0 ||
      this.#first[from] === from ||
      before === ';' ||
      (this.#js ? /^[{})]$/.test(before ?? '') : before === ':' && this.#around[from] === -1);
    const after = this.#mark(to + 1);
    const isLast = to + 1 >= this.#tokens.length || after === ';' || this.#first[to + 1] === to + 1;
    if (this.#js) {
      const isBlock = after === '}' && before !== '{';
      return (
        begins &&
        this.#mark(this.#around[from] ?? -1) !== '(' &&
        this.#mark(this.#around[from] ?? -1) !== '[' &&
        (isLast || isBlock)
      );
    }
    return begins && this.#around[from] === -1 && isLast;
  }

  /** The `lambda` whose names end at `i`. */
  #lambdaBefore(i: number): number | undefined {
    if (this.#js) return undefined;
    for (let k = i - 1; k >= 0 && this.#around[k] === this.#around[i]; k -= 1) {
      this.#work += 1;
      if (this.#name(k) === 'lambda') return k;
      if (this.#mark(k) === ':' || this.#first[k] === k) return undefined;
    }
    return undefined;
  }

  /** Whether the `in` at `i` is that of a loop. */
  #isInLoopHead(i: number): boolean {
    for (let k = i - 1; k >= 0 && this.#around[k] === this.#around[i]; k -= 1) {
      this.#work += 1;
      if (/^(?:for|if)$/.test(this.#name(k) ?? '')) return this.#name(k) === 'for';
      if (this.#first[k] === k) return false;
    }
    return false;
  }

  /** Whether the `:` at `i` is that of `a ? b : c`. */
  #isTernary(i: number): boolean {
    if (!this.#js) return false;
    for (let k = i - 1; k >= 0 && i - k < 200; k -= 1) {
      this.#work += 1;
      if (/^[)\]}]$/.test(this.#mark(k) ?? '')) k = this.#other.get(k) ?? k;
      else if (this.#mark(k) === '?') return true;
      else if (/^[;,([{]$/.test(this.#mark(k) ?? '')) return false;
    }
    return false;
  }
}
