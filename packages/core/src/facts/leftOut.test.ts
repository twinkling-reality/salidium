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
const make = (b: EventBuilder, id: string, path: string, linesAdded = 4) => [
  b.toolCalled(id, 'Write', { kind: 'fileWrite', path }),
  b.toolCompleted(id, 'Write', {
    kind: 'fileChanges',
    changes: [{ path, change: 'add', applied: true, linesAdded, linesRemoved: 0 }],
  }),
];
const ran = (b: EventBuilder, id: string, command: string, output = '', exitCode = 0) =>
  b.command(id, command, output, { exitCode });
/** `files`: so many of them Git found in the commit. */
const commit = (b: EventBuilder, id: string, command: string, files: number) =>
  ran(
    b,
    id,
    command,
    `[main ${id.padEnd(7, 'abcdef0')}] Say it\n ${files} ${files > 1 ? 'files' : 'file'} changed, 3 insertions(+)\n`,
  );

/** The sentence about these files below `src`. */
const left = (...names: string[]) => {
  const files = `${names.length} file${names.length > 1 ? 's' : ''}`;
  const paths = names.map((name) => `src/${name}.ts`).join(' and ');
  return `Changes to ${files} are in no recorded commit of this session: ${paths}.`;
};

/** An edit of another file and of `pay`, of which a commit takes only `pay`. */
const one = 'git add src/pay.ts && git commit -m x';
const around =
  (before: Steps, after: Steps = () => []): Steps =>
  (b) => [...before(b), ...[edit(b, 'e8', PAY), commit(b, 'c8', one, 1)], ...after(b)];
const cart: Steps = (b) => [edit(b, 'e1', CART, 1, 1)];
const then =
  (command: string, output = '', exitCode = 0): Steps =>
  (b) => [ran(b, 'x1', command, output, exitCode)];
const all =
  (...steps: Steps[]): Steps =>
  (b) =>
    steps.flatMap((step) => step(b));

const SED = "sed -i '' s/a/b/ src/fresh.ts";
const LIB = '/repo/app/lib/fresh.ts';
/** A change of `cart` without its lines. */
const lost = (b: EventBuilder) => [
  b.toolCalled('w2', 'Write', { kind: 'fileWrite', path: CART }),
  b.toolCompleted('w2', 'Write', {
    kind: 'fileChanges',
    changes: [
      {
        ...{ path: CART, change: 'update', applied: true, linesUnknown: true },
        ...{ linesAdded: 0, linesRemoved: 0 },
      },
    ],
  }),
];

