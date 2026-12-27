import type { StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { LOOKED_AT, sessionFrom, stateOf, toldOf } from '../testing/examplePagesBuilder.ts';
import { pageOf } from './pageOf.ts';
import { wordsIn } from './words.ts';

// A session of Codex, whose record names the branch only at the start: `main`. Which branch its page
// names after one command.

interface Run {
  /** What Git or another program printed. */
  printed?: string;
  code?: number;
  /** The folder in which the command began. */
  cwd?: string;
  /** The person stopped it. */
  stopped?: true;
  /** Git was not asked for the root of the repository. */
  noRoot?: true;
}

const GONE = "Switched to branch 'later'\n";
const NEW = "Switched to a new branch 'later'\n";

function branchAfter(command: string, run: Run = {}) {
  const { printed = '', code = 0, cwd, stopped, noRoot } = run;
  const result: ToolResult = {
    ...{ kind: 'command', exit: { code, observation: 'explicit' }, truncated: false },
    ...{ outputExcerpt: printed, outputChars: printed.length },
  };
  const look = (b: EventBuilder): StoredEvent =>
    b.raw({
      ...{ id: 'look', kind: 'git.snapshot', trigger: 'session.started' },
      ...{ repoRoot: '/repo/app', branch: 'main' },
    });
  const { events } = sessionFrom((b) => [
    b.raw({ id: 'start', kind: 'session.started', cwd: '/repo/app', gitBranch: 'main' }),
    ...(noRoot ? [] : [look(b)]),
    b.turnStarted('Do it'),
    b.toolCalled('c', 'Bash', { kind: 'command', command, cwd }),
    stopped
      ? b.toolFailed('c', 'Bash', 'aborted by user after 2.2s', undefined, true)
      : b.toolCompleted('c', 'Bash', result, code !== 0),
    b.turnEnded('Done.'),
  ]);
  const state = stateOf(events, { id: 'codex:x', program: 'codex', cwd: '/repo/app' });
  return pageOf(state, LOOKED_AT, toldOf(state, events)).branch;
}

type Case = [command: string, run?: Run];

describe('the page names the new branch after a switch that worked', () => {
  it.each<[string, string, Run?]>([
    ['git switch later', 'later'],
    ['git switch later', 'later', { printed: GONE }],
    ['git checkout release/2.x', 'release/2.x', { printed: "Switched to branch 'release/2.x'\n" }],
    ['git checkout -q later > log.txt', 'later'],
    [
      'git checkout src/a.ts && git checkout -q later',
      'later',
      { printed: 'Updated 1 path from the index' },
    ],
    [
      'git checkout -q later && git checkout src/a.ts',
      'later',
      { printed: 'Updated 1 path from the index' },
    ],
    ['cd ../notes && git log; cd ../app && git switch later', 'later'],
    ['git switch later && cd ../notes && ls', 'later'],
  ])('that went to %s -> %s', (command, branch, run) => {
    expect(branchAfter(command, run)).toBe(branch);
  });
});

describe('the page names no branch after a command', () => {
  it.each<Case>([
    ['git switch -'],
    ['git checkout -qb fix/login.ts'],
    ['git checkout later --'],
    ['git checkout --detach HEAD src'],
    ['git checkout "$BRANCH"'],
    ['git branch -m fix'],
    ['git branch -M main fix'],
    ['git stash branch later'],
    ['gh pr checkout 12'],
    ['git switch later 2>/dev/null; npm test', { code: 1 }],
    ['git checkout src/a.ts && git branch -m fix', { printed: 'Updated 1 path from the index' }],
    ['git checkout src/shop && git branch -m fix', { printed: 'Updated 2 paths from the index' }],
    ['bash -c "git switch -q later"'],
    ['echo $(git switch -q later)'],
    ['git switch later && npm test', { stopped: true }],
    // An alias or a script of the project.
    ['git co later', { printed: GONE }],
    ['./release.sh', { printed: `Release 2\n${NEW}` }],
    // Here Git fails with what a hook of the project said.
    ['git switch later', { printed: `${GONE}No node_modules\n`, code: 1 }],
    // Nobody knows that the other folder is not part of this repository.
    ['git -C ../notes switch later', { noRoot: true }],
    ['git -C "$THERE" switch later'],
    ['cd "$THERE" && git switch later; cd /repo/app && npm test'],
  ])('that went to another one, or may have: %s', (command, run) => {
    expect(branchAfter(command, run)).toBeUndefined();
  });

  it('that is too long to read, or has too many steps', () => {
    const long = `cat > notes.txt <<'END'\n${'a line\n'.repeat(4_000)}git switch later\nEND`;
    const steps = (n: number) => 'git -C ../notes switch later; '.repeat(n);
    expect([long, steps(6), steps(400)].map((command) => branchAfter(command))).toEqual([
      ...[undefined, undefined, undefined],
    ]);
  });
});

describe('the page still names the branch after a command', () => {
  it.each<Case>([
    ['git switch later', { printed: 'fatal: invalid reference: later\n', code: 128 }],
    ['npm test && git switch later', { code: 1 }],
    // Codex records what a command that goes on after the stop comes to.
    ['git switch later', { stopped: true }],
    ['git switch main', { printed: "Already on 'main'\n" }],
    ['git checkout HEAD src/label'],
    ['git checkout HEAD -- src/label'],
    ['git checkout src/shop', { printed: 'Updated 2 paths from the index\n' }],
    ['git checkout src/shop/'],
    ['git checkout HEAD src/label 2>/dev/null'],
    ['git checkout HEAD -- "$FILE"'],
    ['git stash && git checkout HEAD src/label && git stash pop'],
    ['git checkout -p'],
    ['grep -rn "git checkout main" docs'],
    ["cat > notes.txt <<'END'\ngit switch later\nEND"],
    ['git branch -M main'],
    ['git branch -m other fix'],
    ['git branch --show-current'],
    ['git stash list'],
    ['git -C ../notes switch later', { printed: GONE }],
    ['cd ../notes && git switch later', { printed: GONE }],
    ['(cd ../notes && git switch later); npm test'],
    ['git switch later', { printed: GONE, cwd: '/repo/notes' }],
    ['git -C .worktrees/fix switch later', { printed: GONE }],
  ])('that did not leave it: %s', (command, run) => {
    expect(branchAfter(command, run)).toBe('main');
  });
});

describe('commits and pushes of a session that left its branch', () => {
  const say = wordsIn('UTC');
  const commit = (name: string, id: string): Step => ['git commit -m x', `[${name} ${id}] x\n`];
  const push = (name: string): Step => ['git push', `   1a2b3c4..4f1c2aa  ${name} -> ${name}\n`];
  const leave: Step = ['git switch -c later', NEW];
  type Step = [command: string, printed: string];
  /** The line about Git after these commands, one minute between them, and the commits of the request. */
  const told = (...steps: Step[]) => {
    const { events } = sessionFrom((b) => [
      b.raw({ id: 'start', kind: 'session.started', cwd: '/repo/app', gitBranch: 'main' }),
      b.turnStarted('Do it'),
      ...steps.flatMap(([command, outputExcerpt], n) => {
        const ts = `2026-08-16T11:0${n}:00.000Z`;
        const exit = { code: 0, observation: 'explicit' } as const;
        const cut = { outputChars: outputExcerpt.length, truncated: false };
        return [
          { ...b.toolCalled(`c${n}`, 'Bash', { kind: 'command', command }), ts },
          {
            ...b.toolCompleted(`c${n}`, 'Bash', { kind: 'command', exit, outputExcerpt, ...cut }),
            ts,
          },
        ];
      }),
      b.turnEnded('Done.'),
    ]);
    const state = stateOf(events, { id: 'codex:x', program: 'codex', cwd: '/repo/app' });
    const page = pageOf(state, LOOKED_AT, toldOf(state, events));
    const line = [say.branch, say.commits, say.pushed].flatMap((tell) => tell(page) ?? []);
    return [line.join(' '), page.turns[0]?.did.commits.map(({ branch }) => branch)];
  };

  it('has the branch beside each, for the page names none', () => {
    const before = [commit('main', '1a2b3c4'), push('main')];
    expect(told(...before)).toEqual([
      'Branch main. Commit 1a2b3c4, 11:00. Pushed at 11:01.',
      [undefined],
    ]);
    expect(told(...before, leave)).toEqual([
      'Most recently on branch later. Commit 1a2b3c4 on branch main, 11:00. Pushed branch main at 11:01.',
      ['main'],
    ]);
    // The last push is told, whichever branch it sent.
    expect(told(...before, leave, commit('later', '4f1c2aa'), push('later'))).toEqual([
      'Most recently on branch later. 2 commits, the last 4f1c2aa, 11:03. Pushed at 11:04.',
      ['main', undefined],
    ]);
  });
});
