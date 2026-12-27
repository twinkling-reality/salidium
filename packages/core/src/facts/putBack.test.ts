import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { LOOKED_AT, sessionFrom, stateOf, toldOf } from '../testing/examplePagesBuilder.ts';
import { pageOf } from './pageOf.ts';
import { wordsIn } from './words.ts';

// What Git puts back as it was is no change any more, and only the words of the command tell it.

const say = wordsIn('UTC');
const LABEL = '/repo/app/src/label.mjs';
const OTHER = '/repo/app/src/other.mjs';
const PASSED = ' Test Files  1 passed (1)\n      Tests  7 passed (7)\n';

type Told = (b: EventBuilder) => ReturnType<EventBuilder['command']>;

/** A session that changed two files and then ran these commands, and what its page says. */
function after(...told: Array<string | Told>) {
  const { page, row } = sessionFrom((b) => [
    b.turnStarted('Make the labels longer'),
    b.edit('e1', OTHER, 1, 1),
    b.edit('e2', LABEL, 1, 1),
    ...told.map((one, n) =>
      typeof one === 'string' ? b.command(`c${n + 1}`, one, '', { exitCode: 0 }) : one(b),
    ),
    b.turnEnded('Done.'),
  ]);
  const { list, sum } = page.files;
  const back = Object.fromEntries(list.flatMap((one) => (one.back ? [[one.path, one.back]] : [])));
  return { page, row, list, back, sum: say.files(sum) };
}

const ONE = { 'src/label.mjs': 'c1' };
const BOTH = { ...ONE, 'src/other.mjs': 'c1' };

