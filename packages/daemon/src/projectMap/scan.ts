/*
 * Module specifiers written in a JavaScript or TypeScript source, found by syntax alone.
 *
 * A small tokenizer skips comments, strings, template text and regular expression literals, so an
 * `import` inside any of them is never mistaken for one in code. Only a specifier written as a
 * plain string literal is returned; `import(someVariable)` is counted, not guessed. Every result is
 * something the file says, which is why the map can call the edges built from them observed.
 *
 * Ported unchanged in behaviour from the validation prototype, whose results matched esbuild and
 * oxc-parser exactly on Salidium and Halcyonic (docs/project-map-validation.md).
 */

import { hasUnprintable } from '@salidium/project-map';

const MAX_IMPORT_SYMBOLS = 128;
/** A name in a Python import can be a module of its own, so more of them are kept for the resolver. */
const MAX_PYTHON_IMPORT_NAMES = 1024;
const MAX_EXPORT_SYMBOLS = 256;
const MAX_SYMBOL_LENGTH = 120;

function normalizeSymbolList(raw: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const sym of raw) {
    if (!sym || sym.length > MAX_SYMBOL_LENGTH || hasUnprintable(sym)) continue;
    if (seen.has(sym)) continue;
    seen.add(sym);
    out.push(sym);
    if (out.length >= max) break;
  }
  return out;
}

const REGEX_AFTER_WORD = new Set([
  'return',
  'typeof',
  'case',
  'do',
  'else',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'instanceof',
  'yield',
  'await',
]);
const REGEX_AFTER_PUNCT = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));

export interface Token {
  type: 'id' | 'str' | 'punct' | 'other';
  value: string;
  line: number;
}

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  /** Brace depth at which each open `${` of a template literal resumes its template text. */
  const templates: number[] = [];
  let depth = 0;
  let line = 1;
  let i = 0;
  const n = source.length;

  const regexAllowed = (): boolean => {
    const last = tokens.at(-1);
    if (!last) return true;
    if (last.type === 'punct') return REGEX_AFTER_PUNCT.has(last.value);
    if (last.type === 'id') return REGEX_AFTER_WORD.has(last.value);
    return false;
  };

  /** Reads template text from i (just after ` or a closing }) to the end or to the next `${`. */
  const templateText = (): void => {
    while (i < n) {
      const c = source[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '\n') line += 1;
      if (c === '`') {
        i += 1;
        tokens.push({ type: 'other', value: 'template', line });
        return;
      }
      if (c === '$' && source[i + 1] === '{') {
        i += 2;
        templates.push(depth);
        depth += 1;
        tokens.push({ type: 'punct', value: '(', line });
        return;
      }
      i += 1;
    }
  };

  while (i < n) {
    const c = source[i] as string;
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const start = line;
      let value = '';
      i += 1;
      while (i < n && source[i] !== c && source[i] !== '\n') {
        if (source[i] === '\\') {
          value += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        value += source[i];
        i += 1;
      }
      i += 1;
      tokens.push({ type: 'str', value, line: start });
      continue;
    }
    if (c === '`') {
      i += 1;
      templateText();
      continue;
    }
    if (c === '/' && regexAllowed()) {
      i += 1;
      let inClass = false;
      while (i < n && source[i] !== '\n') {
        const r = source[i];
        if (r === '\\') {
          i += 2;
          continue;
        }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        i += 1;
      }
      i += 1;
      while (i < n && /[a-z]/i.test(source[i] ?? '')) i += 1;
      tokens.push({ type: 'other', value: 'regex', line });
      continue;
    }
    if (/[A-Za-z_$\u0080-￿]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$\u0080-￿]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'other', value: 'number', line });
      i = j;
      continue;
    }
    if (c === '{') depth += 1;
    if (c === '}') {
      if (templates.length > 0 && templates.at(-1) === depth - 1) {
        templates.pop();
        depth -= 1;
        i += 1;
        tokens.push({ type: 'punct', value: ')', line });
        templateText();
        continue;
      }
      depth -= 1;
    }
    // `?.` is member access, not a conditional followed by a number.
    if (c === '?' && source[i + 1] === '.' && !/[0-9]/.test(source[i + 2] ?? '')) {
      tokens.push({ type: 'punct', value: '.', line });
      i += 2;
      continue;
    }
    tokens.push({ type: 'punct', value: c, line });
    i += 1;
  }
  return tokens;
}

export type SpecifierKind =
  | 'import'
  | 'import-type'
  | 'side-effect'
  | 'export-from'
  | 'export-type-from'
  | 'dynamic'
  | 'require';

export interface Specifier {
  specifier: string;
  kind: SpecifierKind;
  line: number;
  symbols?: string[];
}

export interface ScannedImport {
  specifier: string;
  kind: 'static' | SpecifierKind;
  line: number;
  symbols?: string[];
}

interface PolyToken {
  type: 'id' | 'str' | 'punct' | 'newline' | 'other';
  value: string;
  line: number;
}

/**
 * Python lexical import scanner (.py, .pyi).
 * Skips `#` line comments, triple-quoted (`'''`, `"""`), and single-quoted (`'`, `"`) strings
 * while preserving line numbers.
 */
export function scanPythonImports(source: string): ScannedImport[] {
  return scanPython(source).imports;
}

