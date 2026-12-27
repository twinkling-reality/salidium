import type {
  ClaimGroundingStatus,
  Epistemic,
  GroundedClaimItem,
  GroundedPlanItem,
  SessionGroundingSummary,
} from '@salidium/protocol';
import { type FileRow, isUnchecked, type SessionView } from '../projections/projectSession.ts';
import { writersOf } from '../projections/unseenChanges.ts';
import { basename } from '../state/changeLog.ts';
import { knownName } from '../state/commandWrites.ts';
import { groupOf } from '../state/fileGroups.ts';
import { ownEntry } from '../state/keyedRecord.ts';
import type { Claim, RunState, Verification } from '../state/runState.ts';
import { explainRun } from '../state/verificationReducer.ts';
import {
  compareRuns,
  isFullCodePass,
  newestRun,
  ofTheFiles,
  openFailures,
} from '../verification/judgeRuns.ts';
import { bearsOut, readCheckClaim } from './checkClaims.ts';

const FILE_EXT_PATTERN =
  /(?:^|[\s`'"([{<,;:])((?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|css|scss|sass|less|json|jsonl|md|mdx|rs|swift|py|pyi|go|rb|java|kt|kts|sql|sh|bash|zsh|toml|yml|yaml|html|htm|astro|vue|svelte|c|cc|cpp|h|hpp|cs|php|ex|exs|proto|graphql|gql|xml|svg))(?::\d+(?::\d+)?)?(?=$|[\s`'")\]}>.,;:!?])/gi;

const MARKDOWN_LINK_TARGET = /\[[^\]]+\]\(([^)\s]+)\)/g;
const SPECIAL_BASENAMES = new Set(['Makefile', 'Dockerfile', 'Containerfile', 'Justfile']);

/** Products that are named like a file. */
const PRODUCT_NAME =
  /^(?:next|node|nuxt|vue|react|express|nest|angular|ember|three|d3|p5|chart|alpine|solid|socket\.io|discord|electron|remix|gatsby|deno|bun|backbone|moment|day|require|pdf|tensorflow|babylon|pixi|phaser|handlebars|ethers|web3)\.js$/i;

const PAST_MOD_VERB =
  /\b(?:updated|modified|edited|added|created|rewrote|refactored|implemented|patched|fixed|wired|changed|removed|deleted|migrated|replaced)\b/i;
const SUMMARY_DONE_LEAD = /^(?:done|completed|finished|all done|what changed|what i did)\b/i;
const READ_ONLY_PREFIX =
  /\b(?:read|reading|inspected|inspecting|checked|checking|viewed|viewing|from|per|see)\s+[`'"]?$/i;

const READING_VERB =
  /^(?:re-?)?(?:read|review|inspect|check|look (?:at|into|through)|examine|explore|investigate|analy[sz]e|understand|study|verify|audit|scan|trace|compare|confirm|assess|evaluate|open)(?=\s|$)/i;
const SMALL_WORDS =
  /^(?:\s*\b(?:the|this|a|an|all|of|in|at|with|whole|entire|current|existing|file|files|code|again|once|more|closely|carefully)\b)*\s*$/i;

/**
 * Whether a step such as "Review src/cart.ts" only reads, so that no edit is missing after it. In
 * "Review and harden src/cart.ts" and "Audit log in src/cart.ts" the first word does not say it, so
 * nothing but the file may follow it, and each further part must begin with such a verb as well.
 */
function onlyReads(step: string, citedFiles: readonly string[]): boolean {
  const words = citedFiles.reduce((text, file) => text.replaceAll(file, ' '), step);
  const [first = '', ...more] = words
    .replace(/[`'"*()[\]]/g, '')
    .split(/[,;:.&+\n]|\b(?:and|then)\b/i)
    .map((part) => part.trim())
    .filter(Boolean);
  const verb = READING_VERB.exec(first)?.[0];
  if (!verb || !SMALL_WORDS.test(first.slice(verb.length))) return false;
  return more.every((part) => READING_VERB.test(part));
}

