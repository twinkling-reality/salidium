/*
 * Resolves a module specifier to file(s) of the same Git tree, or classifies why it cannot.
 *
 * It reads only the tree: no node_modules, no build output, no network. Each resolution records the
 * rule that produced it, so a consumer can see how strong the claim is:
 *
 *   exact              the specifier names a tracked file
 *   ts-extension       a `.js`, `.mjs` or `.cjs` specifier whose TypeScript source is tracked, as
 *                      TypeScript's own node16 and nodenext resolution maps it
 *   probe              an extensionless or directory specifier completed by bundler-style probing;
 *                      weaker, since Node itself would refuse it
 *   exports:<cond>     a workspace package's `exports` entry, under the named condition, pointing at
 *                      a tracked file
 *   imports:<cond>     an enclosing `package.json`'s `imports` (`#...`) entry pointing at a tracked file
 *   tsconfig-paths     an in-repository `tsconfig` `compilerOptions.paths` mapping
 *   tsconfig-baseurl   an in-repository `tsconfig` `compilerOptions.baseUrl` mapping
 *   main               a workspace package's `main` field
 */

import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import { PYTHON_STANDARD_LIBRARY } from './pythonStandardLibrary.ts';

const BUILTINS = new Set(builtinModules);
const RUST_STD_CRATES = new Set(['std', 'core', 'alloc', 'proc_macro', 'test']);
const TS_FOR_JS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
  '.jsx': ['.tsx'],
};
const PROBE = ['.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.jsx', '.json'];
/** Exports/imports maps beyond these sizes come only from crafted manifests and are not read. */
export const MAX_EXPORTS_KEYS = 1000;
const MAX_EXPORTS_PATTERNS = 64;
const MAX_EXPORTS_VALUE_BYTES = 64 * 1024;
/** A pattern target longer than any path, or with more stars than any real one, is not read. */
const MAX_PATTERN_TARGET_LENGTH = 1024;
const MAX_PATTERN_STARS = 8;
const MAX_CONDITION_DEPTH = 8;
export const MAX_TSCONFIG_EXTENDS_DEPTH = 4;
const MAX_TSCONFIG_PATH_KEYS = 128;
const MAX_TSCONFIG_TARGETS_PER_KEY = 16;
export const MAX_PACKAGE_FILE_TARGETS = 16;

const IMPORT_CONDITIONS = new Set(['development', 'node', 'import', 'default']);
const REQUIRE_CONDITIONS = new Set(['development', 'node', 'require', 'default']);

export interface WorkspacePackage {
  name: string;
  dir: string;
  exports: unknown;
  main: string | undefined;
  imports?: unknown;
}

export interface PackageImportsOwner {
  dir: string;
  name?: string;
  imports: unknown;
}

export interface CargoWorkspaceCrate {
  name: string;
  crateIdent: string;
  dir: string;
  entryFile?: string;
}

export interface GoModuleConfig {
  dir: string;
  modulePath: string;
}

export interface PythonPackageConfig {
  dir: string;
  name: string;
}

export interface SwiftTargetConfig {
  name: string;
  dir: string;
  isTest: boolean;
}

export interface ResolverOptions {
  /** Parsed inert JSONC objects keyed by repository-relative path (`tsconfig.json`, `tsconfig.base.json`, etc.). */
  tsconfigs?: ReadonlyMap<string, Record<string, unknown>>;
  /** Enclosing `package.json` `"imports"` maps keyed by directory (`''` for root). */
  packageImportsByDir?: ReadonlyMap<string, PackageImportsOwner>;
  /** Workspace Cargo crates keyed by crate identifier (`my_core`) and/or package name (`my-core`). */
  cargoCrates?: ReadonlyMap<string, CargoWorkspaceCrate>;
  /** Declared `go.mod` modules in the tree. */
  goModules?: readonly GoModuleConfig[];
  /** Declared `pyproject.toml` packages in the tree. */
  pythonPackages?: readonly PythonPackageConfig[];
  /** Declared `Package.swift` targets keyed by target name. */
  swiftTargets?: ReadonlyMap<string, SwiftTargetConfig>;
  /** Known top-level exported symbols per repository-relative file path. */
  exportsByFile?: ReadonlyMap<string, readonly string[]>;
}

export type Resolution =
  | {
      class: 'file';
      target: string;
      targets?: string[];
      rule: string;
      package?: string;
      /** What the importer names in each target, where that differs from what it wrote. */
      targetSymbols?: ReadonlyMap<string, readonly string[]>;
      /** Names of a `from ... import` that no tracked file holds. */
      missing?: readonly string[];
      /** Files of the target package beyond the limit for one import, which get no link. */
      left?: number;
    }
  | { class: 'external'; package: string }
  | { class: 'builtin'; package: string }
  | { class: 'unresolved'; reason: string; package?: string };

/** The package name part of a bare specifier: `@scope/name` or `name`. */
export function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

const dirOf = (p: string): string => {
  const d = posix.dirname(p);
  return d === '.' ? '' : d;
};

/** The first active condition's target, in the object's own key order, as Node resolves it. */
function pickTarget(
  value: unknown,
  conditions: ReadonlySet<string>,
  trail: string[] = [],
): { target: string; conditions: string[] } | undefined {
  if (typeof value === 'string') return { target: value, conditions: trail };
  if (trail.length >= MAX_CONDITION_DEPTH) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = pickTarget(item, conditions, trail);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      if (!conditions.has(key)) continue;
      const found = pickTarget(inner, conditions, [...trail, key]);
      if (found) return found;
    }
  }
  return undefined;
}

interface PreparedTsPaths {
  baseDir: string;
  exact: Map<string, string[]>;
  stars: Array<{ prefix: string; suffix: string; targets: string[] }>;
}

interface PreparedTsConfig {
  baseUrlDir: string | undefined;
  paths: PreparedTsPaths | undefined;
}