/** The imports of a Python file, and how many `import_module` calls name no literal. */
export function scanPython(source: string): { imports: ScannedImport[]; computed: number } {
  const tokens: PolyToken[] = [];
  let line = 1;
  let i = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let parenDepth = 0;
  const n = source.length;

  while (i < n) {
    const c = source[i] as string;
    if (
      c === '\\' &&
      (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n'))
    ) {
      i += source[i + 1] === '\r' ? 3 : 2;
      line += 1;
      continue;
    }
    if (c === '\n') {
      if (parenDepth === 0) tokens.push({ type: 'newline', value: '\n', line });
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '#') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      const startLine = line;
      const start = i;
      const triple = source[i + 1] === c && source[i + 2] === c;
      if (triple) {
        i += 3;
        while (i < n && !(source[i] === c && source[i + 1] === c && source[i + 2] === c)) {
          if (source[i] === '\\') {
            if (source[i + 1] === '\n') line += 1;
            i += 2;
            continue;
          }
          if (source[i] === '\n') line += 1;
          i += 1;
        }
        i += 3;
      } else {
        i += 1;
        while (i < n && source[i] !== c && source[i] !== '\n') {
          if (source[i] === '\\') {
            if (source[i + 1] === '\n') line += 1;
            else if (source[i + 1] === '\r' && source[i + 2] === '\n') {
              line += 1;
              i += 3;
              continue;
            }
            i += 2;
            continue;
          }
          i += 1;
        }
        if (source[i] === c) i += 1;
      }
      // Kept only where it can be the name of a module.
      const text = i - start < 256 ? source.slice(start + 1, i - 1) : '';
      const value = /^[\w.]+$/.test(text) ? text : '';
      tokens.push({ type: 'str', value, line: startLine });
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      parenDepth += 1;
      tokens.push({ type: 'punct', value: c, line });
      i += 1;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      parenDepth = Math.max(0, parenDepth - 1);
      tokens.push({ type: 'punct', value: c, line });
      i += 1;
      continue;
    }
    // `if x: import y` starts a statement after the colon.
    if (c === ';' || (c === ':' && parenDepth === 0)) {
      if (parenDepth === 0) tokens.push({ type: 'newline', value: c, line });
      i += 1;
      continue;
    }
    if (c === '.' || c === ',' || c === '*') {
      tokens.push({ type: 'punct', value: c, line });
      i += 1;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    tokens.push({ type: 'other', value: c, line });
    i += 1;
  }

  const results: ScannedImport[] = [];
  let computed = 0;
  tokens.forEach((token, at) => {
    if (token.type !== 'id' || !/^(?:import_module|__import__)$/.test(token.value)) return;
    if (tokens[at + 1]?.value !== '(' || tokens[at - 1]?.value === 'def') return;
    const name = tokens[at + 2];
    const after = tokens[at + 3]?.value;
    if (name?.type === 'str' && name.value && (after === ')' || after === ','))
      results.push({ specifier: name.value, kind: 'static', line: token.line, symbols: ['*'] });
    else computed += 1;
  });
  let atStatementStart = true;
  let k = 0;
  while (k < tokens.length) {
    const t = tokens[k] as PolyToken;
    if (t.type === 'newline') {
      atStatementStart = true;
      k += 1;
      continue;
    }
    if (!atStatementStart) {
      k += 1;
      continue;
    }
    atStatementStart = false;

    // Python 3.15: `lazy import x` and `lazy from x import y`.
    const next = tokens[k + 1];
    if (t.value === 'lazy' && next?.type === 'id' && /^(?:import|from)$/.test(next.value)) {
      atStatementStart = true;
      k += 1;
      continue;
    }

    if (t.type === 'id' && t.value === 'import') {
      const importLine = t.line;
      k += 1;
      while (k < tokens.length && tokens[k]?.type !== 'newline') {
        const parts: string[] = [];
        while (k < tokens.length && tokens[k]?.type === 'id') {
          parts.push((tokens[k] as PolyToken).value);
          k += 1;
          if (tokens[k]?.type === 'punct' && tokens[k]?.value === '.') {
            k += 1;
          } else {
            break;
          }
        }
        if (parts.length > 0) {
          results.push({
            specifier: parts.join('.'),
            kind: 'static',
            line: importLine,
            symbols: ['*'],
          });
        }
        if (tokens[k]?.type === 'id' && tokens[k]?.value === 'as') {
          k += 1;
          if (tokens[k]?.type === 'id') k += 1;
        }
        if (tokens[k]?.type === 'punct' && tokens[k]?.value === ',') {
          k += 1;
        } else {
          break;
        }
      }
      continue;
    }

    if (t.type === 'id' && t.value === 'from') {
      const fromLine = t.line;
      k += 1;
      let dots = '';
      while (k < tokens.length && tokens[k]?.type === 'punct' && tokens[k]?.value === '.') {
        dots += '.';
        k += 1;
      }
      const parts: string[] = [];
      while (k < tokens.length && tokens[k]?.type === 'id') {
        if (tokens[k]?.value === 'import') break;
        parts.push((tokens[k] as PolyToken).value);
        k += 1;
        if (tokens[k]?.type === 'punct' && tokens[k]?.value === '.') {
          k += 1;
        } else {
          break;
        }
      }
      const moduleSpec = `${dots}${parts.join('.')}`;
      if (moduleSpec.length > 0 && tokens[k]?.type === 'id' && tokens[k]?.value === 'import') {
        k += 1;
        {
          const importedSymbols: string[] = [];
          if (tokens[k]?.type === 'punct' && tokens[k]?.value === '*') {
            importedSymbols.push('*');
            k += 1;
          } else {
            const grouped = tokens[k]?.type === 'punct' && tokens[k]?.value === '(';
            if (grouped) k += 1;
            while (k < tokens.length && tokens[k]?.type !== 'newline') {
              if (grouped && tokens[k]?.type === 'punct' && tokens[k]?.value === ')') {
                k += 1;
                break;
              }
              if (tokens[k]?.type === 'punct' && tokens[k]?.value === '*') {
                importedSymbols.push('*');
                k += 1;
                break;
              }
              if (tokens[k]?.type === 'id') {
                importedSymbols.push((tokens[k] as PolyToken).value);
                k += 1;
                if (tokens[k]?.type === 'id' && tokens[k]?.value === 'as') {
                  k += 1;
                  if (tokens[k]?.type === 'id') k += 1;
                }
                if (tokens[k]?.type === 'punct' && tokens[k]?.value === ',') {
                  k += 1;
                  continue;
                }
              }
              break;
            }
          }
          const symbols = normalizeSymbolList(
            importedSymbols.length > 0 ? importedSymbols : ['*'],
            MAX_PYTHON_IMPORT_NAMES,
          );
          results.push({ specifier: moduleSpec, kind: 'static', line: fromLine, symbols });
        }
      }
      continue;
    }

    k += 1;
  }

  return { imports: results, computed };
}

/**
 * Go lexical import scanner (.go).
 * Skips `//` line comments, `/* ... * /` block comments, and strings outside import statements.
 */
export function scanGoImports(source: string): ScannedImport[] {
  const tokens: PolyToken[] = [];
  let line = 1;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source[i] as string;
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (c === "'") {
      i += 1;
      while (i < n && source[i] !== "'" && source[i] !== '\n') {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (source[i] === "'") i += 1;
      tokens.push({ type: 'other', value: 'rune', line });
      continue;
    }
    if (c === '"') {
      const startLine = line;
      let value = '';
      i += 1;
      while (i < n && source[i] !== '"' && source[i] !== '\n') {
        if (source[i] === '\\') {
          value += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        value += source[i];
        i += 1;
      }
      if (source[i] === '"') i += 1;
      tokens.push({ type: 'str', value, line: startLine });
      continue;
    }
    if (c === '`') {
      const startLine = line;
      let value = '';
      i += 1;
      while (i < n && source[i] !== '`') {
        if (source[i] === '\n') line += 1;
        value += source[i];
        i += 1;
      }
      if (source[i] === '`') i += 1;
      tokens.push({ type: 'str', value, line: startLine });
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: c, line });
    i += 1;
  }

  // Collect `<pkgAlias>.<ExportedIdent>` member accesses across the file for Go symbol attribution.
  const goSelectorUsages = new Map<string, string[]>();
  for (let m = 0; m + 2 < tokens.length; m += 1) {
    const lhs = tokens[m];
    const dot = tokens[m + 1];
    const rhs = tokens[m + 2];
    if (
      lhs?.type === 'id' &&
      dot?.type === 'punct' &&
      dot.value === '.' &&
      rhs?.type === 'id' &&
      /^[A-Z]/.test(rhs.value) &&
      !(tokens[m - 1]?.type === 'punct' && tokens[m - 1]?.value === '.')
    ) {
      const list = goSelectorUsages.get(lhs.value);
      if (list) list.push(rhs.value);
      else goSelectorUsages.set(lhs.value, [rhs.value]);
    }
  }

  const defaultGoIdent = (spec: string): string | undefined => {
    const segs = spec.split('/').filter(Boolean);
    let last = segs.at(-1);
    if (last && /^v\d+$/.test(last) && segs.length >= 2) last = segs.at(-2);
    return last && /^[A-Za-z_][A-Za-z0-9_]*$/.test(last) ? last : undefined;
  };

  // Each name once: a file may import the same package any number of times.
  const goSymbols = new Map<string, string[]>();
  const goSymbolsFor = (alias: string | undefined, spec: string): string[] => {
    if (alias === '.' || alias === '_') return ['*'];
    const ident = alias ?? defaultGoIdent(spec);
    const used = ident ? goSelectorUsages.get(ident) : undefined;
    if (!ident || !used) return ['*'];
    const symbols = goSymbols.get(ident) ?? normalizeSymbolList(used, MAX_IMPORT_SYMBOLS);
    goSymbols.set(ident, symbols);
    return symbols;
  };

  const results: ScannedImport[] = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k] as PolyToken;
    if (t.type !== 'id' || t.value !== 'import') continue;
    if (tokens[k - 1]?.type === 'punct' && tokens[k - 1]?.value === '.') continue;

    const next = tokens[k + 1];
    if (!next) continue;
    if (next.type === 'punct' && next.value === '(') {
      let j = k + 2;
      while (j < tokens.length && !(tokens[j]?.type === 'punct' && tokens[j]?.value === ')')) {
        const inner = tokens[j] as PolyToken;
        if (
          (inner.type === 'id' || (inner.type === 'punct' && inner.value === '.')) &&
          tokens[j + 1]?.type === 'str' &&
          tokens[j + 1]?.line === inner.line
        ) {
          const strTok = tokens[j + 1] as PolyToken;
          if (strTok.value.length > 0) {
            results.push({
              specifier: strTok.value,
              kind: 'static',
              line: strTok.line,
              symbols: goSymbolsFor(inner.value, strTok.value),
            });
          }
          j += 2;
          continue;
        }
        if (inner.type === 'str' && inner.value.length > 0) {
          results.push({
            specifier: inner.value,
            kind: 'static',
            line: inner.line,
            symbols: goSymbolsFor(undefined, inner.value),
          });
        }
        j += 1;
      }
      k = j;
      continue;
    }
    if (next.type === 'str' && next.value.length > 0) {
      results.push({
        specifier: next.value,
        kind: 'static',
        line: t.line,
        symbols: goSymbolsFor(undefined, next.value),
      });
      k += 1;
      continue;
    }
    if (
      (next.type === 'id' || (next.type === 'punct' && next.value === '.')) &&
      tokens[k + 2]?.type === 'str'
    ) {
      const strTok = tokens[k + 2] as PolyToken;
      if (strTok.value.length > 0) {
        results.push({
          specifier: strTok.value,
          kind: 'static',
          line: t.line,
          symbols: goSymbolsFor(next.value, strTok.value),
        });
      }
      k += 2;
    }
  }

  return results;
}

/**
 * Rust lexical import scanner (.rs).
 * Skips `//` line comments, `/* ... * /` nested block comments, and string literals.
 * Extracts `use crate::...;`, `use super::...;`, `use self::...;`, and `mod foo;`.
 */