/** Said of a sentence about checks that names neither one nor its result. */
const NAMES_NO_CHECK = 'Names no check and its result';
/** How every reason begins that says no edit was recorded for a file the agent names. */
const NO_EDIT = 'No edit ';

/** A kind of check, as a person says it. */
const RUN_NAME: Record<string, string> = {
  test: 'test run',
  typecheck: 'typecheck',
  build: 'build',
  lint: 'lint run',
};
const runName = (method: string): string => RUN_NAME[method] ?? 'check';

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

/** Whether a sentence is about some file. */
export function namesAFile(text: string): boolean {
  for (const found of text.matchAll(FILE_EXT_PATTERN))
    if (!PRODUCT_NAME.test(found[1] ?? '')) return true;
  return false;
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
    if (PRODUCT_NAME.test(clean) && !Object.keys(state.files).some((f) => basename(f) === clean))
      return;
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
  return ofTheFiles(state.verifications)
    .reverse()
    .find(
      (v) =>
        v.method === 'test' &&
        v.outcome === 'pass' &&
        !v.stale &&
        (namesFile(v.command, base) || Boolean(v.targets?.some((t) => basename(t) === base))),
    );
}

/** `pay.ts` is not named by `prepay.ts`. */
function namesFile(command: string, base: string): boolean {
  // A session has thousands of commands, and nearly none of them holds the name at all.
  if (!base || !command.includes(base)) return false;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\w.-])${escaped}(?![\\w-])`).test(command);
}

/** Tells whether a command, which no edit tool reports, may have changed a file. */
function commandChanges(state: RunState): (referent: string) => boolean {
  const commands = Object.values(state.activities).flatMap((a) =>
    a.input.kind === 'command' && a.failureCause !== 'rejected' && a.failureCause !== 'denied'
      ? [{ a, command: a.input.command }]
      : [],
  );
  const known = new Map<string, boolean>();
  return (referent) => {
    const base = basename(normalizeRefPath(referent));
    let answer = known.get(base);
    if (answer === undefined) {
      answer = commands.some(
        ({ a, command }) =>
          a.writes?.files.some(
            ({ path, movedFrom = path }) => basename(path) === base || basename(movedFrom) === base,
          ) ||
          (namesFile(command, base) && writersOf(state, a).length > 0),
      );
      known.set(base, answer);
    }
    return answer;
  };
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
    reason: 'Modified, but no recorded check covers its last edit',
  };
}

function collectFileEditTimeline(state: RunState): FileEditEvent[] {
  const timeline: FileEditEvent[] = [];
  for (const id of state.activityOrder) {
    const act = ownEntry(state.activities, id);
    if (!act) continue;
    const seq = act.seqCompleted ?? act.seqCalled;
    const at = act.endedAt ?? act.startedAt;
    if (
      act.writes &&
      act.endedAt &&
      act.failureCause !== 'rejected' &&
      act.failureCause !== 'denied'
    )
      for (const write of act.writes.files) {
        const path = knownName(state, write.path);
        if (ownEntry(state.files, path)) timeline.push({ path, seq, at, turnId: act.turnId });
      }
    const changes =
      act.result?.kind === 'fileChanges'
        ? act.result.changes
        : act.result?.kind === 'command'
          ? act.result.changed?.files
              .map((ch) => ({ ...ch, path: knownName(state, ch.path) }))
              .filter((ch) => ownEntry(state.files, ch.path))
          : undefined;
    for (const ch of changes ?? []) {
      if (!ch.applied) continue;
      timeline.push({ path: ch.path, seq, at, turnId: act.turnId });
    }
  }
  const seen = new Set(timeline.map((e) => `${e.seq} ${e.path}`));
  for (const f of Object.values(state.files)) {
    if (!seen.has(`${f.lastChangeSeq} ${f.path}`)) {
      timeline.push({
        path: f.path,
        seq: f.lastChangeSeq,
        at: f.lastChangedAt,
        turnId: f.turnIds[f.turnIds.length - 1],
      });
    }
  }
  timeline.sort(compareRuns);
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

/** Whether something happened after the claim was made. Its time decides, then its number. */
function isAfterClaim(event: { at: string; seq: number }, c: Claim): boolean {
  return compareRuns(event, { at: c.ts, seq: c.seq }) > 0;
}

interface Grounding {
  grounding: ClaimGroundingStatus;
  epistemic: Epistemic;
  supersededBySeq?: number;
  reason: string;
  refs?: string[];
}

/**
 * What was recorded about a sentence on checks. It never calls the sentence wrong. Against sentences
 * of known truth every such verdict fell on a true one, so the reader gets the recorded run instead.
 */
function groundVerificationClaim(
  c: Claim,
  state: RunState,
  editTimeline: ReadonlyArray<FileEditEvent>,
): Grounding {
  const said = readCheckClaim(c.text);
  const inferred = (
    grounding: ClaimGroundingStatus,
    reason: string,
    run?: Verification,
  ): Grounding => ({
    grounding,
    epistemic: 'inferred',
    reason,
    refs: run ? [`call:${run.callId}`] : [],
  });
  if (!said.passes && !said.fails)
    return {
      grounding: 'unverifiable',
      epistemic: 'reported',
      reason: NAMES_NO_CHECK,
      refs: [],
    };
  // Set-aside runs do not reflect the files as they are, so they cannot supersede a failure claim.
  // Trial failures can still corroborate a failure claim, though trial runs never supersede one.
  const runs = said.fails
    ? state.verifications.filter((v) => !v.aside)
    : ofTheFiles(state.verifications);
  const matching = runs.filter((v) => bearsOut(said, v.method)).sort(compareRuns);

  // A run that began after the claim overtook it. One that only ended after it is the run it means.
  const beganAfter = (v: Verification) =>
    isAfterClaim(v, c) && isAfterClaim({ at: v.startedAt ?? v.at, seq: v.startSeq ?? v.seq }, c);
  const later = matching.find((v) => !v.trial && beganAfter(v));
  if (later) {
    // Said on its own, a later failure would read as if the sentence had been wrong when it was said.
    const verifications = state.verifications.filter((v) => !beganAfter(v));
    const then = groundVerificationClaim(c, { ...state, verifications }, editTimeline);
    const next =
      later.outcome === 'pass'
        ? 'passed'
        : later.outcome === 'unknown'
          ? 'left no result'
          : 'did not pass';
    return {
      ...inferred('superseded', `${then.reason}. The next ${runName(later.method)} ${next}`, later),
      ...(then.refs?.length ? { refs: then.refs } : {}),
      supersededBySeq: later.seq,
    };
  }

  const newest = matching.at(-1);
  const failure = newestRun(
    matching.filter((v) => v.outcome === 'fail' || v.outcome === 'partial'),
  );
  if (said.fails || (said.partly && failure && failure === newest)) {
    if (failure)
      return inferred(
        'corroborated',
        `A ${runName(failure.method)} before this did not pass`,
        failure,
      );
    return newest?.outcome === 'pass' && !said.passes
      ? inferred('unverifiable', `The last ${runName(newest.method)} before this passed`, newest)
      : inferred('unverifiable', 'No failed run was recorded before this', newest);
  }

  if (!newest) {
    const other = newestRun(runs.filter((v) => !isAfterClaim(v, c)));
    const otherPass = other?.outcome === 'pass' ? other : undefined;
    return inferred(
      'unverifiable',
      `No ${saidCheck(said)} was recorded before this${otherPass ? `. A ${runName(otherPass.method)} passed` : ''}`,
      otherPass,
    );
  }
  const [open] = openFailures(matching);
  if (open)
    return inferred(
      'unverifiable',
      open === newest
        ? `The last ${runName(open.method)} before this did not pass`
        : `An earlier ${runName(open.method)} did not pass, and no later run shows it fixed`,
      open,
    );
  const passes = matching.filter((v) => v.outcome === 'pass');
  const full = newestRun(passes.filter((v) => v.scope !== 'partial'));
  const pass = full ?? newestRun(passes);
  if (!pass || (newest.outcome === 'unknown' && newest !== pass))
    return inferred(
      'unverifiable',
      `The last ${runName(newest.method)} before this has no known result. ${explainRun(newest)?.replace(/\.$/, '') ?? ''}`,
      newest,
    );

  const before = editTimeline.filter((e) => !isAfterClaim(e, c));
  if (!full && (new Set(before.map((e) => e.path)).size > 1 || (said.tests && said.all)))
    return inferred(
      'unverifiable',
      pass.caveats.includes('scope-unknown')
        ? 'A script of the project ran the tests before this, and what it covers is not known'
        : pass.method === 'test'
          ? 'Only some of the tests ran before this, and they passed'
          : `The last ${runName(pass.method)} before this covered only a part, and it passed`,
      pass,
    );
  const changed = new Set(before.filter((e) => compareRuns(e, pass) > 0).map((e) => e.path)).size;
  if (changed > 0)
    return inferred(
      'unverifiable',
      `${changed} ${changed === 1 ? 'file' : 'files'} changed after the last ${runName(pass.method)} that passed`,
      pass,
    );

  // The claim was valid when stated; check whether later file edits invalidated it
  const laterEdit = editTimeline.find((e) => isAfterClaim(e, c));
  if (laterEdit)
    return {
      grounding: 'superseded',
      epistemic: 'inferred',
      supersededBySeq: laterEdit.seq,
      reason: `The last ${runName(pass.method)} before this passed. Files changed later`,
      refs: [`call:${pass.callId}`, `file:${laterEdit.path}`],
    };
  return pass.method === 'test'
    ? inferred('corroborated', 'The last test run before this passed', pass)
    : inferred('static-checked', `The last ${runName(pass.method)} before this passed`, pass);
}

/** The check that a sentence speaks of, when no run of it was recorded. */
function saidCheck(said: ReturnType<typeof readCheckClaim>): string {
  const kinds = (['typecheck', 'build', 'lint'] as const).filter((kind) => said[kind]);
  if (said.tests) return runName('test');
  return kinds[0] && kinds.length === 1 ? runName(kinds[0]) : 'check';
}

/** What the record shows about one step of the plan. Only a named file links a step to a check. */
function groundPlanItem(
  item: RunState['plan']['items'][number],
  state: RunState,
  citedFiles: string[],
  matchedRows: FileRow[],
  changedByCommand: (referent: string) => boolean,
): Grounding {
  const plain = (reason: string): Grounding => ({
    grounding: 'unverifiable',
    epistemic: 'planned',
    reason,
  });
  if (item.status === 'cancelled') return plain('Plan item cancelled');
  if (item.status === 'in_progress') return plain('In progress, not done yet');
  if (item.status !== 'completed') return plain('Pending plan item, not done yet');
  if (citedFiles.length === 0)
    return plain('Marked completed. It names no file, so it is not linked to an edit or a check');
  if (matchedRows.length > 0)
    return { ...closureForMatchedFiles(matchedRows), epistemic: 'inferred' };
  const passes = citedFiles.map((cf) => namedInPassingTestCommand(cf, state));
  if (passes[0] && passes.every(Boolean))
    return {
      grounding: 'corroborated',
      epistemic: 'inferred',
      reason: 'The test file it names ran and passed',
      refs: [`call:${passes[0].callId}`],
    };
  if (citedFiles.some((cf) => changedByCommand(cf)))
    return plain('No edit tool changed the named file. A command ran that may have');
  if (onlyReads(item.text, citedFiles)) return plain('Marked completed. No edit was recorded');
  return plain(`${NO_EDIT}of ${citedFiles.map(basename).join(', ')} was recorded`);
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
  // A note or a log that is written later says nothing against a check.
  const checkedEdits = editTimeline.filter(({ path }) => {
    const file = ownEntry(state.files, path);
    return !file || groupOf(state, file) === 'judged';
  });
  const changedByCommand = commandChanges(state);
  const match = (citedFiles: readonly string[]): FileRow[] => {
    const rows = new Map<string, FileRow>();
    for (const cf of citedFiles)
      for (const row of matchReferentToFileRows(cf, state, fileRows)) rows.set(row.path, row);
    return [...rows.values()];
  };

  const planItems: GroundedPlanItem[] = state.plan.items.map((item) => {
    const citedFiles = extractFileReferents(item.text, state);
    const matchedRows = match(citedFiles);
    const { grounding, epistemic, reason, refs } = groundPlanItem(
      item,
      state,
      citedFiles,
      matchedRows,
      changedByCommand,
    );
    return {
      id: item.id,
      text: item.text,
      status: item.status,
      ...(item.activeForm ? { activeForm: item.activeForm } : {}),
      grounding,
      epistemic,
      citedFiles,
      matchedFiles: matchedRows.map((r) => r.path),
      reason,
      refs: refs ?? buildRefsForFiles(matchedRows),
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
    const allEditedFilesVerified = fileRows.length > 0 && !fileRows.some(isUnchecked);

    if (
      latestTurnIndex - planTurnIndex > 1 &&
      laterCompletedTurns.length >= 2 &&
      allLaterTurnsCompleted &&
      allEditedFilesVerified
    ) {
      stalePlan = true;
    }
  }

  const assertedClaims: Claim[] = state.claims.filter((c) => c.kind !== 'other');
  const lastTurn = state.turns[state.turns.length - 1];

  const citedByClaimId = new Map<string, string[]>();
  for (const c of assertedClaims) {
    citedByClaimId.set(c.id, extractFileReferents(c.text, state));
  }

  const claims: GroundedClaimItem[] = assertedClaims.map((c) => {
    const citedFiles = citedByClaimId.get(c.id) ?? [];
    const matchedRows = match(citedFiles);
    const res =
      c.kind === 'verification'
        ? groundVerificationClaim(c, state, checkedEdits)
        : groundStatement(c, citedFiles, matchedRows);
    const refs = res.refs ?? [];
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
      matchedFiles: matchedRows.map((r) => r.path),
      ...(res.supersededBySeq !== undefined ? { supersededBySeq: res.supersededBySeq } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
      refs: refs.length > 0 ? refs : buildRefsForFiles(matchedRows),
    };
  });

  /** What the record shows about a statement that is not about the result of a check. */
  function groundStatement(c: Claim, citedFiles: string[], matchedRows: FileRow[]): Grounding {
    const turn = c.turnId ? state.turns.find((t) => t.id === c.turnId) : undefined;
    const isEarlierTurn = Boolean(turn && lastTurn && turn.index < lastTurn.index);
    const turnEnd = { at: turn?.endedAt ?? c.ts, seq: turn?.endSeq ?? c.seq };
    const afterTurn = (e: FileEditEvent) =>
      compareRuns(e, turnEnd) > 0 && (c.turnId === undefined || e.turnId !== c.turnId);
    const names = (e: FileEditEvent) =>
      citedFiles.some((cf) => {
        const path = e.path.replace(/\\/g, '/');
        return cf.includes('/') ? path.endsWith(cf) : basename(path) === cf;
      });
    const laterClaim = (test: (other: Claim) => boolean) =>
      assertedClaims.find((o) => isAfterClaim({ at: o.ts, seq: o.seq }, c) && test(o));
    const superseded = (seq: number, reason: string, refs?: string[]): Grounding => ({
      grounding: 'superseded',
      epistemic: 'inferred',
      supersededBySeq: seq,
      reason,
      refs,
    });
    const reported = (reason: string): Grounding => ({
      grounding: 'unverifiable',
      epistemic: 'reported',
      reason,
    });
    const fromFiles = (): Grounding => ({
      ...closureForMatchedFiles(matchedRows),
      epistemic: 'inferred',
    });

    switch (c.kind) {
      case 'approach': {
        if (citedFiles.length === 0) {
          const next = isEarlierTurn
            ? laterClaim((o) => o.turnId !== c.turnId && o.kind === 'approach')
            : undefined;
          return next
            ? superseded(next.seq, 'Superseded by a later turn approach')
            : reported('No concrete file path named in approach statement');
        }
        const overtaken =
          editTimeline.find((e) => afterTurn(e) && names(e))?.seq ??
          laterClaim(
            (o) =>
              o.kind === 'approach' &&
              (citedByClaimId.get(o.id) ?? []).some((a) =>
                citedFiles.some((d) => basename(d) === basename(a)),
              ),
          )?.seq;
        if (overtaken !== undefined)
          return superseded(
            overtaken,
            'Superseded by a later approach or subsequent edit to the named file',
          );
        if (matchedRows.length > 0) return fromFiles();
        if (!turn?.endedAt && view.strip.status === 'working')
          return reported('In-flight approach; file not yet modified');
        if (citedFiles.some((cf) => changedByCommand(cf)))
          return reported('No edit tool changed the named file. A command ran that may have');
        return reported(`${NO_EDIT}of ${citedFiles.map(basename).join(', ')} was recorded`);
      }
      case 'remaining': {
        // Most open items name no file, and a long session has a thousand of them.
        const edit =
          citedFiles.length > 0
            ? editTimeline.find((e) => isAfterClaim(e, c) && names(e))
            : undefined;
        if (edit)
          return superseded(edit.seq, 'Addressed by later modification to the named file', [
            `file:${edit.path}`,
          ]);
        const overtaken = isEarlierTurn
          ? (ofTheFiles(state.verifications).find((v) => isAfterClaim(v, c) && isFullCodePass(v))
              ?.seq ??
            laterClaim((o) => o.kind === 'remaining')?.seq ??
            state.turns.find((t) => t.startedAt > c.ts && t.outcome === 'completed')?.endSeq)
          : undefined;
        return overtaken === undefined
          ? reported('Agent-reported remaining work')
          : superseded(overtaken, 'Superseded by subsequent turn activity');
      }
      case 'summary': {
        if (isEarlierTurn) {
          const paths = new Set(matchedRows.map((row) => row.path));
          const edit = editTimeline.find((e) => afterTurn(e) && paths.has(e.path));
          if (edit)
            return superseded(edit.seq, 'Cited file was modified again in a later turn', [
              `file:${edit.path}`,
            ]);
          const next =
            citedFiles.length === 0
              ? laterClaim((o) => o.turnId !== c.turnId && o.kind === 'summary')
              : undefined;
          if (next) return superseded(next.seq, 'Superseded by a later turn summary');
        }
        if (PAST_MOD_VERB.test(c.text) || SUMMARY_DONE_LEAD.test(c.text)) {
          const untouched = filterModifiedReferents(c.text, citedFiles).filter(
            (cf) =>
              matchReferentToFileRows(cf, state, fileRows).length === 0 && !changedByCommand(cf),
          );
          if (untouched.length > 0)
            return reported(`${NO_EDIT}of ${untouched.map(basename).join(', ')} was recorded`);
        }
        if (matchedRows.length > 0) return fromFiles();
        return reported(
          citedFiles.length > 0
            ? 'Summary prose without matching file changes'
            : 'Names no file, so it is not linked to an edit or a check',
        );
      }
      case 'question': {
        const next = isEarlierTurn ? state.turns.find((t) => t.startedAt > c.ts) : undefined;
        if (next)
          return superseded(next.startSeq, 'Answered or overtaken by a subsequent user turn');
        return reported('');
      }
      default:
        return reported('');
    }
  }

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
