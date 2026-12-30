/**
 * Local polyglot SCIP index builder (`salidium scip build`).
 *
 * Security invariants:
 * - Strictly allowlisted local indexer binaries (`rust-analyzer`, `scip-python`, `scip-go`,
 *   `scip-typescript`) invoked via `execFile` ONLY (`shell: false`, zero shell interpolation).
 * - Strict language allowlist (`rust|python|go|ts|auto`), strict numeric timeout clamp
 *   (1,000 ms to 300,000 ms), bounded stdout/stderr cap (4 MB), sanitized minimal offline env
 *   (no cloud/API tokens, no proxy vars, `CARGO_NET_OFFLINE=true`, `PIP_NO_INDEX=1`,
 *   `GOPROXY=off`, `NPM_CONFIG_OFFLINE=true`).
 * - Generates output into an isolated `0700` temp directory, validates every byte through
 *   `importScipFileToRepo` (`scip.ts`), and atomically installs `.salidium/index.scip` (`0600`
 *   inside `0700`, refusing symlinks via `O_NOFOLLOW`).
 * - Gracefully reports unavailable local indexers with exact install guidance and zero crashes.
 */
import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { trustedPathEntries } from '@salidium/adapter-kit';
import {
  ensurePrivateDir,
  folderId,
  importScipFileToRepo,
  type ScipImportOutcome,
} from '@salidium/engine';
import { safeRelPath, scrubText } from '@salidium/views';
import { collectScrubRoots, engineDataDirs, resolveVerifiedRepoRoot } from './engineRuntime.ts';

export type ScipBuildLang = 'rust' | 'python' | 'go' | 'ts';
export type ScipBuildLangArg = ScipBuildLang | 'auto';

export const ALLOWED_SCIP_LANGS: ReadonlySet<string> = new Set([
  'rust',
  'python',
  'go',
  'ts',
  'auto',
]);

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_CHARS = 800;

export interface ScipIndexerDescriptor {
  readonly lang: ScipBuildLang;
  readonly binary: string;
  readonly probeArgs: readonly string[];
  readonly installCommand: string;
  readonly docsNote: string;
}

export const SCIP_INDEXERS: Readonly<Record<ScipBuildLang, ScipIndexerDescriptor>> = {
  rust: {
    lang: 'rust',
    binary: 'rust-analyzer',
    probeArgs: ['--version'],
    installCommand: 'rustup component add rust-analyzer',
    docsNote: 'Requires Rust toolchain with rust-analyzer component.',
  },
  python: {
    lang: 'python',
    binary: 'scip-python',
    probeArgs: ['--version'],
    installCommand: 'npm install -g @sourcegraph/scip-python',
    docsNote: 'Requires Node.js and @sourcegraph/scip-python on PATH.',
  },
  go: {
    lang: 'go',
    binary: 'scip-go',
    probeArgs: ['--version'],
    installCommand: 'go install github.com/sourcegraph/scip-go/cmd/scip-go@latest',
    docsNote: 'Requires Go toolchain and scip-go on PATH.',
  },
  ts: {
    lang: 'ts',
    binary: 'scip-typescript',
    probeArgs: ['--version'],
    installCommand: 'npm install -g @sourcegraph/scip-typescript',
    docsNote: 'Requires Node.js and @sourcegraph/scip-typescript on PATH.',
  },
};

export interface ScipBuildOptions {
  readonly repoPath: string;
  readonly home: string;
  readonly lang?: ScipBuildLangArg;
  readonly timeoutMs?: number;
  readonly inRepo?: boolean;
  readonly pathPrefix?: string;
  /** Internal test hook: restrict PATH lookup directories (must be existing directories). */
  readonly searchPathDirs?: readonly string[];
}

export interface DetectedLanguageProject {
  readonly lang: ScipBuildLang;
  /** Relative subdir from repoRoot ('' for repo root, e.g. 'app/src-tauri'). */
  readonly relProjectDir: string;
  readonly marker: string;
}

export interface IndexerGuidance {
  readonly lang: ScipBuildLang;
  readonly binary: string;
  readonly available: boolean;
  readonly version?: string;
  readonly installCommand: string;
  readonly docsNote: string;
}

export interface ScipBuildSuccess {
  readonly ok: true;
  readonly repoId: string;
  readonly language: ScipBuildLang;
  readonly binary: string;
  readonly projectSubdir: string;
  readonly elapsedMs: number;
  readonly installedInRepo: boolean;
  readonly importOutcome: Extract<ScipImportOutcome, { ok: true }>;
}

