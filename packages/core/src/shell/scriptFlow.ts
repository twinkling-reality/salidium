import type { ScriptLanguage, Token } from './scriptWrites.ts';

/**
 * Follows a value of a script through its variables, lists, loops and own functions to what is done
 * with it. Nothing is run. What cannot be followed counts as written to a sensitive file.
 */

/** Calls that only look at a file, or at a text. */
const LOOKS =
  /(?:^|\.)(?:exists(?:Sync)?|is_?(?:file|dir)|l?stat(?:Sync)?|access(?:Sync)?|getsize|getmtime|readFile(?:Sync)?|createReadStream|file_get_contents|load_dotenv|dotenv_values|loadEnvFile|read_env|starts_?with|ends_?with|includes|has|index_?of|index|count|fnmatch|ignore_patterns|match|fullmatch|search|findall|test|len|any|all|int|isinstance)$/i;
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
  /^set$|(?:^|\.)(?:(?:Pure|Posix)?Path|URL|fileURLToPath|join|joinpath|resolve|normalize|relative|abspath|expanduser|realpath|dirname|with_\w+|str|String|Set|Map|frozenset|dict|list|tuple|sorted|reversed|enumerate|entries|fromEntries|assign|keys|values|items|from|split|splitlines|r?strip|lstrip|trim(?:End|Start)?|lower|upper|toLowerCase|toUpperCase|filter|map|flatMap|flat|concat|slice|replace(?:All)?|g?sub|format|encode|decode|dedent|indent|stringify|dumps|parse|loads|safe_load|compile|zip|chain|next|pop|get|copy|deepcopy|r?glob|iglob|globSync|cwd|getcwd)$/;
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

const MAX_DEPTH = 24;
const MAX_WORK = 400_000;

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
}

/** A line of Python, or the code between two curly brackets. */
interface Block {
  /** Where the outermost loop around it begins, or -1. */
  loop: number;
  /** The function it stands in, by the place of its name, or -1. */
  inside: number;
}

type Aim = 'name' | 'text';
interface Ends {
  /** It ends in no sensitive file. */
  ok: boolean;
  /** The files that it is written into. */
  files: Set<string>;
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
  readonly #given = new Map<number, Def[]>();
  /** Places where a name is only set, or is the name of a value that a call is given. */
  readonly #setting = new Set<number>();
  /** Values that are set on something which the script never uses again. */
  readonly #unused = new Set<number>();
  readonly #functions = new Map<string, number>();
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
  #work = 0;

  constructor(
    source: string,
    tokens: readonly Token[],
    language: ScriptLanguage,
    options: FlowOptions,
  ) {
    this.#tokens = tokens;
    this.#js = language === 'javascript';
    this.#isOther = language === 'other';
    this.#options = options;
    this.#readBrackets();
    this.#readLines(source);
    this.#readBlocks();
    this.#readFunctions();
    this.#readDefs();
    this.#readScopes();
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
    return [...out];
  }

  /** The files that a text is written into, or nothing when it can be in a sensitive one. */
  filesOf(at: number): string[] | undefined {
    if (this.#isOther) return undefined;
    const { ok, files } = this.#ask(at, 'text');
    return ok ? [...files] : undefined;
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
    const token = this.#tokens[i];
    return token?.kind === 'mark' ? token.text : undefined;
  }

  #name(i: number): string | undefined {
    const token = this.#tokens[i];
    return token?.kind === 'name' ? token.text : undefined;
  }

