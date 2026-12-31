/**
 * Opt-in git hook installer (`salidium hook install` / `salidium hook uninstall`).
 *
 * Installs or removes a bounded, idempotent Salidium invariant and risk gate block inside
 * a verified repository's `pre-commit` and/or `pre-push` git hooks.
 *
 * Security invariants:
 * - Strictly opt-in: never modifies hooks automatically.
 * - Verifies repository root via `checkRepoRoot` and resolves hooks path via
 *   `git -c protocol.allow=never rev-parse --path-format=absolute --git-path hooks`.
 * - Refuses symlinked hooks directories and symlinked hook files (`lstatSync` + `O_NOFOLLOW`).
 * - Strictly allowlists `--fail-on-risk` (`medium` | `high`) with zero arbitrary shell interpolation.
 * - Preserves all pre-existing user hook commands outside the managed marker block.
 * - Supports `--dry-run` and clean `--uninstall`.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { claudeCodeConfigDir } from '@salidium/adapter-claude-code';
import { defaultCodexHome } from '@salidium/adapter-codex';
import { resolveTrustedExecutable } from '@salidium/adapter-kit';
import { readSettingsText, writeSettingsText } from '@salidium/daemon';
import { gitProgram, gitSync, resolveGitRefToCommit } from '@salidium/engine';
import { runAgentGuard } from './agentGuard.ts';
import type { EngineCliIo } from './engineCli.ts';
import {
  collectScrubRoots,
  plainIo,
  resolveVerifiedRepoRoot,
  scrubPayload,
} from './engineRuntime.ts';
import { GATE_FIRED, runGitHookGate } from './hookRun.ts';
import { salidiumHome } from './shared.ts';

export type GitHookKind = 'pre-commit' | 'pre-push';
export const ALL_GIT_HOOKS: readonly GitHookKind[] = ['pre-commit', 'pre-push'];

export type AgentGuardrailTarget = 'claude-code' | 'codex';
export const ALL_AGENT_GUARDRAIL_TARGETS: readonly AgentGuardrailTarget[] = [
  'claude-code',
  'codex',
];

export interface AgentGuardrailHookTemplate {
  readonly event: 'PreToolUse';
  readonly matcher: string;
  readonly command: string;
  readonly commandWindows?: string;
  readonly mcpTool: 'check_patch';
  readonly marker: string;
  readonly description: string;
}

export interface AgentGuardrailEntryResult {
  readonly target: AgentGuardrailTarget;
  readonly configPath: string;
  readonly status:
    | 'unchanged'
    | 'created'
    | 'updated'
    | 'removed'
    | 'would-create'
    | 'would-update'
    | 'would-remove'
    | 'refused';
  readonly reason?: string;
  readonly hooksInstalled: readonly 'PreToolUse'[];
}

export interface AgentGuardrailInstallReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly uninstall: boolean;
  readonly command: string;
  readonly failOnRisk: 'medium' | 'high' | null;
  readonly entries: readonly AgentGuardrailEntryResult[];
}

export interface AgentGuardrailInstallOptions {
  readonly targets?: readonly AgentGuardrailTarget[];
  readonly baseDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly dryRun?: boolean;
  readonly uninstall?: boolean;
  readonly command?: string;
  readonly failOnRisk?: 'medium' | 'high' | null;
}

export const AGENT_GUARD_HEADING = 'Agent guardrail (checks an edit before the agent makes it):\n';
/** Codex runs no hook that the person has not approved. */
export const CODEX_TRUST_NOTE = 'Open /hooks in Codex and trust the new Salidium hook once.\n';

const SAFE_AGENT_CMD_RE = /^[A-Za-z0-9_./-]{1,160}$/;
const AGENT_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const AGENT_HOOK_MARKER_PRE = 'salidium-pre-tool-check-patch';
/** Older versions also added a hook after an edit. Its answer went nowhere, so it is only removed. */
const AGENT_HOOK_MARKER_POST = 'salidium-post-tool-verify-attribution';

function hasForbiddenObjectKeys(val: unknown, depth = 0): boolean {
  if (depth > 20 || !val || typeof val !== 'object') return false;
  if (Array.isArray(val)) return val.some((item) => hasForbiddenObjectKeys(item, depth + 1));
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (AGENT_FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenObjectKeys((val as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

/** What a person reads for the reason that stands in the JSON. */
export const guardrailRefusal = (reason = ''): string =>
  reason === 'symlink-refused'
    ? 'the file or a folder on the way to it is a link, and Salidium does not write through one'
    : reason;

function checkNoSymlinkAncestors(baseDir: string, targetPath: string): string | null {
  const root = resolve(baseDir);
  const abs = resolve(targetPath);
  const rel = relative(root, abs);
  if (rel.startsWith('..') || rel === '') return 'path-escape';

  const parts = rel.split('/').filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i] as string);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return 'symlink-refused';
      if (i < parts.length - 1 && !st.isDirectory()) return 'parent-not-directory';
      if (i === parts.length - 1 && !st.isFile()) return 'target-not-regular-file';
    } catch {
      break;
    }
  }
  return null;
}

/**
 * The hook that Claude Code or Codex runs before it changes a file. Both stop the edit when it ends
 * with 2, and go on after any other end. An older Salidium answers a command that it does not know
 * with 2 as well, so the shell turns `GATE_FIRED` into 2 and everything else into 1.
 */
export function buildAgentGuardrailTemplates(
  target: AgentGuardrailTarget,
  options: { readonly command?: string; readonly failOnRisk?: 'medium' | 'high' | null } = {},
): readonly AgentGuardrailHookTemplate[] {
  const command = (options.command ?? 'salidium').trim();
  const riskFlag =
    options.failOnRisk === 'medium' || options.failOnRisk === 'high'
      ? ` --fail-on-risk=${options.failOnRisk}`
      : '';
  const matcher = target === 'claude-code' ? 'Edit|Write|MultiEdit' : 'apply_patch|write_file';

  const run = `${command} hook run ${target}${riskFlag}`;
  return [
    {
      event: 'PreToolUse',
      matcher,
      command: `${run}; case $? in 0) ;; ${GATE_FIRED}) exit 2 ;; *) exit 1 ;; esac`,
      // cmd.exe has no `case`. There Codex shows the reason and makes the edit.
      ...(target === 'codex' ? { commandWindows: run } : {}),
      mcpTool: 'check_patch',
      marker: AGENT_HOOK_MARKER_PRE,
      description:
        'Checks an edit in memory before it is written, and stops it when it would break a rule of the repository.',
    },
  ];
}