export function scanRustImports(source: string): ScannedImport[] {
  const tokens: PolyToken[] = [];
  let line = 1;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source[i] as string;
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    // Raw strings: r"...", r#"..."#, br"...", cr"..."
    if (
      (c === 'r' || ((c === 'b' || c === 'c') && source[i + 1] === 'r')) &&
      (source[i + (c === 'r' ? 1 : 2)] === '#' || source[i + (c === 'r' ? 1 : 2)] === '"')
    ) {
      let j = i + (c === 'r' ? 1 : 2);
      let hashes = 0;
      while (j < n && source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const startLine = line;
        j += 1;
        const closing = `"${'#'.repeat(hashes)}`;
        while (j < n && !source.startsWith(closing, j)) {
          if (source[j] === '\n') line += 1;
          j += 1;
        }
        j += closing.length;
        tokens.push({ type: 'str', value: '', line: startLine });
        i = j;
        continue;
      }
    }
    if (c === '"') {
      const startLine = line;
      i += 1;
      while (i < n && source[i] !== '"') {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      if (source[i] === '"') i += 1;
      tokens.push({ type: 'str', value: '', line: startLine });
      continue;
    }
    // Character literal vs lifetime: only consume char literal if followed by closing `'` on same line.
    if (c === "'") {
      if (source[i + 1] === '\\' && source[i + 3] === "'") {
        i += 4;
        tokens.push({ type: 'other', value: 'char', line });
        continue;
      }
      if (source[i + 1] !== "'" && source[i + 1] !== '\n' && source[i + 2] === "'") {
        i += 3;
        tokens.push({ type: 'other', value: 'char', line });
        continue;
      }
      tokens.push({ type: 'punct', value: "'", line });
      i += 1;
      continue;
    }
    if (c === ':' && source[i + 1] === ':') {
      tokens.push({ type: 'punct', value: '::', line });
      i += 2;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: c, line });
    i += 1;
  }

  const extractRustBraceItems = (
    braceIdx: number,
  ): { items: Array<{ path: string[]; symbol: string }>; endIdx: number } => {
    const items: Array<{ path: string[]; symbol: string }> = [];
    let idx = braceIdx + 1;

    const parseGroup = (prefix: string[], depth: number): void => {
      if (depth > 8) return;
      while (idx < tokens.length) {
        const cur = tokens[idx];
        if (!cur) break;
        if (cur.type === 'punct' && cur.value === '}') {
          idx += 1;
          return;
        }
        if (cur.type === 'punct' && cur.value === ',') {
          idx += 1;
          continue;
        }
        if (cur.type === 'punct' && cur.value === '*') {
          items.push({ path: prefix, symbol: '*' });
          idx += 1;
          continue;
        }
        const subSegs: string[] = [];
        while (idx < tokens.length && tokens[idx]?.type === 'id') {
          const val = (tokens[idx] as PolyToken).value;
          if (val === 'as') break;
          subSegs.push(val);
          idx += 1;
          if (tokens[idx]?.type === 'punct' && tokens[idx]?.value === '::') {
            idx += 1;
          } else {
            break;
          }
        }
        if (tokens[idx]?.type === 'punct' && tokens[idx]?.value === '*') {
          items.push({ path: [...prefix, ...subSegs], symbol: '*' });
          idx += 1;
        } else if (tokens[idx]?.type === 'punct' && tokens[idx]?.value === '{') {
          idx += 1;
          parseGroup([...prefix, ...subSegs], depth + 1);
        } else if (subSegs.length > 0) {
          if (tokens[idx]?.type === 'id' && tokens[idx]?.value === 'as') {
            idx += 1;
            if (
              tokens[idx]?.type === 'id' ||
              (tokens[idx]?.type === 'punct' && tokens[idx]?.value === '_')
            )
              idx += 1;
          }
          const last = subSegs.at(-1) ?? '*';
          if (last === 'self') {
            items.push({ path: [...prefix, ...subSegs.slice(0, -1)], symbol: '*' });
          } else {
            items.push({
              path: [...prefix, ...subSegs.slice(0, -1)],
              symbol: last,
            });
          }
        } else {
          idx += 1;
        }
      }
    };

    parseGroup([], 1);
    return { items, endIdx: idx };
  };

  const results: ScannedImport[] = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k] as PolyToken;
    if (t.type !== 'id') continue;

    if (t.value === 'mod') {
      const nameTok = tokens[k + 1];
      const semiTok = tokens[k + 2];
      if (nameTok?.type === 'id' && semiTok?.type === 'punct' && semiTok.value === ';') {
        results.push({
          specifier: `mod::${nameTok.value}`,
          kind: 'static',
          line: t.line,
          symbols: ['*'],
        });
        k += 2;
      }
      continue;
    }

    if (t.value === 'use') {
      const useLine = t.line;
      let j = k + 1;
      if (tokens[j]?.type === 'punct' && tokens[j]?.value === '::') j += 1;
      const segments: string[] = [];
      while (j < tokens.length && tokens[j]?.type === 'id') {
        const seg = (tokens[j] as PolyToken).value;
        if (seg === 'as') break;
        segments.push(seg);
        j += 1;
        if (tokens[j]?.type === 'punct' && tokens[j]?.value === '::') {
          j += 1;
        } else {
          break;
        }
      }
      const root = segments[0];
      // Skip local enum/associated type imports starting with uppercase (`use Self::*`, `use MyEnum::*`).
      const isValidRoot =
        root !== undefined &&
        root !== 'Self' &&
        (root === 'crate' ||
          root === 'super' ||
          root === 'self' ||
          /^[a-z_][a-z0-9_]*$/.test(root));

      if (isValidRoot && root !== undefined) {
        if (tokens[j]?.type === 'punct' && tokens[j]?.value === '*') {
          if (segments.length >= 1) {
            results.push({
              specifier: segments.join('::'),
              kind: 'static',
              line: useLine,
              symbols: ['*'],
            });
          }
        } else if (tokens[j]?.type === 'punct' && tokens[j]?.value === '{') {
          const parsedBrace = extractRustBraceItems(j);
          j = parsedBrace.endIdx;
          if ((root === 'crate' || root === 'super' || root === 'self') && segments.length === 1) {
            // `use crate::{foo, bar::Baz};` -> emit each top-level module target separately
            const bySubmod = new Map<string, string[]>();
            for (const item of parsedBrace.items) {
              const firstSub = item.path[0] ?? (item.symbol !== '*' ? item.symbol : undefined);
              if (!firstSub) continue;
              const spec = `${root}::${[firstSub, ...item.path.slice(1)].join('::')}`;
              const sym = item.path.length === 0 ? '*' : item.symbol;
              const list = bySubmod.get(spec);
              if (list) list.push(sym);
              else bySubmod.set(spec, [sym]);
            }
            for (const [spec, syms] of bySubmod) {
              results.push({
                specifier: spec,
                kind: 'static',
                line: useLine,
                symbols: normalizeSymbolList(syms, MAX_IMPORT_SYMBOLS),
              });
            }
          } else {
            const bySpec = new Map<string, string[]>();
            for (const item of parsedBrace.items) {
              const fullPath = [...segments, ...item.path].join('::');
              const list = bySpec.get(fullPath);
              if (list) list.push(item.symbol);
              else bySpec.set(fullPath, [item.symbol]);
            }
            for (const [spec, syms] of bySpec) {
              results.push({
                specifier: spec,
                kind: 'static',
                line: useLine,
                symbols: normalizeSymbolList(syms, MAX_IMPORT_SYMBOLS),
              });
            }
          }
        } else if (segments.length >= 2) {
          const lastSeg = segments.at(-1) ?? '*';
          results.push({
            specifier: segments.join('::'),
            kind: 'static',
            line: useLine,
            symbols: normalizeSymbolList([lastSeg], MAX_IMPORT_SYMBOLS),
          });
        } else if (
          segments.length === 1 &&
          root !== 'crate' &&
          root !== 'super' &&
          root !== 'self'
        ) {
          results.push({
            specifier: root,
            kind: 'static',
            line: useLine,
            symbols: ['*'],
          });
        }
      }
      // Advance past `;` of the use statement.
      let braceDepth = 0;
      while (j < tokens.length) {
        const cur = tokens[j] as PolyToken;
        if (cur.type === 'punct' && cur.value === '{') braceDepth += 1;
        else if (cur.type === 'punct' && cur.value === '}')
          braceDepth = Math.max(0, braceDepth - 1);
        else if (braceDepth === 0 && cur.type === 'punct' && cur.value === ';') break;
        j += 1;
      }
      k = j;
    }
  }

  return results;
}

const SWIFT_IMPORT_KINDS = new Set([
  'typealias',
  'struct',
  'class',
  'enum',
  'protocol',
  'let',
  'var',
  'func',
]);

/**
 * Swift lexical import scanner (.swift).
 * Skips `//` line comments, `/* ... * /` block comments, and string literals.
 * Extracts `import ModuleName` (including `@testable import ModuleName`, `import struct ModuleName.Symbol`).
 */
