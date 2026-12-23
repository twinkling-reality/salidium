/**
 * Lexical `look` for any repository: BM25 over ten-line windows (stride five) of every snapshot
 * file, each window also carrying its file path's words. Phase 1's lexical baseline measured P50
 * 2.2 ms per query on Salidium. Places to look, never an answer.
 *
 * Also provides `WorkingTreeLexicalOverlay`, a lightweight (< 10 ms) in-memory BM25 delta index
 * over live dirty working-tree files with full redaction/confinement parity, strict commit and
 * pin isolation, and zero mutation of committed HEAD indexes.
 */

import {
  excludeReason,
  isTestPath,
  type LookPath,
  overlaySensitiveEntry,
  safeRelPath,
} from '@salidium/views';
import { type OpenSnapshot, SnapshotError } from '../repo/snapshot.ts';
import type { WorkingTreeOverlay } from '../repo/working-tree.ts';
import { Bm25, expandFuzzyTerms, tokens, type WeightedTerm } from './bm25.ts';

interface Window {
  path: string;
  startLine: number;
  endLine: number;
}

export interface ScoredLexicalHit {
  hit: LookPath;
  score: number;
  fromWorkingTree: boolean;
}

export interface LexicalOverlayOptions {
  /** Enable deterministic identifier-aware camelCase/snake_case/path-segment and alias expansion. */
  fuzzy?: boolean;
  /** Optional per-source relative path prefixes to enforce strict scope confinement. */
  prefixes?: readonly string[];
  /** Multiplicative score factor applied to test files (default 0.45 in overlay/fuzzy mode). */
  testPenalty?: number;
}

const SIZE = 10;
const STRIDE = 5;
/** Hard cap on delta windows built for one dirty working-tree revision (keeps overlay < 10 ms). */
const MAX_DELTA_WINDOWS = 40_000;
const DEFAULT_TEST_PENALTY = 0.45;

function pathInPrefixes(path: string, prefixes?: readonly string[]): boolean {
  if (!prefixes || prefixes.length === 0) return true;
  return prefixes.some(
    (p) => p === '' || path === p || path.startsWith(p.endsWith('/') ? p : `${p}/`),
  );
}

function isConfinedPath(path: string, prefixes?: readonly string[]): boolean {
  return (
    safeRelPath(path) === path &&
    excludeReason(path) === null &&
    !overlaySensitiveEntry(path) &&
    pathInPrefixes(path, prefixes)
  );
}

function queryTermsFor(question: string, fuzzy: boolean): WeightedTerm[] {
  if (fuzzy) return expandFuzzyTerms(question).expanded;
  return [...new Set(tokens(question))].map((term) => ({ term, weight: 1 }));
}

const wtDeltaCache = new WeakMap<
  WorkingTreeOverlay,
  { revision: number; delta: WorkingTreeLexicalOverlay }
>();

/**
 * Lightweight (< 10 ms) read-only in-memory working-tree lexical delta over dirty non-deleted
 * working-tree files. Reads strictly from `overlay.readOverride(path)` (already confined and
 * redacted) and re-checks path confinement on every entry. Never mutates committed HEAD indexes.
 */
export class WorkingTreeLexicalOverlay {
  readonly baseCommit: string;
  readonly revision: number;
  private readonly delta = new Bm25<Window>();
  private readonly stalePaths = new Set<string>();
  private readonly overlay: WorkingTreeOverlay;

  private constructor(overlay: WorkingTreeOverlay) {
    this.overlay = overlay;
    this.baseCommit = overlay.baseCommit;
    const summary = overlay.summary();
    this.revision = overlay.revision;
    if (!summary.dirty) {
      this.delta.finish();
      return;
    }
    let windowsBuilt = 0;
    for (const entry of summary.files) {
      if (safeRelPath(entry.path) !== entry.path) continue;
      this.stalePaths.add(entry.path);
      if (entry.status === 'deleted') continue;
      if (excludeReason(entry.path) !== null || overlaySensitiveEntry(entry.path)) continue;
      const file = overlay.readOverride(entry.path);
      if (!file || file.lines < 1) continue;
      const lines = file.text.split('\n');
      const pathWords = entry.path.replace(/[/._-]+/g, ' ');
      for (let start = 0; start < lines.length; start += STRIDE) {
        if (windowsBuilt >= MAX_DELTA_WINDOWS) break;
        const text = lines.slice(start, start + SIZE).join('\n');
        if (text.trim().length > 0) {
          this.delta.add(
            {
              path: entry.path,
              startLine: start + 1,
              endLine: Math.min(file.lines, start + SIZE) || 1,
            },
            `${pathWords}\n${text}`,
          );
          windowsBuilt++;
        }
        if (start + SIZE >= lines.length) break;
      }
      if (windowsBuilt >= MAX_DELTA_WINDOWS) break;
    }
    this.delta.finish();
  }