export interface ScipBuildFailure {
  readonly ok: false;
  readonly repoId?: string;
  readonly reason:
    | 'invalid-arguments'
    | 'invalid-repo'
    | 'no-language-detected'
    | 'indexer-unavailable'
    | 'indexer-timeout'
    | 'indexer-failed'
    | 'no-output-file'
    | 'validation-rejected';
  readonly detail: string;
  readonly language?: ScipBuildLang;
  readonly binary?: string;
  readonly detectedLanguages?: readonly DetectedLanguageProject[];
  readonly guidance?: readonly IndexerGuidance[];
  readonly elapsedMs: number;
}

export type ScipBuildResult = ScipBuildSuccess | ScipBuildFailure;

function isRegularFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isRegularDir(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Inspects a verified repository root (without following symlinks) to detect supported polyglot
 * project roots for SCIP indexing.
 */
export function detectScipProjects(repoRoot: string): DetectedLanguageProject[] {
  const found: DetectedLanguageProject[] = [];
  const seen = new Set<ScipBuildLang>();

  // 1. Rust: root Cargo.toml or common Tauri nested crate (`app/src-tauri`, `src-tauri`).
  const rustCandidates = [
    { rel: '', file: 'Cargo.toml' },
    { rel: 'src-tauri', file: 'src-tauri/Cargo.toml' },
    { rel: 'app/src-tauri', file: 'app/src-tauri/Cargo.toml' },
  ];
  for (const cand of rustCandidates) {
    if (isRegularFile(join(repoRoot, cand.file))) {
      found.push({ lang: 'rust', relProjectDir: cand.rel, marker: cand.file });
      seen.add('rust');
      break;
    }
  }

  // 2. Go: root go.mod
  if (isRegularFile(join(repoRoot, 'go.mod'))) {
    found.push({ lang: 'go', relProjectDir: '', marker: 'go.mod' });
    seen.add('go');
  }

  // 3. Python: pyproject.toml, setup.py, requirements.txt, or top-level/src .py file
  const pyMarkers = ['pyproject.toml', 'setup.py', 'requirements.txt'];
  for (const m of pyMarkers) {
    if (isRegularFile(join(repoRoot, m))) {
      found.push({ lang: 'python', relProjectDir: '', marker: m });
      seen.add('python');
      break;
    }
  }
  if (!seen.has('python')) {
    for (const dirRel of ['', 'src']) {
      const checkDir = dirRel ? join(repoRoot, dirRel) : repoRoot;
      if (!isRegularDir(checkDir)) continue;
      try {
        const entries = readdirSync(checkDir).slice(0, 128);
        const pyFile = entries.find(
          (name) => name.endsWith('.py') && isRegularFile(join(checkDir, name)),
        );
        if (pyFile) {
          found.push({
            lang: 'python',
            relProjectDir: '',
            marker: dirRel ? `${dirRel}/${pyFile}` : pyFile,
          });
          seen.add('python');
          break;
        }
      } catch {
        // Ignore unreadable subdir
      }
    }
  }

  // 4. TypeScript / JavaScript: tsconfig.json or package.json
  if (isRegularFile(join(repoRoot, 'tsconfig.json'))) {
    found.push({ lang: 'ts', relProjectDir: '', marker: 'tsconfig.json' });
    seen.add('ts');
  } else if (isRegularFile(join(repoRoot, 'package.json'))) {
    found.push({ lang: 'ts', relProjectDir: '', marker: 'package.json' });
    seen.add('ts');
  }

  return found;
}

const ownPath = () => process.env.PATH ?? '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin';

function buildSanitizedIndexerEnv(
  tempHome: string,
  repoRoot: string,
  searchPathDirs?: readonly string[],
): NodeJS.ProcessEnv {
  // An indexer finds its own node, go or cargo here too. None of them may come from the project.
  const path = searchPathDirs?.length
    ? searchPathDirs
    : trustedPathEntries({
        environment: { ...process.env, PATH: ownPath() },
        untrustedRoots: [process.cwd(), repoRoot],
        preserveSymlinks: true,
      });

  const env: NodeJS.ProcessEnv = {
    PATH: path.join(':'),
    HOME: tempHome,
    TMPDIR: tempHome,
    LANG: 'C',
    LC_ALL: 'C',
    // Strictly disable network fetches / telemetry / update checks in local indexers.
    CARGO_NET_OFFLINE: 'true',
    PIP_NO_INDEX: '1',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    GOPROXY: 'off',
    GONOSUMDB: '*',
    NPM_CONFIG_OFFLINE: 'true',
    NO_UPDATE_NOTIFIER: '1',
    NO_PROXY: '*',
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
  };

  // Preserve read-only local toolchain roots when already present on host (never tokens/secrets).
  for (const key of ['RUSTUP_HOME', 'CARGO_HOME', 'GOPATH', 'GOCACHE', 'GOROOT'] as const) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0 && !val.includes('\0')) {
      env[key] = val;
    }
  }
  return env;
}

