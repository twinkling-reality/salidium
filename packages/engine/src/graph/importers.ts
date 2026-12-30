/**
 * Which file loads which, for the tests that a change affects and for what still uses a file or a
 * name that is gone. What could not be followed is kept, so nobody says "no test" when one may be
 * hidden behind it.
 */
import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  followsImports,
  type ImportSpec,
  importResolver,
  scanImports,
  type Target,
} from '../links/import-map.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { rustPathsIn } from './rust-paths.ts';

export interface ImportUse {
  path: string;
  line: number;
}

export interface NotFollowed extends ImportUse {
  /** As it is written; null when the name is made at run time. */
  spec: string | null;
}

export interface Importers {
  /** The files that load a file, by its path. A file in `gone` has the ones that still name it. */
  into: ReadonlyMap<string, readonly ImportUse[]>;
  out: ReadonlyMap<string, readonly string[]>;
  notFollowed: ReadonlyMap<string, readonly NotFollowed[]>;
  /** Files whose imports were not read, because the time was used up. */
  notRead: number;
  /** The file an import leads to, also one in `gone`. */
  resolve(from: string, spec: ImportSpec): Target;
}

const TIME_LIMIT_MS = 10_000;
const MAX_KEPT = 20_000;
const JS_RE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/i;
const RUNTIME_JS =
  /(?<![\w$.])(?:import|require)\s*\(\s*(?:\/\*[^*]{0,200}\*\/\s*)?(?:(?!['"`)/])|`[^`]{0,400}\$\{)|\bimport\.meta\.glob/g;
const RUNTIME_PY = /(?<![\w$])(?:import_module|__import__)\s*\(/g;

interface FileImports {
  specs: readonly ImportSpec[];
  /** Paths of Rust in the middle of the code. One that starts with a name can be that of a library or of a type. */
  inline: readonly ImportSpec[];
  runtime: readonly number[];
}
/** By the hash of the text, because most files are the same from one change to the next. */
const kept = new Map<string, FileImports>();

function importsOf(path: string, text: string): FileImports {
  const runtime: number[] = [];
  const pattern = JS_RE.test(path) ? RUNTIME_JS : path.endsWith('.py') ? RUNTIME_PY : null;
  for (const m of pattern ? text.matchAll(pattern) : []) {
    if (runtime.length >= 20) break;
    runtime.push(text.slice(0, m.index).split('\n').length);
  }
  const inline = new Map<string, ImportSpec>();
  for (const { line, segs } of path.endsWith('.rs') ? rustPathsIn(text) : []) {
    const spec = segs.join('::');
    if (!inline.has(spec)) inline.set(spec, { line, kind: 'rs-use', spec });
  }
  return { specs: scanImports(path, text), inline: [...inline.values()], runtime };
}

const memo = new WeakMap<OpenSnapshot, { gone: string; made: Importers }>();

/** `gone`: paths that are not in `snapshot` any more. */
export function importersIn(snapshot: OpenSnapshot, gone: readonly string[] = []): Importers {
  const key = gone.join('\0');
  const known = memo.get(snapshot);
  if (known?.gone === key) return known.made;

  const until = performance.now() + TIME_LIMIT_MS;
  const paths = new Set(snapshot.manifest.files.map((f) => f.path));
  const missing = new Set(gone.filter((p) => !paths.has(p)));
  const read = (p: string): string | null => snapshot.read(p)?.text ?? null;
  const now = importResolver(paths, read);
  const before = missing.size > 0 ? importResolver(new Set([...paths, ...missing]), read) : null;

  // A Go import names a folder, and so does the test beside the code.
  const goFolders = new Map<string, string[]>();
  for (const p of [...paths, ...missing]) {
    if (!p.endsWith('.go') || p.endsWith('_test.go')) continue;
    const dir = posix.dirname(p);
    const list = goFolders.get(dir);
    if (list) list.push(p);
    else goFolders.set(dir, [p]);
  }

  const resolve = (from: string, spec: ImportSpec): Target => {
    const target = now.resolve(from, spec);
    const old = before?.resolve(from, spec);
    // `from shop import pay` still leads to the package when the module `pay` is gone.
    return typeof old === 'object' &&
      missing.has(old.to) &&
      (typeof target !== 'object' || spec.kind === 'py')
      ? old
      : target;
  };

  const into = new Map<string, ImportUse[]>();
  const out = new Map<string, string[]>();
  const notFollowed = new Map<string, NotFollowed[]>();
  const note = (path: string, line: number, spec: string | null): void => {
    const list = notFollowed.get(path);
    if (!list) notFollowed.set(path, [{ path, line, spec }]);
    else if (list.length < 20) list.push({ path, line, spec });
  };
  let notRead = 0;
  for (const f of snapshot.manifest.files) {
    if (!followsImports(f.path)) continue;
    if (performance.now() > until) {
      notRead++;
      continue;
    }
    const known = `${f.sha256}\0${posix.extname(f.path)}`;
    let imports = kept.get(known);
    if (!imports) {
      imports = importsOf(f.path, read(f.path) ?? '');
      if (kept.size >= MAX_KEPT) kept.clear();
      kept.set(known, imports);
    }
    const seen = new Set<string>([f.path]);
    const add = (to: string, line: number): void => {
      if (seen.has(to)) return;
      seen.add(to);
      const list = into.get(to);
      if (list) list.push({ path: f.path, line });
      else into.set(to, [{ path: f.path, line }]);
    };
    for (const spec of imports.specs) {
      const target = resolve(f.path, spec);
      // Python: `import shop.pay` loads `shop` as well, and `shop.LIMIT` can be used after it.
      if (spec.kind === 'py' && spec.name === undefined && typeof target === 'object')
        for (let at = spec.spec.lastIndexOf('.'); at > 0; at = spec.spec.lastIndexOf('.', at - 1)) {
          const whole = resolve(f.path, { ...spec, spec: spec.spec.slice(0, at) });
          if (typeof whole === 'object') add(whole.to, spec.line);
        }
      if (target === 'unknown') note(f.path, spec.line, spec.spec);
      else if (target !== 'outside') {
        const all = spec.kind === 'go' ? goFolders.get(posix.dirname(target.to)) : undefined;
        for (const to of all ?? [target.to]) add(to, spec.line);
      }
    }
    for (const spec of imports.inline) {
      const target = resolve(f.path, spec);
      if (typeof target === 'object') add(target.to, spec.line);
      else if (target === 'unknown' && /^(?:crate|super|self)::/.test(spec.spec))
        note(f.path, spec.line, spec.spec);
    }
    for (const line of imports.runtime) note(f.path, line, null);
    if (f.path.endsWith('_test.go'))
      for (const to of goFolders.get(posix.dirname(f.path)) ?? []) add(to, 1);
    seen.delete(f.path);
    if (seen.size > 0) out.set(f.path, [...seen]);
  }
  const made: Importers = { into, out, notFollowed, notRead, resolve };
  memo.set(snapshot, { gone: key, made });
  return made;
}
