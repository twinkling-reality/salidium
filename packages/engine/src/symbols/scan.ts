/**
 * What one file contributes to the symbol index, by language. The JavaScript family has its own
 * scanner (`scan-js.ts`); Python is scanned by indentation; the C family (Go, Rust, Swift, Java,
 * Kotlin, C#, C and C++) by braces and declaration keywords. All of them work on tokens from
 * `lex.ts` and never run what they read.
 */
import { type Lang, langOf, lex, matchBrackets, T, tok } from '@salidium/views';
import { scanJs } from './scan-js.ts';

export interface RawDecl {
  id: number;
  name: string;
  /** Container-qualified, for example `SessionCoordinator.close`. */
  qualified: string;
  kind: string;
  line: number;
  endLine: number;
  /** The enclosing named declaration in this file, or null at file level. */
  container: number | null;
  /** Declared inside a function body. */
  local: boolean;
  callable: boolean;
  /** A class, object or interface member (reached through a receiver). */
  member: boolean;
  exported: boolean;
  /** For a class: the name of the class it extends. */
  base?: string | null;
  /** For a class: the interfaces it says it implements. */
  impls?: string[];
}

export interface RawCall {
  name: string;
  line: number;
  qual: 'none' | 'this' | 'super' | 'member' | 'new';
  /** The identifier before the dot, when there is one. */
  receiver: string | null;
  /** The innermost named declaration around the call, in this file. */
  container: number | null;
}

export interface RawImport {
  local: string;
  /** The exported name, `default` or `*`. */
  imported: string;
  from: string;
  line: number;
  reexport?: boolean;
  /** `const x = require('y')`: `x` is the whole that `y` exports, which can also be a function or a class. */
  whole?: boolean;
}

export interface FileScan {
  path: string;
  lang: Lang;
  decls: RawDecl[];
  calls: RawCall[];
  refs: { name: string; line: number; container: number | null; member: boolean }[];
  imports: RawImport[];
  reexports: { from: string; names: Map<string, string> | null }[];
  /** JavaScript family: the name behind `export default`. */
  defaultExport?: string | null;
  tokens: number;
  /** The token cap was reached: the rest of the file is not indexed. */
  truncated: boolean;
}

/** Most container segments and characters a qualified name keeps (unit 1h, F5): the tail, ending in the name. */
export const MAX_QUALIFIED_SEGMENTS = 5;
export const MAX_QUALIFIED_CHARS = 200;

/**
 * `prefix.name`, kept to its last five segments and 200 characters, so a deep nest of containers
 * costs memory in proportion to its size, not to its depth squared (unit 1h, F5).
 */
export function qualify(prefix: string | null | undefined, name: string): string {
  if (!prefix) return name;
  let q = `${prefix}.${name}`;
  const parts = q.split('.');
  if (parts.length > MAX_QUALIFIED_SEGMENTS) q = parts.slice(-MAX_QUALIFIED_SEGMENTS).join('.');
  if (q.length > MAX_QUALIFIED_CHARS) q = q.slice(-MAX_QUALIFIED_CHARS);
  return q;
}

export function scanFile(path: string, text: string, maxTokens?: number): FileScan | null {
  const lang = langOf(path);
  if (lang === null) return null;
  if (lang === 'js') return scanJs(text, path, maxTokens);
  if (lang === 'py') return scanPython(text, path, maxTokens);
  return scanBraces(text, path, lang, maxTokens);
}

const PY_KEYWORDS = new Set([
  'if',
  'elif',
  'else',
  'while',
  'for',
  'return',
  'not',
  'and',
  'or',
  'in',
  'is',
  'lambda',
  'yield',
  'await',
  'assert',
  'del',
  'print',
  'with',
  'try',
  'except',
  'finally',
  'raise',
  'import',
  'from',
  'as',
  'class',
  'def',
  'pass',
  'break',
  'continue',
  'global',
  'nonlocal',
  'True',
  'False',
  'None',
  'self',
  'cls',
  'async',
  'match',
  'case',
]);

const MAX_IMPLS = 256;
const MAX_IMPORT_PATH = 512;
const MAX_USE_TOKENS = 512;
const MAX_USE_DEPTH = 16;
const MAX_USE_ITEMS = 256;
const MAX_TYPE_SCAN = 64;
const MAX_TYPE_DEPTH = 4;
const MAX_LOCALS_PER_SCOPE = 256;
const MAX_FIELDS_PER_TYPE = 256;
const MAX_PARAMS_PER_FN = 32;
const MAX_RECEIVER_LEN = 256;

const PY_WRAPPER_TYPES = new Set([
  'Optional',
  'Annotated',
  'ClassVar',
  'Final',
  'Union',
  'Sequence',
  'List',
  'list',
  'Iterable',
  'Iterator',
  'Awaitable',
  'Coroutine',
  'Required',
  'NotRequired',
]);
const PY_MARKER_BASES = new Set(['Protocol', 'ABC', 'Generic', 'TypedDict', 'object']);
const PY_BUILTIN_TYPES = new Set([
  'int',
  'str',
  'float',
  'bool',
  'bytes',
  'bytearray',
  'None',
  'Any',
  'object',
  'list',
  'dict',
  'set',
  'frozenset',
  'tuple',
  'type',
  'List',
  'Dict',
  'Set',
  'FrozenSet',
  'Tuple',
  'Callable',
  'Sequence',
  'Mapping',
  'MutableMapping',
  'MutableSequence',
  'Iterable',
  'Iterator',
  'Awaitable',
  'Coroutine',
  'Generator',
  'Literal',
  'Self',
  'Never',
  'NoReturn',
  'Type',
  'TypeVar',
]);

const RUST_WRAPPER_TYPES = new Set([
  'Arc',
  'Rc',
  'Box',
  'Mutex',
  'RwLock',
  'RefCell',
  'Cell',
  'Option',
  'Result',
  'State',
  'Vec',
  'MutexGuard',
  'RwLockReadGuard',
  'RwLockWriteGuard',
  'Pin',
  'Cow',
  'Weak',
  'OnceLock',
  'OnceCell',
  'LazyLock',
  'MappedMutexGuard',
  'NonNull',
  'MaybeUninit',
  'ManuallyDrop',
]);
const RUST_PRIMITIVE_TYPES = new Set([
  'i8',
  'i16',
  'i32',
  'i64',
  'i128',
  'isize',
  'u8',
  'u16',
  'u32',
  'u64',
  'u128',
  'usize',
  'f32',
  'f64',
  'bool',
  'char',
  'str',
  'String',
  'HashMap',
  'BTreeMap',
  'HashSet',
  'BTreeSet',
  'VecDeque',
  'Path',
  'PathBuf',
  'OsStr',
  'OsString',
  'Value',
  'c_void',
]);
const RUST_TRANSPARENT_METHODS = new Set([
  'lock',
  'try_lock',
  'read',
  'write',
  'borrow',
  'borrow_mut',
  'as_ref',
  'as_mut',
  'deref',
  'deref_mut',
  'clone',
  'unwrap',
  'unwrap_or',
  'unwrap_or_default',
  'unwrap_or_else',
  'expect',
  'ok',
  'into_inner',
  'get_mut',
  'as_deref',
  'as_deref_mut',
  'map_err',
  'cloned',
  'iter',
  'iter_mut',
  'into_iter',
  'first',
  'first_mut',
  'last',
  'last_mut',
  'get',
  'pop',
  'next',
  'as_slice',
  'as_mut_slice',
]);
const RUST_STATE_GETTERS = new Set(['state', 'try_state', 'downcast_ref', 'downcast_mut']);
const RUST_CTOR_METHODS = new Set([
  'new',
  'default',
  'from',
  'open',
  'build',
  'load',
  'create',
  'init',
  'connect',
]);

const GO_BUILTIN_TYPES = new Set([
  'string',
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
  'byte',
  'rune',
  'float32',
  'float64',
  'bool',
  'error',
  'any',
  'comparable',
  'complex64',
  'complex128',
]);

function boundType(t: string | null | undefined): string | null {
  if (!t || t.length === 0 || t.length > MAX_RECEIVER_LEN) return null;
  return t;
}

function isPyConstructorName(name: string): boolean {
  if (name.length === 0) return false;
  const c0 = name.charCodeAt(0);
  if (c0 < 65 || c0 > 90) return false;
  if (PY_BUILTIN_TYPES.has(name) || PY_WRAPPER_TYPES.has(name)) return false;
  // Distinguish classes (`Foo`, `DB`, `HTTPClient`) from shouting constants (`MAX_BATCH`).
  if (name.length > 3 && /^[A-Z0-9_]+$/.test(name)) return false;
  return true;
}

function isRustTypeIdent(name: string): boolean {
  if (name.length === 0) return false;
  const c0 = name.charCodeAt(0);
  return c0 >= 65 && c0 <= 90 && !RUST_PRIMITIVE_TYPES.has(name) && !BRACE_KEYWORDS.has(name);
}

function isGoTypeIdent(name: string): boolean {
  return name.length > 0 && !GO_BUILTIN_TYPES.has(name) && !BRACE_KEYWORDS.has(name);
}

