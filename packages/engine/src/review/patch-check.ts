/**
 * Strictly read-only, in-memory pre-write patch guardrail (`evaluateProposedPatch`).
 *
 * Parses and applies a proposed unified diff purely in memory over a committed `OpenSnapshot`
 * (and optional live `WorkingTreeOverlay`), then evaluates `analyzeChangeReview`,
 * `InvariantRegistry`, `analyzeBoundaryDataflow`, and `selectAffectedTests` BEFORE a coding
 * agent writes any files to disk.
 *
 * Security invariants:
 * - Strictly read-only: performs ZERO filesystem writes.
 * - Hard caps on patch byte size (512 KB), file count (64), hunks per file (64), and lines
 *   per file (20,000) to prevent memory/CPU exhaustion on crafted diffs.
 * - Fail-closed path hygiene: rejects absolute paths, `..` traversal, `.git/` paths, NUL bytes,
 *   backslashes, `excludeReason`, `overlaySensitiveEntry`, and context mismatches. What a patch does
 *   not show (binary content, links, other repositories) is named and is never a pass.
 * - Redacts every patched text buffer through `redactFile()` before indexing.
 */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  isDataFile,
  lineCount,
  overlaySensitiveEntry,
  type Redaction,
  redactFile,
  safeRelPath,
} from '@salidium/views';
import { type AffectedTestsReport, selectAffectedTests } from '../graph/affected-tests.ts';
import { type InvariantRule, readRepoRules } from '../invariants/registry.ts';
import { LEFT_OUT } from '../links/repo-imports.ts';
import type { PreciseIndex } from '../precise/index.ts';
import {
  gitTreeCompare,
  type ManifestFile,
  type OpenSnapshot,
  type SnapshotFile,
} from '../repo/snapshot.ts';
import { isOverlaidSnapshot, notReadIn, type WorkingTreeOverlay } from '../repo/working-tree.ts';
import type { SymbolIndex } from '../symbols/symbols.ts';
import { analyzeChangeReview, type ChangeReviewReport } from './change-review.ts';
import { GATE_INDEX_MS, mayHoldCode, type NotRead, notReadText } from './notRead.ts';

export const DEFAULT_PATCH_LIMITS = {
  maxPatchBytes: 512 * 1024,
  maxFiles: 64,
  maxHunksPerFile: 64,
  maxLinesPerFile: 20_000,
  maxFileBytes: 1024 * 1024,
} as const;

export interface PatchCheckLimits {
  readonly maxPatchBytes?: number;
  readonly maxFiles?: number;
  readonly maxHunksPerFile?: number;
  readonly maxLinesPerFile?: number;
  readonly maxFileBytes?: number;
}

export interface ParsedPatchHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly string[];
  /** The file has no line break at its end, before the patch or after it. */
  readonly openEnd: { readonly before: boolean; readonly after: boolean };
}

export interface ParsedPatchFile {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly status: 'added' | 'modified' | 'deleted';
  readonly path: string;
  readonly hunks: readonly ParsedPatchHunk[];
  /** The file whose text it starts from, when that is another one, and whether that one goes. */
  readonly from?: { readonly path: string; readonly goes: boolean };
  /** The mode it gets, when the patch changes it. */
  readonly newMode?: string;
}

export type PatchCheckVerdict = 'allow' | 'warn' | 'block';

export interface AppliedPatchFileSummary {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted';
  /** The name it had. That one is in the list too, as deleted. */
  readonly renamedFrom?: string;
  readonly addedLines: number;
  readonly removedLines: number;
}

export interface PatchCheckReport {
  readonly ok: boolean;
  readonly verdict: PatchCheckVerdict;
  readonly reasons: readonly string[];
  readonly appliedFiles: readonly AppliedPatchFileSummary[];
  readonly rejectedPaths: readonly { readonly path: string; readonly reason: string }[];
  readonly review?: ChangeReviewReport;
  readonly affectedTests?: AffectedTestsReport;
  /** What the patch does to files that cannot be judged, and the edits in the folder that were not read. */
  readonly notRead: readonly NotRead[];
  readonly elapsedMs: number;
}

