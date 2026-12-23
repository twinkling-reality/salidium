/**
 * The first request's evidence pack (engine-unit-4): code selected from `look` and the symbol index
 * for one question, in priority order, until a token budget is reached, so the model can answer in
 * its first turn when the pack settles the question (`engine-unit-4-one-turn.md`). Replayed on the
 * 11 dev questions at a 12,000-token budget: 27 of 38 gold spans whole, every gold span for 6 of 11
 * questions, against 11 and 2 for today's three look snippets.
 *
 * Order: the look snippets; bodies of declarations the question names and of those around the look
 * places; one hop (caller windows, callee and same-named declaration heads, test call sites);
 * bridges (reads of names declared in the look lines or the seeds); further look places. Every
 * range is a snapshot path and lines, returned as `shown` for the checker. Reads only through the
 * snapshot.
 */

import {
  excludeReason,
  isTestLikePath,
  type LookPath,
  overlaySensitiveEntry,
  safeRelPath,
} from '@salidium/views';
import type { PreciseDecl } from '../precise/extract-types.ts';
import type { PreciseIndex } from '../precise/index.ts';
export interface PlainRange {
  path: string;
  startLine: number;
  endLine: number;
}

import type { Decl, SnapshotLike, SymbolIndex } from '../symbols/symbols.ts';
import {
  collectPreciseCalleesInDecl,
  enclosingCallablePreciseDecl,
  isBehavioralQuestion,
  subtractCoveredRanges,
} from './range-dedup.ts';

export interface PackRange {
  path: string;
  startLine: number;
  endLine: number;
  why: string;
}

export interface Pack {
  ranges: PackRange[];
  text: string;
  /** Estimated as characters / 3.5 (no token counter call). */
  tokens: number;
}

export interface PackOptions {
  budgetTokens?: number;
  /** Lines of a declaration body (default 120). */
  bodyLines?: number;
  /** Optional warm PreciseIndex (committed or live working-tree overlay) for compiler-proved multi-hop packing. */
  precise?: PreciseIndex | null;
  /** Optional relative path prefixes confining which files may be packed. */
  prefixes?: readonly string[];
  /** Optional ranges already shown elsewhere in Turn 1, strictly subtracted so zero lines are repeated. */
  alreadyShown?: readonly PlainRange[];
  /** Optional HEAD-to-working-tree line range mapper when `precise.isWorkingTree` is false. */
  mapHeadRange?: (
    path: string,
    startLine: number,
    endLine: number,
  ) => { startLine: number; endLine: number } | null;
}

