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
    ['[losgelöster HEAD 1234567] Round it', undefined],
    ['[HEAD détachée 1234567] Round it', undefined],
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

  it('is known of a quiet commit when the agent knows it, and not from the output', () => {
    const commit = { sha: '1234567', kind: 'committed', branch: 'fix' };
    const quiet = 'git commit -qm "Round it" && npm test';
    expect(gitAfter([quiet, '', { commit }]).commits).toMatchObject([commit]);
    // A test printed it, not in the form of Git.
    const { commits } = gitAfter([quiet, 'ok 1 - [fix 1234567] Round it', { commit }]);
    expect(commits.map(({ sha, branch }) => [sha, branch])).toEqual([['', undefined]]);
  });
});

it('stands at its time when the record of a helper is read after that of the session', () => {
  const b = new EventBuilder();
  const made = (sha: string, words: string) => [
    b.toolCalled(sha, 'Bash', { kind: 'command', command: `git commit ${words}; git push -q` }),
    b.toolCompleted(
      sha,
      'Bash',
      ran(`[main ${sha}] ${words.at(-1)}\n   1a2b3c4..${sha}  main -> main`),
    ),
  ];
  const quiet = [
    b.toolCalled('c1', 'Bash', { kind: 'command', command: 'git commit -qm x; ls' }),
    b.toolCompleted('c1', 'Bash', ran('')),
  ];
  const helper = [...quiet, ...made('111111a', '-m x'), ...made('222222a', '--amend -m y')];
  const own = made('333333a', '-m z');
  const git = gitOf([...own, ...helper].map((event, index) => ({ ...event, seq: index + 1 })));
  expect(git.commits.map(({ sha }) => sha)).toEqual(['222222a', '333333a']);
  expect(git.pushes.map(({ callId }) => callId)).toEqual(['111111a', '222222a', '333333a']);
  expect(git.head).toBe('333333a');
});

it('stands in the place of one that a helper made, also when that is read after it', () => {
  const b = new EventBuilder();
  const made = (sha: string, words: string) => [
    b.toolCalled(sha, 'Bash', { kind: 'command', command: `git commit ${words}` }),
    b.toolCompleted(sha, 'Bash', ran(`[main ${sha}] x\n 1 file changed`)),
  ];
  const [helper, own] = [made('1a11111', '-m x'), made('2b22222', '--amend -m y')];
  const read = (events: StoredEvent[]) =>
    gitOf(events.map((event, index) => ({ ...event, seq: index + 1 })));
  for (const { commits, head } of [read([...helper, ...own]), read([...own, ...helper])])
    expect([commits.map(({ sha }) => sha), head]).toEqual([['2b22222'], '2b22222']);
});

const toldOf = (...commands: Command[]) => {
  const { commits, pushes, unsure = [] } = gitAfter(...commands);
  return {
    commits: commits.map(({ sha, folder }) => [sha, folder?.replace('/repo/', '')]),
    pushes: pushes.map(({ branch, folder }) => [branch, folder?.replace('/repo/', '')]),
    unsure: unsure.map(({ what }) => what),
  };
};

