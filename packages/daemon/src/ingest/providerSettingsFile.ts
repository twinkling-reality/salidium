import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/*
 * Reading and writing an agent's own settings file, for everything that adds Salidium to an agent or
 * takes it out: hooks and the MCP server. People keep these files in a
 * folder of dotfiles and link to them, so the file at the path may be a link, or sit in a linked
 * folder. The link is theirs: it is followed, never replaced.
 */

type ReplaceFile = (temporary: string, destination: string) => void;

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The real file behind a settings path, or the path itself when there is no file yet. */
function settingsTarget(path: string): string {
  for (const part of [dirname(path), path]) {
    if (isLink(part) && !existsSync(part))
      throw new Error(
        `${part} is a link to ${readlinkSync(part)}, and there is no ${part === path ? 'file' : 'folder'} there. Repair or remove the link; nothing was changed`,
      );
  }
  if (!existsSync(path)) return path;
  const target = realpathSync(path);
  if (!statSync(target).isFile()) throw new Error(`${path} is not a file`);
  return target;
}

/** The text of a settings file, or `undefined` when there is none. */
export function readSettingsText(path: string): string | undefined {
  const target = settingsTarget(path);
  if (!existsSync(target)) return undefined;
  const bytes = readFileSync(target);
  // Reading it anyway would turn each such letter into the same mark, and that would be written back.
  if (!isUtf8(bytes))
    throw new Error(
      `${path} is not saved as UTF-8, so it was not changed. Save it as UTF-8 and try again`,
    );
  return bytes.toString('utf8');
}

/**
 * A JSON settings file as an object. A number JavaScript would write differently, such as an id
 * beyond its precision, keeps its own spelling when `settingsJson` writes it back.
 */
export function parseSettings(text: string, path: string): Record<string, unknown> {
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text, (_, item: unknown, context?: { source?: string }) =>
      typeof item === 'number' && context?.source && context.source !== String(item)
        ? (JSON as unknown as { rawJSON(source: string): unknown }).rawJSON(context.source)
        : item,
    );
  } catch {
    // The parser's own message quotes the file, which can hold keys.
    throw new Error(
      `${path} is not valid JSON, so it was not changed. If it has comments or a comma after the last entry, take them out and try again`,
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${path} is not a JSON object`);
  return value as Record<string, unknown>;
}

export function settingsJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function readProviderSettings(path: string): Record<string, unknown> {
  return parseSettings(readSettingsText(path) ?? '', path);
}

function assertWritable(path: string): void {
  try {
    accessSync(path, constants.W_OK);
  } catch {
    throw new Error(`${path} is read-only, so it was not changed`);
  }
}

class ChangedMeanwhile extends Error {}

/**
 * Changes a JSON settings file, and says whether it did. `change` gets what is there and returns
 * what should be, or nothing to leave it. It is asked again when another program, such as the agent
 * itself, saved the file in the meantime.
 */
export function updateProviderSettings(
  path: string,
  change: (settings: Record<string, unknown>) => Record<string, unknown> | undefined,
): boolean {
  for (let attempt = 1; ; attempt++) {
    const previous = readSettingsText(path);
    const next = change(parseSettings(previous ?? '', path));
    if (!next) return false;
    try {
      writeSettingsText(path, settingsJson(next), { previous });
      return true;
    } catch (error) {
      if (!(error instanceof ChangedMeanwhile) || attempt === 3) throw error;
    }
  }
}

/**
 * Replaces the settings with one complete, flushed file, written beside the real one so the
 * replacement is a rename. What was there is copied beside the path the agent reads, not into the
 * folder a link leads to, which may be a repository.
 */
function isRegularFile(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat.isFile();
  } catch {
    return false;
  }
}

export function writeSettingsText(
  path: string,
  text: string,
  options: {
    /**
     * What the new text was made from, `undefined` for no file. An agent that saved in the meantime
     * keeps its version. Leave it out to write whatever is there.
     */
    previous?: string | undefined;
    /** Readable by its owner only, whatever it was. */
    private?: boolean;
    /** Keep an existing regular-file backup instead of overwriting it. Defaults to true. */
    preserveBackup?: boolean;
    replaceFile?: ReplaceFile;
  } = {},
): void {
  const target = settingsTarget(path);
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const exists = existsSync(target);
  // A rename would replace a read-only file without a word, and someone made it read-only.
  if (exists) assertWritable(target);
  assertWritable(directory);
  const mode = exists && !options.private ? statSync(target).mode & 0o777 : 0o600;
  const backupPath = `${path}.salidium-backup`;
  if (exists && !(options.preserveBackup !== false && isRegularFile(backupPath)))
    replaceWhole(backupPath, readFileSync(target), mode, renameSync);
  replaceWhole(target, text, mode, (temporary) => {
    if ('previous' in options && readSettingsText(path) !== options.previous)
      throw new ChangedMeanwhile(`${path} was changed by another program just now. Try again`);
    (options.replaceFile ?? renameSync)(temporary, target);
  });
}

/** Writes one complete, flushed file beside `path` and lets `replace` put it there, link or not. */
function replaceWhole(
  path: string,
  content: string | Buffer,
  mode: number,
  replace: ReplaceFile,
): void {
  const temporary = join(
    dirname(path),
    `.${basename(path)}.salidium-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    const descriptor = openSync(temporary, 'wx', mode);
    try {
      writeFileSync(descriptor, content);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    chmodSync(temporary, mode);
    replace(temporary, path);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* Never hide the original write, flush, or replace failure. */
    }
    throw error;
  }
}
