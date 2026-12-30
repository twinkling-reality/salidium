/**
 * Where a constant, a type or a function is used in another way than by a plain call: read, named as
 * a type, handed on, rendered as a tag, or called in a file that loads it through a path alias.
 *
 * This goes by name: the files that load the file of the declaration, the name each of them gives it,
 * and the lines that hold that name. A name that means something of its own there is left out.
 */
import { posix } from 'node:path';
import { lex, matchBrackets, T, tok } from '@salidium/views';
import type { ImportSpec, Target } from '../links/import-map.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { type FileScan, scanFile } from '../symbols/scan.ts';
import type { Decl, SymbolIndex } from '../symbols/symbols.ts';
import { type Importers, type ImportUse, importersIn } from './importers.ts';
import { type RustPath, rustPathsIn } from './rust-paths.ts';

export interface UseFinder {
  /** Whether uses of this declaration are looked for at all. */
  knows(decl: Decl): boolean;
  /** Each line once, the file of the declaration among them. */
  usesOf(decl: Decl): readonly ImportUse[];
  /** Which of these names other files take from the file. */
  taken(home: string, names: ReadonlySet<string>): Set<string>;
}

type IndexedFile = SymbolIndex['files'][number];

const MAX_FOLLOWED = 5_000;
const MAX_USES = 4_000;
/** Most names of scripts that are held at once, over all files. */
const MAX_WORDS = 1_000_000;
/** Languages in which a file of the same folder needs no import. */
/** How much of a line is searched for a variable of the same name. Nobody writes more by hand. */
const MAX_LINE = 2_000;
const SAME_FOLDER = new Set(['go', 'java', 'kotlin']);
const LANGUAGES = new Set(['js', 'py', 'rust', ...SAME_FOLDER]);

/**
 * How many characters of source each memory below keeps. A limit of 200 files made a repository with
 * more of them be read again for every single name, which took two minutes instead of ten seconds.
 */
const MAX_KEPT = 48_000_000;

/** What was made of a file, by its path. When it is too much, everything is forgotten at once. */
class Kept<T> {
  private readonly made = new Map<string, T>();
  private size = 0;
  get(path: string): T | undefined {
    return this.made.get(path);
  }
  set(path: string, value: T, size: number): void {
    if (this.size + size > MAX_KEPT) {
      this.made.clear();
      this.size = 0;
    }
    this.made.set(path, value);
    this.size += size;
  }
}

const escaped = (name: string): string => name.replace(/[$*+?.()|[\]{}^\\]/g, '\\$&');

/**
 * What a function calls its parameters, and in Go its receiver and its results too. In `func Load(*Order) (Order,
 * error)` nothing has a name, and in Java the name stands behind the type.
 */
