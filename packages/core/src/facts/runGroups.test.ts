import type { SessionPage } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { sessionFrom, type Tell } from '../testing/examplePagesBuilder.ts';
import { copiedCommands, recordedLines } from './copied.ts';
import { runGroups } from './runGroups.ts';
import { wordsIn } from './words.ts';

// What is true of several runs stands on the page once.

const say = wordsIn('UTC');
const passed = (n: number) => ` Test Files  1 passed (1)\n      Tests  ${n} passed (${n})\n`;
const test = (b: EventBuilder, id: string, file: string, n = 11) =>
  b.command(id, `npx vitest run src/${file}.test.ts`, passed(n), { exitCode: 0 });
const pageFrom = (tell: Tell, more = {}) =>
  sessionFrom((b) => [b.turnStarted('Do it'), ...tell(b), b.turnEnded('Done.')], more).page;
/** The lines of the runs and of what came after them. */
const linesOf = (page: SessionPage) => {
  const lines = recordedLines(say, page).map((line) => line.replaceAll('\u00a0', ' '));
  return lines.slice(
    lines.findIndex((line) => line.startsWith('Last run')) + 1,
    lines.findIndex((line) => line.startsWith('Changes: ')),
  );
};

/** Three runs. After the first a file changed, and after all of them something may have. */
const three: Tell = (b) => [
  test(b, 'c1', 'a', 32),
  b.edit('e1', '/repo/app/src/cart.ts', 1, 1),
  test(b, 'c2', 'b', 65),
  b.command('c3', 'npm test | tail -3', 'done', { exitCode: 0 }),
  b.command('c4', 'node bin/parcel.js', '', { exitCode: 0 }),
];

describe('what came after the runs', () => {
  it('stands once below the last of them when it came after all, and else at its own', () => {
    expect(linesOf(pageFrom(three))).toEqual([
      'npx vitest run src/b.test.ts, 10:30: 65 passed',
      'npx vitest run src/a.test.ts, 10:30: 32 passed',
      'Changed after this run: src/cart.ts',
      'npm test, 10:30: no result recorded',
      'The exit code of this check is not recorded, and its output does not show whether it passed.',
      'These 2 passed runs may have covered only a part of the tests.',
      'Executed after these 3 runs and may have modified files: bin/parcel.js',
    ]);
  });

  it('holds each kind of change, and keeps at each run what others have not', () => {
    const page = pageFrom(
      (b) => [
        test(b, 'c1', 'a'),
        b.edit('e1', '/repo/app/src/one.ts', 1, 1),
        b.command('m1', 'rm src/old.ts && echo x > src/own.ts', '', { exitCode: 0 }),
        b.command('c2', 'npx tsc --noEmit', '', { exitCode: 0 }),
        b.edit('e2', '/repo/app/src/two.ts', 1, 1),
        b.edit('e3', '/repo/app/README.md', 1, 1),
      ],
      {
        others: [
          { path: 'src/one.ts', at: '2026-08-16T11:00:00.000Z', session: 's:1', tree: 'same' },
        ],
      },
    );
    const { all, shown } = runGroups(say, page);
    expect(shown.map(({ after }) => after.changed.map((one) => one.path))).toEqual([
      ['src/one.ts'],
      [],
    ]);
    expect(all?.after.changed.map((one) => one.path)).toEqual(['src/two.ts', 'README.md']);
    expect(linesOf(page).slice(-2)).toEqual([
      'Changed after these 2 runs: src/two.ts, README.md',
      'Changed after these 2 runs by another session in this folder, most recently at 11:00: src/one.ts',
    ]);
  });

  it('is compared only where a list is whole', () => {
    const page = pageFrom(three);
    const [first] = page.facts.after;
    if (!first) throw new Error('nothing after the first run');
    first.less = { wrote: 2 };
    expect(linesOf(page).filter((line) => line.startsWith('Executed later'))).toEqual([
      'Executed later and may have modified files: bin/parcel.js, and 2 more commands',
      'Executed later and may have modified files: bin/parcel.js',
      'Executed later and may have modified files: bin/parcel.js, and 2 more commands',
    ]);
  });

  it('is said of the runs that are shown, and whole at those behind a press', () => {
    // Before each edit one run, so that each is a group of its own.
    const page = pageFrom((b) =>
      ['a', 'b', 'c', 'd', 'e'].flatMap((file, at) => [
        test(b, `c${at}`, file),
        b.edit(`e${at}`, `/repo/app/src/${file}.ts`, 1, 1),
      ]),
    );
    const { shown, rest, all } = runGroups(say, page);
    const names = (list: typeof shown) =>
      list.map(({ runs, after }) => [
        runs.map(({ command }) => command.at(-9)).join(''),
        after.changed.map(({ path }) => path.at(4)).join(''),
      ]);
    expect(names(shown)).toEqual([
      ['e', ''],
      ['d', 'd'],
      ['c', 'cd'],
    ]);
    expect(all?.after.changed.map(({ path }) => path)).toEqual(['src/e.ts']);
    expect(names(rest)).toEqual([
      ['b', 'bcde'],
      ['a', 'abcde'],
    ]);
    // Nothing stands behind a press in a text, so all are compared there.
    expect(linesOf(page).filter((line) => line.includes('src/e.ts'))).toEqual([
      'Changed after these 5 runs: src/e.ts',
    ]);
  });

  it('counts a command as often as it ran after the newest of them', () => {
    const build = (b: EventBuilder, id: string) =>
      b.command(id, 'node build.js', '', { exitCode: 0 });
    const page = pageFrom((b) => [
      test(b, 'c1', 'a'),
      build(b, 'b1'),
      build(b, 'b2'),
      test(b, 'c2', 'b'),
      build(b, 'b3'),
    ]);
    expect(linesOf(page).filter((line) => line.includes('build.js'))).toEqual([
      'Executed after these 2 runs and may have modified files: build.js',
    ]);
  });

  it('names the time of a run that is not the newest with a result', () => {
    const after = (command: string, output: string, minutes = 1) =>
      linesOf(
        pageFrom((b) => [
          b.command('c1', 'npx tsc --noEmit', '', { exitCode: 0 }),
          b.edit('e1', '/repo/app/src/cart.ts', 1, 1),
          b.command('m1', 'node build.js', '', { exitCode: 0 }),
          // Each entry comes five seconds after the one before it.
          ...Array.from({ length: 12 * minutes }, (_, n) => b.message(`Step ${n}`)),
          b.command('c2', command, output, { exitCode: 0 }),
        ]),
      ).filter((line) => /^(?:Changed|Executed)/.test(line));
    const named = [
      'Changed after the run at 10:30: src/cart.ts',
      'Executed after the run at 10:30 and may have modified files: build.js',
    ];
    expect(after('npx vitest run', passed(65))).toEqual(named);
    const filtered = 'node --test | grep -E "^ℹ (tests|pass)"';
    expect(after(filtered, 'ℹ tests 9\nℹ pass 9\n')).toEqual(named);
    // The newer run has no result, or its time is the same one.
    const plain = [
      'Changed after this run: src/cart.ts',
      'Executed later and may have modified files: build.js',
    ];
    expect(after('npx vitest run | tail -1', 'done')).toEqual(plain);
    expect(after('npx vitest run', passed(65), 0)).toEqual(plain);
  });

  it('is not divided when there is one group', () => {
    const page = pageFrom((b) => [test(b, 'c1', 'a'), b.edit('e1', '/repo/app/src/cart.ts', 1, 1)]);
    expect(runGroups(say, page).all).toBeUndefined();
    expect(linesOf(page)).toEqual([
      'npx vitest run src/a.test.ts, 10:30: 11 passed',
      'This run may have covered only a part of the tests.',
      'Changed after this run: src/cart.ts',
    ]);
  });
});

