/**
 * Declarations, call sites, references and imports of one JavaScript-family file, from tokens.
 * A scanner, not a parser: it knows the declaration forms (functions, classes and their members,
 * `const` and object literal members, interfaces, types, enums) and treats everything else as a
 * stream in which `name(` is a call and `name` a reference. Each call and reference is attributed
 * to the innermost named declaration around it, as the Phase 1 fact base does.
 */
import { lex, matchBrackets, T, tok } from '@salidium/views';
import { type FileScan, qualify, type RawCall, type RawDecl, type RawImport } from './scan.ts';

const KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'return',
  'typeof',
  'function',
  'do',
  'else',
  'with',
  'await',
  'yield',
  'void',
  'delete',
  'in',
  'of',
  'instanceof',
  'new',
  'throw',
  'case',
  'default',
  'break',
  'continue',
  'try',
  'finally',
  'var',
  'let',
  'const',
  'class',
  'extends',
  'super',
  'import',
  'export',
  'from',
  'as',
  'satisfies',
  'keyof',
  'readonly',
  'is',
  'asserts',
  'infer',
  'unique',
  'this',
  'true',
  'false',
  'null',
  'undefined',
  'debugger',
  'enum',
  'interface',
  'type',
  'namespace',
  'declare',
  'abstract',
  'implements',
]);
const MODIFIERS = new Set([
  'public',
  'private',
  'protected',
  'static',
  'readonly',
  'async',
  'abstract',
  'override',
  'declare',
  'accessor',
  'get',
  'set',
  'export',
  'default',
]);
/** Tokens after which `{` opens an object literal rather than a block. */
const OBJECT_AFTER = new Set([
  '=',
  '(',
  ',',
  ':',
  'return',
  '[',
  '?',
  '||',
  '&&',
  '??',
  '...',
  'yield',
  '!',
  '??=',
  '||=',
  '&&=',
  'in',
  'of',
  'case',
  'throw',
  'await',
  'typeof',
]);
/** Tokens that, ending a line, mean the statement continues on the next. */
/**
 * Most tokens any forward scan looks at (statement ends, headers, parameter lists, imports and
 * exports, type bodies): every scan is bounded, so a file costs time in proportion to its size
 * whatever is in it (unit 1f, F1). Longer statements end at the limit; their calls still count.
 */
const SCAN_LIMIT = 512;
const CONTINUES = new Set([
  '=',
  '=>',
  ',',
  '.',
  '?.',
  '(',
  '[',
  '{',
  '+',
  '-',
  '*',
  '/',
  '%',
  '|',
  '&',
  '||',
  '&&',
  '??',
  '?',
  ':',
  '<',
  '>',
  '<=',
  '>=',
  '==',
  '===',
  '!=',
  '!==',
  '+=',
  '-=',
  'extends',
  'keyof',
  'typeof',
  'new',
  'return',
  'await',
  'in',
  'of',
  'instanceof',
  'as',
  'satisfies',
]);

interface Frame {
  open: number;
  close: number;
  kind: 'region' | 'class' | 'obj' | 'block' | 'paren' | 'brack';
  container: number | null;
  /** Qualified name prefix for members declared directly inside (class or named object). */
  prefix: string | null;
  /** Inside a function body or parameter list. */
  local: boolean;
}

