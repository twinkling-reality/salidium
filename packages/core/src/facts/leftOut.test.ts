import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { sessionFrom } from '../testing/examplePagesBuilder.ts';
import { wordsIn } from './words.ts';

// Changed files that no commit of the session has.

const say = wordsIn('UTC');
const [PAY, CART, FRESH] = ['pay', 'cart', 'fresh'].map((name) => `/repo/app/src/${name}.ts`) as [
  string,
  string,
  string,
];

type Steps = (b: EventBuilder) => StoredEvent[][];
/** What a page says below its commits: how many files changed after them, and which they leave out. */
const told = (steps: Steps) => {
  const { facts } = sessionFrom((b) => [
    ...[b.turnStarted('Change it'), ...steps(b).flat()],
    b.turnEnded('Done.'),
  ]).page;
  return [say.behind(facts), say.leftOut(facts)].filter(Boolean);
};

const edit = (b: EventBuilder, id: string, path: string, added = 2, removed = 1) =>
  b.edit(id, path, added, removed);
const make = (b: EventBuilder, id: string, path: string) => [
  b.toolCalled(id, 'Write', { kind: 'fileWrite', path }),
  b.toolCompleted(id, 'Write', {
    kind: 'fileChanges',
    changes: [{ path, change: 'add', applied: true, linesAdded: 4, linesRemoved: 0 }],
  }),
];
const ran = (b: EventBuilder, id: string, command: string, output = '') =>
  b.command(id, command, output, { exitCode: 0 });
/** `files`: so many of them Git found in the commit. */
const commit = (b: EventBuilder, id: string, command: string, files: number) =>
  ran(
    b,
    id,
    command,
    `[main ${id.padEnd(7, 'abcdef0')}] Say it\n ${files} ${files > 1 ? 'files' : 'file'} changed, 3 insertions(+)\n`,
  );

const LEFT = 'Changes to 1 file are in no recorded commit.';