describe('what limits several runs that passed', () => {
  it('stands once below them', () => {
    const page = pageFrom((b) => [
      ...Array.from({ length: 14 }, (_, n) => test(b, `c${n}`, `part${n}`, n + 1)),
      b.command('t1', 'npx tsc --noEmit', '', { exitCode: 0 }),
    ]);
    const lines = linesOf(page);
    expect(lines.filter((line) => line.includes('a part of the tests'))).toEqual([
      'These 14 runs may have covered only a part of the tests.',
    ]);
    expect(lines).toHaveLength(15 + 1 + 1);
    expect(lines.at(-1)).toBe('No later changes are recorded in this session.');
    const [group] = runGroups(say, page).shown;
    expect(group?.sets.map(({ runs, quiet }) => [runs.length, quiet])).toEqual([
      [14, true],
      [1, true],
    ]);
  });

  it('is told apart by the folder, and one alone says it itself', () => {
    const run = (b: EventBuilder, id: string, folder: string) =>
      b.command(id, `cd ${folder} && npx vitest run`, passed(3), { exitCode: 0 });
    const page = pageFrom((b) => [
      run(b, 'c1', '/repo/api'),
      b.command('c2', 'cd /repo/api && npx tsc --noEmit', '', { exitCode: 0 }),
      run(b, 'c3', '/repo/web'),
    ]);
    expect(linesOf(page).filter((line) => line.includes('folder'))).toEqual([
      'Run in another folder, “web”.',
      'These 2 runs took place in another folder, “api”.',
    ]);
  });

  it('stays at a run that has more to say', () => {
    const page = pageFrom((b) => [
      test(b, 'c1', 'a'),
      test(b, 'c2', 'b'),
      b.command('c3', 'npx vitest run src/c.test.ts', passed(5), { exitCode: 1 }),
    ]);
    const lines = linesOf(page);
    expect(lines).toContain('These 2 runs may have covered only a part of the tests.');
    expect(lines).toContain('This run may have covered only a part of the tests.');
  });
});

describe('the press that copies commands', () => {
  const press = (tell: Tell) => copiedCommands(say, pageFrom(tell).facts);
  const edit = (b: EventBuilder, id: string) => b.edit(id, `/repo/app/src/${id}.ts`, 1, 1);

  it('is one for all that ran before a later change', () => {
    expect(press(three)).toEqual({
      label: 'Copy the 3 commands to run them again',
      text: 'npx vitest run src/b.test.ts\nnpx vitest run src/a.test.ts\nnpm test',
    });
  });

  it('says that they are the oldest when nothing changed after another one', () => {
    expect(press((b) => [test(b, 'c1', 'a'), edit(b, 'e1'), test(b, 'c2', 'b')])).toEqual({
      label: 'Copy the oldest command to run it again',
      text: 'npx vitest run src/a.test.ts',
    });
    expect(
      press((b) => [test(b, 'c1', 'a'), test(b, 'c2', 'b'), edit(b, 'e1'), test(b, 'c3', 'c')]),
    ).toEqual({
      label: 'Copy the 2 oldest commands to run them again',
      text: 'npx vitest run src/b.test.ts\nnpx vitest run src/a.test.ts',
    });
  });
});