export interface EvaluateProposedPatchInput {
  readonly sourceId: string;
  readonly patch: string;
  readonly baseSnapshot: OpenSnapshot;
  readonly workingTree?: WorkingTreeOverlay | null;
  readonly baseSymbols?: SymbolIndex | null;
  readonly basePrecise?: PreciseIndex | null;
  readonly invariants?: readonly InvariantRule[];
  /** A rules file on the disk that is in no commit and in no edit (`rulesOnDiskOnly`). */
  readonly rulesNotSeen?: readonly NotRead[];
  readonly prefixes?: readonly string[];
  readonly maxHops?: number;
  readonly limits?: PatchCheckLimits;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
/** The letters before the two names: `a` and `b`, or those of `diff.mnemonicPrefix`. */
const GIT_PREFIX = /^"?[abciow]\//;
const NOT_SHOWN = 'the patch does not show its content, which is not text';

/** A name as git writes it: in quotes, with `\\303\\274` for a letter that is not ASCII. */
function unquoted(raw: string): string {
  const inside = /^"(.*)"$/.exec(raw)?.[1];
  if (inside === undefined) return raw;
  const named: Record<string, string> = { t: '\t', n: '\n', r: '\r', '"': '"', '\\': '\\' };
  const bytes = inside.replace(/\\([0-7]{3})|\\(.)|([^\\]+)/g, (_, octal, sign, text) =>
    octal !== undefined
      ? String.fromCharCode(Number.parseInt(octal, 8))
      : Buffer.from(text ?? named[sign] ?? '\0', 'utf8').toString('latin1'),
  );
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/** The names in `Binary files a/x and b/x differ`. Without a pattern, which could take very long. */
function binaryNotice(line: string): { readonly before: string; readonly after: string } | null {
  if (!line.startsWith('Binary files ') || !line.endsWith(' differ')) return null;
  const names = line.slice('Binary files '.length, -' differ'.length);
  const middle = names.lastIndexOf(' and ');
  return middle < 0 ? null : { before: names.slice(0, middle), after: names.slice(middle + 5) };
}

/** The one name in `a/x b/x`, for an entry that has no lines with a name of their own. */
function nameInHeader(rest: string): string | null {
  const quoted = /^"(?:[^"\\]|\\.)*"/.exec(rest)?.[0];
  if (quoted !== undefined) return quoted;
  const middle = (rest.length - 1) / 2;
  const [first, second] = [rest.slice(0, middle), rest.slice(middle + 1)];
  const bare = (name: string): string => name.replace(GIT_PREFIX, '');
  return rest[middle] === ' ' && bare(first) === bare(second) ? first : null;
}

function sanitizeDiffPath(
  raw: string,
  prefix: RegExp | null = /^[ab]\//,
): {
  path: string | null;
  isDevNull: boolean;
  reason?: string;
} {
  const trimmed = unquoted(raw.trim().split('\t')[0]?.trim() ?? '');
  if (trimmed === '/dev/null') return { path: null, isDevNull: true };
  // Strip optional git `a/` or `b/` prefix ONLY once when present.
  const stripped = prefix ? trimmed.replace(prefix, '') : trimmed;
  if (!stripped || stripped.length > 1024) {
    return { path: null, isDevNull: false, reason: 'invalid-path-length' };
  }
  if (
    stripped.includes('\0') ||
    stripped.includes('\\') ||
    stripped.startsWith('/') ||
    WINDOWS_DRIVE_RE.test(stripped)
  ) {
    return { path: null, isDevNull: false, reason: 'path-traversal' };
  }
  const segs = stripped.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') {
      return { path: null, isDevNull: false, reason: 'path-traversal' };
    }
    if (s.toLowerCase() === '.git') {
      return { path: null, isDevNull: false, reason: 'git-metadata-blocked' };
    }
  }
  const safe = safeRelPath(stripped);
  if (!safe || safe !== stripped) {
    return { path: null, isDevNull: false, reason: 'path-unsafe' };
  }
  if (overlaySensitiveEntry(safe)) {
    return { path: null, isDevNull: false, reason: 'sensitive-path-blocked' };
  }
  const ex = excludeReason(safe);
  if (ex !== null) {
    return { path: null, isDevNull: false, reason: `excluded-path:${ex}` };
  }
  return { path: safe, isDevNull: false };
}

/**
 * Strictly parses a unified diff into bounded, path-validated file entries without touching disk.
 */
