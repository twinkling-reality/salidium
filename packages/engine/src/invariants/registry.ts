/**
 * Deterministic `InvariantRegistry` and structural invariant verifier.
 *
 * Allows repositories or callers to declare or auto-extract verifiable architectural invariants
 * anchored to verified `Loc[]` and symbol/subsystem IDs:
 * - `layer-boundary`: forbidden cross-layer import/dependency edges
 * - `zero-cycles`: dependency-cycle prohibition across subsystems
 * - `contract-parity`: required matched consumer/provider boundary contracts
 * - `soundness-ceiling`: compiler soundness upper bound (honestly `unverified` without complete PreciseIndex)
 * - `coupling-threshold`: subsystem fan-in/fan-out and symbol fan-in ceilings
 * - `boundary-test-required`: protocol boundary handlers must carry test coverage
 */

import { lstatSync } from 'node:fs';
import { join, posix } from 'node:path';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  excludeReason,
  inPrefixes,
  isTestLikePath,
  isTestPath,
  type Loc,
  overlaySensitiveEntry,
  safeRelPath,
  scrubText,
} from '@salidium/views';
import {
  type ArchGap,
  computeWholeArchMap,
  repoImportsOf,
  type WholeArchMap,
} from '../analytics/analytics.ts';
import { extractLinks } from '../links/extract.ts';
import { moduleCycles } from '../links/module-cycles.ts';
import { importFamily } from '../links/repo-imports.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { Endpoint, LinkKind, SourceLinks } from '../links/types.ts';
import type { PreciseIndex } from '../precise/index.ts';
import { gitSync } from '../repo/git.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
import type { NotRead } from '../review/notRead.ts';
import { SymbolIndex } from '../symbols/symbols.ts';

export type InvariantSeverity = 'must' | 'should';

export type InvariantRuleKind =
  | 'layer-boundary'
  | 'zero-cycles'
  | 'contract-parity'
  | 'soundness-ceiling'
  | 'coupling-threshold'
  | 'boundary-test-required';

interface BaseInvariantRule {
  id: string;
  description: string;
  severity: InvariantSeverity;
  scopePrefix?: string;
}

export interface LayerBoundaryRule extends BaseInvariantRule {
  kind: 'layer-boundary';
  fromPrefix: string;
  forbiddenTargetPrefixes: string[];
}

export interface ZeroCyclesRule extends BaseInvariantRule {
  kind: 'zero-cycles';
  archDepth?: number;
}

export interface ContractParityRule extends BaseInvariantRule {
  kind: 'contract-parity';
  contractKinds?: LinkKind[];
  requireProviderForUses?: boolean;
  requireConsumerForProviders?: boolean;
}

export interface SoundnessCeilingRule extends BaseInvariantRule {
  kind: 'soundness-ceiling';
  maxOpenSites: number;
  requiredCompleteSymbols?: string[];
}

export interface CouplingThresholdRule extends BaseInvariantRule {
  kind: 'coupling-threshold';
  archDepth?: number;
  maxSubsystemFanIn?: number;
  maxSubsystemFanOut?: number;
  maxSymbolFanIn?: number;
}

export interface BoundaryTestRequiredRule extends BaseInvariantRule {
  kind: 'boundary-test-required';
}

export type InvariantRule =
  | LayerBoundaryRule
  | ZeroCyclesRule
  | ContractParityRule
  | SoundnessCeilingRule
  | CouplingThresholdRule
  | BoundaryTestRequiredRule;

export interface InvariantViolation {
  ruleId: string;
  kind: InvariantRuleKind;
  severity: InvariantSeverity;
  message: string;
  nodeIds: string[];
  evidence: Loc[];
}

export interface InvariantRuleResult {
  ruleId: string;
  kind: InvariantRuleKind;
  severity: InvariantSeverity;
  description: string;
  status: 'pass' | 'fail' | 'unverified';
  /** Not checked because the caller asked for other folders. Such a rule stops no gate. */
  outOfScope?: true;
  /** Folders that the rule names and that hold no file. */
  absent?: string[];
  summary: string;
  violations: InvariantViolation[];
}

export interface InvariantCheckReport {
  sourceId: string;
  commit: string;
  totalRules: number;
  passed: number;
  failed: number;
  unverified: number;
  mustFailed: number;
  /** Rules of severity `must` that could not be checked. A gate does not pass with one of them. */
  mustUnverified: number;
  results: InvariantRuleResult[];
  violations: InvariantViolation[];
  /** What stops a gate although no rule is broken: a rules file or a must-rule that was not checked. */
  notRead: NotRead[];
  /** Present when the change that is checked also changes the rules. */
  rulesChange?: RulesChange;
  elapsedMs: number;
}

/** What a change does to the rules themselves, by the ids of the rules. */
export interface RulesChange {
  added: string[];
  removed: string[];
  changed: string[];
  /** The same in one or two sentences. */
  text: string;
}

export interface VerifyInvariantsInput {
  sourceId: string;
  snapshot: OpenSnapshot;
  rules: readonly InvariantRule[];
  symbols?: SymbolIndex | null;
  precise?: PreciseIndex | null;
  sourceLinks?: SourceLinks | null;
  workspaceLinks?: WorkspaceLinks | null;
  prefixes?: readonly string[];
  scrubRoots?: readonly string[];
  /** The files that a change adds or edits, when a change is checked. */
  edited?: ReadonlySet<string>;
}

export const REPO_INVARIANTS_PATH = '.salidium/invariants.json';

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SAFE_SYMBOL_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,127}$/;
const VALID_LINK_KINDS = new Set<LinkKind>(['package', 'http', 'interface', 'name', 'bridge']);
const MAX_RULES = 64;
const MAX_FORBIDDEN_TARGETS = 24;
/** A rule is not looked at further behind so many. */
export const MAX_VIOLATIONS_PER_RULE = 24;

function cleanText(raw: string, roots: readonly string[] = []): string {
  return (
    scrubText(raw, roots, 500)
      .replace(/[\u2014\u2013]/g, '-')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control-character sanitization
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ' ')
      .trim()
  );
}

function normalizeRulePrefix(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
  if (trimmed.length === 0 || trimmed.length > 256) return null;
  if (safeRelPath(trimmed) !== trimmed) return null;
  return trimmed;
}

function matchesPrefix(path: string, prefix: string): boolean {
  if (prefix === '') return true;
  return path === prefix || path.startsWith(`${prefix}/`);
}

function matchesAnyFile(paths: Iterable<string>, prefix: string): boolean {
  for (const path of paths) if (matchesPrefix(path, prefix)) return true;
  return false;
}

function makeLoc(
  sourceId: string,
  commit: string,
  path: string,
  startLine: number,
  endLine: number,
  maxLines: number,
): Loc {
  const safeMax = Math.max(1, maxLines);
  const s = Math.max(1, Math.min(safeMax, Math.floor(startLine)));
  const e = Math.max(s, Math.min(safeMax, Math.min(s + 24, Math.floor(endLine))));
  return { sourceId, commit, path, startLine: s, endLine: e };
}