describe('a command with several commits and pushes', () => {
  const [ONE, TWO] = ['1111111', '2222222'];
  // Git prints the message behind the id.
  const made = (sha: string) =>
    `[main ${sha}] ${sha === ONE ? 'a' : 'b'}\n 1 file changed, 1 insertion(+)\n`;
  const sent = 'To ../remote.git\n   cd420e9..f9a11e9  main -> main\n';
  const refused = 'To ../remote.git\n ! [rejected]        main -> main (fetch first)\n';
  const CLEAN = 'On branch main\nnothing to commit, working tree clean\n';
  const both = 'git commit -am a && git push && cd ../site && git commit -am b && git push';

  it('gives each one the folder in which it was made', () => {
    const all = {
      commits: [
        [ONE, 'app'],
        [TWO, 'site'],
      ],
      pushes: [
        ['main', 'app'],
        ['main', 'site'],
      ],
      unsure: [],
    };
    const op = {
      commit: { sha: ONE, kind: 'committed', branch: 'main' },
      push: { branch: 'main' },
    };
    expect(toldOf([both, made(ONE) + sent + made(TWO) + sent])).toEqual(all);
    // The program of the agent tells of the first ones only.
    expect(toldOf([both, made(ONE) + sent + made(TWO) + sent, op])).toEqual(all);
  });

  it('knows them by the end of the command where Git prints nothing', () => {
    const quiet = 'git commit -qam a && git push -q && git -C ../site commit -qam b';
    expect(toldOf([quiet])).toEqual({
      commits: [
        ['', 'app'],
        ['', 'site'],
      ],
      pushes: [[undefined, 'app']],
      unsure: [],
    });
  });

  it('sees which one of them was not made', () => {
    const loose = 'git commit -am a; cd ../site; git commit -am b; ls';
    const known = ({ commits, unsure = [] }: ReturnType<typeof gitOf>) => [
      ...commits.map(({ sha, folder }) => `${sha} ${folder}`),
      ...unsure.map(({ what }) => what),
    ];
    expect(known(failed(both, made(ONE) + refused))).toEqual([`${ONE} /repo/app`]);
    expect(known(failed(both, made(ONE) + sent + CLEAN))).toEqual([`${ONE} /repo/app`]);
    expect(known(gitAfter([loose, CLEAN + made(TWO)]))).toEqual([`${TWO} /repo/site`]);
    expect(known(gitAfter([loose, made(ONE) + CLEAN]))).toEqual([`${ONE} /repo/app`]);
    // Only the end of the output is there. The first commit was made too: the last one waited for it.
    expect(known(gitAfter([`${both} 2>&1 | tail -4`, made(TWO) + sent]))).toEqual([
      ' /repo/app',
      `${TWO} /repo/site`,
    ]);
  });

  it('counts two of one project, and one that the next one amends only once', () => {
    const { commits } = gitAfter(['git commit -am a && git commit -am b', made(ONE) + made(TWO)]);
    expect(commits.map(({ sha }) => sha)).toEqual([ONE, TWO]);
    const amended = gitAfter(['git commit -am a && git commit --amend', made(ONE) + made(TWO)]);
    expect(amended.commits.map(({ sha }) => sha)).toEqual([TWO]);
  });

  it('is not in doubt about one that went through at the second try', () => {
    const twice = 'git push || git push -u origin main';
    expect(
      toldOf([twice, `fatal: The current branch main has no upstream branch.\n${sent}`]),
    ).toEqual({
      ...{ commits: [], pushes: [['main', 'app']], unsure: [] },
    });
  });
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

it('is neither a commit nor a doubt when nobody permitted the command', () => {
  const b = new EventBuilder();
  const command = 'git commit -qm x; git push -q; ls';
  const call = b.toolCalled('c', 'Bash', { kind: 'command', command });
  const end = b.toolFailed('c', 'Bash', '', undefined, true);
  const refused = { ...end, id: 'refused', seq: end.seq + 1, cause: 'rejected' } as StoredEvent;
  // A hook tells of the end first, and not that it was refused.
  const cancelled: StoredEvent = { ...end, source: { ...end.source, channel: 'hook' } };
  expect(gitOf([call, cancelled]).unsure).toHaveLength(2);
  for (const events of [[refused], [cancelled, refused]]) {
    const { commits, pushes, unsure = [] } = gitOf([call, ...events]);
    expect([commits, pushes, unsure]).toEqual([[], [], []]);
  }
});

describe('a line of a hook in the form of the line of Git', () => {
  const HOOK = '[lint 20261225] 3 errors in src/label.mjs\n';
  const GIT = '[main 1234567] x\n Date: Fri Dec 25\n';

  it('is no commit when the hook refused it', () => {
    const known = ({ commits, unsure }: ReturnType<typeof gitOf>) => [
      commits.length,
      unsure?.map(({ what }) => what),
    ];
    expect(known(failed('git commit -am x', HOOK))).toEqual([0, undefined]);
    expect(known(failed('git commit -am x && git push', HOOK))).toEqual([0, ['commit']]);
  });

  it('does not take the place of the line of Git', () => {
    const { commits } = failed('git commit -am x && git push', HOOK + GIT);
    expect(commits).toMatchObject([{ sha: '1234567', branch: 'main' }]);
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
    ['file:///Users/me/my%20shop', '/Users/me/my shop'],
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

  it('is the one the shell was in when it could not go to the other one', () => {
    const lost = 'zsh: cd: no such file or directory: ../nothing';
    const { git, ...state } = stateAfter('/repo/app', [
      ['cd ../nothing; git commit -qm x && git push -q', lost],
      ['cd ../nothing 2>/dev/null || true; git commit -qm x'],
    ]);
    const all = [...git.commits, ...git.pushes].map(({ folder }) => isElsewhere(state, folder));
    expect(all).toEqual([false, false, false]);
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
  it.each<[printed: string, branch: string]>([
    [`${to}   c5ae4a0..20cb60b  main -> main\n`, 'main'],
    [`${to} * [new branch]      HEAD -> fix\nbranch 'fix' set up to track 'origin/fix'.`, 'fix'],
    [`${to} + c5ae4a0...20cb60b fix -> fix (forced update)`, 'fix'],
    [`${to} * [new branch]      fix -> fix\n * [new tag]         v1.0 -> v1.0`, 'fix'],
  ])('is read from the line of Git: %s', (printed, branch) => {
    const { pushes, unsure } = gitAfter(['git push; git status', printed]);
    expect([pushes.map((one) => one.branch), unsure]).toEqual([[branch], undefined]);
  });

  it('is none when only a tag went, and nobody asks about it', () => {
    const tag = `${to} * [new tag]         v1.0 -> v1.0`;
    const { pushes, unsure } = gitAfter(['git push; git status', tag]);
    expect([pushes, unsure]).toEqual([[], undefined]);
  });

  it.each([
    ' * branch            main       -> FETCH_HEAD\n   c5ae4a0..20cb60b  main       -> origin/main',
    ' + c5ae4a0...20cb60b fix -> origin/fix  (forced update)',
    'From ../remote\n * [new tag]         v1.0       -> v1.0',
    'From ../remote\n * [new ref]         refs/pull/7/head -> pr-7',
    'Von ../remote\n * [neues Tag]       v1.0       -> v1.0\n   c5ae4a0..20cb60b  fix        -> fix',
    ' ! [rejected]        main -> main (fetch first)',
    // Code, a diff and the output of a build have arrows too.
    '     def text(self) -> str:\n+    fn text(&self) -> String {',
    '   src/label.mjs -> dist/label.js',
    ' * Prices as text: cents -> euros',
  ])('is not read from one that Git only fetched or refused: %s', (printed) => {
    const { pushes, unsure } = gitAfter(['git pull origin main; git push; git status', printed]);
    expect([pushes, unsure?.map(({ what }) => what)]).toEqual([[], ['push']]);
  });
});

it('is no push when the other side refused it, whatever else the command printed', () => {
  const REFUSED = 'To ../r.git\n ! [remote rejected] main -> main (pre-receive hook declined)';
  const { pushes, unsure } = failed(
    'git diff && git pull --tags && git push',
    `+    def text(self) -> str:\nFrom ../r\n * [new tag]   v1.0   -> v1.0\n${REFUSED}`,
  );
  expect([pushes, unsure]).toEqual([[], undefined]);
  // Of several branches the ones that Git names as sent are there.
  const partly = failed('git push origin main fix', `${REFUSED}\n * [new branch] fix -> fix`);
  expect(partly.pushes.map(({ branch }) => branch)).toEqual(['fix']);
});

it('knows which commit a late one follows, also in what an earlier version kept', () => {
  const commit = (callId: string, at: string) => ({
    sha: '',
    at: `2026-12-25T10:${at}:00.000Z`,
    callId,
  });
  const state = stateOf('/repo/app', []);
  // It kept no list of all that were made.
  Object.assign(state.git, { commits: [commit('a', '00'), commit('d', '10')], made: undefined });
  const late = (id: string, at: string, command: string) => {
    const b = new EventBuilder('claude-code:t', `2026-12-25T10:${at}:00.000Z`);
    const events = [
      b.toolCalled(id, 'Bash', { kind: 'command', command }),
      b.toolCompleted(id, 'Bash', ran('')),
    ];
    for (const event of events) applyEvent(state, { ...event, seq: (state.latestSeq ?? 0) + 1 });
    return state.git.commits.map(({ callId }) => callId);
  };
  expect(late('c', '05', 'git commit -q --amend --no-edit')).toEqual(['c', 'd']);
  // The amended one took the place of this one.
  expect(late('b', '02', 'git commit -qm b')).toEqual(['a', 'c', 'd']);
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

describe('a line of Git that another program printed', () => {
  // The tests of a program that uses Git make commits and pushes of their own.
  const TESTS = '[main (root-commit) 1a2b3c4] first\n 1 file changed, 1 insertion(+)\n';
  const OWN = '[main 9f8e7d6] Raise it\n 1 file changed, 1 insertion(+)\n';
  const SENT = 'To ../made-up.git\n * [new branch]      trial -> trial\n';
  const OWN_SENT = 'To ../remote.git\n   c4f3c93..1049825  main -> main\n';
  const told = ({ commits, pushes, unsure = [] }: ReturnType<typeof gitOf>) => [
    ...commits.map(({ sha }) => sha),
    ...pushes.map(({ branch }) => branch),
    ...unsure.map(({ what }) => `${what}?`),
  ];
  it.each([
    ['git commit -am "Raise it"', `${TESTS}not ok 1`],
    ['git commit -qam "Raise it"', `${TESTS}not ok 1`],
    ['git commit -am "Raise it"', '[lint 8f3c2a1] 3 errors'],
    ['npm test && git commit -am "Raise it"', `${TESTS}not ok 1`],
    ['npm test && git push', `${SENT}not ok 1`],
  ])('makes nothing of %s when that failed', (command, printed) => {
    expect(told(failed(command, printed))).toEqual([]);
  });

  it.each([
    ['git commit -am "Raise it" && npm test', OWN + TESTS],
    ['git commit -am "Raise it"', TESTS + OWN],
    ['git commit -am "Raise it"', `[eslint 9d4f1c22] clean\n${OWN}`],
    // A hook puts the name of the task in front of the message.
    ['git commit -am "Raise it"; ls', TESTS + OWN.replace('Raise', 'SHOP-1 Raise')],
  ])('is no second commit beside that of %s', (command, printed) => {
    expect(told(gitAfter([command, printed]))).toEqual(['9f8e7d6']);
    // The program of the agent names the first line of that form.
    const [, branch, sha = ''] = /\[(\w+).* (\w+)\]/.exec(printed) ?? [];
    const commit = { sha, kind: 'committed', branch };
    expect(told(gitAfter([command, printed, { commit }]))).toEqual(['9f8e7d6']);
  });

  it('does not name the branch of a push', () => {
    expect(told(gitAfter(['npm test && git push', SENT + OWN_SENT]))).toEqual(['main']);
  });

  it.each([
    ['git commit -am "Raise it"; npm test', `${OWN.replace(' it\n', ' it #12\n')}${TESTS}`],
    ['npm test; git commit -am "Raise $it"; ls', `${TESTS}${OWN}`],
    ['git cherry-pick other && npm test', `${OWN.replace('\n', '\n Date: Fri Dec 25\n')}${TESTS}`],
    ['git revert --no-edit HEAD && npm test', OWN.replace(/Raise it/, 'Revert "$&"') + TESTS],
  ])('is no second commit beside the one known by what Git prints of %s', (command, printed) => {
    expect(told(gitAfter([command, printed]))).toEqual(['9f8e7d6']);
  });

  it('is none of the commits of a loop, beside those of which the message begins like that', () => {
    const loop = 'for one in a b; do git commit -m "Change $one" $one; done; npm test';
    const both = [1, 2].map((n) => `[main ${n}f8e7d6] Change ${n}\n 1 file changed\n`).join('');
    expect(told(gitAfter([loop, both + TESTS]))).toEqual(['1f8e7d6', '2f8e7d6']);
    // Without a message nobody can tell them apart.
    const unknown = loop.replace('Change $one', '$one');
    expect(told(gitAfter([unknown, both + TESTS]))).toEqual(['commit?']);
    expect(told(gitAfter([`npm test; ${unknown.replace('; npm test', '')}`, TESTS]))).toEqual([
      'commit?',
    ]);
    expect(told(gitAfter([unknown.replace('; npm test', ''), both]))).toEqual([
      '1f8e7d6',
      '2f8e7d6',
    ]);
  });

  it.each([
    'git commit -qF notes.txt; npm test',
    'git commit -qa --amend --no-edit; npm test',
    'git commit -qam "Raise it" || exit 1; npm test',
    'X=$(git commit -am "$MSG"); npm test',
    'git commit -am "Raise it"; npm test',
  ])('does not show that %s made its commit', (command) => {
    expect(told(gitAfter([command, TESTS]))).toEqual(['commit?']);
  });

  it('gives no id to a commit that is known by the end of its command', () => {
    for (const command of ['git commit -qF notes.txt', 'X=$(git commit -am "$MSG")'])
      expect(told(gitAfter([`${command} && npm test`, TESTS]))).toEqual(['']);
    expect(told(failed('git commit -qF notes.txt && npm test', TESTS))).toEqual(['commit?']);
    // Two lines, and nothing tells which one is its own.
    expect(told(gitAfter(['git commit -F notes.txt && npm test', OWN + TESTS]))).toEqual(['']);
    // Its own line is not in what was kept of the output.
    expect(told(gitAfter(['git cherry-pick other && npm test', TESTS]))).toEqual(['']);
  });

  it('is no commit where it names a patch, and the command applies none', () => {
    const command = 'git commit -aF notes.txt; ls';
    expect(told(gitAfter([command, 'Applying: Raise it']))).toEqual([]);
  });

  it('leaves in doubt what the end of the command does not tell', () => {
    // With no letter in its id it can be the line of any program.
    const hook = '[lint 20261225] 3 errors';
    expect(told(gitAfter(['git commit -a | tail -1; true', hook]))).toEqual(['commit?']);
    const command = 'git commit -am "Raise it"; git status --short';
    const lint = '[lint 20261225] 3 errors\n M src/label.mjs';
    const named = { commit: { sha: '20261225', kind: 'committed', branch: 'lint' } };
    expect(told(gitAfter([command, lint, named]))).toEqual(['commit?']);
    expect(told(gitAfter(['npm test; git push; ls', SENT]))).toEqual(['push?']);
    // The tests push into a folder, and nothing but the push goes to another machine.
    const far = SENT.replace('../made-up.git', 'github.com:me/shop.git');
    expect(told(gitAfter(['npm test; git push; ls', far]))).toEqual(['trial']);
  });
});

describe('a commit whose words went through a pipe', () => {
  const line = (sha: string, words: string) => `[main ${sha}] ${words}\n 1 file changed\n`;
  const [ONE, TWO, REST] = [line('1111111', 'One'), line('2222222', 'Two'), ' 1 file changed\n'];

  it.each([
    ['git commit -m One a | tail -1; git commit -m Two b', REST + TWO, '2222222 app', 'app'],
    [
      'git commit -am One; cd ../depot && git commit -am Two | tail -1',
      ONE + REST,
      '1111111 app',
      'depot',
    ],
    ['git commit -am One; git commit --amend -m Two | tail -1', ONE + REST, '1111111 app', 'app'],
    ['git commit -m One a > /dev/null; git commit -m Two b', TWO, '2222222 app', 'app'],
  ])('keeps its own place and lends no id: %s', (command, printed, sure, unsure) => {
    const git = gitAfter([command, printed]);
    const nameOf = (folder?: string | null) => folder?.replace('/repo/', '');
    expect(git.commits.map(({ sha, folder }) => `${sha} ${nameOf(folder)}`)).toEqual([sure]);
    expect(git.unsure?.map(({ folder }) => nameOf(folder))).toEqual([unsure]);
  });

  it('is in doubt when the shell keeps them for itself', () => {
    const command = 'out=$(git commit -am x); echo "$out" | tail -1';
    expect(gitAfter([command, REST])).toMatchObject({ commits: [], unsure: [{ what: 'commit' }] });
  });
});

it('knows an id without a letter by the branch beside it', () => {
  const loop = 'for one in a b; do git commit -m "$one" $one | head -1; done; git push';
  const { commits } = gitAfter([loop, '[main 3051ae3] a\n[main 5559657] b\n']);
  expect(commits.map(({ sha }) => sha)).toEqual(['3051ae3', '5559657']);
});

describe('what goes without `git commit`', () => {
  const PRINTED = '[main 9f8e7d6] Revert "Raise it"\n 1 file changed, 1 deletion(-)\n';

  it('is a commit when Git says so', () => {
    const kinds = (command: string, printed: string) =>
      gitAfter([command, printed]).commits.map(({ sha, kind }) => [sha, kind]);
    expect(kinds('git revert --no-edit HEAD', PRINTED)).toEqual([['9f8e7d6', 'revert']]);
    expect(kinds('git cherry-pick a b', PRINTED + PRINTED.replace('9f8e7d6', 'a1b2c3d'))).toEqual([
      ['9f8e7d6', 'cherry-pick'],
      ['a1b2c3d', 'cherry-pick'],
    ]);
    const other = '[main a1b2c3d] Revert "Round it"\n 1 file changed, 1 deletion(-)\n';
    expect(kinds('git revert --no-edit HEAD HEAD~1', PRINTED + other)).toEqual([
      ['9f8e7d6', 'revert'],
      ['a1b2c3d', 'revert'],
    ]);
    const merged = "Merge made by the 'ort' strategy.\n a.txt | 1 +\n";
    expect(kinds('git merge --no-ff fix', merged)).toEqual([['', 'merge']]);
    expect(kinds('git pull', 'Updating c4f3c93..1049825\nFast-forward\n')).toEqual([]);
  });

  it('is none when it failed', () => {
    const { commits, unsure } = failed('git revert --no-edit HEAD', 'CONFLICT (content): a.txt');
    expect([commits, unsure]).toEqual([[], undefined]);
  });

  it('is one at the end of a merge with a conflict', () => {
    const command = 'git add -A && git merge --continue';
    const { commits } = gitAfter([command, "[main abc1234] Merge branch 'other'"]);
    expect(commits.map(({ sha }) => sha)).toEqual(['abc1234']);
  });

  it('is one for each patch, and in doubt where only the first ones can have gone in', () => {
    const [one, both] = ['Applying: Raise\n', 'Applying: Raise\nApplying: Round\n'];
    const known = ({ commits, unsure = [] }: ReturnType<typeof gitOf>) => [
      commits.length,
      unsure.length,
    ];
    expect(known(gitAfter(['git am < fix.patch', one]))).toEqual([1, 0]);
    expect(known(gitAfter(['git am ../p/*.patch && npm test', both]))).toEqual([2, 0]);
    expect(known(gitAfter(['git am ../p/*.patch; git status', both]))).toEqual([0, 1]);
    const REFUSED = 'error: patch does not apply\n';
    expect(known(failed('git am ../p/*.patch', REFUSED + both))).toEqual([0, 1]);
    expect(known(failed('git am < fix.patch', REFUSED + one))).toEqual([0, 0]);
  });
});

it('is no push when there was nothing to send, or when it was only tried', () => {
  const sent = 'To ../remote.git\n   c4f3c93..1049825  main -> main';
  const op = { push: { branch: 'main' } };
  for (const command of [
    ['git push', 'Everything up-to-date'],
    ['git push --dry-run', sent, op],
    ['git push -n; ls', sent, op],
  ] satisfies Command[]) {
    const { pushes, unsure } = gitAfter(command);
    expect([pushes, unsure]).toEqual([[], undefined]);
  }
});

describe('one more commit after thousands', () => {
  const at = (n: number) => new Date(Date.parse('2026-12-25T10:00:00.000Z') + n * 1000);
  /** How often it looks at an earlier one, when it comes in the middle of so many. */
  const looksFor = (command: string, length: number) => {
    let looks = 0;
    const listOf = (more: object) =>
      new Proxy(
        Array.from({ length }, (_, n) => ({ callId: `n${n}`, at: at(n).toISOString(), ...more })),
        {
          get: (list, key) => {
            if (typeof key === 'string' && /^\d+$/.test(key)) looks += 1;
            // That it moves those behind its place is no look at each.
            return key === 'splice' ? list.splice.bind(list) : Reflect.get(list, key);
          },
        },
      );
    const state = stateOf('/repo/app', []);
    const made = { sha: '1a2b3c4', kind: 'committed', folder: '/repo/app' };
    Object.assign(state.git, {
      ...{ commits: listOf(made), made: listOf(made), pushes: listOf({}), hasAmended: true },
      unsure: listOf({ what: 'commit' }),
    });
    const b = new EventBuilder('claude-code:t', at(length / 2).toISOString());
    applyEvent(state, b.toolCalled('c', 'Bash', { kind: 'command', command }));
    looks = 0;
    applyEvent(state, b.toolCompleted('c', 'Bash', ran('')));
    return looks;
  };

  it.each(['git commit -qam x && git push -q', 'git commit -qam x; ls', 'git commit -q --amend'])(
    'does not look at all of them: %s',
    (command) => {
      // It finds its place by halves, so a hundred times as many are few looks more.
      const [few = 0, many = 0] = [40, 4000].map((n) => looksFor(command, n));
      expect(many).toBeLessThan(few * 3);
    },
  );
});