describe('a file that Git may have put back', () => {
  it('says so at the file, with the way to the command, and in the sum', () => {
    const { list, back, sum, page } = after('git checkout -- src/label.mjs');
    expect(back).toEqual(ONE);
    expect(sum).toBe('2 files, 1 possibly put back');
    expect(list.map(say.newOrGone)).toEqual([undefined, 'possibly put back']);
    expect(list.map(say.putBack)).toEqual([undefined, 'Possibly put back by a later command.']);
    expect(page.turns[0]?.did.files.back).toBe(1);
  });

  it.each([
    'git checkout src/label.mjs',
    'git checkout HEAD src/label.mjs',
    'git checkout HEAD~1 -- src/label.mjs test/a.test.mjs',
    'git restore src/label.mjs',
    'git restore --source HEAD~1 src/label.mjs',
    'git restore --staged --worktree src/label.mjs',
    'git -C src restore label.mjs',
    'cd src && git checkout -- label.mjs',
    'f=src/label.mjs; git checkout -- $f',
    'git restore "src/l*.mjs"',
    'git stash push -m "a trial" -- src/label.mjs',
    'git stash push src/label.mjs',
    'npx vitest run || git checkout -- src/label.mjs',
    'if [ -f old ]; then git checkout -- src/label.mjs; fi',
  ])('is the one that the command names: %s', (command) => {
    expect(after(command).back).toEqual(ONE);
  });

  it.each([
    'git checkout .',
    'git checkout -- .',
    'git checkout -- src',
    'git checkout HEAD -- src/',
    'git restore .',
    'git restore src',
    'cd src && git restore .',
    'git restore "*.mjs"',
    'git stash',
    'git stash -q > /dev/null 2>&1',
    'git stash -uq',
    '(git stash)',
    'git stash push -m "src/other.mjs"',
    'git stash save "src/other.mjs"',
    'cd test && git stash',
    'git reset --hard',
    'git reset --hard HEAD~1',
    'git checkout -f main',
    'git switch --discard-changes main',
    'git fetch && git reset --hard origin/main',
  ])('is every file where the command names a folder or none: %s', (command) => {
    expect(after(command).back).toEqual(BOTH);
  });

  it.each([
    'git checkout main',
    'git checkout -b label',
    'git switch main',
    'git restore --staged src/label.mjs',
    'git reset src/label.mjs',
    'git reset --soft HEAD~1',
    'git reset --keep HEAD~1',
    'git checkout -- src/label.test.mjs',
    'git restore test',
    'git restore "src/*.css"',
    'cd web && git restore .',
    'cd /tmp/other && git reset --hard',
    'cd $FOLDER && git checkout .',
    'git -C ../other stash',
    'git stash list',
    'git stash show -p',
    'git commit -m "git stash"',
    'echo "git checkout -- src/label.mjs"',
    'git clean -fd',
    'git diff -- src/label.mjs',
    'cat src/label.mjs',
  ])('is no file after %s', (command) => {
    const { back, sum } = after(command);
    expect(back).toEqual({});
    expect(sum).toMatch(/^2 files(?:, possibly 1 more)?$/);
  });

  it('is there again when the same files were brought back', () => {
    expect(after('git stash', 'npx vitest run', 'git stash pop').back).toEqual({});
    expect(after('git stash && npx vitest run; git stash pop').back).toEqual({});
    expect(after('git stash', 'git stash apply').back).toEqual({});
    expect(after('git stash', 'git checkout stash@{0} -- src/label.mjs').back).toEqual({
      'src/other.mjs': 'c1',
    });
    // A stash brings back only what it took.
    expect(after('git checkout -- src/label.mjs', 'git stash pop').back).toEqual(ONE);
  });

  it('is known also below a folder that the system calls by another name', () => {
    const [cwd, b] = ['/private/tmp/app', new EventBuilder()];
    const events = [
      b.sessionStarted(cwd),
      b.turnStarted('Make the labels longer'),
      b.edit('e1', `${cwd}/src/label.mjs`, 1, 1),
      b.command('c1', 'git checkout -- src/label.mjs', '', { exitCode: 0 }),
    ].flat();
    const state = stateOf(events, { id: b.sessionId, program: 'claude-code', cwd });
    const page = pageOf(state, LOOKED_AT, toldOf(state, events));
    expect(page.files.list).toMatchObject([{ path: 'src/label.mjs', back: 'c1' }]);
  });

  it('is changed for sure when it was edited once more', () => {
    const { back, sum } = after('git stash', (b) => b.edit('e3', LABEL, 2, 1));
    expect(back).toEqual({ 'src/other.mjs': 'c1' });
    expect(sum).toBe('2 files, 1 possibly put back');
  });

  it('is not one that was committed, unless the command goes behind that commit', () => {
    const commit: Told = (b) =>
      b.command('g', 'git commit -am "Longer"', '[main 1a2b3c4] Longer\n', { exitCode: 0 });
    for (const command of [
      'git stash',
      'git reset --hard',
      'git reset --hard HEAD',
      'git restore .',
    ])
      expect(after(commit, command).back).toEqual({});
    expect(after(commit, 'git reset --hard HEAD~1').back).toEqual({
      'src/label.mjs': 'c2',
      'src/other.mjs': 'c2',
    });
    expect(after(commit, 'git checkout HEAD~1 -- src/label.mjs').back).toEqual({
      'src/label.mjs': 'c2',
    });
    expect(after(commit, 'git checkout -- src/label.mjs').back).toEqual({});
    // Its words do not say that this commit took the file that the later command names.
    const other: Told = (b) =>
      b.command('g', 'git add src/other.mjs && git commit -m "Longer"', '[main 1a2b3c4] Longer\n', {
        exitCode: 0,
      });
    expect(after(other, 'git checkout -- src/label.mjs').back).toEqual({ 'src/label.mjs': 'c2' });
    expect(after(other, 'git checkout -- src/other.mjs').back).toEqual({});
    const inOne = (command: string): Told => {
      return (b) => b.command('c1', command, '[main 1a2b3c4] Longer\n', { exitCode: 0 });
    };
    expect(after(inOne('git commit -am "Longer" && git restore .')).back).toEqual({});
  });

  it('is one also after a commit that cannot hold it', () => {
    const depot = 'cd ../depot && git commit -am "There"';
    const other: Told = (b) => b.command('g', depot, '[main 1a2b3c4] There\n', { exitCode: 0 });
    const revert: Told = (b) =>
      b.command('g', 'git revert --no-edit HEAD', '[main 1a2b3c4] Revert "a"\n', { exitCode: 0 });
    for (const commit of [other, revert])
      expect(after(commit, 'git checkout -- .').back).toEqual({
        'src/label.mjs': 'c2',
        'src/other.mjs': 'c2',
      });
  });

  it('is none after a commit of which only the end is not known', () => {
    const quiet = 'git commit -qam "Longer"; git status --short';
    expect(after(quiet, 'git checkout -- .').back).toEqual({});
    // Nobody knows then that it took the file that the later command names.
    expect(after(quiet, 'git checkout -- src/label.mjs').back).toEqual({ 'src/label.mjs': 'c2' });
  });

  it('is told only by its name when nobody knows whether the commit has it', () => {
    const NAMED = { 'src/label.mjs': 'c2' };
    for (const command of [
      // A repository of its own can lie there.
      'cd vendor/lib && git commit -am "There"',
      'git add src/label.mjs && cd vendor/lib && git commit -m "There"',
      'git commit -p -m "Longer"',
      'git add . \':!src/label.mjs\' && git commit -m "Longer"',
      'git add src/other.mjs $(cat list.txt) && git commit -m "Longer"',
      'git add src/label.mjs && git commit -m "Longer" $(cat list.txt)',
      'git -C "$SHOP" add . && git commit -m "Longer"',
      // Nobody knows where that folder is.
      'git -C ~/shop add . && git commit -m "Longer"',
    ]) {
      const some: Told = (b) => b.command('g', command, '[main 1a2b3c4] x\n', { exitCode: 0 });
      expect(after(some, 'git checkout -- src/label.mjs').back, command).toEqual(NAMED);
      expect(after(some, 'git stash').back, command).toEqual({});
    }
    // The text of a message is no name of a file.
    const all: Told = (b) =>
      b.command('g', 'git commit -am "$(cat message.txt)"', '[main 1a2b3c4] x\n', { exitCode: 0 });
    expect(after(all, 'git checkout -- src/label.mjs').back).toEqual({});
  });

  it('is removed when no commit but the last has it, by the words of all of them', () => {
    const commit = (id: string, files: string): Told => {
      return (b) =>
        b.command(id, `git add ${files} && git commit -m x`, `[main 1a2b3c${id.slice(1)}] x\n`, {
          exitCode: 0,
        });
    };
    const path = '/repo/app/src/new.mjs';
    const make: Told = (b) => [
      b.toolCalled('w1', 'Write', { kind: 'fileWrite', path }),
      b.toolCompleted('w1', 'Write', {
        kind: 'fileChanges',
        changes: [{ path, change: 'add', applied: true, linesAdded: 2, linesRemoved: 0 }],
      }),
    ];
    const wordsOf = (...steps: Told[]) =>
      after(make, ...steps, 'git reset --hard HEAD~1')
        .list.filter((file) => file.path === 'src/new.mjs')
        .map(say.newOrGone);
    const [own, other] = ['src/new.mjs', 'src/other.mjs'];
    expect(wordsOf(commit('g1', other), commit('g2', own))).toEqual(['new, possibly removed']);
    expect(wordsOf(commit('g1', own), commit('g2', own))).toEqual(['new, possibly removed']);
    const again: Told = (b) => b.edit('e4', path, 1, 1);
    expect(wordsOf(commit('g1', own), again, commit('g2', own))).toEqual([
      'new, possibly put back',
    ]);
  });

  it('is one when Git went back behind the commit before', () => {
    const commit: Told = (b) =>
      b.command('g', 'git commit -am "Longer"', '[main 1a2b3c4] Longer\n', { exitCode: 0 });
    const restore = 'git restore --staged --worktree src/label.mjs';
    expect(after(commit, 'git reset HEAD~1', 'git checkout -- src/label.mjs').back).toEqual({
      'src/label.mjs': 'c3',
    });
    expect(after(commit, `git reset --soft HEAD~1 && ${restore}`).back).toEqual({
      'src/label.mjs': 'c2',
    });
    // These stay at the last commit.
    for (const stays of ['git reset HEAD', 'git reset src/label.mjs', 'git reset --soft HEAD'])
      expect(after(commit, stays, 'git checkout -- src/label.mjs').back, stays).toEqual({});
  });

  it('is deleted, and not put back, when `git clean` found it', () => {
    const { list, back } = after(
      (b) => [
        b.toolCalled('w1', 'Write', { kind: 'fileWrite', path: '/repo/app/src/new.mjs' }),
        b.toolCompleted('w1', 'Write', {
          kind: 'fileChanges',
          changes: [
            {
              ...{ path: '/repo/app/src/new.mjs', change: 'add', applied: true },
              ...{ linesAdded: 2, linesRemoved: 0 },
            },
          ],
        }),
      ],
      (b) => [
        b.toolCalled('x1', 'Bash', { kind: 'command', command: 'git clean -fd' }),
        b.toolCompleted('x1', 'Bash', {
          ...{ kind: 'command', exit: { code: 0, observation: 'explicit' } },
          ...{ outputExcerpt: 'Removing src/new.mjs\n', outputChars: 21, truncated: false },
          changed: {
            files: [
              {
                ...{ path: '/repo/app/src/new.mjs', change: 'delete', applied: true },
                ...{ linesAdded: 0, linesRemoved: 2 },
              },
            ],
            complete: true,
          },
        }),
      ],
    );
    expect([list.map(({ path }) => path), back]).toEqual([['src/other.mjs', 'src/label.mjs'], {}]);
  });

  it('stays committed when that commit was amended after the command', () => {
    const git = (id: string, command: string, output: string, exitCode = 0): Told => {
      return (b) => b.command(id, command, output, { exitCode });
    };
    const amend = git('g2', 'git commit --amend --no-edit', '[main 5d6e7f8] Longer\n');
    // The other file changed after the commit, and only that one went into the stash.
    const late: Told = (b) => b.edit('e3', OTHER, 2, 1);
    const first = git('g1', 'git commit -am "Longer"', '[main 1a2b3c4] Longer\n');
    const quiet = git('g1', 'git commit -qam "Longer"', '');
    for (const one of [first, quiet])
      expect(after(one, late, 'git stash', amend).back).toEqual({ 'src/other.mjs': 'c3' });
    // Git names the commit also when the push behind it failed.
    const pushed = git(
      'g1',
      'git commit -am "Longer" && git push',
      "[main 1a2b3c4] Longer\nfatal: 'origin' does not appear to be a git repository\n",
      128,
    );
    expect(after(pushed, 'git stash').back).toEqual({});
    // Nothing was committed here.
    const none = 'nothing to commit, working tree clean\n';
    for (const nothing of [
      git('g1', 'git commit -m "Longer" | tail -3', none),
      git('g1', 'git commit -m "Longer" && git push', 'error: the hook refused it\n', 1),
    ])
      expect(after(nothing, 'git stash').back).toEqual({
        'src/label.mjs': 'c2',
        'src/other.mjs': 'c2',
      });
  });

  describe('after the change was taken away only for a trial', () => {
    const commit: Told = (b) =>
      b.command('g', 'git commit -am "Longer"', '[main 1a2b3c4] Longer\n', { exitCode: 0 });
    const old = 'git checkout HEAD~1 -- src/label.mjs';

    it.each<string[]>(
      [
        [old, 'npm test', 'git checkout HEAD -- src/label.mjs'],
        [old, 'npm test', 'git checkout @ -- src'],
        [old, 'npm test', 'git restore --source HEAD src/label.mjs'],
        [old, 'npm test', 'git restore -SW src/label.mjs'],
        [old, 'npm test', 'git reset --hard'],
        [old, 'npm test', 'git stash'],
        [`${old} && npm test; git checkout HEAD -- src/label.mjs`],
        ['git restore --source HEAD~1 src/label.mjs', 'npm test', 'git restore src/label.mjs'],
        ['git restore -s main~1 src/label.mjs && npm test; git checkout -- src/label.mjs'],
      ].map((commands) => [commands.join(' THEN '), ...commands]),
    )('is none when it came back from the last commit: %s', (_, ...commands) => {
      expect(after(commit, ...commands).back).toEqual({});
    });

    it('is still one when that commit does not hold it, or something else came from there', () => {
      const last = { 'src/label.mjs': 'c2' };
      // Without the word HEAD the file comes from what is staged, and that is the old one too.
      expect(after(commit, old, 'npm test', 'git checkout -- src/label.mjs').back).toEqual(last);
      expect(after(commit, old, 'git checkout HEAD -- src/other.mjs').back).toMatchObject(last);
      expect(after(commit, old, 'git clean -fd').back).toEqual(last);
      const second: Told = (b) =>
        b.command('g2', 'git commit -am "Old"', '[main 5d6e7f8] Old\n', { exitCode: 0 });
      const back = 'git checkout HEAD -- src/label.mjs';
      expect(after(commit, old, second, back).back).toEqual(last);
      expect(after(commit, 'git reset --hard HEAD~1', back).back).toMatchObject(last);
      expect(after(old, 'npm test', back).back).toEqual(ONE);
    });

    it('is none when a patch brought it back', () => {
      const away = 'git diff > ../p.patch; git checkout .';
      expect(after(away, 'npm test', 'git apply ../p.patch').back).toEqual({});
      expect(after(`${away} && npm test; git apply ../p.patch`).back).toEqual({});
      expect(after('git stash', 'npm test', 'git am < ../p.patch').back).toEqual({});
      for (const other of [
        'git apply --check ../p.patch',
        'git apply -R ../p.patch',
        'git am --abort',
      ])
        expect(after(away, 'npm test', other).back).toEqual(BOTH);
      const failed: Told = (b) =>
        b.command('c2', 'git apply ../p.patch', 'error: patch failed: src/label.mjs:1\n', {
          exitCode: 1,
        });
      expect(after(away, failed).back).toEqual(BOTH);
    });
  });

  it('is one whose lines the program listed again when the command had put them back', () => {
    const listed = (command: string, ...paths: string[]): Told => {
      const files = paths.map((path) => ({
        ...{ path, change: 'update' as const, applied: true },
        ...{ linesAdded: 1, linesRemoved: 1 },
      }));
      return (b) => [
        b.toolCalled('c1', 'Bash', { kind: 'command', command }),
        b.toolCompleted('c1', 'Bash', {
          ...{ kind: 'command', exit: { code: 0, observation: 'explicit' } },
          ...{ outputExcerpt: '', outputChars: 0, truncated: false },
          changed: { files, complete: true },
        }),
      ];
    };
    const { back, sum, list } = after(listed('git checkout -- src/label.mjs', LABEL));
    expect([back, sum]).toEqual([ONE, '2 files, 1 possibly put back']);
    expect(list.map(({ added, removed }) => [added, removed])).toEqual([
      [1, 1],
      [2, 2],
    ]);
    expect(after(listed('git restore .', LABEL, OTHER)).back).toEqual(BOTH);
    expect(
      after(listed('git restore . && sed -i s/a/b/ src/label.mjs', LABEL, OTHER)).back,
    ).toEqual({
      'src/other.mjs': 'c1',
    });
    // What the session did not change before is changed by that command alone.
    const first = after(listed('git checkout main~3 -- src/third.mjs', '/repo/app/src/third.mjs'));
    expect(first.back).toEqual({});
  });

  it('is none when the command stood behind a check that passed and so did not run', () => {
    const checked =
      (command: string, output = PASSED): Told =>
      (b) =>
        b.command('c1', command, output, { exitCode: 0 });
    for (const command of [
      'npx vitest run || git checkout -- src/label.mjs',
      'npx vitest run 2>&1 | tail -5 || (git stash; exit 1)',
      'npx vitest run || { echo no; git checkout .; }',
    ]) {
      const { page, back, row } = after(checked(command));
      expect(back).toEqual({});
      expect([page.facts.runs[0]?.end, page.files.wrote, row.perhaps]).toEqual([
        'passed',
        [],
        undefined,
      ]);
    }
    const failed = ' Test Files  1 failed (1)\n      Tests  1 failed | 6 passed (7)\n';
    for (const [command, output] of [
      ['npx vitest run || git checkout -- src/label.mjs', failed],
      ['npx vitest run || echo no; git checkout -- src/label.mjs', PASSED],
      ['npx vitest run && npm run deploy || git checkout -- src/label.mjs', PASSED],
      ['! npx vitest run || git checkout -- src/label.mjs', PASSED],
    ])
      expect([command, after(checked(command ?? '', output)).back]).toEqual([command, ONE]);
  });

  it('is none when the command failed there or had nothing to put back', () => {
    const ended = (command: string, output: string, exitCode: number): Told => {
      return (b) => b.command('c1', command, output, { exitCode });
    };
    const unknown = "error: pathspec 'src/label.mjs' did not match any file(s) known to git\n";
    expect(after(ended('git checkout -- src/label.mjs', unknown, 1)).back).toEqual({});
    expect(after(ended('git checkout -- src/label.mjs; ls', unknown, 0)).back).toEqual({});
    expect(after(ended('npm run build && git stash', 'Error\n', 1)).back).toEqual({});
    expect(after(ended('(cd src && git stash)', 'Error\n', 1)).back).toEqual({});
    expect(after(ended('git stash', 'No local changes to save\n', 0)).back).toEqual({});
    expect(after(ended('git restore src/label.mjs && npm run build', 'Error\n', 1)).back).toEqual(
      ONE,
    );
  });

  it('is a new one only when the command reaches files that Git does not know', () => {
    const path = '/repo/app/src/new.mjs';
    const change = { path, change: 'add' as const, linesAdded: 5, linesRemoved: 0, applied: true };
    const made: Told = (b) => [
      b.toolCalled('n1', 'Write', { kind: 'fileWrite', path }),
      b.toolCompleted('n1', 'Write', { kind: 'fileChanges', changes: [change] }),
    ];
    const of = (command: string) => after(made, command);
    const last = (command: string) => of(command).back['src/new.mjs'];
    expect(['git stash', 'git reset --hard', 'git restore .'].map(last)).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(['git stash -u', 'git stash push --include-untracked'].map(last)).toEqual(['c2', 'c2']);
    expect(['git clean -fd', 'git clean -fd src', 'git clean -fd test'].map(last)).toEqual([
      'c2',
      'c2',
      undefined,
    ]);
    expect(of('git restore . && git clean -fd').sum).toBe(
      '3 files, 1 new, 2 possibly put back, 1 possibly removed',
    );
  });
});

