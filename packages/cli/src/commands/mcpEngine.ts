/**
 * Read-only, TrustZone-isolated, path-scrubbed local stdio MCP tools backed by `@salidium/engine`:
 *   1. `graph_overview`
 *   2. `graph_expand`
 *   3. `graph_trace`
 *   4. `context_pack`
 *   5. `change_review`
 *   6. `check_patch`
 *   7. `verify_change`
 *   8. `export_constraints`
 *   9. `repo_diagnostics`
 *  10. `affected_tests`
 *  11. `catalog_recall`
 *  12. `catalog_compare`
 *  13. `remote_tour`
 *
 * Security invariants:
 * - Strictly read-only: no repository writes, no catalog mutation, no git hooks, no code execution.
 * - Strict input validation and path confinement (`safeRelPath`, `checkRepoRoot`, bounded integers).
 * - Zero raw disk path leakage (`scrubPayload` removes repoRoot, home, salidiumHome, tmpdir).
 * - Fail-closed `TrustZone`, `ndaLock`, and `audit` isolation on every cross-repo call.
 */
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  buildComparisonView,
  buildGuidedTour,
  buildSnapshot,
  CURATED_OSS_REFERENCES,
  canMountFromTrustZone,
  type DiagnosticCategory,
  evaluateProposedPatch,
  exportConstraints,
  fetchRemoteSnapshot,
  graphExpand,
  graphImpact,
  graphOverview,
  graphTrace,
  type InvariantRule,
  openSnapshot,
  PortfolioCatalog,
  packContext,
  parseComprehensionLens,
  parseInvariantConfig,
  parseTrustZone,
  selectAffectedTests,
} from '@salidium/engine';
import { type Loc, safeRelPath } from '@salidium/views';
import {
  buildTrustPolicy,
  collectScrubRoots,
  engineDataDirs,
  loadRepoContext,
  loadSessionActivityForRepo,
  scrubPayload,
} from './engineRuntime.ts';

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const ENGINE_MCP_TOOL_NAMES = new Set<string>([
  'graph_overview',
  'graph_expand',
  'graph_trace',
  'context_pack',
  'change_review',
  'check_patch',
  'verify_change',
  'export_constraints',
  'repo_diagnostics',
  'affected_tests',
  'catalog_recall',
  'catalog_compare',
  'remote_tour',
]);