export function parseUnifiedPatch(
  rawPatch: string,
  limits?: PatchCheckLimits,
):
  | {
      readonly ok: true;
      readonly files: readonly ParsedPatchFile[];
      /** What the patch says about files that it does not show, or that are no files with text. */
      readonly notJudged: readonly NotRead[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly rejectedPaths: readonly { readonly path: string; readonly reason: string }[];
    } {
  if (typeof rawPatch !== 'string' || rawPatch.trim().length === 0) {
    return {
      ok: false,
      reason: 'Patch must be a non-empty unified diff string.',
      rejectedPaths: [],
    };
  }
  const maxBytes = Math.min(
    2 * 1024 * 1024,
    Math.max(1024, limits?.maxPatchBytes ?? DEFAULT_PATCH_LIMITS.maxPatchBytes),
  );
  const maxFiles = Math.min(128, Math.max(1, limits?.maxFiles ?? DEFAULT_PATCH_LIMITS.maxFiles));
  const maxHunksPerFile = Math.min(
    256,
    Math.max(1, limits?.maxHunksPerFile ?? DEFAULT_PATCH_LIMITS.maxHunksPerFile),
  );

  const byteLen = Buffer.byteLength(rawPatch, 'utf8');
  if (byteLen > maxBytes) {
    return {
      ok: false,
      reason: `Patch size (${byteLen} bytes) exceeds cap of ${maxBytes} bytes.`,
      rejectedPaths: [],
    };
  }
  if (rawPatch.includes('\0')) {
    return {
      ok: false,
      reason: 'Patch contains NUL bytes (binary content refused).',
      rejectedPaths: [],
    };
  }

  const lines = rawPatch.replace(/\r\n/g, '\n').split('\n');
  const files: ParsedPatchFile[] = [];
  const rejectedPaths: Array<{ path: string; reason: string }> = [];
  const seenPaths = new Map<string, { readonly deleted: boolean; readonly special: boolean }>();

  const notJudged: NotRead[] = [];
  let i = 0;
  const refuse = (reason: string) => ({ ok: false as const, reason, rejectedPaths });
  /** The path, or why the patch is refused. */
  const pathOf = (raw: string, which: string, prefix?: RegExp | null) => {
    const { path, isDevNull, reason = 'invalid-path' } = sanitizeDiffPath(raw, prefix);
    if (path !== null || isDevNull) return { path };
    rejectedPaths.push({ path: raw.slice(0, 120), reason });
    return refuse(`Refused unsafe ${which} path in patch (${reason}).`);
  };

  while (i < lines.length) {
    const line = lines[i] ?? '';
    const git = line.startsWith('diff --git ');
    if (line.startsWith('diff --cc ') || line.startsWith('diff --combined '))
      return refuse('This is the diff of a merge, which cannot be checked. Compare two commits.');
    if (line.startsWith('@@ '))
      return refuse(`The hunk at patch line ${i + 1} has no file header above it.`);
    if (line.startsWith('GIT binary patch'))
      return refuse(`The binary content at patch line ${i + 1} has no file header above it.`);
    const differ = binaryNotice(line);
    if (!git && !line.startsWith('--- ') && differ === null) {
      i++;
      continue;
    }

    let oldPath: string | null = null;
    let newPath: string | null = null;
    let from: ParsedPatchFile['from'];
    let named = false;
    let shown = differ === null;
    const modes: { old?: string; new?: string; added?: true; deleted?: true } = {};
    if (differ !== null) {
      const at = pathOf(differ.after === '/dev/null' ? differ.before : differ.after, 'target');
      if ('ok' in at) return at;
      oldPath = newPath = at.path;
      named = true;
      i++;
    }
    // `i/x w/x` with `diff.mnemonicPrefix`; without both letters it is `diff.noprefix`.
    const prefix = git
      ? /^diff --git "?([abciow])\/.* "?([abciow])\//.test(line) && !/^diff --git "?b\//.test(line)
        ? /^[abciow]\//
        : null
      : undefined;
    const renamed: { from?: string; to?: string; copy?: true } = {};
    if (git) {
      i++;
      for (; i < lines.length; i++) {
        const cur = lines[i] ?? '';
        const mode = /^(old|new|deleted file|new file) mode (\d{6})$/.exec(cur);
        const move = /^(rename|copy) (from|to) (.+)$/.exec(cur);
        const index = /^index [0-9a-f]+\.\.[0-9a-f]+(?: (\d{6}))?$/.exec(cur);
        if (mode) {
          if (mode[1] === 'old' || mode[1] === 'deleted file') modes.old = mode[2] as string;
          else modes.new = mode[2] as string;
          if (mode[1] === 'deleted file') modes.deleted = true;
          if (mode[1] === 'new file') modes.added = true;
        } else if (move) {
          renamed[move[2] as 'from' | 'to'] = move[3] as string;
          if (move[1] === 'copy') renamed.copy = true;
        } else if (index) {
          if (index[1] !== undefined) modes.old = modes.new = index[1];
        } else if (binaryNotice(cur)) shown = false;
        else if (cur.startsWith('GIT binary patch')) {
          shown = false;
          while (i + 1 < lines.length && !lines[i + 1]?.startsWith('diff --git ')) i++;
        } else if (!/^(?:dis)?similarity index \d+%$/.test(cur)) break;
      }
      const name = renamed.to ?? nameInHeader(line.slice('diff --git '.length));
      const next = lines[i] ?? '';
      if (!next.startsWith('--- ') && name === null)
        return refuse(`The file names in "${line.slice(0, 200)}" cannot be told apart.`);
      if (!next.startsWith('--- ') && next.trim() !== '' && !/^(?:diff --|-- $)/.test(next))
        return refuse(
          `Malformed header of ${unquoted(name ?? '').replace(GIT_PREFIX, '')} at patch line ${i + 1}.`,
        );
      if (renamed.from !== undefined) {
        const at = pathOf(renamed.from, 'source', null);
        if ('ok' in at) return at;
        from = { path: at.path as string, goes: renamed.copy !== true };
      }
      if (name !== null) {
        const at = pathOf(name, 'target', renamed.to !== undefined ? null : prefix);
        if ('ok' in at) return at;
        oldPath = modes.added ? null : at.path;
        newPath = modes.deleted ? null : at.path;
        named = true;
      }
    }

    if ((lines[i] ?? '').startsWith('--- ') && differ === null) {
      const oldHeader = (lines[i] ?? '').slice(4);
      const nextLine = lines[i + 1] ?? '';
      if (!nextLine.startsWith('+++ '))
        return refuse(`Malformed unified diff near line ${i + 1}: expected "+++ " after "--- ".`);
      i += 2;
      const before = pathOf(oldHeader, 'source', prefix);
      if ('ok' in before) return before;
      const after = pathOf(nextLine.slice(4), 'target', prefix);
      if ('ok' in after) return after;
      if (before.path === null && after.path === null)
        return refuse('Patch entry cannot have both /dev/null source and target.');
      oldPath = before.path;
      newPath = after.path;
    } else if (!named) return refuse(`Malformed header at patch line ${i + 1}.`);

    const status = from || oldPath === null ? 'added' : newPath === null ? 'deleted' : 'modified';
    const targetPath = (status === 'deleted' ? oldPath : newPath) as string;
    const mode = modes.new ?? modes.old;
    const special = mode === '160000' || mode === '120000';
    // A file that becomes a link has two entries: the one goes, and the other comes.
    const earlier = seenPaths.get(targetPath);
    const turned = status === 'added' && earlier?.deleted && earlier.special !== special;
    if (earlier && !turned) return refuse(`Duplicate patch entry for path: ${targetPath}.`);
    seenPaths.set(targetPath, { deleted: status === 'deleted', special });
    if (seenPaths.size > maxFiles)
      return refuse(`Patch touches more than ${maxFiles} files (limit exceeded).`);

    const hunks: ParsedPatchHunk[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      if (cur.startsWith('diff --') || cur.startsWith('--- ') || differ !== null) break;
      // The end of what `git format-patch` writes. Whatever follows has to begin with a header.
      if (cur === '-- ') break;
      const hm = HUNK_HEADER_RE.exec(cur);
      if (!hm) {
        if (cur.trim().length === 0) {
          i++;
          continue;
        }
        return refuse(`Malformed hunk header in ${targetPath} at patch line ${i + 1}.`);
      }
      if (hunks.length >= maxHunksPerFile)
        return refuse(`Too many hunks in ${targetPath} (exceeds cap of ${maxHunksPerFile}).`);
      const oldStart = Number(hm[1]);
      const oldCount = hm[2] !== undefined ? Number(hm[2]) : 1;
      const newStart = Number(hm[3]);
      const newCount = hm[4] !== undefined ? Number(hm[4]) : 1;
      if (oldCount > 20_000 || newCount > 20_000)
        return refuse(`Hunk line count exceeds safety cap in ${targetPath}.`);
      i++;

      const hunkLines: string[] = [];
      const openEnd = { before: false, after: false };
      let seenOld = 0;
      let seenNew = 0;
      while (i < lines.length) {
        const hl = lines[i] ?? '';
        // It stands behind the line it is about, so also behind the last one of the hunk.
        if (hl.startsWith('\\ ')) {
          const sign = hunkLines.at(-1)?.[0];
          if (sign !== '+') openEnd.before = true;
          if (sign !== '-') openEnd.after = true;
          i++;
          continue;
        }
        if (seenOld >= oldCount && seenNew >= newCount) break;
        const sign = hl[0];
        if (sign === '-') seenOld++;
        else if (sign === '+') seenNew++;
        else if (sign === ' ' || (hl === '' && i < lines.length - 1)) {
          // An empty line of the file stands without its space with `diff.suppressBlankEmpty`.
          seenOld++;
          seenNew++;
        } else if (hl === '') break;
        else return refuse(`Malformed hunk line in ${targetPath} at patch line ${i + 1}.`);
        hunkLines.push(hl === '' ? ' ' : hl);
        i++;
      }
      if (seenOld !== oldCount || seenNew !== newCount)
        return refuse(
          `Truncated hunk in ${targetPath}: expected -${oldCount}/+${newCount}, got -${seenOld}/+${seenNew}.`,
        );
      hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines, openEnd });
    }

    if (special) {
      notJudged.push({
        path: targetPath,
        reason:
          mode === '160000'
            ? 'it is a repository of its own, which was not looked at'
            : 'it is a link, and what it leads to was not looked at',
      });
      continue;
    }
    if (!shown) {
      notJudged.push({ path: targetPath, reason: NOT_SHOWN });
      continue;
    }
    const newMode = modes.new !== modes.old && !modes.added ? modes.new : undefined;
    if (hunks.length === 0 && status === 'modified' && newMode === undefined)
      return refuse(`Modified file ${targetPath} has no hunks.`);
    files.push({
      oldPath,
      newPath,
      status,
      path: targetPath,
      hunks,
      ...(from ? { from } : {}),
      ...(newMode !== undefined ? { newMode } : {}),
    });
  }

  if (files.length + notJudged.length === 0)
    return refuse(
      'No valid unified diff file entries found (expected "--- a/..." and "+++ b/...").',
    );
  return { ok: true, files, notJudged };
}