function scanPython(text: string, path: string, maxTokens?: number): FileScan {
  const t = lex(text, 'py', maxTokens);
  const out: FileScan = {
    path,
    lang: 'py',
    decls: [],
    calls: [],
    refs: [],
    imports: [],
    reexports: [],
    tokens: t.n,
    truncated: t.n >= (maxTokens ?? 400_000),
  };
  // Line starts, for indentation.
  const lineStart: number[] = [0, 0];
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) === 10) lineStart.push(k + 1);
  const indentOf = (i: number): number =>
    (t.start[i] as number) - (lineStart[t.line[i] as number] ?? 0);
  const s = (i: number): string => tok(t, i);
  const isId = (i: number): boolean => i >= 0 && i < t.n && t.kind[i] === T.Ident;
  const isP = (i: number, p: string): boolean =>
    i >= 0 && i < t.n && t.kind[i] === T.Punct && s(i) === p;
  // Open declarations by indentation (with bounded per-function local type maps).
  interface PyFrame {
    id: number;
    indent: number;
    isClass: boolean;
    name: string;
    className: string | null;
    locals: Map<string, string>;
  }
  const open: PyFrame[] = [];
  const classFields = new Map<string, Map<string, string>>();
  const classEmittedProps = new Set<string>();
  const fnReturnTypes = new Map<string, string>();
  const moduleVars = new Map<string, string>();
  const isPyInit = path === '__init__.py' || path.endsWith('/__init__.py');
  const lookupPyLocal = (varName: string): string | null => {
    for (let k = open.length - 1; k >= 0; k--) {
      const fr = open[k]!;
      const hit = fr.locals.get(varName);
      if (hit) return hit;
      if (!fr.isClass) break;
    }
    return moduleVars.get(varName) ?? null;
  };
  const currentClassFrame = (): PyFrame | null => {
    for (let k = open.length - 1; k >= 0; k--) {
      if (open[k]!.isClass) return open[k]!;
    }
    return null;
  };
  const recordClassField = (
    clsFrame: PyFrame,
    attrName: string,
    fieldType: string,
    line: number,
    emitProp: boolean,
  ): void => {
    const clean = boundType(fieldType);
    if (!clean) return;
    let fmap = classFields.get(clsFrame.name);
    if (!fmap) {
      fmap = new Map();
      classFields.set(clsFrame.name, fmap);
    }
    if (fmap.size < MAX_FIELDS_PER_TYPE && !fmap.has(attrName)) {
      fmap.set(attrName, clean);
    }
    if (emitProp) {
      const pk = `${clsFrame.id}\0${attrName}`;
      if (!classEmittedProps.has(pk) && classEmittedProps.size < MAX_FIELDS_PER_TYPE * 32) {
        classEmittedProps.add(pk);
        const clsDecl = out.decls[clsFrame.id] as RawDecl;
        out.decls.push({
          id: out.decls.length,
          name: attrName,
          qualified: qualify(clsDecl.qualified, attrName),
          kind: 'property',
          line,
          endLine: line,
          container: clsFrame.id,
          local: false,
          callable: false,
          member: true,
          exported: !attrName.startsWith('_'),
          base: clean,
        });
      }
    }
  };
  const unwrapPyType = (start: number, end: number, recDepth = 0): string | null => {
    if (recDepth >= MAX_TYPE_DEPTH || start >= end) return null;
    const limit = Math.min(end, start + MAX_TYPE_SCAN);
    let k = start;
    // Handle `None | Foo` union shorthand.
    if (isId(k) && s(k) === 'None' && isP(k + 1, '|')) k += 2;
    if (k >= limit || !isId(k)) return null;
    const parts: string[] = [s(k)];
    let cur = k;
    while (cur + 2 < limit && parts.length < 4 && isP(cur + 1, '.') && isId(cur + 2)) {
      cur += 2;
      parts.push(s(cur));
    }
    const baseName = parts[parts.length - 1] as string;
    if (PY_WRAPPER_TYPES.has(baseName) && isP(cur + 1, '[')) {
      // Unwrap Optional[T], Annotated[T, ...], Union[T, None], ClassVar[T], Final[T].
      let innerStart = cur + 2;
      if (isId(innerStart) && s(innerStart) === 'None' && isP(innerStart + 1, ',')) {
        innerStart += 2;
      }
      return unwrapPyType(innerStart, limit, recDepth + 1);
    }
    if (PY_BUILTIN_TYPES.has(baseName) || PY_KEYWORDS.has(baseName)) return null;
    return boundType(parts.join('.'));
  };
  const inferPyExprType = (
    rhsStart: number,
    rhsEnd: number,
    clsFrame: PyFrame | null,
  ): string | null => {
    const limit = Math.min(rhsEnd, rhsStart + MAX_TYPE_SCAN);
    let k = rhsStart;
    if (k < limit && isId(k) && s(k) === 'await') k++;
    if (k >= limit || !isId(k)) return null;
    const head = s(k);
    // `self.attr` or `self.method(...)`
    if (head === 'self' && isP(k + 1, '.') && isId(k + 2)) {
      const attr = s(k + 2);
      if (isP(k + 3, '(')) {
        if (!clsFrame) return null;
        return boundType(
          fnReturnTypes.get(`${clsFrame.name}.${attr}`) ?? `$ret:${clsFrame.name}.${attr}`,
        );
      }
      if (!clsFrame) return null;
      return boundType(
        classFields.get(clsFrame.name)?.get(attr) ?? `$field:${clsFrame.name}.${attr}`,
      );
    }
    // Qualified chain `a.b(...)` or `a.b`
    const chain: string[] = [head];
    let cur = k;
    while (cur + 2 < limit && chain.length < 4 && isP(cur + 1, '.') && isId(cur + 2)) {
      cur += 2;
      chain.push(s(cur));
    }
    const isCall = isP(cur + 1, '(');
    if (isCall) {
      const last = chain[chain.length - 1] as string;
      if (chain.length === 1) {
        if (isPyConstructorName(last)) return boundType(last);
        if (!PY_KEYWORDS.has(last)) return boundType(fnReturnTypes.get(last) ?? `$ret:${last}`);
        return null;
      }
      const rootType = lookupPyLocal(chain[0] as string);
      if (rootType && chain.length === 2) {
        return boundType(fnReturnTypes.get(`${rootType}.${last}`) ?? `$ret:${rootType}.${last}`);
      }
      if (isPyConstructorName(last)) return boundType(chain.join('.'));
      return boundType(fnReturnTypes.get(chain.join('.')) ?? `$ret:${chain.join('.')}`);
    }
    if (chain.length === 1) {
      return lookupPyLocal(head);
    }
    if (chain.length === 2) {
      const rootType = lookupPyLocal(chain[0] as string);
      if (rootType) {
        return boundType(
          classFields.get(rootType)?.get(chain[1] as string) ??
            `$field:${rootType}.${chain[1] as string}`,
        );
      }
    }
    return null;
  };
  // How many open declarations are functions (a count, so each declaration costs constant time; unit 1f, F1h).
  let functionsOpen = 0;
  const close = (indent: number, line: number): void => {
    while (open.length > 0 && (open[open.length - 1] as PyFrame).indent >= indent) {
      const d = open.pop() as PyFrame;
      if (!d.isClass) functionsOpen--;
      (out.decls[d.id] as RawDecl).endLine = Math.max((out.decls[d.id] as RawDecl).line, line - 1);
    }
  };
  /** The names and calls in the holes of an f-string: `f"{total(order)} of {LIMIT}"`. */
  const readHoles = (i: number): void => {
    const [from, to] = [t.start[i] as number, t.end[i] as number];
    const quote = text[from - 1];
    const before = quote === text[from - 2] && quote === text[from - 3] ? from - 3 : from - 1;
    if (!/(?:^|\W)(?:f|fr|rf)$/i.test(text.slice(Math.max(0, before - 3), before))) return;
    const ctr = open.length > 0 ? (open[open.length - 1] as PyFrame).id : null;
    let line = t.line[i] as number;
    for (let k = from; k < to; k++) {
      if (text[k] === '\n') line++;
      if (text[k] !== '{' || text[++k] === '{') continue;
      const start = k;
      let nested = 0;
      for (; k < to && (nested > 0 || !/[}:]/.test(text[k] as string)); k++) {
        if (/[([{]/.test(text[k] as string)) nested++;
        else if (/[)\]}]/.test(text[k] as string)) nested--;
      }
      const hole = lex(text.slice(start, k), 'py');
      const at = (q: number): string => (q >= 0 && q < hole.n ? tok(hole, q) : '');
      for (let q = 0; q < hole.n; q++) {
        const name = at(q);
        // `!r` says how it is written out, and `a=1` names a parameter.
        if (hole.kind[q] !== T.Ident || PY_KEYWORDS.has(name)) continue;
        if (at(q - 1) === '!' && q === hole.n - 1) continue;
        const member = at(q - 1) === '.';
        const own = member && hole.kind[q - 2] === T.Ident ? at(q - 2) : null;
        const receiver = own === null ? null : (boundType(lookupPyLocal(own) ?? '') ?? own);
        const qual = !member ? 'none' : own === 'self' || own === 'cls' ? 'this' : 'member';
        const here = line + (hole.line[q] as number) - 1;
        if (at(q + 1) === '(') out.calls.push({ name, line: here, qual, receiver, container: ctr });
        else out.refs.push({ name, line: here, container: ctr, member });
      }
      line += text.slice(start, k).split('\n').length - 1;
    }
  };
  let depth = 0;
  let lastLine = 0;
  let pyDefSigEnd = -1;
  for (let i = 0; i < t.n; i++) {
    const p = t.kind[i] === T.Punct ? s(i) : '';
    if (t.bol[i] && depth === 0) {
      close(indentOf(i), t.line[i] as number);
      lastLine = t.line[i] as number;
    }
    if (t.kind[i] === T.Str) readHoles(i);
    // Python decorators at line start: `@dec`, `@dec(args)`, `@pkg.dec`, `@pkg.dec(args)`.
    if (p === '@' && t.bol[i] && depth === 0 && isId(i + 1)) {
      const ctr = open.length > 0 ? (open[open.length - 1] as PyFrame).id : null;
      let k = i + 1;
      let steps = 0;
      const chain: number[] = [k];
      while (k + 2 < t.n && steps++ < 64 && isP(k + 1, '.') && isId(k + 2)) {
        k += 2;
        chain.push(k);
      }
      for (let c = 0; c < chain.length - 1; c++) {
        const idx = chain[c] as number;
        const name = s(idx);
        if (!PY_KEYWORDS.has(name))
          out.refs.push({ name, line: t.line[idx] as number, container: ctr, member: c > 0 });
      }
      const lastIdx = chain[chain.length - 1] as number;
      const lastName = s(lastIdx);
      if (!PY_KEYWORDS.has(lastName)) {
        const dotted = chain.length > 1;
        let receiver: string | null = dotted ? s(chain[chain.length - 2] as number) : null;
        const qual: RawCall['qual'] = dotted
          ? receiver === 'self' || receiver === 'cls'
            ? 'this'
            : receiver === 'super'
              ? 'super'
              : 'member'
          : 'none';
        if (dotted && qual === 'member' && receiver !== null) {
          if (chain.length >= 3) {
            const rootName = s(chain[chain.length - 3] as number);
            const clsFrame = currentClassFrame();
            const rootType =
              rootName === 'self' || rootName === 'cls'
                ? (clsFrame?.name ?? null)
                : lookupPyLocal(rootName);
            if (rootType) {
              const ft =
                classFields.get(rootType)?.get(receiver) ?? `$field:${rootType}.${receiver}`;
              receiver = boundType(ft) ?? receiver;
            }
          } else {
            const localType = lookupPyLocal(receiver);
            if (localType) receiver = boundType(localType) ?? receiver;
          }
        }
        out.calls.push({
          name: lastName,
          line: t.line[lastIdx] as number,
          qual,
          receiver,
          container: ctr,
        });
        // Bare `@decorator` without `(` is both an invocation on the decorated target and a symbol reference.
        if (!isP(lastIdx + 1, '('))
          out.refs.push({
            name: lastName,
            line: t.line[lastIdx] as number,
            container: ctr,
            member: dotted,
          });
      }
      lastLine = Math.max(lastLine, t.line[lastIdx] as number);
      i = lastIdx;
      continue;
    }
    if (p === '(' || p === '[' || p === '{') depth++;
    if (p === ')' || p === ']' || p === '}') depth = Math.max(0, depth - 1);
    if (!isId(i)) continue;
    const w = s(i);
    const ctr = open.length > 0 ? (open[open.length - 1] as PyFrame).id : null;
    const inClass = open.length > 0 && (open[open.length - 1] as PyFrame).isClass;
    if ((w === 'def' || w === 'class') && isId(i + 1)) {
      const name = s(i + 1);
      const parent = ctr === null ? null : (out.decls[ctr] as RawDecl);
      const id = out.decls.length;
      let base: string | null | undefined;
      let impls: string[] | undefined;
      let nextIdx = i + 1;
      const fnLocals = new Map<string, string>();
      if (w === 'def' && isP(i + 2, '(')) {
        // Bounded lookahead on Python `def name(p1: T1, p2: T2 = ...) -> Ret:` without skipping refs.
        let k = i + 3;
        let pDepth = 1;
        let paramCount = 0;
        const sigLimit = Math.min(t.n, i + 3 + 256);
        let atParamStart = true;
        while (k < sigLimit && pDepth > 0) {
          const pk = t.kind[k] === T.Punct ? s(k) : '';
          if (pk === '(' || pk === '[' || pk === '{') {
            pDepth++;
            atParamStart = false;
            k++;
            continue;
          }
          if (pk === ')' || pk === ']' || pk === '}') {
            pDepth--;
            if (pDepth === 0) break;
            k++;
            continue;
          }
          if (pDepth === 1 && pk === ',') {
            atParamStart = true;
            k++;
            continue;
          }
          if (pDepth === 1 && atParamStart && (pk === '*' || pk === '**' || pk === '/')) {
            k++;
            continue;
          }
          if (pDepth === 1 && atParamStart && isId(k)) {
            const pName = s(k);
            atParamStart = false;
            if (
              pName !== 'self' &&
              pName !== 'cls' &&
              !PY_KEYWORDS.has(pName) &&
              isP(k + 1, ':') &&
              paramCount < MAX_PARAMS_PER_FN
            ) {
              paramCount++;
              const pType = unwrapPyType(k + 2, sigLimit);
              if (pType && fnLocals.size < MAX_LOCALS_PER_SCOPE) fnLocals.set(pName, pType);
            }
          }
          k++;
        }
        if (pDepth === 0 && k < t.n) {
          let colonPos = k + 1;
          if (isP(k + 1, '->')) {
            const retEnd = Math.min(t.n, k + 2 + MAX_TYPE_SCAN);
            let rScan = k + 2;
            let rDepth = 0;
            while (rScan < retEnd) {
              const rp = t.kind[rScan] === T.Punct ? s(rScan) : '';
              if (rp === '(' || rp === '[' || rp === '{') rDepth++;
              else if (rp === ')' || rp === ']' || rp === '}') rDepth = Math.max(0, rDepth - 1);
              else if (rDepth === 0 && rp === ':') break;
              rScan++;
            }
            const retType = unwrapPyType(k + 2, rScan);
            if (retType) {
              base = retType;
              const qn = inClass && parent ? `${parent.name}.${name}` : name;
              fnReturnTypes.set(qn, retType);
            }
            colonPos = rScan;
          }
          pyDefSigEnd = colonPos;
        }
      }
      let isPyInterface = false;
      if (w === 'class' && isP(i + 2, '(')) {
        // Parse class base list `class Sub(Base1, pkg.Base2, Generic[T], metaclass=Meta):` in bounded linear time.
        const bases: string[] = [];
        let k = i + 3;
        let bDepth = 0;
        let seenEq = false;
        let seenSub = false;
        let kwArgName: string | null = null;
        let currentBase: string | null = null;
        const limit = Math.min(t.n, i + 3 + 256);
        const flushBase = (): void => {
          if (!seenEq && currentBase && !PY_KEYWORDS.has(currentBase)) {
            if (currentBase === 'Protocol' || currentBase === 'ABC') isPyInterface = true;
            if (bases.length < MAX_IMPLS && !bases.includes(currentBase)) {
              bases.push(currentBase);
            }
          }
          seenEq = false;
          seenSub = false;
          kwArgName = null;
          currentBase = null;
        };
        for (; k < limit; k++) {
          const pk = t.kind[k] === T.Punct ? s(k) : '';
          if (pk === '(' || pk === '[' || pk === '{') {
            if (bDepth === 0 && pk === '[') seenSub = true;
            bDepth++;
            continue;
          }
          if (pk === ')' || pk === ']' || pk === '}') {
            if (bDepth === 0 && pk === ')') {
              flushBase();
              break;
            }
            bDepth = Math.max(0, bDepth - 1);
            continue;
          }
          if (bDepth === 0 && pk === ',') {
            flushBase();
            continue;
          }
          if (bDepth === 0 && pk === '=') {
            seenEq = true;
            currentBase = null;
            continue;
          }
          if (isId(k)) {
            const idName = s(k);
            if (!PY_KEYWORDS.has(idName)) {
              const dotted = isP(k - 1, '.');
              if (bDepth === 0 && isP(k + 1, '=')) {
                kwArgName = idName;
              } else {
                if (bDepth === 0 && seenEq && kwArgName === 'metaclass' && idName === 'ABCMeta') {
                  isPyInterface = true;
                }
                if (bDepth === 0 && !seenEq && !seenSub) currentBase = idName;
                // Emit refs for bases and type arguments (skip keyword arg labels like `metaclass=`).
                out.refs.push({
                  name: idName,
                  line: t.line[k] as number,
                  container: ctr,
                  member: dotted,
                });
              }
            }
          }
        }
        const realBases = bases.filter((b) => !PY_MARKER_BASES.has(b));
        if (realBases.length > 0) {
          base = realBases[0] as string;
          if (realBases.length > 1) impls = realBases.slice(1);
        }
        if (k < t.n && isP(k, ')')) {
          lastLine = Math.max(lastLine, t.line[k] as number);
          nextIdx = k;
        }
      }
      out.decls.push({
        id,
        name,
        qualified: inClass && parent ? qualify(parent.qualified, name) : name,
        kind:
          w === 'class' ? (isPyInterface ? 'interface' : 'class') : inClass ? 'method' : 'function',
        line: t.line[i + 1] as number,
        endLine: t.line[i + 1] as number,
        container: ctr,
        local: functionsOpen > 0,
        callable: w === 'def',
        member: inClass,
        exported: !name.startsWith('_'),
        ...(base !== undefined ? { base } : {}),
        ...(impls !== undefined ? { impls } : {}),
      });
      open.push({
        id,
        // `async def` begins at `async`: the body stands left of `def`.
        indent: indentOf(i > 0 && s(i - 1) === 'async' && !t.bol[i] ? i - 1 : i),
        isClass: w === 'class',
        name,
        className: w === 'class' ? name : inClass && parent ? parent.name : null,
        locals: fnLocals,
      });
      if (w !== 'class') functionsOpen++;
      i = nextIdx;
      continue;
    }
    if (w === 'from' && t.bol[i] && depth === 0) {
      let k = i + 1;
      let mod = '';
      const modLimit = Math.min(t.n, i + 128);
      while (k < modLimit && (isP(k, '.') || isP(k, '...') || isId(k)) && s(k) !== 'import') {
        if (mod.length < MAX_IMPORT_PATH) mod += s(k);
        k++;
      }
      if (k < t.n && s(k) === 'import') {
        k++;
        const impLimit = Math.min(t.n, k + 1024);
        const reNames = isPyInit ? new Map<string, string>() : null;
        if (isP(k, '(')) {
          k++;
          while (k < impLimit && !isP(k, ')')) {
            if (isId(k)) {
              const imported = s(k);
              let local = imported;
              if (k + 2 < impLimit && s(k + 1) === 'as' && isId(k + 2)) {
                local = s(k + 2);
                k += 2;
              }
              if (mod.length <= MAX_IMPORT_PATH) {
                out.imports.push({ local, imported, from: mod, line: t.line[i] as number });
                if (reNames && !local.startsWith('_')) reNames.set(local, imported);
              }
            }
            k++;
          }
          if (k < t.n && isP(k, ')')) k++;
        } else if (isP(k, '*')) {
          if (mod.length <= MAX_IMPORT_PATH) {
            out.imports.push({ local: '*', imported: '*', from: mod, line: t.line[i] as number });
            if (isPyInit) out.reexports.push({ from: mod, names: null });
          }
          k++;
        } else {
          let expectMore = true;
          while (k < impLimit) {
            if (isP(k, '\\')) {
              expectMore = true;
              k++;
              continue;
            }
            if (t.bol[k] && !expectMore) break;
            if (isId(k)) {
              const imported = s(k);
              let local = imported;
              if (k + 2 < impLimit && s(k + 1) === 'as' && isId(k + 2)) {
                local = s(k + 2);
                k += 2;
              }
              if (mod.length <= MAX_IMPORT_PATH) {
                out.imports.push({ local, imported, from: mod, line: t.line[i] as number });
                if (reNames && !local.startsWith('_')) reNames.set(local, imported);
              }
              expectMore = false;
              k++;
              continue;
            }
            if (isP(k, ',')) {
              expectMore = true;
              k++;
              continue;
            }
            break;
          }
        }
        if (reNames && reNames.size > 0 && mod.length <= MAX_IMPORT_PATH) {
          out.reexports.push({ from: mod, names: reNames });
        }
        if (k > i + 1) {
          lastLine = Math.max(lastLine, t.line[k - 1] as number);
          i = k - 1;
        }
      }
      continue;
    }
    if (w === 'import' && t.bol[i] && depth === 0) {
      let k = i + 1;
      const impLimit = Math.min(t.n, i + 256);
      while (k < impLimit) {
        if (t.bol[k] && k > i + 1) break;
        let mod = '';
        while (k < impLimit && (isP(k, '.') || isId(k)) && s(k) !== 'as') {
          // The next line is another statement.
          if (t.bol[k] && mod !== '') break;
          if (mod.length < MAX_IMPORT_PATH) mod += s(k);
          k++;
        }
        if (!mod) break;
        let local = mod.split('.')[0] ?? mod;
        if (k + 1 < impLimit && s(k) === 'as' && isId(k + 1)) {
          local = s(k + 1);
          k += 2;
        }
        if (mod.length <= MAX_IMPORT_PATH)
          out.imports.push({ local, imported: '*', from: mod, line: t.line[i] as number });
        if (isP(k, ',')) {
          k++;
          continue;
        }
        break;
      }
      if (k > i + 1) {
        lastLine = Math.max(lastLine, t.line[k - 1] as number);
        i = k - 1;
      }
      continue;
    }
    // Python `self.attr: Type = ...` or `self.attr = Expr` inside `__init__` (class field type tracking).
    if (
      w === 'self' &&
      t.bol[i] &&
      depth === 0 &&
      i > pyDefSigEnd &&
      functionsOpen > 0 &&
      isP(i + 1, '.') &&
      isId(i + 2)
    ) {
      const topFrame = open[open.length - 1];
      const clsFrame = currentClassFrame();
      if (clsFrame && topFrame && topFrame.name === '__init__') {
        const attr = s(i + 2);
        const lineEnd = (() => {
          let e = i + 3;
          const lim = Math.min(t.n, i + 3 + MAX_TYPE_SCAN);
          while (e < lim && !t.bol[e]) e++;
          return e;
        })();
        let inferred: string | null = null;
        if (isP(i + 3, ':')) {
          inferred = unwrapPyType(i + 4, lineEnd);
        }
        if (!inferred) {
          let eqPos = -1;
          for (let q = i + 3; q < lineEnd; q++) {
            if (isP(q, '=')) {
              eqPos = q;
              break;
            }
          }
          if (eqPos >= 0 && eqPos + 1 < lineEnd) {
            inferred = inferPyExprType(eqPos + 1, lineEnd, clsFrame);
          }
        }
        if (inferred) {
          recordClassField(clsFrame, attr, inferred, t.line[i + 2] as number, true);
        }
      }
      continue;
    }
    // Python local annotated variable or constructor assignment inside function bodies (`x: Foo = ...`, `x = Foo(...)`).
    if (
      depth === 0 &&
      t.bol[i] &&
      i > pyDefSigEnd &&
      functionsOpen > 0 &&
      !PY_KEYWORDS.has(w) &&
      (isP(i + 1, '=') || (isP(i + 1, ':') && i + 2 < t.n && !t.bol[i + 2]))
    ) {
      const topFrame = open[open.length - 1];
      if (topFrame && topFrame.locals.size < MAX_LOCALS_PER_SCOPE) {
        let lineEnd = i + 2;
        const lim = Math.min(t.n, i + 2 + MAX_TYPE_SCAN);
        while (lineEnd < lim && !t.bol[lineEnd]) lineEnd++;
        let inferred: string | null = null;
        if (isP(i + 1, ':')) {
          inferred = unwrapPyType(i + 2, lineEnd);
        }
        if (!inferred) {
          let eqPos = isP(i + 1, '=') ? i + 1 : -1;
          if (eqPos < 0) {
            for (let q = i + 2; q < lineEnd; q++) {
              if (isP(q, '=')) {
                eqPos = q;
                break;
              }
            }
          }
          if (eqPos >= 0 && eqPos + 1 < lineEnd) {
            inferred = inferPyExprType(eqPos + 1, lineEnd, currentClassFrame());
          }
        }
        if (inferred) topFrame.locals.set(w, inferred);
      }
    }
    // Python `for item in items:` loop element type propagation inside function bodies.
    if (
      w === 'for' &&
      depth === 0 &&
      t.bol[i] &&
      functionsOpen > 0 &&
      isId(i + 1) &&
      !PY_KEYWORDS.has(s(i + 1)) &&
      isId(i + 2) &&
      s(i + 2) === 'in'
    ) {
      const topFrame = open[open.length - 1];
      if (topFrame && topFrame.locals.size < MAX_LOCALS_PER_SCOPE) {
        let colonIdx = i + 3;
        const lim = Math.min(t.n, i + 3 + MAX_TYPE_SCAN);
        while (colonIdx < lim && !t.bol[colonIdx] && !isP(colonIdx, ':')) colonIdx++;
        if (colonIdx > i + 3) {
          const elemType = inferPyExprType(i + 3, colonIdx, currentClassFrame());
          if (elemType) topFrame.locals.set(s(i + 1), elemType);
        }
      }
      continue;
    }
    // Module and class constants: `NAME = val`, `NAME: Type = val`, or `NAME: Type`.
    if (
      depth === 0 &&
      t.bol[i] &&
      functionsOpen === 0 &&
      !PY_KEYWORDS.has(w) &&
      (isP(i + 1, '=') || (isP(i + 1, ':') && i + 2 < t.n && !t.bol[i + 2])) &&
      /^[A-Za-z_]\w*$/.test(w)
    ) {
      let fieldBase: string | null = null;
      let lineEnd = i + 2;
      const lim = Math.min(t.n, i + 2 + MAX_TYPE_SCAN);
      while (lineEnd < lim && !t.bol[lineEnd]) lineEnd++;
      if (isP(i + 1, ':')) {
        fieldBase = unwrapPyType(i + 2, lineEnd);
      }
      if (!fieldBase) {
        let eqPos = isP(i + 1, '=') ? i + 1 : -1;
        if (eqPos < 0) {
          for (let q = i + 2; q < lineEnd; q++) {
            if (isP(q, '=')) {
              eqPos = q;
              break;
            }
          }
        }
        if (eqPos >= 0 && eqPos + 1 < lineEnd) {
          fieldBase = inferPyExprType(eqPos + 1, lineEnd, inClass ? currentClassFrame() : null);
        }
      }
      if (inClass && fieldBase) {
        const clsFrame = currentClassFrame();
        if (clsFrame) recordClassField(clsFrame, w, fieldBase, t.line[i] as number, false);
      } else if (!inClass && fieldBase && moduleVars.size < MAX_LOCALS_PER_SCOPE) {
        moduleVars.set(w, fieldBase);
      }
      out.decls.push({
        id: out.decls.length,
        name: w,
        qualified: inClass && ctr !== null ? qualify((out.decls[ctr] as RawDecl).qualified, w) : w,
        kind: 'const',
        line: t.line[i] as number,
        endLine: t.line[i] as number,
        container: ctr,
        local: false,
        callable: false,
        member: inClass,
        exported: !w.startsWith('_'),
        ...(fieldBase ? { base: fieldBase } : {}),
      });
      continue;
    }
    if (PY_KEYWORDS.has(w)) continue;
    const dotted = isP(i - 1, '.');
    const isSuperCall =
      dotted && isP(i - 2, ')') && isP(i - 3, '(') && isId(i - 4) && s(i - 4) === 'super';
    let receiver: string | null = isSuperCall ? 'super' : dotted && isId(i - 2) ? s(i - 2) : null;
    const qual: RawCall['qual'] = dotted
      ? receiver === 'self' || receiver === 'cls'
        ? 'this'
        : receiver === 'super'
          ? 'super'
          : 'member'
      : 'none';
    if (dotted && isP(i + 1, '(') && qual === 'member' && receiver !== null) {
      // `self.attr.method(...)` -> class field type map or cross-file `$field:Class.attr`.
      if (isP(i - 3, '.') && isId(i - 4)) {
        const rootName = s(i - 4);
        const clsFrame = currentClassFrame();
        const rootType =
          rootName === 'self' || rootName === 'cls'
            ? (clsFrame?.name ?? null)
            : lookupPyLocal(rootName);
        if (rootType) {
          const ft = classFields.get(rootType)?.get(receiver) ?? `$field:${rootType}.${receiver}`;
          receiver = boundType(ft) ?? receiver;
        }
      } else {
        const localType = lookupPyLocal(receiver);
        if (localType) receiver = boundType(localType) ?? receiver;
      }
    }
    if (isP(i + 1, '('))
      out.calls.push({ name: w, line: t.line[i] as number, qual, receiver, container: ctr });
    else out.refs.push({ name: w, line: t.line[i] as number, container: ctr, member: dotted });
  }
  close(-1, (lastLine || 1) + 1);
  for (const d of out.decls) if (d.endLine < d.line) d.endLine = d.line;
  return out;
}