describe('files that a commit leaves out', () => {
  it('are counted when the commands and the number of Git say the same', () => {
    const two: Steps = (b) => [edit(b, 'e1', PAY), edit(b, 'e2', CART)];
    const one = 'git add src/pay.ts && git commit -m "Pay"';
    expect(told((b) => [...two(b), commit(b, 'c1', one, 1)])).toEqual([left('cart')]);
    expect(told((b) => [...two(b), commit(b, 'c1', 'git add -A && git commit -m x', 2)])).toEqual(
      [],
    );
    expect(told((b) => [...two(b), commit(b, 'c1', 'git commit -m x -- src/pay.ts', 1)])).toEqual([
      left('cart'),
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
    ).toEqual([left('cart')]);
  });

  it('are the new ones that nobody added', () => {
    const all: Steps = (b) => [edit(b, 'e1', PAY), make(b, 'w1', FRESH)];
    expect(told((b) => [...all(b), commit(b, 'c1', 'git commit -am x', 1)])).toEqual([
      left('fresh'),
    ]);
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
      left('cart').replace('1 file', '1 other file'),
    ]);
  });

  it('stay staged when a commit names other files', () => {
    expect(
      told((b) => [
        ...[edit(b, 'e1', PAY), ran(b, 'a1', 'git add src/pay.ts'), edit(b, 'e2', CART)],
        commit(b, 'c1', 'git commit -m x src/cart.ts', 1),
      ]),
    ).toEqual([left('pay')]);
  });

  it('have the change that was made after the file was added', () => {
    const steps: Steps = (b) => [
      ...[edit(b, 'e1', PAY), ran(b, 'a1', 'git add src/pay.ts'), edit(b, 'e2', PAY)],
      commit(b, 'c1', 'git commit -m x', 1),
    ];
    expect(told(steps)).toEqual([left('pay')]);
  });

  it('are new to Git again when a commit has them as deleted', () => {
    expect(
      told((b) => [
        ran(b, 'r1', 'rm src/pay.ts'),
        commit(b, 'c1', 'git add -A && git commit -m x', 1),
        ...[make(b, 'w1', PAY), edit(b, 'e1', CART)],
        commit(b, 'c2', 'git commit -am y', 1),
      ]),
    ).toEqual([left('pay')]);
  });

  it('are not told when Git may have put them back since', () => {
    const three: Steps = (b) => [
      ...[edit(b, 'e1', PAY), edit(b, 'e2', CART), make(b, 'w1', FRESH)],
      commit(b, 'c1', 'git add src/pay.ts && git commit -m x', 1),
    ];
    expect(told((b) => [...three(b), ran(b, 's1', 'git checkout -- src/cart.ts')])).toEqual([
      left('fresh').replace('to 1', 'to at least 1'),
    ]);
    // A stash without more words leaves what is new.
    expect(told((b) => [...three(b), ran(b, 's1', 'git stash')])).toEqual([
      left('fresh').replace('to 1', 'to at least 1'),
    ]);
    expect(told((b) => [...three(b), ran(b, 's1', 'git stash -u')])).toEqual([]);
    expect(
      told((b) => [...three(b), ran(b, 's1', 'git stash && npm test; git stash pop')]),
    ).toEqual([left('cart', 'fresh')]);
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
    expect(told(other)).toEqual([left('cart')]);
  });

  it('are known by each change that nobody took, also of a file that is gone', () => {
    const others: Array<[string, Steps, string[]]> = [
      ['deleted after an edit', all(cart, then('rm src/cart.ts')), ['cart']],
      [
        'new, whatever changed it since',
        (b) => [make(b, 'w1', FRESH), ran(b, 'x1', SED)],
        ['fresh'],
      ],
      [
        'new under a name that a committed file had before',
        (b) => [
          ...[make(b, 'w1', CART), ran(b, 'x1', 'git mv src/cart.ts src/basket.ts')],
          ...[commit(b, 'c1', 'git add -A && git commit -m x', 1), make(b, 'w2', CART)],
        ],
        ['cart'],
      ],
      [
        // Each name was that of the other, and an edit can have taken back what such a step did.
        'moved there and back before its change',
        (b) => [
          ...['mv src/cart.ts src/a.ts', 'mv src/a.ts src/cart.ts'].map((one, n) =>
            ran(b, `x${n}`, one),
          ),
          ...cart(b),
        ],
        [],
      ],
      ['new and empty', (b) => [make(b, 'w1', FRESH, 0)], ['fresh']],
      ['moved', all(cart, then('mv src/cart.ts src/basket.ts')), ['basket']],
      // Nobody knows the lines of the second change, so it can have taken back the first.
      ['of lines that nobody knows', (b) => [...cart(b), lost(b)], []],
      [
        'new and possibly gone',
        (b) => [make(b, 'w1', LIB), ran(b, 'x1', 'mv lib/ old/ && ls')],
        [],
      ],
    ];
    for (const [what, before, names] of others)
      expect(told(around(before)), what).toEqual(names.length ? [left(...names)] : []);
  });

  it('may be more when only the words of a command say that a file changed', () => {
    const TAX = "sed -i '' s/a/b/ src/tax.ts";
    expect(told(around(all(cart, then(TAX))))).toEqual([
      left('cart').replace('to 1', 'to at least 1'),
    ]);
  });

  it('are proven by each commit since their change, and by none before it', () => {
    const [first, more] = [commit, (b: EventBuilder) => edit(b, 'e2', '/repo/app/src/tax.ts')];
    const add = 'git add -A && git commit -m x';
    // Git put two files into the first commit, and nobody knows which one is the other.
    expect(
      told((b) => [...[edit(b, 'e0', FRESH), first(b, 'c0', add, 2)], ...around(cart)(b)]),
    ).toEqual([left('cart').replace('to 1', 'to at least 1')]);
    // Of two files it took one. The other one is left out too.
    expect(
      told((b) => [...[edit(b, 'e0', FRESH), more(b), first(b, 'c0', add, 1)], ...around(cart)(b)]),
    ).toEqual([left('cart').replace('to 1', 'to at least 1')]);
  });

  it('are not counted for sure when only a command names them, also under a new name', () => {
    for (const command of ['cp src/pay.ts src/fresh.ts', 'mv src/old.ts src/fresh.ts']) {
      const named: Steps = (b) => [ran(b, 'x1', command)];
      expect(told(around(named)), command).toEqual([]);
      expect(told(around(all(cart, named))), command).toEqual([
        left('cart').replace('to 1', 'to at least 1'),
      ]);
    }
  });

  it('are known beside a file that Git moved', () => {
    const moved = (b: EventBuilder) =>
      commit(b, 'c1', 'git mv src/pay.ts src/paid.ts && git commit -m x', 1);
    expect(told((b) => [edit(b, 'e1', CART), moved(b)])).toEqual([left('cart')]);
  });

  it('are not known when the commit before is one of so many commands that not all are read', () => {
    const many: Steps = (b) => [...Array(199).keys()].map((n) => ran(b, `s${n}`, 'git status'));
    const next: Steps = (b) => [
      edit(b, 'e9', '/repo/app/src/tax.ts'),
      commit(b, 'c9', 'git add src/tax.ts && git commit -m y', 1),
    ];
    expect(told(all(around(cart), many, next))).toEqual([]);
    expect(told(all(around(cart), (b) => many(b).slice(1), next))).toEqual([left('cart')]);
  });

  it('are named, three of them at most', () => {
    const made = ['a', 'b', 'c', 'd'].map((name) => `/repo/app/src/${name}.ts`);
    expect(
      told((b) => [
        ...[edit(b, 'e1', PAY), ...made.map((path, i) => edit(b, `m${i}`, path))],
        commit(b, 'c1', 'git add src/pay.ts && git commit -m x', 1),
      ]),
    ).toEqual([
      'Changes to 4 files are in no recorded commit of this session: src/a.ts, src/b.ts, src/c.ts and 1 more.',
    ]);
  });
});