export function scanJs(text: string, path: string, maxTokens?: number): FileScan {
  const t = lex(text, 'js', maxTokens);
  const match = matchBrackets(t);
  const decls: RawDecl[] = [];
  const calls: RawCall[] = [];
  const refs: { name: string; line: number; container: number | null; member: boolean }[] = [];
  const imports: RawImport[] = [];
  const reexports: { from: string; names: Map<string, string> | null }[] = [];
  const stack: Frame[] = [];
  const pendingBrace = new Map<
    number,
    { kind: Frame['kind']; container: number | null; prefix: string | null; local: boolean }
  >();
  let exportNext = false;
  let defaultExport: string | null = null;

  const s = (i: number): string => tok(t, i);
  const isP = (i: number, p: string): boolean =>
    i >= 0 && i < t.n && t.kind[i] === T.Punct && s(i) === p;
  const isId = (i: number): boolean => i >= 0 && i < t.n && t.kind[i] === T.Ident;
  const top = (): Frame | undefined => stack[stack.length - 1];
  const container = (): number | null => top()?.container ?? null;
  const isLocal = (): boolean => top()?.local ?? false;
  const lineAt = (i: number): number =>
    i < t.n ? (t.line[i] as number) : t.n > 0 ? (t.line[t.n - 1] as number) : 1;

  const addDecl = (d: Omit<RawDecl, 'id' | 'exported'> & { exported?: boolean }): number => {
    const id = decls.length;
    decls.push({ ...d, id, exported: d.exported ?? false });
    return id;
  };

  /** Parameters of the list `(` at `open`: local declarations of the function they belong to (`container()`). */
  const paramLists = new Set<number>();
  const addParams = (open: number): void => {
    // An unclosed parameter list (the file ends inside it) is read for at most 256 tokens (unit 1f, F1g);
    // a closed one is read whole, once.
    const m0 = match[open] as number;
    const close = m0 >= t.n ? Math.min(t.n, open + 256) : Math.min(m0, t.n);
    let depth = 0;
    for (let q = open + 1; q < close; q++) {
      if (t.kind[q] === T.Punct) {
        const p = s(q);
        if (p === '{' || p === '[') depth++;
        else if (p === '}' || p === ']') depth--;
        else if (p === '(' || p === '<') {
          // Default values and type arguments hold no parameters.
          const m = match[q] as number;
          if (p === '(' && m > q && m < close) q = m;
        }
        continue;
      }
      if (t.kind[q] !== T.Ident || MODIFIERS.has(s(q))) continue;
      const prev = q - 1;
      const before =
        prev === open
          ? '('
          : t.kind[prev] === T.Punct
            ? s(prev)
            : MODIFIERS.has(s(prev))
              ? ','
              : '';
      const okPrev =
        depth === 0
          ? before === '(' || before === ',' || before === '...'
          : before === '{' || before === '[' || before === ',' || before === '...';
      const after = t.kind[q + 1] === T.Punct ? s(q + 1) : '';
      if (
        !okPrev ||
        !(
          after === ',' ||
          after === ')' ||
          after === ':' ||
          after === '=' ||
          after === '?' ||
          after === '}' ||
          after === ']' ||
          q + 1 === close
        )
      )
        continue;
      addDecl({
        name: s(q),
        qualified: s(q),
        kind: 'param',
        line: lineAt(q),
        endLine: lineAt(q),
        container: container(),
        local: true,
        callable: false,
        member: false,
      });
    }
  };
  const openerOf = new Int32Array(t.n).fill(-1);
  for (let q = 0; q < t.n; q++) {
    const m = match[q] as number;
    if (m >= 0 && m < t.n) openerOf[m] = q;
  }

  /** The last token of the statement starting at `i`, respecting brackets and line continuations. */
  const statementEnd = (i: number, stopAtCommaDepth = false): number => {
    // At most SCAN_LIMIT steps; a jump over a closed bracket is one step, so spans are exact, and an
    // unclosed bracket ends the statement SCAN_LIMIT tokens on, not at the end of the file (unit 1f).
    let j = i;
    let steps = 0;
    while (j < t.n) {
      if (++steps > SCAN_LIMIT) return j - 1;
      if (t.kind[j] === T.Punct) {
        const p = s(j);
        if (p === ';') return j;
        if (stopAtCommaDepth && p === ',') return j - 1;
        if (p === ')' || p === ']' || p === '}') return j - 1;
        const m = match[j] as number;
        if (m >= 0) {
          if (m >= t.n) return Math.min(t.n - 1, i + SCAN_LIMIT);
          j = m + 1;
          // A block or object that ends a line ends the statement unless the next line continues it.
          if (j < t.n && t.bol[j] && !startsContinuation(j) && !CONTINUES.has(s(m))) return m;
          continue;
        }
      }
      const nx = j + 1;
      if (nx < t.n && t.bol[nx] && !CONTINUES.has(s(j)) && !startsContinuation(nx)) return j;
      j = nx;
    }
    return t.n - 1;
  };
  const startsContinuation = (j: number): boolean => {
    if (t.kind[j] !== T.Punct)
      return s(j) === 'as' || s(j) === 'satisfies' || s(j) === 'instanceof' || s(j) === 'in';
    const p = s(j);
    return (
      p === '.' ||
      p === '?.' ||
      p === '|' ||
      p === '&' ||
      p === '?' ||
      p === ':' ||
      p === '=>' ||
      p === '||' ||
      p === '&&' ||
      p === '??' ||
      p === '+' ||
      p === '*' ||
      p === '=' ||
      p === ',' ||
      p === '>'
    );
  };

  /** Skips a `<...>` type argument list at `i`; returns the index after it, or -1 if it is not one. */
  const skipAngles = (i: number): number => {
    if (!isP(i, '<')) return -1;
    let depth = 0;
    for (let j = i; j < t.n && j < i + 200; j++) {
      const p = t.kind[j] === T.Punct ? s(j) : '';
      if (p === '<') depth++;
      else if (p === '>') {
        depth--;
        if (depth === 0) return j + 1;
      } else if (p === '>>') {
        depth -= 2;
        if (depth <= 0) return j + 1;
      } else if (p === ';' || p === ')' || p === '}' || p === '=' || p === '&&' || p === '||')
        return -1;
      else if (p === '(' || p === '[' || p === '{') {
        const m = match[j] as number;
        if (m < 0 || m >= t.n) return -1;
        j = m;
      }
    }
    return -1;
  };

  /** After a parameter list's `)`, the body `{` (skipping a return type), or -1. */
  const bodyAfter = (close: number): number => {
    for (let j = close + 1; j < t.n && j < close + 300; j++) {
      if (t.kind[j] !== T.Punct) continue;
      const p = s(j);
      if (p === '{') {
        // `): { a: string } {` would take the type as the body; rare, accepted.
        return j;
      }
      if (p === '<') {
        // Type arguments in a return type (`Record<string, unknown>`).
        const a = skipAngles(j);
        if (a > 0) {
          j = a - 1;
          continue;
        }
      }
      if (p === ';' || p === '}' || p === '=' || p === ',' || p === ')') return -1;
      if (p === '=>') return isP(j + 1, '{') ? j + 1 : -1;
      if (p === '(' || p === '[') {
        const m = match[j] as number;
        if (m < 0 || m >= t.n) return -1;
        j = m;
      }
    }
    return -1;
  };

  /** Whether the expression starting at `j` is a function (arrow or `function`). Returns the body `{` or the arrow's index. */
  const functionAt = (j: number): { body: number; end: number } | null => {
    let k = j;
    if (s(k) === 'async' && isId(k)) k++;
    if (s(k) === 'function' && isId(k)) {
      if (isP(k + 1, '*')) k++;
      if (isId(k + 1)) k++;
      const open = k + 1;
      if (!isP(open, '(')) return null;
      const b = bodyAfter(match[open] as number);
      return b >= 0 ? { body: b, end: match[b] as number } : null;
    }
    const ang = skipAngles(k);
    if (ang > 0) k = ang;
    let after: number;
    if (isP(k, '(')) {
      const m = match[k] as number;
      if (m < 0 || m >= t.n) return null;
      after = m + 1;
    } else if (isId(k) && isP(k + 1, '=>')) after = k + 1;
    else return null;
    // Optional return type before `=>`.
    let arrow = -1;
    for (let q = after; q < t.n && q < after + 200; q++) {
      if (isP(q, '=>')) {
        arrow = q;
        break;
      }
      if (q === after && !isP(q, ':')) break;
      if (isP(q, '<')) {
        const a = skipAngles(q);
        if (a > 0) {
          q = a - 1;
          continue;
        }
      }
      if (t.kind[q] === T.Punct && (s(q) === ';' || s(q) === '=' || s(q) === ',' || s(q) === ')'))
        break;
      if (t.kind[q] === T.Punct && (s(q) === '(' || s(q) === '[' || s(q) === '{')) {
        const m = match[q] as number;
        if (m < 0 || m >= t.n) break;
        q = m;
      }
    }
    if (arrow < 0) return null;
    if (isP(arrow + 1, '{')) return { body: arrow + 1, end: match[arrow + 1] as number };
    return { body: -1, end: statementEnd(arrow + 1, true) };
  };

  const pushRegion = (open: number, close: number, decl: number, local: boolean): void => {
    stack.push({ open, close, kind: 'region', container: decl, prefix: null, local });
  };

  /** A member of a class body or named object literal at `i`; returns the next index to scan or -1. */
  const member = (i: number, inClass: boolean, prefix: string | null): number => {
    let k = i;
    while (
      isId(k) &&
      MODIFIERS.has(s(k)) &&
      (isId(k + 1) ||
        isP(k + 1, '[') ||
        isP(k + 1, '*') ||
        isP(k + 1, '#') ||
        t.kind[k + 1] === T.Str)
    )
      k++;
    if (isP(k, '*')) k++;
    if (isP(k, '#')) k++;
    if (!(isId(k) || t.kind[k] === T.Str || t.kind[k] === T.Num)) return -1;
    const nameTok = k;
    const name = s(k);
    k++;
    if (isP(k, '?') || isP(k, '!')) k++;
    const qualified = qualify(prefix, name);
    const local = isLocal();
    const ctr = container();
    if (isP(k, '(') || isP(k, '<')) {
      const open = isP(k, '<') ? skipAngles(k) : k;
      if (open < 0 || !isP(open, '(')) return -1;
      const close = match[open] as number;
      if (close < 0 || close >= t.n) return -1;
      const body = bodyAfter(close);
      if (body < 0) {
        // A signature without a body (overload, abstract, interface-like): no declaration.
        return inClass ? close + 1 : -1;
      }
      const end = match[body] as number;
      const isCtor = inClass && name === 'constructor';
      const id = prefix
        ? addDecl({
            name,
            qualified,
            kind: isCtor ? 'constructor' : 'method',
            line: lineAt(nameTok),
            endLine: lineAt(end),
            container: ctr,
            local,
            callable: true,
            member: true,
          })
        : -1;
      const owner = id >= 0 ? id : ctr;
      pushRegion(nameTok, end, owner ?? -1, true);
      if (owner === null) stack[stack.length - 1]!.container = null;
      pendingBrace.set(body, { kind: 'block', container: owner, prefix: null, local: true });
      paramLists.add(open);
      return open;
    }
    if (isP(k, ':') || isP(k, '=')) {
      // Class property `name: T = v` or `name = v`; object member `name: v`.
      let valueAt = k + 1;
      if (inClass && isP(k, ':')) {
        const e0 = statementEnd(k + 1);
        let eq = -1;
        for (let q = k + 1; q <= e0; q++) {
          if (isP(q, '=')) {
            eq = q;
            break;
          }
          const m = match[q] as number;
          if (m >= 0 && m < t.n) q = m;
        }
        if (eq < 0) {
          if (prefix)
            addDecl({
              name,
              qualified,
              kind: 'property',
              line: lineAt(nameTok),
              endLine: lineAt(e0),
              container: ctr,
              local,
              callable: false,
              member: true,
            });
          return e0 + 1;
        }
        valueAt = eq + 1;
      }
      const fn = functionAt(valueAt);
      const end = fn ? fn.end : inClass ? statementEnd(valueAt) : statementEnd(valueAt, true);
      if (!prefix) {
        if (fn && fn.body >= 0)
          pendingBrace.set(fn.body, { kind: 'block', container: ctr, prefix: null, local: true });
        return valueAt;
      }
      const id = addDecl({
        name,
        qualified,
        kind: inClass ? 'property' : 'member',
        line: lineAt(nameTok),
        endLine: lineAt(end),
        container: ctr,
        local,
        callable: fn !== null,
        member: true,
      });
      pushRegion(nameTok, end, id, local || fn !== null);
      if (fn && fn.body >= 0)
        pendingBrace.set(fn.body, { kind: 'block', container: id, prefix: null, local: true });
      else if (isP(valueAt, '{'))
        pendingBrace.set(valueAt, { kind: 'obj', container: id, prefix: qualified, local });
      return valueAt;
    }
    return -1;
  };

  /** Members of an interface or object type body at `open`: method signatures and properties. */
  const typeMembers = (open: number, owner: number, prefix: string): void => {
    // A closed body is read whole, once; an unclosed one for at most SCAN_LIMIT tokens (unit 1f).
    const m0 = match[open] as number;
    const close = m0 >= t.n ? Math.min(t.n, open + SCAN_LIMIT) : Math.min(m0, t.n);
    let start = true;
    for (let q = open + 1; q < close; q++) {
      if (t.kind[q] === T.Punct) {
        const p = s(q);
        if (p === ';' || p === ',') start = true;
        const m = match[q] as number;
        if (m > q && m < close) q = m;
        continue;
      }
      if (!start && !t.bol[q]) continue;
      start = false;
      let k = q;
      while (
        isId(k) &&
        (s(k) === 'readonly' || s(k) === 'get' || s(k) === 'set') &&
        (isId(k + 1) || t.kind[k + 1] === T.Str)
      )
        k++;
      if (!(isId(k) || t.kind[k] === T.Str)) continue;
      let n = k + 1;
      if (isP(n, '?')) n++;
      const sig = isP(n, '(') || isP(n, '<');
      const prop = isP(n, ':');
      if (!sig && !prop) continue;
      const callable =
        sig ||
        isP(n + 1, '(') ||
        (isP(n + 1, '<') && skipAngles(n + 1) > 0) ||
        (s(n + 1) === 'new' && isP(n + 2, '('));
      addDecl({
        name: s(k),
        qualified: qualify(prefix, s(k)),
        kind: 'member',
        line: lineAt(k),
        endLine: lineAt(k),
        container: owner,
        local: false,
        callable,
        member: true,
      });
      q = n;
    }
  };

  /** `const a = ..., b = ...` at `i` (the keyword). Returns the next index. */
  const declarators = (i: number): number => {
    let k = i + 1;
    const exported = exportNext;
    exportNext = false;
    for (;;) {
      if (isP(k, '{') || isP(k, '[')) {
        // Destructuring: names are not declarations here; scan the pattern and initializer normally.
        return k;
      }
      if (!isId(k)) return k;
      const nameTok = k;
      const name = s(k);
      k++;
      if (isP(k, '!')) k++;
      if (isP(k, ':')) {
        // Type annotation up to `=` or the end of this declarator.
        let q = k + 1;
        for (; q < t.n && q < k + SCAN_LIMIT; q++) {
          if (
            isP(q, '=') ||
            isP(q, ';') ||
            isP(q, ',') ||
            (t.bol[q] && !startsContinuation(q) && !CONTINUES.has(s(q - 1)))
          )
            break;
          const m = match[q] as number;
          if (m >= 0 && m < t.n) q = m;
        }
        k = q;
      }
      const local = isLocal();
      const ctr = container();
      if (!isP(k, '=')) {
        addDecl({
          name,
          qualified: name,
          kind: s(i) === 'const' ? 'const' : 'let',
          line: lineAt(nameTok),
          endLine: lineAt(nameTok),
          container: ctr,
          local,
          callable: false,
          member: false,
          exported,
        });
        if (isP(k, ',')) {
          k++;
          continue;
        }
        return k;
      }
      const valueAt = k + 1;
      const fn = functionAt(valueAt);
      const end = fn ? fn.end : statementEnd(valueAt, true);
      const id = addDecl({
        name,
        qualified: name,
        kind: s(i) === 'const' ? 'const' : 'let',
        line: lineAt(nameTok),
        endLine: lineAt(end),
        container: ctr,
        local,
        callable: fn !== null,
        member: false,
        exported,
      });
      pushRegion(nameTok, end, id, local || fn !== null);
      if (fn && fn.body >= 0)
        pendingBrace.set(fn.body, { kind: 'block', container: id, prefix: null, local: true });
      else if (isP(valueAt, '{'))
        pendingBrace.set(valueAt, { kind: 'obj', container: id, prefix: name, local });
      // Later declarators in the same statement are picked up when the scan reaches the comma.
      if (isP(end + 1, ',') && isId(end + 2) && (isP(end + 3, '=') || isP(end + 3, ':'))) {
        commaDecl.set(end + 1, s(i));
      }
      return valueAt;
    }
  };
  const commaDecl = new Map<number, string>();

  /** `import ... from 'x'`; returns the index after the statement. */
  const importStmt = (i: number): number => {
    let k = i + 1;
    if (isId(k) && s(k) === 'type') k++;
    const end = statementEnd(i);
    let from: string | null = null;
    for (let q = k; q <= end; q++)
      if (t.kind[q] === T.Str && (s(q - 1) === 'from' || q === i + 1)) from = s(q);
    if (from === null) return end + 1;
    const names: { local: string; imported: string }[] = [];
    for (let q = k; q <= end; q++) {
      if (s(q) === 'from' && isId(q)) break;
      if (isId(q) && q === k && s(q) !== 'type') names.push({ local: s(q), imported: 'default' });
      if (isP(q, '*') && s(q + 1) === 'as' && isId(q + 2))
        names.push({ local: s(q + 2), imported: '*' });
      if (isP(q, '{')) {
        const m = Math.min(match[q] as number, end);
        for (let r = q + 1; r < m; r++) {
          if (!isId(r) && t.kind[r] !== T.Str) continue;
          if (s(r) === 'type' && (isId(r + 1) || t.kind[r + 1] === T.Str)) continue;
          const imported = s(r);
          let localName = imported;
          if (s(r + 1) === 'as' && isId(r + 2)) {
            localName = s(r + 2);
            r += 2;
          }
          names.push({ local: localName, imported });
          while (r + 1 < m && !isP(r + 1, ',')) r++;
        }
        q = m;
      }
    }
    for (const nm of names)
      imports.push({ local: nm.local, imported: nm.imported, from, line: lineAt(i) });
    return end + 1;
  };

  const exportFrom = (i: number): number => {
    // `export * from 'x'`, `export * as n from 'x'`, `export { a, b as c } from 'x'`: read where the
    // forms put `from`, never by scanning ahead (unit 1f, F1f).
    const fromAt = (q: number): string | null =>
      s(q) === 'from' && isId(q) && t.kind[q + 1] === T.Str ? s(q + 1) : null;
    if (isP(i + 1, '*') || (isId(i + 1) && s(i + 1) === 'type' && isP(i + 2, '*'))) {
      const star = isP(i + 1, '*') ? i + 1 : i + 2;
      const named = s(star + 1) === 'as' && isId(star + 2);
      const from = fromAt(named ? star + 3 : star + 1);
      if (from === null) return -1;
      if (named)
        imports.push({ local: s(star + 2), imported: '*', from, line: lineAt(i), reexport: true });
      else reexports.push({ from, names: null });
      return named ? star + 5 : star + 3;
    }
    const open = isP(i + 1, '{') ? i + 1 : isP(i + 2, '{') ? i + 2 : -1;
    if (open < 0) return -1;
    const close = match[open] as number;
    if (close < 0 || close >= t.n || close - open > SCAN_LIMIT) return -1;
    const from = fromAt(close + 1);
    if (from === null) return -1;
    const end = close + 2;
    const names = new Map<string, string>();
    const m = close;
    for (let r = open + 1; r < m; r++) {
      if (!isId(r) && t.kind[r] !== T.Str) continue;
      if (s(r) === 'type' && isId(r + 1)) continue;
      const imported = s(r);
      let exported = imported;
      if (s(r + 1) === 'as' && (isId(r + 2) || t.kind[r + 2] === T.Str)) {
        exported = s(r + 2);
        r += 2;
      }
      names.set(exported, imported);
      while (r + 1 < m && !isP(r + 1, ',')) r++;
    }
    reexports.push({ from, names });
    return end + 1;
  };

  let i = 0;
  while (i < t.n) {
    // Leave frames that have ended.
    while (stack.length > 0) {
      const f = top() as Frame;
      if (f.kind === 'region' ? i > f.close : i > f.close) stack.pop();
      else break;
    }
    const f = top();
    if (f && f.kind !== 'region' && i === f.close) {
      stack.pop();
      i++;
      continue;
    }
    const k = t.kind[i];
    if (k === T.Punct) {
      const p = s(i);
      if (p === '{' || p === '(' || p === '[') {
        const close = match[i] as number;
        const pending = pendingBrace.get(i);
        let kind: Frame['kind'] = p === '(' ? 'paren' : p === '[' ? 'brack' : 'block';
        let prefix: string | null = null;
        let ctr = container();
        let local = isLocal();
        if (pending) {
          kind = pending.kind;
          prefix = pending.prefix;
          ctr = pending.container;
          local = pending.local;
        } else if (p === '{' && (i === 0 || OBJECT_AFTER.has(s(i - 1)))) kind = 'obj';
        stack.push({ open: i, close, kind, container: ctr, prefix, local });
        if (p === '(' && paramLists.has(i)) addParams(i);
        i++;
        continue;
      }
      if (p === ',' && commaDecl.has(i)) {
        // `, b = ...` continuing a `const` list: the comma stands where the keyword was.
        i = declaratorsFrom(i, commaDecl.get(i) as string);
        continue;
      }
      if (p === '=>') {
        // An arrow function's parameters: `(a, b) =>` or `a =>`.
        const prev = i - 1;
        if (isP(prev, ')') && openerOf[prev]! >= 0) addParams(openerOf[prev] as number);
        else if (isId(prev) && !KEYWORDS.has(s(prev)))
          addDecl({
            name: s(prev),
            qualified: s(prev),
            kind: 'param',
            line: lineAt(prev),
            endLine: lineAt(prev),
            container: container(),
            local: true,
            callable: false,
            member: false,
          });
        i++;
        continue;
      }
      if (p === '@') {
        // A decorator: its name is a call of sorts; scanned as an expression.
        i++;
        continue;
      }
      i++;
      continue;
    }
    if (k !== T.Ident) {
      i++;
      continue;
    }
    const w = s(i);
    const frame = top();
    // Members of a class body or an object literal, at member position.
    if (frame && (frame.kind === 'class' || frame.kind === 'obj')) {
      const prev = i - 1;
      const atStart =
        prev === frame.open ||
        (frame.kind === 'class'
          ? isP(prev, ';') || isP(prev, '}') || (t.bol[i] === 1 && !CONTINUES.has(s(prev)))
          : isP(prev, ','));
      if (atStart && !(frame.kind === 'obj' && (isP(i + 1, ',') || isP(i + 1, '}')))) {
        const next = member(i, frame.kind === 'class', frame.prefix);
        if (next >= 0) {
          i = next;
          continue;
        }
      }
    }
    if (w === 'export' && !isP(i - 1, '.')) {
      const nx = exportFrom(i);
      if (nx >= 0) {
        i = nx;
        continue;
      }
      exportNext = true;
      i++;
      continue;
    }
    if (w === 'import' && !isP(i - 1, '.') && !isP(i + 1, '(') && !isP(i + 1, '.')) {
      i = importStmt(i);
      continue;
    }
    if (w === 'function' && !isP(i - 1, '.')) {
      let n = i + 1;
      if (isP(n, '*')) n++;
      const named = isId(n) && isP(n + 1, '(') ? n : isId(n) && isP(n + 1, '<') ? n : -1;
      const open =
        named >= 0
          ? isP(named + 1, '<')
            ? skipAngles(named + 1)
            : named + 1
          : isP(n, '(')
            ? n
            : -1;
      if (open >= 0 && isP(open, '(')) {
        const close = match[open] as number;
        const body = close >= 0 && close < t.n ? bodyAfter(close) : -1;
        if (named >= 0 && body >= 0) {
          const end = match[body] as number;
          const id = addDecl({
            name: s(named),
            qualified: s(named),
            kind: 'function',
            line: lineAt(named),
            endLine: lineAt(end),
            container: container(),
            local: isLocal(),
            callable: true,
            member: false,
            exported: exportNext,
          });
          exportNext = false;
          pushRegion(i, end, id, true);
          pendingBrace.set(body, { kind: 'block', container: id, prefix: null, local: true });
          paramLists.add(open);
          i = open;
          continue;
        }
        if (body >= 0)
          pendingBrace.set(body, {
            kind: 'block',
            container: container(),
            prefix: null,
            local: true,
          });
        paramLists.add(open);
      }
      exportNext = false;
      i = open >= 0 ? open : i + 1;
      continue;
    }
    if (w === 'class' && !isP(i - 1, '.')) {
      const nameTok =
        isId(i + 1) && s(i + 1) !== 'extends' && s(i + 1) !== 'implements' ? i + 1 : -1;
      let body = -1;
      let base: string | null = null;
      const impls: string[] = [];
      for (let q = i + 1; q < t.n && q < i + 400; q++) {
        // The header ends at the next `class`: each token of a header is looked at once (unit 1f, F1d).
        if (s(q) === 'class' && isId(q)) break;
        if (s(q) === 'implements') {
          let r = q + 1;
          for (
            ;
            r < t.n && r < i + 400 && !isP(r, '{') && s(r) !== 'class' && s(r) !== 'implements';
            r++
          )
            if (isId(r) && (isP(r - 1, ',') || r === q + 1)) impls.push(s(r));
          q = r - 1;
          continue;
        }
        if (s(q) === 'extends' && isId(q + 1)) {
          base = s(q + 1);
          while (isP(q + 2, '.') && isId(q + 3)) {
            base = s(q + 3);
            q += 2;
          }
        }
        if (isP(q, '{')) {
          body = q;
          break;
        }
        if (isP(q, '(')) {
          const m = match[q] as number;
          if (m < 0 || m >= t.n) break;
          q = m;
        }
        if (isP(q, ';')) break;
      }
      if (body >= 0) {
        const end = match[body] as number;
        const name = nameTok >= 0 ? s(nameTok) : null;
        const id = name
          ? addDecl({
              name,
              qualified: name,
              kind: 'class',
              line: lineAt(nameTok),
              endLine: lineAt(end),
              container: container(),
              local: isLocal(),
              callable: false,
              member: false,
              exported: exportNext,
              base,
              impls,
            })
          : -1;
        exportNext = false;
        if (id >= 0) pushRegion(i, end, id, isLocal());
        pendingBrace.set(body, {
          kind: 'class',
          container: id >= 0 ? id : container(),
          prefix: name,
          local: false,
        });
        i = nameTok >= 0 ? nameTok + 1 : i + 1;
        continue;
      }
      i++;
      continue;
    }
    if ((w === 'interface' || w === 'enum') && isId(i + 1) && !isP(i - 1, '.')) {
      let body = -1;
      for (let q = i + 2; q < t.n && q < i + 400; q++) {
        if (isP(q, '{')) {
          body = q;
          break;
        }
        if (isP(q, ';')) break;
      }
      if (body >= 0) {
        const end = match[body] as number;
        let base: string | null = null;
        for (let q = i + 2; q < body; q++) if (s(q) === 'extends' && isId(q + 1)) base = s(q + 1);
        const id = addDecl({
          name: s(i + 1),
          qualified: s(i + 1),
          kind: w === 'enum' ? 'enum' : 'interface',
          line: lineAt(i + 1),
          endLine: lineAt(end),
          container: container(),
          local: isLocal(),
          callable: false,
          member: false,
          exported: exportNext,
          base,
        });
        exportNext = false;
        if (w === 'interface') typeMembers(body, id, s(i + 1));
        // Types have no calls: skip the body (enum initialisers are rare and constant).
        i = Math.min(end, t.n - 1) + 1;
        continue;
      }
    }
    if (w === 'type' && isId(i + 1) && (isP(i + 2, '=') || isP(i + 2, '<')) && !isP(i - 1, '.')) {
      const end = statementEnd(i);
      const id = addDecl({
        name: s(i + 1),
        qualified: s(i + 1),
        kind: 'type',
        line: lineAt(i + 1),
        endLine: lineAt(end),
        container: container(),
        local: isLocal(),
        callable: false,
        member: false,
        exported: exportNext,
      });
      exportNext = false;
      // `type X = { a(): T; b: (x) => T }`: members like an interface's.
      let eq = i + 2;
      if (isP(eq, '<')) eq = skipAngles(eq);
      if (eq > 0 && isP(eq, '=') && isP(eq + 1, '{')) typeMembers(eq + 1, id, s(i + 1));
      i = end + 1;
      continue;
    }
    if (
      (w === 'declare' || w === 'namespace' || w === 'module') &&
      (isId(i + 1) || t.kind[i + 1] === T.Str) &&
      !isP(i - 1, '.')
    ) {
      i++;
      continue;
    }
    if ((w === 'const' || w === 'let' || w === 'var') && !isP(i - 1, '.')) {
      if (w === 'const' && s(i + 1) === 'enum') {
        i++;
        continue;
      }
      i = declarators(i);
      continue;
    }
    if (w === 'default' && s(i - 1) === 'export') {
      let q = i + 1;
      if (s(q) === 'async') q++;
      if ((s(q) === 'function' || s(q) === 'class') && isId(q + 1))
        defaultExport = s(q + 1 + (isP(q + 1, '*') ? 1 : 0));
      else if (isId(q) && (isP(q + 1, ';') || t.bol[q + 1] || q + 1 >= t.n)) defaultExport = s(q);
      exportNext = true;
      i++;
      continue;
    }
    exportNext = false;
    if (KEYWORDS.has(w) && w !== 'this' && w !== 'super') {
      i++;
      continue;
    }
    // A reference or a call.
    const dotted = isP(i - 1, '.') || isP(i - 1, '?.');
    let receiver: string | null = null;
    let qual: RawCall['qual'] = 'none';
    if (dotted) {
      const r = i - 2;
      qual = 'member';
      if (isId(r)) {
        receiver = s(r);
        if (receiver === 'this') qual = 'this';
        else if (receiver === 'super') qual = 'super';
      } else receiver = null;
    }
    let callOpen = -1;
    if (isP(i + 1, '(')) callOpen = i + 1;
    else if (isP(i + 1, '?.') && isP(i + 2, '(')) callOpen = i + 2;
    else if (isP(i + 1, '<')) {
      const a = skipAngles(i + 1);
      if (a > 0 && isP(a, '(')) callOpen = a;
    }
    if (w === 'this' || w === 'super') {
      i++;
      continue;
    }
    // `new A.B(` and `new A(`
    let isNew = false;
    if (callOpen >= 0 || !dotted) {
      let q = i - 1;
      while (q >= 1 && isP(q, '.') && isId(q - 1)) q -= 2;
      if (isId(q) && s(q) === 'new') isNew = true;
    }
    if (callOpen >= 0 || isNew) {
      calls.push({
        name: w,
        line: lineAt(i),
        qual: isNew ? 'new' : qual,
        receiver,
        container: container(),
      });
    } else refs.push({ name: w, line: lineAt(i), container: container(), member: dotted });
    i++;
  }

  return {
    path,
    lang: 'js',
    decls,
    calls,
    refs,
    imports,
    reexports,
    defaultExport,
    tokens: t.n,
    truncated: t.n >= (maxTokens ?? 400_000),
  };

  function declaratorsFrom(i0: number, kw: string): number {
    // Same as `declarators` but with an explicit keyword.
    const nameTok = i0 + 1;
    if (!isId(nameTok)) return nameTok;
    const name = s(nameTok);
    let k = nameTok + 1;
    if (!isP(k, '=')) return k;
    const valueAt = k + 1;
    const fn = functionAt(valueAt);
    const end = fn ? fn.end : statementEnd(valueAt, true);
    const local = isLocal();
    const id = addDecl({
      name,
      qualified: name,
      kind: kw === 'const' ? 'const' : 'let',
      line: lineAt(nameTok),
      endLine: lineAt(end),
      container: container(),
      local,
      callable: fn !== null,
      member: false,
    });
    pushRegion(nameTok, end, id, local || fn !== null);
    if (fn && fn.body >= 0)
      pendingBrace.set(fn.body, { kind: 'block', container: id, prefix: null, local: true });
    else if (isP(valueAt, '{'))
      pendingBrace.set(valueAt, { kind: 'obj', container: id, prefix: name, local });
    if (isP(end + 1, ',') && isId(end + 2) && isP(end + 3, '=')) commaDecl.set(end + 1, kw);
    k = valueAt;
    return k;
  }
}
