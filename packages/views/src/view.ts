/**
 * Canonical typed comprehension views, bounded overlay/canvas limits, structural validation,
 * and snapshot-grounded evidence checking. Zero Node or LLM dependencies.
 */
import { hideEmails } from './clean.ts';
import { excludeReason } from './exclude.ts';
import { langOf, lex, MAX_TOKENS_PER_FILE, T, tok } from './lex.ts';
import {
  excluded,
  hasToken,
  isDerivablePercentage,
  isRoundedApproximation,
  isTestLikePath,
  MAX_CITATIONS,
  OVERLAID_SNAPSHOT_TAG,
  overlaySensitiveEntry,
  safeRelPath,
  scrubText,
} from './sanitize.ts';

export type Establishes = 'answer' | 'clarify' | 'not-established';
export type Field = 'lead' | 'detail';

export interface LookPath {
  path: string;
  startLine: number;
  endLine: number;
  why: string;
  sourceId?: string;
}

export interface SourceRef {
  path: string;
  startLine: number;
  endLine: number;
  quote?: string;
  found?: true;
  sourceId?: string;
  commit?: string;
  side?: 'after' | 'before';
}

export interface ReadRange {
  path: string;
  startLine: number;
  endLine: number;
  sourceId?: string;
}

export interface CheckIssue {
  kind: string;
  detail: string;
  path?: string;
  line?: number;
  sourceId?: string;
}

export interface CheckResult {
  ok: boolean;
  issues: CheckIssue[];
}

export interface CommitLoc {
  path: string;
  startLine: number;
  endLine: number;
  commit: string;
  side: 'after' | 'before';
}

export interface TimelineEvent {
  commit: string;
  date: string;
  label: string;
  release?: string;
  value?: string;
  loc: CommitLoc;
  active?: boolean;
}

export interface TimelineView {
  kind: 'timeline';
  subject: { label: string };
  events: TimelineEvent[];
  commit: string;
}

export interface ChangeHunk {
  before?: CommitLoc;
  after?: CommitLoc;
  removed: string[];
  added: string[];
}

export interface ChangeView {
  kind: 'change';
  commit: string;
  date: string;
  summary: string;
  release?: string;
  path: string;
  hunks: ChangeHunk[];
}

export const HISTORY_VIEW_LIMITS = {
  label: 120,
  value: 200,
  events: 7,
  hunks: 3,
  hunkLines: 8,
} as const;

export interface ViewSnapshotFileLike {
  readonly path?: string;
  readonly lines: number;
  readonly text: string;
}

export interface ViewSnapshotLike {
  readonly commit: string;
  readonly manifest: {
    readonly commit: string;
    readonly files: readonly {
      readonly path: string;
      readonly lines: number;
      readonly bytes?: number;
    }[];
  };
  read(path: string): ViewSnapshotFileLike | null;
  readonly baseSnapshot?: ViewSnapshotLike;
  readonly [OVERLAID_SNAPSHOT_TAG]?: boolean;
  fileState?(path: string): 'clean' | 'modified' | 'added' | 'deleted';
}

function isOverlaidSnapshot(s: ViewSnapshotLike): boolean {
  return (
    typeof s === 'object' &&
    s !== null &&
    s[OVERLAID_SNAPSHOT_TAG] === true &&
    typeof s.fileState === 'function'
  );
}

export interface Loc {
  path: string;
  startLine: number;
  endLine: number;
  /** Additive (contract v3, lead yes on deviation 1): which source the range is in. */
  sourceId?: string;
  /** Additive (unit 34, crossrepo-partb-plan.md): that source's commit; each source of a workspace has its own. */
  commit?: string;
}

export interface DeclaredValue {
  target: string;
  wording: string;
}

export interface ValueView {
  kind: 'value';
  value: string;
  where: Loc;
  quote?: string;
  ladder: { label: string; loc?: Loc; active?: boolean }[];
  /** Additive (engine 5y/5z): static declaration provenance; wording says "declared as", never "is". */
  declared?: DeclaredValue;
}
export interface ChainNode {
  id: string;
  label: string;
  plain?: string;
  loc: Loc;
}
/** Additive (unit 34): how an edge between two sources was found, exactly as the link index produced it. */
export interface ChainLink {
  kind: 'package' | 'http' | 'interface' | 'name' | 'bridge';
  evidence: 'resolved' | 'matched' | 'candidate';
  key: string;
  targets: number;
}
/** Additive (unit 54, crossrepo-unit-12.md): package-manifest export step proved against SymbolIndex. */
export interface ChainExport {
  name: string;
  entry: string;
}
export interface ChainView {
  kind: 'chain';
  nodes: ChainNode[];
  edges: { from: string; to: string; label: string; link?: ChainLink; export?: ChainExport }[];
  lit: string[];
  outcome: string;
  steps: string[][];
}
/**
 * Unit 33 (engine-callers-diff-plan.md, revision 2): how a callers list was found. `syntax` is read
 * from the code by the engine's index and is never complete; `complete` means every caller is
 * listed and none is open. Additive: the overlay ignores it until its own unit shows it.
 */
export interface CallersTier {
  backend: 'compiler' | 'syntax';
  complete: boolean;
  found: number;
  open: number;
}
export interface CallersView {
  kind: 'callers';
  target: { label: string; loc: Loc };
  groups: { path: string; sourceId?: string; callers: { label: string; loc: Loc }[] }[];
  commit: string;
  tier?: CallersTier;
}
export interface CandidatesView {
  kind: 'candidates';
  ask: string;
  candidates: { label: string; why?: string; loc?: Loc }[];
}
export interface ArchNode {
  id: string;
  label: string;
  role?: string;
  loc: Loc;
}
export interface ArchLayer {
  id: string;
  label: string;
  nodes: ArchNode[];
}
export interface ArchEdge {
  from: string;
  to: string;
  label?: string;
}
export interface ArchitectureView {
  kind: 'architecture';
  title?: string;
  layers: ArchLayer[];
  edges: ArchEdge[];
}
export interface MetricItem {
  label: string;
  value: number;
  detail?: string;
  loc?: Loc;
}
export interface MetricsView {
  kind: 'metrics';
  title: string;
  unit: string;
  total?: { value: number; unit: string };
  items: MetricItem[];
}
export interface ComparisonSide {
  summary: string;
  loc: Loc;
}
export interface ComparisonEntry {
  topic: string;
  active: ComparisonSide;
  reference: ComparisonSide;
  tradeoff: string;
}
export interface ComparisonView {
  kind: 'comparison';
  title?: string;
  activeLabel: string;
  referenceLabel: string;
  entries: ComparisonEntry[];
}
export interface GuidedTourStep {
  id: string;
  title: string;
  summary: string;
  role?: string;
  loc: Loc;
  evidenceRefs?: Loc[];
}
export interface GuidedTourView {
  kind: 'tour';
  title: string;
  commit: string;
  trustZone?: string;
  steps: GuidedTourStep[];
}
/** Additive `code` (lead yes on deviation 2): why there is no picture, as a code the room never sees. */
export type NoViewCode = 'not-established' | 'no-fact-base' | 'check-failed';
export interface NoView {
  kind: 'none';
  reason: string;
  code?: NoViewCode;
  fact?: { text: string; loc: Loc };
}
export type View =
  | ValueView
  | ChainView
  | CallersView
  | CandidatesView
  | ArchitectureView
  | MetricsView
  | ComparisonView
  | GuidedTourView
  | NoView
  | TimelineView
  | ChangeView;

export type ViewProfile = 'overlay' | 'canvas';

export interface ViewLimits {
  readonly label: number;
  readonly value: number;
  readonly text: number;
  readonly ladder: number;
  readonly chainMin: number;
  readonly chainMax: number;
  readonly edges: number;
  readonly stepsMin: number;
  readonly stepsMax: number;
  readonly callerGroups: number;
  readonly callersPerGroup: number;
  readonly candidatesMin: number;
  readonly candidatesMax: number;
  readonly archId: number;
  readonly archTitle: number;
  readonly archLabel: number;
  readonly archRole: number;
  readonly archEdgeLabel: number;
  readonly archLayersMin: number;
  readonly archLayersMax: number;
  readonly archNodesPerLayerMin: number;
  readonly archNodesPerLayerMax: number;
  readonly archTotalNodesMin: number;
  readonly archTotalNodesMax: number;
  readonly archEdgesMax: number;
  readonly metricsTitle: number;
  readonly metricsUnit: number;
  readonly metricsLabel: number;
  readonly metricsDetail: number;
  readonly metricsItemsMin: number;
  readonly metricsItemsMax: number;
  readonly metricsMaxValue: number;
  readonly comparisonTitle: number;
  readonly comparisonLabel: number;
  readonly comparisonSummary: number;
  readonly comparisonTradeoff: number;
  readonly comparisonEntriesMin: number;
  readonly comparisonEntriesMax: number;
  readonly tourTitle: number;
  readonly tourStepTitle: number;
  readonly tourSummary: number;
  readonly tourStepsMin: number;
  readonly tourStepsMax: number;
  readonly tourEvidenceMax: number;
}

/** Compact live-call overlay limits (`app/src/view.ts` `VIEW_LIMITS`), preserving strict wire compatibility. */
export const OVERLAY_VIEW_LIMITS = {
  label: 120,
  value: 200,
  text: 400,
  ladder: 5,
  chainMin: 2,
  chainMax: 7,
  edges: 12,
  stepsMin: 2,
  stepsMax: 4,
  callerGroups: 20,
  callersPerGroup: 30,
  candidatesMin: 2,
  candidatesMax: 6,
  archId: 40,
  archTitle: 120,
  archLabel: 80,
  archRole: 120,
  archEdgeLabel: 80,
  archLayersMin: 1,
  archLayersMax: 4,
  archNodesPerLayerMin: 1,
  archNodesPerLayerMax: 6,
  archTotalNodesMin: 2,
  archTotalNodesMax: 12,
  archEdgesMax: 20,
  metricsTitle: 120,
  metricsUnit: 32,
  metricsLabel: 80,
  metricsDetail: 120,
  metricsItemsMin: 2,
  metricsItemsMax: 12,
  metricsMaxValue: 1e12,
  comparisonTitle: 120,
  comparisonLabel: 80,
  comparisonSummary: 240,
  comparisonTradeoff: 240,
  comparisonEntriesMin: 1,
  comparisonEntriesMax: 8,
  tourTitle: 120,
  tourStepTitle: 100,
  tourSummary: 280,
  tourStepsMin: 1,
  tourStepsMax: 8,
  tourEvidenceMax: 4,
} as const satisfies ViewLimits;

/** Expanded bounded limits for full explorer, review, comparison, and guided tour canvas surfaces. */
export const CANVAS_VIEW_LIMITS = {
  label: 160,
  value: 240,
  text: 600,
  ladder: 12,
  chainMin: 2,
  chainMax: 32,
  edges: 64,
  stepsMin: 2,
  stepsMax: 12,
  callerGroups: 64,
  callersPerGroup: 100,
  candidatesMin: 2,
  candidatesMax: 24,
  archId: 64,
  archTitle: 160,
  archLabel: 120,
  archRole: 160,
  archEdgeLabel: 120,
  archLayersMin: 1,
  archLayersMax: 12,
  archNodesPerLayerMin: 1,
  archNodesPerLayerMax: 24,
  archTotalNodesMin: 2,
  archTotalNodesMax: 120,
  archEdgesMax: 200,
  metricsTitle: 160,
  metricsUnit: 32,
  metricsLabel: 120,
  metricsDetail: 200,
  metricsItemsMin: 2,
  metricsItemsMax: 40,
  metricsMaxValue: 1e12,
  comparisonTitle: 160,
  comparisonLabel: 120,
  comparisonSummary: 400,
  comparisonTradeoff: 400,
  comparisonEntriesMin: 1,
  comparisonEntriesMax: 24,
  tourTitle: 160,
  tourStepTitle: 120,
  tourSummary: 480,
  tourStepsMin: 1,
  tourStepsMax: 24,
  tourEvidenceMax: 8,
} as const satisfies ViewLimits;

/** Alias of `OVERLAY_VIEW_LIMITS` kept for strict wire compatibility across existing callers. */
export const VIEW_LIMITS = OVERLAY_VIEW_LIMITS;

export function viewLimitsFor(profile: ViewProfile = 'overlay'): ViewLimits {
  return profile === 'canvas' ? CANVAS_VIEW_LIMITS : OVERLAY_VIEW_LIMITS;
}
/** Stricter than the overlay: a value card points at one place, not a page. */
export const MAX_WHERE_LINES = 3;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u;
const NODE_ID = /^[A-Za-z0-9_-]{1,32}$/;
const ARCH_ID = /^[A-Za-z0-9_.:-]{1,40}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const SOURCE_ID = /^[0-9a-f]{16}$/;
const DECLARED_TARGET = /^[A-Za-z_$][\w$]{0,119}(?:\.[A-Za-z_$][\w$]{0,119}){0,5}$/;
const PROTO_SEGMENT = /^(?:__proto__|constructor|prototype)$/;
const MAX_LINE = 10_000_000;
const MAX_PATH = 1024;

class Bad extends Error {}
function need(cond: unknown, reason: string): asserts cond {
  if (!cond) throw new Bad(reason);
}

/** The overlay's `isSafeRelPath` (`app/src/contract.ts`). */
function safePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH) return false;
  if (p.startsWith('/') || p.startsWith('~') || p.includes('\\') || UNSAFE.test(p)) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** Re-exported from check.ts for view callers and tests. */
export { hasToken };

/** What one source of the answer offers as evidence: its snapshot and the ranges the answer cited or read. */
export interface EvidenceScope {
  sourceId: string;
  snapshot: ViewSnapshotLike;
  /** Read ranges and cited ranges of this answer. */
  ranges: readonly ReadRange[];
}

export interface ViewContext {
  /** The answer's evidence by source; `null` checks the shape and text only (the server's second check). */
  scopes: readonly EvidenceScope[] | null;
  /** The answer's outcome; absent in the server's second check. */
  establishes?: Establishes;
  /** Absolute folders that must never appear in any text (the server's scrub roots). */
  roots: readonly string[];
  /** The answer's lead: a value card shows a value the lead states (24bf, auditor-2 F4a). */
  lead?: string;
  /**
   * Unit 33: the engine's own proof of a callers view against its index (`proveCallers`), null when
   * it holds. Only the engine path sets it; without it a callers view with evidence is refused.
   */
  prove?: (v: CallersView) => string | null;
  /**
   * Unit 34: the links among the sources in scope (crossrepo `WorkspaceLinks`, already `within` the
   * scope's prefixes). Absent: no chain edge may cross sources.
   */
  links?: {
    between(
      kind: string,
      key: string,
      evidence: string,
      from: LinkRange,
      to: LinkRange,
    ): { targets: number } | null;
  };
  /** Unit 54 (crossrepo-unit-12.md): proves a manifest-to-declaration export edge against SymbolIndex. */
  proveExport?: (edge: {
    sourceId: string;
    commit: string;
    manifestDir: string;
    export: ChainExport;
    to: Loc;
  }) => boolean;
  /** Unit 34: the resolved scope's commit per source; a location naming a commit must name this one. */
  commits?: ReadonlyMap<string, string>;
  /** Exact verified counts from repo_stats / list_files / arch_map / session_activity for architecture and metrics views. */
  verifiedNumbers?: Iterable<string | number>;
  /** View limit profile (`overlay` by default for strict wire compatibility; `canvas` for explorer/review surfaces). */
  profile?: ViewProfile;
}