function resolveExecutableOnPath(binary: string, pathEnv: string): string | null {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(binary)) return null;
  const dirs = pathEnv.split(':').filter((d) => d.length > 0 && !d.includes('\0'));
  for (const dir of dirs) {
    const candidate = join(dir, binary);
    try {
      if (!existsSync(candidate)) continue;
      const real = realpathSync.native(candidate);
      const st = lstatSync(real);
      if (st.isFile() && (st.mode & 0o111) !== 0) {
        return candidate;
      }
    } catch {
      // Skip unresolvable entries
    }
  }
  return null;
}

interface ExecOutcome {
  readonly ok: boolean;
  readonly timedOut: boolean;
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runLimited(
  binaryPath: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  },
): Promise<ExecOutcome> {
  return new Promise((resolvePromise) => {
    try {
      execFile(
        binaryPath,
        [...args],
        {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          timeout: options.timeoutMs,
          maxBuffer: MAX_BUFFER_BYTES,
          encoding: 'utf8',
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const outStr = typeof stdout === 'string' ? stdout : '';
          const errStr = typeof stderr === 'string' ? stderr : '';
          if (!error) {
            resolvePromise({ ok: true, timedOut: false, code: 0, stdout: outStr, stderr: errStr });
            return;
          }
          const errObj = error as NodeJS.ErrnoException & {
            killed?: boolean;
            signal?: string | null;
            code?: number | string;
          };
          const timedOut = Boolean(errObj.killed || errObj.signal === 'SIGTERM');
          const code = typeof errObj.code === 'number' ? errObj.code : 1;
          resolvePromise({
            ok: false,
            timedOut,
            code,
            stdout: outStr,
            stderr: errStr || error.message,
          });
        },
      );
    } catch (error) {
      resolvePromise({
        ok: false,
        timedOut: false,
        code: 1,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

async function probeIndexer(
  desc: ScipIndexerDescriptor,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ binaryPath: string | null; guidance: IndexerGuidance }> {
  const binaryPath = resolveExecutableOnPath(desc.binary, env.PATH ?? '');
  if (!binaryPath) {
    return {
      binaryPath: null,
      guidance: {
        lang: desc.lang,
        binary: desc.binary,
        available: false,
        installCommand: desc.installCommand,
        docsNote: desc.docsNote,
      },
    };
  }
  const res = await runLimited(binaryPath, desc.probeArgs, {
    cwd,
    env,
    timeoutMs: PROBE_TIMEOUT_MS,
  });
  if (!res.ok) {
    return {
      binaryPath: null,
      guidance: {
        lang: desc.lang,
        binary: desc.binary,
        available: false,
        installCommand: desc.installCommand,
        docsNote: desc.docsNote,
      },
    };
  }
  const firstLine = (res.stdout || res.stderr).trim().split(/\r?\n/)[0]?.slice(0, 120);
  return {
    binaryPath,
    guidance: {
      lang: desc.lang,
      binary: desc.binary,
      available: true,
      ...(firstLine ? { version: firstLine } : {}),
      installCommand: desc.installCommand,
      docsNote: desc.docsNote,
    },
  };
}

function buildIndexerArgs(
  lang: ScipBuildLang,
  projectDir: string,
  outScipPath: string,
  safeProjectName: string,
): { readonly args: readonly string[]; readonly cwd: string } {
  switch (lang) {
    case 'rust':
      return {
        args: ['scip', projectDir, '--output', outScipPath],
        cwd: projectDir,
      };
    case 'python':
      return {
        args: ['index', projectDir, '--project-name', safeProjectName, '--output', outScipPath],
        cwd: projectDir,
      };
    case 'go':
      return {
        args: ['--output', outScipPath],
        cwd: projectDir,
      };
    case 'ts':
      return {
        args: ['index', '--output', outScipPath],
        cwd: projectDir,
      };
  }
}

/**
 * Builds a polyglot SCIP compiler index for a verified repository using a locally installed
 * allowlisted indexer, validates it through `scip.ts`, and atomically installs it.
 */
export async function buildScipIndexForRepo(options: ScipBuildOptions): Promise<ScipBuildResult> {
  const started = performance.now();
  const elapsed = (): number => Math.round((performance.now() - started) * 100) / 100;

  const langArg = options.lang ?? 'auto';
  if (!ALLOWED_SCIP_LANGS.has(langArg)) {
    return {
      ok: false,
      reason: 'invalid-arguments',
      detail: `Unsupported --lang value "${String(langArg).slice(0, 40)}". Expected rust, python, go, ts, or auto.`,
      elapsedMs: elapsed(),
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    return {
      ok: false,
      reason: 'invalid-arguments',
      detail: `Flag --timeout-ms must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`,
      elapsedMs: elapsed(),
    };
  }

  if (
    typeof options.repoPath !== 'string' ||
    options.repoPath.length === 0 ||
    options.repoPath.includes('\0')
  ) {
    return {
      ok: false,
      reason: 'invalid-arguments',
      detail: 'Repository path is empty or contains invalid characters.',
      elapsedMs: elapsed(),
    };
  }

  if (options.pathPrefix !== undefined) {
    const cleanPrefix = safeRelPath(options.pathPrefix);
    if (!cleanPrefix || cleanPrefix !== options.pathPrefix || cleanPrefix.startsWith('-')) {
      return {
        ok: false,
        reason: 'invalid-arguments',
        detail: 'Invalid --prefix path: must be a safe repository-relative path.',
        elapsedMs: elapsed(),
      };
    }
  }

  const dirs = engineDataDirs(options.home);
  let repoRoot: string;
  try {
    repoRoot = resolveVerifiedRepoRoot(
      resolve(options.repoPath),
      collectScrubRoots(options.home, options.repoPath),
    );
  } catch (error) {
    return {
      ok: false,
      reason: 'invalid-repo',
      detail: error instanceof Error ? error.message : 'Repository verification failed.',
      elapsedMs: elapsed(),
    };
  }

  const scrubRoots = collectScrubRoots(options.home, repoRoot);
  const repoId = folderId(repoRoot);
  const detected = detectScipProjects(repoRoot);

  // Create an isolated 0700 working directory for the indexer's output and temp HOME.
  const tmpBase = join(dirs.baseDir, 'tmp');
  ensurePrivateDir(tmpBase);
  const workDir = mkdtempSync(join(tmpBase, 'scip-build-'));
  chmodSync(workDir, 0o700);
  const isolatedHome = join(workDir, 'home');
  ensurePrivateDir(isolatedHome);

  try {
    const env = buildSanitizedIndexerEnv(isolatedHome, repoRoot, options.searchPathDirs);

    const candidateProjects: DetectedLanguageProject[] =
      langArg === 'auto'
        ? detected
        : [
            detected.find((d) => d.lang === langArg) ?? {
              lang: langArg,
              relProjectDir: '',
              marker: '(explicit --lang)',
            },
          ];

    if (candidateProjects.length === 0) {
      return {
        ok: false,
        repoId,
        reason: 'no-language-detected',
        detail:
          'No supported Rust, Go, Python, or TypeScript project manifest detected. Specify --lang=rust|python|go|ts explicitly.',
        detectedLanguages: [],
        guidance: (Object.values(SCIP_INDEXERS) as ScipIndexerDescriptor[]).map((d) => ({
          lang: d.lang,
          binary: d.binary,
          available: false,
          installCommand: d.installCommand,
          docsNote: d.docsNote,
        })),
        elapsedMs: elapsed(),
      };
    }

    let chosenProject: DetectedLanguageProject | null = null;
    let chosenBinaryPath: string | null = null;
    const guidance: IndexerGuidance[] = [];

    for (const proj of candidateProjects) {
      const desc = SCIP_INDEXERS[proj.lang];
      const probed = await probeIndexer(desc, repoRoot, env);
      guidance.push(probed.guidance);
      if (probed.binaryPath && !chosenProject) {
        chosenProject = proj;
        chosenBinaryPath = probed.binaryPath;
      }
    }

    if (!chosenProject || !chosenBinaryPath) {
      const primary = candidateProjects[0];
      if (!primary) {
        return {
          ok: false,
          repoId,
          reason: 'no-language-detected',
          detail: 'No supported SCIP language project detected.',
          elapsedMs: elapsed(),
        };
      }
      const desc = SCIP_INDEXERS[primary.lang];
      const leftOut = resolveExecutableOnPath(desc.binary, ownPath());
      const refused =
        leftOut && !options.searchPathDirs && !env.PATH?.split(':').includes(dirname(leftOut))
          ? ` ${leftOut} was not started, because the project or another person on this computer could have put it there.`
          : '';
      const installHints = guidance.map((g) => `${g.binary}: ${g.installCommand}`).join('; ');
      return {
        ok: false,
        repoId,
        reason: 'indexer-unavailable',
        language: primary.lang,
        binary: desc.binary,
        detectedLanguages: detected,
        guidance,
        detail: `Local SCIP indexer not available for ${primary.lang} (${desc.binary}).${refused} Install locally with: ${installHints}`,
        elapsedMs: elapsed(),
      };
    }

    const projectDir = chosenProject.relProjectDir
      ? join(repoRoot, chosenProject.relProjectDir)
      : repoRoot;
    // Re-verify projectDir does not escape repoRoot via symlink.
    const realProjectDir = realpathSync.native(projectDir);
    if (realProjectDir !== repoRoot && !realProjectDir.startsWith(`${repoRoot}/`)) {
      return {
        ok: false,
        repoId,
        reason: 'invalid-repo',
        detail: 'Detected project subdirectory escapes the verified repository root.',
        elapsedMs: elapsed(),
      };
    }

    const outScipPath = join(workDir, 'index.scip');
    const rawName = basename(repoRoot).replace(/[^A-Za-z0-9._-]/g, '_');
    const safeProjectName = rawName.length > 0 && !rawName.startsWith('-') ? rawName : 'repo';
    const desc = SCIP_INDEXERS[chosenProject.lang];
    const { args, cwd: execCwd } = buildIndexerArgs(
      chosenProject.lang,
      realProjectDir,
      outScipPath,
      safeProjectName,
    );

    const indexerStartedAt = Date.now();
    const execRes = await runLimited(chosenBinaryPath, args, {
      cwd: execCwd,
      env,
      timeoutMs,
    });

    if (execRes.timedOut) {
      return {
        ok: false,
        repoId,
        reason: 'indexer-timeout',
        language: chosenProject.lang,
        binary: desc.binary,
        detail: `${desc.binary} exceeded the ${timeoutMs} ms time limit.`,
        elapsedMs: elapsed(),
      };
    }

    if (!execRes.ok) {
      const scrubbedErr = scrubText(
        (execRes.stderr || execRes.stdout || 'non-zero exit').trim(),
        [...scrubRoots, workDir, tmpdir()],
        MAX_STDERR_CHARS,
      );
      return {
        ok: false,
        repoId,
        reason: 'indexer-failed',
        language: chosenProject.lang,
        binary: desc.binary,
        detail: `${desc.binary} exited with code ${execRes.code ?? 1}: ${scrubbedErr}`,
        elapsedMs: elapsed(),
      };
    }

    // Verify generated output exists and is a regular non-symlink file before validation.
    let outStat: ReturnType<typeof lstatSync>;
    try {
      outStat = lstatSync(outScipPath);
    } catch {
      return {
        ok: false,
        repoId,
        reason: 'no-output-file',
        language: chosenProject.lang,
        binary: desc.binary,
        detail: `${desc.binary} exited cleanly but did not produce an index.scip file.`,
        elapsedMs: elapsed(),
      };
    }
    if (outStat.isSymbolicLink() || !outStat.isFile()) {
      return {
        ok: false,
        repoId,
        reason: 'validation-rejected',
        language: chosenProject.lang,
        binary: desc.binary,
        detail: 'Generated SCIP output must be a regular file, not a symlink or directory.',
        elapsedMs: elapsed(),
      };
    }

    const effectivePrefix = options.pathPrefix ?? (chosenProject.relProjectDir || undefined);
    const inRepo = options.inRepo !== false;
    const importOutcome = importScipFileToRepo({
      scipPath: outScipPath,
      repoRoot,
      snapshotsRoot: dirs.snapshotsRoot,
      repoId,
      inRepo,
      ...(effectivePrefix ? { pathPrefix: effectivePrefix } : {}),
      startedAt: indexerStartedAt,
    });

    if (!importOutcome.ok) {
      return {
        ok: false,
        repoId,
        reason: 'validation-rejected',
        language: chosenProject.lang,
        binary: desc.binary,
        detail: `Generated SCIP index rejected by validator (${importOutcome.reason}): ${scrubText(importOutcome.detail, [...scrubRoots, workDir], 500)}`,
        elapsedMs: elapsed(),
      };
    }

    return {
      ok: true,
      repoId,
      language: chosenProject.lang,
      binary: desc.binary,
      projectSubdir: chosenProject.relProjectDir,
      elapsedMs: elapsed(),
      installedInRepo: importOutcome.storedInRepo,
      importOutcome,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