  /** A text without gaps, or with a sign for each. */
  #text(i: number): string | undefined {
    const token = this.#tokens[i];
    if (token?.kind !== 'string') return undefined;
    return token.parts.map((part) => ('text' in part ? part.text : 'x')).join('');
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
    for (const [i, token] of this.#tokens.entries()) {
      if (token.kind !== 'name') continue;
      if (/^(?:def|function)$/.test(token.text) && this.#name(i + 1) && this.#mark(i + 2) === '(')
        this.#functions.set(this.#name(i + 1) ?? '', i + 2);
      if (this.#mark(i + 1) !== '=' || this.#mark(i + 2) === '=') continue;
      const at = this.#name(i + 2) === 'async' ? i + 3 : i + 2;
      const close = this.#other.get(at) ?? -1;
      if (this.#mark(at) === '(' && this.#mark(close + 1) === '=' && this.#mark(close + 2) === '>')
        this.#functions.set(token.text, at);
      if (this.#name(at) === 'function' && this.#mark(at + 1) === '(')
        this.#functions.set(token.text, at + 1);
    }
  }

  #scope(name: string | undefined, from: number, to: number): void {
    if (name === undefined) return;
    const list = this.#scopes.get(name);
    if (list) list.push([from, to]);
    else this.#scopes.set(name, [[from, to]]);
  }

  #readScopes(): void {
    if (!this.#js && ['global', 'nonlocal'].some((word) => this.#places.has(word))) return;
    for (const [i, token] of this.#tokens.entries()) {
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
    for (const [from, to] of this.#scopes.get(name) ?? [])
      if (from <= i && i <= to && from > inner) inner = from;
    return inner;
  }

  #define(def: Def): void {
    const list = this.#defs.get(def.name);
    if (list) list.push(def);
    else this.#defs.set(def.name, [def]);
    const given = this.#given.get(def.from);
    if (given) given.push(def);
    else this.#given.set(def.from, [def]);
  }

  #readDefs(): void {
    for (const [i, token] of this.#tokens.entries()) {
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
      if (HANDS_OVER.test(token.text) && next === '(') {
        const from = this.#valueFrom(i - 2);
        for (const at of this.#names(this.#mark(i + 2) === '(' ? i + 3 : i + 2, 3)) {
          this.#setting.add(at);
          this.#define({ name: this.#name(at) ?? '', at, from, to: i - 2, sets: false });
        }
      }
      if (this.#js && next === ':' && /^[{,]$/.test(this.#mark(i - 1) ?? '')) this.#setting.add(i);
      const names = this.#functions.get(token.text);
      if (names === undefined || next !== '(') continue;
      if (names === i + 1) {
        for (const [from] of this.#values(names)) this.#setting.add(from);
        continue;
      }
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

  /** `name = value`, `name: type = value`, `name += value` and `name.a['b'] = value`. */
  #readSet(i: number): void {
    const before = this.#mark(i - 1);
    if (/^[=!<>*-]$/.test(before ?? '') || /^[=>]$/.test(this.#mark(i + 1) ?? '')) return;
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
        if ([...this.#functions.values()].includes(bracket))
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
    const isOneOfMany = this.#mark(start - 1) === ',' || this.#mark(start - 1) === '*';
    if (isOneOfMany && this.#around[start] === -1) {
      // `a, b = value, other`.
      for (let k = start; k >= (this.#first[i] ?? 0); k -= 1)
        if (this.#name(k) !== undefined && this.#around[k] === -1) this.#defineAll(k, from);
    } else if (start === end) {
      this.#setting.add(end);
      this.#define({ name, at: end, from, to, sets: !adds && this.#isAlways(end) });
      // The field of a class, which is asked for behind a point.
      if (this.#places.has('class') && this.#places.has(`.${name}`))
        this.#define({ name: `.${name}`, at: end, from, to, sets: false });
    } else if (/^(?:self|this)$/.test(name) && this.#mark(start + 1) === '.')
      this.#define({ name: `.${this.#name(start + 2)}`, at: start, from, to, sets: false });
    else if (!/^(?:process|os|module)$/.test(name)) {
      this.#setting.add(start);
      if (this.#isUnused(name)) this.#unused.add(from);
      else this.#define({ name, at: start, from, to, sets: false });
    }
  }

  #isUnused(name: string): boolean {
    return (this.#places.get(name)?.length ?? 0) < 2 && !this.#places.has(`.${name}`);
  }

  /** Gives a name every value of a line. */
  #defineAll(at: number, start: number): void {
    this.#setting.add(at);
    for (let from = start; ; ) {
      const to = this.#end(from);
      this.#define({ name: this.#name(at) ?? '', at, from, to, sets: false });
      if (this.#mark(to + 1) !== ',') return;
      from = to + 2;
    }
  }

  /** `for name, other in values`, also in a list, and `for (const [name] of values)`. */
  #readLoop(i: number): void {
    let k = i - 1;
    const names: number[] = [];
    for (; k >= 0 && i - k < 14; k -= 1) {
      const word = this.#name(k);
      if (word === 'for') break;
      if (word === undefined ? !/^[,()[\]]$/.test(this.#mark(k) ?? '') : CONSTANT.test(word))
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
    if (this.#scopeOf(def.name, def.at) !== this.#scopeOf(def.name, use)) return false;
    if (this.#isSetInLoop(def, use)) return false;
    const [here, there] = [this.#blockOf(def.at), this.#blockOf(use)];
    if (here.inside !== there.inside) return true;
    if (use <= def.at) {
      // `[open(name, "w") for name in names]`.
      const bracket = this.#around[def.at] ?? -1;
      return (bracket >= 0 && bracket < use) || (here.loop >= 0 && here.loop <= use);
    }
    // `s = s + 'a'` reads what it had before.
    return !(this.#defs.get(def.name) ?? []).some(
      (other) => other !== def && other.to < use && this.#isOver(def.at, other),
    );
  }

  /** Whether a loop within which `use` stands gives the name another value. */
  #isSetInLoop(def: Def, use: number): boolean {
    return (this.#defs.get(def.name) ?? []).some(
      ({ at, to, until = -1 }) => at !== def.at && def.at < at && to < use && use <= until,
    );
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
        const word = this.#name(bracket - 1);
        const isCalled = word !== undefined && !CONSTANT.test(word) && !BEGINS.test(word);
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
      if (this.#work > MAX_WORK) return undefined;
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
        if (/\*(?!.*\.\w+$)/.test(text)) known = undefined;
        if (known) files.add(text);
        continue;
      }
      const name = token?.kind === 'name' ? token.text : undefined;
      // One of two values, of which the first is not known.
      if (/^(?:or|else)$/.test(name ?? '') || /^[|?:]$/.test(this.#mark(i) ?? ''))
        isOpen ||= known === undefined && this.#mark(i + 1) !== '.';
      if (name === undefined || CONSTANT.test(name) || this.#mark(i + 1) === '=') continue;
      const isCall = this.#mark(i + 1) === '(';
      if (this.#mark(i - 1) === '.') {
        if (!isCall) {
          const own = this.#defs.has(`.${name}`)
            ? this.#fileOfName(`.${name}`, i, depth, files)
            : known;
          if (own === false) return false;
          known = own;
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
      else if (isCall && !KEEPS.test(name)) {
        // What a function of the script gives back is not looked at.
        const close = this.#closes(i + 1);
        if (this.#fileOf(i + 2, close - 1, depth + 1, files) === false) return false;
        known = undefined;
        i = close;
      }
    }
    return isOpen ? undefined : known;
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
    const key = `${aim} ${def.name} ${def.at} ${this.#call}`;
    const before = this.#known.get(key);
    if (before) {
      this.#isCycle = true;
      for (const file of before.files) files.add(file);
      return before.ok;
    }
    const ends: Ends = { ok: true, files: new Set() };
    this.#known.set(key, ends);
    this.#asked.push(key);
    let isUsed = def.call !== undefined || def.until !== undefined;
    for (const use of this.#places.get(def.name) ?? []) {
      if (this.#setting.has(use) || use === def.at) continue;
      if (!this.#reaches(def, use)) continue;
      isUsed = true;
      if (this.#ends(use, use, aim, depth + 1, ends.files)) continue;
      ends.ok = false;
      break;
    }
    // A value that seems to be used nowhere is used in a way that is not known.
    ends.ok &&= isUsed || this.#isUnused(def.name);
    for (const file of ends.files) files.add(file);
    return ends.ok;
  }

  /** Whether the value that stands from `from` to `to` ends in no sensitive file. */
  #ends(start: number, stop: number, aim: Aim, depth: number, files: Set<string>): boolean {
    let from = this.#mark(start - 1) === '.' ? this.#valueFrom(start) : start;
    let to = stop;
    for (;;) {
      this.#work += 1;
      if (depth > MAX_DEPTH || this.#work > MAX_WORK) return false;
      // What is asked of the value.
      const point = this.#mark(to + 1) === '?' && this.#mark(to + 2) === '.' ? to + 2 : to + 1;
      const asked = this.#mark(point) === '.' ? this.#name(point + 1) : undefined;
      if (asked !== undefined) {
        const bracket = this.#mark(point + 2) === '(' ? point + 2 : undefined;
        if (bracket !== undefined && HANDS_OVER.test(asked)) {
          if (!this.#isGiven(from, aim, depth, files)) return false;
          to = this.#closes(bracket);
          continue;
        }
        if (ASKED.test(asked)) return this.#compares(from, to, aim, files);
        if (aim === 'name' && ASKED_OF_A_FILE.test(asked)) return true;
        if (bracket === undefined) {
          to = point + 1;
          continue;
        }
        // What is added to it is followed from there.
        if (ADDS.test(asked)) return true;
        if (asked === 'open' && aim === 'name')
          return !this.#opensToWrite(this.#values(bracket)[0]) || this.#writes();
        if (WRITES_ALL.test(`.${asked}`) || /^(?:save|dump|to_\w+)$/.test(asked)) {
          if (aim === 'name') return this.#writes();
          const [value] = this.#values(bracket);
          return value !== undefined && this.#fileOf(...value, depth + 1, files) === true;
        }
        if (aim === 'name' && COPIES.test(asked)) return false;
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
      if (before === '=' && /^[=!<>]$/.test(this.#mark(from - 2) ?? ''))
        return this.#compares(from, to, aim, files);
      const isPart = /^[+/%*|&?:-]$/;
      const goesOn = isPart.test(behind ?? '') && !(behind === ':' && !this.#isTernary(to + 1));
      const cameFrom = isPart.test(before ?? '') && !(before === ':' && !this.#isTernary(from - 1));
      if (
        goesOn ||
        cameFrom ||
        /^(?:else|or|and|new|await)$/.test(word) ||
        /^(?:if|or|and)$/.test(wordBehind)
      ) {
        const [first, last] = [this.#start(from), this.#end(from)];
        if (first === from && last <= to) return false;
        from = first;
        to = Math.max(to, last);
        continue;
      }
      if (this.#given.has(from)) {
        const isLoop = word === 'in' || word === 'of';
        const given = this.#isGiven(from, aim, depth, files);
        if (!isLoop || !given || this.#around[from] === -1) return given;
        return given;
      }
      if (word === 'in')
        return !this.#isInLoopHead(from - 1) && this.#compares(from, to, aim, files);
      if (word === 'case' && !this.#isLeftOut(to + 2)) files.add(COMPARED);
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
        return aim === 'name' && this.#unused.has(from);

      const bracket = this.#around[from] ?? -1;
      if (bracket < 0) return this.#name(this.#first[from] ?? 0) === 'assert';
      const callee = this.#mark(bracket) === '(' ? this.#calleeOf(bracket) : '';
      if (callee === '') {
        // `write(name)(text)`.
        if (this.#mark(bracket) === '(' && /^[)\]]$/.test(this.#mark(bracket - 1) ?? ''))
          return false;
        from = bracket;
        to = this.#other.get(bracket) ?? this.#tokens.length;
        // The bracket around the names in `for a in (b, c)` and `if (a)`.
        continue;
      }
      const isDone = this.#endsInCall(callee, bracket, from, aim, depth, files);
      if (isDone !== undefined) return isDone;
      from = this.#valueFrom(bracket - 1);
      to = this.#other.get(bracket) ?? this.#tokens.length;
    }
  }

  /** What a call does with a value, or nothing when its own value is made of it. */
  #endsInCall(
    callee: string,
    bracket: number,
    from: number,
    aim: Aim,
    depth: number,
    files: Set<string>,
  ): boolean | undefined {
    const values = this.#values(bracket);
    const nth = values.findIndex(([a, b]) => a <= from && from <= b);
    const others = values.filter((_, n) => n !== nth);
    const isKnown = (value: [number, number] | undefined) =>
      value !== undefined && this.#fileOf(...value, depth + 1, files) === true;
    const last = callee.slice(callee.lastIndexOf('.') + 1);
    const receiver: [number, number] = [this.#valueFrom(bracket - 1), bracket - 3];

    // One of the script itself, which takes the value in a way that is not known.
    if (this.#functions.has(callee)) return false;
    if (RUNS_A_COMMAND.test(callee)) return this.#isOnlyUsed(bracket, aim, depth);
    if (WRITES_SECOND.test(callee))
      return aim === 'name' ? nth > 0 || this.#writes() : nth === 0 || isKnown(values[0]);
    if (PRINTS.test(callee)) {
      if (aim === 'name') return true;
      const into = others.find(([a]) => this.#name(a) === 'file' && this.#mark(a + 1) === '=');
      return into ? isKnown([into[0] + 2, into[1]]) : !this.#options.prints;
    }
    if (COMPLAINS.test(callee) || last === 'add_argument')
      return aim === 'text' || last !== 'add_argument';
    if (WRITES_ALL.test(callee)) return aim === 'name' || isKnown(receiver);
    const file = others.find(([a]) => this.#mark(a + 1) !== '=');
    if (DUMPS.test(callee) && file) return aim === 'name' ? nth === 0 : isKnown(file);
    if (OPENS.test(last)) {
      const mode = nth === 0 ? values[1] : undefined;
      const isRead = last !== 'createWriteStream' && !this.#opensToWrite(mode);
      return aim === 'text' || nth > 0 || isRead || this.#writes();
    }
    if (COPIES.test(callee) && aim === 'name')
      return values.length > 1 && (nth === 0 || this.#isFromElsewhere(values[0]));
    // `path.replace(other)` moves a file, `text.replace(a, b)` does not.
    if (last === 'replace' && aim === 'name' && values.length === 1) return false;
    if (COMPARES.test(callee)) return this.#compares(from, from, aim, files);
    if (TOUCHES.test(callee) || LOOKS.test(callee)) return true;
    if (ADDS.test(last) && callee.includes('.')) {
      const name = this.#name(receiver[0]);
      if (name === undefined) return false;
      if (this.#isUnused(name)) return aim === 'name';
      // What becomes of the list it is added to, from where that was made.
      const made = (this.#defs.get(name) ?? []).filter((def) => this.#reaches(def, receiver[0]));
      const at = Math.max(this.#scopeOf(name, receiver[0]), -1);
      if (made.length === 0) made.push({ name, at, from: at, to: at, sets: false });
      return made.every((def) => this.#endsOfName(def, aim, depth, files));
    }
    if (KEEPS.test(callee)) return undefined;
    if (aim === 'text') return false;
    // `settings = load(".env")` takes the name and nothing that could be written.
    return MAY_WRITE.test(last) || others.some(([a, b]) => this.#holdsText(a, b))
      ? false
      : undefined;
  }

  #holdsText(from: number, to: number): boolean {
    for (let i = from; i <= to; i += 1) if (this.#tokens[i]?.kind === 'string') return true;
    return false;
  }

  /** Remembers a name that others are compared with, unless those that are the same are left out. */
  #compares(from: number, to: number, aim: Aim, files: Set<string>): true {
    if (aim === 'text') return true;
    let isNot = false;
    let [start, stop] = [from, to];
    for (; start > 0 && this.#first[start] !== start; start -= 1) {
      if (/^(?:if|elif|while)$/.test(this.#name(start) ?? '')) break;
      isNot ||= this.#mark(start) === '!' || this.#name(start) === 'not';
    }
    // The `:` or the bracket behind which that is done.
    const bracket = this.#js ? this.#closes(start + 1) : this.#tokens.length;
    while (stop < bracket && this.#first[stop + 1] !== stop + 1 && this.#mark(stop) !== ':') {
      stop += 1;
      if (stop - to < 3) isNot ||= this.#mark(stop) === '!' || this.#name(stop) === 'not';
    }
    const next = this.#mark(stop + 1) === '{' ? stop + 2 : stop + 1;
    if (isNot ? SKIPS.test(this.#name(next) ?? '') : !this.#isLeftOut(next)) files.add(COMPARED);
    return true;
  }

  #isLeftOut(i: number): boolean {
    const word = this.#name(i) ?? '';
    return SKIPS.test(word) || IS_IDLE.test(word);
  }

  /** A write that is known as one. */
  #writes(): false {
    this.#isWritten = true;
    return false;
  }

  /** A program that a script starts, which sets no text in the files that it is given. */
  #isOnlyUsed(bracket: number, aim: Aim, depth: number): boolean {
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
      return file !== false && (file === true || ONLY_USES.test(program.split(' ')[0] ?? ''));
    }
    if (ONLY_USES.test(program)) return true;
    if (!/^(?:cp|mv|install|ln)$/.test(program)) return false;
    const source = rest.find((text) => !text.startsWith('-')) ?? '';
    return this.#isNamedOnce(source);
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

  /** What becomes of the names that are given the value which begins at `from`. */
  #isGiven(from: number, aim: Aim, depth: number, files: Set<string>): boolean {
    const given = this.#given.get(from) ?? [];
    return given.length > 0 && given.every((def) => this.#endsOfName(def, aim, depth, files));
  }

  /** What becomes of what a function gives back. */
  #endsOfResult(from: number, aim: Aim, depth: number, files: Set<string>): boolean {
    const bracket = this.#around[from] ?? -1;
    if (this.#mark(from - 1) === '>' && this.#mark(bracket) === '(') {
      const callee = this.#calleeOf(bracket);
      if (/\.(?:filter|some|every|find|findIndex|forEach|sort)$/.test(callee)) return true;
      if (this.#functions.has(callee)) {
        const start = this.#values(bracket).find(([a, b]) => a <= from && from <= b)?.[0] ?? -1;
        return this.#endsOfCalled(this.#given.get(start), aim, depth, files);
      }
      if (!/\.(?:map|flatMap|then)$/.test(callee)) return false;
      return this.#ends(this.#valueFrom(bracket - 1), this.#closes(bracket), aim, depth + 1, files);
    }
    let own: string | undefined;
    for (const [name, at] of this.#functions) {
      const close = this.#closes(at);
      const body = this.#js
        ? this.#closes(this.#mark(close + 1) === '=' ? close + 3 : close + 1)
        : -1;
      const isIn = this.#js
        ? close < from && from <= this.#end(Math.max(close + 1, body))
        : this.#blockOf(from).inside === at - 2;
      if (isIn) own = name;
    }
    if (own === undefined) return false;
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
