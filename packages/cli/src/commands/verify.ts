/**
 * Unified closed-loop verification pipeline (`salidium verify`).
 *
 * Combines:
 * - `ChangeReview` (or in-memory `evaluateProposedPatch` when `--patch=FILE` is supplied)
 * - `InvariantRegistry` verification
 * - `BoundaryDataflow` AST/CFG taint analysis
 * - `AffectedTests` minimal proved vs heuristic selection
 * - Optional explicit `--run-tests` execution of ONLY `provedTests` via strictly allowlisted
 *   local test runner binaries (`vitest`, `node --test`, `cargo test`, `pytest`, `go test`)
 *   using `execFile` ONLY (`shell: false`, zero shell interpolation, never executing untrusted
 *   `package.json` scripts automatically), with pass/fail attribution persisted to
 *   `session_attributions` in `drift.db`.
 */
import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { daemonPaths, SqliteStore } from '@salidium/daemon';
import {
  type AffectedTestsReport,
  ArchitectureDriftStore,
  analyzeChangeReview,
  type ChangeReviewReport,
  type DataflowFinding,
  evaluateProposedPatch,
  type InvariantRule,
  type PatchCheckReport,
  parseTrustZone,
  type SessionVerificationStatus,
  selectAffectedTests,
  type TrustZone,
  type VerifiedTestRunRecord,
} from '@salidium/engine';
import { isTestLikePath, safeRelPath, scrubText } from '@salidium/views';
import {
  findStoredSession,
  type SessionPick,
  type SessionRow,
  sessionNotPicked,
} from '../showSession.ts';
import type { EngineCliIo, EngineCliOptions } from './engineCli.ts';
import {
  engineDataDirs,
  loadCustomInvariantsFile,
  loadRepoContext,
  loadSessionActivityForRepo,
  scrubPayload,
} from './engineRuntime.ts';
import { salidiumHome } from './shared.ts';

export type AllowlistedTestRunner = 'vitest' | 'node' | 'cargo' | 'pytest' | 'go';

export const ALLOWLISTED_TEST_RUNNERS: ReadonlySet<AllowlistedTestRunner> = new Set([
  'vitest',
  'node',
  'cargo',
  'pytest',
  'go',
]);

const MAX_RUN_PROVED_TESTS = 12;
const PER_TEST_TIMEOUT_MS = 30_000;
const TOTAL_TEST_TIMEOUT_MS = 120_000;
const TEST_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_PATCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TEST_OUTPUT_SNIPPET = 400;