/** A range as the link index takes it (crossrepo `Range`). */
export interface LinkRange {
  sourceId: string;
  commit: string;
  path: string;
  startLine: number;
  endLine: number;
}
const LINK_KINDS = new Set(['package', 'http', 'interface', 'name', 'bridge']);
const LINK_EVIDENCE = new Set(['resolved', 'matched', 'candidate']);
const SHORT_COMMIT = /^[0-9a-f]{7,64}$/;

/** Node ids reachable from `starts` along `edges` (`starts` included). At most 12 edges, so a plain walk. */
function reachableFrom(
  starts: readonly string[],
  edges: readonly { from: string; to: string }[],
): Set<string> {
  const seen = new Set(starts);
  const todo = [...starts];
  while (todo.length > 0) {
    const id = todo.pop() as string;
    for (const e of edges)
      if (e.from === id && !seen.has(e.to)) {
        seen.add(e.to);
        todo.push(e.to);
      }
  }
  return seen;
}

/** Checks text like the overlay does, and refuses any absolute folder the service knows. */
function text(v: unknown, max: number, what: string, roots: readonly string[]): string {
  need(
    typeof v === 'string' && v.trim().length > 0 && v.length <= max && !UNSAFE.test(v),
    `${what}: bad text`,
  );
  need(scrubText(v as string, roots, max) === v, `${what}: names a folder on disk`);
  return v as string;
}

class Lines {
  private readonly cache = new Map<string, string[] | null>();
  readonly ctx: ViewContext;
  constructor(ctx: ViewContext) {
    this.ctx = ctx;
  }

  scope(sourceId: string | undefined): EvidenceScope {
    const scopes = this.ctx.scopes ?? [];
    if (sourceId === undefined) {
      need(scopes.length === 1, 'location: no source named');
      return scopes[0] as EvidenceScope;
    }
    const s = scopes.find((x) => x.sourceId === sourceId);
    need(s, 'location: source not in scope');
    return s;
  }

  /** The text of a location's lines, after checking it lies in the snapshot and inside one range this answer cited or read. */
  of(loc: Loc, what: string): string[] | null {
    if (this.ctx.scopes === null) return null;
    const scope = this.scope(loc.sourceId);
    const key = `${scope.sourceId}\0${loc.path}`;
    let all = this.cache.get(key);
    if (all === undefined) {
      const file = scope.snapshot.read(loc.path);
      all = file ? file.text.split('\n') : null;
      this.cache.set(key, all);
    }
    need(all, `${what}: not a file of the snapshot`);
    need(loc.endLine <= all.length, `${what}: past the end of the file`);
    need(
      scope.ranges.some(
        (r) => r.path === loc.path && r.startLine <= loc.startLine && loc.endLine <= r.endLine,
      ),
      `${what}: not in lines the answer cited or read`,
    );
    // Unit 24b2 (lane audit after auditor 24a F1): every evidence check is bounded. A location spans
    // at most MAX_LOC_LINES lines, none longer than MAX_CARD_LINE characters; past that the view is refused.
    need(loc.endLine - loc.startLine < MAX_LOC_LINES, `${what}: more than ${MAX_LOC_LINES} lines`);
    const text = all.slice(loc.startLine - 1, loc.endLine);
    need(
      text.every((l) => l.length <= MAX_CARD_LINE),
      `${what}: a line too long to check`,
    );
    return text;
  }
}

function loc(v: unknown, what: string, lines: Lines): { loc: Loc; text: string[] | null } {
  need(typeof v === 'object' && v !== null && !Array.isArray(v), `${what}: no location`);
  const o = v as Record<string, unknown>;
  need(safePath(o.path), `${what}: unsafe path`);
  const s = o.startLine;
  const e = o.endLine;
  need(
    Number.isInteger(s) &&
      Number.isInteger(e) &&
      (s as number) >= 1 &&
      (e as number) >= (s as number) &&
      (e as number) <= MAX_LINE,
    `${what}: bad lines`,
  );
  need(
    o.sourceId === undefined || (typeof o.sourceId === 'string' && SOURCE_ID.test(o.sourceId)),
    `${what}: bad sourceId`,
  );
  // Unit 34: a location may name its source's commit, and it must be the scope's (another commit is not this answer's evidence).
  need(
    o.commit === undefined || (typeof o.commit === 'string' && SHORT_COMMIT.test(o.commit)),
    `${what}: bad commit`,
  );
  const commits = lines.ctx.commits;
  need(
    o.commit === undefined ||
      commits === undefined ||
      commits.get(o.sourceId as string) === o.commit,
    `${what}: not the scope's commit`,
  );
  // Units 33f and 33g (auditor-2 F1, then F3 on 33f): with evidence, a named commit is the commit the lines
  // are read at, the snapshot's; when `commits` is given its entry for that source must be the same commit.
  if (o.commit !== undefined && lines.ctx.scopes !== null) {
    const scope = lines.scope(o.sourceId as string | undefined);
    need(o.commit === scope.snapshot.commit, `${what}: not the commit of the answer`);
    need(
      commits === undefined || commits.get(scope.sourceId) === scope.snapshot.commit,
      `${what}: the scope's commit is not the one read`,
    );
  }
  const out: Loc = { path: o.path as string, startLine: s as number, endLine: e as number };
  if (o.sourceId !== undefined) out.sourceId = o.sourceId as string;
  if (o.commit !== undefined) out.commit = o.commit as string;
  return { loc: out, text: lines.of(out, what) };
}

/** Verifies a location against snapshot/read ranges AND path hygiene (not excluded, not sensitive, scrubbed). */
function resolveLoc(
  v: unknown,
  what: string,
  lines: Lines,
  roots: readonly string[],
): { loc: Loc; text: string[] | null } {
  const res = loc(v, what, lines);
  const p = res.loc.path;
  need(
    safeRelPath(p) === p &&
      excludeReason(p) === null &&
      !excluded(p) &&
      !overlaySensitiveEntry(p) &&
      scrubText(p, roots, MAX_PATH) === p,
    `${what}: excluded or sensitive path`,
  );
  return res;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Identifiers of 3 or more characters in a label, the part of it that must come from the code. */
// Token validation runs through `codeTies`.

/**
 * 24bf (auditor-2 F4c): what ties a label to the code is a code-shaped name (an inner capital, an
 * underscore, a dollar, a dot or a call) or a backticked span, written in the element's own lines;
 * a plain word that any comment holds does not.
 */
function codeTies(label: string): string[] {
  const out: string[] = [];
  for (const m of label.matchAll(/`([^`]{1,120})`/g)) out.push((m[1] as string).trim());
  for (const m of label.matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\(\))?/g)) {
    const w = m[0];
    if (/[a-z][A-Z]|_|\$|\.|\(\)$/.test(w)) out.push(w.replace(/\(\)$/, ''));
  }
  return out.filter((x) => x.length >= 3);
}
function tied(label: string, lines: readonly string[]): boolean {
  return codeTies(label).some((tie) =>
    lines.some((l) => (/[^\w$]/.test(tie) ? l.includes(tie) : hasToken(l, tie))),
  );
}
function matchesLocFile(label: string, path: string): boolean {
  const base = path.split('/').at(-1) ?? '';
  if (base.length < 3 || !base.includes('.')) return false;
  const match = (s: string): boolean =>
    new RegExp(`(?<![\\w./-])${escapeRe(s)}(?![\\w-])`).test(label);
  return match(path) || match(base);
}
function pascalTied(label: string, lines: readonly string[]): boolean {
  for (const m of label.matchAll(/\b[A-Z][a-z][A-Za-z0-9_$]{1,}\b/g)) {
    if (lines.some((l) => hasToken(l, m[0]))) return true;
  }
  return false;
}
/** 24bf (auditor-2 F4b): every number and every backticked span a text claims is written in these lines. */
/**
 * 24bg and 24bh (auditor-2 F1 on 24bf, F1 and F2 on 24bg): a label's numbers are its digit runs
 * wherever they stand (`9999ms`, `x9999`, `$9999`, `3e9999`), with a decimal part, and with a comma only
 * in the thousands form (`50,000`), as the answer check takes them; the code's numbers are its digit
 * runs without commas (in code a comma separates values: `[10,20,30]` is three numbers). Compared by
 * their digits (`50,000`, `50_000` and `50000` are one number).
 */
const LABEL_DIGITS = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d[\d_]*(?:\.\d+)?/g;
const CODE_DIGITS = /\d[\d_]*(?:\.\d+)?/g;
function claimsHold(text: string, lines: readonly string[]): boolean {
  const numbers = new Set(lines.flatMap((l) => (l.match(CODE_DIGITS) ?? []).map(canonical)));
  for (const n of text.match(LABEL_DIGITS) ?? []) if (!numbers.has(canonical(n))) return false;
  for (const m of text.matchAll(/`([^`]{1,120})`/g)) {
    const span = (m[1] as string).trim();
    if (span.length > 0 && !lines.some((l) => l.includes(span))) return false;
  }
  return true;
}

function normalizeVerifiedNumbers(nums: Iterable<string | number> | undefined): Set<string> {
  const out = new Set<string>();
  if (!nums) return out;
  for (const item of nums) {
    if (typeof item === 'number') {
      if (Number.isFinite(item) && item >= 0) {
        out.add(String(item));
      }
    } else if (typeof item === 'string') {
      for (const m of item.match(LABEL_DIGITS) ?? []) {
        const c = canonical(m);
        out.add(c);
        const num = Number(c);
        if (Number.isFinite(num) && num >= 0) out.add(String(num));
      }
    }
  }
  return out;
}

const WHOLE_NUM_OR_WORD = /0[xXbBoO][0-9a-fA-F_]+|[A-Za-z_$][\w$]*|\d[\d_]*(?:\.\d+)?/g;

function extractWholeCodeNumbers(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(WHOLE_NUM_OR_WORD)) {
    const tok = m[0];
    if (tok.charCodeAt(0) < 48 || tok.charCodeAt(0) > 57) continue;
    if (
      tok.length > 1 &&
      (tok[1] === 'x' ||
        tok[1] === 'X' ||
        tok[1] === 'b' ||
        tok[1] === 'B' ||
        tok[1] === 'o' ||
        tok[1] === 'O')
    )
      continue;
    const idx = m.index ?? 0;
    const prev = idx > 0 ? (line[idx - 1] ?? '') : '';
    const next = line[idx + tok.length] ?? '';
    if (/[\w.$]/.test(prev) || /[\w$]/.test(next)) continue;
    if (next === '.' && /\d/.test(line[idx + tok.length + 1] ?? '')) continue;
    out.push(canonical(tok));
  }
  return out;
}

function collectScopeNumbers(scopes: readonly EvidenceScope[]): Set<string> {
  const out = new Set<string>();
  let scanned = 0;
  for (const sc of scopes) {
    const cache = new Map<string, string[] | null>();
    for (const r of sc.ranges) {
      if (isTestLikePath(r.path) || excludeReason(r.path) !== null || overlaySensitiveEntry(r.path))
        continue;
      let all = cache.get(r.path);
      if (all === undefined) {
        const file = sc.snapshot.read(r.path);
        all = file && file.text.length <= MAX_SCAN_CHARS ? file.text.split('\n') : null;
        cache.set(r.path, all);
      }
      if (!all) continue;
      const end = Math.min(r.endLine, all.length);
      for (let n = Math.max(1, r.startLine); n <= end; n++) {
        if (++scanned > MAX_CARD_LINES) return out;
        const line = all[n - 1] as string;
        if (line.length > MAX_CARD_LINE) continue;
        for (const c of extractWholeCodeNumbers(line)) {
          out.add(c);
          const num = Number(c);
          if (Number.isFinite(num) && num >= 0) out.add(String(num));
        }
      }
    }
  }
  return out;
}

interface DiagramClaimsOptions {
  allowRounded?: boolean;
  allowDerivedPct?: boolean;
  extraPool?: Iterable<number>;
  /** Percentages explicitly derived for a metric item/title; valid only when followed immediately by `%`. */
  allowedPcts?: ReadonlySet<string>;
}

function buildDiagramPool(
  allowedNums: ReadonlySet<string>,
  codeNums: ReadonlySet<string>,
  extraPool?: Iterable<number>,
): Set<number> {
  const pool = new Set<number>();
  const addNum = (n: number): void => {
    if (pool.size >= 256) return;
    if (Number.isSafeInteger(n) && n >= 0 && n <= 999_999_999_999_999) pool.add(n);
  };
  const addStr = (raw: string): void => {
    if (pool.size >= 256 || raw.includes('.')) return;
    addNum(Number(raw));
  };
  if (extraPool) {
    for (const n of extraPool) addNum(n);
  }
  for (const s of allowedNums) addStr(s);
  for (const s of codeNums) addStr(s);
  return pool;
}

