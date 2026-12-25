import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Body, oneSensitiveWrite } from '../testing/oneSensitiveWrite.ts';
import { factsOfCommand, sameFacts } from './facts.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

const ROOT = join(import.meta.dirname, '../../../..');
const files = (folder: string): string[] =>
  readdirSync(join(ROOT, folder), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(?:md|tsx?|html|css|json)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();

/** Pieces of the sources and documents of this repository, cut anywhere between two lines. */
const bodies: Body[] = ['docs', 'packages/core/src', 'packages/ui/src', 'packages/cli/src']
  .flatMap(files)
  .flatMap((file) => {
    const lines = readFileSync(file, 'utf8').split('\n');
    const pieces: Body[] = [];
    for (let at = 0; at < lines.length; at += 80)
      pieces.push({ name: `a${extname(file)}`, text: lines.slice(at, at + 40).join('\n') });
    return pieces;
  });

const COMMANDS = Number(process.env.COMMANDS ?? 500);
const SEED = Number(process.env.SEED ?? 1) * 1_000_000;

/** Which files the command changes and which checks it runs. */
const done = (command: string) =>
  factsOfCommand(command).flatMap(({ is, path, change, check, folder }) =>
    is === 'file' || is === 'check' ? [{ is, path, change, check, folder }] : [],
  );

describe('of a command with one statement that writes a sensitive file', () => {
  it('only the text of that statement goes, and all of it', () => {
    const wrong: unknown[] = [];
    for (let seed = SEED; seed < SEED + COMMANDS; seed += 1) {
      const { before, statement, after, values } = oneSensitiveWrite(seed, bodies);
      const command = before + statement + after;
      const kept = withoutSensitiveWrites(command);
      const inside = kept.slice(before.length, kept.length - after.length);
      const says = [
        !kept.startsWith(before) || !kept.endsWith(after) ? 'other text goes' : '',
        values.some((value) => inside.includes(value)) ? 'a value stays' : '',
        sameFacts(done(command), done(kept)) ? '' : 'a file or a check goes',
      ].filter(Boolean);
      if (says.length > 0) wrong.push({ seed, says, command, kept });
    }
    expect(wrong.slice(0, 3)).toEqual([]);
  }, 60_000);
});