const BRACE_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'sizeof',
  'new',
  'else',
  'do',
  'match',
  'loop',
  'guard',
  'when',
  'try',
  'throw',
  'case',
  'in',
  'is',
  'as',
  'typeof',
  'defer',
  'go',
  'select',
  'func',
  'fn',
  'fun',
  'let',
  'var',
  'const',
  'static',
  'struct',
  'enum',
  'trait',
  'impl',
  'type',
  'mod',
  'use',
  'pub',
  'class',
  'interface',
  'protocol',
  'extension',
  'object',
  'package',
  'import',
  'self',
  'Self',
  'this',
  'super',
  'where',
  'unsafe',
  'async',
  'await',
  'move',
  'ref',
  'mut',
  'true',
  'false',
  'nil',
  'null',
  'void',
  'override',
  'private',
  'public',
  'protected',
  'internal',
  'open',
  'final',
  'abstract',
  'synchronized',
  'throws',
  'record',
  'namespace',
  'using',
  'crate',
  'extern',
  'dyn',
  'default',
]);

/** Container keywords per language: the next identifier names a type whose body holds members. */
const TYPE_WORDS: Record<string, Set<string>> = {
  go: new Set(['type']),
  rust: new Set(['struct', 'enum', 'trait', 'mod', 'impl', 'union', 'type']),
  swift: new Set(['class', 'struct', 'enum', 'protocol', 'extension', 'actor']),
  java: new Set(['class', 'interface', 'enum', 'record']),
  kotlin: new Set(['class', 'interface', 'object']),
  csharp: new Set(['class', 'interface', 'struct', 'enum', 'record', 'namespace']),
  c: new Set(['struct', 'class', 'namespace', 'union', 'enum']),
};
const FUNC_WORDS: Record<string, Set<string>> = {
  go: new Set(['func']),
  rust: new Set(['fn']),
  swift: new Set(['func', 'init']),
  java: new Set(),
  kotlin: new Set(['fun']),
  csharp: new Set(),
  c: new Set(),
};

const RUST_ITEM_MODIFIERS = new Set(['async', 'unsafe', 'const', 'default', 'extern']);

