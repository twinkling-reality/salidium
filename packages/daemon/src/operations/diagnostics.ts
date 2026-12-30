import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRedactor } from '@salidium/core';
import type {
  DiagnosticBundleManifest,
  EffectiveOperationalConfig,
  LocalAlertState,
  OperationsHealthSnapshot,
} from '@salidium/protocol';
import { DiagnosticBundleManifestSchema } from '@salidium/protocol';
import { writePrivateJsonAtomic } from './files.ts';

export const MAX_DIAGNOSTIC_LOG_BYTES = 256 * 1024;

const EXCLUDED_KEYS =
  /^(?:token|authorization|secret|password|prompt|command|raw|events?|transcript|cwd|repoRoot|home|path|file|filename|sessionId|providerSessionId|agentId|root|repo|repository|project|title|label|branch|url|host)$/i;

/**
 * Where something can begin that names a person, a client, a project or a folder. A path without
 * quotes has no end that can be seen, since a folder can have spaces and any other sign in its name.
 */
const TELLING = new RegExp(
  [
    String.raw`(?<url>\b(?!file:)[a-z][a-z0-9+.-]*:\/\/(?=[^\/\s])[^\s"'<>()]*)`,
    String.raw`(?<email>[\p{L}\p{N}_.+-]+@[\p{L}\p{N}.-]+\.[a-z]{2,})`,
    `(?<quote>(?<![\\p{L}\\p{N}])["'\`“„«‘])`,
    String.raw`(?<path>file:\/\/|(?<![\p{L}\p{N}\/.~])(?:~[\p{L}\p{N}_.-]*)?\/(?![\s\/])|(?<![\p{L}\p{N}])[a-z]:[\\\/](?!\/)|\\\\(?=[^\\\s])|(?<![\p{L}\p{N}\/\\])(?<!node:)(?:\.{1,2}[\\\/]|[\p{L}\p{N}_.@%+-]*\p{L}[\p{L}\p{N}_.@%+-]*[\\\/](?=[\p{L}\p{N}_.@%+-])))`,
    // What Claude Code calls the folder of a project: its path, with a line for each other sign.
    String.raw`(?<coded>(?<![\p{L}\p{N}])(?:-|[a-z]--)(?:Users|home|private|tmp|var|mnt|media|Volumes|root|opt|srv|data|work|workspaces?)-[a-z0-9-]+|(?<![\p{L}\p{N}-])(?:(?:-|[a-z]--+)[a-z0-9]+(?:-+[a-z0-9]+)+|--[a-z0-9]+(?:-[a-z0-9]+)*--[a-z0-9-]+|-{3,}[a-z0-9-]+))`,
  ].join('|'),
  'giu',
);
const NO_PATH = /^(?:and\/or|files\/minute|bytes\/minute)(?![\p{L}\p{N}/])/iu;
const LAST_QUOTE = /["'`”“»’](?=[^"'`”“»’]*$)/;
/** The end of a file name that says what kind of file it is, and the place in it. */
const KIND = /\.(?:jsonl?|toml|db(?:-wal|-shm)?|log|sock|sh|[cm]?[jt]s)(?::\d+){0,2}$/i;
/** So much of a line is looked at. The rest of a longer one is left out. */
const MAX_LINE = 2000;
/** Folders and words that are on every computer or that Salidium says itself. They tell nothing. */
const COMMON = new Set(
  'users home root user admin private tmp var opt mnt src lib bin work projects repos code documents desktop downloads library main master salidium claude codex daemon session sessions store hook hooks history error warn info files file read watch open node server client the and not for'.split(
    ' ',
  ),
);

export interface DiagnosticRedaction {
  value: unknown;
  findings: number;
}

/** What only this computer knows about what is telling. */
export interface DiagnosticPlace {
  stateFolder?: string;
  /** Names of people, projects and folders, in small letters. */
  names?: ReadonlySet<string>;
}

/** Independent from bundle assembly so privacy rules can be fuzzed and audited on their own. */
export function redactDiagnosticValue(
  input: unknown,
  { stateFolder, names }: DiagnosticPlace = {},
): DiagnosticRedaction {
  const redactor = createRedactor();
  let findings = 0;
  const hidden = (what: string): string => {
    findings += 1;
    return `<redacted-${what}>`;
  };
  const state = stateFolder?.normalize('NFC');
  const pathText = (path: string): string => {
    const end = KIND.exec(path)?.[0] ?? '';
    const kind =
      state && path.includes(state)
        ? 'state-folder'
        : /\.jsonl(?::|$)/i.test(path)
          ? 'session-file'
          : '';
    return hidden(kind || end ? `path:${kind}${end}` : 'path');
  };
  const withoutNames = (text: string): string =>
    names?.size
      ? text.replace(/[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu, (word) => {
          const small = word.toLowerCase();
          return names.has(small) || names.has(small.replace(/\.[a-z]+$/, ''))
            ? hidden('name')
            : word;
        })
      : text;
  const cleanLine = (whole: string): string => {
    const line = whole.slice(0, MAX_LINE);
    let out = '';
    let from = 0;
    for (const match of line.matchAll(TELLING)) {
      const { url, email, quote, path } = match.groups ?? {};
      const { index } = match;
      if (index < from || (path && NO_PATH.test(line.slice(index)))) continue;
      out += withoutNames(line.slice(from, index));
      from = index + match[0].length;
      if (url) {
        const here = /^\w+:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/.exec(url)?.[0];
        out += here ?? hidden('url');
      } else if (email) out += hidden('email');
      else if (quote || path) {
        const rest = line.slice(index);
        const last = quote ? (LAST_QUOTE.exec(rest)?.index ?? 0) : 0;
        // The bracket that was opened before a path belongs to the text around it.
        const before = line.slice(0, index);
        const isInBrackets =
          !last && rest.endsWith(')') && before.lastIndexOf('(') > before.lastIndexOf(')');
        const length = last > 0 ? last + 1 : rest.length - (isInBrackets ? 1 : 0);
        const inside = quote ? rest.slice(1, last > 0 ? last : undefined) : rest.slice(0, length);
        out += /[\\/]/.test(inside) ? pathText(inside) : hidden('text');
        from = index + length;
      } else out += hidden('folder');
    }
    out += withoutNames(line.slice(from));
    return whole.length > MAX_LINE ? out + hidden('rest') : out;
  };
  const clean = (text: string): string =>
    redactor.redact(text).text.normalize('NFC').split('\n').map(cleanLine).join('\n');
  const visit = (value: unknown): unknown => {
    if (typeof value === 'string') return clean(value);
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      if (EXCLUDED_KEYS.test(key)) out[key] = hidden(key.toLowerCase());
      else out[/^\w+$/.test(key) ? key : clean(key)] = visit(child);
    }
    return out;
  };
  const value = visit(input);
  return { value, findings: redactor.findingsCount + findings };
}

/** The names that stand in the paths of this computer: people, clients, projects and folders. */
function tellingNames(stateFolder: string, userHome: string): Set<string> {
  const paths = new Set([stateFolder, userHome]);
  const database = join(stateFolder, 'salidium.db');
  if (existsSync(database)) {
    try {
      const db = new DatabaseSync(database, { readOnly: true });
      try {
        for (const row of db
          .prepare('SELECT cwd AS path FROM sessions UNION SELECT repo_root FROM sessions')
          .all())
          if (typeof row.path === 'string') paths.add(row.path);
      } finally {
        db.close();
      }
    } catch {
      // A damaged store. Its paths are removed as paths all the same.
    }
  }
  const names = new Set<string>();
  const add = (name: string) => {
    const small = name.normalize('NFC').toLowerCase();
    if (small.length > 2 && !COMMON.has(small)) names.add(small);
  };
  const computer = hostname();
  for (const name of [computer, computer.split('.')[0] ?? '', userName()]) add(name);
  for (const path of paths) {
    add(path.replace(/[^A-Za-z0-9]/g, '-').replace(/^-+/, ''));
    for (const folder of path.split(/[\\/]+/)) {
      add(folder);
      for (const word of folder.split(/[^\p{L}\p{N}_.-]+/u)) add(word);
    }
  }
  return names;
}

function userName(): string {
  try {
    return userInfo().username;
  } catch {
    // A person that the system has no entry for, as in some containers.
    return '';
  }
}

function readTail(path: string, maximumBytes: number): string {
  if (!existsSync(path)) return '';
  const size = statSync(path).size;
  const length = Math.min(size, maximumBytes);
  const buffer = Buffer.alloc(length);
  const descriptor = openSync(path, 'r');
  try {
    readSync(descriptor, buffer, 0, length, Math.max(0, size - length));
  } finally {
    closeSync(descriptor);
  }
  const text = buffer.toString('utf8');
  if (length === size) return text;
  const newline = text.indexOf('\n');
  return newline === -1 ? text : text.slice(newline + 1);
}

/**
 * Logger lines end in a JSON object. Preserve the readable message while making those fields
 * structural so the recursive key allowlist can remove session ids and identifying filenames.
 */
function structuredLogTail(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let parsed = false;
    for (let offset = line.indexOf('{'); offset >= 0; offset = line.indexOf('{', offset + 1)) {
      try {
        const fields = JSON.parse(line.slice(offset)) as unknown;
        out.push({ message: line.slice(0, offset).trimEnd(), fields });
        parsed = true;
        break;
      } catch {
        /* A message can contain a brace; try the next one before treating it as plain text. */
      }
    }
    if (!parsed) out.push(line);
  }
  return out;
}

