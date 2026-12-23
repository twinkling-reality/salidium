/**
 * Reusable headless `context.pack` API over Turn-1 surgical packing (`pack.ts` + `range-dedup.ts`).
 *
 * Exposes deduplicated, token-budgeted, compiler-enriched, redacted code slices for CLI, MCP,
 * coding agents, `UnderstandingGraph` Depth-3 drill-down, `ChangeReview`, and `RepoDiagnostics`.
 */

import {
  excludeReason,
  type Loc,
  type LookPath,
  overlaySensitiveEntry,
  safeRelPath,
  scrubText,
} from '@salidium/views';
import { LexicalIndex } from '../look/lexical.ts';
import type { PlainRange } from '../pack/pack.ts';
import { buildPack, type PackRange } from '../pack/pack.ts';
import { subtractCoveredRanges } from '../pack/range-dedup.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import type { WorkingTreeOverlay } from '../repo/working-tree.ts';
import type { SymbolIndex } from '../symbols/symbols.ts';

export interface ContextPackRequest {
  sourceId?: string;
  snapshot: OpenSnapshot;
  symbols: SymbolIndex;
  lexical?: LexicalIndex;
  precise?: PreciseIndex | null;
  workingTree?: WorkingTreeOverlay | null;
  /** Optional natural-language or identifier query to seed lexical + symbol packing. */
  query?: string;
  /** Explicit verified locations (e.g., from UnderstandingGraph, ChangeReview, or RepoDiagnostics). */
  locs?: readonly Loc[];
  /** Explicit symbol names whose declarations + callers/callees should be packed. */
  symbolNames?: readonly string[];
  /** Ranges already shown to the caller/agent, strictly subtracted so zero lines repeat. */
  alreadyShown?: readonly PlainRange[];
  /** Relative path prefixes confining which files may be packed. */
  prefixes?: readonly string[];
  /** Token budget clamped to [200, 24000] (default 4000). */
  budgetTokens?: number;
  /** Disk roots scrubbed from any metadata text. */
  scrubRoots?: readonly string[];
}

export interface ContextPackResult {
  commit: string;
  sourceId?: string;
  tokens: number;
  budgetTokens: number;
  ranges: PackRange[];
  locs: Loc[];
  text: string;
  truncated: boolean;
  dedupedLines: number;
}

const CHARS_PER_TOKEN = 3.5;
const MIN_BUDGET_TOKENS = 200;
const DEFAULT_BUDGET_TOKENS = 4_000;
const MAX_BUDGET_TOKENS = 24_000;
const MAX_LOC_PADDING = 10;

