/**
 * Which file of the repository an import names. `scanImports` finds the imports of one file and
 * `importResolver` follows them: relative paths, the aliases of `tsconfig.json` and `jsconfig.json`,
 * the packages of a workspace, Go modules, absolute Python imports, Rust crates, headers and Java
 * packages. An import that looks like one of the repository's own and leads to no file that was read
 * is `unknown`, never dropped, so a map can say that it is not complete. A name that only happens to be
 * that of some file or package elsewhere in the repository proves nothing: installed libraries have names too.
 *
 * Reads only through the `read` it is given. Every scan takes time linear in the text, and following
 * stops at a fixed amount of work.
 */
import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import { lex, T } from '@salidium/views';

export type ImportKind = 'js' | 'py' | 'go' | 'rs-mod' | 'rs-use' | 'c' | 'c-system' | 'java';

export interface ImportSpec {
  line: number;
  kind: ImportKind;
  spec: string;
  /** The name taken from a Python module: it may be a module itself. */
  name?: string;
}

/** The file it leads to, outside the repository, or the repository's own and not found. */
export type Target = { to: string } | 'outside' | 'unknown';

/** A file that reaches this may have more: whoever says "none" has to say that it was cut. */
export const MAX_SPECS_PER_FILE = 2_000;
const JS_EXT = new Set(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']);
const C_EXT = new Set(['c', 'cc', 'cpp', 'cxx', 'h', 'hpp', 'hh']);
const JAVA_EXT = new Set(['java', 'kt', 'kts']);

const extOf = (path: string): string =>
  /[^/]\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? '';
/** The parts a path is made of, without an empty one for the root. */
const dirOf = (path: string): string => {
  const at = path.lastIndexOf('/');
  return at < 0 ? '' : path.slice(0, at);
};
const baseOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const join = (dir: string, tail: string): string =>
  dir === '' ? tail : tail === '' ? dir : `${dir}/${tail}`;

/** `dir/tail` with `.` and `..` worked out; null when it leaves the repository. */
function within(dir: string, tail: string): string | null {
  const p = posix.normalize(join(dir, tail)).replace(/\/+$/, '');
  if (p === '..' || p.startsWith('../') || p.startsWith('/')) return null;
  return p === '.' ? '' : p;
}

/** The language whose imports `scanImports` knows how to read in a file; null for any other. */
export function importLanguage(path: string): 'js' | 'c' | 'java' | 'py' | 'go' | 'rs' | null {
  const ext = extOf(path);
  if (JS_EXT.has(ext) || ext === 'vue' || ext === 'svelte') return 'js';
  if (C_EXT.has(ext)) return 'c';
  if (JAVA_EXT.has(ext)) return 'java';
  if (ext === 'py' || ext === 'pyi') return 'py';
  return ext === 'go' || ext === 'rs' ? ext : null;
}

export function followsImports(path: string): boolean {
  return importLanguage(path) !== null;
}

/** Files that say where an import leads: a map made with other ones is another map. */
export function isImportConfig(path: string): boolean {
  return (
    /^(?:package\.json|pnpm-workspace\.yaml|lerna\.json|go\.mod|Cargo\.toml|[jt]sconfig(?:\.[\w-]+)*\.json)$/.test(
      baseOf(path),
    ) || isPythonConfig(path)
  );
}

/** Files that name the libraries a Python project installs. */
const isPythonConfig = (path: string): boolean =>
  /(?:^|\/)(?:requirements[\w.-]*\.(?:txt|in)|requirements\/[\w.-]+\.(?:txt|in)|pyproject\.toml|setup\.(?:py|cfg)|Pipfile)$/.test(
    path,
  );

// ---------------------------------------------------------------- finding the imports of a file

/** Line numbers of growing offsets, in one pass. */
function lineCounter(text: string): (offset: number) => number {
  let line = 1;
  let at = 0;
  return (offset) => {
    for (let nl = text.indexOf('\n', at); nl !== -1 && nl < offset; nl = text.indexOf('\n', at)) {
      line++;
      at = nl + 1;
    }
    return line;
  };
}

const isWord = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const wordAt = (text: string, i: number, word: string): boolean =>
  text.startsWith(word, i) && !isWord(text.charCodeAt(i + word.length));

/** Past spaces, comments and semicolons. */
function skipBlank(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 32 || (c >= 9 && c <= 13) || c === 59 || c === 0xfeff) i++;
    else if (c === 47 && text.charCodeAt(i + 1) === 47)
      i = (text.indexOf('\n', i) + 1 || text.length + 1) - 1;
    else if (c === 47 && text.charCodeAt(i + 1) === 42)
      i = (text.indexOf('*/', i + 2) + 1 || text.length - 1) + 1;
    else break;
  }
  return i;
}

/**
 * The end of the `import` or `export ... from` that starts at `i`, and the string it names. The string is
 * null for a local `export { a }`; the whole is null for anything else.
 */
function importAt(
  text: string,
  i: number,
): { end: number; spec: string | null; at: number } | null {
  const isImport = wordAt(text, i, 'import');
  if (!isImport && !wordAt(text, i, 'export')) return null;
  let j = skipBlank(text, i + 6);
  if (isImport && (text[j] === '(' || text[j] === '.')) return null;
  if (!isImport) {
    if (wordAt(text, j, 'type')) j = skipBlank(text, j + 4);
    if (text[j] !== '{' && text[j] !== '*') return null;
  }
  let word = isImport ? 'import' : '';
  const limit = Math.min(text.length, i + 40_000);
  while (j < limit) {
    j = skipBlank(text, j);
    const ch = text[j];
    if (ch === undefined) return null;
    if (ch === "'" || ch === '"') {
      const close = text.indexOf(ch, j + 1);
      if (close < 0) return null;
      if (word === 'from' || word === 'import' || word === '(')
        return { end: close + 1, spec: text.slice(j + 1, close), at: j };
      j = close + 1;
      word = '';
    } else if (isWord(text.charCodeAt(j)) || text.charCodeAt(j) > 127) {
      let k = j + 1;
      while (k < text.length && (isWord(text.charCodeAt(k)) || text.charCodeAt(k) > 127)) k++;
      word = text.slice(j, k);
      // A local export list ends here, and the next statement begins.
      if (!isImport && text[skipBack(text, j)] === '}' && word !== 'from')
        return { end: j, spec: null, at: j };
      j = k;
    } else {
      // `import a = require('b')` and `import a = N.b`.
      if (ch === '`' || (ch === ')' && word !== '')) return null;
      word = ch;
      j++;
      if (!isImport && ch === '}') {
        const next = skipBlank(text, j);
        if (!wordAt(text, next, 'from')) return { end: j, spec: null, at: j };
      }
    }
  }
  return null;
}

/** The offset of the last character before `i` that is no space. */
function skipBack(text: string, i: number): number {
  let j = i - 1;
  while (
    j >= 0 &&
    (text.charCodeAt(j) === 32 || (text.charCodeAt(j) >= 9 && text.charCodeAt(j) <= 13))
  )
    j--;
  return j;
}

/** Imports below the first other statement, `import()` and `require()`. Text in strings and comments may look the same. */
const LATER =
  /\bfrom\s*(?:'[^'\n]{1,240}'|"[^"\n]{1,240}")|\b(?:import|require)\s*(?:\(\s*(?:\/[*/]|`[^`$\n]{1,240}`))|\b(?:import|require)\s*(?:\(\s*)?(?:'[^'\n]{1,240}'|"[^"\n]{1,240}")/g;

