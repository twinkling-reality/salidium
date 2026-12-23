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
 *   backslashes, binary patches, `excludeReason`, `overlaySensitiveEntry`, and context mismatches.
 * - Redacts every patched text buffer through `redact()` before indexing.
 */
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  excludeReason,
  lineCount,
  overlaySensitiveEntry,
  redact,
  safeRelPath,
} from '@salidium/views';
import { type AffectedTestsReport, selectAffectedTests } from '../graph/affected-tests.ts';
import { type InvariantRule, loadRepoInvariants } from '../invariants/registry.ts';
import type { PreciseIndex } from '../precise/index.ts';
import {
  gitTreeCompare,
  type ManifestFile,
  type OpenSnapshot,
  type SnapshotFile,
} from '../repo/snapshot.ts';
import { isOverlaidSnapshot, type WorkingTreeOverlay } from '../repo/working-tree.ts';
import type { SymbolIndex } from '../symbols/symbols.ts';
import { analyzeChangeReview, type ChangeReviewReport } from './change-review.ts';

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
}

export interface ParsedPatchFile {
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly status: 'added' | 'modified' | 'deleted';
  readonly path: string;
  readonly hunks: readonly ParsedPatchHunk[];
}

export type PatchCheckVerdict = 'allow' | 'warn' | 'block';

export interface AppliedPatchFileSummary {
  readonly path: string;
  readonly status: 'added' | 'modified' | 'deleted';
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
  readonly prefixes?: readonly string[];
  readonly maxHops?: number;
  readonly limits?: PatchCheckLimits;
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

function sanitizeDiffPath(raw: string): {
  path: string | null;
  isDevNull: boolean;
  reason?: string;
} {
  const trimmed = raw.trim().split('\t')[0]?.trim() ?? '';
  if (trimmed === '/dev/null') return { path: null, isDevNull: true };
  // Strip optional git `a/` or `b/` prefix ONLY once when present.
  const stripped =
    trimmed.startsWith('a/') || trimmed.startsWith('b/') ? trimmed.slice(2) : trimmed;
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
  | { readonly ok: true; readonly files: readonly ParsedPatchFile[] }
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
  const seenPaths = new Set<string>();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
      return {
        ok: false,
        reason: 'Binary diffs are not supported in read-only check_patch.',
        rejectedPaths,
      };
    }

    // Skip optional `diff --git ...`, `index ...`, `new file mode ...`, `deleted file mode ...` lines.
    if (!line.startsWith('--- ')) {
      i++;
      continue;
    }

    const oldHeader = line.slice(4);
    const nextLine = lines[i + 1] ?? '';
    if (!nextLine.startsWith('+++ ')) {
      return {
        ok: false,
        reason: `Malformed unified diff near line ${i + 1}: expected "+++ " after "--- ".`,
        rejectedPaths,
      };
    }
    const newHeader = nextLine.slice(4);
    i += 2;

    const oldParsed = sanitizeDiffPath(oldHeader);
    const newParsed = sanitizeDiffPath(newHeader);

    if (!oldParsed.isDevNull && !oldParsed.path) {
      rejectedPaths.push({
        path: oldHeader.slice(0, 120),
        reason: oldParsed.reason ?? 'invalid-path',
      });
      return {
        ok: false,
        reason: `Refused unsafe source path in patch (${oldParsed.reason ?? 'invalid-path'}).`,
        rejectedPaths,
      };
    }
    if (!newParsed.isDevNull && !newParsed.path) {
      rejectedPaths.push({
        path: newHeader.slice(0, 120),
        reason: newParsed.reason ?? 'invalid-path',
      });
      return {
        ok: false,
        reason: `Refused unsafe target path in patch (${newParsed.reason ?? 'invalid-path'}).`,
        rejectedPaths,
      };
    }
    if (oldParsed.isDevNull && newParsed.isDevNull) {
      return {
        ok: false,
        reason: 'Patch entry cannot have both /dev/null source and target.',
        rejectedPaths,
      };
    }

    const status: 'added' | 'modified' | 'deleted' = oldParsed.isDevNull
      ? 'added'
      : newParsed.isDevNull
        ? 'deleted'
        : 'modified';
    const targetPath = (status === 'deleted' ? oldParsed.path : newParsed.path) as string;

