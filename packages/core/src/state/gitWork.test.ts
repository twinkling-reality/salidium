import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { pageOf } from '../facts/pageOf.ts';
import { toldIn } from '../facts/told.ts';
import { wordsIn } from '../facts/words.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState, reviveState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

/*
 * What the page says of commits and pushes, from the command and from what Git printed. A commit that
 * was not made, or one that is not where the page says, is worse than one that is missing.
 */

const ROOT = '/work/rota';
const say = wordsIn('UTC');
const NOW = Date.parse('2026-08-16T12:00:00.000Z');

type Step = (b: EventBuilder) => readonly StoredEvent[];
const run =
  (command: string, output = '', code = 0): Step =>
  (b) => {
    calls += 1;
    return b.command(`c${calls}`, command, output, { exitCode: code });
  };
let calls = 0;
const edit =
  (path = 'src/pay.ts'): Step =>
  (b) => {
    calls += 1;
    return b.edit(`c${calls}`, `${ROOT}/${path}`, 1, 1);
  };

function session(...steps: Step[]): { state: RunState; events: StoredEvent[] } {
  const state = createInitialState({
    ...{ sessionId: 'claude-code:s', provider: 'claude-code', providerSessionId: 's', cwd: ROOT },
  });
  const b = new EventBuilder('claude-code:s');
  const begin = { ...b.sessionStarted(ROOT), gitBranch: 'main' } as StoredEvent;
  const events = [begin, b.turnStarted('Round up'), ...steps.flatMap((step) => step(b))];
  for (const event of events) applyEvent(state, event);
  return { state, events };
}

/** The line about Git on the page, without the times. */
function lineOf({ state, events }: ReturnType<typeof session>): string {
  const [line, again] = [state, reviveState(JSON.parse(JSON.stringify(state)))].map((one) => {
    const page = pageOf(one, NOW, toldIn(events));
    return [say.commits(page), say.pushed(page)].filter(Boolean).join(' ');
  });
  expect(again).toBe(line);
  return (line ?? '').replace(/(?:, | at )\d\d:\d\d(?=[.,]| was| went)/g, '');
}

const made = (id: string, subject = 'Say more', branch = 'main') =>
  `[${branch} ${id}] ${subject}\n 1 file changed, 1 insertion(+)\n`;
const commit = (id: string) => run('git commit -am "Say more"', made(id));
const TO = 'To https://github.com/acme/rota.git\n';
const sent = (branch = 'main') => `${TO}   1a2b3c4..5d6e7f8  ${branch} -> ${branch}\n`;
const push = run('git push', sent());
const REJECTED =
  `${TO} ! [rejected]        main -> main (fetch first)\n` +
  "error: failed to push some refs to 'https://github.com/acme/rota.git'\n";

