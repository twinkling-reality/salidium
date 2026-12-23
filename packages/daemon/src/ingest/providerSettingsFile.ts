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
 * Reading and writing an agent's own settings file, for everything that adds or removes hooks.
 * People keep these files in a folder of dotfiles and link to them, so the file at the path may be
 * a link, or sit in a linked folder. The link is theirs: it is followed, never replaced.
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

export function readProviderSettings(path: string): Record<string, unknown> {
  const target = settingsTarget(path);
  if (!existsSync(target)) return {};
  const text = readFileSync(target, 'utf8');
  if (!text.trim()) return {};
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${path} is not a JSON object`);
  return value as Record<string, unknown>;
}

function assertWritable(path: string): void {
  try {
    accessSync(path, constants.W_OK);
  } catch {
    throw new Error(`${path} is read-only, so the hooks in it were not changed`);
  }
}

/**
 * Replaces the settings with one complete, flushed file, written beside the real one so the
 * replacement is a rename. What was there is copied beside the path the agent reads, not into the
 * folder a link leads to, which may be a repository.
 */
export function writeProviderSettings(
  path: string,
  value: unknown,
  replaceFile: ReplaceFile = renameSync,
): void {
  const target = settingsTarget(path);
  const directory = dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const exists = existsSync(target);
  // A rename would replace a read-only file without a word, and someone made it read-only.
  if (exists) assertWritable(target);
  assertWritable(directory);
  if (exists) copyFileSync(target, `${path}.salidium-backup`);
  const mode = exists ? statSync(target).mode & 0o777 : 0o600;
  const temporary = join(
    directory,
    `.${basename(target)}.salidium-${process.pid}-${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    const descriptor = openSync(temporary, 'wx', mode);
    try {
      writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    chmodSync(temporary, mode);
    replaceFile(temporary, target);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* Never hide the original write, flush, or replace failure. */
    }
    throw error;
  }
}