function isMarkedAsOurs(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const { salidiumManaged, marker } = value as Record<string, unknown>;
  return (
    salidiumManaged === true ||
    marker === AGENT_HOOK_MARKER_PRE ||
    marker === AGENT_HOOK_MARKER_POST
  );
}

/**
 * The hook groups of one event without the hooks of Salidium. A person can have added a hook of
 * their own to the group that Salidium made, and that one stays.
 */
function withoutOwnHooks(groups: readonly unknown[]): unknown[] {
  return groups.flatMap((group) => {
    const all = (group as { hooks?: unknown } | null)?.hooks;
    const hooks = Array.isArray(all) ? all : [];
    const others = hooks.filter((hook) => !isMarkedAsOurs(hook));
    if (!isMarkedAsOurs(group) && others.length === hooks.length) return [group];
    if (others.length === 0) return [];
    const { salidiumManaged: _, marker: __, ...rest } = group as Record<string, unknown>;
    return [{ ...rest, hooks: others }];
  });
}

/** What keeps a hook from being added without a loss: the settings hold something else there. */
function wrongHooksType(hooks: unknown): string | null {
  if (hooks === undefined || hooks === null) return null;
  if (typeof hooks !== 'object' || Array.isArray(hooks))
    return 'its hooks is not an object, so it was not changed';
  const groups = (hooks as Record<string, unknown>).PreToolUse;
  return groups === undefined || groups === null || Array.isArray(groups)
    ? null
    : 'its hooks.PreToolUse is not a list, so it was not changed';
}

function checkGuardrailWritable(configPath: string, existed: boolean): string | null {
  const check = (path: string): string | null => {
    try {
      accessSync(path, fsConstants.W_OK);
      return null;
    } catch {
      return `${path} is read-only, so it was not changed`;
    }
  };
  if (existed) {
    return check(configPath) ?? check(dirname(configPath));
  }
  let cur = dirname(configPath);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return existsSync(cur) ? check(cur) : `${cur} is read-only, so it was not changed`;
}

function guardrailConfigPath(
  target: AgentGuardrailTarget,
  baseDir: string,
  env: NodeJS.ProcessEnv,
): { readonly configDir: string; readonly configPath: string } {
  const root = resolve(baseDir);
  if (target === 'claude-code') {
    const configDir = resolve(claudeCodeConfigDir(root, env));
    return { configDir, configPath: join(configDir, 'settings.json') };
  }
  const configDir = resolve(defaultCodexHome(root, env));
  return { configDir, configPath: join(configDir, 'hooks.json') };
}

/**
 * Installs, previews (`--dry-run`), or uninstalls the opt-in Claude Code / Codex `PreToolUse`
 * guardrail hook with symlink refusal and `0600` private file modes.
 */
