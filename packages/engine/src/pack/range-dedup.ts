/**
 * Pure zero-dependency helpers for behavioral question detection and exact line-range
 * deduplication / clipping across Turn-1 slice, Turn-0 context, room carry, and look snippets.
 */
import type { PreciseCall, PreciseDecl } from '../precise/extract-types.ts';
import type { PreciseIndex } from '../precise/index.ts';

const BEHAVIORAL_QUESTION_RE =
  /\b(?:how\s+(?:does|do|is|are|can|would)\b|why\s+(?:does|do|is|are|would|might|can)\b|what\s+happens\s+(?:when|if|during|after|before)\b|walk\s*through|walkthrough|data\s*flow|control\s*flow|flow\s+(?:from|through|between|of)|trace\b|lifecycle\b|pipeline\b|end[\s-]to[\s-]end|executes?\b|fail(?:s|ure|ing)?\b|error\s+handling|handled?\b|triggered?\b|propagat(?:e|es|ion)\b|communicat(?:e|es|ion)\b|interact(?:s|ion)?\b|explain\s+how\b|explain\s+why\b|step[\s-]by[\s-]step)/i;

/**
 * Climbs from a local variable/property/member declaration inside a function body up to its
 * enclosing callable declaration (function, method, constructor, or top-level class/variable).
 */
export function enclosingCallablePreciseDecl(
  precise: PreciseIndex,
  raw: PreciseDecl | null | undefined,
): PreciseDecl | null {
  let d = raw ?? null;
  let steps = 0;
  while (
    d &&
    (d.kind === 'variable' || d.kind === 'property' || d.kind === 'member') &&
    d.container !== null &&
    steps++ < 16
  ) {
    const parent = precise.decl(d.container);
    if (!parent) break;
    d = parent;
  }
  if (d && (d.kind === 'member' || d.kind === 'property') && d.container === null) return null;
  return d;
}

/**
 * Collects compiler-proved outgoing calls made inside `declId`, including calls inside local
 * variable initializers (`const x = helper()`) whose immediate `caller` is the local variable decl.
 */
export function collectPreciseCalleesInDecl(precise: PreciseIndex, declId: number): PreciseCall[] {
  const root = precise.decl(declId);
  if (!root) return [];
  const ownerIds = new Set<number>([declId]);
  // Include direct local variable/property initializers inside `root` (bounded BFS depth 2).
  const fileDecls = precise.declsInFile(root.path);
  let frontier = new Set<number>([declId]);
  for (let depth = 0; depth < 2 && frontier.size > 0; depth++) {
    const next = new Set<number>();
    for (const d of fileDecls) {
      if (
        d.container !== null &&
        frontier.has(d.container) &&
        (d.kind === 'variable' || d.kind === 'property')
      ) {
        if (!ownerIds.has(d.id)) {
          ownerIds.add(d.id);
          next.add(d.id);
        }
      }
    }
    frontier = next;
  }
  const out: PreciseCall[] = [];
  for (const id of ownerIds) {
    for (const c of precise.callees(id)) out.push(c);
  }
  return out.sort(
    (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.name.localeCompare(b.name),
  );
}

/** Returns true when a question asks about runtime behavior, execution flow, failure causes, or cross-component interactions. */
export function isBehavioralQuestion(question: string): boolean {
  if (typeof question !== 'string' || question.trim().length === 0) return false;
  return BEHAVIORAL_QUESTION_RE.test(question);
}

/**
 * Subtracts every line already covered by `covered` (matching path and optional sourceId) from
 * `candidate`, returning 0 or more strictly uncovered contiguous sub-ranges.
 */
export function subtractCoveredRanges<
  T extends { path: string; startLine: number; endLine: number; sourceId?: string },
>(
  candidate: T,
  covered: readonly { path: string; startLine: number; endLine: number; sourceId?: string }[],
): T[] {
  if (candidate.endLine < candidate.startLine) return [];
  const cSid = candidate.sourceId ?? '';
  const overlaps: { startLine: number; endLine: number }[] = [];
  for (const r of covered) {
    if (r.path !== candidate.path) continue;
    if ((r.sourceId ?? '') !== cSid) continue;
    if (r.endLine < candidate.startLine || r.startLine > candidate.endLine) continue;
    overlaps.push({
      startLine: Math.max(candidate.startLine, r.startLine),
      endLine: Math.min(candidate.endLine, r.endLine),
    });
  }
  if (overlaps.length === 0) return [candidate];
  overlaps.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const out: T[] = [];
  let cursor = candidate.startLine;
  for (const ov of overlaps) {
    if (ov.startLine > cursor) {
      out.push({ ...candidate, startLine: cursor, endLine: ov.startLine - 1 });
    }
    if (ov.endLine + 1 > cursor) cursor = ov.endLine + 1;
    if (cursor > candidate.endLine) break;
  }
  if (cursor <= candidate.endLine) {
    out.push({ ...candidate, startLine: cursor, endLine: candidate.endLine });
  }
  return out;
}
