/**
 * Soundness-honest dead-code and unreferenced-export diagnostics.
 *
 * Hard soundness invariant:
 * - A symbol is ONLY labeled `proved-unused` when ALL of the following hold simultaneously:
 *   1. `PreciseIndex` is available AND `precise.buildComplete === true`.
 *   2. `precise.callers(declId)` reports `tier.complete === true`, `tier.open === 0`,
 *      `tier.found === 0`, zero value uses (`jsx/argument/other`), and zero `tier.reasons`.
 *   3. `precise.references(declId).length === 0`, `precise.renders(declId).length === 0`,
 *      and zero interface/base override chains (`ancestors` / `implementations`).
 *   4. Zero `SymbolIndex` non-self references or imports across the snapshot.
 *   5. Zero `SourceLinks` / `WorkspaceLinks` protocol, bridge, or package-export consumers,
 *      and the symbol is not re-exported from a public (non-private) package entrypoint.
 *   6. Declaration is a runtime-callable/value declaration (not a type-only interface/type alias).
 *   7. Nothing outside the code can load it: no framework by the name of its file, no user of a
 *      package that is published, and no command or setting in `package.json`.
 * - Any symbol with zero resolved callers that fails ANY proof condition above is explicitly
 *   labeled `unproved` with exact `unprovedReasons[]` and is NEVER falsely flagged dead.
 */

import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';

import { inPrefixes, isTestPath, type Loc } from '@salidium/views';
import { useFinder } from '../graph/uses.ts';
import { extractLinks } from '../links/extract.ts';
import { importResolver } from '../links/import-map.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { SourceLinks } from '../links/types.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { SymbolIndex } from '../symbols/symbols.ts';

export type UnusedExportStatus = 'proved-unused' | 'unproved';

export interface UnreferencedExportItem {
  id: string;
  name: string;
  qualified: string;
  kind: string;
  exported: boolean;
  path: string;
  subsystem: string;
  loc: Loc;
  status: UnusedExportStatus;
  confidence: 'compiler-proved' | 'unproved';
  reasons: string[];
  openSites: number;
  buildComplete: boolean;
}

export interface UnreferencedExportsReport {
  sourceId: string;
  commit: string;
  compilerBacked: boolean;
  compilerBuildComplete: boolean;
  provedUnusedCount: number;
  unprovedCount: number;
  /** At most `maxItems` of them, the proved ones first. */
  items: UnreferencedExportItem[];
  elapsedMs: number;
}

export interface AnalyzeUnreferencedExportsInput {
  sourceId: string;
  snapshot: OpenSnapshot;
  symbols?: SymbolIndex | null;
  precise?: PreciseIndex | null;
  sourceLinks?: SourceLinks | null;
  workspaceLinks?: WorkspaceLinks | null;
  prefixes?: readonly string[];
  archDepth?: number;
  /** Include non-exported top-level declarations as well as exported ones (default false). */
  includeInternal?: boolean;
  maxItems?: number;
}

const RUNTIME_PROVABLE_KINDS = new Set(['function', 'method', 'class', 'constructor', 'variable']);
const RUNTIME_ENTRYPOINT_NAMES = new Set([
  'main',
  'default',
  'handler',
  'fetch',
  'activate',
  'deactivate',
  'up',
  'down',
  ...['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
]);
/** Files that a framework, a build or a test runner loads by their name or folder, never by an import. */
const LOADED_BY_NAME = [
  // Next.js, Remix, SvelteKit, Nuxt, Astro
  /(?:^|\/)app\/(?:.*\/)?(?:page|layout|route|loading|error|global-error|not-found|forbidden|unauthorized|template|default|icon|apple-icon|opengraph-image|twitter-image|sitemap|robots|manifest)\.[cm]?[jt]sx?$/,
  /(?:^|\/)app\/(?:root|routes|entry\.\w+|routes\/.+)\.[cm]?[jt]sx?$/,
  /(?:^|\/)routes\/(?:.*\/)?\+[\w.@-]+$/,
  /(?:^|\/)(?:pages|server\/(?:api|routes|middleware|plugins))\/.+\.[cm]?[jt]sx?$/,
  /(?:^|\/)(?:middleware|proxy|instrumentation(?:-client)?|hooks(?:\.\w+)?)\.[cm]?[jt]s$/,
  /\.(?:config|setup|story|stories)\.[cm]?[jt]sx?$/,
  /(?:^|\/)\.storybook\//,
  /(?:^|\/)(?:migrations?|seeds?|seeders|versions)\//,
  /(?:^|\/)(?:conftest|setup|manage|settings|urls|wsgi|asgi|admin|apps)\.py$/,
];
const DEFAULT_MAX_ITEMS = 60;
const HARD_MAX_ITEMS = 200;

function subsystemOfPath(path: string, depth: number): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  const dirs = parts.slice(0, -1);
  return dirs.slice(0, Math.min(depth, dirs.length)).join('/');
}