function inPrefixes(path: string, prefixes?: readonly string[]): boolean {
  if (!prefixes || prefixes.length === 0) return true;
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

function isAllowedPath(path: string, prefixes?: readonly string[]): boolean {
  return (
    typeof path === 'string' &&
    safeRelPath(path) === path &&
    excludeReason(path) === null &&
    !overlaySensitiveEntry(path) &&
    inPrefixes(path, prefixes)
  );
}

function clampBudget(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_BUDGET_TOKENS;
  return Math.max(MIN_BUDGET_TOKENS, Math.min(MAX_BUDGET_TOKENS, Math.floor(raw)));
}

function mergePackRanges(ranges: readonly PackRange[]): PackRange[] {
  const byPath = new Map<string, PackRange[]>();
  for (const r of ranges) {
    const list = byPath.get(r.path);
    if (list) list.push({ ...r });
    else byPath.set(r.path, [{ ...r }]);
  }
  const out: PackRange[] = [];
  for (const list of byPath.values()) {
    list.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
    let cur: PackRange | null = null;
    for (const r of list) {
      if (cur && r.startLine <= cur.endLine + 1) {
        cur.endLine = Math.max(cur.endLine, r.endLine);
        if (!cur.why.includes(r.why)) cur.why = `${cur.why}; ${r.why}`.slice(0, 160);
      } else {
        if (cur) out.push(cur);
        cur = { ...r };
      }
    }
    if (cur) out.push(cur);
  }
  return out;
}

function renderRanges(
  snapshot: OpenSnapshot,
  ranges: readonly PackRange[],
  budgetTokens: number,
  scrubRoots: readonly string[],
): { text: string; kept: PackRange[]; tokens: number; truncated: boolean } {
  const charBudget = Math.floor(budgetTokens * CHARS_PER_TOKEN);
  const blocks: string[] = [];
  const kept: PackRange[] = [];
  let usedChars = 0;
  let truncated = false;

  for (const r of ranges) {
    const file = snapshot.read(r.path);
    if (!file) continue;
    const lines = file.text.split('\n');
    const s = Math.max(1, r.startLine);
    const e = Math.min(lines.length, r.endLine);
    if (e < s) continue;
    const cleanWhy = scrubText(r.why, scrubRoots, 160);
    const body = lines
      .slice(s - 1, e)
      .map((l, idx) => `${s + idx}: ${l}`)
      .join('\n');
    const block = `--- ${r.path}:${s}-${e} (${cleanWhy}) ---\n${body}`;
    if (blocks.length > 0 && usedChars + block.length + 2 > charBudget) {
      truncated = true;
      break;
    }
    blocks.push(block);
    kept.push({ path: r.path, startLine: s, endLine: e, why: cleanWhy });
    usedChars += block.length + 2;
  }

  const text = blocks.join('\n\n');
  return {
    text,
    kept,
    tokens: Math.ceil(text.length / CHARS_PER_TOKEN),
    truncated,
  };
}

const SNAPSHOT_LEXICAL_CACHE = new WeakMap<
  OpenSnapshot,
  { commit: string; fileCount: number; index: LexicalIndex }
>();

function getOrBuildSnapshotLexical(snapshot: OpenSnapshot): LexicalIndex {
  const hit = SNAPSHOT_LEXICAL_CACHE.get(snapshot);
  if (hit && hit.commit === snapshot.commit && hit.fileCount === snapshot.manifest.files.length) {
    return hit.index;
  }
  const index = LexicalIndex.build(snapshot);
  SNAPSHOT_LEXICAL_CACHE.set(snapshot, {
    commit: snapshot.commit,
    fileCount: snapshot.manifest.files.length,
    index,
  });
  return index;
}

/**
 * Builds a deterministic, deduplicated, token-budgeted context pack from explicit locations,
 * symbol names, and/or natural-language query, honoring `alreadyShown` subtraction and path hygiene.
 */
export function packContext(req: ContextPackRequest): ContextPackResult {
  const budgetTokens = clampBudget(req.budgetTokens);
  const alreadyShown = req.alreadyShown ?? [];
  const scrubRoots = req.scrubRoots ?? [];
  const prefixes = req.prefixes;

  const rawRequested: PackRange[] = [];
  const lookSeeds: LookPath[] = [];

  // 1. Explicit verified locations (expanded gently by enclosing declaration when compact).
  for (const loc of (req.locs ?? []).slice(0, 32)) {
    if (!isAllowedPath(loc.path, prefixes)) continue;
    const file = req.snapshot.read(loc.path);
    if (!file || file.lines < 1) continue;
    const decl = req.symbols.declAt(loc.path, loc.startLine);
    const startLine =
      decl && decl.endLine - decl.line <= 100 ? decl.line : Math.max(1, loc.startLine - 2);
    const endLine =
      decl && decl.endLine - decl.line <= 100
        ? decl.endLine
        : Math.min(file.lines, loc.endLine + MAX_LOC_PADDING);
    const why = decl ? `${decl.kind} ${decl.qualified}` : 'anchored location';
    const range: PackRange = { path: loc.path, startLine, endLine, why };
    rawRequested.push(range);
    if (alreadyShown.length === 0 || subtractCoveredRanges(range, alreadyShown).length > 0) {
      lookSeeds.push({ path: loc.path, startLine, endLine, why });
    }
  }

  // 2. Explicit symbol names (declarations from PreciseIndex or SymbolIndex).
  for (const symName of (req.symbolNames ?? []).slice(0, 16)) {
    const clean = symName.trim();
    if (!clean) continue;
    const pDefs = req.precise ? req.precise.defs(clean).filter((d) => !d.overload) : [];
    if (pDefs.length > 0) {
      for (const d of pDefs.slice(0, 3)) {
        if (!isAllowedPath(d.path, prefixes)) continue;
        rawRequested.push({
          path: d.path,
          startLine: d.line,
          endLine: Math.min(d.endLine, d.line + 119),
          why: `${d.kind} ${d.name}`,
        });
        lookSeeds.push({
          path: d.path,
          startLine: d.line,
          endLine: d.endLine,
          why: `${d.kind} ${d.name}`,
        });
      }
      continue;
    }
    for (const d of req.symbols.defs(clean).slice(0, 3)) {
      const path = req.symbols.pathOf(d);
      if (!isAllowedPath(path, prefixes)) continue;
      rawRequested.push({
        path,
        startLine: d.line,
        endLine: Math.min(d.endLine, d.line + 119),
        why: `${d.kind} ${d.qualified}`,
      });
      lookSeeds.push({
        path,
        startLine: d.line,
        endLine: d.endLine,
        why: `${d.kind} ${d.qualified}`,
      });
    }
  }

  // 3. Query-driven Turn-1 surgical pack (`buildPack` with `alreadyShown` + `PreciseIndex` enrichment).
  const explicitQuery = req.query?.trim() ?? '';
  const queryText = [explicitQuery, ...(req.symbolNames ?? []).slice(0, 6)]
    .filter(Boolean)
    .join(' ');
  const needsLexical =
    queryText.length > 0 &&
    (req.lexical !== undefined || explicitQuery.length > 0 || lookSeeds.length === 0);
  if (needsLexical) {
    const lexical = req.lexical ?? getOrBuildSnapshotLexical(req.snapshot);
    for (const hit of lexical.search(queryText, 6)) {
      if (!isAllowedPath(hit.path, prefixes)) continue;
      lookSeeds.push({
        path: hit.path,
        startLine: hit.startLine,
        endLine: hit.endLine,
        why: hit.why,
      });
    }
  }

  const mapHeadRange = req.workingTree
    ? (path: string, startLine: number, endLine: number) => {
        const mapped = req.workingTree!.mapHeadRange(path, startLine, endLine);
        return mapped ? { startLine: mapped.startLine, endLine: mapped.endLine } : null;
      }
    : undefined;

  const packBuilt =
    queryText.length > 0 || lookSeeds.length > 0
      ? buildPack(queryText || 'architecture', lookSeeds, req.symbols, req.snapshot, {
          budgetTokens,
          precise: req.precise ?? null,
          ...(prefixes ? { prefixes } : {}),
          ...(alreadyShown.length > 0 ? { alreadyShown } : {}),
          ...(mapHeadRange ? { mapHeadRange } : {}),
        })
      : { ranges: [], text: '', tokens: 0 };

  // Combine explicit ranges + Turn-1 pack ranges and strictly subtract `alreadyShown` to guarantee zero duplicate lines.
  const combinedRaw = [...rawRequested, ...packBuilt.ranges];
  let rawLineCount = 0;
  for (const r of combinedRaw) rawLineCount += Math.max(0, r.endLine - r.startLine + 1);

  const merged = mergePackRanges(combinedRaw);
  const deduped: PackRange[] = [];
  for (const r of merged) {
    if (!isAllowedPath(r.path, prefixes)) continue;
    const uncovered = alreadyShown.length > 0 ? subtractCoveredRanges(r, alreadyShown) : [r];
    for (const sub of uncovered) deduped.push(sub);
  }

  let finalLineCount = 0;
  for (const r of deduped) finalLineCount += Math.max(0, r.endLine - r.startLine + 1);

  const rendered = renderRanges(req.snapshot, deduped, budgetTokens, scrubRoots);
  const locs: Loc[] = rendered.kept.map((r) => ({
    path: r.path,
    startLine: r.startLine,
    endLine: r.endLine,
    ...(req.sourceId ? { sourceId: req.sourceId } : {}),
    commit: req.snapshot.commit,
  }));

  return {
    commit: req.snapshot.commit,
    ...(req.sourceId ? { sourceId: req.sourceId } : {}),
    tokens: rendered.tokens,
    budgetTokens,
    ranges: rendered.kept,
    locs,
    text: rendered.text,
    truncated: rendered.truncated,
    dedupedLines: Math.max(0, rawLineCount - finalLineCount),
  };
}
