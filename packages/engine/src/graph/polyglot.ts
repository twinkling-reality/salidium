/**
 * Deterministic, linear-time polyglot structural linking for Rust, Python, and Go.
 *
 * Builds directly on `SymbolIndex` (`files`, `decls`, `imports`, `nonTsLinks`) and `OpenSnapshot`
 * without executing code or using backtracking regexes:
 * - Resolves Rust (`crate::`, `super::`, `self::`, workspace crates, `mod`), Python (relative and
 *   package imports), and Go (`go.mod` module imports) inter-file/subsystem edges.
 * - Resolves Rust `trait` -> `impl Trait for Type`, Python `Protocol`/`ABC` -> subclass and
 *   structural-protocol implementations, and Go `interface` -> structural struct implementations
 *   (including cross-package imports).
 */
import { posix } from 'node:path';
import {
  excludeReason,
  isTestLikePath,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
} from '@salidium/views';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import { type Decl, parseManifestMeta, type SymbolIndex } from '../symbols/symbols.ts';

export type PolyglotLanguage = 'rust' | 'py' | 'go';

export interface PolyglotImportEdge {
  lang: PolyglotLanguage;
  fromPath: string;
  toPath: string;
  line: number;
  specifier: string;
}

export interface PolyglotImplTarget {
  declId: number;
  name: string;
  qualified: string;
  kind: string;
  path: string;
  line: number;
  endLine: number;
  mechanism: 'explicit-impl' | 'subclass' | 'structural-protocol' | 'structural-interface';
  loc: Loc;
}

export interface PolyglotExtensionLink {
  lang: PolyglotLanguage;
  extensionKind: 'trait' | 'protocol' | 'abc' | 'interface';
  declId: number;
  name: string;
  qualified: string;
  path: string;
  line: number;
  endLine: number;
  exported: boolean;
  loc: Loc;
  implementations: PolyglotImplTarget[];
}

export interface PolyglotStructuralIndex {
  importEdges: PolyglotImportEdge[];
  extensions: PolyglotExtensionLink[];
  extensionsByDeclId: ReadonlyMap<number, PolyglotExtensionLink>;
  implementationsByInterfaceId: ReadonlyMap<number, PolyglotImplTarget[]>;
  interfacesByImplId: ReadonlyMap<number, number[]>;
}

const MAX_IMPORT_EDGES = 4_000;
const MAX_EXTENSION_CANDIDATES = 512;
const MAX_METHODS_PER_PROTOCOL = 32;
const MAX_STRUCT_SCAN = 512;
const MAX_LINE_SCAN = 200;

function isAllowed(path: string, prefixes?: readonly string[]): boolean {
  if (safeRelPath(path) !== path || excludeReason(path) !== null || overlaySensitiveEntry(path))
    return false;
  if (!prefixes || prefixes.length === 0) return true;
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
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
  const s = Math.max(1, Math.min(safeMax, startLine));
  const e = Math.max(s, Math.min(safeMax, Math.min(s + 24, endLine)));
  return { path, startLine: s, endLine: e, sourceId, commit };
}

function joinDir(base: string, rel: string): string {
  if (!base || base === '.') return rel;
  if (!rel) return base;
  return `${base}/${rel}`;
}

interface PolyglotManifests {
  rustCrateRoots: string[];
  rustCrateNames: Map<string, string>;
  goModules: Array<{ dir: string; module: string }>;
  pyPackageDirs: Set<string>;
}