describe('a file that a command may have put back as it was', () => {
  const MAYBE = left('cart').replace('Changes', 'Possibly changes');

  it('is not told when the command has its name in its words, before the commit or after it', () => {
    const back = [
      'git diff src/cart.ts | git apply -R',
      `python3 -c "import subprocess; subprocess.run(['git', 'checkout', '--', 'src/cart.ts'])"`,
      "sed -i '' 's/a = 1/a = 2/' src/cart.ts",
      'node scripts/undo.js src/cart.ts',
    ];
    for (const command of back) {
      expect(told(around(all(cart, then(command)))), command).toEqual([]);
      expect(told(around(cart, then(command))).slice(-1), command).not.toEqual([left('cart')]);
    }
    // The edit can have taken back what the command did before it.
    expect(told(around(all(then("sed -i '' 's/a = 1/a = 2/' src/cart.ts"), cart)))).toEqual([]);
  });

  it('is not told after a patch, which names no file', () => {
    expect(told(around(all(cart, then('git apply -R /tmp/back.patch'))))).toEqual([]);
    expect(told(around(cart, then('git apply -R /tmp/back.patch')))).toEqual([]);
  });

  it('is only possible after a script of which nobody knows what it did', () => {
    expect(told(around(cart, then('node scripts/undo.js')))).toEqual([MAYBE]);
    expect(told(around(all(cart, then('node scripts/undo.js'))))).toEqual([MAYBE]);
    // The script ran before that change, and one that fails or reads leaves no doubt either.
    expect(told(around(all(then('node scripts/undo.js'), cart)))).toEqual([left('cart')]);
    expect(told(around(cart, then('npm test')))).toEqual([left('cart')]);
  });

  it('leaves the others that are sure, and says that there may be more', () => {
    const steps = around(
      all(cart, then('node scripts/undo.js'), (b) => [edit(b, 'e2', '/repo/app/src/tax.ts')]),
    );
    expect(told(steps)).toEqual([left('tax').replace('to 1', 'to at least 1')]);
  });

  it('is told when its command did nothing', () => {
    // It wrote the file as it is, so it is no change that a commit could leave out.
    const same: Steps = (b) => [
      [
        b.toolCalled('w1', 'Write', { kind: 'fileWrite', path: CART }),
        b.toolCompleted('w1', 'Write', {
          kind: 'fileChanges',
          changes: [
            { path: CART, change: 'update', applied: true, linesAdded: 0, linesRemoved: 0 },
          ],
        }),
      ],
    ];
    expect(told(around(same))).toEqual([]);
    expect(told(around(all(cart, same)))).toEqual([left('cart')]);
  });
});