/**
 * Parses and validates an untrusted invariant specification fail-closed.
 * Invalid entries are rejected cleanly; throws if top-level shape is malformed.
 */
export function parseInvariantConfig(
  raw: unknown,
): { ok: true; rules: InvariantRule[] } | { ok: false; error: string } {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as Record<string, unknown>).rules)
      ? ((raw as Record<string, unknown>).rules as unknown[])
      : null;

  if (!list)
    return {
      ok: false,
      error: 'invariant config must be an array or an object with a rules array',
    };
  if (list.length > MAX_RULES)
    return { ok: false, error: `at most ${MAX_RULES} invariant rules are allowed` };

  const rules: InvariantRule[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `rule at index ${i} must be an object` };
    }
    const o = item as Record<string, unknown>;
    if (typeof o.id !== 'string' || !SAFE_ID_RE.test(o.id.trim())) {
      return { ok: false, error: `rule at index ${i} has invalid id` };
    }
    const id = o.id.trim();
    if (seenIds.has(id)) return { ok: false, error: `duplicate invariant rule id "${id}"` };
    seenIds.add(id);

    const severity: InvariantSeverity = o.severity === 'should' ? 'should' : 'must';
    const description =
      typeof o.description === 'string' && o.description.trim().length > 0
        ? cleanText(o.description).slice(0, 240)
        : `Architectural invariant ${id}`;

    let scopePrefix: string | undefined;
    if (o.scopePrefix !== undefined) {
      const p = normalizeRulePrefix(o.scopePrefix);
      if (!p) return { ok: false, error: `rule "${id}" has invalid scopePrefix` };
      scopePrefix = p;
    }

    /** A number that a rule may leave out. One that is there and is wrong would be a limit that is off. */
    let wrong: string | undefined;
    const whole = (name: string, min: number, max: number): number | undefined => {
      const value = o[name];
      if (value === undefined || value === null) return undefined;
      if (typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max)
        return value;
      wrong ??= `rule "${id}" needs a whole number ${max === Number.MAX_SAFE_INTEGER ? `of ${min} or more` : `from ${min} to ${max}`} for ${name}`;
      return undefined;
    };

    switch (o.kind) {
      case 'layer-boundary': {
        const fromPrefix = normalizeRulePrefix(o.fromPrefix);
        if (!fromPrefix) return { ok: false, error: `rule "${id}" requires a valid fromPrefix` };
        if (
          !Array.isArray(o.forbiddenTargetPrefixes) ||
          o.forbiddenTargetPrefixes.length === 0 ||
          o.forbiddenTargetPrefixes.length > MAX_FORBIDDEN_TARGETS
        ) {
          return {
            ok: false,
            error: `rule "${id}" requires 1..${MAX_FORBIDDEN_TARGETS} forbiddenTargetPrefixes`,
          };
        }
        const forbiddenTargetPrefixes: string[] = [];
        for (const rawTarget of o.forbiddenTargetPrefixes) {
          const tp = normalizeRulePrefix(rawTarget);
          if (!tp) return { ok: false, error: `rule "${id}" has invalid forbiddenTargetPrefix` };
          forbiddenTargetPrefixes.push(tp);
        }
        rules.push({
          id,
          description,
          severity,
          kind: 'layer-boundary',
          fromPrefix,
          forbiddenTargetPrefixes,
          ...(scopePrefix ? { scopePrefix } : {}),
        });
        break;
      }
      case 'zero-cycles': {
        const archDepth = whole('archDepth', 1, 4);
        if (wrong !== undefined) return { ok: false, error: wrong };
        rules.push({
          id,
          description,
          severity,
          kind: 'zero-cycles',
          ...(archDepth !== undefined ? { archDepth } : {}),
          ...(scopePrefix ? { scopePrefix } : {}),
        });
        break;
      }
      case 'contract-parity': {
        let contractKinds: LinkKind[] | undefined;
        if (o.contractKinds !== undefined) {
          if (!Array.isArray(o.contractKinds))
            return { ok: false, error: `rule "${id}" contractKinds must be an array` };
          contractKinds = [];
          for (const k of o.contractKinds) {
            if (typeof k !== 'string' || !VALID_LINK_KINDS.has(k as LinkKind)) {
              return { ok: false, error: `rule "${id}" has invalid contract kind` };
            }
            contractKinds.push(k as LinkKind);
          }
        }
        rules.push({
          id,
          description,
          severity,
          kind: 'contract-parity',
          ...(contractKinds ? { contractKinds } : {}),
          requireProviderForUses: o.requireProviderForUses !== false,
          requireConsumerForProviders: o.requireConsumerForProviders === true,
          ...(scopePrefix ? { scopePrefix } : {}),
        });
        break;
      }
      case 'soundness-ceiling': {
        if (
          typeof o.maxOpenSites !== 'number' ||
          !Number.isInteger(o.maxOpenSites) ||
          o.maxOpenSites < 0 ||
          o.maxOpenSites > 100_000
        ) {
          return { ok: false, error: `rule "${id}" requires integer maxOpenSites >= 0` };
        }
        let requiredCompleteSymbols: string[] | undefined;
        if (o.requiredCompleteSymbols !== undefined) {
          if (!Array.isArray(o.requiredCompleteSymbols) || o.requiredCompleteSymbols.length > 32) {
            return {
              ok: false,
              error: `rule "${id}" requiredCompleteSymbols must be an array of up to 32 symbol names`,
            };
          }
          requiredCompleteSymbols = [];
          for (const sym of o.requiredCompleteSymbols) {
            if (typeof sym !== 'string' || !SAFE_SYMBOL_RE.test(sym.trim())) {
              return { ok: false, error: `rule "${id}" has invalid requiredCompleteSymbol` };
            }
            requiredCompleteSymbols.push(sym.trim());
          }
        }
        rules.push({
          id,
          description,
          severity,
          kind: 'soundness-ceiling',
          maxOpenSites: o.maxOpenSites,
          ...(requiredCompleteSymbols ? { requiredCompleteSymbols } : {}),
          ...(scopePrefix ? { scopePrefix } : {}),
        });
        break;
      }
      case 'coupling-threshold': {
        const archDepth = whole('archDepth', 1, 4);
        const [maxSubsystemFanIn, maxSubsystemFanOut, maxSymbolFanIn] = [
          'maxSubsystemFanIn',
          'maxSubsystemFanOut',
          'maxSymbolFanIn',
        ].map((name) => whole(name, 0, Number.MAX_SAFE_INTEGER));
        if (wrong !== undefined) return { ok: false, error: wrong };
        if (
          maxSubsystemFanIn === undefined &&
          maxSubsystemFanOut === undefined &&
          maxSymbolFanIn === undefined
        ) {
          return { ok: false, error: `rule "${id}" must set at least one coupling threshold` };
        }
        rules.push({
          id,
          description,
          severity,
          kind: 'coupling-threshold',
          ...(archDepth !== undefined ? { archDepth } : {}),
          ...(maxSubsystemFanIn !== undefined ? { maxSubsystemFanIn } : {}),
          ...(maxSubsystemFanOut !== undefined ? { maxSubsystemFanOut } : {}),
          ...(maxSymbolFanIn !== undefined ? { maxSymbolFanIn } : {}),
          ...(scopePrefix ? { scopePrefix } : {}),
        });
        break;
      }
      case 'boundary-test-required': {
        rules.push({
          id,
          description,
          severity,
          kind: 'boundary-test-required',
          ...(scopePrefix ? { scopePrefix } : {}),
        });
        break;
      }
      default:
        return {
          ok: false,
          error: `rule "${id}" has the unknown kind "${cleanText(String(o.kind)).slice(0, 40)}"`,
        };
    }
  }

  return { ok: true, rules };
}