function resolveRelativeTsConfigExtends(
  fromConfigPath: string,
  rel: string,
  tsconfigs: ReadonlyMap<string, Record<string, unknown>>,
): string | undefined {
  if (!rel.startsWith('.')) return undefined;
  const fromDir = posix.dirname(fromConfigPath);
  const candidate = posix.normalize(posix.join(fromDir, rel));
  if (candidate.startsWith('..') || candidate.startsWith('/')) return undefined;
  if (tsconfigs.has(candidate)) return candidate;
  if (tsconfigs.has(`${candidate}.json`)) return `${candidate}.json`;
  const indexCfg = posix.join(candidate, 'tsconfig.json');
  if (tsconfigs.has(indexCfg)) return indexCfg;
  return undefined;
}

function compileTsConfigChain(
  configPath: string,
  tsconfigs: ReadonlyMap<string, Record<string, unknown>>,
  depth = 0,
  visited = new Set<string>(),
): {
  baseUrlDir: string | undefined;
  pathsDeclaredDir: string | undefined;
  rawPaths: Record<string, unknown> | undefined;
} {
  if (depth > MAX_TSCONFIG_EXTENDS_DEPTH || visited.has(configPath)) {
    return { baseUrlDir: undefined, pathsDeclaredDir: undefined, rawPaths: undefined };
  }
  const raw = tsconfigs.get(configPath);
  if (!raw) {
    return { baseUrlDir: undefined, pathsDeclaredDir: undefined, rawPaths: undefined };
  }
  visited.add(configPath);

  let baseUrlDir: string | undefined;
  let pathsDeclaredDir: string | undefined;
  let rawPaths: Record<string, unknown> | undefined;

  if (depth < MAX_TSCONFIG_EXTENDS_DEPTH && raw.extends !== undefined) {
    const extList = Array.isArray(raw.extends)
      ? raw.extends.filter((x): x is string => typeof x === 'string')
      : typeof raw.extends === 'string'
        ? [raw.extends]
        : [];
    for (const ext of extList.slice(0, 8)) {
      const parentPath = resolveRelativeTsConfigExtends(configPath, ext, tsconfigs);
      if (!parentPath) continue;
      const parent = compileTsConfigChain(parentPath, tsconfigs, depth + 1, new Set(visited));
      if (parent.baseUrlDir !== undefined) baseUrlDir = parent.baseUrlDir;
      if (parent.rawPaths !== undefined) {
        rawPaths = parent.rawPaths;
        pathsDeclaredDir = parent.pathsDeclaredDir;
      }
    }
  }

  const configDir = dirOf(configPath);
  const co =
    raw.compilerOptions &&
    typeof raw.compilerOptions === 'object' &&
    !Array.isArray(raw.compilerOptions)
      ? (raw.compilerOptions as Record<string, unknown>)
      : undefined;

  if (co) {
    if (typeof co.baseUrl === 'string' && co.baseUrl.length <= MAX_PATTERN_TARGET_LENGTH) {
      const norm = posix.normalize(posix.join(configDir || '.', co.baseUrl));
      if (!norm.startsWith('..') && !norm.startsWith('/')) {
        baseUrlDir = norm === '.' ? '' : norm;
      }
    }
    if (co.paths && typeof co.paths === 'object' && !Array.isArray(co.paths)) {
      rawPaths = co.paths as Record<string, unknown>;
      pathsDeclaredDir = configDir;
    }
  }

  return { baseUrlDir, pathsDeclaredDir, rawPaths };
}

function buildPreparedTsConfig(compiled: {
  baseUrlDir: string | undefined;
  pathsDeclaredDir: string | undefined;
  rawPaths: Record<string, unknown> | undefined;
}): PreparedTsConfig {
  let paths: PreparedTsPaths | undefined;
  if (compiled.rawPaths) {
    const entries = Object.entries(compiled.rawPaths).slice(0, MAX_TSCONFIG_PATH_KEYS);
    const exact = new Map<string, string[]>();
    const stars: Array<{ prefix: string; suffix: string; targets: string[] }> = [];
    for (const [pattern, val] of entries) {
      if (!Array.isArray(val) || pattern.length > MAX_PATTERN_TARGET_LENGTH) continue;
      const targets = val
        .filter((v): v is string => typeof v === 'string' && v.length <= MAX_PATTERN_TARGET_LENGTH)
        .slice(0, MAX_TSCONFIG_TARGETS_PER_KEY);
      if (targets.length === 0) continue;
      const firstStar = pattern.indexOf('*');
      if (firstStar < 0) {
        exact.set(pattern, targets);
      } else if (pattern.indexOf('*', firstStar + 1) < 0) {
        stars.push({
          prefix: pattern.slice(0, firstStar),
          suffix: pattern.slice(firstStar + 1),
          targets,
        });
      }
    }
    stars.sort(
      (a, b) =>
        b.prefix.length - a.prefix.length ||
        b.prefix.length + b.suffix.length - (a.prefix.length + a.suffix.length),
    );
    if (exact.size > 0 || stars.length > 0) {
      paths = {
        baseDir: compiled.baseUrlDir ?? compiled.pathsDeclaredDir ?? '',
        exact,
        stars,
      };
    }
  }
  return { baseUrlDir: compiled.baseUrlDir, paths };
}

