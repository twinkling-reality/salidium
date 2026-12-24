import { randomBytes } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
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
  return existsSync(target) ? readFileSync(target, 'utf8') : undefined;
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
    throw new Error(`${path} is not valid JSON, so it was not changed`);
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

export function writeProviderSettings(
  path: string,
  value: unknown,
  replaceFile: ReplaceFile = renameSync,
): void {
  writeSettingsText(path, settingsJson(value), { replaceFile });
}

/**
 * Replaces the settings with one complete, flushed file, written beside the real one so the
 * replacement is a rename. What was there is copied beside the path the agent reads, not into the
 * folder a link leads to, which may be a repository.
 */
export function writeSettingsText(
  path: string,
  text: string,
  options: {
    /** What the new text was made from. An agent that saved in the meantime keeps its version. */
    previous?: string;
    /** Readable by its owner only, whatever it was. */
    private?: boolean;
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
  if (exists) {
    copyFileSync(target, `${path}.salidium-backup`);
    chmodSync(`${path}.salidium-backup`, mode);
  }
  const temporary = join(
    directory,
    `.${basename(target)}.salidium-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    const descriptor = openSync(temporary, 'wx', mode);
    try {
      writeFileSync(descriptor, text);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    chmodSync(temporary, mode);
    if (options.previous !== undefined && readFileSync(target, 'utf8') !== options.previous)
      throw new Error(`${path} was changed by another program just now. Run this again`);
    (options.replaceFile ?? renameSync)(temporary, target);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* Never hide the original write, flush, or replace failure. */
    }
    throw error;
  }
}