describe('a push', () => {
  it.each<[string, Step[], string]>([
    ['with all commits', [commit('aaaaaa1'), push], 'Commit aaaaaa1. Pushed.'],
    [
      'before a commit',
      [commit('aaaaaa1'), push, commit('aaaaaa2')],
      '2 commits, the last aaaaaa2. Pushed, before the last commit.',
    ],
    [
      'before the only one',
      [push, commit('aaaaaa2')],
      'Commit aaaaaa2. Pushed, before this commit.',
    ],
    [
      'before two of three',
      [commit('aaaaaa1'), push, commit('aaaaaa2'), commit('aaaaaa3')],
      '3 commits, the last aaaaaa3. Pushed, before the last 2 commits.',
    ],
    [
      'before each of two',
      [push, commit('aaaaaa2'), commit('aaaaaa3')],
      '2 commits, the last aaaaaa3. Pushed, before these 2 commits.',
    ],
    [
      'before a commit that was amended',
      [commit('aaaaaa1'), push, run('git commit --amend -am "Say more"', made('aaaaaa2'))],
      'Commit aaaaaa2. Pushed, before this commit.',
    ],
    [
      'and once more',
      [commit('aaaaaa1'), push, commit('aaaaaa2'), push],
      '2 commits, the last aaaaaa2. Pushed.',
    ],
    [
      'between two commits of one command',
      [
        run(
          'git commit -am "Say more" && git push && git commit --allow-empty -m "Again"',
          made('aaaaaa1') + sent() + made('aaaaaa2', 'Again'),
        ),
      ],
      '2 commits, the last aaaaaa2. Pushed, before the last commit.',
    ],
    [
      'behind the commits of one command',
      [
        run(
          'git commit -am "Say more"; git commit --allow-empty -m "Again" && git push',
          made('aaaaaa1') + made('aaaaaa2', 'Again') + sent(),
        ),
      ],
      '2 commits, the last aaaaaa2. Pushed.',
    ],
    [
      'of another branch',
      [commit('aaaaaa1'), run('git push origin docs', sent('docs'))],
      'Commit aaaaaa1. Pushed branch docs.',
    ],
    [
      'of another branch, without a word of Git',
      [commit('aaaaaa1'), run('git push -q origin docs')],
      'Commit aaaaaa1. Pushed.',
    ],
    [
      'of a branch starting with v and a digit, without a word of Git (S4)',
      [commit('aaaaaa1'), run('git push -q origin v2-branch')],
      'Commit aaaaaa1. Pushed.',
    ],
    [
      'of a branch starting with digits, without a word of Git (S4)',
      [commit('aaaaaa1'), run('git push -q origin 2026-release')],
      'Commit aaaaaa1. Pushed.',
    ],
    [
      'of a ref named like a branch, without a word of Git (S4)',
      [commit('aaaaaa1'), run('git push -q origin release-foo')],
      'Commit aaaaaa1. Pushed.',
    ],
    [
      'of a commit pushed before another commit at the same timestamp (H19)',
      [
        (b) => {
          const ts = '2026-08-16T09:01:00.000Z';
          const stamp = (events: readonly StoredEvent[]) => events.map((e) => ({ ...e, ts }));
          return [
            ...stamp(b.command('t1', 'git commit -m c1', made('aaaaaa1', 'c1'), { exitCode: 0 })),
            ...stamp(b.command('t2', 'git push origin main', sent(), { exitCode: 0 })),
            ...stamp(b.command('t3', 'git commit -m c2', made('aaaaaa2', 'c2'), { exitCode: 0 })),
          ];
        },
      ],
      '2 commits, the last aaaaaa2. Pushed, before the last commit.',
    ],
    [
      'to another name',
      [commit('aaaaaa1'), run('git push -q -u origin HEAD:refs/heads/review')],
      'Commit aaaaaa1. Pushed branch review.',
    ],
    [
      'of its own name, without a word of Git',
      [commit('aaaaaa1'), run('git push -q -o ci.skip origin docs +main:main')],
      'Commit aaaaaa1. Pushed.',
    ],
    [
      'with its tags',
      [
        commit('aaaaaa1'),
        run('git push origin main --tags', `${sent()} * [new tag]         v1 -> v1\n`),
      ],
      'Commit aaaaaa1. Pushed.',
    ],
  ])('%s', (_, steps, line) => {
    expect(lineOf(session(edit(), ...steps))).toBe(line);
  });

  it.each<[string, string, string]>([
    ['tags', 'git push --tags', `${TO} * [new tag]         v1 -> v1\n`],
    ['tags without a word', 'git push -q --tags', ''],
    ['a tag', 'git push origin v1.0', `${TO} * [new tag]         v1.0 -> v1.0\n`],
    ['a tag by its whole name', 'git push -q origin refs/tags/spring', ''],
    ['a tag behind the word', 'git push -q origin tag spring', ''],
    ['tags that were left', 'git push --follow-tags', `${TO} * [new tag]         v1 -> v1\n`],
    ['nothing, with --delete', 'git push origin --delete old', `${TO} - [deleted]         old\n`],
    ['nothing, with --dry-run', 'git push --dry-run', sent()],
  ])('of %s takes no commit with it', (_, command, output) => {
    expect(lineOf(session(edit(), commit('aaaaaa1'), run(command, output)))).toBe(
      'Commit aaaaaa1.',
    );
  });
});

