/**
 * Sandboxed live working-tree overlay over a committed OpenSnapshot.
 *
 * Reads only dirty paths reported by `git status --porcelain=v1 -z -uall --no-renames`, enforces
 * the exact path hygiene, sensitivity, symlink, binary, UTF-8, lone-CR, size, collision, and
 * redaction invariants of `snapshot.ts`, and caches per-file results by `(path, mtime, size, ino)`
 * so live edits never require rebuilding the committed snapshot.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  type ChangeHunk,
  type ChangeView,
  COMMIT,
  type CommitLoc,
  cleanLine,
  collisionKey,
  excluded,
  excludeReason,
  HISTORY_VIEW_LIMITS,
  hideEmails,
  inPrefixes,
  isDataFile,
  isTestPath,
  type LookPath,
  lineCount,
  OVERLAID_SNAPSHOT_TAG,
  overlaySensitiveEntry,
  type Redaction,
  redact,
  safeRelPath,
  scrubText,
  VIEW_LIMITS,
} from '@salidium/views';
import { Bm25, tokens } from '../look/bm25.ts';
import { type NameDecl, scanNames } from '../look/names.ts';
import { checkRepoRoot, GIT_BINARY, gitArgs, gitEnv } from './git.ts';
import {
  DEFAULT_LIMITS,
  gitTreeCompare,
  type Manifest,
  type ManifestFile,
  type OpenSnapshot,
  type SnapshotFile,
} from './snapshot.ts';

export type WorkingTreeStatus = 'modified' | 'added' | 'deleted';

export interface WorkingTreeFileEntry {
  path: string;
  status: WorkingTreeStatus;
  addedLines: number;
  removedLines: number;
  lines: number;
  size: number;
  redacted: boolean;
}

export interface WorkingTreeHunk {
  path: string;
  status: WorkingTreeStatus;
  beforeStart: number;
  beforeCount: number;
  afterStart: number;
  afterCount: number;
  removed: string[];
  added: string[];
}

export interface WorkingTreeSummary {
  dirty: boolean;
  commit: string;
  files: WorkingTreeFileEntry[];
  totalAdded: number;
  totalRemoved: number;
  skippedCount: number;
  refreshedAt: number;
}

export interface WorkingTreeDiffOptions {
  pathPrefix?: string;
  maxHunks?: number;
  maxLinesPerHunk?: number;
  prefixes?: readonly string[];
}

export interface WorkingTreeDiffResult {
  dirty: boolean;
  files: WorkingTreeFileEntry[];
  hunks: WorkingTreeHunk[];
  truncated: boolean;
  totalFiles: number;
  totalAdded: number;
  totalRemoved: number;
}

export interface MappedLineRange {
  startLine: number;
  endLine: number;
  shifted: boolean;
  changed: boolean;
}

export interface WorkingTreeGrepEntry {
  readonly path: string;
  readonly lower: string;
  readonly lines: readonly string[];
}

export interface WorkingTreeVfsExport {
  revision: number;
  baseCommit: string;
  dirty: boolean;
  overrides: Record<string, string>;
  deleted: string[];
  fingerprint: string;
}

export interface WorkingTreeOverlay {
  readonly repoRoot: string;
  readonly baseCommit: string;
  readonly revision: number;
  refresh(force?: boolean): WorkingTreeSummary;
  refreshAsync(force?: boolean): Promise<WorkingTreeSummary>;
  summary(): WorkingTreeSummary;
  fileState(path: string): 'working-tree' | 'HEAD' | 'deleted';
  readOverride(path: string): SnapshotFile | null;
  mapHeadRange(path: string, startLine: number, endLine: number): MappedLineRange | null;
  mapWorkingTreeRangeToHead(
    path: string,
    startLine: number,
    endLine: number,
  ): MappedLineRange | null;
  diff(options?: WorkingTreeDiffOptions): WorkingTreeDiffResult;
  buildChangeView(options?: {
    pathPrefix?: string;
    sourceId?: string;
    prefixes?: readonly string[];
  }): ChangeView | null;
  searchLexical(question: string, k: number): LookPath[];
  searchNames(question: string, k: number): LookPath[];
  searchDecls(question: string, k: number): LookPath[];
  enclosingDecl(path: string, line: number, within?: number): { kind: string; name: string } | null;
  grepEntries(): readonly WorkingTreeGrepEntry[];
  deletedPaths(): ReadonlySet<string>;
  exportVfsOverlay(): WorkingTreeVfsExport;
  wrapSnapshot(base: OpenSnapshot): OverlaidSnapshot;
}

export interface OverlaidSnapshot extends OpenSnapshot {
  readonly workingTree: WorkingTreeOverlay;
  readonly baseSnapshot: OpenSnapshot;
  readonly overlayRevision: number;
  fileState(path: string): 'working-tree' | 'HEAD' | 'deleted';
  grepOverrides?(): { entries: readonly WorkingTreeGrepEntry[]; deleted: ReadonlySet<string> };
}

export interface WorkingTreeOverlayOptions {
  ttlMs?: number;
  maxBlobBytes?: number;
  git?: string;
  /** Skip redundant synchronous checkRepoRoot when caller already verified the repository root. */
  skipRepoCheck?: boolean;
}

// Shared OVERLAID_SNAPSHOT_TAG imported from @salidium/views.
const DEFAULT_TTL_MS = 350;
const GIT_STATUS_TIMEOUT_MS = 4_000;
const GIT_STATUS_MAX_BUFFER = 8 * 1024 * 1024;
const DEFAULT_MAX_HUNKS = 12;
const HARD_MAX_HUNKS = 30;
const DEFAULT_MAX_LINES_PER_HUNK = 24;
const MAX_MYERS_LINES = 4_000;
const MAX_MYERS_EDIT_DISTANCE = 800;
const GIANT_SUMMARY_EDGE_LINES = 12;
const MAX_LINE_NUMBER = 10_000_000;
const MAX_DIRTY_FILES = 2_000;
const MAX_TOTAL_OVERLAY_BYTES = 32 * 1024 * 1024;
const MAX_STORED_HUNKS_PER_FILE = HARD_MAX_HUNKS * 2;
const MAX_STORED_HUNK_LINES = 500;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const UNSAFE_VIEW_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu;
const EMAIL_CHECK = /@[A-Za-z0-9-]+\./;

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function isOverlaidSnapshot(s: OpenSnapshot): s is OverlaidSnapshot {
  return (
    typeof s === 'object' &&
    s !== null &&
    (s as { [OVERLAID_SNAPSHOT_TAG]?: boolean })[OVERLAID_SNAPSHOT_TAG] === true &&
    typeof (s as Partial<OverlaidSnapshot>).fileState === 'function' &&
    (s as Partial<OverlaidSnapshot>).workingTree !== undefined &&
    (s as Partial<OverlaidSnapshot>).baseSnapshot !== undefined
  );
}

interface ParsedStatusRecord {
  path: string;
  hasWorktreeFile: boolean;
  isDeleted: boolean;
}

interface LineDelta {
  beforeLine: number;
  beforeCount: number;
  afterLine: number;
  afterCount: number;
}

interface CachedFileRecord {
  mtimeMs: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: number;
  ino: bigint;
  dev: bigint;
  file: SnapshotFile;
  byteSize: number;
  redactions: Redaction[];
  redacted: boolean;
  baseSha256: string | null;
  status: 'modified' | 'added';
  addedLines: number;
  removedLines: number;
  hunks: WorkingTreeHunk[];
  deltas: LineDelta[];
}

interface ActiveOverride {
  path: string;
  status: 'modified' | 'added';
  file: SnapshotFile;
  byteSize: number;
  redactions: Redaction[];
  redacted: boolean;
  addedLines: number;
  removedLines: number;
  hunks: WorkingTreeHunk[];
  deltas: LineDelta[];
}

interface ActiveDeleted {
  path: string;
  removedLines: number;
  hunks: WorkingTreeHunk[];
}

function isEligiblePath(relPath: string): boolean {
  if (safeRelPath(relPath) !== relPath) return false;
  if (excludeReason(relPath) !== null) return false;
  if (overlaySensitiveEntry(relPath)) return false;
  return true;
}

function normalizePathPrefix(raw?: string): string | null {
  if (raw === undefined) return '';
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '.' || trimmed === './') return '';
  const cleaned = trimmed.replace(/^\.\//, '').replace(/\/+$/, '');
  if (cleaned === '' || cleaned === '.') return '';
  if (safeRelPath(cleaned) !== cleaned) return null;
  if (excludeReason(cleaned) !== null || overlaySensitiveEntry(cleaned)) return null;
  if (excludeReason(`${cleaned}/_`) !== null || overlaySensitiveEntry(`${cleaned}/_`)) return null;
  return cleaned;
}

function matchesFilter(path: string, pathPrefix: string, prefixes?: readonly string[]): boolean {
  if (prefixes !== undefined && !inPrefixes(path, prefixes)) return false;
  if (pathPrefix !== '' && path !== pathPrefix && !path.startsWith(`${pathPrefix}/`)) return false;
  return true;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const parts = text.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

interface RawHunk {
  beforeStart: number;
  beforeCount: number;
  afterStart: number;
  afterCount: number;
  removed: string[];
  added: string[];
}

type EditOp =
  | { kind: 'equal' }
  | { kind: 'delete'; line: string }
  | { kind: 'insert'; line: string };

function backtrackMyers(
  trace: readonly Int32Array[],
  a: readonly string[],
  b: readonly string[],
  finalD: number,
): EditOp[] {
  const rev: EditOp[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = finalD; d > 0; d--) {
    const prev = trace[d - 1]!;
    const prevOffset = d - 1;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[k - 1 + prevOffset]! < prev[k + 1 + prevOffset]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[prevK + prevOffset]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      rev.push({ kind: 'equal' });
      x--;
      y--;
    }
    if (x === prevX) {
      rev.push({ kind: 'insert', line: b[prevY]! });
      y--;
    } else {
      rev.push({ kind: 'delete', line: a[prevX]! });
      x--;
    }
  }
  while (x > 0 && y > 0) {
    rev.push({ kind: 'equal' });
    x--;
    y--;
  }
  rev.reverse();
  return rev;
}

