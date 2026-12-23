import type {
  ClaimGroundingStatus,
  Epistemic,
  GroundedClaimItem,
  GroundedPlanItem,
  SessionGroundingSummary,
} from '@salidium/protocol';
import type { FileRow, SessionView } from '../projections/projectSession.ts';
import { basename } from '../state/changeLog.ts';
import { ownEntry } from '../state/keyedRecord.ts';
import type { Claim, RunState, Verification } from '../state/runState.ts';
import {
  coversCodeVerification,
  isCodeCoveringMethod,
} from '../verification/deriveVerification.ts';

const FILE_EXT_PATTERN =
  /(?:^|[\s`'"([{<,;:])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|css|scss|sass|less|json|jsonl|md|mdx|rs|swift|py|pyi|go|rb|java|kt|kts|sql|sh|bash|zsh|toml|yml|yaml|html|htm|astro|vue|svelte|c|cc|cpp|h|hpp|cs|php|ex|exs|proto|graphql|gql|xml|svg))(?::\d+(?::\d+)?)?(?=$|[\s`'")\]}>.,;:!?])/gi;

const MARKDOWN_LINK_TARGET = /\[[^\]]+\]\(([^)\s]+)\)/g;
const SPECIAL_BASENAMES = new Set(['Makefile', 'Dockerfile', 'Containerfile', 'Justfile']);

const PAST_MOD_VERB =
  /\b(?:updated|modified|edited|added|created|rewrote|refactored|implemented|patched|fixed|wired|changed|removed|deleted|migrated|replaced)\b/i;