describe('a quiet commit before a push that was refused', () => {
  const quiet = run('git commit -qam "Say more"; git push 2>&1 | tail -3', REJECTED);
  const OPEN = 'The record does not show whether the commit was made.';
  const LONG =
    'commit 09cb65f86c862f94d804cf7ceb38b2eaf13cf893 (HEAD -> main)\n' +
    'Author: A <a@example.invalid>\nDate:   Sat Dec 26 22:31:52 2026 -0500\n\n    Say more\n';
  const CLEAN = 'On branch main\nYour branch is ahead\n\nnothing to commit, working tree clean\n';
  const look =
    (head: string, dirty: string[] = []): Step =>
    (b) => {
      calls += 1;
      return [
        b.raw({
          ...{ id: `look${calls}`, kind: 'git.snapshot', repoRoot: ROOT, branch: 'main', head },
          ...{ trigger: 'turn.ended', dirtyTruncated: false },
          dirty: dirty.map((path) => ({ path, status: 'M' })),
        } as unknown as Parameters<EventBuilder['raw']>[0]),
      ];
    };
  const [was, is] = ['b', 'a'].map((sign) => sign.repeat(40)) as [string, string];

  it.each<[string, Step[], string]>([
    [
      'the log',
      [look(was), edit(), quiet, run('git log --oneline -2', 'aaaaaa1 Say more\nbbbbbb2 Begin\n')],
      'Commit aaaaaa1.',
    ],
    ['the long log', [look(was), edit(), quiet, run('git log -1', LONG)], 'Commit 09cb65f.'],
    [
      'the log behind other steps',
      [
        look(was),
        edit(),
        quiet,
        run(
          'cd /work/rota && npm ls; git log --oneline -1',
          'rota@1.0.0\naaaaaa1 (HEAD -> main) Say more\n',
        ),
      ],
      'Commit aaaaaa1.',
    ],
    ['a clean status', [edit(), quiet, run('git status', CLEAN)], 'A commit.'],
    [
      'a clean list',
      [edit(), quiet, run('git status -sb', '## main...origin/main [ahead 1]\n')],
      'A commit.',
    ],
  ])('is known by %s', (_, steps, line) => {
    const one = session(...steps);
    expect(lineOf(one)).toBe(line);
    expect(one.state.git.unsure).toEqual([]);
  });

  it('is known by the log of its own command when HEAD before it is known', () => {
    const own = run('git commit -qam "Say more"; git log --oneline -1', 'aaaaaa1 Say more\n');
    expect(lineOf(session(look(was), edit(), own))).toBe('Commit aaaaaa1.');
    const before = run(
      'git log --oneline -1; git commit -qam "Say more"; ls',
      'aaaaaa1 Say more\n',
    );
    expect(lineOf(session(look(was), edit(), before))).toBe(OPEN);
  });

  it('stays open when git log matches a pre-existing HEAD with no prior known HEAD (H8/S3)', () => {
    const log = run('git log --oneline -2', 'aaaaaa1 Say more\nbbbbbb2 Begin\n');
    expect(lineOf(session(edit(), quiet, log))).toBe(OPEN);
  });

  it('stays open when git log matches the exact prior snapshot HEAD (M09b)', () => {
    const sha = 'b'.repeat(40);
    const log = run('git log --oneline -1', `${sha.slice(0, 7)} Say more\n`);
    expect(lineOf(session(look(sha), edit(), quiet, log))).toBe(OPEN);
  });

  it('stays open when clean status follows only ignored or deleted files (H9/S2)', () => {
    const sb = run('git status -sb', '## main...origin/main\n');
    expect(lineOf(session(edit('dist/out.js'), quiet, sb))).toBe(OPEN);
    expect(lineOf(session(edit('build/out.js'), quiet, sb))).toBe(OPEN);
    expect(lineOf(session(edit('ignored.log'), quiet, sb))).toBe(OPEN);
    expect(lineOf(session(edit('src/local.config'), quiet, sb))).toBe(OPEN);
    expect(lineOf(session(edit('new.txt'), quiet, run('rm new.txt && git status', CLEAN)))).toBe(
      OPEN,
    );
  });

  it('stays open when two unsure commits precede a clean status (M11)', () => {
    const two = session(edit(), quiet, edit(), quiet, run('git status', CLEAN));
    expect(two.state.git.commits).toHaveLength(0);
    expect(two.state.git.unsure).toHaveLength(2);
  });

  it('proves a quiet commit chained before a rejected push (M14b)', () => {
    const chained = run('git commit -qam "Say more" && git push', REJECTED, 1);
    expect(lineOf(session(edit(), chained))).toBe('A commit.');
  });

  it('proves a quiet commit when a better transcript record upgrades git status or git log (H16/S9)', () => {
    const runUpgrade = (cmd: string, hookOut: string, trOut: string) => {
      const state = createInitialState({
        sessionId: 'claude-code:u',
        provider: 'claude-code',
        providerSessionId: 'u',
        cwd: ROOT,
      });
      const b = new EventBuilder('claude-code:u', '2026-08-16T09:00:00.000Z');
      const startEvents = [
        { ...b.sessionStarted(ROOT), gitBranch: 'main' } as StoredEvent,
        b.turnStarted('Round up'),
        ...look(was)(b),
        ...edit()(b),
        ...quiet(b),
      ];
      const [lkCall, lkHook] = b.command('lk', cmd, hookOut, { exitCode: 0 });
      const [, lkTr] = b.command('lk', cmd, trOut, { exitCode: 0 });
      if (!lkCall || !lkHook || !lkTr) throw new Error('Expected look events');
      for (const event of [
        ...startEvents,
        { ...lkCall, source: { ...lkCall.source, channel: 'hook' as const } },
        { ...lkHook, source: { ...lkHook.source, channel: 'hook' as const } },
      ])
        applyEvent(state, event);
      expect(state.git.commits).toHaveLength(0);
      applyEvent(state, {
        ...lkTr,
        id: 'claude-code:u#tr',
        seq: 999,
        source: { ...lkTr.source, channel: 'transcript' },
      });
      return state.git.commits.length;
    };
    expect(runUpgrade('git status -sb', '', '## main...origin/main\n')).toBe(1);
    expect(runUpgrade('git log --oneline -2', '', 'aaaaaa1 Say more\nbbbbbb2 Begin\n')).toBe(1);
  });

  it.each<[string, Step[]]>([
    ['nothing looks', []],
    ['the log begins with another one', [run('git log --oneline -1', 'bbbbbb2 Begin\n')]],
    [
      'the log is that of another project',
      [run('git -C ../site log --oneline -1', 'aaaaaa1 Say more\n')],
    ],
    ['the list has a file', [run('git status -sb', '## main\n M src/pay.ts\n')]],
    ['the list is cut', [run('git status -sb | head -1', '## main\n')]],
    ['another step can have printed nothing', [run('git status -s; echo "## main"', '## main\n')]],
    ['the files were put back', [run('git checkout -- .'), run('git status', CLEAN)]],
    ['they were stashed', [run('git stash -q'), run('git status', CLEAN)]],
    [
      'a merge went on',
      [run('git -C . pull --rebase -q'), run('git log --oneline -1', 'aaaaaa1 Say more\n')],
    ],
  ])('stays open where %s', (_, steps) => {
    expect(lineOf(session(edit(), quiet, ...steps))).toBe(OPEN);
  });

  it('stays open where a second push behind a semicolon could print the refusal', () => {
    const both = run('git commit -qam "Say more" && git push -q; git push -q', REJECTED);
    expect(lineOf(session(edit(), both))).toContain(OPEN);
  });

  it('stays open where the one from before it has the same words', () => {
    const log = run('git log --oneline -1', 'aaaaaa1 Say more\n');
    const all = session(edit(), commit('aaaaaa1'), edit(), quiet, log);
    expect(lineOf(all)).toBe(`${OPEN} Commit aaaaaa1.`);
  });

  it('stays open where only files changed that Git may not know', () => {
    const state = session(quiet, run('git status', CLEAN));
    expect(lineOf(state)).toBe(OPEN);
  });

  it('is known when HEAD went on and none of its files is left', () => {
    expect(lineOf(session(look(was), edit(), quiet, look(is)))).toBe('Commit aaaaaaa.');
    expect(lineOf(session(look(was), edit(), quiet, look(is, ['src/pay.ts'])))).toBe(OPEN);
    expect(lineOf(session(look(was), edit(), quiet, look(was)))).toBe(OPEN);
    const pulled = run('git pull -q --rebase');
    expect(lineOf(session(look(was), edit(), quiet, pulled, look(is)))).toBe(OPEN);
  });
});