function runMyers(a: readonly string[], b: readonly string[]): EditOp[] | null {
  const n = a.length;
  const m = b.length;
  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!;
      } else {
        x = v[k - 1 + offset]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice(offset - d, offset + d + 1));
        return backtrackMyers(trace, a, b, d);
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
  }
  return null;
}

function opsToHunks(
  ops: readonly EditOp[],
  baseBeforeLine: number,
  baseAfterLine: number,
): { hunks: RawHunk[]; deltas: LineDelta[]; addedLines: number; removedLines: number } {
  const hunks: RawHunk[] = [];
  const deltas: LineDelta[] = [];
  let aLine = baseBeforeLine;
  let bLine = baseAfterLine;
  let addedLines = 0;
  let removedLines = 0;

  let curBeforeStart = 0;
  let curAfterStart = 0;
  let removed: string[] = [];
  let added: string[] = [];

  const flush = (): void => {
    if (removed.length === 0 && added.length === 0) return;
    deltas.push({
      beforeLine: curBeforeStart,
      beforeCount: removed.length,
      afterLine: curAfterStart,
      afterCount: added.length,
    });
    hunks.push({
      beforeStart: removed.length > 0 ? curBeforeStart : 0,
      beforeCount: removed.length,
      afterStart: added.length > 0 ? curAfterStart : 0,
      afterCount: added.length,
      removed,
      added,
    });
    removed = [];
    added = [];
    curBeforeStart = 0;
    curAfterStart = 0;
  };

  for (const op of ops) {
    if (op.kind === 'equal') {
      flush();
      aLine++;
      bLine++;
    } else if (op.kind === 'delete') {
      if (removed.length === 0 && added.length === 0) {
        curBeforeStart = aLine;
        curAfterStart = bLine;
      } else if (removed.length === 0) {
        curBeforeStart = aLine;
      }
      removed.push(op.line);
      removedLines++;
      aLine++;
    } else {
      if (removed.length === 0 && added.length === 0) {
        curBeforeStart = aLine;
        curAfterStart = bLine;
      } else if (added.length === 0) {
        curAfterStart = bLine;
      }
      added.push(op.line);
      addedLines++;
      bLine++;
    }
  }
  flush();
  return { hunks, deltas, addedLines, removedLines };
}

function mapRangeWithDeltas(
  deltas: readonly LineDelta[],
  startLine: number,
  endLine: number,
  targetLines: number,
  direction: 'head-to-wt' | 'wt-to-head',
): MappedLineRange | null {
  if (
    targetLines < 1 ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return null;
  }
  const srcLineOf = (d: LineDelta): number =>
    direction === 'head-to-wt' ? d.beforeLine : d.afterLine;
  const srcCountOf = (d: LineDelta): number =>
    direction === 'head-to-wt' ? d.beforeCount : d.afterCount;
  const dstLineOf = (d: LineDelta): number =>
    direction === 'head-to-wt' ? d.afterLine : d.beforeLine;
  const dstCountOf = (d: LineDelta): number =>
    direction === 'head-to-wt' ? d.afterCount : d.beforeCount;

  const mapPoint = (
    line: number,
    isEnd: boolean,
  ): { line: number; changed: boolean; deletedIdx: number } => {
    let offset = 0;
    for (let i = 0; i < deltas.length; i++) {
      const d = deltas[i]!;
      const sLine = srcLineOf(d);
      const sCount = srcCountOf(d);
      const dLine = dstLineOf(d);
      const dCount = dstCountOf(d);
      if (sCount === 0) {
        if (line < sLine) break;
        offset += dCount;
        continue;
      }
      const sEnd = sLine + sCount - 1;
      if (line < sLine) break;
      if (line <= sEnd) {
        if (dCount === 0) {
          return { line: isEnd ? dLine - 1 : dLine, changed: true, deletedIdx: i };
        }
        const mapped =
          isEnd && line === sEnd ? dLine + dCount - 1 : dLine + Math.min(dCount - 1, line - sLine);
        return { line: mapped, changed: true, deletedIdx: -1 };
      }
      offset += dCount - sCount;
    }
    return { line: line + offset, changed: false, deletedIdx: -1 };
  };

  const a = mapPoint(startLine, false);
  const b = mapPoint(endLine, true);
  if (a.deletedIdx >= 0 && a.deletedIdx === b.deletedIdx) return null;
  if (a.line > b.line) return null;

  let changed = a.changed || b.changed;
  if (!changed) {
    for (const d of deltas) {
      const sLine = srcLineOf(d);
      const sCount = srcCountOf(d);
      if (sCount === 0) {
        if (sLine > startLine && sLine <= endLine) {
          changed = true;
          break;
        }
      } else {
        const sEnd = sLine + sCount - 1;
        if (sEnd >= startLine && sLine <= endLine) {
          changed = true;
          break;
        }
      }
    }
  }

  const mappedStart = Math.max(1, Math.min(targetLines, a.line));
  const mappedEnd = Math.max(1, Math.min(targetLines, b.line));
  if (mappedStart > mappedEnd) return null;
  return {
    startLine: mappedStart,
    endLine: mappedEnd,
    shifted: mappedStart !== startLine || mappedEnd !== endLine,
    changed,
  };
}

function capStoredHunks(hunks: readonly WorkingTreeHunk[]): WorkingTreeHunk[] {
  const out: WorkingTreeHunk[] = [];
  const limit = Math.min(hunks.length, MAX_STORED_HUNKS_PER_FILE);
  for (let i = 0; i < limit; i++) {
    const h = hunks[i]!;
    const removed =
      h.removed.length > MAX_STORED_HUNK_LINES
        ? h.removed.slice(0, MAX_STORED_HUNK_LINES)
        : h.removed;
    const added =
      h.added.length > MAX_STORED_HUNK_LINES ? h.added.slice(0, MAX_STORED_HUNK_LINES) : h.added;
    out.push({
      path: h.path,
      status: h.status,
      beforeStart: removed.length > 0 ? h.beforeStart : 0,
      beforeCount: removed.length,
      afterStart: added.length > 0 ? h.afterStart : 0,
      afterCount: added.length,
      removed,
      added,
    });
  }
  return out;
}

function computeFileDiff(
  path: string,
  status: WorkingTreeStatus,
  beforeText: string | null,
  afterText: string | null,
): { hunks: WorkingTreeHunk[]; deltas: LineDelta[]; addedLines: number; removedLines: number } {
  if (status === 'added') {
    const afterLines = splitLines(afterText ?? '');
    if (afterLines.length === 0) return { hunks: [], deltas: [], addedLines: 0, removedLines: 0 };
    return {
      addedLines: afterLines.length,
      removedLines: 0,
      deltas: [{ beforeLine: 1, beforeCount: 0, afterLine: 1, afterCount: afterLines.length }],
      hunks: capStoredHunks([
        {
          path,
          status,
          beforeStart: 0,
          beforeCount: 0,
          afterStart: 1,
          afterCount: afterLines.length,
          removed: [],
          added: afterLines,
        },
      ]),
    };
  }
  if (status === 'deleted') {
    const beforeLines = splitLines(beforeText ?? '');
    if (beforeLines.length === 0) return { hunks: [], deltas: [], addedLines: 0, removedLines: 0 };
    return {
      addedLines: 0,
      removedLines: beforeLines.length,
      deltas: [{ beforeLine: 1, beforeCount: beforeLines.length, afterLine: 1, afterCount: 0 }],
      hunks: capStoredHunks([
        {
          path,
          status,
          beforeStart: 1,
          beforeCount: beforeLines.length,
          afterStart: 0,
          afterCount: 0,
          removed: beforeLines,
          added: [],
        },
      ]),
    };
  }

  const beforeLines = splitLines(beforeText ?? '');
  const afterLines = splitLines(afterText ?? '');

  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) prefix++;

  let suffix = 0;
  const maxSuffix = minLen - prefix;
  while (
    suffix < maxSuffix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aCore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const bCore = afterLines.slice(prefix, afterLines.length - suffix);

  if (aCore.length === 0 && bCore.length === 0) {
    return { hunks: [], deltas: [], addedLines: 0, removedLines: 0 };
  }
  if (aCore.length === 0) {
    return {
      addedLines: bCore.length,
      removedLines: 0,
      deltas: [
        { beforeLine: prefix + 1, beforeCount: 0, afterLine: prefix + 1, afterCount: bCore.length },
      ],
      hunks: capStoredHunks([
        {
          path,
          status,
          beforeStart: 0,
          beforeCount: 0,
          afterStart: prefix + 1,
          afterCount: bCore.length,
          removed: [],
          added: bCore,
        },
      ]),
    };
  }
  if (bCore.length === 0) {
    return {
      addedLines: 0,
      removedLines: aCore.length,
      deltas: [
        { beforeLine: prefix + 1, beforeCount: aCore.length, afterLine: prefix + 1, afterCount: 0 },
      ],
      hunks: capStoredHunks([
        {
          path,
          status,
          beforeStart: prefix + 1,
          beforeCount: aCore.length,
          afterStart: 0,
          afterCount: 0,
          removed: aCore,
          added: [],
        },
      ]),
    };
  }

  if (beforeLines.length <= MAX_MYERS_LINES && afterLines.length <= MAX_MYERS_LINES) {
    const ops = runMyers(aCore, bCore);
    if (ops !== null) {
      const { hunks, deltas, addedLines, removedLines } = opsToHunks(ops, prefix + 1, prefix + 1);
      return {
        addedLines,
        removedLines,
        deltas,
        hunks: capStoredHunks(hunks.map((h) => ({ path, status, ...h }))),
      };
    }
  }

  // Graceful head/tail summary hunks for giant files or heavily rewritten files.
  const hunks: WorkingTreeHunk[] = [];
  if (
    aCore.length <= GIANT_SUMMARY_EDGE_LINES * 2 &&
    bCore.length <= GIANT_SUMMARY_EDGE_LINES * 2
  ) {
    hunks.push({
      path,
      status,
      beforeStart: prefix + 1,
      beforeCount: aCore.length,
      afterStart: prefix + 1,
      afterCount: bCore.length,
      removed: aCore,
      added: bCore,
    });
  } else {
    const headRemoved = aCore.slice(0, GIANT_SUMMARY_EDGE_LINES);
    const headAdded = bCore.slice(0, GIANT_SUMMARY_EDGE_LINES);
    hunks.push({
      path,
      status,
      beforeStart: headRemoved.length > 0 ? prefix + 1 : 0,
      beforeCount: headRemoved.length,
      afterStart: headAdded.length > 0 ? prefix + 1 : 0,
      afterCount: headAdded.length,
      removed: headRemoved,
      added: headAdded,
    });
    const tailRemovedCount = Math.min(
      GIANT_SUMMARY_EDGE_LINES,
      Math.max(0, aCore.length - headRemoved.length),
    );
    const tailAddedCount = Math.min(
      GIANT_SUMMARY_EDGE_LINES,
      Math.max(0, bCore.length - headAdded.length),
    );
    if (tailRemovedCount > 0 || tailAddedCount > 0) {
      const tailRemoved = tailRemovedCount > 0 ? aCore.slice(aCore.length - tailRemovedCount) : [];
      const tailAdded = tailAddedCount > 0 ? bCore.slice(bCore.length - tailAddedCount) : [];
      hunks.push({
        path,
        status,
        beforeStart: tailRemoved.length > 0 ? prefix + 1 + (aCore.length - tailRemoved.length) : 0,
        beforeCount: tailRemoved.length,
        afterStart: tailAdded.length > 0 ? prefix + 1 + (bCore.length - tailAdded.length) : 0,
        afterCount: tailAdded.length,
        removed: tailRemoved,
        added: tailAdded,
      });
    }
  }

  return {
    addedLines: bCore.length,
    removedLines: aCore.length,
    deltas: [
      {
        beforeLine: prefix + 1,
        beforeCount: aCore.length,
        afterLine: prefix + 1,
        afterCount: bCore.length,
      },
    ],
    hunks,
  };
}

