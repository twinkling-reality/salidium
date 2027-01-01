import { type ExamplePage, examplePages } from '@salidium/core/testing/examplePages';
import type { After, Facts, PageTurn, Run } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { closePages, openPages } from '../../testing/openPages.tsx';
import { placeOf } from './parts.tsx';

// What is true of several runs stands on the page once.

const example: ExamplePage = examplePages.changedAfter;
const { page } = example;
const [first] = page.facts.runs;
if (!first) throw new Error('the example has no run');
const run = (command: string, after: number, more: Partial<Run> = {}): Run => ({
  ...{ command, check: command, rerun: { command }, at: first.at, end: 'passed', part: true },
  ...{ after, ...more },
});
/** So many minutes after the first run of the example. */
const after = (minutes: number) => new Date(Date.parse(first.at) + minutes * 60_000).toISOString();
const nothing: After = { changed: [], perhaps: [], wrote: [], others: [], pauses: 0 };

type Found = NonNullable<ReturnType<Awaited<ReturnType<typeof openPages>>['findByAttr']>>;

/** The record as text, line by line. `all`: also what stands behind a press. */
async function shows(facts: Partial<Facts>, all = false, turns: PageTurn[] = page.turns) {
  const shown = await openPages(`#/s/${encodeURIComponent(page.id)}`, [
    { ...example, page: { ...page, turns, facts: { ...page.facts, others: [], ...facts } } },
  ]);
  const lines: string[] = [];
  const read = (node: Found, isClosed = false) => {
    for (const one of node.childNodes) {
      if (one.nodeType === 3) lines.push(one.nodeValue?.replaceAll('\u00a0', ' ') ?? '');
      if (one.nodeType !== 1 || (isClosed && one.tagName !== 'SUMMARY')) continue;
      read(one, !all && one.tagName === 'DETAILS' && !one.hasAttribute('open'));
    }
  };
  const record = shown.findByAttr('id', placeOf.changed);
  if (!record) throw new Error('no record');
  read(record);
  await shown.unmount();
  return lines.filter((line) => line.trim());
}

afterEach(closePages);

describe('what came after several groups of runs', () => {
  const wrote = [{ what: 'bin/parcel.js', times: 1, step: 'c4' }];
  const cart = { path: 'src/cart.ts', at: first.at, kind: 'code' as const };

  it('stands once behind the last of them', async () => {
    const lines = await shows({
      runs: [
        run('npx vitest run src/b.test.ts', 0),
        run('npx vitest run src/a.test.ts', 1, { at: after(-9) }),
        run('npm test', 0, { at: after(1), end: 'unknown', why: 'empty', part: undefined }),
      ],
      after: [
        { ...nothing, wrote },
        { ...nothing, wrote, changed: [cart] },
      ],
    });
    const at = [
      '1 file changed after the tests in a.test.ts passed.',
      'Tests passed in a.test.ts',
      'cart.ts',
      'Tests passed in b.test.ts',
      'Tests, no result recorded',
      '1 command may have changed files',
    ].map((line) => lines.indexOf(line));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    for (const once of ['1 command may have changed files', 'cart.ts'])
      expect(lines.filter((line) => line === once)).toHaveLength(1);
    // What runs a check again stands in its own line, which is closed here.
    expect(lines.filter((line) => /Copy/.test(line))).toEqual([]);
  });
});

describe('a number that was changed in a test', () => {
  it('stands directly below the finding', async () => {
    const lines = await shows({
      runs: [run('npm test', 0)],
      after: [nothing],
      numbers: [{ path: 'test/edi.test.js', before: 'is(1353)', now: 'is(1352)' }],
      started: [{ label: 'npm start', at: first.at }],
      others: [{ path: 'src/a.ts', session: 'other', name: 'Another', at: first.at, tree: 'same' }],
      cut: 1,
    });
    const at = [
      'Tests passed, but may have run only in part.',
      'A number in a test file was changed',
      'Tests passed',
      'npm start',
      'a.ts',
      'by another session',
    ].map((line) => lines.indexOf(line));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    // What else is known only in part stands with the facts of the whole session.
    expect(lines.filter((line) => /note/.test(line))).toEqual([]);
  });
});