export function installAgentGuardrailHooks(
  options: AgentGuardrailInstallOptions = {},
): AgentGuardrailInstallReport {
  const command = (options.command ?? 'salidium').trim();
  const dryRun = options.dryRun === true;
  const uninstall = options.uninstall === true;
  const failOnRisk = options.failOnRisk ?? null;
  const targets =
    options.targets && options.targets.length > 0 ? options.targets : ALL_AGENT_GUARDRAIL_TARGETS;
  const baseDir = resolve(options.baseDir ?? homedir());
  const env = options.env ?? (options.baseDir === undefined ? process.env : {});

  if (!SAFE_AGENT_CMD_RE.test(command)) {
    return {
      ok: false,
      dryRun,
      uninstall,
      command,
      failOnRisk,
      entries: targets.map((target) => ({
        target,
        configPath: guardrailConfigPath(target, baseDir, env).configPath,
        status: 'refused',
        reason: 'invalid-command',
        hooksInstalled: [],
      })),
    };
  }

  const entries: AgentGuardrailEntryResult[] = [];
  let allOk = true;

  for (const target of targets) {
    const { configDir, configPath } = guardrailConfigPath(target, baseDir, env);
    const symBase = dirname(configDir) === configDir ? configDir : dirname(configDir);
    const symErr = checkNoSymlinkAncestors(symBase, configPath);
    if (symErr) {
      allOk = false;
      entries.push({
        target,
        configPath,
        status: 'refused',
        reason: symErr,
        hooksInstalled: [],
      });
      continue;
    }

    let existed = false;
    let previous: string | undefined;
    let parsed: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      existed = true;
      try {
        const st = lstatSync(configPath);
        if (st.isSymbolicLink() || !st.isFile()) {
          allOk = false;
          entries.push({
            target,
            configPath,
            status: 'refused',
            reason: 'symlink-refused',
            hooksInstalled: [],
          });
          continue;
        }
        if (st.size > 512 * 1024) {
          allOk = false;
          entries.push({
            target,
            configPath,
            status: 'refused',
            reason: 'config-too-large',
            hooksInstalled: [],
          });
          continue;
        }
        previous = readSettingsText(configPath);
      } catch (error) {
        allOk = false;
        entries.push({
          target,
          configPath,
          status: 'refused',
          reason: error instanceof Error ? error.message : String(error),
          hooksInstalled: [],
        });
        continue;
      }
      if (previous !== undefined && previous.trim().length > 0) {
        try {
          const obj = JSON.parse(previous) as unknown;
          if (
            !obj ||
            typeof obj !== 'object' ||
            Array.isArray(obj) ||
            hasForbiddenObjectKeys(obj)
          ) {
            allOk = false;
            entries.push({
              target,
              configPath,
              status: 'refused',
              reason: 'invalid-json-config',
              hooksInstalled: [],
            });
            continue;
          }
          parsed = obj as Record<string, unknown>;
        } catch {
          allOk = false;
          entries.push({
            target,
            configPath,
            status: 'refused',
            reason: 'corrupt-json-config',
            hooksInstalled: [],
          });
          continue;
        }
      }
    }

    const beforeStr = existed ? JSON.stringify(parsed, null, 2) : '';
    const wrongType = uninstall ? null : wrongHooksType(parsed.hooks);
    if (wrongType) {
      allOk = false;
      entries.push({
        target,
        configPath,
        status: 'refused',
        reason: wrongType,
        hooksInstalled: [],
      });
      continue;
    }
    const hooksObj: Record<string, unknown> =
      parsed.hooks && typeof parsed.hooks === 'object' && !Array.isArray(parsed.hooks)
        ? { ...(parsed.hooks as Record<string, unknown>) }
        : {};

    const templates = buildAgentGuardrailTemplates(target, { command, failOnRisk });

    if (uninstall) {
      if (!existed) {
        entries.push({
          target,
          configPath,
          status: 'unchanged',
          hooksInstalled: [],
        });
        continue;
      }
      let removedAny = false;
      for (const ev of ['PreToolUse', 'PostToolUse'] as const) {
        const cur = hooksObj[ev];
        if (!Array.isArray(cur)) continue;
        const filtered = withoutOwnHooks(cur);
        if (!isDeepStrictEqual(filtered, cur)) {
          removedAny = true;
          if (filtered.length === 0) delete hooksObj[ev];
          else hooksObj[ev] = filtered;
        }
      }
      if (!removedAny) {
        entries.push({
          target,
          configPath,
          status: 'unchanged',
          hooksInstalled: [],
        });
        continue;
      }
      const nextObj: Record<string, unknown> = { ...parsed };
      if (Object.keys(hooksObj).length === 0) delete nextObj.hooks;
      else nextObj.hooks = hooksObj;
      if (dryRun) {
        const writeErr = checkGuardrailWritable(configPath, existed);
        if (writeErr) {
          allOk = false;
          entries.push({
            target,
            configPath,
            status: 'refused',
            reason: writeErr,
            hooksInstalled: [],
          });
          continue;
        }
        entries.push({
          target,
          configPath,
          status: 'would-remove',
          hooksInstalled: [],
        });
        continue;
      }
      try {
        writeSettingsText(configPath, `${JSON.stringify(nextObj, null, 2)}\n`, {
          private: true,
          previous,
        });
      } catch (error) {
        allOk = false;
        entries.push({
          target,
          configPath,
          status: 'refused',
          reason: error instanceof Error ? error.message : String(error),
          hooksInstalled: [],
        });
        continue;
      }
      entries.push({
        target,
        configPath,
        status: 'removed',
        hooksInstalled: [],
      });
      continue;
    }

    if (Array.isArray(hooksObj.PostToolUse)) {
      const others = withoutOwnHooks(hooksObj.PostToolUse);
      if (others.length === 0) delete hooksObj.PostToolUse;
      else hooksObj.PostToolUse = others;
    }
    for (const tpl of templates) {
      const existingList = Array.isArray(hooksObj[tpl.event])
        ? withoutOwnHooks(hooksObj[tpl.event] as unknown[])
        : [];
      const managedBlock = {
        matcher: tpl.matcher,
        salidiumManaged: true,
        marker: tpl.marker,
        hooks: [
          {
            type: 'command',
            command: tpl.command,
            ...(tpl.commandWindows ? { commandWindows: tpl.commandWindows } : {}),
            mcpTool: tpl.mcpTool,
            salidiumManaged: true,
            marker: tpl.marker,
            description: tpl.description,
          },
        ],
      };
      hooksObj[tpl.event] = [...existingList, managedBlock];
    }

    const nextObj: Record<string, unknown> = { ...parsed, hooks: hooksObj };
    const afterStr = JSON.stringify(nextObj, null, 2);
    if (existed && beforeStr === afterStr) {
      entries.push({
        target,
        configPath,
        status: 'unchanged',
        hooksInstalled: ['PreToolUse'],
      });
      continue;
    }
    if (dryRun) {
      const writeErr = checkGuardrailWritable(configPath, existed);
      if (writeErr) {
        allOk = false;
        entries.push({
          target,
          configPath,
          status: 'refused',
          reason: writeErr,
          hooksInstalled: [],
        });
        continue;
      }
      entries.push({
        target,
        configPath,
        status: existed ? 'would-update' : 'would-create',
        hooksInstalled: ['PreToolUse'],
      });
      continue;
    }
    try {
      writeSettingsText(configPath, `${afterStr}\n`, { private: true, previous });
    } catch (error) {
      allOk = false;
      entries.push({
        target,
        configPath,
        status: 'refused',
        reason: error instanceof Error ? error.message : String(error),
        hooksInstalled: [],
      });
      continue;
    }
    entries.push({
      target,
      configPath,
      status: existed ? 'updated' : 'created',
      hooksInstalled: ['PreToolUse'],
    });
  }

  return { ok: allOk, dryRun, uninstall, command, failOnRisk, entries };
}

const MARKER_START = '# >>> salidium-gate >>>';
const MARKER_END = '# <<< salidium-gate <<<';

export interface HookInstallEntry {
  readonly hook: GitHookKind;
  readonly status:
    | 'unchanged'
    | 'created'
    | 'updated'
    | 'removed'
    | 'would-create'
    | 'would-update'
    | 'would-remove'
    | 'refused';
  readonly reason?: string;
  /** The file, as a full path. */
  readonly path?: string;
}

export interface HookInstallReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly uninstall: boolean;
  readonly failOnRisk: 'medium' | 'high' | null;
  readonly entries: readonly HookInstallEntry[];
  /** Whose hooks the folder holds: this repository's, its files', or those of others too. */
  readonly place?: 'own' | 'shared' | 'tracked';
}

export interface HookInstallOptions {
  readonly repoRoot: string;
  readonly hooks?: readonly GitHookKind[];
  readonly dryRun?: boolean;
  readonly uninstall?: boolean;
  readonly failOnRisk?: 'medium' | 'high' | null;
  /** Also write to a folder outside the repository, which other repositories use too. */
  readonly sharedHooks?: boolean;
}

interface HooksPlace {
  readonly dir: string;
  /** `shared`: outside the repository. `tracked`: among its files, so that others get it too. */
  readonly kind: 'own' | 'shared' | 'tracked';
  /** Whether what starts the hooks in it, Husky 9 and later, takes one that is not executable too. */
  readonly startsAny: boolean;
}