function parsePorcelainStatus(buf: Buffer): {
  records: ParsedStatusRecord[];
  decodeSkipped: number;
} {
  const byPath = new Map<string, ParsedStatusRecord>();
  let decodeSkipped = 0;
  let pos = 0;

  while (pos < buf.length) {
    let nul = buf.indexOf(0, pos);
    if (nul < 0) nul = buf.length;
    const rec = buf.subarray(pos, nul);
    pos = nul + 1;
    if (rec.length < 4 || rec[2] !== 0x20) continue;

    const x = String.fromCharCode(rec[0]!);
    const y = String.fromCharCode(rec[1]!);
    const hasSecondPath = x === 'R' || x === 'C' || y === 'R' || y === 'C';

    let relPath: string | null = null;
    try {
      relPath = utf8Decoder.decode(rec.subarray(3));
    } catch {
      decodeSkipped++;
      relPath = null;
    }

    if (hasSecondPath && pos < buf.length) {
      const nextNul = buf.indexOf(0, pos);
      pos = nextNul < 0 ? buf.length : nextNul + 1;
    }

    if (relPath === null) continue;
    if (x === '!' && y === '!') continue;

    const isUntracked = x === '?' && y === '?';
    // Unmerged UD (deleted by them, modified/present by us) still has a worktree file; DD has none.
    const isDeleteRecord =
      (x === 'D' && y === 'D') || (y === 'D' && x !== 'U') || (x === 'D' && y === ' ');
    const existsInWorktree = isUntracked || !isDeleteRecord;

    const prev = byPath.get(relPath);
    if (!prev) {
      byPath.set(relPath, {
        path: relPath,
        hasWorktreeFile: existsInWorktree,
        isDeleted: isDeleteRecord,
      });
    } else {
      prev.hasWorktreeFile = prev.hasWorktreeFile || existsInWorktree;
      prev.isDeleted = prev.isDeleted || isDeleteRecord;
    }
  }

  return { records: [...byPath.values()], decodeSkipped };
}

interface VerifiedFileStat {
  fullPath: string;
  mtimeMs: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: number;
  ino: bigint;
  dev: bigint;
}

function statSafeWorkingTreeFile(
  realRoot: string,
  rootPrefix: string,
  relPath: string,
  maxBlobBytes: number,
): VerifiedFileStat | null {
  const segments = relPath.split('/');
  let cur = realRoot;
  let finalBig: BigIntStats | null = null;

  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]!);
    try {
      if (i < segments.length - 1) {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) return null;
      } else {
        const big = lstatSync(cur, { bigint: true });
        if (big.isSymbolicLink() || !big.isFile() || big.nlink > 1n) return null;
        finalBig = big;
      }
    } catch {
      return null;
    }
  }

  if (!finalBig) return null;
  if (finalBig.size > BigInt(maxBlobBytes)) return null;

  let realFile: string;
  try {
    realFile = realpathSync.native(cur);
  } catch {
    return null;
  }
  if (!realFile.startsWith(rootPrefix)) return null;

  return {
    fullPath: cur,
    mtimeMs: Number(finalBig.mtimeMs),
    mtimeNs: finalBig.mtimeNs,
    ctimeNs: finalBig.ctimeNs,
    size: Number(finalBig.size),
    ino: finalBig.ino,
    dev: finalBig.dev,
  };
}

function readVerifiedFileBytes(stat: VerifiedFileStat, maxBlobBytes: number): Buffer | null {
  const flags =
    (fsConstants.O_RDONLY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(stat.fullPath, flags);
  } catch {
    return null;
  }
  try {
    const fst = fstatSync(fd, { bigint: true });
    if (
      !fst.isFile() ||
      fst.nlink > 1n ||
      fst.ino !== stat.ino ||
      fst.dev !== stat.dev ||
      fst.mtimeNs !== stat.mtimeNs ||
      fst.ctimeNs !== stat.ctimeNs ||
      fst.size !== BigInt(stat.size)
    ) {
      return null;
    }
    if (fst.size > BigInt(maxBlobBytes)) return null;
    const expected = Number(fst.size);
    const buf = Buffer.allocUnsafe(expected);
    let total = 0;
    while (total < expected) {
      const n = readSync(fd, buf, total, expected - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total !== expected) return null;
    // Probe one extra byte to detect a file growing past the expected size.
    const extra = Buffer.allocUnsafe(1);
    const more = readSync(fd, extra, 0, 1, null);
    if (more > 0) return null;
    return buf;
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore close errors
    }
  }
}

function safeMtimeNs(path: string): bigint | null {
  try {
    const st = lstatSync(path, { bigint: true });
    return st.mtimeNs;
  } catch {
    return null;
  }
}

function resolveGitDir(git: string, realRoot: string): string | null {
  try {
    const st = lstatSync(join(realRoot, '.git'));
    if (!st.isSymbolicLink() && st.isDirectory()) return join(realRoot, '.git');
  } catch {
    return null;
  }
  try {
    const raw = execFileSync(git, gitArgs(realRoot, ['rev-parse', '--absolute-git-dir']), {
      env: gitEnv(realRoot),
      encoding: 'utf8',
      timeout: GIT_STATUS_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return raw.length > 0 ? realpathSync.native(raw) : null;
  } catch {
    return null;
  }
}

function readSmallSafeFile(path: string, maxBytes: number): string | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function fastCheckGitDir(gitDir: string): boolean {
  for (const name of ['HEAD', 'packed-refs', 'commondir', 'objects', 'refs', 'config', 'index']) {
    try {
      const st = lstatSync(join(gitDir, name));
      if (st.isSymbolicLink()) return false;
      if (name === 'commondir') return false;
    } catch {
      // absent is fine
    }
  }
  for (const alt of ['objects/info/alternates', 'objects/info/http-alternates']) {
    try {
      lstatSync(join(gitDir, alt));
      return false;
    } catch {
      // absent is fine
    }
  }
  return true;
}

function collectFilterNamesFromConfig(
  configPath: string,
  out: Set<string>,
  visited: Set<string>,
  depth: number,
): boolean {
  if (depth > 2 || visited.size >= 16) return true;
  let realCfg: string;
  try {
    const st = lstatSync(configPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GIT_CONFIG_BYTES) return false;
    realCfg = realpathSync.native(configPath);
  } catch {
    return true;
  }
  if (visited.has(realCfg)) return true;
  visited.add(realCfg);
  const text = readSmallSafeFile(realCfg, MAX_GIT_CONFIG_BYTES);
  if (text === null) return false;

  const sectionRe = /^\s*\[\s*filter\s+"((?:\\.|[^"\\])+)"\s*\]/gim;
  for (let m = sectionRe.exec(text); m !== null; m = sectionRe.exec(text)) {
    const name = m[1]!.replace(/\\(.)/g, '$1');
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
    if (name.length > 0 && name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name)) {
      out.add(name);
      if (out.size >= 64) break;
    }
  }
  // Scan `[include]` / `[includeIf ...]` paths so included configs cannot smuggle clean/process filters.
  let inInclude = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inInclude = /^\[\s*include(?:if\b[^\]]*)?\]/i.test(line);
      continue;
    }
    if (!inInclude) continue;
    const inc = /^path\s*=\s*(.+)$/i.exec(line);
    if (!inc) continue;
    const rawTarget = inc[1]!.trim().replace(/^"(.*)"$/, '$1');
    if (!rawTarget || rawTarget.includes('\0') || rawTarget.startsWith('~')) return false;
    const resolved = rawTarget.startsWith('/') ? rawTarget : join(dirname(realCfg), rawTarget);
    if (!collectFilterNamesFromConfig(resolved, out, visited, depth + 1)) return false;
  }
  return true;
}

