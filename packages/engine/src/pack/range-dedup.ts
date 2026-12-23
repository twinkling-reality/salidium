/**
 * Pure zero-dependency helpers for behavioral question detection and exact line-range
 * deduplication / clipping across Turn-1 slice, Turn-0 context, room carry, and look snippets.
 */
import type { ReadRange } from '@salidium/views';
import type { PreciseCall, PreciseDecl } from '../precise/extract-types.ts';
import type { PreciseIndex } from '../precise/index.ts';

const BEHAVIORAL_QUESTION_RE =
  /\b(?:how\s+(?:does|do|is|are|can|would)\b|why\s+(?:does|do|is|are|would|might|can)\b|what\s+happens\s+(?:when|if|during|after|before)\b|walk\s*through|walkthrough|data\s*flow|control\s*flow|flow\s+(?:from|through|between|of)|trace\b|lifecycle\b|pipeline\b|end[\s-]to[\s-]end|executes?\b|fail(?:s|ure|ing)?\b|error\s+handling|handled?\b|triggered?\b|propagat(?:e|es|ion)\b|communicat(?:e|es|ion)\b|interact(?:s|ion)?\b|explain\s+how\b|explain\s+why\b|step[\s-]by[\s-]step)/i;

const CODE_BLOCK_HEADER_RE =
  /^(\[(?:excerpt|entrypoint)\]\s+)?(?:([a-z0-9][a-z0-9-]{0,31}):\s+)?([^\s:]+):(\d+)(?:-(\d+))?(\s+\([^)]*\))?\s*$/;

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

/**
 * Deduplicates rendered code blocks at exact line granularity against `covered`, removing covered
 * lines (even on partial overlaps), re-heading surviving contiguous sub-runs cleanly, and leaving
 * untouched blocks and non-code summary sections verbatim.
 */
export function clipOverlappingCodeBlocks(
  sectionText: string,
  covered: readonly ReadRange[],
  sourceIdByLabel?: ReadonlyMap<string, string>,
): { text: string; savedLines: number; savedChars: number; keptRanges: ReadRange[] } {
  if (!sectionText || covered.length === 0) {
    return { text: sectionText, savedLines: 0, savedChars: 0, keptRanges: [] };
  }
  const byKey = new Map<string, { startLine: number; endLine: number }[]>();
  for (const r of covered) {
    const key = `${r.sourceId ?? ''}\0${r.path}`;
    const list = byKey.get(key);
    if (list) list.push({ startLine: r.startLine, endLine: r.endLine });
    else byKey.set(key, [{ startLine: r.startLine, endLine: r.endLine }]);
  }
  const isCoveredLine = (path: string, sourceId: string | undefined, ln: number): boolean => {
    const list = byKey.get(`${sourceId ?? ''}\0${path}`);
    if (!list) return false;
    for (const r of list) {
      if (r.startLine <= ln && ln <= r.endLine) return true;
    }
    return false;
  };

  const rawLines = sectionText.split('\n');
  interface ParsedSegment {
    kind: 'passthrough' | 'code';
    lines: string[];
    tagPrefix?: string;
    label?: string;
    path?: string;
    whySuffix?: string;
    sourceId?: string;
    numbered?: { ln: number; raw: string }[];
  }
  const segments: ParsedSegment[] = [];
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i]!;
    const trimmed = line.trim();
    const hm = CODE_BLOCK_HEADER_RE.exec(trimmed);
    if (hm && i + 1 < rawLines.length && /^\d+\t/.test(rawLines[i + 1]!)) {
      const tagPrefix = hm[1] ?? '';
      const label = hm[2];
      const path = hm[3]!;
      const whySuffix = hm[6] ?? '';
      const sourceId = label && sourceIdByLabel ? sourceIdByLabel.get(label) : undefined;
      const numbered: { ln: number; raw: string }[] = [];
      let j = i + 1;
      while (j < rawLines.length) {
        const lm = /^(\d+)\t/.exec(rawLines[j]!);
        if (!lm) break;
        numbered.push({ ln: Number(lm[1]), raw: rawLines[j]! });
        j++;
      }
      segments.push({
        kind: 'code',
        lines: rawLines.slice(i, j),
        tagPrefix,
        ...(label ? { label } : {}),
        path,
        whySuffix,
        ...(sourceId ? { sourceId } : {}),
        numbered,
      });
      i = j;
      continue;
    }
    const last = segments[segments.length - 1];
    if (last && last.kind === 'passthrough') {
      last.lines.push(line);
    } else {
      segments.push({ kind: 'passthrough', lines: [line] });
    }
    i++;
  }

  let savedLines = 0;
  const keptRanges: ReadRange[] = [];
  const outLines: string[] = [];

  for (const seg of segments) {
    if (seg.kind === 'passthrough') {
      for (const l of seg.lines) outLines.push(l);
      continue;
    }
    const path = seg.path!;
    const sourceId = seg.sourceId;
    const numbered = seg.numbered!;
    let removedHere = 0;
    const runs: { ln: number; raw: string }[][] = [];
    let curRun: { ln: number; raw: string }[] = [];
    for (const item of numbered) {
      if (isCoveredLine(path, sourceId, item.ln)) {
        savedLines++;
        removedHere++;
        if (curRun.length > 0) {
          runs.push(curRun);
          curRun = [];
        }
      } else {
        if (curRun.length > 0 && item.ln !== curRun[curRun.length - 1]!.ln + 1) {
          runs.push(curRun);
          curRun = [];
        }
        curRun.push(item);
      }
    }
    if (curRun.length > 0) runs.push(curRun);
    if (runs.length === 0) {
      if (outLines.length > 0 && outLines[outLines.length - 1] === '') outLines.pop();
      continue;
    }
    if (removedHere === 0) {
      for (const l of seg.lines) outLines.push(l);
      for (const run of runs) {
        keptRanges.push({
          path,
          startLine: run[0]!.ln,
          endLine: run[run.length - 1]!.ln,
          ...(sourceId ? { sourceId } : {}),
        });
      }
      continue;
    }
    const labelPrefix = seg.label ? `${seg.label}: ` : '';
    for (const run of runs) {
      const startLine = run[0]!.ln;
      const endLine = run[run.length - 1]!.ln;
      outLines.push(
        `${seg.tagPrefix ?? ''}${labelPrefix}${path}:${startLine}-${endLine}${seg.whySuffix ?? ''}`,
      );
      for (const item of run) outLines.push(item.raw);
      keptRanges.push({
        path,
        startLine,
        endLine,
        ...(sourceId ? { sourceId } : {}),
      });
    }
  }

  const collapsed: string[] = [];
  for (const l of outLines) {
    if (l === '' && (collapsed.length === 0 || collapsed[collapsed.length - 1] === '')) continue;
    collapsed.push(l);
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') collapsed.pop();

  const text = collapsed.join('\n');
  const savedChars = Math.max(0, sectionText.length - text.length);
  return { text, savedLines, savedChars, keptRanges };
}
