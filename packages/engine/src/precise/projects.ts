/**
 * Plans the analysis projects for one snapshot: which source files go to the compiler together,
 * and with which options. The repository's own `tsconfig.json` or `jsconfig.json` is read as data
 * through the snapshot and only a fixed list of options that change how names resolve is copied
 * (never `plugins`, `typeRoots`, `types`, output paths or anything that loads code). `extends` is
 * followed only to a relative file inside the snapshot, at most five levels; anything else is
 * ignored and recorded. The written config lists its files one by one, so `include`, `files` and
 * `references` of the repository are never interpreted by the compiler.
 */
import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import type { SnapshotReader } from './vfs.ts';
import { VROOT } from './vfs.ts';

export interface PlannedProject {
  /** Folder the project belongs to ('' for the root). */
  dir: string;
  /** Virtual path of the written config. */
  config: string;
  /** Its JSON text. */
  text: string;
  /** Manifest paths of its source files. */
  files: string[];
  /** The repository config it took options from, or null. */
  from: string | null;
  /** What was ignored in the repository config, for the log. */
  ignored: string[];
}

export interface PlanOptions {
  maxFiles?: number;
  /** Map workspace package names to their sources (default true). */
  workspacePackages?: boolean;
}

export interface Plan {
  projects: PlannedProject[];
  /** Source files left out over the file cap. */
  leftOut: number;
}

export const SOURCE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DECLARATION = /\.d\.(ts|mts|cts)$/;
const CONFIG = /(^|\/)(tsconfig|jsconfig)\.json$/;

/** Options copied from a repository config, with how each is checked. */
const COPIED = new Set([
  'target',
  'module',
  'moduleResolution',
  'jsx',
  'jsxImportSource',
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'noImplicitThis',
  'useDefineForClassFields',
  'experimentalDecorators',
  'esModuleInterop',
  'allowSyntheticDefaultImports',
  'resolveJsonModule',
  'allowArbitraryExtensions',
  'rewriteRelativeImportExtensions',
  'verbatimModuleSyntax',
  'customConditions',
  'resolvePackageJsonExports',
  'resolvePackageJsonImports',
  'moduleSuffixes',
]);
const SCALAR = /^[A-Za-z0-9._+-]{0,64}$/;

/** Strips comments and trailing commas (tsconfig allows both); strings are left intact. */
export function parseJsonc(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** A path written in `fromFile`, resolved inside the snapshot, or null when it leaves it. */
function inside(fromFile: string, value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 512) return null;
  if (
    value.startsWith('/') ||
    value.startsWith('~') ||
    /^[A-Za-z]:/.test(value) ||
    value.includes('\\')
  )
    return null;
  const resolved = posix.normalize(posix.join(posix.dirname(fromFile), value));
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) return null;
  return resolved === '.' ? '' : resolved;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The options a repository config contributes, after following `extends` inside the snapshot. */
export function readOptions(
  snapshot: SnapshotReader,
  configPath: string,
  ignored: string[],
  depth = 0,
): Record<string, unknown> {
  const file = snapshot.read(configPath);
  if (!file || file.text.length > 200_000) {
    ignored.push(`unreadable ${configPath}`);
    return {};
  }
  let parsed: Record<string, unknown> | null;
  try {
    parsed = asObject(parseJsonc(file.text));
  } catch {
    parsed = null;
  }
  if (!parsed) {
    ignored.push(`unparseable ${configPath}`);
    return {};
  }
  let base: Record<string, unknown> = {};
  const exts =
    parsed.extends === undefined
      ? []
      : Array.isArray(parsed.extends)
        ? parsed.extends
        : [parsed.extends];
  for (const ext of exts) {
    const target =
      typeof ext === 'string' && (ext.startsWith('./') || ext.startsWith('../'))
        ? inside(configPath, ext)
        : null;
    if (target === null || depth >= 5) {
      ignored.push(`extends ${String(ext).slice(0, 100)}`);
      continue;
    }
    const withJson = snapshot.read(target)
      ? target
      : snapshot.read(`${target}.json`)
        ? `${target}.json`
        : null;
    if (!withJson) {
      ignored.push(`extends ${target} (not in the snapshot)`);
      continue;
    }
    base = { ...base, ...readOptions(snapshot, withJson, ignored, depth + 1) };
  }
  const options = asObject(parsed.compilerOptions) ?? {};
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(options)) {
    if (COPIED.has(key)) {
      if (typeof value === 'boolean' || (typeof value === 'string' && SCALAR.test(value)))
        out[key] = value;
      else if (
        Array.isArray(value) &&
        value.length <= 16 &&
        value.every((v) => typeof v === 'string' && SCALAR.test(v))
      )
        out[key] = value;
      else ignored.push(`option ${key}`);
    } else if (key === 'baseUrl') {
      const p = inside(configPath, value);
      if (p === null) ignored.push('baseUrl outside');
      else out.baseUrl = p === '' ? VROOT : `${VROOT}/${p}`;
    } else if (key === 'paths') {
      const paths = asObject(value);
      if (!paths) continue;
      // Paths resolve against baseUrl when set, else against the config's folder.
      const anchor =
        typeof options.baseUrl === 'string'
          ? inside(configPath, options.baseUrl)
          : posix.dirname(configPath) === '.'
            ? ''
            : posix.dirname(configPath);
      const kept: Record<string, string[]> = {};
      for (const [pattern, targets] of Object.entries(paths).slice(0, 200)) {
        const list = (Array.isArray(targets) ? targets : [targets]).flatMap((t) => {
          if (anchor === null || typeof t !== 'string') return [];
          const p = inside(anchor === '' ? 'x' : `${anchor}/x`, t);
          return p === null ? [] : [p === '' ? VROOT : `${VROOT}/${p}`];
        });
        if (list.length > 0 && pattern.length <= 200) kept[pattern] = list;
        else ignored.push(`paths ${pattern.slice(0, 60)}`);
      }
      out.paths = kept;
    } else if (key === 'plugins' || key === 'typeRoots' || key === 'types') {
      ignored.push(`option ${key}`);
    }
  }
  return out;
}

const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

const EXPORT_PRIORITY = [
  'source',
  'types',
  'import',
  'default',
  'require',
  'browser',
  'node',
  'module',
];

/** Every string target in a `package.json` `exports` value, preserving priority order, up to depth 6. */
function collectExportLeaves(value: unknown, depth = 0, out: string[] = []): string[] {
  if (out.length >= 64 || depth > 6 || value === null || value === undefined) return out;
  if (typeof value === 'string') {
    if (value.length > 0 && value.length < 300 && !out.includes(value)) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 32)) collectExportLeaves(item, depth + 1, out);
    return out;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const seen = new Set<string>();
    for (const k of EXPORT_PRIORITY) {
      if (k in obj) {
        seen.add(k);
        collectExportLeaves(obj[k], depth + 1, out);
      }
    }
    for (const k of Object.keys(obj).slice(0, 32)) {
      if (seen.has(k) || k.startsWith('.')) continue;
      collectExportLeaves(obj[k], depth + 1, out);
    }
  }
  return out;
}

/**
 * Maps each workspace package of the snapshot (a `package.json` with a name, outside
 * `node_modules`) to its source, so an import of `@scope/pkg` or `@scope/pkg/sub` resolves inside
 * the snapshot instead of to a built copy in `node_modules` that is not there. All conditional
 * `exports` targets (`import`, `require`, `default`, etc.) and `module` / `main` / `types` entries
 * are collected so dual ESM/CJS packages open every entry. Read as data; at most 2,000 packages, 200 KB each.
 */