/** What the rules file of one state of a repository holds. One that cannot be used is not "no rules". */
export type RepoRules =
  | { state: 'absent' }
  | { state: 'read'; rules: InvariantRule[] }
  | { state: 'unusable'; reason: string };

const MAX_RULES_FILE_CHARS = 200_000;

/** Some editors begin a file with a byte order mark, and JSON does not know it. */
export const withoutMark = (text: string): string => text.replace(/^\uFEFF/, '');

/** Reads `.salidium/invariants.json` from a redacted `OpenSnapshot`, never from the raw filesystem. */
export function readRepoRules(snapshot: OpenSnapshot): RepoRules {
  const file = snapshot.read(REPO_INVARIANTS_PATH);
  if (!file) {
    const dropped = snapshot.manifest.dropped?.find((d) => d.path === REPO_INVARIANTS_PATH);
    return dropped
      ? { state: 'unusable', reason: `the file could not be read (${dropped.reason})` }
      : { state: 'absent' };
  }
  if (file.text.length > MAX_RULES_FILE_CHARS) {
    return { state: 'unusable', reason: 'the file is longer than 200,000 characters' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutMark(file.text));
  } catch (error) {
    // The rest of the message quotes the file.
    const place = /line \d+ column \d+/.exec(error instanceof Error ? error.message : '')?.[0];
    return { state: 'unusable', reason: `not valid JSON${place ? ` (${place})` : ''}` };
  }
  const checked = parseInvariantConfig(parsed);
  return checked.ok
    ? { state: 'read', rules: checked.rules }
    : { state: 'unusable', reason: checked.error };
}

/** The rules of a repository, and none when its rules file is absent or cannot be used. */
export function loadRepoInvariants(snapshot: OpenSnapshot): InvariantRule[] {
  const found = readRepoRules(snapshot);
  return found.state === 'read' ? found.rules : [];
}

/** Why the rules of a file are not checked, for `notRead`. Empty when they are, or when there is no file. */
export function rulesNotRead(found: RepoRules): NotRead[] {
  if (found.state !== 'unusable') return [];
  return [
    {
      path: REPO_INVARIANTS_PATH,
      reason: `the rules in this file were not checked, because it cannot be used: ${found.reason}`,
    },
  ];
}

/** What a person should know about the rules, although it stops nothing. One sentence or two each. */
export function rulesNotes(snapshot: OpenSnapshot, report?: InvariantCheckReport): string[] {
  const some = (all: readonly string[]): string =>
    `${cleanText(all.slice(0, 5).join(', '))}${all.length > 5 ? ` and ${all.length - 5} more` : ''}`;
  const elsewhere = snapshot.manifest.files.flatMap(({ path }) =>
    path.endsWith(`/${REPO_INVARIANTS_PATH}`) ? [path] : [],
  );
  // A must-rule that was not checked for this is in `notRead`.
  const empty = (report?.results ?? []).flatMap((r) =>
    r.absent && !(r.severity === 'must' && r.status === 'unverified')
      ? [`${r.ruleId} (${r.absent.join(', ')})`]
      : [],
  );
  return [
    ...(empty.length > 0
      ? [
          `${empty.length === 1 ? 'This rule names' : 'These rules name'} a folder without files: ${some(empty)}. Correct the rule if the folder has another name now.`,
        ]
      : []),
    ...(elsewhere.length > 0
      ? [
          `${some(elsewhere)} ${elsewhere.length === 1 ? 'is' : 'are'} not used. Salidium reads only ${REPO_INVARIANTS_PATH} at the top of the repository.`,
        ]
      : []),
  ];
}

/**
 * A rules file that lies on the disk and is in none of the states that were checked: git ignores it, or
 * it is not committed and only commits were looked at. Between two commits (`range`) a file that is just
 * not committed yet is no part of the question, so only an ignored one is told.
 */
export function rulesOnDiskOnly(
  repoRoot: string,
  states: readonly OpenSnapshot[],
  range = false,
): NotRead[] {
  if (states.some((state) => readRepoRules(state).state !== 'absent')) return [];
  try {
    if (!lstatSync(join(repoRoot, REPO_INVARIANTS_PATH)).isFile()) return [];
  } catch {
    return [];
  }
  if (range && gitSync(repoRoot, ['check-ignore', '--', REPO_INVARIANTS_PATH]) === null) return [];
  return [
    {
      path: REPO_INVARIANTS_PATH,
      reason:
        'the rules in this file were not checked, because git ignores it or it is not committed. Add it to git, or name it with --invariants',
    },
  ];
}

function rulesChangeText(added: string[], removed: string[], changed: string[]): string {
  const parts = [
    ...(removed.length > 0 ? [`${removed.join(', ')} taken out`] : []),
    ...(changed.length > 0 ? [`${changed.join(', ')} changed`] : []),
    ...(added.length > 0 ? [`${added.join(', ')} added`] : []),
  ];
  const kept = removed.length + changed.length > 0;
  return `The rules in ${REPO_INVARIANTS_PATH} are edited too: ${parts.join('; ')}.${kept ? ' The rules from before were checked.' : ''}`;
}

const hasFolder = (snapshot: OpenSnapshot, folder: string): boolean =>
  snapshot.manifest.files.some((f) => matchesPrefix(f.path, folder)) ||
  snapshot.manifest.dropped.some((f) => matchesPrefix(f.path, folder));

/**
 * Where a folder of a rule went: the folders that have at least half of its files now, by their place
 * in it or by their text. Empty when the folder is still there, was not there, or is really gone.
 */
function movedTo(before: OpenSnapshot, after: OpenSnapshot, folder: string): string[] {
  const old = before.manifest.files.filter((f) => matchesPrefix(f.path, folder));
  if (old.length === 0 || hasFolder(after, folder)) return [];
  const known = new Set(before.manifest.files.map((f) => f.path));
  const byName = new Map<string, string[]>();
  const byText = new Map<string, string>();
  for (const { path, sha256 } of after.manifest.files) {
    if (known.has(path)) continue;
    const name = posix.basename(path);
    byName.set(name, [...(byName.get(name) ?? []), path]);
    byText.set(sha256, path);
  }
  const files = new Map<string, string[]>();
  for (const { path, sha256 } of old) {
    const inside = path === folder ? posix.basename(path) : path.slice(folder.length + 1);
    const tops = (byName.get(posix.basename(path)) ?? [])
      .slice(0, 40)
      .flatMap((p) => (p.endsWith(`/${inside}`) ? [p.slice(0, -inside.length - 1)] : []));
    const same = byText.get(sha256);
    if (tops.length === 0 && same !== undefined) tops.push(posix.dirname(same));
    for (const top of tops) files.set(top, [...(files.get(top) ?? []), path]);
  }
  const found = new Set<string>();
  const places: string[] = [];
  for (const [top, paths] of [...files].sort(
    (a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1),
  )) {
    if (paths.every((path) => found.has(path))) continue;
    for (const path of paths) found.add(path);
    places.push(top);
    if (found.size * 2 >= old.length) return places;
  }
  return [];
}