describe('runs that passed', () => {
  it('fold behind a press, and each says of which file its tests were', async () => {
    const lines = await shows({
      runs: Array.from({ length: 14 }, (_, n) => run(`npx vitest run src/part${n}.test.ts`, 0)),
      after: [nothing],
    });
    expect(lines.filter((line) => /^Tests passed in part\d+\.test\.ts$/.test(line))).toHaveLength(
      3,
    );
    expect(lines).toContain('and 11 more checks');
    expect(lines[0]).toBe('All checks passed, but the tests may have run only in part.');
  });

  it('say in a word that they ran only a part, and in the opened line what that means', async () => {
    const facts = {
      runs: [
        run('npm test', 0, { part: undefined }),
        run('npm test -- -t cart', 0),
        run('npx vitest run src/cart.test.ts', 0),
        run('npm run check', 0, { part: undefined, where: { name: 'api', inside: false } }),
      ],
      after: [nothing],
    };
    const lines = await shows(facts);
    const at = lines.indexOf('Tests passed');
    expect(lines[at + 1]).not.toBe('in part');
    expect(lines[lines.indexOf('Tests passed', at + 1) + 1]).toBe('in part');
    expect(lines.filter((line) => line === 'in part')).toHaveLength(1);
    expect(lines).toContain('api');
    const said = (shown: string[]) =>
      shown.filter((line) => /^This run (?:may have covered|took place)/.test(line)).length;
    expect(said(lines)).toBe(0);
    expect(said(await shows(facts, true))).toBeGreaterThan(1);
  });
});

describe('a run on other files than those that the agent left', () => {
  it('says in its line how it ended and what was different', async () => {
    const short = (failed: number) => {
      const { after: _, rerun, ...one } = run('npm test', 0, { part: undefined });
      return {
        ...one,
        end: failed ? ('failed' as const) : ('passed' as const),
        counts: { failed },
      };
    };
    const facts: Partial<Facts> = {
      apart: [
        { kind: 'trial', run: short(2), file: '/a/long/way/to/size.ts', was: 'up', now: 'down' },
        { kind: 'stash', run: { ...short(0), at: after(1) } },
        { kind: 'other', run: { ...short(0), at: after(2) }, on: 'main' },
      ],
    };
    const lines = await shows(facts);
    expect(lines).toContain('2 tests failed with a temporary change in size.ts');
    expect(lines).toContain('Tests passed with the changes put aside');
    expect(lines).toContain('Tests passed on main');
    expect(lines.join()).not.toContain('/a/long/way');
    expect((await shows(facts, true)).join()).toContain('With “down” instead of “up”');
  });
});

describe('commits that follow one another', () => {
  const turnsWith = (n: number, more: object = {}): PageTurn[] => {
    const [turn] = page.turns;
    if (!turn) throw new Error('the example has no request');
    const commits = Array.from({ length: n }, (_, at) => ({ at: after(at / 10), ...more }));
    return [{ ...turn, did: { ...turn.did, commits } }];
  };
  const facts: Partial<Facts> = { runs: [], after: [], git: { commits: 0 } };

  it('are one line where there are more than three, and stand in it one by one', async () => {
    const closed = await shows(facts, false, turnsWith(12, { branch: 'main' }));
    expect(closed).toContain('12 commits on main');
    expect(closed).not.toContain('Committed on main');
    const open = await shows(facts, true, turnsWith(12, { branch: 'main' }));
    expect(open.filter((line) => line === 'Committed on main')).toHaveLength(12);
    const few = await shows(facts, false, turnsWith(3));
    expect(few.filter((line) => line === 'Committed')).toHaveLength(3);
  });
});

describe('numbers of a run whose end is not in the record', () => {
  const linesOf = async (why: Run['why']) =>
    shows({
      runs: [run('npm test', 0, { end: 'unknown', counts: { passed: 27 }, why })],
      after: [nothing],
    });

  it('stand as its result where they show that all of its tests passed', async () => {
    const lines = await linesOf('tests-only');
    expect(lines).toContain('27 tests passed');
    expect(lines).not.toContain('Tests, no result recorded');
    expect(await linesOf('part-hidden')).toContain('Tests, no result recorded');
  });
});