export function workspacePaths(snapshot: SnapshotReader): Record<string, string[]> {
  const files = new Set(snapshot.manifest.files.map((f) => f.path));
  const source = (path: string): string | null => {
    const clean = posix.normalize(path).replace(/^\.\//, '');
    if (clean.startsWith('../') || clean.startsWith('/')) return null;
    if (SOURCE.test(clean) && !DECLARATION.test(clean) && files.has(clean)) return clean;
    const stem = clean.replace(/\.(m|c)?jsx?$|\.d\.(m|c)?ts$/, '');
    for (const ext of SOURCE_EXTS) if (files.has(stem + ext)) return stem + ext;
    for (const ext of SOURCE_EXTS)
      if (files.has(`${clean}/index${ext}`)) return `${clean}/index${ext}`;
    return null;
  };
  const out: Record<string, string[]> = {};
  let n = 0;
  for (const f of snapshot.manifest.files) {
    if (
      !f.path.endsWith('package.json') ||
      posix.basename(f.path) !== 'package.json' ||
      f.path.split('/').includes('node_modules')
    )
      continue;
    if (n++ >= 2_000) break;
    const file = snapshot.read(f.path);
    if (!file || file.text.length > 200_000) continue;
    let pkg: Record<string, unknown> | null;
    try {
      pkg = asObject(JSON.parse(file.text));
    } catch {
      pkg = null;
    }
    if (
      !pkg ||
      typeof pkg.name !== 'string' ||
      !PACKAGE_NAME.test(pkg.name) ||
      pkg.name.length > 214
    )
      continue;
    const dir = posix.dirname(f.path) === '.' ? '' : posix.dirname(f.path);
    const at = (p: string) => (dir === '' ? p : `${dir}/${p}`);
    const exp = pkg.exports;
    const expObj = asObject(exp);
    const hasSubpaths = expObj !== null && Object.keys(expObj).some((k) => k.startsWith('.'));
    const dot =
      typeof exp === 'string' || Array.isArray(exp) ? exp : hasSubpaths ? expObj['.'] : expObj;
    const candidates = [
      ...collectExportLeaves(dot),
      typeof pkg.module === 'string' ? pkg.module : null,
      typeof pkg.main === 'string' ? pkg.main : null,
      typeof pkg.types === 'string' ? pkg.types : null,
    ].filter((x): x is string => typeof x === 'string' && x.length < 300);
    const entries: string[] = [];
    const pushEntry = (target: string | null) => {
      if (target && !entries.includes(target)) entries.push(target);
    };
    for (const c of candidates) {
      pushEntry(source(at(c)) ?? source(at(c.replace(/^\.?\/?(dist|build|lib|out)\//, 'src/'))));
    }
    if (entries.length === 0) {
      pushEntry(source(at('src/index')) ?? source(at('index')));
    }
    if (entries.length > 0) out[pkg.name] = entries.map((e) => `${VROOT}/${e}`);

    const wildcardTargets = [`${VROOT}/${at('src/*')}`, `${VROOT}/${at('*')}`];
    if (hasSubpaths && expObj) {
      for (const [subKey, subVal] of Object.entries(expObj).slice(0, 200)) {
        if (subKey === '.' || !subKey.startsWith('./') || subKey.length > 200) continue;
        const subSuffix = subKey.slice(2);
        if (!subSuffix) continue;
        const fullKey = `${pkg.name}/${subSuffix}`;
        const leaves = collectExportLeaves(subVal);
        if (subSuffix.includes('*')) {
          const mapped: string[] = fullKey === `${pkg.name}/*` ? [...wildcardTargets] : [];
          for (const c of leaves) {
            const norm = posix.normalize(c).replace(/^\.\//, '');
            if (!norm.includes('*') || norm.startsWith('../') || norm.startsWith('/')) continue;
            const stem = norm.replace(/\.(?:d\.(?:m|c)?ts|(?:m|c)?[jt]sx?)$/, '');
            for (const cand of [stem, stem.replace(/^(dist|build|lib|out)\//, 'src/')]) {
              const v = `${VROOT}/${at(cand)}`;
              if (!mapped.includes(v)) mapped.push(v);
            }
          }
          if (mapped.length > 0) out[fullKey] = mapped;
        } else {
          const subEntries: string[] = [];
          for (const c of leaves) {
            const r =
              source(at(c)) ?? source(at(c.replace(/^\.?\/?(dist|build|lib|out)\//, 'src/')));
            if (r && !subEntries.includes(r)) subEntries.push(r);
          }
          if (subEntries.length > 0) out[fullKey] = subEntries.map((e) => `${VROOT}/${e}`);
        }
      }
    }
    if (!out[`${pkg.name}/*`]) out[`${pkg.name}/*`] = wildcardTargets;
  }
  return out;
}

/** Groups the snapshot's sources by the nearest folder with a config, and writes one config each. */
export function planProjects(snapshot: SnapshotReader, options: PlanOptions = {}): Plan {
  const maxFiles = options.maxFiles ?? 20_000;
  const configs = new Map<string, string>();
  for (const f of snapshot.manifest.files) {
    if (!CONFIG.test(f.path) || f.path.split('/').includes('node_modules')) continue;
    const dir = posix.dirname(f.path) === '.' ? '' : posix.dirname(f.path);
    // tsconfig.json wins over jsconfig.json in the same folder.
    if (!configs.has(dir) || f.path.endsWith('tsconfig.json')) configs.set(dir, f.path);
  }
  const groups = new Map<string, string[]>();
  let taken = 0;
  let leftOut = 0;
  const sources = snapshot.manifest.files
    .map((f) => f.path)
    .filter((p) => SOURCE.test(p) && !DECLARATION.test(p) && !p.split('/').includes('node_modules'))
    .sort();
  for (const path of sources) {
    if (taken >= maxFiles) {
      leftOut++;
      continue;
    }
    taken++;
    let dir = posix.dirname(path) === '.' ? '' : posix.dirname(path);
    while (dir !== '' && !configs.has(dir))
      dir = posix.dirname(dir) === '.' ? '' : posix.dirname(dir);
    const list = groups.get(dir) ?? [];
    list.push(path);
    groups.set(dir, list);
  }
  const workspace = options.workspacePackages === false ? {} : workspacePaths(snapshot);
  const projects: PlannedProject[] = [];
  let n = 0;
  for (const [dir, files] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const from = configs.get(dir) ?? null;
    const ignored: string[] = [];
    const copied = from ? readOptions(snapshot, from, ignored) : {};
    const compilerOptions = {
      target: 'esnext',
      module: 'esnext',
      moduleResolution: 'bundler',
      jsx: 'preserve',
      ...copied,
      // The repository's own `paths` win over the workspace map.
      paths: { ...workspace, ...((copied.paths as Record<string, string[]> | undefined) ?? {}) },
      // Forced: nothing is emitted, no type package is loaded, JavaScript is read but not checked.
      noEmit: true,
      allowJs: true,
      checkJs: false,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      types: [],
      typeRoots: [],
      noResolve: false,
      composite: false,
      incremental: false,
      declaration: false,
    };
    const config = `${VROOT}/__salidium_analysis__/p${n++}.json`;
    const text = JSON.stringify({ compilerOptions, files: files.map((p) => `${VROOT}/${p}`) });
    projects.push({ dir, config, text, files, from, ignored });
  }
  return { projects, leftOut };
}

export interface ProjectPriorityOrder {
  /** Planned project indices ordered with hinted targets first, then remaining projects in canonical order. */
  orderedIndices: number[];
  /** Subset of project indices explicitly matched by `hintPaths` (ordered by match strength then first hint). */
  hintedIndices: number[];
}

function sanitizeHintPath(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.includes('\\')) return null;
  const cleaned = trimmed.replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (cleaned.length === 0) return null;
  const norm = posix.normalize(cleaned);
  if (norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null;
  return norm;
}

/**
 * Computes a demand-driven project priority order from active/hinted repository-relative paths
 * (look hits, room carry, or active working-tree edits) without mutating canonical `plan.projects` order.
 */
export function prioritizeProjects(plan: Plan, hintPaths: readonly string[]): ProjectPriorityOrder {
  const n = plan.projects.length;
  const canonical = Array.from({ length: n }, (_, i) => i);
  if (n <= 1 || hintPaths.length === 0) {
    return { orderedIndices: canonical, hintedIndices: [] };
  }

  const fileSets = plan.projects.map((p) => new Set(p.files));
  const scores = new Int32Array(n);
  const firstHit = new Int32Array(n);
  firstHit.fill(0x7fffffff);

  let hitSeq = 0;
  for (const raw of hintPaths) {
    if (hitSeq >= 128) break;
    const hint = sanitizeHintPath(raw);
    if (!hint) continue;
    const seq = hitSeq++;

    let matchedExact = false;
    for (let i = 0; i < n; i++) {
      if (fileSets[i]!.has(hint)) {
        scores[i] = (scores[i] as number) + 1000;
        if (seq < (firstHit[i] as number)) firstHit[i] = seq;
        matchedExact = true;
      }
    }
    if (matchedExact) continue;

    // Fallback: match the deepest project folder containing `hint` (e.g. a directory or newly edited sibling file).
    let bestIdx = -1;
    let bestDirLen = -1;
    for (let i = 0; i < n; i++) {
      const dir = plan.projects[i]!.dir;
      const matches = dir === '' ? true : hint === dir || hint.startsWith(`${dir}/`);
      if (matches && dir.length > bestDirLen) {
        bestDirLen = dir.length;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      scores[bestIdx] = (scores[bestIdx] as number) + 10 + bestDirLen;
      if (seq < (firstHit[bestIdx] as number)) firstHit[bestIdx] = seq;
    }
  }

  const hintedIndices: number[] = [];
  const restIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if ((scores[i] as number) > 0) hintedIndices.push(i);
    else restIndices.push(i);
  }
  hintedIndices.sort(
    (a, b) =>
      (scores[b] as number) - (scores[a] as number) ||
      (firstHit[a] as number) - (firstHit[b] as number) ||
      a - b,
  );

  return {
    orderedIndices: [...hintedIndices, ...restIndices],
    hintedIndices,
  };
}

const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
];

/**
 * Package names an unresolved bare import may come from without being this repository: every
 * dependency declared in a `package.json` of the snapshot (outside `node_modules`), the package a
 * declared `@types/x` describes, and the Node builtins. Read as data; at most 2,000 files, 200 KB each.
 */
export function declaredPackages(snapshot: SnapshotReader): Set<string> {
  const out = new Set<string>(builtinModules);
  for (const m of builtinModules) out.add(`node:${m}`);
  let n = 0;
  for (const f of snapshot.manifest.files) {
    if (posix.basename(f.path) !== 'package.json' || f.path.split('/').includes('node_modules'))
      continue;
    if (n++ >= 2_000) break;
    const file = snapshot.read(f.path);
    if (!file || file.text.length > 200_000) continue;
    let pkg: Record<string, unknown> | null;
    try {
      pkg = asObject(JSON.parse(file.text));
    } catch {
      pkg = null;
    }
    if (!pkg) continue;
    for (const field of DEPENDENCY_FIELDS) {
      for (const name of Object.keys(asObject(pkg[field]) ?? {}).slice(0, 5_000)) {
        if (!PACKAGE_NAME.test(name) || name.length > 214) continue;
        out.add(name);
        if (name.startsWith('@types/')) {
          const described = name.slice(7);
          out.add(described.includes('__') ? `@${described.replace('__', '/')}` : described);
        }
      }
    }
  }
  return out;
}

/** Files that can carry script the compiler never reads. */
const SCRIPT_SFC = /\.(vue|svelte|astro|marko)$/i;
const MDX = /\.mdx$/i;
const HTML = /\.(html?|xhtml)$/i;

const MAX_SCRIPT_FILES = 2_000;
const MAX_SCRIPT_BYTES = 2_000_000;
const MAX_TOTAL_SCRIPT_BYTES = 32_000_000;
const MAX_SCRIPT_NAMES = 200_000;
const MAX_SRCDOC_DEPTH = 3;

const JS_MIMES = new Set([
  'text/javascript',
  'text/javascript1.0',
  'text/javascript1.1',
  'text/javascript1.2',
  'text/javascript1.3',
  'text/javascript1.4',
  'text/javascript1.5',
  'application/javascript',
  'text/ecmascript',
  'application/ecmascript',
  'text/jscript',
  'text/livescript',
  'text/x-javascript',
  'application/x-javascript',
  'text/x-ecmascript',
  'application/x-ecmascript',
]);

const HTML_ENTITY_DATA =
  'AElig=\u00c6|AMP=&|Aacute=\u00c1|Abreve=\u0102|Acirc=\u00c2|Acy=\u0410|Afr=\u{1d504}|Agrave=\u00c0|Alpha=\u0391|Amacr=\u0100|Aogon=\u0104|Aopf=\u{1d538}|Aring=\u00c5|Ascr=\u{1d49c}|Atilde=\u00c3|Auml=\u00c4|Backslash=\\|Bcy=\u0411|Bernoullis=\u212c|Beta=\u0392|Bfr=\u{1d505}|Bopf=\u{1d539}|Bscr=\u212c|CHcy=\u0427|COPY=\u00a9|Cacute=\u0106|CapitalDifferentialD=\u2145|Cayleys=\u212d|Ccaron=\u010c|Ccedil=\u00c7|Ccirc=\u0108|Cdot=\u010a|CenterDot=\u00b7|Cfr=\u212d|Chi=\u03a7|Copf=\u2102|Cscr=\u{1d49e}|DD=\u2145|DJcy=\u0402|DScy=\u0405|DZcy=\u040f|Dcaron=\u010e|Dcy=\u0414|Delta=\u0394|Dfr=\u{1d507}|DiacriticalGrave=`|DifferentialD=\u2146|Dopf=\u{1d53b}|DotDot=\u20dc|DownBreve=\u0311|Dscr=\u{1d49f}|Dstrok=\u0110|ENG=\u014a|ETH=\u00d0|Eacute=\u00c9|Ecaron=\u011a|Ecirc=\u00ca|Ecy=\u042d|Edot=\u0116|Efr=\u{1d508}|Egrave=\u00c8|Emacr=\u0112|Eogon=\u0118|Eopf=\u{1d53c}|Epsilon=\u0395|Escr=\u2130|Eta=\u0397|Euml=\u00cb|ExponentialE=\u2147|Fcy=\u0424|Ffr=\u{1d509}|Fopf=\u{1d53d}|Fouriertrf=\u2131|Fscr=\u2131|GJcy=\u0403|GT=>|Gamma=\u0393|Gammad=\u03dc|Gbreve=\u011e|Gcedil=\u0122|Gcirc=\u011c|Gcy=\u0413|Gdot=\u0120|Gfr=\u{1d50a}|Gopf=\u{1d53e}|Gscr=\u{1d4a2}|HARDcy=\u042a|Hacek=\u02c7|Hat=^|Hcirc=\u0124|Hfr=\u210c|HilbertSpace=\u210b|Hopf=\u210d|Hscr=\u210b|Hstrok=\u0126|IEcy=\u0415|IJlig=\u0132|IOcy=\u0401|Iacute=\u00cd|Icirc=\u00ce|Icy=\u0418|Idot=\u0130|Ifr=\u2111|Igrave=\u00cc|Im=\u2111|Imacr=\u012a|ImaginaryI=\u2148|Iogon=\u012e|Iopf=\u{1d540}|Iota=\u0399|Iscr=\u2110|Itilde=\u0128|Iukcy=\u0406|Iuml=\u00cf|Jcirc=\u0134|Jcy=\u0419|Jfr=\u{1d50d}|Jopf=\u{1d541}|Jscr=\u{1d4a5}|Jsercy=\u0408|Jukcy=\u0404|KHcy=\u0425|KJcy=\u040c|Kappa=\u039a|Kcedil=\u0136|Kcy=\u041a|Kfr=\u{1d50e}|Kopf=\u{1d542}|Kscr=\u{1d4a6}|LJcy=\u0409|LT=<|Lacute=\u0139|Lambda=\u039b|Laplacetrf=\u2112|Lcaron=\u013d|Lcedil=\u013b|Lcy=\u041b|Lfr=\u{1d50f}|Lmidot=\u013f|Lopf=\u{1d543}|Lscr=\u2112|Lstrok=\u0141|Mcy=\u041c|MediumSpace=\u205f|Mellintrf=\u2133|Mfr=\u{1d510}|Mopf=\u{1d544}|Mscr=\u2133|Mu=\u039c|NJcy=\u040a|Nacute=\u0143|Ncaron=\u0147|Ncedil=\u0145|Ncy=\u041d|NewLine=\n|Nfr=\u{1d511}|NonBreakingSpace=\u00a0|Nopf=\u2115|NotEqualTilde=\u2242\u0338|NotGreaterFullEqual=\u2267\u0338|NotGreaterGreater=\u226b\u0338|NotGreaterSlantEqual=\u2a7e\u0338|NotHumpDownHump=\u224e\u0338|NotHumpEqual=\u224f\u0338|NotLeftTriangleBar=\u29cf\u0338|NotLessLess=\u226a\u0338|NotLessSlantEqual=\u2a7d\u0338|NotNestedGreaterGreater=\u2aa2\u0338|NotNestedLessLess=\u2aa1\u0338|NotPrecedesEqual=\u2aaf\u0338|NotRightTriangleBar=\u29d0\u0338|NotSquareSubset=\u228f\u0338|NotSquareSuperset=\u2290\u0338|NotSubset=\u2282\u20d2|NotSucceedsEqual=\u2ab0\u0338|NotSucceedsTilde=\u227f\u0338|NotSuperset=\u2283\u20d2|Nscr=\u{1d4a9}|Ntilde=\u00d1|Nu=\u039d|OElig=\u0152|Oacute=\u00d3|Ocirc=\u00d4|Ocy=\u041e|Odblac=\u0150|Ofr=\u{1d512}|Ograve=\u00d2|Omacr=\u014c|Omega=\u03a9|Omicron=\u039f|Oopf=\u{1d546}|Oscr=\u{1d4aa}|Oslash=\u00d8|Otilde=\u00d5|Ouml=\u00d6|Pcy=\u041f|Pfr=\u{1d513}|Phi=\u03a6|Pi=\u03a0|Poincareplane=\u210c|Popf=\u2119|Pscr=\u{1d4ab}|Psi=\u03a8|QUOT="|Qfr=\u{1d514}|Qopf=\u211a|Qscr=\u{1d4ac}|REG=\u00ae|Racute=\u0154|Rcaron=\u0158|Rcedil=\u0156|Rcy=\u0420|Re=\u211c|Rfr=\u211c|Rho=\u03a1|Ropf=\u211d|Rscr=\u211b|SHCHcy=\u0429|SHcy=\u0428|SOFTcy=\u042c|Sacute=\u015a|Scaron=\u0160|Scedil=\u015e|Scirc=\u015c|Scy=\u0421|Sfr=\u{1d516}|Sigma=\u03a3|Sopf=\u{1d54a}|Sscr=\u{1d4ae}|THORN=\u00de|TSHcy=\u040b|TScy=\u0426|Tab=\t|Tau=\u03a4|Tcaron=\u0164|Tcedil=\u0162|Tcy=\u0422|Tfr=\u{1d517}|Theta=\u0398|ThickSpace=\u205f\u200a|ThinSpace=\u2009|Topf=\u{1d54b}|TripleDot=\u20db|Tscr=\u{1d4af}|Tstrok=\u0166|Uacute=\u00da|Ubrcy=\u040e|Ubreve=\u016c|Ucirc=\u00db|Ucy=\u0423|Udblac=\u0170|Ufr=\u{1d518}|Ugrave=\u00d9|Umacr=\u016a|UnderBar=_|Uogon=\u0172|Uopf=\u{1d54c}|Upsi=\u03d2|Upsilon=\u03a5|Uring=\u016e|Uscr=\u{1d4b0}|Utilde=\u0168|Uuml=\u00dc|Vcy=\u0412|VerticalLine=\x7c|VeryThinSpace=\u200a|Vfr=\u{1d519}|Vopf=\u{1d54d}|Vscr=\u{1d4b1}|Wcirc=\u0174|Wfr=\u{1d51a}|Wopf=\u{1d54e}|Wscr=\u{1d4b2}|Xfr=\u{1d51b}|Xi=\u039e|Xopf=\u{1d54f}|Xscr=\u{1d4b3}|YAcy=\u042f|YIcy=\u0407|YUcy=\u042e|Yacute=\u00dd|Ycirc=\u0176|Ycy=\u042b|Yfr=\u{1d51c}|Yopf=\u{1d550}|Yscr=\u{1d4b4}|Yuml=\u0178|ZHcy=\u0416|Zacute=\u0179|Zcaron=\u017d|Zcy=\u0417|Zdot=\u017b|Zeta=\u0396|Zfr=\u2128|Zopf=\u2124|Zscr=\u{1d4b5}|aacute=\u00e1|abreve=\u0103|acE=\u223e\u0333|acirc=\u00e2|acute=\u00b4|acy=\u0430|aelig=\u00e6|afr=\u{1d51e}|agrave=\u00e0|alefsym=\u2135|aleph=\u2135|alpha=\u03b1|amacr=\u0101|amp=&|angst=\u00c5|aogon=\u0105|aopf=\u{1d552}|apos=\'|aring=\u00e5|ascr=\u{1d4b6}|ast=*|atilde=\u00e3|auml=\u00e4|bcy=\u0431|bernou=\u212c|beta=\u03b2|beth=\u2136|bfr=\u{1d51f}|bne=\x3d\u20e5|bnequiv=\u2261\u20e5|bopf=\u{1d553}|brvbar=\u00a6|bscr=\u{1d4b7}|bsol=\\|cacute=\u0107|caps=\u2229\ufe00|caron=\u02c7|ccaron=\u010d|ccedil=\u00e7|ccirc=\u0109|cdot=\u010b|cedil=\u00b8|cent=\u00a2|centerdot=\u00b7|cfr=\u{1d520}|chcy=\u0447|chi=\u03c7|circ=\u02c6|colon=:|comma=,|commat=@|complexes=\u2102|copf=\u{1d554}|copy=\u00a9|cscr=\u{1d4b8}|cups=\u222a\ufe00|curren=\u00a4|daleth=\u2138|dcaron=\u010f|dcy=\u0434|dd=\u2146|deg=\u00b0|delta=\u03b4|dfr=\u{1d521}|digamma=\u03dd|divide=\u00f7|djcy=\u0452|dollar=$|dopf=\u{1d555}|dscr=\u{1d4b9}|dscy=\u0455|dstrok=\u0111|dzcy=\u045f|eacute=\u00e9|ecaron=\u011b|ecirc=\u00ea|ecy=\u044d|edot=\u0117|ee=\u2147|efr=\u{1d522}|egrave=\u00e8|ell=\u2113|emacr=\u0113|emsp=\u2003|emsp13=\u2004|emsp14=\u2005|eng=\u014b|ensp=\u2002|eogon=\u0119|eopf=\u{1d556}|epsi=\u03b5|epsilon=\u03b5|epsiv=\u03f5|equals=\x3d|escr=\u212f|eta=\u03b7|eth=\u00f0|euml=\u00eb|excl=!|expectation=\u2130|exponentiale=\u2147|fcy=\u0444|ffilig=\ufb03|fflig=\ufb00|ffllig=\ufb04|ffr=\u{1d523}|filig=\ufb01|fjlig=fj|fllig=\ufb02|fnof=\u0192|fopf=\u{1d557}|frac12=\u00bd|frac14=\u00bc|frac34=\u00be|fscr=\u{1d4bb}|gacute=\u01f5|gamma=\u03b3|gammad=\u03dd|gbreve=\u011f|gcirc=\u011d|gcy=\u0433|gdot=\u0121|gesl=\u22db\ufe00|gfr=\u{1d524}|gimel=\u2137|gjcy=\u0453|gopf=\u{1d558}|grave=`|gscr=\u210a|gt=>|gvertneqq=\u2269\ufe00|gvnE=\u2269\ufe00|hairsp=\u200a|hamilt=\u210b|hardcy=\u044a|hbar=\u210f|hcirc=\u0125|hfr=\u{1d525}|hopf=\u{1d559}|hscr=\u{1d4bd}|hslash=\u210f|hstrok=\u0127|iacute=\u00ed|icirc=\u00ee|icy=\u0438|iecy=\u0435|iexcl=\u00a1|ifr=\u{1d526}|igrave=\u00ec|ii=\u2148|ijlig=\u0133|imacr=\u012b|image=\u2111|imagline=\u2110|imagpart=\u2111|imath=\u0131|imped=\u01b5|inodot=\u0131|integers=\u2124|iocy=\u0451|iogon=\u012f|iopf=\u{1d55a}|iota=\u03b9|iquest=\u00bf|iscr=\u{1d4be}|itilde=\u0129|iukcy=\u0456|iuml=\u00ef|jcirc=\u0135|jcy=\u0439|jfr=\u{1d527}|jmath=\u0237|jopf=\u{1d55b}|jscr=\u{1d4bf}|jsercy=\u0458|jukcy=\u0454|kappa=\u03ba|kappav=\u03f0|kcedil=\u0137|kcy=\u043a|kfr=\u{1d528}|kgreen=\u0138|khcy=\u0445|kjcy=\u045c|kopf=\u{1d55c}|kscr=\u{1d4c0}|lacute=\u013a|lagran=\u2112|lambda=\u03bb|laquo=\u00ab|lates=\u2aad\ufe00|lbrace={|lbrack=[|lcaron=\u013e|lcedil=\u013c|lcub={|lcy=\u043b|lesg=\u22da\ufe00|lfr=\u{1d529}|ljcy=\u0459|lmidot=\u0140|lopf=\u{1d55d}|lowbar=_|lpar=(|lparen=(|lscr=\u{1d4c1}|lsqb=[|lstrok=\u0142|lt=<|lvertneqq=\u2268\ufe00|lvnE=\u2268\ufe00|macr=\u00af|mcy=\u043c|mfr=\u{1d52a}|micro=\u00b5|midast=*|middot=\u00b7|mopf=\u{1d55e}|mscr=\u{1d4c2}|mu=\u03bc|nGg=\u22d9\u0338|nGt=\u226b\u20d2|nGtv=\u226b\u0338|nLl=\u22d8\u0338|nLt=\u226a\u20d2|nLtv=\u226a\u0338|nacute=\u0144|nang=\u2220\u20d2|napE=\u2a70\u0338|napid=\u224b\u0338|napos=\u0149|naturals=\u2115|nbsp=\u00a0|nbump=\u224e\u0338|nbumpe=\u224f\u0338|ncaron=\u0148|ncedil=\u0146|ncongdot=\u2a6d\u0338|ncy=\u043d|nedot=\u2250\u0338|nesim=\u2242\u0338|nfr=\u{1d52b}|ngE=\u2267\u0338|ngeqq=\u2267\u0338|ngeqslant=\u2a7e\u0338|nges=\u2a7e\u0338|njcy=\u045a|nlE=\u2266\u0338|nleqq=\u2266\u0338|nleqslant=\u2a7d\u0338|nles=\u2a7d\u0338|nopf=\u{1d55f}|not=\u00ac|notinE=\u22f9\u0338|notindot=\u22f5\u0338|nparsl=\u2afd\u20e5|npart=\u2202\u0338|npre=\u2aaf\u0338|npreceq=\u2aaf\u0338|nrarrc=\u2933\u0338|nrarrw=\u219d\u0338|nsce=\u2ab0\u0338|nscr=\u{1d4c3}|nsubE=\u2ac5\u0338|nsubset=\u2282\u20d2|nsubseteqq=\u2ac5\u0338|nsucceq=\u2ab0\u0338|nsupE=\u2ac6\u0338|nsupset=\u2283\u20d2|nsupseteqq=\u2ac6\u0338|ntilde=\u00f1|nu=\u03bd|num=#|numsp=\u2007|nvap=\u224d\u20d2|nvge=\u2265\u20d2|nvgt=>\u20d2|nvle=\u2264\u20d2|nvlt=<\u20d2|nvltrie=\u22b4\u20d2|nvrtrie=\u22b5\u20d2|nvsim=\u223c\u20d2|oacute=\u00f3|ocirc=\u00f4|ocy=\u043e|odblac=\u0151|oelig=\u0153|ofr=\u{1d52c}|ograve=\u00f2|ohm=\u03a9|omacr=\u014d|omega=\u03c9|omicron=\u03bf|oopf=\u{1d560}|order=\u2134|orderof=\u2134|ordf=\u00aa|ordm=\u00ba|oscr=\u2134|oslash=\u00f8|otilde=\u00f5|ouml=\u00f6|para=\u00b6|pcy=\u043f|percnt=%|period=.|pfr=\u{1d52d}|phi=\u03c6|phiv=\u03d5|phmmat=\u2133|pi=\u03c0|piv=\u03d6|planck=\u210f|planckh=\u210e|plankv=\u210f|plus=+|plusmn=\u00b1|popf=\u{1d561}|pound=\u00a3|primes=\u2119|pscr=\u{1d4c5}|psi=\u03c8|puncsp=\u2008|qfr=\u{1d52e}|qopf=\u{1d562}|qscr=\u{1d4c6}|quaternions=\u210d|quest=?|quot="|race=\u223d\u0331|racute=\u0155|raquo=\u00bb|rationals=\u211a|rbrace=}|rbrack=]|rcaron=\u0159|rcedil=\u0157|rcub=}|rcy=\u0440|real=\u211c|realine=\u211b|realpart=\u211c|reals=\u211d|reg=\u00ae|rfr=\u{1d52f}|rho=\u03c1|rhov=\u03f1|ropf=\u{1d563}|rpar=)|rparen=)|rscr=\u{1d4c7}|rsqb=]|sacute=\u015b|scaron=\u0161|scedil=\u015f|scirc=\u015d|scy=\u0441|sect=\u00a7|semi=;|sfr=\u{1d530}|shchcy=\u0449|shcy=\u0448|shy=\u00ad|sigma=\u03c3|sigmaf=\u03c2|sigmav=\u03c2|smtes=\u2aac\ufe00|softcy=\u044c|sol=/|sopf=\u{1d564}|sqcaps=\u2293\ufe00|sqcups=\u2294\ufe00|sscr=\u{1d4c8}|straightepsilon=\u03f5|straightphi=\u03d5|sup1=\u00b9|sup2=\u00b2|sup3=\u00b3|szlig=\u00df|tau=\u03c4|tcaron=\u0165|tcedil=\u0163|tcy=\u0442|tdot=\u20db|tfr=\u{1d531}|theta=\u03b8|thetasym=\u03d1|thetav=\u03d1|thinsp=\u2009|thorn=\u00fe|times=\u00d7|topf=\u{1d565}|tscr=\u{1d4c9}|tscy=\u0446|tshcy=\u045b|tstrok=\u0167|uacute=\u00fa|ubrcy=\u045e|ubreve=\u016d|ucirc=\u00fb|ucy=\u0443|udblac=\u0171|ufr=\u{1d532}|ugrave=\u00f9|umacr=\u016b|uml=\u00a8|uogon=\u0173|uopf=\u{1d566}|upsi=\u03c5|upsih=\u03d2|upsilon=\u03c5|uring=\u016f|uscr=\u{1d4ca}|utilde=\u0169|uuml=\u00fc|varepsilon=\u03f5|varkappa=\u03f0|varphi=\u03d5|varpi=\u03d6|varrho=\u03f1|varsigma=\u03c2|varsubsetneq=\u228a\ufe00|varsubsetneqq=\u2acb\ufe00|varsupsetneq=\u228b\ufe00|varsupsetneqq=\u2acc\ufe00|vartheta=\u03d1|vcy=\u0432|verbar=\x7c|vert=\x7c|vfr=\u{1d533}|vnsub=\u2282\u20d2|vnsup=\u2283\u20d2|vopf=\u{1d567}|vscr=\u{1d4cb}|vsubnE=\u2acb\ufe00|vsubne=\u228a\ufe00|vsupnE=\u2acc\ufe00|vsupne=\u228b\ufe00|wcirc=\u0175|weierp=\u2118|wfr=\u{1d534}|wopf=\u{1d568}|wp=\u2118|wscr=\u{1d4cc}|xfr=\u{1d535}|xi=\u03be|xopf=\u{1d569}|xscr=\u{1d4cd}|yacute=\u00fd|yacy=\u044f|ycirc=\u0177|ycy=\u044b|yen=\u00a5|yfr=\u{1d536}|yicy=\u0457|yopf=\u{1d56a}|yscr=\u{1d4ce}|yucy=\u044e|yuml=\u00ff|zacute=\u017a|zcaron=\u017e|zcy=\u0437|zdot=\u017c|zeetrf=\u2128|zeta=\u03b6|zfr=\u{1d537}|zhcy=\u0436|zopf=\u{1d56b}|zscr=\u{1d4cf}|zwj=\u200d|zwnj=\u200c';

const HTML_LEGACY_NO_SEMI = new Set(
  'AElig|AMP|Aacute|Acirc|Agrave|Aring|Atilde|Auml|COPY|Ccedil|ETH|Eacute|Ecirc|Egrave|Euml|GT|Iacute|Icirc|Igrave|Iuml|LT|Ntilde|Oacute|Ocirc|Ograve|Oslash|Otilde|Ouml|QUOT|REG|THORN|Uacute|Ucirc|Ugrave|Uuml|Yacute|aacute|acirc|acute|aelig|agrave|amp|aring|atilde|auml|brvbar|ccedil|cedil|cent|copy|curren|deg|divide|eacute|ecirc|egrave|eth|euml|frac12|frac14|frac34|gt|iacute|icirc|iexcl|igrave|iquest|iuml|laquo|lt|macr|micro|middot|nbsp|not|ntilde|oacute|ocirc|ograve|ordf|ordm|oslash|otilde|ouml|para|plusmn|pound|quot|raquo|reg|sect|shy|sup1|sup2|sup3|szlig|thorn|times|uacute|ucirc|ugrave|uml|uuml|yacute|yen|yuml'.split(
    '|',
  ),
);

const HTML_ENTITIES = new Map<string, string>();
const HTML_ASCII_LOWER = new Map<string, string>();
for (const entry of HTML_ENTITY_DATA.split('|')) {
  const eq = entry.indexOf('=');
  if (eq <= 0) continue;
  const k = entry.slice(0, eq);
  const v = entry.slice(eq + 1);
  HTML_ENTITIES.set(k, v);
  if (v.length > 0 && v.charCodeAt(0) < 128 && !HTML_ASCII_LOWER.has(k.toLowerCase())) {
    HTML_ASCII_LOWER.set(k.toLowerCase(), v);
  }
}

const WIN1252_C1: Record<number, number> = {
  128: 0x20ac,
  130: 0x201a,
  131: 0x0192,
  132: 0x201e,
  133: 0x2026,
  134: 0x2020,
  135: 0x2021,
  136: 0x02c6,
  137: 0x2030,
  138: 0x0160,
  139: 0x2039,
  140: 0x0152,
  142: 0x017d,
  145: 0x2018,
  146: 0x2019,
  147: 0x201c,
  148: 0x201d,
  149: 0x2022,
  150: 0x002d,
  151: 0x002d,
  152: 0x02dc,
  153: 0x2122,
  154: 0x0161,
  155: 0x203a,
  156: 0x0153,
  158: 0x017e,
  159: 0x0178,
};

/** Reserved words before `[` where `[` always starts an array literal or destructuring pattern, never a member read. */
const ARRAY_BEFORE_BRACKET = new Set([
  'return',
  'const',
  'var',
  'typeof',
  'void',
  'delete',
  'throw',
  'case',
  'in',
  'else',
  'do',
  'new',
  'export',
  'default',
  'import',
]);

export interface ScriptFileFacts {
  path: string;
  /** Distinct identifier tokens in executable script regions (raw and JS-escape decoded). */
  names: string[];
  /** Static specifiers from named-only imports/re-exports (`import { a } from 'x'`). */
  namedSpecs: string[];
  /** Static specifiers whose default export or module namespace is bound (`import d from 'x'`, `import * as ns from 'x'`, `export * from 'x'`, `require('x')`, `import('x')`). */
  wholeSpecs: string[];
  /** Non-integer computed bracket access or `Object`/`Reflect`/`Proxy` reflection. */
  computed: boolean;
  /** Unbounded dynamic code (`eval`, `Function`, string timer, dynamic `import(x)`/`require(x)`). */
  dynamicCode: boolean;
}

export interface ScriptScan {
  /** Number of script-bearing files (`paths.size`). */
  count: number;
  /** Paths of files carrying executable script (or unreadable/over-cap files). */
  paths: Set<string>;
  /** Script-bearing files that could not be soundly narrowed (unreadable, over cap, or `dynamicCode`). */
  unanalysed: number;
  /** Per-file facts for narrowed script-bearing files. */
  analysed: ScriptFileFacts[];
}

function fromCodePointSafe(cp: number): string {
  const mapped = WIN1252_C1[cp] ?? cp;
  if (
    !Number.isInteger(mapped) ||
    mapped < 1 ||
    mapped > 0x10ffff ||
    (mapped >= 0xd800 && mapped <= 0xdfff)
  )
    return '?';
  return String.fromCodePoint(mapped);
}

function decodeHtmlEntities(s: string, inAttribute = true): string {
  if (!s.includes('&')) return s;
  return s.replace(
    /&(?:#0*(\d+);?|#[xX]0*([0-9a-fA-F]+);?|([A-Za-z][A-Za-z0-9]*)(;|(?![A-Za-z0-9=;]))?)/g,
    (
      m,
      dec: string | undefined,
      hex: string | undefined,
      named: string | undefined,
      semi: string | undefined,
    ) => {
      if (dec !== undefined) return fromCodePointSafe(Number.parseInt(dec, 10));
      if (hex !== undefined) return fromCodePointSafe(Number.parseInt(hex, 16));
      if (named === undefined) return m;
      if (semi === ';') {
        return HTML_ENTITIES.get(named) ?? HTML_ASCII_LOWER.get(named.toLowerCase()) ?? m;
      }
      if (semi !== undefined && HTML_LEGACY_NO_SEMI.has(named)) {
        return HTML_ENTITIES.get(named) ?? m;
      }
      if (!inAttribute) {
        for (let len = Math.min(named.length, 8); len >= 2; len--) {
          const pref = named.slice(0, len);
          if (HTML_LEGACY_NO_SEMI.has(pref)) {
            const val = HTML_ENTITIES.get(pref);
            if (val !== undefined) return val + named.slice(len);
          }
        }
      }
      return m;
    },
  );
}

function decodePercent(s: string): string {
  if (!s.includes('%')) return s;
  return s.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

function decodeJsEscapes(s: string): string {
  if (!s.includes('\\')) return s;
  return s.replace(
    /\\\\|\\(?:(\r\n|[\r\n\u2028\u2029])|u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([0-3][0-7]{0,2}|[4-7][0-7]?)|([^nrtbfv0-7xu'"`$\r\n]))/g,
    (m, lineCont, uVar, u4, x2, oct, identCh) => {
      if (m === '\\\\') return '\\\\';
      if (lineCont !== undefined) return '';
      if (uVar !== undefined || u4 !== undefined || x2 !== undefined) {
        return fromCodePointSafe(Number.parseInt((uVar ?? u4 ?? x2) as string, 16));
      }
      if (oct !== undefined) {
        return oct === '0' ? '\0' : fromCodePointSafe(Number.parseInt(oct as string, 8));
      }
      return (identCh as string) ?? m;
    },
  );
}

/** Decodes `\uXXXX` and `\u{...}` escapes ONLY when they produce valid JS identifier characters, never quotes or backslashes. */
function decodeJsIdentEscapes(s: string): string {
  if (!s.includes('\\u')) return s;
  return s.replace(/\\\\|\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})/g, (m, uVar, u4) => {
    if (m === '\\\\') return '\\\\';
    const cp = Number.parseInt((uVar ?? u4) as string, 16);
    if (!Number.isInteger(cp) || cp < 0x24 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff))
      return m;
    const ch = String.fromCodePoint(cp);
    return isJsIdentCharAt(ch, 0) ? ch : m;
  });
}

const ID_START_CP_RE = /^[\p{ID_Start}$_]$/u;
const ID_CONT_CP_RE = /^[\p{ID_Continue}$\u200c\u200d]$/u;

function isAsciiAlpha(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function isTagNameChar(c: number): boolean {
  return isAsciiAlpha(c) || (c >= 48 && c <= 57) || c === 45 || c === 58;
}

function jsxTagStartStepAt(s: string, idx: number): number {
  if (idx >= s.length) return 0;
  const c = s.charCodeAt(idx);
  if (isAsciiAlpha(c) || c === 95 || c === 36) return 1;
  if (c < 128) return 0;
  const cp = s.codePointAt(idx)!;
  return ID_START_CP_RE.test(String.fromCodePoint(cp)) ? (cp > 0xffff ? 2 : 1) : 0;
}

function jsxTagNameStepAt(s: string, idx: number): number {
  if (idx >= s.length) return 0;
  const c = s.charCodeAt(idx);
  if (isTagNameChar(c) || c === 46 || c === 95 || c === 36) return 1;
  if (c < 128) return 0;
  const cp = s.codePointAt(idx)!;
  return ID_CONT_CP_RE.test(String.fromCodePoint(cp)) ? (cp > 0xffff ? 2 : 1) : 0;
}

function isHtmlSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
}

function isHtmlTagEndOrSpace(c: number): boolean {
  return c === 62 || c === 47 || isHtmlSpace(c);
}

/**
 * WHATWG HTML5 13.2.5.32..40 attribute/tag-end scanner starting right after an HTML start/end tag
 * name (`from` points at whitespace, `/`, or `>`). Skips `"` and `'` quoted attribute values and
 * returns the index right after closing unquoted `>`, or `-1` if EOF is reached first.
 */
function findHtmlTagCloseGt(text: string, from: number): number {
  const n = text.length;
  let pos = from;
  while (pos < n) {
    while (pos < n && isHtmlSpace(text.charCodeAt(pos))) pos++;
    if (pos >= n) return -1;
    const ch = text.charCodeAt(pos);
    if (ch === 62) return pos + 1;
    if (ch === 47) {
      pos++;
      if (pos >= n) return -1;
      if (text.charCodeAt(pos) === 62) return pos + 1;
      continue;
    }
    // 13.2.5.32 -> 13.2.5.33 Attribute name state (first character, even `=`, starts the attribute name).
    pos++;
    while (pos < n) {
      const ac = text.charCodeAt(pos);
      if (ac === 61 || ac === 62 || ac === 47 || isHtmlSpace(ac)) break;
      pos++;
    }
    // 13.2.5.34 After attribute name state.
    while (pos < n && isHtmlSpace(text.charCodeAt(pos))) pos++;
    if (pos >= n) return -1;
    if (text.charCodeAt(pos) === 61) {
      pos++;
      // 13.2.5.35 Before attribute value state.
      while (pos < n && isHtmlSpace(text.charCodeAt(pos))) pos++;
      if (pos >= n) return -1;
      const vc = text.charCodeAt(pos);
      if (vc === 62) return pos + 1;
      if (vc === 34 || vc === 39) {
        const qEnd = text.indexOf(vc === 34 ? '"' : "'", pos + 1);
        if (qEnd < 0) return -1;
        pos = qEnd + 1;
      } else {
        while (pos < n && text.charCodeAt(pos) !== 62 && !isHtmlSpace(text.charCodeAt(pos))) pos++;
      }
    }
  }
  return -1;
}

/** Finds `</tagName` followed by whitespace, `/`, `>`, or EOF, returning `[bodyEnd, afterCloseTag]` or `null`. */
function findCloseTag(text: string, from: number, tagLower: string): [number, number] | null {
  const n = text.length;
  const tLen = tagLower.length;
  let idx = from;
  while (idx < n) {
    const lt = text.indexOf('</', idx);
    if (lt < 0) return null;
    const nameStart = lt + 2;
    if (
      nameStart + tLen <= n &&
      text.slice(nameStart, nameStart + tLen).toLowerCase() === tagLower
    ) {
      const nextPos = nameStart + tLen;
      if (nextPos < n && isHtmlTagEndOrSpace(text.charCodeAt(nextPos))) {
        const afterGt = findHtmlTagCloseGt(text, nextPos);
        return afterGt < 0 ? null : [lt, afterGt];
      }
    }
    idx = lt + 2;
  }
  return null;
}

function isScriptTagBoundary(text: string, afterWord: number): boolean {
  return afterWord < text.length && isHtmlTagEndOrSpace(text.charCodeAt(afterWord));
}

/**
 * WHATWG HTML5 13.2.5.4 / 13.2.5.20 / 13.2.5.27 `<script>` end-tag scanner handling script data,
 * script data escaped (`<!--`), and script data double escaped (`<!--<script> ... </script>`) states.
 */
function findScriptCloseTag(text: string, from: number): [number, number] | null {
  const n = text.length;
  // 0 = script data, 1 = script data escaped, 2 = script data double escaped
  let mode = 0;
  let idx = from;
  let dashSearchFrom = from;
  while (idx < n) {
    if (mode === 0) {
      const lt = text.indexOf('<', idx);
      if (lt < 0) return null;
      if (text.startsWith('<!--', lt)) {
        mode = 1;
        idx = lt + 4;
        dashSearchFrom = lt + 2;
        continue;
      }
      if (
        lt + 8 <= n &&
        text.slice(lt, lt + 8).toLowerCase() === '</script' &&
        isScriptTagBoundary(text, lt + 8)
      ) {
        const afterGt = findHtmlTagCloseGt(text, lt + 8);
        return afterGt < 0 ? null : [lt, afterGt];
      }
      idx = lt + 1;
    } else if (mode === 1) {
      const dashEnd = text.indexOf('-->', dashSearchFrom);
      const lt = text.indexOf('<', idx);
      if (dashEnd < 0 && lt < 0) return null;
      if (dashEnd >= 0 && (lt < 0 || dashEnd < lt)) {
        mode = 0;
        idx = dashEnd + 3;
        continue;
      }
      if (
        lt + 8 <= n &&
        text.slice(lt, lt + 8).toLowerCase() === '</script' &&
        isScriptTagBoundary(text, lt + 8)
      ) {
        const afterGt = findHtmlTagCloseGt(text, lt + 8);
        return afterGt < 0 ? null : [lt, afterGt];
      }
      if (
        lt + 7 < n &&
        text.slice(lt, lt + 7).toLowerCase() === '<script' &&
        isScriptTagBoundary(text, lt + 7)
      ) {
        mode = 2;
        idx = lt + 8;
        continue;
      }
      idx = lt + 1;
      dashSearchFrom = idx;
    } else {
      const dashEnd = text.indexOf('-->', idx);
      const ltClose = text.indexOf('</', idx);
      if (dashEnd < 0 && ltClose < 0) return null;
      if (dashEnd >= 0 && (ltClose < 0 || dashEnd < ltClose)) {
        mode = 0;
        idx = dashEnd + 3;
        continue;
      }
      if (
        ltClose + 8 <= n &&
        text.slice(ltClose, ltClose + 8).toLowerCase() === '</script' &&
        isScriptTagBoundary(text, ltClose + 8)
      ) {
        mode = 1;
        idx = ltClose + 8;
        dashSearchFrom = idx;
        continue;
      }
      idx = ltClose + 2;
    }
  }
  return null;
}

/** Finds the index right after `-->` or `--!>` closing an HTML comment at `lt` (`<!--`), or `-1` if unclosed. */
function findHtmlCommentEnd(text: string, lt: number): number {
  if (text.startsWith('<!-->', lt)) return lt + 5;
  if (text.startsWith('<!--->', lt)) return lt + 6;
  const e1 = text.indexOf('-->', lt + 4);
  const e2 = text.indexOf('--!>', lt + 4);
  if (e1 < 0 && e2 < 0) return -1;
  if (e1 >= 0 && (e2 < 0 || e1 <= e2)) return e1 + 3;
  return e2 + 4;
}

const VOID_HTML_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

const FOREIGN_BREAKOUT_TAGS = new Set([
  'b',
  'big',
  'blockquote',
  'body',
  'br',
  'center',
  'code',
  'dd',
  'div',
  'dl',
  'dt',
  'em',
  'embed',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'hr',
  'i',
  'img',
  'li',
  'listing',
  'menu',
  'meta',
  'nobr',
  'ol',
  'p',
  'pre',
  'ruby',
  's',
  'small',
  'span',
  'strong',
  'strike',
  'sub',
  'sup',
  'table',
  'tt',
  'u',
  'ul',
  'var',
]);

const HTML_RAW_OR_RCDATA_NO_NOSCRIPT = new Set([
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
]);
const MATHML_TEXT_INTEGRATION_TAGS = new Set(['mi', 'mo', 'mn', 'ms', 'mtext']);
const HTML_HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const HTML_P_SCOPE_BARRIERS = new Set([
  'applet',
  'caption',
  'html',
  'marquee',
  'object',
  'table',
  'td',
  'th',
  'template',
  'button',
]);
const HTML_P_CLOSING_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'center',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'plaintext',
  'pre',
  'search',
  'section',
  'summary',
  'table',
  'ul',
]);

interface HtmlNsEntry {
  tag: string;
  ns: 'svg' | 'math' | 'html';
  htmlEncoding?: boolean;
}

function isHtmlIntegrationEntry(entry: HtmlNsEntry): boolean {
  if (entry.ns === 'html') return true;
  if (entry.ns === 'svg')
    return entry.tag === 'foreignobject' || entry.tag === 'desc' || entry.tag === 'title';
  return (
    (entry.tag === 'annotation-xml' && Boolean(entry.htmlEncoding)) ||
    MATHML_TEXT_INTEGRATION_TAGS.has(entry.tag)
  );
}

function isChildInHtmlMode(top: HtmlNsEntry | undefined, childTag: string): boolean {
  if (!top || top.ns === 'html') return true;
  if (top.ns === 'svg')
    return top.tag === 'foreignobject' || top.tag === 'desc' || top.tag === 'title';
  if (top.tag === 'annotation-xml' && top.htmlEncoding) return true;
  if (MATHML_TEXT_INTEGRATION_TAGS.has(top.tag))
    return childTag !== 'mglyph' && childTag !== 'malignmark';
  return false;
}

/** Linear HTML5 start-tag and script/handler region extractor. */
export function extractHtmlRegions(
  text: string,
  depth = 0,
  skipNoscript = true,
): { regions: string[]; unclosed: boolean } {
  const isRawOrRcdata = (t: string): boolean =>
    HTML_RAW_OR_RCDATA_NO_NOSCRIPT.has(t) || (skipNoscript && t === 'noscript');
  const regions: string[] = [];
  const n = text.length;
  const nsStack: HtmlNsEntry[] = [];
  let i = 0;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) {
      const cEnd = findHtmlCommentEnd(text, lt);
      if (cEnd < 0) break;
      i = cEnd;
      continue;
    }
    const topNs = nsStack[nsStack.length - 1];
    if (
      topNs &&
      topNs.ns !== 'html' &&
      !isHtmlIntegrationEntry(topNs) &&
      text.startsWith('<![CDATA[', lt)
    ) {
      const cdEnd = text.indexOf(']]>', lt + 9);
      if (cdEnd < 0) break;
      i = cdEnd + 3;
      continue;
    }
    const c1 = lt + 1 < n ? text.charCodeAt(lt + 1) : 0;
    if (c1 === 33) {
      // Per WHATWG HTML5 13.2.5.41 and 13.2.5.53..67, `>` always terminates `<!DOCTYPE ...>` and bogus `<!...>` immediately, even inside quotes.
      const gt = text.indexOf('>', lt + 2);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }
    if (c1 === 63) {
      const gt = text.indexOf('>', lt + 1);
      if (gt < 0) break;
      i = gt + 1;
      continue;
    }
    if (c1 === 47) {
      if (lt + 2 >= n) break;
      const c2 = text.charCodeAt(lt + 2);
      if (c2 === 62) {
        i = lt + 3;
        continue;
      }
      if (!isAsciiAlpha(c2)) {
        const gt = text.indexOf('>', lt + 2);
        if (gt < 0) break;
        i = gt + 1;
        continue;
      }
      let cEnd = lt + 3;
      while (cEnd < n && !isHtmlTagEndOrSpace(text.charCodeAt(cEnd))) cEnd++;
      const closeName = text.slice(lt + 2, cEnd).toLowerCase();
      const afterEnd = findHtmlTagCloseGt(text, cEnd);
      if (afterEnd < 0) break;
      if (closeName && closeName !== 'br' && nsStack.length > 0) {
        const topIsHtml = nsStack[nsStack.length - 1]!.ns === 'html';
        const matchHeading = topIsHtml && HTML_HEADING_TAGS.has(closeName);
        for (let s = nsStack.length - 1; s >= 0; s--) {
          if ((nsStack[s]!.ns === 'html') !== topIsHtml) break;
          if (
            nsStack[s]!.tag === closeName ||
            (matchHeading && HTML_HEADING_TAGS.has(nsStack[s]!.tag))
          ) {
            nsStack.length = s;
            break;
          }
        }
      }
      i = afterEnd;
      continue;
    }
    if (!isAsciiAlpha(c1)) {
      i = lt + 1;
      continue;
    }
    let pos = lt + 2;
    while (pos < n && !isHtmlTagEndOrSpace(text.charCodeAt(pos))) pos++;
    const tag = text.slice(lt + 1, pos).toLowerCase();
    if (pos >= n) {
      return { regions, unclosed: tag === 'script' || tag.includes('<script') };
    }

    const attrs = new Map<string, string>();
    let closedGt = false;
    let selfClosing = false;
    while (pos < n) {
      while (pos < n && isHtmlSpace(text.charCodeAt(pos))) pos++;
      if (pos >= n) break;
      const ch = text.charCodeAt(pos);
      if (ch === 62) {
        pos++;
        closedGt = true;
        break;
      }
      if (ch === 47) {
        pos++;
        if (pos < n && text.charCodeAt(pos) === 62) {
          pos++;
          closedGt = true;
          selfClosing = true;
          break;
        }
        continue;
      }
      // WHATWG HTML5 13.2.5.32 -> 13.2.5.33: first character (including `=`) begins the attribute name.
      const aStart = pos;
      pos++;
      while (pos < n) {
        const ac = text.charCodeAt(pos);
        if (ac === 61 || ac === 62 || ac === 47 || isHtmlSpace(ac)) break;
        pos++;
      }
      const attrName = text.slice(aStart, pos).toLowerCase();
      while (pos < n && isHtmlSpace(text.charCodeAt(pos))) pos++;
      let attrVal = '';
      if (pos < n && text.charCodeAt(pos) === 61) {
        pos++;
        while (pos < n && isHtmlSpace(text.charCodeAt(pos))) pos++;
        if (pos >= n) break;
        const q = text.charCodeAt(pos);
        if (q === 62) {
          if (attrName && !attrs.has(attrName)) attrs.set(attrName, '');
          pos++;
          closedGt = true;
          break;
        }
        if (q === 34 || q === 39) {
          pos++;
          const qEnd = text.indexOf(q === 34 ? '"' : "'", pos);
          if (qEnd < 0) {
            if (tag === 'script' || attrName.startsWith('on') || attrName === 'srcdoc') {
              return { regions, unclosed: true };
            }
            pos = n;
            break;
          }
          attrVal = text.slice(pos, qEnd);
          pos = qEnd + 1;
        } else {
          const vStart = pos;
          while (pos < n && text.charCodeAt(pos) !== 62 && !isHtmlSpace(text.charCodeAt(pos)))
            pos++;
          attrVal = text.slice(vStart, pos);
        }
      }
      if (attrName && !attrs.has(attrName)) attrs.set(attrName, attrVal);
    }

    if (!closedGt) {
      if (tag === 'script') return { regions, unclosed: true };
      break;
    }

    const insideForeignSubtree = nsStack.length > 0;
    let inForeign = !isChildInHtmlMode(nsStack[nsStack.length - 1], tag);
    if (
      inForeign &&
      (FOREIGN_BREAKOUT_TAGS.has(tag) ||
        (tag === 'font' && (attrs.has('color') || attrs.has('face') || attrs.has('size'))))
    ) {
      while (nsStack.length > 0 && !isHtmlIntegrationEntry(nsStack[nsStack.length - 1]!)) {
        nsStack.pop();
      }
      inForeign = false;
    }

    if (!inForeign) {
      if (nsStack.length > 0 && nsStack[nsStack.length - 1]!.ns === 'html') {
        if (HTML_P_CLOSING_TAGS.has(tag)) {
          for (let s = nsStack.length - 1; s >= 0; s--) {
            const st = nsStack[s]!;
            if (st.ns !== 'html' || HTML_P_SCOPE_BARRIERS.has(st.tag)) break;
            if (st.tag === 'p') {
              nsStack.length = s;
              break;
            }
          }
        }
        if (tag === 'li') {
          for (let s = nsStack.length - 1; s >= 0; s--) {
            const st = nsStack[s]!;
            if (
              st.ns !== 'html' ||
              st.tag === 'ul' ||
              st.tag === 'ol' ||
              st.tag === 'menu' ||
              HTML_P_SCOPE_BARRIERS.has(st.tag)
            )
              break;
            if (st.tag === 'li') {
              nsStack.length = s;
              break;
            }
          }
        } else if (tag === 'dd' || tag === 'dt') {
          for (let s = nsStack.length - 1; s >= 0; s--) {
            const st = nsStack[s]!;
            if (st.ns !== 'html' || st.tag === 'dl' || HTML_P_SCOPE_BARRIERS.has(st.tag)) break;
            if (st.tag === 'dd' || st.tag === 'dt') {
              nsStack.length = s;
              break;
            }
          }
        } else if (tag === 'option') {
          if (
            nsStack[nsStack.length - 1]?.ns === 'html' &&
            nsStack[nsStack.length - 1]!.tag === 'option'
          )
            nsStack.pop();
        } else if (tag === 'optgroup') {
          if (
            nsStack[nsStack.length - 1]?.ns === 'html' &&
            nsStack[nsStack.length - 1]!.tag === 'option'
          )
            nsStack.pop();
          if (
            nsStack[nsStack.length - 1]?.ns === 'html' &&
            nsStack[nsStack.length - 1]!.tag === 'optgroup'
          )
            nsStack.pop();
        }
      }
      if ((tag === 'svg' || tag === 'math') && !selfClosing) {
        nsStack.push({ tag, ns: tag });
      } else if (
        nsStack.length > 0 &&
        !VOID_HTML_TAGS.has(tag) &&
        tag !== 'script' &&
        !isRawOrRcdata(tag)
      ) {
        nsStack.push({ tag, ns: 'html' });
      }
    } else if (!selfClosing && tag !== 'script') {
      const rawEnc = attrs.get('encoding');
      const enc = rawEnc ? decodeHtmlEntities(rawEnc).trim().toLowerCase() : '';
      nsStack.push({
        tag,
        ns: nsStack[nsStack.length - 1]!.ns,
        htmlEncoding: enc === 'text/html' || enc === 'application/xhtml+xml',
      });
    }

    for (const [name, rawVal] of attrs) {
      if (name.length >= 3 && name.startsWith('on') && /^on[a-z]+$/.test(name)) {
        const dec = decodeHtmlEntities(rawVal);
        if (dec.trim().length > 0) regions.push(dec);
      } else if (
        name === 'href' ||
        name === 'src' ||
        name === 'action' ||
        name === 'formaction' ||
        name === 'xlink:href' ||
        name === 'data'
      ) {
        const dec = decodeHtmlEntities(rawVal);
        // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
        const compact = dec.replace(/[\u0000-\u0020]+/g, '');
        if (/^javascript:/i.test(compact)) {
          const code = dec.replace(
            // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
            /^[\u0000-\u0020]*j[\u0000-\u0020]*a[\u0000-\u0020]*v[\u0000-\u0020]*a[\u0000-\u0020]*s[\u0000-\u0020]*c[\u0000-\u0020]*r[\u0000-\u0020]*i[\u0000-\u0020]*p[\u0000-\u0020]*t[\u0000-\u0020]*:/i,
            '',
          );
          regions.push(decodePercent(code));
        }
      } else if (name === 'srcdoc' && rawVal.length > 0) {
        if (depth >= MAX_SRCDOC_DEPTH) return { regions, unclosed: true };
        const sub = extractHtmlRegions(decodeHtmlEntities(rawVal), depth + 1);
        if (sub.unclosed) return { regions, unclosed: true };
        regions.push(...sub.regions);
      }
    }

    if (tag === 'script') {
      if (selfClosing && inForeign) {
        i = pos;
        continue;
      }
      const closed = findScriptCloseTag(text, pos);
      if (!closed) return { regions, unclosed: true };
      const [bodyEnd, nextIdx] = closed;
      const hasExternalSrc = !insideForeignSubtree && !inForeign && attrs.has('src');
      if (!hasExternalSrc) {
        const rawType = attrs.get('type');
        const decodedType = rawType === undefined ? undefined : decodeHtmlEntities(rawType);
        const essence =
          decodedType === undefined
            ? ''
            : (
                decodedType
                  .replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')
                  .toLowerCase()
                  .split(';')[0] ?? ''
              ).replace(/[\t\n\f\r ]+$/g, '');
        if (
          decodedType === undefined ||
          essence === '' ||
          essence === 'module' ||
          JS_MIMES.has(essence)
        ) {
          const body = text.slice(pos, bodyEnd);
          if (body.trim().length > 0) regions.push(body);
        }
      }
      i = nextIdx;
      continue;
    }

    if (!inForeign && isRawOrRcdata(tag)) {
      const closed = findCloseTag(text, pos, tag);
      i = closed ? closed[1] : n;
      continue;
    }

    i = pos;
  }
  return { regions, unclosed: false };
}

function isAsciiPunct(c: number): boolean {
  return (
    (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)
  );
}

/** Scans an MDX/JSX closing tag (`</Tag>` or `</>`) starting at `<` at `lt`, returning index after `>` or `-1`. */
function scanMdxCloseTagEnd(text: string, lt: number, limit: number): number {
  if (lt + 2 >= limit || text.charCodeAt(lt) !== 60 || text.charCodeAt(lt + 1) !== 47) return -1;
  let p = lt + 2;
  while (p < limit && isHtmlSpace(text.charCodeAt(p))) p++;
  if (p >= limit) return -1;
  if (text.charCodeAt(p) === 62) return p + 1;
  const startStep = jsxTagStartStepAt(text, p);
  if (startStep === 0) return -1;
  p += startStep;
  while (p < limit) {
    const st = jsxTagNameStepAt(text, p);
    if (st === 0) break;
    p += st;
  }
  while (p < limit) {
    const ch = text.charCodeAt(p);
    if (ch === 62) return p + 1;
    if (ch === 96 || ch === 123 || ch === 125 || ch === 60) return -1;
    if (ch === 34 || ch === 39) {
      const qEnd = text.indexOf(ch === 34 ? '"' : "'", p + 1);
      if (qEnd < 0 || qEnd >= limit) return -1;
      p = qEnd + 1;
      continue;
    }
    p++;
  }
  return -1;
}

/** Scans a JSX/HTML opening or self-closing tag starting at `<` at `start`, or `null` if unclosed/not a tag. */
function scanJsxOrHtmlStartTag(
  text: string,
  start: number,
): { end: number; selfClosing: boolean; tagLower: string } | null {
  const n = text.length;
  if (start + 1 >= n) return null;
  const c1 = text.charCodeAt(start + 1);
  if (c1 === 62) return { end: start + 2, selfClosing: false, tagLower: '' };
  const startStep = jsxTagStartStepAt(text, start + 1);
  if (startStep === 0) return null;
  let pos = start + 1 + startStep;
  while (pos < n) {
    const step = jsxTagNameStepAt(text, pos);
    if (step === 0) break;
    pos += step;
  }
  const tagLower = text.slice(start + 1, pos).toLowerCase();
  if (pos >= n) return null;
  const sep = text.charCodeAt(pos);
  if (sep !== 62 && sep !== 47 && !isHtmlSpace(sep)) return null;
  while (pos < n) {
    const ch = text.charCodeAt(pos);
    if (ch === 62) return { end: pos + 1, selfClosing: false, tagLower };
    if (ch === 47 && pos + 1 < n && text.charCodeAt(pos + 1) === 62) {
      return { end: pos + 2, selfClosing: true, tagLower };
    }
    if (ch === 60 || ch === 96) return null;
    if (ch === 34 || ch === 39) {
      const qEnd = text.indexOf(ch === 34 ? '"' : "'", pos + 1);
      if (qEnd < 0) return null;
      pos = qEnd + 1;
      continue;
    }
    if (ch === 123) {
      pos = skipBalancedJsBraces(text, pos);
      continue;
    }
    pos++;
  }
  return null;
}

const REGEX_AFTER_KW = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'new',
  'do',
  'else',
  'yield',
  'await',
  'extends',
]);

const PAREN_REGEX_KW = new Set(['if', 'while', 'for', 'with', 'switch', 'catch']);

/** Scans a JS `/pattern/flags` literal starting at `slashPos`, returning the index after flags or `-1` if not a valid RegExp literal. */
function scanJsRegexLiteral(text: string, slashPos: number): number {
  const n = text.length;
  if (slashPos + 1 >= n) return -1;
  const next = text.charCodeAt(slashPos + 1);
  if (next === 47 || next === 42 || next === 10 || next === 13) return -1;
  let p = slashPos + 1;
  let inClass = false;
  while (p < n) {
    const ch = text.charCodeAt(p);
    if (ch === 10 || ch === 13) return -1;
    if (ch === 92) {
      p++;
      if (p >= n || text.charCodeAt(p) === 10 || text.charCodeAt(p) === 13) return -1;
      p++;
      continue;
    }
    if (ch === 91) {
      inClass = true;
      p++;
      continue;
    }
    if (ch === 93 && inClass) {
      inClass = false;
      p++;
      continue;
    }
    if (ch === 47 && !inClass) {
      p++;
      while (p < n && isAsciiAlpha(text.charCodeAt(p))) p++;
      return p;
    }
    p++;
  }
  return -1;
}

function isImportExportClauseStart(
  text: string,
  afterWordIdx: number,
  word: 'import' | 'export',
): boolean {
  const p = skipJsWsAndComments(text, afterWordIdx);
  if (p >= text.length) return false;
  const ch = text.charCodeAt(p);
  if (word === 'import') return ch !== 40 && ch !== 46;
  if (ch === 42 || ch === 123) return true;
  if (text.startsWith('type', p) && !isJsIdentCharAt(text, p + 4)) {
    const p2 = skipJsWsAndComments(text, p + 4);
    const ch2 = p2 < text.length ? text.charCodeAt(p2) : 0;
    return ch2 === 42 || ch2 === 123;
  }
  return false;
}

/** Skips a `{ ... }` JS block starting at `{` at `start`, returning the index right after matching `}` (or `text.length`). */
function skipBalancedJsBraces(text: string, start: number, outerIsStmtBlock = false): number {
  const n = text.length;
  let depth = 0;
  let i = start;
  let canStartRegex = true;
  let isExprPrefix = true;
  let afterArrow = false;
  let afterJumpKw = false;
  let inImportExportStmt = false;
  let declHeaderPending = false;
  let fnExprPending = false;
  let ternaryDepth = 0;
  let lastWord = '';
  let lastWasDot = false;
  const parenStack: { afterRegex: boolean; declHeader: boolean; fnExpr: boolean }[] = [];
  const braceStack: { innerStmt: boolean; afterRegex: boolean; savedTernary: number }[] = [];

  while (i < n) {
    const c = text.charCodeAt(i);
    if (isHtmlSpace(c) || c === 160) {
      if (c === 10 || c === 13) afterJumpKw = false;
      i++;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 47) {
      afterJumpKw = false;
      while (i < n && text.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const end = text.indexOf('*/', i + 2);
      if (
        end < 0 ||
        text.slice(i + 2, end).includes('\n') ||
        text.slice(i + 2, end).includes('\r')
      ) {
        afterJumpKw = false;
      }
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === 123) {
      if (depth === 0) {
        braceStack.push({
          innerStmt: outerIsStmtBlock,
          afterRegex: outerIsStmtBlock,
          savedTernary: 0,
        });
        depth = 1;
        ternaryDepth = 0;
        canStartRegex = true;
        isExprPrefix = !outerIsStmtBlock;
      } else {
        const isObjLiteral: boolean =
          canStartRegex &&
          isExprPrefix &&
          !afterArrow &&
          !declHeaderPending &&
          !fnExprPending &&
          !inImportExportStmt;
        const innerStmt: boolean = !isObjLiteral;
        const afterRegex: boolean =
          (!isObjLiteral && !fnExprPending) || declHeaderPending || inImportExportStmt;
        braceStack.push({ innerStmt, afterRegex, savedTernary: ternaryDepth });
        depth++;
        ternaryDepth = 0;
        canStartRegex = true;
        isExprPrefix = !innerStmt;
      }
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 125) {
      depth--;
      const popped = braceStack.pop();
      i++;
      if (depth <= 0) return i;
      const afterRegex = popped ? popped.afterRegex : false;
      ternaryDepth = popped ? popped.savedTernary : 0;
      canStartRegex = afterRegex;
      isExprPrefix = !afterRegex;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      continue;
    }
    if (c === 40) {
      parenStack.push({
        afterRegex: !lastWasDot && PAREN_REGEX_KW.has(lastWord),
        declHeader: declHeaderPending,
        fnExpr: fnExprPending,
      });
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 41) {
      const pTop = parenStack.pop();
      const endImp = inImportExportStmt && parenStack.length === 0 && depth <= 1;
      if (endImp) inImportExportStmt = false;
      canStartRegex = endImp || (pTop ? pTop.afterRegex : false);
      isExprPrefix = false;
      declHeaderPending = pTop ? pTop.declHeader : false;
      fnExprPending = pTop ? pTop.fnExpr : false;
      afterArrow = false;
      afterJumpKw = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 91) {
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 93) {
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 34 || c === 39) {
      const q = c;
      i++;
      while (i < n && text.charCodeAt(i) !== q && text.charCodeAt(i) !== 10) {
        i += text.charCodeAt(i) === 92 ? 2 : 1;
      }
      if (i < n && text.charCodeAt(i) === q) i++;
      const endImp = inImportExportStmt && parenStack.length === 0 && depth <= 1;
      if (endImp) inImportExportStmt = false;
      canStartRegex = endImp;
      isExprPrefix = !endImp;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      continue;
    }
    if (c === 96) {
      i++;
      while (i < n) {
        const tc = text.charCodeAt(i);
        if (tc === 92) {
          i += 2;
          continue;
        }
        if (tc === 96) {
          i++;
          break;
        }
        if (tc === 36 && text.charCodeAt(i + 1) === 123) {
          i = skipBalancedJsBraces(text, i + 1);
          continue;
        }
        i++;
      }
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      continue;
    }
    if (c === 47) {
      if (canStartRegex) {
        const reEnd = scanJsRegexLiteral(text, i);
        if (reEnd > i) {
          i = reEnd;
          canStartRegex = false;
          isExprPrefix = true;
          afterArrow = false;
          afterJumpKw = false;
          declHeaderPending = false;
          fnExprPending = false;
          lastWord = '';
          lastWasDot = false;
          continue;
        }
      }
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 59) {
      canStartRegex = true;
      isExprPrefix = false;
      afterArrow = false;
      afterJumpKw = false;
      inImportExportStmt = false;
      declHeaderPending = false;
      fnExprPending = false;
      ternaryDepth = 0;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 61 && text.charCodeAt(i + 1) === 62) {
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = true;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i += 2;
      continue;
    }
    if (c === 63) {
      if (
        text.charCodeAt(i + 1) === 46 &&
        !(text.charCodeAt(i + 2) >= 48 && text.charCodeAt(i + 2) <= 57)
      ) {
        canStartRegex = false;
        isExprPrefix = true;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = true;
        i += 2;
        continue;
      }
      if (text.charCodeAt(i + 1) === 63) {
        canStartRegex = true;
        isExprPrefix = true;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = false;
        i += text.charCodeAt(i + 2) === 61 ? 3 : 2;
        continue;
      }
      ternaryDepth++;
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 58) {
      if (ternaryDepth > 0) {
        ternaryDepth--;
        isExprPrefix = true;
      } else {
        const topBrace = braceStack[braceStack.length - 1];
        isExprPrefix = !(topBrace && topBrace.innerStmt);
      }
      canStartRegex = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if ((c === 43 || c === 45) && text.charCodeAt(i + 1) === c) {
      // `++` or `--`: postfix keeps `canStartRegex = false`; prefix keeps `canStartRegex = true`.
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      i += 2;
      continue;
    }
    if (c === 42 && (declHeaderPending || fnExprPending)) {
      canStartRegex = true;
      isExprPrefix = false;
      afterArrow = false;
      afterJumpKw = false;
      lastWord = '';
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 46) {
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = true;
      i++;
      continue;
    }
    if (c >= 48 && c <= 57) {
      i++;
      while (i < n && (isJsIdentCharAt(text, i) || text.charCodeAt(i) === 46)) i++;
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      continue;
    }
    if (isJsIdentCharAt(text, i)) {
      const ws = i;
      i++;
      while (i < n && isJsIdentCharAt(text, i)) i++;
      const word = text.slice(ws, i);
      if (!lastWasDot) {
        if (afterJumpKw) {
          canStartRegex = true;
          isExprPrefix = false;
          afterJumpKw = false;
          afterArrow = false;
          lastWord = '';
          lastWasDot = false;
          continue;
        }
        if (word === 'import' || word === 'export') {
          if (isImportExportClauseStart(text, i, word)) inImportExportStmt = true;
          if (!canStartRegex) isExprPrefix = false;
          canStartRegex = true;
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (word === 'async' || word === 'declare') {
          if (!canStartRegex) isExprPrefix = false;
          canStartRegex = true;
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (
          word === 'function' ||
          word === 'class' ||
          word === 'interface' ||
          word === 'enum' ||
          word === 'namespace'
        ) {
          const isDecl =
            word === 'interface' ||
            word === 'enum' ||
            word === 'namespace' ||
            !isExprPrefix ||
            !canStartRegex;
          declHeaderPending = isDecl;
          fnExprPending = !isDecl;
          canStartRegex = false;
          isExprPrefix = false;
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (declHeaderPending || fnExprPending) {
          canStartRegex = word === 'extends';
          isExprPrefix = word === 'extends';
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (
          word === 'else' ||
          word === 'do' ||
          word === 'try' ||
          word === 'finally' ||
          word === 'catch' ||
          word === 'static' ||
          word === 'default' ||
          word === 'break' ||
          word === 'continue' ||
          word === 'debugger'
        ) {
          canStartRegex =
            word === 'else' ||
            word === 'do' ||
            word === 'default' ||
            word === 'break' ||
            word === 'continue' ||
            word === 'debugger';
          isExprPrefix = word === 'default';
          afterJumpKw = word === 'break' || word === 'continue';
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (REGEX_AFTER_KW.has(word)) {
          canStartRegex = true;
          isExprPrefix = true;
          afterArrow = false;
          lastWord = word === 'await' && lastWord === 'for' ? 'for' : word;
          lastWasDot = false;
          continue;
        }
      }
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      lastWord = lastWasDot ? '' : word;
      lastWasDot = false;
      continue;
    }
    canStartRegex = true;
    isExprPrefix = true;
    afterArrow = false;
    afterJumpKw = false;
    declHeaderPending = false;
    fnExprPending = false;
    lastWord = '';
    lastWasDot = false;
    i++;
  }
  return n;
}

/** Skips a `(...)` JS parameter/argument group starting at `(` at `start`, returning index after matching `)` or `-1`. */
function skipBalancedJsParens(text: string, start: number): number {
  const n = text.length;
  if (start >= n || text.charCodeAt(start) !== 40) return -1;
  let depth = 1;
  let i = start + 1;
  let canStartRegex = true;
  let lastWasDot = false;
  while (i < n && depth > 0) {
    const c = text.charCodeAt(i);
    if (isHtmlSpace(c) || c === 160) {
      i++;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 47) {
      const nl = text.indexOf('\n', i + 2);
      if (nl < 0) return -1;
      i = nl + 1;
      continue;
    }
    if (c === 47 && text.charCodeAt(i + 1) === 42) {
      const ce = text.indexOf('*/', i + 2);
      if (ce < 0) return -1;
      i = ce + 2;
      continue;
    }
    if (c === 34 || c === 39) {
      const lit = readSimpleStringLiteral(text, i);
      if (!lit) return -1;
      i = lit.end;
      canStartRegex = false;
      lastWasDot = false;
      continue;
    }
    if (c === 96) {
      i++;
      while (i < n) {
        const tc = text.charCodeAt(i);
        if (tc === 92) {
          i += 2;
          continue;
        }
        if (tc === 96) {
          i++;
          break;
        }
        if (tc === 36 && text.charCodeAt(i + 1) === 123) {
          i = skipBalancedJsBraces(text, i + 1);
          continue;
        }
        i++;
      }
      canStartRegex = false;
      lastWasDot = false;
      continue;
    }
    if (c === 123) {
      i = skipBalancedJsBraces(text, i);
      canStartRegex = false;
      lastWasDot = false;
      continue;
    }
    if (c === 47) {
      if (canStartRegex) {
        const reEnd = scanJsRegexLiteral(text, i);
        if (reEnd > i) {
          i = reEnd;
          canStartRegex = false;
          lastWasDot = false;
          continue;
        }
      }
      canStartRegex = true;
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 40) {
      depth++;
      canStartRegex = true;
      lastWasDot = false;
      i++;
      continue;
    }
    if (c === 41) {
      depth--;
      i++;
      if (depth === 0) return i;
      canStartRegex = false;
      lastWasDot = false;
      continue;
    }
    if (c === 46) {
      canStartRegex = false;
      lastWasDot = true;
      i++;
      continue;
    }
    if (c >= 48 && c <= 57) {
      i++;
      while (i < n && (isJsIdentCharAt(text, i) || text.charCodeAt(i) === 46)) i++;
      canStartRegex = false;
      lastWasDot = false;
      continue;
    }
    if (isJsIdentCharAt(text, i)) {
      const ws = i;
      i++;
      while (i < n && isJsIdentCharAt(text, i)) i++;
      const word = text.slice(ws, i);
      canStartRegex = !lastWasDot && REGEX_AFTER_KW.has(word);
      lastWasDot = false;
      continue;
    }
    canStartRegex = true;
    lastWasDot = false;
    i++;
  }
  return -1;
}

interface ParaCodeSpanMatcher {
  start: number;
  bound: number;
  allRuns: { start: number; end: number; len: number }[];
  byLen: Map<number, number[]>;
  ptr: Map<number, number>;
  tagEvents: { pos: number; balBefore: number }[];
  firstDropAt: Int32Array;
  evPtr: number;
}

/** Pre-indexes backtick runs and JSX/HTML close-tag drops over `[start, bound)` in `O(bound - start)` time. */
function buildParaCodeSpanMatcher(
  doc: string,
  start: number,
  bound: number,
  initialDepth: number,
  offsetBase = 0,
): ParaCodeSpanMatcher {
  const allRuns: { start: number; end: number; len: number }[] = [];
  const byLen = new Map<number, number[]>();
  const tagEvents: { pos: number; balBefore: number }[] = [];

  let rScan = start;
  while (rScan < bound) {
    if (doc.charCodeAt(rScan) === 96) {
      let end = rScan + 1;
      while (end < bound && doc.charCodeAt(end) === 96) end++;
      const len = end - rScan;
      const rIdx = allRuns.length;
      allRuns.push({ start: offsetBase + rScan, end: offsetBase + end, len });
      let list = byLen.get(len);
      if (!list) {
        list = [];
        byLen.set(len, list);
      }
      list.push(rIdx);
      rScan = end;
    } else {
      rScan++;
    }
  }

  let bal = initialDepth;
  if (allRuns.length > 0) {
    let pIdx = start;
    while (pIdx < bound) {
      const ch = doc.charCodeAt(pIdx);
      if (ch === 92 && pIdx + 1 < bound && isAsciiPunct(doc.charCodeAt(pIdx + 1))) {
        pIdx += 2;
        continue;
      }
      if (ch === 123) {
        pIdx = Math.min(bound, skipBalancedJsBraces(doc, pIdx));
        continue;
      }
      if (ch === 60) {
        if (doc.startsWith('<!--', pIdx)) {
          const cEnd = findHtmlCommentEnd(doc, pIdx);
          pIdx = cEnd < 0 || cEnd > bound ? bound : cEnd;
          continue;
        }
        const afterClose = scanMdxCloseTagEnd(doc, pIdx, bound);
        if (afterClose > 0) {
          tagEvents.push({ pos: offsetBase + pIdx, balBefore: bal });
          bal--;
          pIdx = afterClose;
          continue;
        }
        const parsed = scanJsxOrHtmlStartTag(doc, pIdx);
        if (parsed && parsed.end <= bound) {
          if (!parsed.selfClosing && !VOID_HTML_TAGS.has(parsed.tagLower)) {
            tagEvents.push({ pos: offsetBase + pIdx, balBefore: bal });
            bal++;
          }
          pIdx = parsed.end;
          continue;
        }
      }
      pIdx++;
    }
  }

  const firstDropAt = new Int32Array(tagEvents.length);
  const minStack: { balAfter: number; pos: number }[] = [];
  const absBound = offsetBase + bound;
  for (let e = tagEvents.length - 1; e >= 0; e--) {
    const ev = tagEvents[e]!;
    const nextBal = e + 1 < tagEvents.length ? tagEvents[e + 1]!.balBefore : bal;
    while (minStack.length > 0 && minStack[minStack.length - 1]!.balAfter >= nextBal)
      minStack.pop();
    minStack.push({ balAfter: nextBal, pos: ev.pos });
    let lo = 0;
    let hi = minStack.length - 1;
    let ans = absBound;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (minStack[mid]!.balAfter < ev.balBefore) {
        ans = minStack[mid]!.pos;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    firstDropAt[e] = ans;
  }

  return {
    start: offsetBase + start,
    bound: absBound,
    allRuns,
    byLen,
    ptr: new Map(),
    tagEvents,
    firstDropAt,
    evPtr: 0,
  };
}

function matchParaCodeSpan(
  matcher: ParaCodeSpanMatcher,
  openStart: number,
  openEnd: number,
  openTagDepth: number,
): number {
  const openLen = openEnd - openStart;
  const list = matcher.byLen.get(openLen);
  if (!list) return -1;
  let p = matcher.ptr.get(openLen) ?? 0;
  while (p < list.length && matcher.allRuns[list[p]!]!.start < openEnd) p++;
  matcher.ptr.set(openLen, p);
  if (p >= list.length) return -1;
  const close = matcher.allRuns[list[p]!]!;
  if (openTagDepth > 0) {
    while (
      matcher.evPtr < matcher.tagEvents.length &&
      matcher.tagEvents[matcher.evPtr]!.pos < openEnd
    ) {
      matcher.evPtr++;
    }
    if (
      matcher.evPtr < matcher.tagEvents.length &&
      (matcher.firstDropAt[matcher.evPtr] as number) < close.start
    ) {
      return -1;
    }
  }
  matcher.ptr.set(openLen, p + 1);
  return close.end;
}

const ESM_LINE = /^[ \t]*(?:import|export)(?:[\s*{/'"`]|$)/;
const ANY_OPEN_FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const ANY_CLOSE_FENCE = /^([ \t]*)(`{3,}|~{3,})[ \t]*$/;
const CONTINUES_STMT =
  /(?:[=,+*?:&|({[\-.]|=>|\b(?:import|export|from|as|default|type|const|let|var|function|class|interface|async|await|return|new|typeof|void|delete|in|of|extends|implements))\s*$/;
const NEXT_LINE_CONTINUES_ESM =
  /^[ \t]*(?:from\b|as\b|with\b|assert\b|[,.;?|[({+\-`]|=>|\/\*|\/\/)/;

function isThematicBreakLine(trimmed: string): boolean {
  return /^(?:-[ \t]*-[ \t]*-[- \t]*|\*[ \t]*\*[ \t]*\*[* \t]*|_[ \t]*_[ \t]*_[_ \t]*)$/.test(
    trimmed,
  );
}

type MdxContainerEntry =
  | { kind: 'bq' }
  | { kind: 'list'; childOffset: number; emptyOpening: boolean };

interface MdxLineContainerParse {
  matchedCount: number;
  containers: MdxContainerEntry[];
  openedCount: number;
  interruptedPara: boolean;
  rest: string;
  prefixCharLen: number;
  bqGtIndices: number[];
}

function peekLineWs(
  line: string,
  idx: number,
  col: number,
  remSpaces: number,
): { wsCols: number; afterWsIdx: number } {
  let cur = col + remSpaces;
  let p = idx;
  while (p < line.length) {
    const ch = line.charCodeAt(p);
    if (ch === 32) {
      cur++;
      p++;
    } else if (ch === 9) {
      cur += 4 - (cur % 4);
      p++;
    } else {
      break;
    }
  }
  return { wsCols: cur - col, afterWsIdx: p };
}

function matchMdxContainers(
  line: string,
  prevContainers: readonly MdxContainerEntry[],
): {
  matchedCount: number;
  idx: number;
  col: number;
  remSpaces: number;
  bqGtIndices: number[];
  isBlankRest: boolean;
} {
  let idx = 0;
  let col = 0;
  let remSpaces = 0;
  let matchedCount = 0;
  const bqGtIndices: number[] = [];

  const consumeWs = (wantCols: number): void => {
    const targetCol = col + wantCols;
    if (wantCols <= remSpaces) {
      col = targetCol;
      remSpaces -= wantCols;
      return;
    }
    let cur = col + remSpaces;
    remSpaces = 0;
    while (cur < targetCol && idx < line.length) {
      const ch = line.charCodeAt(idx);
      const next = ch === 9 ? cur + (4 - (cur % 4)) : cur + 1;
      idx++;
      if (next > targetCol) {
        remSpaces = next - targetCol;
        cur = targetCol;
        break;
      }
      cur = next;
    }
    col = targetCol;
  };

  for (let ci = 0; ci < prevContainers.length; ci++) {
    const entry = prevContainers[ci]!;
    const { wsCols, afterWsIdx } = peekLineWs(line, idx, col, remSpaces);
    if (entry.kind === 'bq') {
      if (afterWsIdx < line.length && line.charCodeAt(afterWsIdx) === 62) {
        consumeWs(wsCols);
        bqGtIndices.push(idx);
        idx++;
        col++;
        const afterGt = peekLineWs(line, idx, col, remSpaces);
        if (afterGt.wsCols >= 1) consumeWs(1);
        matchedCount++;
      } else {
        break;
      }
    } else {
      if (afterWsIdx === line.length) {
        if (entry.emptyOpening) break;
        idx = line.length;
        remSpaces = 0;
        matchedCount++;
      } else if (wsCols >= entry.childOffset) {
        consumeWs(entry.childOffset);
        matchedCount++;
      } else {
        break;
      }
    }
  }

  const tail = peekLineWs(line, idx, col, remSpaces);
  return {
    matchedCount,
    idx,
    col,
    remSpaces,
    bqGtIndices,
    isBlankRest: tail.afterWsIdx === line.length,
  };
}

function parseMdxLineContainers(
  line: string,
  prevContainers: readonly MdxContainerEntry[],
  inPara: boolean,
): MdxLineContainerParse {
  const matched = matchMdxContainers(line, prevContainers);
  let { idx, col, remSpaces } = matched;
  const { matchedCount, bqGtIndices } = matched;

  if (matched.isBlankRest) {
    const kept = prevContainers
      .slice(0, matchedCount)
      .map((c): MdxContainerEntry => (c.kind === 'list' ? { ...c, emptyOpening: false } : c));
    return {
      matchedCount,
      containers: kept,
      openedCount: 0,
      interruptedPara: true,
      rest: '',
      prefixCharLen: line.length,
      bqGtIndices,
    };
  }

  const consumeWs = (wantCols: number): void => {
    const targetCol = col + wantCols;
    if (wantCols <= remSpaces) {
      col = targetCol;
      remSpaces -= wantCols;
      return;
    }
    let cur = col + remSpaces;
    remSpaces = 0;
    while (cur < targetCol && idx < line.length) {
      const ch = line.charCodeAt(idx);
      const next = ch === 9 ? cur + (4 - (cur % 4)) : cur + 1;
      idx++;
      if (next > targetCol) {
        remSpaces = next - targetCol;
        cur = targetCol;
        break;
      }
      cur = next;
    }
    col = targetCol;
  };

  const closingOpenList =
    matchedCount < prevContainers.length && prevContainers[matchedCount]!.kind === 'list';
  let inParaGate = inPara && !closingOpenList;
  const opened: MdxContainerEntry[] = [];

  while (opened.length < 64) {
    const { wsCols, afterWsIdx } = peekLineWs(line, idx, col, remSpaces);
    if (afterWsIdx >= line.length) break;
    const ch = line.charCodeAt(afterWsIdx);
    if (ch === 62) {
      consumeWs(wsCols);
      bqGtIndices.push(idx);
      idx++;
      col++;
      const afterGt = peekLineWs(line, idx, col, remSpaces);
      if (afterGt.wsCols >= 1) consumeWs(1);
      opened.push({ kind: 'bq' });
      inParaGate = false;
      if (afterGt.afterWsIdx === line.length) {
        idx = line.length;
        remSpaces = 0;
        break;
      }
      continue;
    }
    if (isThematicBreakLine(line.slice(afterWsIdx).trimEnd())) break;
    let mLen = 0;
    let isOrd = false;
    let startOne = false;
    if (ch === 45 || ch === 42 || ch === 43) {
      mLen = 1;
    } else if (ch >= 48 && ch <= 57) {
      let dEnd = afterWsIdx + 1;
      while (
        dEnd < line.length &&
        dEnd - afterWsIdx < 9 &&
        line.charCodeAt(dEnd) >= 48 &&
        line.charCodeAt(dEnd) <= 57
      ) {
        dEnd++;
      }
      if (dEnd < line.length && (line.charCodeAt(dEnd) === 46 || line.charCodeAt(dEnd) === 41)) {
        mLen = dEnd - afterWsIdx + 1;
        isOrd = true;
        startOne = /^0*1[.)]$/.test(line.slice(afterWsIdx, dEnd + 1));
      }
    }
    const afterMarkerIdx = afterWsIdx + mLen;
    if (
      mLen === 0 ||
      (afterMarkerIdx < line.length &&
        line.charCodeAt(afterMarkerIdx) !== 32 &&
        line.charCodeAt(afterMarkerIdx) !== 9)
    ) {
      break;
    }
    const hasContent = /\S/.test(line.slice(afterMarkerIdx));
    if (inParaGate && !(hasContent && (!isOrd || startOne))) break;

    const markerIndent = wsCols;
    consumeWs(wsCols);
    idx += mLen;
    col += mLen;
    const post = peekLineWs(line, idx, col, remSpaces);
    if (post.afterWsIdx === line.length) {
      idx = line.length;
      remSpaces = 0;
      opened.push({ kind: 'list', childOffset: markerIndent + mLen + 1, emptyOpening: true });
      break;
    }
    if (post.wsCols > 4) {
      consumeWs(1);
      opened.push({ kind: 'list', childOffset: markerIndent + mLen + 1, emptyOpening: false });
    } else {
      consumeWs(post.wsCols);
      opened.push({
        kind: 'list',
        childOffset: markerIndent + mLen + post.wsCols,
        emptyOpening: false,
      });
    }
    inParaGate = false;
  }

  const rest = (remSpaces > 0 ? ' '.repeat(remSpaces) : '') + line.slice(idx);
  const kept = prevContainers
    .slice(0, matchedCount)
    .map((c): MdxContainerEntry => (c.kind === 'list' ? { ...c, emptyOpening: false } : c));
  return {
    matchedCount,
    containers: [...kept, ...opened],
    openedCount: opened.length,
    interruptedPara: opened.length > 0 || rest.trim() === '',
    rest,
    prefixCharLen: idx,
    bqGtIndices,
  };
}

function esmImportNeedsSpec(stmt: string): boolean {
  const trimmed = stmt.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '').trim();
  if (!trimmed.startsWith('import')) return false;
  if (trimmed.endsWith(';')) return false;
  const afterImport = trimmed.slice(6).trimStart();
  if (afterImport.startsWith('(') || afterImport.startsWith('.')) return false;
  if (/^(['"])[^'"\\\r\n]+\1/.test(afterImport)) return false;
  return !/\bfrom\s*(['"])[^'"\\\r\n]+\1/.test(afterImport);
}

/**
 * Extracts executable JS/JSX slices from an `.mdx` file, or returns `null` when the file is pure
 * Markdown documentation with zero executable code.
 */
function extractMdxExecutable(text: string): { regions: string[]; unclosed: boolean } | null {
  const norm = text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
  const lines = norm.split('\n');
  const lineStarts = new Int32Array(lines.length + 1);
  let acc = 0;
  for (let idx = 0; idx < lines.length; idx++) {
    lineStarts[idx] = acc;
    acc += lines[idx]!.length + 1;
  }
  lineStarts[lines.length] = norm.length;

  const docLen = norm.length;

  const lineIndexAt = (offset: number): number => {
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((lineStarts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };

  const isValidOpenFenceLine = (line: string): { ch: string; len: number } | null => {
    const open = ANY_OPEN_FENCE.exec(line);
    if (!open) return null;
    const fence = open[2]!;
    const ch = fence[0]!;
    const info = open[3]!;
    if (ch === '`' && info.includes('`')) return null;
    return { ch, len: fence.length };
  };

  const findFenceClose = (
    openIdx: number,
    openRest: string,
    fenceContainers: readonly MdxContainerEntry[],
  ): { closeIdx: number; innerLines: string[] } | null => {
    const f = isValidOpenFenceLine(openRest);
    if (!f) return null;
    const innerLines: string[] = [];
    for (let k = openIdx + 1; k < lines.length; k++) {
      const kl = lines[k]!;
      if (fenceContainers.length === 0) {
        const cm = ANY_CLOSE_FENCE.exec(kl);
        if (cm && cm[2]![0] === f.ch && cm[2]!.length >= f.len) {
          return { closeIdx: k, innerLines };
        }
        innerLines.push(kl);
        continue;
      }
      const m = matchMdxContainers(kl, fenceContainers);
      if (m.matchedCount < fenceContainers.length) return { closeIdx: k - 1, innerLines };
      if (m.isBlankRest) {
        innerLines.push('');
        continue;
      }
      const rem = (m.remSpaces > 0 ? ' '.repeat(m.remSpaces) : '') + kl.slice(m.idx);
      const cm = ANY_CLOSE_FENCE.exec(rem);
      if (cm && cm[2]![0] === f.ch && cm[2]!.length >= f.len) {
        return { closeIdx: k, innerLines };
      }
      innerLines.push(rem);
    }
    return null;
  };

  const maskContinuationBqSlice = (
    startOffset: number,
    endOffset: number,
    fromLineIdx: number,
    activeContainers: readonly MdxContainerEntry[],
  ): string | null => {
    if (!activeContainers.some((c) => c.kind === 'bq')) return null;
    const firstNl = norm.indexOf('\n', startOffset);
    if (firstNl < 0 || firstNl >= endOffset) return null;
    const endLineIdx = lineIndexAt(endOffset - 1);
    const parts: string[] = [norm.slice(startOffset, firstNl)];
    for (let L = fromLineIdx + 1; L <= endLineIdx; L++) {
      const rawLine = lines[L]!;
      const m = matchMdxContainers(rawLine, activeContainers);
      let maskedLine = rawLine;
      if (m.bqGtIndices.length > 0) {
        const chars = rawLine.split('');
        for (const gtIdx of m.bqGtIndices) chars[gtIdx] = ' ';
        maskedLine = chars.join('');
      }
      if (L === endLineIdx) {
        const relEnd = endOffset - (lineStarts[L] as number);
        parts.push('\n' + maskedLine.slice(0, relEnd));
      } else {
        parts.push('\n' + maskedLine);
      }
    }
    return parts.join('');
  };

  const findEsmEndLine = (startIdx: number): number => {
    let li = startIdx;
    const startLine = lines[li]!;
    let stmt = startLine;
    let lastLine = startLine;
    let paren = 0;
    let brack = 0;
    let brace = 0;
    let inBlockCmt = false;
    const tmplBraces: number[] = [];
    let canStartRe = true;
    let isExprPre = false;
    let afterArr = false;
    let afterJump = false;
    let inImpExp = false;
    let declHdr = false;
    let fnEx = false;
    let lastWd = '';
    let lastDot = false;
    const pStack: { afterRegex: boolean; declHeader: boolean; fnExpr: boolean }[] = [];
    const bStack: boolean[] = [];
    const scanEsmDelims = (s: string) => {
      afterJump = false;
      for (let k = 0; k < s.length; k++) {
        if (inBlockCmt) {
          const ce = s.indexOf('*/', k);
          if (ce < 0) return;
          inBlockCmt = false;
          k = ce + 1;
          continue;
        }
        const c = s.charCodeAt(k);
        if (tmplBraces.length > 0 && tmplBraces[tmplBraces.length - 1] === brace) {
          if (c === 92) {
            k++;
            continue;
          }
          if (c === 96) {
            tmplBraces.pop();
            canStartRe = false;
            isExprPre = true;
            afterArr = false;
            afterJump = false;
            declHdr = false;
            fnEx = false;
            lastWd = '';
            lastDot = false;
            continue;
          }
          if (c === 36 && s.charCodeAt(k + 1) === 123) {
            bStack.push(false);
            brace++;
            canStartRe = true;
            isExprPre = true;
            afterArr = false;
            afterJump = false;
            declHdr = false;
            fnEx = false;
            lastWd = '';
            lastDot = false;
            k++;
            continue;
          }
          continue;
        }
        if (isHtmlSpace(c) || c === 160) continue;
        if (c === 47 && s.charCodeAt(k + 1) === 47) return;
        if (c === 47 && s.charCodeAt(k + 1) === 42) {
          inBlockCmt = true;
          k++;
          continue;
        }
        if (c === 34 || c === 39) {
          const q = c;
          k++;
          while (k < s.length && s.charCodeAt(k) !== q) k += s.charCodeAt(k) === 92 ? 2 : 1;
          const endImp = inImpExp && paren === 0 && brace === 0;
          if (endImp) inImpExp = false;
          canStartRe = endImp;
          isExprPre = !endImp;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
          continue;
        }
        if (c === 96) {
          tmplBraces.push(brace);
          continue;
        }
        if (c === 47 && canStartRe) {
          const reEnd = scanJsRegexLiteral(s, k);
          if (reEnd > k) {
            k = reEnd - 1;
            canStartRe = false;
            isExprPre = true;
            afterArr = false;
            afterJump = false;
            declHdr = false;
            fnEx = false;
            lastWd = '';
            lastDot = false;
            continue;
          }
        }
        if (c === 61 && s.charCodeAt(k + 1) === 62) {
          canStartRe = true;
          isExprPre = true;
          afterArr = true;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
          k++;
          continue;
        }
        if (c === 59) {
          canStartRe = true;
          isExprPre = false;
          afterArr = false;
          afterJump = false;
          inImpExp = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
        } else if (c === 40) {
          pStack.push({
            afterRegex: !lastDot && PAREN_REGEX_KW.has(lastWd),
            declHeader: declHdr,
            fnExpr: fnEx,
          });
          paren++;
          canStartRe = true;
          isExprPre = true;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
        } else if (c === 41) {
          if (paren > 0) paren--;
          const pt = pStack.pop();
          const endImp = inImpExp && paren === 0 && brace === 0;
          if (endImp) inImpExp = false;
          canStartRe = endImp || (pt ? pt.afterRegex : false);
          isExprPre = false;
          declHdr = pt ? pt.declHeader : false;
          fnEx = pt ? pt.fnExpr : false;
          afterArr = false;
          afterJump = false;
          lastWd = '';
          lastDot = false;
        } else if (c === 91) {
          brack++;
          canStartRe = true;
          isExprPre = true;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
        } else if (c === 93) {
          if (brack > 0) brack--;
          canStartRe = false;
          isExprPre = true;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
        } else if (c === 123) {
          const isObj: boolean =
            canStartRe && isExprPre && !afterArr && !declHdr && !fnEx && !inImpExp;
          const afterRe: boolean = (!isObj && !fnEx) || declHdr || inImpExp;
          bStack.push(afterRe);
          brace++;
          canStartRe = true;
          isExprPre = isObj;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
        } else if (c === 125) {
          if (brace > 0) brace--;
          const afterRe = bStack.pop() ?? true;
          canStartRe = afterRe;
          isExprPre = !afterRe;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
        } else if (c === 46) {
          canStartRe = false;
          isExprPre = true;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = true;
        } else if (isJsIdentCharAt(s, k)) {
          const ws = k;
          while (k + 1 < s.length && isJsIdentCharAt(s, k + 1)) k++;
          const wd = s.slice(ws, k + 1);
          if (!lastDot) {
            if (afterJump) {
              canStartRe = true;
              isExprPre = false;
              afterJump = false;
              afterArr = false;
              lastWd = '';
              lastDot = false;
              continue;
            }
            if (wd === 'import' || wd === 'export') {
              if (isImportExportClauseStart(s, k + 1, wd)) inImpExp = true;
              if (!canStartRe) isExprPre = false;
              canStartRe = true;
              afterArr = false;
              lastWd = wd;
              lastDot = false;
              continue;
            }
            if (wd === 'async' || wd === 'declare') {
              if (!canStartRe) isExprPre = false;
              canStartRe = true;
              afterArr = false;
              lastWd = wd;
              lastDot = false;
              continue;
            }
            if (
              wd === 'function' ||
              wd === 'class' ||
              wd === 'interface' ||
              wd === 'enum' ||
              wd === 'namespace'
            ) {
              const isDecl =
                wd === 'interface' ||
                wd === 'enum' ||
                wd === 'namespace' ||
                !isExprPre ||
                !canStartRe;
              declHdr = isDecl;
              fnEx = !isDecl;
              canStartRe = false;
              isExprPre = false;
              afterArr = false;
              lastWd = wd;
              lastDot = false;
              continue;
            }
            if (declHdr || fnEx) {
              canStartRe = wd === 'extends';
              isExprPre = wd === 'extends';
              afterArr = false;
              lastWd = wd;
              lastDot = false;
              continue;
            }
            if (
              wd === 'else' ||
              wd === 'do' ||
              wd === 'try' ||
              wd === 'finally' ||
              wd === 'catch' ||
              wd === 'static' ||
              wd === 'default' ||
              wd === 'break' ||
              wd === 'continue' ||
              wd === 'debugger'
            ) {
              canStartRe =
                wd === 'else' ||
                wd === 'do' ||
                wd === 'default' ||
                wd === 'break' ||
                wd === 'continue' ||
                wd === 'debugger';
              isExprPre = wd === 'default';
              afterJump = wd === 'break' || wd === 'continue';
              afterArr = false;
              lastWd = wd;
              lastDot = false;
              continue;
            }
            if (REGEX_AFTER_KW.has(wd)) {
              canStartRe = true;
              isExprPre = true;
              afterArr = false;
              lastWd = wd === 'await' && lastWd === 'for' ? 'for' : wd;
              lastDot = false;
              continue;
            }
          }
          canStartRe = false;
          isExprPre = true;
          afterArr = false;
          afterJump = false;
          lastWd = lastDot ? '' : wd;
          lastDot = false;
        } else {
          canStartRe = true;
          isExprPre = true;
          afterArr = false;
          afterJump = false;
          declHdr = false;
          fnEx = false;
          lastWd = '';
          lastDot = false;
        }
      }
    };
    scanEsmDelims(startLine);
    while (li + 1 < lines.length) {
      const nextLine = lines[li + 1]!;
      const openDelim = paren > 0 || brack > 0 || brace > 0 || inBlockCmt || tmplBraces.length > 0;
      if (!openDelim && nextLine.trim() === '') break;
      const strippedLast = lastLine
        .replace(/\/\*.*?\*\//g, ' ')
        .replace(/\/\/.*$/, '')
        .trimEnd();
      const needsSpec = esmImportNeedsSpec(stmt);
      const continues =
        openDelim ||
        needsSpec ||
        CONTINUES_STMT.test(strippedLast.slice(-120)) ||
        (!strippedLast.endsWith(';') && NEXT_LINE_CONTINUES_ESM.test(nextLine));
      if (!continues) break;
      li++;
      lastLine = nextLine;
      stmt += `\n${nextLine}`;
      scanEsmDelims(nextLine);
    }
    return li;
  };

  const classifySingleLineFlowInterrupt = (
    trimmed: string,
  ): 'interrupt' | 'inline' | 'need-multiline' => {
    const len = trimmed.length;
    if (len === 0) return 'inline';
    const c0 = trimmed.charCodeAt(0);
    if (c0 === 123) {
      const bEnd = skipBalancedJsBraces(trimmed, 0);
      if (bEnd <= len && trimmed.charCodeAt(bEnd - 1) === 125) {
        let p = bEnd;
        while (p < len && (trimmed.charCodeAt(p) === 32 || trimmed.charCodeAt(p) === 9)) p++;
        return p >= len ? 'interrupt' : 'inline';
      }
      return 'need-multiline';
    }
    if (c0 !== 60) return 'inline';
    let p = 0;
    let count = 0;
    while (p < len) {
      while (p < len && (trimmed.charCodeAt(p) === 32 || trimmed.charCodeAt(p) === 9)) p++;
      if (p >= len) return count > 0 ? 'interrupt' : 'inline';
      const ch = trimmed.charCodeAt(p);
      if (ch !== 60) return 'inline';
      if (trimmed.startsWith('<!--', p)) {
        const cEnd = findHtmlCommentEnd(trimmed, p);
        if (cEnd < 0) return 'interrupt';
        p = cEnd;
        count++;
        continue;
      }
      const afterClose = scanMdxCloseTagEnd(trimmed, p, len);
      if (afterClose > 0) {
        p = afterClose;
        count++;
        continue;
      }
      const openTag = scanJsxOrHtmlStartTag(trimmed, p);
      if (openTag) {
        p = openTag.end;
        count++;
        continue;
      }
      if (p + 1 >= len) return 'inline';
      if (trimmed.charCodeAt(p + 1) === 47) {
        return p + 2 >= len ||
          trimmed.charCodeAt(p + 2) === 62 ||
          jsxTagStartStepAt(trimmed, p + 2) > 0
          ? 'need-multiline'
          : 'inline';
      }
      return jsxTagStartStepAt(trimmed, p + 1) > 0 ? 'need-multiline' : 'inline';
    }
    return count > 0 ? 'interrupt' : 'inline';
  };

  const isMdxFlowBlockInterruptAt = (
    lineIdx: number,
    ln: string,
    rest: string,
    activeContainers: readonly MdxContainerEntry[],
    state?: { noGtAfter: boolean },
  ): boolean => {
    const trimmed = rest.trimStart();
    if (trimmed.length === 0) return true;
    const c0 = trimmed.charCodeAt(0);
    if (c0 !== 60 && c0 !== 123) return false;
    const single = classifySingleLineFlowInterrupt(trimmed);
    if (single === 'interrupt') return true;
    if (single === 'inline') return false;

    if (c0 === 60 && state?.noGtAfter) return false;
    const startDocPos = (lineStarts[lineIdx] as number) + (ln.length - trimmed.length);
    if (c0 === 60 && norm.indexOf('>', startDocPos) < 0) {
      if (state) state.noGtAfter = true;
      return false;
    }

    const masked = maskContinuationBqSlice(startDocPos, docLen, lineIdx, activeContainers);
    const doc = masked ?? norm;
    let p = masked !== null ? 0 : startDocPos;
    const len = doc.length;
    if (c0 === 123) {
      const bEnd = skipBalancedJsBraces(doc, p);
      if (bEnd >= len && doc.charCodeAt(len - 1) !== 125) return true;
      p = bEnd;
      while (p < len && (doc.charCodeAt(p) === 32 || doc.charCodeAt(p) === 9)) p++;
      return p >= len || doc.charCodeAt(p) === 10;
    }
    let count = 0;
    while (p < len) {
      while (p < len && (doc.charCodeAt(p) === 32 || doc.charCodeAt(p) === 9)) p++;
      if (p >= len || doc.charCodeAt(p) === 10) return count > 0;
      const ch = doc.charCodeAt(p);
      if (ch !== 60) return false;
      if (doc.startsWith('<!--', p)) {
        const cEnd = findHtmlCommentEnd(doc, p);
        if (cEnd < 0) return true;
        p = cEnd;
        count++;
        continue;
      }
      const afterClose = scanMdxCloseTagEnd(doc, p, len);
      if (afterClose > 0) {
        p = afterClose;
        count++;
        continue;
      }
      const openTag = scanJsxOrHtmlStartTag(doc, p);
      if (openTag) {
        p = openTag.end;
        count++;
        continue;
      }
      return false;
    }
    return count > 0;
  };

  const computeParaBound = (
    fromLineIdx: number,
    startContainers: readonly MdxContainerEntry[],
  ): number => {
    if (fromLineIdx === singleBlockLine) {
      return Math.min(norm.length, (lineStarts[fromLineIdx + 1] as number) - 1);
    }
    const flowState = { noGtAfter: false };
    for (let L = fromLineIdx + 1; L < lines.length; L++) {
      const ln = lines[L]!;
      const lp = parseMdxLineContainers(ln, startContainers, true);
      if (lp.interruptedPara) return (lineStarts[L] as number) - 1;
      const rest = lp.rest;
      if (isValidOpenFenceLine(rest) !== null) return (lineStarts[L] as number) - 1;
      if (isMdxFlowBlockInterruptAt(L, ln, rest, startContainers, flowState)) {
        return (lineStarts[L] as number) - 1;
      }
      const trimmed = rest.trimStart();
      if (
        /^#{1,6}(?:[ \t]|$)/.test(trimmed) ||
        isThematicBreakLine(trimmed) ||
        (lp.matchedCount === startContainers.length && /^(?:=+|-+)[ \t]*$/.test(trimmed))
      ) {
        return (lineStarts[L] as number) - 1;
      }
    }
    return norm.length;
  };

  let containers: MdxContainerEntry[] = [];
  const fenceLineMask = new Uint8Array(lines.length);
  const strippedBlocks: string[] = [];
  const esmStmts: string[] = [];
  const outsideChunks: string[] = [];
  let openTagDepth = 0;
  let inParagraph = false;
  let singleBlockLine = -1;
  let paraMatcher: ParaCodeSpanMatcher | null = null;

  let pos = 0;
  let curLine = 0;
  let atLineStart = true;

  while (pos < docLen || (atLineStart && curLine < lines.length)) {
    if (atLineStart && curLine < lines.length) {
      atLineStart = false;
      const ln = lines[curLine]!;
      const lp = parseMdxLineContainers(ln, containers, inParagraph);
      if (lp.rest.trim() === '') {
        openTagDepth = 0;
        containers = lp.containers;
        inParagraph = false;
        paraMatcher = null;
        if (curLine + 1 < lines.length) {
          outsideChunks.push('\n');
          curLine++;
          pos = lineStarts[curLine] as number;
          atLineStart = true;
          continue;
        }
        break;
      }
      if (lp.interruptedPara) {
        openTagDepth = 0;
        containers = lp.containers;
        inParagraph = false;
        paraMatcher = null;
      } else if (!inParagraph) {
        containers = lp.containers;
      }
      const rest = lp.rest;
      const fence = findFenceClose(curLine, rest, lp.containers);
      if (fence) {
        for (let fIdx = curLine; fIdx <= fence.closeIdx; fIdx++) fenceLineMask[fIdx] = 1;
        strippedBlocks.push(fence.innerLines.join('\n'));
        containers = lp.containers;
        openTagDepth = 0;
        inParagraph = false;
        paraMatcher = null;
        if (fence.closeIdx + 1 < lines.length) {
          outsideChunks.push('\n');
          curLine = fence.closeIdx + 1;
          pos = lineStarts[curLine] as number;
          atLineStart = true;
          continue;
        }
        break;
      }
      if (isValidOpenFenceLine(rest) !== null) {
        if (curLine + 1 < lines.length) {
          outsideChunks.push('\n' + lines.slice(curLine + 1).join('\n'));
        }
        break;
      }
      if (!inParagraph && openTagDepth === 0 && lp.containers.length === 0 && ESM_LINE.test(ln)) {
        const esmEnd = findEsmEndLine(curLine);
        const esmText = lines.slice(curLine, esmEnd + 1).join('\n');
        esmStmts.push(esmText);
        outsideChunks.push(esmText);
        openTagDepth = 0;
        inParagraph = false;
        paraMatcher = null;
        if (esmEnd + 1 < lines.length) {
          outsideChunks.push('\n');
          curLine = esmEnd + 1;
          pos = lineStarts[curLine] as number;
          atLineStart = true;
          continue;
        }
        break;
      }
      if (!inParagraph && openTagDepth === 0 && lp.containers.length > 0 && ESM_LINE.test(rest)) {
        esmStmts.push(rest);
        outsideChunks.push(rest);
        paraMatcher = null;
        if (curLine + 1 < lines.length) {
          outsideChunks.push('\n');
          curLine++;
          pos = lineStarts[curLine] as number;
          atLineStart = true;
          continue;
        }
        break;
      }
      const trimmed = rest.trimStart();
      if (
        /^#{1,6}(?:[ \t]|$)/.test(trimmed) ||
        isThematicBreakLine(trimmed) ||
        (inParagraph && lp.matchedCount === containers.length && /^(?:=+|-+)[ \t]*$/.test(trimmed))
      ) {
        singleBlockLine = curLine;
        containers = lp.containers;
        inParagraph = false;
        paraMatcher = null;
      } else if (inParagraph && isMdxFlowBlockInterruptAt(curLine, ln, rest, lp.containers)) {
        containers = lp.containers;
        inParagraph = false;
        paraMatcher = null;
      }
      if (lp.prefixCharLen > 0) {
        outsideChunks.push(' '.repeat(lp.prefixCharLen));
        pos += lp.prefixCharLen;
      }
    }

    if (pos >= docLen) break;
    const c = norm.charCodeAt(pos);
    if (c === 10) {
      if (curLine === singleBlockLine) inParagraph = false;
      outsideChunks.push('\n');
      pos++;
      curLine++;
      atLineStart = true;
      continue;
    }
    if (c === 92 && pos + 1 < docLen && isAsciiPunct(norm.charCodeAt(pos + 1))) {
      if (curLine !== singleBlockLine) inParagraph = true;
      const nx = norm.charCodeAt(pos + 1);
      if (nx === 123 || nx === 125 || nx === 60 || nx === 62 || nx === 92 || nx === 96) {
        outsideChunks.push('  ');
      } else {
        outsideChunks.push(norm.slice(pos, pos + 2));
      }
      pos += 2;
      continue;
    }
    if (c === 123) {
      const curLineEnd = Math.min(docLen, (lineStarts[curLine + 1] as number) - 1);
      const sameLineEnd =
        pos < curLineEnd ? skipBalancedJsBraces(norm.slice(pos, curLineEnd), 0) : curLineEnd - pos;
      let end: number;
      if (pos + sameLineEnd < curLineEnd) {
        end = pos + sameLineEnd;
        outsideChunks.push(norm.slice(pos, end));
      } else {
        const masked = maskContinuationBqSlice(pos, docLen, curLine, containers);
        if (masked !== null) {
          const relEnd = skipBalancedJsBraces(masked, 0);
          end = pos + relEnd;
          outsideChunks.push(masked.slice(0, relEnd));
        } else {
          end = skipBalancedJsBraces(norm, pos);
          outsideChunks.push(norm.slice(pos, end));
        }
      }
      pos = end;
      if (pos < docLen) {
        curLine = lineIndexAt(pos);
        if (pos === (lineStarts[curLine] as number)) atLineStart = true;
      }
      continue;
    }
    if (c === 60) {
      if (norm.startsWith('<!--', pos)) {
        const cEnd = findHtmlCommentEnd(norm, pos);
        const end = cEnd < 0 ? docLen : cEnd;
        const masked = maskContinuationBqSlice(pos, end, curLine, containers);
        outsideChunks.push(masked ?? norm.slice(pos, end));
        pos = end;
        if (pos < docLen) {
          curLine = lineIndexAt(pos);
          if (pos === (lineStarts[curLine] as number)) atLineStart = true;
        }
        continue;
      }
      const afterClose = scanMdxCloseTagEnd(norm, pos, docLen);
      if (afterClose > 0) {
        if (openTagDepth > 0) openTagDepth--;
        const masked = maskContinuationBqSlice(pos, afterClose, curLine, containers);
        outsideChunks.push(masked ?? norm.slice(pos, afterClose));
        pos = afterClose;
        if (pos < docLen) {
          curLine = lineIndexAt(pos);
          if (pos === (lineStarts[curLine] as number)) atLineStart = true;
        }
        continue;
      }
      const curLineEnd = Math.min(docLen, (lineStarts[curLine + 1] as number) - 1);
      let tag = pos < curLineEnd ? scanJsxOrHtmlStartTag(norm.slice(pos, curLineEnd), 0) : null;
      if (tag) {
        if (!tag.selfClosing && !VOID_HTML_TAGS.has(tag.tagLower)) openTagDepth++;
        const end = pos + tag.end;
        outsideChunks.push(norm.slice(pos, end));
        pos = end;
        if (pos < docLen) {
          curLine = lineIndexAt(pos);
          if (pos === (lineStarts[curLine] as number)) atLineStart = true;
        }
        continue;
      }
      const maskedTagDoc = maskContinuationBqSlice(pos, docLen, curLine, containers);
      tag =
        maskedTagDoc !== null
          ? scanJsxOrHtmlStartTag(maskedTagDoc, 0)
          : scanJsxOrHtmlStartTag(norm, pos);
      if (tag) {
        if (!tag.selfClosing && !VOID_HTML_TAGS.has(tag.tagLower)) openTagDepth++;
        if (maskedTagDoc !== null) {
          outsideChunks.push(maskedTagDoc.slice(0, tag.end));
          pos += tag.end;
        } else {
          outsideChunks.push(norm.slice(pos, tag.end));
          pos = tag.end;
        }
        if (pos < docLen) {
          curLine = lineIndexAt(pos);
          if (pos === (lineStarts[curLine] as number)) atLineStart = true;
        }
        continue;
      }
    }
    if (c === 96) {
      if (curLine !== singleBlockLine) inParagraph = true;
      if (!paraMatcher || pos < paraMatcher.start || pos >= paraMatcher.bound) {
        const bound = computeParaBound(curLine, containers);
        const maskedPara = maskContinuationBqSlice(pos, bound, curLine, containers);
        paraMatcher =
          maskedPara !== null
            ? buildParaCodeSpanMatcher(maskedPara, 0, bound - pos, openTagDepth, pos)
            : buildParaCodeSpanMatcher(norm, pos, bound, openTagDepth, 0);
      }
      let openEnd = pos + 1;
      while (openEnd < paraMatcher.bound && norm.charCodeAt(openEnd) === 96) openEnd++;
      const closeEnd = matchParaCodeSpan(paraMatcher, pos, openEnd, openTagDepth);
      if (closeEnd > 0) {
        const span = norm.slice(pos, closeEnd);
        outsideChunks.push(
          span.includes('\n') ? span.replace(/[^\n]/g, ' ') : ' '.repeat(closeEnd - pos),
        );
        pos = closeEnd;
        if (pos < docLen) {
          curLine = lineIndexAt(pos);
          if (pos === (lineStarts[curLine] as number)) atLineStart = true;
        }
      } else {
        outsideChunks.push(norm.slice(pos, openEnd));
        pos = openEnd;
      }
      continue;
    }

    const plainStart = pos;
    pos++;
    while (pos < docLen) {
      const ch = norm.charCodeAt(pos);
      if (ch === 10 || ch === 92 || ch === 123 || ch === 60 || ch === 96) break;
      pos++;
    }
    const plainSlice = norm.slice(plainStart, pos);
    if (curLine !== singleBlockLine && /\S/.test(plainSlice)) inParagraph = true;
    outsideChunks.push(plainSlice);
  }

  const outside = outsideChunks.join('');
  const html = extractHtmlRegions(outside, 0, false);
  const hasEsm = esmStmts.length > 0;
  const hasBraces = outside.includes('{') || outside.includes('}');
  const jsxComponentRe =
    /<\/?((?:(?:[A-Z_$]|(?![a-z])\p{ID_Start})[\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*)*|[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*)+))(?![:-])/gu;
  const hasJsxTag =
    outside.includes('<') &&
    (jsxComponentRe.test(outside) || outside.includes('<>') || outside.includes('</>'));
  jsxComponentRe.lastIndex = 0;
  const hasHtmlScript = html.unclosed || html.regions.length > 0;

  if (!hasEsm && !hasBraces && !hasJsxTag && !hasHtmlScript) {
    return null;
  }

  const regions: string[] = [...html.regions];
  // If executable MDX contains any multi-line JS/HTML delimiter (`\``, `/*`, `<!--`, line-continuation `\`),
  // include stripped fence bodies too so fake fence markers inside JS strings/comments can never hide calls.
  if (
    strippedBlocks.length > 0 &&
    (outside.includes('`') ||
      outside.includes('/*') ||
      outside.includes('<!--') ||
      /\\[\r\n]/.test(outside))
  ) {
    regions.push(...strippedBlocks);
  }

  // 1. All `{ ... }` JS expressions in `outside`, plus defense-in-depth against early `}` closure on ambiguous `/\}/`.
  const braceSpans: { start: number; end: number; hasSlash: boolean }[] = [];
  let hasUnmatchedCloseBrace = false;
  let p = 0;
  while (p < outside.length) {
    const b = outside.indexOf('{', p);
    const strayClose = outside.indexOf('}', p);
    if (strayClose >= 0 && (b < 0 || strayClose < b)) {
      hasUnmatchedCloseBrace = true;
    }
    if (b < 0) break;
    const end = skipBalancedJsBraces(outside, b);
    const body = outside.slice(
      b + 1,
      end > b + 1 && outside.charCodeAt(end - 1) === 125 ? end - 1 : end,
    );
    regions.push(body);
    braceSpans.push({ start: b, end, hasSlash: body.includes('/') });
    p = end;
  }
  if (hasUnmatchedCloseBrace && braceSpans.length > 0) {
    const firstOpen = braceSpans[0]!.start;
    const lastClose = outside.lastIndexOf('}');
    if (lastClose > firstOpen) {
      regions.push(outside.slice(firstOpen + 1, lastClose));
      const startL = lineIndexAt(Math.min(firstOpen, docLen - 1));
      const endL = lineIndexAt(Math.min(lastClose, docLen - 1));
      const rawFallbackLines: string[] = [];
      for (let L = startL; L <= endL && L < lines.length; L++) {
        if (fenceLineMask[L] === 0) rawFallbackLines.push(lines[L]!);
      }
      if (rawFallbackLines.length > 0) regions.push(rawFallbackLines.join('\n'));
    }
  } else if (braceSpans.length > 1) {
    for (let bi = 0; bi + 1 < braceSpans.length; bi++) {
      const cur = braceSpans[bi]!;
      const nxt = braceSpans[bi + 1]!;
      if (cur.hasSlash) {
        const gap = outside.slice(cur.end, nxt.start);
        if (gap.includes('/')) regions.push(gap);
      }
    }
  }

  // 2. All ESM `import` / `export` statements (multi-line safe).
  for (const stmt of esmStmts) {
    regions.push(stmt);
  }

  // 3. All JSX component tag names (`PascalCase`, `_Comp`, `$Comp`, Unicode `\p{ID_Start}`, and `ns.Comp`).
  for (const m of outside.matchAll(jsxComponentRe)) {
    regions.push(m[1]!);
  }

  return { regions, unclosed: html.unclosed };
}

function skipJsWsAndComments(s: string, from: number): number {
  const n = s.length;
  let i = from;
  while (i < n) {
    while (i < n && (isHtmlSpace(s.charCodeAt(i)) || s.charCodeAt(i) === 160)) i++;
    if (i + 1 < n && s.charCodeAt(i) === 47 && s.charCodeAt(i + 1) === 42) {
      const end = s.indexOf('*/', i + 2);
      if (end < 0) return n;
      i = end + 2;
      continue;
    }
    if (i + 1 < n && s.charCodeAt(i) === 47 && s.charCodeAt(i + 1) === 47) {
      const nl = s.indexOf('\n', i + 2);
      if (nl < 0) return n;
      i = nl + 1;
      continue;
    }
    break;
  }
  return i;
}

const JS_SINGLE_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  '0': '\0',
  "'": "'",
  '"': '"',
  '\\': '\\',
};

function readSimpleStringLiteral(s: string, atPos: number): { value: string; end: number } | null {
  if (atPos >= s.length) return null;
  const q = s.charCodeAt(atPos);
  if (q !== 34 && q !== 39) return null;
  let out = '';
  let chunkStart = atPos + 1;
  let i = atPos + 1;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 10 || c === 13) return null;
    if (c === q) {
      out += s.slice(chunkStart, i);
      return { value: out, end: i + 1 };
    }
    if (c === 92) {
      out += s.slice(chunkStart, i);
      i++;
      if (i >= s.length) return null;
      const esc = s[i]!;
      if (esc === '\n') {
        i++;
        chunkStart = i;
        continue;
      }
      if (esc === '\r') {
        i += s[i + 1] === '\n' ? 2 : 1;
        chunkStart = i;
        continue;
      }
      if (esc === 'x' && /^[0-9a-fA-F]{2}/.test(s.slice(i + 1, i + 3))) {
        out += fromCodePointSafe(Number.parseInt(s.slice(i + 1, i + 3), 16));
        i += 3;
        chunkStart = i;
        continue;
      }
      if (esc === 'u') {
        if (s[i + 1] === '{') {
          const closeBrace = s.indexOf('}', i + 2);
          if (
            closeBrace > i + 2 &&
            closeBrace <= i + 8 &&
            /^[0-9a-fA-F]+$/.test(s.slice(i + 2, closeBrace))
          ) {
            out += fromCodePointSafe(Number.parseInt(s.slice(i + 2, closeBrace), 16));
            i = closeBrace + 1;
            chunkStart = i;
            continue;
          }
          return null;
        }
        if (/^[0-9a-fA-F]{4}/.test(s.slice(i + 1, i + 5))) {
          out += fromCodePointSafe(Number.parseInt(s.slice(i + 1, i + 5), 16));
          i += 5;
          chunkStart = i;
          continue;
        }
        return null;
      }
      out += JS_SINGLE_ESCAPES[esc] ?? esc;
      i++;
      chunkStart = i;
      continue;
    }
    i++;
  }
  return null;
}

function isJsIdentCharAt(s: string, idx: number): boolean {
  if (idx < 0 || idx >= s.length) return false;
  const c = s.charCodeAt(idx);
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36)
    return true;
  if (c < 128) return false;
  if (c >= 0xdc00 && c <= 0xdfff && idx > 0) {
    const prev = s.charCodeAt(idx - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return ID_CONT_CP_RE.test(String.fromCodePoint(s.codePointAt(idx - 1)!));
    }
  }
  return ID_CONT_CP_RE.test(String.fromCodePoint(s.codePointAt(idx)!));
}

/** Scans static ESM `import` and `export ... from` specifiers in `src` with arbitrary comments/newlines in O(N) time. */
function scanEsmSpecifiers(
  src: string,
  namedSpecs: Set<string>,
  wholeSpecs: Set<string>,
  namesSet: Set<string>,
): void {
  const n = src.length;
  let noRescanBefore = 0;
  for (const m of src.matchAll(/(?<![.\w$])(import|export)(?![\w$])/g)) {
    const mStart = m.index ?? 0;
    if (mStart < noRescanBefore) continue;
    const kw = m[1]!;
    let pos = skipJsWsAndComments(src, mStart + kw.length);
    if (pos >= n) continue;
    const ch0 = src.charCodeAt(pos);
    if (ch0 === 40 || ch0 === 46) continue;

    if (kw === 'import') {
      const side = readSimpleStringLiteral(src, pos);
      if (side) {
        namedSpecs.add(side.value);
        noRescanBefore = Math.max(noRescanBefore, side.end);
        continue;
      }
      // Optional `type` modifier (`import type { A } from 'x'`, `import type * as NS from 'x'`, `import type T from 'x'`),
      // excluding `import type from 'x'` and `import type, { A } from 'x'`.
      if (src.startsWith('type', pos) && !isJsIdentCharAt(src, pos + 4)) {
        const afterType = skipJsWsAndComments(src, pos + 4);
        const afterCh = afterType < n ? src.charCodeAt(afterType) : 0;
        const isFromAfterType =
          src.startsWith('from', afterType) && !isJsIdentCharAt(src, afterType + 4);
        if (
          !isFromAfterType &&
          (afterCh === 123 || afterCh === 42 || (afterType < n && isJsIdentCharAt(src, afterType)))
        ) {
          pos = afterType;
        }
      }
      let sawStar = false;
      let sawDefaultIdent = false;
      let sawDefaultInBraces = false;
      let braceDepth = 0;
      let foundSpec: string | null = null;
      while (pos < n) {
        pos = skipJsWsAndComments(src, pos);
        if (pos >= n) break;
        const c = src.charCodeAt(pos);
        if (c === 34 || c === 39) {
          if (braceDepth === 0) break;
          const lit = readSimpleStringLiteral(src, pos);
          if (!lit) break;
          if (lit.value === 'default') sawDefaultInBraces = true;
          else if (lit.value.length <= 200 && namesSet.size < MAX_SCRIPT_NAMES)
            namesSet.add(lit.value);
          pos = lit.end;
          continue;
        }
        if (c === 123) {
          if (braceDepth > 0) break;
          braceDepth = 1;
          pos++;
          continue;
        }
        if (c === 125) {
          if (braceDepth !== 1) break;
          braceDepth = 0;
          pos++;
          continue;
        }
        if (c === 44) {
          pos++;
          continue;
        }
        if (braceDepth === 0 && c === 42) {
          sawStar = true;
          pos++;
          continue;
        }
        if (isJsIdentCharAt(src, pos)) {
          let we = pos + 1;
          while (we < n && isJsIdentCharAt(src, we)) we++;
          const word = src.slice(pos, we);
          if (braceDepth === 0 && (word === 'import' || word === 'export')) break;
          if (braceDepth === 0 && word === 'from') {
            const afterFrom = skipJsWsAndComments(src, we);
            const specLit = readSimpleStringLiteral(src, afterFrom);
            if (specLit) {
              foundSpec = specLit.value;
              pos = specLit.end;
            }
            break;
          }
          if (braceDepth === 0) {
            if (!sawStar && word !== 'as') sawDefaultIdent = true;
          } else if (word === 'default') {
            sawDefaultInBraces = true;
          }
          pos = we;
          continue;
        }
        break;
      }
      noRescanBefore = Math.max(noRescanBefore, pos);
      if (foundSpec !== null) {
        if (sawStar || sawDefaultIdent || sawDefaultInBraces) wholeSpecs.add(foundSpec);
        else namedSpecs.add(foundSpec);
      }
    } else {
      if (src.startsWith('type', pos) && !isJsIdentCharAt(src, pos + 4)) {
        const afterType = skipJsWsAndComments(src, pos + 4);
        if (
          afterType < n &&
          (src.charCodeAt(afterType) === 42 || src.charCodeAt(afterType) === 123)
        ) {
          pos = afterType;
        }
      }
      if (pos >= n) continue;
      if (src.charCodeAt(pos) === 42) {
        pos = skipJsWsAndComments(src, pos + 1);
        if (src.startsWith('as', pos) && !isJsIdentCharAt(src, pos + 2)) {
          pos = skipJsWsAndComments(src, pos + 2);
          const strAlias = readSimpleStringLiteral(src, pos);
          if (strAlias) {
            if (strAlias.value.length <= 200 && namesSet.size < MAX_SCRIPT_NAMES)
              namesSet.add(strAlias.value);
            pos = skipJsWsAndComments(src, strAlias.end);
          } else {
            while (pos < n && isJsIdentCharAt(src, pos)) pos++;
            pos = skipJsWsAndComments(src, pos);
          }
        }
        if (src.startsWith('from', pos) && !isJsIdentCharAt(src, pos + 4)) {
          const specLit = readSimpleStringLiteral(src, skipJsWsAndComments(src, pos + 4));
          if (specLit) {
            wholeSpecs.add(specLit.value);
            pos = specLit.end;
          }
        }
        noRescanBefore = Math.max(noRescanBefore, pos);
      } else if (src.charCodeAt(pos) === 123) {
        let braceDepth = 1;
        pos++;
        let sawDefault = false;
        while (pos < n && braceDepth > 0) {
          pos = skipJsWsAndComments(src, pos);
          if (pos >= n) break;
          const c = src.charCodeAt(pos);
          if (c === 34 || c === 39) {
            const lit = readSimpleStringLiteral(src, pos);
            if (!lit) break;
            if (lit.value === 'default') sawDefault = true;
            else if (lit.value.length <= 200 && namesSet.size < MAX_SCRIPT_NAMES)
              namesSet.add(lit.value);
            pos = lit.end;
            continue;
          }
          if (c === 125) {
            braceDepth = 0;
            pos++;
            break;
          }
          if (c === 44) {
            pos++;
            continue;
          }
          if (isJsIdentCharAt(src, pos)) {
            let we = pos + 1;
            while (we < n && isJsIdentCharAt(src, we)) we++;
            if (src.slice(pos, we) === 'default') sawDefault = true;
            pos = we;
            continue;
          }
          break;
        }
        if (braceDepth === 0) {
          pos = skipJsWsAndComments(src, pos);
          if (src.startsWith('from', pos) && !isJsIdentCharAt(src, pos + 4)) {
            const specLit = readSimpleStringLiteral(src, skipJsWsAndComments(src, pos + 4));
            if (specLit) {
              if (sawDefault) wholeSpecs.add(specLit.value);
              else namedSpecs.add(specLit.value);
              pos = specLit.end;
            }
          }
        }
        noRescanBefore = Math.max(noRescanBefore, pos);
      }
    }
  }
}

function isSafeTimerArrowAfter(s: string, arrowPos: number): boolean {
  if (!s.startsWith('=>', arrowPos)) return false;
  const bodyPos = skipJsWsAndComments(s, arrowPos + 2);
  if (bodyPos >= s.length) return false;
  if (s.charCodeAt(bodyPos) === 123) {
    const afterBody = skipBalancedJsBraces(s, bodyPos, true);
    if (afterBody > s.length || s.charCodeAt(afterBody - 1) !== 125) return false;
    const afterArrow = skipJsWsAndComments(s, afterBody);
    const nextCh = afterArrow < s.length ? s.charCodeAt(afterArrow) : 0;
    return nextCh === 44 || nextCh === 41;
  }
  return true;
}

function isSafeTimerCallbackStart(s: string, afterOpenParen: number): boolean {
  let pos = skipJsWsAndComments(s, afterOpenParen);
  if (pos >= s.length) return false;
  if (s.startsWith('async', pos) && !isJsIdentCharAt(s, pos + 5)) {
    const afterAsync = skipJsWsAndComments(s, pos + 5);
    if (
      !s.slice(pos + 5, afterAsync).includes('\n') &&
      !s.slice(pos + 5, afterAsync).includes('\r')
    ) {
      pos = afterAsync;
      if (pos >= s.length) return false;
    }
  }
  if (s.startsWith('function', pos) && !isJsIdentCharAt(s, pos + 8)) {
    let p = skipJsWsAndComments(s, pos + 8);
    if (p < s.length && s.charCodeAt(p) === 42) p = skipJsWsAndComments(s, p + 1);
    if (p < s.length && isJsIdentCharAt(s, p)) {
      p++;
      while (p < s.length && isJsIdentCharAt(s, p)) p++;
      p = skipJsWsAndComments(s, p);
    }
    const afterParams = skipBalancedJsParens(s, p);
    if (afterParams < 0) return false;
    const bodyStart = skipJsWsAndComments(s, afterParams);
    if (bodyStart >= s.length || s.charCodeAt(bodyStart) !== 123) return false;
    const afterBody = skipBalancedJsBraces(s, bodyStart, true);
    if (afterBody > s.length || s.charCodeAt(afterBody - 1) !== 125) return false;
    const afterFn = skipJsWsAndComments(s, afterBody);
    const nextCh = afterFn < s.length ? s.charCodeAt(afterFn) : 0;
    return nextCh === 44 || nextCh === 41;
  }
  if (s.charCodeAt(pos) === 40) {
    // Reject `/` (division or RegExp literals like `/)=>/`) inside concise timer parameter lists.
    let p = pos + 1;
    let depth = 1;
    const limit = Math.min(s.length, pos + 2_000);
    while (p < limit && depth > 0) {
      const c = s.charCodeAt(p);
      if (c === 34 || c === 39) {
        const lit = readSimpleStringLiteral(s, p);
        if (!lit || lit.end > limit) return false;
        p = lit.end;
        continue;
      }
      if (c === 96) return false;
      if (c === 47) {
        if (s.charCodeAt(p + 1) === 42) {
          const ce = s.indexOf('*/', p + 2);
          if (ce < 0 || ce + 2 > limit) return false;
          p = ce + 2;
          continue;
        }
        if (s.charCodeAt(p + 1) === 47) {
          const nl = s.indexOf('\n', p + 2);
          if (nl < 0 || nl + 1 > limit) return false;
          p = nl + 1;
          continue;
        }
        return false;
      }
      if (c === 123) {
        const eb = skipBalancedJsBraces(s, p);
        if (eb > limit || s.charCodeAt(eb - 1) !== 125) return false;
        p = eb;
        continue;
      }
      if (c === 40) depth++;
      else if (c === 41) depth--;
      p++;
    }
    if (depth !== 0) return false;
    return isSafeTimerArrowAfter(s, skipJsWsAndComments(s, p));
  }
  if (isJsIdentCharAt(s, pos)) {
    let we = pos + 1;
    while (we < s.length && isJsIdentCharAt(s, we)) we++;
    return isSafeTimerArrowAfter(s, skipJsWsAndComments(s, we));
  }
  return false;
}

function hasConstructorGadget(commentFree: string): boolean {
  if (!commentFree.includes('constructor')) return false;
  for (const m of commentFree.matchAll(/(?:\?\.|\.)\s*constructor\b/g)) {
    const after = skipJsWsAndComments(commentFree, (m.index ?? 0) + m[0].length);
    if (commentFree.startsWith('===', after) || commentFree.startsWith('!==', after)) continue;
    if (commentFree.charCodeAt(after) === 46) {
      const propPos = skipJsWsAndComments(commentFree, after + 1);
      if (commentFree.startsWith('name', propPos) && !isJsIdentCharAt(commentFree, propPos + 4)) {
        const afterName = skipJsWsAndComments(commentFree, propPos + 4);
        const nc = afterName < commentFree.length ? commentFree.charCodeAt(afterName) : 0;
        if (nc !== 40 && nc !== 96 && nc !== 91) continue;
      }
    }
    return true;
  }
  if (/\[\s*['"`]constructor['"`]\s*\]/.test(commentFree)) return true;
  if (/[{,]\s*(?:['"`]constructor['"`]\s*:|constructor\s*[,:=}])/.test(commentFree)) return true;
  return false;
}

/**
 * Replaces JS `//` and `/* ... *\/` comments with spaces while masking `/` inside single-line quotes,
 * static template chunks, and RegExp literals so fake `//` or `/*` inside strings or RegExp literals
 * never corrupts comment stripping or backward token scanning before `[`.
 */
function sanitizeJsForBrackets(
  s: string,
  stripBlockComments = true,
): { text: string; unclosedComment: boolean } {
  const n = s.length;
  const out: string[] = [];
  let i = 0;
  let canStartRegex = true;
  let isExprPrefix = false;
  let afterArrow = false;
  let afterJumpKw = false;
  let inImportExportStmt = false;
  let declHeaderPending = false;
  let fnExprPending = false;
  let ternaryDepth = 0;
  let lastWord = '';
  let lastWasDot = false;
  const parenStack: { afterRegex: boolean; declHeader: boolean; fnExpr: boolean }[] = [];
  const braceStack: { innerStmt: boolean; afterRegex: boolean; savedTernary: number }[] = [];
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  while (i < n) {
    const c = s.charCodeAt(i);
    if (
      templateBraceDepths.length > 0 &&
      templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
    ) {
      if (c === 92 && i + 1 < n) {
        out.push('__');
        i += 2;
        continue;
      }
      if (c === 96) {
        templateBraceDepths.pop();
        out.push('`');
        canStartRegex = false;
        isExprPrefix = true;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = false;
        i++;
        continue;
      }
      if (c === 36 && s.charCodeAt(i + 1) === 123) {
        braceStack.push({ innerStmt: false, afterRegex: false, savedTernary: ternaryDepth });
        braceDepth++;
        ternaryDepth = 0;
        out.push('${');
        canStartRegex = true;
        isExprPrefix = true;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = false;
        i += 2;
        continue;
      }
      out.push(c === 10 ? '\n' : c === 47 ? '_' : s[i]!);
      i++;
      continue;
    }
    if (isHtmlSpace(c) || c === 160) {
      if (c === 10 || c === 13) afterJumpKw = false;
      out.push(s[i]!);
      i++;
      continue;
    }
    if (c === 47 && s.charCodeAt(i + 1) === 47) {
      if (!stripBlockComments && i > 0 && s.charCodeAt(i - 1) === 92) {
        out.push('//');
        i += 2;
        continue;
      }
      afterJumpKw = false;
      const start = i;
      while (i < n && s.charCodeAt(i) !== 10) i++;
      out.push(' '.repeat(i - start));
      continue;
    }
    if (c === 47 && s.charCodeAt(i + 1) === 42) {
      if (!stripBlockComments) {
        out.push('  ');
        i += 2;
        continue;
      }
      const close = s.indexOf('*/', i + 2);
      if (close < 0) return { text: out.join(''), unclosedComment: true };
      const comment = s.slice(i, close + 2);
      if (comment.includes('\n') || comment.includes('\r')) afterJumpKw = false;
      out.push(
        comment.includes('\n') ? comment.replace(/[^\n]/g, ' ') : ' '.repeat(comment.length),
      );
      i = close + 2;
      continue;
    }
    if (!stripBlockComments && c === 42 && s.charCodeAt(i + 1) === 47) {
      out.push('  ');
      i += 2;
      continue;
    }
    if (c === 34 || c === 39) {
      const lit = readSimpleStringLiteral(s, i);
      if (lit) {
        const inner = s.slice(i + 1, lit.end - 1);
        const masked = inner.includes('/') ? inner.replace(/\//g, '_') : inner;
        out.push(s[i]! + masked + s[lit.end - 1]!);
        i = lit.end;
        const endImp = inImportExportStmt && parenStack.length === 0 && braceDepth === 0;
        if (endImp) inImportExportStmt = false;
        canStartRegex = endImp;
        isExprPrefix = !endImp;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = false;
        continue;
      }
    }
    if (c === 96) {
      templateBraceDepths.push(braceDepth);
      out.push('`');
      i++;
      continue;
    }
    if (c === 47 && canStartRegex) {
      const reEnd = scanJsRegexLiteral(s, i);
      if (reEnd > i) {
        out.push('/' + '_'.repeat(reEnd - i - 1));
        i = reEnd;
        canStartRegex = false;
        isExprPrefix = true;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = false;
        continue;
      }
    }
    if (c === 123) {
      const isObjLiteral: boolean =
        canStartRegex &&
        isExprPrefix &&
        !afterArrow &&
        !declHeaderPending &&
        !fnExprPending &&
        !inImportExportStmt;
      const innerStmt: boolean = !isObjLiteral;
      const afterRegex: boolean =
        (!isObjLiteral && !fnExprPending) || declHeaderPending || inImportExportStmt;
      braceStack.push({ innerStmt, afterRegex, savedTernary: ternaryDepth });
      braceDepth++;
      ternaryDepth = 0;
      canStartRegex = true;
      isExprPrefix = !innerStmt;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push('{');
      i++;
      continue;
    }
    if (c === 125) {
      if (braceDepth > 0) braceDepth--;
      const popped = braceStack.pop();
      const afterRegex = popped ? popped.afterRegex : true;
      ternaryDepth = popped ? popped.savedTernary : 0;
      canStartRegex = afterRegex;
      isExprPrefix = !afterRegex;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push('}');
      i++;
      continue;
    }
    if (c === 40) {
      parenStack.push({
        afterRegex: !lastWasDot && PAREN_REGEX_KW.has(lastWord),
        declHeader: declHeaderPending,
        fnExpr: fnExprPending,
      });
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push('(');
      i++;
      continue;
    }
    if (c === 41) {
      const pTop = parenStack.pop();
      const endImp = inImportExportStmt && parenStack.length === 0 && braceDepth === 0;
      if (endImp) inImportExportStmt = false;
      canStartRegex = endImp || (pTop ? pTop.afterRegex : false);
      isExprPrefix = false;
      declHeaderPending = pTop ? pTop.declHeader : false;
      fnExprPending = pTop ? pTop.fnExpr : false;
      afterArrow = false;
      afterJumpKw = false;
      lastWord = '';
      lastWasDot = false;
      out.push(')');
      i++;
      continue;
    }
    if (c === 91) {
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push('[');
      i++;
      continue;
    }
    if (c === 93) {
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push(']');
      i++;
      continue;
    }
    if (c === 59) {
      canStartRegex = true;
      isExprPrefix = false;
      afterArrow = false;
      afterJumpKw = false;
      inImportExportStmt = false;
      declHeaderPending = false;
      fnExprPending = false;
      ternaryDepth = 0;
      lastWord = '';
      lastWasDot = false;
      out.push(';');
      i++;
      continue;
    }
    if (c === 61 && s.charCodeAt(i + 1) === 62) {
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = true;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push('=>');
      i += 2;
      continue;
    }
    if (c === 63) {
      if (s.charCodeAt(i + 1) === 46 && !(s.charCodeAt(i + 2) >= 48 && s.charCodeAt(i + 2) <= 57)) {
        canStartRegex = false;
        isExprPrefix = true;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = true;
        out.push('?.');
        i += 2;
        continue;
      }
      if (s.charCodeAt(i + 1) === 63) {
        const len = s.charCodeAt(i + 2) === 61 ? 3 : 2;
        canStartRegex = true;
        isExprPrefix = true;
        afterArrow = false;
        afterJumpKw = false;
        declHeaderPending = false;
        fnExprPending = false;
        lastWord = '';
        lastWasDot = false;
        out.push(s.slice(i, i + len));
        i += len;
        continue;
      }
      ternaryDepth++;
      canStartRegex = true;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push('?');
      i++;
      continue;
    }
    if (c === 58) {
      if (ternaryDepth > 0) {
        ternaryDepth--;
        isExprPrefix = true;
      } else {
        const topBrace = braceStack[braceStack.length - 1];
        isExprPrefix = Boolean(topBrace && !topBrace.innerStmt);
      }
      canStartRegex = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push(':');
      i++;
      continue;
    }
    if ((c === 43 || c === 45) && s.charCodeAt(i + 1) === c) {
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      out.push(s.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (c === 42 && (declHeaderPending || fnExprPending)) {
      canStartRegex = true;
      isExprPrefix = false;
      afterArrow = false;
      afterJumpKw = false;
      lastWord = '';
      lastWasDot = false;
      out.push('*');
      i++;
      continue;
    }
    if (c === 46) {
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = true;
      out.push('.');
      i++;
      continue;
    }
    if (c >= 48 && c <= 57) {
      const ns = i;
      i++;
      while (i < n && (isJsIdentCharAt(s, i) || s.charCodeAt(i) === 46)) i++;
      out.push(s.slice(ns, i));
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      declHeaderPending = false;
      fnExprPending = false;
      lastWord = '';
      lastWasDot = false;
      continue;
    }
    if (isJsIdentCharAt(s, i)) {
      const ws = i;
      i++;
      while (i < n && isJsIdentCharAt(s, i)) i++;
      const word = s.slice(ws, i);
      out.push(word);
      if (!lastWasDot) {
        if (afterJumpKw) {
          canStartRegex = true;
          isExprPrefix = false;
          afterJumpKw = false;
          afterArrow = false;
          lastWord = '';
          lastWasDot = false;
          continue;
        }
        if (word === 'import' || word === 'export') {
          if (isImportExportClauseStart(s, i, word)) inImportExportStmt = true;
          if (!canStartRegex) isExprPrefix = false;
          canStartRegex = true;
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (word === 'async' || word === 'declare') {
          if (!canStartRegex) isExprPrefix = false;
          canStartRegex = true;
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (
          word === 'function' ||
          word === 'class' ||
          word === 'interface' ||
          word === 'enum' ||
          word === 'namespace'
        ) {
          const isDecl =
            word === 'interface' ||
            word === 'enum' ||
            word === 'namespace' ||
            !isExprPrefix ||
            !canStartRegex;
          declHeaderPending = isDecl;
          fnExprPending = !isDecl;
          canStartRegex = false;
          isExprPrefix = false;
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (declHeaderPending || fnExprPending) {
          canStartRegex = word === 'extends';
          isExprPrefix = word === 'extends';
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (
          word === 'else' ||
          word === 'do' ||
          word === 'try' ||
          word === 'finally' ||
          word === 'catch' ||
          word === 'static' ||
          word === 'default' ||
          word === 'break' ||
          word === 'continue' ||
          word === 'debugger'
        ) {
          canStartRegex =
            word === 'else' ||
            word === 'do' ||
            word === 'default' ||
            word === 'break' ||
            word === 'continue' ||
            word === 'debugger';
          isExprPrefix = word === 'default';
          afterJumpKw = word === 'break' || word === 'continue';
          afterArrow = false;
          lastWord = word;
          lastWasDot = false;
          continue;
        }
        if (REGEX_AFTER_KW.has(word)) {
          canStartRegex = true;
          isExprPrefix = true;
          afterArrow = false;
          lastWord = word === 'await' && lastWord === 'for' ? 'for' : word;
          lastWasDot = false;
          continue;
        }
      }
      canStartRegex = false;
      isExprPrefix = true;
      afterArrow = false;
      afterJumpKw = false;
      lastWord = lastWasDot ? '' : word;
      lastWasDot = false;
      continue;
    }
    canStartRegex = true;
    isExprPrefix = true;
    afterArrow = false;
    afterJumpKw = false;
    declHeaderPending = false;
    fnExprPending = false;
    lastWord = '';
    lastWasDot = false;
    out.push(s[i]!);
    i++;
  }
  return { text: out.join(''), unclosedComment: false };
}

const FOR_OF_DISALLOWED_LHS_WORDS = new Set(['for', 'await', 'const', 'let', 'var']);

function isForKeywordBeforeParen(cleaned: string, openParenIdx: number): boolean {
  let k = openParenIdx - 1;
  while (k >= 0 && (isHtmlSpace(cleaned.charCodeAt(k)) || cleaned.charCodeAt(k) === 160)) k--;
  if (k < 0 || !isJsIdentCharAt(cleaned, k)) return false;
  let ws = k;
  while (ws >= 0 && isJsIdentCharAt(cleaned, ws)) ws--;
  let kw = cleaned.slice(ws + 1, k + 1);
  if (kw === 'await') {
    let k2 = ws;
    while (k2 >= 0 && (isHtmlSpace(cleaned.charCodeAt(k2)) || cleaned.charCodeAt(k2) === 160)) k2--;
    if (k2 < 0 || !isJsIdentCharAt(cleaned, k2)) return false;
    let ws2 = k2;
    while (ws2 >= 0 && isJsIdentCharAt(cleaned, ws2)) ws2--;
    kw = cleaned.slice(ws2 + 1, k2 + 1);
    ws = ws2;
  }
  if (kw !== 'for') return false;
  let prev = ws;
  while (prev >= 0 && (isHtmlSpace(cleaned.charCodeAt(prev)) || cleaned.charCodeAt(prev) === 160))
    prev--;
  return prev < 0 || cleaned.charCodeAt(prev) !== 46;
}

function isInsideForOfHeader(
  cleaned: string,
  beforeWordIdx: number,
  afterCloseBracketIdx: number,
): boolean {
  if (beforeWordIdx < 0) return false;
  const beforeCh = cleaned.charCodeAt(beforeWordIdx);
  if (isJsIdentCharAt(cleaned, beforeWordIdx)) {
    let ws = beforeWordIdx;
    while (ws >= 0 && isJsIdentCharAt(cleaned, ws)) ws--;
    const lhsWord = cleaned.slice(ws + 1, beforeWordIdx + 1);
    if (ARRAY_BEFORE_BRACKET.has(lhsWord) || FOR_OF_DISALLOWED_LHS_WORDS.has(lhsWord)) return false;
  } else if (beforeCh !== 93 && beforeCh !== 125) {
    return false;
  }

  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let forOpenParen = -1;
  for (let p = beforeWordIdx; p >= 0 && beforeWordIdx - p < 500; p--) {
    const c = cleaned.charCodeAt(p);
    if (c === 34 || c === 39 || c === 96) continue;
    if (c === 41) parenDepth++;
    else if (c === 40) {
      if (parenDepth === 0) {
        if (bracketDepth !== 0 || braceDepth !== 0 || !isForKeywordBeforeParen(cleaned, p))
          return false;
        forOpenParen = p;
        break;
      }
      parenDepth--;
    } else if (c === 93) bracketDepth++;
    else if (c === 91) {
      if (bracketDepth === 0) return false;
      bracketDepth--;
    } else if (c === 125) braceDepth++;
    else if (c === 123) {
      if (braceDepth === 0) return false;
      braceDepth--;
    } else if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0 && c === 59) {
      return false;
    }
  }
  if (forOpenParen < 0) return false;

  // Scan forward across the rest of the `for (...)` header to ensure zero top-level `;` (rejecting C-style `for (init; test; update)`).
  let fParen = 1;
  let fBracket = 0;
  let fBrace = 0;
  const limit = Math.min(cleaned.length, afterCloseBracketIdx + 2_000);
  for (let p = afterCloseBracketIdx; p < limit && fParen > 0; p++) {
    const c = cleaned.charCodeAt(p);
    if (c === 34 || c === 39) {
      const lit = readSimpleStringLiteral(cleaned, p);
      if (!lit) return false;
      p = lit.end - 1;
      continue;
    }
    if (c === 96) return false;
    if (c === 40) fParen++;
    else if (c === 41) fParen--;
    else if (c === 91) fBracket++;
    else if (c === 93) {
      if (fBracket > 0) fBracket--;
    } else if (c === 123) fBrace++;
    else if (c === 125) {
      if (fBrace > 0) fBrace--;
    } else if (fParen === 1 && fBracket === 0 && fBrace === 0 && c === 59) {
      return false;
    }
  }
  return fParen === 0;
}

function hasComputedBracketInCleaned(cleaned: string): boolean {
  const skipBackWs = (fromIdx: number): number => {
    let p = fromIdx;
    while (p >= 0 && (isHtmlSpace(cleaned.charCodeAt(p)) || cleaned.charCodeAt(p) === 160)) p--;
    return p;
  };

  let bi = 0;
  while (bi < cleaned.length) {
    const open = cleaned.indexOf('[', bi);
    if (open < 0) break;
    let depth = 1;
    let close = open + 1;
    while (close < cleaned.length && close - open < 2_000 && depth > 0) {
      const cc = cleaned.charCodeAt(close);
      if (cc === 91) depth++;
      else if (cc === 93) depth--;
      close++;
    }
    if (depth !== 0) return true;
    const inner = cleaned.slice(open + 1, close - 1).trim();
    const isInt = /^\d+$/.test(inner);
    const plainStr = /^(['"])([A-Za-z_$][\w$]*)\1$/.exec(inner);
    const isSafeNamedStr =
      !!plainStr &&
      plainStr[2] !== 'default' &&
      plainStr[2] !== 'constructor' &&
      !inner.includes('\\');

    if (!isInt && !isSafeNamedStr) {
      const after = skipJsWsAndComments(cleaned, close);
      const afterCh = after < cleaned.length ? cleaned.charCodeAt(after) : 0;
      if (afterCh === 58 || afterCh === 40) return true;
      const prev = skipBackWs(open - 1);
      if (prev >= 0) {
        const pc = cleaned.charCodeAt(prev);
        if (
          pc === 41 ||
          pc === 93 ||
          pc === 125 ||
          pc === 34 ||
          pc === 39 ||
          pc === 96 ||
          pc === 33
        ) {
          return true;
        }
        if (pc === 46 && prev >= 1 && cleaned.charCodeAt(prev - 1) === 63) {
          return true;
        }
        if (isJsIdentCharAt(cleaned, prev)) {
          let ws = prev;
          while (ws >= 0 && isJsIdentCharAt(cleaned, ws)) ws--;
          const word = cleaned.slice(ws + 1, prev + 1);
          const beforeWord = skipBackWs(ws);
          const beforeCh = beforeWord >= 0 ? cleaned.charCodeAt(beforeWord) : 0;
          const isPropAccess = beforeCh === 46;
          let safeKeywordBeforeArray = !isPropAccess && ARRAY_BEFORE_BRACKET.has(word);
          if (!safeKeywordBeforeArray && !isPropAccess) {
            if (word === 'of') {
              safeKeywordBeforeArray = isInsideForOfHeader(cleaned, beforeWord, close);
            } else if (word === 'let') {
              safeKeywordBeforeArray =
                beforeWord < 0 ||
                beforeCh === 59 ||
                beforeCh === 123 ||
                beforeCh === 125 ||
                beforeCh === 41 ||
                (beforeCh === 40 && isForKeywordBeforeParen(cleaned, beforeWord));
            }
          }
          if (!safeKeywordBeforeArray) return true;
        }
      }
    }
    bi = open + 1;
  }
  return false;
}

/** Scans executable script regions of one file for identifiers, imports, brackets, reflection, and dynamic code. */
function analyzeScriptRegions(path: string, regions: string[]): ScriptFileFacts {
  const namesSet = new Set<string>();
  const namedSpecs = new Set<string>();
  const wholeSpecs = new Set<string>();
  let computed = false;
  let dynamicCode = false;

  for (const raw of regions) {
    if (raw.length === 0) continue;
    const dec = decodeJsEscapes(raw);
    const identDec = decodeJsIdentEscapes(raw);
    for (const src of dec === raw ? [raw] : [raw, dec]) {
      for (const m of src.matchAll(/[A-Za-z_$][\w$]*/g)) {
        namesSet.add(m[0]);
        if (namesSet.size > MAX_SCRIPT_NAMES) {
          return {
            path,
            names: [],
            namedSpecs: [],
            wholeSpecs: [],
            computed: true,
            dynamicCode: true,
          };
        }
      }
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      if (/[^\u0000-\u007f]/.test(src)) {
        for (const um of src.matchAll(/[\p{ID_Start}_$][\p{ID_Continue}$]*/gu)) {
          namesSet.add(um[0]);
          if (namesSet.size > MAX_SCRIPT_NAMES) {
            return {
              path,
              names: [],
              namedSpecs: [],
              wholeSpecs: [],
              computed: true,
              dynamicCode: true,
            };
          }
        }
      }
      for (const km of src.matchAll(/(['"])([^'"\\\r\n]{1,120})\1\s*:/g)) {
        if (namesSet.size < MAX_SCRIPT_NAMES) namesSet.add(km[2]!);
      }
    }

    const noBlockComments = dec.includes('/*') ? dec.replace(/\/\*[\s\S]*?\*\//g, ' ') : dec;
    const rawSanitized = sanitizeJsForBrackets(raw);
    const cleanCode = decodeJsEscapes(rawSanitized.text);
    const gadgetSources =
      dec === raw ? [cleanCode, noBlockComments, raw] : [cleanCode, noBlockComments, raw, dec];

    // Defense-in-depth: evaluate dynamic gadgets across both comment-stripped AND un-comment-stripped sources.
    for (const gs of gadgetSources) {
      if (
        /\b(?:eval|Function)\b/.test(gs) ||
        /\bimport\s*\.\s*meta\s*\.\s*glob\b/.test(gs) ||
        /\brequire\s*\.\s*context\b/.test(gs) ||
        hasConstructorGadget(gs)
      ) {
        dynamicCode = true;
        break;
      }
    }
    if (
      !dynamicCode &&
      (/\b(?:setTimeout|setInterval)\b/.test(raw) || /\b(?:setTimeout|setInterval)\b/.test(dec))
    ) {
      let rawTimerCount = 0;
      for (const tm of raw.matchAll(/\b(setTimeout|setInterval)\b/g)) {
        rawTimerCount++;
        const afterKw = skipJsWsAndComments(raw, (tm.index ?? 0) + tm[0].length);
        if (
          afterKw >= raw.length ||
          raw.charCodeAt(afterKw) !== 40 ||
          !isSafeTimerCallbackStart(raw, afterKw + 1)
        ) {
          dynamicCode = true;
          break;
        }
      }
      if (!dynamicCode && dec !== raw) {
        let decTimerCount = 0;
        for (const tm of dec.matchAll(/\b(setTimeout|setInterval)\b/g)) {
          decTimerCount++;
          const afterKw = skipJsWsAndComments(dec, (tm.index ?? 0) + tm[0].length);
          if (
            afterKw >= dec.length ||
            dec.charCodeAt(afterKw) !== 40 ||
            !isSafeTimerCallbackStart(dec, afterKw + 1)
          ) {
            dynamicCode = true;
            break;
          }
        }
        if (decTimerCount !== rawTimerCount) dynamicCode = true;
      }
    }

    // Reflective helpers (`Object.*`, `Reflect`, `Proxy`) across comment-stripped and un-comment-stripped sources.
    for (const gs of gadgetSources) {
      if (
        /\b(?:Reflect|Proxy)\b|\bObject\s*(?:\.\s*|\?\.\s*|\[\s*['"`])|\bgetOwnPropertyDescriptors?\b|(?:(?<![=!<>])=(?![=>])|[,(:[?]|\|\||&&|\?\?|\breturn\b)\s*(?:(?:globalThis|window|self|global)\s*(?:\?\.)?\s*\.\s*)?Object(?![\w$])|(?<![=!]=)\s*\b(?:globalThis|window|self|global)\s*(?:\?\.)?\s*(?:\.\s*Object\b|\[\s*['"`]Object['"`]\s*\])/.test(
          gs,
        )
      ) {
        computed = true;
        break;
      }
    }

    // `require(...)`, `import(...)`, and static ESM `import` / `export ... from` scanned on `raw`
    // (plus `identDec` when `\u` identifier escapes exist) so `\x27`/`\u0027` inside string literals never corrupt quote boundaries.
    for (const modSrc of identDec === raw ? [raw] : [raw, identDec]) {
      for (const m of modSrc.matchAll(/(?<![.\w$])(import|require)(?![\w$])/g)) {
        const afterKw = skipJsWsAndComments(modSrc, (m.index ?? 0) + m[0].length);
        if (modSrc.startsWith('?.', afterKw)) {
          const afterOpt = skipJsWsAndComments(modSrc, afterKw + 2);
          if (modSrc.charCodeAt(afterOpt) === 40) dynamicCode = true;
          continue;
        }
        if (modSrc.charCodeAt(afterKw) !== 40) continue;
        const argPos = skipJsWsAndComments(modSrc, afterKw + 1);
        const lit = readSimpleStringLiteral(modSrc, argPos);
        const closePos = lit ? skipJsWsAndComments(modSrc, lit.end) : -1;
        if (lit && closePos >= 0 && modSrc.charCodeAt(closePos) === 41) wholeSpecs.add(lit.value);
        else dynamicCode = true;
      }
      scanEsmSpecifiers(modSrc, namedSpecs, wholeSpecs, namesSet);
    }

    // Non-integer computed bracket access `[expr]` and computed property keys `{ [expr]: ... }`.
    if (!computed && (raw.includes('[') || dec.includes('['))) {
      // Strip only plain static `class="..."` / `className="..."` attributes with no `{` or `` ` `` interpolations.
      const strippedClass = raw.replace(
        /(?<=[\s<])class(?:Name)?\s*=\s*(?:"[^"{`]*"|'[^'{`]*')/g,
        ' ',
      );
      const baseSrc = identDec === raw ? strippedClass : decodeJsIdentEscapes(strippedClass);
      const sanitized = sanitizeJsForBrackets(baseSrc, true);
      if (sanitized.unclosedComment || hasComputedBracketInCleaned(sanitized.text)) {
        computed = true;
      } else {
        const firstSlash = baseSrc.indexOf('/');
        const lastBlockCmt = baseSrc.lastIndexOf('/*');
        if (
          firstSlash >= 0 &&
          (lastBlockCmt > firstSlash ||
            baseSrc.includes('\\//') ||
            /\[[^\r\n\]]*\/\/[^\r\n]*\]/.test(baseSrc))
        ) {
          const noBlockSanitized = sanitizeJsForBrackets(baseSrc, false);
          if (hasComputedBracketInCleaned(noBlockSanitized.text)) {
            computed = true;
          }
        }
      }
    }
  }

  return {
    path,
    names: [...namesSet],
    namedSpecs: [...namedSpecs],
    wholeSpecs: [...wholeSpecs],
    computed,
    dynamicCode,
  };
}

/**
 * Files of the snapshot (outside `node_modules`) that carry script the TypeScript compiler does
 * not read directly: single-file components (`.vue`, `.svelte`, `.astro`, `.marko`), `.mdx` files
 * containing ESM/JSX/expressions outside Markdown code fences, and HTML files with inline scripts,
 * event handlers, `javascript:` URLs, or `srcdoc`.
 *
 * Readable files within budget (at most 2,000 files, 2 MB each, 32 MB total) are scanned so pure
 * Markdown `.mdx` files are ignored and executable script files narrow soundness per identifier and
 * module import; anything unreadable, over budget, or using dynamic evaluation increments `unanalysed`.
 */
export function scriptBearingFiles(snapshot: SnapshotReader): ScriptScan {
  const paths = new Set<string>();
  const analysed: ScriptFileFacts[] = [];
  let unanalysed = 0;
  let readCount = 0;
  let totalBytes = 0;

  const dropped =
    (snapshot.manifest as { dropped?: { path: string; reason?: string }[] }).dropped ?? [];
  for (const d of dropped) {
    if (!d?.path || d.path.split('/').includes('node_modules')) continue;
    if (
      d.reason === 'too-large' &&
      (SCRIPT_SFC.test(d.path) || MDX.test(d.path) || HTML.test(d.path))
    ) {
      paths.add(d.path);
      unanalysed++;
    }
  }

  for (const f of snapshot.manifest.files) {
    if (f.path.split('/').includes('node_modules')) continue;
    const isSfc = SCRIPT_SFC.test(f.path);
    const isMdx = !isSfc && MDX.test(f.path);
    const isHtml = !isSfc && !isMdx && HTML.test(f.path);
    if (!isSfc && !isMdx && !isHtml) continue;

    if (readCount >= MAX_SCRIPT_FILES || (f.size ?? 0) > MAX_SCRIPT_BYTES) {
      paths.add(f.path);
      unanalysed++;
      continue;
    }
    readCount++;
    const file = snapshot.read(f.path);
    if (
      !file ||
      file.text.length > MAX_SCRIPT_BYTES ||
      totalBytes + file.text.length > MAX_TOTAL_SCRIPT_BYTES
    ) {
      paths.add(f.path);
      unanalysed++;
      continue;
    }
    totalBytes += file.text.length;

    if (isMdx) {
      const mdx = extractMdxExecutable(file.text);
      if (mdx === null) continue;
      paths.add(f.path);
      if (mdx.unclosed) {
        unanalysed++;
        continue;
      }
      const facts = analyzeScriptRegions(f.path, mdx.regions);
      if (facts.dynamicCode) unanalysed++;
      else analysed.push(facts);
    } else if (isHtml) {
      const html = extractHtmlRegions(file.text);
      if (!html.unclosed && html.regions.length === 0) continue;
      paths.add(f.path);
      if (html.unclosed) {
        unanalysed++;
        continue;
      }
      const facts = analyzeScriptRegions(f.path, html.regions);
      if (facts.dynamicCode) unanalysed++;
      else analysed.push(facts);
    } else {
      paths.add(f.path);
      const html = extractHtmlRegions(file.text, 0, false);
      if (html.unclosed) {
        unanalysed++;
        continue;
      }
      const decodedSfc = file.text.includes('&') ? decodeHtmlEntities(file.text, false) : file.text;
      const sfcRegions =
        decodedSfc === file.text
          ? [file.text, ...html.regions]
          : [file.text, decodedSfc, ...html.regions];
      const facts = analyzeScriptRegions(f.path, sfcRegions);
      if (facts.dynamicCode) unanalysed++;
      else analysed.push(facts);
    }
  }

  return { count: paths.size, paths, unanalysed, analysed };
}