  /** Returns a revision-cached delta overlay for `overlay` (rebuilds only when dirty files change). */
  static forOverlay(overlay: WorkingTreeOverlay): WorkingTreeLexicalOverlay {
    overlay.summary();
    const cached = wtDeltaCache.get(overlay);
    if (cached && cached.revision === overlay.revision) return cached.delta;
    const built = new WorkingTreeLexicalOverlay(overlay);
    wtDeltaCache.set(overlay, { revision: built.revision, delta: built });
    return built;
  }

  get windows(): number {
    return this.delta.size;
  }

  /** True when `path` is modified, added, or deleted in this dirty working-tree revision. */
  isStale(path: string): boolean {
    return this.stalePaths.has(path) || this.overlay.fileState(path) !== 'HEAD';
  }

  /**
   * Searches only the dirty working-tree delta windows. When `corpusDocs` / `corpusDf` are passed,
   * aligns IDF to the full committed corpus scale so brand-new uncommitted symbols and error strings
   * rank fairly alongside committed HEAD hits without mutating committed indexes.
   */
  searchScored(
    question: string,
    k: number,
    options: LexicalOverlayOptions & {
      corpusDocs?: number;
      corpusDf?: (term: string) => number;
    } = {},
  ): ScoredLexicalHit[] {
    if (k <= 0 || this.delta.size === 0) return [];
    const fuzzy = options.fuzzy ?? true;
    const terms = queryTermsFor(question, fuzzy);
    if (terms.length === 0) return [];
    const prefixes = options.prefixes;
    const testPenalty = options.testPenalty ?? DEFAULT_TEST_PENALTY;
    const corpusDocs = options.corpusDocs ?? 0;
    const corpusDf = options.corpusDf;
    const raw = this.delta.searchWeighted(terms, Math.max(k * 3, 24), {
      exclude: (item) => !isConfinedPath(item.path, prefixes),
      ...(corpusDocs > 0
        ? {
            idf: (term, localDf, localN) => {
              const effN = Math.max(corpusDocs, localN) + 1;
              const effDf = Math.min(effN, localDf + (corpusDf ? corpusDf(term) : 0));
              return Math.log(1 + (effN - effDf + 0.5) / (effDf + 0.5));
            },
          }
        : {}),
    });
    return raw
      .map(({ item, score, terms: matched }) => ({
        hit: {
          path: item.path,
          startLine: item.startLine,
          endLine: Math.max(item.startLine, item.endLine),
          why: `text matches: ${matched.slice(0, 5).join(', ')}`,
        },
        score: isTestPath(item.path) ? score * testPenalty : score,
        fromWorkingTree: true,
      }))
      .sort(
        (a, b) =>
          b.score - a.score ||
          a.hit.path.localeCompare(b.hit.path) ||
          a.hit.startLine - b.hit.startLine,
      )
      .slice(0, k);
  }
}

export class LexicalIndex {
  readonly commit: string;
  private readonly index = new Bm25<Window>();

  private constructor(commit: string) {
    this.commit = commit;
  }

