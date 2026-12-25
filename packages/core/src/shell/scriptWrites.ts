/**
 * Which files a script changes, read from its text: the names it holds as strings, when it writes at
 * all. Python and JavaScript in full, Ruby and Perl as far as they look alike. Nothing is run.
 */

import { spend } from './readingSteps.ts';
import { type FileUse, type FlowOptions, ScriptFlow } from './scriptFlow.ts';

export type ScriptLanguage = 'python' | 'javascript' | 'other';

export interface ScriptWrites {
  /** Names as the script spells them. One may hold `*`. */
  paths: string[];
  /** The script writes, and not every name it writes to can be read. */
  unknown: boolean;
}

const WRITES =
  /\bwrite_text\b|\bwrite_bytes\b|\bopen\s*\([^()\n]*(?:\([^()\n]*\)[^()\n]*)?,\s*(?:mode\s*=\s*)?['"][rbt]*[wax+][rwbt+]*['"]|\.open\s*\(\s*['"][wax]|\bshutil\.(?:copy|move|rmtree)|\bos\.(?:remove|rename|replace|unlink)\b|\.unlink\s*\(|\bfileinput\b|\b(?:writeFile|appendFile|copyFile|outputFile|rename|unlink|rm)(?:Sync)?(?:\s*[(:]|\s+as\b)|\bcreateWriteStream\b|\bBun\.write\b|\bFile\.(?:write|delete|rename)\b/;
/** Ways a script finds names on the disk, which its text cannot tell. */
const SEARCHES = /\b(?:r?glob|globSync|walk|scandir|listdir|iterdir|readdir(?:Sync)?)\s*\(/;

/** Longest script read, and most values one expression may stand for. */
const MAX_SCRIPT = 200_000;
const MAX_VALUES = 200;
const MAX_NAME = 1000;
/** Words and points in the name of a function. */
const MAX_PARTS = 100;
const MAX_HOLE = 2000;
/** How deep texts within the values of a text are read. */
const MAX_DEPTH = 6;
/** The most words and marks of a type. */
const MAX_TYPE = 200;

type Part = { text: string } | { hole: string };
export type Token =
  | { kind: 'string'; parts: Part[]; from: number; to: number; closed: boolean }
  | { kind: 'name'; text: string; from: number }
  | { kind: 'mark'; text: string; from: number };

const IDENTIFIER = /[A-Za-z_$][\w$]*/y;

function tokenize(source: string, language: ScriptLanguage): Token[] {
  const out: Token[] = [];
  const js = language === 'javascript';
  let at = 0;
  while (at < source.length) {
    const char = source[at] ?? '';
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    // In Perl `$#names` and `s#a#b#` are no comments.
    const remark = char === '#' && (language === 'python' || /^\s?$/.test(source[at - 1] ?? ''));
    if ((!js && remark) || (js && char === '/' && source[at + 1] === '/')) {
      const end = source.indexOf('\n', at);
      at = end < 0 ? source.length : end;
      continue;
    }
    if (js && char === '/' && source[at + 1] === '*') {
      const end = source.indexOf('*/', at + 2);
      at = end < 0 ? source.length : end + 2;
      continue;
    }
    if (js && char === '/') {
      const before = out.at(-1);
      const divides =
        before !== undefined &&
        (before.kind !== 'mark' || before.text === ')' || before.text === ']');
      const end = divides ? at + 1 : regexEnd(source, at);
      if (!divides) out.push({ kind: 'mark', text: '/regex/', from: at });
      else out.push({ kind: 'mark', text: '/', from: at });
      at = end;
      continue;
    }
    if (char === '"' || char === "'" || (js && char === '`')) {
      const prefix = out.at(-1);
      const prefixed =
        !js &&
        prefix?.kind === 'name' &&
        /^[rbuf]{1,2}$/i.test(prefix.text) &&
        /\w/.test(source[at - 1] ?? '');
      const format = js ? char === '`' : prefixed && /f/i.test(prefix.text);
      const raw = prefixed && /r/i.test(prefix.text);
      if (prefixed) out.pop();
      const { end, ...read } = readString(source, at, { js, format, raw });
      out.push({ kind: 'string', ...read });
      at = end;
      continue;
    }
    IDENTIFIER.lastIndex = at;
    const name = IDENTIFIER.exec(source)?.[0];
    if (name) {
      out.push({ kind: 'name', text: name, from: at });
      at += name.length;
      continue;
    }
    out.push({ kind: 'mark', text: char, from: at });
    at += 1;
  }
  return out;
}

function regexEnd(source: string, start: number): number {
  let inSet = false;
  const limit = Math.min(source.length, start + 2000);
  for (let at = start + 1; at < limit; at += 1) {
    const char = source[at];
    if (char === '\n') return start + 1;
    if (char === '\\') at += 1;
    else if (char === '[') inSet = true;
    else if (char === ']') inSet = false;
    else if (char === '/' && !inSet) return at + 1;
  }
  return start + 1;
}

/** Where the curly bracket stands that ends a value in a text, which can hold texts of its own. */
function holeEnd(
  source: string,
  start: number,
  js: boolean,
  { most, depth: around }: { most: number; depth: number },
): number | undefined {
  if (around > MAX_DEPTH) return undefined;
  const limit = Math.min(most, start + MAX_HOLE);
  let depth = 0;
  for (let at = start; at < limit; at += 1) {
    const char = source[at] ?? '';
    if (char === '{') depth += 1;
    else if (char === '}') {
      if (depth === 0) return at;
      depth -= 1;
    } else if (js && /["'`]/.test(char)) {
      const { closed, end } = readString(
        source,
        at,
        { js, format: char === '`', raw: false },
        { most: limit, depth: around + 1 },
      );
      if (!closed) return undefined;
      at = end - 1;
    }
  }
  return undefined;
}

function readString(
  source: string,
  start: number,
  { js, format, raw }: { js: boolean; format: boolean; raw: boolean },
  { most, depth } = { most: source.length, depth: 0 },
): { parts: Part[]; from: number; to: number; closed: boolean; end: number } {
  const quote = source[start] ?? '';
  const close = !js && source.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
  const lines = close.length === 3 || quote === '`';
  const parts: Part[] = [];
  let text = '';
  let at = start + close.length;
  while (at < most && !source.startsWith(close, at)) {
    const char = source[at] ?? '';
    if (char === '\n' && !lines) break;
    if (char === '\\' && !raw) {
      const next = source[at + 1] ?? '';
      text += next === 'n' ? '\n' : next === 't' ? '\t' : next;
      at += 2;
      continue;
    }
    const opens = js ? '${' : '{';
    if (format && source.startsWith(opens, at)) {
      if (!js && source[at + 1] === '{') {
        text += '{';
        at += 2;
        continue;
      }
      const end = holeEnd(source, at + opens.length, js, { most, depth });
      if (end === undefined) break;
      parts.push({ text }, { hole: source.slice(at + opens.length, end).trim() });
      text = '';
      at = end + 1;
      continue;
    }
    text += char;
    at += 1;
  }
  parts.push({ text });
  const to = Math.min(most, at);
  const closed = source.startsWith(close, to);
  const end = to + (closed ? close.length : 0);
  return { parts, from: start + close.length, to, closed, end };
}

/** What an expression can stand for. `gaps`: a part of it cannot be read, and is a `*` here. */
interface Value {
  texts: string[];
  gaps: boolean;
  end: number;
  /** The first value of each inner list. */
  heads?: string[];
  list?: true;
  /** It is a name alone, whose value was looked at where it was set. */
  bare?: true;
}

const GAP = String.fromCharCode(0xe000);

function combine(left: string[], right: string[], between = ''): string[] {
  const out: string[] = [];
  for (const a of left)
    for (const b of right) {
      if (out.length >= MAX_VALUES) return out;
      if (a.length + b.length < MAX_NAME) out.push(a + between + b);
    }
  return out;
}

class Reader {
  readonly #tokens: Token[];
  readonly names = new Map<string, string[]>();
  /** Values that stand in a longer name, as `a.js` in `src/${file}`. */
  readonly within = new Set<string>();
  #work = 0;

  constructor(tokens: Token[]) {
    this.#tokens = tokens;
  }

  mark(at: number): string | undefined {
    const token = this.#tokens[at];
    return token?.kind === 'mark' ? token.text : undefined;
  }

  name(at: number): string | undefined {
    const token = this.#tokens[at];
    return token?.kind === 'name' ? token.text : undefined;
  }

  /** The name a call at `at` ends in, as `join` for `os.path.join(`, and where its brackets open. */
  call(at: number): { name: string; open: number } | undefined {
    let i = at;
    let name = this.name(i);
    while (name !== undefined && this.mark(i + 1) === '.' && this.name(i + 2) !== undefined) {
      // No name of a function is that long, and each part of it would be read again.
      if (i - at > MAX_PARTS) return undefined;
      i += 2;
      name = this.name(i);
    }
    return name !== undefined && this.mark(i + 1) === '(' ? { name, open: i + 1 } : undefined;
  }

  #one(at: number, depth: number): Value | undefined {
    const token = this.#tokens[at];
    if (!token || depth > 6 || this.spent()) return undefined;
    if (token.kind === 'string') {
      let texts = [''];
      let gaps = false;
      for (const part of token.parts) {
        const values = 'text' in part ? [part.text] : this.names.get(part.hole);
        if (!values) gaps = true;
        else if ('hole' in part && token.parts.length > 1)
          for (const v of values) this.within.add(v);
        texts = combine(texts, values ?? [GAP]);
      }
      // `'a b c'.split()` is a list of names.
      if (this.mark(at + 1) === '.' && this.name(at + 2) === 'split' && this.mark(at + 3) === '(') {
        let end = at + 4;
        while (end < at + 8 && this.mark(end) !== ')') end += 1;
        return {
          texts: texts.flatMap((t) => t.split(/[\s,]+/).filter(Boolean)),
          gaps,
          end: end + 1,
        };
      }
      return { texts, gaps, end: at + 1 };
    }
    if (token.kind === 'mark') return this.#many(at, token.text, depth);
    const call = this.call(at);
    if (call && /^(?:join|resolve|Path|PurePath|PosixPath|str|URL)$/.test(call.name)) {
      let texts: string[] | undefined;
      let gaps = false;
      let i = call.open + 1;
      while (this.mark(i) !== ')') {
        const value = this.read(i, depth + 1);
        const known = value ? value.texts : this.name(i) !== undefined ? [GAP] : undefined;
        if (!known) return undefined;
        if (!value) gaps = true;
        gaps ||= value?.gaps ?? false;
        if (value?.bare && (texts || this.mark(value.end) === ','))
          for (const text of value.texts) this.within.add(text);
        texts = texts ? combine(texts, known, '/') : known;
        i = value ? value.end : i + 1;
        while (!value && this.mark(i) === '.' && this.name(i + 1) !== undefined) i += 2;
        if (this.mark(i) === ',') i += 1;
        else if (this.mark(i) !== ')') return undefined;
      }
      return texts && { texts, gaps, end: i + 1 };
    }
    // The names of a set of values, however the script walks through them.
    if (
      call &&
      /^(?:entries|keys|sorted|enumerate|list|set|tuple|reversed|Set|from)$/.test(call.name)
    ) {
      const inner = this.read(call.open + 1, depth + 1);
      if (inner && this.mark(inner.end) === ')')
        return { ...inner, end: inner.end + 1, list: true };
    }
    if (call && /^(?:cwd|getcwd)$/.test(call.name) && this.mark(call.open + 1) === ')')
      return { texts: ['.'], gaps: false, end: call.open + 2, bare: true };
    const known = this.names.get(token.text);
    if (known && this.mark(at + 1) === '.' && /^(?:items|keys)$/.test(this.name(at + 2) ?? ''))
      return { texts: known, gaps: false, end: at + 5, list: true };
    // An attribute or a call of a known name is another value.
    if (!known || this.mark(at + 1) === '.' || this.mark(at + 1) === '(') return undefined;
    return { texts: known, gaps: known.some((t) => t.includes(GAP)), end: at + 1, bare: true };
  }

  /** `[a, b]`, `(a, b)` and the keys of `{ a: 1, b: 2 }`. Of `[[a, 1], [b, 2]]` also the first ones. */
  #many(at: number, open: string, depth: number): Value | undefined {
    const close = open === '[' ? ']' : open === '(' ? ')' : open === '{' ? '}' : undefined;
    if (!close) return undefined;
    const texts: string[] = [];
    const heads: string[] = [];
    let gaps = false;
    let count = 0;
    let i = at + 1;
    while (this.mark(i) !== close) {
      if (i >= this.#tokens.length || this.spent()) return undefined;
      const key = open === '{' ? this.name(i) : undefined;
      const value =
        key !== undefined && this.mark(i + 1) === ':'
          ? { texts: [key], gaps: false, end: i + 1 }
          : this.read(i, depth + 1);
      if (value && texts.length < MAX_VALUES) {
        texts.push(...value.texts);
        heads.push(...('list' in value && value.list ? value.texts.slice(0, 1) : value.texts));
        gaps ||= value.gaps;
      } else gaps = true;
      count += 1;
      i = this.#next(value ? value.end : i, close);
      if (this.mark(i) === ',') i += 1;
    }
    if (open === '(' && count === 1) return { texts, gaps, end: i + 1 };
    return { texts, heads, gaps, end: i + 1, list: true };
  }

  /** The next comma or closing bracket on this level. */
  #next(from: number, close: string): number {
    let depth = 0;
    for (let i = from; i < this.#tokens.length && !this.spent(); i += 1) {
      const mark = this.mark(i);
      if (depth === 0 && (mark === ',' || mark === close)) return i;
      if (mark === '(' || mark === '[' || mark === '{') depth += 1;
      else if (mark === ')' || mark === ']' || mark === '}') depth -= 1;
    }
    return this.#tokens.length;
  }

  /** Counts the work, so a script made to be hard to read takes no longer than a long one. */
  spent(): boolean {
    spend(1);
    this.#work += 1;
    return this.#work > this.#tokens.length * 10 + 2000;
  }

  /** The expression at `at`: strings, names and paths, put together with `+` or `/`. */
  read(at: number, depth = 0): Value | undefined {
    let value = this.#one(at, depth);
    while (value) {
      const mark = this.mark(value.end);
      if (mark !== '+' && mark !== '/') return value;
      const next = this.#one(value.end + 1, depth);
      const name = this.name(value.end + 1);
      for (const part of [value, next])
        if (part?.bare) for (const t of part.texts) this.within.add(t);
      if (!next && name === undefined) return value;
      value = {
        texts: combine(value.texts, next ? next.texts : [GAP], mark === '/' ? '/' : ''),
        gaps: value.gaps || !next || next.gaps,
        end: next ? next.end : value.end + 2,
      };
    }
    return undefined;
  }
}

const EXTENSION =
  /\.(?:[cm]?[jt]sx?|json[c5l]?|md|mdx|txt|rst|ya?ml|toml|ini|cfg|conf|lock|css|s[ac]ss|less|html?|svg|xml|vue|svelte|astro|py|pyi|rb|erb|rs|go|mod|sum|java|kts?|gradle|swift|m|mm|h|hpp|c|cc|cpp|cs|php|pl|pm|lua|r|jl|ex|exs|erl|hs|scala|clj|dart|sh|bash|zsh|fish|ps1|bat|sql|graphql|gql|proto|prisma|tf|env|csv|tsv|po|pot|snap|patch|diff|plist|ipynb|tex|properties|example|gitignore)$/i;
const PLAIN_NAMES =
  /(?:^|\/)(?:Dockerfile|Makefile|Gemfile|Rakefile|Procfile|LICENSE|README|CHANGELOG|\.[a-z]+(?:ignore|rc|attributes))$/;

/** Whether a string is the name of a file, and not a sentence, an address, a type or a key. */
export function looksLikeFile(text: string): boolean {
  if (text.length > 300 || /[\s<>|"'`;(){}=\\,]|:\/\/|^[*.]+\w*$/.test(text)) return false;
  if (/^\.\w+$/.test(text)) return PLAIN_NAMES.test(text);
  if (/^(?:application|text|image|audio|video|font)\/[\w.+-]+$/.test(text)) return false;
  return EXTENSION.test(text) || PLAIN_NAMES.test(text);
}

const LETTERS = '(?:[-_.@\\d]{0,2}[A-Z]?[a-z])+\\d{0,3}|[A-Z]{1,4}|\\.{1,2}';
const FOLDER = new RegExp(`^(?:~|\\$\\w+)?/?(?:(?:${LETTERS})/)+(?:${LETTERS})?$`);

/** Whether a text is the name of a file or a folder, or a list of files. */
export function namesFiles(text: string): boolean {
  const plain = text.trim().replace(/\$?\{[^{}]*\}|\*/g, 'x');
  if (plain.split(/[\s,]+/).every(looksLikeFile) || FOLDER.test(plain)) return true;
  return (
    /^[\w .@/+~-]+$/.test(plain) && plain.includes('/') && looksLikeFile(plain.replace(/ /g, ''))
  );
}

const READING =
  /^(?:open|readFile|readFileSync|require|import|exists|existsSync|isfile|stat|statSync|getsize|load|parse|loads|print|log|run|Popen|execSync|execFileSync|spawnSync|check_output|check_call|call|system|createReadStream|createRequire|Error|ok|equal|assert)$/;

export function scriptWrites(script: string, language: ScriptLanguage): ScriptWrites {
  const source = script.slice(0, MAX_SCRIPT);
  if (!WRITES.test(source)) return { paths: [], unknown: false };
  const tokens = tokenize(source, language);
  const reader = new Reader(tokens);
  const paths = new Set<string>();
  let unknown = script.length > MAX_SCRIPT || SEARCHES.test(source);
  const onlyRead = namesOnlyRead(source);

  for (let i = 0; i < tokens.length; i += 1) {
    // `for name in values` and `for (const name of values)`; the values can also be a known name.
    if (reader.name(i) === 'for') {
      let n = i + 1;
      if (reader.mark(n) === '(') n += 1;
      if (/^(?:const|let|var)$/.test(reader.name(n) ?? '')) n += 1;
      // `for path, text in` and `of Object.entries(...)` give the name first.
      const pair = reader.mark(n) === '[' || reader.mark(n) === '(' || reader.mark(n + 1) === ',';
      if (reader.mark(n) === '[' || reader.mark(n) === '(') n += 1;
      const name = reader.name(n);
      let to = n + 1;
      while (to < n + 12 && !/^(?:in|of)$/.test(reader.name(to) ?? '')) to += 1;
      if (name !== undefined && (pair ? to < n + 12 : to === n + 1)) {
        const values = reader.read(to + 1);
        if (values) reader.names.set(name, (pair && values.heads) || values.texts);
        else reader.names.delete(name);
      }
      continue;
    }
    // `values.forEach((name) =>`.
    if (/^(?:forEach|map)$/.test(reader.name(i) ?? '') && reader.mark(i + 1) === '(') {
      const from = reader.name(i - 2);
      const list = from === undefined ? lastList(reader, tokens, i - 2) : reader.names.get(from);
      const name = reader.name(i + 2) ?? reader.name(i + 3);
      if (name !== undefined && list) reader.names.set(name, list);
      continue;
    }
    const set =
      reader.name(i) !== undefined &&
      reader.mark(i - 1) !== '.' &&
      reader.mark(i + 1) === '=' &&
      reader.mark(i + 2) !== '='
        ? reader.name(i)
        : undefined;
    const at = set === undefined ? i : i + 2;
    // The brackets of a call; what stands in them is looked at next.
    if (
      reader.mark(at) === '(' &&
      /^(?!(?:in|of|return|and|or|not|if|else)$)/.test(reader.name(at - 1) ?? 'in')
    )
      continue;
    const value = reader.read(at);
    if (set !== undefined) {
      if (value) reader.names.set(set, value.heads ?? value.texts);
      else reader.names.delete(set);
    }
    if (!value || value.list) continue;
    const callee = reader.mark(at - 1) === '(' ? reader.name(at - 2) : undefined;
    // What stands before the `+` cannot be read, so neither can the name.
    if (reader.mark(at - 1) === '+' && value.texts.some(looksLikeFile)) {
      unknown = true;
      i = Math.max(i, value.end - 1);
      continue;
    }
    const skipped =
      value.bare ||
      /^(?:from|import)$/.test(reader.name(at - 1) ?? '') ||
      (set !== undefined && onlyRead.has(set)) ||
      (callee !== undefined &&
        READING.test(callee) &&
        !opensToWrite(reader, tokens, callee, value.end)) ||
      onlyReads(reader, value.end);
    if (!skipped)
      for (const text of value.texts) {
        const plain = text.replaceAll(GAP, 'x');
        // A name put together from a folder and something that cannot be read.
        if (text.endsWith(`/${GAP}`) && !/\s/.test(text)) unknown = true;
        if (!looksLikeFile(plain.replaceAll('*', 'x'))) continue;
        if (text.includes(GAP)) unknown = true;
        else if (paths.size < MAX_VALUES) paths.add(text.replace(/^\.\//, ''));
      }
    i = Math.max(i, value.end - 1);
  }
  for (const part of reader.within) if (!part.includes('/')) paths.delete(part);
  return { paths: [...paths], unknown: unknown || reader.spent() || paths.size === 0 };
}

function lastList(reader: Reader, tokens: Token[], close: number): string[] | undefined {
  if (reader.mark(close) !== ']') return undefined;
  for (let i = close - 1; i >= 0 && close - i < MAX_VALUES * 2; i -= 1)
    if (reader.mark(i) === '[') return reader.read(i)?.texts;
    else if (tokens[i]?.kind === 'mark' && reader.mark(i) !== ',') return undefined;
  return undefined;
}

/** `open(name, 'w')` and its like, seen from behind the name. */
function opensToWrite(reader: Reader, tokens: Token[], callee: string, end: number): boolean {
  if (callee !== 'open' || reader.mark(end) !== ',') return false;
  const mode = tokens[end + (reader.name(end + 1) === 'mode' ? 3 : 1)];
  const [first] = mode?.kind === 'string' ? mode.parts : [];
  return first !== undefined && 'text' in first && /[wax+]/.test(first.text);
}

/** `Path('a').read_text()`. */
function onlyReads(reader: Reader, end: number): boolean {
  const at = reader.mark(end) === ')' ? end + 1 : end;
  return (
    reader.mark(at) === '.' &&
    /^(?:read_text|read_bytes|exists|is_file|is_dir|stat|name|stem|suffix)$/.test(
      reader.name(at + 1) ?? '',
    )
  );
}

/** Names of variables that hold a file the script opens and never writes. */
function namesOnlyRead(source: string): Set<string> {
  const read = new Set<string>();
  const written = new Set<string>();
  for (const m of source.matchAll(
    /\b(open|readFileSync|readFile|writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|remove|unlink|copy|copyFileSync|move|rename|renameSync|replace)\s*\(\s*([A-Za-z_$][\w$]*)\s*(?:,\s*(?:mode\s*=\s*)?['"]([rbtwax+]+)['"]|([,)]))/g,
  )) {
    const [, callee = '', name = '', mode = ''] = m;
    const reads = /^read/.test(callee) || (callee === 'open' && !/[wax+]/.test(mode));
    (reads ? read : written).add(name);
  }
  for (const m of source.matchAll(
    /\b([A-Za-z_$][\w$]*)\.(read_text|read_bytes|write_text|write_bytes|unlink|rename|replace|open)\b/g,
  ))
    (/^read/.test(m[2] ?? '') ? read : written).add(m[1] ?? '');
  // A name handed to the script's own function may be written there.
  const calls = source.replace(/\b(?:open|readFileSync|readFile)\s*\(\s*[\w$]+/g, '');
  for (const m of calls.matchAll(/[(,]\s*([A-Za-z_$][\w$]*)(?=\s*[,)])/g)) written.add(m[1] ?? '');
  for (const name of written) read.delete(name);
  return read;
}

/** A text that a script holds, by the place between its quotes, and what is done with it. */
export interface ScriptText {
  text: string;
  from: number;
  to: number;
  closed: boolean;
  /** The call it is given to, as `path.join` or `.write`, and as which value. A list has no name. */
  call: string;
  nth: number;
  /** Asked for the name of a file: what the script does to it. */
  use: () => FileUse;
  /** The files it is written into, or nothing when that can be a sensitive one. */
  files: () => string[] | undefined;
}

export interface ScriptTexts {
  /** Every text of the script, in order. */
  texts: ScriptText[];
  /** The variables that it is given and that can go into a sensitive file, `@` for arguments. */
  inputs: () => string[];
}

export function scriptTexts(
  script: string,
  language: ScriptLanguage,
  options: FlowOptions,
): ScriptTexts {
  const read = tokenize(script, language);
  const tokens = language === 'javascript' ? withoutTypes(read) : read;
  let flow: ScriptFlow | undefined;
  const asked = () => {
    flow ??= new ScriptFlow(script, tokens, language, options);
    return flow;
  };
  const texts: ScriptText[] = [];
  const open = [{ call: '', nth: 0 }];
  for (const [i, token] of tokens.entries()) {
    const around = open.at(-1) ?? { call: '', nth: 0 };
    if (token.kind === 'string') {
      const { from, to, closed } = token;
      const text = script.slice(from, to);
      const use = () => asked().useOf(i);
      texts.push({ text, from, to, closed, ...around, use, files: () => asked().filesOf(i) });
    } else if (token.kind === 'mark' && /^[([{]$/.test(token.text))
      open.push({ call: token.text === '(' ? calleeAt(tokens, i - 1) : '', nth: 0 });
    else if (token.kind === 'mark' && /^[)\]}]$/.test(token.text)) {
      if (open.length > 1) open.pop();
    } else if (token.kind === 'mark' && token.text === ',') around.nth += 1;
  }
  return { texts, inputs: () => asked().inputs() };
}

/**
 * TypeScript without the types of its variables and of what a function takes and gives back. A type
 * with a text in it stays.
 */
function withoutTypes(tokens: readonly Token[]): Token[] {
  const mark = (i: number) => (tokens[i]?.kind === 'mark' ? tokens[i].text : undefined);
  const name = (i: number) => (tokens[i]?.kind === 'name' ? tokens[i].text : undefined);
  const others = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (/^[([{]$/.test(mark(i) ?? '')) open.push(i);
    if (!/^[)\]}]$/.test(mark(i) ?? '')) continue;
    const from = open.pop();
    if (from !== undefined) others.set(from, i).set(i, from);
  }
  const drops = new Set<number>();
  /** The place behind a type that begins at `from`, and that one of these marks ends. */
  const behind = (from: number, ends: RegExp): number | undefined => {
    let depth = 0;
    for (let i = from; i < from + MAX_TYPE; i += 1) {
      const text = mark(i) ?? '';
      const isArrow = text === '=' && mark(i + 1) === '>';
      const isObject = text === '{' && (i === from || /^[|&,<]$/.test(mark(i - 1) ?? ''));
      if (depth === 0 && i > from && !isObject && ends.test(isArrow ? '=>' : text)) return i;
      if (tokens[i]?.kind === 'string' || /^[;)\]}]$/.test(text)) return undefined;
      if (text === '<') depth += 1;
      if (text === '>' && mark(i - 1) !== '=') depth -= 1;
      if (isArrow) i += 1;
      const close = /^[([{]$/.test(text) ? others.get(i) : i;
      if (
        close === undefined ||
        close > from + MAX_TYPE ||
        tokens.slice(i, close).some(({ kind }) => kind === 'string')
      )
        return undefined;
      i = Math.max(i, close);
    }
    return undefined;
  };
  const drop = (from: number, to: number | undefined) => {
    for (let i = from; i < (to ?? from); i += 1) drops.add(i);
  };
  for (let i = 0; i < tokens.length; i += 1) {
    if (/^(?:const|let|var|private|public|protected|readonly)$/.test(name(i) ?? '')) {
      const last = /^[[{]$/.test(mark(i + 1) ?? '') ? (others.get(i + 1) ?? i) : i + 1;
      if (mark(last + 1) === ':') drop(last + 1, behind(last + 2, /^=$/));
    }
    const close = mark(i) === '(' ? others.get(i) : undefined;
    if (close === undefined) continue;
    const isMethod =
      name(i - 1) !== undefined &&
      !/^(?:if|for|while|switch|catch|with|return|case)$/.test(name(i - 1) ?? '');
    let end = close + 1;
    if (mark(end) === ':' && mark(i - 1) !== '?') end = behind(end + 1, /^(?:=>|\{)$/) ?? end;
    const isArrow = mark(end) === '=' && mark(end + 1) === '>';
    if (!isArrow && !(mark(end) === '{' && isMethod)) continue;
    drop(close + 1, end);
    for (let k = i + 1; k < close; k += 1) {
      const last = /^[[{]$/.test(mark(k) ?? '') ? (others.get(k) ?? k) : k;
      const colon = mark(last + 1) === '?' ? last + 2 : last + 1;
      if (mark(colon) === ':') {
        const next = behind(colon + 1, /^[,=]$/) ?? close;
        const type = tokens.slice(colon, Math.min(next, colon + MAX_TYPE));
        if (type.length < MAX_TYPE && type.every(({ kind }) => kind !== 'string'))
          drop(last + 1, next);
      }
      // On to the next one.
      for (k = last; k < close && (mark(k) !== ',' || drops.has(k)); k += 1)
        if (/^[([{]$/.test(mark(k) ?? '')) k = others.get(k) ?? k;
    }
  }
  return drops.size > 0 ? tokens.filter((_, i) => !drops.has(i)) : [...tokens];
}

/** The name of a call that ends at `at`, as `os.path.join`, or `.write` behind a bracket. */
function calleeAt(tokens: readonly Token[], at: number): string {
  let text = '';
  for (let i = at; tokens[i]?.kind === 'name'; i -= 2) {
    const token = tokens[i];
    const before = tokens[i - 1];
    text = `${token?.kind === 'name' ? token.text : ''}${text}`;
    if (before?.kind !== 'mark' || before.text !== '.') break;
    text = `.${text}`;
  }
  return text;
}