export function diagnosticManifest(now = new Date()): DiagnosticBundleManifest {
  return DiagnosticBundleManifestSchema.parse({
    contractVersion: 1,
    bundleSchemaVersion: 1,
    createdAt: now.toISOString(),
    privacy: 'redacted-local-diagnostics',
    excludes: [
      'transcript contents',
      'raw canonical events',
      'prompts and command output',
      'authentication tokens and secrets',
      'absolute and identifying paths',
    ],
    entries: [
      {
        name: 'versions',
        description: 'Salidium, wire-contract, configuration, store schema, and platform versions.',
        maximumBytes: 4096,
        redactions: ['identifying paths'],
      },
      {
        name: 'effectiveConfiguration',
        description: 'Supported policy values with default, stored, or environment source labels.',
        maximumBytes: 32 * 1024,
        redactions: ['secret-like values', 'identifying paths'],
      },
      {
        name: 'health',
        description: 'One aggregate health snapshot and derived-rate metadata.',
        maximumBytes: 32 * 1024,
        redactions: ['queue filenames', 'identifying paths'],
      },
      {
        name: 'alerts',
        description: 'Bounded local alert states without event or transcript bodies.',
        maximumBytes: 64 * 1024,
        redactions: ['secret-like values', 'identifying paths'],
      },
      {
        name: 'integrity',
        description: 'SQLite quick-check result gathered only when the bundle is written.',
        maximumBytes: 4096,
        redactions: [],
      },
      {
        name: 'logs',
        description: 'The bounded tail of operational and launcher logs.',
        maximumBytes: MAX_DIAGNOSTIC_LOG_BYTES,
        redactions: ['secrets and tokens', 'absolute and identifying paths'],
      },
    ],
  });
}