  /** `over`: called after each file with what is held so far; returning true stops the build (unit 22f). */
  static build(
    snapshot: OpenSnapshot,
    over?: (counts: { docs: number; entries: number; terms: number }) => boolean,
  ): LexicalIndex {
    const out = new LexicalIndex(snapshot.commit);
    for (const entry of snapshot.manifest.files) {
      if (over?.(out.index.counts)) throw new SnapshotError('too-large');
      const file = snapshot.read(entry.path);
      if (!file) continue;
      const lines = file.text.split('\n');
      const pathWords = entry.path.replace(/[/._-]+/g, ' ');
      for (let start = 0; start < lines.length; start += STRIDE) {
        const text = lines.slice(start, start + SIZE).join('\n');
        if (text.trim().length > 0) {
          out.index.add(
            {
              path: entry.path,
              startLine: start + 1,
              endLine: Math.min(file.lines, start + SIZE) || 1,
            },
            `${pathWords}\n${text}`,
          );
        }
        if (start + SIZE >= lines.length) break;
      }
    }
    out.index.finish();
    return out;
  }

  get windows(): number {
    return this.index.size;
  }

  get counts(): { docs: number; entries: number; terms: number } {
    return this.index.counts;
  }

  search(question: string, k: number): LookPath[] {
    return this.index.search(question, k).map(({ item, terms }) => ({
      path: item.path,
      startLine: item.startLine,
      endLine: Math.max(item.startLine, item.endLine),
      why: `text matches: ${terms.slice(0, 5).join(', ')}`,
    }));
  }

  /**
   * Read-only working-tree-aware lexical search with optional fuzzy identifier expansion and
   * test-file downweighting. Strictly enforces commit match (pinned-room isolation), path
   * confinement, and prefix scoping without ever mutating this committed HEAD index.
   */
  searchScoredWithOverlay(
    question: string,
    k: number,
    overlay: WorkingTreeOverlay | null | undefined,
    options: LexicalOverlayOptions = {},
  ): ScoredLexicalHit[] {
    if (k <= 0) return [];
    const fuzzy = options.fuzzy ?? true;
    const terms = queryTermsFor(question, fuzzy);
    if (terms.length === 0) return [];
    const prefixes = options.prefixes;
    const testPenalty = options.testPenalty ?? DEFAULT_TEST_PENALTY;

    // Strict commit / pinned-room isolation: only apply overlay when its baseCommit matches this snapshot.
    const activeOverlay =
      overlay && overlay.baseCommit === this.commit && overlay.summary().dirty ? overlay : null;
    const wtDelta = activeOverlay ? WorkingTreeLexicalOverlay.forOverlay(activeOverlay) : null;

    const headRaw = this.index.searchWeighted(terms, Math.max(k * 3, 24), {
      exclude: (item) =>
        (wtDelta !== null && wtDelta.isStale(item.path)) || !isConfinedPath(item.path, prefixes),
    });
    const merged: ScoredLexicalHit[] = headRaw.map(({ item, score, terms: matched }) => ({
      hit: {
        path: item.path,
        startLine: item.startLine,
        endLine: Math.max(item.startLine, item.endLine),
        why: `text matches: ${matched.slice(0, 5).join(', ')}`,
      },
      score: isTestPath(item.path) ? score * testPenalty : score,
      fromWorkingTree: false,
    }));

    if (wtDelta && wtDelta.windows > 0) {
      const wtHits = wtDelta.searchScored(question, Math.max(k * 2, 20), {
        fuzzy,
        prefixes,
        testPenalty,
        corpusDocs: this.index.size,
        corpusDf: (term) => this.index.docFreq(term),
      });
      merged.push(...wtHits);
    }

    merged.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.fromWorkingTree) - Number(a.fromWorkingTree) ||
        a.hit.path.localeCompare(b.hit.path) ||
        a.hit.startLine - b.hit.startLine,
    );
    const out: ScoredLexicalHit[] = [];
    for (const item of merged) {
      if (out.length >= k) break;
      const dup = out.some(
        (prev) =>
          prev.hit.path === item.hit.path &&
          prev.hit.startLine <= item.hit.endLine &&
          item.hit.startLine <= prev.hit.endLine,
      );
      if (!dup) out.push(item);
    }
    return out;
  }

  searchWithOverlay(
    question: string,
    k: number,
    overlay: WorkingTreeOverlay | null | undefined,
    options: LexicalOverlayOptions = {},
  ): LookPath[] {
    return this.searchScoredWithOverlay(question, k, overlay, options).map((x) => x.hit);
  }
}
