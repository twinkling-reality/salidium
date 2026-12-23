/**
 * Safe, idempotent MCP client configuration installer (`salidium mcp install`).
 *
 * Configures the read-only local Salidium MCP server (`salidium mcp`) for:
 * - `claude-code` (`~/.claude.json`)
 * - `cursor` (`~/.cursor/mcp.json`)
 * - `codex` (`~/.codex/config.toml`)
 * - `antigravity` (`~/.gemini/antigravity/mcp_config.json`)
 *
 * Security invariants:
 * - Refuses symlinked config files and symlinked parent directories (`lstatSync` + `O_NOFOLLOW`).
 * - Refuses corrupt JSON/TOML rather than clobbering existing user configuration.
 * - Rejects prototype-pollution keys and shell metacharacters in `--command`.
 * - Atomic `O_CREAT | O_EXCL | O_NOFOLLOW` writes with `0600` file permissions inside `0700` dirs.
 * - Full `--dry-run` preview with zero disk mutations.
 */
import { randomBytes } from 'node:crypto';
import {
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
import type { EngineCliIo } from './engineCli.ts';
import {
  type AgentGuardrailInstallReport,
  type AgentGuardrailTarget,
  installAgentGuardrailHooks,
} from './hookInstall.ts';

export type McpClientTarget = 'claude-code' | 'cursor' | 'codex' | 'antigravity';

export const ALL_MCP_TARGETS: readonly McpClientTarget[] = [
  'claude-code',
  'cursor',
  'codex',
  'antigravity',
];

export interface McpInstallEntryResult {
  readonly target: McpClientTarget;
  readonly configPath: string;
  readonly format: 'json' | 'toml';
  readonly status:
    | 'unchanged'
    | 'created'
    | 'updated'
    | 'would-create'
    | 'would-update'
    | 'refused';
  readonly reason?: string;
}

export interface McpInstallReport {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly command: string;
  readonly entries: readonly McpInstallEntryResult[];
  readonly guardrails?: AgentGuardrailInstallReport;
}

export interface McpInstallOptions {
  readonly targets?: readonly McpClientTarget[];
  readonly dryRun?: boolean;
  /** Override base home directory (used for `--config-dir` and isolated tests). */
  readonly baseDir?: string;
  readonly command?: string;
  /** Opt-in: also install Claude Code / Codex PreToolUse + PostToolUse guardrail hook templates. */
  readonly installGuardrails?: boolean;
  readonly failOnRisk?: 'medium' | 'high' | null;
}

const SAFE_COMMAND_RE = /^[A-Za-z0-9_./-]{1,160}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasForbiddenKeys(val: unknown, depth = 0): boolean {
  if (depth > 20 || !val || typeof val !== 'object') return false;
  if (Array.isArray(val)) return val.some((item) => hasForbiddenKeys(item, depth + 1));
  for (const key of Object.keys(val as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys((val as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function targetSpec(
  target: McpClientTarget,
  baseDir: string,
): { readonly configPath: string; readonly format: 'json' | 'toml' } {
  const root = resolve(baseDir);
  switch (target) {
    case 'claude-code':
      return { configPath: join(root, '.claude.json'), format: 'json' };
    case 'cursor':
      return { configPath: join(root, '.cursor', 'mcp.json'), format: 'json' };
    case 'codex':
      return { configPath: join(root, '.codex', 'config.toml'), format: 'toml' };
    case 'antigravity':
      return {
        configPath: join(root, '.gemini', 'antigravity', 'mcp_config.json'),
        format: 'json',
      };
  }
}

/** Verifies every existing ancestor between `baseDir` and `targetPath` (plus `targetPath` itself) is not a symlink. */
function checkNoSymlinkPath(baseDir: string, targetPath: string): string | null {
  const root = resolve(baseDir);
  const abs = resolve(targetPath);
  const rel = relative(root, abs);
  if (rel.startsWith('..') || rel === '') return 'path-escape';

  const parts = rel.split('/').filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i] as string);
    if (!existsSync(cur)) {
      // Check lstat too in case of dangling symlink!
      try {
        const lst = lstatSync(cur);
        if (lst.isSymbolicLink()) return 'symlink-refused';
      } catch {
        break;
      }
    }
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) return 'symlink-refused';
    if (i < parts.length - 1 && !st.isDirectory()) return 'parent-not-directory';
    if (i === parts.length - 1 && !st.isFile()) return 'target-not-regular-file';
  }
  return null;
}

function atomicWritePrivateUtf8(destPath: string, content: string): string | null {
  const dir = dirname(destPath);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return 'symlink-refused';
  } catch {
    return 'dir-create-failed';
  }

  const tmpPath = join(dir, `.salidium-mcp-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);

  let fd = -1;
  try {
    const bytes = Buffer.from(content, 'utf8');
    fd = openSync(tmpPath, flags, 0o600);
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
      const targetSt = lstatSync(destPath);
      if (targetSt.isSymbolicLink() || targetSt.isDirectory()) {
        rmSync(tmpPath, { force: true });
        return 'symlink-refused';
      }
    } catch {
      // Destination does not exist yet.
    }

    renameSync(tmpPath, destPath);
    try {
      chmodSync(destPath, 0o600);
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

function escapeTomlString(raw: string): string {
  return raw.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function mergeCodexToml(existing: string, command: string): { next: string; changed: boolean } {
  const desiredBlock = [
    '[mcp_servers.salidium]',
    `command = "${escapeTomlString(command)}"`,
    'args = ["mcp"]',
  ].join('\n');

  const normalized = existing.replace(/\r\n/g, '\n');
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  const headerIdx = lines.findIndex((l) => l.trim() === '[mcp_servers.salidium]');

  if (headerIdx >= 0) {
    let endIdx = lines.length;
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const trimmed = (lines[i] ?? '').trim();
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        endIdx = i;
        break;
      }
    }
    const existingSection = lines.slice(headerIdx, endIdx).join('\n').trimEnd();
    if (existingSection === desiredBlock) {
      return { next: normalized, changed: false };
    }
    const before = lines.slice(0, headerIdx);
    const after = lines.slice(endIdx);
    const joined = [
      ...before,
      ...desiredBlock.split('\n'),
      ...(after.length > 0 ? ['', ...after] : []),
    ]
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
    return { next: joined.endsWith('\n') ? joined : `${joined}\n`, changed: true };
  }

  const trimmed = normalized.trimEnd();
  const next = trimmed.length > 0 ? `${trimmed}\n\n${desiredBlock}\n` : `${desiredBlock}\n`;
  return { next, changed: true };
}

/**
 * Installs or previews Salidium MCP server entries for one or more local coding-agent clients.
 */
export function installMcpClientConfigs(options: McpInstallOptions = {}): McpInstallReport {
  const command = (options.command ?? 'salidium').trim();
  if (!SAFE_COMMAND_RE.test(command)) {
    return {
      ok: false,
      dryRun: options.dryRun === true,
      command,
      entries: [
        {
          target: (options.targets?.[0] ?? 'claude-code') as McpClientTarget,
          configPath: '',
          format: 'json',
          status: 'refused',
          reason: 'Invalid --command value: only alphanumeric, _, ., /, and - characters allowed.',
        },
      ],
    };
  }

  const baseDir = resolve(options.baseDir ?? homedir());
  const dryRun = options.dryRun === true;
  const targets = options.targets && options.targets.length > 0 ? options.targets : ALL_MCP_TARGETS;
  const entries: McpInstallEntryResult[] = [];
  let allOk = true;

  for (const target of targets) {
    const spec = targetSpec(target, baseDir);
    const pathErr = checkNoSymlinkPath(baseDir, spec.configPath);
    if (pathErr) {
      allOk = false;
      entries.push({
        target,
        configPath: spec.configPath,
        format: spec.format,
        status: 'refused',
        reason: pathErr,
      });
      continue;
    }

    const existed = existsSync(spec.configPath);
    let currentRaw = '';
    if (existed) {
      try {
        const st = lstatSync(spec.configPath);
        if (st.size > 2 * 1024 * 1024) {
          allOk = false;
          entries.push({
            target,
            configPath: spec.configPath,
            format: spec.format,
            status: 'refused',
            reason: 'config-too-large',
          });
          continue;
        }
        currentRaw = readFileSync(spec.configPath, 'utf8');
      } catch {
        allOk = false;
        entries.push({
          target,
          configPath: spec.configPath,
          format: spec.format,
          status: 'refused',
          reason: 'read-failed',
        });
        continue;
      }
    }

    let nextContent = '';
    let changed = false;

    if (spec.format === 'json') {
      let parsed: Record<string, unknown> = {};
      if (currentRaw.trim().length > 0) {
        let rawObj: unknown;
        try {
          rawObj = JSON.parse(currentRaw);
        } catch {
          allOk = false;
          entries.push({
            target,
            configPath: spec.configPath,
            format: 'json',
            status: 'refused',
            reason: 'corrupt-json',
          });
          continue;
        }
        if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
          allOk = false;
          entries.push({
            target,
            configPath: spec.configPath,
            format: 'json',
            status: 'refused',
            reason: 'json-root-not-object',
          });
          continue;
        }
        if (hasForbiddenKeys(rawObj)) {
          allOk = false;
          entries.push({
            target,
            configPath: spec.configPath,
            format: 'json',
            status: 'refused',
            reason: 'forbidden-json-key',
          });
          continue;
        }
        parsed = { ...(rawObj as Record<string, unknown>) };
      }

      const existingServers =
        parsed.mcpServers &&
        typeof parsed.mcpServers === 'object' &&
        !Array.isArray(parsed.mcpServers)
          ? { ...(parsed.mcpServers as Record<string, unknown>) }
          : {};
      const desiredEntry = { command, args: ['mcp'] };
      const prevEntry = existingServers.salidium as
        | { command?: unknown; args?: unknown }
        | undefined;
      const alreadyMatches =
        prevEntry &&
        prevEntry.command === command &&
        Array.isArray(prevEntry.args) &&
        prevEntry.args.length === 1 &&
        prevEntry.args[0] === 'mcp';

      if (alreadyMatches && existed) {
        changed = false;
        nextContent = currentRaw;
      } else {
        existingServers.salidium = desiredEntry;
        parsed.mcpServers = existingServers;
        nextContent = `${JSON.stringify(parsed, null, 2)}\n`;
        changed = true;
      }
    } else {
      if (currentRaw.includes('\0')) {
        allOk = false;
        entries.push({
          target,
          configPath: spec.configPath,
          format: 'toml',
          status: 'refused',
          reason: 'corrupt-toml',
        });
        continue;
      }
      const merged = mergeCodexToml(currentRaw, command);
      nextContent = merged.next;
      changed = merged.changed || !existed;
    }

    if (!changed) {
      entries.push({
        target,
        configPath: spec.configPath,
        format: spec.format,
        status: 'unchanged',
      });
      continue;
    }

    if (dryRun) {
      entries.push({
        target,
        configPath: spec.configPath,
        format: spec.format,
        status: existed ? 'would-update' : 'would-create',
      });
      continue;
    }

    const writeErr = atomicWritePrivateUtf8(spec.configPath, nextContent);
    if (writeErr) {
      allOk = false;
      entries.push({
        target,
        configPath: spec.configPath,
        format: spec.format,
        status: 'refused',
        reason: writeErr,
      });
      continue;
    }

    entries.push({
      target,
      configPath: spec.configPath,
      format: spec.format,
      status: existed ? 'updated' : 'created',
    });
  }

  let guardrails: AgentGuardrailInstallReport | undefined;
  if (options.installGuardrails === true) {
    const agentTargets = targets.filter(
      (t): t is AgentGuardrailTarget => t === 'claude-code' || t === 'codex',
    );
    if (agentTargets.length > 0) {
      guardrails = installAgentGuardrailHooks({
        targets: agentTargets,
        baseDir,
        dryRun,
        command,
        failOnRisk: options.failOnRisk ?? null,
      });
      if (!guardrails.ok) allOk = false;
    }
  }

  return { ok: allOk, dryRun, command, entries, ...(guardrails ? { guardrails } : {}) };
}

function parseFlag(argv: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? '';
    if (t.startsWith(prefix)) return t.slice(prefix.length);
    if (t === name && i + 1 < argv.length) return argv[i + 1];
  }
  return undefined;
}

export function runMcpInstallCommand(
  argv: readonly string[],
  options: { readonly json?: boolean; readonly io?: EngineCliIo; readonly baseDir?: string } = {},
): number {
  const io: EngineCliIo = options.io ?? {
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
  };
  const json = Boolean(options.json || argv.includes('--json'));
  const dryRun = argv.includes('--dry-run');
  const installGuardrails =
    argv.includes('--with-guardrails') ||
    argv.includes('--guardrails') ||
    argv.includes('--agent-hooks');
  const configDir = parseFlag(argv, '--config-dir') ?? options.baseDir;
  const command = parseFlag(argv, '--command') ?? 'salidium';
  const rawRisk = parseFlag(argv, '--fail-on-risk')?.toLowerCase();
  let failOnRisk: 'medium' | 'high' | null = null;
  if (rawRisk !== undefined) {
    if (rawRisk !== 'medium' && rawRisk !== 'high') {
      const msg = `Invalid --fail-on-risk value: ${rawRisk}. Expected medium or high.`;
      if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
      else io.err(`${msg}\n`);
      return 2;
    }
    failOnRisk = rawRisk;
  }

  // Extract positional client target after `mcp install`.
  const valueFlags = new Set(['--config-dir', '--command', '--fail-on-risk']);
  const pos: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i] ?? '';
    if (t.startsWith('--')) {
      if (!t.includes('=') && valueFlags.has(t)) i++;
      continue;
    }
    pos.push(t);
  }
  const targetArg = (pos[2] ?? 'all').toLowerCase();
  let targets: readonly McpClientTarget[];
  if (targetArg === 'all') {
    targets = ALL_MCP_TARGETS;
  } else if (
    targetArg === 'claude-code' ||
    targetArg === 'cursor' ||
    targetArg === 'codex' ||
    targetArg === 'antigravity'
  ) {
    targets = [targetArg];
  } else {
    const msg = `Unknown MCP install target: ${targetArg}. Expected claude-code, cursor, codex, antigravity, or all.`;
    if (json) io.out(`${JSON.stringify({ ok: false, error: msg }, null, 2)}\n`);
    else io.err(`${msg}\n`);
    return 2;
  }

  const report = installMcpClientConfigs({
    targets,
    dryRun,
    ...(configDir ? { baseDir: configDir } : {}),
    command,
    installGuardrails,
    failOnRisk,
  });

  if (json) {
    io.out(`${JSON.stringify(report, null, 2)}\n`);
    return report.ok ? 0 : 1;
  }

  io.out(`Salidium MCP install${dryRun ? ' (dry-run)' : ''} [command=${report.command}]:\n`);
  for (const e of report.entries) {
    const reasonText = e.reason ? ` (${e.reason})` : '';
    io.out(`  - ${e.target}: ${e.status}${reasonText} [${e.configPath}]\n`);
  }
  if (report.guardrails) {
    io.out('Agent guardrail hooks (PreToolUse check_patch + PostToolUse verify attribution):\n');
    for (const g of report.guardrails.entries) {
      const reasonText = g.reason ? ` (${g.reason})` : '';
      io.out(`  - ${g.target}: ${g.status}${reasonText} [${g.configPath}]\n`);
    }
  }
  return report.ok ? 0 : 1;
}