    if (seenPaths.has(targetPath)) {
      return {
        ok: false,
        reason: `Duplicate patch entry for path: ${targetPath}.`,
        rejectedPaths,
      };
    }
    seenPaths.add(targetPath);

    if (files.length >= maxFiles) {
      return {
        ok: false,
        reason: `Patch touches more than ${maxFiles} files (limit exceeded).`,
        rejectedPaths,
      };
    }

    const hunks: ParsedPatchHunk[] = [];
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      if (cur.startsWith('diff --git ') || cur.startsWith('--- ')) break;
      if (cur.startsWith('GIT binary patch') || cur.startsWith('Binary files ')) {
        return { ok: false, reason: 'Binary diffs are not supported.', rejectedPaths };
      }
      const hm = HUNK_HEADER_RE.exec(cur);
      if (!hm) {
        if (cur.trim().length === 0) {
          i++;
          continue;
        }
        return {
          ok: false,
          reason: `Malformed hunk header in ${targetPath} at patch line ${i + 1}.`,
          rejectedPaths,
        };
      }
      if (hunks.length >= maxHunksPerFile) {
        return {
          ok: false,
          reason: `Too many hunks in ${targetPath} (exceeds cap of ${maxHunksPerFile}).`,
          rejectedPaths,
        };
      }
      const oldStart = Number(hm[1]);
      const oldCount = hm[2] !== undefined ? Number(hm[2]) : 1;
      const newStart = Number(hm[3]);
      const newCount = hm[4] !== undefined ? Number(hm[4]) : 1;
      if (oldCount > 20_000 || newCount > 20_000) {
        return {
          ok: false,
          reason: `Hunk line count exceeds safety cap in ${targetPath}.`,
          rejectedPaths,
        };
      }
      i++;