function collectManifests(snapshot: OpenSnapshot): PolyglotManifests {
  const rustCrateRoots: string[] = [];
  const rustCrateNames = new Map<string, string>();
  const goModules: Array<{ dir: string; module: string }> = [];
  const pyPackageDirs = new Set<string>();

  for (const f of snapshot.manifest.files) {
    const base = f.path.split('/').pop() ?? '';
    if (base === '__init__.py') {
      const dir = posix.dirname(f.path);
      if (dir !== '.') pyPackageDirs.add(dir);
      continue;
    }
    if (base !== 'Cargo.toml' && base !== 'go.mod') continue;
    if (f.size > 200_000) continue;
    const read = snapshot.read(f.path);
    if (!read) continue;
    const meta = parseManifestMeta(f.path, read.text);
    if (!meta) continue;
    if (meta.base === 'Cargo.toml') {
      if (!meta.isTest) rustCrateRoots.push(meta.dir);
      for (const cn of meta.rustCrateNames ?? []) {
        if (!rustCrateNames.has(cn)) rustCrateNames.set(cn, meta.dir);
      }
    } else if (meta.base === 'go.mod' && meta.goModule) {
      goModules.push({ dir: meta.dir, module: meta.goModule });
    }
  }
  rustCrateRoots.sort((a, b) => b.length - a.length);
  goModules.sort((a, b) => b.module.length - a.module.length);
  return { rustCrateRoots, rustCrateNames, goModules, pyPackageDirs };
}

function resolveRustImportPath(
  fromPath: string,
  spec: string,
  fileSet: ReadonlySet<string>,
  manifests: PolyglotManifests,
): string | null {
  let crateDir = '';
  for (const root of manifests.rustCrateRoots) {
    if (root === '' || fromPath.startsWith(`${root}/`)) {
      crateDir = root;
      break;
    }
  }
  const srcCand = joinDir(crateDir, 'src');
  const hasSrc =
    fileSet.has(joinDir(srcCand, 'lib.rs')) ||
    fileSet.has(joinDir(srcCand, 'main.rs')) ||
    fromPath.startsWith(`${srcCand}/`);
  const srcRoot = hasSrc ? srcCand : crateDir;

  const findMod = (baseDir: string, segs: string[]): string | null => {
    for (let len = Math.min(segs.length, 4); len >= 1; len--) {
      const rel = segs.slice(0, len).join('/');
      for (const cand of [joinDir(baseDir, `${rel}.rs`), joinDir(baseDir, `${rel}/mod.rs`)]) {
        if (fileSet.has(cand)) return cand;
      }
    }
    return null;
  };

  const subModDir = (p: string): string => {
    const base = p.split('/').pop() ?? '';
    if (base === 'lib.rs' || base === 'main.rs' || base === 'mod.rs') {
      const d = posix.dirname(p);
      return d === '.' ? '' : d;
    }
    return p.endsWith('.rs') ? p.slice(0, -3) : posix.dirname(p);
  };

  const parentDirOf = (p: string): string | null => {
    const d = posix.dirname(p);
    if (d === '.' || d === '') return null;
    const base = p.split('/').pop() ?? '';
    if (base === 'mod.rs') {
      const up = posix.dirname(d);
      return up === '.' ? '' : up;
    }
    return d;
  };

  const segs = spec.split('::').filter(Boolean);
  if (segs.length === 0) return null;
  if (segs[0] === 'crate') {
    if (segs.length === 1) {
      return fileSet.has(joinDir(srcRoot, 'lib.rs'))
        ? joinDir(srcRoot, 'lib.rs')
        : fileSet.has(joinDir(srcRoot, 'main.rs'))
          ? joinDir(srcRoot, 'main.rs')
          : null;
    }
    return findMod(srcRoot, segs.slice(1));
  }
  if (segs[0] === 'self') {
    const d = subModDir(fromPath);
    const parentD = posix.dirname(fromPath) === '.' ? '' : posix.dirname(fromPath);
    return findMod(d, segs.slice(1)) ?? findMod(parentD, segs.slice(1));
  }
  if (segs[0] === 'super') {
    let dir: string | null = parentDirOf(fromPath);
    let idx = 1;
    while (idx < segs.length && segs[idx] === 'super' && dir !== null) {
      const up = posix.dirname(dir);
      dir = up === '.' ? '' : up;
      idx++;
    }
    if (dir === null) return null;
    if (idx >= segs.length) {
      for (const c of [joinDir(dir, 'mod.rs'), joinDir(dir, 'lib.rs'), joinDir(dir, 'main.rs')]) {
        if (fileSet.has(c)) return c;
      }
      return null;
    }
    return findMod(dir, segs.slice(idx));
  }

  const namedCrate = manifests.rustCrateNames.get(segs[0] as string);
  if (namedCrate !== undefined) {
    const otherSrc = joinDir(namedCrate, 'src');
    const otherRoot =
      fileSet.has(joinDir(otherSrc, 'lib.rs')) || fileSet.has(joinDir(otherSrc, 'main.rs'))
        ? otherSrc
        : namedCrate;
    if (segs.length === 1) {
      for (const c of [joinDir(otherRoot, 'lib.rs'), joinDir(otherRoot, 'main.rs')]) {
        if (fileSet.has(c)) return c;
      }
      return null;
    }
    return findMod(otherRoot, segs.slice(1));
  }

  return findMod(subModDir(fromPath), segs) ?? findMod(srcRoot, segs);
}

