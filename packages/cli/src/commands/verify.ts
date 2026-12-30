/**
 * Unified closed-loop verification pipeline (`salidium verify`).
 *
 * Combines:
 * - `ChangeReview` (or in-memory `evaluateProposedPatch` when `--patch=FILE` is supplied)
 * - `InvariantRegistry` verification
 * - the search for data flows (`analyzeBoundaryDataflow`)
 * - `AffectedTests` minimal proved vs heuristic selection
 * - Optional explicit `--run-tests` execution of ONLY `provedTests` via strictly allowlisted
 *   local test runner binaries (`vitest`, `node --test`, `cargo test`, `pytest`, `go test`)
 *   using `execFile` ONLY (`shell: false`, zero shell interpolation, never executing untrusted
 *   `package.json` scripts automatically), with pass/fail attribution persisted to
 *   `session_attributions` in `drift.db`.
 *
 * It says PASS only for what it looked at: an edit, a rule or a test that was left out is INCOMPLETE.
 */
import { execFile } from 'node:child_process';
import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { daemonPaths, SqliteStore } from '@salidium/daemon';
import {
  type AffectedTestsReport,
  ArchitectureDriftStore,
  analyzeChangeReview,
  type ChangeReviewReport,
  type DataflowFinding,
  evaluateProposedPatch,
  GATE_EXIT_CODES,
  type GateStatus,
  gateStatus,
  holdsNoCode,
  type InvariantRule,
  mayHoldCode,
  type NotRead,
  notReadList,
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
  cleanPrefixes,
  dataFlowLines,
  engineDataDirs,
  formatLoc,
  indexFields,
  loadCustomInvariantsFile,
  loadRepoContext,
  loadSessionActivityForRepo,
  notReadLines,
  notSearchedLines,
  type PreciseTelemetry,
  rulesNotSeenBut,
  sayPreciseNotes,
  scrubPayload,
} from './engineRuntime.ts';
import { wrongGateFlag } from './gateFlags.ts';
import { salidiumHome } from './shared.ts';
import { cargoTestArgs, goTests, holdsTests, readTestOutcome } from './testOutcome.ts';

export type AllowlistedTestRunner = 'vitest' | 'node' | 'cargo' | 'pytest' | 'go';

export const ALLOWLISTED_TEST_RUNNERS: ReadonlySet<AllowlistedTestRunner> = new Set([
  'vitest',
  'node',
  'cargo',
  'pytest',
  'go',
]);

const MAX_RUN_PROVED_TESTS = 100;
const PER_TEST_TIMEOUT_MS = 30_000;
const TOTAL_TEST_TIMEOUT_MS = 120_000;
const TEST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_PATCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TEST_OUTPUT_SNIPPET = 400;
const MAX_FAILED_NAMES = 5;

