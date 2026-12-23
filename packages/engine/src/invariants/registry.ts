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

import { posix } from 'node:path';
import { performance } from 'node:perf_hooks';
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
import { computeArchMap } from '../analytics/analytics.ts';
import { buildPolyglotStructuralIndex } from '../graph/polyglot.ts';
import { extractLinks } from '../links/extract.ts';
import type { WorkspaceLinks } from '../links/resolve.ts';
import type { Endpoint, LinkKind, SourceLinks } from '../links/types.ts';
import type { PreciseIndex } from '../precise/index.ts';
import type { OpenSnapshot } from '../repo/snapshot.ts';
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
  results: InvariantRuleResult[];
  violations: InvariantViolation[];
  elapsedMs: number;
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
}

export const REPO_INVARIANTS_PATH = '.salidium/invariants.json';

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const SAFE_SYMBOL_RE = /^[A-Za-z_$][A-Za-z0-9_$.]{0,127}$/;
const VALID_LINK_KINDS = new Set<LinkKind>(['package', 'http', 'interface', 'name', 'bridge']);
const MAX_RULES = 64;
const MAX_FORBIDDEN_TARGETS = 24;
const MAX_VIOLATIONS_PER_RULE = 24;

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
        const archDepth =
          typeof o.archDepth === 'number' &&
          Number.isInteger(o.archDepth) &&
          o.archDepth >= 1 &&
          o.archDepth <= 4
            ? o.archDepth
            : undefined;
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
        const archDepth =
          typeof o.archDepth === 'number' &&
          Number.isInteger(o.archDepth) &&
          o.archDepth >= 1 &&
          o.archDepth <= 4
            ? o.archDepth
            : undefined;
        const maxSubsystemFanIn =
          typeof o.maxSubsystemFanIn === 'number' &&
          Number.isInteger(o.maxSubsystemFanIn) &&
          o.maxSubsystemFanIn >= 0
            ? o.maxSubsystemFanIn
            : undefined;
        const maxSubsystemFanOut =
          typeof o.maxSubsystemFanOut === 'number' &&
          Number.isInteger(o.maxSubsystemFanOut) &&
          o.maxSubsystemFanOut >= 0
            ? o.maxSubsystemFanOut
            : undefined;
        const maxSymbolFanIn =
          typeof o.maxSymbolFanIn === 'number' &&
          Number.isInteger(o.maxSymbolFanIn) &&
          o.maxSymbolFanIn >= 0
            ? o.maxSymbolFanIn
            : undefined;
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
        return { ok: false, error: `rule "${id}" has unsupported kind` };
    }
  }

  return { ok: true, rules };
}

/**
 * Loads declared architectural invariants from `.salidium/invariants.json` inside a redacted
 * `OpenSnapshot` (never touches the raw filesystem). Returns empty array when absent or invalid.
 */
export function loadRepoInvariants(snapshot: OpenSnapshot): InvariantRule[] {
  const file = snapshot.read(REPO_INVARIANTS_PATH);
  if (!file || file.text.length > 200_000) return [];
  try {
    const parsed = JSON.parse(file.text) as unknown;
    const checked = parseInvariantConfig(parsed);
    return checked.ok ? checked.rules : [];
  } catch {
    return [];
  }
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
  const arch = computeArchMap(input.snapshot, '', depth, input.prefixes);

  // 1. If the repository currently has zero subsystem cycles, codify zero-cycles as a baseline invariant.
  if (detectSubsystemCycles(arch.edges).length === 0 && arch.modules.length >= 2) {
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

function detectSubsystemCycles(edges: ReadonlyArray<{ from: string; to: string }>): string[][] {
  const adj = new Map<string, string[]>();
  const nodes = new Set<string>();
  for (const e of edges) {
    if (e.from === e.to) continue;
    nodes.add(e.from);
    nodes.add(e.to);
    const list = adj.get(e.from);
    if (list) list.push(e.to);
    else adj.set(e.from, [e.to]);
  }
  const sorted = [...nodes].sort();
  for (const list of adj.values()) list.sort();

  const seen = new Set<string>();
  const cycles: string[][] = [];
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const dfs = (u: string): void => {
    if (cycles.length >= 24) return;
    state.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) ?? []) {
      const st = state.get(v) ?? 0;
      if (st === 1) {
        const idx = stack.indexOf(v);
        if (idx >= 0) {
          const cyc = stack.slice(idx);
          const minNode = [...cyc].sort()[0] ?? '';
          const rot = cyc.indexOf(minNode);
          const canonical = rot > 0 ? [...cyc.slice(rot), ...cyc.slice(0, rot)] : cyc;
          const key = canonical.join('->');
          if (!seen.has(key)) {
            seen.add(key);
            cycles.push(canonical);
          }
        }
      } else if (st === 0) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, 2);
  };

  for (const n of sorted) {
    if ((state.get(n) ?? 0) === 0) dfs(n);
  }
  return cycles;
}