/** Where a hook goes so that git, or the Husky that git starts, runs it. */
function hooksPlace(repoRoot: string): HooksPlace {
  let dir = resolveGitHooksDir(repoRoot);
  // Husky 9 and later writes the files in this folder anew on every install, and starts the file of
  // the same name in the folder above.
  const startsAny = basename(dir) === '_' && existsSync(join(dir, 'h'));
  if (startsAny) dir = dirname(dir);
  let there = dir;
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  const real = join(realpathSync(there), relative(there, dir));
  const within = (folder: string) => real === folder || real.startsWith(`${folder}${sep}`);
  const common = gitSync(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common && within(realpathSync(common))) return { dir, kind: 'own', startsAny };
  return { dir, kind: within(realpathSync(repoRoot)) ? 'tracked' : 'shared', startsAny };
}

/** git leaves out a hook that is not executable. Taking that away is how a person switches one off. */
function isSwitchedOff(path: string, { startsAny }: HooksPlace): boolean {
  if (startsAny) return false;
  try {
    accessSync(path, fsConstants.X_OK);
    return false;
  } catch {
    return true;
  }
}

function resolveGitHooksDir(repoRoot: string): string {
  // The settings of the person count here, because `core.hooksPath` is often one of them. The rest
  // of the environment does not: inside a hook it can name another repository.
  const settings = Object.entries(process.env).filter(
    ([name]) => name.startsWith('GIT_CONFIG') || !name.startsWith('GIT_'),
  );
  const raw = execFileSync(
    gitProgram(repoRoot),
    [
      '-c',
      'core.fsmonitor=false',
      '-c',
      'protocol.allow=never',
      '-C',
      repoRoot,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'hooks',
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...Object.fromEntries(settings), PATH: '/usr/bin:/bin' },
    },
  ).trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Could not resolve git hooks directory.');
  }
  return resolve(raw);
}

/**
 * The lines that are added to a hook, for any POSIX shell. They start with builtins only, and look
 * for `salidium` where no folder of the repository can supply it, or the node that it needs: git
 * starts a hook with the PATH of the program around it. `GATE_FIRED` alone stops git. After any
 * other end the code was not judged, and the lines say so.
 */
function buildGateBlock(hook: GitHookKind, failOnRisk: 'medium' | 'high' | null): string {
  const push = hook === 'pre-push';
  const [doing, what] = push ? ['push', 'pushed'] : ['commit', 'committed'];
  const risk = failOnRisk === null ? '' : ` --fail-on-risk=${failOnRisk}`;
  return [
    MARKER_START,
    `# Checks what is ${what}. \`salidium hook uninstall ${hook}\` takes these lines out again.`,
    ...(push
      ? [
          'salidium_refs=',
          'while IFS= read -r salidium_ref || [ -n "$salidium_ref" ]; do',
          '  salidium_refs="$salidium_refs$salidium_ref',
          '"',
          'done',
        ]
      : []),
    'salidium_status=0',
    '(',
    '  top=$(pwd -P)',
    '  [ "$top" != "$(cd -P "${HOME:-/}" 2>/dev/null && pwd -P)" ] || top=/-',
    '  rest=${PATH-}:',
    '  PATH=',
    '  while [ -n "$rest" ]; do',
    '    folder=${rest%%:*}',
    '    rest=${rest#*:}',
    '    case $folder in /*) ;; *) continue ;; esac',
    '    folder=$(cd -P "$folder" 2>/dev/null && pwd -P) || continue',
    '    case $folder/ in "$top"/* | */node_modules/.bin/* | */xfs-????????/*) continue ;; esac',
    '    PATH=$PATH${PATH:+:}$folder',
    '  done',
    '  export PATH',
    '  if ! command -v salidium >/dev/null 2>&1; then',
    `    echo 'Salidium did not check this ${doing}: the command salidium is not in the PATH. npm install -g salidium adds it.' >&2`,
    '    exit 0',
    '  fi',
    ...(push
      ? [
          '  remote=${1-}',
          '  case $remote in *[!A-Za-z0-9._/-]*) remote= ;; esac',
          `  exec salidium hook run pre-push${risk} \${remote:+"--remote=$remote"}`,
          ') <<SALIDIUM || salidium_status=$?',
          '$salidium_refs',
          'SALIDIUM',
        ]
      : [`  exec salidium hook run pre-commit${risk}`, ') || salidium_status=$?']),
    'case $salidium_status in',
    '  0) ;;',
    `  ${GATE_FIRED}) exit 1 ;;`,
    `  *) echo 'Salidium did not check this ${doing}, because it ended with an error.' >&2 ;;`,
    'esac',
    ...(push
      ? [
          '# The commands below read the same lines from git.',
          'if [ -n "$salidium_refs" ]; then',
          '  exec <<SALIDIUM',
          '${salidium_refs%?}',
          'SALIDIUM',
          'else',
          '  exec </dev/null',
          'fi',
        ]
      : []),
    MARKER_END,
  ].join('\n');
}

/** Whether a hook is for a shell. git starts one without a first line for a program with `sh`. */
function isShellScript(text: string): boolean {
  if (!text.startsWith('#!')) return true;
  return /^#!\s*(\S*\/env\s+(-\S+\s+)*)?(\S*\/)?(ba|da|k|mk|z|a)?sh(\s|$)/.test(text);
}

/**
 * Puts the lines at the top. Further down an `exit` or `exec` would skip them, and as the last lines
 * they would hide that the command above them failed.
 */
function withGateBlock(text: string, block: string): string {
  const lines = text.split('\n');
  // Husky 4 to 8 starts the whole file once more from this line. Only that second run goes on below.
  const husky = lines.findIndex((line) => /^\s*(\.|source)\s.*husky\.sh/.test(line));
  const at = Math.max(text.startsWith('#!') ? 1 : 0, husky + 1);
  return [...lines.slice(0, at), block, ...lines.slice(at)].join('\n');
}

/** Where a marker is a line of its own. In the middle of one it is something a person wrote. */
function placesOf(marker: string, text: string): number[] {
  return [...text.matchAll(new RegExp(`^${marker}$`, 'gm'))].map(({ index }) => index);
}