describe('what is staged', () => {
  /** An edit of `pay` and of `cart`, and then these commands, the last with a commit. */
  const both = (files: number, ...commands: string[]) =>
    told((b) => [
      ...[edit(b, 'e1', PAY), edit(b, 'e2', CART)],
      ...commands
        .slice(0, -1)
        .map((command, n) =>
          command === 'edit' ? edit(b, `x${n}`, PAY) : ran(b, `x${n}`, command),
        ),
      commit(b, 'c9', commands.at(-1) ?? '', files),
    ]);
  const stage = 'git add src/pay.ts';

  it('is what `git add` named, until something takes it out again', () => {
    expect(both(1, stage, 'git commit -m x')).toEqual([left('cart')]);
    expect(both(1, 'git add -n src/cart.ts', one)).toEqual([left('cart')]);
    for (const out of [
      'git reset src/cart.ts',
      'git reset HEAD src/cart.ts',
      'git restore --staged src/cart.ts',
    ])
      expect(both(1, 'git add -A', out, 'git commit -m x'), out).toEqual([left('cart')]);
    expect(both(1, 'git rm -q --cached src/cart.ts', 'git reset src/cart.ts', one)).toEqual([
      left('cart'),
    ]);
    expect(both(2, stage, 'git mv src/cart.ts src/basket.ts', 'git commit -m x')).toEqual([]);
  });

  it('is with `git add -u` only what Git knows', () => {
    const update = 'git add -u && git commit -m x';
    const fresh: Steps = (b) => [make(b, 'w1', FRESH)];
    const ending = (files: number) => (b: EventBuilder) => [
      edit(b, 'e9', PAY),
      commit(b, 'c9', update, files),
    ];
    expect(told((b) => [...fresh(b), ...ending(1)(b)])).toEqual([left('fresh')]);
    // It knows what was added before, and takes its last change.
    expect(
      told((b) => [
        ...[...fresh(b), ran(b, 'a1', 'git add src/fresh.ts'), edit(b, 'e2', FRESH)],
        ...ending(2)(b),
      ]),
    ).toEqual([]);
  });

  it('can be any file when its words do not say which', () => {
    for (const command of [
      ...['git diff --name-only | xargs git add', 'git add -p', 'cd "$DIR" && git add cart.ts'],
      ...['echo "git add ." | sh', 'git checkout -- $FILE'],
      `git add src/readme.md\n… [900 chars omitted by Salidium] …\necho done`,
      `npx tsc\n… [900 chars omitted by Salidium] …\necho done`,
      `cat > /tmp/a.txt <<'EOF'\n${'long '.repeat(5000)}\nEOF\ngit add src/readme.md`,
    ])
      expect(both(1, command, one), command.slice(0, 60)).toEqual([]);
  });

  it('is no file that changed only after such a command', () => {
    for (const command of ['git add -p', 'node scripts/gen.js src/cart.ts'])
      expect(
        told((b) => [ran(b, 'x1', command), ...around(cart)(b)]),
        command,
      ).toEqual([left('cart')]);
  });

  it('is no other file when a command only looks like that', () => {
    for (const command of ['git checkout -b "$NAME"', "find . -name '*.orig' && git status"])
      expect(both(1, command, one), command).toEqual([left('cart')]);
  });

  it('is known again once a commit took the file', () => {
    expect(
      told((b) => [
        ...[...cart(b), ran(b, 'x1', 'git add -p'), commit(b, 'c1', 'git commit -am x', 1)],
        ...[edit(b, 'e2', CART), edit(b, 'e3', PAY), commit(b, 'c2', one, 1)],
      ]),
    ).toEqual([left('cart')]);
  });
});

