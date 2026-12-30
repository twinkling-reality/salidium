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
import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  analyzeChangeReview,
  analyzeRepoDiagnostics,
  buildComparisonView,
  buildGuidedTour,
  buildSnapshot,
  type ChangeReviewReport,
  CURATED_OSS_REFERENCES,
  type DiagnosticCategory,
  evaluateProposedPatch,
  exportConstraints,
  fetchRemoteSnapshot,
  gateStatus,
  graphExpand,
  graphImpact,
  graphOverview,
  graphTrace,
  type InvariantRule,
  identifyRepo,
  markUncommitted,
  narrowPolicy,
  noStartText,
  notReadList,
  openSnapshot,
  packContext,
  parseComprehensionLens,
  parseInvariantConfig,
  parseTrustZone,
  type RepoStanding,
  selectAffectedTests,
  type TrustZone,
} from '@salidium/engine';
import { type Loc, safeRelPath } from '@salidium/views';
import {
  buildTrustPolicy,
  collectScrubRoots,
  engineDataDirs,
  indexFields,
  loadRepoContext,
  loadSessionActivityForRepo,
  NOTHING_STORED,
  nameInFile,
  resolveVerifiedRepoRoot,
  scrubPayload,
  standingsOf,
  unknownNames,
  withCatalog,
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

const NARROWER_ZONE = {
  type: 'string',
  description:
    'Can only narrow what is shown. The zone comes from the repository this server was started in.',
};
const ASK_FOR_PERSONAL = {
  type: 'boolean',
  description: 'Also show personal repositories, if the repository of this server may see them.',
};
const PRECISE_ARGUMENT =
  'Use an index that resolves each call, such as a SCIP index, in place of names. `precise.notes` in the answer says when there is none.';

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
        trustZone: NARROWER_ZONE,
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
        precise: { type: 'boolean', description: PRECISE_ARGUMENT },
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
        file: {
          type: 'string',
          description:
            'Repo-relative file path to trace. With `symbol`, the symbol of that name in this file.',
        },
        line: { type: 'number', description: 'Optional 1-based line number inside file' },
        contractKey: { type: 'string', description: 'Optional HTTP/RPC/package contract key' },
        mode: {
          type: 'string',
          enum: ['trace', 'impact'],
          description: 'Default trace; use impact for transitive shortest paths',
        },
        direction: { type: 'string', enum: ['reverse', 'forward', 'both'] },
        maxHops: { type: 'number' },
        precise: { type: 'boolean', description: PRECISE_ARGUMENT },
        workspaceRepos: { type: 'array', items: { type: 'string' } },
        trustZone: NARROWER_ZONE,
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
      'Run deterministic structural ChangeReview over uncommitted working-tree edits: risk score, invariant violations, soundness deltas, contract boundary diffs, transitive blast radius, shortest paths to entrypoints, and boundary test gaps. `notRead` names the edits it does not cover.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string' },
        prefixes: { type: 'array', items: { type: 'string' } },
        invariants: { type: 'array', description: 'Optional inline invariant rule definitions' },
        precise: { type: 'boolean', description: PRECISE_ARGUMENT },
        baseRef: { type: 'string', description: 'Optional base git ref for commit-range review' },
        headRef: { type: 'string', description: 'Optional head git ref for commit-range review' },
        workspaceRepos: { type: 'array', items: { type: 'string' } },
        trustZone: NARROWER_ZONE,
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
      'Run all 7 RepoDiagnostics families (extension-point, unmatched-contract, soundness-hotspot, complexity-churn-hub, boundary-test-gap, unreferenced-export, and boundary-dataflow). boundary-dataflow is a search by name and no proof: `summary.scope` says what it knows, and a flow can be missing.',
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
        trustZone: NARROWER_ZONE,
        ndaLock: { type: 'boolean' },
      },
    },
  },
  {
    name: 'catalog_recall',
    description:
      'Search opt-in cataloged repositories under strict fail-closed TrustZone, ndaLock, and audit isolation (the zone of the repository this server was started in, and oss-reference). Returns opaque catalog IDs with zero raw disk paths.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        trustZone: NARROWER_ZONE,
        allowPersonal: ASK_FOR_PERSONAL,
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
        trustZone: NARROWER_ZONE,
        allowPersonal: ASK_FOR_PERSONAL,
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
      'Select minimal affected tests for uncommitted edits or a base..head commit range using transitive reverse impact, distinguishing proved-affected tests, heuristic-affected tests, and changed entrypoints no test was found for. `gaps` names what could not be followed, `notRead` the edits that were not looked at: with any, a test can be missing from the list. Strictly read-only (never runs tests).',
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
      'Strictly read-only pre-write guardrail: evaluates a proposed unified diff purely in memory over the current WorkingTreeOverlay against InvariantRegistry, ChangeReview, BoundaryDataflow, and minimal affected test selection BEFORE writing files to disk. Takes what `git diff` writes, with renames, modes and binary notices. `notRead` names what the patch does to files that cannot be judged (binary, links, submodules), and edits in the folder that it did not check against.',
    inputSchema: {
      type: 'object',
      required: ['patch'],
      properties: {
        patch: {
          type: 'string',
          description:
            'Proposed unified diff, as `git diff` writes it (max 512 KB, relative paths only)',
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
      'Strictly read-only unified deterministic verification combining ChangeReview, InvariantRegistry, the search for data flows (by name, no proof), and AffectedTests (proved vs heuristic + uncovered entrypoints). Optionally evaluates an in-memory unified diff via "patch" without touching disk and never executes test binaries. `status` is pass, fail, or incomplete. Incomplete is not a pass: `notRead` names the edits and the rules that were not looked at. Without a failOn argument it fails when a must rule is broken; `gates.ran` names what it was judged by.',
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
        precise: { type: 'boolean', description: PRECISE_ARGUMENT },
        failOnInvariant: {
          type: 'boolean',
          description: 'Fail on every broken rule, should rules too',
        },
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

/** The tools that an agent asks whether a change is fine. */
const CHECKS = new Set(['change_review', 'check_patch', 'verify_change']);

/**
 * What is wrong with the arguments of a tool that checks, or undefined. With `base` in place of `baseRef`,
 * or "true" in place of true, it would check something else, and say pass.
 */
function wrongArgument(toolName: string, args: Record<string, unknown>): string | undefined {
  const tool = ENGINE_MCP_TOOLS.find((t) => t.name === toolName);
  if (!tool || !CHECKS.has(toolName)) return undefined;
  const known = tool.inputSchema.properties as Record<string, { type?: string }>;
  for (const [name, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (!Object.hasOwn(known, name))
      return `${toolName} has no argument "${name}". It has: ${Object.keys(known).join(', ')}.`;
    const type = known[name]?.type;
    if (type === 'boolean' && typeof value !== 'boolean')
      return `"${name}" has to be true or false.`;
    if (type === 'string' && typeof value !== 'string') return `"${name}" has to be a text.`;
  }
  return undefined;
}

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

interface PolicyRequest {
  trustZone?: TrustZone;
  allowPersonal: boolean;
  ndaLock: boolean;
  audit: boolean;
}

function policyRequest(rawArgs: Record<string, unknown>): PolicyRequest {
  const policy = buildTrustPolicy({
    trustZone: rawArgs.trustZone,
    allowPersonal: rawArgs.allowPersonal,
  });
  const trustZone = parseTrustZone(policy.workspaceTrustZone);
  return {
    ...(trustZone ? { trustZone } : {}),
    allowPersonal: policy.allowPersonalRecall === true,
    ndaLock: rawArgs.ndaLock === true,
    audit: rawArgs.audit === true,
  };
}

/** A folder that somebody works in: its repository, if it has one, and what is stored about that. */
interface Workplace {
  root: string | null;
  standing: RepoStanding;
}

async function workplaceAt(path: string, home: string): Promise<Workplace> {
  let root: string | null = null;
  try {
    root = resolveVerifiedRepoRoot(path, []);
  } catch {
    // Not in a repository, so nothing is stored.
  }
  const [standing = NOTHING_STORED] = await standingsOf(home, root === null ? [] : [root]);
  return { root, standing };
}

/** An agent may go to another folder of its own repository, but not to one that is locked or another client's. */
function mayWorkIn(there: Workplace, server: Workplace): boolean {
  if (there.root === null || server.root === null || there.root === server.root) return true;
  const { ndaLock, zones } = there.standing;
  const otherClient = zones.some((z) => z.startsWith('client:') && z !== server.standing.trustZone);
  if (!ndaLock && !otherClient) return true;
  const common = identifyRepo(there.root)?.common;
  return common !== undefined && common === identifyRepo(server.root)?.common;
}

export const NOT_FOR_THIS_AGENT =
  'The repository in cwd belongs to another client than the one this server was started in, or is under an NDA lock. Start the agent in that repository to work on it.';

/** Whether an agent may be told about a folder or a file, and whether that lies in a repository. */
export type ToldAbout = (path: string) => Promise<{ told: boolean; inRepository: boolean }>;

/** What an agent may be told about, whose server was started in `startedIn`. */
export function toldFrom(startedIn: string, home: string): ToldAbout {
  let server: Workplace | undefined;
  const known = new Map<string, { told: boolean; inRepository: boolean }>();
  return async (path) => {
    server ??= await workplaceAt(startedIn, home);
    if (server.root === null) return { told: true, inRepository: false };
    // A file may be planned, or gone, and so may the folder of a session.
    const missing: string[] = [];
    let folder = resolve(path);
    while (!isFolder(folder) && dirname(folder) !== folder) {
      missing.push(folder);
      folder = dirname(folder);
    }
    const before = known.get(folder);
    if (before?.inRepository) return before;
    const there = before ? null : await workplaceAt(folder, home);
    if (there && there.root !== null) {
      const answer = { told: mayWorkIn(there, server), inRepository: true };
      known.set(folder, answer);
      return answer;
    }
    known.set(folder, { told: true, inRepository: false });
    const client = server.standing.trustZone;
    const gone = await standingsOf(home, missing);
    const told = gone.every(
      ({ ndaLock, zones }) =>
        !ndaLock && zones.every((z) => !z.startsWith('client:') || z === client),
    );
    return { told, inRepository: false };
  };
}

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** What to do when a zone was asked for that the repository does not have. */
function zoneNote(
  { trustZone, allowPersonalRecall, ndaLock, zones }: RepoStanding,
  request: PolicyRequest,
  found: number,
): string | null {
  if (ndaLock) return null;
  if (trustZone === null && zones.length > 0) {
    return 'Only open code (oss-reference) is shown, because more than one client has a claim to the repository this server was started in. The person sees which, and how to choose its zone, with: npx salidium catalog rescan.';
  }
  if (trustZone === null) {
    return found > 0 && !request.trustZone && !request.allowPersonal
      ? null
      : 'Only open code (oss-reference) is shown, because no trust zone is stored for the repository this server was started in. The person can give it one with: npx salidium catalog add <its folder> --trust-zone=personal, or client:<id>.';
  }
  const otherZone =
    request.trustZone && request.trustZone !== trustZone && request.trustZone !== 'oss-reference';
  const noPersonal = request.allowPersonal && trustZone !== 'personal' && !allowPersonalRecall;
  return otherZone || noPersonal
    ? `The zone comes from the repository this server was started in (${trustZone}). A request can only narrow it.`
    : null;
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

  // The zone of an agent is that of the repository its server was started in, never one that it names.
  let started: Workplace | undefined;
  const startedIn = async () => {
    started ??= await workplaceAt(defaultCwd, home);
    return started;
  };

  try {
    const wrong = wrongArgument(toolName, rawArgs);
    if (wrong !== undefined) return errResult(id, wrong, baseScrub);
    let asking: RepoStanding = NOTHING_STORED;
    if (effectiveCwd !== resolve(defaultCwd)) {
      const here = await workplaceAt(effectiveCwd, home);
      const server = await startedIn();
      if (server.root !== null && !mayWorkIn(here, server)) {
        return errResult(id, NOT_FOR_THIS_AGENT, baseScrub);
      }
      // Outside any repository no zone is stored, but the lock of the one that is asked about counts.
      asking = { ...NOTHING_STORED, ndaLock: here.standing.ndaLock };
    }
    const catalogPolicy = async (request: PolicyRequest) => {
      const server = await startedIn();
      return narrowPolicy(server.root === null ? asking : server.standing, request);
    };
    switch (toolName) {
      case 'graph_overview': {
        const depth = rawArgs.depth === 0 ? 0 : 1;
        const prefixes = validatePrefixes(rawArgs.prefixes);
        const attachRepos = validateWorkspaceRepos(rawArgs.workspaceRepos);
        const request = policyRequest(rawArgs);
        const lens = rawArgs.lens !== undefined ? normalizeMcpLens(rawArgs.lens, depth) : null;
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          prefixes,
          precise,
          ...(attachRepos
            ? { attachRepos, ceiling: narrowPolicy((await startedIn()).standing, request) }
            : {}),
          ...request,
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
              ...indexFields(ctx),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              overview: markUncommitted(overview, ctx.overlay),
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
              ...indexFields(ctx),
              expanded: markUncommitted(expanded, ctx.overlay),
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
        const request = policyRequest(rawArgs);
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          precise,
          ...(attachRepos
            ? { attachRepos, ceiling: narrowPolicy((await startedIn()).standing, request) }
            : {}),
          ...request,
        });
        try {
          const start = { symbol, path: fileRaw ?? undefined, contractKey };
          const named =
            symbol && fileRaw && line === undefined
              ? nameInFile(ctx.graph, symbol, fileRaw)
              : undefined;
          if (named && 'error' in named) return errResult(id, named.error, ctx.scrubRoots);
          if (mode === 'impact') {
            const direction =
              rawArgs.direction === 'forward' || rawArgs.direction === 'both'
                ? rawArgs.direction
                : 'reverse';
            const impact = graphImpact(ctx.graph, {
              ...(symbol ? { symbol } : {}),
              ...(fileRaw ? { path: fileRaw } : {}),
              ...(line !== undefined ? { line } : {}),
              ...(contractKey ? { contractKey } : {}),
              direction,
              maxHops: Math.min(8, maxHops),
            });
            if (impact.seeds.length === 0)
              return errResult(id, noStartText(ctx.graph, start), ctx.scrubRoots);
            return okResult(
              id,
              {
                repo: ctx.displayLabel,
                mode: 'impact',
                ...indexFields(ctx),
                impact: markUncommitted(impact, ctx.overlay),
              },
              ctx.scrubRoots,
            );
          }
          const at = named?.line ?? line;
          const trace = graphTrace(ctx.graph, {
            ...(symbol && !(fileRaw && line) ? { symbol } : {}),
            ...(fileRaw ? { path: fileRaw } : {}),
            ...(at !== undefined ? { line: at } : {}),
            ...(contractKey ? { contractKey } : {}),
            maxHops,
          });
          if (trace.hops.length === 0)
            return errResult(id, noStartText(ctx.graph, start), ctx.scrubRoots);
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              mode: 'trace',
              ...indexFields(ctx),
              trace: markUncommitted(trace, ctx.overlay),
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
          const pack = markUncommitted(packed, ctx.overlay);
          const notes = unknownNames(ctx, symbolNames ?? []);
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              ...indexFields(ctx),
              ...(notes.length > 0 ? { notes } : {}),
              pack,
            },
            ctx.scrubRoots,
          );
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
        const request = policyRequest(rawArgs);
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: !baseRef && !headRef,
          prefixes,
          precise,
          ...(baseRef ? { baseRef } : {}),
          ...(headRef ? { headRef } : {}),
          ...(attachRepos
            ? { attachRepos, ceiling: narrowPolicy((await startedIn()).standing, request) }
            : {}),
          ...request,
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
            rulesNotSeen: ctx.rulesNotSeen,
            ...(baseRef ? { baseRef } : {}),
            ...(headRef ? { headRef } : {}),
          });
          if (toolName === 'export_constraints') {
            const constraints = exportConstraints(review, { scrubRoots: ctx.scrubRoots });
            return okResult(
              id,
              {
                repo: ctx.displayLabel,
                ...indexFields(ctx),
                constraints,
              },
              ctx.scrubRoots,
            );
          }
          return okResult(
            id,
            {
              repo: ctx.displayLabel,
              ...indexFields(ctx),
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
        const request = policyRequest(rawArgs);
        const ctx = await loadRepoContext(effectiveCwd, home, {
          includeWorkingTree: true,
          prefixes,
          precise,
          ...(attachRepos
            ? { attachRepos, ceiling: narrowPolicy((await startedIn()).standing, request) }
            : {}),
          ...request,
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
              ...indexFields(ctx),
              ...(ctx.attachedRepos.length > 0 ? { attachedRepos: ctx.attachedRepos } : {}),
              diagnostics: markUncommitted(diagnostics, ctx.overlay),
            },
            ctx.scrubRoots,
          );
        } finally {
          ctx.dispose();
        }
      }

      case 'catalog_recall': {
        const request = policyRequest(rawArgs);
        const policy = await catalogPolicy(request);
        const query = typeof rawArgs.query === 'string' ? rawArgs.query.slice(0, 240) : '';
        const limit = clampInt(rawArgs.limit, 10, 1, 50);
        // How many are held back is for the person: an agent is not told that there are others.
        const { heldBack: _, ...result } = await withCatalog(home, (catalog) =>
          catalog.recall({ query, limit }, policy),
        );
        const note = zoneNote((await startedIn()).standing, request, result.candidates.length);
        return okResult(id, { ...result, ...(note ? { note } : {}) }, baseScrub);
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
        const request = policyRequest(rawArgs);
        const topic =
          typeof rawArgs.topic === 'string' && rawArgs.topic.trim().length > 0
            ? rawArgs.topic.trim().slice(0, 120)
            : undefined;
        const policy = await catalogPolicy(request);
        if (policy.ndaLock) {
          return errResult(
            id,
            'This repository is under an NDA lock, so it is not compared with another one.',
            baseScrub,
          );
        }
        return withCatalog(home, async (catalog, dirs) => {
          const refMeta = catalog.getRepo(referenceCatalogId, policy);
          if (!refMeta) {
            return errResult(
              id,
              `Reference repository ${referenceCatalogId} is not accessible under the active TrustZone policy.`,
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
        });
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
          gate: true,
        });
        try {
          const result = evaluateProposedPatch({
            sourceId: ctx.sourceId,
            patch: rawArgs.patch,
            baseSnapshot: ctx.baseSnapshot,
            workingTree: ctx.overlay,
            baseSymbols: ctx.symbols,
            invariants: extraInvariants,
            rulesNotSeen: ctx.rulesNotSeen,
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
        const asked = [rawArgs.failOnInvariant, rawArgs.failOnDataflow, rawArgs.failOnRisk].some(
          (gate) => gate !== undefined && gate !== null,
        );
        const gates = {
          ran: [
            ...(failOnInvariant ? ['rules'] : asked ? [] : ['must rules']),
            ...(failOnDataflow ? ['data flows'] : []),
            ...(rawFailOnRisk ? ['risk'] : []),
          ],
          asked,
        };
        /** Whether a gate stops this review. Without one in the call, a broken must rule does. */
        const stops = (review: ChangeReviewReport): boolean =>
          (!asked && (review.invariantReport?.mustFailed ?? 0) > 0) ||
          (failOnInvariant && review.summary.invariantViolationsCount > 0) ||
          (failOnDataflow && (review.dataflowFindings ?? []).length > 0) ||
          (rawFailOnRisk !== null && review.summary.riskLevel === 'high') ||
          (rawFailOnRisk === 'medium' && review.summary.riskLevel === 'medium');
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
          gate: true,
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
              rulesNotSeen: ctx.rulesNotSeen,
              prefixes,
              maxHops,
            });
            const invCount = patchResult.review?.summary.invariantViolationsCount ?? 0;
            const dfFindings = patchResult.review?.dataflowFindings ?? [];
            const risk = patchResult.review?.summary.riskLevel ?? 'low';
            const broken =
              patchResult.verdict === 'block' ||
              (patchResult.review !== undefined && stops(patchResult.review));
            const notRead = notReadList([
              ...patchResult.notRead,
              ...(patchResult.review?.notRead ?? []),
              ...(failOnDataflow ? (patchResult.review?.dataflowNotRead ?? []) : []),
            ]);
            const status = gateStatus(broken, notRead);
            return okResult(
              id,
              {
                ok: status === 'pass',
                status,
                notRead,
                gates: { ...gates, ran: ['patch', ...gates.ran] },
                readOnly: true,
                mode: 'patch',
                displayLabel: ctx.displayLabel,
                commit: ctx.activeSnapshot.commit,
                riskLevel: risk,
                summary: {
                  changedFiles: patchResult.appliedFiles.length,
                  invariantViolations: invCount,
                  dataflowFindings:
                    patchResult.review?.summary.dataflowFindingsCount ?? dfFindings.length,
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
          const review = analyzeChangeReview({
            affectedTests,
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
            rulesNotSeen: ctx.rulesNotSeen,
            sessions,
            prefixes,
          });
          const invCount = review.summary.invariantViolationsCount;
          const dfFindings = review.dataflowFindings ?? [];
          const risk = review.summary.riskLevel;
          const notRead = notReadList([
            ...review.notRead,
            ...(failOnDataflow ? review.dataflowNotRead : []),
          ]);
          const status = gateStatus(stops(review), notRead);
          return okResult(
            id,
            {
              ok: status === 'pass',
              status,
              notRead,
              gates,
              readOnly: true,
              mode: review.diffKind,
              displayLabel: ctx.displayLabel,
              commit: ctx.activeSnapshot.commit,
              riskLevel: risk,
              ...(ctx.preciseTelemetry ? { preciseTelemetry: ctx.preciseTelemetry } : {}),
              summary: {
                changedFiles: review.summary.changedFiles,
                invariantViolations: invCount,
                dataflowFindings: review.summary.dataflowFindingsCount ?? dfFindings.length,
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