/** The folders that a rule names, by what they are for. */
const foldersOf = (rule: InvariantRule | undefined): readonly string[][] => [
  rule?.kind === 'layer-boundary' ? [rule.fromPrefix] : [],
  rule?.kind === 'layer-boundary' ? rule.forbiddenTargetPrefixes : [],
  rule?.scopePrefix ? [rule.scopePrefix] : [],
];

/**
 * Checks a change with the rules from before it, so that it cannot take away the rule that stops it.
 * Rules that it adds are checked too, and a rule that it changes is checked in both forms. When a folder
 * of a rule gets another name, the rule does not hold there until it names the new one.
 */
export function verifyInvariantsOfChange(
  input: Omit<VerifyInvariantsInput, 'rules'> & {
    before: OpenSnapshot;
    /** Rules of the caller. One with the id of a rule of the repository takes its place. */
    extraRules?: readonly InvariantRule[];
    /** What the caller knows about rules that are in neither state (`rulesOnDiskOnly`). */
    rulesNotSeen?: readonly NotRead[];
  },
): InvariantCheckReport | undefined {
  const { before, extraRules = [], rulesNotSeen = [], ...rest } = input;
  const now = readRepoRules(input.snapshot);
  const then = before === input.snapshot ? now : readRepoRules(before);
  const own = new Set(extraRules.map((r) => r.id));
  const rulesOf = (found: RepoRules): InvariantRule[] =>
    found.state === 'read' ? found.rules.filter((r) => !own.has(r.id)) : [];
  const thenById = new Map(rulesOf(then).map((r) => [r.id, r]));
  const nowById = new Map(rulesOf(now).map((r) => [r.id, r]));

  const added = [...nowById.keys()].filter((id) => !thenById.has(id));
  const changed = [...nowById.keys()].filter(
    (id) => thenById.has(id) && !isDeepStrictEqual(thenById.get(id), nowById.get(id)),
  );
  const removed = now.state === 'read' ? [...thenById.keys()].filter((id) => !nowById.has(id)) : [];

  const notRead = [...rulesNotRead(now), ...rulesNotSeen];
  if (now.state === 'absent' && then.state !== 'absent') {
    notRead.push({
      path: REPO_INVARIANTS_PATH,
      reason:
        'the rules file is deleted. The rules from before were checked, and later changes would have none',
    });
  }
  const rulesChange: RulesChange | undefined =
    then.state === 'unusable' && now.state === 'read'
      ? {
          added,
          removed,
          changed,
          text: `${REPO_INVARIANTS_PATH} could not be used before (${then.reason}). The rules in it now were checked.`,
        }
      : then.state === 'read' && added.length + removed.length + changed.length > 0
        ? { added, removed, changed, text: rulesChangeText(added, removed, changed) }
        : undefined;

  const rules = [
    ...thenById.values(),
    ...added.map((id) => nowById.get(id) as InvariantRule),
    ...extraRules,
  ];
  if (rules.length === 0 && notRead.length === 0 && !rulesChange) return undefined;

  const old = new Map(before.manifest.files.map((f) => [f.path, f.sha256]));
  const edited = new Set(
    input.snapshot.manifest.files.flatMap((f) => (old.get(f.path) === f.sha256 ? [] : [f.path])),
  );
  const report = verifyInvariants({ ...rest, rules, edited });
  const next = changed.map((id) => nowById.get(id) as InvariantRule);
  const fresh = next.length === 0 ? [] : verifyInvariants({ ...rest, rules: next, edited }).results;
  // The old form of a rule may name a folder that this change renames. Then the new one counts.
  const settled = new Set(fresh.filter((r) => r.status !== 'unverified').map((r) => r.ruleId));
  const givenBefore = new Map([...thenById, ...extraRules.map((r) => [r.id, r] as const)]);
  /** The first folder of a rule that has another name now, which the rule does not name. */
  const renamed = (rule: InvariantRule): string | undefined => {
    const named = foldersOf(nowById.get(rule.id));
    for (const [use, folders] of foldersOf(rule).entries())
      for (const folder of folders) {
        const to = (
          before === input.snapshot ? [] : movedTo(before, input.snapshot, folder)
        ).filter((place) => !named[use]?.some((f) => matchesPrefix(place, f)));
        if (to.length > 0)
          return `${folder} is ${to.join(' and ')} now. Name ${to.length === 1 ? 'that folder' : 'those folders'} in the rule, so that it holds there too.`;
      }
    return undefined;
  };
  report.results = [
    ...report.results.flatMap((r): InvariantRuleResult[] => {
      const rule = givenBefore.get(r.ruleId);
      if (rule === undefined) return [r];
      const summary = r.status === 'fail' || r.outOfScope ? undefined : renamed(rule);
      if (summary !== undefined)
        return [{ ...r, status: 'unverified', summary: cleanText(summary, rest.scrubRoots) }];
      if (changed.includes(r.ruleId))
        return r.status === 'unverified' && settled.has(r.ruleId)
          ? []
          : [{ ...r, summary: `As it was before: ${r.summary}` }];
      // The folder is gone, and its rule with it.
      const over = foldersOf(rule).some(
        (f, use) => use !== 1 && f.some((p) => !hasFolder(input.snapshot, p)),
      );
      return r.status === 'unverified' && removed.includes(r.ruleId) && over ? [] : [r];
    }),
    ...fresh,
  ];
  countResults(report);
  return {
    ...report,
    notRead: [...notRead, ...report.notRead],
    ...(rulesChange ? { rulesChange } : {}),
  };
}

/**
 * Deterministically extracts baseline architectural invariants from a repository's verified
 * structure (e.g., zero-cycle check, clean core/live separation when present, boundary test rule).
 */