export function scanSwiftImports(source: string): ScannedImport[] {
  const tokens: PolyToken[] = [];
  let line = 1;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source[i] as string;
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    // Extended string delimiters #"..."# or #"""..."""#
    if (c === '#' && (source[i + 1] === '#' || source[i + 1] === '"')) {
      let j = i;
      let hashes = 0;
      while (j < n && source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const startLine = line;
        const triple = source[j + 1] === '"' && source[j + 2] === '"';
        const closing = `${triple ? '"""' : '"'}${'#'.repeat(hashes)}`;
        j += triple ? 3 : 1;
        while (j < n && !source.startsWith(closing, j)) {
          if (source[j] === '\n') line += 1;
          j += 1;
        }
        j += closing.length;
        tokens.push({ type: 'str', value: '', line: startLine });
        i = j;
        continue;
      }
      // No string opens here. Skip the whole run, or a long one is counted again from each #.
      tokens.push({ type: 'punct', value: '#', line });
      i = j;
      continue;
    }
    if (c === '"') {
      const startLine = line;
      const triple = source[i + 1] === '"' && source[i + 2] === '"';
      if (triple) {
        i += 3;
        while (i < n && !(source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"')) {
          if (source[i] === '\\') {
            if (source[i + 1] === '\n') line += 1;
            i += 2;
            continue;
          }
          if (source[i] === '\n') line += 1;
          i += 1;
        }
        i += 3;
      } else {
        i += 1;
        while (i < n && source[i] !== '"' && source[i] !== '\n') {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          i += 1;
        }
        if (source[i] === '"') i += 1;
      }
      tokens.push({ type: 'str', value: '', line: startLine });
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: c, line });
    i += 1;
  }

  const results: ScannedImport[] = [];
  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k] as PolyToken;
    if (t.type !== 'id' || t.value !== 'import') continue;
    if (tokens[k - 1]?.type === 'punct' && tokens[k - 1]?.value === '.') continue;

    let modIdx = k + 1;
    if (
      tokens[modIdx]?.type === 'id' &&
      SWIFT_IMPORT_KINDS.has((tokens[modIdx] as PolyToken).value) &&
      tokens[modIdx + 1]?.type === 'id'
    ) {
      modIdx += 1;
    }
    const modTok = tokens[modIdx];
    if (modTok?.type === 'id') {
      const subParts: string[] = [];
      k = modIdx;
      while (
        tokens[k + 1]?.type === 'punct' &&
        tokens[k + 1]?.value === '.' &&
        tokens[k + 2]?.type === 'id'
      ) {
        subParts.push((tokens[k + 2] as PolyToken).value);
        k += 2;
      }
      const lastSym = subParts.at(-1);
      results.push({
        specifier: modTok.value,
        kind: 'static',
        line: t.line,
        symbols: lastSym ? normalizeSymbolList([lastSym], MAX_IMPORT_SYMBOLS) : ['*'],
      });
    }
  }

  return results;
}

/**
 * Polyglot lexical import scanner.
 * Defaults to JS/TS when `filePath` is omitted or has a JS/TS extension.
 * Dispatches to Python (`.py`, `.pyi`), Go (`.go`), Rust (`.rs`), or Swift (`.swift`) based on extension.
 */
export function scanImports(source: string, filePath?: string): ScannedImport[] {
  const lower = filePath?.toLowerCase() ?? '';
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) return scanPythonImports(source);
  if (lower.endsWith('.go')) return scanGoImports(source);
  if (lower.endsWith('.rs')) return scanRustImports(source);
  if (lower.endsWith('.swift')) return scanSwiftImports(source);
  const { specifiers } = scanSpecifiers(source);
  return specifiers.map((s) => ({
    specifier: s.specifier,
    kind:
      s.kind === 'dynamic'
        ? 'dynamic'
        : s.kind === 'import-type' || s.kind === 'export-type-from'
          ? s.kind
          : 'static',
    line: s.line,
    ...(s.symbols ? { symbols: s.symbols } : {}),
  }));
}

/**
 * Lookahead a file may spend finding `from` clauses, per token. Real sources use a few steps per
 * import; a crafted file of unterminated clauses would otherwise cost each import thousands.
 */
const STEPS_PER_TOKEN = 32;

/**
 * @returns the specifiers, the dynamic imports that name no literal, and whether the lookahead
 *   budget ran out, in which case the specifiers after that point were not read
 */
export function scanSpecifiers(
  source: string,
  filePath?: string,
): {
  specifiers: Specifier[];
  dynamicWithoutLiteral: number;
  incomplete: boolean;
} {
  const lower = filePath?.toLowerCase() ?? '';
  if (
    lower.endsWith('.py') ||
    lower.endsWith('.pyi') ||
    lower.endsWith('.go') ||
    lower.endsWith('.rs') ||
    lower.endsWith('.swift')
  ) {
    const poly = scanImports(source, filePath);
    return {
      specifiers: poly.map((item) => ({
        specifier: item.specifier,
        kind: item.kind === 'static' ? 'import' : item.kind,
        line: item.line,
        ...(item.symbols ? { symbols: item.symbols } : {}),
      })),
      dynamicWithoutLiteral: 0,
      incomplete: false,
    };
  }
  const tokens = tokenize(source);
  const specifiers: Specifier[] = [];
  let dynamicWithoutLiteral = 0;
  let steps = STEPS_PER_TOKEN * tokens.length + 10_000;
  const at = (k: number): Token | undefined => tokens[k];
  const is = (k: number, type: Token['type'], value?: string): boolean =>
    at(k)?.type === type && (value === undefined || at(k)?.value === value);
  const valueAt = (k: number): string => at(k)?.value ?? '';

  /** Extracts imported symbol names from JS/TS `import ... from` or `export ... from` clauses. */
  const extractClauseSymbols = (startIdx: number, fromIdx: number): string[] => {
    const raw: string[] = [];
    let j = startIdx;
    // Skip top-level `type` modifier in `import type ...` or `export type ...`
    if (
      is(j, 'id', 'type') &&
      !is(j + 1, 'id', 'from') &&
      !is(j + 1, 'punct', ',') &&
      j + 1 < fromIdx
    ) {
      j += 1;
    }

    while (j < fromIdx) {
      steps -= 1;
      if (steps < 0) break;
      const cur = tokens[j] as Token;
      if (cur.type === 'punct' && cur.value === ',') {
        j += 1;
        continue;
      }
      if (cur.type === 'punct' && cur.value === '*') {
        raw.push('*');
        j += 1;
        if (is(j, 'id', 'as') && j + 1 < fromIdx) j += 2;
        continue;
      }
      if (cur.type === 'punct' && cur.value === '{') {
        j += 1;
        while (j < fromIdx && !is(j, 'punct', '}')) {
          steps -= 1;
          if (steps < 0) break;
          if (is(j, 'punct', ',')) {
            j += 1;
            continue;
          }
          if (
            is(j, 'id', 'type') &&
            !is(j + 1, 'punct', ',') &&
            !is(j + 1, 'punct', '}') &&
            !is(j + 1, 'id', 'as')
          ) {
            j += 1;
          }
          const nameTok = tokens[j];
          if (nameTok && (nameTok.type === 'id' || nameTok.type === 'str')) {
            raw.push(nameTok.value);
            j += 1;
            if (is(j, 'id', 'as') && j + 1 < fromIdx) {
              j += 2;
            }
          } else {
            j += 1;
          }
        }
        if (is(j, 'punct', '}')) j += 1;
        continue;
      }
      if (cur.type === 'id') {
        // Default import binding (`import Foo from './x'`) -> whole/default surface `'*'`
        raw.push('*');
        j += 1;
        continue;
      }
      j += 1;
    }

    const normalized = normalizeSymbolList(raw, MAX_IMPORT_SYMBOLS);
    return normalized.length > 0 ? normalized : ['*'];
  };

  /** Extracts destructured properties for `const { a, b: c } = require('./x')`, else `['*']`. */
  const extractRequireSymbols = (reqIdx: number): string[] => {
    if (!is(reqIdx - 1, 'punct', '=') || !is(reqIdx - 2, 'punct', '}')) return ['*'];
    let openIdx = reqIdx - 3;
    let depth = 1;
    while (openIdx >= 0 && depth > 0) {
      const tok = tokens[openIdx];
      if (tok?.type === 'punct' && tok.value === '}') depth += 1;
      else if (tok?.type === 'punct' && tok.value === '{') depth -= 1;
      if (depth === 0) break;
      openIdx -= 1;
    }
    if (openIdx < 0 || !is(openIdx, 'punct', '{')) return ['*'];
    const names: string[] = [];
    let j = openIdx + 1;
    const closeIdx = reqIdx - 2;
    while (j < closeIdx) {
      if (is(j, 'punct', ',')) {
        j += 1;
        continue;
      }
      if (is(j, 'punct', '.') && is(j + 1, 'punct', '.') && is(j + 2, 'punct', '.')) {
        return ['*'];
      }
      const prop = tokens[j];
      if (prop?.type === 'id' || prop?.type === 'str') {
        names.push(prop.value);
        j += 1;
        if (is(j, 'punct', ':')) {
          j += 1;
          if (j < closeIdx) j += 1;
        }
        if (is(j, 'punct', '=')) {
          let inner = 0;
          while (j < closeIdx) {
            if (is(j, 'punct', '(') || is(j, 'punct', '{') || is(j, 'punct', '[')) inner += 1;
            else if (is(j, 'punct', ')') || is(j, 'punct', '}') || is(j, 'punct', ']')) inner -= 1;
            else if (inner === 0 && is(j, 'punct', ',')) break;
            j += 1;
          }
        }
      } else {
        j += 1;
      }
    }
    const normalized = normalizeSymbolList(names, MAX_IMPORT_SYMBOLS);
    return normalized.length > 0 ? normalized : ['*'];
  };

  /** From k, the index of the string after `from` at brace depth zero, or -1. */
  const fromClause = (k: number, limit = 4000): number => {
    let braces = 0;
    for (let j = k; j < tokens.length && j < k + limit; j += 1) {
      steps -= 1;
      if (steps < 0) return -1;
      const t = tokens[j] as Token;
      if (t.type === 'punct' && t.value === '{') braces += 1;
      else if (t.type === 'punct' && t.value === '}') braces -= 1;
      else if (t.type === 'punct' && (t.value === ';' || t.value === '=' || t.value === '('))
        return -1;
      else if (braces === 0 && t.type === 'id' && t.value === 'from' && is(j + 1, 'str'))
        return j + 1;
      else if (
        braces === 0 &&
        t.type === 'id' &&
        j > k &&
        (t.value === 'import' || t.value === 'export')
      )
        return -1;
    }
    return -1;
  };

  /** Every named specifier in `{ ... }` starting at k is marked `type`, and there is nothing else. */
  const onlyTypeNames = (k: number, end: number): boolean => {
    if (!is(k, 'punct', '{')) return false;
    let names = 0;
    let typed = 0;
    let expectName = true;
    for (let j = k + 1; j < end; j += 1) {
      steps -= 1;
      const t = tokens[j] as Token;
      if (t.type === 'punct' && t.value === '}')
        return names > 0 && names === typed && is(j + 1, 'id', 'from');
      if (t.type === 'punct' && t.value === ',') {
        expectName = true;
        continue;
      }
      if (expectName) {
        names += 1;
        if (
          t.type === 'id' &&
          t.value === 'type' &&
          !is(j + 1, 'punct', ',') &&
          !is(j + 1, 'punct', '}') &&
          !is(j + 1, 'id', 'as')
        )
          typed += 1;
        expectName = false;
      }
    }
    return false;
  };

  for (let k = 0; k < tokens.length && steps >= 0; k += 1) {
    const t = tokens[k] as Token;
    if (t.type !== 'id') continue;
    if (is(k - 1, 'punct', '.')) continue;

    if (t.value === 'import') {
      if (is(k + 1, 'punct', '.')) continue; // import.meta
      if (is(k + 1, 'punct', '(')) {
        if (is(k + 2, 'str') && (is(k + 3, 'punct', ')') || is(k + 3, 'punct', ','))) {
          // `import('x').Page` and `typeof import('x')` are TypeScript type queries: a runtime
          // import is a promise, so a member other than then, catch or finally cannot follow it.
          const member = is(k + 4, 'punct', '.') ? at(k + 5)?.value : undefined;
          const typeQuery =
            is(k - 1, 'id', 'typeof') ||
            (member !== undefined && !['then', 'catch', 'finally'].includes(member));
          const dynSymbols =
            typeQuery && member !== undefined && !is(k - 1, 'id', 'typeof')
              ? normalizeSymbolList([member], MAX_IMPORT_SYMBOLS)
              : ['*'];
          specifiers.push({
            specifier: valueAt(k + 2),
            kind: typeQuery ? 'import-type' : 'dynamic',
            line: t.line,
            symbols: dynSymbols.length > 0 ? dynSymbols : ['*'],
          });
        } else dynamicWithoutLiteral += 1;
        continue;
      }
      if (is(k + 1, 'str')) {
        specifiers.push({
          specifier: valueAt(k + 1),
          kind: 'side-effect',
          line: t.line,
          symbols: ['*'],
        });
        continue;
      }
      const str = fromClause(k + 1);
      if (str < 0) continue;
      const typeKeyword =
        is(k + 1, 'id', 'type') && !is(k + 2, 'id', 'from') && !is(k + 2, 'punct', ',');
      const kind = typeKeyword || onlyTypeNames(k + 1, str) ? 'import-type' : 'import';
      const symbols = extractClauseSymbols(k + 1, str - 1);
      specifiers.push({ specifier: valueAt(str), kind, line: t.line, symbols });
      k = str;
      continue;
    }

    if (t.value === 'export') {
      let j = k + 1;
      const typeKeyword =
        is(j, 'id', 'type') && (is(j + 1, 'punct', '{') || is(j + 1, 'punct', '*'));
      if (typeKeyword) j += 1;
      if (!is(j, 'punct', '{') && !is(j, 'punct', '*')) continue;
      const str = fromClause(j);
      if (str < 0) continue;
      const kind = typeKeyword || onlyTypeNames(j, str) ? 'export-type-from' : 'export-from';
      const symbols = extractClauseSymbols(j, str - 1);
      specifiers.push({ specifier: valueAt(str), kind, line: t.line, symbols });
      k = str;
      continue;
    }

    if (
      t.value === 'require' &&
      is(k + 1, 'punct', '(') &&
      is(k + 2, 'str') &&
      is(k + 3, 'punct', ')')
    ) {
      specifiers.push({
        specifier: valueAt(k + 2),
        kind: 'require',
        line: t.line,
        symbols: extractRequireSymbols(k),
      });
    }
  }
  return { specifiers, dynamicWithoutLiteral, incomplete: steps < 0 };
}