function scanBraces(text: string, path: string, lang: Lang, maxTokens?: number): FileScan {
  const t = lex(text, lang, maxTokens);
  const match = matchBrackets(t);
  const out: FileScan = {
    path,
    lang,
    decls: [],
    calls: [],
    refs: [],
    imports: [],
    reexports: [],
    tokens: t.n,
    truncated: t.n >= (maxTokens ?? 400_000),
  };
  const s = (i: number): string => tok(t, i);
  const isId = (i: number): boolean => i >= 0 && i < t.n && t.kind[i] === T.Ident;
  const isP = (i: number, p: string): boolean =>
    i >= 0 && i < t.n && t.kind[i] === T.Punct && s(i) === p;
  const typeWords = TYPE_WORDS[lang] ?? new Set<string>();
  const funcWords = FUNC_WORDS[lang] ?? new Set<string>();
  // Frames: brace ranges owned by a declaration (container) or a type (prefix for members).
  interface Frame {
    close: number;
    container: number | null;
    prefix: string | null;
    local: boolean;
    isInterface?: boolean;
    isMod?: boolean;
    isTraitImpl?: boolean;
    traitExported?: boolean;
    goRecvVar?: string | null;
    ownerType?: string | null;
    matchOkType?: string | null;
    matchErrType?: string | null;
    locals: Map<string, string>;
  }
  const frames: Frame[] = [];
  const inlineScopes: { close: number; locals: Map<string, string> }[] = [];
  const pending = new Map<
    number,
    Omit<Frame, 'close' | 'locals'> & { locals?: Map<string, string> }
  >();
  const top = (): Frame | undefined => frames[frames.length - 1];
  const typeFields = new Map<string, Map<string, string>>();
  const fnReturnTypes = new Map<string, string>();
  const lookupLocalType = (varName: string): string | null => {
    for (let k = inlineScopes.length - 1; k >= 0; k--) {
      const hit = inlineScopes[k]!.locals.get(varName);
      if (hit) return hit;
    }
    for (let k = frames.length - 1; k >= 0; k--) {
      const fr = frames[k]!;
      const hit = fr.locals.get(varName);
      if (hit) return hit;
      if (!fr.local) break;
    }
    return null;
  };
  const bindLocalType = (varName: string, typeName: string | null): void => {
    const clean = boundType(typeName);
    if (!clean || varName === '_' || BRACE_KEYWORDS.has(varName)) return;
    const fr = top();
    if (!fr || !fr.local) return;
    if (fr.locals.size < MAX_LOCALS_PER_SCOPE || fr.locals.has(varName)) {
      fr.locals.set(varName, clean);
    }
  };
  const add = (d: Omit<RawDecl, 'id'>): number => {
    const id = out.decls.length;
    const endLine = Math.max(d.line, d.endLine);
    out.decls.push({ ...d, id, endLine });
    return id;
  };
  // Token indices already declared (for Go grouped `const (...)` / `var (...)` LHS identifiers).
  const skipIdToks = new Set<number>();
  // For Rust `Type::<T>::method(...)`: maps `method` token index to its receiver type name.
  const turbofishReceiver = new Map<number, string>();
  // For Rust chained turbofish/state calls `app.state::<T>().method(...)` -> maps `method` token index to `T`.
  const chainedReceiver = new Map<number, string>();
  // Pending Rust impls whose target type was not declared before the impl block in this file.
  const deferredRustImpls: {
    implDeclId: number;
    target: string;
    trait: string | null;
    methodIds: number[];
  }[] = [];
  // Pending Go receiver methods whose struct was not declared before the method in this file.
  const deferredGoMethods: { target: string; methodId: number }[] = [];
  // Per-file budget for angle-bracket scans so adversarial `a::<a::<a::<...` stays strictly O(n).
  let angleBudget = Math.max(4096, t.n * 2);
  const skipAngle = (openIdx: number, maxSteps = 128): number => {
    if (!isP(openIdx, '<') || angleBudget <= 0) return -1;
    let d = 0;
    const limit = Math.min(t.n, openIdx + maxSteps);
    for (let k = openIdx; k < limit; k++) {
      if (--angleBudget <= 0) return -1;
      if (isP(k, '<')) d++;
      else if (isP(k, '>')) d--;
      else if (isP(k, '>>')) d -= 2;
      else if (isP(k, '>>>')) d -= 3;
      else if (isP(k, ';') || isP(k, '{') || isP(k, '}')) return -1;
      if (d <= 0) return k;
    }
    return -1;
  };

  /** What the type parameters between `open` and `close` ask for: `Paid` in `<T: Paid>` and in Go's `[T Paid]`. */
  const readBounds = (open: number, close: number, container: number | null): void => {
    for (let k = open + 2; k < close; k++)
      if (isId(k) && !isP(k - 1, ',') && s(k) !== 'dyn' && s(k - 1) !== 'const')
        out.refs.push({
          name: s(k),
          line: t.line[k] as number,
          container,
          member: isP(k - 1, '::') || isP(k - 1, '.'),
        });
  };

  /** Unwraps Rust type syntax (`&mut Arc<Mutex<Option<Foo>>>`, `State<'_, RepoState>`, `Result<Foo, E>`). */
  const unwrapRustType = (
    start: number,
    end: number,
    selfOwner: string | null,
    recDepth = 0,
  ): string | null => {
    if (recDepth >= MAX_TYPE_DEPTH || start >= end) return null;
    const limit = Math.min(end, start + MAX_TYPE_SCAN);
    let k = start;
    let skips = 0;
    while (k < limit && skips++ < 12) {
      if (isP(k, '&') || isP(k, '*') || isP(k, '::') || isP(k, '(')) {
        k++;
        continue;
      }
      if (isId(k)) {
        const kw = s(k);
        if (
          kw === 'mut' ||
          kw === 'dyn' ||
          kw === 'impl' ||
          kw === 'const' ||
          kw === 'ref' ||
          kw === 'static'
        ) {
          k++;
          continue;
        }
        // Lifetime token stripped of `'` by lex.ts (e.g. `'_` or `'a` before a type or `,`).
        if (
          (kw === '_' || (kw.length === 1 && kw >= 'a' && kw <= 'z')) &&
          (isId(k + 1) || isP(k + 1, '&') || isP(k + 1, ','))
        ) {
          k++;
          if (isP(k, ',')) k++;
          continue;
        }
      }
      break;
    }
    if (k >= limit || !isId(k)) return null;
    const segs: string[] = [s(k)];
    let cur = k;
    while (cur + 2 < limit && segs.length < 8 && isP(cur + 1, '::') && isId(cur + 2)) {
      cur += 2;
      segs.push(s(cur));
    }
    const last = segs[segs.length - 1] as string;
    if (last === 'Self') return boundType(selfOwner);
    if (RUST_WRAPPER_TYPES.has(last) && isP(cur + 1, '<')) {
      let inner = cur + 2;
      let innerSkips = 0;
      while (inner < limit && innerSkips++ < 4) {
        if (
          isId(inner) &&
          (s(inner) === '_' || (s(inner).length === 1 && s(inner) >= 'a' && s(inner) <= 'z')) &&
          isP(inner + 1, ',')
        ) {
          inner += 2;
          continue;
        }
        break;
      }
      return unwrapRustType(inner, limit, selfOwner, recDepth + 1);
    }
    if (!isRustTypeIdent(last)) return null;
    if (segs.length === 1) return boundType(last);
    // Keep crate/module qualified path for cross-file resolution (`speech_macos::SpeechState`, `crate::repo::Settings`).
    const first = segs[0] as string;
    if (first === 'std' || first === 'core' || first === 'alloc') return null;
    const rawPath =
      first === 'crate' || first === 'self' || first === 'super'
        ? adjustRustMod(segs.join('::'))
        : segs.join('::');
    return boundType(rawPath);
  };

  /** Parses a Rust function return type, encoding `Result<T, E>` as `T|E` (or `_|E`) when `E` is non-primitive. */
  const parseRustReturnType = (
    start: number,
    end: number,
    selfOwner: string | null,
  ): string | null => {
    const limit = Math.min(end, start + MAX_TYPE_SCAN);
    let k = start;
    while (k < limit && isP(k, '::')) k++;
    if (k < limit && isId(k)) {
      const segs: string[] = [s(k)];
      let cur = k;
      while (cur + 2 < limit && segs.length < 6 && isP(cur + 1, '::') && isId(cur + 2)) {
        cur += 2;
        segs.push(s(cur));
      }
      if (segs[segs.length - 1] === 'Result' && isP(cur + 1, '<')) {
        const gt = skipAngle(cur + 1, MAX_TYPE_SCAN);
        if (gt >= 0 && gt <= limit) {
          let aDepth = 0;
          let bDepth = 0;
          let comma = -1;
          for (let j = cur + 2; j < gt; j++) {
            const pj = t.kind[j] === T.Punct ? s(j) : '';
            if (pj === '<') aDepth++;
            else if (pj === '>') aDepth = Math.max(0, aDepth - 1);
            else if (pj === '>>') aDepth = Math.max(0, aDepth - 2);
            else if (pj === '>>>') aDepth = Math.max(0, aDepth - 3);
            else if (pj === '(' || pj === '[' || pj === '{') bDepth++;
            else if (pj === ')' || pj === ']' || pj === '}') bDepth = Math.max(0, bDepth - 1);
            else if (aDepth === 0 && bDepth === 0 && pj === ',') {
              comma = j;
              break;
            }
          }
          if (comma > cur + 2) {
            const okT = unwrapRustType(cur + 2, comma, selfOwner);
            const errT = unwrapRustType(comma + 1, gt, selfOwner);
            if (errT) return boundType(`${okT ?? '_'}|${errT}`);
            return okT;
          }
        }
      }
    }
    return unwrapRustType(start, end, selfOwner);
  };

  /** Extracts the leading callee expression (`mod::fn`, `Type::fn`, or `fn`) of a Rust call for `$err:` tracking. */
  const extractRustCallCallee = (
    start: number,
    end: number,
    selfOwner: string | null,
  ): string | null => {
    const limit = Math.min(end, start + MAX_TYPE_SCAN);
    let k = start;
    while (
      k < limit &&
      (isP(k, '&') || isP(k, '*') || (isId(k) && (s(k) === 'mut' || s(k) === 'ref')))
    )
      k++;
    if (k >= limit || !isId(k)) return null;
    const segs: string[] = [s(k)];
    let cur = k;
    while (cur + 2 < limit && segs.length < 8 && isP(cur + 1, '::')) {
      if (isP(cur + 2, '<')) {
        const gt = skipAngle(cur + 2, 64);
        if (gt < 0 || gt >= limit) break;
        if (isP(gt + 1, '::') && isId(gt + 2)) {
          cur = gt + 2;
          segs.push(s(cur));
          continue;
        }
        cur = gt;
        break;
      }
      if (isId(cur + 2)) {
        cur += 2;
        segs.push(s(cur));
      } else {
        break;
      }
    }
    const nextPos = cur + 1;
    if (isP(nextPos, '(') || (isP(nextPos, '::') && isP(nextPos + 1, '<'))) {
      if (segs.length === 1) {
        const head = segs[0] as string;
        return !BRACE_KEYWORDS.has(head) ? head : null;
      }
      const first = segs[0] as string;
      if (first === 'Self' && selfOwner) return `${selfOwner}.${segs.slice(1).join('::')}`;
      return first === 'crate' || first === 'self' || first === 'super'
        ? adjustRustMod(segs.join('::'))
        : segs.join('::');
    }
    // `obj.method(...)`
    if (segs.length === 1 && isP(nextPos, '.') && isId(nextPos + 1) && isP(nextPos + 2, '(')) {
      const head = segs[0] as string;
      const rootType = head === 'self' ? selfOwner : lookupLocalType(head);
      if (rootType && !rootType.startsWith('$')) return `${rootType}.${s(nextPos + 1)}`;
    }
    return null;
  };

  /** Unwraps Go type syntax (`*Foo`, `*pkg.Foo`, `pkg.Storage[T]`). */
  const unwrapGoType = (start: number, end: number): string | null => {
    if (start >= end) return null;
    const limit = Math.min(end, start + MAX_TYPE_SCAN);
    let k = start;
    let stars = 0;
    while (k < limit && isP(k, '*') && stars++ < 4) k++;
    if (k >= limit || !isId(k)) return null;
    const first = s(k);
    if (
      first === 'map' ||
      first === 'chan' ||
      first === 'func' ||
      first === 'struct' ||
      first === 'interface'
    )
      return null;
    if (isP(k + 1, '.') && isId(k + 2)) {
      const second = s(k + 2);
      if (!isGoTypeIdent(second)) return null;
      return boundType(`${first}.${second}`);
    }
    if (!isGoTypeIdent(first)) return null;
    return boundType(first);
  };

  /** Scans a Rust struct body `{ field: Type, ... }` to record field types and property decls. */
  const scanRustStructFields = (
    structId: number,
    structName: string,
    bodyOpen: number,
    bodyClose: number,
  ): void => {
    let fmap = typeFields.get(structName);
    if (!fmap) {
      fmap = new Map();
      typeFields.set(structName, fmap);
    }
    const end = Math.min(bodyClose, t.n - 1);
    let bDepth = 0;
    let aDepth = 0;
    let fieldsFound = 0;
    for (let k = bodyOpen + 1; k < end && fieldsFound < MAX_FIELDS_PER_TYPE; k++) {
      const pk = t.kind[k] === T.Punct ? s(k) : '';
      if (pk === '(' || pk === '[' || pk === '{') {
        bDepth++;
        continue;
      }
      if (pk === ')' || pk === ']' || pk === '}') {
        bDepth = Math.max(0, bDepth - 1);
        continue;
      }
      if (bDepth > 0) continue;
      if (pk === '<') {
        aDepth++;
        continue;
      }
      if (pk === '>') {
        aDepth = Math.max(0, aDepth - 1);
        continue;
      }
      if (pk === '>>') {
        aDepth = Math.max(0, aDepth - 2);
        continue;
      }
      if (pk === '>>>') {
        aDepth = Math.max(0, aDepth - 3);
        continue;
      }
      if (aDepth > 0) continue;
      if (isId(k) && isP(k + 1, ':') && !BRACE_KEYWORDS.has(s(k))) {
        const fieldName = s(k);
        const ft = unwrapRustType(k + 2, end, structName);
        if (ft) {
          if (fmap.size < MAX_FIELDS_PER_TYPE && !fmap.has(fieldName)) fmap.set(fieldName, ft);
          add({
            name: fieldName,
            qualified: qualify(structName, fieldName),
            kind: 'property',
            line: t.line[k] as number,
            endLine: t.line[k] as number,
            container: structId,
            local: false,
            callable: false,
            member: true,
            exported: rustIsPub(k),
            base: ft,
          });
          fieldsFound++;
        }
      }
    }
  };

  /** Scans a Go struct body `{ field *Type; ... }` to record field types and property decls. */
  const scanGoStructFields = (
    structId: number,
    structName: string,
    bodyOpen: number,
    bodyClose: number,
  ): void => {
    let fmap = typeFields.get(structName);
    if (!fmap) {
      fmap = new Map();
      typeFields.set(structName, fmap);
    }
    const end = Math.min(bodyClose, t.n - 1);
    let bDepth = 0;
    let fieldsFound = 0;
    for (let k = bodyOpen + 1; k < end && fieldsFound < MAX_FIELDS_PER_TYPE; k++) {
      const pk = t.kind[k] === T.Punct ? s(k) : '';
      if (pk === '(' || pk === '[' || pk === '{') {
        bDepth++;
        continue;
      }
      if (pk === ')' || pk === ']' || pk === '}') {
        bDepth = Math.max(0, bDepth - 1);
        continue;
      }
      if (bDepth > 0) continue;
      if (!t.bol[k] && !isP(k - 1, ';') && !isP(k - 1, '{')) continue;
      // Find end of this struct field line.
      let lineEnd = k + 1;
      while (lineEnd < end && !t.bol[lineEnd] && !isP(lineEnd, ';')) lineEnd++;
      // Embedded field `*Base` or `pkg.Base` or `Base` (no field name before type).
      if (isP(k, '*') && isId(k + 1)) {
        const emb = unwrapGoType(k, lineEnd);
        if (emb) {
          const shortName = emb.includes('.') ? emb.slice(emb.lastIndexOf('.') + 1) : emb;
          if (!fmap.has(shortName)) fmap.set(shortName, emb);
          const sd = out.decls[structId];
          if (sd) {
            if (!sd.base) sd.base = emb;
            else if (sd.base !== emb) attachImpl(sd, emb);
          }
          fieldsFound++;
        }
        k = lineEnd - 1;
        continue;
      }
      if (!isId(k) || BRACE_KEYWORDS.has(s(k))) {
        k = lineEnd - 1;
        continue;
      }
      // Collect comma-separated field names `a, b *Type`.
      const names: { name: string; tokIdx: number }[] = [{ name: s(k), tokIdx: k }];
      let cur = k + 1;
      while (cur + 1 < lineEnd && isP(cur, ',') && isId(cur + 1) && names.length < 16) {
        names.push({ name: s(cur + 1), tokIdx: cur + 1 });
        cur += 2;
      }
      // If `cur` is at lineEnd or tag string or `.`, this was an embedded type `Base` or `pkg.Base`.
      if (cur >= lineEnd || t.kind[cur] === T.Str || isP(cur, '.')) {
        if (names.length === 1) {
          const emb = unwrapGoType(k, lineEnd);
          if (emb) {
            const shortName = emb.includes('.') ? emb.slice(emb.lastIndexOf('.') + 1) : emb;
            if (!fmap.has(shortName)) fmap.set(shortName, emb);
            const sd = out.decls[structId];
            if (sd) {
              if (!sd.base) sd.base = emb;
              else if (sd.base !== emb) attachImpl(sd, emb);
            }
            fieldsFound++;
          }
        }
        k = lineEnd - 1;
        continue;
      }
      const ft = unwrapGoType(cur, lineEnd);
      if (ft) {
        for (const fn of names) {
          if (fieldsFound >= MAX_FIELDS_PER_TYPE) break;
          if (fmap.size < MAX_FIELDS_PER_TYPE && !fmap.has(fn.name)) fmap.set(fn.name, ft);
          add({
            name: fn.name,
            qualified: qualify(structName, fn.name),
            kind: 'property',
            line: t.line[fn.tokIdx] as number,
            endLine: t.line[fn.tokIdx] as number,
            container: structId,
            local: false,
            callable: false,
            member: true,
            exported: /^[A-Z]/.test(fn.name),
            base: ft,
          });
          fieldsFound++;
        }
      }
      k = lineEnd - 1;
    }
  };

  /** Parses Rust function params `(a: &Foo, mut b: Arc<Mutex<Bar>>)` into a bounded local type map. */
  const parseRustFnParams = (
    openParen: number,
    closeParen: number,
    selfOwner: string | null,
  ): Map<string, string> => {
    const locals = new Map<string, string>();
    const end = Math.min(closeParen, t.n - 1);
    let pDepth = 0;
    let aDepth = 0;
    let count = 0;
    for (let k = openParen + 1; k < end && count < MAX_PARAMS_PER_FN; k++) {
      const pk = t.kind[k] === T.Punct ? s(k) : '';
      if (pk === '(' || pk === '[' || pk === '{') {
        pDepth++;
        continue;
      }
      if (pk === ')' || pk === ']' || pk === '}') {
        pDepth = Math.max(0, pDepth - 1);
        continue;
      }
      if (pDepth > 0) continue;
      if (pk === '<') {
        aDepth++;
        continue;
      }
      if (pk === '>') {
        aDepth = Math.max(0, aDepth - 1);
        continue;
      }
      if (pk === '>>') {
        aDepth = Math.max(0, aDepth - 2);
        continue;
      }
      if (pk === '>>>') {
        aDepth = Math.max(0, aDepth - 3);
        continue;
      }
      if (aDepth > 0) continue;
      if (isId(k) && isP(k + 1, ':') && !BRACE_KEYWORDS.has(s(k))) {
        const pName = s(k);
        if (pName !== '_' && pName !== 'self') {
          const pType = unwrapRustType(k + 2, end, selfOwner);
          if (pType && locals.size < MAX_LOCALS_PER_SCOPE) {
            locals.set(pName, pType);
            count++;
          }
        }
      }
    }
    return locals;
  };

  /** Parses Go function params `(a, b *Foo, s store.Storage)` into a bounded local type map. */
  const parseGoFnParams = (openParen: number, closeParen: number): Map<string, string> => {
    const locals = new Map<string, string>();
    const end = Math.min(closeParen, t.n - 1);
    const pendingNames: string[] = [];
    let pDepth = 0;
    let segStart = openParen + 1;
    let count = 0;
    const flushSegment = (segEnd: number): void => {
      if (segStart >= segEnd || count >= MAX_PARAMS_PER_FN) return;
      if (!isId(segStart)) {
        pendingNames.length = 0;
        return;
      }
      const first = s(segStart);
      if (segStart + 1 >= segEnd) {
        // Grouped name without type yet: e.g. `a` in `a, b *Foo`.
        if (!BRACE_KEYWORDS.has(first) && first !== '_' && pendingNames.length < 16)
          pendingNames.push(first);
        return;
      }
      // `name Type` or `name ...Type`.
      let typeStart = segStart + 1;
      if (isP(typeStart, '...')) typeStart++;
      const pType = unwrapGoType(typeStart, segEnd);
      if (pType) {
        for (const prev of pendingNames) {
          if (locals.size < MAX_LOCALS_PER_SCOPE) locals.set(prev, pType);
          count++;
        }
        if (!BRACE_KEYWORDS.has(first) && first !== '_' && locals.size < MAX_LOCALS_PER_SCOPE) {
          locals.set(first, pType);
          count++;
        }
      }
      pendingNames.length = 0;
    };
    for (let k = openParen + 1; k <= end; k++) {
      if (k === end) {
        flushSegment(k);
        break;
      }
      const pk = t.kind[k] === T.Punct ? s(k) : '';
      if (pk === '(' || pk === '[' || pk === '{') {
        pDepth++;
        continue;
      }
      if (pk === ')' || pk === ']' || pk === '}') {
        pDepth = Math.max(0, pDepth - 1);
        continue;
      }
      if (pDepth === 0 && pk === ',') {
        flushSegment(k);
        segStart = k + 1;
      }
    }
    return locals;
  };

  /** Parses Go return type between closing `)` and `{` (or end-of-line in interfaces). */
  const parseGoReturnType = (retStart: number, retEnd: number): string | null => {
    if (retStart >= retEnd) return null;
    if (isP(retStart, '(')) {
      const m = match[retStart] as number;
      const innerEnd = m >= 0 && m < retEnd ? m : retEnd;
      let pDepth = 0;
      let segStart = retStart + 1;
      for (let k = retStart + 1; k <= innerEnd; k++) {
        const pk = k < innerEnd && t.kind[k] === T.Punct ? s(k) : '';
        if (pk === '(' || pk === '[' || pk === '{') {
          pDepth++;
          continue;
        }
        if (pk === ')' || pk === ']' || pk === '}') {
          pDepth = Math.max(0, pDepth - 1);
          continue;
        }
        if (k === innerEnd || (pDepth === 0 && pk === ',')) {
          // Could be `*Foo` or named return `res *Foo`.
          let cand = unwrapGoType(segStart, k);
          if (!cand && isId(segStart) && segStart + 1 < k) {
            cand = unwrapGoType(segStart + 1, k);
          }
          if (cand) return cand;
          segStart = k + 1;
        }
      }
      return null;
    }
    return unwrapGoType(retStart, retEnd);
  };

  /** Infers the type of a Rust RHS expression starting at `rhsStart` (strictly bounded, O(1) tokens). */
  const inferRustExprType = (
    rhsStart: number,
    rhsEnd: number,
    selfOwner: string | null,
    recDepth = 0,
  ): string | null => {
    if (recDepth >= MAX_TYPE_DEPTH) return null;
    const limit = Math.min(rhsEnd, rhsStart + MAX_TYPE_SCAN);
    let k = rhsStart;
    while (
      k < limit &&
      (isP(k, '&') || isP(k, '*') || (isId(k) && (s(k) === 'mut' || s(k) === 'ref')))
    )
      k++;
    if (k >= limit || !isId(k)) return null;

    // Collect leading `::` path segments (`mod::Foo::new`, `repo::load`, `Self::new`, `Foo`).
    const segs: string[] = [s(k)];
    let cur = k;
    let typeArgType: string | null = null;
    while (cur + 2 < limit && segs.length < 8 && isP(cur + 1, '::')) {
      if (isP(cur + 2, '<')) {
        const gt = skipAngle(cur + 2, 64);
        if (gt < 0 || gt >= limit) break;
        if (isP(gt + 1, '::') && isId(gt + 2)) {
          cur = gt + 2;
          segs.push(s(cur));
          continue;
        }
        cur = gt;
        break;
      }
      if (isId(cur + 2)) {
        cur += 2;
        segs.push(s(cur));
      } else {
        break;
      }
    }

    let curType: string | null = null;
    let nextPos = cur + 1;

    // 1. Struct literal `[mod::]Foo { ... }`
    if (isP(nextPos, '{') && isRustTypeIdent(segs[segs.length - 1] as string)) {
      const first = segs[0] as string;
      const full =
        first === 'crate' || first === 'self' || first === 'super'
          ? adjustRustMod(segs.join('::'))
          : segs.join('::');
      return boundType(full);
    }

    // 2. Associated call `[mod::]Foo::new(...)` or module function call `repo::load(...)` or bare `fn(...)`
    if (isP(nextPos, '(') || (isP(nextPos, '::') && isP(nextPos + 1, '<'))) {
      let callOpen = -1;
      let callClose = -1;
      if (isP(nextPos, '::') && isP(nextPos + 1, '<')) {
        const gt = skipAngle(nextPos + 1, 64);
        if (gt >= 0 && isP(gt + 1, '(')) {
          callOpen = gt + 1;
          callClose = match[gt + 1] as number;
        }
      } else if (isP(nextPos, '(')) {
        callOpen = nextPos;
        callClose = match[nextPos] as number;
      }
      const last = segs[segs.length - 1] as string;
      if (segs.length >= 2) {
        const prev = segs[segs.length - 2] as string;
        if (
          RUST_WRAPPER_TYPES.has(prev) &&
          (RUST_CTOR_METHODS.has(last) || last === 'with_capacity')
        ) {
          if (callOpen >= 0 && callClose > callOpen + 1 && callClose <= limit) {
            curType = inferRustExprType(callOpen + 1, callClose, selfOwner, recDepth + 1);
          }
        } else if (prev === 'Self' && selfOwner) {
          curType =
            fnReturnTypes.get(`${selfOwner}.${last}`) ??
            (RUST_CTOR_METHODS.has(last) || last.startsWith('with_')
              ? selfOwner
              : `$ret:${selfOwner}.${last}`);
        } else if (isRustTypeIdent(prev)) {
          const typeSegs = segs.slice(0, -1);
          const tFirst = typeSegs[0] as string;
          const ownerPath =
            tFirst === 'crate' || tFirst === 'self' || tFirst === 'super'
              ? adjustRustMod(typeSegs.join('::'))
              : typeSegs.join('::');
          curType =
            fnReturnTypes.get(`${prev}.${last}`) ??
            (RUST_CTOR_METHODS.has(last) || last.startsWith('with_')
              ? ownerPath
              : `$ret:${ownerPath}::${last}`);
        } else {
          const first = segs[0] as string;
          const fnPath =
            first === 'crate' || first === 'self' || first === 'super'
              ? adjustRustMod(segs.join('::'))
              : segs.join('::');
          curType = fnReturnTypes.get(fnPath) ?? `$ret:${fnPath}`;
        }
      } else if (
        (last === 'Some' || last === 'Ok') &&
        callOpen >= 0 &&
        callClose > callOpen + 1 &&
        callClose <= limit
      ) {
        curType = inferRustExprType(callOpen + 1, callClose, selfOwner, recDepth + 1);
      } else if (!BRACE_KEYWORDS.has(last)) {
        curType = fnReturnTypes.get(last) ?? `$ret:${last}`;
      }
      nextPos = callClose >= 0 && callClose < limit ? callClose + 1 : limit;
    } else if (segs.length === 1) {
      const head = segs[0] as string;
      if (head === 'self') curType = selfOwner;
      else curType = lookupLocalType(head);
    }

    // Walk up to 6 chained `.field`, `.state::<T>()`, `.lock()`, `.unwrap()`, `.method()` steps!
    let hops = 0;
    while (nextPos < limit && hops++ < 6) {
      if (isP(nextPos, '?') || isP(nextPos, ';')) {
        if (isP(nextPos, ';')) break;
        nextPos++;
        continue;
      }
      if (!isP(nextPos, '.') || !isId(nextPos + 1)) break;
      const member = s(nextPos + 1);
      if (isId(nextPos + 1) && isP(nextPos + 2, '::') && isP(nextPos + 3, '<')) {
        const gt = skipAngle(nextPos + 3, 64);
        if (gt < 0 || gt >= limit) break;
        if (RUST_STATE_GETTERS.has(member)) {
          typeArgType = unwrapRustType(nextPos + 4, gt + 1, selfOwner);
          if (typeArgType) curType = typeArgType;
        }
        if (isP(gt + 1, '(')) {
          const mc = match[gt + 1] as number;
          nextPos = mc >= 0 && mc < limit ? mc + 1 : limit;
          continue;
        }
        nextPos = gt + 1;
        continue;
      }
      if (isP(nextPos + 2, '(')) {
        const mc = match[nextPos + 2] as number;
        if (RUST_TRANSPARENT_METHODS.has(member)) {
          // Transparent wrapper accessor (`lock`, `unwrap`, `clone`, `ok`, `as_ref`, etc.): keep `curType`.
        } else if (curType) {
          const knownRet = fnReturnTypes.get(`${curType}.${member}`);
          if (knownRet) curType = knownRet;
          else if (!curType.startsWith('$ret:') && !curType.startsWith('$field:')) {
            curType = `$ret:${curType}.${member}`;
          } else {
            curType = null;
          }
        }
        nextPos = mc >= 0 && mc < limit ? mc + 1 : limit;
        continue;
      }
      // Field read `.field`
      if (curType) {
        const knownField = typeFields.get(curType)?.get(member);
        if (knownField) curType = knownField;
        else if (!curType.startsWith('$field:') && !curType.startsWith('$ret:')) {
          curType = `$field:${curType}.${member}`;
        } else {
          curType = null;
        }
      }
      nextPos += 2;
    }

    return boundType(curType);
  };

  /** Infers the type of a Go RHS expression starting at `rhsStart` (strictly bounded). */
  const inferGoExprType = (
    rhsStart: number,
    rhsEnd: number,
    selfOwner: string | null,
    recvVar: string | null,
  ): string | null => {
    const limit = Math.min(rhsEnd, rhsStart + MAX_TYPE_SCAN);
    const k = rhsStart;
    if (k >= limit) return null;
    // `&Foo{...}` or `&pkg.Foo{...}`
    if (isP(k, '&') && isId(k + 1)) {
      const head = s(k + 1);
      if (isP(k + 2, '.') && isId(k + 3) && isP(k + 4, '{')) {
        return boundType(`${head}.${s(k + 3)}`);
      }
      if (isP(k + 2, '{') && isGoTypeIdent(head)) {
        return boundType(head);
      }
      if (isP(k + 2, '[')) {
        const bm = match[k + 2] as number;
        if (bm >= 0 && bm < limit && isP(bm + 1, '{') && isGoTypeIdent(head))
          return boundType(head);
      }
    }
    if (!isId(k)) return null;
    const head = s(k);
    // `new(Foo)` or `new(pkg.Foo)`
    if (head === 'new' && isP(k + 1, '(')) {
      const m = match[k + 1] as number;
      if (m >= 0 && m <= limit) return unwrapGoType(k + 2, m);
    }
    // `Foo{...}` or `pkg.Foo{...}`
    if (isP(k + 1, '{') && isGoTypeIdent(head)) return boundType(head);
    if (isP(k + 1, '.') && isId(k + 2) && isP(k + 3, '{')) {
      return boundType(`${head}.${s(k + 2)}`);
    }
    // `NewFoo(...)` or `pkg.NewFoo(...)` or `r.store.Get()` or `r.store`
    if (isP(k + 1, '(')) {
      return boundType(fnReturnTypes.get(head) ?? `$ret:${head}`);
    }
    if (isP(k + 1, '.') && isId(k + 2)) {
      const second = s(k + 2);
      const rootType = recvVar && head === recvVar ? selfOwner : lookupLocalType(head);
      if (isP(k + 3, '(')) {
        if (rootType) {
          return boundType(
            fnReturnTypes.get(`${rootType}.${second}`) ?? `$ret:${rootType}.${second}`,
          );
        }
        return boundType(fnReturnTypes.get(`${head}.${second}`) ?? `$ret:${head}.${second}`);
      }
      if (rootType) {
        const ft = typeFields.get(rootType)?.get(second) ?? `$field:${rootType}.${second}`;
        if (isP(k + 3, '.') && isId(k + 4) && isP(k + 5, '(')) {
          const meth = s(k + 4);
          return boundType(
            fnReturnTypes.get(`${ft}.${meth}`) ??
              (!ft.startsWith('$') ? `$ret:${ft}.${meth}` : null),
          );
        }
        return boundType(ft);
      }
    }
    return lookupLocalType(head);
  };
  const rustIsPub = (idx: number): boolean => {
    let k = idx - 1;
    for (let steps = 0; steps < 12 && k >= 0; steps++) {
      if (t.kind[k] === T.Str && k > 0 && isId(k - 1) && s(k - 1) === 'extern') {
        k -= 2;
        continue;
      }
      if (isId(k) && RUST_ITEM_MODIFIERS.has(s(k))) {
        k--;
        continue;
      }
      if (isP(k, ')')) {
        // Handle `pub(crate)`, `pub(super)`, `pub(in crate::a)`.
        let pDepth = 1;
        let p = k - 1;
        let pSteps = 0;
        while (p >= 0 && pDepth > 0 && pSteps++ < 16) {
          if (isP(p, ')')) pDepth++;
          else if (isP(p, '(')) pDepth--;
          else if (isP(p, ';') || isP(p, '{') || isP(p, '}')) return false;
          p--;
        }
        if (pDepth === 0 && p >= 0 && isId(p) && s(p) === 'pub') return true;
        return false;
      }
      return isId(k) && s(k) === 'pub';
    }
    return false;
  };
  /** How far the declarations were looked through for each type: thousands of methods ask for the same one. */
  const topTypes = new Map<string, { looked: number; found: RawDecl | undefined }>();
  /**
   * Not the `type Value = Value` of an impl. That one stands inside the methods that would be put
   * into it, and whoever follows their containers would never come to an end.
   */
  const findTopType = (typeName: string): RawDecl | undefined => {
    const known = topTypes.get(typeName) ?? { looked: 0, found: undefined };
    topTypes.set(typeName, known);
    for (; !known.found && known.looked < out.decls.length; known.looked++) {
      const d = out.decls[known.looked] as RawDecl;
      if (
        d.name === typeName &&
        !d.local &&
        (d.kind === 'class' || d.kind === 'type') &&
        (d.container === null || out.decls[d.container]?.kind === 'module')
      )
        known.found = d;
    }
    return known.found;
  };
  const attachImpl = (decl: RawDecl, traitName: string): void => {
    if (!decl.impls) decl.impls = [];
    if (decl.impls.length < MAX_IMPLS && !decl.impls.includes(traitName))
      decl.impls.push(traitName);
  };
  const rustModDepth = (): number => {
    let d = 0;
    for (const fr of frames) if (fr.isMod) d++;
    return d;
  };
  const adjustRustMod = (rawFrom: string): string => {
    let md = rustModDepth();
    let cur = rawFrom;
    while (md > 0) {
      if (cur === 'super') {
        cur = 'self';
        md--;
      } else if (cur.startsWith('super::')) {
        const rest = cur.slice('super::'.length);
        cur = rest === 'super' || rest.startsWith('super::') ? rest : `self::${rest}`;
        md--;
      } else {
        break;
      }
    }
    return cur;
  };
  const bodyAfterParams = (close: number): number => {
    for (let j = close + 1; j < t.n && j < close + 200; j++) {
      if (isP(j, '{')) return j;
      if (isP(j, ';') || isP(j, '}') || (isP(j, '=') && lang !== 'swift')) return -1;
      if (isP(j, '(') || isP(j, '[')) {
        const m = match[j] as number;
        if (m < 0 || m >= t.n) return -1;
        j = m;
      }
    }
    return -1;
  };
  // Inside a Go interface body, skip over method parameter/return parens so multiline params are not misread as method names.
  let goIfaceSkipUntil = -1;
  // Watermark for Go grouped `const (...)` / `var (...)` blocks so pathological nested unclosed `const (` stays strictly O(n).
  let goBlockUntil = -1;
  // Maps closing `)` token index of a Rust call to its callee expression so `.map_err(|e| ...)` resolves `e` even with nested calls inside arguments.
  const rustCallByCloseTok = new Map<number, string>();
  for (let i = 0; i < t.n; i++) {
    while (frames.length > 0 && i > (top() as Frame).close) frames.pop();
    while (inlineScopes.length > 0 && i > inlineScopes[inlineScopes.length - 1]!.close)
      inlineScopes.pop();
    if (t.kind[i] === T.Punct) {
      if (isP(i, '{')) {
        const p = pending.get(i);
        const f = top();
        frames.push({
          close: match[i] as number,
          container: p ? p.container : (f?.container ?? null),
          prefix: p ? p.prefix : null,
          local: p ? p.local : (f?.local ?? false),
          isInterface: p?.isInterface ?? false,
          isMod: p?.isMod ?? false,
          isTraitImpl: p?.isTraitImpl ?? false,
          traitExported: p?.traitExported ?? false,
          goRecvVar: p ? (p.goRecvVar ?? null) : (f?.goRecvVar ?? null),
          ownerType: p ? (p.ownerType ?? f?.ownerType ?? null) : (f?.ownerType ?? null),
          matchOkType: p?.matchOkType ?? null,
          matchErrType: p?.matchErrType ?? null,
          locals: p?.locals ? new Map(p.locals) : new Map(),
        });
      }
      continue;
    }
    if (!isId(i)) continue;
    if (skipIdToks.has(i)) continue;
    const w = s(i);
    const f = top();
    const ctr = f?.container ?? null;
    const local = f?.local ?? false;
    const prefix = f?.prefix ?? null;
    // Go interface body: method signatures `Name(args) ret` and embedded interfaces.
    if (lang === 'go' && f?.isInterface && i > goIfaceSkipUntil && !BRACE_KEYWORDS.has(w)) {
      if (isP(i + 1, '(') && (t.bol[i] || isP(i - 1, '{') || isP(i - 1, ';'))) {
        const close = match[i + 1] as number;
        const endTok = close >= 0 && close < t.n ? close : i;
        let retEnd = endTok + 1;
        while (retEnd < t.n && !t.bol[retEnd] && !isP(retEnd, ';') && !isP(retEnd, '}')) retEnd++;
        const retType = endTok + 1 < retEnd ? parseGoReturnType(endTok + 1, retEnd) : null;
        if (retType && prefix) fnReturnTypes.set(`${prefix}.${w}`, retType);
        add({
          name: w,
          qualified: prefix ? qualify(prefix, w) : w,
          kind: 'method',
          line: t.line[i] as number,
          endLine: t.line[endTok] as number,
          container: ctr,
          local: false,
          callable: true,
          member: true,
          exported: /^[A-Z]/.test(w),
          ...(retType ? { base: retType } : {}),
        });
        goIfaceSkipUntil = endTok;
        continue;
      }
      // Embedded interface inside Go interface (e.g. `Reader` or `io.Closer`).
      if (t.bol[i] && ctr !== null && !isP(i + 1, '(')) {
        const embedded = isP(i + 1, '.') && isId(i + 2) ? s(i + 2) : w;
        const ifaceDecl = out.decls[ctr];
        if (ifaceDecl) attachImpl(ifaceDecl, embedded);
      }
    }
    // Imports, for resolution by package (Go) or module tree (Rust).
    if (lang === 'go' && w === 'import') {
      const defaultGoLocal = (from: string): string => {
        const parts = from.split('/').filter(Boolean);
        if (parts.length >= 2 && /^v\d+$/.test(parts[parts.length - 1]!))
          return parts[parts.length - 2]!;
        return parts[parts.length - 1] ?? from;
      };
      const one = (q: number): void => {
        let alias: string | null = null;
        if (isId(q) || isP(q, '.') || isP(q, '_')) {
          alias = s(q);
          q++;
        }
        if (t.kind[q] === T.Str) {
          const from = s(q);
          if (alias === '_') return;
          const local = alias === '.' ? '*' : (alias ?? defaultGoLocal(from));
          out.imports.push({ local, imported: '*', from, line: t.line[q] as number });
        }
      };
      if (isP(i + 1, '(')) {
        const m = Math.min(match[i + 1] as number, t.n - 1);
        for (let q = i + 2; q < m; q++) {
          if (t.kind[q] === T.Str) {
            const hasPrefix =
              (isId(q - 1) || isP(q - 1, '.') || isP(q - 1, '_')) && t.line[q - 1] === t.line[q];
            one(hasPrefix ? q - 1 : q);
          }
        }
        i = m;
      } else one(i + 1);
      continue;
    }
    // Rust `use` import trees: `use crate::a::{self, B, C as D};`, `pub use ...;`, `use super::*;`.
    if (lang === 'rust' && w === 'use') {
      const isPub = rustIsPub(i);
      const useLine = t.line[i] as number;
      const prefixStack: string[] = [''];
      let segs: string[] = [];
      let emitted = 0;
      const pubReexports = new Map<string, Map<string, string>>();
      const flushLeaf = (alias: string | null): void => {
        if (segs.length === 0 || emitted >= MAX_USE_ITEMS) {
          segs = [];
          return;
        }
        const base = prefixStack[prefixStack.length - 1] ?? '';
        const full = base ? [...base.split('::'), ...segs] : [...segs];
        segs = [];
        if (full.length === 0) return;
        const last = full[full.length - 1] as string;
        if (last === '*') {
          const from = adjustRustMod(full.slice(0, -1).join('::'));
          if (from && from.length <= MAX_IMPORT_PATH) {
            out.imports.push({
              local: '*',
              imported: '*',
              from,
              line: useLine,
              ...(isPub ? { reexport: true } : {}),
            });
            if (isPub) out.reexports.push({ from, names: null });
            emitted++;
          }
          return;
        }
        if (last === 'self') {
          const modSegs = full.slice(0, -1);
          if (modSegs.length === 0) return;
          const from = adjustRustMod(modSegs.join('::'));
          const local = alias ?? (modSegs[modSegs.length - 1] as string);
          if (local !== '_' && from.length <= MAX_IMPORT_PATH) {
            out.imports.push({
              local,
              imported: '*',
              from,
              line: useLine,
              ...(isPub ? { reexport: true } : {}),
            });
            if (isPub && modSegs.length >= 2) {
              const parentFrom = adjustRustMod(modSegs.slice(0, -1).join('::'));
              const origMod = modSegs[modSegs.length - 1] as string;
              if (parentFrom.length <= MAX_IMPORT_PATH) {
                let m = pubReexports.get(parentFrom);
                if (!m) {
                  m = new Map();
                  pubReexports.set(parentFrom, m);
                }
                m.set(local, origMod);
              }
            }
            emitted++;
          }
          return;
        }
        if (full.length === 1) {
          const from = adjustRustMod(last);
          const local = alias ?? last;
          if (local !== '_' && from.length <= MAX_IMPORT_PATH) {
            out.imports.push({
              local,
              imported: '*',
              from,
              line: useLine,
              ...(isPub ? { reexport: true } : {}),
            });
            emitted++;
          }
          return;
        }
        const from = adjustRustMod(full.slice(0, -1).join('::'));
        const local = alias ?? last;
        if (local === '_') {
          out.refs.push({ name: last, line: useLine, container: ctr, member: false });
          return;
        }
        if (from.length <= MAX_IMPORT_PATH) {
          out.imports.push({
            local,
            imported: last,
            from,
            line: useLine,
            ...(isPub ? { reexport: true } : {}),
          });
          if (isPub) {
            let m = pubReexports.get(from);
            if (!m) {
              m = new Map();
              pubReexports.set(from, m);
            }
            m.set(local, last);
          }
          emitted++;
        }
      };
      let k = i + 1;
      const limit = Math.min(t.n, i + 1 + MAX_USE_TOKENS);
      while (k < limit) {
        if (isP(k, ';')) {
          flushLeaf(null);
          break;
        }
        if (isP(k, '::')) {
          k++;
          continue;
        }
        if (isP(k, '{')) {
          const base = prefixStack[prefixStack.length - 1] ?? '';
          const nextPrefix =
            segs.length > 0 ? (base ? `${base}::${segs.join('::')}` : segs.join('::')) : base;
          if (prefixStack.length < MAX_USE_DEPTH) prefixStack.push(nextPrefix);
          segs = [];
          k++;
          continue;
        }
        if (isP(k, '}')) {
          flushLeaf(null);
          if (prefixStack.length > 1) prefixStack.pop();
          k++;
          continue;
        }
        if (isP(k, ',')) {
          flushLeaf(null);
          k++;
          continue;
        }
        if (isP(k, '*')) {
          segs.push('*');
          k++;
          continue;
        }
        if (isId(k)) {
          const id = s(k);
          if (id === 'as' && isId(k + 1)) {
            flushLeaf(s(k + 1));
            k += 2;
            continue;
          }
          if (segs.length < 32) segs.push(id);
          k++;
          continue;
        }
        flushLeaf(null);
        break;
      }
      for (const [from, names] of pubReexports) out.reexports.push({ from, names });
      i = Math.min(k, t.n - 1);
      continue;
    }
    // Rust external module declaration `mod foo;` / `pub mod foo;`.
    if (lang === 'rust' && w === 'mod' && isId(i + 1) && isP(i + 2, ';')) {
      const modName = s(i + 1);
      const isPub = rustIsPub(i);
      const from = adjustRustMod(`self::${modName}`);
      if (from.length <= MAX_IMPORT_PATH) {
        out.imports.push({
          local: modName,
          imported: '*',
          from,
          line: t.line[i] as number,
          ...(isPub ? { reexport: true } : {}),
        });
      }
      i += 2;
      continue;
    }
    if (typeWords.has(w) && (isId(i + 1) || (lang === 'rust' && w === 'impl'))) {
      // Rust `impl<T> [Trait for] Type { ... }`: attach trait into `impls` and bind methods.
      // Exclude `impl Trait` in parameter/return/type positions (`x: impl T`, `-> impl T`, `&impl T`).
      if (lang === 'rust' && w === 'impl') {
        const isImplTraitType =
          isP(i - 1, ':') ||
          isP(i - 1, '->') ||
          isP(i - 1, '&') ||
          isP(i - 1, ',') ||
          isP(i - 1, '(') ||
          isP(i - 1, '<') ||
          (isId(i - 1) && (s(i - 1) === 'mut' || s(i - 1) === 'ref'));
        if (isImplTraitType) continue;
        let q = i + 1;
        const limit = Math.min(t.n, i + 120);
        if (isP(q, '<')) {
          const gt = skipAngle(q, 120);
          if (gt >= 0) {
            readBounds(q, gt, ctr);
            q = gt + 1;
          }
        }
        let body = -1;
        let forPos = -1;
        let wherePos = -1;
        for (let scan = q; scan < limit; scan++) {
          if (isP(scan, '{')) {
            body = scan;
            break;
          }
          if (isP(scan, ';') || isP(scan, ')')) break;
          if (isP(scan, '<')) {
            const gt = skipAngle(scan, 120);
            if (gt >= 0) {
              scan = gt;
              continue;
            }
          }
          if (isId(scan) && s(scan) === 'for' && forPos < 0 && wherePos < 0) forPos = scan;
          if (isId(scan) && s(scan) === 'where' && wherePos < 0) wherePos = scan;
        }
        if (body >= 0 && !pending.has(body)) {
          const lastTypeIdent = (
            startIdx: number,
            endIdx: number,
          ): { name: string | null; tokIdx: number } => {
            let best: string | null = null;
            let bestIdx = -1;
            for (let k = startIdx; k < endIdx; k++) {
              if (isP(k, '<')) {
                const gt = skipAngle(k, 120);
                if (gt >= 0) {
                  k = gt;
                  continue;
                }
              }
              if (isP(k, '(') || isP(k, '[')) {
                const m = match[k] as number;
                if (m >= 0 && m < endIdx) {
                  k = m;
                  continue;
                }
              }
              if (isId(k) && !BRACE_KEYWORDS.has(s(k))) {
                best = s(k);
                bestIdx = k;
              }
            }
            return { name: best, tokIdx: bestIdx };
          };
          const endOfTarget = wherePos >= 0 ? wherePos : body;
          const traitHit = forPos >= 0 ? lastTypeIdent(q, forPos) : { name: null, tokIdx: -1 };
          const targetHit =
            forPos >= 0 ? lastTypeIdent(forPos + 1, endOfTarget) : lastTypeIdent(q, endOfTarget);
          const targetName = targetHit.name;
          const traitName = traitHit.name;
          if (traitName && traitHit.tokIdx >= 0) {
            out.refs.push({
              name: traitName,
              line: t.line[traitHit.tokIdx] as number,
              container: ctr,
              member: isP(traitHit.tokIdx - 1, '::'),
            });
          }
          if (targetName && targetHit.tokIdx >= 0) {
            out.refs.push({
              name: targetName,
              line: t.line[targetHit.tokIdx] as number,
              container: ctr,
              member: isP(targetHit.tokIdx - 1, '::'),
            });
          }
          if (targetName) {
            const end = match[body] as number;
            const existing = findTopType(targetName);
            let implContainer: number | null = ctr;
            if (existing) {
              if (traitName) attachImpl(existing, traitName);
              implContainer = existing.id;
            } else {
              const implId = add({
                name: targetName,
                qualified: targetName,
                kind: 'impl',
                line: t.line[i] as number,
                endLine: t.line[Math.min(end, t.n - 1)] as number,
                container: ctr,
                local,
                callable: false,
                member: false,
                exported: false,
                ...(traitName ? { impls: [traitName] } : {}),
              });
              implContainer = implId;
              deferredRustImpls.push({
                implDeclId: implId,
                target: targetName,
                trait: traitName,
                methodIds: [],
              });
            }
            pending.set(body, {
              container: implContainer,
              prefix: targetName,
              local: false,
              isTraitImpl: traitName !== null,
              ownerType: targetName,
            });
            i = body - 1;
            continue;
          }
        }
      }
      // Rust type alias `type Alias = Target;` or unit/tuple struct `struct Unit;` / `struct Wrap(T);`.
      if (lang === 'rust' && w === 'type' && isId(i + 1)) {
        const name = s(i + 1);
        add({
          name,
          qualified: prefix ? qualify(prefix, name) : name,
          kind: 'type',
          line: t.line[i + 1] as number,
          endLine: t.line[i + 1] as number,
          container: ctr,
          local,
          callable: false,
          member: prefix !== null,
          exported: rustIsPub(i),
        });
        i++;
        continue;
      }
      let name: string | null = null;
      let q = i + 1;
      let body = -1;
      let goKindWord = '';
      if (lang === 'go' && isId(i + 1)) {
        name = s(i + 1);
        let gk = i + 2;
        if (isP(gk, '[')) {
          const m = match[gk] as number;
          if (m >= 0 && m < t.n) {
            if (m < i + 120) readBounds(gk, m, ctr);
            gk = m + 1;
          }
        }
        if (isId(gk)) goKindWord = s(gk);
      }
      for (; q < t.n && q < i + 120; q++) {
        if (isP(q, '{')) {
          body = q;
          break;
        }
        if (isP(q, ';') || isP(q, '(') || isP(q, '=')) break;
        if (isId(q) && name === null && !BRACE_KEYWORDS.has(s(q))) name = s(q);
        if (isP(q, '<')) {
          const gt = skipAngle(q, 120);
          if (gt >= 0) {
            if (lang === 'rust') readBounds(q, gt, ctr);
            q = gt;
          }
        }
        if (lang === 'go' && isP(q, '[')) {
          const m = match[q] as number;
          if (m >= 0 && m < i + 120) q = m;
        }
      }
      if (name && lang === 'go' && goKindWord !== 'struct' && goKindWord !== 'interface') {
        // `type Name = X` or `type Name int`: a type without members.
        add({
          name,
          qualified: name,
          kind: 'type',
          line: t.line[i + 1] as number,
          endLine: t.line[i + 1] as number,
          container: ctr,
          local,
          callable: false,
          member: false,
          exported: /^[A-Z]/.test(name),
        });
        continue;
      }
      // Rust unit/tuple struct `pub struct Foo;` or `pub struct Foo(u32);`.
      if (name && lang === 'rust' && w === 'struct' && body < 0 && (isP(q, ';') || isP(q, '('))) {
        const qualified = prefix ? qualify(prefix, name) : name;
        add({
          name,
          qualified,
          kind: 'class',
          line: t.line[i + 1] as number,
          endLine: t.line[
            Math.min(isP(q, '(') && (match[q] as number) < t.n ? (match[q] as number) : q, t.n - 1)
          ] as number,
          container: ctr,
          local,
          callable: false,
          member: prefix !== null,
          exported: rustIsPub(i),
        });
        i++;
        continue;
      }
      if (name && body >= 0) {
        const end = match[body] as number;
        const qualified =
          prefix && w !== 'impl' && w !== 'extension' ? qualify(prefix, name) : name;
        const isIface =
          (lang === 'go' && goKindWord === 'interface') ||
          w === 'trait' ||
          w === 'interface' ||
          w === 'protocol';
        const kind = w === 'mod' || w === 'namespace' ? 'module' : isIface ? 'interface' : 'class';
        const exported =
          lang === 'go' ? /^[A-Z]/.test(name) : lang === 'rust' ? rustIsPub(i) : true;
        const id =
          w === 'impl' || w === 'extension'
            ? null
            : add({
                name,
                qualified,
                kind,
                line: t.line[i + 1] as number,
                endLine: t.line[Math.min(end, t.n - 1)] as number,
                container: ctr,
                local,
                callable: false,
                member: prefix !== null,
                exported,
              });
        if (id !== null && lang === 'rust' && w === 'struct') {
          scanRustStructFields(id, name, body, end);
        } else if (id !== null && lang === 'go' && goKindWord === 'struct') {
          scanGoStructFields(id, name, body, end);
        }
        pending.set(body, {
          container: id ?? ctr,
          prefix: qualified,
          local: false,
          isInterface: lang === 'go' && goKindWord === 'interface',
          isMod: lang === 'rust' && w === 'mod',
          traitExported: lang === 'rust' && w === 'trait' ? exported : false,
          ownerType: kind === 'class' ? name : null,
        });
        i = body - 1;
        continue;
      }
    }
    // Functions by keyword (Go, Rust, Swift, Kotlin), including Go methods `func (r *T) Name(`.
    if (funcWords.has(w)) {
      let q = i + 1;
      let recv: string | null = null;
      let goRecvVar: string | null = null;
      if (lang === 'go' && isP(q, '(')) {
        const m = match[q] as number;
        const ids: string[] = [];
        for (let r = q + 1; r < m; r++) {
          if (isP(r, '[')) {
            const bm = match[r] as number;
            if (bm >= 0 && bm < m) {
              r = bm;
              continue;
            }
          }
          if (isId(r)) ids.push(s(r));
        }
        if (ids.length >= 2) {
          goRecvVar = ids[0] as string;
          recv = ids[ids.length - 1] as string;
        } else if (ids.length === 1) {
          recv = ids[0] as string;
        }
        q = m + 1;
      }
      if (lang === 'kotlin' && isId(q) && isP(q + 1, '.') && isId(q + 2)) {
        recv = s(q);
        q += 2;
      }
      const nameTok = isId(q) ? q : w === 'init' ? i : -1;
      if (nameTok >= 0) {
        let open = nameTok === i ? i + 1 : nameTok + 1;
        if (isP(open, '<')) {
          const gt = skipAngle(open, 200);
          if (gt >= 0) {
            if (lang === 'rust') readBounds(open, gt, ctr);
            open = gt + 1;
          }
        }
        if (lang === 'go' && isP(open, '[')) {
          const m = match[open] as number;
          if (m >= 0 && m < t.n) {
            if (m < i + 200) readBounds(open, m, ctr);
            open = m + 1;
          }
        }
        if (isP(open, '(')) {
          const close = match[open] as number;
          const body = close >= 0 && close < t.n ? bodyAfterParams(close) : -1;
          const name = s(nameTok);
          const owner = recv ?? prefix;
          const end = body >= 0 ? (match[body] as number) : close;
          let methodContainer = ctr;
          if (lang === 'go' && recv) {
            const structDecl = findTopType(recv);
            if (structDecl) methodContainer = structDecl.id;
          }
          const exported =
            lang === 'go'
              ? /^[A-Z]/.test(name)
              : lang === 'rust'
                ? f?.isTraitImpl
                  ? true
                  : f?.traitExported
                    ? true
                    : rustIsPub(i)
                : true;
          let retType: string | null = null;
          let fnLocals: Map<string, string> | undefined;
          if (lang === 'rust' && close >= 0 && close < t.n) {
            fnLocals = parseRustFnParams(open, close, owner);
            // Parse Rust return type `-> RetType` between `)` and `{` / `;` / `where`.
            const sigLimit = body >= 0 ? body : Math.min(t.n, close + MAX_TYPE_SCAN);
            for (let rk = close + 1; rk < sigLimit; rk++) {
              if (isP(rk, ';') || isP(rk, '{')) break;
              if (isP(rk, '->')) {
                retType = parseRustReturnType(rk + 1, sigLimit, owner);
                break;
              }
            }
          } else if (lang === 'go' && close >= 0 && close < t.n) {
            fnLocals = parseGoFnParams(open, close);
            if (goRecvVar && recv && fnLocals.size < MAX_LOCALS_PER_SCOPE) {
              fnLocals.set(goRecvVar, recv);
            }
            if (body > close + 1) {
              retType = parseGoReturnType(close + 1, body);
            }
          }
          if (retType) {
            const pipe = retType.indexOf('|');
            const okOnly = pipe >= 0 ? retType.slice(0, pipe) : retType;
            if (okOnly && okOnly !== '_')
              fnReturnTypes.set(owner ? `${owner}.${name}` : name, okOnly);
          }
          const id = add({
            name,
            qualified: owner ? qualify(owner, name) : name,
            kind: owner ? 'method' : 'function',
            line: t.line[nameTok] as number,
            endLine: t.line[Math.min(end, t.n - 1)] as number,
            container: methodContainer,
            local,
            callable: true,
            member: owner !== null,
            exported,
            ...(retType ? { base: retType } : {}),
          });
          if (lang === 'rust' && ctr !== null) {
            const defImpl = deferredRustImpls.find((d) => d.implDeclId === ctr);
            if (defImpl) defImpl.methodIds.push(id);
          }
          if (lang === 'go' && recv && methodContainer === ctr) {
            deferredGoMethods.push({ target: recv, methodId: id });
          }
          if (body >= 0) {
            pending.set(body, {
              container: id,
              prefix: null,
              local: true,
              goRecvVar,
              ownerType: owner,
              ...(fnLocals ? { locals: fnLocals } : {}),
            });
          }
          i = open;
          continue;
        }
      }
    }
    // Java, C#, C and C++ methods: `Type name(...) {` at type or file level.
    if (
      (lang === 'java' ||
        lang === 'csharp' ||
        lang === 'c' ||
        lang === 'swift' ||
        lang === 'kotlin') &&
      !local &&
      isP(i + 1, '(') &&
      !BRACE_KEYWORDS.has(w) &&
      !isP(i - 1, '.') &&
      !isP(i - 1, '->')
    ) {
      const prev = i - 1;
      const typed =
        (isId(prev) && !BRACE_KEYWORDS.has(s(prev))) ||
        isP(prev, '>') ||
        isP(prev, ']') ||
        isP(prev, '*') ||
        isP(prev, '&') ||
        (isId(prev) &&
          [
            'void',
            'static',
            'public',
            'private',
            'protected',
            'final',
            'override',
            'internal',
          ].includes(s(prev)));
      const close = match[i + 1] as number;
      const body = typed && close >= 0 && close < t.n ? bodyAfterParams(close) : -1;
      if (body >= 0) {
        const end = match[body] as number;
        const id = add({
          name: w,
          qualified: prefix ? qualify(prefix, w) : w,
          kind: prefix ? 'method' : 'function',
          line: t.line[i] as number,
          endLine: t.line[Math.min(end, t.n - 1)] as number,
          container: ctr,
          local,
          callable: true,
          member: prefix !== null,
          exported: true,
        });
        pending.set(body, { container: id, prefix: null, local: true });
        i = i + 1;
        continue;
      }
    }
    // Go grouped `const (...)` / `var (...)` blocks: declare spec LHS names while still scanning RHS expressions.
    if (
      lang === 'go' &&
      (w === 'const' || w === 'var') &&
      !local &&
      isP(i + 1, '(') &&
      i > goBlockUntil
    ) {
      const close = Math.min(match[i + 1] as number, t.n - 1);
      goBlockUntil = close;
      const canEndGoLine = (idx: number): boolean => {
        if (idx < 0 || idx >= t.n) return true;
        const k = t.kind[idx];
        if (k === T.Ident || k === T.Num || k === T.Str) return true;
        const pt = s(idx);
        return pt === ')' || pt === ']' || pt === '}' || pt === '++' || pt === '--';
      };
      let bDepth = 0;
      for (let q = i + 2; q < close; q++) {
        const pq = t.kind[q] === T.Punct ? s(q) : '';
        if (pq === '(' || pq === '[' || pq === '{') {
          bDepth++;
          continue;
        }
        if (pq === ')' || pq === ']' || pq === '}') {
          bDepth = Math.max(0, bDepth - 1);
          continue;
        }
        if (
          bDepth === 0 &&
          isId(q) &&
          (q === i + 2 || isP(q - 1, ';') || (t.bol[q] && canEndGoLine(q - 1)))
        ) {
          let r = q;
          while (r < close && isId(r) && !BRACE_KEYWORDS.has(s(r))) {
            const name = s(r);
            if (name !== '_') {
              add({
                name,
                qualified: prefix ? qualify(prefix, name) : name,
                kind: 'const',
                line: t.line[r] as number,
                endLine: t.line[r] as number,
                container: ctr,
                local,
                callable: false,
                member: prefix !== null,
                exported: /^[A-Z]/.test(name),
              });
              skipIdToks.add(r);
            }
            if (isP(r + 1, ',') && isId(r + 2) && t.line[r + 2] === t.line[r]) r += 2;
            else break;
          }
          q = r;
        }
      }
      continue;
    }
    if (
      (w === 'const' || w === 'static' || w === 'let' || w === 'var' || w === 'val') &&
      isId(i + 1) &&
      !local
    ) {
      let q = i + 1;
      if (s(q) === 'mut') q++;
      if (lang === 'go') {
        while (q < t.n && isId(q) && !BRACE_KEYWORDS.has(s(q))) {
          const name = s(q);
          if (name !== '_') {
            add({
              name,
              qualified: prefix ? qualify(prefix, name) : name,
              kind: 'const',
              line: t.line[q] as number,
              endLine: t.line[q] as number,
              container: ctr,
              local,
              callable: false,
              member: prefix !== null,
              exported: /^[A-Z]/.test(name),
            });
          }
          if (isP(q + 1, ',') && isId(q + 2) && t.line[q + 2] === t.line[q]) q += 2;
          else break;
        }
        i = q;
        continue;
      }
      if (isId(q) && !BRACE_KEYWORDS.has(s(q))) {
        const exported = lang === 'rust' ? rustIsPub(i) : true;
        add({
          name: s(q),
          qualified: prefix ? qualify(prefix, s(q)) : s(q),
          kind: 'const',
          line: t.line[q] as number,
          endLine: t.line[q] as number,
          container: ctr,
          local,
          callable: false,
          member: prefix !== null,
          exported,
        });
        i = q;
        continue;
      }
    }
    // Rust intra-procedural local bindings inside function bodies:
    // `let [mut] x [: Type] = Expr;`, `if let Ok([mut] x) = Expr {`, `if let Some([mut] x) = Expr {`.
    if (lang === 'rust' && local && w === 'let') {
      const selfOwner = f?.ownerType ?? null;
      let q = i + 1;
      let varName: string | null = null;
      let annotatedType: string | null = null;
      let eqPos = -1;
      let isErrPattern = false;
      // Pattern `let Ok(mut g) = ...` / `let Some(x) = ...` / `let Err(e) = ...`
      if (isId(q) && (s(q) === 'Ok' || s(q) === 'Some' || s(q) === 'Err') && isP(q + 1, '(')) {
        isErrPattern = s(q) === 'Err';
        const pm = match[q + 1] as number;
        let inner = q + 2;
        if (isId(inner) && (s(inner) === 'mut' || s(inner) === 'ref')) inner++;
        if (isId(inner) && !BRACE_KEYWORDS.has(s(inner)) && s(inner) !== '_') {
          varName = s(inner);
        }
        if (pm >= 0 && pm < t.n) {
          q = pm + 1;
          if (isP(q, '=')) eqPos = q;
        }
      } else {
        if (isId(q) && (s(q) === 'mut' || s(q) === 'ref')) q++;
        if (isId(q) && !BRACE_KEYWORDS.has(s(q)) && s(q) !== '_') {
          varName = s(q);
          const scanLim = Math.min(t.n, q + MAX_TYPE_SCAN);
          if (isP(q + 1, ':')) {
            let eqScan = q + 2;
            while (eqScan < scanLim && !isP(eqScan, '=') && !isP(eqScan, ';') && !isP(eqScan, '{'))
              eqScan++;
            annotatedType = unwrapRustType(q + 2, eqScan, selfOwner);
            if (eqScan < scanLim && isP(eqScan, '=')) eqPos = eqScan;
          } else if (isP(q + 1, '=')) {
            eqPos = q + 1;
          }
        }
      }
      if (varName) {
        let inferred = annotatedType;
        if (!inferred && eqPos >= 0) {
          const rhsLim = Math.min(t.n, eqPos + 1 + MAX_TYPE_SCAN);
          let rhsEnd = eqPos + 1;
          let rDepth = 0;
          while (rhsEnd < rhsLim) {
            const rp = t.kind[rhsEnd] === T.Punct ? s(rhsEnd) : '';
            if (rp === '(' || rp === '[') rDepth++;
            else if (rp === ')' || rp === ']') rDepth = Math.max(0, rDepth - 1);
            else if (rDepth === 0 && (rp === ';' || (rp === '{' && !isId(rhsEnd - 1)))) break;
            rhsEnd++;
          }
          if (isErrPattern) {
            const callee = extractRustCallCallee(eqPos + 1, rhsEnd, selfOwner);
            inferred = callee ? boundType(`$err:${callee}`) : null;
          } else {
            inferred = inferRustExprType(eqPos + 1, rhsEnd, selfOwner);
          }
        }
        if (inferred) bindLocalType(varName, inferred);
      }
      continue;
    }
    // Rust `for [mut] item in &items { ... }` loop element type propagation.
    if (lang === 'rust' && local && w === 'for') {
      let q = i + 1;
      if (isP(q, '&')) q++;
      if (isId(q) && (s(q) === 'mut' || s(q) === 'ref')) q++;
      if (
        isId(q) &&
        !BRACE_KEYWORDS.has(s(q)) &&
        s(q) !== '_' &&
        isId(q + 1) &&
        s(q + 1) === 'in'
      ) {
        const loopVar = s(q);
        const scanLim = Math.min(t.n, q + 2 + MAX_TYPE_SCAN);
        let loopBrace = -1;
        for (let r = q + 2; r < scanLim; r++) {
          if (isP(r, '{')) {
            loopBrace = r;
            break;
          }
          if (isP(r, ';')) break;
          if (isP(r, '(') || isP(r, '[')) {
            const m = match[r] as number;
            if (m >= 0 && m < scanLim) r = m;
            else break;
          }
        }
        if (loopBrace > q + 2) {
          const selfOwner = f?.ownerType ?? null;
          const elemType = inferRustExprType(q + 2, loopBrace, selfOwner);
          if (elemType) {
            pending.set(loopBrace, {
              container: ctr,
              prefix: null,
              local: true,
              ownerType: selfOwner,
              locals: new Map([[loopVar, elemType]]),
            });
          }
        }
      }
      continue;
    }
    // Rust `match callee(...) { Ok(v) => ..., Err(e) => ... }` scrutinee type propagation.
    if (lang === 'rust' && local && w === 'match') {
      const scanLim = Math.min(t.n, i + 1 + MAX_TYPE_SCAN);
      let matchBrace = -1;
      for (let q = i + 1; q < scanLim; q++) {
        if (isP(q, '{')) {
          matchBrace = q;
          break;
        }
        if (isP(q, ';')) break;
        if (isP(q, '(') || isP(q, '[')) {
          const m = match[q] as number;
          if (m >= 0 && m < scanLim) q = m;
          else break;
        }
      }
      if (matchBrace > i + 1) {
        const selfOwner = f?.ownerType ?? null;
        const callee = extractRustCallCallee(i + 1, matchBrace, selfOwner);
        const okType =
          inferRustExprType(i + 1, matchBrace, selfOwner) ??
          (callee ? boundType(`$ret:${callee}`) : null);
        const errType = callee ? boundType(`$err:${callee}`) : null;
        if (okType || errType) {
          pending.set(matchBrace, {
            container: ctr,
            prefix: null,
            local: true,
            ownerType: selfOwner,
            matchOkType: okType,
            matchErrType: errType,
          });
        }
      }
      continue;
    }
    // Rust `Ok(v) =>` / `Err(e) =>` match-arm bindings when inside a tracked `match` block.
    if (
      lang === 'rust' &&
      local &&
      (w === 'Err' || w === 'Ok' || w === 'Some') &&
      (f?.matchErrType || f?.matchOkType) &&
      isP(i + 1, '(')
    ) {
      const armType = w === 'Err' ? (f?.matchErrType ?? null) : (f?.matchOkType ?? null);
      const pm = match[i + 1] as number;
      if (armType && pm >= i + 2 && pm < t.n) {
        let inner = i + 2;
        if (isId(inner) && (s(inner) === 'mut' || s(inner) === 'ref')) inner++;
        if (isId(inner) && !BRACE_KEYWORDS.has(s(inner)) && s(inner) !== '_') {
          const armVar = s(inner);
          let arrowPos = -1;
          for (let q = pm + 1; q < Math.min(t.n, pm + 16); q++) {
            if (isP(q, '=>')) {
              arrowPos = q;
              break;
            }
            if (isP(q, '{') || isP(q, ';') || isP(q, ',')) break;
          }
          if (arrowPos >= 0) {
            if (isP(arrowPos + 1, '{')) {
              pending.set(arrowPos + 1, {
                container: ctr,
                prefix: null,
                local: true,
                ownerType: f?.ownerType ?? null,
                locals: new Map([[armVar, armType]]),
              });
            } else if (inlineScopes.length < 32) {
              const lim = Math.min(t.n, arrowPos + 1 + MAX_TYPE_SCAN);
              let armEnd = arrowPos + 1;
              let d = 0;
              while (armEnd < lim) {
                const pa = t.kind[armEnd] === T.Punct ? s(armEnd) : '';
                if (pa === '(' || pa === '[' || pa === '{') d++;
                else if (pa === ')' || pa === ']' || pa === '}') {
                  if (d === 0) break;
                  d--;
                } else if (d === 0 && pa === ',') break;
                armEnd++;
              }
              inlineScopes.push({ close: armEnd, locals: new Map([[armVar, armType]]) });
            }
          }
        }
      }
    }
    // Go intra-procedural local bindings inside function bodies: `var x *Foo [= ...]` and `x [, err] := Expr`.
    if (lang === 'go' && local && w === 'var' && isId(i + 1) && !BRACE_KEYWORDS.has(s(i + 1))) {
      const varName = s(i + 1);
      let lineEnd = i + 2;
      const lim = Math.min(t.n, i + 2 + MAX_TYPE_SCAN);
      while (lineEnd < lim && !t.bol[lineEnd] && !isP(lineEnd, ';')) lineEnd++;
      let inferred: string | null = null;
      if (isP(i + 2, '=')) {
        inferred = inferGoExprType(i + 3, lineEnd, f?.ownerType ?? null, f?.goRecvVar ?? null);
      } else {
        inferred = unwrapGoType(i + 2, lineEnd);
        if (!inferred) {
          for (let q = i + 2; q < lineEnd; q++) {
            if (isP(q, '=')) {
              inferred = inferGoExprType(
                q + 1,
                lineEnd,
                f?.ownerType ?? null,
                f?.goRecvVar ?? null,
              );
              break;
            }
          }
        }
      }
      if (inferred) bindLocalType(varName, inferred);
      continue;
    }
    if (lang === 'go' && local && !BRACE_KEYWORDS.has(w) && w !== '_') {
      let rhsStart = -1;
      if (isP(i + 1, ':') && isP(i + 2, '=')) {
        rhsStart = i + 3;
      } else if (isP(i + 1, ',') && isId(i + 2) && isP(i + 3, ':') && isP(i + 4, '=')) {
        rhsStart = i + 5;
      }
      if (rhsStart >= 0) {
        let lineEnd = rhsStart;
        const lim = Math.min(t.n, rhsStart + MAX_TYPE_SCAN);
        while (lineEnd < lim && !t.bol[lineEnd] && !isP(lineEnd, ';')) lineEnd++;
        const inferred = inferGoExprType(
          rhsStart,
          lineEnd,
          f?.ownerType ?? null,
          f?.goRecvVar ?? null,
        );
        if (inferred) bindLocalType(w, inferred);
      }
    }
    const tfRecv = lang === 'rust' ? (turbofishReceiver.get(i) ?? null) : null;
    const chRecv = lang === 'rust' ? (chainedReceiver.get(i) ?? null) : null;
    const dotted =
      tfRecv !== null ||
      chRecv !== null ||
      isP(i - 1, '.') ||
      isP(i - 1, '::') ||
      isP(i - 1, '->') ||
      isP(i - 1, '?.');
    if (BRACE_KEYWORDS.has(w) && !(dotted && isP(i + 1, '('))) continue;
    // Calls and references. Rust macros `name!(` are neither.
    if (lang === 'rust' && isP(i + 1, '!')) continue;
    let receiver: string | null = chRecv ?? tfRecv ?? (dotted && isId(i - 2) ? s(i - 2) : null);
    let rustModulePath = false;
    if (lang === 'rust' && chRecv === null && tfRecv === null && isP(i - 1, '::') && isId(i - 2)) {
      // Collect Rust module path qualifiers starting with `crate`, `self`, or `super` (up to 8 hops).
      const pathSegs: string[] = [s(i - 2)];
      let k = i - 2;
      for (let hops = 0; hops < 8 && isP(k - 1, '::') && isId(k - 2); hops++) {
        k -= 2;
        pathSegs.unshift(s(k));
      }
      const root = pathSegs[0];
      if (root === 'crate' || root === 'self' || root === 'super') {
        receiver = adjustRustMod(pathSegs.join('::'));
        rustModulePath = true;
      }
    }
    let qual: RawCall['qual'] = dotted
      ? rustModulePath || chRecv !== null
        ? 'member'
        : receiver === 'self' ||
            receiver === 'this' ||
            receiver === 'Self' ||
            (lang === 'go' && f?.goRecvVar && receiver === f.goRecvVar)
          ? 'this'
          : receiver === 'super'
            ? 'super'
            : 'member'
      : isId(i - 1) && s(i - 1) === 'new'
        ? 'new'
        : 'none';
    let callOpen = isP(i + 1, '(') ? i + 1 : -1;
    if (callOpen < 0 && lang === 'rust' && isP(i + 1, '::') && isP(i + 2, '<')) {
      const gt = skipAngle(i + 2, 128);
      if (gt >= 0) {
        if (isP(gt + 1, '(')) {
          // Turbofish function/method call: `fn::<T>(...)` or `obj.state::<Capture>()`.
          callOpen = gt + 1;
          // Propagate type argument from `app.state::<SpeechState>().cancel(...)` to the chained call!
          if (RUST_STATE_GETTERS.has(w)) {
            const stateT = unwrapRustType(i + 3, gt + 1, f?.ownerType ?? null);
            const mc = match[gt + 1] as number;
            if (stateT && mc >= 0 && mc < t.n && isP(mc + 1, '.') && isId(mc + 2)) {
              const nextMem = s(mc + 2);
              if (isP(mc + 3, '(') || (isP(mc + 3, '::') && isP(mc + 4, '<'))) {
                chainedReceiver.set(mc + 2, stateT);
              } else if (isP(mc + 3, '.') && isId(mc + 4) && isP(mc + 5, '(')) {
                const ft = typeFields.get(stateT)?.get(nextMem) ?? `$field:${stateT}.${nextMem}`;
                const bounded = boundType(ft);
                if (bounded) chainedReceiver.set(mc + 4, bounded);
              }
            }
          }
        } else if (isP(gt + 1, '::') && isId(gt + 2)) {
          // Turbofish type associated call: `Type::<T>::method(...)`.
          turbofishReceiver.set(gt + 2, w);
        }
      }
    }
    // Intra-procedural typed receiver substitution for Rust and Go dot-method calls.
    if (
      callOpen >= 0 &&
      chRecv === null &&
      tfRecv === null &&
      (lang === 'rust' || lang === 'go') &&
      isP(i - 1, '.')
    ) {
      if (
        lang === 'rust' &&
        isId(i - 2) &&
        isP(i - 3, '::') &&
        isId(i - 4) &&
        isRustTypeIdent(s(i - 4))
      ) {
        // Rust enum variant method call: `[mod::]AuthError::Missing.message()`.
        const eSegs: string[] = [s(i - 4)];
        let ek = i - 4;
        for (let hops = 0; hops < 6 && isP(ek - 1, '::') && isId(ek - 2); hops++) {
          ek -= 2;
          eSegs.unshift(s(ek));
        }
        const eFirst = eSegs[0] as string;
        const enumType =
          eFirst === 'crate' || eFirst === 'self' || eFirst === 'super'
            ? adjustRustMod(eSegs.join('::'))
            : eSegs.join('::');
        receiver = boundType(enumType) ?? receiver;
        qual = 'member';
      } else if (isId(i - 2) && isP(i - 3, '.') && isId(i - 4)) {
        // Field chain `self.field.method(...)`, `r.store.Get(...)`, or `localVar.field.method(...)`.
        const fieldName = s(i - 2);
        const rootName = s(i - 4);
        const isSelfRoot =
          (lang === 'rust' && rootName === 'self') ||
          (lang === 'go' && Boolean(f?.goRecvVar) && rootName === f?.goRecvVar);
        const rootType = isSelfRoot ? (f?.ownerType ?? null) : lookupLocalType(rootName);
        if (rootType) {
          const ft = typeFields.get(rootType)?.get(fieldName) ?? `$field:${rootType}.${fieldName}`;
          receiver = boundType(ft) ?? receiver;
          qual = 'member';
        }
      } else if (lang === 'rust' && isP(i - 2, ')')) {
        // Inline transparent chain: `self.field.lock().unwrap().method(...)` or `var.lock().unwrap().method(...)`.
        let bk = i - 2;
        let steps = 0;
        let validChain = false;
        while (bk > 1 && steps++ < 4) {
          if (isP(bk, '?')) {
            bk--;
            continue;
          }
          if (!isP(bk, ')')) break;
          // Find matching `(` bounded within 32 tokens backwards.
          let pDepth = 1;
          let openP = bk - 1;
          let pSteps = 0;
          while (openP >= 0 && pDepth > 0 && pSteps++ < 32) {
            if (isP(openP, ')')) pDepth++;
            else if (isP(openP, '(')) pDepth--;
            if (pDepth === 0) break;
            openP--;
          }
          if (pDepth !== 0 || openP < 2 || !isId(openP - 1) || !isP(openP - 2, '.')) break;
          const mName = s(openP - 1);
          if (!RUST_TRANSPARENT_METHODS.has(mName)) break;
          validChain = true;
          bk = openP - 3;
          if (isId(bk)) break;
        }
        if (validChain && bk >= 0 && isId(bk)) {
          const tail = s(bk);
          if (isP(bk - 1, '.') && isId(bk - 2)) {
            const rootName = s(bk - 2);
            const rootType =
              rootName === 'self' ? (f?.ownerType ?? null) : lookupLocalType(rootName);
            if (rootType) {
              const ft = typeFields.get(rootType)?.get(tail) ?? `$field:${rootType}.${tail}`;
              receiver = boundType(ft) ?? receiver;
              qual = 'member';
            }
          } else {
            const localType = tail === 'self' ? (f?.ownerType ?? null) : lookupLocalType(tail);
            if (localType) {
              receiver = boundType(localType) ?? receiver;
              qual = 'member';
            }
          }
        }
      } else if (qual === 'member' && receiver !== null && isId(i - 2)) {
        const localType = lookupLocalType(receiver);
        if (localType) {
          receiver = boundType(localType) ?? receiver;
        }
      }
    }
    if (callOpen >= 0) {
      // Rust `.map_err(|e| ...)` / `.or_else(|e| ...)`: bind closure parameter `e` to `$err:<prevCallee>`.
      if (
        lang === 'rust' &&
        local &&
        (w === 'map_err' || w === 'or_else') &&
        isP(i - 1, '.') &&
        isP(callOpen + 1, '|') &&
        inlineScopes.length < 32
      ) {
        const prevCallee =
          rustCallByCloseTok.get(i - 2) ??
          (isP(i - 2, '?') ? rustCallByCloseTok.get(i - 3) : undefined);
        if (prevCallee) {
          let pk = callOpen + 2;
          if (isId(pk) && (s(pk) === 'mut' || s(pk) === 'ref')) pk++;
          if (isId(pk) && isP(pk + 1, '|') && !BRACE_KEYWORDS.has(s(pk)) && s(pk) !== '_') {
            const closeCall = match[callOpen] as number;
            const errT = boundType(`$err:${prevCallee}`);
            if (errT && closeCall >= pk + 1 && closeCall < t.n) {
              inlineScopes.push({ close: closeCall, locals: new Map([[s(pk), errT]]) });
            }
          }
        }
      }
      if (lang === 'rust' && rustCallByCloseTok.size < 16_384) {
        const closeTok = match[callOpen] as number;
        if (
          closeTok >= callOpen &&
          closeTok < t.n &&
          (isP(closeTok + 1, '.') || (isP(closeTok + 1, '?') && isP(closeTok + 2, '.')))
        ) {
          let calleeExpr: string | null = null;
          if (qual === 'none') calleeExpr = w;
          else if (qual === 'this' && f?.ownerType) calleeExpr = `${f.ownerType}.${w}`;
          else if (qual === 'member' && receiver && !receiver.startsWith('$')) {
            calleeExpr = isP(i - 1, '::') ? `${receiver}::${w}` : `${receiver}.${w}`;
          }
          if (calleeExpr && calleeExpr.length <= MAX_RECEIVER_LEN - 6) {
            rustCallByCloseTok.set(closeTok, calleeExpr);
          }
        }
      }
      out.calls.push({ name: w, line: t.line[i] as number, qual, receiver, container: ctr });
    } else {
      out.refs.push({ name: w, line: t.line[i] as number, container: ctr, member: dotted });
    }
  }
  // Resolve same-file deferred Rust impls and Go methods when the struct was declared after the impl/method.
  for (const def of deferredRustImpls) {
    const targetDecl = findTopType(def.target);
    if (!targetDecl) continue;
    if (def.trait) attachImpl(targetDecl, def.trait);
    for (const mid of def.methodIds) {
      const md = out.decls[mid];
      if (md && md.id !== targetDecl.id) md.container = targetDecl.id;
    }
  }
  for (const def of deferredGoMethods) {
    const targetDecl = findTopType(def.target);
    if (!targetDecl) continue;
    const md = out.decls[def.methodId];
    if (md && md.id !== targetDecl.id) md.container = targetDecl.id;
  }
  return out;
}