export function createResolver(
  files: ReadonlySet<string>,
  workspace: ReadonlyMap<string, WorkspacePackage> = new Map(),
  options: ResolverOptions = {},
) {
  let goDirsCache: Map<string, string[]> | undefined;
  let swiftFilesCache: string[] | undefined;

  const getGoDirs = (): Map<string, string[]> => {
    if (goDirsCache) return goDirsCache;
    goDirsCache = new Map<string, string[]>();
    const goFiles = [...files]
      .filter((f) => f.endsWith('.go'))
      .sort((a, b) => {
        const aTest = a.endsWith('_test.go') ? 1 : 0;
        const bTest = b.endsWith('_test.go') ? 1 : 0;
        return aTest - bTest || a.localeCompare(b);
      });
    for (const f of goFiles) {
      const dir = dirOf(f);
      const list = goDirsCache.get(dir);
      if (list) list.push(f);
      else goDirsCache.set(dir, [f]);
    }
    return goDirsCache;
  };

  const isSwiftTestPath = (f: string): boolean =>
    /(?:^|\/)Tests?\//i.test(f) || /(?:Tests|Spec)\.swift$/.test(f);

  const getSwiftFiles = (): string[] => {
    if (swiftFilesCache) return swiftFilesCache;
    swiftFilesCache = [...files]
      .filter((f) => f.endsWith('.swift'))
      .sort((a, b) => {
        const aTest = isSwiftTestPath(a) ? 1 : 0;
        const bTest = isSwiftTestPath(b) ? 1 : 0;
        return aTest - bTest || a.localeCompare(b);
      });
    return swiftFilesCache;
  };

  /** Directories that hold a Python file somewhere below them, for telling a typo from a dependency. */
  let pythonDirsCache: Set<string> | undefined;
  const pythonDirs = (): Set<string> => {
    if (pythonDirsCache) return pythonDirsCache;
    pythonDirsCache = new Set();
    for (const file of files) {
      if (!/\.pyi?$/.test(file)) continue;
      for (let dir = dirOf(file); dir && !pythonDirsCache.has(dir); dir = dirOf(dir))
        pythonDirsCache.add(dir);
    }
    return pythonDirsCache;
  };

  const pythonInit = (dir: string): string | undefined =>
    [`${dir}/__init__.py`, `${dir}/__init__.pyi`].find((file) => files.has(file));
  const pythonModule = (path: string): string | undefined =>
    pythonInit(path) ?? [`${path}.py`, `${path}.pyi`].find((file) => files.has(file));

  /**
   * What `import path` or `from path import names` reads. A name that is a module of its own is a
   * link to that module: linking it to the package alone would say that nobody uses the module.
   */
  const pythonTargets = (
    path: string,
    names: readonly string[],
    rule: string,
  ): Resolution | undefined => {
    const init = path ? pythonInit(path) : undefined;
    const plain = path ? pythonModule(path) : undefined;
    if (plain && plain !== init) return { class: 'file', target: plain, rule };
    if (!init && !pythonDirs().has(path) && path !== '') return undefined;
    const targetSymbols = new Map<string, string[]>();
    const own = new Set(init ? options.exportsByFile?.get(init) : []);
    const rest: string[] = [];
    for (const name of names) {
      const module = name === '*' ? undefined : pythonModule(path ? `${path}/${name}` : name);
      if (module) targetSymbols.set(module, ['*']);
      if (!module || own.has(name)) rest.push(name);
    }
    if (init && (rest.length > 0 || targetSymbols.size === 0)) targetSymbols.set(init, rest);
    const targets = [...targetSymbols.keys()];
    const target = targets[0];
    if (!target) return undefined;
    // A folder without `__init__.py` has no names of its own, so what is left names nothing here.
    const missing = init ? [] : rest;
    return {
      class: 'file',
      target,
      targetSymbols,
      rule,
      ...(targets.length > 1 ? { targets } : {}),
      ...(missing.length > 0 ? { missing } : {}),
    };
  };

  const resolvePython = (
    clean: string,
    importer: string,
    names: readonly string[] = [],
  ): Resolution => {
    const importerDir = dirOf(importer);
    const nothing: Resolution = { class: 'unresolved', reason: 'no-tracked-file' };

    if (clean.startsWith('.')) {
      const dots = /^\.+/.exec(clean)?.[0].length ?? 1;
      let baseDir = importerDir;
      for (let d = 1; d < dots; d += 1) {
        if (baseDir === '') return { class: 'unresolved', reason: 'outside-repository' };
        baseDir = dirOf(baseDir);
      }
      const rest = clean.slice(dots).replaceAll('.', '/');
      const path = baseDir && rest ? `${baseDir}/${rest}` : baseDir || rest;
      return pythonTargets(path, names, 'python-relative') ?? nothing;
    }

    // Where Python would start to look: the folder a script or test runner puts on the path, which is
    // the nearest one that is no package itself, the folders above it, and declared projects.
    const roots: Array<{ dir: string; rule: string }> = [];
    for (let dir = importerDir; ; dir = dirOf(dir)) {
      if (dir === '' || !pythonInit(dir)) roots.push({ dir, rule: 'python-module' });
      if (dir === '') break;
    }
    // The project the importer is in comes before `src` and before every other project.
    const packages = (options.pythonPackages ?? []).filter((pkg) => pkg.dir);
    const inside = packages
      .filter((pkg) => importer.startsWith(`${pkg.dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length);
    const both = (dir: string) => [
      { dir, rule: 'python-workspace' },
      { dir: `${dir}/src`, rule: 'python-workspace' },
    ];
    roots.push(...inside.flatMap((pkg) => both(pkg.dir)), { dir: 'src', rule: 'python-module' });
    const near = roots.length;
    for (const pkg of packages) if (!inside.includes(pkg)) roots.push(...both(pkg.dir));

    const slash = clean.replaceAll('.', '/');
    const top = clean.split('.')[0] || clean;
    const standard = PYTHON_STANDARD_LIBRARY.has(top);
    let partial: Resolution | undefined;
    let elsewhere: Resolution | undefined;
    let ours = false;
    for (const [index, { dir, rule }] of roots.entries()) {
      const at = (path: string) => (dir ? `${dir}/${path}` : path);
      // A folder named like a standard module is taken for it only when it is a real package, and a
      // file only beside the importer, where a script finds it first.
      const beside = dir === importerDir && pythonModule(at(top));
      if (standard && !pythonInit(at(top)) && (!beside || beside === importer)) continue;
      const found = pythonTargets(at(slash), names, rule);
      if (found?.class === 'file' && !found.missing) {
        if (index < near) return found;
        // Two projects that hold a package of this name: which one is meant cannot be told.
        if (elsewhere?.class === 'file' && elsewhere.target !== found.target)
          return { class: 'unresolved', reason: 'in-several-projects' };
        elsewhere ??= found;
      }
      partial ??= found;
      ours ||= pythonModule(at(top)) !== undefined || pythonDirs().has(at(top));
    }
    if (elsewhere ?? partial) return (elsewhere ?? partial) as Resolution;
    if (ours) return nothing;
    // A script inside a package finds its neighbours too. It is one only when it holds the names.
    const neighbour =
      clean === top && !standard ? pythonModule(`${importerDir}/${top}`) : undefined;
    const held = neighbour ? (options.exportsByFile?.get(neighbour) ?? []) : [];
    if (neighbour && neighbour !== importer && names.length > 0)
      if (names.every((name) => held.includes(name)))
        return { class: 'file', target: neighbour, rule: 'python-neighbour' };
    return standard ? { class: 'builtin', package: top } : { class: 'external', package: top };
  };

  const makeGoPackageResolution = (
    list: readonly string[],
    importer: string,
  ): Resolution | undefined => {
    const nonTest = list.filter((f) => !f.endsWith('_test.go') && f !== importer);
    const candidates =
      nonTest.length > 0
        ? nonTest
        : list.filter((f) => f !== importer).length > 0
          ? list.filter((f) => f !== importer)
          : list;
    const bounded = candidates.slice(0, MAX_PACKAGE_FILE_TARGETS);
    const first = bounded[0];
    if (!first) return undefined;
    return {
      class: 'file',
      target: first,
      ...(bounded.length > 1 ? { targets: [...bounded] } : {}),
      ...(candidates.length > bounded.length ? { left: candidates.length - bounded.length } : {}),
      rule: 'go-package',
    };
  };

  const resolveGo = (clean: string, importer: string): Resolution => {
    const goDirs = getGoDirs();

    // 1. Exact `go.mod` module prefix matching when `go.mod` is present in the tree.
    if (options.goModules && options.goModules.length > 0) {
      const sortedMods = [...options.goModules].sort(
        (a, b) => b.modulePath.length - a.modulePath.length,
      );
      for (const mod of sortedMods) {
        if (clean === mod.modulePath || clean.startsWith(`${mod.modulePath}/`)) {
          const sub = clean === mod.modulePath ? '' : clean.slice(mod.modulePath.length + 1);
          const dir = mod.dir && sub ? `${mod.dir}/${sub}` : mod.dir || sub;
          const dirFiles = goDirs.get(dir);
          if (dirFiles) {
            const res = makeGoPackageResolution(dirFiles, importer);
            if (res) return res;
          }
          return { class: 'unresolved', reason: 'no-tracked-file', package: mod.modulePath };
        }
      }
    }

    // Every import path of another module starts with a host name, so one without a dot is standard.
    const host = clean.split('/')[0] ?? clean;
    const direct = goDirs.get(clean) ?? goDirs.get(`src/${clean}`);
    if (options.goModules && options.goModules.length > 0)
      return { class: host.includes('.') ? 'external' : 'builtin', package: clean };
    if (direct && host.includes('.')) {
      const res = makeGoPackageResolution(direct, importer);
      if (res) return res;
    }
    // Without a `go.mod` nothing says which path the folders of this tree have. The end of a path is
    // no proof: `io/fs` is not the folder `extend/fs`.
    if (!host.includes('.') && !direct) return { class: 'builtin', package: clean };
    const parts = clean.split('/');
    if (direct || parts.some((_, i) => i > 0 && goDirs.has(parts.slice(i).join('/'))))
      return { class: 'unresolved', reason: 'no-go-module' };
    return { class: 'external', package: clean };
  };

  const resolveRust = (clean: string, importer: string): Resolution => {
    const importerDir = dirOf(importer);
    const importerBase = posix.basename(importer);
    const importerStem = posix.basename(importer, '.rs');

    const findCrateRoot = (): string => {
      let cur = importerDir;
      for (;;) {
        const lib = cur ? `${cur}/lib.rs` : 'lib.rs';
        const main = cur ? `${cur}/main.rs` : 'main.rs';
        if (files.has(lib) || files.has(main) || cur === 'src' || cur.endsWith('/src')) {
          return cur;
        }
        if (cur === '') break;
        cur = dirOf(cur);
      }
      if (files.has('src/lib.rs') || files.has('src/main.rs')) return 'src';
      return importerDir;
    };

    const probeRustSegments = (
      baseDir: string,
      segments: string[],
      rule: string,
      pkgName?: string,
    ): Extract<Resolution, { class: 'file' }> | undefined => {
      for (let len = segments.length; len >= 1; len -= 1) {
        const sub = segments.slice(0, len).join('/');
        const prefix = baseDir ? `${baseDir}/${sub}` : sub;
        const rsFile = `${prefix}.rs`;
        if (files.has(rsFile))
          return {
            class: 'file',
            target: rsFile,
            rule,
            ...(pkgName ? { package: pkgName } : {}),
          };
        const modFile = `${prefix}/mod.rs`;
        if (files.has(modFile))
          return {
            class: 'file',
            target: modFile,
            rule,
            ...(pkgName ? { package: pkgName } : {}),
          };
      }
      return undefined;
    };

    if (clean.startsWith('mod::')) {
      const modName = clean.slice('mod::'.length);
      const candidates: string[] = [];
      const joinDir = (d: string, rel: string) => (d ? `${d}/${rel}` : rel);
      candidates.push(joinDir(importerDir, `${modName}.rs`));
      candidates.push(joinDir(importerDir, `${modName}/mod.rs`));
      if (importerBase !== 'lib.rs' && importerBase !== 'main.rs' && importerBase !== 'mod.rs') {
        const stemDir = joinDir(importerDir, importerStem);
        candidates.push(`${stemDir}/${modName}.rs`);
        candidates.push(`${stemDir}/${modName}/mod.rs`);
      }
      for (const c of candidates) {
        if (files.has(c)) return { class: 'file', target: c, rule: 'rust-mod' };
      }
      return { class: 'unresolved', reason: 'no-tracked-file' };
    }

    const parts = clean.split('::').filter(Boolean);
    const head = parts[0];
    if (head === 'crate') {
      const crateRoot = findCrateRoot();
      const subRes = probeRustSegments(crateRoot, parts.slice(1), 'rust-crate');
      if (subRes) return subRes;
      const lib = crateRoot ? `${crateRoot}/lib.rs` : 'lib.rs';
      const main = crateRoot ? `${crateRoot}/main.rs` : 'main.rs';
      if (files.has(lib) && lib !== importer)
        return { class: 'file', target: lib, rule: 'rust-crate' };
      if (files.has(main) && main !== importer)
        return { class: 'file', target: main, rule: 'rust-crate' };
      return { class: 'unresolved', reason: 'no-tracked-file' };
    }

    if (head === 'self') {
      const rest = parts.slice(1);
      if (importerBase !== 'lib.rs' && importerBase !== 'main.rs' && importerBase !== 'mod.rs') {
        const stemDir = importerDir ? `${importerDir}/${importerStem}` : importerStem;
        const fromStem = probeRustSegments(stemDir, rest, 'rust-self');
        if (fromStem) return fromStem;
      }
      return (
        probeRustSegments(importerDir, rest, 'rust-self') ?? {
          class: 'unresolved',
          reason: 'no-tracked-file',
        }
      );
    }

    if (head === 'super') {
      let supers = 0;
      while (supers < parts.length && parts[supers] === 'super') supers += 1;
      const rest = parts.slice(supers);
      const stepUp = (start: string, count: number): string | undefined => {
        let cur = start;
        for (let s = 0; s < count; s += 1) {
          if (cur === '') return undefined;
          cur = dirOf(cur);
        }
        return cur;
      };
      const dirTargets: string[] = [];
      if (importerBase !== 'lib.rs' && importerBase !== 'main.rs' && importerBase !== 'mod.rs') {
        const modParent = stepUp(importerDir, supers - 1);
        if (modParent !== undefined) dirTargets.push(modParent);
      }
      const dirParent = stepUp(importerDir, supers);
      if (dirParent !== undefined && !dirTargets.includes(dirParent)) dirTargets.push(dirParent);

      for (const base of dirTargets) {
        const resolved = probeRustSegments(base, rest, 'rust-super');
        if (resolved) return resolved;
      }
      if (rest.length >= 1) {
        for (const base of dirTargets) {
          const parentMod = base ? `${base}/mod.rs` : 'mod.rs';
          const parentLib = base ? `${base}/lib.rs` : 'lib.rs';
          if (files.has(parentMod) && parentMod !== importer)
            return { class: 'file', target: parentMod, rule: 'rust-super' };
          if (files.has(parentLib) && parentLib !== importer)
            return { class: 'file', target: parentLib, rule: 'rust-super' };
        }
      }
      return { class: 'unresolved', reason: 'no-tracked-file' };
    }

    // Sibling Cargo workspace crate resolution (`use my_core::Foo;` -> `crates/my-core/src/lib.rs`)
    if (head && options.cargoCrates) {
      const crate =
        options.cargoCrates.get(head) ?? options.cargoCrates.get(head.replaceAll('-', '_'));
      if (crate) {
        const crateSrc = crate.dir ? `${crate.dir}/src` : 'src';
        const subMatch = probeRustSegments(crateSrc, parts.slice(1), 'cargo-workspace', crate.name);
        if (subMatch && subMatch.target !== importer) return subMatch;
        const entryCandidates = [
          ...(crate.entryFile ? [crate.entryFile] : []),
          `${crateSrc}/lib.rs`,
          `${crateSrc}/main.rs`,
        ];
        for (const entry of entryCandidates) {
          if (files.has(entry)) {
            return {
              class: 'file',
              target: entry,
              rule: 'cargo-workspace',
              package: crate.name,
            };
          }
        }
        return { class: 'unresolved', reason: 'no-entry', package: crate.name };
      }
    }

    const crateRoot = findCrateRoot();
    const internal = probeRustSegments(crateRoot, parts, 'rust-use');
    if (internal) return internal;

    if (head && RUST_STD_CRATES.has(head)) {
      return { class: 'builtin', package: head };
    }
    return { class: 'external', package: head ?? clean };
  };

  const makeSwiftResolution = (
    matched: readonly string[],
    importedSymbols?: readonly string[],
  ): Resolution | undefined => {
    if (matched.length === 0) return undefined;
    let selected = matched;
    const namedSyms = (importedSymbols ?? []).filter((s) => s !== '*');
    if (namedSyms.length > 0 && options.exportsByFile) {
      const byExport = matched.filter((f) => {
        const ex = options.exportsByFile?.get(f);
        return ex?.some((sym) => namedSyms.includes(sym)) ?? false;
      });
      if (byExport.length > 0) selected = byExport;
    }
    const bounded = selected.slice(0, MAX_PACKAGE_FILE_TARGETS);
    const first = bounded[0];
    if (!first) return undefined;
    return {
      class: 'file',
      target: first,
      ...(bounded.length > 1 ? { targets: [...bounded] } : {}),
      rule: 'swift-module',
    };
  };

  const resolveSwift = (
    clean: string,
    importer: string,
    importedSymbols?: readonly string[],
  ): Resolution => {
    const modName = clean.split('.')[0] || clean;
    const swiftFiles = getSwiftFiles();

    // 1. Explicit `Package.swift` target directory
    const targetCfg = options.swiftTargets?.get(modName);
    if (targetCfg) {
      const prefix = targetCfg.dir ? `${targetCfg.dir}/` : '';
      const inTarget = swiftFiles.filter(
        (f) =>
          f !== importer &&
          (prefix === '' || f.startsWith(prefix)) &&
          (targetCfg.isTest || !isSwiftTestPath(f)),
      );
      const res = makeSwiftResolution(inTarget, importedSymbols);
      if (res) return res;
    }

    // 2. Standard Swift target directory conventions
    const matchers: Array<(f: string) => boolean> = [
      (f) => f.startsWith(`Sources/${modName}/`) || f.includes(`/Sources/${modName}/`),
      (f) => f.startsWith(`${modName}/`) || f.includes(`/${modName}/`),
      (f) => f === `${modName}.swift` || f.endsWith(`/${modName}.swift`),
    ];
    for (const match of matchers) {
      const nonTest = swiftFiles.filter((f) => f !== importer && !isSwiftTestPath(f) && match(f));
      if (nonTest.length > 0) {
        const res = makeSwiftResolution(nonTest, importedSymbols);
        if (res) return res;
      }
      const anyOther = swiftFiles.filter((f) => f !== importer && match(f));
      if (anyOther.length > 0) {
        const res = makeSwiftResolution(anyOther, importedSymbols);
        if (res) return res;
      }
      const sameFile = swiftFiles.filter((f) => match(f));
      if (sameFile.length > 0) {
        const res = makeSwiftResolution(sameFile, importedSymbols);
        if (res) return res;
      }
    }
    return { class: 'external', package: modName };
  };

  const fileAt = (candidate: string): Extract<Resolution, { class: 'file' }> | undefined => {
    if (files.has(candidate)) return { class: 'file', target: candidate, rule: 'exact' };
    const ext = posix.extname(candidate);
    for (const ts of TS_FOR_JS[ext] ?? []) {
      const swapped = candidate.slice(0, -ext.length) + ts;
      if (files.has(swapped)) return { class: 'file', target: swapped, rule: 'ts-extension' };
    }
    for (const probe of PROBE) {
      if (files.has(candidate + probe))
        return { class: 'file', target: candidate + probe, rule: 'probe' };
    }
    for (const probe of PROBE) {
      const index = posix.join(candidate, `index${probe}`);
      if (files.has(index)) return { class: 'file', target: index, rule: 'probe' };
    }
    return undefined;
  };

  /** A package's exports or `#imports`, normalized once: exact subpaths, and star patterns in key order. */
  type Picked = { target: string; conditions: string[] } | undefined;
  interface PreparedSubpathMap {
    exact: Map<string, unknown>;
    stars: {
      prefix: string;
      suffix: string;
      value: unknown;
      picked: Map<ReadonlySet<string>, Picked>;
    }[];
    tooLarge: boolean;
  }

  const normalizeSubpathMap = (
    field: unknown,
    requireDotOrHashPrefix: '.' | '#',
  ): PreparedSubpathMap => {
    const map: Record<string, unknown> =
      requireDotOrHashPrefix === '.' &&
      (typeof field === 'string' ||
        Array.isArray(field) ||
        typeof field !== 'object' ||
        field === null ||
        !Object.keys(field).some((key) => key.startsWith('.')))
        ? { '.': field }
        : field && typeof field === 'object' && !Array.isArray(field)
          ? (field as Record<string, unknown>)
          : {};
    const keys = Object.keys(map).filter((k) =>
      requireDotOrHashPrefix === '#' ? k.startsWith('#') : true,
    );
    const result: PreparedSubpathMap = {
      exact: new Map(),
      stars: [],
      tooLarge: Object.keys(map).length > MAX_EXPORTS_KEYS,
    };
    if (!result.tooLarge)
      for (const key of keys) {
        const star = key.indexOf('*');
        if (star < 0) result.exact.set(key, map[key]);
        else
          result.stars.push({
            prefix: key.slice(0, star),
            suffix: key.slice(star + 1),
            value: map[key],
            picked: new Map(),
          });
      }
    result.stars.sort(
      (a, b) =>
        b.prefix.length - a.prefix.length ||
        b.prefix.length + b.suffix.length - (a.prefix.length + a.suffix.length),
    );
    if (
      result.stars.length > MAX_EXPORTS_PATTERNS ||
      result.stars.some((s) => (JSON.stringify(s.value) ?? '').length > MAX_EXPORTS_VALUE_BYTES)
    )
      result.tooLarge = true;
    return result;
  };

  const matchSubpathMap = (
    subpathMap: PreparedSubpathMap,
    subpath: string,
    conditions: ReadonlySet<string>,
  ):
    | { status: 'too-large' }
    | { status: 'not-found' }
    | { status: 'matched'; found: NonNullable<Picked> } => {
    if (subpathMap.tooLarge) return { status: 'too-large' };
    let found: Picked;
    const exact = subpathMap.exact.get(subpath);
    if (exact !== undefined) {
      if (exact === null) return { status: 'not-found' };
      found = pickTarget(exact, conditions);
    } else {
      const pattern = subpathMap.stars.find(
        ({ prefix, suffix }) =>
          subpath.length >= prefix.length + suffix.length &&
          subpath.startsWith(prefix) &&
          subpath.endsWith(suffix),
      );
      if (!pattern) return { status: 'not-found' };
      if (!pattern.picked.has(conditions))
        pattern.picked.set(
          conditions,
          pattern.value === null ? undefined : pickTarget(pattern.value, conditions),
        );
      const picked = pattern.picked.get(conditions);
      if (picked) {
        if (
          picked.target.length > MAX_PATTERN_TARGET_LENGTH ||
          picked.target.split('*').length - 1 > MAX_PATTERN_STARS
        )
          return { status: 'too-large' };
        const matched = subpath.slice(
          pattern.prefix.length,
          subpath.length - pattern.suffix.length,
        );
        found = { ...picked, target: picked.target.replaceAll('*', matched) };
      }
    }
    if (!found) return { status: 'not-found' };
    return { status: 'matched', found };
  };

  const preparedExports = new Map<string, PreparedSubpathMap>();
  const prepareExports = (pkg: WorkspacePackage): PreparedSubpathMap => {
    let known = preparedExports.get(pkg.name);
    if (!known) {
      known = normalizeSubpathMap(pkg.exports, '.');
      preparedExports.set(pkg.name, known);
    }
    return known;
  };

  const viaExports = (
    pkg: WorkspacePackage,
    subpath: string,
    conditions: ReadonlySet<string>,
  ): Resolution => {
    const matched = matchSubpathMap(prepareExports(pkg), subpath, conditions);
    if (matched.status === 'too-large')
      return { class: 'unresolved', package: pkg.name, reason: 'exports-too-large' };
    if (matched.status === 'not-found')
      return { class: 'unresolved', package: pkg.name, reason: 'not-exported' };
    const target = posix.normalize(posix.join(pkg.dir, matched.found.target));
    if (!files.has(target))
      return { class: 'unresolved', package: pkg.name, reason: 'export-target-not-tracked' };
    return {
      class: 'file',
      target,
      rule: `exports:${matched.found.conditions.join('>') || 'string'}`.slice(0, 120),
      package: pkg.name,
    };
  };

  // Prepare `package.json` `"imports"` owners by directory.
  const importsOwners = new Map<string, PackageImportsOwner>();
  for (const pkg of workspace.values()) {
    if (pkg.imports !== undefined && pkg.imports !== null) {
      importsOwners.set(pkg.dir, { dir: pkg.dir, name: pkg.name, imports: pkg.imports });
    }
  }
  if (options.packageImportsByDir) {
    for (const [dir, owner] of options.packageImportsByDir) {
      importsOwners.set(dir, owner);
    }
  }
  const preparedImports = new Map<string, PreparedSubpathMap>();

  const findNearestImportsOwner = (importerDir: string): PackageImportsOwner | undefined => {
    let cur = importerDir;
    for (;;) {
      const found = importsOwners.get(cur);
      if (found) return found;
      if (cur === '') return undefined;
      cur = dirOf(cur);
    }
  };

  /** Resolutions through a package, remembered: a file may name one subpath many times. */
  const memo = new Map<string, Resolution>();
  const viaPackage = (
    pkg: WorkspacePackage,
    specifier: string,
    conditions: ReadonlySet<string>,
  ): Resolution => {
    const key = `${conditions === REQUIRE_CONDITIONS ? 'r' : 'i'}\0${specifier}`;
    const known = memo.get(key);
    if (known) return known;
    const resolved = resolvePackage(pkg, specifier, conditions);
    memo.set(key, resolved);
    return resolved;
  };

  const resolvePackage = (
    pkg: WorkspacePackage,
    specifier: string,
    conditions: ReadonlySet<string>,
  ): Resolution => {
    const subpath = `.${specifier.slice(pkg.name.length)}`;
    if (pkg.exports !== undefined && pkg.exports !== null)
      return viaExports(pkg, subpath, conditions);
    if (subpath === '.') {
      const main = pkg.main ? fileAt(posix.normalize(posix.join(pkg.dir, pkg.main))) : undefined;
      const fallback = main ?? fileAt(posix.join(pkg.dir, 'index'));
      if (fallback?.class === 'file') return { ...fallback, rule: 'main', package: pkg.name };
      return { class: 'unresolved', package: pkg.name, reason: 'no-entry' };
    }
    const deep = fileAt(posix.normalize(posix.join(pkg.dir, subpath)));
    if (deep?.class === 'file') return { ...deep, package: pkg.name };
    return { class: 'unresolved', package: pkg.name, reason: 'subpath-not-tracked' };
  };

  // Prepare `tsconfig` lookup per importer directory, lazily cached.
  const tsconfigByDir = new Map<string, PreparedTsConfig | null>();
  const getTsConfigForDir = (importerDir: string): PreparedTsConfig | undefined => {
    if (!options.tsconfigs || options.tsconfigs.size === 0) return undefined;
    if (tsconfigByDir.has(importerDir)) return tsconfigByDir.get(importerDir) ?? undefined;

    let cur = importerDir;
    let resolved: PreparedTsConfig | null = null;
    for (;;) {
      const tsconfigPath = cur ? `${cur}/tsconfig.json` : 'tsconfig.json';
      const baseConfigPath = cur ? `${cur}/tsconfig.base.json` : 'tsconfig.base.json';

      if (options.tsconfigs.has(tsconfigPath)) {
        const compiled = compileTsConfigChain(tsconfigPath, options.tsconfigs);
        let prepared = buildPreparedTsConfig(compiled);
        // If root/solution `tsconfig.json` has neither `paths` nor `baseUrl`, check sibling `tsconfig.base.json`.
        if (
          prepared.paths === undefined &&
          prepared.baseUrlDir === undefined &&
          options.tsconfigs.has(baseConfigPath)
        ) {
          prepared = buildPreparedTsConfig(compileTsConfigChain(baseConfigPath, options.tsconfigs));
        }
        // A solution file such as the Vite template writes keeps its paths in the ones it names.
        const { references } = options.tsconfigs.get(tsconfigPath) ?? {};
        for (const reference of Array.isArray(references) ? references.slice(0, 8) : []) {
          if (prepared.paths !== undefined || prepared.baseUrlDir !== undefined) break;
          const path: unknown = reference?.path;
          const file =
            typeof path === 'string' &&
            resolveRelativeTsConfigExtends(
              tsconfigPath,
              path.startsWith('.') ? path : `./${path}`,
              options.tsconfigs,
            );
          if (file && dirOf(file) === cur)
            prepared = buildPreparedTsConfig(compileTsConfigChain(file, options.tsconfigs));
        }
        resolved = prepared;
        break;
      }
      if (options.tsconfigs.has(baseConfigPath)) {
        resolved = buildPreparedTsConfig(compileTsConfigChain(baseConfigPath, options.tsconfigs));
        break;
      }
      if (cur === '') break;
      cur = dirOf(cur);
    }

    tsconfigByDir.set(importerDir, resolved);
    return resolved ?? undefined;
  };

  const resolveViaTsConfig = (clean: string, importer: string): Resolution | undefined => {
    const cfg = getTsConfigForDir(dirOf(importer));
    if (!cfg) return undefined;

    if (cfg.paths) {
      let candidates: string[] | undefined;
      let matchedNonTrivialPrefix = false;
      const exactTargets = cfg.paths.exact.get(clean);
      if (exactTargets) {
        candidates = exactTargets;
        matchedNonTrivialPrefix = true;
      } else {
        for (const star of cfg.paths.stars) {
          if (
            clean.length >= star.prefix.length + star.suffix.length &&
            clean.startsWith(star.prefix) &&
            clean.endsWith(star.suffix)
          ) {
            const matched = clean.slice(star.prefix.length, clean.length - star.suffix.length);
            candidates = star.targets.map((t) => t.replaceAll('*', matched));
            if (star.prefix.length > 0) matchedNonTrivialPrefix = true;
            break;
          }
        }
      }
      if (candidates) {
        for (const relTarget of candidates) {
          const joined = posix.normalize(posix.join(cfg.paths.baseDir || '.', relTarget));
          if (joined.startsWith('..') || joined.startsWith('/')) continue;
          const hit = fileAt(joined === '.' ? '' : joined);
          if (hit) return { ...hit, rule: 'tsconfig-paths' };
        }
        if (matchedNonTrivialPrefix && (clean.startsWith('@/') || clean.startsWith('~/'))) {
          return { class: 'unresolved', reason: 'no-tracked-file' };
        }
      }
    }

    if (cfg.baseUrlDir !== undefined) {
      const joined = posix.normalize(posix.join(cfg.baseUrlDir || '.', clean));
      if (!joined.startsWith('..') && !joined.startsWith('/')) {
        const hit = fileAt(joined === '.' ? '' : joined);
        if (hit) return { ...hit, rule: 'tsconfig-baseurl' };
      }
    }

    return undefined;
  };

  /**
   * @param specifier as the source wrote it
   * @param importer repository-relative path of the importing file
   * @param mode `require` for a require call, otherwise `import`
   * @param importedSymbols optional symbols extracted from the import statement
   */
  return function resolve(
    specifier: string,
    importer: string,
    mode: 'import' | 'require' = 'import',
    importedSymbols?: readonly string[],
  ): Resolution {
    const clean = specifier.split('?')[0] ?? specifier;
    const lowerImporter = importer.toLowerCase();
    if (lowerImporter.endsWith('.py') || lowerImporter.endsWith('.pyi'))
      return resolvePython(clean, importer, importedSymbols);
    if (lowerImporter.endsWith('.go')) return resolveGo(clean, importer);
    if (lowerImporter.endsWith('.rs')) return resolveRust(clean, importer);
    if (lowerImporter.endsWith('.swift')) return resolveSwift(clean, importer, importedSymbols);

    if (clean.startsWith('.') || clean.startsWith('/')) {
      if (clean.startsWith('/')) return { class: 'unresolved', reason: 'absolute-path' };
      const candidate = posix.normalize(posix.join(posix.dirname(importer), clean));
      if (candidate.startsWith('..')) return { class: 'unresolved', reason: 'outside-repository' };
      return fileAt(candidate) ?? { class: 'unresolved', reason: 'no-tracked-file' };
    }
    if (clean.startsWith('node:') || BUILTINS.has(clean) || BUILTINS.has(packageName(clean)))
      return { class: 'builtin', package: clean.replace(/^node:/, '') };

    const conditions = mode === 'require' ? REQUIRE_CONDITIONS : IMPORT_CONDITIONS;

    if (clean.startsWith('#')) {
      const owner = findNearestImportsOwner(dirOf(importer));
      if (!owner) return { class: 'unresolved', reason: 'package-imports-not-configured' };
      let map = preparedImports.get(owner.dir);
      if (!map) {
        map = normalizeSubpathMap(owner.imports, '#');
        preparedImports.set(owner.dir, map);
      }
      const matched = matchSubpathMap(map, clean, conditions);
      if (matched.status === 'too-large') {
        return {
          class: 'unresolved',
          reason: 'exports-too-large',
          ...(owner.name ? { package: owner.name } : {}),
        };
      }
      if (matched.status === 'not-found') {
        return {
          class: 'unresolved',
          reason: 'not-imported',
          ...(owner.name ? { package: owner.name } : {}),
        };
      }
      const targetStr = matched.found.target;
      const condLabel = matched.found.conditions.join('>') || 'string';
      if (targetStr.startsWith('./') || targetStr.startsWith('../')) {
        const joined = posix.normalize(posix.join(owner.dir || '.', targetStr));
        if (joined.startsWith('..')) {
          return {
            class: 'unresolved',
            reason: 'outside-repository',
            ...(owner.name ? { package: owner.name } : {}),
          };
        }
        const hit = fileAt(joined);
        if (hit?.class === 'file') {
          return {
            class: 'file',
            target: hit.target,
            rule: `imports:${condLabel}`.slice(0, 120),
            ...(owner.name ? { package: owner.name } : {}),
          };
        }
        return {
          class: 'unresolved',
          reason: 'import-target-not-tracked',
          ...(owner.name ? { package: owner.name } : {}),
        };
      }
      // `#alias` mapped to a workspace or external package specifier
      const mappedPkg = packageName(targetStr);
      const wsPkg = workspace.get(mappedPkg);
      if (wsPkg) return viaPackage(wsPkg, targetStr, conditions);
      if (targetStr.startsWith('node:') || BUILTINS.has(targetStr) || BUILTINS.has(mappedPkg)) {
        return { class: 'builtin', package: targetStr.replace(/^node:/, '') };
      }
      return { class: 'external', package: mappedPkg };
    }

    const name = packageName(clean);
    const pkg = workspace.get(name);
    if (pkg) return viaPackage(pkg, clean, conditions);

    const viaTs = resolveViaTsConfig(clean, importer);
    if (viaTs) return viaTs;

    if (clean.startsWith('@/') || clean.startsWith('~/')) {
      return { class: 'unresolved', reason: 'no-tracked-file' };
    }

    return { class: 'external', package: name };
  };
}

/** What one import leaves open, as a reference that can be resolved again by itself. */
export function openReferences(
  specifier: string,
  names: readonly string[] | undefined,
  resolved: Resolution,
): Array<{ reference: string; reason: string }> {
  const member = (name: string) => `${specifier}${specifier.endsWith('.') ? '' : '.'}${name}`;
  if (resolved.class === 'unresolved') {
    const named = /^\.+$/.test(specifier) ? (names ?? []).filter((name) => name !== '*') : [];
    return named.length > 0
      ? named.map((name) => ({ reference: member(name), reason: resolved.reason }))
      : [{ reference: specifier, reason: resolved.reason }];
  }
  if (resolved.class !== 'file') return [];
  return [
    ...(resolved.missing ?? []).map((name) => ({
      reference: member(name),
      reason: 'no-tracked-file',
    })),
    ...(resolved.left ? [{ reference: specifier, reason: 'too-many-files' }] : []),
  ];
}

export function resolveSpecifier(
  specifier: string,
  importer: string,
  knownFiles: Iterable<string>,
  workspace: ReadonlyMap<string, WorkspacePackage> = new Map(),
  options: ResolverOptions = {},
): Resolution {
  const fileSet =
    knownFiles instanceof Set ? (knownFiles as ReadonlySet<string>) : new Set(knownFiles);
  return createResolver(fileSet, workspace, options)(specifier, importer);
}