const MARKER = /\[redacted: [\w-]+\]/;

/**
 * Whether a line of a patch is the line of the copy. A patch is written from the file on disk, and
 * the copy hides secrets, so there only what is shown has to agree. The hidden text itself is not
 * compared: an answer that depends on it would let somebody try out values.
 */
function sameLine(kept: string | undefined, line: string): boolean {
  if (kept === undefined) return false;
  if (kept === line) return true;
  const shown = kept.split(MARKER);
  if (shown.length < 2) return false;
  const first = shown.shift() as string;
  const last = shown.pop() as string;
  const end = line.length - last.length;
  let at = first.length;
  if (!line.startsWith(first) || !line.endsWith(last) || end < at) return false;
  for (const part of shown) {
    const found = line.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

function applyHunksInMemory(
  originalText: string | null,
  file: ParsedPatchFile,
  maxLinesPerFile: number,
):
  | {
      readonly ok: true;
      readonly text: string | null;
      readonly added: number;
      readonly removed: number;
    }
  | { readonly ok: false; readonly reason: string } {
  const after = file.hunks.some((h) => h.openEnd.after);
  if (file.status === 'added' && !file.from) {
    if (originalText !== null) {
      return { ok: false, reason: `Cannot add ${file.path}: file already exists.` };
    }
    const addedLines: string[] = [];
    for (const h of file.hunks) {
      for (const hl of h.lines) {
        if (hl.startsWith('+')) addedLines.push(hl.slice(1));
        else if (hl.startsWith('-')) {
          return { ok: false, reason: `Added file ${file.path} cannot contain deletions.` };
        }
      }
    }
    if (addedLines.length > maxLinesPerFile) {
      return {
        ok: false,
        reason: `Added file ${file.path} exceeds max line cap (${maxLinesPerFile}).`,
      };
    }
    return {
      ok: true,
      text: addedLines.length > 0 ? `${addedLines.join('\n')}${after ? '' : '\n'}` : '',
      added: addedLines.length,
      removed: 0,
    };
  }

  if (originalText === null) {
    return { ok: false, reason: `Cannot patch ${file.path}: file does not exist in snapshot.` };
  }

  const normalizedOrig = originalText.replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalizedOrig.endsWith('\n');
  const origLines =
    normalizedOrig.length === 0
      ? []
      : hadTrailingNewline
        ? normalizedOrig.slice(0, -1).split('\n')
        : normalizedOrig.split('\n');

  if (origLines.length > maxLinesPerFile) {
    return { ok: false, reason: `File ${file.path} exceeds max line cap (${maxLinesPerFile}).` };
  }

  const out: string[] = [];
  let cursor = 0;
  let totalAdded = 0;
  let totalRemoved = 0;

  for (const hunk of file.hunks) {
    const startIdx = Math.max(0, hunk.oldStart - 1);
    if (startIdx < cursor || startIdx > origLines.length) {
      return {
        ok: false,
        reason: `Hunk line offset ${hunk.oldStart} out of range for ${file.path}.`,
      };
    }
    while (cursor < startIdx) {
      out.push(origLines[cursor++] as string);
    }
    for (const hl of hunk.lines) {
      const kind = hl[0];
      const text = hl.slice(1);
      if (kind === ' ') {
        if (!sameLine(origLines[cursor], text)) {
          return {
            ok: false,
            reason: `Hunk context mismatch in ${file.path} near line ${cursor + 1}.`,
          };
        }
        out.push(origLines[cursor++] as string);
      } else if (kind === '-') {
        if (!sameLine(origLines[cursor], text)) {
          return {
            ok: false,
            reason: `Hunk deletion mismatch in ${file.path} near line ${cursor + 1}.`,
          };
        }
        cursor++;
        totalRemoved++;
      } else if (kind === '+') {
        out.push(text);
        totalAdded++;
      }
    }
    if (out.length > maxLinesPerFile) {
      return {
        ok: false,
        reason: `Patched ${file.path} exceeds max line cap (${maxLinesPerFile}).`,
      };
    }
  }

  while (cursor < origLines.length) {
    out.push(origLines[cursor++] as string);
  }

  if (file.status === 'deleted') {
    return { ok: true, text: null, added: 0, removed: totalRemoved || origLines.length };
  }

  // Without a hunk that reaches the end, the file ends as it did.
  const openEnd =
    after || (!hadTrailingNewline && !file.hunks.some((h) => h.openEnd.before) && out.length > 0);
  const finalText = out.length > 0 ? `${out.join('\n')}${openEnd ? '' : '\n'}` : '';
  return { ok: true, text: finalText, added: totalAdded, removed: totalRemoved };
}

function buildInMemoryPatchedSnapshot(
  current: OpenSnapshot,
  patchedEntries: ReadonlyMap<
    string,
    { text: string; sha256: string; size: number; lines: number; redactions: Redaction[] }
  >,
  deletedPaths: ReadonlySet<string>,
): OpenSnapshot {
  const manifestFiles: ManifestFile[] = [];
  const seen = new Set<string>();

  for (const mf of current.manifest.files) {
    if (deletedPaths.has(mf.path)) continue;
    const updated = patchedEntries.get(mf.path);
    if (updated) {
      manifestFiles.push({
        path: mf.path,
        blob: updated.sha256.slice(0, 40),
        size: updated.size,
        lines: updated.lines,
        sha256: updated.sha256,
        redactions: updated.redactions,
      });
    } else {
      manifestFiles.push(mf);
    }
    seen.add(mf.path);
  }

  for (const [path, entry] of patchedEntries.entries()) {
    if (seen.has(path)) continue;
    manifestFiles.push({
      path,
      blob: entry.sha256.slice(0, 40),
      size: entry.size,
      lines: entry.lines,
      sha256: entry.sha256,
      redactions: entry.redactions,
    });
  }
  manifestFiles.sort((a, b) => gitTreeCompare(a.path, b.path));

  const patchHash = createHash('sha256');
  patchHash.update(current.commit);
  for (const p of [...patchedEntries.keys()].sort()) {
    patchHash.update(`\0${p}:${patchedEntries.get(p)?.sha256 ?? ''}`);
  }
  for (const p of [...deletedPaths].sort()) {
    patchHash.update(`\0del:${p}`);
  }
  const virtualCommit = patchHash.digest('hex').slice(0, 40);

  return {
    dir: current.dir,
    filesDir: current.filesDir,
    commit: virtualCommit,
    manifest: {
      ...current.manifest,
      commit: virtualCommit,
      files: manifestFiles,
    },
    read(relPath: string): SnapshotFile | null {
      if (deletedPaths.has(relPath)) return null;
      const hit = patchedEntries.get(relPath);
      if (hit) {
        return {
          text: hit.text,
          lines: hit.lines,
          sha256: hit.sha256,
        };
      }
      return current.read(relPath);
    },
  };
}

/** Why the text of a file that a patch starts from is not known here. Undefined for one that is not there. */
function whyNotHere(
  path: string,
  snapshot: OpenSnapshot,
  notRead: readonly NotRead[],
): string | undefined {
  const reason = snapshot.manifest.dropped?.find((d) => d.path === path)?.reason;
  return reason !== undefined
    ? (LEFT_OUT[reason] ?? 'its text is not kept here')
    : notRead.find((n) => n.path === path)?.reason;
}

/**
 * Evaluates a proposed unified diff purely in memory (zero disk writes) against
 * `WorkingTreeOverlay` + `InvariantRegistry` + `ChangeReview` + `BoundaryDataflow` +
 * `selectAffectedTests`, returning an actionable `allow` / `warn` / `block` verdict.
 */
export function evaluateProposedPatch(input: EvaluateProposedPatchInput): PatchCheckReport {
  const started = performance.now();
  const maxLinesPerFile = Math.min(
    50_000,
    Math.max(100, input.limits?.maxLinesPerFile ?? DEFAULT_PATCH_LIMITS.maxLinesPerFile),
  );
  const maxFileBytes = Math.min(
    4 * 1024 * 1024,
    Math.max(4096, input.limits?.maxFileBytes ?? DEFAULT_PATCH_LIMITS.maxFileBytes),
  );

  const parsed = parseUnifiedPatch(input.patch, input.limits);
  if (!parsed.ok) {
    return {
      ok: false,
      verdict: 'block',
      reasons: [parsed.reason],
      appliedFiles: [],
      rejectedPaths: parsed.rejectedPaths,
      notRead: [],
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };
  }

  let baseSnapshot = input.baseSnapshot;
  let workingTree = input.workingTree ?? null;
  if (isOverlaidSnapshot(baseSnapshot)) {
    workingTree = workingTree ?? baseSnapshot.workingTree;
    baseSnapshot = baseSnapshot.baseSnapshot;
  }
  const prePatchSnapshot = workingTree ? workingTree.wrapSnapshot(baseSnapshot) : baseSnapshot;
  const notRead = notReadIn(workingTree, input.prefixes);

  const patchedEntries = new Map<
    string,
    { text: string; sha256: string; size: number; lines: number; redactions: Redaction[] }
  >();
  const deletedPaths = new Set<string>();
  const appliedFiles: AppliedPatchFileSummary[] = [];

  const notJudged: NotRead[] = [...parsed.notJudged];
  const modesChanged: string[] = [];
  const goes = new Set(parsed.files.flatMap((f) => (f.from?.goes ? [f.from.path] : [])));
  for (const file of parsed.files) {
    const source = file.from?.path ?? file.path;
    // A new file may take the name of one that the same patch moves away.
    const existing =
      file.status === 'added' && !file.from && goes.has(file.path)
        ? null
        : prePatchSnapshot.read(source);
    const why =
      existing || (file.status === 'added' && !file.from)
        ? undefined
        : whyNotHere(source, baseSnapshot, notRead);
    if (why !== undefined) {
      notJudged.push({ path: file.path, reason: why });
      continue;
    }
    const applied = applyHunksInMemory(existing ? existing.text : null, file, maxLinesPerFile);
    if (!applied.ok) {
      return {
        ok: false,
        verdict: 'block',
        reasons: [applied.reason],
        appliedFiles,
        rejectedPaths: [{ path: file.path, reason: 'apply-failed' }],
        notRead,
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      };
    }
    if (file.newMode !== undefined) modesChanged.push(`${file.path} changes to ${file.newMode}`);
    if (file.from?.goes) {
      deletedPaths.add(file.from.path);
      appliedFiles.push({
        path: file.from.path,
        status: 'deleted',
        addedLines: 0,
        removedLines: 0,
      });
    }
    if (applied.text === null) {
      deletedPaths.add(file.path);
    } else {
      const byteSize = Buffer.byteLength(applied.text, 'utf8');
      if (byteSize > maxFileBytes) {
        return {
          ok: false,
          verdict: 'block',
          reasons: [`Patched file ${file.path} exceeds byte cap (${maxFileBytes} bytes).`],
          appliedFiles,
          rejectedPaths: [{ path: file.path, reason: 'file-too-large' }],
          notRead,
          elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        };
      }
      const { text: redacted, redactions } = redactFile(applied.text, {
        data: isDataFile(file.path),
      });
      const buf = Buffer.from(redacted, 'utf8');
      patchedEntries.set(file.path, {
        text: redacted,
        sha256: createHash('sha256').update(buf).digest('hex'),
        size: buf.byteLength,
        lines: lineCount(redacted),
        redactions,
      });
    }
    appliedFiles.push({
      path: file.path,
      status: file.status,
      ...(file.from?.goes ? { renamedFrom: file.from.path } : {}),
      // A copy is a file more, with all its lines.
      addedLines:
        file.from && !file.from.goes ? (patchedEntries.get(file.path)?.lines ?? 0) : applied.added,
      removedLines: file.from && !file.from.goes ? 0 : applied.removed,
    });
  }

  for (const path of patchedEntries.keys()) deletedPaths.delete(path);
  const patchedSnapshot = buildInMemoryPatchedSnapshot(
    prePatchSnapshot,
    patchedEntries,
    deletedPaths,
  );

  const affectedTests = selectAffectedTests({
    sourceId: input.sourceId,
    indexMs: GATE_INDEX_MS,
    baseSnapshot: prePatchSnapshot,
    afterSnapshot: patchedSnapshot,
    changedPaths: appliedFiles.map((f) => f.path),
    prefixes: input.prefixes,
    maxHops: input.maxHops,
    baseRef: 'current',
    headRef: 'proposed-patch',
  });

  const review = analyzeChangeReview({
    sourceId: input.sourceId,
    indexMs: GATE_INDEX_MS,
    affectedTests,
    baseSnapshot: prePatchSnapshot,
    afterSnapshot: patchedSnapshot,
    baseSymbols: input.baseSymbols ?? null,
    basePrecise: input.basePrecise ?? null,
    // The rules of the commit, so that neither the patch nor an edit before it can take one away. Rules
    // that are not committed yet hold too.
    rulesFrom: readRepoRules(baseSnapshot).state === 'absent' ? prePatchSnapshot : baseSnapshot,
    ...(input.invariants ? { invariants: input.invariants } : {}),
    ...(input.rulesNotSeen ? { rulesNotSeen: input.rulesNotSeen } : {}),
    prefixes: input.prefixes,
    maxImpactHops: input.maxHops,
    baseRef: 'current',
    headRef: 'proposed-patch',
  });

  const reasons: string[] = [];
  const broken = review.invariantReport?.violations ?? [];
  const mustFails = broken.filter((v) => v.severity === 'must').length;
  const shouldFails = broken.length - mustFails;
  const rulesNotChecked = review.invariantReport?.notRead ?? [];
  const rulesChange = review.invariantReport?.rulesChange;
  // A patch that breaks or deletes the rules file ends the rules for every change after it.
  const endsRules = rulesNotChecked.some(
    (n) => n.path !== null && appliedFiles.some((f) => f.path === n.path),
  );
  const inPatch = review.notRead.filter(
    (n) => mayHoldCode(n) && !rulesNotChecked.includes(n),
  ).length;
  if (inPatch > 0) {
    reasons.push(
      `${inPatch} file(s) are hidden here or were not finished in time, so they were not checked to the end.`,
    );
  }
  // The review lists the first flows only, and counts all of them.
  const highDataflow = review.summary.highDataflowFindingsCount ?? 0;
  const medDataflow = (review.summary.dataflowFindingsCount ?? 0) - highDataflow;
  const removedContracts = review.contractDiffs.filter((c) => c.change === 'removed').length;

  if (mustFails > 0) {
    reasons.push(`${mustFails} blocking (must) architectural invariant violation(s).`);
  }
  for (const n of rulesNotChecked) reasons.push(`${notReadText(n)}.`);
  if (rulesChange) reasons.push(rulesChange.text);
  if (highDataflow > 0) {
    reasons.push(
      `${highDataflow} high-severity boundary dataflow finding(s) (SQL/shell injection risk).`,
    );
  }
  if (review.blastRadius.newCycles.length > 0) {
    reasons.push(
      `Introduces ${review.blastRadius.newCycles.length} new subsystem dependency cycle(s).`,
    );
  }
  if (removedContracts > 0) {
    reasons.push(`Removes ${removedContracts} boundary contract endpoint(s).`);
  }
  const [gone, ...others] = review.blastRadius.stillUsed;
  if (gone) {
    const use = gone.uses[0];
    reasons.push(
      `Takes away ${gone.name}, which ${use?.path}:${use?.startLine} still uses${others.length > 0 ? `, and ${others.length} more that are still used` : ''}.`,
    );
  }
  if (review.summary.soundnessRegressionsCount > 0) {
    reasons.push(`${review.summary.soundnessRegressionsCount} compiler soundness regression(s).`);
  }
  if (shouldFails > 0) {
    reasons.push(`${shouldFails} advisory (should) invariant warning(s).`);
  }
  if (medDataflow > 0) {
    reasons.push(`${medDataflow} medium-severity boundary dataflow finding(s).`);
  }
  if (review.boundaryTestGaps.length > 0) {
    reasons.push(`${review.boundaryTestGaps.length} changed boundary file(s) lack test coverage.`);
  }
  for (const n of notJudged) reasons.push(`${n.path} was not checked: ${n.reason}.`);
  for (const text of modesChanged) reasons.push(`The mode of ${text}. That was not judged.`);
  const unread = notRead.filter(mayHoldCode).length;
  if (unread > 0) {
    reasons.push(
      `${unread} edit(s) in this folder were not read, so the patch was not checked against them.`,
    );
  }
  if (reasons.length === 0) {
    reasons.push('No rule fails, and nothing that Salidium looks for was found in this patch.');
  }

  const verdict: PatchCheckVerdict =
    mustFails > 0 ||
    endsRules ||
    highDataflow > 0 ||
    review.blastRadius.newCycles.length > 0 ||
    removedContracts > 0
      ? 'block'
      : unread > 0 ||
          notJudged.some(mayHoldCode) ||
          inPatch > 0 ||
          shouldFails > 0 ||
          rulesNotChecked.length > 0 ||
          (rulesChange && rulesChange.removed.length + rulesChange.changed.length > 0) ||
          medDataflow > 0 ||
          review.summary.soundnessRegressionsCount > 0 ||
          review.summary.riskLevel === 'high' ||
          review.summary.riskLevel === 'medium'
        ? 'warn'
        : 'allow';

  return {
    ok: true,
    verdict,
    reasons,
    appliedFiles,
    rejectedPaths: [],
    review,
    affectedTests,
    notRead: [...notJudged, ...notRead],
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