function makeLoc(
  sourceId: string,
  commit: string,
  path: string,
  startLine: number,
  endLine: number,
  maxLines: number,
): Loc {
  const safeMax = Math.max(1, maxLines);
  const s = Math.max(1, Math.min(safeMax, Math.floor(startLine)));
  const e = Math.max(s, Math.min(safeMax, Math.floor(endLine)));
  return { sourceId, commit, path, startLine: s, endLine: e };
}

interface PackageEntryInfo {
  publicEntryFiles: Set<string>;
  packageExportFiles: Set<string>;
  packageNamesByDir: Map<string, string>;
  /** Whether the people who install a published package can load this name from this file. */
  givenOut(path: string, name: string): boolean;
  /** Files that a command or a setting in a `package.json` names. */
  namedFiles: ReadonlySet<string>;
}

/** Fields of `package.json` that name no file which a program loads. */
const NOT_LOADED = new Set([
  ...['name', 'version', 'description', 'keywords', 'author', 'license', 'homepage', 'repository'],
  ...['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'files'],
  ...['main', 'module', 'types', 'typings', 'exports', 'imports', 'bin', 'workspaces', 'private'],
]);
const CODE_EXT = /(?:\.d)?\.[cm]?[jt]sx?$/;
const stemOf = (path: string): string => path.replace(CODE_EXT, '');
/** Where the source of a built file is, as most packages keep it. */
const sourceOf = (path: string): string => path.replace(/(^|\/)(?:dist|build|out|lib)\//, '$1src/');

/** Every name that one of the entry files gives on with `export ... from`, over any number of files. */
function passedOn(
  snapshot: OpenSnapshot,
  symbols: SymbolIndex,
  entries: readonly string[],
): (path: string, name: string) => boolean {
  const whole = new Set(entries);
  const some = new Map<string, Set<string>>();
  if (entries.length === 0) return () => false;
  const byPath = new Map(symbols.filesNow.map((f) => [f.path, f]));
  const resolver = importResolver(
    new Set(snapshot.manifest.files.map((f) => f.path)),
    (p) => snapshot.read(p)?.text ?? null,
  );
  const queue = [...entries];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    const file = byPath.get(path);
    if (!file) continue;
    const from = (spec: string): string | null => {
      const target = resolver.resolve(path as string, { line: 1, kind: 'js', spec });
      return typeof target === 'object' ? target.to : null;
    };
    const all = whole.has(path);
    const own = some.get(path);
    const give = (spec: string, names: Iterable<string> | null): void => {
      const to = from(spec);
      if (to === null || whole.has(to)) return;
      if (names === null) whole.add(to);
      else {
        const known = some.get(to) ?? new Set<string>();
        const before = known.size;
        for (const n of names) known.add(n);
        some.set(to, known);
        if (known.size === before) return;
      }
      queue.push(to);
    };
    for (const re of file.reexports) {
      if (re.names === null) give(re.from, all ? null : (own ?? []));
      else {
        const names = [...re.names]
          .filter(([out]) => all || own?.has(out))
          .map(([, inside]) => inside);
        // Which declaration is the default one is not kept.
        if (names.length > 0) give(re.from, names.includes('default') ? null : names);
      }
    }
    // `export * as pay from './pay'` is kept as an import.
    for (const imp of file.imports) {
      if (imp.imported === '*' && imp.reexport && (all || own?.has(imp.local)))
        give(imp.from, null);
    }
  }
  return (path, name) => whole.has(path) || some.get(path)?.has(name) === true;
}

function collectPackageEntryInfo(snapshot: OpenSnapshot, symbols: SymbolIndex): PackageEntryInfo {
  const publicEntryFiles = new Set<string>();
  const packageExportFiles = new Set<string>();
  const packageNamesByDir = new Map<string, string>();
  const namedFiles = new Set<string>();
  /** Folders of published packages that do not say what they give out: every file can be loaded. */
  const openDirs = new Set<string>();
  /** What stands before and behind the `*` of a target like `./dist/*.js`. */
  const folders: [string, string][] = [];
  const byStem = new Map<string, string[]>();
  for (const { path } of snapshot.manifest.files) {
    if (!CODE_EXT.test(path)) continue;
    const stem = stemOf(path);
    const same = byStem.get(stem);
    if (same) same.push(path);
    else byStem.set(stem, [path]);
  }

  const collectStrings = (val: unknown, out: string[]): void => {
    if (typeof val === 'string') {
      out.push(val);
      return;
    }
    if (val && typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) {
        collectStrings(v, out);
      }
    }
  };

  for (const mf of snapshot.manifest.files) {
    const base = mf.path.split('/').pop();
    if (base !== 'package.json' || mf.size > 200_000) continue;
    const read = snapshot.read(mf.path);
    if (!read) continue;
    try {
      const pkg = JSON.parse(read.text) as Record<string, unknown>;
      const dir = posix.dirname(mf.path) === '.' ? '' : posix.dirname(mf.path);
      const isPrivate = pkg.private === true;
      // npm publishes no package without a name and a version.
      const published = !isPrivate && Boolean(pkg.name) && Boolean(pkg.version);
      if (published && pkg.exports === undefined) openDirs.add(dir);
      if (typeof pkg.name === 'string') packageNamesByDir.set(dir, pkg.name);

      const rawTargets: string[] = [];
      for (const field of ['main', 'module', 'types', 'exports', 'bin']) {
        if (pkg[field] !== undefined) collectStrings(pkg[field], rawTargets);
      }
      const entry = symbols.entryOf(dir);
      if (entry) {
        packageExportFiles.add(entry);
        if (!isPrivate) publicEntryFiles.add(entry);
      }
      const said: string[] = [];
      for (const [field, value] of Object.entries(pkg)) {
        if (!NOT_LOADED.has(field)) collectStrings(value, said);
      }
      // Code in a command (`node -e "require('./pay').total()"`) says itself which name it uses.
      const words = said.join('\n').replace(/\b(?:require|import)\(\s{0,9}['"`][^'"`]*/g, ' ');
      for (const word of words.split(/[^\w@./-]+/)) {
        if (!/[./]/.test(word)) continue;
        const stem = stemOf(posix.normalize(dir ? `${dir}/${word}` : word));
        for (const path of [...(byStem.get(stem) ?? []), ...(byStem.get(sourceOf(stem)) ?? [])])
          namedFiles.add(path);
      }
      for (const raw of rawTargets) {
        const clean = raw.replace(/^\.\//, '');
        const joined = dir ? posix.normalize(`${dir}/${clean}`) : posix.normalize(clean);
        const source = sourceOf(joined);
        const mappedSrc = source.replace(/\.(?:js|mjs|cjs|d\.ts)$/, '.ts');
        if (!isPrivate && raw.includes('*') && folders.length < 500) {
          for (const target of [joined, source]) {
            const stem = stemOf(target);
            folders.push([stem.slice(0, stem.indexOf('*')), stem.slice(stem.lastIndexOf('*') + 1)]);
          }
        }
        for (const cand of [joined, mappedSrc]) {
          packageExportFiles.add(cand);
          if (!isPrivate) publicEntryFiles.add(cand);
        }
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  const open = snapshot.manifest.files
    .map((f) => f.path)
    .filter(
      (path) =>
        publicEntryFiles.has(path) ||
        (CODE_EXT.test(path) &&
          ((openDirs.size > 0 && openDirs.has(symbols.manifestOf(path) ?? '\0')) ||
            folders.some(
              ([before, behind]) => path.startsWith(before) && stemOf(path).endsWith(behind),
            ))),
    );
  return {
    publicEntryFiles,
    packageExportFiles,
    packageNamesByDir,
    givenOut: passedOn(snapshot, symbols, open),
    namedFiles,
  };
}

/**
 * Analyzes exported (and optionally internal) declarations for unreferenced/dead symbols
 * with strict compiler-soundness honesty.
 */
export function analyzeUnreferencedExports(
  input: AnalyzeUnreferencedExportsInput,
): UnreferencedExportsReport {
  const started = performance.now();
  const depth = Math.max(1, Math.min(4, input.archDepth ?? 2));
  const maxItems = Math.max(1, Math.min(HARD_MAX_ITEMS, input.maxItems ?? DEFAULT_MAX_ITEMS));
  const includeInternal = input.includeInternal === true;

  const { sourceId, snapshot } = input;
  const symbols = input.symbols ?? SymbolIndex.build(snapshot);
  const precise = input.precise ?? null;
  const sourceLinks = input.sourceLinks ?? extractLinks(sourceId, snapshot, { deadlineMs: 1_500 });
  const workspaceLinks = input.workspaceLinks ?? null;

  const lineCounts = new Map<string, number>();
  for (const mf of snapshot.manifest.files) {
    lineCounts.set(mf.path, Math.max(1, mf.lines));
  }

  const pkgInfo = collectPackageEntryInfo(snapshot, symbols);

  // Collect package names consumed by other repos in WorkspaceLinks.
  const crossRepoConsumedPackages = new Set<string>();
  const crossRepoTargetPaths = new Set<string>();
  if (workspaceLinks) {
    for (const l of workspaceLinks.links) {
      if (l.kind === 'package') crossRepoConsumedPackages.add(l.key);
      for (const t of l.to) {
        if (t.sourceId === sourceId) crossRepoTargetPaths.add(`${t.path}:${t.line}`);
      }
    }
  }

  // Group SourceLinks endpoints by path so protocol/bridge/package providers are never falsely flagged dead.
  const endpointsByPath = new Map<string, Array<{ line: number; kind: string; key: string }>>();
  for (const ep of sourceLinks.endpoints) {
    const list = endpointsByPath.get(ep.path);
    const rec = { line: ep.line, kind: ep.kind, key: ep.key };
    if (list) list.push(rec);
    else endpointsByPath.set(ep.path, [rec]);
  }

  // Track which files/names are re-exported or imported in any file via SymbolIndex.
  const importedNames = new Set<string>();
  /** Names that a file takes under another one: `from shop import total as sum`. */
  const renamed = new Set<string>();
  for (const f of symbols.filesNow) {
    for (const imp of f.imports) {
      if (imp.imported && imp.imported !== '*') importedNames.add(imp.imported);
      if (imp.imported !== imp.local) renamed.add(imp.imported);
      if (imp.local && imp.local !== '*') importedNames.add(imp.local);
    }
    for (const re of f.reexports) {
      if (re.names) {
        for (const [k, v] of re.names) {
          importedNames.add(k);
          importedNames.add(v);
        }
      }
    }
  }

  const finder = useFinder(snapshot, symbols);
  /** What has a caller, by its file and its name. */
  const called = new Set<string>();
  for (const d of symbols.decls)
    if (!d.local && symbols.callers(d.id).resolved.length > 0)
      called.add(`${symbols.pathOf(d)}\0${d.qualified}`);
  const places = new Map<string, { paths: Set<string>; first: number; last: number }>();
  /** In which files a name stands, and between which lines. Kept: thousands of methods can be called `get`. */
  const placesOf = (name: string) => {
    let found = places.get(name);
    if (!found) {
      found = { paths: new Set(), first: Number.POSITIVE_INFINITY, last: 0 };
      for (const r of symbols.refs(name)) {
        if (found.paths.size < 2) found.paths.add(r.path);
        found.first = Math.min(found.first, r.line);
        found.last = Math.max(found.last, r.line);
      }
      places.set(name, found);
    }
    return found;
  };
  const items: UnreferencedExportItem[] = [];
  let seq = 1;
  const seenKey = new Set<string>();

  for (const d of symbols.decls) {
    if (d.local || symbols.isOutdated(d)) continue;
    if (!includeInternal && !d.exported) continue;
    if (d.member && !d.exported) continue;
    const path = symbols.pathOf(d);
    if (isTestPath(path)) continue;
    if (input.prefixes && input.prefixes.length > 0 && !inPrefixes(path, input.prefixes)) continue;

    const dedup = `${path}\u0000${d.qualified}\u0000${d.line}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);

    // Check if the declaration is already clearly used via SymbolIndex callers or non-self refs.
    const symCallers = symbols.callers(d.id);
    if (symCallers.resolved.length > 0) continue;
    // Python writes the shapes of a call as declarations of their own (`@overload`), and Rust one for each system.
    if (called.has(`${path}\0${d.qualified}`)) continue;

    const pMatch = precise
      ? precise
          .declsInFile(path)
          .find((pd) => !pd.overload && pd.name === d.name && Math.abs(pd.line - d.line) <= 2)
      : undefined;

    if (pMatch && precise) {
      const { tier } = precise.callers(pMatch.id);
      // Already has compiler-resolved callers -> live symbol, skip.
      if (tier.found > 0) continue;
      const refs = precise.references(pMatch.id);
      if (refs.length > 0) continue;
      if (precise.renders(pMatch.id).length > 0) continue;
    }

    // Check if a LinkIndexes endpoint lives inside this declaration span (HTTP route, Tauri command, gRPC, etc.).
    const fileEps = endpointsByPath.get(path) ?? [];
    const providesContract = fileEps.some(
      (ep) =>
        ep.kind !== 'package' && ep.line >= Math.max(1, d.line - 2) && ep.line <= d.endLine + 1,
    );
    if (providesContract) continue;

    // Now determine whether this zero-caller symbol is strictly `proved-unused` or must stay `unproved`.
    const unprovedReasons: string[] = [];
    let openSites = 0;

    if (!precise) {
      unprovedReasons.push('no-compiler-index');
    } else if (!precise.buildComplete) {
      unprovedReasons.push('build-partial');
    }

    if (!RUNTIME_PROVABLE_KINDS.has(d.kind)) {
      unprovedReasons.push('type-only-declaration');
    }

    if (RUNTIME_ENTRYPOINT_NAMES.has(d.name)) {
      unprovedReasons.push('runtime-entrypoint-name');
    }

    if (pkgInfo.publicEntryFiles.has(path)) {
      unprovedReasons.push('public-package-entrypoint');
    } else if (pkgInfo.givenOut(path, d.name)) {
      unprovedReasons.push('given-out-by-package');
    }
    if (LOADED_BY_NAME.some((p) => p.test(path))) unprovedReasons.push('loaded-by-file-name');
    if (pkgInfo.namedFiles.has(path)) unprovedReasons.push('named-in-package-json');

    const pkgDir = symbols.manifestOf(path);
    if (pkgDir !== null) {
      const pkgName = pkgInfo.packageNamesByDir.get(pkgDir);
      if (
        pkgName &&
        crossRepoConsumedPackages.has(pkgName) &&
        pkgInfo.packageExportFiles.has(path)
      ) {
        unprovedReasons.push('cross-service-package-consumer');
      }
    }

    for (let ln = d.line; ln <= Math.min(d.endLine, d.line + 5); ln++) {
      if (crossRepoTargetPaths.has(`${path}:${ln}`)) {
        unprovedReasons.push('cross-service-link-target');
        break;
      }
    }

    if (pMatch && precise) {
      const { tier } = precise.callers(pMatch.id);
      openSites = tier.open;
      if (!tier.complete) {
        for (const r of tier.reasons) {
          if (!unprovedReasons.includes(r)) unprovedReasons.push(r);
        }
        if (tier.reasons.length === 0) unprovedReasons.push('compiler-incomplete');
      }
      if (tier.open > 0 && !unprovedReasons.includes('open-compiler-sites')) {
        unprovedReasons.push('open-compiler-sites');
      }
      if (
        precise.ancestors(pMatch.id).length > 0 ||
        precise.implementations(pMatch.id).length > 0
      ) {
        unprovedReasons.push('interface-or-override-chain');
      }
    } else if (precise) {
      unprovedReasons.push('symbol-not-in-compiler-index');
    }

    // Check SymbolIndex non-self textual/symbol references outside this declaration's own line range.
    const { paths, first, last } = placesOf(d.name);
    if ([...paths].some((p) => p !== path) || first < d.line || last > d.endLine) {
      if (precise && pMatch && unprovedReasons.length === 0) {
        // Compiler saw 0 calls/refs, yet another file mentions the identifier (e.g., type annotation or dynamic key).
        unprovedReasons.push('external-identifier-reference');
      } else if (!precise) {
        continue;
      }
    }

    if (symCallers.possible.length > 0) {
      if (!unprovedReasons.includes('possible-dynamic-caller'))
        unprovedReasons.push('possible-dynamic-caller');
    }

    if (importedNames.has(d.name) && unprovedReasons.length === 0) {
      // Imported or re-exported by name in another file -> conservative unproved unless compiler proves zero uses & zero re-export escapes.
      const importedByOtherFile = symbols.filesNow.some(
        (f) => f.path !== path && f.imports.some((im) => im.imported === d.name),
      );
      if (importedByOtherFile) unprovedReasons.push('imported-by-another-file');
    }

    // The index keeps no name in the type of a variable or in the body of a type.
    if ((CODE_EXT.test(path) || renamed.has(d.name)) && finder.usesOf(d).length > 0) {
      if (unprovedReasons.length > 0) continue;
      unprovedReasons.push('external-identifier-reference');
    }

    const provedUnused =
      Boolean(precise && precise.buildComplete && pMatch) &&
      openSites === 0 &&
      unprovedReasons.length === 0;

    items.push({
      id: `UNU-${String(seq++).padStart(3, '0')}`,
      name: d.name,
      qualified: d.qualified,
      kind: d.kind,
      exported: d.exported,
      path,
      subsystem: subsystemOfPath(path, depth),
      loc: makeLoc(sourceId, snapshot.commit, path, d.line, d.endLine, lineCounts.get(path) ?? 1),
      status: provedUnused ? 'proved-unused' : 'unproved',
      confidence: provedUnused ? 'compiler-proved' : 'unproved',
      reasons: provedUnused ? ['compiler-complete-zero-callers-zero-consumers'] : unprovedReasons,
      openSites,
      buildComplete: precise?.buildComplete ?? false,
    });
  }

  // Sort proved-unused first, then deterministic by path and line.
  items.sort(
    (a, b) =>
      (a.status === 'proved-unused' ? 0 : 1) - (b.status === 'proved-unused' ? 0 : 1) ||
      a.path.localeCompare(b.path) ||
      a.loc.startLine - b.loc.startLine ||
      a.qualified.localeCompare(b.qualified),
  );

  const bounded = items.slice(0, maxItems);
  // Of all of them, not only of those that are listed.
  const provedUnusedCount = items.filter((i) => i.status === 'proved-unused').length;
  const unprovedCount = items.length - provedUnusedCount;

  return {
    sourceId,
    commit: snapshot.commit,
    compilerBacked: precise !== null,
    compilerBuildComplete: precise?.buildComplete ?? false,
    provedUnusedCount,
    unprovedCount,
    items: bounded,
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