export const ENGINE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'graph_overview',
    description:
      'Return the deterministic UnderstandingGraph Depth 0 (concepts) or Depth 1 (subsystems and contracts) overview with optional stateless ComprehensionLens 1:1 dual-label projection.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: {
          type: 'string',
          description: 'Optional working directory inside the target git repo',
        },
        depth: {
          type: 'number',
          enum: [0, 1],
          description: 'Depth level: 0 (concepts) or 1 (subsystems)',
        },
        prefixes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional repo-relative path prefixes',
        },
        precise: {
          type: 'boolean',
          description: 'Opt-in compiler-backed PreciseIndex (default false)',
        },
        workspaceRepos: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional additional local repo paths for cross-service resolveLinks',
        },
        trustZone: { type: 'string' },
        ndaLock: { type: 'boolean' },
        lens: {
          type: 'object',
          properties: {
            audience: { type: 'string' },
            referenceTech: { type: 'string' },
            referenceRepo: { type: 'string' },
          },
        },
      },
    },
  },
  {
    name: 'graph_expand',
    description:
      'Expand a single UnderstandingGraph node (concept, subsystem, or file) with child declarations, inbound/outbound verified edges, compiler soundness metadata, and context.pack hints.',
    inputSchema: {
      type: 'object',
      required: ['nodeId'],
      properties: {
        nodeId: { type: 'string', description: 'Node ID returned by graph_overview' },
        cwd: { type: 'string' },
        prefixes: { type: 'array', items: { type: 'string' } },
        precise: { type: 'boolean', description: 'Opt-in compiler-backed PreciseIndex' },
        lens: { type: 'object' },
      },
    },
  },
  {
    name: 'graph_trace',
    description:
      'Trace deterministic execution hops, polyglot trait/protocol/interface implementations, or bounded transitive blast-radius shortest impact paths with per-hop compiler soundness truth.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        symbol: { type: 'string', description: 'Symbol name or Class.method to trace' },
        file: { type: 'string', description: 'Repo-relative file path to trace' },
        line: { type: 'number', description: 'Optional 1-based line number inside file' },
        contractKey: { type: 'string', description: 'Optional HTTP/RPC/package contract key' },
        mode: {
          type: 'string',
          enum: ['trace', 'impact'],
          description: 'Default trace; use impact for transitive shortest paths',
        },
        direction: { type: 'string', enum: ['reverse', 'forward', 'both'] },
        maxHops: { type: 'number' },
        precise: { type: 'boolean', description: 'Opt-in compiler-backed PreciseIndex' },
        workspaceRepos: { type: 'array', items: { type: 'string' } },
        trustZone: { type: 'string' },
        ndaLock: { type: 'boolean' },
      },
    },
  },
  {
    name: 'context_pack',
    description:
      'Build a token-budgeted, deduplicated Turn-1 or multi-turn surgical code pack with exact Loc ranges and alreadyShown range subtraction (zero repeated lines).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        query: { type: 'string' },
        symbolNames: { type: 'array', items: { type: 'string' } },
        locs: {
          type: 'array',
          items: {
            type: 'object',
            required: ['path', 'startLine', 'endLine'],
            properties: {
              path: { type: 'string' },
              startLine: { type: 'number' },
              endLine: { type: 'number' },
            },
          },
        },
        alreadyShown: {
          type: 'array',
          items: {
            type: 'object',
            required: ['path', 'startLine', 'endLine'],
            properties: {
              path: { type: 'string' },
              startLine: { type: 'number' },
              endLine: { type: 'number' },
            },
          },
        },
        prefixes: { type: 'array', items: { type: 'string' } },
        budgetTokens: { type: 'number' },
      },
    },
  },
  {
    name: 'change_review',
    description:
      'Run deterministic structural ChangeReview over uncommitted working-tree edits: risk score, invariant violations, soundness deltas, contract boundary diffs, transitive blast radius, shortest paths to entrypoints, and boundary test gaps.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        prefixes: { type: 'array', items: { type: 'string' } },
        invariants: { type: 'array', description: 'Optional inline invariant rule definitions' },
        precise: { type: 'boolean', description: 'Opt-in compiler-backed PreciseIndex' },
        baseRef: { type: 'string', description: 'Optional base git ref for commit-range review' },
        headRef: { type: 'string', description: 'Optional head git ref for commit-range review' },
        workspaceRepos: { type: 'array', items: { type: 'string' } },
        trustZone: { type: 'string' },
        ndaLock: { type: 'boolean' },
      },
    },
  },
  {
    name: 'export_constraints',
    description:
      'Export verified structural constraints (contract, soundness, fan-in, architecture, invariant, testing) from the live ChangeReview for direct handoff to coding agents.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        prefixes: { type: 'array', items: { type: 'string' } },
        invariants: { type: 'array' },
        precise: { type: 'boolean' },
        baseRef: { type: 'string' },
        headRef: { type: 'string' },
      },
    },
  },
  {
    name: 'repo_diagnostics',
    description:
      'Run all 7 verified RepoDiagnostics families (extension-point, unmatched-contract, soundness-hotspot, complexity-churn-hub, boundary-test-gap, soundness-honest unreferenced-export, and AST/CFG boundary-dataflow).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        prefixes: { type: 'array', items: { type: 'string' } },
        categories: { type: 'array', items: { type: 'string' } },
        maxPerCategory: { type: 'number' },
        precise: {
          type: 'boolean',
          description: 'Opt-in compiler-backed PreciseIndex for proved-unused diagnostics',
        },
        workspaceRepos: { type: 'array', items: { type: 'string' } },
        trustZone: { type: 'string' },
        ndaLock: { type: 'boolean' },
      },
    },
  },
  {
    name: 'catalog_recall',
    description:
      'Search opt-in cataloged repositories under strict fail-closed TrustZone, ndaLock, and audit isolation (default: workspace + oss-reference only). Returns opaque catalog IDs with zero raw disk paths.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        trustZone: { type: 'string' },
        allowPersonal: { type: 'boolean' },
        ndaLock: { type: 'boolean' },
        audit: { type: 'boolean' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'catalog_compare',
    description:
      'Compare the active repository against a cataloged reference repository under fail-closed TrustZone enforcement and ephemeral read-only hydration, returning a dual-snapshot-verified ComparisonView.',
    inputSchema: {
      type: 'object',
      required: ['referenceCatalogId'],
      properties: {
        referenceCatalogId: {
          type: 'string',
          description: 'Opaque 16-hex catalogId returned by catalog_recall',
        },
        cwd: { type: 'string' },
        topic: { type: 'string' },
        trustZone: { type: 'string' },
        allowPersonal: { type: 'boolean' },
        ndaLock: { type: 'boolean' },
        audit: { type: 'boolean' },
      },
    },
  },
  {
    name: 'remote_tour',
    description:
      'Build a commit-pinned, read-only GuidedTourView for a curated OSS reference, an HTTPS OSS archive/repo (SSRF/zip-bomb/symlink guarded), or the active local repository.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        curatedId: {
          type: 'string',
          description: 'Curated OSS reference id (e.g., oss-hono, oss-zod)',
        },
        url: { type: 'string', description: 'Public HTTPS repository or tarball URL' },
        ref: { type: 'string' },
        mode: { type: 'string', enum: ['tarball', 'git'] },
        maxSteps: { type: 'number' },
        listCurated: { type: 'boolean' },
      },
    },
  },
  {
    name: 'affected_tests',
    description:
      'Select minimal affected tests for uncommitted edits or a base..head commit range using transitive reverse impact, distinguishing proved-affected tests, heuristic-affected tests, and changed entrypoints with zero test coverage. Strictly read-only (never runs tests).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        baseRef: { type: 'string', description: 'Optional git base ref (e.g. main, HEAD~1)' },
        headRef: { type: 'string', description: 'Optional git head ref (defaults to HEAD)' },
        prefixes: { type: 'array', items: { type: 'string' } },
        precise: {
          type: 'boolean',
          description: 'Opt-in compiler/SCIP PreciseIndex (default false)',
        },
        maxHops: { type: 'number', description: 'Max reverse impact hops (1..8, default 5)' },
      },
    },
  },
  {
    name: 'check_patch',
    description:
      'Strictly read-only pre-write guardrail: evaluates a proposed unified diff purely in memory over the current WorkingTreeOverlay against InvariantRegistry, ChangeReview, BoundaryDataflow, and minimal affected test selection BEFORE writing files to disk.',
    inputSchema: {
      type: 'object',
      required: ['patch'],
      properties: {
        patch: {
          type: 'string',
          description: 'Proposed unified diff string (max 512 KB, relative paths only)',
        },
        cwd: { type: 'string' },
        prefixes: { type: 'array', items: { type: 'string' } },
        invariants: {
          type: 'object',
          description: 'Optional extra invariant rules JSON object',
        },
        maxHops: { type: 'number', description: 'Max impact hops (1..8, default 5)' },
      },
    },
  },
  {
    name: 'verify_change',
    description:
      'Strictly read-only unified deterministic verification combining ChangeReview, InvariantRegistry, AST/CFG BoundaryDataflow, and minimal AffectedTests (proved vs heuristic + uncovered entrypoints). Optionally evaluates an in-memory unified diff via "patch" without touching disk and never executes test binaries.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        baseRef: { type: 'string', description: 'Optional base git ref (e.g. main, HEAD~1)' },
        headRef: { type: 'string', description: 'Optional head git ref (defaults to HEAD)' },
        patch: {
          type: 'string',
          description: 'Optional proposed unified diff to evaluate strictly in memory',
        },
        prefixes: { type: 'array', items: { type: 'string' } },
        invariants: {
          type: 'object',
          description: 'Optional extra invariant rules JSON object',
        },
        precise: { type: 'boolean', description: 'Opt-in compiler/SCIP PreciseIndex' },
        failOnInvariant: { type: 'boolean' },
        failOnDataflow: { type: 'boolean' },
        failOnRisk: { type: 'string', enum: ['medium', 'high'] },
        maxHops: { type: 'number', description: 'Max impact hops (1..8, default 5)' },
      },
    },
  },
];