function collectFilterNamesFromAttributes(attrPath: string, out: Set<string>): void {
  const text = readSmallSafeFile(attrPath, MAX_GIT_CONFIG_BYTES);
  if (!text) return;
  for (const m of text.matchAll(/(?:^|\s)filter=([^\s#]+)/g)) {
    const name = m[1]!;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
    if (name.length > 0 && name.length <= 128 && !/[\x00-\x1f\x7f]/.test(name)) {
      out.add(name);
      if (out.size >= 64) break;
    }
  }
}

/**
 * Builds hardened git status argv that prevents submodule recursion, disables external diff and
 * global attributes, and neutralizes every `[filter "<name>"]` clean/process/smudge command found
 * in repository git configs or attributes so untrusted repositories can never execute commands.
 */
function buildSafeStatusArgs(realRoot: string, gitDir: string | null): string[] | null {
  const filters = new Set<string>();
  const visited = new Set<string>();
  const cfgDirs = new Set<string>();
  if (gitDir) {
    cfgDirs.add(gitDir);
    const commonRaw = readSmallSafeFile(join(gitDir, 'commondir'), 1024)?.trim();
    if (commonRaw) {
      const commonPath = commonRaw.startsWith('/') ? commonRaw : join(gitDir, commonRaw);
      try {
        cfgDirs.add(realpathSync.native(commonPath));
      } catch {
        return null;
      }
    }
  }
  for (const dir of cfgDirs) {
    if (!collectFilterNamesFromConfig(join(dir, 'config'), filters, visited, 0)) {
      return null;
    }
    collectFilterNamesFromAttributes(join(dir, 'info', 'attributes'), filters);
  }
  collectFilterNamesFromAttributes(join(realRoot, '.gitattributes'), filters);

  const extra: string[] = [
    '-c',
    'core.attributesFile=/dev/null',
    '-c',
    'diff.external=',
    '-c',
    'core.autocrlf=false',
  ];
  for (const name of filters) {
    extra.push(
      '-c',
      `filter.${name}.clean=`,
      '-c',
      `filter.${name}.process=`,
      '-c',
      `filter.${name}.smudge=`,
      '-c',
      `filter.${name}.required=false`,
    );
  }
  return gitArgs(realRoot, [
    ...extra,
    'status',
    '--porcelain=v1',
    '-z',
    '-uall',
    '--no-renames',
    '--ignore-submodules=all',
  ]);
}

function readCurrentHeadCommit(gitDir: string | null): string | null {
  if (!gitDir) return null;
  const headText = readSmallSafeFile(join(gitDir, 'HEAD'), 1024)?.trim();
  if (!headText) return null;
  if (COMMIT.test(headText)) return headText;
  if (!headText.startsWith('ref:')) return null;
  const ref = headText.slice(4).trim();
  if (!ref.startsWith('refs/') || safeRelPath(ref) !== ref) return null;

  const refDirs = [gitDir];
  const commonRaw = readSmallSafeFile(join(gitDir, 'commondir'), 1024)?.trim();
  if (commonRaw) {
    const commonPath = commonRaw.startsWith('/') ? commonRaw : join(gitDir, commonRaw);
    try {
      refDirs.push(realpathSync.native(commonPath));
    } catch {
      // ignore invalid commondir
    }
  }
  for (const dir of refDirs) {
    const loose = readSmallSafeFile(join(dir, ref), 1024)?.trim();
    if (loose && COMMIT.test(loose)) return loose;
  }
  for (const dir of refDirs) {
    const packed = readSmallSafeFile(join(dir, 'packed-refs'), MAX_PACKED_REFS_BYTES);
    if (!packed) continue;
    for (const line of packed.split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const sp = line.indexOf(' ');
      if (sp === 40 && line.slice(sp + 1).trim() === ref) {
        const sha = line.slice(0, 40);
        if (COMMIT.test(sha)) return sha;
      }
    }
  }
  return null;
}

function sanitizeViewLine(raw: string, roots: readonly string[]): string {
  const expanded = raw.replace(/\t/g, '  ').replace(UNSAFE_VIEW_CHARS, '');
  let cleaned = hideEmails(expanded);
  if (EMAIL_CHECK.test(cleaned)) {
    cleaned = cleaned.replace(/@[A-Za-z0-9-]+\./g, '[at]');
  }
  cleaned = scrubText(cleaned, roots, Math.max(cleaned.length + 64, VIEW_LIMITS.text));
  if (cleaned.length <= VIEW_LIMITS.text) return cleaned;
  let end = VIEW_LIMITS.text - 3;
  const hi = cleaned.charCodeAt(end - 1);
  if (hi >= 0xd800 && hi <= 0xdbff) end--;
  return `${cleaned.slice(0, Math.max(0, end))}...`;
}

interface OverlayWindow {
  path: string;
  startLine: number;
  endLine: number;
}

interface OverlayDeclDoc {
  path: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  nameTerms: Set<string>;
  docTerms: Set<string>;
}

interface OverlaySearchIndex {
  rev: number;
  lexical: Bm25<OverlayWindow>;
  decls: OverlayDeclDoc[];
  declDf: Map<string, number>;
  names: NameDecl[];
  namesByPath: Map<string, NameDecl[]>;
  nameDf: Map<string, number>;
  namePostings: Map<string, number[]>;
  grep: WorkingTreeGrepEntry[];
}

const OVERLAY_WINDOW_SIZE = 10;
const OVERLAY_WINDOW_STRIDE = 5;
const OVERLAY_DECL_MAX_LINES = 30;
const OVERLAY_DOC_LOOKBACK = 12;

function extractLeadingDocTerms(lines: readonly string[], declLine: number): Set<string> {
  const collected: string[] = [];
  let inBlock = false;
  for (let ln = declLine - 1; ln >= Math.max(1, declLine - OVERLAY_DOC_LOOKBACK); ln--) {
    const trimmed = (lines[ln - 1] ?? '').trim();
    if (trimmed.length === 0) {
      if (collected.length > 0 || inBlock) break;
      continue;
    }
    if (inBlock) {
      collected.push(trimmed);
      if (trimmed.startsWith('/*')) {
        inBlock = false;
        break;
      }
      continue;
    }
    if (trimmed.endsWith('*/')) {
      collected.push(trimmed);
      if (!trimmed.startsWith('/*')) inBlock = true;
      else break;
      continue;
    }
    if (
      trimmed.startsWith('//') ||
      trimmed.startsWith('*') ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('///')
    ) {
      collected.push(trimmed);
      continue;
    }
    break;
  }
  if (collected.length === 0) return new Set();
  collected.reverse();
  return new Set(tokens(collected.join(' ')).slice(0, 80));
}

function buildOverlaySearchIndex(
  rev: number,
  activeOverrides: ReadonlyMap<string, ActiveOverride>,
): OverlaySearchIndex {
  const lexical = new Bm25<OverlayWindow>();
  const decls: OverlayDeclDoc[] = [];
  const declDf = new Map<string, number>();
  const names: NameDecl[] = [];
  const namesByPath = new Map<string, NameDecl[]>();
  const nameDf = new Map<string, number>();
  const namePostings = new Map<string, number[]>();
  const grep: WorkingTreeGrepEntry[] = [];

  const sorted = [...activeOverrides.values()].sort((a, b) => gitTreeCompare(a.path, b.path));
  for (const ov of sorted) {
    const text = ov.file.text;
    const lines = text.split('\n');
    grep.push({ path: ov.path, lower: text.toLowerCase(), lines });

    const pathWords = ov.path.replace(/[/._-]+/g, ' ');
    for (let start = 0; start < lines.length; start += OVERLAY_WINDOW_STRIDE) {
      const winText = lines.slice(start, start + OVERLAY_WINDOW_SIZE).join('\n');
      if (winText.trim().length > 0) {
        lexical.add(
          {
            path: ov.path,
            startLine: start + 1,
            endLine: Math.max(start + 1, Math.min(ov.file.lines, start + OVERLAY_WINDOW_SIZE) || 1),
          },
          `${pathWords}\n${winText}`,
        );
      }
      if (start + OVERLAY_WINDOW_SIZE >= lines.length) break;
    }

    const scanned = scanNames(ov.path, text);
    if (scanned.length > 0) namesByPath.set(ov.path, scanned);
    if (!isTestPath(ov.path) && scanned.length > 0) {
      for (let i = 0; i < scanned.length; i++) {
        const d = scanned[i]!;
        const idx = names.length;
        names.push(d);
        for (const t of d.terms) {
          nameDf.set(t, (nameDf.get(t) ?? 0) + 1);
          const list = namePostings.get(t);
          if (list) list.push(idx);
          else namePostings.set(t, [idx]);
        }

        const indentOf = (ln: number): number => {
          const s = lines[ln - 1] ?? '';
          let n = 0;
          while (n < s.length && (s[n] === ' ' || s[n] === '\t')) n++;
          return n;
        };
        const curIndent = indentOf(d.line);
        let nextSiblingLine: number | undefined;
        for (let j = i + 1; j < scanned.length; j++) {
          const cand = scanned[j]!;
          if (cand.line > d.line && indentOf(cand.line) <= curIndent) {
            nextSiblingLine = cand.line;
            break;
          }
        }
        const maxEnd = Math.max(
          d.line,
          Math.min(ov.file.lines, d.line + OVERLAY_DECL_MAX_LINES - 1),
        );
        const endLine =
          nextSiblingLine !== undefined ? Math.min(maxEnd, nextSiblingLine - 1) : maxEnd;
        const nameTerms = new Set(d.terms);
        const docTerms = extractLeadingDocTerms(lines, d.line);
        for (const t of new Set([...nameTerms, ...docTerms])) {
          declDf.set(t, (declDf.get(t) ?? 0) + 1);
        }
        decls.push({
          path: ov.path,
          name: d.name,
          kind: d.kind,
          startLine: d.line,
          endLine: Math.max(d.line, endLine),
          nameTerms,
          docTerms,
        });
      }
    }
  }

  lexical.finish();
  return { rev, lexical, decls, declDf, names, namesByPath, nameDf, namePostings, grep };
}

function buildGrepEntriesFromMap(
  activeOverrides: ReadonlyMap<string, ActiveOverride>,
): WorkingTreeGrepEntry[] {
  const sorted = [...activeOverrides.values()].sort((a, b) => gitTreeCompare(a.path, b.path));
  return sorted.map((ov) => ({
    path: ov.path,
    lower: ov.file.text.toLowerCase(),
    lines: ov.file.text.split('\n'),
  }));
}

function ancestorsOf(path: string): string[] {
  const parts = path.split('/');
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join('/'));
  }
  return out;
}

export function createWorkingTreeOverlay(
  repoRoot: string,
  baseSnapshot: OpenSnapshot,
  options: WorkingTreeOverlayOptions = {},
): WorkingTreeOverlay | null {
  let realRoot: string;
  try {
    realRoot = realpathSync.native(repoRoot);
  } catch {
    return null;
  }
  if (options.skipRepoCheck === true) {
    try {
      const dotGitPath = join(realRoot, '.git');
      const dotGit = lstatSync(dotGitPath);
      if (dotGit.isSymbolicLink()) return null;
      if (dotGit.isDirectory()) {
        if (!fastCheckGitDir(dotGitPath)) return null;
      } else if (dotGit.isFile()) {
        // Worktree `.git` files must always undergo full worktree validation.
        if (checkRepoRoot(realRoot) !== 'ok') return null;
      } else {
        return null;
      }
    } catch {
      return null;
    }
  } else if (checkRepoRoot(realRoot) !== 'ok') {
    return null;
  }

  const git = options.git ?? GIT_BINARY;
  const ttlMs =
    typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs >= 0
      ? options.ttlMs
      : DEFAULT_TTL_MS;
  const maxBlobBytes =
    typeof options.maxBlobBytes === 'number' &&
    Number.isInteger(options.maxBlobBytes) &&
    options.maxBlobBytes > 0
      ? options.maxBlobBytes
      : DEFAULT_LIMITS.maxBlobBytes;

  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  const gitDir = resolveGitDir(git, realRoot);
  const indexPath = gitDir ? join(gitDir, 'index') : join(realRoot, '.git', 'index');
  const headPath = gitDir ? join(gitDir, 'HEAD') : join(realRoot, '.git', 'HEAD');

  const baseCommit = baseSnapshot.commit;
  const baseByPath = new Map<string, ManifestFile>(
    baseSnapshot.manifest.files.map((f) => [f.path, f]),
  );

  const perFileCache = new Map<string, CachedFileRecord>();
  let overrides = new Map<string, ActiveOverride>();
  let deleted = new Map<string, ActiveDeleted>();
  let currentEntries: WorkingTreeFileEntry[] = [];
  let currentTotalAdded = 0;
  let currentTotalRemoved = 0;
  let currentSkipped = 0;
  let lastRefreshedAt = 0;
  let lastIndexMtimeNs: bigint | null = null;
  let lastHeadMtimeNs: bigint | null = null;
  let stateSignature = '';
  let revision = 0;
  let refreshSeq = 0;
  let appliedSeq = 0;

  const buildSummaryObject = (): WorkingTreeSummary => ({
    dirty: currentEntries.length > 0,
    commit: baseCommit,
    files: currentEntries.map((e) => ({ ...e })),
    totalAdded: currentTotalAdded,
    totalRemoved: currentTotalRemoved,
    skippedCount: currentSkipped,
    refreshedAt: lastRefreshedAt,
  });

  const resetOnStatusError = (): WorkingTreeSummary => {
    const nextSig = '';
    if (nextSig !== stateSignature) {
      overrides = new Map();
      deleted = new Map();
      currentEntries = [];
      currentTotalAdded = 0;
      currentTotalRemoved = 0;
      currentSkipped = 0;
      stateSignature = nextSig;
      revision++;
    }
    return buildSummaryObject();
  };

  const applyStatusBuffer = (
    rawStatus: Buffer,
    curIndexMtime: bigint | null,
  ): WorkingTreeSummary => {
    const { records, decodeSkipped } = parsePorcelainStatus(rawStatus);
    let skippedCount = decodeSkipped;
    // Plumbing repos created without a checkout (no .git/index) report every tracked file as deleted;
    // ignore phantom deletions unless an index exists on disk while still observing real worktree edits.
    const hasCheckedOutIndex = curIndexMtime !== null;

    const nextDeleted = new Map<string, ActiveDeleted>();
    const candidateWorktree: { path: string; status: 'modified' | 'added'; tracked: boolean }[] =
      [];

    for (const rec of records) {
      if (!isEligiblePath(rec.path)) {
        skippedCount++;
        continue;
      }
      const inBase = baseByPath.has(rec.path);
      if (candidateWorktree.length + nextDeleted.size >= MAX_DIRTY_FILES) {
        skippedCount++;
        continue;
      }
      if (rec.hasWorktreeFile) {
        candidateWorktree.push({
          path: rec.path,
          status: inBase ? 'modified' : 'added',
          tracked: inBase,
        });
      } else if (rec.isDeleted && hasCheckedOutIndex) {
        if (!inBase) continue;
        const baseFile = baseSnapshot.read(rec.path);
        const diffRes = computeFileDiff(rec.path, 'deleted', baseFile?.text ?? '', null);
        nextDeleted.set(rec.path, {
          path: rec.path,
          removedLines: diffRes.removedLines,
          hunks: diffRes.hunks,
        });
      }
    }

    // Build collision maps from surviving tracked base files so untracked colliding paths
    // cannot overwrite or conflict with safely tracked paths.
    const survivingBaseByKey = new Map<string, string>();
    const survivingBaseDirSpellings = new Map<string, Set<string>>();
    for (const f of baseSnapshot.manifest.files) {
      if (nextDeleted.has(f.path)) continue;
      survivingBaseByKey.set(collisionKey(f.path), f.path);
      for (const dir of ancestorsOf(f.path)) {
        const dk = collisionKey(dir);
        let set = survivingBaseDirSpellings.get(dk);
        if (!set) {
          set = new Set<string>();
          survivingBaseDirSpellings.set(dk, set);
        }
        set.add(dir);
      }
    }

    // Track untracked-vs-untracked collisions too.
    const addedByKey = new Map<string, string[]>();
    const addedDirSpellings = new Map<string, Set<string>>();
    for (const c of candidateWorktree) {
      if (c.tracked) continue;
      const key = collisionKey(c.path);
      const list = addedByKey.get(key) ?? [];
      list.push(c.path);
      addedByKey.set(key, list);
      for (const dir of ancestorsOf(c.path)) {
        const dk = collisionKey(dir);
        let set = addedDirSpellings.get(dk);
        if (!set) {
          set = new Set<string>();
          addedDirSpellings.set(dk, set);
        }
        set.add(dir);
      }
    }

    const collidesWithTrackedOrOther = (c: { path: string; tracked: boolean }): boolean => {
      if (c.tracked) return false;
      const key = collisionKey(c.path);
      const existingBase = survivingBaseByKey.get(key);
      if (existingBase !== undefined && existingBase !== c.path) return true;
      if (survivingBaseDirSpellings.has(key)) return true;
      if ((addedByKey.get(key)?.length ?? 0) > 1) return true;
      if (addedDirSpellings.has(key)) return true;
      for (const dir of ancestorsOf(c.path)) {
        const dk = collisionKey(dir);
        if (survivingBaseByKey.has(dk)) return true;
        if (addedByKey.has(dk)) return true;
        const baseDirs = survivingBaseDirSpellings.get(dk);
        if (baseDirs && (baseDirs.size > 1 || !baseDirs.has(dir))) return true;
        const addDirs = addedDirSpellings.get(dk);
        if (addDirs && addDirs.size > 1) return true;
      }
      return false;
    };

    const nextOverrides = new Map<string, ActiveOverride>();
    const seenWorktreePaths = new Set<string>();
    let totalOverlayBytes = 0;

    for (const c of candidateWorktree) {
      if (collidesWithTrackedOrOther(c)) {
        skippedCount++;
        continue;
      }

      const verifiedStat = statSafeWorkingTreeFile(realRoot, rootPrefix, c.path, maxBlobBytes);
      if (!verifiedStat) {
        skippedCount++;
        continue;
      }

      const baseEntry = baseByPath.get(c.path);
      const baseSha = baseEntry?.sha256 ?? null;
      const cached = perFileCache.get(c.path);

      if (
        cached &&
        cached.mtimeNs === verifiedStat.mtimeNs &&
        cached.ctimeNs === verifiedStat.ctimeNs &&
        cached.mtimeMs === verifiedStat.mtimeMs &&
        cached.size === verifiedStat.size &&
        cached.ino === verifiedStat.ino &&
        cached.dev === verifiedStat.dev &&
        cached.baseSha256 === baseSha &&
        cached.status === c.status
      ) {
        if (totalOverlayBytes + cached.byteSize > MAX_TOTAL_OVERLAY_BYTES) {
          skippedCount++;
          continue;
        }
        totalOverlayBytes += cached.byteSize;
        seenWorktreePaths.add(c.path);
        nextOverrides.set(c.path, {
          path: c.path,
          status: cached.status,
          file: cached.file,
          byteSize: cached.byteSize,
          redactions: cached.redactions,
          redacted: cached.redacted,
          addedLines: cached.addedLines,
          removedLines: cached.removedLines,
          hunks: cached.hunks,
          deltas: cached.deltas,
        });
        continue;
      }

      if (totalOverlayBytes + verifiedStat.size > MAX_TOTAL_OVERLAY_BYTES) {
        skippedCount++;
        continue;
      }

      const bytes = readVerifiedFileBytes(verifiedStat, maxBlobBytes);
      if (!bytes) {
        skippedCount++;
        continue;
      }
      if (bytes.subarray(0, 8000).includes(0)) {
        skippedCount++;
        continue;
      }
      let rawText: string;
      try {
        rawText = utf8Decoder.decode(bytes);
      } catch {
        skippedCount++;
        continue;
      }
      if (/\r(?!\n)/.test(rawText)) {
        skippedCount++;
        continue;
      }

      const normalized = rawText.includes('\r') ? rawText.replace(/\r\n/g, '\n') : rawText;
      const { text: clean, redactions } = redact(normalized, { data: isDataFile(c.path) });
      const byteSize = Buffer.byteLength(clean, 'utf8');
      if (totalOverlayBytes + byteSize > MAX_TOTAL_OVERLAY_BYTES) {
        skippedCount++;
        continue;
      }
      const sha256 = createHash('sha256').update(clean, 'utf8').digest('hex');
      const lines = lineCount(clean);
      const snapFile: SnapshotFile = { text: clean, sha256, lines };
      const baseText = c.status === 'modified' ? (baseSnapshot.read(c.path)?.text ?? '') : null;
      const diffRes = computeFileDiff(c.path, c.status, baseText, clean);

      const record: CachedFileRecord = {
        mtimeMs: verifiedStat.mtimeMs,
        mtimeNs: verifiedStat.mtimeNs,
        ctimeNs: verifiedStat.ctimeNs,
        size: verifiedStat.size,
        ino: verifiedStat.ino,
        dev: verifiedStat.dev,
        file: snapFile,
        byteSize,
        redactions,
        redacted: redactions.length > 0,
        baseSha256: baseSha,
        status: c.status,
        addedLines: diffRes.addedLines,
        removedLines: diffRes.removedLines,
        hunks: diffRes.hunks,
        deltas: diffRes.deltas,
      };
      totalOverlayBytes += byteSize;
      perFileCache.set(c.path, record);
      seenWorktreePaths.add(c.path);
      nextOverrides.set(c.path, {
        path: c.path,
        status: c.status,
        file: snapFile,
        byteSize,
        redactions,
        redacted: record.redacted,
        addedLines: diffRes.addedLines,
        removedLines: diffRes.removedLines,
        hunks: diffRes.hunks,
        deltas: diffRes.deltas,
      });
    }

    // Prune stale cache entries for files no longer dirty.
    for (const key of perFileCache.keys()) {
      if (!seenWorktreePaths.has(key)) perFileCache.delete(key);
    }

    const entries: WorkingTreeFileEntry[] = [];
    let totalAdded = 0;
    let totalRemoved = 0;

    for (const o of nextOverrides.values()) {
      entries.push({
        path: o.path,
        status: o.status,
        addedLines: o.addedLines,
        removedLines: o.removedLines,
        lines: o.file.lines,
        size: o.byteSize,
        redacted: o.redacted,
      });
      totalAdded += o.addedLines;
      totalRemoved += o.removedLines;
    }
    for (const d of nextDeleted.values()) {
      entries.push({
        path: d.path,
        status: 'deleted',
        addedLines: 0,
        removedLines: d.removedLines,
        lines: 0,
        size: 0,
        redacted: false,
      });
      totalRemoved += d.removedLines;
    }

    entries.sort((a, b) => gitTreeCompare(a.path, b.path));

    const sigParts: string[] = [];
    for (const e of entries) {
      const ov = nextOverrides.get(e.path);
      sigParts.push(`${e.status}:${e.path}:${ov ? ov.file.sha256 : 'deleted'}`);
    }
    const nextSignature = `${skippedCount}|${sigParts.join('\0')}`;

    overrides = nextOverrides;
    deleted = nextDeleted;
    currentEntries = entries;
    currentTotalAdded = totalAdded;
    currentTotalRemoved = totalRemoved;
    currentSkipped = skippedCount;

    if (nextSignature !== stateSignature) {
      stateSignature = nextSignature;
      revision++;
    }

    return buildSummaryObject();
  };

  const doRefresh = (force = false): WorkingTreeSummary => {
    const now = Date.now();
    const curIndexMtime = safeMtimeNs(indexPath);
    const curHeadMtime = safeMtimeNs(headPath);
    const gitStateChanged = curIndexMtime !== lastIndexMtimeNs || curHeadMtime !== lastHeadMtimeNs;

    if (!force && lastRefreshedAt > 0 && !gitStateChanged && now - lastRefreshedAt < ttlMs) {
      return buildSummaryObject();
    }

    const seq = ++refreshSeq;
    lastIndexMtimeNs = curIndexMtime;
    lastHeadMtimeNs = curHeadMtime;
    lastRefreshedAt = now;

    // Never overlay working-tree edits if HEAD has moved away from `baseCommit`.
    const curHead = readCurrentHeadCommit(gitDir);
    if (curHead !== null && curHead !== baseCommit) {
      appliedSeq = seq;
      return resetOnStatusError();
    }

    const statusArgs = buildSafeStatusArgs(realRoot, gitDir);
    if (!statusArgs) {
      appliedSeq = seq;
      return resetOnStatusError();
    }

    let rawStatus: Buffer;
    try {
      rawStatus = execFileSync(git, statusArgs, {
        env: gitEnv(realRoot),
        maxBuffer: GIT_STATUS_MAX_BUFFER,
        timeout: GIT_STATUS_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      if (seq >= appliedSeq) {
        appliedSeq = seq;
        return resetOnStatusError();
      }
      return buildSummaryObject();
    }
    if (seq < appliedSeq) return buildSummaryObject();
    appliedSeq = seq;
    return applyStatusBuffer(rawStatus, curIndexMtime);
  };

  let inFlightRefresh: Promise<WorkingTreeSummary> | null = null;
  const doRefreshAsync = (force = false): Promise<WorkingTreeSummary> => {
    const now = Date.now();
    const curIndexMtime = safeMtimeNs(indexPath);
    const curHeadMtime = safeMtimeNs(headPath);
    const gitStateChanged = curIndexMtime !== lastIndexMtimeNs || curHeadMtime !== lastHeadMtimeNs;

    if (!force && lastRefreshedAt > 0 && !gitStateChanged && now - lastRefreshedAt < ttlMs) {
      return Promise.resolve(buildSummaryObject());
    }
    if (!force && inFlightRefresh) return inFlightRefresh;

    const seq = ++refreshSeq;
    const curHead = readCurrentHeadCommit(gitDir);
    if (curHead !== null && curHead !== baseCommit) {
      lastIndexMtimeNs = curIndexMtime;
      lastHeadMtimeNs = curHeadMtime;
      lastRefreshedAt = now;
      appliedSeq = seq;
      return Promise.resolve(resetOnStatusError());
    }

    const statusArgs = buildSafeStatusArgs(realRoot, gitDir);
    if (!statusArgs) {
      lastIndexMtimeNs = curIndexMtime;
      lastHeadMtimeNs = curHeadMtime;
      lastRefreshedAt = now;
      appliedSeq = seq;
      return Promise.resolve(resetOnStatusError());
    }

    const p = new Promise<WorkingTreeSummary>((resolve) => {
      try {
        execFile(
          git,
          statusArgs,
          {
            env: gitEnv(realRoot),
            encoding: 'buffer',
            maxBuffer: GIT_STATUS_MAX_BUFFER,
            timeout: GIT_STATUS_TIMEOUT_MS,
            windowsHide: true,
          },
          (error, stdout) => {
            if (seq < appliedSeq) {
              resolve(buildSummaryObject());
              return;
            }
            appliedSeq = seq;
            const doneNow = Date.now();
            const doneIndexMtime = safeMtimeNs(indexPath);
            const doneHeadMtime = safeMtimeNs(headPath);
            lastIndexMtimeNs = doneIndexMtime;
            lastHeadMtimeNs = doneHeadMtime;
            lastRefreshedAt = doneNow;
            const doneHead = readCurrentHeadCommit(gitDir);
            if (error || (doneHead !== null && doneHead !== baseCommit)) {
              resolve(resetOnStatusError());
              return;
            }
            const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '', 'utf8');
            resolve(applyStatusBuffer(buf, doneIndexMtime));
          },
        );
      } catch {
        if (seq >= appliedSeq) {
          appliedSeq = seq;
          lastIndexMtimeNs = curIndexMtime;
          lastHeadMtimeNs = curHeadMtime;
          lastRefreshedAt = now;
          resolve(resetOnStatusError());
        } else {
          resolve(buildSummaryObject());
        }
      }
    }).finally(() => {
      if (inFlightRefresh === p) inFlightRefresh = null;
    });
    inFlightRefresh = p;
    return p;
  };

  const fileStateOf = (path: string): 'working-tree' | 'HEAD' | 'deleted' => {
    doRefresh(false);
    if (!isEligiblePath(path)) return 'HEAD';
    if (deleted.has(path)) return 'deleted';
    if (overrides.has(path)) return 'working-tree';
    return 'HEAD';
  };

  const readOverrideOf = (path: string): SnapshotFile | null => {
    doRefresh(false);
    if (!isEligiblePath(path)) return null;
    return overrides.get(path)?.file ?? null;
  };

  const mapHeadRangeOf = (
    path: string,
    startLine: number,
    endLine: number,
  ): MappedLineRange | null => {
    doRefresh(false);
    if (
      typeof path !== 'string' ||
      !isEligiblePath(path) ||
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine
    ) {
      return null;
    }
    if (deleted.has(path)) return null;
    const base = baseByPath.get(path);
    if (!base || base.lines < 1 || endLine > base.lines) return null;
    const ov = overrides.get(path);
    if (!ov) {
      return { startLine, endLine, shifted: false, changed: false };
    }
    if (ov.status === 'added') return null;
    return mapRangeWithDeltas(ov.deltas, startLine, endLine, ov.file.lines, 'head-to-wt');
  };

  const mapWorkingTreeRangeToHeadOf = (
    path: string,
    startLine: number,
    endLine: number,
  ): MappedLineRange | null => {
    doRefresh(false);
    if (
      typeof path !== 'string' ||
      !isEligiblePath(path) ||
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine
    ) {
      return null;
    }
    if (deleted.has(path)) return null;
    const base = baseByPath.get(path);
    if (!base || base.lines < 1) return null;
    const ov = overrides.get(path);
    if (!ov) {
      if (endLine > base.lines) return null;
      return { startLine, endLine, shifted: false, changed: false };
    }
    if (ov.status === 'added' || ov.file.lines < 1 || endLine > ov.file.lines) return null;
    return mapRangeWithDeltas(ov.deltas, startLine, endLine, base.lines, 'wt-to-head');
  };

  const diffOf = (opts: WorkingTreeDiffOptions = {}): WorkingTreeDiffResult => {
    doRefresh(false);
    const normPrefix = normalizePathPrefix(opts.pathPrefix);
    if (normPrefix === null) {
      return {
        dirty: false,
        files: [],
        hunks: [],
        truncated: false,
        totalFiles: 0,
        totalAdded: 0,
        totalRemoved: 0,
      };
    }

    const maxHunksRaw = opts.maxHunks ?? DEFAULT_MAX_HUNKS;
    const maxHunks = Math.max(
      1,
      Math.min(HARD_MAX_HUNKS, Number.isInteger(maxHunksRaw) ? maxHunksRaw : DEFAULT_MAX_HUNKS),
    );
    const maxLinesRaw = opts.maxLinesPerHunk ?? DEFAULT_MAX_LINES_PER_HUNK;
    const maxLinesPerHunk = Math.max(
      1,
      Math.min(200, Number.isInteger(maxLinesRaw) ? maxLinesRaw : DEFAULT_MAX_LINES_PER_HUNK),
    );

    const matchedFiles = currentEntries.filter((e) =>
      matchesFilter(e.path, normPrefix, opts.prefixes),
    );
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const f of matchedFiles) {
      totalAdded += f.addedLines;
      totalRemoved += f.removedLines;
    }

    const outHunks: WorkingTreeHunk[] = [];
    let truncated = false;

    for (const f of matchedFiles) {
      const fileHunks =
        f.status === 'deleted'
          ? (deleted.get(f.path)?.hunks ?? [])
          : (overrides.get(f.path)?.hunks ?? []);
      for (const h of fileHunks) {
        if (outHunks.length >= maxHunks) {
          truncated = true;
          break;
        }
        const clippedRemoved =
          h.removed.length > maxLinesPerHunk ? h.removed.slice(0, maxLinesPerHunk) : h.removed;
        const clippedAdded =
          h.added.length > maxLinesPerHunk ? h.added.slice(0, maxLinesPerHunk) : h.added;
        if (clippedRemoved.length < h.removed.length || clippedAdded.length < h.added.length) {
          truncated = true;
        }
        outHunks.push({
          path: h.path,
          status: h.status,
          beforeStart: clippedRemoved.length > 0 ? h.beforeStart : 0,
          beforeCount: clippedRemoved.length,
          afterStart: clippedAdded.length > 0 ? h.afterStart : 0,
          afterCount: clippedAdded.length,
          removed: [...clippedRemoved],
          added: [...clippedAdded],
        });
      }
      if (outHunks.length >= maxHunks && truncated) break;
    }

    return {
      dirty: matchedFiles.length > 0,
      files: matchedFiles.map((f) => ({ ...f })),
      hunks: outHunks,
      truncated,
      totalFiles: matchedFiles.length,
      totalAdded,
      totalRemoved,
    };
  };

  const buildChangeViewOf = (
    opts: { pathPrefix?: string; sourceId?: string; prefixes?: readonly string[] } = {},
  ): ChangeView | null => {
    if (!COMMIT.test(baseCommit)) return null;
    doRefresh(false);

    const normPrefix = normalizePathPrefix(opts.pathPrefix);
    if (normPrefix === null) return null;

    const matchedFiles = currentEntries.filter(
      (e) =>
        matchesFilter(e.path, normPrefix, opts.prefixes) &&
        !excluded(e.path) &&
        !EMAIL_CHECK.test(e.path),
    );
    if (matchedFiles.length === 0) return null;

    // Pick primary file: prefer modified/added with hunks and highest changed-line volume, falling back to deleted with hunks.
    let primary: WorkingTreeFileEntry | null = null;
    let primaryRawHunks: WorkingTreeHunk[] = [];
    let bestScore = -1;

    for (const f of matchedFiles) {
      const fh =
        f.status === 'deleted'
          ? (deleted.get(f.path)?.hunks ?? [])
          : (overrides.get(f.path)?.hunks ?? []);
      if (fh.length === 0) continue;
      const nonEmpty = fh.filter((h) => h.removed.length > 0 || h.added.length > 0);
      if (nonEmpty.length === 0) continue;
      const score = (f.status === 'deleted' ? 0 : 1_000_000) + f.addedLines + f.removedLines;
      if (score > bestScore) {
        bestScore = score;
        primary = f;
        primaryRawHunks = nonEmpty;
      }
    }

    if (!primary || primaryRawHunks.length === 0) return null;

    const roots = [
      ...new Set(
        [realRoot, repoRoot, baseSnapshot.dir, homedir()].filter(
          (r) => typeof r === 'string' && r.length > 0,
        ),
      ),
    ];
    const viewHunks: ChangeHunk[] = [];

    for (const h of primaryRawHunks) {
      if (viewHunks.length >= HISTORY_VIEW_LIMITS.hunks) break;
      const removed = h.removed
        .slice(0, HISTORY_VIEW_LIMITS.hunkLines)
        .map((line) => sanitizeViewLine(line, roots));
      const added = h.added
        .slice(0, HISTORY_VIEW_LIMITS.hunkLines)
        .map((line) => sanitizeViewLine(line, roots));

      if (removed.length === 0 && added.length === 0) continue;

      let before: CommitLoc | undefined;
      if (removed.length > 0) {
        const startLine = h.beforeStart;
        const endLine = startLine + removed.length - 1;
        if (startLine < 1 || endLine > MAX_LINE_NUMBER || endLine - startLine >= 400) continue;
        before = {
          path: primary.path,
          startLine,
          endLine,
          commit: baseCommit,
          side: 'before',
        };
      }

      let after: CommitLoc | undefined;
      if (added.length > 0) {
        const startLine = h.afterStart;
        const endLine = startLine + added.length - 1;
        if (startLine < 1 || endLine > MAX_LINE_NUMBER || endLine - startLine >= 400) continue;
        after = {
          path: primary.path,
          startLine,
          endLine,
          commit: baseCommit,
          side: 'after',
        };
      }

      if (!before && !after) continue;
      viewHunks.push({
        ...(before ? { before } : {}),
        ...(after ? { after } : {}),
        removed,
        added,
      });
    }

    if (viewHunks.length === 0) return null;

    let totalAdded = 0;
    let totalRemoved = 0;
    for (const f of matchedFiles) {
      totalAdded += f.addedLines;
      totalRemoved += f.removedLines;
    }

    const fileWord = matchedFiles.length === 1 ? 'file' : 'files';
    const rawSummary = `Uncommitted working-tree edits (${matchedFiles.length} ${fileWord}, +${totalAdded} -${totalRemoved} lines)`;
    const summary =
      cleanLine(rawSummary, HISTORY_VIEW_LIMITS.label) || 'Uncommitted working-tree edits';
    const date = new Date().toISOString().slice(0, 10);

    return {
      kind: 'change',
      commit: baseCommit,
      date,
      summary,
      release: 'working-tree',
      path: primary.path,
      hunks: viewHunks,
    };
  };

  const wrappedByBase = new WeakMap<OpenSnapshot, { rev: number; wrapped: OverlaidSnapshot }>();
  let searchCache: OverlaySearchIndex | null = null;

  const getSearchIndex = (): OverlaySearchIndex => {
    doRefresh(false);
    if (searchCache && searchCache.rev === revision) return searchCache;
    searchCache = buildOverlaySearchIndex(revision, overrides);
    return searchCache;
  };

  const searchLexicalOf = (question: string, k: number): LookPath[] => {
    if (k <= 0) return [];
    const ix = getSearchIndex();
    if (ix.lexical.size === 0) return [];
    return ix.lexical.search(question, k).map(({ item, terms }) => ({
      path: item.path,
      startLine: item.startLine,
      endLine: Math.max(item.startLine, item.endLine),
      why: `text matches: ${terms.slice(0, 5).join(', ')}`,
    }));
  };

  const searchNamesOf = (question: string, k: number): LookPath[] => {
    if (k <= 0) return [];
    const ix = getSearchIndex();
    if (ix.names.length === 0) return [];
    const terms = new Set(tokens(question));
    const n = Math.max(1, ix.names.length);
    const candidates = new Set<number>();
    for (const t of terms) {
      for (const i of ix.namePostings.get(t) ?? []) candidates.add(i);
    }
    return [...candidates]
      .map((i) => ix.names[i]!)
      .map((d) => {
        let matched = 0;
        let score = 0;
        for (const t of d.terms) {
          if (!terms.has(t)) continue;
          matched++;
          score += Math.log(1 + n / (ix.nameDf.get(t) ?? n));
        }
        return {
          d,
          score: matched === 0 ? 0 : score * (matched / Math.max(1, d.terms.length)),
          matched,
        };
      })
      .filter((x) => x.matched >= Math.min(2, x.d.terms.length))
      .sort((a, b) => b.score - a.score || a.d.path.localeCompare(b.d.path) || a.d.line - b.d.line)
      .slice(0, k)
      .map(({ d }) => ({
        path: d.path,
        startLine: d.line,
        endLine: d.line,
        why: `${d.kind} ${d.name}`,
      }));
  };

  const searchDeclsOf = (question: string, k: number): LookPath[] => {
    if (k <= 0) return [];
    const ix = getSearchIndex();
    if (ix.decls.length === 0) return [];
    const terms = [...new Set(tokens(question))];
    const n = Math.max(1, ix.decls.length);
    return ix.decls
      .map((d) => {
        let score = 0;
        for (const t of terms) {
          const idf = Math.log(1 + n / (ix.declDf.get(t) ?? n));
          if (d.nameTerms.has(t)) score += 3 * idf;
          else if (d.docTerms.has(t)) score += idf;
        }
        return { d, score };
      })
      .filter((x) => x.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score || a.d.path.localeCompare(b.d.path) || a.d.startLine - b.d.startLine,
      )
      .slice(0, k)
      .map(({ d }) => ({
        path: d.path,
        startLine: d.startLine,
        endLine: d.endLine,
        why: `${d.kind} ${d.name}`,
      }));
  };

  const enclosingDeclOf = (
    path: string,
    line: number,
    within = 60,
  ): { kind: string; name: string } | null => {
    doRefresh(false);
    if (!isEligiblePath(path) || !overrides.has(path)) return null;
    const list = getSearchIndex().namesByPath.get(path) ?? [];
    let best: NameDecl | null = null;
    for (const d of list) {
      if (d.line > line) break;
      best = d;
    }
    return best && line - best.line <= within ? { kind: best.kind, name: best.name } : null;
  };

  const grepEntriesOf = (): readonly WorkingTreeGrepEntry[] => {
    return getSearchIndex().grep;
  };

  const deletedPathsOf = (): ReadonlySet<string> => {
    doRefresh(false);
    return new Set(deleted.keys());
  };

  const overlay: WorkingTreeOverlay = {
    repoRoot: realRoot,
    baseCommit,
    get revision(): number {
      return revision;
    },
    refresh: (force = false) => doRefresh(force),
    refreshAsync: (force = false) => doRefreshAsync(force),
    summary: () => doRefresh(false),
    fileState: fileStateOf,
    readOverride: readOverrideOf,
    mapHeadRange: mapHeadRangeOf,
    mapWorkingTreeRangeToHead: mapWorkingTreeRangeToHeadOf,
    diff: diffOf,
    buildChangeView: buildChangeViewOf,
    searchLexical: searchLexicalOf,
    searchNames: searchNamesOf,
    searchDecls: searchDeclsOf,
    enclosingDecl: enclosingDeclOf,
    grepEntries: grepEntriesOf,
    deletedPaths: deletedPathsOf,
    wrapSnapshot(base: OpenSnapshot): OverlaidSnapshot {
      const rawBase = isOverlaidSnapshot(base) ? base.baseSnapshot : base;
      doRefresh(false);
      const cachedWrap = wrappedByBase.get(rawBase);
      if (cachedWrap && cachedWrap.rev === revision) {
        return cachedWrap.wrapped;
      }

      // Freeze point-in-time overlay maps so WeakMap<OpenSnapshot> caches and EvidenceStore
      // entries never observe mid-answer or cross-answer mutation.
      const snapRev = revision;
      const snapOverrides = overrides;
      const snapDeleted = deleted;
      let cachedManifest: Manifest | null = null;
      let cachedSnapGrep: {
        entries: readonly WorkingTreeGrepEntry[];
        deleted: ReadonlySet<string>;
      } | null = null;

      const getManifest = (): Manifest => {
        if (cachedManifest !== null) {
          return cachedManifest;
        }
        if (snapOverrides.size === 0 && snapDeleted.size === 0) {
          cachedManifest = rawBase.manifest;
          return cachedManifest;
        }
        const nextFiles: ManifestFile[] = [];
        const basePaths = new Set<string>();
        for (const f of rawBase.manifest.files) {
          basePaths.add(f.path);
          if (snapDeleted.has(f.path)) continue;
          const ov = snapOverrides.get(f.path);
          if (ov) {
            nextFiles.push({
              path: f.path,
              blob: ov.file.sha256.slice(0, 40),
              size: ov.byteSize,
              sha256: ov.file.sha256,
              lines: ov.file.lines,
              redactions: ov.redactions,
            });
          } else {
            nextFiles.push(f);
          }
        }
        for (const ov of snapOverrides.values()) {
          if (basePaths.has(ov.path)) continue;
          nextFiles.push({
            path: ov.path,
            blob: ov.file.sha256.slice(0, 40),
            size: ov.byteSize,
            sha256: ov.file.sha256,
            lines: ov.file.lines,
            redactions: ov.redactions,
          });
        }
        nextFiles.sort((a, b) => gitTreeCompare(a.path, b.path));
        cachedManifest = {
          ...rawBase.manifest,
          files: nextFiles,
        };
        return cachedManifest;
      };

      const snapFileState = (path: string): 'working-tree' | 'HEAD' | 'deleted' => {
        if (!isEligiblePath(path)) return 'HEAD';
        if (snapDeleted.has(path)) return 'deleted';
        if (snapOverrides.has(path)) return 'working-tree';
        return 'HEAD';
      };

      const wrapped: OverlaidSnapshot = {
        commit: rawBase.commit,
        dir: rawBase.dir,
        filesDir: rawBase.filesDir,
        get manifest(): Manifest {
          return getManifest();
        },
        read(path: string): SnapshotFile | null {
          if (typeof path !== 'string' || !isEligiblePath(path)) return null;
          if (snapDeleted.has(path)) return null;
          const ov = snapOverrides.get(path);
          if (ov) return ov.file;
          return rawBase.read(path);
        },
        workingTree: overlay,
        baseSnapshot: rawBase,
        overlayRevision: snapRev,
        fileState: snapFileState,
        grepOverrides() {
          if (cachedSnapGrep === null) {
            const entries =
              searchCache && searchCache.rev === snapRev
                ? searchCache.grep
                : buildGrepEntriesFromMap(snapOverrides);
            cachedSnapGrep = { entries, deleted: new Set(snapDeleted.keys()) };
          }
          return cachedSnapGrep;
        },
      };
      Object.defineProperty(wrapped, OVERLAID_SNAPSHOT_TAG, { value: true, enumerable: false });
      wrappedByBase.set(rawBase, { rev: revision, wrapped });
      return wrapped;
    },
    exportVfsOverlay(): WorkingTreeVfsExport {
      const outOverrides: Record<string, string> = {};
      const fp = createHash('sha256').update(`${baseCommit}\n`);
      const sortedOverridePaths = [...overrides.keys()].sort();
      for (const p of sortedOverridePaths) {
        const entry = overrides.get(p)!;
        outOverrides[p] = entry.file.text;
        fp.update(`M\0${p}\0${entry.file.sha256}\n`);
      }
      const sortedDeleted = [...deleted.keys()].sort();
      for (const p of sortedDeleted) {
        fp.update(`D\0${p}\n`);
      }
      return {
        revision,
        baseCommit,
        dirty: sortedOverridePaths.length > 0 || sortedDeleted.length > 0,
        overrides: outOverrides,
        deleted: sortedDeleted,
        fingerprint: fp.digest('hex'),
      };
    },
  };

  return overlay;
}

/**
 * Reconciles a HEAD-indexed 1-based line range `[startLine, endLine]` into the current
 * `snapshot`'s line coordinates (applying working-tree line deltas when overlaid). Returns `null`
 * if the file is absent/deleted/out-of-scope or the entire HEAD range was deleted in the worktree.
 */
export function reconcileHeadRange(
  snapshot: OpenSnapshot,
  path: string,
  startLine: number,
  endLine: number,
  explicitOverlay?: WorkingTreeOverlay | null,
): MappedLineRange | null {
  if (
    typeof path !== 'string' ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return null;
  }
  const file = snapshot.read(path);
  if (!file || file.lines < 1) return null;
  const overlay = explicitOverlay ?? (isOverlaidSnapshot(snapshot) ? snapshot.workingTree : null);
  if (!overlay) {
    if (endLine > file.lines) return null;
    return { startLine, endLine, shifted: false, changed: false };
  }
  const mapped = overlay.mapHeadRange(path, startLine, endLine);
  if (!mapped) return null;
  const clampedStart = Math.max(1, Math.min(file.lines, mapped.startLine));
  const clampedEnd = Math.max(clampedStart, Math.min(file.lines, mapped.endLine));
  return {
    startLine: clampedStart,
    endLine: clampedEnd,
    shifted: clampedStart !== startLine || clampedEnd !== endLine,
    changed: mapped.changed,
  };
}

/**
 * Reconciles a working-tree 1-based line range `[startLine, endLine]` back into committed HEAD
 * line coordinates so HEAD-indexed workers (`witness`, `citedNames`) read the matching lines.
 * Returns `null` if the file was added or deleted or the range does not exist in HEAD.
 */
export function reconcileWorkingTreeRangeToHead(
  snapshot: OpenSnapshot,
  path: string,
  startLine: number,
  endLine: number,
  explicitOverlay?: WorkingTreeOverlay | null,
): MappedLineRange | null {
  if (
    typeof path !== 'string' ||
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine
  ) {
    return null;
  }
  const file = snapshot.read(path);
  if (!file || file.lines < 1 || endLine > file.lines) return null;
  const overlay = explicitOverlay ?? (isOverlaidSnapshot(snapshot) ? snapshot.workingTree : null);
  if (!overlay) return { startLine, endLine, shifted: false, changed: false };
  return overlay.mapWorkingTreeRangeToHead(path, startLine, endLine);
}

const HEAD_LINE_REF_RE =
  /(?<![\w@./-])((?:[\w@.-]+\/)+[\w.-]+|[\w@.-]+\.[A-Za-z0-9_]+|[A-Za-z][A-Za-z0-9_-]{2,}):(\d+)(?:-(\d+))?(?!\w|\.\d)/g;

/**
 * Rewrites `path:line` and `path:start-end` references inside HEAD-indexed tool summary text
 * so modified working-tree files display accurate working-tree line numbers.
 */
export function reconcileHeadTextRefs(
  text: string,
  snapshot: OpenSnapshot,
  explicitOverlay?: WorkingTreeOverlay | null,
): string {
  const overlay = explicitOverlay ?? (isOverlaidSnapshot(snapshot) ? snapshot.workingTree : null);
  if (!overlay || text.length === 0) return text;
  const summary = overlay.summary();
  if (!summary.dirty) return text;
  return text.replace(
    HEAD_LINE_REF_RE,
    (full, relPath: string, rawStart: string, rawEnd: string | undefined) => {
      const state = overlay.fileState(relPath);
      if (state === 'deleted') return `${relPath} (deleted in working tree)`;
      if (state !== 'working-tree') return full;
      if (!snapshot.read(relPath)) return full;
      const startLine = Number(rawStart);
      const endLine = rawEnd === undefined ? startLine : Number(rawEnd);
      const mapped = reconcileHeadRange(snapshot, relPath, startLine, endLine, overlay);
      if (!mapped) return `${relPath} (removed in working tree)`;
      if (rawEnd === undefined && mapped.startLine === mapped.endLine) {
        return `${relPath}:${mapped.startLine}`;
      }
      return `${relPath}:${mapped.startLine}-${mapped.endLine}`;
    },
  );
}