function resolveJsRelativeTarget(
  fromPath: string,
  spec: string,
  fileSet: ReadonlySet<string>,
): string | null {
  if (!spec.startsWith('.')) return null;
  const clean = spec.split(/[?#]/)[0] ?? '';
  if (!clean) return null;
  const dir = posix.dirname(fromPath);
  const base = posix.normalize(dir === '.' ? clean : posix.join(dir, clean));
  if (!base || base === '.' || base.startsWith('..') || base.startsWith('/')) return null;
  if (fileSet.has(base)) return base;
  const swap: Readonly<Record<string, readonly string[]>> = {
    '.js': ['.ts', '.tsx', '.mts'],
    '.jsx': ['.tsx', '.ts'],
    '.mjs': ['.mts', '.ts'],
    '.cjs': ['.cts', '.ts'],
  };
  for (const [jsExt, tsExts] of Object.entries(swap)) {
    if (base.endsWith(jsExt)) {
      const stem = base.slice(0, -jsExt.length);
      for (const alt of tsExts) {
        if (fileSet.has(`${stem}${alt}`)) return `${stem}${alt}`;
      }
    }
  }
  for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    if (fileSet.has(`${base}${ext}`)) return `${base}${ext}`;
  }
  for (const idx of ['/index.ts', '/index.tsx', '/index.js', '/index.mjs']) {
    if (fileSet.has(`${base}${idx}`)) return `${base}${idx}`;
  }
  return null;
}

/**
 * Verifies a set of architectural invariants deterministically against an `OpenSnapshot` and
 * engine indexes, returning Loc-anchored violations with strict soundness honesty.
 */
type FileImportEdge = {
  fromPath: string;
  toPath: string;
  line: number;
  specifier: string;
};

const FILE_IMPORT_EDGES_CACHE = new WeakMap<SymbolIndex, Map<string, readonly FileImportEdge[]>>();
const ALLOWED_MANIFEST_CACHE = new WeakMap<
  OpenSnapshot,
  Map<
    string,
    { filesRef: readonly unknown[]; fileSet: Set<string>; lineCounts: Map<string, number> }
  >
>();

export function verifyInvariants(input: VerifyInvariantsInput): InvariantCheckReport {
  const started = performance.now();
  const { sourceId, snapshot } = input;
  const roots = input.scrubRoots ?? [];
  const symbols = input.symbols ?? SymbolIndex.build(snapshot);
  const precise = input.precise ?? null;
  const sourceLinks = input.sourceLinks ?? extractLinks(sourceId, snapshot, { deadlineMs: 1_500 });
  const workspaceLinks = input.workspaceLinks ?? null;
  const polyglot = buildPolyglotStructuralIndex({
    sourceId,
    snapshot,
    symbols,
    prefixes: input.prefixes,
  });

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

  const getFileImportEdges = (): readonly FileImportEdge[] => {
    const edgeKey = `${snapshot.commit}\u0000${input.prefixes && input.prefixes.length > 0 ? input.prefixes.join('\u0001') : '*'}`;
    let byKey = FILE_IMPORT_EDGES_CACHE.get(symbols);
    const cached = byKey?.get(edgeKey);
    if (cached) return cached;
    const edges: FileImportEdge[] = [];
    for (const f of symbols.files) {
      if (!fileSet.has(f.path)) continue;
      if (f.lang === 'js') {
        for (const imp of f.imports) {
          const target = resolveJsRelativeTarget(f.path, imp.from, fileSet);
          if (target && target !== f.path) {
            edges.push({
              fromPath: f.path,
              toPath: target,
              line: Math.max(1, imp.line),
              specifier: imp.from,
            });
          }
        }
        for (const re of f.reexports) {
          const target = resolveJsRelativeTarget(f.path, re.from, fileSet);
          if (target && target !== f.path) {
            edges.push({ fromPath: f.path, toPath: target, line: 1, specifier: re.from });
          }
        }
      }
    }
    for (const pe of polyglot.importEdges) {
      edges.push({
        fromPath: pe.fromPath,
        toPath: pe.toPath,
        line: pe.line,
        specifier: pe.specifier,
      });
    }
    if (!byKey) {
      byKey = new Map();
      FILE_IMPORT_EDGES_CACHE.set(symbols, byKey);
    }
    byKey.set(edgeKey, edges);
    return edges;
  };

  const results: InvariantRuleResult[] = [];
  const allViolations: InvariantViolation[] = [];

  for (const rule of input.rules.slice(0, MAX_RULES)) {
    const violations: InvariantViolation[] = [];

    if (rule.kind === 'layer-boundary') {
      const seenEdge = new Set<string>();
      for (const edge of getFileImportEdges()) {
        if (isTestPath(edge.fromPath)) continue;
        if (rule.scopePrefix && !matchesPrefix(edge.fromPath, rule.scopePrefix)) continue;
        if (!matchesPrefix(edge.fromPath, rule.fromPrefix)) continue;
        const hitForbidden = rule.forbiddenTargetPrefixes.find((fp) =>
          matchesPrefix(edge.toPath, fp),
        );
        if (!hitForbidden) continue;
        const ek = `${edge.fromPath}:${edge.line}->${edge.toPath}`;
        if (seenEdge.has(ek)) continue;
        seenEdge.add(ek);
        violations.push({
          ruleId: rule.id,
          kind: rule.kind,
          severity: rule.severity,
          message: cleanText(
            `Forbidden layer import: ${edge.fromPath}:${edge.line} imports ${edge.toPath} (boundary ${rule.fromPrefix} must not depend on ${hitForbidden}).`,
            roots,
          ),
          nodeIds: [`file:${edge.fromPath}`, `file:${edge.toPath}`],
          evidence: [
            makeLoc(
              sourceId,
              snapshot.commit,
              edge.fromPath,
              edge.line,
              edge.line,
              lineCounts.get(edge.fromPath) ?? 1,
            ),
            makeLoc(
              sourceId,
              snapshot.commit,
              edge.toPath,
              1,
              Math.min(10, lineCounts.get(edge.toPath) ?? 1),
              lineCounts.get(edge.toPath) ?? 1,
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
        status: violations.length === 0 ? 'pass' : 'fail',
        summary:
          violations.length === 0
            ? `No forbidden imports from ${rule.fromPrefix} into ${rule.forbiddenTargetPrefixes.join(', ')}.`
            : `${violations.length} forbidden layer import violation(s) detected.`,
        violations,
      });
    } else if (rule.kind === 'zero-cycles') {
      const depth = Math.max(1, Math.min(4, rule.archDepth ?? 2));
      const arch = computeArchMap(snapshot, rule.scopePrefix ?? '', depth, input.prefixes);
      const edgeBySubPair = new Map(arch.edges.map((e) => [`${e.from}\u0000${e.to}`, e]));
      const cycles = detectSubsystemCycles(arch.edges);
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
        status: violations.length === 0 ? 'pass' : 'fail',
        summary:
          violations.length === 0
            ? `Verified 0 dependency cycles across ${arch.modules.length} subsystems.`
            : `${violations.length} subsystem dependency cycle(s) detected.`,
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
        status: violations.length === 0 ? 'pass' : 'fail',
        summary:
          violations.length === 0
            ? 'All checked protocol contracts satisfy parity requirements.'
            : `${violations.length} contract parity violation(s) detected.`,
        violations,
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
      const arch = computeArchMap(snapshot, rule.scopePrefix ?? '', depth, input.prefixes);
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
        status: violations.length === 0 ? 'pass' : 'fail',
        summary:
          violations.length === 0
            ? 'All checked subsystems and symbols are within coupling thresholds.'
            : `${violations.length} coupling threshold violation(s) detected.`,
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
        status: violations.length === 0 ? 'pass' : 'fail',
        summary:
          violations.length === 0
            ? 'All protocol boundary handlers have detected test coverage.'
            : `${violations.length} untested boundary handler violation(s) detected.`,
        violations,
      });
    }

    allViolations.push(...violations);
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const unverified = results.filter((r) => r.status === 'unverified').length;
  const mustFailed = results.filter((r) => r.status === 'fail' && r.severity === 'must').length;

  return {
    sourceId,
    commit: snapshot.commit,
    totalRules: results.length,
    passed,
    failed,
    unverified,
    mustFailed,
    results,
    violations: allViolations,
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
  };
}