const SAFE_PATH_CHAR_RE = /^[A-Za-z0-9._/@+\-[\]]+$/;
const SHELL_META_RE = /[;&|`$<>()\\!\r\n\0]/;
const SAFE_RUST_TEST_STEM_RE = /^[A-Za-z0-9_]{1,80}$/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export interface ResolvedTestCommand {
  readonly ok: true;
  readonly runner: AllowlistedTestRunner;
  readonly binary: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly relPath: string;
}

export interface RejectedTestCommand {
  readonly ok: false;
  readonly reason:
    | 'invalid-path'
    | 'symlink-refused'
    | 'runner-unavailable'
    | 'unsupported-language';
  readonly detail: string;
  readonly relPath: string;
}

export type ResolveTestCommandResult = ResolvedTestCommand | RejectedTestCommand;

export interface ProvedTestExecutionEntry {
  readonly path: string;
  readonly runner: string;
  readonly status: 'passed' | 'failed' | 'timeout' | 'skipped' | 'unavailable';
  readonly durationMs: number;
  readonly exitCode: number | null;
  readonly outputSnippet?: string;
}

export interface ProvedTestsExecutionSummary {
  readonly executed: boolean;
  readonly totalSelected: number;
  readonly ran: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly elapsedMs: number;
  readonly results: readonly ProvedTestExecutionEntry[];
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly mode: 'working-tree' | 'commit-range' | 'patch';
  readonly repo: string;
  readonly commit: string;
  readonly riskLevel: 'low' | 'medium' | 'high';
  readonly blastRadiusScore: number;
  readonly gates: {
    readonly failOnInvariant: boolean;
    readonly failOnDataflow: boolean;
    readonly failOnRisk: 'medium' | 'high' | null;
    readonly runTests: boolean;
    readonly invariantGatePassed: boolean;
    readonly dataflowGatePassed: boolean;
    readonly riskGatePassed: boolean;
    readonly testsGatePassed: boolean;
  };
  readonly summary: {
    readonly changedFiles: number;
    readonly invariantViolations: number;
    readonly dataflowFindings: number;
    readonly highDataflowFindings: number;
    readonly provedTestsCount: number;
    readonly heuristicTestsCount: number;
    readonly uncoveredEntrypointsCount: number;
    readonly verificationStatus: SessionVerificationStatus;
  };
  readonly review?: ChangeReviewReport;
  readonly patchCheck?: PatchCheckReport;
  readonly dataflowFindings: readonly DataflowFinding[];
  readonly affectedTests: AffectedTestsReport;
  readonly testExecution?: ProvedTestsExecutionSummary;
  readonly attribution?: {
    readonly recorded: boolean;
    readonly sessionId: string;
    readonly verificationStatus: SessionVerificationStatus;
  };
  readonly elapsedMs: number;
}

function parseRequiredValueFlag(
  argv: readonly string[],
  name: string,
): { present: false } | { present: true; value: string } | { present: true; error: string } {
  const prefix = `${name}=`;
  let found: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith(prefix)) {
      const value = token.slice(prefix.length);
      if (!value) return { present: true, error: `Missing value for ${name}.` };
      found = value;
    } else if (token === name) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        return { present: true, error: `Missing value for ${name}.` };
      }
      found = next;
    }
  }
  return found === undefined ? { present: false } : { present: true, value: found };
}

function getFlagValue(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith(prefix)) return token.slice(prefix.length);
    if (token === name && i + 1 < argv.length) return argv[i + 1];
  }
  return undefined;
}

/** Undefined when the store cannot be read. The checks do not need it, and their result is kept. */
function sessionInStore(db: string, wanted: string): SessionPick<SessionRow> | undefined {
  try {
    const store = new SqliteStore(db, { readOnly: true });
    try {
      return findStoredSession(store, wanted);
    } finally {
      store.close();
    }
  } catch {
    return undefined;
  }
}

function positionalVerifyArgs(argv: readonly string[]): string[] {
  const valueFlags = new Set([
    '--base',
    '--head',
    '--patch',
    '--fail-on-risk',
    '--invariants',
    '--prefix',
    '--session',
    '--trust-zone',
    '--workspace-id',
  ]);
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    if (token.startsWith('--')) {
      if (!token.includes('=') && valueFlags.has(token)) i++;
      continue;
    }
    out.push(token);
  }
  return out;
}

function readRegularUtf8Bounded(filePath: string, maxBytes: number): string {
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, openFlags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error('Patch path must be a regular file, not a directory or symlink.');
    }
    if (st.size > maxBytes) {
      throw new Error(`Patch file exceeds maximum size of ${maxBytes} bytes.`);
    }
    const buf = readFileSync(fd);
    if (buf.includes(0)) {
      throw new Error('Patch file contains NUL bytes and cannot be evaluated as text.');
    }
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function findExecutableOnPath(binary: string, pathEnv: string): string | null {
  if (!/^[a-z0-9][a-z0-9._-]{0,40}$/i.test(binary)) return null;
  for (const dir of pathEnv.split(':')) {
    if (!dir || dir.includes('\0')) continue;
    const candidate = join(dir, binary);
    try {
      if (!existsSync(candidate)) continue;
      const real = realpathSync.native(candidate);
      const st = lstatSync(real);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {
      // skip
    }
  }
  return null;
}

function findLocalVitestBinary(repoRoot: string, relTestPath: string): string | null {
  const realRoot = realpathSync.native(repoRoot);
  const dirsToCheck: string[] = [];
  let cur = dirname(join(realRoot, relTestPath));
  for (let depth = 0; depth < 8; depth++) {
    if (cur !== realRoot && !cur.startsWith(`${realRoot}/`)) break;
    dirsToCheck.push(cur);
    if (cur === realRoot) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const dir of dirsToCheck) {
    const candidate = join(dir, 'node_modules', '.bin', 'vitest');
    try {
      if (!existsSync(candidate)) continue;
      const real = realpathSync.native(candidate);
      if (!real.startsWith(`${realRoot}/`)) continue;
      const st = lstatSync(real);
      if (st.isFile() && (st.mode & 0o111) !== 0) return candidate;
    } catch {
      // skip
    }
  }
  return null;
}

function findNearestDirWithFile(repoRoot: string, relTestPath: string, marker: string): string {
  const realRoot = realpathSync.native(repoRoot);
  let cur = dirname(join(realRoot, relTestPath));
  for (let depth = 0; depth < 8; depth++) {
    if (cur !== realRoot && !cur.startsWith(`${realRoot}/`)) break;
    const probe = join(cur, marker);
    try {
      const st = lstatSync(probe);
      if (!st.isSymbolicLink() && st.isFile()) return cur;
    } catch {
      // continue upward
    }
    if (cur === realRoot) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return realRoot;
}

/**
 * Validates a proved test file path and resolves a strictly allowlisted local test runner binary
 * + argument list. Never reads or executes `package.json` scripts and never permits leading-dash
 * argument injection, shell metacharacters, path traversal, or symlink escapes.
 */
export function resolveAllowlistedTestCommand(
  repoRoot: string,
  relTestPath: string,
  options: {
    readonly testFileText?: string;
    readonly pathEnv?: string;
    readonly allowBinaryOverrides?: boolean;
  } = {},
): ResolveTestCommandResult {
  if (
    typeof relTestPath !== 'string' ||
    relTestPath.length === 0 ||
    relTestPath.length > 260 ||
    relTestPath.startsWith('-') ||
    SHELL_META_RE.test(relTestPath) ||
    !SAFE_PATH_CHAR_RE.test(relTestPath)
  ) {
    return {
      ok: false,
      reason: 'invalid-path',
      detail: 'Test path rejected by strict allowlist validation.',
      relPath: String(relTestPath).slice(0, 120),
    };
  }

  const cleanRel = safeRelPath(relTestPath);
  if (!cleanRel || cleanRel !== relTestPath) {
    return {
      ok: false,
      reason: 'invalid-path',
      detail: 'Test path failed safeRelPath confinement.',
      relPath: relTestPath,
    };
  }
  if (!isTestLikePath(cleanRel)) {
    return {
      ok: false,
      reason: 'invalid-path',
      detail: 'Path is not a recognized test file and will not be executed.',
      relPath: cleanRel,
    };
  }

  const realRoot = realpathSync.native(repoRoot);
  const absPath = join(realRoot, ...cleanRel.split('/'));
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return {
        ok: false,
        reason: 'symlink-refused',
        detail: 'Test file must be a regular non-symlink file inside the repository.',
        relPath: cleanRel,
      };
    }
    const realFile = realpathSync.native(absPath);
    if (!realFile.startsWith(`${realRoot}/`)) {
      return {
        ok: false,
        reason: 'symlink-refused',
        detail: 'Resolved test file escapes the verified repository root.',
        relPath: cleanRel,
      };
    }
  } catch {
    return {
      ok: false,
      reason: 'invalid-path',
      detail: 'Test file does not exist inside the verified repository.',
      relPath: cleanRel,
    };
  }

  const pathEnv =
    options.pathEnv ?? process.env.PATH ?? '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';
  const ext = extname(cleanRel).toLowerCase();

  // 1. TypeScript / JavaScript tests -> `node --test` or local `vitest run` (NEVER `package.json` scripts).
  if (
    ext === '.ts' ||
    ext === '.tsx' ||
    ext === '.mts' ||
    ext === '.cts' ||
    ext === '.js' ||
    ext === '.jsx' ||
    ext === '.mjs' ||
    ext === '.cjs'
  ) {
    let text = options.testFileText;
    if (text === undefined) {
      try {
        text = readRegularUtf8Bounded(absPath, 256 * 1024);
      } catch {
        text = '';
      }
    }
    const usesNodeTest =
      /from\s+['"]node:test['"]/.test(text) || /require\(\s*['"]node:test['"]\s*\)/.test(text);
    const usesVitest = /from\s+['"]vitest['"]/.test(text) || /import\s+['"]vitest['"]/.test(text);

    if (usesNodeTest && !usesVitest) {
      return {
        ok: true,
        runner: 'node',
        binary: process.execPath,
        args: ['--test', '--', cleanRel],
        cwd: realRoot,
        relPath: cleanRel,
      };
    }

    const localVitest = findLocalVitestBinary(realRoot, cleanRel);
    const vitestBin = localVitest ?? findExecutableOnPath('vitest', pathEnv);
    if (vitestBin) {
      return {
        ok: true,
        runner: 'vitest',
        binary: vitestBin,
        args: ['run', '--', cleanRel],
        cwd: realRoot,
        relPath: cleanRel,
      };
    }

    if (usesNodeTest || ext === '.mjs' || ext === '.js') {
      return {
        ok: true,
        runner: 'node',
        binary: process.execPath,
        args: ['--test', '--', cleanRel],
        cwd: realRoot,
        relPath: cleanRel,
      };
    }

    return {
      ok: false,
      reason: 'runner-unavailable',
      detail: 'No allowlisted vitest or node:test runner available for JS/TS test file.',
      relPath: cleanRel,
    };
  }

  // 2. Python tests -> `pytest -q -- <relPath>`
  if (ext === '.py') {
    const pytestBin = findExecutableOnPath('pytest', pathEnv);
    if (!pytestBin) {
      return {
        ok: false,
        reason: 'runner-unavailable',
        detail: 'Allowlisted pytest binary not found on PATH.',
        relPath: cleanRel,
      };
    }
    return {
      ok: true,
      runner: 'pytest',
      binary: pytestBin,
      args: ['-q', '--', cleanRel],
      cwd: realRoot,
      relPath: cleanRel,
    };
  }

  // 3. Go tests -> `go test ./<relDir>`
  if (cleanRel.endsWith('_test.go')) {
    const goBin = findExecutableOnPath('go', pathEnv);
    if (!goBin) {
      return {
        ok: false,
        reason: 'runner-unavailable',
        detail: 'Allowlisted go binary not found on PATH.',
        relPath: cleanRel,
      };
    }
    const relDir = dirname(cleanRel);
    const pkgTarget = relDir === '.' || relDir === '' ? '.' : `./${relDir}`;
    if (pkgTarget.startsWith('-')) {
      return {
        ok: false,
        reason: 'invalid-path',
        detail: 'Go package path rejected.',
        relPath: cleanRel,
      };
    }
    return {
      ok: true,
      runner: 'go',
      binary: goBin,
      args: ['test', pkgTarget],
      cwd: realRoot,
      relPath: cleanRel,
    };
  }

  // 4. Rust tests -> `cargo test -- <stem>` inside nearest Cargo.toml dir
  if (ext === '.rs') {
    const cargoBin = findExecutableOnPath('cargo', pathEnv);
    if (!cargoBin) {
      return {
        ok: false,
        reason: 'runner-unavailable',
        detail: 'Allowlisted cargo binary not found on PATH.',
        relPath: cleanRel,
      };
    }
    const stem = basename(cleanRel, '.rs');
    if (!SAFE_RUST_TEST_STEM_RE.test(stem)) {
      return {
        ok: false,
        reason: 'invalid-path',
        detail: 'Rust test stem rejected by allowlist pattern.',
        relPath: cleanRel,
      };
    }
    const crateDir = findNearestDirWithFile(realRoot, cleanRel, 'Cargo.toml');
    return {
      ok: true,
      runner: 'cargo',
      binary: cargoBin,
      args: ['test', '--', stem],
      cwd: crateDir,
      relPath: cleanRel,
    };
  }

  return {
    ok: false,
    reason: 'unsupported-language',
    detail: `No allowlisted local test runner registered for extension "${ext || '(none)'}".`,
    relPath: cleanRel,
  };
}

function buildSanitizedTestEnv(pathEnv?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: pathEnv ?? process.env.PATH ?? '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/tmp',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: 'C',
    LC_ALL: 'C',
    CI: 'true',
    NO_COLOR: '1',
    CARGO_NET_OFFLINE: 'true',
    GOPROXY: 'off',
  };
  for (const key of ['RUSTUP_HOME', 'CARGO_HOME', 'GOPATH', 'GOCACHE', 'GOROOT'] as const) {
    const v = process.env[key];
    if (typeof v === 'string' && v.length > 0 && !v.includes('\0')) env[key] = v;
  }
  return env;
}

function execTestBinary(
  cmd: ResolvedTestCommand,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{
  readonly status: 'passed' | 'failed' | 'timeout';
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly output: string;
}> {
  const started = performance.now();
  return new Promise((resolvePromise) => {
    try {
      execFile(
        cmd.binary,
        [...cmd.args],
        {
          cwd: cmd.cwd,
          env,
          shell: false,
          timeout: timeoutMs,
          maxBuffer: TEST_MAX_BUFFER_BYTES,
          encoding: 'utf8',
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const durationMs = Math.round((performance.now() - started) * 100) / 100;
          const combined =
            `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`.trim();
          if (!error) {
            resolvePromise({ status: 'passed', exitCode: 0, durationMs, output: combined });
            return;
          }
          const e = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string | null;
            code?: number | string;
          };
          const timedOut = Boolean(e.killed || e.signal === 'SIGTERM');
          resolvePromise({
            status: timedOut ? 'timeout' : 'failed',
            exitCode: typeof e.code === 'number' ? e.code : 1,
            durationMs,
            output: combined || error.message,
          });
        },
      );
    } catch (error) {
      resolvePromise({
        status: 'failed',
        exitCode: 1,
        durationMs: Math.round((performance.now() - started) * 100) / 100,
        output: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

/**
 * Executes ONLY proved affected test files via strictly allowlisted local runner binaries
 * (`execFile` only, zero shell interpolation, bounded count/timeout/output).
 */
export async function runProvedTestsSandboxed(
  repoRoot: string,
  provedTestPaths: readonly string[],
  options: {
    readonly maxTests?: number;
    readonly perTestTimeoutMs?: number;
    readonly totalTimeoutMs?: number;
    readonly pathEnv?: string;
    readonly scrubRoots?: readonly string[];
    readonly readFileText?: (relPath: string) => string | undefined;
  } = {},
): Promise<ProvedTestsExecutionSummary> {
  const started = performance.now();
  const maxTests = Math.max(
    1,
    Math.min(MAX_RUN_PROVED_TESTS, options.maxTests ?? MAX_RUN_PROVED_TESTS),
  );
  const perTestTimeoutMs = Math.max(
    1_000,
    Math.min(60_000, options.perTestTimeoutMs ?? PER_TEST_TIMEOUT_MS),
  );
  const totalTimeoutMs = Math.max(
    perTestTimeoutMs,
    Math.min(180_000, options.totalTimeoutMs ?? TOTAL_TEST_TIMEOUT_MS),
  );
  const scrubRoots = options.scrubRoots ?? [repoRoot];
  const selected = provedTestPaths.slice(0, maxTests);
  const env = buildSanitizedTestEnv(options.pathEnv);

  const results: ProvedTestExecutionEntry[] = [];
  let ran = 0;
  let passed = 0;
  let failed = 0;
  let skipped = Math.max(0, provedTestPaths.length - selected.length);

  for (const relPath of selected) {
    const elapsedSoFar = performance.now() - started;
    if (elapsedSoFar >= totalTimeoutMs) {
      skipped++;
      results.push({
        path: relPath,
        runner: 'none',
        status: 'skipped',
        durationMs: 0,
        exitCode: null,
        outputSnippet: 'Skipped after reaching total verification test time budget.',
      });
      continue;
    }

    const resolved = resolveAllowlistedTestCommand(repoRoot, relPath, {
      testFileText: options.readFileText?.(relPath),
      pathEnv: options.pathEnv,
    });
    if (!resolved.ok) {
      const status = resolved.reason === 'runner-unavailable' ? 'unavailable' : 'skipped';
      skipped++;
      results.push({
        path: resolved.relPath,
        runner: 'none',
        status,
        durationMs: 0,
        exitCode: null,
        outputSnippet: scrubText(resolved.detail, scrubRoots, MAX_TEST_OUTPUT_SNIPPET),
      });
      continue;
    }

    const remainingMs = Math.max(1_000, Math.floor(totalTimeoutMs - elapsedSoFar));
    const outcome = await execTestBinary(resolved, env, Math.min(perTestTimeoutMs, remainingMs));
    ran++;
    if (outcome.status === 'passed') passed++;
    else failed++;

    results.push({
      path: resolved.relPath,
      runner: resolved.runner,
      status: outcome.status,
      durationMs: outcome.durationMs,
      exitCode: outcome.exitCode,
      ...(outcome.status !== 'passed' && outcome.output
        ? {
            outputSnippet: scrubText(outcome.output, scrubRoots, MAX_TEST_OUTPUT_SNIPPET),
          }
        : {}),
    });
  }

  return {
    executed: true,
    totalSelected: provedTestPaths.length,
    ran,
    passed,
    failed,
    skipped,
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    results,
  };
}

/**
 * Runs `salidium verify [PATH] [--base=REF] [--head=REF] [--patch=FILE] [--run-tests]
 * [--fail-on-invariant] [--fail-on-dataflow] [--fail-on-risk=medium|high] [--precise] [--json]`.
 */
export async function runVerifyCommand(
  argv: readonly string[],
  options: EngineCliOptions = {},
): Promise<number> {
  const started = performance.now();
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const io: EngineCliIo = options.io ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  const json = Boolean(options.json || argv.includes('--json'));
  const pos = positionalVerifyArgs(argv);
  const target = pos[1] ? resolve(cwd, pos[1]) : cwd;

  const baseRef = getFlagValue(argv, '--base');
  const headRef = getFlagValue(argv, '--head');
  const patchFlag = parseRequiredValueFlag(argv, '--patch');
  if (patchFlag.present && 'error' in patchFlag) {
    if (json) io.out(`${JSON.stringify({ ok: false, error: patchFlag.error }, null, 2)}\n`);
    else io.err(`${patchFlag.error}\n`);
    return 2;
  }
  const patchArg = patchFlag.present ? patchFlag.value : undefined;
  const runTests = argv.includes('--run-tests');
  const failOnInvariant = argv.includes('--fail-on-invariant');
  const failOnDataflow = argv.includes('--fail-on-dataflow');
  const riskFlag = parseRequiredValueFlag(argv, '--fail-on-risk');
  if (riskFlag.present && 'error' in riskFlag) {
    if (json) io.out(`${JSON.stringify({ ok: false, error: riskFlag.error }, null, 2)}\n`);
    else io.err(`${riskFlag.error}\n`);
    return 2;
  }
  const rawFailOnRisk = riskFlag.present ? riskFlag.value.toLowerCase() : undefined;
  const precise = argv.includes('--precise');
  const customInvariantsPath = getFlagValue(argv, '--invariants');
  const envSession =
    process.env.SALIDIUM_SESSION_ID ??
    process.env.CLAUDE_SESSION_ID ??
    process.env.CODEX_SESSION_ID;
  const namedSession = getFlagValue(argv, '--session');
  let sessionFlag =
    namedSession ??
    (typeof envSession === 'string' && SAFE_SESSION_ID_RE.test(envSession.trim())
      ? envSession.trim()
      : undefined);
  const tzFlag = parseRequiredValueFlag(argv, '--trust-zone');
  if (tzFlag.present && 'error' in tzFlag) {
    if (json) io.out(`${JSON.stringify({ ok: false, error: tzFlag.error }, null, 2)}\n`);
    else io.err(`${tzFlag.error}\n`);
    return 2;
  }
  const trustZoneRaw = tzFlag.present ? tzFlag.value : undefined;
  const workspaceIdRaw = getFlagValue(argv, '--workspace-id') ?? 'default';

  let failOnRisk: 'medium' | 'high' | null = null;
  if (rawFailOnRisk !== undefined) {
    if (rawFailOnRisk !== 'medium' && rawFailOnRisk !== 'high') {
      const msg = `Invalid --fail-on-risk value "${rawFailOnRisk}". Expected medium or high.`;
      if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
      else io.err(`${msg}\n`);
      return 2;
    }
    failOnRisk = rawFailOnRisk;
  }

  if (patchArg && runTests) {
    const msg =
      '--run-tests cannot be combined with --patch (patch evaluation is strictly read-only in memory).';
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return 2;
  }

  if ((baseRef !== undefined || headRef !== undefined) && runTests) {
    const msg =
      '--run-tests cannot be combined with --base or --head (commit-range verification inspects committed snapshots, not the working tree).';
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return 2;
  }

  if (sessionFlag && !SAFE_SESSION_ID_RE.test(sessionFlag)) {
    const msg = 'Invalid --session identifier.';
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return 2;
  }

  const { db } = daemonPaths(home);
  if (namedSession && existsSync(db)) {
    const pick = sessionInStore(db, namedSession);
    // An agent may name the session it is in before Salidium has read anything of it, so what fits
    // no id stays as it is.
    if (pick !== undefined && pick.kind !== 'none' && pick.by !== 'words') {
      if (pick.kind === 'several') {
        const msg = sessionNotPicked(namedSession, pick).trimEnd();
        if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
        else io.err(`${msg}\n`);
        return 2;
      }
      sessionFlag = pick.session.id;
    }
  }

  let trustZone: TrustZone = 'personal';
  if (trustZoneRaw !== undefined) {
    const parsed = parseTrustZone(trustZoneRaw);
    if (!parsed) {
      const msg = 'Invalid --trust-zone: expected "personal", "oss-reference", or "client:<slug>".';
      if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
      else io.err(`${msg}\n`);
      return 2;
    }
    trustZone = parsed;
  }
  const prefixes: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] ?? '';
    if (tok.startsWith('--prefix=')) {
      const v = tok.slice('--prefix='.length);
      if (v) prefixes.push(v);
    } else if (tok === '--prefix') {
      const next = argv[i + 1];
      if (next) prefixes.push(next);
    }
  }

  const ctx = await loadRepoContext(target, home, {
    includeWorkingTree: !patchArg && !baseRef && !headRef,
    prefixes,
    precise,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
  });

  try {
    const customInvariants: InvariantRule[] = customInvariantsPath
      ? loadCustomInvariantsFile(resolve(cwd, customInvariantsPath))
      : [];

    let mode: VerifyReport['mode'] = 'working-tree';
    let review: ChangeReviewReport | undefined;
    let patchCheck: PatchCheckReport | undefined;
    let dataflowFindings: readonly DataflowFinding[] = [];
    let affectedTests: AffectedTestsReport;
    let riskLevel: 'low' | 'medium' | 'high' = 'low';
    let blastRadiusScore = 0;
    let changedFilesCount = 0;
    let changedFilePaths: string[] = [];
    let invariantViolations = 0;

    if (patchArg) {
      mode = 'patch';
      const patchText =
        patchArg === '-'
          ? readFileSync(0, 'utf8').slice(0, MAX_PATCH_FILE_BYTES)
          : readRegularUtf8Bounded(resolve(cwd, patchArg), MAX_PATCH_FILE_BYTES);

      patchCheck = evaluateProposedPatch({
        sourceId: ctx.sourceId,
        patch: patchText,
        baseSnapshot: ctx.baseSnapshot,
        workingTree: ctx.overlay,
        baseSymbols: ctx.symbols,
        basePrecise: ctx.basePrecise,
        invariants: customInvariants,
        prefixes,
      });

      const patchChangedPaths = patchCheck.appliedFiles.map((f) => f.path);
      affectedTests =
        patchCheck.affectedTests ??
        selectAffectedTests({
          sourceId: ctx.sourceId,
          baseSnapshot: ctx.baseSnapshot,
          afterSymbols: ctx.symbols,
          afterPrecise: ctx.basePrecise,
          afterLinks: ctx.sourceLinks,
          changedPaths: patchChangedPaths,
          prefixes,
        });

      review = patchCheck.review;
      dataflowFindings = patchCheck.review?.dataflowFindings ?? [];
      riskLevel = patchCheck.review?.summary.riskLevel ?? 'low';
      blastRadiusScore = patchCheck.review?.summary.blastRadiusScore ?? 0;
      changedFilesCount = patchCheck.appliedFiles.length;
      changedFilePaths = patchChangedPaths;
      invariantViolations = patchCheck.review?.summary.invariantViolationsCount ?? 0;
    } else {
      const sessions = loadSessionActivityForRepo(home, ctx.repoRoot);
      review = analyzeChangeReview({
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
        ...(ctx.baseRef ? { baseRef: ctx.baseRef } : {}),
        ...(ctx.headRef ? { headRef: ctx.headRef } : {}),
        invariants: customInvariants,
        sessions,
        prefixes,
      });
      mode = review.diffKind;
      dataflowFindings = review.dataflowFindings ?? [];
      riskLevel = review.summary.riskLevel;
      blastRadiusScore = review.summary.blastRadiusScore;
      changedFilesCount = review.summary.changedFiles;
      changedFilePaths = review.changedFiles.map((f) => f.path);
      invariantViolations = review.summary.invariantViolationsCount;

      affectedTests = selectAffectedTests({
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
      });
    }

    let testExecution: ProvedTestsExecutionSummary | undefined;
    let verificationStatus: SessionVerificationStatus = 'unverified';
    let attribution: VerifyReport['attribution'];

    if (runTests) {
      const provedPaths = affectedTests.provedTests.map((t) => t.path);
      testExecution = await runProvedTestsSandboxed(ctx.repoRoot, provedPaths, {
        scrubRoots: ctx.scrubRoots,
        readFileText: (rel) => ctx.activeSnapshot.read(rel)?.text,
      });
      if (testExecution.failed > 0) {
        verificationStatus = 'failed';
      } else if (testExecution.ran > 0) {
        verificationStatus = 'passed';
      } else {
        verificationStatus = 'skipped';
      }

      const dirs = engineDataDirs(home);
      const driftStore = ArchitectureDriftStore.open(dirs.driftDir);
      try {
        const correlatedSession =
          sessionFlag ??
          review?.sessionCorrelations[0]?.sessionId ??
          `verify-${ctx.activeSnapshot.commit.slice(0, 12)}`;
        const verifiedRecords: VerifiedTestRunRecord[] = testExecution.results.map((r) => ({
          path: r.path,
          runner: r.runner,
          status: r.status,
          durationMs: r.durationMs,
        }));
        driftStore.recordVerificationOutcome(
          {
            trustZone,
            workspaceId: workspaceIdRaw,
            sourceId: ctx.sourceId,
          },
          {
            sessionId: correlatedSession,
            provider: sessionFlag ? 'agent' : 'verify',
            title: `Verification (${ctx.displayLabel})`,
            commit: ctx.activeSnapshot.commit,
            verificationStatus,
            testsPassed: testExecution.passed,
            testsFailed: testExecution.failed,
            testsExecuted: verifiedRecords,
            riskLevel,
            invariantViolations,
            dataflowFindings: dataflowFindings.length,
            changedFiles: changedFilePaths,
          },
        );
        attribution = {
          recorded: true,
          sessionId: correlatedSession,
          verificationStatus,
        };
      } finally {
        driftStore.close();
      }
    } else if (sessionFlag) {
      const dirs = engineDataDirs(home);
      const driftStore = ArchitectureDriftStore.open(dirs.driftDir);
      try {
        const staticStatus: SessionVerificationStatus =
          invariantViolations === 0 && dataflowFindings.length === 0 ? 'passed' : 'failed';
        verificationStatus = staticStatus;
        driftStore.recordVerificationOutcome(
          {
            trustZone,
            workspaceId: workspaceIdRaw,
            sourceId: ctx.sourceId,
          },
          {
            sessionId: sessionFlag,
            provider: 'agent',
            title: `PostToolUse Verify (${ctx.displayLabel})`,
            commit: ctx.activeSnapshot.commit,
            verificationStatus: staticStatus,
            testsPassed: 0,
            testsFailed: 0,
            testsExecuted: [],
            riskLevel,
            invariantViolations,
            dataflowFindings: dataflowFindings.length,
            changedFiles: changedFilePaths,
          },
        );
        attribution = {
          recorded: true,
          sessionId: sessionFlag,
          verificationStatus: staticStatus,
        };
      } finally {
        driftStore.close();
      }
    }

    const invariantGatePassed = !failOnInvariant || invariantViolations === 0;
    const dataflowGatePassed = !failOnDataflow || dataflowFindings.length === 0;
    const riskGatePassed =
      failOnRisk === 'high'
        ? riskLevel !== 'high'
        : failOnRisk === 'medium'
          ? riskLevel === 'low'
          : true;
    const testsGatePassed = !runTests || (testExecution?.failed ?? 0) === 0;
    const patchRejected = Boolean(patchCheck && !patchCheck.ok);
    const ok =
      !patchRejected &&
      invariantGatePassed &&
      dataflowGatePassed &&
      riskGatePassed &&
      testsGatePassed;

    const report: VerifyReport = {
      ok,
      mode,
      repo: ctx.displayLabel,
      commit: ctx.activeSnapshot.commit,
      riskLevel,
      blastRadiusScore,
      gates: {
        failOnInvariant,
        failOnDataflow,
        failOnRisk,
        runTests,
        invariantGatePassed,
        dataflowGatePassed,
        riskGatePassed,
        testsGatePassed,
      },
      summary: {
        changedFiles: changedFilesCount,
        invariantViolations,
        dataflowFindings: dataflowFindings.length,
        highDataflowFindings: dataflowFindings.filter((f) => f.severity === 'high').length,
        provedTestsCount: affectedTests.provedTests.length,
        heuristicTestsCount: affectedTests.heuristicTests.length,
        uncoveredEntrypointsCount: affectedTests.uncoveredEntrypoints.length,
        verificationStatus,
      },
      ...(review ? { review } : {}),
      ...(patchCheck ? { patchCheck } : {}),
      dataflowFindings,
      affectedTests,
      ...(testExecution ? { testExecution } : {}),
      ...(attribution ? { attribution } : {}),
      elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    };

    if (json) {
      io.out(`${JSON.stringify(scrubPayload(report, ctx.scrubRoots), null, 2)}\n`);
      return ok ? 0 : 1;
    }

    io.out(
      `Verify: ${ctx.displayLabel} [${mode}] | Status: ${ok ? 'PASS' : 'FAIL'} | Risk: ${riskLevel.toUpperCase()} (score ${blastRadiusScore})\n`,
    );
    io.out(
      `  Changed files: ${changedFilesCount} | Invariant violations: ${invariantViolations} | Dataflow findings: ${dataflowFindings.length} | Proved tests: ${affectedTests.provedTests.length} | Heuristic tests: ${affectedTests.heuristicTests.length} | Uncovered entrypoints: ${affectedTests.uncoveredEntrypoints.length}\n`,
    );
    const violations =
      review?.invariantReport?.violations ?? patchCheck?.review?.invariantReport?.violations ?? [];
    if (violations.length > 0) {
      io.out('  Invariant violations:\n');
      for (const v of violations.slice(0, 12)) {
        const loc = v.evidence[0];
        const locStr = loc
          ? ` (${loc.startLine === loc.endLine ? `${loc.path}:${loc.startLine}` : `${loc.path}:${loc.startLine}-${loc.endLine}`})`
          : '';
        io.out(`    [${v.severity.toUpperCase()}] ${v.ruleId}: ${v.message}${locStr}\n`);
      }
    }
    if (testExecution) {
      io.out(
        `  Executed proved tests: ${testExecution.passed} passed, ${testExecution.failed} failed, ${testExecution.skipped} skipped (${testExecution.elapsedMs} ms)\n`,
      );
      for (const r of testExecution.results) {
        io.out(`    [${r.status.toUpperCase()}] ${r.path} (${r.runner}, ${r.durationMs} ms)\n`);
      }
    } else if (affectedTests.suggestedCommand) {
      io.out(`  Suggested minimal test command: ${affectedTests.suggestedCommand}\n`);
    }
    if (attribution?.recorded) {
      io.out(
        `  Recorded verification outcome (${attribution.verificationStatus}) on session ${attribution.sessionId}.\n`,
      );
    }
    return ok ? 0 : 1;
  } finally {
    ctx.dispose();
  }
}