function inPackPrefixes(path: string, prefixes?: readonly string[]): boolean {
  if (!prefixes) return true;
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

function isAllowedPackPath(path: string, prefixes?: readonly string[]): boolean {
  return (
    typeof path === 'string' &&
    safeRelPath(path) === path &&
    excludeReason(path) === null &&
    !overlaySensitiveEntry(path) &&
    inPackPrefixes(path, prefixes)
  );
}

const CHARS_PER_TOKEN = 3.5;
const SNIPPET = 40;
/** A range's description, which can carry a repository-controlled name, is cut here (unit 4af). */
const MAX_WHY = 120;
const header = (r: PackRange): string => `${r.path}:${r.startLine}-${r.endLine} (${r.why})`;

function merge(ranges: PackRange[]): PackRange[] {
  const byPath = new Map<string, PackRange[]>();
  for (const r of ranges) {
    const list = byPath.get(r.path);
    if (list) list.push({ ...r });
    else byPath.set(r.path, [{ ...r }]);
  }
  const out: PackRange[] = [];
  for (const list of byPath.values()) {
    list.sort((a, b) => a.startLine - b.startLine);
    let cur: PackRange | null = null;
    for (const r of list) {
      if (cur && r.startLine <= cur.endLine + 1) {
        cur.endLine = Math.max(cur.endLine, r.endLine);
        if (!cur.why.includes(r.why)) cur.why = `${cur.why}; ${r.why}`.slice(0, 200);
      } else {
        if (cur) out.push(cur);
        cur = { ...r };
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

/** Identifier-shaped words of a question: camelCase, snake_case, CONSTANT_CASE or PascalCase with an inner capital. */
export function namedInQuestion(question: string): string[] {
  return [
    ...new Set(
      question
        .split(/[^A-Za-z0-9_$]+/)
        .filter((w) => w.length >= 3 && (/[a-z][A-Z]/.test(w) || /_/.test(w))),
    ),
  ];
}

export function buildPack(
  question: string,
  look: LookPath[],
  index: SymbolIndex,
  snapshot: SnapshotLike,
  options: PackOptions = {},
): Pack {
  const budget = options.budgetTokens ?? 12_000;
  const bodyLines = options.bodyLines ?? 120;
  const prefixes = options.prefixes;
  const alreadyShown = options.alreadyShown ?? [];
  const texts = new Map<string, string[] | null>();
  const linesOf = (path: string): string[] | null => {
    if (!isAllowedPackPath(path, prefixes)) return null;
    if (!texts.has(path)) texts.set(path, snapshot.read(path)?.text.split('\n') ?? null);
    return texts.get(path) ?? null;
  };
  const range = (path: string, start: number, end: number, why: string): PackRange | null => {
    if (!isAllowedPackPath(path, prefixes)) return null;
    const lines = linesOf(path);
    if (!lines) return null;
    const s = Math.max(1, start);
    const e = Math.min(lines.length, end);
    return e >= s
      ? {
          path,
          startLine: s,
          endLine: e,
          why: why.length > MAX_WHY ? `${why.slice(0, MAX_WHY - 1)}\u2026` : why,
        }
      : null;
  };
  const units: PackRange[][] = [];
  const add = (r: PackRange | null): void => {
    if (!r) return;
    const uncovered = alreadyShown.length > 0 ? subtractCoveredRanges(r, alreadyShown) : [r];
    for (const sub of uncovered) units.push([sub]);
  };
  const body = (d: Decl, max: number): PackRange | null =>
    range(
      index.pathOf(d),
      d.line,
      Math.min(d.endLine, d.line + max - 1),
      `${d.kind} ${d.qualified}`,
    );
  const outermost = (d: Decl): Decl => {
    let x = d;
    while (x.local && x.container !== null && index.decls[x.container])
      x = index.decls[x.container] as Decl;
    return x;
  };

  // 1. Today's look snippets.
  for (const p of look.slice(0, 3))
    add(range(p.path, p.startLine, p.startLine + SNIPPET - 1, p.why));
  // 2. Seeds: declarations the question names, then those around the look places.
  const seeds: Decl[] = [];
  for (const name of namedInQuestion(question))
    for (const d of index
      .defs(name)
      .filter(
        (x) => !x.local && !index.isTestDecl(x) && isAllowedPackPath(index.pathOf(x), prefixes),
      )
      .slice(0, 3))
      seeds.push(d);
  for (const p of look.slice(0, 3)) {
    if (!isAllowedPackPath(p.path, prefixes)) continue;
    const d = index.declAt(p.path, p.startLine);
    if (d) seeds.push(outermost(d));
  }
  const seen = new Set<number>();
  for (const d of seeds) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    add(body(d, bodyLines));
  }

  // 2b. Compiler-proved multi-hop enrichment (callees, implementations, callers) when PreciseIndex is warm.
  const precise = options.precise ?? null;
  if (precise) {
    const mapPreciseRange = (
      path: string,
      startLine: number,
      endLine: number,
      why: string,
    ): PackRange | null => {
      if (!isAllowedPackPath(path, prefixes) || isTestLikePath(path)) return null;
      if (!precise.isWorkingTree && options.mapHeadRange) {
        const mapped = options.mapHeadRange(path, startLine, endLine);
        if (!mapped) return null;
        return range(path, mapped.startLine, mapped.endLine, why);
      }
      return range(path, startLine, endLine, why);
    };
    const pQualified = (d: PreciseDecl): string => {
      const owner = d.container === null ? undefined : precise.decl(d.container);
      return owner && (owner.kind === 'class' || owner.kind === 'interface')
        ? `${owner.name}.${d.name}`
        : d.name;
    };
    const pSeeds: PreciseDecl[] = [];
    const seenPSeeds = new Set<number>();
    const addPSeed = (d: PreciseDecl | null | undefined): void => {
      if (
        !d ||
        d.overload ||
        seenPSeeds.has(d.id) ||
        isTestLikePath(d.path) ||
        !isAllowedPackPath(d.path, prefixes)
      )
        return;
      seenPSeeds.add(d.id);
      pSeeds.push(d);
    };
    for (const name of namedInQuestion(question)) {
      for (const d of precise
        .defs(name)
        .filter((x) => !x.overload && !isTestLikePath(x.path))
        .slice(0, 2)) {
        addPSeed(d);
      }
    }
    for (const p of look.slice(0, 4)) {
      if (!isAllowedPackPath(p.path, prefixes) || isTestLikePath(p.path)) continue;
      addPSeed(enclosingCallablePreciseDecl(precise, precise.declAt(p.path, p.startLine)));
    }
    const behavioral = isBehavioralQuestion(question);
    const maxCallees = behavioral ? 4 : 2;
    const maxImpls = behavioral ? 3 : 2;
    const maxCallers = behavioral ? 4 : 3;
    const seenTargets = new Set<number>(seenPSeeds);
    for (const seed of pSeeds.slice(0, 4)) {
      const sName = pQualified(seed);
      add(
        mapPreciseRange(
          seed.path,
          seed.line,
          Math.min(seed.endLine, seed.line + bodyLines - 1),
          `${seed.kind} ${sName}`,
        ),
      );
      // Implementations / overrides
      const impls: PreciseDecl[] = [...precise.implementations(seed.id)];
      if (seed.kind === 'interface' || seed.kind === 'class') {
        for (const m of precise.declsInFile(seed.path)) {
          if (m.container === seed.id) {
            for (const imp of precise.implementations(m.id)) {
              if (!impls.some((x) => x.id === imp.id)) impls.push(imp);
            }
          }
        }
      }
      let implCount = 0;
      for (const imp of impls) {
        if (implCount >= maxImpls) break;
        if (seenTargets.has(imp.id) || imp.overload || isTestLikePath(imp.path)) continue;
        seenTargets.add(imp.id);
        add(
          mapPreciseRange(
            imp.path,
            imp.line,
            Math.min(imp.endLine, imp.line + 40 - 1),
            `implements ${sName}: ${pQualified(imp)}`,
          ),
        );
        implCount++;
      }
      // Compiler-proved direct callees (and implementations of interface/abstract callees)
      let calleeCount = 0;
      for (const call of collectPreciseCalleesInDecl(precise, seed.id).slice(0, 24)) {
        if (calleeCount >= maxCallees) break;
        for (const tid of call.targets) {
          if (calleeCount >= maxCallees) break;
          const tgt = precise.decl(tid);
          if (!tgt || tgt.overload || isTestLikePath(tgt.path)) continue;
          for (const imp of precise.implementations(tgt.id).slice(0, 2)) {
            if (
              implCount >= maxImpls ||
              seenTargets.has(imp.id) ||
              imp.overload ||
              isTestLikePath(imp.path)
            )
              continue;
            seenTargets.add(imp.id);
            add(
              mapPreciseRange(
                imp.path,
                imp.line,
                Math.min(imp.endLine, imp.line + 40 - 1),
                `implements ${pQualified(tgt)}: ${pQualified(imp)}`,
              ),
            );
            implCount++;
          }
          if (seenTargets.has(tid)) continue;
          seenTargets.add(tid);
          add(
            mapPreciseRange(
              tgt.path,
              tgt.line,
              Math.min(tgt.endLine, tgt.line + 40 - 1),
              `callee of ${sName}: ${pQualified(tgt)}`,
            ),
          );
          calleeCount++;
        }
      }
      // Compiler-proved direct callers
      let callerCount = 0;
      for (const site of precise.callers(seed.id).sites) {
        if (callerCount >= maxCallers) break;
        if (isTestLikePath(site.path)) continue;
        add(
          mapPreciseRange(site.path, Math.max(1, site.line - 4), site.line + 4, `calls ${sName}`),
        );
        callerCount++;
      }
    }
  }

  // 3. One hop.
  for (const id of seen) {
    const n = index.neighbourhood(id, 6);
    if (!n) continue;
    for (const s of n.callers)
      add(range(s.path, s.line - 4, s.line + 4, `calls ${n.decl.qualified}`));
    for (const c of n.callees) if (c.target && !index.isTestDecl(c.target)) add(body(c.target, 40));
    for (const d of n.namesakes) if (!index.isTestDecl(d)) add(body(d, 40));
    for (const s of n.tests.slice(0, 2))
      add(range(s.path, s.line - 6, s.line + 6, `test of ${n.decl.qualified}`));
  }
  // 4. Bridges: reads of names declared in the look lines or the seeds.
  const declared = new Set<string>();
  for (const p of look.slice(0, 3)) {
    for (let line = p.startLine; line < p.startLine + SNIPPET; line += 1) {
      const d = index.declAt(p.path, line);
      if (d && d.line === line && d.kind !== 'param' && !d.local) declared.add(d.name);
    }
  }
  for (const id of seen) declared.add((index.decls[id] as Decl).name);
  for (const name of declared) {
    if (name.length < 4) continue;
    for (const r of index.refs(name).slice(0, 8))
      add(range(r.path, r.line - 3, r.line + 3, `reads ${name}`));
  }
  // 5. Further look places.
  for (const p of look.slice(3)) add(range(p.path, p.startLine, p.startLine + SNIPPET - 1, p.why));

  // Fill to the budget, in order; a unit that does not fit is skipped, later smaller ones may fit.
  let picked: PackRange[] = [];
  let chars = 0;
  const cost = (rs: PackRange[]): number => {
    let c = 0;
    for (const r of merge(rs)) {
      const lines = linesOf(r.path) ?? [];
      for (let k = r.startLine; k <= r.endLine; k++) c += (lines[k - 1]?.length ?? 0) + 8;
      // The header line as printed, `path:start-end (why)`, counts against the budget (unit 4af).
      c += header(r).length + 1;
    }
    return c;
  };
  for (const u of units) {
    const next = [...picked, ...u];
    const c = cost(next);
    if (c / CHARS_PER_TOKEN > budget) continue;
    picked = next;
    chars = c;
  }
  const ranges = merge(picked);
  const parts: string[] = [];
  for (const r of ranges) {
    const lines = linesOf(r.path) ?? [];
    parts.push(header(r));
    for (let k = r.startLine; k <= r.endLine; k++) parts.push(`${k}\t${lines[k - 1] ?? ''}`);
  }
  return { ranges, text: parts.join('\n'), tokens: Math.round(chars / CHARS_PER_TOKEN) };
}
