/**
 * Enforced Core vs Live module dependency boundary inside `service/src/`.
 *
 * Core engine modules (headless snapshot, indexing, retrieval, catalog, TrustZones,
 * UnderstandingGraph, ChangeReview, RepoDiagnostics, remote OSS snapshots, and canonical
 * view validation) must never depend on live-call server/room/overlay/LLM-driver surfaces.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { posix, relative, resolve } from 'node:path';
import { lex, T, tok } from '@salidium/views';

/** Directory prefixes under `service/src/` that belong to the headless Core boundary. */
export const CORE_DIR_PREFIXES: readonly string[] = [
  'core/',
  'engine/',
  'engine-host/',
  'repo/',
  'look/',
  'sessions/',
  'facts/',
  'phase1/',
];

/** Individual files under `service/src/` that belong to the headless Core boundary. */
export const CORE_EXACT_FILES: readonly string[] = [
  'auth.ts',
  'model/analytics.ts',
  'answer/view.ts',
  'answer/validate.ts',
  'answer/check.ts',
  'answer/scope.ts',
  'answer/evidence.ts',
  'answer/history.ts',
  'answer/links.ts',
  'answer/reconcile-wt.ts',
];

/** Live/surface prefixes under `service/src/` that Core modules must NEVER import. */
export const LIVE_FORBIDDEN_PREFIXES: readonly string[] = ['live/', 'rooms/'];

/** Live/surface files under `service/src/` that Core modules must NEVER import. */
export const LIVE_FORBIDDEN_EXACT: readonly string[] = [
  'server.ts',
  'main.ts',
  'sse.ts',
  'answer/api-driver.ts',
  'answer/api-driver-across.ts',
  'answer/api-driver-helpers.ts',
  'answer/api-driver-preview.ts',
  'answer/api-driver-rephrase.ts',
  'answer/api-driver-turn1.ts',
  'answer/api-driver-views.ts',
  'answer/cli-driver.ts',
  'answer/look-driver.ts',
  'answer/fake.ts',
  'answer/local-fast-path.ts',
  'answer/turn0.ts',
];

/** Non-core package/surface prefixes (Tauri, React, overlay app code) forbidden in Core. */
export const FORBIDDEN_EXTERNAL_PREFIXES: readonly string[] = [
  '@tauri-apps/',
  'react',
  'react-dom',
  'vite',
];

export interface ModuleSpecifierRef {
  specifier: string;
  kind: 'import' | 'export' | 'dynamic-import' | 'url' | 'require';
  line: number;
}

export interface BoundaryViolation {
  file: string;
  line: number;
  specifier: string;
  resolved: string | null;
  kind: ModuleSpecifierRef['kind'];
  reason: string;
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

export function isCoreRelPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  if (CORE_EXACT_FILES.includes(norm)) return true;
  return CORE_DIR_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

export function isForbiddenLiveTarget(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/');
  if (LIVE_FORBIDDEN_EXACT.includes(norm)) return true;
  if (LIVE_FORBIDDEN_PREFIXES.some((prefix) => norm.startsWith(prefix))) return true;
  if (norm.startsWith('answer/api-driver')) return true;
  return false;
}

/**
 * Checks a single Core source file (given by its path relative to `service/src/`) against
 * all Core-vs-Live dependency rules.
 */
export function checkCoreFileImports(relPath: string, sourceText: string): BoundaryViolation[] {
  const normFile = relPath.replace(/\\/g, '/');
  const refs = extractModuleSpecifiers(sourceText);
  const violations: BoundaryViolation[] = [];

  for (const ref of refs) {
    const spec = ref.specifier;
    // External package check
    if (!spec.startsWith('./') && !spec.startsWith('../') && !spec.startsWith('/')) {
      for (const bad of FORBIDDEN_EXTERNAL_PREFIXES) {
        if (spec === bad || spec.startsWith(bad) || spec.startsWith(`${bad}/`)) {
          violations.push({
            file: normFile,
            line: ref.line,
            specifier: spec,
            resolved: null,
            kind: ref.kind,
            reason: `Core module must not import overlay/UI package "${spec}"`,
          });
        }
      }
      continue;
    }

    if (spec.startsWith('/')) {
      violations.push({
        file: normFile,
        line: ref.line,
        specifier: spec,
        resolved: spec,
        kind: ref.kind,
        reason: 'Core module must not use absolute filesystem import paths',
      });
      continue;
    }

    const dir = posix.dirname(normFile);
    const resolved = posix.normalize(dir === '.' ? spec : `${dir}/${spec}`);

    if (resolved.startsWith('../') || resolved === '..') {
      violations.push({
        file: normFile,
        line: ref.line,
        specifier: spec,
        resolved,
        kind: ref.kind,
        reason: `Core module escapes service/src/ boundary to "${resolved}"`,
      });
      continue;
    }

    if (isForbiddenLiveTarget(resolved)) {
      violations.push({
        file: normFile,
        line: ref.line,
        specifier: spec,
        resolved,
        kind: ref.kind,
        reason: `Core module must not import live-surface target "${resolved}"`,
      });
    }
  }

  return violations;
}

/** Walks `serviceSrcDir` and checks every Core TypeScript module for boundary violations. */
export function auditCoreBoundary(serviceSrcDir: string): {
  checkedFiles: string[];
  violations: BoundaryViolation[];
} {
  const root = resolve(serviceSrcDir);
  const checkedFiles: string[] = [];
  const violations: BoundaryViolation[] = [];

  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      if (entry.isSymbolicLink()) continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        const rel = relative(root, full).replace(/\\/g, '/');
        if (!isCoreRelPath(rel)) continue;
        checkedFiles.push(rel);
        const text = readFileSync(full, 'utf8');
        violations.push(...checkCoreFileImports(rel, text));
      }
    }
  };

  walk(root);
  return { checkedFiles, violations };
}
