import type { GitOperation, StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { isElsewhere } from '../verification/folders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

type CommandResult = Extract<ToolResult, { kind: 'command' }>;

const ran = (output: string, more: Partial<CommandResult> = {}): CommandResult => ({
  ...{ kind: 'command', exit: { code: 0, observation: 'explicit' } },
  ...{ outputExcerpt: output, outputChars: output.length, truncated: false, ...more },
});

function stateOf(cwd: string, events: StoredEvent[]) {
  const [sessionId, providerSessionId] = ['claude-code:t', 't'];
  const state = createInitialState({ sessionId, provider: 'claude-code', providerSessionId });
  state.cwd = cwd;
  for (const event of events) applyEvent(state, event);
  return state;
}
const gitOf = (events: StoredEvent[]) => stateOf('/repo/app', events).git;

type Command = [command: string, printed?: string, op?: GitOperation, cwd?: string];

/** The state after these commands, each with what it printed and the folder in which it began. */
function stateAfter(cwd: string, commands: Command[]) {
  const b = new EventBuilder();
  return stateOf(
    cwd,
    commands.flatMap(([command, printed = '', gitOperation, from], index) => [
      b.toolCalled(`c${index}`, 'Bash', {
        ...{ kind: 'command', command },
        ...(from ? { cwd: from } : {}),
      }),
      b.toolCompleted(`c${index}`, 'Bash', ran(printed, { gitOperation })),
    ]),
  );
}
const gitAfter = (...commands: Command[]) => stateAfter('/repo/app', commands).git;

describe('the branch of a commit', () => {
  it.each([
    ['[fix 1234567] Round it\n 1 file changed', 'fix'],
    ['[feature/round (root-commit) 1234567] Round it', 'feature/round'],
    ['npm notice\n  [fix 1234567] Round it', 'fix'],
    ['[detached HEAD 1234567] Round it', undefined],
  ])('is read from the line of Git: %s', (printed, branch) => {
    const { commits } = gitAfter(['git commit -m "Round it"', printed]);
    expect(commits.map((one) => [one.sha, one.branch])).toEqual([['1234567', branch]]);
  });

  it('is the one that the agent recorded, before what stands in the output', () => {
    const commit = { sha: '1234567', kind: 'committed', branch: 'fix' };
    const { commits } = gitAfter(['git commit -m x; git log', '[main 7654321] y', { commit }]);
    expect(commits).toMatchObject([commit]);
  });

  it('is not known of a quiet commit', () => {
    expect(gitAfter(['git commit -qm "Round it"']).commits[0]).not.toHaveProperty('branch');
  });
});

it('stands at its time when the record of a helper is read after that of the session', () => {
  const b = new EventBuilder();
  const made = (sha: string, words: string) => [
    b.toolCalled(sha, 'Bash', { kind: 'command', command: `git commit ${words}; git push -q` }),
    b.toolCompleted(sha, 'Bash', ran(`[main ${sha}] x\n   1a2b3c4..${sha}  main -> main`)),
  ];
  const quiet = [
    b.toolCalled('c1', 'Bash', { kind: 'command', command: 'git commit -qm x; ls' }),
    b.toolCompleted('c1', 'Bash', ran('')),
  ];
  const helper = [...quiet, ...made('1111111', '-m x'), ...made('2222222', '--amend -m y')];
  const own = made('3333333', '-m z');
  const git = gitOf([...own, ...helper].map((event, index) => ({ ...event, seq: index + 1 })));
  expect(git.commits.map(({ sha }) => sha)).toEqual(['2222222', '3333333']);
  expect(git.pushes.map(({ callId }) => callId)).toEqual(['1111111', '2222222', '3333333']);
  expect(git.head).toBe('3333333');
});

function failed(command: string, printed: string) {
  const b = new EventBuilder();
  const call = b.toolCalled('c', 'Bash', { kind: 'command', command });
  return gitOf([call, b.toolFailed('c', 'Bash', `Exit code 1\n${printed}`, 1)]);
}

describe('a commit in a command that failed', () => {
  const MADE = '[main 1234567] Round it\n 1 file changed\n';
  const REFUSED = " ! [rejected]  main -> main\nerror: failed to push some refs to '../r.git'";

  it('is kept when only its push was refused', () => {
    const { commits, pushes } = failed('git commit -m "Round it" && git push', MADE + REFUSED);
    expect([commits, pushes]).toMatchObject([[{ sha: '1234567', branch: 'main' }], []]);
  });

  it.each([
    ['refused by a hook', 'git commit -m "Round it" && git push', 'pre-commit: 2 errors'],
    ['empty', 'git commit -m "Round it" && git push', 'nothing to commit, working tree clean'],
    ['only quoted', 'cat notes.txt missing.txt', MADE],
  ])('is none when it was %s', (_, command, printed) => {
    expect(failed(command, printed).commits).toEqual([]);
  });
});

describe('a commit beside words of another step', () => {
  const CLEAN = 'On branch main\nnothing to commit, working tree clean';
  const OPEN = 'no changes added to commit (use "git add" and/or "git commit -a")';
  const [MADE, NONE, UNSURE] = [
    [1, 0],
    [0, 0],
    [0, 1],
  ];
  const known = ({ commits, unsure = [] }: ReturnType<typeof gitOf>) => [
    commits.length,
    unsure.length,
  ];

  it.each([
    ['git commit -qam x && git status', CLEAN],
    ['git status; git add .; git commit -qm x', OPEN],
    ['git status; git init -q; git add . && git commit -qm x', 'fatal: not a git repository'],
  ])('is kept when it ended well itself: %s', (command, printed) => {
    expect(known(gitAfter([command, printed]))).toEqual(MADE);
  });

  it('is not known when the end is that of another step too', () => {
    expect(known(gitAfter(['git commit -qam x; git status', CLEAN]))).toEqual(UNSURE);
    expect(known(failed('git commit -qam x && git status && npm test', CLEAN))).toEqual(UNSURE);
  });

  it('is none when only it can have said so', () => {
    expect(known(failed('git commit -am x && git status', CLEAN))).toEqual(NONE);
    expect(known(gitAfter(['git commit -am x; git status --short', CLEAN]))).toEqual(NONE);
  });

  it('is not made by an end with 1 that answers for a later step', () => {
    const after = (printed: string) => {
      const b = new EventBuilder();
      const command = 'git commit -qam x && grep -q y z.txt';
      const exit = { observation: 'inferred-success', answer: 1 } as const;
      return gitOf([
        b.toolCalled('c', 'Bash', { kind: 'command', command }),
        b.toolCompleted('c', 'Bash', ran(printed, { exit })),
      ]);
    };
    expect([after(''), after(CLEAN)].map(known)).toEqual([UNSURE, NONE]);
  });
});

describe('the folder of a commit', () => {
  it('is the one that the command went to, or the one the shell was in', () => {
    const { commits, pushes } = gitAfter(
      ['cd ../depot && git commit -qm "Open it" && git push -q'],
      ['git commit -qm "Round it"', '', undefined, '/repo/app/src'],
      ['cd "$(mktemp -d)" && git init -q && git commit -qm "Try it"'],
    );
    expect(commits.map(({ folder }) => folder)).toEqual(['/repo/depot', '/repo/app/src', null]);
    expect(pushes.map(({ folder }) => folder)).toEqual(['/repo/depot']);
  });

  it('decides which commit an amended one takes the place of', () => {
    const amend = 'git commit -q --amend --no-edit';
    const folders = (...commands: string[]) =>
      gitAfter(...commands.map((command): [string] => [command])).commits.map((one) => one.folder);
    expect(folders('git commit -qm a', `cd src && ${amend}`)).toEqual(['/repo/app/src']);
    expect(folders('git commit -qm a', 'git -C ../depot commit -qm b', amend)).toEqual([
      '/repo/depot',
      '/repo/app',
    ]);
    // The one before it was made before the session.
    expect(folders('git commit -qm a', `cd ../depot && ${amend}`)).toEqual([
      '/repo/app',
      '/repo/depot',
    ]);
  });

  it.each([
    ['/Users/me/shop', 'file:///Users/me/shop'],
    ['/Users/me/my shop', 'file:///Users/me/my%20shop'],
    ['/Users/me/shop', 'packages/a'],
    ['/Users/me/shop', '/Users/me/Shop'],
    ['/Users/me/shop', '~/shop'],
    ['C:\\Users\\me\\shop', 'c:/Users/me/shop'],
    ['C:\\Users\\me\\shop', '/c/Users/me/shop'],
    ['C:\\Users\\me\\shop', 'file:///C:/Users/me/shop/src'],
    ['C:\\Users\\me\\shop', '~/shop'],
  ])('is that of the project %s under its other name %s', (cwd, name) => {
    const isAddress = name.startsWith('file:');
    const { git, ...state } = stateAfter(cwd, [
      ['git commit -qm x && git push -q', '', undefined, name],
      [`cd ${isAddress ? '.' : name} && git commit -qm y`],
    ]);
    const folders = [...git.commits, ...git.pushes].map(({ folder }) => folder);
    expect(folders).toHaveLength(3);
    expect(folders.filter((folder) => isElsewhere(state, folder))).toEqual([]);
  });

  it.each([
    ['/Users/me/shop', 'file:///Users/me/depot'],
    ['/Users/me/shop', '/Users/me/Shopping'],
    ['C:\\Users\\me\\shop', '/d/Users/me/shop'],
  ])('is not that of the project %s when it is %s', (cwd, name) => {
    const { git, ...state } = stateAfter(cwd, [['git commit -qm x', '', undefined, name]]);
    expect(git.commits.map(({ folder }) => isElsewhere(state, folder))).toEqual([true]);
  });

  it('says nothing of the head of the project when it is another one', () => {
    const [first, second] = ['[main 1234567] Round it', '[main 7654321] Open it'];
    const { head } = gitAfter(
      ['git commit -m "Round it"', first],
      ['cd ../depot && git commit -m "Open it"', second],
    );
    expect(head).toBe('1234567');
  });
});

describe('the branch of a push', () => {
  const to = 'To github.com:me/shop.git\n';
  it.each<[printed: string, branch: string | undefined]>([
    [`${to}   c5ae4a0..20cb60b  main -> main\n`, 'main'],
    [`${to} * [new branch]      HEAD -> fix\nbranch 'fix' set up to track 'origin/fix'.`, 'fix'],
    [`${to} + c5ae4a0...20cb60b fix -> fix (forced update)`, 'fix'],
    [`${to} * [new branch]      fix -> fix\n * [new tag]         v1.0 -> v1.0`, 'fix'],
    [`${to} * [new tag]         v1.0 -> v1.0`, undefined],
    ['Everything up-to-date', undefined],
  ])('is read from the line of Git: %s', (printed, branch) => {
    const { pushes, unsure } = gitAfter(['git push; git status', printed]);
    expect([pushes.map((one) => one.branch), unsure]).toEqual([[branch], undefined]);
  });

  it.each([
    ' * branch            main       -> FETCH_HEAD\n   c5ae4a0..20cb60b  main       -> origin/main',
    ' + c5ae4a0...20cb60b fix -> origin/fix  (forced update)',
    ' ! [rejected]        main -> main (fetch first)',
  ])('is not read from one that Git only fetched or refused: %s', (printed) => {
    const { pushes, unsure } = gitAfter(['git pull origin main; git push; git status', printed]);
    expect([pushes, unsure?.map(({ what }) => what)]).toEqual([[], ['push']]);
  });
});

it('counts a commit once when it was amended before a better record of it came', () => {
  const b = new EventBuilder();
  const called = (id: string, command: string) =>
    b.toolCalled(id, 'Bash', { kind: 'command', command });
  const ended = (id: string, exit: CommandResult['exit']) =>
    b.toolCompleted(id, 'Bash', ran('', { exit }));
  const [first, better] = [
    { observation: 'inferred-success' },
    { code: 0, observation: 'explicit' },
  ] as const;
  const { commits } = gitOf([
    ...[called('c1', 'git commit -qm x'), ended('c1', first)],
    ...[called('c2', 'git commit -q --amend -m y'), ended('c2', first), ended('c1', better)],
  ]);
  expect(commits.map(({ callId }) => callId)).toEqual(['c2']);
});