describe('files that a commit leaves out', () => {
  it('are counted when the commands and the number of Git say the same', () => {
    const two: Steps = (b) => [edit(b, 'e1', PAY), edit(b, 'e2', CART)];
    const one = 'git add src/pay.ts && git commit -m "Pay"';
    expect(told((b) => [...two(b), commit(b, 'c1', one, 1)])).toEqual([LEFT]);
    expect(told((b) => [...two(b), commit(b, 'c1', 'git add -A && git commit -m x', 2)])).toEqual(
      [],
    );
    expect(told((b) => [...two(b), commit(b, 'c1', 'git commit -m x -- src/pay.ts', 1)])).toEqual([
      LEFT,
    ]);
    // Somebody else staged a file, and it can be that one.
    expect(told((b) => [...two(b), commit(b, 'c1', one, 2)])).toEqual([]);
    // Git printed no number.
    expect(told((b) => [...two(b), ran(b, 'c1', one, '[main 4f2c1ab] Pay\n')])).toEqual([]);
  });

  it('are found behind a message of several lines', () => {
    const message = `git add src/pay.ts && git commit -m "$(cat <<'EOF'\nPay in cents\n\nAll of it -a, also src/cart.ts\nEOF\n)"`;
    expect(
      told((b) => [edit(b, 'e1', PAY), edit(b, 'e2', CART), commit(b, 'c1', message, 1)]),
    ).toEqual([LEFT]);
  });

  it('are the new ones that nobody added', () => {
    const all: Steps = (b) => [edit(b, 'e1', PAY), make(b, 'w1', FRESH)];
    expect(told((b) => [...all(b), commit(b, 'c1', 'git commit -am x', 1)])).toEqual([LEFT]);
    expect(
      told((b) => [
        ...all(b),
        ran(b, 'a1', 'git add src/fresh.ts'),
        commit(b, 'c1', 'git commit -am x', 2),
      ]),
    ).toEqual([]);
  });

  it('are no longer left out when a later commit has them', () => {
    expect(
      told((b) => [
        ...[edit(b, 'e1', PAY), edit(b, 'e2', CART)],
        commit(b, 'c1', 'git add src/pay.ts && git commit -m x', 1),
        commit(b, 'c2', 'git add src/cart.ts && git commit -m y', 1),
      ]),
    ).toEqual([]);
  });

  it('stand beside those that changed after the commit', () => {
    expect(
      told((b) => [
        ...[edit(b, 'e1', PAY), edit(b, 'e2', CART)],
        commit(b, 'c1', 'git add src/pay.ts && git commit -m x', 1),
        edit(b, 'e3', PAY),
      ]),
    ).toEqual([
      '1 file changed after this commit.',
      'Changes to 1 other file are in no recorded commit.',
    ]);
  });

  it('stay staged when a commit names other files', () => {
    expect(
      told((b) => [
        ...[edit(b, 'e1', PAY), ran(b, 'a1', 'git add src/pay.ts'), edit(b, 'e2', CART)],
        commit(b, 'c1', 'git commit -m x src/cart.ts', 1),
      ]),
    ).toEqual([LEFT]);
  });

  it('have the change that was made after the file was added', () => {
    const steps: Steps = (b) => [
      ...[edit(b, 'e1', PAY), ran(b, 'a1', 'git add src/pay.ts'), edit(b, 'e2', PAY)],
      commit(b, 'c1', 'git commit -m x', 1),
    ];
    expect(told(steps)).toEqual([LEFT]);
  });

  it('are new to Git again when a commit has them as deleted', () => {
    expect(
      told((b) => [
        ran(b, 'r1', 'rm src/pay.ts'),
        commit(b, 'c1', 'git add -A && git commit -m x', 1),
        ...[make(b, 'w1', PAY), edit(b, 'e1', CART)],
        commit(b, 'c2', 'git commit -am y', 1),
      ]),
    ).toEqual([LEFT]);
  });

  it('are not told when Git may have put them back since', () => {
    const three: Steps = (b) => [
      ...[edit(b, 'e1', PAY), edit(b, 'e2', CART), make(b, 'w1', FRESH)],
      commit(b, 'c1', 'git add src/pay.ts && git commit -m x', 1),
    ];
    expect(told((b) => [...three(b), ran(b, 's1', 'git checkout -- src/cart.ts')])).toEqual([
      'Changes to at least 1 file are in no recorded commit.',
    ]);
    // A stash without more words leaves what is new.
    expect(told((b) => [...three(b), ran(b, 's1', 'git stash')])).toEqual([
      'Changes to at least 1 file are in no recorded commit.',
    ]);
    expect(told((b) => [...three(b), ran(b, 's1', 'git stash -u')])).toEqual([]);
    expect(
      told((b) => [...three(b), ran(b, 's1', 'git stash && npm test; git stash pop')]),
    ).toEqual(['Changes to 2 files are in no recorded commit.']);
  });

  it('are not told when a file may be as it was before', () => {
    const back: Steps = (b) => [
      ...[edit(b, 'e1', PAY), edit(b, 'e2', CART, 1, 1), edit(b, 'e3', CART, 1, 1)],
      commit(b, 'c1', 'git add src/pay.ts && git commit -m x', 1),
    ];
    expect(told(back)).toEqual([]);
    // With another number of lines than before it is not.
    const other: Steps = (b) => [
      ...[edit(b, 'e1', PAY), edit(b, 'e2', CART, 1, 1), edit(b, 'e3', CART, 2, 1)],
      commit(b, 'c1', 'git add src/pay.ts && git commit -m x', 1),
    ];
    expect(told(other)).toEqual([LEFT]);
  });
});

describe('a new file that was committed and then deleted', () => {
  const all = 'git add -A && git commit -m x';
  const both = (files: number): Steps => {
    return (b) => [
      make(b, 'm1', FRESH),
      commit(b, 'c1', all, files),
      ran(b, 'r1', 'rm src/fresh.ts'),
    ];
  };
  const CHANGED = 'ile changed after this commit.';

  it('changed after that commit, though the session does not count it any more', () => {
    expect(told(both(1))).toEqual([`1 f${CHANGED}`]);
    // Somebody else staged a file, so Git may have left this one out.
    expect(told(both(2))).toEqual([`Possibly 1 f${CHANGED}`]);
  });

  it('is no change when the commit did not take it, or a later one took that too', () => {
    const tracked = 'git commit -am x';
    expect(
      told((b) => [
        ...[make(b, 'm1', FRESH), edit(b, 'e1', PAY), commit(b, 'c1', tracked, 1)],
        ran(b, 'r1', 'rm src/fresh.ts'),
      ]),
    ).toEqual([]);
    expect(told((b) => [...both(1)(b), commit(b, 'c2', tracked, 1)])).toEqual([]);
  });

  it('is left out of a later commit that takes only another file', () => {
    const one = 'git add src/pay.ts && git commit -m "Pay"';
    expect(told((b) => [...both(1)(b), edit(b, 'e1', PAY), commit(b, 'c2', one, 1)])).toEqual([
      LEFT,
    ]);
  });
});