function scanJs(text: string, firstLine: number, out: ImportSpec[]): void {
  const lineOf = lineCounter(text);
  const push = (spec: string, at: number): void => {
    if (spec.length > 0 && spec.length <= 240 && out.length < MAX_SPECS_PER_FILE)
      out.push({ line: firstLine - 1 + lineOf(at), kind: 'js', spec });
  };
  let i = text.startsWith('#!') ? text.indexOf('\n') : 0;
  if (i < 0) return;
  // The imports at the head of the file, which is where nearly all of them are.
  while (i < text.length) {
    i = skipBlank(text, i);
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      // 'use strict' and 'use client'
      const close = text.indexOf(ch, i + 1);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    if (wordAt(text, i, 'with') || wordAt(text, i, 'assert')) {
      const close = text.indexOf('}', i);
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    const found = importAt(text, i);
    if (!found) break;
    if (found.spec !== null) push(found.spec, found.at);
    i = found.end;
  }
  let last = -1;
  LATER.lastIndex = i;
  for (let m = LATER.exec(text); m; m = LATER.exec(text)) last = LATER.lastIndex;
  if (last < 0) return;
  // Behind a note for the bundler, as in `import(/* webpackChunkName: "a" */ './a')`, the name follows.
  if (/\/[*/]$/.test(text.slice(last - 2, last))) last = skipBlank(text, last - 2) + 242;
  // Only the lexer can tell code from the text of a test fixture.
  const head = text.slice(0, last);
  const toks = lex(head, 'js');
  const textOf = (k: number): string => (k < 0 ? '' : head.slice(toks.start[k], toks.end[k]));
  for (let k = 0; k < toks.n && out.length < MAX_SPECS_PER_FILE; k++) {
    // The lexer keeps the back quotes out, and ends a template at its first hole.
    const plain =
      toks.kind[k] === T.Tpl &&
      head[(toks.start[k] as number) - 1] === '`' &&
      head[toks.end[k] as number] === '`';
    if ((toks.kind[k] !== T.Str && !plain) || (toks.start[k] as number) < i) continue;
    const before = textOf(k - 1);
    const call = before === '(' ? textOf(k - 2) : '';
    if (
      before !== 'from' &&
      before !== 'import' &&
      !((call === 'import' || call === 'require') && textOf(k - 3) !== '.')
    )
      continue;
    const spec = textOf(k).replace(/^['"]|['"]$/g, '');
    if (spec.length > 0 && spec.length <= 240)
      out.push({ line: firstLine - 1 + (toks.line[k] as number), kind: 'js', spec });
  }
}

/** `[start, end)` of the text between triple quotes, where a line may look like an import. */
function tripleQuoted(text: string): [number, number][] {
  const out: [number, number][] = [];
  if (!text.includes('"""') && !text.includes("'''")) return out;
  let i = 0;
  while (i < text.length) {
    const c = text.charCodeAt(i);
    if (c === 35) i = (text.indexOf('\n', i) + 1 || text.length + 1) - 1;
    else if (c === 34 || c === 39) {
      const q = text[i] as string;
      if (text.startsWith(q.repeat(3), i)) {
        const close = text.indexOf(q.repeat(3), i + 3);
        const end = close < 0 ? text.length : close + 3;
        out.push([i, end]);
        i = end;
      } else {
        i++;
        while (i < text.length && text[i] !== q && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
        i++;
      }
    } else i++;
  }
  return out;
}

/** At the start of a line, and behind `try:` or `import os;` on the same line. A line may end with `\\`. */
const PY_IMPORT =
  /(?:^|(?<=^[^\n#'"]{0,400}[;:]))[ \t]*(?:from[ \t]+([\w.]{1,300})(?:[ \t]|\\\r?\n)+import\b(?:[ \t]|\\\r?\n)*(\((?:[^()#]|#[^\n]*(?=\n|$)){0,4000}\)|(?:[^\n;\\]|\\\r?\n|\\)*)|import[ \t]+((?:[^\n;\\]|\\\r?\n|\\)+))/gm;

function scanPython(text: string, out: ImportSpec[]): void {
  const lineOf = lineCounter(text);
  const quoted = tripleQuoted(text);
  let q = 0;
  for (const m of text.matchAll(PY_IMPORT)) {
    if (out.length >= MAX_SPECS_PER_FILE) return;
    while (q < quoted.length && (quoted[q] as [number, number])[1] <= m.index) q++;
    if (q < quoted.length && (quoted[q] as [number, number])[0] <= m.index) continue;
    const line = lineOf(m.index);
    const names = (list: string): string[] =>
      list
        .replace(/#[^\n]*/g, '')
        .replace(/[()\\;]/g, ' ')
        .split(',')
        .map((n) => n.trim().split(/\s+/)[0] ?? '')
        .filter((n) => /^[\w.*]+$/.test(n))
        .slice(0, MAX_SPECS_PER_FILE);
    if (m[1] !== undefined)
      for (const name of names(m[2] ?? '')) out.push({ line, kind: 'py', spec: m[1], name });
    else for (const spec of names(m[3] ?? '')) out.push({ line, kind: 'py', spec });
  }
}

const GO_HEAD =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"([^"\n]{0,240})"|`([^`\n]{0,240})`|[()]|[\p{L}\p{N}_.]+/gu;

function scanGo(text: string, out: ImportSpec[]): void {
  const lineOf = lineCounter(text);
  // Every import stands before the first declaration, so nothing below one is looked at.
  let state: 'none' | 'one' | 'many' = 'none';
  for (const m of text.matchAll(GO_HEAD)) {
    if (out.length >= MAX_SPECS_PER_FILE) return;
    const spec = m[1] ?? m[2];
    if (state === 'none') {
      if (/^(?:func|type|var|const)$/.test(m[0])) return;
      if (m[0] === 'import') state = 'one';
    } else if (spec !== undefined) {
      if (spec !== '') out.push({ line: lineOf(m.index), kind: 'go', spec });
      if (state === 'one') state = 'none';
    } else if (m[0] === '(') state = 'many';
    else if (m[0] === ')') state = 'none';
  }
}

/** The paths of `a::{b::c, d as e}`: `a::b::c`, `a::d`. */
function usePaths(tree: string, before: string, out: string[], depth: number): void {
  let level = 0;
  let from = 0;
  const parts: string[] = [];
  for (let i = 0; i <= tree.length; i++) {
    const c = tree[i];
    if (c === '{') level++;
    else if (c === '}') level--;
    else if (i === tree.length || (c === ',' && level === 0)) {
      parts.push(tree.slice(from, i));
      from = i + 1;
    }
  }
  for (const raw of parts) {
    if (out.length >= MAX_SPECS_PER_FILE) return;
    const part = raw.trim();
    const open = part.indexOf('{');
    if (open < 0) {
      const path = part
        .replace(/\s+as\s+\w+$/, '')
        .replace(/\s+/g, '')
        .replace(/^::/, '');
      if (/^[\w:*#]+$/.test(path)) out.push(before + path);
    } else if (depth < 8)
      usePaths(
        part.slice(open + 1, part.lastIndexOf('}')),
        before + part.slice(0, open).replace(/\s+/g, ''),
        out,
        depth + 1,
      );
  }
}

/** From where to where the modules go that are written inside a Rust file. */
function innerModules(text: string): readonly (readonly [number, number])[] {
  const found: [number, number][] = [];
  /** The next end at each depth, so that a long file is not searched again for every module. */
  const ends = new Map<string, number>();
  for (const m of text.matchAll(
    /^([ \t]*)(?:#\[[^\]\n]{0,200}\][ \t]*)*(?:pub(?:\([^)\n]{0,80}\))?[ \t]+)?mod[ \t]+\w+\s{0,80}\{/gm,
  )) {
    if (found.length >= MAX_SPECS_PER_FILE) break;
    const indent = m[1] as string;
    let end = ends.get(indent) ?? -1;
    if (end < m.index) {
      end = text.indexOf(`\n${indent}}`, m.index);
      if (end < 0) end = text.length;
      ends.set(indent, end);
    }
    found.push([m.index, end]);
  }
  return found;
}

function scanRust(text: string, out: ImportSpec[]): void {
  const lineOf = lineCounter(text);
  let modules: ReturnType<typeof innerModules> | undefined;
  for (const m of text.matchAll(
    /(?:^|(?<=^[^\n"/]{0,400}[\]{};]))[ \t]*(?:pub(?:\([^)\n]{0,80}\))?[ \t]+)?(?:use[ \t]+([^;]{1,2000});|mod[ \t]+(\w+)[ \t]*;)/gm,
  )) {
    if (out.length >= MAX_SPECS_PER_FILE) return;
    const line = lineOf(m.index);
    if (m[2] !== undefined) {
      out.push({ line, kind: 'rs-mod', spec: m[2] });
      continue;
    }
    const paths: string[] = [];
    usePaths((m[1] as string).replace(/\/\/[^\n]*/g, ''), '', paths, 0);
    for (const path of paths) {
      let spec = path;
      if (spec.startsWith('super::')) {
        // In a module written inside this file, the first `super` is the file itself.
        modules ??= innerModules(text);
        let depth = modules.filter(([start, end]) => start < m.index && m.index < end).length;
        for (; depth > 0 && spec.startsWith('super::'); depth--) spec = spec.slice(7);
        if (spec !== path && !spec.startsWith('super::')) spec = `self::${spec}`;
      }
      out.push({ line, kind: 'rs-use', spec });
    }
  }
}

const SCRIPT_TAG = /<script(?:[^>"']|"[^"]*"|'[^']*')*>/y;

/** Where the scripts of a Vue or a Svelte file stand in its text, without their tags. */
export function scriptParts(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (let at = text.indexOf('<script'); at >= 0; at = text.indexOf('<script', at + 1)) {
    // A value may have a `>` in it, as in `generic="T extends Record<string, unknown>"`.
    SCRIPT_TAG.lastIndex = at;
    const start = at + (SCRIPT_TAG.exec(text)?.[0].length ?? -at);
    const end = start > 0 ? text.indexOf('</script>', start) : -1;
    if (end < 0) break;
    out.push({ start, end });
    at = end;
  }
  return out;
}

/** The imports a file has in its code, in order. */
export function scanImports(path: string, text: string): ImportSpec[] {
  const ext = extOf(path);
  const out: ImportSpec[] = [];
  if (JS_EXT.has(ext)) scanJs(text, 1, out);
  else if (ext === 'vue' || ext === 'svelte') {
    const lineOf = lineCounter(text);
    for (const { start, end } of scriptParts(text))
      scanJs(text.slice(start, end), lineOf(start), out);
  } else if (ext === 'py' || ext === 'pyi') scanPython(text, out);
  else if (ext === 'go') scanGo(text, out);
  else if (ext === 'rs') scanRust(text, out);
  else {
    const lineOf = lineCounter(text);
    const re = C_EXT.has(ext)
      ? /^[ \t]*#[ \t]*include[ \t]*(?:"([^"\n]{1,240})"|<([^>\n]{1,240})>)/gm
      : /^[ \t]*import[ \t]+(?:static[ \t]+)?([\w.]+\*?)/gm;
    for (const m of text.matchAll(re)) {
      if (out.length >= MAX_SPECS_PER_FILE) break;
      const line = lineOf(m.index);
      if (!C_EXT.has(ext)) out.push({ line, kind: 'java', spec: m[1] as string });
      else if (m[1] !== undefined) out.push({ line, kind: 'c', spec: m[1] });
      else out.push({ line, kind: 'c-system', spec: m[2] as string });
    }
  }
  return out;
}

// ---------------------------------------------------------------- following them

const JS_TRY = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.d.ts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.vue',
  '.svelte',
];
const JS_INDEX = [
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.d.ts',
  '/index.js',
  '/index.jsx',
  '/index.mjs',
  '/index.cjs',
  '/index.vue',
];
/** An import names the file the compiler will write, and the repository holds the one it is written from. */
const WRITTEN_FROM: readonly [string, readonly string[]][] = [
  ['.js', ['.ts', '.tsx', '.mts', '.d.ts']],
  ['.jsx', ['.tsx', '.ts']],
  ['.mjs', ['.mts', '.ts']],
  ['.cjs', ['.cts', '.ts']],
];
const ASSET =
  /\.(?:css|s[ac]ss|less|styl|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp[34]|webm|wav|ogg|pdf|txt|md|mdx|html?|glsl|wgsl|wasm|graphql|gql|ya?ml|csv|node)$/i;
const MAX_CONFIGS = 1_500;
const MAX_CONFIG_CHARS = 300_000;
/** The work for all imports of one repository, a few seconds of it: about 600,000 different ones. A large one has some 60,000. */
const MAX_STEPS = 100_000_000;
/** What following one import costs beside the length of its path, in the same measure as looking at one name of a list. */
const STEPS_EACH = 100;
/** Folders above a file that are looked at. */
const MAX_UP = 40;
/** With more places than this for one name, which of them is meant is not known. */
const MAX_PLACES = 40;

/** JSON with comments and trailing commas, as `tsconfig.json` may have them. */
function looseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // comments or trailing commas: tried again below
  }
  // The parts outside strings, without comments and without a comma before a closing bracket.
  let out = '';
  for (let i = 0; i < text.length; ) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"' && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) i = skipBlank(text, i);
    else if (c === ',') {
      i = skipBlank(text, i + 1);
      if (text[i] !== '}' && text[i] !== ']') out += ',';
    } else {
      out += c;
      i++;
    }
  }
  try {
    return JSON.parse(out);
  } catch {
    return null;
  }
}
const asObject = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Modules of Python itself whose names a repository often uses too: `import logging` means Python's own. */
const PY_STANDARD = new Set(
  'abc ast asyncio base64 calendar code codecs collections concurrent contextlib copy csv ctypes dataclasses datetime decimal email enum errno functools gc glob hashlib html http importlib inspect io ipaddress itertools json locale logging math multiprocessing numbers operator os parser pathlib pickle platform profile queue random re resource sched secrets select shutil signal site socket sqlite3 ssl statistics string struct subprocess symbol sys tempfile test text threading time token trace traceback types typing unittest urllib uuid warnings weakref xml zipfile'.split(
    ' ',
  ),
);

const C_STANDARD = new Set(
  'assert complex ctype dirent dlfcn errno fcntl fenv float getopt inttypes limits locale malloc math memory netdb poll pthread pwd regex sched search semaphore setjmp signal stdalign stdarg stdatomic stdbool stddef stdint stdio stdlib stdnoreturn string strings syslog termios tgmath threads time uchar unistd utime wchar wctype windows'
    .split(' ')
    .map((n) => `${n}.h`),
);

interface Alias {
  before: string;
  after: string;
  star: boolean;
  /** Where it leads, from the root of the repository, with `*` for the part that is kept. */
  to: string[];
}
interface Aliases {
  list: Alias[];
  /** Folders a bare path may start in. */
  roots: string[];
}
interface Package {
  dir: string;
  json: Record<string, unknown>;
}

export interface ImportResolver {
  resolve(from: string, spec: ImportSpec): Target;
  /**
   * Where an import that is `unknown` may lead: the one path it names, also when no file was read there,
   * or each file that fits it. Nothing when it does not say.
   */
  places(from: string, spec: ImportSpec): string[];
  /** The work for one map is used up: every further import is `unknown`. */
  spent(): boolean;
}

const NODE_MODULES = new Set(builtinModules);
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

/** Whether a folder fits a pattern of a workspace: `packages/*`, `apps/**`, `tools/lint-*`. */
function fitsWorkspace(pattern: readonly string[], dir: readonly string[]): boolean {
  const fits = (p: string | undefined, d: string): boolean => {
    if (p === undefined) return false;
    const star = p.indexOf('*');
    return star < 0
      ? p === d
      : d.length >= p.length - 1 &&
          d.startsWith(p.slice(0, star)) &&
          d.endsWith(p.slice(p.lastIndexOf('*') + 1));
  };
  let p = 0;
  let d = 0;
  let star = -1;
  let mark = 0;
  while (d < dir.length) {
    if (pattern[p] === '**') {
      star = p++;
      mark = d;
    } else if (fits(pattern[p], dir[d] as string)) {
      p++;
      d++;
    } else if (star >= 0) {
      p = star + 1;
      d = ++mark;
    } else return false;
  }
  while (pattern[p] === '**') p++;
  return p === pattern.length;
}

/** The name of a Python distribution as it is compared: case and the sign between words do not count. */
const distName = (name: string): string => name.toLowerCase().replace(/[-_.]+/g, '_');
/** Libraries imported under a name that is not in the name of their package. */
const PY_INSTALLED_AS: Readonly<Record<string, string>> = {
  pil: 'pillow',
  cv2: 'opencv_python',
  sklearn: 'scikit_learn',
  bs4: 'beautifulsoup4',
  attr: 'attrs',
};

/** The name a project gives itself in `pyproject.toml`, `setup.py` or `setup.cfg`. */
function pythonOwnName(base: string, text: string): string | undefined {
  let own: string | undefined;
  if (base === 'setup.py') own = /\bname\s*=\s*["']([A-Za-z0-9][\w.-]*)["']/.exec(text)?.[1];
  else {
    const head = /^\[(?:project|tool\.poetry|metadata)\]/m.exec(text);
    const table = head ? text.slice(head.index + 1).split(/^\[/m, 1)[0] : '';
    own = /^name\s*=\s*["']?([A-Za-z0-9][\w.-]*)/m.exec(table ?? '')?.[1];
  }
  return own === undefined ? undefined : distName(own);
}

/** The libraries that a requirements file, `pyproject.toml`, `setup.py`, `setup.cfg` or `Pipfile` installs from elsewhere. */
function pythonLibraries(base: string, text: string): string[] {
  const names = new Set<string>();
  const local = new Set<string>();
  const add = (raw: string | undefined, to = names): void => void (raw && to.add(distName(raw)));
  const toml = /\.toml$|^Pipfile$/.test(base);
  const cfg = base === 'setup.cfg';
  let section = '';
  let list = false;
  for (const line of text.split('\n')) {
    const row = line.slice(0, 2_000).trim();
    if (row === '' || row.startsWith('#')) continue;
    if (!toml && !cfg && base !== 'setup.py') {
      // `-e ../common` and `common @ file:../common` are folders.
      if (!/^[-./]|@\s*file:/.test(row)) add(/^([A-Za-z0-9][\w.-]*)/.exec(row)?.[1]);
      continue;
    }
    const head = toml || cfg ? /^\[{1,2}([\w.\- "']+)\]{1,2}$/.exec(row)?.[1] : undefined;
    if (head !== undefined) {
      section = head;
      list = false;
      continue;
    }
    if (cfg) {
      if (!/^\s/.test(line))
        list =
          /^(?:install|setup|tests)_requires?\s*=/.test(row) ||
          section === 'options.extras_require';
      else if (list) add(/^([A-Za-z0-9][\w.-]*)/.exec(row)?.[1]);
      continue;
    }
    if (
      /^(?:dev-)?packages$|(?:^|\.)(?:dev-)?dependencies$|^tool\.uv\.sources$/.test(section) &&
      section !== 'project.dependencies'
    ) {
      const [, name, value] = /^["']?([\w.-]+)["']?\s*=\s*(.*)$/.exec(row) ?? [];
      const isLocal = /\b(?:path|workspace)\s*=/.test(value ?? '');
      if (isLocal) add(name, local);
      else if (section !== 'tool.uv.sources') add(name);
      continue;
    }
    if (!list)
      list =
        /\b(?:dependencies|install_requires|tests_require|setup_requires|extras_require)\s*=/.test(
          row,
        ) || /^(?:project\.optional-dependencies|dependency-groups)$/.test(section);
    if (!list) continue;
    // `{ include-group = "tests" }` names another group of the file, and no library.
    const libraries = row.replace(/\binclude-group\s*=\s*["'][^"']*["']/g, '');
    for (const m of libraries.matchAll(
      /["']([A-Za-z0-9][\w.-]{0,80})(?:\s*[[<>=!~;@ ][^"']{0,200})?["']/g,
    ))
      add(m[1], /@\s*file:/.test(m[0]) ? local : names);
    if (/[\])}],?$/.test(row)) list = false;
  }
  return [...names].filter((n) => !local.has(n));
}

export function importResolver(
  paths: ReadonlySet<string>,
  readFile: (path: string) => string | null,
): ImportResolver {
  const read = (path: string): string | null => {
    const text = paths.has(path) ? readFile(path) : null;
    return text === null || text.length > MAX_CONFIG_CHARS ? null : text;
  };
  const once = <V>(make: () => V): (() => V) => {
    let made: { v: V } | null = null;
    return () => {
      made ??= { v: make() };
      return made.v;
    };
  };
  let steps = 0;
  const above = new Map<string, string[]>();
  /** A folder and those above it, nearest first and the root of the repository last. */
  const upFrom = (dir: string): string[] => {
    let out = above.get(dir);
    if (!out) {
      out = [];
      for (let at = dir; at !== '' && out.length < MAX_UP; at = dirOf(at)) out.push(at);
      out.push('');
      above.set(dir, out);
    }
    return out;
  };
  /** Files with these names, nearest to the root first. */
  const named = (test: (base: string) => boolean): string[] =>
    [...paths]
      .filter((p) => test(baseOf(p)))
      .sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
      .slice(0, MAX_CONFIGS);

  // ---- JavaScript and TypeScript

  const jsFile = (base: string | null): string | null => {
    if (base === null) return null;
    if (base !== '' && paths.has(base)) return base;
    for (const [ext, sources] of WRITTEN_FROM) {
      if (!base.endsWith(ext)) continue;
      for (const s of sources)
        if (paths.has(base.slice(0, -ext.length) + s)) return base.slice(0, -ext.length) + s;
    }
    if (base !== '') for (const ext of JS_TRY) if (paths.has(base + ext)) return base + ext;
    for (const index of JS_INDEX) {
      const p = base === '' ? index.slice(1) : base + index;
      if (paths.has(p)) return p;
    }
    return null;
  };

  /** The aliases of one config file, with those of the file it extends. */
  const configAliases = (path: string, depth: number): Aliases | null => {
    const json = depth > 5 ? null : asObject(looseJson(read(path) ?? ''));
    if (!json) return null;
    const dir = dirOf(path);
    const options = asObject(json.compilerOptions) ?? {};
    const out: Aliases = { list: [], roots: [] };
    const base = typeof options.baseUrl === 'string' ? within(dir, options.baseUrl) : null;
    if (base !== null) out.roots.push(base);
    for (const [key, value] of Object.entries(asObject(options.paths) ?? {}).slice(0, 400)) {
      const star = key.indexOf('*');
      // `"*": ["./*"]` says nothing about whose the import is.
      if (key === '*' || !Array.isArray(value)) continue;
      const to = value
        .flatMap((v) => (typeof v === 'string' ? [within(base ?? dir, v)] : []))
        .filter((v): v is string => v !== null);
      out.list.push({
        before: star < 0 ? key : key.slice(0, star),
        after: star < 0 ? '' : key.slice(star + 1),
        star: star >= 0,
        to,
      });
    }
    if (out.list.length === 0 || out.roots.length === 0) {
      for (const ext of [json.extends].flat()) {
        if (typeof ext !== 'string' || !ext.startsWith('.')) continue;
        const target = within(dir, ext);
        const file =
          target === null
            ? null
            : [target, `${target}.json`, join(target, 'tsconfig.json')].find((p) => paths.has(p));
        const parent = file ? configAliases(file, depth + 1) : null;
        if (!parent) continue;
        if (out.list.length === 0) out.list.push(...parent.list);
        if (out.roots.length === 0) out.roots.push(...parent.roots);
      }
    }
    // The longest beginning wins, as for the compiler.
    out.list.sort((a, b) => b.before.length - a.before.length);
    return out;
  };
  const configsByDir = once(() => {
    const byDir = new Map<string, string[]>();
    for (const p of named((b) => /^[jt]sconfig(?:\.[\w-]+)*\.json$/.test(b)))
      byDir.set(dirOf(p), [...(byDir.get(dirOf(p)) ?? []), p]);
    return byDir;
  });
  const aliasesByDir = new Map<string, Aliases[]>();
  /** The aliases that hold in a folder, those of the nearest config first. */
  const aliasesIn = (dir: string): Aliases[] => {
    const known = aliasesByDir.get(dir);
    if (known) return known;
    const above = dir === '' ? [] : aliasesIn(dirOf(dir));
    const own = (configsByDir().get(dir) ?? [])
      .slice(0, 8)
      .flatMap((p) => configAliases(p, 0) ?? []);
    const all = own.length > 0 ? [...own, ...above] : above;
    aliasesByDir.set(dir, all);
    return all;
  };

  const packages = once(() => {
    const byDir = new Map<string, Package>();
    const byName = new Map<string, Package>();
    for (const p of named((b) => b === 'package.json')) {
      const json = asObject(looseJson(read(p) ?? ''));
      if (!json) continue;
      const pkg = { dir: dirOf(p), json };
      byDir.set(pkg.dir, pkg);
      if (typeof json.name === 'string' && !byName.has(json.name)) byName.set(json.name, pkg);
    }
    return { byDir, byName };
  });
  const packageOf = (path: string): Package | null => {
    const dir = upFrom(dirOf(path)).find((d) => packages().byDir.has(d));
    return dir === undefined ? null : (packages().byDir.get(dir) as Package);
  };

  /** The packages that each list of a workspace links to each other, by the folder of the list. */
  const workspaces = once(() => {
    const listed = new Map<string, string[]>();
    for (const p of named(
      (b) => b === 'package.json' || b === 'pnpm-workspace.yaml' || b === 'lerna.json',
    )) {
      if (listed.size >= 60) break;
      const dir = dirOf(p);
      const json = p.endsWith('.yaml')
        ? null
        : p.endsWith('lerna.json')
          ? asObject(looseJson(read(p) ?? ''))
          : packages().byDir.get(dir)?.json;
      const found = p.endsWith('.yaml')
        ? [...(read(p) ?? '').matchAll(/^[ \t]*-[ \t]*["']?([^"'#\n]{1,200})/gm)].map((m) =>
            (m[1] as string).trim(),
          )
        : [
            json?.workspaces,
            asObject(json?.workspaces)?.packages,
            p.endsWith('lerna.json') ? json?.packages : undefined,
          ].find(Array.isArray);
      const patterns = (found ?? [])
        .filter((x): x is string => typeof x === 'string')
        .slice(0, 100);
      if (patterns.length > 0) listed.set(dir, [...(listed.get(dir) ?? []), ...patterns]);
    }
    return new Map(
      [...listed].map(([dir, patterns]) => {
        const rules = patterns.map((x) => ({
          not: x.startsWith('!'),
          parts: x
            .replace(/^!/, '')
            .split('/')
            .filter((part) => part !== '' && part !== '.'),
        }));
        const members = new Map<string, Package>();
        for (const pkg of packages().byDir.values()) {
          if (
            typeof pkg.json.name !== 'string' ||
            (dir !== '' && pkg.dir !== dir && !pkg.dir.startsWith(`${dir}/`))
          )
            continue;
          const at = pkg.dir
            .slice(dir === '' ? 0 : dir.length + 1)
            .split('/')
            .filter(Boolean);
          steps += rules.length;
          const inside =
            at.length === 0 ||
            (rules.some((r) => !r.not && fitsWorkspace(r.parts, at)) &&
              !rules.some((r) => r.not && fitsWorkspace(r.parts, at)));
          if (inside && !members.has(pkg.json.name)) members.set(pkg.json.name, pkg);
        }
        return [dir, members] as const;
      }),
    );
  });
  /** What the nearest `package.json` that lists a dependency says about it, and where that file is. */
  const dependency = (from: string, name: string): { dir: string; version: string } | null => {
    for (const dir of upFrom(dirOf(from))) {
      const json = packages().byDir.get(dir)?.json;
      for (const field of json ? DEPENDENCY_FIELDS : []) {
        const list = asObject(json?.[field]);
        if (list && Object.hasOwn(list, name)) return { dir, version: String(list[name]) };
      }
    }
    return null;
  };
  /** The package of this repository that an import by name gets: itself, one of its workspace, or one its `package.json` points to. */
  const linkedPackage = (
    from: string,
    name: string,
    listed: { dir: string; version: string } | null,
  ): Package | null => {
    const own = packageOf(from);
    if (own?.json.name === name) return own;
    for (const dir of upFrom(dirOf(from))) {
      const member = workspaces().get(dir)?.get(name);
      if (member) return member;
    }
    if (!listed) return null;
    const folder = /^(?:file|link|portal):(.*)$/.exec(listed.version)?.[1];
    if (folder !== undefined)
      return packages().byDir.get(within(listed.dir, folder) ?? '\0') ?? null;
    return listed.version.startsWith('workspace:') ? (packages().byName.get(name) ?? null) : null;
  };
  /** The names of all folders and of the files that JavaScript can import, without their endings. */
  const importable = once(() => {
    const names = new Set<string>();
    const dirs = new Set<string>();
    for (const p of paths) {
      if (JS_EXT.has(extOf(p)) || /\.(?:vue|svelte|json)$/.test(p))
        names.add(baseOf(p).replace(/(?:\.d)?\.\w+$/, ''));
      for (const dir of upFrom(dirOf(p))) {
        if (dirs.has(dir)) break;
        dirs.add(dir);
        names.add(baseOf(dir));
      }
    }
    return names;
  });

  /** Every file a condition of `exports` or `imports` can lead to. */
  const conditions = (v: unknown, depth = 0): string[] => {
    if (typeof v === 'string') return [v];
    if (Array.isArray(v)) return v.slice(0, 10).flatMap((x) => conditions(x, depth + 1));
    const o = depth > 5 ? null : asObject(v);
    return o
      ? Object.values(o)
          .slice(0, 20)
          .flatMap((x) => conditions(x, depth + 1))
      : [];
  };
  const fromMap = (map: Record<string, unknown> | null, key: string): string[] => {
    if (!map) return [];
    if (Object.hasOwn(map, key)) return conditions(map[key]);
    const entries = Object.entries(map).slice(0, 400);
    steps += entries.length;
    for (const [k, v] of entries) {
      const star = k.indexOf('*');
      if (
        star < 0 ||
        !key.startsWith(k.slice(0, star)) ||
        !key.endsWith(k.slice(star + 1)) ||
        key.length < k.length - 1
      )
        continue;
      const kept = key.slice(star, key.length - (k.length - star - 1));
      return conditions(v).map((t) => t.replaceAll('*', kept));
    }
    return [];
  };
  /** A file a package names: the one it is written from when what is named is only built. */
  const packageFile = (pkg: Package, target: string): string | null => {
    const at = within(pkg.dir, target);
    const direct = jsFile(at);
    if (direct !== null || at === null) return direct;
    const inside = at.slice(pkg.dir === '' ? 0 : pkg.dir.length + 1);
    const built =
      /^(?:dist|build|lib|out|esm|cjs)\/(?:(?:esm|cjs|types|src)\/)?(.+?)(?:\.d)?\.[cm]?[jt]sx?$/.exec(
        inside,
      );
    return built
      ? (jsFile(join(pkg.dir, `src/${built[1]}`)) ?? jsFile(join(pkg.dir, built[1] as string)))
      : null;
  };
  const inPackage = (pkg: Package, rest: string): string => {
    const { json, dir } = pkg;
    const exported = asObject(json.exports);
    const targets =
      rest === ''
        ? [
            ...(exported && Object.keys(exported).some((k) => k.startsWith('.'))
              ? fromMap(exported, '.')
              : conditions(json.exports)),
            ...[json.source, json.types, json.module, json.main].filter(
              (v): v is string => typeof v === 'string',
            ),
            'src/index',
            'index',
          ]
        : [...fromMap(exported, `./${rest}`), rest, `src/${rest}`];
    for (const t of targets) {
      const file = packageFile(pkg, t);
      if (file !== null) return file;
    }
    // The package is known; which of its files is not.
    return join(dir, 'package.json');
  };

  const js = (from: string, raw: string): Target => {
    const spec = raw.split(/[?]/)[0] as string;
    const asset = ASSET.test(spec);
    if (/^\.{1,2}(?:\/|$)/.test(spec)) {
      const file = jsFile(within(dirOf(from), spec));
      return file !== null ? { to: file } : asset ? 'outside' : 'unknown';
    }
    if (
      /^(?:node|bun|deno|npm|jsr|https?|data|virtual|file|cloudflare):/.test(spec) ||
      spec.startsWith('/') ||
      spec.startsWith('\0')
    )
      return 'outside';
    const seen = aliasesIn(dirOf(from));
    let own = false;
    for (const { list } of seen) {
      steps += list.length;
      const hit = list.find((a) =>
        a.star
          ? spec.startsWith(a.before) &&
            spec.endsWith(a.after) &&
            spec.length >= a.before.length + a.after.length
          : spec === a.before,
      );
      if (!hit) continue;
      const kept = hit.star ? spec.slice(hit.before.length, spec.length - hit.after.length) : '';
      for (const to of hit.to) {
        const file = jsFile(
          within(
            '',
            to.replace('*', () => kept),
          ),
        );
        if (file !== null) return { to: file };
      }
      // An alias may stand for a package that is installed: `"react": ["./node_modules/react"]`.
      own = !hit.to.every((t) => /(?:^|\/)node_modules\//.test(t));
      break;
    }
    if (spec.startsWith('#')) {
      const pkg = packageOf(from);
      for (const t of fromMap(asObject(pkg?.json.imports), spec)) {
        const file = pkg ? packageFile(pkg, t) : null;
        if (file !== null) return { to: file };
      }
      return 'unknown';
    }
    const parts = spec.split('/');
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] as string);
    const listed = dependency(from, name);
    const pkg = linkedPackage(from, name, listed);
    if (pkg) return { to: inPackage(pkg, spec.slice(name.length + 1)) };
    for (const { roots } of seen) {
      for (const root of roots) {
        const file = jsFile(within(root, spec));
        if (file !== null) return { to: file };
      }
    }
    if (
      listed ||
      NODE_MODULES.has(name) ||
      (dependency(from, `@types/${name.replace(/^@/, '').replace('/', '__')}`) && !own)
    )
      return 'outside';
    // Neither installed nor part of Node: an alias of the bundler. By custom `@/` and `~/` are the source
    // folder, and `$lib`, `@components` and `~components` are folders in it.
    const [, sign = '', slash = '', rest = ''] = /^([@~$]?)(\/?)(.*)$/.exec(
      spec,
    ) as RegExpExecArray;
    const dir = packageOf(from)?.dir ?? '';
    if (sign !== '' || parts.length > 1) {
      const file =
        jsFile(within(dir, `src/${rest}`)) ??
        jsFile(within(dir, rest)) ??
        jsFile(within(dir, `app/${rest}`));
      if (file !== null) return { to: file };
    }
    if (asset || /^\$(?:app|env|service-worker)\b/.test(spec)) return 'outside';
    if (own || slash !== '' || sign === '~' || sign === '$' || (sign === '@' && parts.length === 1))
      return 'unknown';
    // A name that a package could have too: the repository's own only when something here is called that.
    const called = importable();
    return packageOf(from) !== null &&
      (packages().byName.has(name) ||
        [parts[0]?.replace(/^@/, ''), parts.at(-1)?.replace(/\.\w+$/, '')].some(
          (n) => n !== undefined && called.has(n),
        ))
      ? 'unknown'
      : 'outside';
  };

  // ---- Python

  /** The folders a package or module of this name stands in. */
  const pythonRoots = once(() => {
    const roots = new Map<string, Set<string>>();
    const add = (name: string, root: string): void =>
      void (roots.get(name) ?? roots.set(name, new Set()).get(name))?.add(root);
    const seen = new Set<string>();
    for (const p of paths) {
      if (!/\.pyi?$/.test(p)) continue;
      const own = dirOf(p);
      if (!/^__init__\.pyi?$/.test(baseOf(p)) && !paths.has(join(own, '__init__.py')))
        add(baseOf(p).replace(/\.pyi?$/, ''), own);
      // A folder without `__init__.py` is a package too when it is imported as one.
      for (const dir of upFrom(own)) {
        if (dir === '' || seen.has(dir)) break;
        seen.add(dir);
        // A folder inside a package is imported by the name of the package first.
        if (!paths.has(join(dirOf(dir), '__init__.py'))) add(baseOf(dir), dirOf(dir));
      }
    }
    return roots;
  });
  /** The libraries installed for the code below a folder, and the folders that are projects of their own. */
  const pythonProjects = once(() => {
    const libraries = new Map<string, Set<string>>();
    const projects = new Set<string>();
    const ownNames = new Map<string, Set<string>>();
    for (const p of [...paths]
      .filter(isPythonConfig)
      .sort((a, b) => a.length - b.length || (a < b ? -1 : 1))
      .slice(0, MAX_CONFIGS)) {
      const base = baseOf(p);
      const dir = /(?:^|\/)requirements$/.test(dirOf(p)) ? dirOf(dirOf(p)) : dirOf(p);
      if (/^(?:pyproject\.toml|setup\.(?:py|cfg))$/.test(base)) projects.add(dir);
      const names = libraries.get(dir) ?? new Set<string>();
      const text = read(p) ?? '';
      for (const n of pythonLibraries(base, text)) names.add(n);
      libraries.set(dir, names);
      const own = projects.has(dir) ? pythonOwnName(base, text) : undefined;
      if (own !== undefined) ownNames.set(dir, (ownNames.get(dir) ?? new Set()).add(own));
    }
    // `tests_require=["mypkg[test]"]` is the project itself with its extras, and no library.
    for (const [dir, own] of ownNames) for (const n of own) libraries.get(dir)?.delete(n);
    return { libraries, projects };
  });
  /** Whether a module of this name is installed for the code in a folder: `exactly` under that name, or as a library that brings it. */
  const isInstalled = (dir: string, top: string, exactly = false): boolean => {
    const { libraries } = pythonProjects();
    const name = distName(top);
    const as = exactly
      ? [name]
      : [
          name,
          PY_INSTALLED_AS[name] ?? name,
          `python_${name}`,
          `${name}_python`,
          `py${name}`,
          `${name}python`,
          `${name}_binary`,
        ];
    return upFrom(dir).some((at) => {
      const names = libraries.get(at);
      return names !== undefined && as.some((n) => names.has(n));
    });
  };
  const pyFile = (dir: string, rel: string): string | null => {
    const base = join(dir, rel);
    return (
      [`${base}.py`, join(base, '__init__.py'), `${base}.pyi`, join(base, '__init__.pyi')].find(
        (p) => paths.has(p),
      ) ?? null
    );
  };
  const pyIn = (dir: string, mod: string, name: string | undefined): string | null => {
    const rel = mod.replaceAll('.', '/');
    if (name !== undefined && name !== '*') {
      const own = pyFile(dir, join(rel, name));
      if (own !== null) return own;
    }
    return rel === ''
      ? (pyFile(dir, '__init__')?.replace('/__init__/', '/') ?? null)
      : pyFile(dir, rel);
  };
  const sources = new Map<string, string[]>();
  /** Those folders a module of this name stands in that code is installed from. None when there are too many to say which. */
  const sourceRoots = (top: string): string[] => {
    const known = sources.get(top);
    if (known) return known;
    const all = [...(pythonRoots().get(top) ?? [])].filter(
      (r) => baseOf(r) === 'src' || pythonProjects().projects.has(r),
    );
    const kept = all.length > MAX_PLACES ? [] : all;
    sources.set(top, kept);
    return kept;
  };
  const python = (from: string, { spec, name }: ImportSpec): Target => {
    const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
    if (dots > 0) {
      let dir: string | null = dirOf(from);
      for (let i = 1; i < dots && dir !== null; i++) dir = dir === '' ? null : dirOf(dir);
      const file = dir === null ? null : pyIn(dir, spec.slice(dots), name);
      return file !== null ? { to: file } : 'unknown';
    }
    const top = spec.split('.')[0] as string;
    const dir = dirOf(from);
    const roots = pythonRoots().get(top);
    const beside = pyFile(dir, top);
    if ((!roots && beside === null) || (PY_STANDARD.has(top) && !roots?.has(dir))) return 'outside';
    // The nearest folder above the importing file, as the folder of a script or of an installed package.
    let itself = false;
    const above = upFrom(dir);
    // In `shop/bin`, a package, `import shop` is `shop` and not `shop/bin/shop.py`.
    const inPackage = above.some((r) => r !== dir && roots?.has(r) && pyIn(r, spec, name) !== null);
    for (const root of above) {
      const file =
        roots?.has(root) || (root === dir && beside !== null && !inPackage)
          ? pyIn(root, spec, name)
          : null;
      if (file === null) continue;
      // `redis.py` that imports `redis` means the library, as does a file beside it in a package. For the folder of a script it may be either.
      // But `shop/bin/shop.py` that imports `shop` means the package it stands in.
      if (file === from) {
        itself = true;
        continue;
      }
      return !isInstalled(dir, top, true) ? { to: file } : roots?.has(root) ? 'unknown' : 'outside';
    }
    if (itself || isInstalled(dir, top)) return 'outside';
    // Elsewhere: only another project of the repository, or the source folder of a project the file is in.
    const { projects } = pythonProjects();
    const found = new Set<string>();
    for (const root of sourceRoots(top)) {
      const parent = dirOf(root);
      if (!projects.has(root) && !projects.has(parent) && !upFrom(dir).includes(parent)) continue;
      const file = pyIn(root, spec, name);
      if (file !== null) found.add(file);
    }
    if (found.size === 1) return { to: [...found][0] as string };
    // Another file of this name is no proof, and a folder that only has the name of a library (`docs`) not even a sign.
    const places = [...(roots ?? [])];
    steps += Math.min(places.length, MAX_PLACES) * STEPS_EACH;
    return places.length > MAX_PLACES ||
      places.some((r) => pyFile(r, top) !== null || pyIn(r, spec, name) !== null)
      ? 'unknown'
      : 'outside';
  };

  // ---- Go

  const goModules = once(() => {
    const byName = new Map<string, string>();
    for (const p of named((b) => b === 'go.mod')) {
      const name = /^\s*module\s+"?([^\s"]+)"?/m.exec(read(p) ?? '')?.[1];
      if (name && !byName.has(name)) byName.set(name, dirOf(p));
    }
    return byName;
  });
  const goFolders = once(() => {
    const first = new Map<string, string>();
    const go = [...paths].filter((p) => p.endsWith('.go')).sort();
    // A test file stands for a folder only when it holds nothing else.
    for (const p of [...go.filter((x) => !x.endsWith('_test.go')), ...go])
      if (!first.has(dirOf(p))) first.set(dirOf(p), p);
    return first;
  });
  const go = (from: string, spec: string): Target => {
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const dir = within(dirOf(from), spec);
      const file = dir === null ? undefined : goFolders().get(dir);
      return file ? { to: file } : 'unknown';
    }
    const mod = upFrom(spec).find((m) => m !== '' && goModules().has(m));
    if (mod === undefined) return 'outside';
    const file = goFolders().get(join(goModules().get(mod) as string, spec.slice(mod.length + 1)));
    return file ? { to: file } : 'unknown';
  };

  // ---- Rust

  const crates = once(() => {
    const byName = new Map<string, string>();
    const dirs = new Set<string>();
    for (const p of named((b) => b === 'Cargo.toml')) {
      const text = read(p) ?? '';
      const name = /^\s*\[package\][^[]*?^\s*name\s*=\s*"([\w-]+)"/m.exec(text)?.[1];
      if (!name) continue;
      dirs.add(dirOf(p));
      byName.set(name.replaceAll('-', '_'), dirOf(p));
      const lib = /^\s*\[lib\][^[]*?^\s*name\s*=\s*"([\w-]+)"/m.exec(text)?.[1];
      if (lib) byName.set(lib.replaceAll('-', '_'), dirOf(p));
    }
    return { byName, dirs };
  });
  const cargoLists = new Map<string, Map<string, string>>();
  /** What a `Cargo.toml` says about each dependency, its own or those it shares with its workspace. */
  const cargoDependencies = (dir: string): Map<string, string> => {
    let out = cargoLists.get(dir);
    if (out) return out;
    out = new Map();
    let section = '';
    for (const row of (read(join(dir, 'Cargo.toml')) ?? '').split('\n')) {
      const head = /^\s*\[+([^\]\n]+)\]/.exec(row)?.[1];
      if (head !== undefined) section = head.trim();
      const [, one] = /(?:^|\.)(?:dev-|build-)?dependencies(?:\.([\w-]+))?$/.exec(section) ?? [
        null,
      ];
      const [, key, value] =
        one === null || head !== undefined
          ? []
          : (/^\s*"?([\w-]+)"?\s*((?:\.\s*workspace\s*)?=.*)$/.exec(row) ?? []);
      const name = one ?? key;
      if (name !== undefined && name !== null)
        out.set(
          name.replaceAll('-', '_'),
          `${out.get(name.replaceAll('-', '_')) ?? ''} ${one ? row : value}`,
        );
    }
    cargoLists.set(dir, out);
    return out;
  };
  /** The folder a dependency points to; null for one from elsewhere, undefined when the nearest `Cargo.toml` does not list it. */
  const crateFolder = (from: string, crate: string): string | null | undefined => {
    const [dir, ...rest] = upFrom(dirOf(from)).filter((d) => paths.has(join(d, 'Cargo.toml')));
    let value = dir === undefined ? undefined : cargoDependencies(dir).get(crate);
    if (dir === undefined || value === undefined) return undefined;
    // `core.workspace = true` leaves the rest to the `Cargo.toml` of the workspace.
    const at = /\bworkspace\b/.test(value)
      ? rest.find((d) => cargoDependencies(d).has(crate))
      : dir;
    value = at === undefined ? undefined : cargoDependencies(at).get(crate);
    const path = /\bpath\s*=\s*"([^"\n]+)"/.exec(value ?? '')?.[1];
    return path === undefined ? null : within(at as string, path);
  };
  const rsFile = (dir: string, seg: string): string | null =>
    [join(dir, `${seg}.rs`), join(dir, `${seg}/mod.rs`)].find((p) => paths.has(p)) ?? null;
  /** The file a module folder belongs to: `a.rs` or `a/mod.rs` for `a`, `lib.rs` or `main.rs` for the root. */
  const rsOwner = (dir: string): string | null =>
    [`${dir}.rs`, join(dir, 'mod.rs'), join(dir, 'lib.rs'), join(dir, 'main.rs')].find((p) =>
      paths.has(p),
    ) ?? null;
  const rsModuleDir = (path: string): string =>
    /^(?:lib|main|mod)\.rs$/.test(baseOf(path)) ? dirOf(path) : path.replace(/\.rs$/, '');
  const rsWalk = (dir: string, segs: readonly string[]): string | null => {
    let file: string | null = null;
    let at = dir;
    for (const seg of segs.slice(0, 6)) {
      const next = rsFile(at, seg);
      if (next === null) break;
      file = next;
      at = join(at, seg);
    }
    return file ?? rsOwner(dir);
  };
  const crateRoot = (from: string): string => {
    const crate = upFrom(dirOf(from)).find((d) => crates().dirs.has(d));
    if (crate !== undefined) return join(crate, 'src');
    const at = from.lastIndexOf('src/');
    return at >= 0 ? from.slice(0, at + 3) : dirOf(from);
  };
  /** The folder that `crate` stands for: `src`, or that of a test or of a program with a `path` of its own. */
  const ownRoot = (from: string): string => {
    const src = crateRoot(from);
    const crate = dirOf(src);
    if (!crates().dirs.has(crate) || from.startsWith(`${src}/`)) return src;
    const own = [
      ...(read(join(crate, 'Cargo.toml')) ?? '').matchAll(/^\s*path\s*=\s*"([^"\n]+)"/gm),
    ]
      .map((m) => within(crate, dirOf(m[1] as string)))
      .filter((d): d is string => d !== null && from.startsWith(d === '' ? '' : `${d}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (own !== undefined && own !== '') return own;
    // `tests/orders/main.rs` is a test in a folder; `tests/orders.rs` stands in the folder itself.
    const folder = upFrom(dirOf(from)).find((d) => paths.has(join(d, 'main.rs')));
    if (folder !== undefined && folder.startsWith(crate)) return folder;
    return join(crate, from.slice(crate === '' ? 0 : crate.length + 1).split('/', 1)[0] as string);
  };
  const rust = (from: string, spec: string): Target => {
    const segs = spec.split('::').filter((s) => s !== '' && s !== '*');
    const first = segs.shift();
    const ended = (file: string | null): Target => (file !== null ? { to: file } : 'unknown');
    if (first === undefined) return 'outside';
    if (first === 'crate') {
      const root = ownRoot(from);
      // `tests/orders.rs` is a crate by itself.
      return ended(rsWalk(root, segs) ?? (dirOf(from) === root ? from : null));
    }
    if (first === 'self') return ended(rsWalk(rsModuleDir(from), segs));
    if (first === 'super') {
      let dir = dirOf(rsModuleDir(from));
      while (segs[0] === 'super') {
        segs.shift();
        dir = dirOf(dir);
      }
      return ended(rsWalk(dir, segs));
    }
    const crate = crates().byName.get(first);
    const listed = crateFolder(from, first);
    // Tests and a binary name the crate they stand in.
    const inside =
      typeof listed === 'string'
        ? listed
        : crate !== undefined && crateRoot(from) === join(crate, 'src')
          ? crate
          : null;
    if (inside !== null)
      return crates().dirs.has(inside) ? ended(rsWalk(join(inside, 'src'), segs)) : 'unknown';
    const own = listed === null ? null : rsFile(rsModuleDir(from), first);
    return own !== null
      ? { to: own }
      : listed === undefined && crate !== undefined
        ? 'unknown'
        : 'outside';
  };

  // ---- headers, Java and Kotlin

  const byBase = once(() => {
    const m = new Map<string, string[]>();
    for (const p of paths) {
      const ext = extOf(p);
      if (!C_EXT.has(ext) && !JAVA_EXT.has(ext)) continue;
      const list = m.get(baseOf(p));
      if (list) list.push(p);
      else m.set(baseOf(p), [p]);
    }
    return m;
  });
  const endings = new Map<string, string[]>();
  /** The files whose path ends with this one. */
  const ending = (tail: string): string[] => {
    const known = endings.get(tail);
    if (known) return known;
    const all = byBase().get(baseOf(tail)) ?? [];
    steps += all.length;
    const below = `/${tail}`;
    const found = all.filter((p) => p === tail || p.endsWith(below));
    endings.set(tail, found);
    return found;
  };
  const header = (from: string, spec: string, system: boolean): Target => {
    const direct = system ? null : within(dirOf(from), spec);
    if (direct !== null && paths.has(direct)) return { to: direct };
    const tail = posix.normalize(spec).replace(/^(?:\.\.\/)+/, '');
    // `<time.h>` is the one of the system, whatever else here has that name; `<shop/util.h>` may be below an include folder.
    const found = ending(tail).filter(
      (p) =>
        !system ||
        (!C_STANDARD.has(tail) && (tail.includes('/') || /(?:^|\/)include\/[^/]+$/.test(p))),
    );
    if (found.length === 1) return { to: found[0] as string };
    return found.length > 1 ? 'unknown' : 'outside';
  };
  const javaFolders = once(() => {
    const m = new Map<string, string>();
    for (const p of [...paths].sort()) {
      if (!JAVA_EXT.has(extOf(p))) continue;
      // `src/main/java/com/acme/Order.java` is in the package `com.acme`, and nothing above it is.
      const dir = dirOf(p);
      const at = /(?:^|\/)(?:java|kotlin|src)\/(?!.*(?:^|\/)(?:java|kotlin|src)\/)/.exec(`${dir}/`);
      const pkg = at ? dir.slice(at.index + at[0].length) : dir;
      if (!m.has(pkg)) m.set(pkg, p);
    }
    return m;
  });
  const java = (spec: string): Target => {
    const segs = spec
      .replace(/\.?\*$/, '')
      .split('.')
      .filter(Boolean);
    if (/\*$/.test(spec)) {
      const file = javaFolders().get(segs.join('/'));
      if (file) return { to: file };
    }
    // `import static a.b.C.method` and a class inside a class have names after that of the file.
    for (let n = segs.length; n >= Math.max(2, segs.length - 2); n--) {
      const tail = segs.slice(0, n).join('/');
      const found = [...ending(`${tail}.java`), ...ending(`${tail}.kt`)];
      if (found.length === 1) return { to: found[0] as string };
      if (found.length > 1) return 'unknown';
    }
    // A Kotlin file may hold a class of another name; the package tells the folder.
    for (let n = segs.length - 1; n >= Math.max(1, segs.length - 2); n--) {
      const file = javaFolders().get(segs.slice(0, n).join('/'));
      if (file) return { to: file };
    }
    return 'outside';
  };

  const follow = (from: string, entry: ImportSpec): Target => {
    switch (entry.kind) {
      case 'js':
        return js(from, entry.spec);
      case 'py':
        return python(from, entry);
      case 'go':
        return go(from, entry.spec);
      case 'rs-mod': {
        const file = rsFile(rsModuleDir(from), entry.spec) ?? rsFile(dirOf(from), entry.spec);
        return file !== null ? { to: file } : 'unknown';
      }
      case 'rs-use':
        return rust(from, entry.spec);
      case 'c':
      case 'c-system':
        return header(from, entry.spec, entry.kind === 'c-system');
      case 'java':
        return java(entry.spec);
    }
  };
  const places = (from: string, entry: ImportSpec): (string | null | undefined)[] => {
    const { kind, spec } = entry;
    const dir = dirOf(from);
    switch (kind) {
      case 'js': {
        if (/^\.{1,2}(?:\/|$)/.test(spec)) return [within(dir, spec.split('?')[0] as string)];
        const pkg = spec.startsWith('#') ? packageOf(from) : null;
        if (pkg)
          return fromMap(asObject(pkg.json.imports), spec).map((t) =>
            t.startsWith('.') ? within(pkg.dir, t) : null,
          );
        for (const { list } of aliasesIn(dir)) {
          const hit = list.find((a) =>
            a.star ? spec.startsWith(a.before) && spec.endsWith(a.after) : spec === a.before,
          );
          if (!hit) continue;
          const kept = hit.star
            ? spec.slice(hit.before.length, spec.length - hit.after.length)
            : '';
          return hit.to.map((to) =>
            within(
              '',
              to.replace('*', () => kept),
            ),
          );
        }
        return [];
      }
      case 'py': {
        const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
        const rel = spec.slice(dots).replaceAll('.', '/');
        if (dots > 0) return [within(dir, `${'../'.repeat(dots - 1)}${rel}`)];
        const top = spec.split('.')[0] as string;
        const all = [...(pythonRoots().get(top) ?? [])];
        const near = upFrom(dir).find((d) => all.includes(d));
        return near !== undefined
          ? [join(near, rel)]
          : all.length > MAX_PLACES
            ? []
            : all.map((r) => join(r, rel));
      }
      case 'go': {
        if (spec.startsWith('.')) return [within(dir, spec)];
        const mod = upFrom(spec).find((m) => m !== '' && goModules().has(m));
        return mod === undefined
          ? []
          : [join(goModules().get(mod) as string, spec.slice(mod.length + 1))];
      }
      case 'rs-mod':
        return [join(rsModuleDir(from), spec)];
      case 'rs-use': {
        const first = spec.split('::')[0] as string;
        if (first === 'crate') return [ownRoot(from)];
        if (first === 'self' || first === 'super') return [dirOf(rsModuleDir(from))];
        return [crateFolder(from, first) ?? crates().byName.get(first)];
      }
      case 'c':
      case 'c-system':
        return ending(posix.normalize(spec).replace(/^(?:\.\.\/)+/, ''));
      case 'java': {
        const tail = spec.replace(/\.?\*$/, '').replaceAll('.', '/');
        return upFrom(tail)
          .slice(0, 3)
          .flatMap((t) => (t === '' ? [] : [...ending(`${t}.java`), ...ending(`${t}.kt`)]));
      }
    }
  };
  // The files of a folder mostly import the same things, and nearly every import leads from there and not from its file.
  const followed = new Map<string, Target>();
  const spent = (): boolean => steps >= MAX_STEPS;
  const ids = new Map<string, number>();
  const idOf = (path: string): number => ids.get(path) ?? ids.set(path, ids.size).size - 1;
  let last = { from: '', file: 0, dir: 0 };
  /** What an import is followed from, as far as it matters. */
  const placeOf = (from: string, { kind, spec, name }: ImportSpec): number => {
    if (kind === 'java' || kind === 'c-system' || (kind === 'go' && !spec.startsWith('.')))
      return -1;
    if (last.from !== from) last = { from, file: idOf(from), dir: idOf(`${dirOf(from)}/`) };
    if (kind !== 'py') return kind.startsWith('rs') ? last.file : last.dir;
    // A Python file that imports itself gets another answer than the files beside it.
    const own = baseOf(from).split('.', 1)[0] as string;
    return own === '__init__' || own === name || spec.split('.').includes(own)
      ? last.file
      : last.dir;
  };
  return {
    spent,
    // Once the work is used up, an `unknown` says nothing about the import.
    places: (from, entry) =>
      spent()
        ? []
        : [...new Set(places(from, entry))].filter((p): p is string => typeof p === 'string'),
    resolve(from, entry) {
      const key = `${entry.kind}\0${placeOf(from, entry)}\0${entry.spec}\0${entry.name ?? ''}`;
      const known = followed.get(key);
      if (known) return known;
      if (spent()) return 'unknown';
      steps += STEPS_EACH + from.length + entry.spec.length;
      const target = follow(from, entry);
      followed.set(key, target);
      return target;
    },
  };
}