const VALID_CATEGORIES = new Set<DiagnosticCategory>([
  'extension-point',
  'unmatched-contract',
  'soundness-hotspot',
  'complexity-churn-hub',
  'boundary-test-gap',
  'unreferenced-export',
  'boundary-dataflow',
]);

function validatePrefixes(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 32) {
    throw new Error('prefixes must be an array of at most 32 repo-relative paths.');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('Each prefix must be a string.');
    const norm = item.replace(/^\.\//, '').replace(/\/+$/, '');
    const safe = safeRelPath(norm);
    if (!safe) throw new Error(`Invalid repo-relative prefix: ${item}`);
    out.push(safe);
  }
  return out.length > 0 ? out : undefined;
}

function validateLocArray(raw: unknown, fieldName: string): Loc[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 200) {
    throw new Error(`${fieldName} must be an array of at most 200 locations.`);
  }
  const out: Loc[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`Invalid location object in ${fieldName}.`);
    }
    const o = item as Record<string, unknown>;
    const path = safeRelPath(o.path);
    const startLine = o.startLine;
    const endLine = o.endLine;
    if (
      !path ||
      typeof startLine !== 'number' ||
      typeof endLine !== 'number' ||
      !Number.isInteger(startLine) ||
      !Number.isInteger(endLine) ||
      startLine < 1 ||
      endLine < startLine ||
      endLine > 10_000_000
    ) {
      throw new Error(`Invalid path or line range in ${fieldName}.`);
    }
    out.push({ path, startLine, endLine });
  }
  return out;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new Error(`Expected integer between ${min} and ${max}.`);
  }
  return raw;
}

function okResult(
  id: string | number | null | undefined,
  payload: unknown,
  scrubRoots: readonly string[],
) {
  const clean = scrubPayload(payload, scrubRoots);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(clean, null, 2) }],
      structuredContent: clean,
    },
  };
}

function errResult(
  id: string | number | null | undefined,
  message: string,
  scrubRoots: readonly string[],
) {
  const cleanMsg = scrubPayload(message, scrubRoots, 600);
  return {
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      content: [{ type: 'text', text: cleanMsg }],
    },
  };
}

function normalizeMcpLens(raw: unknown, defaultDepth: 0 | 1 | 2 | 3) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const direct = parseComprehensionLens(raw);
  if (direct) return direct;
  const o = raw as Record<string, unknown>;
  const reference =
    typeof o.referenceTech === 'string' && o.referenceTech.trim().length > 0
      ? { kind: 'known-tech', tech: o.referenceTech.trim() }
      : typeof o.referenceRepo === 'string' && o.referenceRepo.trim().length > 0
        ? { kind: 'known-repo', catalogId: o.referenceRepo.trim() }
        : o.reference;
  return parseComprehensionLens({
    depth: o.depth ?? defaultDepth,
    audience: o.audience ?? 'engineer',
    ...(reference !== undefined ? { reference } : {}),
    ...(o.focusNodeId !== undefined ? { focusNodeId: o.focusNodeId } : {}),
  });
}

function validateWorkspaceRepos(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 12) {
    throw new Error('workspaceRepos must be an array of at most 12 local repository paths.');
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error('Each workspaceRepos entry must be a non-empty string path.');
    }
    out.push(resolve(item.trim()));
  }
  return out.length > 0 ? out : undefined;
}