function diagramClaimsHold(
  s: string,
  codeLines: readonly string[],
  allowedNums: ReadonlySet<string>,
  paths: readonly string[] = [],
  options: DiagramClaimsOptions = {},
): boolean {
  const codeNums = new Set(codeLines.flatMap(extractWholeCodeNumbers));
  let pool: Set<number> | null = null;
  const getPool = (): Set<number> =>
    (pool ??= buildDiagramPool(allowedNums, codeNums, options.extraPool));

  for (const m of s.matchAll(LABEL_DIGITS)) {
    const n = m[0];
    const idx = m.index ?? 0;
    const end = idx + n.length;
    const prev = idx > 0 ? (s[idx - 1] ?? '') : '';
    const after = s[end] ?? '';
    const afterNext = s[end + 1] ?? '';
    const c = canonical(n);
    const num = Number(c);

    // Compact magnitude shorthand (e.g. `140k`, `1.4k`, `1.5M`) must always be verified against the pool.
    if ((after === 'k' || after === 'K' || after === 'M') && !/[\w$]/.test(afterNext)) {
      if (prev === '-') return false;
      if (
        !options.allowRounded ||
        !isRoundedApproximation(s.slice(idx, end + 1), s.slice(0, idx), getPool())
      ) {
        return false;
      }
      continue;
    }

    // Percentages (e.g. `79%`, `78.7%`, `88%`) must either match an exact allowed number or derive from verified counts.
    if (after === '%' && !/[\w$]/.test(afterNext)) {
      if (prev === '-') return false;
      if (
        codeNums.has(c) ||
        allowedNums.has(c) ||
        (Number.isFinite(num) && allowedNums.has(String(num))) ||
        options.allowedPcts?.has(c) ||
        (Number.isFinite(num) && options.allowedPcts?.has(String(num)))
      ) {
        continue;
      }
      if (options.allowDerivedPct && isDerivablePercentage(`${n}%`, getPool())) {
        continue;
      }
      return false;
    }

    // Reject space-separated percentages (`99.9 %` or `99 percent`) from slipping past as small/bare numbers.
    if (/^[ \t]*%/.test(s.slice(end))) {
      return false;
    }

    if (!n.includes('.') && Number.isFinite(num) && num <= 9 && prev !== '-') continue;
    if (
      codeNums.has(c) ||
      allowedNums.has(c) ||
      (Number.isFinite(num) && allowedNums.has(String(num)))
    ) {
      continue;
    }
    if (
      prev !== '-' &&
      options.allowRounded &&
      isRoundedApproximation(n, s.slice(0, idx), getPool())
    ) {
      continue;
    }
    return false;
  }
  for (const m of s.matchAll(/`([^`]{1,120})`/g)) {
    const span = (m[1] as string).trim();
    if (span.length === 0) continue;
    const inLines = codeLines.some((l) => l.includes(span));
    const inPath = paths.some((p) => p === span || p.endsWith(`/${span}`));
    if (!inLines && !inPath) return false;
  }
  return true;
}

/** The checked view, or the reason it is refused. */
export function checkView(
  v: unknown,
  ctx: ViewContext,
): { ok: true; view: View } | { ok: false; reason: string } {
  try {
    return { ok: true, view: build(v, ctx) };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, reason: e.message };
    throw e;
  }
}

function build(v: unknown, ctx: ViewContext): View {
  need(typeof v === 'object' && v !== null && !Array.isArray(v), 'not an object');
  const o = v as Record<string, unknown>;
  const limits = viewLimitsFor(ctx.profile);
  const archIdRe = ctx.profile === 'canvas' ? /^[A-Za-z0-9_.:/-]{1,64}$/ : ARCH_ID;
  const lines = new Lines(ctx);
  const t = (x: unknown, max: number, what: string): string => text(x, max, what, ctx.roots);
  const list = (x: unknown, min: number, max: number, what: string): unknown[] => {
    need(Array.isArray(x) && x.length >= min && x.length <= max, `${what}: needs ${min} to ${max}`);
    return x as unknown[];
  };
  switch (o.kind) {
    case 'value': {
      need(
        ctx.establishes === undefined || ctx.establishes === 'answer',
        'value: only for an answer',
      );
      const value = t(o.value, limits.value, 'value');
      const where = loc(o.where, 'where', lines);
      need(where.loc.endLine - where.loc.startLine < MAX_WHERE_LINES, 'where: more than 3 lines');
      need(!isTestLikePath(where.loc.path), 'where: a test file does not set a value');
      need(
        where.text === null || where.text.some((l) => hasToken(l, value)),
        'value: not written in its lines',
      );
      need(
        ctx.lead === undefined ||
          hasToken(ctx.lead, value) ||
          (/^\d/.test(value) &&
            (ctx.lead.match(PROSE_NUMBER) ?? []).map(canonical).includes(canonical(value))),
        'value: not the value the answer states',
      );
      const ladder = list(o.ladder, 0, limits.ladder, 'ladder').map((r, i) => {
        need(typeof r === 'object' && r !== null, 'ladder: bad rung');
        const rung = r as Record<string, unknown>;
        need(rung.active === undefined || typeof rung.active === 'boolean', 'ladder: bad active');
        const label = t(rung.label, limits.label, `rung ${i}`);
        // Stricter than the overlay: every rung is a place in the code, and its label names something there.
        const at = loc(rung.loc, `rung ${i}`, lines);
        need(!isTestLikePath(at.loc.path), `rung ${i}: a test file does not override a value`);
        need(
          at.text === null || tied(label, at.text),
          `rung ${i}: label names nothing of the code in its lines`,
        );
        need(
          at.text === null || claimsHold(label, at.text),
          `rung ${i}: a number or code in the label is not in its lines`,
        );
        const out: ValueView['ladder'][number] = { label, loc: at.loc };
        if (rung.active === true) out.active = true;
        return out;
      });
      need(ladder.filter((r) => r.active).length <= 1, 'ladder: more than one rung lit');
      const view: ValueView = { kind: 'value', value, where: where.loc, ladder };
      if (o.quote !== undefined) {
        const quote = t(o.quote, limits.text, 'quote');
        need(
          where.text === null || where.text.some((l) => l.trim() === quote),
          'quote: not a line of where',
        );
        view.quote = quote;
      }
      if (o.declared !== undefined) {
        need(isObj(o.declared), 'declared: bad');
        const d = o.declared as Obj;
        const target = t(d.target, limits.label, 'declared target');
        const wording = t(d.wording, limits.label, 'declared wording');
        need(
          DECLARED_TARGET.test(target) && !target.split('.').some((seg) => PROTO_SEGMENT.test(seg)),
          'declared: bad target',
        );
        need(!value.includes('`'), 'declared: value contains backtick');
        const leaf = target.split('.').pop() as string;
        need(
          where.text === null || where.text.some((l) => hasToken(l, leaf)),
          'declared: target not written in where',
        );
        need(
          wording === `\`${target}\` declared as \`${value}\``,
          'declared: wording must be "`<target>` declared as `<value>`"',
        );
        for (let i = 0; i < ladder.length; i++) {
          const r = ladder[i] as ValueView['ladder'][number];
          need((r.label.match(/`/g)?.length ?? 0) % 2 === 0, `rung ${i}: unbalanced backticks`);
          need(
            !/\bis\b/i.test(r.label.replace(/`[^`]*`/g, ' ')),
            `rung ${i}: wording must not say "is"`,
          );
        }
        view.declared = { target, wording };
      }
      return view;
    }
    case 'chain': {
      // 24bf (auditor-2 F2): a flow of steps only under an answer, never under not-established or clarify.
      need(
        ctx.establishes === undefined || ctx.establishes === 'answer',
        'chain: only for an answer',
      );
      const nodes = list(o.nodes, limits.chainMin, limits.chainMax, 'chain').map((n, i) => {
        need(typeof n === 'object' && n !== null, 'chain: bad node');
        const node = n as Record<string, unknown>;
        need(typeof node.id === 'string' && NODE_ID.test(node.id), `node ${i}: bad id`);
        const label = t(node.label, limits.label, `node ${i}`);
        const at = loc(node.loc, `node ${i}`, lines);
        const shortCodeId = /^`([A-Za-z_$][\w$]?)`$/.exec(label)?.[1];
        need(
          at.text === null || claimsHold(label, at.text),
          `node ${i}: a number or code in the label is not in its lines`,
        );
        const out: ChainNode & { text: string[] | null; shortCodeId: string | undefined } = {
          id: node.id as string,
          label,
          loc: at.loc,
          text: at.text,
          shortCodeId,
        };
        if (node.plain !== undefined) {
          out.plain = t(node.plain, limits.label, `node ${i} plain`);
          need(
            at.text === null || claimsHold(out.plain, at.text),
            `node ${i}: a number or code in the plain line is not in its lines`,
          );
        }
        return out;
      });
      const byId = new Map(nodes.map((n) => [n.id, n]));
      need(byId.size === nodes.length, 'chain: duplicate node id');
      const edges = list(o.edges, 0, limits.edges, 'edges').map((e, i) => {
        need(typeof e === 'object' && e !== null, 'edges: bad edge');
        const edge = e as Record<string, unknown>;
        const from = byId.get(edge.from as string);
        const to = byId.get(edge.to as string);
        need(from && to, `edge ${i}: unknown node`);
        const label = t(edge.label, limits.label, `edge ${i}`);
        const crosses = (from.loc.sourceId ?? '') !== (to.loc.sourceId ?? '');
        const exp = edge.export;
        if (exp !== undefined) {
          need(edge.link === undefined, `edge ${i}: cannot carry both link and export`);
          need(!crosses, `edge ${i}: export crosses sources`);
          need(
            from.loc.path === 'package.json' || from.loc.path.endsWith('/package.json'),
            `edge ${i}: export must leave package.json`,
          );
          need(
            isObj(exp) &&
              safePath(exp.entry) &&
              safeRelPath(exp.entry) === exp.entry &&
              excludeReason(exp.entry) === null &&
              !excluded(exp.entry) &&
              !overlaySensitiveEntry(exp.entry) &&
              scrubText(exp.entry, ctx.roots, MAX_PATH) === exp.entry,
            `edge ${i}: bad export entry`,
          );
          need(
            typeof exp.name === 'string' &&
              exp.name.length >= 1 &&
              exp.name.length <= 110 &&
              !UNSAFE.test(exp.name) &&
              !/[\s`"'\\]/.test(exp.name),
            `edge ${i}: bad export name`,
          );
          need(label === `exports ${exp.name}`, `edge ${i}: bad export label`);
          if (ctx.scopes !== null) {
            const scope = lines.scope(from.loc.sourceId);
            const toScope = lines.scope(to.loc.sourceId);
            need(scope.sourceId === toScope.sourceId, `edge ${i}: export crosses sources`);
            const commit = scope.snapshot.commit;
            need(
              ctx.commits === undefined || ctx.commits.get(scope.sourceId) === commit,
              `edge ${i}: not the scope's commit`,
            );
            need(
              (from.loc.commit === undefined || from.loc.commit === commit) &&
                (to.loc.commit === undefined || to.loc.commit === commit),
              `edge ${i}: not the commit of the answer`,
            );
            const manifestDir =
              from.loc.path === 'package.json'
                ? ''
                : from.loc.path.slice(0, -'/package.json'.length);
            let proved = false;
            if (ctx.proveExport !== undefined) {
              try {
                proved = ctx.proveExport({
                  sourceId: scope.sourceId,
                  commit,
                  manifestDir,
                  export: { name: exp.name, entry: exp.entry },
                  to: to.loc,
                });
              } catch {
                proved = false;
              }
            }
            need(proved, `edge ${i}: export is not proved by the symbol index`);
          }
          return { from: from.id, to: to.id, label, export: { name: exp.name, entry: exp.entry } };
        }
        const call = /^([A-Za-z_$][\w$]*)(?:\(\))?$/.exec(label.trim());
        const fromText = from.text;
        const toText = to.text;
        if (fromText === null || toText === null) {
          // The server's second check: shape only.
        } else if (call && /\(\)$/.test(label.trim())) {
          // A call: called in the from node's lines and named in the to node's lines.
          const name = call[1] as string;
          need(
            fromText.some((l) => new RegExp(`(?<![\\w$])${escapeRe(name)}\\s*\\(`).test(l)),
            `edge ${i}: ${name} is not called in its from node`,
          );
          need(
            toText.some((l) => hasToken(l, name)),
            `edge ${i}: ${name} is not in its to node`,
          );
        } else if (edge.link !== undefined) {
          need(
            tied(label, fromText),
            `edge ${i}: label names nothing of the code in its from node`,
          );
          need(
            claimsHold(label, fromText),
            `edge ${i}: a number or code in the label is not in its from node`,
          );
        } else {
          const edgeLines = [...fromText, ...toText];
          need(
            claimsHold(label, edgeLines),
            `edge ${i}: a number or code in the label is not in its nodes`,
          );
          const hasCodeCue = label.includes('`') || codeTies(label).length > 0;
          if (hasCodeCue) {
            need(
              tied(label, fromText) || tied(label, toText),
              `edge ${i}: label names nothing of the code in its nodes`,
            );
          } else {
            need(label.length <= 80, `edge ${i}: label names nothing of the code in its from node`);
          }
        }
        // Unit 34 (crossrepo-partb-plan.md section 3): an edge between two sources rests on a link the
        // index produced, of the same kind, key and class, with the index's own target count.
        const link = edge.link;
        need(!crosses || link !== undefined, `edge ${i}: crosses sources without a link`);
        if (link === undefined)
          return { from: from.id, to: to.id, label } as ChainView['edges'][number];
        need(crosses, `edge ${i}: a link inside one source`);
        need(isObj(link), `edge ${i}: bad link`);
        need(
          LINK_KINDS.has(link.kind as string) && LINK_EVIDENCE.has(link.evidence as string),
          `edge ${i}: bad link`,
        );
        need(
          typeof link.key === 'string' &&
            link.key.length > 0 &&
            link.key.length <= 200 &&
            !UNSAFE.test(link.key),
          `edge ${i}: bad link key`,
        );
        need(
          Number.isInteger(link.targets) &&
            (link.targets as number) >= 1 &&
            (link.targets as number) <= 1_000,
          `edge ${i}: bad link targets`,
        );
        if (ctx.scopes !== null) {
          const range = (n: { loc: Loc }): LinkRange => ({
            sourceId: n.loc.sourceId as string,
            commit: ctx.commits?.get(n.loc.sourceId as string) ?? '',
            path: n.loc.path,
            startLine: n.loc.startLine,
            endLine: n.loc.endLine,
          });
          const found =
            ctx.links?.between(
              link.kind as string,
              link.key as string,
              link.evidence as string,
              range(from),
              range(to),
            ) ?? null;
          need(found !== null, `edge ${i}: the link index has no such link`);
          need(
            found.targets === link.targets,
            `edge ${i}: the link's target count is not the index's`,
          );
        }
        return {
          from: from.id,
          to: to.id,
          label,
          link: {
            kind: link.kind,
            evidence: link.evidence,
            key: link.key,
            targets: link.targets,
          } as ChainLink,
        };
      });
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i] as (typeof nodes)[number];
        if (
          n.text === null ||
          tied(n.label, n.text) ||
          matchesLocFile(n.label, n.loc.path) ||
          pascalTied(n.label, n.text)
        )
          continue;
        const shortId = n.shortCodeId;
        const justified =
          shortId !== undefined &&
          n.text.some((l) => hasToken(l, shortId)) &&
          edges.some(
            (e) =>
              (e.export !== undefined &&
                e.to === n.id &&
                (e.export.name === shortId ||
                  new RegExp(
                    `\\b(?:function|const|let|var|class|type|interface|enum|def|fn)\\s+${escapeRe(shortId)}\\b`,
                  ).test((n.text ?? []).join('\n')))) ||
              (e.export === undefined &&
                e.link === undefined &&
                e.to === n.id &&
                e.label.trim() === `${shortId}()`),
          );
        need(justified, `node ${i}: label names nothing of the code in its lines`);
      }
      const lit = list(o.lit, 0, limits.chainMax, 'lit');
      need(
        lit.every((id) => byId.has(id as string)),
        'lit: unknown node',
      );
      // Unit 34: a candidate hop is never lit, and nothing reached through one is lit or the outcome,
      // under any outcome of the answer (auditor-3 remark 2 on crossrepo unit 3).
      const afterCandidate = reachableFrom(
        edges.filter((e) => e.link?.evidence === 'candidate').map((e) => e.to),
        edges,
      );
      need(
        lit.every((id) => !afterCandidate.has(id as string)),
        'lit: a node after a candidate hop is lit',
      );
      need(!afterCandidate.has(o.outcome as string), 'outcome: rests on a candidate hop');
      need(byId.has(o.outcome as string), 'outcome: unknown node');
      const steps = list(o.steps, limits.stepsMin, limits.stepsMax, 'steps').map((g) => {
        need(Array.isArray(g) && g.length > 0, 'steps: empty step');
        return (g as unknown[]).map((id) => {
          need(byId.has(id as string), 'steps: unknown node');
          return id as string;
        });
      });
      const shown = steps.flat();
      need(
        shown.length === byId.size && new Set(shown).size === byId.size,
        'steps: must show every node exactly once',
      );
      return {
        kind: 'chain',
        nodes: nodes.map(({ text: _t, shortCodeId: _s, ...n }) => n),
        edges,
        lit: lit as string[],
        outcome: o.outcome as string,
        steps,
      };
    }
    case 'candidates': {
      need(
        ctx.establishes === undefined || ctx.establishes === 'clarify',
        'candidates: only for a clarification',
      );
      // 24bf (auditor-2 F4b): numbers and code in a row are written in its own lines (none without a
      // location), and those in the question back are written in some row's lines.
      const evidence = ctx.scopes !== null;
      const seen: string[] = [];
      const candidates = list(
        o.candidates,
        limits.candidatesMin,
        limits.candidatesMax,
        'candidates',
      ).map((c, i) => {
        need(typeof c === 'object' && c !== null, 'candidates: bad row');
        const row = c as Record<string, unknown>;
        const out: CandidatesView['candidates'][number] = {
          label: t(row.label, limits.label, `candidate ${i}`),
        };
        if (row.why !== undefined) out.why = t(row.why, limits.label, `candidate ${i} why`);
        let rowLines: string[] = [];
        if (row.loc !== undefined) {
          const at = loc(row.loc, `candidate ${i}`, lines);
          out.loc = at.loc;
          rowLines = at.text ?? [];
        }
        seen.push(...rowLines);
        need(
          !evidence || (claimsHold(out.label, rowLines) && claimsHold(out.why ?? '', rowLines)),
          `candidate ${i}: a number or code is not in its lines`,
        );
        return out;
      });
      const ask = t(o.ask, limits.label * 2, 'ask');
      need(
        !evidence || claimsHold(ask, seen),
        "ask: a number or code is not in the candidates' lines",
      );
      return { kind: 'candidates', ask, candidates };
    }
    case 'architecture': {
      need(
        ctx.establishes === undefined || ctx.establishes === 'answer',
        'architecture: only for an answer',
      );
      const evidence = ctx.scopes !== null;
      const verifiedNums = normalizeVerifiedNumbers(ctx.verifiedNumbers);
      const title =
        o.title === undefined ? undefined : t(o.title, limits.archTitle, 'architecture title');
      const layerIds = new Set<string>();
      const nodeById = new Map<string, ArchNode & { text: string[] | null }>();
      const allLines: string[] = [];
      const allPaths: string[] = [];
      const layers: ArchLayer[] = list(
        o.layers,
        limits.archLayersMin,
        limits.archLayersMax,
        'architecture layers',
      ).map((rawLayer, li) => {
        need(isObj(rawLayer), `layer ${li}: bad layer`);
        need(typeof rawLayer.id === 'string' && archIdRe.test(rawLayer.id), `layer ${li}: bad id`);
        need(!layerIds.has(rawLayer.id), `layer ${li}: duplicate layer id`);
        layerIds.add(rawLayer.id);
        const layerLabel = t(rawLayer.label, limits.archLabel, `layer ${li}`);
        const layerLines: string[] = [];
        const layerPaths: string[] = [];
        const nodes: ArchNode[] = list(
          rawLayer.nodes,
          limits.archNodesPerLayerMin,
          limits.archNodesPerLayerMax,
          `layer ${li} nodes`,
        ).map((rawNode, ni) => {
          need(isObj(rawNode), `layer ${li} node ${ni}: bad node`);
          need(
            typeof rawNode.id === 'string' && archIdRe.test(rawNode.id),
            `layer ${li} node ${ni}: bad id`,
          );
          need(!nodeById.has(rawNode.id), `layer ${li} node ${ni}: duplicate node id`);
          const label = t(rawNode.label, limits.archLabel, `layer ${li} node ${ni}`);
          const role =
            rawNode.role === undefined
              ? undefined
              : t(rawNode.role, limits.archRole, `layer ${li} node ${ni} role`);
          const at = resolveLoc(rawNode.loc, `layer ${li} node ${ni}`, lines, ctx.roots);
          const nodeCodeLines = at.text !== null && !isTestLikePath(at.loc.path) ? at.text : [];
          if (evidence && at.text !== null) {
            need(
              diagramClaimsHold(label, nodeCodeLines, verifiedNums, [at.loc.path], {
                allowRounded: true,
                allowDerivedPct: true,
              }),
              `layer ${li} node ${ni}: a number or code in the label is not in its lines`,
            );
            if (role !== undefined) {
              need(
                diagramClaimsHold(role, nodeCodeLines, verifiedNums, [at.loc.path], {
                  allowRounded: true,
                  allowDerivedPct: true,
                }),
                `layer ${li} node ${ni}: a number or code in the role is not in its lines`,
              );
            }
            layerLines.push(...nodeCodeLines);
            allLines.push(...nodeCodeLines);
          }
          layerPaths.push(at.loc.path);
          allPaths.push(at.loc.path);
          const out: ArchNode = {
            id: rawNode.id,
            label,
            ...(role !== undefined ? { role } : {}),
            loc: at.loc,
          };
          nodeById.set(out.id, { ...out, text: at.text !== null ? nodeCodeLines : null });
          return out;
        });
        if (evidence) {
          need(
            diagramClaimsHold(layerLabel, layerLines, verifiedNums, layerPaths, {
              allowRounded: true,
              allowDerivedPct: true,
            }),
            `layer ${li}: a number or code in the label is not in its nodes`,
          );
        }
        return { id: rawLayer.id, label: layerLabel, nodes };
      });
      need(
        nodeById.size >= limits.archTotalNodesMin && nodeById.size <= limits.archTotalNodesMax,
        `architecture: needs ${limits.archTotalNodesMin} to ${limits.archTotalNodesMax} total nodes`,
      );
      if (evidence && title !== undefined) {
        need(
          diagramClaimsHold(title, allLines, verifiedNums, allPaths, {
            allowRounded: true,
            allowDerivedPct: true,
          }),
          'architecture title: a number or code in the title is not in its nodes',
        );
      }
      const seenEdges = new Set<string>();
      const edges: ArchEdge[] = [];
      for (const [ei, rawEdge] of list(
        o.edges,
        0,
        limits.archEdgesMax,
        'architecture edges',
      ).entries()) {
        need(isObj(rawEdge), `edge ${ei}: bad edge`);
        const from = nodeById.get(rawEdge.from as string);
        const to = nodeById.get(rawEdge.to as string);
        need(from && to, `edge ${ei}: unknown node`);
        need(from.id !== to.id, `edge ${ei}: self loop`);
        const label =
          rawEdge.label === undefined
            ? undefined
            : t(rawEdge.label, limits.archEdgeLabel, `edge ${ei}`);
        if (evidence && label !== undefined) {
          const edgeLines = [...(from.text ?? []), ...(to.text ?? [])];
          need(
            diagramClaimsHold(label, edgeLines, verifiedNums, [from.loc.path, to.loc.path], {
              allowRounded: true,
              allowDerivedPct: true,
            }),
            `edge ${ei}: a number or code in the label is not in its nodes`,
          );
        }
        const key = `${from.id}\0${to.id}\0${label?.trim() ?? ''}`;
        if (!seenEdges.has(key)) {
          seenEdges.add(key);
          edges.push({ from: from.id, to: to.id, ...(label !== undefined ? { label } : {}) });
        }
      }
      return {
        kind: 'architecture',
        ...(title !== undefined ? { title } : {}),
        layers,
        edges,
      };
    }
    case 'metrics': {
      need(
        ctx.establishes === undefined || ctx.establishes === 'answer',
        'metrics: only for an answer',
      );
      const evidence = ctx.scopes !== null;
      const verifiedNums = normalizeVerifiedNumbers(ctx.verifiedNumbers);
      const scopeNums = evidence
        ? collectScopeNumbers(ctx.scopes as readonly EvidenceScope[])
        : new Set<string>();
      const valueVerified = (val: number): boolean => {
        const s = String(val);
        return verifiedNums.has(s) || scopeNums.has(s);
      };
      const title = t(o.title, limits.metricsTitle, 'metrics title');
      const unit = t(o.unit, limits.metricsUnit, 'metrics unit');
      let total: { value: number; unit: string } | undefined;
      if (o.total !== undefined) {
        need(isObj(o.total), 'metrics total: bad');
        const tv = o.total.value;
        need(
          typeof tv === 'number' && Number.isFinite(tv) && tv >= 0 && tv <= limits.metricsMaxValue,
          'metrics total: bad value',
        );
        const tu = t(o.total.unit, limits.metricsUnit, 'metrics total unit');
        need(!evidence || valueVerified(tv), 'metrics total: value is not verified');
        total = { value: tv, unit: tu };
      }
      const parsedItems = list(
        o.items,
        limits.metricsItemsMin,
        limits.metricsItemsMax,
        'metrics items',
      ).map((raw, i) => {
        need(isObj(raw), `metric ${i}: bad item`);
        const label = t(raw.label, limits.metricsLabel, `metric ${i}`);
        const val = raw.value;
        need(
          typeof val === 'number' &&
            Number.isFinite(val) &&
            val >= 0 &&
            val <= limits.metricsMaxValue,
          `metric ${i}: bad value`,
        );
        need(!evidence || valueVerified(val), `metric ${i}: value is not verified`);
        const detail =
          raw.detail === undefined
            ? undefined
            : t(raw.detail, limits.metricsDetail, `metric ${i} detail`);
        let itemLoc: Loc | undefined;
        let locLines: string[] = [];
        if (raw.loc !== undefined) {
          const at = resolveLoc(raw.loc, `metric ${i}`, lines, ctx.roots);
          itemLoc = at.loc;
          locLines = at.text !== null && !isTestLikePath(at.loc.path) ? at.text : [];
        }
        return {
          item: {
            label,
            value: val,
            ...(detail !== undefined ? { detail } : {}),
            ...(itemLoc !== undefined ? { loc: itemLoc } : {}),
          } as MetricItem,
          locLines,
        };
      });
      if (evidence) {
        const sum = parsedItems.reduce((acc, x) => acc + x.item.value, 0);
        const denoms = [total?.value, sum].filter(
          (d): d is number => typeof d === 'number' && Number.isFinite(d) && d > 0,
        );
        const metricsPool: number[] = [...denoms, ...parsedItems.map((x) => x.item.value)];
        const allItemLines: string[] = [];
        const allItemPaths: string[] = [];
        const titleAllowedNums = new Set<string>(verifiedNums);
        const titleAllowedPcts = new Set<string>();
        if (total !== undefined) titleAllowedNums.add(String(total.value));
        for (let i = 0; i < parsedItems.length; i++) {
          const parsedItem = parsedItems[i];
          if (!parsedItem) continue;
          const { item, locLines } = parsedItem;
          const itemAllowedNums = new Set<string>(verifiedNums);
          const itemAllowedPcts = new Set<string>();
          itemAllowedNums.add(String(item.value));
          if (total !== undefined) itemAllowedNums.add(String(total.value));
          for (const denom of denoms) {
            const p0 = String(Math.round((item.value * 100) / denom));
            const p1 = String(Math.round((item.value * 1000) / denom) / 10);
            itemAllowedPcts.add(p0);
            itemAllowedPcts.add(p1);
            titleAllowedPcts.add(p0);
            titleAllowedPcts.add(p1);
          }
          titleAllowedNums.add(String(item.value));
          const paths = item.loc ? [item.loc.path] : [];
          const itemOpts: DiagramClaimsOptions = {
            allowRounded: true,
            allowDerivedPct: true,
            extraPool: metricsPool,
            allowedPcts: itemAllowedPcts,
          };
          need(
            diagramClaimsHold(item.label, locLines, itemAllowedNums, paths, itemOpts),
            `metric ${i}: a number or code in the label is not verified`,
          );
          if (item.detail !== undefined) {
            need(
              diagramClaimsHold(item.detail, locLines, itemAllowedNums, paths, itemOpts),
              `metric ${i}: a number or code in the detail is not verified`,
            );
          }
          allItemLines.push(...locLines);
          if (item.loc) allItemPaths.push(item.loc.path);
        }
        const titleOpts: DiagramClaimsOptions = {
          allowRounded: true,
          allowDerivedPct: true,
          extraPool: metricsPool,
          allowedPcts: titleAllowedPcts,
        };
        need(
          diagramClaimsHold(title, allItemLines, titleAllowedNums, allItemPaths, titleOpts),
          'metrics title: a number or code in the title is not verified',
        );
        need(
          diagramClaimsHold(unit, allItemLines, titleAllowedNums, allItemPaths, titleOpts),
          'metrics unit: a number or code in the unit is not verified',
        );
        if (total !== undefined) {
          need(
            diagramClaimsHold(total.unit, allItemLines, titleAllowedNums, allItemPaths, titleOpts),
            'metrics total unit: a number or code in the unit is not verified',
          );
        }
      }
      return {
        kind: 'metrics',
        title,
        unit,
        ...(total !== undefined ? { total } : {}),
        items: parsedItems.map((x) => x.item),
      };
    }
    case 'callers': {
      // Unit 33: a callers view only from the engine's index, proved by it (`ctx.prove`); a model
      // proposal never reaches here (viewFor refuses it). The server's second check (no evidence)
      // checks the shape only, as for every form.
      need(
        ctx.establishes === undefined || ctx.establishes === 'answer',
        'callers: only for an answer',
      );
      need(
        ctx.scopes === null || ctx.prove !== undefined,
        'callers: only from the engine index, proved',
      );
      need(isObj(o.target), 'target: missing');
      const tg = o.target as Obj;
      const targetLabel = t(tg.label, limits.label, 'target');
      const targetAt = loc(tg.loc, 'target', lines);
      need(
        targetAt.text === null || claimsHold(targetLabel, targetAt.text),
        'target: a number or code in the label is not in its lines',
      );
      need(typeof o.commit === 'string' && COMMIT.test(o.commit), 'commit: not a full commit id');
      const scopes = ctx.scopes;
      if (scopes !== null)
        need(
          scopes.some((sc) => sc.snapshot.commit === o.commit),
          'commit: not the commit of the answer',
        );
      let listed = 0;
      // Unit 33f (auditor-2 F3): one call site is one caller; the same location listed twice is refused.
      const sites = new Set<string>();
      const groups = list(o.groups, 1, limits.callerGroups, 'groups').map((g, i) => {
        need(isObj(g), 'groups: bad group');
        const group = g as Obj;
        need(safePath(group.path), `group ${i}: unsafe path`);
        need(
          group.sourceId === undefined ||
            (typeof group.sourceId === 'string' && SOURCE_ID.test(group.sourceId)),
          `group ${i}: bad sourceId`,
        );
        // Auditor-2 note 2: every caller in its group's source, as the overlay requires (app/src/view.ts).
        let source = group.sourceId as string | undefined;
        const callers = list(group.callers, 1, limits.callersPerGroup, `group ${i}`).map((c, j) => {
          need(isObj(c), 'callers: bad caller');
          const caller = c as Obj;
          const label = t(caller.label, limits.label, `caller ${i}.${j}`);
          const at = loc(caller.loc, `caller ${i}.${j}`, lines);
          need(at.loc.path === group.path, `caller ${i}.${j}: not in its group's file`);
          // Unit 33g (auditor-2 F1 and F2 on 33f): with evidence a caller's source is the source its lines are
          // read from, named or not; the group's source, every caller of the group and the call site's key use
          // it. Without evidence (the server's second check) the written sources are compared, by shape.
          const from =
            lines.ctx.scopes !== null ? lines.scope(at.loc.sourceId).sourceId : at.loc.sourceId;
          need(
            source === undefined || from === undefined || from === source,
            `caller ${i}.${j}: not in its group's source`,
          );
          source ??= from;
          const site = `${from ?? ''}\0${at.loc.path}\0${at.loc.startLine}\0${at.loc.endLine}`;
          need(!sites.has(site), `caller ${i}.${j}: the same call site listed twice`);
          sites.add(site);
          need(
            at.text === null || claimsHold(label, at.text),
            `caller ${i}.${j}: a number or code in the label is not in its lines`,
          );
          listed++;
          return { label, loc: at.loc };
        });
        const out: CallersView['groups'][number] = { path: group.path as string, callers };
        if (group.sourceId !== undefined) out.sourceId = group.sourceId as string;
        return out;
      });
      // The tier says how complete the list is, and it must agree with the list (no "every" by default).
      need(isObj(o.tier), 'tier: missing');
      const tier = o.tier as Obj;
      need(tier.backend === 'syntax' || tier.backend === 'compiler', 'tier: bad backend');
      need(typeof tier.complete === 'boolean', 'tier: bad complete');
      need(
        Number.isInteger(tier.found) &&
          (tier.found as number) >= 0 &&
          (tier.found as number) <= 1_000_000 &&
          Number.isInteger(tier.open) &&
          (tier.open as number) >= 0 &&
          (tier.open as number) <= 1_000_000,
        'tier: bad counts',
      );
      need(
        tier.backend !== 'syntax' || tier.complete === false,
        'tier: a syntax list is never complete',
      );
      need(!tier.complete || tier.open === 0, 'tier: complete with open call sites');
      need(
        tier.backend === 'compiler' && tier.complete === false
          ? (tier.found as number) >= listed
          : tier.found === listed,
        'tier: found is not the number of callers listed',
      );
      const view: CallersView = {
        kind: 'callers',
        target: { label: targetLabel, loc: targetAt.loc },
        groups,
        commit: o.commit as string,
        tier: {
          backend: tier.backend as CallersTier['backend'],
          complete: tier.complete as boolean,
          found: tier.found as number,
          open: tier.open as number,
        },
      };
      if (scopes !== null) {
        // Unit 33f (auditor-2 F2): a proof that throws (worker gone, deadline) is a refusal, never a lost answer.
        let reason: string | null;
        try {
          reason = (ctx.prove as (v: CallersView) => string | null)(view);
        } catch (error) {
          reason = `the proof failed: ${String((error as Error)?.message ?? error).slice(0, 120)}`;
        }
        need(reason === null, `callers: not proved by the index: ${String(reason).slice(0, 200)}`);
      }
      return view;
    }
    case 'comparison': {
      need(
        ctx.establishes === undefined || ctx.establishes === 'answer',
        'comparison: only for an answer',
      );
      need(
        Object.keys(o).every((k) =>
          ['kind', 'title', 'activeLabel', 'referenceLabel', 'entries'].includes(k),
        ),
        'comparison: unknown field',
      );
      const evidence = ctx.scopes !== null;
      const verifiedNums = normalizeVerifiedNumbers(ctx.verifiedNumbers);
      const title =
        o.title === undefined ? undefined : t(o.title, limits.comparisonTitle, 'comparison title');
      const activeLabel = t(o.activeLabel, limits.comparisonLabel, 'comparison activeLabel');
      const referenceLabel = t(
        o.referenceLabel,
        limits.comparisonLabel,
        'comparison referenceLabel',
      );
      const entries = list(
        o.entries,
        limits.comparisonEntriesMin,
        limits.comparisonEntriesMax,
        'comparison entries',
      ).map((raw, i): ComparisonEntry => {
        need(isObj(raw), `comparison entry ${i}: bad entry`);
        need(
          Object.keys(raw).every((k) => ['topic', 'active', 'reference', 'tradeoff'].includes(k)),
          `comparison entry ${i}: unknown field`,
        );
        const topic = t(raw.topic, limits.comparisonLabel, `comparison entry ${i} topic`);
        need(isObj(raw.active), `comparison entry ${i}: bad active side`);
        need(isObj(raw.reference), `comparison entry ${i}: bad reference side`);
        need(
          Object.keys(raw.active).every((k) => k === 'summary' || k === 'loc'),
          `comparison entry ${i}: unknown active field`,
        );
        need(
          Object.keys(raw.reference).every((k) => k === 'summary' || k === 'loc'),
          `comparison entry ${i}: unknown reference field`,
        );
        const activeSummary = t(
          raw.active.summary,
          limits.comparisonSummary,
          `comparison entry ${i} active summary`,
        );
        const refSummary = t(
          raw.reference.summary,
          limits.comparisonSummary,
          `comparison entry ${i} reference summary`,
        );
        const activeAt = resolveLoc(
          raw.active.loc,
          `comparison entry ${i} active`,
          lines,
          ctx.roots,
        );
        const refAt = resolveLoc(
          raw.reference.loc,
          `comparison entry ${i} reference`,
          lines,
          ctx.roots,
        );
        const tradeoff = t(
          raw.tradeoff,
          limits.comparisonTradeoff,
          `comparison entry ${i} tradeoff`,
        );
        if (evidence) {
          need(
            activeAt.loc.sourceId !== undefined && refAt.loc.sourceId !== undefined,
            `comparison entry ${i}: both sides must name sourceId when verified against snapshots`,
          );
          need(
            activeAt.loc.sourceId !== refAt.loc.sourceId,
            `comparison entry ${i}: active and reference locations must come from distinct snapshots`,
          );
          const activeLines = activeAt.text ?? [];
          const refLines = refAt.text ?? [];
          need(
            diagramClaimsHold(activeSummary, activeLines, verifiedNums, [activeAt.loc.path], {
              allowRounded: true,
              allowDerivedPct: true,
            }),
            `comparison entry ${i}: active summary claim not verified in active snapshot`,
          );
          need(
            diagramClaimsHold(refSummary, refLines, verifiedNums, [refAt.loc.path], {
              allowRounded: true,
              allowDerivedPct: true,
            }),
            `comparison entry ${i}: reference summary claim not verified in reference snapshot`,
          );
          need(
            diagramClaimsHold(
              tradeoff,
              [...activeLines, ...refLines],
              verifiedNums,
              [activeAt.loc.path, refAt.loc.path],
              {
                allowRounded: true,
                allowDerivedPct: true,
              },
            ),
            `comparison entry ${i}: tradeoff claim not verified in snapshots`,
          );
        }
        return {
          topic,
          active: { summary: activeSummary, loc: activeAt.loc },
          reference: { summary: refSummary, loc: refAt.loc },
          tradeoff,
        };
      });
      return {
        kind: 'comparison',
        ...(title !== undefined ? { title } : {}),
        activeLabel,
        referenceLabel,
        entries,
      };
    }
    case 'tour': {
      need(
        ctx.establishes === undefined || ctx.establishes === 'answer',
        'tour: only for an answer',
      );
      need(
        Object.keys(o).every((k) => ['kind', 'title', 'commit', 'trustZone', 'steps'].includes(k)),
        'tour: unknown field',
      );
      const evidence = ctx.scopes !== null;
      const verifiedNums = normalizeVerifiedNumbers(ctx.verifiedNumbers);
      const title = t(o.title, limits.tourTitle, 'tour title');
      need(typeof o.commit === 'string' && COMMIT.test(o.commit), 'tour: bad commit');
      if (evidence) {
        need(
          (ctx.scopes as readonly EvidenceScope[]).some((sc) => sc.snapshot.commit === o.commit),
          'tour: commit not in scope',
        );
      }
      const trustZone =
        o.trustZone === undefined ? undefined : t(o.trustZone, limits.label, 'tour trustZone');
      const seenStepIds = new Set<string>();
      const steps = list(o.steps, limits.tourStepsMin, limits.tourStepsMax, 'tour steps').map(
        (raw, i): GuidedTourStep => {
          need(isObj(raw), `tour step ${i}: bad step`);
          need(
            Object.keys(raw).every((k) =>
              ['id', 'title', 'summary', 'role', 'loc', 'evidenceRefs'].includes(k),
            ),
            `tour step ${i}: unknown field`,
          );
          need(typeof raw.id === 'string' && archIdRe.test(raw.id), `tour step ${i}: bad id`);
          need(!seenStepIds.has(raw.id), `tour step ${i}: duplicate id`);
          seenStepIds.add(raw.id);
          const stepTitle = t(raw.title, limits.tourStepTitle, `tour step ${i} title`);
          const summary = t(raw.summary, limits.tourSummary, `tour step ${i} summary`);
          const role =
            raw.role === undefined
              ? undefined
              : t(raw.role, limits.archRole, `tour step ${i} role`);
          const at = resolveLoc(raw.loc, `tour step ${i}`, lines, ctx.roots);
          const extraRefs: Loc[] = [];
          const stepLines = [...(at.text ?? [])];
          const stepPaths = [at.loc.path];
          if (raw.evidenceRefs !== undefined) {
            for (const [ri, refRaw] of list(
              raw.evidenceRefs,
              0,
              limits.tourEvidenceMax,
              `tour step ${i} evidenceRefs`,
            ).entries()) {
              const resolved = resolveLoc(refRaw, `tour step ${i} ref ${ri}`, lines, ctx.roots);
              extraRefs.push(resolved.loc);
              if (resolved.text) stepLines.push(...resolved.text);
              stepPaths.push(resolved.loc.path);
            }
          }
          if (evidence) {
            need(
              diagramClaimsHold(stepTitle, stepLines, verifiedNums, stepPaths, {
                allowRounded: true,
                allowDerivedPct: true,
              }),
              `tour step ${i}: title claim not verified`,
            );
            need(
              diagramClaimsHold(summary, stepLines, verifiedNums, stepPaths, {
                allowRounded: true,
                allowDerivedPct: true,
              }),
              `tour step ${i}: summary claim not verified`,
            );
          }
          return {
            id: raw.id,
            title: stepTitle,
            summary,
            ...(role !== undefined ? { role } : {}),
            loc: at.loc,
            ...(extraRefs.length > 0 ? { evidenceRefs: extraRefs } : {}),
          };
        },
      );
      return {
        kind: 'tour',
        title,
        commit: o.commit,
        ...(trustZone !== undefined ? { trustZone } : {}),
        steps,
      };
    }
    case 'none': {
      const view: NoView = { kind: 'none', reason: t(o.reason, limits.text, 'reason') };
      if (o.code !== undefined) {
        need(
          o.code === 'not-established' || o.code === 'no-fact-base' || o.code === 'check-failed',
          'none: bad code',
        );
        view.code = o.code;
      }
      if (o.fact !== undefined) {
        need(typeof o.fact === 'object' && o.fact !== null, 'fact: bad');
        const f = o.fact as Record<string, unknown>;
        view.fact = { text: t(f.text, limits.text, 'fact'), loc: loc(f.loc, 'fact', lines).loc };
      }
      return view;
    }
    case 'timeline': {
      need(ctx.scopes === null, 'timeline: requires git history proof');
      need(
        Object.keys(o).every((k) => ['kind', 'subject', 'events', 'commit'].includes(k)),
        'timeline: unknown field',
      );
      need(typeof o.commit === 'string' && COMMIT.test(o.commit), 'timeline: bad commit');
      need(
        isObj(o.subject) && Object.keys(o.subject).every((k) => k === 'label'),
        'timeline: bad subject',
      );
      const htext = (x: unknown, max: number, what: string): string => {
        const s = t(x, max, what);
        need(Array.from(s).length <= max, `${what}: too long`);
        need(!/@[A-Za-z0-9-]+\./.test(s), `${what}: holds an email address`);
        return s;
      };
      const commitLoc = (x: unknown, what: string): CommitLoc => {
        need(isObj(x), `${what}: no location`);
        need(
          Object.keys(x).every((k) =>
            ['path', 'startLine', 'endLine', 'commit', 'side'].includes(k),
          ),
          `${what}: unknown field`,
        );
        need(safePath(x.path) && !excluded(x.path), `${what}: unsafe path`);
        need(
          scrubText(x.path, ctx.roots, MAX_PATH) === x.path && !/@[A-Za-z0-9-]+\./.test(x.path),
          `${what}: bad path`,
        );
        const s = x.startLine;
        const e = x.endLine;
        need(
          Number.isInteger(s) &&
            Number.isInteger(e) &&
            (s as number) >= 1 &&
            (e as number) >= (s as number) &&
            (e as number) <= MAX_LINE &&
            (e as number) - (s as number) < 400,
          `${what}: bad lines`,
        );
        need(typeof x.commit === 'string' && COMMIT.test(x.commit), `${what}: bad commit`);
        need(x.side === 'after' || x.side === 'before', `${what}: bad side`);
        return {
          path: x.path,
          startLine: s as number,
          endLine: e as number,
          commit: x.commit,
          side: x.side,
        };
      };
      const subjectLabel = htext(o.subject.label, HISTORY_VIEW_LIMITS.label, 'subject');
      const events = list(o.events, 1, HISTORY_VIEW_LIMITS.events, 'events').map(
        (raw, i): TimelineEvent => {
          need(isObj(raw), `event ${i}: bad event`);
          need(
            Object.keys(raw).every((k) =>
              ['commit', 'date', 'label', 'release', 'value', 'loc', 'active'].includes(k),
            ),
            `event ${i}: unknown field`,
          );
          need(typeof raw.commit === 'string' && COMMIT.test(raw.commit), `event ${i}: bad commit`);
          need(
            typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date),
            `event ${i}: bad date`,
          );
          const label = htext(raw.label, HISTORY_VIEW_LIMITS.label, `event ${i} label`);
          const release =
            raw.release === undefined
              ? undefined
              : htext(raw.release, HISTORY_VIEW_LIMITS.label, `event ${i} release`);
          const value =
            raw.value === undefined
              ? undefined
              : htext(raw.value, HISTORY_VIEW_LIMITS.value, `event ${i} value`);
          const l = commitLoc(raw.loc, `event ${i} loc`);
          need(l.commit === raw.commit, `event ${i}: loc commit mismatch`);
          if (value !== undefined) need(l.side === 'after', `event ${i}: before-side value`);
          need(raw.active === undefined || raw.active === true, `event ${i}: bad active`);
          return {
            commit: raw.commit,
            date: raw.date,
            label,
            ...(release !== undefined ? { release } : {}),
            ...(value !== undefined ? { value } : {}),
            loc: l,
            ...(raw.active === true ? { active: true } : {}),
          };
        },
      );
      need(events.filter((e) => e.active).length <= 1, 'timeline: more than one lit event');
      need(
        new Set(events.map((e) => e.commit)).size === events.length,
        'timeline: duplicate commit',
      );
      return { kind: 'timeline', subject: { label: subjectLabel }, events, commit: o.commit };
    }
    case 'change': {
      const isWorkingTree = ctx.scopes !== null && o.release === 'working-tree';
      need(ctx.scopes === null || isWorkingTree, 'change: requires git history proof');
      if (isWorkingTree) {
        need(
          ctx.establishes === undefined || ctx.establishes === 'answer',
          'change: only for an answer',
        );
      }
      need(
        Object.keys(o).every((k) =>
          ['kind', 'commit', 'date', 'summary', 'release', 'path', 'hunks'].includes(k),
        ),
        'change: unknown field',
      );
      need(typeof o.commit === 'string' && COMMIT.test(o.commit), 'change: bad commit');
      need(typeof o.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.date), 'change: bad date');
      const htext = (x: unknown, max: number, what: string): string => {
        const s = t(x, max, what);
        need(Array.from(s).length <= max, `${what}: too long`);
        need(!/@[A-Za-z0-9-]+\./.test(s), `${what}: holds an email address`);
        return s;
      };
      const hunkLine = (x: unknown, what: string): string => {
        need(
          typeof x === 'string' && x.length <= VIEW_LIMITS.text && !UNSAFE.test(x),
          `${what}: bad line`,
        );
        need(scrubText(x, ctx.roots, VIEW_LIMITS.text) === x, `${what}: names a folder on disk`);
        need(!/@[A-Za-z0-9-]+\./.test(x), `${what}: holds an email address`);
        return x;
      };
      const commitLoc = (x: unknown, what: string): CommitLoc => {
        need(isObj(x), `${what}: no location`);
        need(
          Object.keys(x).every((k) =>
            ['path', 'startLine', 'endLine', 'commit', 'side'].includes(k),
          ),
          `${what}: unknown field`,
        );
        need(safePath(x.path) && !excluded(x.path), `${what}: unsafe path`);
        need(
          scrubText(x.path, ctx.roots, MAX_PATH) === x.path && !/@[A-Za-z0-9-]+\./.test(x.path),
          `${what}: bad path`,
        );
        const s = x.startLine;
        const e = x.endLine;
        need(
          Number.isInteger(s) &&
            Number.isInteger(e) &&
            (s as number) >= 1 &&
            (e as number) >= (s as number) &&
            (e as number) <= MAX_LINE &&
            (e as number) - (s as number) < 400,
          `${what}: bad lines`,
        );
        need(typeof x.commit === 'string' && COMMIT.test(x.commit), `${what}: bad commit`);
        need(x.side === 'after' || x.side === 'before', `${what}: bad side`);
        return {
          path: x.path,
          startLine: s as number,
          endLine: e as number,
          commit: x.commit,
          side: x.side,
        };
      };
      const summary = htext(o.summary, HISTORY_VIEW_LIMITS.label, 'change summary');
      const release =
        o.release === undefined
          ? undefined
          : htext(o.release, HISTORY_VIEW_LIMITS.label, 'change release');
      need(safePath(o.path) && !excluded(o.path), 'change: unsafe path');
      need(
        scrubText(o.path, ctx.roots, MAX_PATH) === o.path && !/@[A-Za-z0-9-]+\./.test(o.path),
        'change: bad path',
      );
      let wtLines: string[] | null = null;
      let wtLineCount = 0;
      let baseLines: string[] | null = null;
      let baseLineCount = 0;
      if (isWorkingTree) {
        need(
          safeRelPath(o.path) === o.path &&
            excludeReason(o.path) === null &&
            !overlaySensitiveEntry(o.path),
          'change: excluded or sensitive path',
        );
        const scopes = ctx.scopes as readonly EvidenceScope[];
        let matchedScope: EvidenceScope | null = null;
        let matched: { text: string; lines: number } | null = null;
        for (const sc of scopes) {
          if (sc.snapshot.commit === o.commit) {
            const f = sc.snapshot.read(o.path);
            if (f) {
              matched = f;
              matchedScope = sc;
              break;
            }
          }
        }
        need(
          matched !== null && matchedScope !== null,
          'change: working-tree path is not in the overlaid snapshot',
        );
        need(
          matched.text.length <= MAX_SCAN_CHARS,
          'change: working-tree file too large to verify',
        );
        wtLines = matched.text.split('\n');
        wtLineCount = matched.lines > 0 ? Math.min(matched.lines, wtLines.length) : wtLines.length;
        if (isOverlaidSnapshot(matchedScope.snapshot)) {
          const baseFile = matchedScope.snapshot.baseSnapshot?.read(o.path) ?? null;
          if (baseFile && baseFile.text.length <= MAX_SCAN_CHARS) {
            const lines = baseFile.text.split('\n');
            baseLines = lines;
            baseLineCount =
              baseFile.lines > 0 ? Math.min(baseFile.lines, lines.length) : lines.length;
          }
        }
      }
      const wtLineMatches = (rawActual: string, expected: string): boolean => {
        const cleanRaw = rawActual.replace(/\r$/, '');
        if (cleanRaw === expected) return true;
        const expanded = cleanRaw
          .replace(/\t/g, '  ')
          // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
          .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, '');
        let sanitized = hideEmails(expanded);
        if (/@[A-Za-z0-9-]+\./.test(sanitized)) {
          sanitized = sanitized.replace(/@[A-Za-z0-9-]+\./g, '[at]');
        }
        sanitized = scrubText(
          sanitized,
          ctx.roots,
          Math.max(sanitized.length + 64, VIEW_LIMITS.text),
        );
        if (sanitized === expected) return true;
        if (
          sanitized.length > VIEW_LIMITS.text &&
          expected.length >= VIEW_LIMITS.text - 1 &&
          expected.endsWith('...') &&
          sanitized.startsWith(expected.slice(0, -3))
        ) {
          return true;
        }
        return false;
      };
      const hunks = list(o.hunks, 1, HISTORY_VIEW_LIMITS.hunks, 'hunks').map(
        (raw, i): ChangeHunk => {
          need(isObj(raw), `hunk ${i}: bad hunk`);
          need(
            Object.keys(raw).every((k) => ['before', 'after', 'removed', 'added'].includes(k)),
            `hunk ${i}: unknown field`,
          );
          need(raw.before !== undefined || raw.after !== undefined, `hunk ${i}: missing location`);
          const before =
            raw.before === undefined ? undefined : commitLoc(raw.before, `hunk ${i} before`);
          const after =
            raw.after === undefined ? undefined : commitLoc(raw.after, `hunk ${i} after`);
          if (before)
            need(
              before.commit === o.commit && before.side === 'before' && before.path === o.path,
              `hunk ${i}: bad before`,
            );
          if (after)
            need(
              after.commit === o.commit && after.side === 'after' && after.path === o.path,
              `hunk ${i}: bad after`,
            );
          const removed = list(
            raw.removed,
            0,
            HISTORY_VIEW_LIMITS.hunkLines,
            `hunk ${i} removed`,
          ).map((l) => hunkLine(l, `hunk ${i} removed`));
          const added = list(raw.added, 0, HISTORY_VIEW_LIMITS.hunkLines, `hunk ${i} added`).map(
            (l) => hunkLine(l, `hunk ${i} added`),
          );
          need(removed.length > 0 || added.length > 0, `hunk ${i}: empty`);
          need((before !== undefined) === removed.length > 0, `hunk ${i}: before mismatch`);
          need((after !== undefined) === added.length > 0, `hunk ${i}: after mismatch`);
          if (before)
            need(
              removed.length === before.endLine - before.startLine + 1,
              `hunk ${i}: removed count`,
            );
          if (after)
            need(added.length === after.endLine - after.startLine + 1, `hunk ${i}: added count`);
          if (isWorkingTree && before && baseLines !== null) {
            need(!overlaySensitiveEntry(before.path), `hunk ${i}: sensitive before path`);
            need(
              before.startLine >= 1 && before.endLine <= baseLineCount,
              `hunk ${i}: before lines are past the end of the base file`,
            );
            for (let k = 0; k < removed.length; k++) {
              const actual = baseLines[before.startLine - 1 + k] ?? '';
              const expected = removed[k] as string;
              need(
                wtLineMatches(actual, expected),
                `hunk ${i}: removed line ${before.startLine + k} does not match the committed base file`,
              );
            }
          }
          if (isWorkingTree && after && wtLines !== null) {
            need(!overlaySensitiveEntry(after.path), `hunk ${i}: sensitive after path`);
            need(
              after.startLine >= 1 && after.endLine <= wtLineCount,
              `hunk ${i}: after lines are past the end of the file`,
            );
            for (let k = 0; k < added.length; k++) {
              const actual = wtLines[after.startLine - 1 + k] ?? '';
              const expected = added[k] as string;
              need(
                wtLineMatches(actual, expected),
                `hunk ${i}: added line ${after.startLine + k} does not match the overlaid file`,
              );
            }
          }
          return {
            ...(before ? { before } : {}),
            ...(after ? { after } : {}),
            removed,
            added,
          };
        },
      );
      return {
        kind: 'change',
        commit: o.commit,
        date: o.date,
        summary,
        ...(release !== undefined ? { release } : {}),
        path: o.path,
        hunks,
      };
    }
  }
  throw new Bad('unknown view form');
}