function parametersOf(body: readonly string[], name: string, lang: string): Set<string> {
  const out = new Set<string>();
  const text = body.slice(0, 60).join('\n');
  const at = Math.max(0, text.search(new RegExp(`(?<![\\w$])${escaped(name)}(?![\\w$])`)));
  const generic = lang !== 'py' && lang !== 'go';
  /** The parts of `(a, b)` at `open`, and where it ends. */
  const parts = (open: number): { list: string[]; end: number } => {
    const list: string[] = [];
    let depth = 0;
    let from = open + 1;
    for (let q = open; q < text.length; q++) {
      const c = text[q] as string;
      if ('([{'.includes(c) || (generic && c === '<')) depth++;
      else if (')]}'.includes(c) || (generic && c === '>' && !'-='.includes(text[q - 1] ?? '')))
        depth--;
      if (depth > 0 && (c !== ',' || depth > 1)) continue;
      list.push(text.slice(from, q).trim());
      from = q + 1;
      if (depth <= 0) return { list, end: q + 1 };
    }
    return { list, end: text.length };
  };
  if (lang === 'go') {
    const receiver = /^func\s*\(\s*(\w+)\s+\S/.exec(text)?.[1];
    if (receiver !== undefined) out.add(receiver);
  }
  let open = text.indexOf('(', at);
  for (let group = 0; open >= 0 && group < (lang === 'go' ? 2 : 1); group++) {
    const { list, end } = parts(open);
    const first = (part: string): string | undefined => /^\w+/.exec(part)?.[0];
    const named = list.some((p) => /^(?!chan\b|func\b|map\b|struct\b|interface\b)\w+\s+\S/.test(p));
    for (const part of list) {
      const own =
        lang === 'go'
          ? [named ? first(part) : undefined]
          : lang === 'py'
            ? [/^\*{0,2}\s*(\w+)\s*(?:[:=]|$)/.exec(part)?.[1]]
            : lang === 'java'
              ? [/[\s>\].](\w+)(?:\s*\[\s*\])*$/.exec(part)?.[1]]
              : lang === 'kotlin'
                ? [/(\w+)\s*:/.exec(part)?.[1]]
                : // Rust: `State(pool): State<Pool>` names `pool`.
                  (/^(?:[^:]|::)*(?=:)/
                    .exec(part)?.[0]
                    .match(/\b[a-z_]\w*(?!\w|\s*(?:::|[({]))/g) ?? []);
      for (const o of own) if (o !== undefined) out.add(o);
    }
    const next = /^\s*\(/.exec(text.slice(end, end + 200));
    open = next ? end + next[0].length - 1 : -1;
  }
  return out;
}

/** A module that is loaded in the middle of a value has no name, so its path in quotes stands for it. */
export const inPlace = (spec: string): string => `"${spec}"`;

/** The names a JavaScript or TypeScript file holds, with their lines. */
interface Words {
  bare: Map<string, number[]>;
  /**
   * What is taken out of something, by its name: `pay.total`, `pay['total']`, `{ total } = pay`,
   * `import('./pay').then(({ total }) => ...)`. `of` is `pay`, `all.pay` or `"./pay"`.
   */
  members: Map<string, { of: string; line: number }[]>;
  /** `export { total as sum }`: what it gives out under which name. */
  given: Map<string, string>;
  /** `export default { sum: total }`: what stands in the object under which key. */
  inDefault: Map<string, string>;
  /** The paths of the modules that are loaded in the middle of a value. */
  inPlace: Set<string>;
  /** `{ ...pay }`: what is taken whole into something else. */
  spread: { of: string; line: number }[];
}

/**
 * The index keeps no name in the body of a type or in the type of a variable, so a script is read
 * again here. Import and export statements are no use of a name, and neither is the key of an object.
 */
export function wordsOf(text: string): Words {
  const words: Words = {
    bare: new Map(),
    members: new Map(),
    given: new Map(),
    inDefault: new Map(),
    inPlace: new Set(),
    spread: [],
  };
  const t = lex(text, 'js');
  const match = matchBrackets(t);
  const at = (i: number): string => (i >= 0 && i < t.n && t.kind[i] !== T.Str ? tok(t, i) : '');
  const add = (to: Map<string, number[]>, name: string, line: number): void => {
    const lines = to.get(name);
    if (!lines) to.set(name, [line]);
    else if (lines.at(-1) !== line) lines.push(line);
  };
  /** `{ a, b as c }` behind `export`: where the list ends. */
  const list = (open: number): number => {
    let q = open + 1;
    for (; q < t.n && at(q) !== '}'; q++) {
      if (t.kind[q] !== T.Ident || at(q) === 'type') continue;
      const renamed = at(q + 1) === 'as';
      words.given.set(at(renamed ? q + 2 : q), at(q));
      if (renamed) q += 2;
    }
    return q;
  };
  const member = (i: number, of: string | null): void => {
    if (of === null) return;
    const name = tok(t, i);
    const list = words.members.get(name);
    const found = { of, line: t.line[i] as number };
    if (list) list.push(found);
    else words.members.set(name, [found]);
  };
  /** `import('./pay').then((m) => ...)`: what `m` stands for, up to the token where it ends. */
  const given = new Map<string, { of: string; until: number }>();
  /** `require('./pay')` or `import('./pay')` that ends with the token `r`. */
  const loadAt = (r: number): string | null => {
    if (at(r) !== ')' || r < 3 || t.kind[r - 1] !== T.Str || at(r - 2) !== '(') return null;
    if (!['import', 'require'].includes(at(r - 3)) || at(r - 4) === '.') return null;
    words.inPlace.add(tok(t, r - 1));
    return inPlace(tok(t, r - 1));
  };
  /** The value that ends with the token `r`, when it is a name, names with dots, or a module. */
  const valueAt = (r: number): string | null => {
    const names: string[] = [];
    let q = at(r) === '!' ? r - 1 : r;
    for (; names.length < 8 && q >= 0 && t.kind[q] === T.Ident; q -= 2) {
      names.unshift(at(q));
      if (at(q - 1) !== '.' && at(q - 1) !== '?.') {
        const stands = names.length > 0 ? given.get(names[0] as string) : undefined;
        if (stands && q < stands.until) names[0] = stands.of;
        return names.join('.');
      }
    }
    const waits = at(q) === ')' && at(q - 5) === 'await' && at(q - 6) === '(';
    const load = loadAt(q) ?? (waits ? loadAt(q - 1) : null);
    return load === null ? null : [load, ...names].join('.');
  };
  /** `{ total, a: b }` at `open` takes these keys out of a value. */
  const keys = (open: number, of: string | null): void => {
    const close = match[open] as number;
    if (of === null || close < 0 || close >= t.n) return;
    for (let q = open + 1; q < close; q++) {
      const inside = match[q] as number;
      if (inside > q) q = Math.min(inside, close);
      else if ((t.kind[q] === T.Ident || t.kind[q] === T.Str) && [',', '{'].includes(at(q - 1)))
        member(q, of);
    }
  };
  /** Values that `module.exports = { a, b: c }` only hands out. */
  const handedOut = new Set<number>();
  const handOut = (open: number, to: Map<string, string>): void => {
    const close = match[open] as number;
    // One that is not closed is read for a while: each inside another one would be read to the end again.
    const end = close < t.n ? close : Math.min(t.n, open + 2_000);
    for (let q = open + 1; q < end; q++) {
      const inside = match[q] as number;
      if (inside > q) q = inside;
      else if (t.kind[q] === T.Ident && [',', '}'].includes(at(q + 1))) {
        const key = at(q - 1) === ':' && at(q - 3) !== '?' ? at(q - 2) : at(q);
        if (!['{', ',', ':'].includes(at(q - 1))) continue;
        to.set(key, at(q));
        handedOut.add(q);
      }
    }
  };
  const commonJs = (i: number): void => {
    const ends = (q: number): boolean => [',', '}', ';', ''].includes(at(q)) || t.bol[q] === 1;
    if (at(i + 1) === '.' && at(i + 3) === '=' && t.kind[i + 4] === T.Ident && ends(i + 5)) {
      words.given.set(at(i + 2), at(i + 4));
      handedOut.add(i + 4);
    }
    if (at(i + 1) !== '=') return;
    if (t.kind[i + 2] === T.Ident && ends(i + 3)) {
      words.given.set('default', at(i + 2));
      handedOut.add(i + 2);
    }
    if (at(i + 2) === '{') handOut(i + 2, words.given);
  };
  for (let i = 0; i < t.n; i++) {
    if (t.kind[i] === T.Str && at(i - 1) === '[' && at(i + 1) === ']') member(i, valueAt(i - 2));
    // `{ total } = pay` and `{ ...pay }`
    const close = at(i) === '{' ? (match[i] as number) : -1;
    const from = close > i && at(close + 1) === '=' ? close + 2 : at(i) === '...' ? i + 1 : -1;
    if (from > 0 && t.kind[from] === T.Ident) {
      let end = from;
      while (at(end + 1) === '.' && t.kind[end + 2] === T.Ident) end += 2;
      if (t.bol[end + 1] === 1 || [';', ',', ')', '}', ''].includes(at(end + 1))) {
        const of = valueAt(end);
        if (close > i) keys(i, of);
        else if (of !== null) words.spread.push({ of, line: t.line[i] as number });
      }
    }
    if (t.kind[i] !== T.Ident) continue;
    const name = at(i);
    const before = at(i - 1);
    const next = at(i + 1);
    const behindDot = before === '.' || before === '?.';
    if (!behindDot && name === 'import' && !['(', '.', ':'].includes(next)) {
      const end = Math.min(t.n, i + 2_000);
      while (i < end && t.kind[i] !== T.Str && at(i) !== ';') i++;
      continue;
    }
    if (!behindDot && name === 'export') {
      const open = next === '{' ? i + 1 : next === 'type' && at(i + 2) === '{' ? i + 2 : -1;
      if (open >= 0) i = list(open);
      else if (next === 'default' && t.kind[i + 2] === T.Ident)
        words.given.set('default', at(i + 2));
      else if (next === 'default' && at(i + 2) === '{') handOut(i + 2, words.inDefault);
      continue;
    }
    if (name === 'exports') commonJs(i);
    if (handedOut.has(i)) continue;
    if (behindDot) {
      const of = valueAt(i - 2);
      member(i, of);
      const load = name === 'then' && next === '(' ? of : null;
      if (load === null || !load.startsWith('"')) continue;
      const first = at(i + 2) === '(' ? i + 3 : i + 2;
      if (at(first) === '{') keys(first, load);
      else if (t.kind[first] === T.Ident)
        given.set(at(first), { of: load, until: match[i + 1] as number });
    } else if (next !== ':' || !['{', ',', '('].includes(before))
      add(words.bare, name, t.line[i] as number);
  }
  return words;
}

const memo = new WeakMap<SymbolIndex, { snapshot: OpenSnapshot; made: UseFinder }>();

export function useFinder(snapshot: OpenSnapshot, symbols: SymbolIndex): UseFinder {
  const known = memo.get(symbols);
  if (known?.snapshot === snapshot) return known.made;

  let byPath: Map<string, IndexedFile> | null = null;
  const fileOf = (path: string): IndexedFile | undefined => {
    byPath ??= new Map(symbols.filesNow.map((f) => [f.path, f]));
    return byPath.get(path);
  };
  let loads: Importers | null = null;
  const importers = (): Importers => {
    loads ??= importersIn(snapshot);
    return loads;
  };
  const folders = new Map<string, string[]>();
  const beside = (path: string): string[] => {
    if (folders.size === 0)
      for (const f of symbols.filesNow) {
        if (!SAME_FOLDER.has(f.lang)) continue;
        const dir = posix.dirname(f.path);
        const list = folders.get(dir);
        if (list) list.push(f.path);
        else folders.set(dir, [f.path]);
      }
    return (folders.get(posix.dirname(path)) ?? []).filter((p) => p !== path);
  };
  const texts = new Kept<string[]>();
  const linesOf = (path: string): string[] => {
    let lines = texts.get(path);
    if (!lines) {
      const text = snapshot.read(path)?.text ?? '';
      lines = text.split('\n');
      texts.set(path, lines, text.length);
    }
    return lines;
  };

  /** The lines of each file that hold a name: bare, or behind a dot. */
  const named = new Map<
    string,
    { bare: Map<string, number[]>; behindDot: Map<string, number[]> }
  >();
  const linesWith = (name: string) => {
    let lines = named.get(name);
    if (lines) return lines;
    lines = { bare: new Map(), behindDot: new Map() };
    const add = (to: Map<string, number[]>, path: string, line: number): void => {
      const list = to.get(path);
      if (list) list.push(line);
      else to.set(path, [line]);
    };
    for (const r of symbols.refs(name))
      add(r.member ? lines.behindDot : lines.bare, r.path, r.line);
    for (const s of symbols.openSitesNamed(name))
      add(s.receiver === null ? lines.bare : lines.behindDot, s.path, s.line);
    // `shop.pay.total()` goes to a method `total` when that is the only one of this name: no proof.
    for (const d of symbols.defs(name).slice(0, 200))
      if (d.member)
        for (const s of symbols.callers(d.id).resolved)
          if (s.how === 'unique' && s.receiver !== null) add(lines.behindDot, s.path, s.line);
    named.set(name, lines);
    return lines;
  };

  const scripts = new Map<string, Words>();
  let held = 0;
  /**
   * The words of a script that can be asked for: what it declares and what it takes. Only these are kept, so
   * that there is room for every file: each name of a file asks all the files that load it.
   */
  const script = (path: string): Words => {
    let words = scripts.get(path);
    if (words) return words;
    words = wordsOf(snapshot.read(path)?.text ?? '');
    const names = new Set(symbols.declsOfFile(path).map((d) => d.name));
    for (const m of fileOf(path)?.imports ?? []) names.add(m.local);
    for (const name of words.bare.keys()) if (!names.has(name)) words.bare.delete(name);
    for (const [name, found] of words.members) {
      const kept = found.filter(
        (m) => m.of.startsWith('"') || names.has(m.of.split('.', 1)[0] as string),
      );
      if (kept.length > 0) words.members.set(name, kept);
      else words.members.delete(name);
    }
    held += words.bare.size + words.members.size;
    if (held > MAX_WORDS) {
      scripts.clear();
      held = 0;
    }
    scripts.set(path, words);
    return words;
  };
  const scans = new Kept<FileScan | null>();
  /** The lines of one file that hold a name: bare, or behind a dot. */
  const linesIn = (path: string, name: string, behindDot: boolean): readonly number[] => {
    if (fileOf(path)?.lang === 'js' && !behindDot) return script(path).bare.get(name) ?? [];
    if (symbols.defs(name).length > 0)
      return (behindDot ? linesWith(name).behindDot : linesWith(name).bare).get(path) ?? [];
    // The index keeps no name that no declaration has, such as one given by `as`.
    let scan = scans.get(path);
    if (scan === undefined) {
      const text = linesOf(path).join('\n');
      scan = scanFile(path, text);
      scans.set(path, scan, text.length);
    }
    return [
      ...(scan?.refs ?? []).filter((r) => r.name === name && r.member === behindDot),
      ...(scan?.calls ?? []).filter((c) => c.name === name && (c.receiver !== null) === behindDot),
    ].map((r) => r.line);
  };

  const functions = new Map<string, Decl | null>();
  /** The outer function around a line. Kept: a file in one line asks for the same one again and again. */
  const functionAt = (path: string, line: number): Decl | null => {
    const key = `${path}\0${line}`;
    let around = functions.get(key);
    if (around === undefined) {
      around = symbols.declAt(path, line);
      while (around?.local && around.container !== null)
        around = symbols.decls[around.container] ?? null;
      functions.set(key, around);
    }
    return around;
  };

  /** The function that was looked at last, without its texts, and what it calls its parameters. */
  let opened: { of: Decl; body: string[]; parameters: Set<string> } | null = null;
  /** Whether the name is a parameter or a variable of the function around this line. */
  const hasOwn = (path: string, lang: string, name: string, line: number): boolean => {
    const around = functionAt(path, line);
    if (!around?.callable) return false;
    const { line: first, endLine: last } = around;
    if (lang === 'js')
      return symbols
        .declsOfFile(path)
        .some((d) => d.local && d.name === name && d.line >= first && d.line <= last);
    const n = escaped(name);
    // "a file read as Order" is a text and gives nothing a name. Rust writes a lifetime as `'a`.
    const quoted = lang === 'rust' ? /"[^"]*"|'.'/g : /"[^"]*"|'[^']*'/g;
    if (opened?.of !== around) {
      const body = linesOf(path)
        .slice(first - 1, Math.min(last, first + 400))
        .map((l) => l.slice(0, MAX_LINE).replace(quoted, "''"));
      opened = { of: around, body, parameters: parametersOf(body, around.name, lang) };
    }
    const { body, parameters } = opened;
    if (parameters.has(name)) return true;
    const own =
      lang === 'py'
        ? new RegExp(`\\bfor\\s+${n}\\s+in\\b|\\bas\\s+${n}\\b`)
        : lang === 'rust'
          ? // `let Order { id } = order` takes an `Order` apart.
            new RegExp(`\\blet\\s+(?:mut\\s+)?${n}\\s*(?:[=;]|:(?!:))`)
          : new RegExp(`(?<![\\w.])${n}\\s*(?:,\\s*\\w+\\s*)*:=|\\b(?:var|const|val)\\s+${n}\\b`);
    if (body.slice(1).some((l) => own.test(l))) return true;
    if (lang !== 'py') return false;
    const set = new RegExp(`^\\s+${n}\\s*(?::[^=]*)?=(?!=)`);
    // Inside brackets `limit=limit,` on a line of its own names a parameter of what is called.
    let open = 0;
    return body.some((l, i) => {
      if (i > 0 && open <= 0 && set.test(l)) return true;
      const code = l.replace(/#.*/, '');
      open = Math.max(0, open + code.split(/[([{]/).length - code.split(/[)\]}]/).length);
      return false;
    });
  };

  const leadsTo = (target: Target, path: string): boolean =>
    typeof target === 'object' &&
    (target.to === path ||
      (path.endsWith('.go') && posix.dirname(target.to) === posix.dirname(path)));
  const targets = new Map<IndexedFile, Map<string, Target>>();
  const targetOf = (file: IndexedFile, from: string, name?: string): Target => {
    const ofFile = targets.get(file) ?? new Map<string, Target>();
    targets.set(file, ofFile);
    const key = name === undefined ? from : `${from}\0${name}`;
    let target = ofFile.get(key);
    if (target === undefined) {
      const spec: ImportSpec =
        file.lang === 'rust'
          ? { kind: 'rs-use', line: 1, spec: name === undefined ? from : `${from}::${name}` }
          : file.lang === 'py'
            ? { kind: 'py', line: 1, spec: from, ...(name === undefined ? {} : { name }) }
            : { kind: file.lang === 'go' ? 'go' : 'js', line: 1, spec: from };
      target = importers().resolve(file.path, spec);
      ofFile.set(key, target);
    }
    return target;
  };

  const packages = new Map<string, { init: string; as: string }[]>();
  /** The Python packages a module stands in, and what it is called in each: `shop/pay.py` is `pay` in `shop`. */
  const packagesOf = (path: string): { init: string; as: string }[] => {
    const known = packages.get(path);
    if (known) return known;
    const out: { init: string; as: string }[] = [];
    packages.set(path, out);
    if (fileOf(path)?.lang !== 'py') return out;
    let as = posix.basename(path, posix.extname(path));
    let dir = posix.dirname(path);
    if (as === '__init__') {
      as = posix.basename(dir);
      dir = posix.dirname(dir);
    }
    for (; fileOf(`${dir}/__init__.py`); dir = posix.dirname(dir)) {
      out.push({ init: `${dir}/__init__.py`, as });
      as = `${posix.basename(dir)}.${as}`;
    }
    return out;
  };
  /** The files that can hold the module: with `import shop` a file has `shop.pay` too. */
  const usersOf = (path: string): Iterable<{ path: string }> => {
    const into = importers().into;
    const packages = packagesOf(path);
    if (packages.length === 0) return into.get(path) ?? [];
    const all = [path, ...packages.map((p) => p.init)].flatMap((p) => into.get(p) ?? []);
    return [...new Map(all.map((u) => [u.path, u])).values()].filter((u) => u.path !== path);
  };
  /** What a Python file calls the module `path` after this import: `import shop.pay` makes it `shop.pay`. */
  const calledInPython = (
    user: IndexedFile,
    m: FileScan['imports'][number],
    path: string,
    inside = true,
  ): string[] => {
    const out: string[] = [];
    if (m.local === '*') return out;
    if (m.imported !== '*') {
      // `from shop import pay` can take a function of this name just as well.
      const whole = targetOf(user, m.from, m.imported);
      if (leadsTo(whole, path)) {
        const holder = targetOf(user, m.from);
        const at = typeof holder === 'object' ? holder.to : undefined;
        const owner = at === undefined ? undefined : fileOf(at);
        // Nor is it the module when `shop/__init__.py` says `from .pay import pay`.
        const named = owner?.imports.some(
          (i) => i.local === m.imported && leadsTo(targetOf(owner, i.from), path),
        );
        if (!named && (whole as { to: string }).to !== at) out.push(m.local);
      }
    } else if (m.from.includes('.') && m.local === m.from.split('.', 1)[0])
      for (let at = m.from; at !== ''; at = at.slice(0, Math.max(0, at.lastIndexOf('.')))) {
        if (leadsTo(targetOf(user, at), path)) out.push(at);
      }
    else if (leadsTo(targetOf(user, m.from), path)) out.push(m.local);
    if (inside)
      for (const { init, as } of packagesOf(path))
        for (const one of calledInPython(user, m, init, false)) out.push(`${one}.${as}`);
    return out;
  };

  /** An import that has to do with a file, and what it calls that file when it takes the whole module. */
  interface Loading {
    m: FileScan['imports'][number];
    leads: boolean;
    called: string[];
  }
  const loadings = new Map<string, Loading[]>();
  /** The imports of `user` that have to do with `path`. Each name of `path` asks for them. */
  const loadingOf = (user: IndexedFile, path: string): Loading[] => {
    const key = `${user.path}\0${path}`;
    let known = loadings.get(key);
    if (!known) {
      known = [];
      for (const m of user.imports) {
        const one = m.imported === '*' ? undefined : m.imported;
        const leads = leadsTo(targetOf(user, m.from, one), path);
        const called = user.lang === 'py' ? calledInPython(user, m, path) : [];
        if (leads || called.length > 0) known.push({ m, leads, called });
      }
      if (loadings.size > 50_000) loadings.clear();
      loadings.set(key, known);
    }
    return known;
  };

  /** The lines where `name` is taken out of one of these: `pay.LIMIT`. */
  const behindOne = (path: string, whole: Iterable<string>, name: string): number[] => {
    if (fileOf(path)?.lang === 'js') {
      const of = new Set(whole);
      return (script(path).members.get(name) ?? []).filter((m) => of.has(m.of)).map((m) => m.line);
    }
    const lines = linesIn(path, name, true);
    if (lines.length === 0) return [];
    const chain = new RegExp(
      `(?<![\\w$])(?:${[...whole].map(escaped).join('|')})\\s*(?:\\?\\.|\\.|::)\\s*${escaped(name)}(?![\\w$])`,
    );
    return lines.filter((line) => chain.test(linesOf(path)[line - 1] ?? ''));
  };
  /** The modules that a script loads in the middle of a value, when they lead to the file `home`. */
  const loadedInPlace = (user: IndexedFile, home: string): string[] =>
    user.lang !== 'js'
      ? []
      : [...script(user.path).inPlace]
          .filter((spec) => leadsTo(targetOf(user, spec), home))
          .map(inPlace);

  const paths = new Map<string, RustPath[]>();
  /** Where Rust code reaches one of these names of the file `home` without a `use`: `crate::pay::LIMIT`. */
  const alongPath = (user: IndexedFile, home: string, names: ReadonlySet<string>) => {
    const out: { name: string; line: number }[] = [];
    if (user.lang !== 'rust') return out;
    let all = paths.get(user.path);
    if (!all) {
      all = rustPathsIn(snapshot.read(user.path)?.text ?? '');
      if (paths.size > 2_000) paths.clear();
      paths.set(user.path, all);
    }
    // `use crate::pay::Kind::*` and `use crate::pay::Kind::A` name `Kind` too.
    const used = user.imports.map((m) => ({ line: m.line, segs: m.from.split('::') }));
    for (const { line, segs } of [...all, ...used])
      for (let k = 1; k < segs.length; k++) {
        const name = segs[k] as string;
        // Behind a type stands something of the type.
        if (/^[A-Z]/.test(segs[k - 1] as string)) break;
        if (names.has(name) && leadsTo(targetOf(user, segs.slice(0, k).join('::')), home))
          out.push({ name, line });
      }
    return out;
  };

  const taken = (home: string, names: ReadonlySet<string>): Set<string> => {
    const out = new Set<string>();
    for (const { path } of usersOf(home)) {
      const user = fileOf(path);
      // `use num::*`: every name is there as it is.
      let star = false;
      const whole = new Set(user ? loadedInPlace(user, home) : []);
      if (user) for (const { name } of alongPath(user, home, names)) out.add(name);
      for (const { m, leads, called } of user ? loadingOf(user, home) : []) {
        const one = m.imported === '*' ? undefined : m.imported;
        for (const as of called) whole.add(as);
        if (!user || !leads) continue;
        if (m.local === '*') {
          star = true;
          continue;
        }
        if (one !== undefined) {
          if (names.has(one) && !called.includes(m.local)) out.add(one);
        } else if (user.lang !== 'py') whole.add(m.local);
      }
      for (const name of whole.size > 0 || star ? names : []) {
        if (out.has(name)) continue;
        const bare = star ? linesIn(path, name, false) : [];
        if (
          bare.some((line) => !hasOwn(path, user?.lang ?? '', name, line)) ||
          (whole.size > 0 && behindOne(path, whole, name).length > 0)
        )
          out.add(name);
      }
    }
    return out;
  };

  const bareIn = new Map<string, number[]>();
  /** The lines of a file that mean the name, and no variable of the same name. */
  const bareLines = (path: string, name: string): number[] => {
    const key = `${path}\0${name}`;
    let lines = bareIn.get(key);
    if (!lines) {
      const lang = fileOf(path)?.lang ?? '';
      lines = linesIn(path, name, false).filter((line) => !hasOwn(path, lang, name, line));
      bareIn.set(key, lines);
    }
    return lines;
  };

  const find = (decl: Decl): ImportUse[] => {
    const home = symbols.pathOf(decl);
    const lang = fileOf(home)?.lang ?? '';
    const found = new Map<string, ImportUse>();
    const add = (path: string, line: number): void => {
      if (path === home && line >= decl.line && line <= decl.endLine) return;
      if (found.size < MAX_USES) found.set(`${path}\0${line}`, { path, line });
    };
    const bare = (path: string, name: string): void => {
      for (const line of bareLines(path, name)) {
        if (found.size >= MAX_USES) break;
        add(path, line);
      }
    };

    bare(home, decl.name);
    if (SAME_FOLDER.has(lang)) for (const path of beside(home)) bare(path, decl.name);
    // A Go type can have its methods in other files of the folder.
    if (lang === 'go' && !decl.callable)
      for (const path of beside(home))
        for (const d of symbols.declsOfFile(path))
          if (d.member && d.qualified === `${decl.name}.${d.name}`) add(path, d.line);

    /**
     * What a file gives out that holds the declaration: under its own `names`, and `inside` an object or a
     * whole module by its key (`export * as pay from './pay'` gives `total` out inside `pay`).
     */
    interface Given {
      names: Set<string>;
      inside: Map<string, Set<string>>;
    }
    const start: Given = { names: new Set([decl.name]), inside: new Map() };
    if (fileOf(home)?.defaultExport === decl.name) start.names.add('default');
    if (lang === 'js') {
      const { given, inDefault } = script(home);
      for (const [out, from] of given) if (from === decl.name) start.names.add(out);
      const keys = [...inDefault].filter(([, from]) => from === decl.name).map(([key]) => key);
      if (keys.length > 0) start.inside.set('default', new Set(keys));
    }
    const own = fileOf(home);
    if (own) for (const { line } of alongPath(own, home, start.names)) add(home, line);
    const queue = [{ path: home, ...start }];
    const followed = new Set<string>();
    const follow = (path: string, { names, inside }: Given): void => {
      const fresh = (key: string): boolean => {
        const known = followed.has(`${path}\0${key}`);
        followed.add(`${path}\0${key}`);
        return !known;
      };
      const next: Given = {
        names: new Set([...names].filter(fresh)),
        inside: new Map([...inside].filter(([out, keys]) => fresh([out, ...keys].join('.')))),
      };
      if (next.names.size + next.inside.size > 0) queue.push({ path, ...next });
    };
    for (let q = 0; q < queue.length && q < MAX_FOLLOWED; q++) {
      const from = queue[q] as (typeof queue)[number];
      for (const { path } of usersOf(from.path)) {
        const user = fileOf(path);
        if (!user) {
          // A Vue file, for one: it loads the file, so the word is the name.
          const word = new RegExp(`(?<![\\w$])${escaped(decl.name)}(?![\\w$])`);
          const at = linesOf(path).findIndex((l) => word.test(l));
          if (at >= 0) add(path, at + 1);
          continue;
        }
        const own = new Set<string>();
        /** What the file calls something that holds the names: `pay` in `pay.LIMIT`. */
        const whole = new Map<string, Set<string>>();
        const hold = (local: string, names: ReadonlySet<string>): void => {
          whole.set(local, new Set([...(whole.get(local) ?? []), ...names]));
        };
        /** The whole module: the names in it, and what its exports hold in turn. */
        const holdAll = (local: string): void => {
          hold(local, from.names);
          for (const [out, keys] of from.inside) hold(`${local}.${out}`, keys);
        };
        const on: Given = { names: new Set(), inside: new Map() };
        if (SAME_FOLDER.has(user.lang) && user.lang !== 'go') own.add(decl.name);
        // `from . import pay` takes the module `pay`, and not a `pay` that stands in it.
        for (const { m, leads, called } of loadingOf(user, from.path)) {
          const one = m.imported === '*' ? undefined : m.imported;
          for (const as of called) holdAll(as);
          if (!leads) continue;
          const keys = one === undefined ? undefined : from.inside.get(one);
          if (keys) {
            hold(m.local, keys);
            if (m.reexport) on.inside.set(m.local, keys);
          }
          // What a Python module imports can be imported from it.
          const passes = m.reexport || user.lang === 'py';
          if (one !== undefined && from.names.has(one) && !called.includes(m.local)) {
            own.add(m.local);
            if (passes) on.names.add(m.local);
          } else if (m.local === '*') {
            for (const n of from.names) {
              own.add(n);
              if (passes) on.names.add(n);
            }
          } else if ((one === undefined && user.lang !== 'py') || user.lang === 'rust') {
            holdAll(m.local);
            if (m.reexport && user.lang === 'js') on.inside.set(m.local, from.names);
            // `const total = require('./total')`
            if (m.whole && from.names.has('default')) own.add(m.local);
          }
        }
        for (const load of loadedInPlace(user, from.path)) holdAll(load);
        for (const { line } of alongPath(user, from.path, from.names)) add(path, line);
        for (const re of user.reexports) {
          if (!leadsTo(targetOf(user, re.from), from.path)) continue;
          if (re.names === null) {
            for (const n of from.names) if (n !== 'default') on.names.add(n);
            for (const [out, keys] of from.inside) if (out !== 'default') on.inside.set(out, keys);
          } else
            for (const [out, inside] of re.names) {
              if (from.names.has(inside)) on.names.add(out);
              const keys = from.inside.get(inside);
              if (keys) on.inside.set(out, keys);
            }
        }
        for (const name of own) bare(path, name);
        if (user.lang === 'js') {
          const { given, inDefault } = script(path);
          for (const [out, inside] of given) {
            if (own.has(inside)) on.names.add(out);
            const keys = whole.get(inside);
            if (keys) on.inside.set(out, keys);
          }
          const keys = [...inDefault].filter(([, inside]) => own.has(inside)).map(([key]) => key);
          if (keys.length > 0) on.inside.set('default', new Set(keys));
        }
        for (const [local, names] of whole) {
          for (const name of names)
            for (const line of behindOne(path, [local], name)) add(path, line);
          if (user.lang === 'js')
            for (const { of, line } of script(path).spread) if (of === local) add(path, line);
        }
        if (on.names.size + on.inside.size > 0) follow(path, on);
      }
    }
    return [...found.values()].sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  };

  const uses = new Map<number, readonly ImportUse[]>();
  const knows = (decl: Decl): boolean =>
    !decl.member && !decl.local && LANGUAGES.has(fileOf(symbols.pathOf(decl))?.lang ?? '');
  const made: UseFinder = {
    knows,
    taken,
    usesOf(decl) {
      let list = uses.get(decl.id);
      if (!list) {
        list = knows(decl) ? find(decl) : [];
        uses.set(decl.id, list);
      }
      return list;
    },
  };
  memo.set(symbols, { snapshot, made });
  return made;
}