function resolvePythonImportPath(
  fromPath: string,
  spec: string,
  imported: string,
  fileSet: ReadonlySet<string>,
): string | null {
  if (!spec) return null;
  // Relative import `.foo` / `..bar`
  if (spec.startsWith('.')) {
    let dots = 0;
    while (dots < spec.length && spec.charCodeAt(dots) === 46) dots++;
    const rest = spec.slice(dots);
    const curDir = posix.dirname(fromPath);
    const parts = curDir === '.' ? [] : curDir.split('/');
    const up = dots - 1;
    if (up > parts.length) return null;
    const baseDir = parts.slice(0, parts.length - up).join('/');
    const modRel = rest ? rest.replace(/\./g, '/') : imported && imported !== '*' ? imported : '';
    if (!modRel) return null;
    for (const cand of [
      joinDir(baseDir, `${modRel}.py`),
      joinDir(baseDir, `${modRel}/__init__.py`),
      ...(rest && imported && imported !== '*'
        ? [joinDir(baseDir, `${modRel}/${imported}.py`)]
        : []),
    ]) {
      if (fileSet.has(cand)) return cand;
    }
    return null;
  }

  // Absolute intra-repo import `pkg.sub` or `src.pkg.sub`
  const relPath = spec.replace(/\./g, '/');
  const candidates = [
    `${relPath}.py`,
    `${relPath}/__init__.py`,
    `src/${relPath}.py`,
    `src/${relPath}/__init__.py`,
  ];
  if (imported && imported !== '*') {
    candidates.push(`${relPath}/${imported}.py`, `src/${relPath}/${imported}.py`);
  }
  // Also try anchoring beneath the top directory of `fromPath` (e.g., `services/api/pkg/...`).
  const topSeg = fromPath.includes('/') ? fromPath.slice(0, fromPath.indexOf('/')) : '';
  if (topSeg) {
    candidates.push(`${topSeg}/${relPath}.py`, `${topSeg}/${relPath}/__init__.py`);
  }
  for (const cand of candidates) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
}

