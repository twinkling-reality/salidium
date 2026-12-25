import { type ExamplePage, examplePages } from '@salidium/core/testing/examplePages';
import type { After, Facts, Run } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { closePages, openPages } from '../../testing/openPages.tsx';
import { say } from './parts.tsx';

// What is true of several runs stands on the page once.

const example: ExamplePage = examplePages.changedAfter;
const { page } = example;
const [first] = page.facts.runs;
if (!first) throw new Error('the example has no run');
const run = (command: string, after: number, more: Partial<Run> = {}): Run => ({
  ...{ command, check: command, rerun: { command }, at: first.at, end: 'passed', part: true },
  ...{ after, ...more },
});
const nothing: After = { changed: [], perhaps: [], wrote: [], others: [], pauses: 0 };

/** The recorded facts as text, without what stands behind a press, and the names of the presses. */
async function shows(facts: Partial<Facts>) {
  const shown = await openPages(`#/next/s/${encodeURIComponent(page.id)}`, [
    { ...example, page: { ...page, facts: { ...page.facts, others: [], ...facts } } },
  ]);
  const html = shown
    .html()
    .replace(/<wbr\/?>/g, '')
    .replace(/<details.*?<\/details>/gs, '|');
  await shown.unmount();
  const from = html.indexOf(say.lastRun({ ...page.facts, ...facts }) ?? '');
  const text = html
    .slice(from)
    .replace(/<[^>]*>+/g, '|')
    .replace(/\|+/g, '|')
    .replaceAll('\u00a0', ' ');
  return text.split('|').filter((line) => line.trim());
}

afterEach(closePages);

describe('what came after several groups of runs', () => {
  const wrote = [{ what: 'bin/parcel.js', times: 1, step: 'c4' }];
  const cart = { path: 'src/cart.ts', at: first.at, kind: 'code' as const };

  it('stands once below the last of them, with one press for all commands', async () => {
    const lines = await shows({
      runs: [
        run('npx vitest run src/b.test.ts', 0),
        run('npx vitest run src/a.test.ts', 1),
        run('npm test', 0, { end: 'unknown', why: 'empty', part: undefined }),
      ],
      after: [
        { ...nothing, wrote },
        { ...nothing, wrote, changed: [cart] },
      ],
    });
    const at = [
      'src/b.test.ts',
      'src/a.test.ts',
      'Changed after this run',
      'cart.ts',
      'npm test',
      'These 2 passed runs covered only a part of the tests.',
      'Executed after these 3 runs and may have modified files.',
      'bin/parcel.js',
      'Copy the 3 commands to run them again',
    ].map((line) => lines.indexOf(line));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    for (const once of ['bin/parcel.js', 'cart.ts'])
      expect(lines.filter((line) => line === once)).toHaveLength(1);
    expect(lines.filter((line) => /^Copy the .*command/.test(line))).toHaveLength(1);
  });
});

describe('runs that passed', () => {
  it('fold behind a press with what limits all of them, and say it once', async () => {
    const lines = await shows({
      runs: Array.from({ length: 14 }, (_, n) => run(`npx vitest run src/part${n}.test.ts`, 0)),
      after: [nothing],
    });
    expect(lines.filter((line) => /^src\/part\d+\.test\.ts$/.test(line))).toHaveLength(3);
    expect(lines.filter((line) => line.includes('a part of the tests'))).toEqual([
      'These 14 runs covered only a part of the tests.',
    ]);
  });
});