function storeIntegrity(home: string): { result: string; checkedAt: string } {
  const checkedAt = new Date().toISOString();
  const path = join(home, 'salidium.db');
  if (!existsSync(path)) return { result: 'store-not-found', checkedAt };
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare('PRAGMA quick_check(10)').get() as Record<string, unknown> | undefined;
    return { result: String(row ? Object.values(row)[0] : 'no-result'), checkedAt };
  } catch (error) {
    return {
      result: `unavailable: ${error instanceof Error ? error.message : String(error)}`,
      checkedAt,
    };
  } finally {
    db.close();
  }
}

export interface DiagnosticBundleInput {
  home: string;
  /** The home of the person, whose name is in it. */
  userHome?: string;
  outputPath: string;
  version: string;
  protocolVersion: string;
  storeSchemaVersion: number | null;
  config: EffectiveOperationalConfig;
  health: OperationsHealthSnapshot;
  alerts: LocalAlertState;
  platform?: { platform: string; release: string; arch: string; node: string };
  now?: Date;
}

export interface DiagnosticBundleResult {
  path: string;
  bytes: number;
  redactions: number;
  manifest: DiagnosticBundleManifest;
}

export function createDiagnosticBundle(input: DiagnosticBundleInput): DiagnosticBundleResult {
  if (existsSync(input.outputPath))
    throw new Error(`refusing to overwrite existing bundle: ${input.outputPath}`);
  const manifest = diagnosticManifest(input.now);
  const health = structuredClone(input.health) as unknown as Record<string, unknown>;
  // Queue filenames are useful for interactive inspection but add no diagnostic value to a bundle.
  if (health.queue && typeof health.queue === 'object')
    delete (health.queue as Record<string, unknown>).entries;
  const logs = structuredLogTail(
    [
      readTail(join(input.home, 'daemon.log'), Math.floor(MAX_DIAGNOSTIC_LOG_BYTES * 0.75)),
      readTail(join(input.home, 'daemon-startup.log'), Math.floor(MAX_DIAGNOSTIC_LOG_BYTES * 0.25)),
    ]
      .filter(Boolean)
      .join('\n'),
  );
  const { home: stateFolder, userHome = homedir() } = input;
  const own = redactDiagnosticValue(
    {
      versions: {
        salidium: input.version,
        protocol: input.protocolVersion,
        configSchema: input.config.schemaVersion,
        storeSchema: input.storeSchemaVersion,
        ...(input.platform ?? {}),
      },
      effectiveConfiguration: input.config,
      health,
    },
    { stateFolder },
  );
  // Only what comes from outside can name somebody without a path.
  const outside = redactDiagnosticValue(
    { alerts: input.alerts, integrity: storeIntegrity(stateFolder), logs },
    { stateFolder, names: tellingNames(stateFolder, userHome) },
  );
  const findings = own.findings + outside.findings;
  const bundle = {
    manifest,
    sections: { ...(own.value as object), ...(outside.value as object) },
    redactionSummary: { replacements: findings },
  };
  // A diagnostic export may target the current repository or another shared directory. Protect
  // the new file, but never change the permissions of a directory Salidium does not own.
  writePrivateJsonAtomic(input.outputPath, bundle, { secureParent: false });
  return {
    path: input.outputPath,
    bytes: statSync(input.outputPath).size,
    redactions: findings,
    manifest,
  };
}