export function extractBaselineInvariants(input: {
  snapshot: OpenSnapshot;
  precise?: PreciseIndex | null;
  archDepth?: number;
  prefixes?: readonly string[];
}): InvariantRule[] {
  const depth = Math.max(1, Math.min(4, input.archDepth ?? 2));
  const rules: InvariantRule[] = [];
  const arch = computeWholeArchMap(input.snapshot, '', depth, input.prefixes);

  // 1. If the repository currently has zero subsystem cycles, codify zero-cycles as a baseline invariant.
  // Not where that cannot be known, because the gate could never pass.
  if (
    arch.modules.length >= 2 &&
    moduleCycles(arch.edges, 1).length === 0 &&
    openCycle(arch).length === 0
  ) {
    rules.push({
      id: 'INV-ZERO-CYCLES',
      kind: 'zero-cycles',
      severity: 'must',
      description: 'Subsystem dependency graph must remain acyclic.',
      archDepth: depth,
    });
  }

  // 2. If well-known clean architecture layers exist (e.g. core vs ui/live/server), add layer-boundary rules.
  const paths = input.snapshot.manifest.files.map((f) => f.path);
  const hasPrefix = (pref: string): boolean => paths.some((p) => matchesPrefix(p, pref));

  const candidateBoundaries: Array<{
    id: string;
    from: string;
    forbidden: string[];
    desc: string;
  }> = [
    {
      id: 'INV-CORE-NO-LIVE',
      from: 'service/src/core',
      forbidden: ['service/src/live', 'service/src/rooms'],
      desc: 'Core engine modules must not import live server or room modules.',
    },
    {
      id: 'INV-PACKAGES-CORE-NO-UI',
      from: 'packages/core',
      forbidden: ['packages/ui', 'packages/cli'],
      desc: 'Core package must not depend on UI or CLI packages.',
    },
    {
      id: 'INV-PACKAGES-ENGINE-NO-UI',
      from: 'packages/engine',
      forbidden: ['packages/ui', 'packages/cli', 'packages/daemon'],
      desc: 'Headless engine package must not depend on UI, CLI, or daemon packages.',
    },
    {
      id: 'INV-SRC-CORE-NO-UI',
      from: 'src/core',
      forbidden: ['src/ui', 'src/api'],
      desc: 'Core modules must not import UI or API transport modules.',
    },
  ];

  for (const cand of candidateBoundaries) {
    if (!hasPrefix(cand.from)) continue;
    const presentForbidden = cand.forbidden.filter((f) => hasPrefix(f));
    if (presentForbidden.length === 0) continue;
    rules.push({
      id: cand.id,
      kind: 'layer-boundary',
      severity: 'must',
      description: cand.desc,
      fromPrefix: cand.from,
      forbiddenTargetPrefixes: presentForbidden,
    });
  }

  // 3. Protocol boundary contract parity (no unmatched consumer calls).
  rules.push({
    id: 'INV-CONTRACT-PARITY',
    kind: 'contract-parity',
    severity: 'should',
    description: 'Every protocol consumer endpoint should resolve to a matching provider in scope.',
    contractKinds: ['http', 'bridge', 'interface'],
    requireProviderForUses: true,
    requireConsumerForProviders: false,
  });

  // 4. Compiler soundness ceiling when PreciseIndex is warm and complete.
  if (input.precise && input.precise.buildComplete) {
    let totalOpen = 0;
    for (const d of input.precise.decls) {
      if (d.overload || isTestPath(d.path)) continue;
      totalOpen += input.precise.callers(d.id).tier.open;
    }
    rules.push({
      id: 'INV-SOUNDNESS-CEILING',
      kind: 'soundness-ceiling',
      severity: 'should',
      description: `Open compiler soundness sites must not exceed baseline ceiling (${totalOpen}).`,
      maxOpenSites: totalOpen,
    });
  }

  return rules;
}

/** The first few reasons why a rule could not be checked, and how many more there are. */
function whyOpen(reasons: Iterable<string>): string {
  const all = [...new Set(reasons)];
  const more = all.length > 3 ? ` (and ${(all.length - 3).toLocaleString('en-US')} more)` : '';
  return `${all.slice(0, 3).join('; ')}${more}`;
}

/** Why a cycle may be there that no known import shows. Empty when the gaps cannot close one. */
function openCycle(arch: WholeArchMap): string[] {
  if (arch.gaps.length === 0) return [];
  const why = new Map<string, string>();
  for (const { from, to, reason } of arch.gaps)
    for (const target of to)
      if (!why.has(`${from}\0${target}`)) why.set(`${from}\0${target}`, reason);
  const maybe = [...why.keys()].map((key) => {
    const [from, to] = key.split('\0') as [string, string];
    return { from, to };
  });
  const known = new Set(arch.edges.map((e) => `${e.from}\0${e.to}`));
  return moduleCycles([...arch.edges, ...maybe]).flatMap((cycle) =>
    cycle.flatMap((from, i) => {
      const key = `${from}\0${cycle[(i + 1) % cycle.length]}`;
      return known.has(key) ? [] : (why.get(key) ?? []);
    }),
  );
}

/**
 * Verifies a set of architectural invariants deterministically against an `OpenSnapshot` and
 * engine indexes, returning Loc-anchored violations with strict soundness honesty.
 */
const ALLOWED_MANIFEST_CACHE = new WeakMap<
  OpenSnapshot,
  Map<
    string,
    { filesRef: readonly unknown[]; fileSet: Set<string>; lineCounts: Map<string, number> }
  >
>();

/** Fills in everything in a report that follows from its results. */
function countResults(report: InvariantCheckReport): InvariantCheckReport {
  const { results } = report;
  const count = (status: InvariantRuleResult['status']) =>
    results.filter((r) => r.status === status);
  const mustUnverified = count('unverified').filter((r) => r.severity === 'must' && !r.outOfScope);
  report.totalRules = results.length;
  report.passed = count('pass').length;
  report.failed = count('fail').length;
  report.unverified = count('unverified').length;
  report.mustFailed = count('fail').filter((r) => r.severity === 'must').length;
  report.mustUnverified = mustUnverified.length;
  report.violations = results.flatMap((r) => r.violations);
  report.notRead = mustUnverified.map((r) => ({
    path: null,
    reason: `rule ${r.ruleId} was not checked: ${r.summary.replace(/\.$/, '')}`,
  }));
  return report;
}