export async function handleEngineMcpToolCall(
  id: string | number | null | undefined,
  toolName: string,
  rawArgs: Record<string, unknown>,
  home: string,
  defaultCwd: string,
): Promise<Record<string, unknown>> {
  const effectiveCwd =
    typeof rawArgs.cwd === 'string' && rawArgs.cwd.trim().length > 0
      ? resolve(rawArgs.cwd.trim())
      : resolve(defaultCwd);
  const baseScrub = collectScrubRoots(home, effectiveCwd);
  const precise = rawArgs.precise === true;

  try {
    switch (toolName) {
      case 'graph_overview': {
        const depth = rawArgs.depth === 0 ? 0 : 1;
        const prefixes = validatePrefixes(rawArgs.prefixes);
        const attachRepos = validateWorkspaceRepos(rawArgs.workspaceRepos);
        const policy = buildTrustPolicy({
          trustZone: rawArgs.trustZone,
          allowPersonal: rawArgs.allowPersonal,
          ndaLock: rawArgs.ndaLock,
          audit: rawArgs.audit,
        });
        const lens = rawArgs.lens !== undefined ? normalizeMcpLens(rawArgs.lens, depth) : null;
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          prefixes,
          precise,
          ...(attachRepos ? { attachRepos } : {}),
          ...(() => {
            const tz = parseTrustZone(policy.workspaceTrustZone);
            return tz ? { trustZone: tz } : {};
          })(),
          allowPersonal: policy.allowPersonalRecall === true,
          ndaLock: policy.ndaLock === true,
          audit: policy.roomKind === 'audit',
        });
        try {
          const overview = graphOverview(ctx.graph, {
            depth,
            ...(lens ? { lens } : {}),
            profile: 'canvas',
          });
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              overview,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'graph_expand': {
        if (typeof rawArgs.nodeId !== 'string' || rawArgs.nodeId.trim().length === 0) {
          return errResult(id, 'graph_expand requires a non-empty string nodeId.', baseScrub);
        }
        const prefixes = validatePrefixes(rawArgs.prefixes);
        const lens = rawArgs.lens !== undefined ? normalizeMcpLens(rawArgs.lens, 1) : null;
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          prefixes,
          precise,
        });
        try {
          const expanded = graphExpand(ctx.graph, rawArgs.nodeId.trim(), {
            ...(lens ? { lens } : {}),
          });
          if (!expanded) {
            return errResult(id, `Unknown graph nodeId: ${rawArgs.nodeId.trim()}`, ctx.scrubRoots);
          }
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              expanded,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'graph_trace': {
        const symbol =
          typeof rawArgs.symbol === 'string' && rawArgs.symbol.trim().length > 0
            ? rawArgs.symbol.trim()
            : undefined;
        const fileRaw =
          typeof rawArgs.file === 'string' && rawArgs.file.trim().length > 0
            ? safeRelPath(rawArgs.file.trim())
            : undefined;
        if (rawArgs.file !== undefined && !fileRaw) {
          return errResult(id, 'graph_trace file must be a valid repo-relative path.', baseScrub);
        }
        const line =
          rawArgs.line !== undefined ? clampInt(rawArgs.line, 1, 1, 10_000_000) : undefined;
        const contractKey =
          typeof rawArgs.contractKey === 'string' && rawArgs.contractKey.trim().length > 0
            ? rawArgs.contractKey.trim()
            : undefined;
        if (!symbol && !fileRaw && !contractKey) {
          return errResult(
            id,
            'graph_trace requires at least one of symbol, file, or contractKey.',
            baseScrub,
          );
        }
        const mode = rawArgs.mode === 'impact' ? 'impact' : 'trace';
        const maxHops = clampInt(rawArgs.maxHops, mode === 'impact' ? 5 : 6, 1, 16);
        const attachRepos = validateWorkspaceRepos(rawArgs.workspaceRepos);
        const policy = buildTrustPolicy({
          trustZone: rawArgs.trustZone,
          allowPersonal: rawArgs.allowPersonal,
          ndaLock: rawArgs.ndaLock,
          audit: rawArgs.audit,
        });
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          precise,
          ...(attachRepos ? { attachRepos } : {}),
          ...(() => {
            const tz = parseTrustZone(policy.workspaceTrustZone);
            return tz ? { trustZone: tz } : {};
          })(),
          allowPersonal: policy.allowPersonalRecall === true,
          ndaLock: policy.ndaLock === true,
          audit: policy.roomKind === 'audit',
        });
        try {
          if (mode === 'impact') {
            const direction =
              rawArgs.direction === 'forward' || rawArgs.direction === 'both'
                ? rawArgs.direction
                : 'reverse';
            const impact = graphImpact(ctx.graph, {
              ...(symbol ? { symbol } : {}),
              ...(fileRaw ? { file: fileRaw } : {}),
              ...(line !== undefined ? { line } : {}),
              ...(contractKey ? { contractKey } : {}),
              direction,
              maxHops: Math.min(8, maxHops),
            });
            return okResult(
              id,
              {
                repo: ctx.displayLabel,
                mode: 'impact',
                ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
                impact,
              },
              ctx.scrubRoots,
            );
          }
          const trace = graphTrace(ctx.graph, {
            ...(symbol ? { symbol } : {}),
            ...(fileRaw ? { file: fileRaw } : {}),
            ...(line !== undefined ? { line } : {}),
            ...(contractKey ? { contractKey } : {}),
            maxHops,
          });
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              mode: 'trace',
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              trace,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'context_pack': {
        const prefixes = validatePrefixes(rawArgs.prefixes);
        const query =
          typeof rawArgs.query === 'string' && rawArgs.query.trim().length > 0
            ? rawArgs.query.trim().slice(0, 500)
            : undefined;
        const symbolNames = Array.isArray(rawArgs.symbolNames)
          ? rawArgs.symbolNames
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .slice(0, 32)
          : undefined;
        const locs = validateLocArray(rawArgs.locs, 'locs');
        const alreadyShown = validateLocArray(rawArgs.alreadyShown, 'alreadyShown');
        const budgetTokens = clampInt(rawArgs.budgetTokens, 4_000, 200, 24_000);
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          prefixes,
        });
        try {
          const packed = packContext({
            snapshot: ctx.activeSnapshot,
            sourceId: ctx.sourceId,
            symbols: ctx.symbols,
            workingTree: ctx.overlay,
            ...(query ? { query } : {}),
            ...(symbolNames && symbolNames.length > 0 ? { symbolNames } : {}),
            ...(locs && locs.length > 0 ? { locs } : {}),
            ...(alreadyShown && alreadyShown.length > 0 ? { alreadyShown } : {}),
            ...(prefixes ? { prefixes } : {}),
            budgetTokens,
          });
          return okResult(id, { repo: ctx.displayLabel, pack: packed }, ctx.scrubRoots);
        } finally {
          ctx.dispose();
        }
      }

      case 'change_review':
      case 'export_constraints': {
        const prefixes = validatePrefixes(rawArgs.prefixes);
        let customInvariants: InvariantRule[] | undefined;
        if (rawArgs.invariants !== undefined) {
          const parsed = parseInvariantConfig(rawArgs.invariants);
          if (!parsed.ok) {
            return errResult(id, `Invalid invariants: ${parsed.error}`, baseScrub);
          }
          customInvariants = parsed.rules;
        }
        const baseRef =
          typeof rawArgs.baseRef === 'string' && rawArgs.baseRef.trim().length > 0
            ? rawArgs.baseRef.trim()
            : undefined;
        const headRef =
          typeof rawArgs.headRef === 'string' && rawArgs.headRef.trim().length > 0
            ? rawArgs.headRef.trim()
            : undefined;
        const attachRepos = validateWorkspaceRepos(rawArgs.workspaceRepos);
        const policy = buildTrustPolicy({
          trustZone: rawArgs.trustZone,
          allowPersonal: rawArgs.allowPersonal,
          ndaLock: rawArgs.ndaLock,
          audit: rawArgs.audit,
        });
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: !baseRef && !headRef,
          prefixes,
          precise,
          ...(baseRef ? { baseRef } : {}),
          ...(headRef ? { headRef } : {}),
          ...(attachRepos ? { attachRepos } : {}),
          ...(() => {
            const tz = parseTrustZone(policy.workspaceTrustZone);
            return tz ? { trustZone: tz } : {};
          })(),
          allowPersonal: policy.allowPersonalRecall === true,
          ndaLock: policy.ndaLock === true,
          audit: policy.roomKind === 'audit',
        });
        try {
          const sessions = loadSessionActivityForRepo(home, ctx.repoRoot);
          const review = analyzeChangeReview({
            sourceId: ctx.sourceId,
            baseSnapshot: ctx.baseSnapshot,
            workingTree: ctx.overlay,
            afterSnapshot: ctx.activeSnapshot,
            ...(ctx.baseSymbols ? { baseSymbols: ctx.baseSymbols } : {}),
            afterSymbols: ctx.symbols,
            ...(ctx.basePrecise ? { basePrecise: ctx.basePrecise } : {}),
            ...(ctx.afterPrecise ? { afterPrecise: ctx.afterPrecise } : {}),
            baseLinks: ctx.baseLinks,
            afterLinks: ctx.sourceLinks,
            ...(ctx.workspaceLinksBefore ? { workspaceLinksBefore: ctx.workspaceLinksBefore } : {}),
            ...(ctx.workspaceLinks ? { workspaceLinksAfter: ctx.workspaceLinks } : {}),
            sessions,
            ...(prefixes ? { prefixes } : {}),
            ...(customInvariants ? { invariants: customInvariants } : {}),
            ...(baseRef ? { baseRef } : {}),
            ...(headRef ? { headRef } : {}),
          });
          if (toolName === 'export_constraints') {
            const constraints = exportConstraints(review, { scrubRoots: ctx.scrubRoots });
            return okResult(
              id,
              {
                repo: ctx.displayLabel,
                ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
                constraints,
              },
              ctx.scrubRoots,
            );
          }
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              review,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'repo_diagnostics': {
        const prefixes = validatePrefixes(rawArgs.prefixes);
        let categories: DiagnosticCategory[] | undefined;
        if (rawArgs.categories !== undefined) {
          if (!Array.isArray(rawArgs.categories)) {
            return errResult(
              id,
              'categories must be an array of diagnostic category names.',
              baseScrub,
            );
          }
          categories = [];
          for (const c of rawArgs.categories) {
            if (typeof c !== 'string' || !VALID_CATEGORIES.has(c as DiagnosticCategory)) {
              return errResult(id, `Unknown diagnostic category: ${String(c)}`, baseScrub);
            }
            categories.push(c as DiagnosticCategory);
          }
        }
        const maxPerCategory = clampInt(rawArgs.maxPerCategory, 12, 1, 50);
        const attachRepos = validateWorkspaceRepos(rawArgs.workspaceRepos);
        const policy = buildTrustPolicy({
          trustZone: rawArgs.trustZone,
          allowPersonal: rawArgs.allowPersonal,
          ndaLock: rawArgs.ndaLock,
          audit: rawArgs.audit,
        });
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          prefixes,
          precise,
          ...(attachRepos ? { attachRepos } : {}),
          ...(() => {
            const tz = parseTrustZone(policy.workspaceTrustZone);
            return tz ? { trustZone: tz } : {};
          })(),
          allowPersonal: policy.allowPersonalRecall === true,
          ndaLock: policy.ndaLock === true,
          audit: policy.roomKind === 'audit',
        });
        try {
          const diagnostics = analyzeRepoDiagnostics({
            sourceId: ctx.sourceId,
            snapshot: ctx.activeSnapshot,
            symbols: ctx.symbols,
            ...(ctx.afterPrecise ? { precise: ctx.afterPrecise } : {}),
            sourceLinks: ctx.sourceLinks,
            ...(ctx.workspaceLinks ? { workspaceLinks: ctx.workspaceLinks } : {}),
            repoRoot: ctx.repoRoot,
            ...(prefixes ? { prefixes } : {}),
            ...(categories ? { categories } : {}),
            maxPerCategory,
          });
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { precise: ctx.preciseTelemetry } : {}),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              diagnostics,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'catalog_recall': {
        const dirs = engineDataDirs(home);
        const policy = buildTrustPolicy({
          trustZone: rawArgs.trustZone,
          allowPersonal: rawArgs.allowPersonal,
          ndaLock: rawArgs.ndaLock,
          audit: rawArgs.audit,
        });
        const query = typeof rawArgs.query === 'string' ? rawArgs.query.slice(0, 240) : '';
        const limit = clampInt(rawArgs.limit, 10, 1, 50);
        const catalog = PortfolioCatalog.open({ dataDir: dirs.catalogDir, home: homedir() });
        try {
          const result = catalog.recall({ query, limit }, policy);
          return okResult(id, result, baseScrub);
        } finally {
          catalog.close();
        }
      }

      case 'catalog_compare': {
        const referenceCatalogId =
          typeof rawArgs.referenceCatalogId === 'string' ? rawArgs.referenceCatalogId.trim() : '';
        if (!/^[0-9a-f]{16}$/.test(referenceCatalogId)) {
          return errResult(
            id,
            'catalog_compare requires a 16-hex opaque referenceCatalogId.',
            baseScrub,
          );
        }
        const policy = buildTrustPolicy({
          trustZone: rawArgs.trustZone,
          allowPersonal: rawArgs.allowPersonal,
          ndaLock: rawArgs.ndaLock,
          audit: rawArgs.audit,
        });
        const topic =
          typeof rawArgs.topic === 'string' && rawArgs.topic.trim().length > 0
            ? rawArgs.topic.trim().slice(0, 120)
            : undefined;
        const dirs = engineDataDirs(home);
        const catalog = PortfolioCatalog.open({ dataDir: dirs.catalogDir, home: homedir() });
        try {
          const refMeta = catalog.getRepo(referenceCatalogId, policy);
          if (!refMeta) {
            return errResult(
              id,
              `Reference repository ${referenceCatalogId} is not accessible under the active TrustZone policy.`,
              baseScrub,
            );
          }
          if (!canMountFromTrustZone(refMeta.trustZone, policy)) {
            return errResult(
              id,
              `TrustZone mount refused for zone ${refMeta.trustZone}.`,
              baseScrub,
            );
          }
          const refResolved = catalog.resolveRepoRootForHydration(referenceCatalogId, policy);
          if (!refResolved) {
            return errResult(
              id,
              `Reference repository ${referenceCatalogId} could not be hydrated read-only.`,
              baseScrub,
            );
          }
          const activeCtx = await loadRepoContext(effectiveCwd, home, { includeWorkingTree: true });
          const refBuilt = await buildSnapshot({
            repoRoot: refResolved.realRoot,
            snapshotsRoot: dirs.snapshotsRoot,
            repoId: refMeta.catalogId,
          });
          const refSnap = openSnapshot(refBuilt.dir);
          const compared = buildComparisonView({
            active: {
              sourceId: activeCtx.sourceId,
              label: activeCtx.displayLabel,
              snapshot: activeCtx.activeSnapshot,
              symbols: activeCtx.symbols,
            },
            reference: {
              sourceId: refMeta.catalogId,
              label: refMeta.displayName,
              snapshot: refSnap,
            },
            ...(topic ? { topic } : {}),
            profile: 'canvas',
          });
          if (!compared.ok) {
            return errResult(id, `Comparison validation failed: ${compared.reason}`, baseScrub);
          }
          const allScrub = [
            ...new Set([...activeCtx.scrubRoots, ...collectScrubRoots(home, refResolved.realRoot)]),
          ];
          return okResult(
            id,
            {
              active: {
                sourceId: activeCtx.sourceId,
                label: activeCtx.displayLabel,
                commit: activeCtx.activeSnapshot.commit,
              },
              reference: {
                catalogId: refMeta.catalogId,
                label: refMeta.displayName,
                commit: refSnap.commit,
                trustZone: refMeta.trustZone,
                role: 'reference',
                readOnly: true,
              },
              valid: true,
              view: compared.view,
            },
            allScrub,
          );
        } finally {
          catalog.close();
        }
      }

      case 'remote_tour': {
        if (rawArgs.listCurated === true) {
          return okResult(id, { curated: CURATED_OSS_REFERENCES }, baseScrub);
        }
        const maxSteps = clampInt(rawArgs.maxSteps, 8, 1, 24);
        const curatedId =
          typeof rawArgs.curatedId === 'string' && rawArgs.curatedId.trim().length > 0
            ? rawArgs.curatedId.trim()
            : undefined;
        const url =
          typeof rawArgs.url === 'string' && rawArgs.url.trim().length > 0
            ? rawArgs.url.trim()
            : undefined;
        const ref =
          typeof rawArgs.ref === 'string' && rawArgs.ref.trim().length > 0
            ? rawArgs.ref.trim()
            : undefined;
        const mode = rawArgs.mode === 'git' ? 'git' : 'tarball';
        const dirs = engineDataDirs(home);

        if (curatedId || url) {
          const curated = curatedId
            ? CURATED_OSS_REFERENCES.find((c) => c.id === curatedId || c.name === curatedId)
            : undefined;
          if (curatedId && !curated) {
            return errResult(id, `Unknown curated OSS reference: ${curatedId}`, baseScrub);
          }
          const fetchUrl = curated
            ? mode === 'git'
              ? curated.url
              : curated.tarballUrl
            : (url ?? '');
          const remote = await fetchRemoteSnapshot({
            url: fetchUrl,
            mode,
            ...(ref ? { ref } : curated ? { ref: curated.defaultRef } : {}),
            ...(curated ? { displayName: curated.name } : {}),
            snapshotsRoot: dirs.remoteSnapshotsRoot,
          });
          const tour = buildGuidedTour({
            sourceId: remote.sourceId,
            title: `${remote.displayName} Architecture Tour`,
            snapshot: remote.snapshot,
            trustZone: remote.trustZone,
            profile: 'canvas',
            maxSteps,
          });
          return okResult(
            id,
            {
              sourceId: remote.sourceId,
              displayName: remote.displayName,
              commit: remote.commit,
              trustZone: remote.trustZone,
              readOnly: remote.readOnly,
              valid: tour.valid,
              view: tour.view,
            },
            baseScrub,
          );
        }

        const ctx = await loadRepoContext(effectiveCwd, home, { includeWorkingTree: false });
        const tour = buildGuidedTour({
          sourceId: ctx.sourceId,
          title: `${ctx.displayLabel} Architecture Tour`,
          snapshot: ctx.baseSnapshot,
          symbols: ctx.symbols,
          trustZone: 'oss-reference',
          profile: 'canvas',
          maxSteps,
        });
        return okResult(
          id,
          {
            sourceId: ctx.sourceId,
            displayName: ctx.displayLabel,
            commit: ctx.baseSnapshot.commit,
            trustZone: 'oss-reference',
            readOnly: true,
            valid: tour.valid,
            view: tour.view,
          },
          ctx.scrubRoots,
        );
      }

      case 'check_patch': {
        if (typeof rawArgs.patch !== 'string' || rawArgs.patch.trim().length === 0) {
          return errResult(
            id,
            'check_patch requires a non-empty unified diff string in "patch".',
            baseScrub,
          );
        }
        const prefixes = validatePrefixes(rawArgs.prefixes);
        const maxHops = clampInt(rawArgs.maxHops, 5, 1, 8);
        let extraInvariants: InvariantRule[] = [];
        if (rawArgs.invariants !== undefined) {
          const parsed = parseInvariantConfig(rawArgs.invariants);
          if (!parsed.ok) {
            return errResult(id, `Invalid invariants configuration: ${parsed.error}`, baseScrub);
          }
          extraInvariants = parsed.rules;
        }
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          prefixes,
          precise: false,
        });
        try {
          const result = evaluateProposedPatch({
            sourceId: ctx.sourceId,
            patch: rawArgs.patch,
            baseSnapshot: ctx.baseSnapshot,
            workingTree: ctx.overlay,
            baseSymbols: ctx.symbols,
            invariants: extraInvariants,
            prefixes,
            maxHops,
          });
          return okResult(
            id,
            {
              displayLabel: ctx.displayLabel,
              readOnly: true,
              result,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'affected_tests': {
        const prefixes = validatePrefixes(rawArgs.prefixes);
        const maxHops = clampInt(rawArgs.maxHops, 5, 1, 8);
        const baseRef =
          typeof rawArgs.baseRef === 'string' && rawArgs.baseRef.trim().length > 0
            ? rawArgs.baseRef.trim()
            : undefined;
        const headRef =
          typeof rawArgs.headRef === 'string' && rawArgs.headRef.trim().length > 0
            ? rawArgs.headRef.trim()
            : undefined;
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: !baseRef && !headRef,
          prefixes,
          precise,
          ...(baseRef ? { baseRef } : {}),
          ...(headRef ? { headRef } : {}),
        });
        try {
          const report = selectAffectedTests({
            sourceId: ctx.sourceId,
            baseSnapshot: ctx.baseSnapshot,
            ...(ctx.overlay ? { workingTree: ctx.overlay } : {}),
            ...(!ctx.overlay && ctx.activeSnapshot !== ctx.baseSnapshot
              ? { afterSnapshot: ctx.activeSnapshot }
              : {}),
            afterSymbols: ctx.symbols,
            afterPrecise: ctx.afterPrecise,
            afterLinks: ctx.sourceLinks,
            prefixes,
            maxHops,
            ...(baseRef ? { baseRef } : {}),
            ...(headRef ? { headRef } : {}),
          });
          return okResult(
            id,
            {
              displayLabel: ctx.displayLabel,
              ...(ctx.preciseTelemetry ? { preciseTelemetry: ctx.preciseTelemetry } : {}),
              report,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'verify_change': {
        const prefixes = validatePrefixes(rawArgs.prefixes);
        const maxHops = clampInt(rawArgs.maxHops, 5, 1, 8);
        const failOnInvariant = rawArgs.failOnInvariant === true;
        const failOnDataflow = rawArgs.failOnDataflow === true;
        const rawFailOnRisk =
          typeof rawArgs.failOnRisk === 'string' ? rawArgs.failOnRisk.trim().toLowerCase() : null;
        if (rawFailOnRisk !== null && rawFailOnRisk !== 'medium' && rawFailOnRisk !== 'high') {
          return errResult(id, 'failOnRisk must be "medium" or "high".', baseScrub);
        }
        let extraInvariants: InvariantRule[] = [];
        if (rawArgs.invariants !== undefined) {
          const parsed = parseInvariantConfig(rawArgs.invariants);
          if (!parsed.ok) {
            return errResult(id, `Invalid invariants configuration: ${parsed.error}`, baseScrub);
          }
          extraInvariants = parsed.rules;
        }
        const patchStr =
          typeof rawArgs.patch === 'string' && rawArgs.patch.trim().length > 0
            ? rawArgs.patch
            : undefined;
        const baseRef =
          !patchStr && typeof rawArgs.baseRef === 'string' && rawArgs.baseRef.trim().length > 0
            ? rawArgs.baseRef.trim()
            : undefined;
        const headRef =
          !patchStr && typeof rawArgs.headRef === 'string' && rawArgs.headRef.trim().length > 0
            ? rawArgs.headRef.trim()
            : undefined;

        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: !baseRef && !headRef,
          prefixes,
          precise: patchStr ? false : precise,
          ...(baseRef ? { baseRef } : {}),
          ...(headRef ? { headRef } : {}),
        });
        try {
          if (patchStr) {
            const patchResult = evaluateProposedPatch({
              sourceId: ctx.sourceId,
              patch: patchStr,
              baseSnapshot: ctx.baseSnapshot,
              workingTree: ctx.overlay,
              baseSymbols: ctx.symbols,
              basePrecise: ctx.basePrecise,
              invariants: extraInvariants,
              prefixes,
              maxHops,
            });
            const invCount = patchResult.review?.summary.invariantViolationsCount ?? 0;
            const dfFindings = patchResult.review?.dataflowFindings ?? [];
            const risk = patchResult.review?.summary.riskLevel ?? 'low';
            const ok =
              patchResult.ok &&
              (!failOnInvariant || invCount === 0) &&
              (!failOnDataflow || dfFindings.length === 0) &&
              (rawFailOnRisk === 'high'
                ? risk !== 'high'
                : rawFailOnRisk === 'medium'
                  ? risk === 'low'
                  : true);
            return okResult(
              id,
              {
                ok,
                readOnly: true,
                mode: 'patch',
                displayLabel: ctx.displayLabel,
                commit: ctx.activeSnapshot.commit,
                riskLevel: risk,
                summary: {
                  changedFiles: patchResult.appliedFiles.length,
                  invariantViolations: invCount,
                  dataflowFindings: dfFindings.length,
                  provedTestsCount: patchResult.affectedTests?.provedTests.length ?? 0,
                  heuristicTestsCount: patchResult.affectedTests?.heuristicTests.length ?? 0,
                  uncoveredEntrypointsCount:
                    patchResult.affectedTests?.uncoveredEntrypoints.length ?? 0,
                },
                patchCheck: patchResult,
                dataflowFindings: dfFindings,
                ...(patchResult.affectedTests ? { affectedTests: patchResult.affectedTests } : {}),
              },
              ctx.scrubRoots,
            );
          }

          const sessions = loadSessionActivityForRepo(home, ctx.repoRoot);
          const review = analyzeChangeReview({
            sourceId: ctx.sourceId,
            baseSnapshot: ctx.baseSnapshot,
            ...(ctx.overlay ? { workingTree: ctx.overlay } : {}),
            ...(!ctx.overlay && ctx.activeSnapshot !== ctx.baseSnapshot
              ? { afterSnapshot: ctx.activeSnapshot }
              : {}),
            baseSymbols: ctx.baseSymbols,
            afterSymbols: ctx.symbols,
            baseLinks: ctx.baseLinks,
            afterLinks: ctx.sourceLinks,
            basePrecise: ctx.basePrecise,
            afterPrecise: ctx.afterPrecise,
            ...(baseRef ? { baseRef } : {}),
            ...(headRef ? { headRef } : {}),
            invariants: extraInvariants,
            sessions,
            prefixes,
          });
          const affectedTests = selectAffectedTests({
            sourceId: ctx.sourceId,
            baseSnapshot: ctx.baseSnapshot,
            ...(ctx.overlay ? { workingTree: ctx.overlay } : {}),
            ...(!ctx.overlay && ctx.activeSnapshot !== ctx.baseSnapshot
              ? { afterSnapshot: ctx.activeSnapshot }
              : {}),
            afterSymbols: ctx.symbols,
            afterPrecise: ctx.afterPrecise,
            afterLinks: ctx.sourceLinks,
            prefixes,
            maxHops,
            ...(baseRef ? { baseRef } : {}),
            ...(headRef ? { headRef } : {}),
          });
          const invCount = review.summary.invariantViolationsCount;
          const dfFindings = review.dataflowFindings ?? [];
          const risk = review.summary.riskLevel;
          const ok =
            (!failOnInvariant || invCount === 0) &&
            (!failOnDataflow || dfFindings.length === 0) &&
            (rawFailOnRisk === 'high'
              ? risk !== 'high'
              : rawFailOnRisk === 'medium'
                ? risk === 'low'
                : true);
          return okResult(
            id,
            {
              ok,
              readOnly: true,
              mode: review.diffKind,
              displayLabel: ctx.displayLabel,
              commit: ctx.activeSnapshot.commit,
              riskLevel: risk,
              ...(ctx.preciseTelemetry ? { preciseTelemetry: ctx.preciseTelemetry } : {}),
              summary: {
                changedFiles: review.summary.changedFiles,
                invariantViolations: invCount,
                dataflowFindings: dfFindings.length,
                provedTestsCount: affectedTests.provedTests.length,
                heuristicTestsCount: affectedTests.heuristicTests.length,
                uncoveredEntrypointsCount: affectedTests.uncoveredEntrypoints.length,
              },
              review,
              dataflowFindings: dfFindings,
              affectedTests,
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      default:
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return errResult(id, msg, baseScrub);
  }
}