describe('a commit that nobody can read from the words of its command', () => {
  const MADE = '[main 2b3c4d5] y\n 1 file changed, 1 insertion(+), 1 deletion(-)\n';

  it('can have what the one before it left out', () => {
    for (const command of [
      ...['npm run commit', 'git ci -am y', 'bash -c "git commit -am y"', 'make save'],
      'git commit -p',
    ])
      expect(told(around(cart, then(command, MADE))), command).toEqual([]);
  });

  it('is there only when the output is that of a commit', () => {
    const TEXT = 'Read [1 of 2] and [main list] first\n';
    expect(told(around(cart, then('cat docs/notes.md', TEXT)))).toEqual([left('cart')]);
  });

  it('can still come, or can have come without a word', () => {
    const add = 'git add src/cart.ts && git commit';
    const quiet = then(`${add} -qm y; git status --short`);
    expect(told(around(cart, quiet))).toEqual([]);
    expect(told(around(cart, then('git revert --no-edit HEAD', MADE)))).toEqual([]);
    const running = (command: string): Steps => {
      return (b) => [[b.toolCalled('x1', 'Bash', { kind: 'command', command })]];
    };
    expect(told(around(cart, running(`${add} -m y`)))).toEqual([]);
    // A second commit of the same command, which its words do not have.
    const two = `[main 1b3c4d5] x\n 1 file changed, 1 insertion(+)\n${MADE}`;
    expect(
      told((b) => [
        ...[edit(b, 'e8', PAY), ...cart(b)],
        ran(b, 'c8', 'git commit -m x src/pay.ts && npm run release', two),
      ]),
    ).toEqual([]);
  });

  it('may be made by a script that still runs', () => {
    const watch: Steps = (b) => [
      [
        b.toolCalled('x1', 'Bash', { kind: 'command', command: 'sh scripts/save.sh' }),
        b.toolCompleted('x1', 'Bash', {
          ...{ kind: 'command', exit: { observation: 'unknown' }, background: true },
          ...{ outputExcerpt: '', outputChars: 0, truncated: false },
        }),
      ],
    ];
    const MAYBE = left('cart').replace('Changes', 'Possibly changes');
    expect(told(around(all(watch, cart)))).toEqual([MAYBE]);
  });

  it('is no commit of this folder when it was made in another one', () => {
    const other = then('cd ../other && git commit -am y', MADE);
    expect(told(around(cart, other))).toEqual([left('cart')]);
  });
});

describe('a commit that was taken back', () => {
  /** A commit of `pay`, then this reset, an edit of `cart`, and then another commit. */
  const since = (command: string, last: string, files = 1) =>
    told((b) => [
      edit(b, 'e1', PAY),
      commit(b, 'c1', 'git add -A && git commit -m x', 1),
      ...[ran(b, 'r1', command), edit(b, 'e2', CART), commit(b, 'c2', last, files)],
    ]);
  const own = 'git add src/cart.ts && git commit -m y';

  it('does not have the change any more, and nobody knows whether another one has it', () => {
    expect(since('git reset HEAD~1', own)).toEqual([]);
    expect(since('git reset HEAD~1', 'git commit -am y', 2)).toEqual([]);
    // These stay at the last commit, so it has the change.
    for (const stays of ['git reset HEAD', 'git reset src/pay.ts', 'git reset --hard'])
      expect(since(stays, own), stays).toEqual([]);
  });

  it('leaves the change staged with --soft, and a new file new without', () => {
    expect(since('git reset --soft HEAD~1', 'git commit -m y')).toEqual([left('cart')]);
    // The commit took what Git knows, so it has neither of the new files.
    expect(
      told((b) => [
        ...[make(b, 'e1', PAY), commit(b, 'c1', 'git add -A && git commit -m x', 1)],
        ...[ran(b, 'r1', 'git reset HEAD~1'), edit(b, 'e2', CART), make(b, 'w1', FRESH)],
        commit(b, 'c2', 'git commit -am y', 1),
      ]),
    ).toEqual([left('fresh').replace('to 1', 'to at least 1')]);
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
      left('fresh'),
    ]);
  });
});