const SAFE_PATH_CHAR_RE = /^[A-Za-z0-9._/@+\-[\]]+$/;
const SHELL_META_RE = /[;&|`$<>()\\!\r\n\0]/;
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
  /** The tests in the file that failed, by the names the runner gives them. */
  readonly failedTests?: readonly string[];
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
  /** Selected tests that did not run. The gate does not pass with one of them. */
  readonly notRun: readonly NotRead[];
}

export interface VerifyReport {
  /** Whether `status` is `pass`. */
  readonly ok: boolean;
  /** `incomplete`: no gate failed, and a file that may hold code was not looked at to the end. */
  readonly status: GateStatus;
  readonly notRead: readonly NotRead[];
  readonly mode: 'working-tree' | 'commit-range' | 'patch';
  readonly repo: string;
  readonly commit: string;
  readonly precise?: PreciseTelemetry;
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

const VITEST_CONFIG = ['ts', 'mts', 'js', 'mjs', 'cts', 'cjs'];

/** Where vitest starts: beside the settings that hold for the file, and the root's come first. */
function vitestDirOf(realRoot: string, relTestPath: string): string {
  const has = (dir: string, name: string): boolean =>
    VITEST_CONFIG.some((ext) => existsSync(join(dir, `${name}.config.${ext}`)));
  if (has(realRoot, 'vitest')) return realRoot;
  for (let dir = dirname(join(realRoot, relTestPath)); dir !== realRoot; dir = dirname(dir)) {
    if (!dir.startsWith(`${realRoot}/`)) break;
    if (has(dir, 'vitest') || has(dir, 'vite')) return dir;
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
      const vitestDir = vitestDirOf(realRoot, cleanRel);
      return {
        ok: true,
        runner: 'vitest',
        binary: vitestBin,
        // Vitest does not read what stands behind `--`, and the path cannot begin with a dash here.
        args: ['run', relative(vitestDir, absPath)],
        cwd: vitestDir,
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

  // 2. Python tests -> `pytest -rfE -- <relPath>`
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
      args: ['-rfE', '--', cleanRel],
      cwd: realRoot,
      relPath: cleanRel,
    };
  }

  // 3. Go tests -> `go test -v -run '^(?:TestA|TestB)$' ./<dir>` inside the nearest go.mod dir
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
    const moduleDir = findNearestDirWithFile(realRoot, cleanRel, 'go.mod');
    const text = options.testFileText ?? readRegularUtf8Bounded(absPath, 1024 * 1024);
    return {
      ok: true,
      runner: 'go',
      binary: goBin,
      args: [
        'test',
        '-v',
        '-run',
        `^(?:${goTests(text).join('|')})$`,
        `./${relative(moduleDir, dirname(absPath))}`,
      ],
      cwd: moduleDir,
      relPath: cleanRel,
    };
  }

  // 4. Rust tests -> `cargo test --test <name>` or `cargo test <module>::` inside nearest Cargo.toml dir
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
    const crateDir = findNearestDirWithFile(realRoot, cleanRel, 'Cargo.toml');
    let args: string[] | null = null;
    try {
      args = cargoTestArgs(
        relative(crateDir, absPath),
        readRegularUtf8Bounded(join(crateDir, 'Cargo.toml'), 256 * 1024),
        (path) => existsSync(join(crateDir, path)),
      );
    } catch {
      // Without a manifest there is no crate.
    }
    if (!args) {
      return {
        ok: false,
        reason: 'invalid-path',
        detail: 'No test target of the crate holds this file.',
        relPath: cleanRel,
      };
    }
    return { ok: true, runner: 'cargo', binary: cargoBin, args, cwd: crateDir, relPath: cleanRel };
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
  extraArgs: readonly string[] = [],
): Promise<{
  readonly status: 'passed' | 'failed' | 'timeout' | 'unavailable';
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly output: string;
}> {
  const started = performance.now();
  return new Promise((resolvePromise) => {
    try {
      execFile(
        cmd.binary,
        [...cmd.args, ...extraArgs],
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
          const e = error as {
            killed?: boolean;
            signal?: string | null;
            code?: number | string | null;
          };
          if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            const output = 'The runner printed more than can be read, and was stopped.';
            resolvePromise({ status: 'unavailable', exitCode: null, durationMs, output });
            return;
          }
          const timedOut = Boolean(e.killed || e.signal === 'SIGTERM');
          // The program could not be started: it is gone, may not run, or needs one that is not there.
          const notStarted =
            e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 126 || e.code === 127;
          resolvePromise({
            status: timedOut ? 'timeout' : notStarted ? 'unavailable' : 'failed',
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
  const env = buildSanitizedTestEnv(options.pathEnv);
  const budget = `the ${Math.round(totalTimeoutMs / 1000)} seconds for all tests were used up`;

  const results: ProvedTestExecutionEntry[] = [];
  const notRun: NotRead[] = [];
  const snippet = (text: string) => scrubText(text, scrubRoots, MAX_TEST_OUTPUT_SNIPPET);
  /** `why` stands behind the path in a list, so it has no capital letter and no full stop. */
  const skip = (
    path: string,
    status: 'skipped' | 'unavailable',
    why: string,
    more: Partial<ProvedTestExecutionEntry> = {},
  ): void => {
    const outputSnippet = snippet(`${why[0]?.toUpperCase()}${why.slice(1)}.`);
    const nothing = { runner: 'none', durationMs: 0, exitCode: null };
    results.push({ path, status, ...nothing, ...more, outputSnippet });
    notRun.push({ path, reason: `this test is affected and did not run: ${snippet(why)}` });
  };

  for (const [index, relPath] of provedTestPaths.entries()) {
    if (index >= maxTests) {
      skip(relPath, 'skipped', `one call runs at most ${maxTests} test files`);
      continue;
    }
    const elapsedSoFar = performance.now() - started;
    if (elapsedSoFar >= totalTimeoutMs) {
      skip(relPath, 'skipped', budget);
      continue;
    }

    const text = options.readFileText?.(relPath);
    if (text !== undefined && !holdsTests(relPath, text)) {
      const outputSnippet = 'This file holds no test of its own.';
      const nothing = { runner: 'none', durationMs: 0, exitCode: null };
      results.push({ path: relPath, status: 'skipped', ...nothing, outputSnippet });
      continue;
    }

    const resolved = resolveAllowlistedTestCommand(repoRoot, relPath, {
      testFileText: text,
      pathEnv: options.pathEnv,
    });
    if (!resolved.ok) {
      const status = resolved.reason === 'runner-unavailable' ? 'unavailable' : 'skipped';
      const detail = resolved.detail.replace(/\.$/, '');
      skip(resolved.relPath, status, `${detail[0]?.toLowerCase()}${detail.slice(1)}`);
      continue;
    }

    const remainingMs = Math.max(1_000, Math.floor(totalTimeoutMs - elapsedSoFar));
    // Only vitest needs a file for what it found: its settings can name another place for its output.
    const reportDir =
      resolved.runner === 'vitest' ? mkdtempSync(join(tmpdir(), 'salidium-test-')) : null;
    let run: Awaited<ReturnType<typeof execTestBinary>>;
    let report = '';
    try {
      const reportFile = reportDir ? join(reportDir, 'report.json') : null;
      run = await execTestBinary(
        resolved,
        env,
        Math.min(perTestTimeoutMs, remainingMs),
        reportFile ? ['--reporter=json', `--outputFile=${reportFile}`] : [],
      );
      if (reportFile && existsSync(reportFile)) {
        report = readRegularUtf8Bounded(reportFile, TEST_MAX_BUFFER_BYTES);
      }
    } finally {
      if (reportDir) rmSync(reportDir, { recursive: true, force: true });
    }

    const { runner } = resolved;
    const ended = { runner, durationMs: run.durationMs, exitCode: run.exitCode };
    if (run.status === 'unavailable') {
      skip(relPath, 'unavailable', `${runner} could not be started`, ended);
      continue;
    }
    if (run.status === 'timeout' && remainingMs < perTestTimeoutMs) {
      skip(relPath, 'skipped', budget, ended);
      continue;
    }
    const file = join(realpathSync.native(repoRoot), relPath);
    const said = readTestOutcome(runner, run.output, run.exitCode ?? 1, { report, file, text });
    // A test that is expected to fail is printed like one that failed. The exit code knows better.
    const failures = run.status === 'passed' ? [] : said.failed;
    const failedTests = failures
      .slice(0, MAX_FAILED_NAMES)
      .map((n) => scrubText(n, scrubRoots, 200));
    const broken =
      run.status !== 'passed' && !(said.ran !== null && failures.length === 0 && said.elsewhere);
    if (run.status !== 'timeout' && failures.length === 0) {
      // No test, or a runner that does not say so. Ending with 0 is no proof that one ran.
      if (said.ran === 0 || (said.ran === null && !broken)) {
        const none = said.ran === 0 ? 'ran no test of this file' : 'did not say that a test ran';
        skip(relPath, 'skipped', `${runner} ${none}`, ended);
        continue;
      }
      if (!broken) {
        results.push({ path: relPath, status: 'passed', ...ended, exitCode: 0 });
        continue;
      }
    }
    const why = said.why ?? run.output;
    results.push({
      path: relPath,
      status: run.status === 'timeout' ? 'timeout' : 'failed',
      ...ended,
      ...(failedTests.length > 0 ? { failedTests } : {}),
      ...(why ? { outputSnippet: snippet(why) } : {}),
    });
  }

  const count = (...status: ProvedTestExecutionEntry['status'][]) =>
    results.filter((r) => status.includes(r.status)).length;
  const passed = count('passed');
  const failed = count('failed', 'timeout');
  return {
    executed: true,
    totalSelected: provedTestPaths.length,
    ran: passed + failed,
    passed,
    failed,
    skipped: count('skipped', 'unavailable'),
    elapsedMs: Math.round((performance.now() - started) * 100) / 100,
    results,
    notRun,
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
  const wrong = wrongGateFlag('verify', argv);
  if (wrong !== undefined) {
    if (json) io.out(`${JSON.stringify({ ok: false, error: wrong }, null, 2)}\n`);
    else io.err(`${wrong}\n`);
    return 2;
  }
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
  const prefixes =
    cleanPrefixes(
      argv.flatMap((token, i) => {
        if (token === '--prefix') return [argv[i + 1] ?? ''];
        return token.startsWith('--prefix=') ? [token.slice('--prefix='.length)] : [];
      }),
    ) ?? [];

  const ctx = await loadRepoContext(target, home, {
    includeWorkingTree: !patchArg && !baseRef && !headRef,
    gate: true,
    prefixes,
    precise,
    ...(baseRef ? { baseRef } : {}),
    ...(headRef ? { headRef } : {}),
  });

  try {
    const customInvariants: InvariantRule[] = customInvariantsPath
      ? loadCustomInvariantsFile(resolve(cwd, customInvariantsPath))
      : [];
    const rulesNotSeen = rulesNotSeenBut(
      ctx,
      customInvariantsPath ? resolve(cwd, customInvariantsPath) : undefined,
    );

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
        rulesNotSeen,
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
      const sessions = loadSessionActivityForRepo(home, ctx.repoRoot);
      review = analyzeChangeReview({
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
        ...(ctx.baseRef ? { baseRef: ctx.baseRef } : {}),
        ...(ctx.headRef ? { headRef: ctx.headRef } : {}),
        invariants: customInvariants,
        rulesNotSeen,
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
    }

    // The review lists the first flows only, and counts all of them.
    const dataflowCount = review?.summary.dataflowFindingsCount ?? dataflowFindings.length;
    const unread: NotRead[] = [...(patchCheck?.notRead ?? []), ...(review?.notRead ?? [])];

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
      } else if (testExecution.ran === 0) {
        verificationStatus = 'skipped';
      } else {
        // An edit that was not looked at may need other tests than those that ran.
        const all = testExecution.notRun.length === 0 && !unread.some(mayHoldCode);
        verificationStatus = all ? 'passed' : 'unverified';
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
            dataflowFindings: dataflowCount,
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
        // "Passed" is said of tests, and none ran here.
        const staticStatus: SessionVerificationStatus =
          invariantViolations === 0 && dataflowFindings.length === 0 ? 'unverified' : 'failed';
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
            dataflowFindings: dataflowCount,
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
    const notSearched = (review ?? patchCheck?.review)?.dataflowNotRead ?? [];
    if (failOnDataflow) unread.push(...notSearched);
    if (testExecution) {
      unread.push(...testExecution.notRun);
      const byName = affectedTests.heuristicTests.length;
      const linked = byName > 0 || (review?.blastRadius.impactedFiles.length ?? 0) > 0;
      const sameCode = new Set(
        review?.changedFiles.flatMap((f) => (f.sameCode ? [f.path] : [])) ?? [],
      );
      const code = changedFilePaths.some(
        (path) =>
          mayHoldCode({ path, reason: '' }) &&
          (linked ||
            !(
              sameCode.has(path) ||
              holdsNoCode(
                path,
                ctx.baseSnapshot.read(path)?.text,
                ctx.activeSnapshot.read(path)?.text,
              )
            )),
      );
      if (testExecution.ran === 0 && testExecution.notRun.length === 0 && code) {
        unread.push({
          path: null,
          reason: `no test ran: none was found that covers this change${byName > 0 ? ` for certain, and ${byName} that may cover it did not run` : ''}`,
        });
      }
    }
    // A patch that check_patch blocks fails here too, whatever gates were asked for.
    const patchRejected = patchCheck !== undefined && patchCheck.verdict === 'block';
    const broken =
      patchRejected ||
      !invariantGatePassed ||
      !dataflowGatePassed ||
      !riskGatePassed ||
      !testsGatePassed;
    const status = gateStatus(broken, unread);
    const notRead = notReadList(unread);

    const report: VerifyReport = {
      ok: status === 'pass',
      status,
      notRead,
      mode,
      repo: ctx.displayLabel,
      commit: ctx.activeSnapshot.commit,
      ...indexFields(ctx),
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
        dataflowFindings: dataflowCount,
        highDataflowFindings: review?.summary.highDataflowFindingsCount ?? 0,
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
      return GATE_EXIT_CODES[status];
    }

    io.out(
      `Verify: ${ctx.displayLabel} [${mode}] | Status: ${status.toUpperCase()} | Risk: ${riskLevel.toUpperCase()} (score ${blastRadiusScore})\n`,
    );
    const brokenRules = (review ?? patchCheck?.review)?.invariantReport?.failed ?? 0;
    if (brokenRules > 0 && !failOnInvariant)
      io.out(
        `  ${brokenRules} ${brokenRules === 1 ? 'rule is' : 'rules are'} broken, and no gate on rules was asked for (--fail-on-invariant).\n`,
      );
    io.out(
      `  Changed files: ${changedFilesCount} | Invariant violations: ${invariantViolations} | Dataflow findings: ${dataflowCount} | Proved tests: ${affectedTests.provedTests.length} | Heuristic tests: ${affectedTests.heuristicTests.length} | Uncovered entrypoints: ${affectedTests.uncoveredEntrypoints.length}\n`,
    );
    const { riskReasons = [] } = review?.summary ?? {};
    if (riskReasons.length > 0) io.out(`  Risk is high: ${riskReasons.join(', ')}.\n`);
    for (const reason of patchCheck?.reasons ?? []) io.out(`  Patch: ${reason}\n`);
    io.out(notReadLines(notRead, ctx.scrubRoots));
    const rulesChange = review?.invariantReport?.rulesChange;
    if (rulesChange) io.out(`  Rules: ${rulesChange.text}\n`);
    for (const note of (review ?? patchCheck?.review)?.rulesNotes ?? [])
      io.out(`  Rules: ${note}\n`);
    sayPreciseNotes(io.out, ctx);
    const scope = (review ?? patchCheck?.review)?.summary.dataflowScope;
    if (dataflowCount === 0 && scope) io.out(`  No data flow was found. ${scope}\n`);
    if (!failOnDataflow) io.out(notSearchedLines(notSearched, ctx.scrubRoots));
    const violations =
      review?.invariantReport?.violations ?? patchCheck?.review?.invariantReport?.violations ?? [];
    if (violations.length > 0) {
      io.out('  Invariant violations:\n');
      for (const v of violations.slice(0, 12)) {
        const [loc] = v.evidence;
        io.out(
          `    [${v.severity.toUpperCase()}] ${v.ruleId}: ${v.message}${loc ? ` (${formatLoc(loc)})` : ''}\n`,
        );
      }
      const left = violations.length - 12;
      if (left > 0) io.out(`    ${left} more ${left === 1 ? 'is' : 'are'} not listed.\n`);
    }
    const flows = dataFlowLines(dataflowFindings, dataflowCount);
    if (flows) io.out(`  Data flows:\n${flows.replace(/^/gm, '  ').trimEnd()}\n`);
    if (testExecution) {
      io.out(
        `  Executed proved tests: ${testExecution.passed} passed, ${testExecution.failed} failed, ${testExecution.skipped} skipped (${testExecution.elapsedMs} ms)\n`,
      );
      for (const r of testExecution.results) {
        const said =
          r.failedTests?.join('; ') ??
          (r.status === 'passed' ? '' : (r.outputSnippet?.split('\n')[0] ?? ''));
        io.out(
          `    [${r.status.toUpperCase()}] ${r.path} (${r.runner}, ${r.durationMs} ms)${said ? `: ${said}` : ''}\n`,
        );
      }
    } else if (affectedTests.suggestedCommand) {
      io.out(`  Suggested minimal test command: ${affectedTests.suggestedCommand}\n`);
    }
    if (attribution?.recorded) {
      io.out(
        `  Recorded verification outcome (${attribution.verificationStatus}) on session ${attribution.sessionId}.\n`,
      );
    }
    return GATE_EXIT_CODES[status];
  } finally {
    ctx.dispose();
  }
}