const SUMMARY_DONE_LEAD = /^(?:done|completed|finished|all done|what changed|what i did)\b/i;
const READ_ONLY_PREFIX =
  /\b(?:read|reading|inspected|inspecting|checked|checking|viewed|viewing|from|per|see)\s+[`'"]?$/i;

interface FileEditEvent {
  path: string;
  seq: number;
  at: string;
  turnId?: string;
}

function normalizeRefPath(raw: string): string {
  return raw
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * Deterministically extracts concrete file or relative-path referents from plan or claim prose.
 * Strips URLs first so remote addresses are never mistaken for workspace paths.
 */
export function extractFileReferents(text: string, state: RunState): string[] {
  const withoutUrls = text.replace(/https?:\/\/\S+/gi, ' ');
  const found: string[] = [];
  const seen = new Set<string>();

  const pushRef = (candidate: string) => {
    const clean = normalizeRefPath(candidate);
    if (!clean || clean.includes('://')) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    found.push(clean);
  };

  MARKDOWN_LINK_TARGET.lastIndex = 0;
  for (
    let m = MARKDOWN_LINK_TARGET.exec(withoutUrls);
    m !== null;
    m = MARKDOWN_LINK_TARGET.exec(withoutUrls)
  ) {
    const target = m[1] ?? '';
    if (target && !/^(?:https?|mailto|conversation|file):/i.test(target)) {
      const normalized = normalizeRefPath(target);
      if (normalized.includes('.') || normalized.includes('/')) {
        pushRef(normalized);
      }
    }
  }

  FILE_EXT_PATTERN.lastIndex = 0;
  for (
    let m = FILE_EXT_PATTERN.exec(withoutUrls);
    m !== null;
    m = FILE_EXT_PATTERN.exec(withoutUrls)
  ) {
    if (m[1]) pushRef(m[1]);
  }

  // Match special extensionless filenames (e.g. Makefile, Dockerfile) or backticked relative paths
  // present in `state.files`.
  const statePaths = Object.keys(state.files);
  for (const sp of statePaths) {
    const base = basename(sp);
    if (SPECIAL_BASENAMES.has(base)) {
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`).test(withoutUrls)) {
        pushRef(base);
      }
    }
  }

  const backtickRegex = /`([^`\n]+)`/g;
  for (let m = backtickRegex.exec(withoutUrls); m !== null; m = backtickRegex.exec(withoutUrls)) {
    const span = normalizeRefPath(m[1] ?? '');
    if (!span?.includes('/') || span.includes(' ')) continue;
    const matchesKnown = statePaths.some((sp) => {
      const normSp = sp.replace(/\\/g, '/');
      const noExt = normSp.replace(/\.[^./]+$/, '');
      return normSp.endsWith(`/${span}`) || noExt.endsWith(`/${span}`) || noExt === span;
    });
    if (matchesKnown) pushRef(span);
  }

  return found;
}

function matchReferentToFileRows(
  referent: string,
  state: RunState,
  fileRows: ReadonlyArray<FileRow>,
): FileRow[] {
  const ref = normalizeRefPath(referent);
  if (!ref) return [];
  const hasSlash = ref.includes('/');

  return fileRows.filter((f) => {
    const normPath = f.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const located = ownEntry(state.fileLocations, f.path);
    const relPath = located?.path?.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

    if (hasSlash) {
      const normNoExt = normPath.replace(/\.[^./]+$/, '');
      const relNoExt = relPath?.replace(/\.[^./]+$/, '');
      return (
        normPath === ref ||
        normPath.endsWith(`/${ref}`) ||
        relPath === ref ||
        (relPath ? relPath.endsWith(`/${ref}`) : false) ||
        normNoExt === ref ||
        normNoExt.endsWith(`/${ref}`) ||
        relNoExt === ref ||
        (relNoExt ? relNoExt.endsWith(`/${ref}`) : false)
      );
    }
    return basename(f.path) === ref;
  });
}

function namedInPassingTestCommand(referent: string, state: RunState): Verification | undefined {
  const ref = normalizeRefPath(referent);
  const base = basename(ref);
  return [...state.verifications]
    .reverse()
    .find(
      (v) =>
        v.method === 'test' &&
        v.outcome === 'pass' &&
        !v.stale &&
        (v.command.includes(ref) ||
          (base.length > 0 && v.command.includes(base)) ||
          Boolean(v.targets?.some((t) => t.endsWith(ref) || basename(t) === base))),
    );
}

function closureForMatchedFiles(matched: ReadonlyArray<FileRow>): {
  grounding: ClaimGroundingStatus;
  reason: string;
} {
  if (matched.every((f) => f.verificationLevel === 'test')) {
    return {
      grounding: 'corroborated',
      reason: 'Modified and verified by passing tests',
    };
  }
  if (matched.every((f) => f.verifiedAfter)) {
    return {
      grounding: 'static-checked',
      reason: 'Modified and verified by static check (no behavioral test run)',
    };
  }
  return {
    grounding: 'implemented-unverified',
    reason: 'Modified, but no covering check ran after edit',
  };
}

function collectFileEditTimeline(state: RunState): FileEditEvent[] {
  const timeline: FileEditEvent[] = [];
  for (const id of state.activityOrder) {
    const act = ownEntry(state.activities, id);
    if (act?.result?.kind !== 'fileChanges') continue;
    const seq = act.seqCompleted ?? act.seqCalled;
    const at = act.endedAt ?? act.startedAt;
    for (const ch of act.result.changes) {
      if (!ch.applied) continue;
      timeline.push({ path: ch.path, seq, at, turnId: act.turnId });
    }
  }
  for (const f of Object.values(state.files)) {
    if (!timeline.some((e) => e.path === f.path && e.seq === f.lastChangeSeq)) {
      timeline.push({
        path: f.path,
        seq: f.lastChangeSeq,
        at: f.lastChangedAt,
        turnId: f.turnIds[f.turnIds.length - 1],
      });
    }
  }
  timeline.sort((a, b) => a.seq - b.seq || a.at.localeCompare(b.at));
  return timeline;
}

function buildRefsForFiles(rows: ReadonlyArray<FileRow>): string[] {
  const refs: string[] = [];
  for (const r of rows) {
    if (refs.length < 16) refs.push(`file:${r.path}`);
    if (r.lastCallId && refs.length < 16) refs.push(`call:${r.lastCallId}`);
  }
  return refs;
}

function filterModifiedReferents(text: string, citedFiles: ReadonlyArray<string>): string[] {
  if (citedFiles.length === 0) return [];
  const filtered: string[] = [];
  for (const cf of citedFiles) {
    const idx = text.indexOf(cf);
    if (idx > 0) {
      const prefix = text.slice(Math.max(0, idx - 28), idx);
      if (READ_ONLY_PREFIX.test(prefix)) {
        continue;
      }
    }
    filtered.push(cf);
  }
  return filtered.length > 0 ? filtered : [...citedFiles];
}

const SHORT_VERIFICATION_CLAIM =
  /\b(?:all\s+)?(?:tests?|suites?|specs?|checks?|builds?|typechecks?|lint|compile)\s+(?:are\s+|is\s+|now\s+|still\s+|all\s+)?(?:pass|passes|passed|passing|green|succeeds|succeeded|clean|fail|fails|failed|failing|red)\b/i;
const SHORT_CLAIM_NEGATION =
  /\b(?:not|n't|never|should|will|would|until|once|need to|needs to|make sure|to see if|whether|if)\b/i;

function isShortVerificationClaim(c: Claim): boolean {
  if (c.kind !== 'other' || c.rule !== 'too-short') return false;
  return SHORT_VERIFICATION_CLAIM.test(c.text) && !SHORT_CLAIM_NEGATION.test(c.text);
}

function groundVerificationClaim(
  c: Claim,
  state: RunState,
  editTimeline: ReadonlyArray<FileEditEvent>,
): {
  grounding: ClaimGroundingStatus;
  epistemic: Epistemic;
  supersededBySeq?: number;
  reason: string;
  refs: string[];
} {
  const claimsFail =
    /\b(?:fail|fails|failed|failing|red|broken)\b/i.test(c.text) &&
    !/\b0\s+(?:fail|fails|failed|failing|errors?)\b/i.test(c.text);
  const claimsTests = /\b(?:tests?|suites?|specs?)\b/i.test(c.text);
  const claimsTypecheck = /\btypechecks?\b/i.test(c.text);
  const claimsBuild = /\b(?:builds?|compile)\b/i.test(c.text);
  const claimsLintOnly =
    /\blint\b/i.test(c.text) &&
    !claimsTests &&
    !claimsTypecheck &&
    !claimsBuild &&
    !/\bchecks?\b/i.test(c.text);

  const matchesMethod = (v: Verification): boolean => {
    if (claimsTests) return v.method === 'test';
    if (claimsLintOnly) return v.method === 'lint';
    if (claimsTypecheck && !claimsBuild) return v.method === 'typecheck';
    if (claimsBuild && !claimsTypecheck) return v.method === 'build';
    return isCodeCoveringMethod(v.method);
  };

  // Intra-session supersession: a later verification run of the target method overtook this claim
  const laterMethodRun = state.verifications.find((v) => v.seq > c.seq && matchesMethod(v));
  if (laterMethodRun) {
    return {
      grounding: 'superseded',
      epistemic: 'inferred',
      supersededBySeq: laterMethodRun.seq,
      reason: 'Overtaken by a later verification run in this session',
      refs: [`call:${laterMethodRun.callId}`],
    };
  }

  const priorRuns = state.verifications.filter(
    (v) => v.seq <= c.seq || (c.turnId !== undefined && v.turnId === c.turnId && v.at <= c.ts),
  );
  const matchingPrior = priorRuns.filter(matchesMethod);
  const latestMatch = matchingPrior[matchingPrior.length - 1];

  if (claimsFail) {
    if (latestMatch && (latestMatch.outcome === 'fail' || latestMatch.outcome === 'partial')) {
      return {
        grounding: 'corroborated',
        epistemic: 'inferred',
        reason: 'Matches observed failing verification run',
        refs: [`call:${latestMatch.callId}`],
      };
    }
    return {
      grounding: 'contradicted',
      epistemic: 'inferred',
      reason: latestMatch
        ? 'Agent reported failure, but observed check passed'
        : 'Agent reported failure, but no matching check run was observed',
      refs: latestMatch ? [`call:${latestMatch.callId}`] : [],
    };
  }

  if (!latestMatch) {
    const otherPass = [...priorRuns].reverse().find((v) => v.outcome === 'pass');
    return {
      grounding: 'contradicted',
      epistemic: 'inferred',
      reason:
        claimsTests && otherPass
          ? `Agent claimed tests passed, but only ${otherPass.method} ran`
          : 'No matching passing verification run was observed',
      refs: otherPass ? [`call:${otherPass.callId}`] : [],
    };
  }

  if (latestMatch.outcome !== 'pass') {
    return {
      grounding: 'contradicted',
      epistemic: 'inferred',
      reason: `Latest ${latestMatch.method} run did not pass (${latestMatch.outcome})`,
      refs: [`call:${latestMatch.callId}`],
    };
  }

  const editsUpToClaim = new Set(editTimeline.filter((e) => e.seq <= c.seq).map((e) => e.path));
  const claimsAll = /\ball\s+(?:\d+\s+)?(?:tests?|suites?|specs?|checks?)\b/i.test(c.text);
  if (latestMatch.scope === 'partial' && (editsUpToClaim.size > 1 || claimsAll)) {
    return {
      grounding: 'contradicted',
      epistemic: 'inferred',
      reason: 'Only a partial subset check ran while multiple files changed or all tests claimed',
      refs: [`call:${latestMatch.callId}`],
    };
  }

  const editedBetweenPassAndClaim = editTimeline.some(
    (e) => e.seq > latestMatch.seq && e.seq <= c.seq,
  );
  if (editedBetweenPassAndClaim) {
    return {
      grounding: 'contradicted',
      epistemic: 'inferred',
      reason: 'Files were modified after the last passing check before this claim',
      refs: [`call:${latestMatch.callId}`],
    };
  }

  // The claim was valid when stated; check whether later file edits invalidated it
  const laterEdit = editTimeline.find((e) => e.seq > c.seq);
  if (laterEdit) {
    return {
      grounding: 'superseded',
      epistemic: 'inferred',
      supersededBySeq: laterEdit.seq,
      reason: 'Files were modified in a later step after this verification claim',
      refs: [`call:${latestMatch.callId}`, `file:${laterEdit.path}`],
    };
  }

  if (latestMatch.method === 'test') {
    return {
      grounding: 'corroborated',
      epistemic: 'inferred',
      reason: 'Backed by passing behavioral test run',
      refs: [`call:${latestMatch.callId}`],
    };
  }

  return {
    grounding: 'static-checked',
    epistemic: 'inferred',
    reason: `Backed by passing ${latestMatch.method} run (no behavioral test run)`,
    refs: [`call:${latestMatch.callId}`],
  };
}

/**
 * Deterministically reconciles agent plan items (`TodoWrite` / `update_plan`) and asserted
 * agent claims against observed file mutations and post-edit verification runs.
 */
export function groundSessionClaimsAndPlan(
  state: RunState,
  view: Omit<SessionView, 'grounding'> | SessionView,
): SessionGroundingSummary {
  const fileRows = view.changes.files;
  const editTimeline = collectFileEditTimeline(state);

  const planItems: GroundedPlanItem[] = state.plan.items.map((item) => {
    const citedFiles = extractFileReferents(item.text, state);
    const matchedRowMap = new Map<string, FileRow>();
    for (const cf of citedFiles) {
      for (const row of matchReferentToFileRows(cf, state, fileRows)) {
        matchedRowMap.set(row.path, row);
      }
    }
    const matchedRows = [...matchedRowMap.values()];
    const matchedFiles = matchedRows.map((r) => r.path);
    const refs = buildRefsForFiles(matchedRows);

    if (item.status === 'completed') {
      if (citedFiles.length > 0) {
        if (matchedRows.length === 0) {
          const testPass = citedFiles
            .map((cf) => namedInPassingTestCommand(cf, state))
            .find((v): v is Verification => Boolean(v));
          if (testPass && citedFiles.every((cf) => Boolean(namedInPassingTestCommand(cf, state)))) {
            return {
              id: item.id,
              text: item.text,
              status: item.status,
              ...(item.activeForm ? { activeForm: item.activeForm } : {}),
              grounding: 'corroborated',
              epistemic: 'inferred',
              citedFiles,
              matchedFiles,
              reason: 'Named test file executed and passed',
              refs: [`call:${testPass.callId}`],
            };
          }
          return {
            id: item.id,
            text: item.text,
            status: item.status,
            ...(item.activeForm ? { activeForm: item.activeForm } : {}),
            grounding: 'announced-only',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            reason: 'Marked completed by agent, but named file was not modified',
            refs,
          };
        }
        const closure = closureForMatchedFiles(matchedRows);
        return {
          id: item.id,
          text: item.text,
          status: item.status,
          ...(item.activeForm ? { activeForm: item.activeForm } : {}),
          grounding: closure.grounding,
          epistemic: 'inferred',
          citedFiles,
          matchedFiles,
          reason: closure.reason,
          refs,
        };
      }

      if (fileRows.length > 0) {
        const closure = closureForMatchedFiles(fileRows);
        return {
          id: item.id,
          text: item.text,
          status: item.status,
          ...(item.activeForm ? { activeForm: item.activeForm } : {}),
          grounding: closure.grounding,
          epistemic: 'inferred',
          citedFiles,
          matchedFiles,
          reason: closure.reason,
          refs: buildRefsForFiles(fileRows.slice(0, 4)),
        };
      }

      return {
        id: item.id,
        text: item.text,
        status: item.status,
        ...(item.activeForm ? { activeForm: item.activeForm } : {}),
        grounding: 'unverifiable',
        epistemic: 'planned',
        citedFiles,
        matchedFiles,
        reason: 'Marked completed with no concrete file referent or session edits',
        refs,
      };
    }

    if (item.status === 'cancelled') {
      return {
        id: item.id,
        text: item.text,
        status: item.status,
        ...(item.activeForm ? { activeForm: item.activeForm } : {}),
        grounding: 'unverifiable',
        epistemic: 'planned',
        citedFiles,
        matchedFiles,
        reason: 'Plan item cancelled',
        refs,
      };
    }

    if (matchedRows.length > 0) {
      const closure = closureForMatchedFiles(matchedRows);
      return {
        id: item.id,
        text: item.text,
        status: item.status,
        ...(item.activeForm ? { activeForm: item.activeForm } : {}),
        grounding: closure.grounding,
        epistemic: 'inferred',
        citedFiles,
        matchedFiles,
        reason: closure.reason,
        refs,
      };
    }

    return {
      id: item.id,
      text: item.text,
      status: item.status,
      ...(item.activeForm ? { activeForm: item.activeForm } : {}),
      grounding: 'unverifiable',
      epistemic: 'planned',
      citedFiles,
      matchedFiles,
      reason:
        item.status === 'in_progress' ? 'In progress; awaiting file changes' : 'Pending plan item',
      refs,
    };
  });

  // Stale plan detection: open items exist, updatedSeq was >1 turn ago, and later turns completed
  // with all edited files verified.
  const hasOpenPlanItems = state.plan.items.some(
    (i) => i.status === 'pending' || i.status === 'in_progress',
  );
  const planUpdatedSeq = state.plan.updatedSeq;
  let stalePlan = false;
  if (hasOpenPlanItems && planUpdatedSeq !== undefined && state.turns.length >= 2) {
    let planTurnIndex = -1;
    for (const t of state.turns) {
      if (t.startSeq <= planUpdatedSeq) planTurnIndex = t.index;
    }
    const latestTurnIndex = state.turns[state.turns.length - 1]?.index ?? 0;
    const laterTurns = state.turns.filter((t) => t.startSeq > planUpdatedSeq);
    const laterCompletedTurns = laterTurns.filter((t) => t.outcome === 'completed');
    const allLaterTurnsCompleted =
      laterTurns.length > 0 && laterTurns.every((t) => t.outcome === 'completed');
    const allEditedFilesVerified = fileRows.length > 0 && fileRows.every((f) => f.verifiedAfter);

    if (
      latestTurnIndex - planTurnIndex > 1 &&
      laterCompletedTurns.length >= 2 &&
      allLaterTurnsCompleted &&
      allEditedFilesVerified
    ) {
      stalePlan = true;
    }
  }

  const assertedClaims: Claim[] = state.claims
    .filter((c) => c.kind !== 'other' || isShortVerificationClaim(c))
    .map((c) => (c.kind === 'other' ? { ...c, kind: 'verification' as const } : c));
  const lastTurn = state.turns[state.turns.length - 1];

  const citedByClaimId = new Map<string, string[]>();
  for (const c of assertedClaims) {
    citedByClaimId.set(c.id, extractFileReferents(c.text, state));
  }

  const claims: GroundedClaimItem[] = assertedClaims.map((c) => {
    const citedFiles = citedByClaimId.get(c.id) ?? [];
    const matchedRowMap = new Map<string, FileRow>();
    for (const cf of citedFiles) {
      for (const row of matchReferentToFileRows(cf, state, fileRows)) {
        matchedRowMap.set(row.path, row);
      }
    }
    const matchedRows = [...matchedRowMap.values()];
    const matchedFiles = matchedRows.map((r) => r.path);
    const baseRefs = buildRefsForFiles(matchedRows);

    const cTurn = c.turnId ? state.turns.find((t) => t.id === c.turnId) : undefined;
    const isEarlierTurn = Boolean(cTurn && lastTurn && cTurn.index < lastTurn.index);
    const turnEndSeq = cTurn?.endSeq ?? c.seq;

    if (c.kind === 'verification') {
      const res = groundVerificationClaim(c, state, editTimeline);
      return {
        id: c.id,
        seq: c.seq,
        ts: c.ts,
        ...(c.turnId ? { turnId: c.turnId } : {}),
        ...(c.agentId ? { agentId: c.agentId } : {}),
        kind: c.kind,
        text: c.text,
        grounding: res.grounding,
        epistemic: res.epistemic,
        citedFiles,
        matchedFiles,
        ...(res.supersededBySeq !== undefined ? { supersededBySeq: res.supersededBySeq } : {}),
        reason: res.reason,
        refs: res.refs.length > 0 ? res.refs : baseRefs,
      };
    }

    if (c.kind === 'approach') {
      if (citedFiles.length > 0) {
        const laterFileEdit = editTimeline.find(
          (e) =>
            e.seq > turnEndSeq &&
            (c.turnId === undefined || e.turnId !== c.turnId) &&
            citedFiles.some((cf) => {
              const normPath = e.path.replace(/\\/g, '/');
              return cf.includes('/') ? normPath.endsWith(cf) : basename(normPath) === cf;
            }),
        );
        const laterSameTargetApproach = assertedClaims.find(
          (c2) =>
            c2.seq > c.seq &&
            c2.kind === 'approach' &&
            (citedByClaimId.get(c2.id) ?? []).some((cf2) =>
              citedFiles.some((cf1) => basename(cf1) === basename(cf2)),
            ),
        );
        const supersedingSeq = laterFileEdit?.seq ?? laterSameTargetApproach?.seq;
        if (supersedingSeq !== undefined) {
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: 'superseded',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            supersededBySeq: supersedingSeq,
            reason: 'Superseded by a later approach or subsequent edit to the named file',
            refs: baseRefs,
          };
        }

        if (matchedRows.length === 0) {
          const turnClosed = Boolean(cTurn?.endedAt) || view.strip.status !== 'working';
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: turnClosed ? 'announced-only' : 'unverifiable',
            epistemic: turnClosed ? 'inferred' : 'reported',
            citedFiles,
            matchedFiles,
            reason: turnClosed
              ? 'Announced approach for named file, but file was not modified'
              : 'In-flight approach; file not yet modified',
            refs: baseRefs,
          };
        }

        const closure = closureForMatchedFiles(matchedRows);
        return {
          id: c.id,
          seq: c.seq,
          ts: c.ts,
          ...(c.turnId ? { turnId: c.turnId } : {}),
          ...(c.agentId ? { agentId: c.agentId } : {}),
          kind: c.kind,
          text: c.text,
          grounding: closure.grounding,
          epistemic: 'inferred',
          citedFiles,
          matchedFiles,
          reason: closure.reason,
          refs: baseRefs,
        };
      }

      if (isEarlierTurn) {
        const laterApproach = assertedClaims.find(
          (c2) => c2.seq > c.seq && c2.turnId !== c.turnId && c2.kind === 'approach',
        );
        if (laterApproach) {
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: 'superseded',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            supersededBySeq: laterApproach.seq,
            reason: 'Superseded by a later turn approach',
            refs: baseRefs,
          };
        }
      }

      return {
        id: c.id,
        seq: c.seq,
        ts: c.ts,
        ...(c.turnId ? { turnId: c.turnId } : {}),
        ...(c.agentId ? { agentId: c.agentId } : {}),
        kind: c.kind,
        text: c.text,
        grounding: 'unverifiable',
        epistemic: 'reported',
        citedFiles,
        matchedFiles,
        reason: 'No concrete file path named in approach statement',
        refs: baseRefs,
      };
    }

    if (c.kind === 'remaining') {
      if (citedFiles.length > 0) {
        const laterEdit = editTimeline.find(
          (e) =>
            e.seq > c.seq &&
            citedFiles.some((cf) => {
              const normPath = e.path.replace(/\\/g, '/');
              return cf.includes('/') ? normPath.endsWith(cf) : basename(normPath) === cf;
            }),
        );
        if (laterEdit) {
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: 'superseded',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            supersededBySeq: laterEdit.seq,
            reason: 'Addressed by later modification to the named file',
            refs: [`file:${laterEdit.path}`],
          };
        }
      }

      if (isEarlierTurn) {
        const laterPass = state.verifications.find(
          (v) => v.seq > c.seq && coversCodeVerification(v),
        );
        const laterRemaining = assertedClaims.find(
          (c2) => c2.seq > c.seq && c2.kind === 'remaining',
        );
        const laterCompletedTurn = state.turns.find(
          (t) => t.startSeq > c.seq && t.outcome === 'completed' && t.endSeq !== undefined,
        );
        const supersedingSeq =
          laterPass?.seq ?? laterRemaining?.seq ?? laterCompletedTurn?.endSeq ?? undefined;
        if (supersedingSeq !== undefined) {
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: 'superseded',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            supersededBySeq: supersedingSeq,
            reason: 'Superseded by subsequent turn activity',
            refs: baseRefs,
          };
        }
      }

      return {
        id: c.id,
        seq: c.seq,
        ts: c.ts,
        ...(c.turnId ? { turnId: c.turnId } : {}),
        ...(c.agentId ? { agentId: c.agentId } : {}),
        kind: c.kind,
        text: c.text,
        grounding: 'unverifiable',
        epistemic: 'reported',
        citedFiles,
        matchedFiles,
        reason: 'Agent-reported remaining work',
        refs: baseRefs,
      };
    }

    if (c.kind === 'summary') {
      if (isEarlierTurn && matchedRows.length > 0) {
        const laterEdit = editTimeline.find(
          (e) =>
            e.seq > turnEndSeq &&
            (c.turnId === undefined || e.turnId !== c.turnId) &&
            matchedFiles.includes(e.path),
        );
        if (laterEdit) {
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: 'superseded',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            supersededBySeq: laterEdit.seq,
            reason: 'Cited file was modified again in a later turn',
            refs: [`file:${laterEdit.path}`],
          };
        }
      } else if (isEarlierTurn && citedFiles.length === 0) {
        const laterSummary = assertedClaims.find(
          (c2) => c2.seq > c.seq && c2.turnId !== c.turnId && c2.kind === 'summary',
        );
        if (laterSummary) {
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: 'superseded',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            supersededBySeq: laterSummary.seq,
            reason: 'Superseded by a later turn summary',
            refs: baseRefs,
          };
        }
      }

      if (citedFiles.length > 0 && (PAST_MOD_VERB.test(c.text) || SUMMARY_DONE_LEAD.test(c.text))) {
        const modTargets = filterModifiedReferents(c.text, citedFiles);
        const untouched = modTargets.filter(
          (cf) => matchReferentToFileRows(cf, state, fileRows).length === 0,
        );
        if (untouched.length > 0) {
          return {
            id: c.id,
            seq: c.seq,
            ts: c.ts,
            ...(c.turnId ? { turnId: c.turnId } : {}),
            ...(c.agentId ? { agentId: c.agentId } : {}),
            kind: c.kind,
            text: c.text,
            grounding: 'announced-only',
            epistemic: 'inferred',
            citedFiles,
            matchedFiles,
            reason: `Agent claimed modifications to ${untouched.join(', ')}, but file was not modified`,
            refs: baseRefs,
          };
        }
      }

      if (matchedRows.length > 0) {
        const closure = closureForMatchedFiles(matchedRows);
        return {
          id: c.id,
          seq: c.seq,
          ts: c.ts,
          ...(c.turnId ? { turnId: c.turnId } : {}),
          ...(c.agentId ? { agentId: c.agentId } : {}),
          kind: c.kind,
          text: c.text,
          grounding: closure.grounding,
          epistemic: 'inferred',
          citedFiles,
          matchedFiles,
          reason: closure.reason,
          refs: baseRefs,
        };
      }

      if (citedFiles.length === 0 && fileRows.length > 0) {
        const closure = closureForMatchedFiles(fileRows);
        return {
          id: c.id,
          seq: c.seq,
          ts: c.ts,
          ...(c.turnId ? { turnId: c.turnId } : {}),
          ...(c.agentId ? { agentId: c.agentId } : {}),
          kind: c.kind,
          text: c.text,
          grounding: closure.grounding,
          epistemic: 'inferred',
          citedFiles,
          matchedFiles,
          reason: closure.reason,
          refs: buildRefsForFiles(fileRows.slice(0, 4)),
        };
      }

      return {
        id: c.id,
        seq: c.seq,
        ts: c.ts,
        ...(c.turnId ? { turnId: c.turnId } : {}),
        ...(c.agentId ? { agentId: c.agentId } : {}),
        kind: c.kind,
        text: c.text,
        grounding: 'unverifiable',
        epistemic: 'reported',
        citedFiles,
        matchedFiles,
        reason: 'Summary prose without matching file changes',
        refs: baseRefs,
      };
    }

    if (c.kind === 'question' && isEarlierTurn) {
      const nextTurn = state.turns.find((t) => t.startSeq > c.seq);
      if (nextTurn) {
        return {
          id: c.id,
          seq: c.seq,
          ts: c.ts,
          ...(c.turnId ? { turnId: c.turnId } : {}),
          ...(c.agentId ? { agentId: c.agentId } : {}),
          kind: c.kind,
          text: c.text,
          grounding: 'superseded',
          epistemic: 'inferred',
          citedFiles,
          matchedFiles,
          supersededBySeq: nextTurn.startSeq,
          reason: 'Answered or overtaken by a subsequent user turn',
          refs: baseRefs,
        };
      }
    }

    return {
      id: c.id,
      seq: c.seq,
      ts: c.ts,
      ...(c.turnId ? { turnId: c.turnId } : {}),
      ...(c.agentId ? { agentId: c.agentId } : {}),
      kind: c.kind,
      text: c.text,
      grounding: 'unverifiable',
      epistemic: 'reported',
      citedFiles,
      matchedFiles,
      refs: baseRefs,
    };
  });

  const counts = {
    corroborated: 0,
    staticChecked: 0,
    implementedUnverified: 0,
    announcedOnly: 0,
    contradicted: 0,
    superseded: 0,
  };

  for (const item of [...planItems, ...claims]) {
    switch (item.grounding) {
      case 'corroborated':
        counts.corroborated += 1;
        break;
      case 'static-checked':
        counts.staticChecked += 1;
        break;
      case 'implemented-unverified':
        counts.implementedUnverified += 1;
        break;
      case 'announced-only':
        counts.announcedOnly += 1;
        break;
      case 'contradicted':
        counts.contradicted += 1;
        break;
      case 'superseded':
        counts.superseded += 1;
        break;
      case 'unverifiable':
        break;
    }
  }

  return {
    planItems,
    claims,
    stalePlan,
    counts,
  };
}