describe('a new file that a later command may have put back', () => {
  const path = '/repo/app/src/new.mjs';
  const write =
    (id: string, change: 'add' | 'update' = 'add'): Told =>
    (b) => [
      b.toolCalled(id, 'Write', { kind: 'fileWrite', path }),
      b.toolCompleted(id, 'Write', {
        kind: 'fileChanges',
        changes: [{ path, change, linesAdded: 5, linesRemoved: 0, applied: true }],
      }),
    ];
  const commit: Told = (b) =>
    b.command('g', 'git add -A && git commit -m "New"', '[main 1a2b3c4] New\n', { exitCode: 0 });
  const wordsOf = (...told: Array<string | Told>) => {
    const file = after(...told).list.find((one) => one.path === 'src/new.mjs');
    return file && [say.newOrGone(file), say.putBack(file)];
  };
  const REMOVED = ['new, possibly removed', 'Possibly removed by a later command.'];
  const BACK = ['new, possibly put back', 'Possibly put back by a later command.'];

  it('is said to be removed, because it was not there before', () => {
    expect(wordsOf(write('n1'), 'git clean -fd')).toEqual(REMOVED);
    expect(wordsOf(write('n1'), 'git stash -u')).toEqual(REMOVED);
    // The commit before this one does not have it either.
    expect(wordsOf(write('n1'), commit, 'git reset --hard HEAD~1')).toEqual(REMOVED);
    expect(after(write('n1'), 'git clean -fd').sum).toBe('3 files, 1 new, 1 possibly removed');
  });

  it('is said to be removed when it was staged, because Git knows it then', () => {
    for (const command of [
      'git add -A && git stash',
      'git add . && git stash push -m "Half done"',
      'git add src/new.mjs; git stash --staged',
      'git add -A > /dev/null 2>&1; git stash',
      'for one in src/new.mjs; do git add "$one"; done; git stash',
      'cd src && git add new.mjs && git stash',
      'git -C /repo/app stage src && git reset --hard',
      'git add --all && git checkout -f main',
      'git add -A && git switch -f main',
      'git add -A && git restore --staged --worktree .',
      'git add src/*.mjs && git restore -s HEAD src',
      'git add -A && git reset && git add src && git stash',
      'git add src/new.mjs && git stash push src/new.mjs',
    ])
      expect(wordsOf(write('n1'), command), command).toEqual(REMOVED);
    expect(wordsOf(write('n1'), 'git add -A', 'git stash')).toEqual(REMOVED);
    expect(wordsOf(write('n1'), 'git add -A', write('n2', 'update'), 'git stash')).toEqual(REMOVED);
    expect(after(write('n1'), 'git add -A && git stash').sum).toBe(
      '3 files, 1 new, 2 possibly put back, 1 possibly removed',
    );
  });

  it('stays when Git does not know it, or keeps what is staged', () => {
    for (const command of [
      'git stash',
      'git stash && git add -A',
      'git add -u && git stash',
      'git add test && git stash',
      'cd test && git add . && git stash',
      'git add --dry-run . && git stash',
      'git add -A && git stash -k',
      'git add -A && git reset && git stash',
      'git add -A && git reset HEAD src/new.mjs && git stash',
      'git add -A && git restore --staged . && git stash',
      'git add -A && git rm --cached src/new.mjs && git stash',
      'git add -A && git checkout .',
      'git add -A && git checkout HEAD -- .',
      'git add -A && git restore .',
      'git add -A && git stash && npx vitest run && git stash pop',
      'echo "git add -A" && git stash',
    ])
      expect(wordsOf(write('n1'), command), command).toEqual(['new', undefined]);
    // It was staged before it was there.
    expect(wordsOf('git add -A', write('n1'), 'git stash')).toEqual(['new', undefined]);
    // Nothing is staged when `git add` does not know one of the names.
    const add = (command: string): Told => {
      const said = "fatal: pathspec 'old.mjs' did not match any files";
      return (b) => b.command('a1', command, said, { exitCode: 128 });
    };
    const failed = add('git add src/new.mjs old.mjs');
    expect(wordsOf(write('n1'), failed, 'git stash')).toEqual(['new', undefined]);
    const later = add('git add -A && git commit -m "New" old.mjs');
    expect(wordsOf(write('n1'), later, 'git stash')).toEqual(REMOVED);
  });

  it('is put back when an earlier state of it was staged or committed', () => {
    const [first, last] = [write('n1'), write('n2', 'update')];
    for (const command of ['git stash', 'git reset --hard', 'git checkout .', 'git restore src'])
      expect(wordsOf(first, commit, last, command), command).toEqual(BACK);
    expect(wordsOf(first, 'git add -A', last, 'git checkout .')).toEqual(BACK);
  });

  it('is put back when an earlier state of it was committed', () => {
    const last = write('n2', 'update');
    expect(wordsOf(write('n1'), commit, last, 'git checkout -- src/new.mjs')).toEqual(BACK);
    expect(wordsOf(write('n1'), commit, last, 'git stash -u')).toEqual(BACK);
  });

  it('says the same after a run and in the row', () => {
    const run: Told = (b) => b.command('t1', 'npx vitest run', PASSED, { exitCode: 0 });
    const said = (...told: Array<string | Told>) => {
      const { page, row } = after(run, ...told);
      const [came] = page.facts.after;
      return [came && say.after(came), say.changedAfter(row)];
    };
    expect(said(write('n1'), 'git clean -fd')).toEqual([
      'Changed after this run and possibly removed',
      'new.mjs changed after the last vitest run and may have been removed',
    ]);
    const other: Told = (b) => b.edit('e3', LABEL, 2, 1);
    expect(said(write('n1'), other, 'git clean -fd')).toEqual([
      'Changed after this run, 1 of them possibly removed',
      'label.mjs and new.mjs changed after the last vitest run, and some of them may have been removed',
    ]);
    expect(said(write('n1'), other, 'git stash -u')).toEqual([
      'Changed after this run and possibly put back or removed',
      'label.mjs and new.mjs changed after the last vitest run and may have been put back or removed',
    ]);
  });
});