const JS_STATEMENT_STARTERS = new Set([
  'export',
  'import',
  'function',
  'class',
  'interface',
  'type',
  'enum',
  'const',
  'let',
  'var',
  'declare',
  'async',
  'abstract',
  'if',
  'for',
  'while',
  'do',
  'switch',
  'try',
  'return',
  'throw',
  'namespace',
  'module',
]);

const JS_EXPR_CONTINUATION_PUNCT = new Set([
  '=',
  '+',
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
  '?',
  ':',
  '.',
  '!',
  '<',
  '>',
]);

/**
 * Lexical top-level JS/TS export scanner over the existing token stream.
 * Runs in a single linear pass and ignores comments, strings, templates, and nested blocks.
 */
export function scanJsTsExports(source: string): string[] {
  const tokens = tokenize(source);
  const exports: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;

  const at = (idx: number): Token | undefined => tokens[idx];
  const is = (idx: number, type: Token['type'], val?: string): boolean =>
    at(idx)?.type === type && (val === undefined || at(idx)?.value === val);

  const extractDestructuredObject = (openIdx: number): { names: string[]; endIdx: number } => {
    const names: string[] = [];
    let j = openIdx + 1;
    let depth = 1;
    while (j < tokens.length && depth > 0) {
      const cur = tokens[j] as Token;
      if (cur.type === 'punct' && cur.value === '{') {
        depth += 1;
        j += 1;
        continue;
      }
      if (cur.type === 'punct' && cur.value === '}') {
        depth -= 1;
        j += 1;
        continue;
      }
      if (depth !== 1) {
        j += 1;
        continue;
      }
      if (cur.type === 'punct' && cur.value === ',') {
        j += 1;
        continue;
      }
      // Rest property `...rest`
      if (is(j, 'punct', '.') && is(j + 1, 'punct', '.') && is(j + 2, 'punct', '.')) {
        j += 3;
        if (at(j)?.type === 'id') {
          names.push(at(j)?.value ?? '');
          j += 1;
        }
        continue;
      }
      if (cur.type === 'id' || cur.type === 'str') {
        if (is(j + 1, 'punct', ':')) {
          j += 2;
          if (is(j, 'punct', '{')) {
            const nested = extractDestructuredObject(j);
            names.push(...nested.names);
            j = nested.endIdx;
          } else if (is(j, 'punct', '[')) {
            const nested = extractDestructuredArray(j);
            names.push(...nested.names);
            j = nested.endIdx;
          } else if (at(j)?.type === 'id') {
            names.push(at(j)?.value ?? '');
            j += 1;
          }
        } else if (cur.type === 'id') {
          names.push(cur.value);
          j += 1;
        } else {
          j += 1;
        }
        // Skip default value `= expr` at depth 1
        if (is(j, 'punct', '=')) {
          let inner = 0;
          j += 1;
          while (j < tokens.length) {
            const it = tokens[j] as Token;
            if (it.type === 'punct' && (it.value === '(' || it.value === '{' || it.value === '['))
              inner += 1;
            else if (
              it.type === 'punct' &&
              (it.value === ')' || it.value === '}' || it.value === ']')
            ) {
              if (inner === 0 && it.value === '}') break;
              inner = Math.max(0, inner - 1);
            } else if (inner === 0 && it.type === 'punct' && it.value === ',') break;
            j += 1;
          }
        }
        continue;
      }
      j += 1;
    }
    return { names, endIdx: j };
  };

  const extractDestructuredArray = (openIdx: number): { names: string[]; endIdx: number } => {
    const names: string[] = [];
    let j = openIdx + 1;
    let depth = 1;
    while (j < tokens.length && depth > 0) {
      const cur = tokens[j] as Token;
      if (cur.type === 'punct' && cur.value === '[') {
        depth += 1;
        j += 1;
        continue;
      }
      if (cur.type === 'punct' && cur.value === ']') {
        depth -= 1;
        j += 1;
        continue;
      }
      if (depth !== 1) {
        j += 1;
        continue;
      }
      if (cur.type === 'punct' && cur.value === ',') {
        j += 1;
        continue;
      }
      if (is(j, 'punct', '.') && is(j + 1, 'punct', '.') && is(j + 2, 'punct', '.')) {
        j += 3;
      }
      if (is(j, 'punct', '{')) {
        const nested = extractDestructuredObject(j);
        names.push(...nested.names);
        j = nested.endIdx;
      } else if (is(j, 'punct', '[')) {
        const nested = extractDestructuredArray(j);
        names.push(...nested.names);
        j = nested.endIdx;
      } else if (at(j)?.type === 'id') {
        names.push(at(j)?.value ?? '');
        j += 1;
      } else {
        j += 1;
      }
      if (is(j, 'punct', '=')) {
        let inner = 0;
        j += 1;
        while (j < tokens.length) {
          const it = tokens[j] as Token;
          if (it.type === 'punct' && (it.value === '(' || it.value === '{' || it.value === '['))
            inner += 1;
          else if (
            it.type === 'punct' &&
            (it.value === ')' || it.value === '}' || it.value === ']')
          ) {
            if (inner === 0 && it.value === ']') break;
            inner = Math.max(0, inner - 1);
          } else if (inner === 0 && it.type === 'punct' && it.value === ',') break;
          j += 1;
        }
      }
    }
    return { names, endIdx: j };
  };

  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k] as Token;
    if (t.type === 'punct') {
      if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (t.value === '(') parenDepth += 1;
      else if (t.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (t.value === '[') bracketDepth += 1;
      else if (t.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    if (braceDepth !== 0 || parenDepth !== 0 || bracketDepth !== 0) continue;
    if (t.type !== 'id') continue;

    // CommonJS `exports.foo =` and `module.exports = ...`
    if (
      t.value === 'exports' &&
      !is(k - 1, 'punct', '.') &&
      is(k + 1, 'punct', '.') &&
      at(k + 2)?.type === 'id' &&
      is(k + 3, 'punct', '=')
    ) {
      exports.push(at(k + 2)?.value ?? '');
      k += 3;
      continue;
    }
    if (t.value === 'module' && is(k + 1, 'punct', '.') && is(k + 2, 'id', 'exports')) {
      if (is(k + 3, 'punct', '.') && at(k + 4)?.type === 'id' && is(k + 5, 'punct', '=')) {
        exports.push(at(k + 4)?.value ?? '');
        k += 5;
        continue;
      }
      if (is(k + 3, 'punct', '=')) {
        exports.push('default');
        if (is(k + 4, 'punct', '{')) {
          let j = k + 5;
          let inner = 1;
          while (j < tokens.length && inner > 0) {
            const cur = tokens[j] as Token;
            if (cur.type === 'punct' && cur.value === '{') inner += 1;
            else if (cur.type === 'punct' && cur.value === '}') inner -= 1;
            else if (
              inner === 1 &&
              cur.type === 'id' &&
              (is(j - 1, 'punct', '{') || is(j - 1, 'punct', ','))
            ) {
              exports.push(cur.value);
            }
            j += 1;
          }
          k = j - 1;
        }
        continue;
      }
    }

    if (t.value !== 'export' || is(k - 1, 'punct', '.')) continue;

    let j = k + 1;
    if (is(j, 'id', 'default')) {
      exports.push('default');
      j += 1;
      while (is(j, 'id', 'async') || is(j, 'id', 'abstract')) j += 1;
      if (is(j, 'id', 'function')) {
        j += 1;
        if (is(j, 'punct', '*')) j += 1;
        if (at(j)?.type === 'id') exports.push(at(j)?.value ?? '');
      } else if (is(j, 'id', 'class') && at(j + 1)?.type === 'id') {
        exports.push(at(j + 1)?.value ?? '');
      }
      continue;
    }

    // `export [type] * [as ns] from '...'`
    if (is(j, 'id', 'type') && (is(j + 1, 'punct', '*') || is(j + 1, 'punct', '{'))) {
      j += 1;
    }
    if (is(j, 'punct', '*')) {
      if (is(j + 1, 'id', 'as') && (at(j + 2)?.type === 'id' || at(j + 2)?.type === 'str')) {
        exports.push(at(j + 2)?.value ?? '');
      }
      continue;
    }

    // `export [type] { a, b as c, type d as e }`
    if (is(j, 'punct', '{')) {
      j += 1;
      while (j < tokens.length && !is(j, 'punct', '}')) {
        if (is(j, 'punct', ',')) {
          j += 1;
          continue;
        }
        if (
          is(j, 'id', 'type') &&
          !is(j + 1, 'punct', ',') &&
          !is(j + 1, 'punct', '}') &&
          !is(j + 1, 'id', 'as')
        ) {
          j += 1;
        }
        const first = tokens[j];
        if (first && (first.type === 'id' || first.type === 'str')) {
          if (is(j + 1, 'id', 'as') && (at(j + 2)?.type === 'id' || at(j + 2)?.type === 'str')) {
            exports.push(at(j + 2)?.value ?? '');
            j += 3;
          } else {
            exports.push(first.value);
            j += 1;
          }
        } else {
          j += 1;
        }
      }
      k = j;
      continue;
    }

    // `export [declare] [async] [abstract] ...`
    while (is(j, 'id', 'declare') || is(j, 'id', 'async') || is(j, 'id', 'abstract')) {
      j += 1;
    }
    if (is(j, 'id', 'const') && is(j + 1, 'id', 'enum')) {
      j += 1;
    }

    const kw = at(j);
    if (kw?.type !== 'id') continue;

    if (
      kw.value === 'function' ||
      kw.value === 'class' ||
      kw.value === 'interface' ||
      kw.value === 'type' ||
      kw.value === 'enum' ||
      kw.value === 'namespace' ||
      kw.value === 'module'
    ) {
      j += 1;
      if (kw.value === 'function' && is(j, 'punct', '*')) j += 1;
      if (at(j)?.type === 'id') exports.push(at(j)?.value ?? '');
      continue;
    }

    if (kw.value === 'const' || kw.value === 'let' || kw.value === 'var') {
      j += 1;
      while (j < tokens.length) {
        if (is(j, 'punct', '{')) {
          const parsedObj = extractDestructuredObject(j);
          exports.push(...parsedObj.names);
          j = parsedObj.endIdx;
        } else if (is(j, 'punct', '[')) {
          const parsedArr = extractDestructuredArray(j);
          exports.push(...parsedArr.names);
          j = parsedArr.endIdx;
        } else if (at(j)?.type === 'id') {
          exports.push(at(j)?.value ?? '');
          j += 1;
        } else {
          break;
        }

        // Advance past `: TypeAnnotation` and `= initExpr` to see if `,` introduces another declarator.
        let innerBraces = 0;
        let innerParens = 0;
        let innerBrackets = 0;
        let typeAngles = 0;
        let inTypeAnnotation = false;

        while (j < tokens.length) {
          const cur = tokens[j] as Token;
          const prev = tokens[j - 1];
          const atZero =
            innerBraces === 0 && innerParens === 0 && innerBrackets === 0 && typeAngles === 0;

          if (atZero) {
            if (cur.type === 'punct' && cur.value === ';') break;
            if (cur.type === 'punct' && cur.value === ',') break;
            if (
              prev &&
              cur.line > prev.line &&
              cur.type === 'id' &&
              JS_STATEMENT_STARTERS.has(cur.value) &&
              !(prev.type === 'punct' && JS_EXPR_CONTINUATION_PUNCT.has(prev.value))
            ) {
              break;
            }
            if (cur.type === 'punct' && cur.value === ':' && !inTypeAnnotation) {
              inTypeAnnotation = true;
              j += 1;
              continue;
            }
            if (cur.type === 'punct' && cur.value === '=') {
              inTypeAnnotation = false;
              typeAngles = 0;
              j += 1;
              continue;
            }
          }

          if (cur.type === 'punct') {
            if (cur.value === '{') innerBraces += 1;
            else if (cur.value === '}') innerBraces = Math.max(0, innerBraces - 1);
            else if (cur.value === '(') innerParens += 1;
            else if (cur.value === ')') innerParens = Math.max(0, innerParens - 1);
            else if (cur.value === '[') innerBrackets += 1;
            else if (cur.value === ']') innerBrackets = Math.max(0, innerBrackets - 1);
            else if (
              inTypeAnnotation &&
              innerBraces === 0 &&
              innerParens === 0 &&
              innerBrackets === 0
            ) {
              if (cur.value === '<') typeAngles += 1;
              else if (cur.value === '>') typeAngles = Math.max(0, typeAngles - 1);
            }
          }
          j += 1;
        }

        if (is(j, 'punct', ',')) {
          j += 1;
          continue;
        }
        break;
      }
      k = Math.max(k, j - 1);
    }
  }

  return normalizeSymbolList(exports, MAX_EXPORT_SYMBOLS);
}

const PY_RESERVED = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'match',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

/**
 * Lexical top-level Python export scanner (.py, .pyi).
 * Extracts module-level (indent 0) `def`, `async def`, `class`, `type`, public constants/variables,
 * and explicit string entries in `__all__`.
 */
export function scanPythonExports(source: string): string[] {
  const exports: string[] = [];
  const explicitAll: string[] = [];
  let i = 0;
  const n = source.length;
  let parenDepth = 0;
  let atLineStart = true;
  let lineIndent = 0;
  let readingAll = false;
  let allDepth = 0;

  while (i < n) {
    const c = source[i] as string;
    if (
      c === '\\' &&
      (source[i + 1] === '\n' || (source[i + 1] === '\r' && source[i + 2] === '\n'))
    ) {
      i += source[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (c === '\n') {
      if (parenDepth === 0) {
        atLineStart = true;
        lineIndent = 0;
        readingAll = false;
      }
      i += 1;
      continue;
    }
    if (atLineStart && (c === ' ' || c === '\t')) {
      lineIndent += 1;
      i += 1;
      continue;
    }
    if (c === '\r') {
      i += 1;
      continue;
    }
    if (c === '#') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      atLineStart = false;
      const triple = source[i + 1] === c && source[i + 2] === c;
      let val = '';
      if (triple) {
        i += 3;
        while (i < n && !(source[i] === c && source[i + 1] === c && source[i + 2] === c)) {
          if (source[i] === '\\') {
            i += 2;
            continue;
          }
          i += 1;
        }
        i += 3;
      } else {
        i += 1;
        while (i < n && source[i] !== c && source[i] !== '\n') {
          if (source[i] === '\\') {
            val += source.slice(i + 1, i + 2);
            i += 2;
            continue;
          }
          val += source[i];
          i += 1;
        }
        if (source[i] === c) i += 1;
        if (readingAll && val.length > 0) explicitAll.push(val);
      }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') {
      atLineStart = false;
      parenDepth += 1;
      if (readingAll) allDepth += 1;
      i += 1;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') {
      atLineStart = false;
      parenDepth = Math.max(0, parenDepth - 1);
      if (readingAll) {
        allDepth -= 1;
        if (allDepth <= 0) readingAll = false;
      }
      i += 1;
      continue;
    }

    if (atLineStart && parenDepth === 0 && lineIndent === 0 && /[A-Za-z_]/.test(c)) {
      atLineStart = false;
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(source[j] ?? '')) j += 1;
      const word = source.slice(i, j);
      i = j;

      const skipSpaces = () => {
        while (i < n && (source[i] === ' ' || source[i] === '\t')) i += 1;
      };
      const readIdent = (): string | undefined => {
        skipSpaces();
        if (i < n && /[A-Za-z_]/.test(source[i] ?? '')) {
          let end = i + 1;
          while (end < n && /[A-Za-z0-9_]/.test(source[end] ?? '')) end += 1;
          const id = source.slice(i, end);
          i = end;
          return id;
        }
        return undefined;
      };

      if (word === 'async') {
        const kw = readIdent();
        if (kw === 'def') {
          const fnName = readIdent();
          if (fnName && !fnName.startsWith('_')) exports.push(fnName);
        }
        continue;
      }
      if (word === 'def' || word === 'class' || word === 'type') {
        const name = readIdent();
        if (name && !name.startsWith('_')) exports.push(name);
        continue;
      }
      if (word === '__all__') {
        skipSpaces();
        if (source[i] === '=') {
          i += 1;
          skipSpaces();
          if (source[i] === '[' || source[i] === '(') {
            readingAll = true;
            allDepth = 0;
          }
        }
        continue;
      }
      if (!PY_RESERVED.has(word) && !word.startsWith('_')) {
        skipSpaces();
        if ((source[i] === '=' && source[i + 1] !== '=') || source[i] === ':') {
          exports.push(word);
        }
      }
      continue;
    }

    atLineStart = false;
    i += 1;
  }

  return normalizeSymbolList([...exports, ...explicitAll], MAX_EXPORT_SYMBOLS);
}

/**
 * Lexical top-level Go export scanner (.go).
 * Extracts capitalized top-level `func`, `type`, `var`, and `const` identifiers.
 */
export function scanGoExports(source: string): string[] {
  const tokens: PolyToken[] = [];
  let line = 1;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source[i] as string;
    if (c === '\n') {
      tokens.push({ type: 'newline', value: '\n', line });
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (c === "'") {
      i += 1;
      while (i < n && source[i] !== "'" && source[i] !== '\n') {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (source[i] === "'") i += 1;
      tokens.push({ type: 'other', value: 'rune', line });
      continue;
    }
    if (c === '"') {
      i += 1;
      while (i < n && source[i] !== '"' && source[i] !== '\n') {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (source[i] === '"') i += 1;
      tokens.push({ type: 'str', value: '', line });
      continue;
    }
    if (c === '`') {
      i += 1;
      while (i < n && source[i] !== '`') {
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      if (source[i] === '`') i += 1;
      tokens.push({ type: 'str', value: '', line });
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: c, line });
    i += 1;
  }

  const exports: string[] = [];
  const pushIfExported = (name: string) => {
    if (/^[A-Z]/.test(name)) exports.push(name);
  };

  let braceDepth = 0;
  let parenDepth = 0;

  const readVarConstSpec = (startIdx: number): number => {
    let j = startIdx;
    while (j < tokens.length) {
      const cur = tokens[j];
      if (!cur || cur.type === 'newline' || (cur.type === 'punct' && cur.value === ';')) break;
      if (cur.type === 'punct' && cur.value === ')') break;
      if (cur.type === 'id') {
        pushIfExported(cur.value);
        j += 1;
        if (tokens[j]?.type === 'punct' && tokens[j]?.value === ',') {
          j += 1;
          continue;
        }
      }
      break;
    }
    // Skip remainder of spec line
    let innerBrace = 0;
    let innerParen = 0;
    while (j < tokens.length) {
      const cur = tokens[j] as PolyToken;
      if (cur.type === 'punct' && cur.value === '{') innerBrace += 1;
      else if (cur.type === 'punct' && cur.value === '}') innerBrace = Math.max(0, innerBrace - 1);
      else if (cur.type === 'punct' && cur.value === '(') innerParen += 1;
      else if (cur.type === 'punct' && cur.value === ')') {
        if (innerParen === 0) break;
        innerParen -= 1;
      } else if (
        innerBrace === 0 &&
        innerParen === 0 &&
        (cur.type === 'newline' || (cur.type === 'punct' && cur.value === ';'))
      ) {
        break;
      }
      j += 1;
    }
    return j;
  };

  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k] as PolyToken;
    if (t.type === 'punct') {
      if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (t.value === '(') parenDepth += 1;
      else if (t.value === ')') parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (braceDepth !== 0 || parenDepth !== 0 || t.type !== 'id') continue;

    if (t.value === 'func') {
      // Top-level function `func Foo(...)` (skip receiver methods `func (r *Recv) Foo(...)`)
      const next = tokens[k + 1];
      if (next?.type === 'id') {
        pushIfExported(next.value);
      }
      continue;
    }

    if (t.value === 'type') {
      if (tokens[k + 1]?.type === 'punct' && tokens[k + 1]?.value === '(') {
        let j = k + 2;
        let innerBrace = 0;
        let innerParen = 0;
        let atSpecStart = true;
        while (j < tokens.length) {
          const cur = tokens[j] as PolyToken;
          if (cur.type === 'punct' && cur.value === '{') innerBrace += 1;
          else if (cur.type === 'punct' && cur.value === '}')
            innerBrace = Math.max(0, innerBrace - 1);
          else if (cur.type === 'punct' && cur.value === '(') innerParen += 1;
          else if (cur.type === 'punct' && cur.value === ')') {
            if (innerBrace === 0 && innerParen === 0) break;
            innerParen = Math.max(0, innerParen - 1);
          } else if (
            innerBrace === 0 &&
            innerParen === 0 &&
            (cur.type === 'newline' || (cur.type === 'punct' && cur.value === ';'))
          ) {
            atSpecStart = true;
            j += 1;
            continue;
          }
          if (atSpecStart && innerBrace === 0 && innerParen === 0 && cur.type === 'id') {
            pushIfExported(cur.value);
            atSpecStart = false;
          } else if (cur.type !== 'newline') {
            atSpecStart = false;
          }
          j += 1;
        }
        k = j;
      } else if (tokens[k + 1]?.type === 'id') {
        pushIfExported((tokens[k + 1] as PolyToken).value);
        k += 1;
      }
      continue;
    }

    if (t.value === 'var' || t.value === 'const') {
      if (tokens[k + 1]?.type === 'punct' && tokens[k + 1]?.value === '(') {
        let j = k + 2;
        while (j < tokens.length) {
          const cur = tokens[j];
          if (!cur) break;
          if (cur.type === 'punct' && cur.value === ')') break;
          if (cur.type === 'newline' || (cur.type === 'punct' && cur.value === ';')) {
            j += 1;
            continue;
          }
          j = readVarConstSpec(j);
        }
        k = j;
      } else {
        k = readVarConstSpec(k + 1);
      }
    }
  }

  return normalizeSymbolList(exports, MAX_EXPORT_SYMBOLS);
}

/**
 * Lexical top-level Rust export scanner (.rs).
 * Extracts `pub` declarations (`fn`, `struct`, `enum`, `trait`, `type`, `const`, `static`, `mod`, `union`, `macro`)
 * and `pub use` re-exports at brace depth 0.
 */
export function scanRustExports(source: string): string[] {
  const tokens: PolyToken[] = [];
  let line = 1;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source[i] as string;
    if (c === '\n') {
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    if (
      (c === 'r' || ((c === 'b' || c === 'c') && source[i + 1] === 'r')) &&
      (source[i + (c === 'r' ? 1 : 2)] === '#' || source[i + (c === 'r' ? 1 : 2)] === '"')
    ) {
      let j = i + (c === 'r' ? 1 : 2);
      let hashes = 0;
      while (j < n && source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        j += 1;
        const closing = `"${'#'.repeat(hashes)}`;
        while (j < n && !source.startsWith(closing, j)) {
          if (source[j] === '\n') line += 1;
          j += 1;
        }
        j += closing.length;
        tokens.push({ type: 'str', value: '', line });
        i = j;
        continue;
      }
    }
    if (c === '"') {
      i += 1;
      while (i < n && source[i] !== '"') {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line += 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      if (source[i] === '"') i += 1;
      tokens.push({ type: 'str', value: '', line });
      continue;
    }
    if (c === "'") {
      if (source[i + 1] === '\\' && source[i + 3] === "'") {
        i += 4;
        tokens.push({ type: 'other', value: 'char', line });
        continue;
      }
      if (source[i + 1] !== "'" && source[i + 1] !== '\n' && source[i + 2] === "'") {
        i += 3;
        tokens.push({ type: 'other', value: 'char', line });
        continue;
      }
      tokens.push({ type: 'punct', value: "'", line });
      i += 1;
      continue;
    }
    if (c === ':' && source[i + 1] === ':') {
      tokens.push({ type: 'punct', value: '::', line });
      i += 2;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: c, line });
    i += 1;
  }

  const exports: string[] = [];
  let braceDepth = 0;

  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k] as PolyToken;
    if (t.type === 'punct') {
      if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth !== 0 || t.type !== 'id' || t.value !== 'pub') continue;

    let j = k + 1;
    // Handle `pub(crate)`, `pub(super)`, `pub(in ...)`; skip `pub(self)`.
    if (tokens[j]?.type === 'punct' && tokens[j]?.value === '(') {
      if (
        tokens[j + 1]?.type === 'id' &&
        tokens[j + 1]?.value === 'self' &&
        tokens[j + 2]?.type === 'punct' &&
        tokens[j + 2]?.value === ')'
      ) {
        continue;
      }
      let pDepth = 1;
      j += 1;
      while (j < tokens.length && pDepth > 0) {
        if (tokens[j]?.type === 'punct' && tokens[j]?.value === '(') pDepth += 1;
        else if (tokens[j]?.type === 'punct' && tokens[j]?.value === ')') pDepth -= 1;
        j += 1;
      }
    }

    while (j < tokens.length && tokens[j]?.type === 'id') {
      const mod = (tokens[j] as PolyToken).value;
      if (mod === 'async' || mod === 'unsafe' || mod === 'default') {
        j += 1;
        continue;
      }
      if (mod === 'const' && tokens[j + 1]?.type === 'id' && tokens[j + 1]?.value === 'fn') {
        j += 1;
        continue;
      }
      if (mod === 'extern') {
        j += 1;
        if (tokens[j]?.type === 'str') j += 1;
        continue;
      }
      break;
    }

    const kw = tokens[j];
    if (kw?.type !== 'id') continue;
    if (
      kw.value === 'fn' ||
      kw.value === 'struct' ||
      kw.value === 'enum' ||
      kw.value === 'trait' ||
      kw.value === 'type' ||
      kw.value === 'const' ||
      kw.value === 'static' ||
      kw.value === 'mod' ||
      kw.value === 'union' ||
      kw.value === 'macro'
    ) {
      const nameTok = tokens[j + 1];
      if (nameTok?.type === 'id') exports.push(nameTok.value);
      continue;
    }

    if (kw.value === 'use') {
      // `pub use path::Item [as Alias];` or `pub use path::{A, B as C};`
      let u = j + 1;
      let innerBrace = 0;
      let lastIdent: string | undefined;
      while (u < tokens.length) {
        const cur = tokens[u] as PolyToken;
        if (cur.type === 'punct' && cur.value === '{') {
          innerBrace += 1;
          lastIdent = undefined;
        } else if (cur.type === 'punct' && cur.value === '}') {
          if (lastIdent && lastIdent !== 'self') exports.push(lastIdent);
          lastIdent = undefined;
          innerBrace = Math.max(0, innerBrace - 1);
        } else if (cur.type === 'punct' && cur.value === ',') {
          if (lastIdent && lastIdent !== 'self') exports.push(lastIdent);
          lastIdent = undefined;
        } else if (innerBrace === 0 && cur.type === 'punct' && cur.value === ';') {
          if (lastIdent && lastIdent !== 'self') exports.push(lastIdent);
          break;
        } else if (cur.type === 'id') {
          if (cur.value === 'as' && tokens[u + 1]?.type === 'id') {
            lastIdent = (tokens[u + 1] as PolyToken).value;
            u += 1;
          } else {
            lastIdent = cur.value;
          }
        } else if (cur.type === 'punct' && cur.value === '*') {
          lastIdent = undefined;
        }
        u += 1;
      }
    }
  }

  return normalizeSymbolList(exports, MAX_EXPORT_SYMBOLS);
}

