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
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { claudeCodeConfigDir } from '@salidium/adapter-claude-code';
import { defaultCodexHome } from '@salidium/adapter-codex';
import { readSettingsText, writeSettingsText } from '@salidium/daemon';
import type { EngineCliIo } from './engineCli.ts';
import { collectScrubRoots, resolveVerifiedRepoRoot, scrubPayload } from './engineRuntime.ts';
import { salidiumHome } from './shared.ts';

export type GitHookKind = 'pre-commit' | 'pre-push';
export const ALL_GIT_HOOKS: readonly GitHookKind[] = ['pre-commit', 'pre-push'];

export type AgentGuardrailTarget = 'claude-code' | 'codex';
export const ALL_AGENT_GUARDRAIL_TARGETS: readonly AgentGuardrailTarget[] = [
  'claude-code',
  'codex',
];

export interface AgentGuardrailHookTemplate {
  readonly event: 'PreToolUse' | 'PostToolUse';
  readonly matcher: string;
  readonly command: string;
  readonly mcpTool: 'check_patch' | 'verify_change';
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
  readonly hooksInstalled: readonly ('PreToolUse' | 'PostToolUse')[];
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

const SAFE_AGENT_CMD_RE = /^[A-Za-z0-9_./-]{1,160}$/;
const AGENT_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const AGENT_HOOK_MARKER_PRE = 'salidium-pre-tool-check-patch';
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
 * Builds deterministic, strictly allowlisted PreToolUse (`check_patch`) and PostToolUse
 * (`verify` + session attribution) guardrail hook templates for Claude Code and Codex.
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

  return [
    {
      event: 'PreToolUse',
      matcher,
      command: `${command} verify --fail-on-invariant --fail-on-dataflow${riskFlag} --json`,
      mcpTool: 'check_patch',
      marker: AGENT_HOOK_MARKER_PRE,
      description:
        'Run in-memory Salidium check_patch / verify guardrail before risky file writes.',
    },
    {
      event: 'PostToolUse',
      matcher,
      command: `${command} verify --json`,
      mcpTool: 'verify_change',
      marker: AGENT_HOOK_MARKER_POST,
      description:
        'Run deterministic Salidium verify after edits and record verification outcome on the active session attribution.',
    },
  ];
}

function isManagedGuardrailEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as Record<string, unknown>;
  if (obj.salidiumManaged === true) return true;
  if (obj.marker === AGENT_HOOK_MARKER_PRE || obj.marker === AGENT_HOOK_MARKER_POST) return true;
  if (Array.isArray(obj.hooks)) {
    return obj.hooks.some(
      (h) =>
        Boolean(h && typeof h === 'object') &&
        ((h as Record<string, unknown>).salidiumManaged === true ||
          (h as Record<string, unknown>).marker === AGENT_HOOK_MARKER_PRE ||
          (h as Record<string, unknown>).marker === AGENT_HOOK_MARKER_POST),
    );
  }
  return false;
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
 * Installs, previews (`--dry-run`), or uninstalls opt-in Claude Code / Codex `PreToolUse` and
 * `PostToolUse` guardrail hook templates with symlink refusal and `0600` private file modes.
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
        const filtered = cur.filter((item) => !isManagedGuardrailEntry(item));
        if (filtered.length !== cur.length) {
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

    for (const tpl of templates) {
      const existingList = Array.isArray(hooksObj[tpl.event])
        ? (hooksObj[tpl.event] as unknown[]).filter((item) => !isManagedGuardrailEntry(item))
        : [];
      const managedBlock = {
        matcher: tpl.matcher,
        salidiumManaged: true,
        marker: tpl.marker,
        hooks: [
          {
            type: 'command',
            command: tpl.command,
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
        hooksInstalled: ['PreToolUse', 'PostToolUse'],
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
        hooksInstalled: ['PreToolUse', 'PostToolUse'],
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
      hooksInstalled: ['PreToolUse', 'PostToolUse'],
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
}

export interface HookInstallReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly uninstall: boolean;
  readonly failOnRisk: 'medium' | 'high' | null;
  readonly entries: readonly HookInstallEntry[];
}

export interface HookInstallOptions {
  readonly repoRoot: string;
  readonly hooks?: readonly GitHookKind[];
  readonly dryRun?: boolean;
  readonly uninstall?: boolean;
  readonly failOnRisk?: 'medium' | 'high' | null;
}

function resolveGitHooksDir(repoRoot: string): string {
  const raw = execFileSync(
    'git',
    [
      '-c',
      'protocol.allow=never',
      '-C',
      repoRoot,
      'rev-parse',
      '--path-format=absolute',
      '--git-path',
      'hooks',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  if (!raw || raw.includes('\0')) {
    throw new Error('Could not resolve git hooks directory.');
  }
  return resolve(raw);
}

function buildGateBlock(hook: GitHookKind, failOnRisk: 'medium' | 'high' | null): string {
  const riskFlag =
    failOnRisk === 'medium' || failOnRisk === 'high' ? ` --fail-on-risk=${failOnRisk}` : '';
  const modeNote =
    hook === 'pre-push'
      ? `salidium review --fail-on-invariant${riskFlag}`
      : `salidium review --fail-on-invariant${riskFlag}`;
  return [
    MARKER_START,
    '# Opt-in Salidium invariant and structural risk gate (managed by `salidium hook install`).',
    'if command -v salidium >/dev/null 2>&1; then',
    `  ${modeNote} || exit $?`,
    'fi',
    MARKER_END,
  ].join('\n');
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let offset = 0;
  while (true) {
    const idx = text.indexOf(needle, offset);
    if (idx < 0) return count;
    count++;
    offset = idx + needle.length;
  }
}

function hasUnmatchedMarker(existing: string): boolean {
  const norm = existing.replace(/\r\n/g, '\n');
  const startCount = countOccurrences(norm, MARKER_START);
  const endCount = countOccurrences(norm, MARKER_END);
  if (startCount !== endCount || startCount > 1) return true;
  if (startCount === 0) return false;
  const startIdx = norm.indexOf(MARKER_START);
  const endIdx = norm.indexOf(MARKER_END);
  return endIdx <= startIdx;
}

function upsertManagedBlock(existing: string, block: string): { next: string; changed: boolean } {
  const norm = existing.replace(/\r\n/g, '\n');
  const startIdx = norm.indexOf(MARKER_START);
  const endIdx = norm.indexOf(MARKER_END);

  if (startIdx >= 0 && endIdx > startIdx) {
    const afterEnd = endIdx + MARKER_END.length;
    const currentBlock = norm.slice(startIdx, afterEnd);
    if (currentBlock === block) {
      return { next: norm, changed: false };
    }
    const next = `${norm.slice(0, startIdx)}${block}${norm.slice(afterEnd)}`;
    return { next: next.endsWith('\n') ? next : `${next}\n`, changed: true };
  }

  if (norm.trim().length === 0) {
    return { next: `#!/bin/sh\n${block}\n`, changed: true };
  }

  const trimmed = norm.trimEnd();
  return { next: `${trimmed}\n\n${block}\n`, changed: true };
}

function removeManagedBlock(existing: string): {
  next: string;
  changed: boolean;
  removeFile: boolean;
} {
  const norm = existing.replace(/\r\n/g, '\n');
  const startIdx = norm.indexOf(MARKER_START);
  const endIdx = norm.indexOf(MARKER_END);
  if (startIdx < 0 || endIdx <= startIdx) {
    return { next: norm, changed: false, removeFile: false };
  }
  const before = norm.slice(0, startIdx).trimEnd();
  const after = norm.slice(endIdx + MARKER_END.length).trimStart();
  const combined = [before, after].filter((p) => p.length > 0).join('\n\n');
  const stripped = combined.trim();
  if (stripped.length === 0 || stripped === '#!/bin/sh' || stripped === '#!/usr/bin/env sh') {
    return { next: '', changed: true, removeFile: true };
  }
  return { next: `${combined}\n`, changed: true, removeFile: false };
}

function atomicWriteHookFile(destPath: string, content: string): string | null {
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
      chmodSync(destPath, 0o700);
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

  const hooksDir = resolveGitHooksDir(options.repoRoot);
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
    try {
      const st = lstatSync(hookPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        allOk = false;
        entries.push({ hook, status: 'refused', reason: 'symlink-refused' });
        continue;
      }
      if (st.size > 256 * 1024) {
        allOk = false;
        entries.push({ hook, status: 'refused', reason: 'hook-too-large' });
        continue;
      }
      existed = true;
    } catch {
      existed = false;
    }

    const existingContent = existed ? readFileSync(hookPath, 'utf8') : '';
    if (existingContent.includes('\0')) {
      allOk = false;
      entries.push({ hook, status: 'refused', reason: 'binary-hook-refused' });
      continue;
    }
    if (hasUnmatchedMarker(existingContent)) {
      allOk = false;
      entries.push({ hook, status: 'refused', reason: 'unmatched-salidium-marker' });
      continue;
    }

    if (uninstall) {
      if (!existed) {
        entries.push({ hook, status: 'unchanged' });
        continue;
      }
      const stripped = removeManagedBlock(existingContent);
      if (!stripped.changed) {
        entries.push({ hook, status: 'unchanged' });
        continue;
      }
      if (dryRun) {
        entries.push({ hook, status: 'would-remove' });
        continue;
      }
      if (stripped.removeFile) {
        rmSync(hookPath, { force: true });
      } else {
        const err = atomicWriteHookFile(hookPath, stripped.next);
        if (err) {
          allOk = false;
          entries.push({ hook, status: 'refused', reason: err });
          continue;
        }
      }
      entries.push({ hook, status: 'removed' });
      continue;
    }

    const effectiveRisk = failOnRisk ?? (hook === 'pre-push' ? 'high' : null);
    const block = buildGateBlock(hook, effectiveRisk);
    const merged = upsertManagedBlock(existingContent, block);
    if (!merged.changed && existed) {
      entries.push({ hook, status: 'unchanged' });
      continue;
    }
    if (dryRun) {
      entries.push({ hook, status: existed ? 'would-update' : 'would-create' });
      continue;
    }
    const err = atomicWriteHookFile(hookPath, merged.next);
    if (err) {
      allOk = false;
      entries.push({ hook, status: 'refused', reason: err });
      continue;
    }
    entries.push({ hook, status: existed ? 'updated' : 'created' });
  }

  return { ok: allOk, dryRun, uninstall, failOnRisk, entries };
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
]);
const HOOK_VALUE_FLAGS = new Set(['--fail-on-risk', '--agent-hooks', '--config-dir', '--command']);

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

export function runHookCommand(
  argv: readonly string[],
  options: {
    readonly home?: string;
    readonly cwd?: string;
    readonly json?: boolean;
    readonly env?: NodeJS.ProcessEnv;
    readonly io?: EngineCliIo;
  } = {},
): number {
  const home = options.home ?? salidiumHome;
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const io: EngineCliIo = options.io ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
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
  if (sub !== 'install' && sub !== 'uninstall') {
    return fail(
      'Usage: salidium hook <install|uninstall> [pre-commit|pre-push|claude-code|codex|all] [PATH] [--agent-hooks=claude-code|codex|all] [--config-dir=PATH] [--dry-run] [--fail-on-risk=medium|high] [--json]',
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
      const reasonText = e.reason ? ` (${e.reason})` : '';
      io.out(`  - ${e.target}: ${e.status}${reasonText} [${e.configPath}]\n`);
    }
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
      io.out('Agent guardrail hooks (PreToolUse check_patch + PostToolUse verify attribution):\n');
      for (const e of agentReport.entries) {
        const reasonText = e.reason ? ` (${e.reason})` : '';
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
        scrubPayload(
          agentReport ? { ...report, ok: allOk, agentGuardrails: agentReport } : report,
          scrubRoots,
        ),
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
      io.out(`  - ${e.hook}: ${e.status}${reasonText}\n`);
    }
  }
  if (agentReport) {
    io.out('Agent guardrail hooks (PreToolUse check_patch + PostToolUse verify attribution):\n');
    for (const e of agentReport.entries) {
      const reasonText = e.reason ? ` (${e.reason})` : '';
      io.out(`  - ${e.target}: ${e.status}${reasonText} [${e.configPath}]\n`);
    }
  }
  return allOk ? 0 : 1;
}
