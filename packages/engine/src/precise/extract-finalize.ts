/**
 * Stage 4 analysis pass: closes re-export module escapes, builds override/implementation links,
 * propagates external base inheritance and constructors, opens dynamic script/global roots, and
 * assembles final PreciseFacts.
 */
import { oneLine } from './extract-ast.ts';
import type { ExtractState } from './extract-state.ts';
import {
  ANALYZER,
  PRECISE_SCHEMA,
  type PreciseDecl,
  type PreciseFacts,
  type PreciseHow,
} from './extract-types.ts';

export function finalizePreciseFacts(state: ExtractState): PreciseFacts {
  const {
    options,
    plan,
    vfs,
    scriptFiles,
    timings,
    decls,
    calls,
    valueRefs,
    nameUses,
    memberReads,
    aliasNames,
    scriptOpenedTargets,
    moduleEscapes,
    typeOpens,
    decorated,
    bases,
    externalBases,
    analysed,
    globalStringCode,
    unresolvedImports,
    scriptNames,
    scriptComputedPaths,
    ignoredConfig,
    reexports,
    escapes,
    pushAliasName,
    pushUnresolvedImport,
  } = state;
  if (state.projectCovariantMutableOpaqueSite && state.projectOpaqueSlotCallableOrBridgeSite) {
    globalStringCode.push(state.projectOpaqueSlotCallableOrBridgeSite);
    state.computedAny++;
  }
  if (state.projectDroppedWidthCapSite && state.projectReexposedWidthCapSite) {
    globalStringCode.push(state.projectReexposedWidthCapSite);
    state.computedAny++;
  }

  // A module object used whole reaches every top-level declaration of its file and of every file
  // it re-exports.
  const closure = new Map<string, string[]>();
  const escapedFiles = new Set<string>();
  for (const e of escapes) {
    let files = closure.get(e.file);
    if (!files) {
      const seenFiles = new Set<string>([e.file]);
      const queue = [e.file];
      while (queue.length > 0 && seenFiles.size < 2_000) {
        for (const next of reexports.get(queue.shift() as string) ?? []) {
          if (!seenFiles.has(next)) {
            seenFiles.add(next);
            queue.push(next);
          }
        }
      }
      files = [...seenFiles];
      closure.set(e.file, files);
    }
    for (const file of files) {
      escapedFiles.add(file);
      if (moduleEscapes.length >= 100_000) state.partial = true;
      else moduleEscapes.push({ path: e.path, line: e.line, file });
    }
  }

  // Members by owner and name, then each member's nearest same-named member up every base chain.
  const membersOf = new Map<number, Map<string, number>>();
  const ctorIn = new Map<number, number[]>();
  for (const d of decls) {
    if (d.container === null) continue;
    if (d.kind === 'constructor')
      ctorIn.set(d.container, [...(ctorIn.get(d.container) ?? []), d.id]);
    if (
      d.kind !== 'method' &&
      d.kind !== 'member' &&
      d.kind !== 'property' &&
      d.kind !== 'accessor'
    )
      continue;
    const m = membersOf.get(d.container) ?? new Map<string, number>();
    if (!m.has(d.name)) m.set(d.name, d.id);
    membersOf.set(d.container, m);
  }
  const links: { member: number; impl: number }[] = [];
  for (const [owner, members] of membersOf) {
    if (!bases.has(owner)) continue;
    for (const [name, impl] of members) {
      const seen = new Set<number>([owner]);
      const queue = [...(bases.get(owner) ?? [])];
      let steps = 0;
      while (queue.length > 0 && steps++ < 64) {
        const base = queue.shift() as number;
        if (seen.has(base)) continue;
        seen.add(base);
        const member = membersOf.get(base)?.get(name);
        if (member !== undefined) links.push({ member, impl });
        else for (const b of bases.get(base) ?? []) queue.push(b);
      }
    }
  }
  // A class whose ancestor has a base outside the snapshot inherits that.
  for (let changed = true, rounds = 0; changed && rounds < 64; rounds++) {
    changed = false;
    for (const [owner, set] of bases) {
      if (externalBases.has(owner)) continue;
      for (const b of set)
        if (externalBases.has(b)) {
          externalBases.add(owner);
          changed = true;
          break;
        }
    }
  }
  // The constructor that runs when a class is constructed: its own (every overload signature with
  // its body), else the nearest base class's.
  const ctorOf = (cls: number): number[] => {
    let c: number | undefined = cls;
    for (let steps = 0; c !== undefined && steps < 64; steps++) {
      const own = ctorIn.get(c);
      if (own !== undefined) return own;
      c = [...(bases.get(c) ?? [])].find((b) => (decls[b] as PreciseDecl).kind === 'class');
    }
    return [];
  };
  // `new C()` and `super()` run the constructor; a class used as a value may be constructed anywhere.
  for (const c of calls) {
    for (const t of [...c.targets]) {
      if ((decls[t] as PreciseDecl).kind !== 'class') continue;
      for (const ctor of ctorOf(t)) if (!c.targets.includes(ctor)) c.targets.push(ctor);
    }
  }
  for (const v of [...valueRefs]) {
    if ((decls[v.target] as PreciseDecl).kind !== 'class') continue;
    for (const ctor of ctorOf(v.target)) valueRefs.push({ ...v, target: ctor });
  }
  // An unresolved reference to a class name (or its export alias, or a subclass without its own
  // constructor) can also construct it.
  const classAliases = new Map<number, Set<string>>();
  for (const a of aliasNames) {
    if ((decls[a.target] as PreciseDecl)?.kind !== 'class') continue;
    const set = classAliases.get(a.target) ?? new Set<string>();
    set.add(a.name);
    classAliases.set(a.target, set);
  }
  for (const d of decls) {
    if (d.kind !== 'class') continue;
    const ctors = ctorOf(d.id);
    if (ctors.length === 0) continue;
    for (const ctor of ctors) {
      pushAliasName(ctor, d.name);
      for (const alias of classAliases.get(d.id) ?? []) {
        pushAliasName(ctor, alias);
      }
    }
  }

  // Open nested members/constructors of declarations reachable from script-bearing files.
  if (scriptFiles.analysed.length > 0) {
    const scriptOpenRoots = new Set<number>();
    for (const id of scriptOpenedTargets) {
      if (decls[id]?.kind === 'class') scriptOpenRoots.add(id);
    }
    const aliasesOfDecl = new Map<number, string[]>();
    for (const a of aliasNames) {
      const list = aliasesOfDecl.get(a.target) ?? [];
      list.push(a.name);
      aliasesOfDecl.set(a.target, list);
    }
    for (const d of decls) {
      if (
        (d.container === null && escapedFiles.has(d.path)) ||
        scriptNames.has(d.name) ||
        (aliasesOfDecl.get(d.id) ?? []).some((a) => scriptNames.has(a))
      ) {
        scriptOpenRoots.add(d.id);
      }
    }
    if (scriptOpenRoots.size > 0) {
      for (const d of decls) {
        if (
          d.kind !== 'method' &&
          d.kind !== 'property' &&
          d.kind !== 'accessor' &&
          d.kind !== 'member' &&
          d.kind !== 'constructor'
        )
          continue;
        let cur = d.container;
        for (let steps = 0; cur !== null && steps < 32; steps++) {
          if (scriptOpenRoots.has(cur)) {
            typeOpens.push({ path: d.path, line: d.line, target: d.id, why: 'outside' });
            break;
          }
          cur = decls[cur]?.container ?? null;
        }
      }
    }
    if (scriptComputedPaths.length > 0) {
      const firstPath = scriptComputedPaths[0]!;
      for (const d of decls) {
        if (d.kind === 'class' || d.kind === 'constructor') {
          typeOpens.push({ path: firstPath, line: 1, target: d.id, why: 'computed' });
        }
      }
    }
  }

  // Propagate `typeOpens` on a class declaration (`ns[k]` or `consume(Cls)`) to its constructors.
  const baseOpenCount = typeOpens.length;
  for (let oi = 0; oi < baseOpenCount; oi++) {
    const o = typeOpens[oi]!;
    if (decls[o.target]?.kind === 'class') {
      for (const ctor of ctorOf(o.target)) {
        typeOpens.push({ path: o.path, line: o.line, target: ctor, why: o.why });
      }
    }
  }

  // GlobalEnv dynamic functions (`new Function(...)`): open all top-level, importable, member, and
  // class/constructor declarations while preserving closed nested local functions.
  if (globalStringCode.length > 0) {
    const seenGlobalSites = new Set<string>();
    const seenGlobalFiles = new Set<string>();
    for (const g of globalStringCode) {
      const gKey = `${g.path}:${g.line}`;
      if (seenGlobalSites.has(gKey)) continue;
      seenGlobalSites.add(gKey);
      nameUses.push({ path: g.path, line: g.line, name: 'default' });
      if (!seenGlobalFiles.has(g.path)) {
        seenGlobalFiles.add(g.path);
        pushUnresolvedImport(g.path, g.line, 'Function(...)');
      }
      state.computedAny++;
    }
    const first = globalStringCode[0]!;
    for (const d of decls) {
      if (d.kind === 'class' || d.kind === 'constructor') {
        typeOpens.push({ path: first.path, line: first.line, target: d.id, why: 'outside' });
      }
    }
  }

  // Record script-bearing identifier uses against matching declaration and export-alias names.
  if (scriptFiles.analysed.length > 0) {
    const relevantNames = new Set<string>();
    for (const d of decls) relevantNames.add(d.name);
    for (const a of aliasNames) relevantNames.add(a.name);
    for (const sf of scriptFiles.analysed) {
      for (const rawName of sf.names) {
        const n = oneLine(rawName);
        if (n !== 'default' && relevantNames.has(n)) {
          nameUses.push({ path: sf.path, line: 1, name: n });
        }
      }
    }
  }

  const byHow: Record<PreciseHow, number> = { resolved: 0, external: 0, local: 0, unresolved: 0 };
  for (const c of calls) byHow[c.how]++;
  return {
    schema: PRECISE_SCHEMA,
    commit: options.commit,
    analyzer: ANALYZER,
    decls,
    calls,
    valueRefs,
    links,
    externalBases: [...externalBases].sort((a, b) => a - b),
    unresolvedImports,
    files: analysed,
    nameUses,
    memberReads,
    aliasNames,
    moduleEscapes,
    typeOpens,
    decorated: [...decorated].sort((a, b) => a - b),
    stats: {
      projects: plan.projects.length,
      files: analysed.length,
      leftOut: plan.leftOut,
      parseFailures: state.parseFailures,
      partial: state.partial,
      calls: byHow,
      vfs: vfs.stats,
      timingsMs: timings,
      ignoredConfig,
      computedAny: state.computedAny,
      contexts: state.contexts,
      typeErrors: state.typeErrors,
      scriptFiles: scriptFiles.unanalysed + state.stringCode,
    },
  };
}