export function verifyInvariants(input: VerifyInvariantsInput): InvariantCheckReport {
  const started = performance.now();
  const { sourceId, snapshot } = input;
  const roots = input.scrubRoots ?? [];
  const symbols = input.symbols ?? SymbolIndex.build(snapshot);
  const precise = input.precise ?? null;
  const sourceLinks = input.sourceLinks ?? extractLinks(sourceId, snapshot, { deadlineMs: 1_500 });
  const workspaceLinks = input.workspaceLinks ?? null;
  const prefixKey =
    input.prefixes && input.prefixes.length > 0 ? input.prefixes.join('\u0001') : '*';
  let byPrefixManifest = ALLOWED_MANIFEST_CACHE.get(snapshot);
  const cachedManifest = byPrefixManifest?.get(prefixKey);
  let lineCounts: Map<string, number>;
  let fileSet: Set<string>;
  if (cachedManifest && cachedManifest.filesRef === snapshot.manifest.files) {
    lineCounts = cachedManifest.lineCounts;
    fileSet = cachedManifest.fileSet;
  } else {
    lineCounts = new Map<string, number>();
    fileSet = new Set<string>();
    for (const mf of snapshot.manifest.files) {
      if (
        safeRelPath(mf.path) !== mf.path ||
        excludeReason(mf.path) !== null ||
        overlaySensitiveEntry(mf.path)
      )
        continue;
      if (input.prefixes && input.prefixes.length > 0 && !inPrefixes(mf.path, input.prefixes))
        continue;
      fileSet.add(mf.path);
      lineCounts.set(mf.path, Math.max(1, mf.lines));
    }
    if (!byPrefixManifest) {
      byPrefixManifest = new Map();
      ALLOWED_MANIFEST_CACHE.set(snapshot, byPrefixManifest);
    }
    byPrefixManifest.set(prefixKey, { filesRef: snapshot.manifest.files, fileSet, lineCounts });
  }

  /** Why a rule about endpoints cannot be checked. */
  const linksOpen = sourceLinks.stats.partial
    ? 'Not all files were searched for endpoints, because it took too long or there are too many.'
    : null;
  const results: InvariantRuleResult[] = [];

  // Each file holds at most `MAX_RULES`. What comes together from two of them is all checked.
  for (const rule of input.rules) {
    const violations: InvariantViolation[] = [];

    const [field, folder] =
      rule.kind === 'layer-boundary' && !matchesAnyFile(fileSet, rule.fromPrefix)
        ? ['fromPrefix', rule.fromPrefix]
        : ['scopePrefix', rule.scopePrefix ?? ''];
    if (folder !== '' && !matchesAnyFile(fileSet, folder)) {
      const elsewhere = snapshot.manifest.files.some((f) => matchesPrefix(f.path, folder));
      results.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        description: rule.description,
        status: 'unverified',
        ...(elsewhere ? { outOfScope: true as const } : { absent: [folder] }),
        summary: elsewhere
          ? `${folder} is outside of the folders that were asked for, so this rule was not checked.`
          : `No file matches ${folder}, so this rule checks nothing. Correct its ${field}, or take the rule out.`,
        violations: [],
      });
    } else if (rule.kind === 'layer-boundary') {
      const imports = repoImportsOf(snapshot, input.prefixes);
      const forbiddenBy = (path: string): string | undefined =>
        rule.forbiddenTargetPrefixes.find((fp) => matchesPrefix(path, fp));
      const isFrom = (path: string): boolean =>
        matchesPrefix(path, rule.fromPrefix) &&
        (!rule.scopePrefix || matchesPrefix(path, rule.scopePrefix)) &&
        !isTestPath(path);
      const familyIsForbidden = new Map<string, boolean>();
      /** Whether a file of this kind could import one from a forbidden folder at all. */
      const mayBreak = (path: string): boolean => {
        const family = importFamily(path) ?? '';
        let may = familyIsForbidden.get(family);
        if (may === undefined) {
          may = (imports.families.get(family) ?? []).some((p) => forbiddenBy(p) !== undefined);
          familyIsForbidden.set(family, may);
        }
        return may;
      };
      const absent = rule.forbiddenTargetPrefixes.filter((p) => !hasFolder(snapshot, p));
      const seenEdge = new Set<string>();
      const open: string[] = [];
      for (const [fromPath, { edges, open: unclear }] of imports.files) {
        if (!isFrom(fromPath)) continue;
        for (const { line, spec, places } of unclear)
          if (
            places.length === 0
              ? mayBreak(fromPath) || (absent.length > 0 && input.edited?.has(fromPath))
              : places.some((place) => forbiddenBy(place) !== undefined)
          )
            open.push(
              `${fromPath}:${line} imports ${spec}, and it is not clear which file that is`,
            );
        for (const { line, toPath } of edges) {
          const hitForbidden = forbiddenBy(toPath);
          const ek = `${fromPath}:${line}->${toPath}`;
          if (hitForbidden === undefined || seenEdge.has(ek)) continue;
          if (violations.length >= MAX_VIOLATIONS_PER_RULE) break;
          seenEdge.add(ek);
          const toLines = lineCounts.get(toPath);
          violations.push({
            ruleId: rule.id,
            kind: rule.kind,
            severity: rule.severity,
            message: cleanText(
              `Forbidden layer import: ${fromPath}:${line} imports ${toPath} (boundary ${rule.fromPrefix} must not depend on ${hitForbidden}).`,
              roots,
            ),
            nodeIds: [`file:${fromPath}`, `file:${toPath}`],
            evidence: [
              makeLoc(
                sourceId,
                snapshot.commit,
                fromPath,
                line,
                line,
                lineCounts.get(fromPath) ?? 1,
              ),
              // What a build writes and what is outside of the folders asked for has no text to show.
              ...(toLines === undefined
                ? []
                : [makeLoc(sourceId, snapshot.commit, toPath, 1, Math.min(10, toLines), toLines)]),
            ],
          });
        }
      }
      for (const { path, reason } of imports.notRead)
        if (isFrom(path) && mayBreak(path)) open.push(`${path} was not read: ${reason}`);
      for (const [language, paths] of imports.notFollowed)
        if (paths.some((path) => isFrom(path) && mayBreak(path)))
          open.push(`imports in ${language} files are not followed`);

      results.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        description: rule.description,
        ...(absent.length > 0 ? { absent } : {}),
        status: violations.length > 0 ? 'fail' : open.length > 0 ? 'unverified' : 'pass',
        summary: cleanText(
          violations.length > 0
            ? `${violations.length} forbidden layer import violation(s) detected.`
            : open.length > 0
              ? `Not all imports of ${rule.fromPrefix} could be followed: ${whyOpen(open)}.`
              : `No forbidden imports from ${rule.fromPrefix} into ${rule.forbiddenTargetPrefixes.join(', ')}.${absent.length > 0 ? ` No file matches ${absent.join(', ')}.` : ''}`,
          roots,
        ),
        violations,
      });
    } else if (rule.kind === 'zero-cycles') {
      const depth = Math.max(1, Math.min(4, rule.archDepth ?? 2));
      const arch = computeWholeArchMap(snapshot, rule.scopePrefix ?? '', depth, input.prefixes);
      const edgeBySubPair = new Map(arch.edges.map((e) => [`${e.from}\u0000${e.to}`, e]));
      const cycles = moduleCycles(arch.edges);
      const open = cycles.length === 0 ? openCycle(arch) : [];
      for (const cyc of cycles.slice(0, MAX_VIOLATIONS_PER_RULE)) {
        const evidence: Loc[] = [];
        for (let i = 0; i < cyc.length; i++) {
          const fromSub = cyc[i] as string;
          const toSub = cyc[(i + 1) % cyc.length] as string;
          const ae = edgeBySubPair.get(`${fromSub}\u0000${toSub}`);
          if (ae) {
            evidence.push(
              makeLoc(
                sourceId,
                snapshot.commit,
                ae.example.fromFile,
                ae.example.line,
                ae.example.line,
                lineCounts.get(ae.example.fromFile) ?? 1,
              ),
            );
          }
          if (evidence.length >= 4) break;
        }
        violations.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          message: cleanText(`Dependency cycle detected: ${cyc.join(' -> ')} -> ${cyc[0]}.`, roots),
          nodeIds: cyc.map((s) => `sub:${s}`),
          evidence,
        });
      }
      results.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        description: rule.description,
        status: violations.length > 0 ? 'fail' : open.length > 0 ? 'unverified' : 'pass',
        summary: cleanText(
          violations.length > 0
            ? `${violations.length} subsystem dependency cycle(s) detected.`
            : open.length > 0
              ? `No dependency cycle was found, but not all imports could be followed: ${whyOpen(open)}.`
              : `Verified 0 dependency cycles across ${arch.modules.length} subsystems.`,
          roots,
        ),
        violations,
      });
    } else if (rule.kind === 'contract-parity') {
      const allowedKinds =
        rule.contractKinds && rule.contractKinds.length > 0 ? new Set(rule.contractKinds) : null;
      const matchedWs = new Set<string>();
      if (workspaceLinks) {
        for (const l of workspaceLinks.links) {
          if (l.evidence === 'resolved' || l.evidence === 'matched') {
            matchedWs.add(`${l.kind}\u0000${l.key}`);
          }
        }
      }
      const grouped = new Map<
        string,
        { kind: LinkKind; key: string; provides: Endpoint[]; uses: Endpoint[] }
      >();
      for (const ep of sourceLinks.endpoints) {
        if (!fileSet.has(ep.path) || isTestPath(ep.path)) continue;
        if (rule.scopePrefix && !matchesPrefix(ep.path, rule.scopePrefix)) continue;
        if (ep.kind === 'package' || ep.role === 'peer') continue;
        if (allowedKinds && !allowedKinds.has(ep.kind)) continue;
        const gk = `${ep.kind}\u0000${ep.key}`;
        let grp = grouped.get(gk);
        if (!grp) {
          grp = { kind: ep.kind, key: ep.key, provides: [], uses: [] };
          grouped.set(gk, grp);
        }
        if (ep.role === 'provide') grp.provides.push(ep);
        else if (ep.role === 'use') grp.uses.push(ep);
      }

      for (const [gk, grp] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (matchedWs.has(gk)) continue;
        if (
          rule.requireProviderForUses !== false &&
          grp.uses.length > 0 &&
          grp.provides.length === 0
        ) {
          const ep = grp.uses[0] as Endpoint;
          violations.push({
            ruleId: rule.id,
            kind: rule.kind,
            severity: rule.severity,
            message: cleanText(
              `Unmatched ${grp.kind} consumer "${grp.key}" at ${ep.path}:${ep.line} has no provider in scope.`,
              roots,
            ),
            nodeIds: [`file:${ep.path}`],
            evidence: [
              makeLoc(
                sourceId,
                snapshot.commit,
                ep.path,
                ep.line,
                ep.line,
                lineCounts.get(ep.path) ?? 1,
              ),
            ],
          });
        } else if (
          rule.requireConsumerForProviders === true &&
          grp.provides.length > 0 &&
          grp.uses.length === 0
        ) {
          const ep = grp.provides[0] as Endpoint;
          violations.push({
            ruleId: rule.id,
            kind: rule.kind,
            severity: rule.severity,
            message: cleanText(
              `Unconsumed ${grp.kind} provider "${grp.key}" at ${ep.path}:${ep.line} has no consumer in scope.`,
              roots,
            ),
            nodeIds: [`file:${ep.path}`],
            evidence: [
              makeLoc(
                sourceId,
                snapshot.commit,
                ep.path,
                ep.line,
                ep.line,
                lineCounts.get(ep.path) ?? 1,
              ),
            ],
          });
        }
        if (violations.length >= MAX_VIOLATIONS_PER_RULE) break;
      }

      results.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        description: rule.description,
        // What seems to have no other side may have it in a file that was not searched.
        ...(linksOpen !== null
          ? { status: 'unverified' as const, summary: linksOpen, violations: [] }
          : {
              status: violations.length === 0 ? ('pass' as const) : ('fail' as const),
              summary:
                violations.length === 0
                  ? 'All checked protocol contracts satisfy parity requirements.'
                  : `${violations.length} contract parity violation(s) detected.`,
              violations,
            }),
      });
    } else if (rule.kind === 'soundness-ceiling') {
      if (!precise || !precise.buildComplete) {
        results.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          description: rule.description,
          status: 'unverified',
          summary: !precise
            ? 'Soundness ceiling could not be verified: compiler PreciseIndex is unavailable.'
            : 'Soundness ceiling could not be verified: PreciseIndex build is partial (buildComplete=false).',
          violations: [],
        });
      } else {
        let totalOpen = 0;
        const worstDecls: Array<{
          name: string;
          path: string;
          line: number;
          endLine: number;
          open: number;
          reasons: string[];
        }> = [];
        for (const d of precise.decls) {
          if (d.overload || isTestPath(d.path) || !fileSet.has(d.path)) continue;
          if (rule.scopePrefix && !matchesPrefix(d.path, rule.scopePrefix)) continue;
          const { tier } = precise.callers(d.id);
          if (tier.open > 0) {
            totalOpen += tier.open;
            worstDecls.push({
              name: d.name,
              path: d.path,
              line: d.line,
              endLine: d.endLine,
              open: tier.open,
              reasons: tier.reasons,
            });
          }
        }
        worstDecls.sort((a, b) => b.open - a.open || a.path.localeCompare(b.path));
        if (totalOpen > rule.maxOpenSites) {
          const topEv = worstDecls
            .slice(0, 4)
            .map((w) =>
              makeLoc(
                sourceId,
                snapshot.commit,
                w.path,
                w.line,
                w.endLine,
                lineCounts.get(w.path) ?? 1,
              ),
            );
          violations.push({
            ruleId: rule.id,
            kind: rule.kind,
            severity: rule.severity,
            message: cleanText(
              `Open compiler soundness sites (${totalOpen}) exceeded ceiling (${rule.maxOpenSites}). Top hotspot: ${worstDecls[0]?.path}:${worstDecls[0]?.line} (${worstDecls[0]?.name}, open=${worstDecls[0]?.open}).`,
              roots,
            ),
            nodeIds: worstDecls.slice(0, 4).map((w) => `file:${w.path}`),
            evidence: topEv,
          });
        }
        for (const reqSym of rule.requiredCompleteSymbols ?? []) {
          const defs = precise.defs(reqSym).filter((d) => !d.overload && !isTestPath(d.path));
          for (const d of defs) {
            const { tier } = precise.callers(d.id);
            if (!tier.complete || tier.open > 0) {
              violations.push({
                ruleId: rule.id,
                kind: rule.kind,
                severity: rule.severity,
                message: cleanText(
                  `Required complete symbol "${reqSym}" at ${d.path}:${d.line} is not compiler-complete (open=${tier.open}, reasons=${tier.reasons.join(', ')}).`,
                  roots,
                ),
                nodeIds: [`file:${d.path}`],
                evidence: [
                  makeLoc(
                    sourceId,
                    snapshot.commit,
                    d.path,
                    d.line,
                    d.endLine,
                    lineCounts.get(d.path) ?? 1,
                  ),
                ],
              });
            }
          }
        }
        results.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          description: rule.description,
          status: violations.length === 0 ? 'pass' : 'fail',
          summary:
            violations.length === 0
              ? `Verified compiler soundness within ceiling (${totalOpen} <= ${rule.maxOpenSites} open sites).`
              : `${violations.length} compiler soundness violation(s) detected (${totalOpen} open sites).`,
          violations,
        });
      }
    } else if (rule.kind === 'coupling-threshold') {
      const depth = Math.max(1, Math.min(4, rule.archDepth ?? 2));
      const arch = computeWholeArchMap(snapshot, rule.scopePrefix ?? '', depth, input.prefixes);
      const open: string[] = [];
      const fanIn = new Map<string, number>();
      const fanOut = new Map<string, number>();
      for (const e of arch.edges) {
        fanOut.set(e.from, (fanOut.get(e.from) ?? 0) + e.count);
        fanIn.set(e.to, (fanIn.get(e.to) ?? 0) + e.count);
      }
      for (const mod of arch.modules) {
        const fi = fanIn.get(mod.name) ?? 0;
        const fo = fanOut.get(mod.name) ?? 0;
        const epPath = mod.entrypoints[0]?.path;
        const loc = epPath
          ? makeLoc(
              sourceId,
              snapshot.commit,
              epPath,
              1,
              Math.min(10, lineCounts.get(epPath) ?? 1),
              lineCounts.get(epPath) ?? 1,
            )
          : null;
        if (rule.maxSubsystemFanIn !== undefined && fi > rule.maxSubsystemFanIn) {
          violations.push({
            ruleId: rule.id,
            kind: rule.kind,
            severity: rule.severity,
            message: cleanText(
              `Subsystem "${mod.name}" fan-in (${fi}) exceeds threshold (${rule.maxSubsystemFanIn}).`,
              roots,
            ),
            nodeIds: [`sub:${mod.name}`],
            evidence: loc ? [loc] : [],
          });
        }
        if (rule.maxSubsystemFanOut !== undefined && fo > rule.maxSubsystemFanOut) {
          violations.push({
            ruleId: rule.id,
            kind: rule.kind,
            severity: rule.severity,
            message: cleanText(
              `Subsystem "${mod.name}" fan-out (${fo}) exceeds threshold (${rule.maxSubsystemFanOut}).`,
              roots,
            ),
            nodeIds: [`sub:${mod.name}`],
            evidence: loc ? [loc] : [],
          });
        }
        for (const [most, isPart, count] of [
          [rule.maxSubsystemFanOut, (g: ArchGap) => g.from === mod.name, fo],
          [rule.maxSubsystemFanIn, (g: ArchGap) => g.to.includes(mod.name), fi],
        ] as const) {
          const gaps = most === undefined ? [] : arch.gaps.filter(isPart);
          if (gaps.reduce((sum, g) => sum + g.atMost, count) > (most ?? 0))
            open.push(...gaps.map((g) => g.reason));
        }
        if (violations.length >= MAX_VIOLATIONS_PER_RULE) break;
      }

      if (rule.maxSymbolFanIn !== undefined && violations.length < MAX_VIOLATIONS_PER_RULE) {
        for (const d of symbols.decls) {
          if (d.local || !d.exported) continue;
          const p = symbols.pathOf(d);
          if (!fileSet.has(p) || isTestPath(p)) continue;
          if (rule.scopePrefix && !matchesPrefix(p, rule.scopePrefix)) continue;
          const c = symbols.callers(d.id);
          const count = c.resolved.length + c.possible.length;
          if (count > rule.maxSymbolFanIn) {
            violations.push({
              ruleId: rule.id,
              kind: rule.kind,
              severity: rule.severity,
              message: cleanText(
                `Symbol "${d.qualified}" in ${p}:${d.line} has fan-in ${count} > threshold ${rule.maxSymbolFanIn}.`,
                roots,
              ),
              nodeIds: [`file:${p}`],
              evidence: [
                makeLoc(sourceId, snapshot.commit, p, d.line, d.endLine, lineCounts.get(p) ?? 1),
              ],
            });
            if (violations.length >= MAX_VIOLATIONS_PER_RULE) break;
          }
        }
      }

      results.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        description: rule.description,
        status: violations.length > 0 ? 'fail' : open.length > 0 ? 'unverified' : 'pass',
        summary: cleanText(
          violations.length > 0
            ? `${violations.length} coupling threshold violation(s) detected.`
            : open.length > 0
              ? `Not all imports could be followed, and with the others a threshold may be passed: ${whyOpen(open)}.`
              : 'All checked subsystems and symbols are within coupling thresholds.',
          roots,
        ),
        violations,
      });
    } else if (rule.kind === 'boundary-test-required') {
      const testPaths = snapshot.manifest.files
        .filter((f) => isTestLikePath(f.path))
        .map((f) => f.path);
      const providersByPath = new Map<string, Endpoint[]>();
      for (const ep of sourceLinks.endpoints) {
        if (!fileSet.has(ep.path) || isTestPath(ep.path)) continue;
        if (rule.scopePrefix && !matchesPrefix(ep.path, rule.scopePrefix)) continue;
        if (ep.role !== 'provide') continue;
        if (ep.kind !== 'http' && ep.kind !== 'bridge' && ep.kind !== 'interface') continue;
        const list = providersByPath.get(ep.path);
        if (list) list.push(ep);
        else providersByPath.set(ep.path, [ep]);
      }

      for (const [path, eps] of [...providersByPath.entries()].sort((a, b) =>
        a[0].localeCompare(b[0]),
      )) {
        let hasTestCaller = false;
        for (const d of symbols.declsOfFile(path)) {
          if (!d.exported) continue;
          const c = symbols.callers(d.id);
          if ([...c.resolved, ...c.possible].some((s) => isTestPath(s.path))) {
            hasTestCaller = true;
            break;
          }
        }
        const stem =
          path
            .split('/')
            .pop()
            ?.replace(/\.[^.]+$/, '') ?? '';
        const hasStemTest =
          stem.length >= 3 && testPaths.some((tp) => tp.toLowerCase().includes(stem.toLowerCase()));
        if (hasTestCaller || hasStemTest) continue;
        const firstEp = eps[0] as Endpoint;
        violations.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          message: cleanText(
            `Boundary handler ${path} provides ${eps.length} endpoint(s) without detected test coverage.`,
            roots,
          ),
          nodeIds: [`file:${path}`],
          evidence: [
            makeLoc(
              sourceId,
              snapshot.commit,
              path,
              firstEp.line,
              firstEp.line,
              lineCounts.get(path) ?? 1,
            ),
          ],
        });
        if (violations.length >= MAX_VIOLATIONS_PER_RULE) break;
      }

      results.push({
        ruleId: rule.id,
        kind: rule.kind,
        severity: rule.severity,
        description: rule.description,
        status: violations.length > 0 ? 'fail' : linksOpen !== null ? 'unverified' : 'pass',
        summary:
          violations.length === 0
            ? (linksOpen ?? 'All protocol boundary handlers have detected test coverage.')
            : `${violations.length} untested boundary handler violation(s) detected.`,
        violations,
      });
    }
  }

  return countResults({
    sourceId,
    commit: snapshot.commit,
    totalRules: 0,
    passed: 0,
    failed: 0,
    unverified: 0,
    mustFailed: 0,
    mustUnverified: 0,
    results,
    violations: [],
    notRead: [],
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  });
}