      const hunkLines: string[] = [];
      let seenOld = 0;
      let seenNew = 0;
      while (i < lines.length && (seenOld < oldCount || seenNew < newCount)) {
        const hl = lines[i] ?? '';
        if (hl === '\\ No newline at end of file') {
          i++;
          continue;
        }
        const prefix = hl[0];
        if (prefix === ' ') {
          seenOld++;
          seenNew++;
          hunkLines.push(hl);
          i++;
        } else if (prefix === '-') {
          seenOld++;
          hunkLines.push(hl);
          i++;
        } else if (prefix === '+') {
          seenNew++;
          hunkLines.push(hl);
          i++;
        } else if (hl === '' && i === lines.length - 1) {
          break;
        } else {
          return {
            ok: false,
            reason: `Malformed hunk line in ${targetPath} at patch line ${i + 1}.`,
            rejectedPaths,
          };
        }
      }
      if (seenOld !== oldCount || seenNew !== newCount) {
        return {
          ok: false,
          reason: `Truncated hunk in ${targetPath}: expected -${oldCount}/+${newCount}, got -${seenOld}/+${seenNew}.`,
          rejectedPaths,
        };
      }
      hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines });
    }

    if (hunks.length === 0 && status === 'modified') {
      return { ok: false, reason: `Modified file ${targetPath} has no hunks.`, rejectedPaths };
    }

    files.push({
      oldPath: oldParsed.path,
      newPath: newParsed.path,
      status,
      path: targetPath,
      hunks,
    });
  }

  if (files.length === 0) {
    return {
      ok: false,
      reason: 'No valid unified diff file entries found (expected "--- a/..." and "+++ b/...").',
      rejectedPaths,
    };
  }

  return { ok: true, files };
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
  if (file.status === 'added') {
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
      text: addedLines.length > 0 ? `${addedLines.join('\n')}\n` : '',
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
        if (cursor >= origLines.length || origLines[cursor] !== text) {
          return {
            ok: false,
            reason: `Hunk context mismatch in ${file.path} near line ${cursor + 1}.`,
          };
        }
        out.push(origLines[cursor++] as string);
      } else if (kind === '-') {
        if (cursor >= origLines.length || origLines[cursor] !== text) {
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

  const finalText = out.length > 0 ? `${out.join('\n')}\n` : '';
  return { ok: true, text: finalText, added: totalAdded, removed: totalRemoved };
}

function buildInMemoryPatchedSnapshot(
  current: OpenSnapshot,
  patchedEntries: ReadonlyMap<
    string,
    { text: string; sha256: string; size: number; lines: number }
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
        redactions: [],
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
      redactions: [],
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

  const patchedEntries = new Map<
    string,
    { text: string; sha256: string; size: number; lines: number }
  >();
  const deletedPaths = new Set<string>();
  const appliedFiles: AppliedPatchFileSummary[] = [];

  for (const file of parsed.files) {
    const existing = prePatchSnapshot.read(file.path);
    const applied = applyHunksInMemory(existing ? existing.text : null, file, maxLinesPerFile);
    if (!applied.ok) {
      return {
        ok: false,
        verdict: 'block',
        reasons: [applied.reason],
        appliedFiles,
        rejectedPaths: [{ path: file.path, reason: 'apply-failed' }],
        elapsedMs: Math.round((performance.now() - started) * 100) / 100,
      };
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
          elapsedMs: Math.round((performance.now() - started) * 100) / 100,
        };
      }
      const { text: redacted } = redact(applied.text);
      const buf = Buffer.from(redacted, 'utf8');
      patchedEntries.set(file.path, {
        text: redacted,
        sha256: createHash('sha256').update(buf).digest('hex'),
        size: buf.byteLength,
        lines: lineCount(redacted),
      });
    }
    appliedFiles.push({
      path: file.path,
      status: file.status,
      addedLines: applied.added,
      removedLines: applied.removed,
    });
  }

  const patchedSnapshot = buildInMemoryPatchedSnapshot(
    prePatchSnapshot,
    patchedEntries,
    deletedPaths,
  );
  const repoRules = loadRepoInvariants(patchedSnapshot);
  const rules = [...repoRules, ...(input.invariants ?? [])];

  const review = analyzeChangeReview({
    sourceId: input.sourceId,
    baseSnapshot: prePatchSnapshot,
    afterSnapshot: patchedSnapshot,
    baseSymbols: input.baseSymbols ?? null,
    basePrecise: input.basePrecise ?? null,
    invariants: rules,
    prefixes: input.prefixes,
    maxImpactHops: input.maxHops,
    baseRef: 'current',
    headRef: 'proposed-patch',
  });

  const affectedTests = selectAffectedTests({
    sourceId: input.sourceId,
    baseSnapshot: prePatchSnapshot,
    afterSnapshot: patchedSnapshot,
    changedPaths: appliedFiles.map((f) => f.path),
    prefixes: input.prefixes,
    maxHops: input.maxHops,
    baseRef: 'current',
    headRef: 'proposed-patch',
  });

  const reasons: string[] = [];
  const mustFails = review.invariantReport?.mustFailed ?? 0;
  const shouldFails = (review.invariantReport?.violations.length ?? 0) - mustFails;
  const highDataflow = (review.dataflowFindings ?? []).filter((f) => f.severity === 'high').length;
  const medDataflow = (review.dataflowFindings ?? []).length - highDataflow;
  const removedContracts = review.contractDiffs.filter((c) => c.change === 'removed').length;

  if (mustFails > 0) {
    reasons.push(`${mustFails} blocking (must) architectural invariant violation(s).`);
  }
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
  if (review.summary.soundnessRegressionsCount > 0) {
    reasons.push(`${review.summary.soundnessRegressionsCount} compiler soundness regression(s).`);
  }
  if (shouldFails > 0) {
    reasons.push(`${shouldFails} advisory (should) invariant warning(s).`);
  }
  if (medDataflow > 0) {
    reasons.push(`${medDataflow} medium-severity boundary dataflow finding(s) (fs-path/raw-html).`);
  }
  if (review.boundaryTestGaps.length > 0) {
    reasons.push(`${review.boundaryTestGaps.length} changed boundary file(s) lack test coverage.`);
  }
  if (reasons.length === 0) {
    reasons.push('Proposed patch passes invariants, boundary dataflow, and structural checks.');
  }

  const verdict: PatchCheckVerdict =
    mustFails > 0 ||
    highDataflow > 0 ||
    review.blastRadius.newCycles.length > 0 ||
    removedContracts > 0
      ? 'block'
      : shouldFails > 0 ||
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
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