describe('a file that changed after a check and may have been put back', () => {
  const run: Told = (b) => b.command('t1', 'npx vitest run', PASSED, { exitCode: 0 });
  const edit = (id: string, path: string): Told => {
    return (b) => b.edit(id, path, 2, 1);
  };

  it('is named with that doubt at the run and in the row', () => {
    const { page, row } = after(run, edit('e3', LABEL), 'git checkout -- src/label.mjs');
    const [came] = page.facts.after;
    expect(came?.changed.map(({ path, back }) => [path, back])).toEqual([['src/label.mjs', true]]);
    expect(came && say.after(came)).toBe('Changed after this run and possibly put back');
    expect(say.changedAfter(row)).toBe(
      'label.mjs changed after the last vitest run and may have been put back',
    );
  });

  it('says how many of several they are', () => {
    const { page, row } = after(
      run,
      edit('e3', LABEL),
      edit('e4', OTHER),
      'git restore src/label.mjs',
    );
    const [came] = page.facts.after;
    expect(came && say.after(came)).toBe('Changed after this run, 1 of them possibly put back');
    expect(say.changedAfter(row)).toBe(
      'other.mjs and label.mjs changed after the last vitest run, and some of them may have been put back',
    );
  });
});

describe('a file that a command removed or moved', () => {
  const run: Told = (b) => b.command('t1', 'npx vitest run', PASSED, { exitCode: 0 });
  const edited: Told = (b) => b.edit('e3', LABEL, 2, 1);
  const turn: Told = (b) => [b.turnEnded('Done.'), b.turnStarted('Go on')];
  const REMOVE = 'rm src/label.mjs';
  const MAYBE = 'rm src/label.mjs 2>/dev/null; ls';
  const wordsOf = (...told: Array<string | Told>) => {
    const { list, sum } = after(...told);
    const words = list.flatMap((file) => [say.newOrGone(file), say.putBack(file)]);
    // That it was changed and then removed makes two changes.
    return [
      sum,
      ...words.map((one) => one?.replace(/(?:, )?2 recorded changes$/, '') || undefined),
    ];
  };
  const LATER = 'Possibly put back by a later command.';
  const MAY_GO = 'Possibly moved or deleted by a later command.';

  it('was deleted, and a later step may have brought it back', () => {
    const back = [undefined, undefined, 'deleted, possibly put back', LATER];
    // Whether one more removal found it does not change that.
    expect(wordsOf(REMOVE, 'git checkout main', MAYBE).slice(1)).toEqual(back);
    for (const later of [
      'npm run codegen',
      'node scripts/prepare.mjs',
      'cp -r ../backup/. src',
      'git checkout main',
    ]) {
      expect(wordsOf(REMOVE, later), later).toEqual([
        '2 files, 1 deleted, 1 possibly put back',
        ...back,
      ]);
      expect(after(REMOVE, later).back).toEqual({ 'src/label.mjs': 'c2' });
    }
    expect(after(REMOVE, 'git stash').sum).toBe('2 files, 1 deleted, 2 possibly put back');
  });

  it('is only said to be put back when one command did both', () => {
    for (const both of [`${REMOVE} && npm run codegen`, `${REMOVE} && git restore src/label.mjs`])
      expect(wordsOf(both), both).toEqual([
        '2 files, 1 possibly put back',
        ...[undefined, undefined, 'possibly put back', LATER],
      ]);
  });

  it('is deleted when nothing can have brought it back, whatever Git did since', () => {
    const commit: Told = (b) =>
      b.command('g', 'git add -A && git commit -m "Drop"', '[main 1a2b3c4] Drop\n', {
        exitCode: 0,
      });
    const gone = ['2 files, 1 deleted', undefined, undefined, 'deleted', undefined];
    expect(wordsOf(REMOVE)).toEqual(gone);
    expect(wordsOf(REMOVE, 'npm run build')).toEqual(gone);
    expect(wordsOf(REMOVE, commit, 'git stash')).toEqual(gone);
  });

  it('may have gone by a command that does not prove it', () => {
    const says = [undefined, undefined, 'possibly deleted, 1 recorded change', MAY_GO];
    expect(wordsOf(MAYBE)).toEqual(['2 files, 1 possibly deleted', ...says]);
    expect(after(MAYBE).back).toEqual({ 'src/label.mjs': 'c1' });
    // Of a folder that was moved nobody knows whether it lies in the other one now.
    const folder = wordsOf('mv src/ lib/ && ls');
    const each = ['possibly deleted, 1 recorded change', MAY_GO];
    expect(folder).toEqual(['2 files, 2 possibly deleted', ...each, ...each]);
  });

  it('may have gone when it is new here, and then it is as if a command had removed it', () => {
    const path = '/repo/app/src/new.mjs';
    const make: Told = (b) => [
      b.toolCalled('n1', 'Write', { kind: 'fileWrite', path }),
      b.toolCompleted('n1', 'Write', {
        kind: 'fileChanges',
        changes: [{ path, change: 'add', linesAdded: 5, linesRemoved: 0, applied: true }],
      }),
    ];
    const commit: Told = (b) =>
      b.command('g', 'git add -A && git commit -m "New"', '[main 1a2b3c4] New\n', { exitCode: 0 });
    const says = ['new, possibly removed', 'Possibly removed by a later command.'];
    for (const told of [
      [make, 'rm src/new.mjs 2>/dev/null; ls'],
      [make, commit, 'rm src/new.mjs', 'git checkout .'],
    ])
      expect(wordsOf(...told).slice(-2)).toEqual(says);
  });

  it('is told by what came last, the step of Git or the one that may have removed it', () => {
    const [, , , , words] = wordsOf('git checkout -- src/label.mjs', MAYBE);
    expect(words).toBe(MAY_GO);
    for (const later of ['git checkout -- src/label.mjs', 'git checkout .'])
      expect(wordsOf(MAYBE, later).at(-1), later).toBe(LATER);
  });

  it('is told at a run by what came after it', () => {
    const said = (...told: Array<string | Told>) => {
      const { page, row } = after(...told);
      const [came] = page.facts.after;
      return {
        changed: came && say.after(came),
        gone: came && say.gone(came),
        perhaps: came?.perhaps,
        wrote: came?.wrote.map(({ what }) => what),
        row: say.changedAfter(row),
      };
    };
    expect(said(run, REMOVE, 'npm run codegen')).toEqual({
      changed: 'Changed after this run and possibly put back',
      ...{ gone: undefined, perhaps: [], wrote: ['npm run codegen'] },
      row: 'label.mjs changed after the last vitest run and may have been put back',
    });
    expect(said(run, edited, MAYBE)).toMatchObject({
      changed: 'Changed after this run and possibly deleted',
      ...{
        gone: undefined,
        row: 'label.mjs changed after the last vitest run and may have been removed',
      },
    });
    // Another one was changed for sure.
    const other: Told = (b) => b.edit('e4', OTHER, 2, 1);
    expect(said(run, edited, other, MAYBE).changed).toBe(
      'Changed after this run, 1 of them possibly deleted',
    );
    expect(said(run, edited, other, 'git restore src/other.mjs', MAYBE).changed).toBe(
      'Changed after this run, 1 of them possibly put back, 1 possibly deleted',
    );
  });

  it('is called referenced by a command only when that names it', () => {
    const came = (...told: Array<string | Told>) => after(...told).page.facts.after[0];
    const codegen = came(REMOVE, run, 'npm run codegen');
    expect([codegen?.perhaps, codegen?.wrote]).toMatchObject([[], [{ what: 'npm run codegen' }]]);
    const folder = came(edited, run, 'mv src lib 2>/dev/null; ls');
    expect([folder?.perhaps, folder?.wrote]).toMatchObject([[], [{ step: 'c3', times: 1 }]]);
    expect(came(run, MAYBE)).toMatchObject({ perhaps: ['src/label.mjs'], wrote: [] });
    // Git may have brought back the old name, and of a folder only the folder was named.
    const old = (move: string) => after(edited, move, 'git checkout .').page.files.perhaps;
    expect(old('mv src/label.mjs src/title.mjs')).toEqual(['src/label.mjs']);
    expect(old('mv src lib')).toEqual([]);
  });

  it('counts as deleted in the request that did it, and as put back only there', () => {
    const { page, sum } = after(REMOVE, turn, 'npm run codegen');
    expect(sum).toBe('2 files, 1 deleted, 1 possibly put back');
    expect(page.turns.map(({ did }) => say.files(did.files))).toEqual([
      '2 files, 1 deleted',
      undefined,
    ]);
    const both = after(turn, REMOVE, 'npm run codegen').page;
    expect(both.turns.map(({ did }) => say.files(did.files))).toEqual([
      '2 files',
      '1 file, deleted, possibly put back, possibly more',
    ]);
    // Though a later request changed the file again. The record of the command lists what it removed.
    const listed: Told = (b) => {
      const removed = { change: 'delete' as const, linesAdded: 0, linesRemoved: 9, applied: true };
      return [
        b.toolCalled('r', 'Bash', { kind: 'command', command: REMOVE }),
        b.toolCompleted('r', 'Bash', {
          ...{ kind: 'command', outputExcerpt: '', outputChars: 0, truncated: false },
          exit: { observation: 'inferred-success' },
          changed: { files: [{ path: LABEL, ...removed }], complete: true },
        }),
      ];
    };
    const again = after(turn, listed, 'git checkout main', turn, edited).page;
    expect(again.turns.map(({ did }) => say.files(did.files))).toEqual([
      '2 files',
      '1 file, deleted, possibly put back, possibly more',
      '1 file',
    ]);
  });

  /** What each request says of the files that it names. */
  const inTurns = (...told: Array<string | Told>) =>
    after(...told).page.turns.map(({ did }) => {
      const { more: _, ...files } = did.files;
      return say.files(files);
    });
  const NEW = '/repo/app/src/old/new.mjs';
  const write =
    (id: string, path = NEW): Told =>
    (b) => [
      b.toolCalled(id, 'Write', { kind: 'fileWrite', path }),
      b.toolCompleted(id, 'Write', {
        kind: 'fileChanges',
        changes: [{ path, change: 'add', linesAdded: 5, linesRemoved: 0, applied: true }],
      }),
    ];

  it('counts as deleted in the request that did it, whoever brought the file back', () => {
    for (const later of [
      'git checkout HEAD -- src/label.mjs',
      'git restore src/label.mjs',
      'cp src/other.mjs src/label.mjs',
    ])
      for (const removal of [REMOVE, 'git rm -qf src/label.mjs', 'rm -rf src'])
        expect(inTurns(turn, removal, turn, later)[1], `${removal}, ${later}`).toMatch(
          /^(?:1 file, deleted|2 files, 2 deleted)$/,
        );
    expect(inTurns(turn, REMOVE, turn, edited)).toEqual(['2 files', '1 file, deleted', '1 file']);
    const shows = 'cat src/label.mjs';
    for (const removal of [REMOVE, `npm run codegen; ${REMOVE}`])
      expect(inTurns(turn, removal, turn, 'npm run codegen', shows)[1]).toBe('1 file, deleted');
    expect(inTurns(turn, REMOVE, turn, 'rm -rf src')).toEqual([
      ...['2 files', '1 file, deleted', '1 file, deleted'],
    ]);
    // Whether this request did it itself is not known then.
    expect(inTurns(turn, REMOVE, 'npm run codegen', shows)).toEqual(['2 files', '1 file']);
  });

  it('counts a new file in the requests that made it and that took it away', () => {
    const [made, gone] = ['1 file, new', '1 file, deleted'];
    const both = [write('n1'), 'rm -r src/old'];
    expect(inTurns(turn, write('n1'), turn, 'rm -r src/old', turn, write('n2'))).toEqual([
      ...['2 files', made, gone, made],
    ]);
    expect(inTurns(turn, ...both, turn, write('n2'))).toEqual(['2 files', undefined, made]);
    expect(inTurns(turn, ...both, turn, write('n2'), turn, write('n3'))[3]).toBe('1 file');
  });

  it('has no doubt in a request that left none', () => {
    const label = 'src/label.mjs';
    for (const later of [`git restore ${label}`, MAYBE, 'mv src/ lib/'])
      expect(inTurns(turn, edited, turn, later)[1], later).toBe('1 file');
    // It went with its folder and came back with it.
    const [away, back] = ['mkdir -p old && mv src old/', 'mv old/src .'];
    expect(inTurns(turn, `${away} && ${back}`)[1]).toBeUndefined();
    expect(after(away, back).back).toEqual({});
    const moves =
      (id: string, from: string, to: string): Told =>
      (b) => {
        const lines = { linesAdded: 9, linesRemoved: 9, applied: true };
        const files = [
          { path: `/repo/app/${from}`, change: 'delete' as const, ...lines, linesAdded: 0 },
          { path: `/repo/app/${to}`, change: 'add' as const, ...lines, linesRemoved: 0 },
        ];
        return [
          b.toolCalled(id, 'Bash', { kind: 'command', command: `git mv ${from} ${to}` }),
          b.toolCompleted(id, 'Bash', {
            ...{ kind: 'command', outputExcerpt: '', outputChars: 0, truncated: false },
            exit: { observation: 'inferred-success' },
            changed: { files, complete: true },
          }),
        ];
      };
    const there = [moves('m1', label, 'src/x.mjs'), turn, moves('m2', 'src/x.mjs', label)];
    expect(inTurns(turn, ...there).filter((said) => said?.includes('deleted'))).toEqual([]);
    // The edit found the file.
    expect(inTurns(MAYBE, turn, edited)).toEqual(['2 files', '1 file']);
    // It went and came back before the session changed it for the first time.
    const old: Told = (b) => b.edit('e4', '/repo/app/docs/a.md', 2, 1);
    expect(inTurns(turn, 'rm -rf docs', 'git checkout docs/', turn, old)[1]).toBeUndefined();
    expect(inTurns('rm -rf src/old', turn, write('n1'))).toEqual(['2 files', '1 file, new']);
    // Git leaves a new file that it does not know.
    const left = [write('n1'), turn, 'git rm -rq src/old', turn, write('n2')];
    expect(inTurns(turn, ...left)[2]).toBeUndefined();
  });

  it('may not be all in a request with a command that names no file', () => {
    const mayBeMore = (command: string) => {
      const { page } = after(turn, edited, command, turn, 'ls');
      const [before, its, later] = page.turns.map(({ did }) => did.files);
      expect([before?.more, later?.more]).toEqual([undefined, undefined]);
      return / possibly (?:more|1 or more others)$/.test((its && say.files(its)) ?? '');
    };
    for (const command of ['npm run codegen', 'rm -rf src/old', 'mv src/ lib/', 'git stash'])
      expect(mayBeMore(command), command).toBe(true);
    for (const command of [REMOVE, 'cat src/label.mjs', 'git status', 'git diff > /dev/null'])
      expect(mayBeMore(command), command).toBe(false);
  });

  it('has the doubt in each request whose steps leave one', () => {
    expect(inTurns('mv src/ lib/')[0]).toBe('2 files, 2 possibly deleted');
    expect(inTurns(MAYBE, 'git restore src/label.mjs')[0]).toBe('2 files, 1 possibly put back');
    expect(inTurns('git restore src/label.mjs', turn, MAYBE)[0]).toBe(
      '2 files, 1 possibly put back',
    );
    expect(inTurns(MAYBE, turn, MAYBE)[0]).toBe('2 files, 1 possibly deleted');
    expect(inTurns(MAYBE, turn, 'npm run codegen')[0]).toBe('2 files, 1 possibly deleted');
    expect(
      inTurns(turn, write('n1'), 'git clean -fd', turn, 'rm src/old/new.mjs 2>/dev/null; ls')[1],
    ).toBe('1 file, new, possibly removed');
  });
});