function hasUnmatchedMarker(existing: string): boolean {
  const starts = placesOf(MARKER_START, existing);
  const ends = placesOf(MARKER_END, existing);
  if (starts.length !== ends.length || starts.length > 1) return true;
  const [start = 0] = starts;
  const [end = 1] = ends;
  return end <= start;
}

function upsertManagedBlock(existing: string, block: string): { next: string; changed: boolean } {
  const norm = existing.replace(/\r\n/g, '\n');
  // Also from another place: older versions added it at the end.
  const own = removeManagedBlock(norm);
  const text = own.changed ? own.next : norm;
  const next = text.trim() === '' ? `#!/bin/sh\n${block}\n` : withGateBlock(text, block);
  return { next, changed: next !== norm };
}

const holdsNothing = (hook: string): boolean =>
  ['', '#!/bin/sh', '#!/usr/bin/env sh'].includes(hook.trim());

function removeManagedBlock(existing: string): {
  next: string;
  changed: boolean;
  removeFile: boolean;
} {
  const norm = existing.replace(/\r\n/g, '\n');
  const [startIdx = -1] = placesOf(MARKER_START, norm);
  const [endIdx = -1] = placesOf(MARKER_END, norm);
  if (startIdx < 0 || endIdx <= startIdx) {
    return { next: norm, changed: false, removeFile: false };
  }
  const before = norm.slice(0, startIdx);
  const after = norm.slice(endIdx + MARKER_END.length).replace(/^\n/, '');
  // Nothing below it: this is where older versions added it, with an empty line in front.
  const next = after.trim() === '' ? `${before.trimEnd()}\n` : `${before}${after}`;
  if (holdsNothing(next)) return { next: '', changed: true, removeFile: true };
  return { next, changed: true, removeFile: false };
}

function atomicWriteHookFile(destPath: string, content: string, mode: number): string | null {
  const dir = resolve(destPath, '..');
  const tmpPath = join(dir, `.salidium-hook-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let fd = -1;
  try {
    const bytes = Buffer.from(content, 'utf8');
    fd = openSync(tmpPath, flags, 0o700);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const n = writeSync(fd, bytes, offset, bytes.byteLength - offset);
      if (n <= 0) throw new Error('short write');
      offset += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;

    try {
      const st = lstatSync(destPath);
      if (st.isSymbolicLink() || st.isDirectory()) {
        rmSync(tmpPath, { force: true });
        return 'symlink-refused';
      }
    } catch {
      // Does not exist yet.
    }

    renameSync(tmpPath, destPath);
    try {
      chmodSync(destPath, mode);
    } catch {
      // best effort
    }
    return null;
  } catch {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    return 'write-failed';
  }
}

export function installGitHooks(options: HookInstallOptions): HookInstallReport {
  const dryRun = options.dryRun === true;
  const uninstall = options.uninstall === true;
  const hooks = options.hooks && options.hooks.length > 0 ? options.hooks : ['pre-commit' as const];
  const failOnRisk = options.failOnRisk ?? null;

  const place = hooksPlace(options.repoRoot);
  const { dir: hooksDir, kind } = place;
  if (kind === 'shared' && !uninstall && !options.sharedHooks) {
    return {
      ok: false,
      dryRun,
      uninstall,
      failOnRisk,
      entries: hooks.map((hook) => ({
        hook,
        status: 'refused',
        reason:
          'core.hooksPath names a folder outside this repository, so every repository that uses it would get the check. Add --shared-hooks to write there',
        path: join(hooksDir, hook),
      })),
    };
  }
  if (existsSync(hooksDir)) {
    const st = lstatSync(hooksDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return {
        ok: false,
        dryRun,
        uninstall,
        failOnRisk,
        entries: hooks.map((hook) => ({
          hook,
          status: 'refused',
          reason: 'hooks-dir-symlink-refused',
          path: join(hooksDir, hook),
        })),
      };
    }
  } else if (!dryRun && !uninstall) {
    mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
  }

  const entries: HookInstallEntry[] = [];
  let allOk = true;

  for (const hook of hooks) {
    const hookPath = join(hooksDir, hook);
    let existed = false;
    let mode = 0o700;
    try {
      const st = lstatSync(hookPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        allOk = false;
        entries.push({ hook, status: 'refused', reason: 'symlink-refused', path: hookPath });
        continue;
      }
      if (st.size > 256 * 1024) {
        allOk = false;
        entries.push({ hook, status: 'refused', reason: 'hook-too-large', path: hookPath });
        continue;
      }
      existed = true;
      // As it was, for the other people who use the file.
      mode = st.mode & 0o777;
    } catch {
      existed = false;
    }

    const existingContent = existed ? readFileSync(hookPath, 'utf8') : '';
    if (existingContent.includes('\0')) {
      allOk = false;
      entries.push({ hook, status: 'refused', reason: 'binary-hook-refused', path: hookPath });
      continue;
    }
    if (hasUnmatchedMarker(existingContent)) {
      allOk = false;
      entries.push({
        hook,
        status: 'refused',
        reason: 'unmatched-salidium-marker',
        path: hookPath,
      });
      continue;
    }

    if (uninstall) {
      if (!existed) {
        entries.push({ hook, status: 'unchanged', path: hookPath });
        continue;
      }
      const stripped = removeManagedBlock(existingContent);
      if (!stripped.changed) {
        entries.push({ hook, status: 'unchanged', path: hookPath });
        continue;
      }
      if (dryRun) {
        entries.push({ hook, status: 'would-remove', path: hookPath });
        continue;
      }
      if (stripped.removeFile) {
        rmSync(hookPath, { force: true });
      } else {
        const err = atomicWriteHookFile(hookPath, stripped.next, mode);
        if (err) {
          allOk = false;
          entries.push({ hook, status: 'refused', reason: err, path: hookPath });
          continue;
        }
      }
      entries.push({ hook, status: 'removed', path: hookPath });
      continue;
    }

    if (!isShellScript(existingContent)) {
      allOk = false;
      entries.push({
        hook,
        status: 'refused',
        reason: `the hook that is there is not a shell script, so nothing was added to it. Let it start \`salidium hook run ${hook}\` itself`,
        path: hookPath,
      });
      continue;
    }
    const wasOff = existed && isSwitchedOff(hookPath, place);
    if (wasOff) {
      if (!holdsNothing(removeManagedBlock(existingContent).next)) {
        allOk = false;
        entries.push({
          hook,
          status: 'refused',
          reason:
            'the hook that is there is switched off: it is not executable, so git does not start it, and the check would not run. Make it executable or take it away, then run this again',
          path: hookPath,
        });
        continue;
      }
      mode |= 0o100;
    }
    const effectiveRisk = failOnRisk ?? (hook === 'pre-push' ? 'high' : null);
    const block = buildGateBlock(hook, effectiveRisk);
    const merged = upsertManagedBlock(existingContent, block);
    if (!merged.changed && existed && !wasOff) {
      entries.push({ hook, status: 'unchanged', path: hookPath });
      continue;
    }
    const switched = dryRun ? 'would be' : 'is';
    const on = wasOff ? { reason: `it was switched off, and ${switched} switched on again` } : {};
    if (dryRun) {
      const status = existed ? 'would-update' : 'would-create';
      entries.push({ hook, status, ...on, path: hookPath });
      continue;
    }
    const err = atomicWriteHookFile(hookPath, merged.next, mode);
    if (err) {
      allOk = false;
      entries.push({ hook, status: 'refused', reason: err, path: hookPath });
      continue;
    }
    entries.push({ hook, status: existed ? 'updated' : 'created', ...on, path: hookPath });
  }

  return { ok: allOk, dryRun, uninstall, failOnRisk, entries, place: kind };
}

