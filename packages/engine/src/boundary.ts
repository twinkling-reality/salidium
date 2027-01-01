/** What a file imports, for the test that holds each package to what it may depend on. */
import { lex, T, tok } from '@salidium/views';

export interface ModuleSpecifierRef {
  specifier: string;
  kind: 'import' | 'export' | 'dynamic-import' | 'url' | 'require';
  line: number;
}

function readStringSpecifier(tokens: ReturnType<typeof lex>, idx: number): string | null {
  const k = tokens.kind[idx];
  if (k === T.Str) return tok(tokens, idx);
  if (k === T.Tpl) {
    const val = tok(tokens, idx);
    return val.includes('${') ? null : val;
  }
  return null;
}

/**
 * Extracts all static import/export, dynamic `import(...)`, `new URL(..., import.meta.url)`,
 * and `require(...)` specifiers from a TypeScript file using the comment-aware lexer.
 */
export function extractModuleSpecifiers(sourceText: string): ModuleSpecifierRef[] {
  const tokens = lex(sourceText, 'js');
  const out: ModuleSpecifierRef[] = [];

  for (let i = 0; i < tokens.n; i++) {
    const kind = tokens.kind[i];
    if (kind !== T.Ident) continue;
    const word = tok(tokens, i);
    const line = tokens.line[i] as number;

    // 1. Dynamic `import('...')`
    if (
      word === 'import' &&
      i + 2 < tokens.n &&
      tokens.kind[i + 1] === T.Punct &&
      tok(tokens, i + 1) === '('
    ) {
      const spec = readStringSpecifier(tokens, i + 2);
      if (spec !== null) out.push({ specifier: spec, kind: 'dynamic-import', line });
      continue;
    }

    // 2. Side-effect `import '...'`
    if (word === 'import' && i + 1 < tokens.n) {
      const spec = readStringSpecifier(tokens, i + 1);
      if (spec !== null) {
        out.push({ specifier: spec, kind: 'import', line });
        continue;
      }
    }

    // 3. Static `import ... from '...'` or `export ... from '...'`
    if (word === 'import' || word === 'export') {
      // Avoid matching `import.meta`
      if (i + 1 < tokens.n && tokens.kind[i + 1] === T.Punct && tok(tokens, i + 1) === '.')
        continue;
      let depth = 0;
      for (let j = i + 1; j < tokens.n && j <= i + 200; j++) {
        const tk = tokens.kind[j];
        const w = tok(tokens, j);
        if (tk === T.Punct) {
          if (w === '{' || w === '(' || w === '[') depth++;
          else if (w === '}' || w === ')' || w === ']') {
            depth = Math.max(0, depth - 1);
          } else if (w === ';' && depth === 0) {
            break;
          }
        } else if (tk === T.Ident && depth === 0) {
          if (w === 'from' && j + 1 < tokens.n) {
            const spec = readStringSpecifier(tokens, j + 1);
            if (spec !== null)
              out.push({ specifier: spec, kind: word === 'import' ? 'import' : 'export', line });
            i = j + 1;
            break;
          }
          // Stop if this is an `export function/const/class/interface/type` declaration rather than a re-export.
          if (
            word === 'export' &&
            (w === 'function' ||
              w === 'const' ||
              w === 'let' ||
              w === 'var' ||
              w === 'class' ||
              w === 'interface' ||
              w === 'async' ||
              w === 'default')
          ) {
            break;
          }
        }
      }
      continue;
    }

    // 4. `require('...')`
    if (
      word === 'require' &&
      i + 2 < tokens.n &&
      tokens.kind[i + 1] === T.Punct &&
      tok(tokens, i + 1) === '('
    ) {
      const prevPunct = i > 0 && tokens.kind[i - 1] === T.Punct ? tok(tokens, i - 1) : '';
      if (prevPunct !== '.') {
        const spec = readStringSpecifier(tokens, i + 2);
        if (spec !== null) out.push({ specifier: spec, kind: 'require', line });
      }
      continue;
    }

    // 5. `new URL('./...', import.meta.url)`
    if (
      word === 'URL' &&
      i > 0 &&
      tokens.kind[i - 1] === T.Ident &&
      tok(tokens, i - 1) === 'new' &&
      i + 3 < tokens.n &&
      tokens.kind[i + 1] === T.Punct &&
      tok(tokens, i + 1) === '(' &&
      tokens.kind[i + 3] === T.Punct &&
      tok(tokens, i + 3) === ','
    ) {
      const spec = readStringSpecifier(tokens, i + 2);
      if (spec !== null && (spec.startsWith('./') || spec.startsWith('../'))) {
        out.push({ specifier: spec, kind: 'url', line });
      }
    }
  }

  return out;
}