/** Most characters one file's scan reads (unit 28g); past it, no card from that file. */
export const MAX_SCAN_CHARS = 2_000_000;
/** Unit 28i: most characters of cited files one value card reads, and lexes, in all; past either, no card. */
export const MAX_CARD_READ = 8_000_000;
export const MAX_CARD_LEX = 4_000_000;

/**
 * Units 28g and 28h (auditor-2 note 1 on 28, F1 to F3 on 28g): for each line of a file, whether it
 * starts in code. The engine's lexer (`engine/lex.ts`: linear, bounded, the one the symbol index uses)
 * reads the file; a line is code when the first token on it starts there and is an identifier (or, in
 * C, the `#` of a directive). Lines inside a block comment (nested Rust comments too) or a string that
 * spans lines (templates with escaped backticks, Rust ordinary and raw strings, Go raw strings, Python
 * triple quotes; Java text blocks and Kotlin raw strings are marked after the lexer, which does not know them) have no token starting on them, or start with a string.
 * When in doubt, none: no card for a file of an unknown language, past the size or token bound, a C#
 * file with a verbatim or raw string, a C or C++ file with a raw string, or a JSX file (whose text the
 * lexer reads as code), since the lexer does not know those forms.
 */
/** The 0-based line of an offset, from the offsets where each line starts (binary search). */
function lineAt(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function codeLineStarts(all: readonly string[], path: string): boolean[] | null {
  const lang = langOf(path);
  if (!lang || /\.[jt]sx$/.test(path)) return null;
  const text = all.join('\n');
  if (text.length > MAX_SCAN_CHARS) return null;
  if (lang === 'csharp' && (text.includes('@"') || text.includes('"""') || text.includes('$@"')))
    return null;
  if (lang === 'c' && /(?<![\w$])(?:u8|[uUL])?R"/.test(text)) return null;
  const t = lex(text, lang);
  if (t.n >= MAX_TOKENS_PER_FILE) return null;
  const out: boolean[] = new Array(all.length).fill(false);
  for (let i = 0; i < t.n; i++) {
    if (t.bol[i] !== 1) continue;
    const line = (t.line[i] as number) - 1;
    if (line < 0 || line >= out.length) continue;
    const kind = t.kind[i];
    out[line] = kind === T.Ident || (lang === 'c' && kind === T.Punct && tok(t, i) === '#');
  }
  // Java text blocks and Kotlin raw strings (`"""` to `"""`) are not in the lexer: the lines they cover,
  // after the opening line through the closing one, are not code.
  if (lang === 'java' || lang === 'kotlin') {
    const starts: number[] = [];
    let at = 0;
    for (const l of all) {
      starts.push(at);
      at += l.length + 1;
    }
    const countLines = (_text0: string, offset: number): number => lineAt(starts, offset);
    let from = text.indexOf('"""');
    // Unit 28i (auditor-2 F2 on 28h): a backslash before three quotes writes them inside the block.
    const close = (after: number): number => {
      let k = text.indexOf('"""', after);
      while (k > 0 && text[k - 1] === '\\') k = text.indexOf('"""', k + 3);
      return k;
    };
    while (from >= 0) {
      const to = close(from + 3);
      const first = countLines(text, from);
      const last = to < 0 ? all.length - 1 : countLines(text, to);
      for (let l = first + 1; l <= last; l++) out[l] = false;
      if (to < 0) break;
      from = text.indexOf('"""', to + 3);
    }
  }
  return out;
}

/** The next non-blank line after line `n` (1-based), at most 20 lines on, or undefined. */
function nextLine(all: readonly string[], n: number): string | undefined {
  for (let k = n; k < Math.min(all.length, n + 20); k++)
    if ((all[k] as string).trim().length > 0) return all[k];
  return undefined;
}

/** Most lines one value card may scan, and the longest line it reads (unit 24af). */
export const MAX_CARD_LINES = 2_000;
export const MAX_CARD_LINE = 1_000;
/** Most lines one location of a view may span (a node, a rung, a candidate, a fact). */
export const MAX_LOC_LINES = 40;

/** Numbers in prose, with thousands separators (`50,000`), and in code, with digit separators (`50_000`). */
const PROSE_NUMBER =
  /(?<![\w.$])\d{1,3}(?:,\d{3})+(?![\w$]|\.\d)|(?<![\w.$])\d(?:[\d_.]*\d)?(?![\w$]|\.\d)/g;
const CODE_NUMBER = /(?<![\w.$])\d(?:[\d_.]*\d)?(?![\w$]|\.\d)/g;
const canonical = (n: string): string => n.replace(/[,_]/g, '');
/**
 * Unit 28 (engine lane, auditor-confirmed defect): the literal is the whole initializer of a constant
 * declaration, the line holding nothing else: `const NAME = 47822;`, `const NAME: number = 25 as const`,
 * `static readonly NAME = 25`, Go `const NAME int = 25`, Rust `pub const NAME: usize = 25;` (or a
 * `static` without `mut`), Java and C# `static final int NAME = 25;` or `const`, Kotlin `const val`,
 * Python `NAME: Final = 25`, C `constexpr int NAME = 25;`, `#define NAME 25`. Never a part of an
 * expression (`8 * 1024`), a mutable variable (`let`, `var`, an assignment), a default parameter, a
 * string, a negative, an object member, or a line with a trailing comment. When in doubt, no card.
 */
const DECL_NAME = '[A-Za-z_$][\\w$]*';
const DECL_TYPE = '[^=;(){}]{0,200}?';
/**
 * Unit 28f (auditor-2 F2, F3): the declaration forms by the file's language, never all of them on every
 * file. TypeScript and JavaScript: `const`, or a `static readonly` field (an instance `readonly` field
 * may be assigned by its constructor). Rust: `const` or `static` (never `mut`). Java, C#, Kotlin, C and
 * C++: `final`, `const`, `constexpr`, `const val`, `#define`. Go: `const`. Python: `NAME: Final`.
 */
const DECLS: { ext: RegExp; forms: string[]; semicolon: boolean }[] = [
  {
    ext: /\.(?:[cm]?[jt]sx?)$/,
    forms: [
      `(?:export\\s+)?(?:declare\\s+)?const\\s+${DECL_NAME}(?:\\s*:\\s*${DECL_TYPE})?`,
      `(?:(?:public|private|protected)\\s+)?static\\s+readonly\\s+${DECL_NAME}(?:\\s*:\\s*${DECL_TYPE})?`,
    ],
    semicolon: false,
  },
  { ext: /\.go$/, forms: [`const\\s+${DECL_NAME}(?:\\s+[A-Za-z_][\\w.]*)?`], semicolon: false },
  {
    ext: /\.rs$/,
    forms: [
      `(?:pub(?:\\([^)]{0,40}\\))?\\s+)?(?:const|static)\\s+${DECL_NAME}\\s*:\\s*${DECL_TYPE}`,
    ],
    semicolon: true,
  },
  {
    ext: /\.(?:java|cs|c|h|cc|cpp|cxx|hpp|hh)$/,
    forms: [
      `(?:(?:public|private|protected|internal|static)\\s+){0,4}(?:final|const|constexpr)\\s+(?:static\\s+)?[A-Za-z_][\\w.:<>\\[\\]]{0,80}\\s+${DECL_NAME}`,
    ],
    semicolon: true,
  },
  {
    ext: /\.kts?$/,
    forms: [
      `(?:(?:public|private|internal)\\s+)?const\\s+val\\s+${DECL_NAME}(?:\\s*:\\s*${DECL_TYPE})?`,
    ],
    semicolon: false,
  },
  {
    ext: /\.pyi?$/,
    forms: [`${DECL_NAME}\\s*:\\s*(?:typing\\.)?Final(?:\\[[^\\]]{0,100}\\])?`],
    semicolon: false,
  },
];
/** What can go on with an expression at the start of the next line (auditor-2 F1 on 28). */
const CONTINUES =
  /^\s*(?:[-+*/%&|^.?:([`,<>=!~]|as\b|in\b|instanceof\b|and\b|or\b|not\b|if\b|else\b|\\)/;

function assignedNumber(
  line: string,
  literal: string,
  path: string,
  next: string | undefined,
): boolean {
  const lang = DECLS.find((d) => d.ext.test(path));
  const lit = escapeRe(literal);
  if (
    /\.(?:c|h|cc|cpp|cxx|hpp|hh)$/.test(path) &&
    new RegExp(`^\\s*#define\\s+${DECL_NAME}\\s+${lit}\\s*$`).test(line)
  )
    return true;
  const ends = '(?![\\w$]|\\.\\d)\\s*(?:as\\s+const\\s*)?;?\\s*$';
  if (lang) {
    const m = new RegExp(`^\\s*(?:${lang.forms.join('|')})\\s*=\\s*${lit}${ends}`).test(line);
    if (!m) return false;
    const terminated = /;\s*$/.test(line);
    if (lang.semicolon && !terminated) return false;
    // Unit 28f (auditor-2 F1): an initializer that goes on in the next line is not this literal.
    if (!terminated && next !== undefined && CONTINUES.test(next)) return false;
    return true;
  }
  // An unknown language: no card (when in doubt).
  return false;
}

/**
 * The value card a plain answer supports on its own (24a, no model change): exactly one number of
 * the lead (compared without separators) is assigned to a name in exactly one line of a cited,
 * non-test source. The card shows the literal as the code writes it. Anything else (none, two, a
 * ladder) is left to the model's proposal (24b), never guessed.
 */
export function valueCardFrom(
  lead: string,
  cited: readonly SourceRef[],
  scope: EvidenceScope,
): ValueView | null {
  const wanted = new Set((lead.match(PROSE_NUMBER) ?? []).map(canonical));
  if (wanted.size === 0) return null;
  const hits: { value: string; path: string; line: number; text: string }[] = [];
  const seen = new Set<string>();
  // Unit 24af (auditor F2): the checker's caps. At most MAX_CITATIONS sources, each file read once,
  // at most MAX_CARD_LINES lines scanned in all (past that, no card), lines over MAX_CARD_LINE skipped
  // (a quote is at most 400 characters, so such a line could not be shown anyway).
  // Unit 28i (auditor-2 F1 on 28h): one budget for the whole call. At most MAX_CARD_READ characters of
  // cited files are read and at most MAX_CARD_LEX lexed; past either, no card. A file is lexed only when
  // one of its cited lines already passes the number and declaration checks.
  const files = new Map<string, string[] | null>();
  const codeStarts = new Map<string, boolean[] | null>();
  let scanned = 0;
  let read = 0;
  let lexed = 0;
  for (const s of cited.slice(0, MAX_CITATIONS)) {
    if (s.found || isTestLikePath(s.path)) continue;
    let all = files.get(s.path);
    if (all === undefined) {
      const text = scope.snapshot.read(s.path)?.text;
      if (text !== undefined) {
        read += text.length;
        if (read > MAX_CARD_READ) return null;
      }
      all = text?.split('\n') ?? null;
      files.set(s.path, all);
    }
    if (!all) continue;
    for (let n = s.startLine; n <= Math.min(s.endLine, all.length); n++) {
      if (++scanned > MAX_CARD_LINES) return null;
      const text = all[n - 1] as string;
      if (text.length > MAX_CARD_LINE) continue;
      for (const literal of new Set(text.match(CODE_NUMBER) ?? [])) {
        const key = `${s.path}:${n}:${literal}`;
        if (
          seen.has(key) ||
          !wanted.has(canonical(literal)) ||
          !assignedNumber(text, literal, s.path, nextLine(all, n))
        )
          continue;
        // Unit 28g: a line inside a block comment or a multi-line string is not a declaration.
        let starts = codeStarts.get(s.path);
        if (starts === undefined) {
          const size = all.reduce((k, l) => k + l.length + 1, 0);
          lexed += size;
          if (lexed > MAX_CARD_LEX) return null;
          starts = codeLineStarts(all, s.path);
          codeStarts.set(s.path, starts);
        }
        if (starts?.[n - 1] !== true) continue;
        seen.add(key);
        hits.push({ value: literal, path: s.path, line: n, text });
      }
    }
  }
  if (hits.length !== 1) return null;
  const hit = hits[0] as (typeof hits)[number];
  const view: ValueView = {
    kind: 'value',
    value: hit.value,
    where: { path: hit.path, startLine: hit.line, endLine: hit.line, sourceId: scope.sourceId },
    ladder: [],
  };
  const quote = hit.text.trim();
  if (quote.length > 0 && quote.length <= VIEW_LIMITS.text && !UNSAFE.test(quote))
    view.quote = quote;
  return view;
}

/**
 * Unit 24bi (auditor-2 F1 on 24 on main; lead ruling: no wider cases): a proposed value card meets
 * exactly the gate of the evidence-only card at its `where` line. A number (24bj: any value holding a
 * digit or starting with a sign or a dot) must be exactly one code number assigned whole by a
 * constant declaration of the file's language (`assignedNumber`, with the next line for 28f) on a line
 * that starts in code (`codeLineStarts`, 28g to 28i); any other value must at least stand on a code
 * line. One file is read and lexed, within one file's scan bound, so 28i's budget per answer stays
 * bounded (the fallback card keeps its own).
 */
function proposedValueHolds(p: unknown, scope: EvidenceScope): boolean {
  if (!isObj(p) || typeof p.value !== 'string' || !isObj(p.where)) return false;
  const { path, startLine } = p.where;
  if (typeof path !== 'string' || !Number.isInteger(startLine)) return false;
  const text = scope.snapshot.read(path)?.text;
  if (text === undefined || text.length > MAX_SCAN_CHARS) return false;
  const all = text.split('\n');
  const n = startLine as number;
  if (n < 1 || n > all.length) return false;
  const line = all[n - 1] as string;
  if (line.length > MAX_CARD_LINE) return false;
  const value = p.value.trim();
  // 24bj (auditor-2 F1 on 24bi): a value holding a digit, or starting with a sign or a dot, is a number
  // (-9999, 0x270F, 9999ms, sha256): it must be exactly one code number assigned whole on this line.
  if (/\d/.test(value) || /^[-+.]/.test(value)) {
    if (
      (value.match(CODE_NUMBER) ?? [])[0] !== value ||
      !assignedNumber(line, value, path, nextLine(all, n))
    )
      return false;
  }
  const starts = codeLineStarts(all, path);
  return starts !== null && starts[n - 1] === true;
}

/**
 * The no-view card for an answer the code does not settle: the lead as the reason, and as the one fact
 * the first line of the first cited range that starts in code. Unit 40 (capture frame 70): by the 28h
 * lexer rule (`codeLineStarts`), so a comment opener such as '/**', a doc comment's lines or a line inside
 * a multi-line string is never the fact; with no code line in the range, or a file the rule cannot read
 * (unknown language, JSX, past its bounds), the card goes out with no fact. One file is read and lexed.
 */
export function notEstablishedFrom(
  lead: string,
  cited: readonly SourceRef[],
  scope: EvidenceScope,
): NoView | null {
  const reason = lead.trim();
  if (reason.length === 0 || reason.length > VIEW_LIMITS.text || UNSAFE.test(reason)) return null;
  const view: NoView = { kind: 'none', reason, code: 'not-established' };
  const first = cited.find((s) => !s.found && !isTestLikePath(s.path));
  const file = first ? scope.snapshot.read(first.path) : null;
  if (first && file && file.text.length <= MAX_SCAN_CHARS) {
    const all = file.text.split('\n');
    const starts = codeLineStarts(all, first.path);
    const last = Math.min(first.endLine, all.length);
    let n = first.startLine;
    while (starts && n <= last && starts[n - 1] !== true) n++;
    const line = starts && n <= last ? (all[n - 1] as string).trim() : '';
    if (line.length > 0 && line.length <= VIEW_LIMITS.text && !UNSAFE.test(line)) {
      view.fact = {
        text: line,
        loc: { path: first.path, startLine: n, endLine: n, sourceId: scope.sourceId },
      };
    }
  }
  return view;
}

function stampLoc(l: unknown, sourceId: string): unknown {
  if (!isObj(l) || typeof l.sourceId === 'string') return l;
  return { ...l, sourceId };
}

/**
 * Unit 53: attaches `sourceId` to untagged `Loc` fields of a worker-built view (`value`, `chain`,
 * `callers`) without mutating inputs or overwriting an existing `sourceId`, so multi-source rooms
 * carry explicit `sourceId` on every location.
 */
export function stampSourceId(view: Obj, sourceId: string): Obj {
  if (!SOURCE_ID.test(sourceId)) return view;
  if (view.kind === 'value') {
    return {
      ...view,
      where: stampLoc(view.where, sourceId),
      ...(Array.isArray(view.ladder)
        ? {
            ladder: view.ladder.map((r) =>
              isObj(r) && r.loc !== undefined ? { ...r, loc: stampLoc(r.loc, sourceId) } : r,
            ),
          }
        : {}),
    };
  }
  if (view.kind === 'chain') {
    return {
      ...view,
      ...(Array.isArray(view.nodes)
        ? {
            nodes: view.nodes.map((n) =>
              isObj(n) && n.loc !== undefined ? { ...n, loc: stampLoc(n.loc, sourceId) } : n,
            ),
          }
        : {}),
    };
  }
  if (view.kind === 'callers') {
    return {
      ...view,
      ...(isObj(view.target)
        ? { target: { ...view.target, loc: stampLoc(view.target.loc, sourceId) } }
        : {}),
      ...(Array.isArray(view.groups)
        ? {
            groups: view.groups.map((g) => {
              if (!isObj(g)) return g;
              return {
                ...g,
                ...(typeof g.sourceId === 'string' ? {} : { sourceId }),
                ...(Array.isArray(g.callers)
                  ? {
                      callers: g.callers.map((c) =>
                        isObj(c) && c.loc !== undefined
                          ? { ...c, loc: stampLoc(c.loc, sourceId) }
                          : c,
                      ),
                    }
                  : {}),
              };
            }),
          }
        : {}),
    };
  }
  if (view.kind === 'architecture') {
    return {
      ...view,
      ...(Array.isArray(view.layers)
        ? {
            layers: view.layers.map((l) => {
              if (!isObj(l)) return l;
              return {
                ...l,
                ...(Array.isArray(l.nodes)
                  ? {
                      nodes: l.nodes.map((n) =>
                        isObj(n) && n.loc !== undefined
                          ? { ...n, loc: stampLoc(n.loc, sourceId) }
                          : n,
                      ),
                    }
                  : {}),
              };
            }),
          }
        : {}),
    };
  }
  if (view.kind === 'metrics') {
    return {
      ...view,
      ...(Array.isArray(view.items)
        ? {
            items: view.items.map((item) =>
              isObj(item) && item.loc !== undefined
                ? { ...item, loc: stampLoc(item.loc, sourceId) }
                : item,
            ),
          }
        : {}),
    };
  }
  return view;
}

/**
 * Unit 33: asks the engine once, adds the lines its view rests on as shown evidence (bounded), and
 * checks the view like any other, with the engine's proof for callers. A view that fails is an issue.
 */
function engineViewFor(
  input: ViewInput,
  scope: EvidenceScope,
  ctx: ViewContext,
  issues: CheckIssue[],
): View | null {
  let got: EngineBuilt | null;
  try {
    got = (input.engine as () => EngineBuilt | null)();
  } catch (error) {
    issues.push({
      kind: 'view',
      detail: `the engine view was not built: ${String((error as Error)?.message ?? error).slice(0, 120)}`,
    });
    return null;
  }
  if (got === null || !isObj(got) || !isObj(got.built)) return null;
  const form =
    got.form === 'callers' || got.form === 'chain' || got.form === 'value' ? got.form : null;
  if (form === null) {
    issues.push({
      kind: 'view',
      detail: 'the engine view was not sent: not a callers, chain or value form',
    });
    return null;
  }
  const view = got.built.view;
  if (!isObj(view) || view.kind !== form) {
    issues.push({
      kind: 'view',
      detail: `the engine ${form} view was not sent: its form is not the one chosen`,
    });
    return null;
  }
  if (form === 'value' && !isObj(view.declared)) {
    issues.push({
      kind: 'view',
      detail: 'the engine value view was not sent: missing declared provenance',
    });
    return null;
  }
  const shown = Array.isArray(got.built.shown) ? got.built.shown : [];
  if (
    shown.length > MAX_SHOWN_RANGES ||
    !shown.every(
      (r) =>
        isObj(r) &&
        typeof r.path === 'string' &&
        Number.isInteger(r.startLine) &&
        Number.isInteger(r.endLine),
    )
  ) {
    issues.push({
      kind: 'view',
      detail: `the engine ${form} view was not sent: its shown lines are not a list of at most ${MAX_SHOWN_RANGES} ranges`,
    });
    return null;
  }
  const withShown: EvidenceScope = {
    ...scope,
    ranges: [
      ...scope.ranges,
      ...shown.map((r) => ({ path: r.path, startLine: r.startLine, endLine: r.endLine })),
    ],
  };
  const prove = form === 'callers' ? (input.prove ?? (() => 'no proof was given')) : undefined;
  const checked = checkView(stampSourceId(view, scope.sourceId), {
    ...ctx,
    scopes: [withShown],
    ...(prove ? { prove } : {}),
  });
  if (checked.ok) return checked.view;
  issues.push({ kind: 'view', detail: `the engine ${form} view was not sent: ${checked.reason}` });
  return null;
}

/** The server's second check of a driver's view, like every other event (shape, limits, no folder on disk). */
export function validView(
  view: unknown,
  roots: readonly string[],
  profile: ViewProfile = 'overlay',
): View | null {
  const r = checkView(view, { scopes: null, roots, profile });
  return r.ok ? r.view : null;
}

export function isProseOnlyCheckIssues(issues: readonly CheckIssue[] | undefined): boolean {
  return (
    Array.isArray(issues) &&
    issues.length > 0 &&
    issues.every((i) => i.kind === 'number' || i.kind === 'quote' || i.kind === 'lead')
  );
}

export function isLeadOnlyCheckIssues(issues: readonly CheckIssue[] | undefined): boolean {
  return Array.isArray(issues) && issues.length > 0 && issues.every((i) => i.kind === 'lead');
}

export interface ViewInput {
  establishes: Establishes;
  lead: string;
  /** Cited sources as sent (found ones included, marked). */
  sources: readonly SourceRef[];
  /** The answer's check passed; a doubted answer gets no value card (auditor note 1 on 24a). */
  checkOk?: boolean;
  /** Check issues from checkAnswer/checkAcross, used only to allow proved engine views on prose-only lint warnings. */
  checkIssues?: readonly CheckIssue[];
  scope: EvidenceScope;
  roots: readonly string[];
  /** The model's proposal from the answer tool (24b), as it came; checked before anything is drawn. */
  proposal?: unknown;
  /** Whether this source has a fact base (callers need one). */
  hasFacts?: boolean;
  /**
   * Unit 33: the engine's view for this answer (`engineView`, engine unit 5w), built from its index;
   * called at most once, only for a settled answer whose check passed (or failed only prose-only lints). Off unless the driver passes it.
   */
  engine?: () => EngineBuilt | null;
  /** Unit 33: the engine's proof of a callers view (`proveCallers`), null when it holds. */
  prove?: (v: CallersView) => string | null;
  /** Unit 50: resolved commit per source when validating a single-source view inside a multi-source room. */
  commits?: ReadonlyMap<string, string>;
  /** Optional multi-source scopes for architecture or metrics views spanning repositories. */
  scopes?: readonly EvidenceScope[];
  /** Optional mapping of source display names to sourceIds for multi-source proposals. */
  sourceByName?: ReadonlyMap<string, string>;
  /** Exact verified counts from repo_stats / list_files / arch_map / session_activity for architecture and metrics views. */
  verifiedNumbers?: Iterable<string | number>;
  /** View limit profile (`overlay` by default for strict wire compatibility; `canvas` for explorer/review surfaces). */
  profile?: ViewProfile;
}

/** What the engine hands over: the form it chose, the view, and the lines it rests on that the answer did not cite. */
export interface EngineBuilt {
  form: 'callers' | 'chain' | 'value';
  built: { view: unknown; shown: readonly ReadRange[] };
}
/** Most lines the engine may add as shown evidence for one view (unit 33). */
export const MAX_SHOWN_RANGES = 64;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A flat `{ path, startLine, endLine }` of the proposal as a location in this source. */
function at(o: Obj, sourceId: string): Loc | undefined {
  if (typeof o.path !== 'string') return undefined;
  return { path: o.path, startLine: o.startLine as number, endLine: o.endLine as number, sourceId };
}

function resolveProposalLoc(
  o: Obj,
  nested: unknown,
  defaultSourceId: string,
  sourceByName?: ReadonlyMap<string, string>,
): unknown {
  if (nested !== undefined && !isObj(nested)) return nested;
  const raw = isObj(nested) ? nested : typeof o.path === 'string' ? o : null;
  if (!raw) return undefined;
  let sid = defaultSourceId;
  if (sourceByName !== undefined && raw.source !== undefined) {
    if (typeof raw.source === 'string') {
      const mapped = sourceByName.get(raw.source);
      if (mapped !== undefined) {
        sid = mapped;
      } else if (SOURCE_ID.test(raw.source) && [...sourceByName.values()].includes(raw.source)) {
        sid = raw.source;
      } else {
        sid = 'unknown';
      }
    } else {
      sid = 'unknown';
    }
  }
  return { path: raw.path, startLine: raw.startLine, endLine: raw.endLine, sourceId: sid };
}

/**
 * The model's proposal (24b) in the wire shape: flat locations become `loc`, every location gets the
 * source id, and a value card's `quote` is taken from the snapshot, never from the model. Shapes it
 * cannot map are passed on as they are, and the check refuses them.
 */
export function fromProposal(
  p: unknown,
  sourceId: string,
  snapshot: ViewSnapshotLike,
  sourceByName?: ReadonlyMap<string, string>,
): unknown {
  if (!isObj(p)) return p;
  // Unit 33f (auditor-2 F1): a location is its four fields; a commit (or any other key) the model wrote is never taken.
  const withSource = (l: unknown): unknown =>
    isObj(l) ? { path: l.path, startLine: l.startLine, endLine: l.endLine, sourceId } : l;
  switch (p.kind) {
    case 'value': {
      const where = withSource(p.where);
      const ladder = Array.isArray(p.ladder)
        ? p.ladder.map((r) => {
            if (!isObj(r)) return r;
            const out: Obj = {
              label: r.label,
              loc: isObj(r.loc) ? withSource(r.loc) : at(r, sourceId),
            };
            if (r.active === true) out.active = true;
            return out;
          })
        : [];
      const out: Obj = { kind: 'value', value: p.value, where, ladder };
      if (isObj(where) && typeof where.path === 'string' && Number.isInteger(where.startLine)) {
        const line = snapshot.read(where.path)?.text.split('\n')[(where.startLine as number) - 1];
        if (typeof line === 'string' && typeof p.value === 'string' && hasToken(line, p.value)) {
          const quote = line.trim();
          if (quote.length > 0 && quote.length <= VIEW_LIMITS.text && !UNSAFE.test(quote))
            out.quote = quote;
        }
      }
      return out;
    }
    case 'chain':
      return {
        ...p,
        nodes: Array.isArray(p.nodes)
          ? p.nodes.map((n) =>
              isObj(n)
                ? {
                    id: n.id,
                    label: n.label,
                    ...(n.plain === undefined ? {} : { plain: n.plain }),
                    loc: isObj(n.loc) ? withSource(n.loc) : at(n, sourceId),
                  }
                : n,
            )
          : p.nodes,
      };
    case 'candidates':
      return {
        kind: 'candidates',
        ask: p.ask,
        candidates: Array.isArray(p.candidates)
          ? p.candidates.map((c) => {
              if (!isObj(c)) return c;
              const out: Obj = { label: c.label };
              if (c.why !== undefined) out.why = c.why;
              const l = isObj(c.loc) ? withSource(c.loc) : at(c, sourceId);
              if (l) out.loc = l;
              return out;
            })
          : p.candidates,
      };
    case 'architecture': {
      const out: Obj = { kind: 'architecture' };
      if (p.title !== undefined) out.title = p.title;
      out.layers = Array.isArray(p.layers)
        ? p.layers.map((l) => {
            if (!isObj(l)) return l;
            return {
              id: l.id,
              label: l.label,
              nodes: Array.isArray(l.nodes)
                ? l.nodes.map((n) => {
                    if (!isObj(n)) return n;
                    const nodeOut: Obj = { id: n.id, label: n.label };
                    if (n.role !== undefined) nodeOut.role = n.role;
                    const resolved = resolveProposalLoc(n, n.loc, sourceId, sourceByName);
                    if (resolved !== undefined) nodeOut.loc = resolved;
                    return nodeOut;
                  })
                : l.nodes,
            };
          })
        : p.layers;
      if (Array.isArray(p.edges)) {
        const seen = new Set<string>();
        const edges: unknown[] = [];
        for (const e of p.edges) {
          if (!isObj(e)) {
            edges.push(e);
            continue;
          }
          const edgeOut: Obj = { from: e.from, to: e.to };
          if (e.label !== undefined) edgeOut.label = e.label;
          const key = `${String(e.from)}\0${String(e.to)}\0${typeof e.label === 'string' ? e.label.trim() : ''}`;
          if (!seen.has(key)) {
            seen.add(key);
            edges.push(edgeOut);
          }
        }
        out.edges = edges;
      } else {
        out.edges = p.edges === undefined ? [] : p.edges;
      }
      return out;
    }
    case 'metrics': {
      const out: Obj = { kind: 'metrics', title: p.title, unit: p.unit };
      if (p.total !== undefined) {
        out.total = isObj(p.total) ? { value: p.total.value, unit: p.total.unit } : p.total;
      }
      out.items = Array.isArray(p.items)
        ? p.items.map((item) => {
            if (!isObj(item)) return item;
            const itemOut: Obj = { label: item.label, value: item.value };
            if (item.detail !== undefined) itemOut.detail = item.detail;
            const resolved = resolveProposalLoc(item, item.loc, sourceId, sourceByName);
            if (resolved !== undefined) itemOut.loc = resolved;
            return itemOut;
          })
        : p.items;
      return out;
    }
    default:
      return p;
  }
}

/** The forms a model may propose; `none` is the service's own statement. */
const PROPOSABLE = new Set(['value', 'chain', 'candidates', 'callers', 'architecture', 'metrics']);
/** Visual proposals that verify independently and survive soft lead-only advisories when checkView passes. */
const SOFT_PROPOSAL_KINDS = new Set(['architecture', 'metrics', 'chain']);

/** Contract v3 13.2: callers need a fact base for the source; without one the answer says so. */
export const NO_FACT_BASE: NoView = {
  kind: 'none',
  reason: 'Callers need a fact base for this source.',
  code: 'no-fact-base',
};

/** Path-like words in prose: \`dir/file.ext\` or \`file.ext\` with a code or config extension, an optional \`:line\`. */
// Starts only where a path starts (not after each `/`), so a long run of segments is one try (unit 24b2).
const PATH_WORDS =
  /(?<![\w@./-])(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:ts|tsx|js|jsx|mjs|cjs|json|py|rs|go|swift|md|yaml|yml|toml|sh)(?::\d+(?:-\d+)?)?(?![\w/])/g;

/**
 * The lead's form (unit 24b, lead from the first real frame): one sentence that states the answer,
 * and it does not repeat where the answer is (a cited file); that goes in the view and sources. A
 * file that is itself the answer (\`writes operations-config.json\`) is fine, and a clarification
 * names each candidate's file as the prompt asks. Issues, never a refusal: the answer stands.
 */
export function leadIssues(
  lead: string,
  establishes: Establishes = 'answer',
  cited: readonly SourceRef[] = [],
): CheckIssue[] {
  const issues: CheckIssue[] = [];
  // Code in backticks, decimals and common abbreviations do not end a sentence.
  const masked = lead
    .replace(/`[^`]*`/g, 'x')
    .replace(/\d\.\d/g, '0')
    .replace(/\b(?:e\.g|i\.e|vs|etc|approx)\./gi, 'x');
  const sentences = masked.split(/(?<=[.!?])\s+(?=\S)/).filter((x) => x.trim().length > 0).length;
  if (sentences > 1)
    issues.push({
      kind: 'lead',
      detail: `the lead is ${sentences} sentences; it should be one that states the answer`,
    });
  if (establishes !== 'clarify') {
    const files = new Set(
      cited.filter((c) => !c.found).flatMap((c) => [c.path, c.path.split('/').at(-1) as string]),
    );
    const named = (lead.replace(/`([^`]*)`/g, '$1').match(PATH_WORDS) ?? []).map((w) =>
      w.replace(/:\d+(?:-\d+)?$/, ''),
    );
    if (named.some((w) => files.has(w) || files.has(w.split('/').at(-1) as string))) {
      issues.push({
        kind: 'lead',
        detail:
          'the lead repeats where the answer is (a cited file); that belongs in the view and sources',
      });
    }
  }
  return issues;
}

/**
 * The view for a finished answer on the single-source path (24a): built from its evidence, then
 * checked. `null` when there is nothing to draw (lead yes on deviation 3: no empty card). A built
 * view that fails its check is not sent and comes back as a `view` issue.
 */
export function viewFor(input: ViewInput): { view: View | null; issues: CheckIssue[] } {
  const cited = input.sources
    .filter((s) => !s.found && s.commit === undefined)
    .slice(0, MAX_CITATIONS);
  const scope: EvidenceScope = {
    ...input.scope,
    ranges: [
      ...input.scope.ranges,
      ...cited
        .filter((s) => s.sourceId === undefined || s.sourceId === input.scope.sourceId)
        .map((s) => ({ path: s.path, startLine: s.startLine, endLine: s.endLine })),
    ],
  };
  const rawScopes = input.scopes;
  const scopes: EvidenceScope[] = rawScopes
    ? rawScopes.map((sc) => ({
        ...sc,
        ranges: [
          ...sc.ranges,
          ...cited
            .filter(
              (s) =>
                s.sourceId === sc.sourceId || (s.sourceId === undefined && rawScopes.length === 1),
            )
            .map((s) => ({ path: s.path, startLine: s.startLine, endLine: s.endLine })),
        ],
      }))
    : [scope];
  const ctx: ViewContext = {
    scopes,
    establishes: input.establishes,
    roots: input.roots,
    lead: input.lead,
    ...(input.commits ? { commits: input.commits } : {}),
    ...(input.verifiedNumbers !== undefined ? { verifiedNumbers: input.verifiedNumbers } : {}),
  };
  const issues: CheckIssue[] = [];
  const allowEngine =
    input.establishes === 'answer' &&
    (input.checkOk !== false || isProseOnlyCheckIssues(input.checkIssues));
  let engineTried = false;
  let engineCached: View | null = null;
  const tryEngine = (): View | null => {
    if (engineTried) return engineCached;
    engineTried = true;
    if (input.engine !== undefined && allowEngine) {
      if (input.checkOk !== false) {
        engineCached = engineViewFor(input, scope, ctx, issues);
      } else {
        const engIssues: CheckIssue[] = [];
        const built = engineViewFor(input, scope, ctx, engIssues);
        // Callers and chain graphs proved by index/prover survive prose-only lints; a scalar
        // value card must still withhold when any unverified number or quote remains (WW1).
        if (
          built !== null &&
          (built.kind !== 'value' || (input.checkIssues ?? []).every((i) => i.kind === 'lead')) &&
          engIssues.length === 0 &&
          validView(built, input.roots) !== null
        ) {
          engineCached = built;
        }
      }
    }
    return engineCached;
  };
  // 24b: the model's proposal first; a refused one is a view issue, and the evidence-only view (24a) is tried next.
  // 24bf (auditor-2): only the four forms the tool offers; nothing from a proposal when the answer's
  // check failed (F1); the value tied to the lead and every claim to the code (F4, in checkView).
  if (input.proposal !== undefined) {
    const p = input.proposal;
    const kind = isObj(p) && typeof p.kind === 'string' ? p.kind.slice(0, 20) : '';
    const softLeadOnly = isLeadOnlyCheckIssues(input.checkIssues);
    if (!PROPOSABLE.has(kind))
      issues.push({
        kind: 'view',
        detail: `the proposed view was not sent: ${kind ? `${kind} is not a form the model may propose` : 'not a view'}`,
      });
    else if (input.checkOk === false && !(softLeadOnly && SOFT_PROPOSAL_KINDS.has(kind))) {
      issues.push({
        kind: 'view',
        detail: `the proposed ${kind} view was withheld: the answer's check did not pass`,
      });
    } else if (kind === 'callers') {
      // Contract v3 13.2: only from a fact base; never across sources, never by name. Built from facts in a later unit.
      if (!input.hasFacts && input.engine === undefined) {
        // Auditor-2 note 2: an evidence-only card, if the answer has one, wins over the no-fact-base card.
        issues.push({
          kind: 'view',
          detail: 'the callers view was not sent: callers need a fact base for this source',
        });
        const card =
          input.establishes === 'answer' ? valueCardFrom(input.lead, cited, scope) : null;
        const checkedCard = card ? checkView(card, ctx) : null;
        return { view: checkedCard?.ok ? checkedCard.view : NO_FACT_BASE, issues };
      }
      // Unit 33: a proposed callers view is never taken as it is; the engine's own view (below) may be.
      issues.push({
        kind: 'view',
        detail: input.hasFacts
          ? 'the callers view was not sent: callers from the fact base come in a later unit'
          : 'the proposed callers view was not sent: callers come only from the engine index',
      });
    } else {
      const checked = checkView(
        fromProposal(p, scope.sourceId, scope.snapshot, input.sourceByName),
        ctx,
      );
      // 24bi: a value card that passes its check is still withheld unless its line passes the evidence-only card's gate.
      if (checked.ok && kind === 'value' && !proposedValueHolds(p, scope))
        issues.push({
          kind: 'view',
          detail:
            'the proposed value view was withheld: its line is not one the evidence-only card would take',
        });
      else if (checked.ok) {
        // Unit 50 (P4b): a worker-proved view (DeclaredValueView + fallback ladder, callers, or chain)
        // wins over a flat un-declared model value proposal; when the engine declines, the proposal stands.
        if (kind === 'value') {
          const sent = tryEngine();
          if (sent) return { view: sent, issues };
        }
        return { view: checked.view, issues };
      } else
        issues.push({
          kind: 'view',
          detail: `the proposed ${kind} view was not sent: ${checked.reason}`,
        });
    }
  }
  // Unit 33 / 50: the engine's callers, chain or declared value view, built from its index, before the evidence-only card.
  const sent = tryEngine();
  if (sent) return { view: sent, issues };
  let candidate: View | null = null;
  if (input.establishes === 'answer' && input.checkOk !== false)
    candidate = valueCardFrom(input.lead, cited, scope);
  else if (input.establishes === 'not-established')
    candidate = notEstablishedFrom(input.lead, cited, scope);
  if (!candidate) return { view: null, issues };
  const checked = checkView(candidate, ctx);
  if (checked.ok) return { view: checked.view, issues };
  return {
    view: null,
    issues: [
      ...issues,
      { kind: 'view', detail: `the ${candidate.kind} view was not sent: ${checked.reason}` },
    ],
  };
}