export interface GitHookState {
  readonly hook: GitHookKind;
  /** `switched off`: the lines are there, and git does not start the file. */
  readonly state: 'installed' | 'older' | 'switched off' | 'not installed';
  readonly path: string;
  /** What puts the present lines in the place of older ones. */
  readonly renew?: string;
  /** The command of the older lines, when the hook has it nowhere else. */
  readonly asks?: string;
}

/**
 * Which hooks have the lines of `hook install`. The first form of them started `review`, which judges
 * the folder and not the commit or the push. It stays until `hook install` runs again.
 */
export function gitHookStates(repoRoot: string): GitHookState[] {
  const place = hooksPlace(repoRoot);
  const { dir } = place;
  return ALL_GIT_HOOKS.map((hook) => {
    const path = join(dir, hook);
    let text = '';
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      // There is none.
    }
    const [start = -1] = placesOf(MARKER_START, text);
    if (start < 0) return { hook, state: 'not installed', path };
    if (isSwitchedOff(path, place)) return { hook, state: 'switched off', path };
    const [end] = placesOf(MARKER_END, text).filter((at) => at > start);
    const own = text.slice(start, end);
    if (own.includes('salidium hook run ')) return { hook, state: 'installed', path };
    const risk = /--fail-on-risk=(?:medium|high)/.exec(own)?.[0];
    const asks = /salidium (review [^|\n]*)\|\|/.exec(own)?.[1]?.trim();
    return {
      hook,
      state: 'older',
      path,
      renew: ['salidium hook install', hook, ...(risk ? [risk] : [])].join(' '),
      ...(asks && text.split('salidium review').length === 2 ? { asks } : {}),
    };
  });
}

/** The command line of the program that started this one. Empty when the system does not say it. */
function startedBy(): string[] {
  try {
    return readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0');
  } catch {
    // Not on Linux.
  }
  try {
    const line = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(process.ppid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return line.trim().split(/\s+/);
  } catch {
    return [];
  }
}

/** Whether surely the lines of one of these hooks started this command. */
function askedBy(old: readonly GitHookState[], repoRoot: string, argv: readonly string[]): boolean {
  const above = old.length > 0 ? startedBy().map((arg) => resolve(repoRoot, arg)) : [];
  return old.some(({ path, asks }) => asks === argv.join(' ') && above.includes(path));
}

/**
 * What to do when an older hook gets the answer that not everything was read. Its lines stop for every
 * answer but 0, and the present ones go on. So does this, when it was surely those lines that asked: the
 * program above runs the file of the hook, and nothing else in that file asks. Somebody's own check in
 * a hook may want to stop.
 */
export function unreadInOlderHook(
  repoRoot: string,
  argv: readonly string[],
): { goesOn: boolean; note: string } {
  const old = gitHookStates(repoRoot).filter((state) => state.state === 'older');
  const goesOn = askedBy(old, repoRoot, argv);
  return {
    goesOn,
    note: goesOn
      ? 'Not everything could be read, so this is not checked to the end, and git goes on.\n'
      : `This ends with 3 only because something was not read. An older hook stops for that, and the present one does not: renew it with \`${old[0]?.renew}\`.\n`,
  };
}

/**
 * What `review` says instead of its answer when an older hook asks for it before there is a commit to
 * compare with. Its lines would stop every first commit, and the present ones go on.
 */
export function firstCommitInOlderHook(repoRoot: string, argv: readonly string[]): string {
  const old = gitHookStates(repoRoot).filter((state) => state.state === 'older');
  if (old.length === 0 || resolveGitRefToCommit(repoRoot, 'HEAD') !== null) return '';
  return askedBy(old, repoRoot, argv)
    ? 'Salidium did not check this commit. This is the first commit here, so there is nothing to compare it with.\n'
    : '';
}

/** git sets one of these for every hook. */
export const isInGitHook = (env: NodeJS.ProcessEnv): boolean =>
  env.GIT_INDEX_FILE !== undefined || env.GIT_PREFIX !== undefined;

/** What `review` says in a hook when an older one of this repository started it. Nothing otherwise. */
export function olderHookNote(repoRoot: string): string {
  const old = gitHookStates(repoRoot).filter((state) => state.state === 'older');
  return old
    .map(
      ({ hook, renew }) =>
        `The ${hook} hook here was added by an older version of Salidium. It looks at your folder, and not at what is ${hook === 'pre-push' ? 'pushed' : 'committed'}. Renew it with \`${renew}\`.\n`,
    )
    .join('');
}

const KNOWN_HOOK_FLAGS = new Set([
  '--dry-run',
  '--uninstall',
  '--json',
  '--quiet',
  '--no-resume',
  '--fail-on-risk',
  '--agent-hooks',
  '--config-dir',
  '--command',
  '--shared-hooks',
  '--remote',
]);
const HOOK_VALUE_FLAGS = new Set([
  '--fail-on-risk',
  '--agent-hooks',
  '--config-dir',
  '--command',
  '--remote',
]);

function parseHookFlag(
  argv: readonly string[],
  name: string,
): { present: false } | { present: true; value: string } | { present: true; error: string } {
  const prefix = `${name}=`;
  let found: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? '';
    if (t.startsWith(prefix)) {
      const value = t.slice(prefix.length);
      if (!value) return { present: true, error: `Missing value for ${name}.` };
      found = value;
    } else if (t === name) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        return { present: true, error: `Missing value for ${name}.` };
      }
      found = next;
    }
  }
  return found === undefined ? { present: false } : { present: true, value: found };
}

