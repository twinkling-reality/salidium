import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { expect, it } from 'vitest';
import { REDUCER_VERSION } from './createInitialState.ts';

/*
 * What a session looks like is stored: its checkpoint, its change log and its summary. They are
 * derived again only when REDUCER_VERSION changes. A rule that changes without it leaves old
 * sessions judged by the old rule and new ones by the new rule, with nothing to tell them apart.
 *
 * When this fails, some file that decides a stored result changed. Raise REDUCER_VERSION, unless
 * the version here was never released or the change cannot alter a result, and record the new pair.
 */
const RECORDED = { version: '1.16.0', source: 'be10836b80675d02' };

const ENTRIES = ['reducer.ts', 'createInitialState.ts', '../projections/summarizeSession.ts'];

/** The entries and every file of this package they import, directly or not. */
function filesBehindTheState(): string[] {
  const files = new Set<string>();
  const waiting = ENTRIES.map((entry) => join(import.meta.dirname, entry));
  for (let file = waiting.pop(); file; file = waiting.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const [, path = ''] of readFileSync(file, 'utf8').matchAll(/ from '(\.[^']+)'/g))
      waiting.push(join(dirname(file), path));
  }
  return [...files].sort();
}

/** Lines that are only a comment do not count, and neither do line ends. */
const code = (file: string) =>
  readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => !/^\s*(\/\/|\/?\*|$)/.test(line))
    .join('\n');

it('raises the reducer version when a rule behind a stored result changes', () => {
  const files = filesBehindTheState();
  const names = files.map((file) => relative(join(import.meta.dirname, '..'), file));
  // The walk is worth nothing if it stops at the first file.
  expect(names.map((name) => name.replaceAll('\\', '/'))).toEqual(
    expect.arrayContaining(['state/reviewRules.ts', 'verification/judgeRuns.ts']),
  );
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${code(file)}\n`);
  expect({ version: REDUCER_VERSION, source: hash.digest('hex').slice(0, 16) }).toEqual(RECORDED);
});