function resolveGoImportTarget(
  spec: string,
  goFilesByDir: ReadonlyMap<string, string[]>,
  manifests: PolyglotManifests,
): string | null {
  const clean = spec.replace(/^["'`]|["'`]$/g, '').trim();
  if (!clean) return null;
  for (const gm of manifests.goModules) {
    if (clean === gm.module || clean.startsWith(`${gm.module}/`)) {
      const tail = clean.length === gm.module.length ? '' : clean.slice(gm.module.length + 1);
      const targetDir = joinDir(gm.dir, tail);
      const files = goFilesByDir.get(targetDir);
      if (files && files.length > 0) return files[0] as string;
    }
  }
  return null;
}

/**
 * Extracts deterministic polyglot module import edges and trait/Protocol/ABC/interface
 * implementation relationships for Rust, Python, and Go in strictly bounded linear time.
 */
const POLYGLOT_INDEX_CACHE = new WeakMap<SymbolIndex, Map<string, PolyglotStructuralIndex>>();

export function buildPolyglotStructuralIndex(input: {
  sourceId: string;
  snapshot: OpenSnapshot;
  symbols: SymbolIndex;
  prefixes?: readonly string[];
}): PolyglotStructuralIndex {
  const { sourceId, snapshot, symbols, prefixes } = input;
  const cacheKey = `${sourceId}\u0000${snapshot.commit}\u0000${prefixes && prefixes.length > 0 ? prefixes.join('\u0001') : '*'}`;
  let byKey = POLYGLOT_INDEX_CACHE.get(symbols);
  const hit = byKey?.get(cacheKey);
  if (hit) return hit;
  const lineCounts = new Map<string, number>();
  const fileSet = new Set<string>();
  const goFilesByDir = new Map<string, string[]>();

  for (const mf of snapshot.manifest.files) {
    if (!isAllowed(mf.path, prefixes)) continue;
    fileSet.add(mf.path);
    lineCounts.set(mf.path, Math.max(1, mf.lines));
    if (mf.path.endsWith('.go') && !isTestLikePath(mf.path)) {
      const dir = posix.dirname(mf.path) === '.' ? '' : posix.dirname(mf.path);
      const list = goFilesByDir.get(dir);
      if (list) list.push(mf.path);
      else goFilesByDir.set(dir, [mf.path]);
    }
  }
  for (const list of goFilesByDir.values()) list.sort();

  const manifests = collectManifests(snapshot);

  // 1. Polyglot inter-file module import edges (Rust, Python, Go).
  const importEdges: PolyglotImportEdge[] = [];
  const seenEdge = new Set<string>();

  for (const f of symbols.filesNow) {
    if (!fileSet.has(f.path)) continue;
    if (f.lang !== 'rust' && f.lang !== 'py' && f.lang !== 'go') continue;
    const lang = f.lang as PolyglotLanguage;

    for (const imp of f.imports) {
      if (importEdges.length >= MAX_IMPORT_EDGES) break;
      let target: string | null = null;
      if (lang === 'rust') {
        target = resolveRustImportPath(f.path, imp.from, fileSet, manifests);
      } else if (lang === 'py') {
        target = resolvePythonImportPath(f.path, imp.from, imp.imported, fileSet);
      } else if (lang === 'go') {
        target = resolveGoImportTarget(imp.from, goFilesByDir, manifests);
      }
      if (!target || target === f.path || !fileSet.has(target)) continue;
      const key = `${f.path}\u0000${target}`;
      if (seenEdge.has(key)) continue;
      seenEdge.add(key);
      importEdges.push({
        lang,
        fromPath: f.path,
        toPath: target,
        line: Math.max(1, imp.line),
        specifier: imp.from.slice(0, 160),
      });
    }

    // Rust `mod child;` declarations also establish parent -> child module edges.
    if (lang === 'rust' && importEdges.length < MAX_IMPORT_EDGES) {
      const read = snapshot.read(f.path);
      if (read) {
        const lines = read.text.split('\n');
        const limit = Math.min(lines.length, MAX_LINE_SCAN);
        for (let i = 0; i < limit; i++) {
          const line = (lines[i] ?? '').slice(0, 200).trim();
          if (!line.includes('mod ') || line.startsWith('//') || line.includes('{')) continue;
          const m = /^(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(line);
          if (!m?.[1]) continue;
          const target = resolveRustImportPath(f.path, `self::${m[1]}`, fileSet, manifests);
          if (!target || target === f.path) continue;
          const key = `${f.path}\u0000${target}`;
          if (seenEdge.has(key)) continue;
          seenEdge.add(key);
          importEdges.push({
            lang: 'rust',
            fromPath: f.path,
            toPath: target,
            line: i + 1,
            specifier: `mod ${m[1]}`,
          });
        }
      }
    }
  }

  // 2. Polyglot extension seams & concrete implementations (Rust traits, Python Protocol/ABC, Go interfaces).
  const extensions: PolyglotExtensionLink[] = [];
  const extensionsByDeclId = new Map<number, PolyglotExtensionLink>();
  const implementationsByInterfaceId = new Map<number, PolyglotImplTarget[]>();
  const interfacesByImplId = new Map<number, number[]>();

  // Pre-collect member method names per container declaration for Python structural Protocol checking and Go cross-package checking.
  const methodsByOwner = new Map<number, Set<string>>();
  const declsByLang: Record<PolyglotLanguage, Decl[]> = { rust: [], py: [], go: [] };

  for (const d of symbols.decls) {
    if (d.local || symbols.isOutdated(d)) continue;
    const f = symbols.files[d.file];
    if (!f || !fileSet.has(f.path) || isTestLikePath(f.path)) continue;
    if (f.lang !== 'rust' && f.lang !== 'py' && f.lang !== 'go') continue;
    declsByLang[f.lang].push(d);
    if (d.member && d.callable && d.container !== null) {
      // Skip Python dunder/private methods when matching Protocol surface.
      if (f.lang === 'py' && d.name.startsWith('_')) continue;
      let set = methodsByOwner.get(d.container);
      if (!set) {
        set = new Set<string>();
        methodsByOwner.set(d.container, set);
      }
      if (set.size < MAX_METHODS_PER_PROTOCOL) set.add(d.name);
    }
  }

  const recordLink = (
    ext: PolyglotExtensionLink,
    implDecl: Decl,
    mechanism: PolyglotImplTarget['mechanism'],
  ): void => {
    const implPath = symbols.pathOf(implDecl);
    const list = ext.implementations;
    if (list.some((x) => x.declId === implDecl.id)) return;
    if (list.length >= 64) return;
    list.push({
      declId: implDecl.id,
      name: implDecl.name,
      qualified: implDecl.qualified,
      kind: implDecl.kind,
      path: implPath,
      line: implDecl.line,
      endLine: implDecl.endLine,
      mechanism,
      loc: makeLoc(
        sourceId,
        snapshot.commit,
        implPath,
        implDecl.line,
        implDecl.endLine,
        lineCounts.get(implPath) ?? 1,
      ),
    });
    const rev = interfacesByImplId.get(implDecl.id);
    if (rev) {
      if (!rev.includes(ext.declId)) rev.push(ext.declId);
    } else {
      interfacesByImplId.set(implDecl.id, [ext.declId]);
    }
  };

  // --- Rust traits -> concrete struct/enum/impl blocks ---
  const rustTraits = declsByLang.rust
    .filter((d) => d.kind === 'interface' && d.container === null)
    .slice(0, MAX_EXTENSION_CANDIDATES);
  const rustConcrete = declsByLang.rust
    .filter(
      (d) => (d.kind === 'class' || d.kind === 'type' || d.kind === 'impl') && d.impls.length > 0,
    )
    .slice(0, MAX_STRUCT_SCAN);

  for (const tr of rustTraits) {
    const path = symbols.pathOf(tr);
    const ext: PolyglotExtensionLink = {
      lang: 'rust',
      extensionKind: 'trait',
      declId: tr.id,
      name: tr.name,
      qualified: tr.qualified,
      path,
      line: tr.line,
      endLine: tr.endLine,
      exported: tr.exported,
      loc: makeLoc(sourceId, snapshot.commit, path, tr.line, tr.endLine, lineCounts.get(path) ?? 1),
      implementations: [],
    };
    for (const c of rustConcrete) {
      if (c.id === tr.id) continue;
      if (c.impls.includes(tr.name)) {
        recordLink(ext, c, 'explicit-impl');
      }
    }
    extensions.push(ext);
    extensionsByDeclId.set(tr.id, ext);
    implementationsByInterfaceId.set(tr.id, ext.implementations);
  }

  // --- Python Protocol & ABC -> explicit subclasses + structural Protocol implementations ---
  const pyInterfaces = declsByLang.py
    .filter((d) => d.kind === 'interface' && d.container === null)
    .slice(0, MAX_EXTENSION_CANDIDATES);
  const pyClasses = declsByLang.py
    .filter((d) => d.kind === 'class' && d.container === null)
    .slice(0, MAX_STRUCT_SCAN);

  for (const iface of pyInterfaces) {
    const path = symbols.pathOf(iface);
    const read = snapshot.read(path);
    const headerLine = read ? (read.text.split('\n')[iface.line - 1] ?? '') : '';
    const isProtocol = /\bProtocol\b/.test(headerLine);
    const extKind: 'protocol' | 'abc' = isProtocol ? 'protocol' : 'abc';

    const ext: PolyglotExtensionLink = {
      lang: 'py',
      extensionKind: extKind,
      declId: iface.id,
      name: iface.name,
      qualified: iface.qualified,
      path,
      line: iface.line,
      endLine: iface.endLine,
      exported: iface.exported,
      loc: makeLoc(
        sourceId,
        snapshot.commit,
        path,
        iface.line,
        iface.endLine,
        lineCounts.get(path) ?? 1,
      ),
      implementations: [],
    };

    const requiredMethods = [...(methodsByOwner.get(iface.id) ?? [])];
    for (const cls of pyClasses) {
      if (cls.id === iface.id) continue;
      if (cls.base === iface.name || cls.impls.includes(iface.name)) {
        recordLink(ext, cls, 'subclass');
        continue;
      }
      if (isProtocol && requiredMethods.length > 0) {
        const clsMethods = methodsByOwner.get(cls.id);
        if (clsMethods && requiredMethods.every((m) => clsMethods.has(m))) {
          recordLink(ext, cls, 'structural-protocol');
        }
      }
    }

    extensions.push(ext);
    extensionsByDeclId.set(iface.id, ext);
    implementationsByInterfaceId.set(iface.id, ext.implementations);
  }

  // --- Go interfaces -> structural struct satisfaction (via SymbolIndex + method sets) ---
  const goInterfaces = declsByLang.go
    .filter((d) => d.kind === 'interface' && d.container === null)
    .slice(0, MAX_EXTENSION_CANDIDATES);
  const goStructs = declsByLang.go
    .filter((d) => d.kind === 'class' && d.container === null)
    .slice(0, MAX_STRUCT_SCAN);

  for (const iface of goInterfaces) {
    const path = symbols.pathOf(iface);
    const ext: PolyglotExtensionLink = {
      lang: 'go',
      extensionKind: 'interface',
      declId: iface.id,
      name: iface.name,
      qualified: iface.qualified,
      path,
      line: iface.line,
      endLine: iface.endLine,
      exported: iface.exported,
      loc: makeLoc(
        sourceId,
        snapshot.commit,
        path,
        iface.line,
        iface.endLine,
        lineCounts.get(path) ?? 1,
      ),
      implementations: [],
    };
    const reqMethods = [...(methodsByOwner.get(iface.id) ?? [])];
    for (const st of goStructs) {
      if (st.id === iface.id) continue;
      if (st.impls.includes(iface.name)) {
        recordLink(ext, st, 'structural-interface');
        continue;
      }
      if (reqMethods.length > 0) {
        const stMethods = methodsByOwner.get(st.id);
        if (stMethods && reqMethods.every((m) => stMethods.has(m))) {
          recordLink(ext, st, 'structural-interface');
        }
      }
    }

    extensions.push(ext);
    extensionsByDeclId.set(iface.id, ext);
    implementationsByInterfaceId.set(iface.id, ext.implementations);
  }

  for (const ext of extensions) {
    ext.implementations.sort(
      (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.name.localeCompare(b.name),
    );
  }

  const result: PolyglotStructuralIndex = {
    importEdges,
    extensions,
    extensionsByDeclId,
    implementationsByInterfaceId,
    interfacesByImplId,
  };
  if (!byKey) {
    byKey = new Map();
    POLYGLOT_INDEX_CACHE.set(symbols, byKey);
  }
  if (byKey.size >= 8) {
    const oldest = byKey.keys().next().value;
    if (oldest !== undefined) byKey.delete(oldest);
  }
  byKey.set(cacheKey, result);
  return result;
}