function unknownHookOption(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? '';
    if (!t.startsWith('-')) continue;
    const eq = t.indexOf('=');
    const name = eq >= 0 ? t.slice(0, eq) : t;
    if (!KNOWN_HOOK_FLAGS.has(name)) return t;
    if (eq >= 0 && !HOOK_VALUE_FLAGS.has(name)) return t;
    if (eq < 0 && HOOK_VALUE_FLAGS.has(name)) i++;
  }
  return undefined;
}

export function needsTrust(report: AgentGuardrailInstallReport): boolean {
  return report.entries.some(
    ({ target, status }) => target === 'codex' && (status === 'created' || status === 'updated'),
  );
}

/** The hook starts `salidium` by its name. A copy that npx or a project runs is not found there. */
function noCommandNote(env: NodeJS.ProcessEnv): string {
  return resolveTrustedExecutable('salidium', { environment: env })
    ? ''
    : 'The command `salidium` is not installed, so the check does not run yet. Install it with `npm install -g salidium`.\n';
}

export function runHookCommand(
  argv: readonly string[],
  options: {
    readonly home?: string;
    readonly cwd?: string;
    readonly json?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly io?: EngineCliIo;
  } = {},
): number | Promise<number> {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const io = plainIo(options.io);
  const json = Boolean(options.json || argv.includes('--json'));
  const dryRun = argv.includes('--dry-run');
  const fail = (msg: string, code = 2): number => {
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return code;
  };

  const badOpt = unknownHookOption(argv);
  if (badOpt !== undefined) return fail(`Unknown option: ${badOpt}.`, 2);

  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? '';
    if (t.startsWith('--')) {
      if (!t.includes('=') && HOOK_VALUE_FLAGS.has(t)) i++;
      continue;
    }
    pos.push(t);
  }

  const sub = (pos[1] ?? '').toLowerCase();
  if (!['install', 'uninstall', 'status', 'run'].includes(sub)) {
    return fail(
      'Usage: salidium hook <install|uninstall|status> [pre-commit|pre-push|claude-code|codex|all] [PATH] [--agent-hooks=claude-code|codex|all] [--config-dir=PATH] [--dry-run] [--fail-on-risk=medium|high] [--shared-hooks] [--json]',
      2,
    );
  }

  const uninstall = sub === 'uninstall' || argv.includes('--uninstall');
  const riskFlag = parseHookFlag(argv, '--fail-on-risk');
  if (riskFlag.present && 'error' in riskFlag) return fail(riskFlag.error, 2);
  const agentFlag = parseHookFlag(argv, '--agent-hooks');
  if (agentFlag.present && 'error' in agentFlag) return fail(agentFlag.error, 2);
  const configDirFlag = parseHookFlag(argv, '--config-dir');
  if (configDirFlag.present && 'error' in configDirFlag) return fail(configDirFlag.error, 2);
  const commandFlag = parseHookFlag(argv, '--command');
  if (commandFlag.present && 'error' in commandFlag) return fail(commandFlag.error, 2);

  const rawRisk = riskFlag.present ? riskFlag.value.toLowerCase() : undefined;
  const agentHooksFlag = agentFlag.present ? agentFlag.value.toLowerCase() : undefined;
  const configDir = configDirFlag.present ? configDirFlag.value : undefined;
  const command = commandFlag.present ? commandFlag.value : 'salidium';

  let failOnRisk: 'medium' | 'high' | null = null;
  if (rawRisk !== undefined) {
    if (rawRisk !== 'medium' && rawRisk !== 'high') {
      return fail(`Invalid --fail-on-risk value: ${rawRisk}. Expected medium or high.`, 2);
    }
    failOnRisk = rawRisk;
  }

  if (sub === 'run') {
    const hook = pos[2];
    if (hook === 'claude-code' || hook === 'codex')
      return runAgentGuard(hook, failOnRisk, { home, cwd, io });
    if (hook !== 'pre-commit' && hook !== 'pre-push')
      return fail(
        'Usage: salidium hook run <pre-commit|pre-push|claude-code|codex> [--fail-on-risk=medium|high]',
        2,
      );
    const remote = parseHookFlag(argv, '--remote');
    return runGitHookGate(
      hook,
      { failOnRisk, remote: 'value' in remote ? remote.value : undefined },
      { home, cwd, io },
    );
  }
  if (sub === 'status') {
    const target = pos[2] ? resolve(cwd, pos[2]) : cwd;
    const repoRoot = resolveVerifiedRepoRoot(target, collectScrubRoots(home, target));
    const hooks = gitHookStates(repoRoot);
    const missing = hooks.some((h) => h.state !== 'not installed') ? noCommandNote(env) : '';
    if (json) {
      io.out(`${JSON.stringify({ hooks, commandFound: noCommandNote(env) === '' }, null, 2)}\n`);
      return 0;
    }
    io.out('Salidium git hooks:\n');
    for (const { hook, state, path, renew } of hooks) {
      const more = renew
        ? ` text, which looks at your folder. Renew it with \`${renew}\``
        : state === 'switched off'
          ? ', because the file is not executable, so git does not start it'
          : '';
      io.out(`  - ${hook}: ${state}${more} [${path}]\n`);
    }
    io.out(missing);
    return 0;
  }

  let agentTargets: readonly AgentGuardrailTarget[] | undefined;
  if (agentHooksFlag !== undefined) {
    if (agentHooksFlag === 'all') agentTargets = ALL_AGENT_GUARDRAIL_TARGETS;
    else if (agentHooksFlag === 'claude-code' || agentHooksFlag === 'codex') {
      agentTargets = [agentHooksFlag];
    } else {
      return fail(
        `Invalid --agent-hooks value: ${agentHooksFlag}. Expected claude-code, codex, or all.`,
        2,
      );
    }
  }

  let hookArg = pos[2];
  let repoArg = pos[3];

  // Standalone agent guardrail target (`salidium hook install claude-code|codex`)
  if (hookArg === 'claude-code' || hookArg === 'codex') {
    const agentReport = installAgentGuardrailHooks({
      targets: [hookArg],
      ...(configDir ? { baseDir: configDir } : { env }),
      dryRun,
      uninstall,
      command,
      failOnRisk,
    });
    if (json) {
      io.out(`${JSON.stringify(agentReport, null, 2)}\n`);
      return agentReport.ok ? 0 : 1;
    }
    io.out(
      `Salidium agent guardrail hook ${uninstall ? 'uninstall' : 'install'}${dryRun ? ' (dry-run)' : ''}:\n`,
    );
    for (const e of agentReport.entries) {
      const reasonText = e.reason ? ` (${guardrailRefusal(e.reason)})` : '';
      io.out(`  - ${e.target}: ${e.status}${reasonText} [${e.configPath}]\n`);
    }
    if (needsTrust(agentReport)) io.out(CODEX_TRUST_NOTE);
    if (!uninstall && agentReport.ok && agentReport.command === 'salidium')
      io.out(noCommandNote(env));
    return agentReport.ok ? 0 : 1;
  }

  const bareUninstall = uninstall && hookArg === undefined;
  let hooks: readonly GitHookKind[] = ['pre-commit'];
  if (hookArg === 'pre-commit' || hookArg === 'pre-push') {
    hooks = [hookArg];
  } else if (hookArg === 'all' || bareUninstall) {
    hooks = ALL_GIT_HOOKS;
    if (agentTargets === undefined) agentTargets = ALL_AGENT_GUARDRAIL_TARGETS;
  } else if (hookArg) {
    // Allow `salidium hook install /path/to/repo` shorthand.
    repoArg = hookArg;
    hookArg = 'pre-commit';
  }

  let repoRoot: string | undefined;
  const target = repoArg ? resolve(cwd, repoArg) : cwd;
  try {
    repoRoot = resolveVerifiedRepoRoot(target, collectScrubRoots(home, target));
  } catch (error) {
    if (!bareUninstall) throw error;
  }
  const scrubRoots = collectScrubRoots(home, repoRoot ?? cwd);

  // Validate guardrail targets before modifying any git hook file.
  let agentReport: AgentGuardrailInstallReport | undefined;
  if (agentTargets) {
    const preflight = installAgentGuardrailHooks({
      targets: agentTargets,
      ...(configDir ? { baseDir: configDir } : { env }),
      dryRun: true,
      uninstall,
      command,
      failOnRisk,
    });
    if (!preflight.ok) {
      agentReport = preflight;
      if (json) {
        io.out(
          `${JSON.stringify(scrubPayload({ ok: false, dryRun, uninstall, failOnRisk, entries: [], agentGuardrails: agentReport }, scrubRoots), null, 2)}\n`,
        );
        return 1;
      }
      io.out(AGENT_GUARD_HEADING);
      for (const e of agentReport.entries) {
        const reasonText = e.reason ? ` (${guardrailRefusal(e.reason)})` : '';
        io.out(`  - ${e.target}: ${e.status}${reasonText} [${e.configPath}]\n`);
      }
      return 1;
    }
  }

  const report: HookInstallReport = repoRoot
    ? installGitHooks({
        repoRoot,
        hooks,
        dryRun,
        uninstall,
        failOnRisk,
        sharedHooks: argv.includes('--shared-hooks'),
      })
    : { ok: true, dryRun, uninstall, failOnRisk, entries: [] };

  if (agentTargets) {
    agentReport = installAgentGuardrailHooks({
      targets: agentTargets,
      ...(configDir ? { baseDir: configDir } : { env }),
      dryRun,
      uninstall,
      command,
      failOnRisk,
    });
  }

  const allOk = report.ok && (agentReport ? agentReport.ok : true);
  if (json) {
    io.out(
      `${JSON.stringify(
        {
          ...scrubPayload(
            agentReport ? { ...report, ok: allOk, agentGuardrails: agentReport } : report,
            scrubRoots,
          ),
          // The person asked where it was written, so these paths stay whole.
          entries: report.entries,
        },
        null,
        2,
      )}\n`,
    );
    return allOk ? 0 : 1;
  }

  if (report.entries.length > 0) {
    io.out(
      `Salidium git hook ${uninstall ? 'uninstall' : 'install'}${dryRun ? ' (dry-run)' : ''}:\n`,
    );
    for (const e of report.entries) {
      const reasonText = e.reason ? ` (${e.reason})` : '';
      io.out(`  - ${e.hook}: ${e.status}${reasonText}${e.path ? ` [${e.path}]` : ''}\n`);
    }
    if (!uninstall && report.entries.some((e) => e.status !== 'refused')) {
      if (report.place === 'shared')
        io.out('Every repository that uses this folder gets the check.\n');
      if (report.place === 'tracked')
        io.out(
          'This folder is part of the repository, so everybody who works in it gets the check.\n',
        );
    }
  }
  if (agentReport) {
    io.out(AGENT_GUARD_HEADING);
    for (const e of agentReport.entries) {
      const reasonText = e.reason ? ` (${guardrailRefusal(e.reason)})` : '';
      io.out(`  - ${e.target}: ${e.status}${reasonText} [${e.configPath}]\n`);
    }
    if (needsTrust(agentReport)) io.out(CODEX_TRUST_NOTE);
  }
  if (!uninstall && allOk && (agentReport?.command ?? 'salidium') === 'salidium')
    io.out(noCommandNote(env));
  return allOk ? 0 : 1;
}