const SWIFT_DECL_KEYWORDS = new Set([
  'func',
  'struct',
  'class',
  'enum',
  'protocol',
  'actor',
  'typealias',
  'let',
  'var',
]);

/**
 * Lexical top-level Swift export scanner (.swift).
 * Extracts `public`, `open`, and default `internal` top-level declarations while excluding `private` and `fileprivate`.
 */
export function scanSwiftExports(source: string): string[] {
  const tokens: PolyToken[] = [];
  let line = 1;
  let i = 0;
  const n = source.length;

  while (i < n) {
    const c = source[i] as string;
    if (c === '\n') {
      tokens.push({ type: 'newline', value: '\n', line });
      line += 1;
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line += 1;
        i += 1;
      }
      continue;
    }
    if (c === '#' && (source[i + 1] === '#' || source[i + 1] === '"')) {
      let j = i;
      let hashes = 0;
      while (j < n && source[j] === '#') {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const triple = source[j + 1] === '"' && source[j + 2] === '"';
        const closing = `${triple ? '"""' : '"'}${'#'.repeat(hashes)}`;
        j += triple ? 3 : 1;
        while (j < n && !source.startsWith(closing, j)) {
          if (source[j] === '\n') line += 1;
          j += 1;
        }
        j += closing.length;
        tokens.push({ type: 'str', value: '', line });
        i = j;
        continue;
      }
      // No string opens here. Skip the whole run, or a long one is counted again from each #.
      tokens.push({ type: 'punct', value: '#', line });
      i = j;
      continue;
    }
    if (c === '"') {
      const triple = source[i + 1] === '"' && source[i + 2] === '"';
      if (triple) {
        i += 3;
        while (i < n && !(source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"')) {
          if (source[i] === '\\') {
            if (source[i + 1] === '\n') line += 1;
            i += 2;
            continue;
          }
          if (source[i] === '\n') line += 1;
          i += 1;
        }
        i += 3;
      } else {
        i += 1;
        while (i < n && source[i] !== '"' && source[i] !== '\n') {
          if (source[i] === '\\') i += 2;
          else i += 1;
        }
        if (source[i] === '"') i += 1;
      }
      tokens.push({ type: 'str', value: '', line });
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_\u0080-\uffff]/.test(source[j] ?? '')) j += 1;
      tokens.push({ type: 'id', value: source.slice(i, j), line });
      i = j;
      continue;
    }
    tokens.push({ type: 'punct', value: c, line });
    i += 1;
  }

  const exports: string[] = [];
  let braceDepth = 0;
  let parenDepth = 0;
  let isPrivate = false;

  for (let k = 0; k < tokens.length; k += 1) {
    const t = tokens[k] as PolyToken;
    if (t.type === 'punct') {
      if (t.value === '{') {
        braceDepth += 1;
        isPrivate = false;
      } else if (t.value === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        isPrivate = false;
      } else if (t.value === '(') {
        parenDepth += 1;
      } else if (t.value === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (t.value === ';') {
        isPrivate = false;
      }
      continue;
    }
    if (braceDepth !== 0 || parenDepth !== 0 || t.type !== 'id') continue;

    if (t.value === 'private' || t.value === 'fileprivate') {
      // `private(set)` restricts setter only; getter remains visible!
      const isSetterOnly =
        tokens[k + 1]?.type === 'punct' &&
        tokens[k + 1]?.value === '(' &&
        tokens[k + 2]?.type === 'id' &&
        tokens[k + 2]?.value === 'set' &&
        tokens[k + 3]?.type === 'punct' &&
        tokens[k + 3]?.value === ')';
      if (!isSetterOnly) isPrivate = true;
      continue;
    }

    if (
      t.value === 'public' ||
      t.value === 'open' ||
      t.value === 'internal' ||
      t.value === 'package'
    ) {
      isPrivate = false;
      continue;
    }

    if (t.value === 'extension') {
      isPrivate = false;
      continue;
    }

    if (SWIFT_DECL_KEYWORDS.has(t.value)) {
      // `class var` / `class func` inside types wouldn't appear at braceDepth === 0, but check just in case.
      if (
        t.value === 'class' &&
        tokens[k + 1]?.type === 'id' &&
        (tokens[k + 1]?.value === 'func' || tokens[k + 1]?.value === 'var')
      ) {
        continue;
      }
      const nameTok = tokens[k + 1];
      if (!isPrivate && nameTok?.type === 'id') {
        exports.push(nameTok.value);
      }
      isPrivate = false;
    }
  }

  return normalizeSymbolList(exports, MAX_EXPORT_SYMBOLS);
}

/**
 * Polyglot lexical top-level export scanner.
 * Defaults to JS/TS when `filePath` is omitted or has a JS/TS extension.
 * Dispatches to Python (`.py`, `.pyi`), Go (`.go`), Rust (`.rs`), or Swift (`.swift`) based on extension.
 */
export function scanExports(source: string, filePath?: string): string[] {
  const lower = filePath?.toLowerCase() ?? '';
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) return scanPythonExports(source);
  if (lower.endsWith('.go')) return scanGoExports(source);
  if (lower.endsWith('.rs')) return scanRustExports(source);
  if (lower.endsWith('.swift')) return scanSwiftExports(source);
  return scanJsTsExports(source);
}
