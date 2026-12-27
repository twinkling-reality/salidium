import { expect, it } from 'vitest';
import { detectGitWork, type GitStep } from './classifyCommand.ts';

it.each([
  ['git commit -qm "x"', undefined],
  ['git add -A && git commit -qm "x"', undefined],
  ['npm test; git commit -qm "x"', undefined],
  ['git commit -qm "x";\n', undefined],
  ['git commit -qm "$(cat <<\'EOF\'\nOne\n\nTwo; three\nEOF\n)"', undefined],
  ['git commit -qm "x" 2>&1', undefined],
  ['git commit -qm "x" && git push -q', 'shared'],
  ['git commit -qm "a; b" && git log -1', 'shared'],
  // The status does not fail, so a bad end is that of the commit.
  ['git commit -qm "x" &&\n  git status', undefined],
  ['git commit -qm "x" && git status && npm test', 'shared'],
  ['git commit -qm "x"; git status', 'hidden'],
  // In a shell the pipe belongs to the push. It begins only after the commit was made.
  ['git commit -qm "x" && git push 2>&1 | tail -3', 'shared'],
  ['git commit -qm "x"; git status --short', 'hidden'],
  ['git commit -qm "x"\ngit log -1', 'hidden'],
  ['set -e\ngit commit -qm "x"\ngit log -1', 'hidden'],
  ['git commit -m "x" | tail -3', 'hidden'],
  ['git commit -qm "x" || true', 'hidden'],
  ['git commit -qm "x" && npm test || true', 'hidden'],
  ['git commit -qm "x" & git status', 'hidden'],
  ['! git commit -qm "x"', 'hidden'],
  ['git diff --cached --quiet || git commit -qm "x"', 'hidden'],
  ['git diff --quiet || { git add -A; git commit -qm "x"; }', 'hidden'],
])('tells what the end of %s says of the commit', (command, end) => {
  expect(detectGitWork(command).commit?.map((step) => step.end)).toEqual([end]);
});

it('tells of each commit and each push of a command', () => {
  const both = 'git commit -m "x" && git push && cd ../depot && git commit -qam y && git push -q';
  const [shared, quiet] = [{ end: 'shared' }, { quiet: true }];
  expect(detectGitWork(both, '/me/shop')).toEqual({
    commit: [
      { ...shared, subject: 'x', folder: '/me/shop' },
      { ...shared, ...quiet, subject: 'y', folder: '/me/depot' },
    ],
    push: [
      { ...shared, folder: '/me/shop' },
      { ...quiet, folder: '/me/depot' },
    ],
  });
  const withAmend = 'git commit -m c1 && git push && git commit -m c2 && git commit --amend -m c2a';
  expect(detectGitWork(withAmend, '/me/shop').push).toEqual([
    { end: 'shared', folder: '/me/shop', behind: 1 },
  ]);
  const pushThenAmend = 'git commit -m c1 && git push && git commit --amend -m c1a';
  expect(detectGitWork(pushThenAmend, '/me/shop').push).toEqual([
    { end: 'shared', folder: '/me/shop', behind: 1 },
  ]);
  expect(detectGitWork('git commit -m x; git commit --amend --quiet --no-edit').commit).toEqual([
    { subject: 'x', end: 'hidden' },
    { amend: true, quiet: true },
  ]);
  // A message can begin right behind its option.
  expect(detectGitWork('git commit -mquick').commit).toEqual([{ subject: 'quick' }]);
});

it('tells of a status beside the commit, where that answers in words', () => {
  const status = (options: string) =>
    detectGitWork(`git status${options}; git commit -qm "x"`).status;
  expect(['', ' -uno', ' packages/shop'].map(status)).toEqual([true, true, true]);
  const none = [undefined, undefined, undefined];
  expect([' -sb', ' --short', ' --porcelain=v1'].map(status)).toEqual(none);
});

it.each<[command: string, folder: string | null]>([
  ['git commit -qm "x"', '/me/shop'],
  ['cd ../depot && git add -A && git commit -qm "x"', '/me/depot'],
  ['mkdir -p ../depot && cd "../depot" && git init -q && git commit -qm "x"', '/me/depot'],
  ['cd "/me/my depot" && git commit -qm "cd elsewhere"', '/me/my depot'],
  ['git -C ../depot commit -qm "x"', '/me/depot'],
  ['git -c user.name=me -C "/me/my depot" commit -qm "x"', '/me/my depot'],
  // One word can hold a blank in several ways.
  ['cd /me/my\\ depot && git commit -qm "x"', '/me/my depot'],
  ['cd /me/"my depot" && git commit -qm "x"', '/me/my depot'],
  ['cd ~/"my work"/depot && git commit -qm "x"', '/home/me/my work/depot'],
  ["cd ../Sam\\'s\\ \\(new\\)\\ depot && git commit -qm x", "/home/me/Sam's (new) depot"],
  ['git -C ../my\\ depot commit -qm "x"', '/me/my depot'],
  ["git -C ../'my depot' commit -qm x", '/me/my depot'],
  ['cd "C:\\Users\\me\\my depot"; git commit -qm x', 'C:/Users/me/my depot'],
  ['cd C:\\Users\\me\\depot; git commit -qm x', 'C:/Users/me/depot'],
  // Here it names the commit whose message is taken.
  ['git commit -C HEAD~1', '/me/shop'],
  ['cd src && git commit -qm "x"', '/me/shop/src'],
  // Behind the bracket the shell is where it was.
  ['(cd ../depot && npm test) && git commit -qm "x"', '/me/shop'],
  ['id=$(cd ../depot && git rev-parse HEAD) && git commit -qm "$id"', '/me/shop'],
  ['(cd ../depot && git commit -qm "x")', '/me/depot'],
  ['pushd ../depot && npm test && popd && git commit -qm "x"', '/me/shop'],
  ['cd ../depot; cd ../press; cd - && git commit -qm "x"', '/me/depot'],
  ['cd "$(git rev-parse --show-toplevel)" && git commit -qm "x"', '/me/shop'],
  ['cd $(git rev-parse --show-toplevel) && git commit -qm "x"', '/me/shop'],
  ['cd "$(mktemp -d)" && git init && git commit -qm "x"', null],
  ['cd $(mktemp -d) && git init && git commit -qm "x"', null],
])('tells in which folder %s commits', (command, folder) => {
  const from = folder?.startsWith('/home') ? '/home/me/shop' : '/me/shop';
  expect(detectGitWork(command, from).commit?.map((step) => step.folder)).toEqual([folder]);
});

it.each([
  ['cd ../depot 2>/dev/null || true; git commit -qm "x"', undefined],
  ['cd ../depot || cd ../press; cd src && git commit -qm "x"', undefined],
  ['test -d src || cd ..; git commit -qm "x"', undefined],
  ['cd ../depot || true; cd /me/press && git commit -qm "x"', '/me/press'],
  // Without the folder nothing of this runs.
  ['cd ../depot || exit 1; git commit -qm "x"', '/me/depot'],
])('names no folder of %s that the shell perhaps did not reach', (command, folder) => {
  expect(detectGitWork(command, '/me/shop').commit?.map((step) => step.folder)).toEqual([folder]);
});

it('knows no folder where the command does not name it and nobody knows where it began', () => {
  expect(detectGitWork('cd src && git commit -m "x"').commit).toEqual([{ subject: 'x' }]);
  expect(detectGitWork('git -C /me/depot push').push).toEqual([{ folder: '/me/depot' }]);
});

it.each<[command: string, more: GitStep]>([
  ['if ! git diff --cached --quiet; then git commit -qm "x"; fi', { folder: '/me/shop' }],
  ['if cd ../depot; then\n  git commit -qm "x"\nfi', { folder: '/me/depot' }],
  ['for one in core web; do git -C "$one" commit -qm "x"; done', { many: true, folder: null }],
  ['for one in core web; do (cd $one && git commit -qm "x"); done', { many: true, folder: null }],
])('sees that %s perhaps commits', (command, more) => {
  expect(detectGitWork(command, '/me/shop')).toEqual({
    commit: [{ subject: 'x', quiet: true, end: 'hidden', ...more }],
  });
});

it.each<[command: string, begin: string | undefined]>([
  ['git commit -m "Change $f"', 'Change '],
  ['git commit -am "Round `date` it"', 'Round '],
  ['git commit -m "$f"', undefined],
  ['git commit -m "a $f"', undefined],
  ['git commit -m "Change it"', undefined],
])('knows how the message in %s begins', (command, begin) => {
  expect(detectGitWork(command).commit?.map((step) => step.begin)).toEqual([begin]);
});

it('takes the removal of a branch on the other side for no push', () => {
  for (const command of ['push origin --delete fix', 'push -d origin fix', 'push origin :fix'])
    expect(detectGitWork(`git ${command}`)).toEqual({});
  expect(detectGitWork('git push origin fix:main')).toEqual({ push: [{ to: ['main'] }] });
});

it('tells of a push apart from the commit before it', () => {
  const both = 'git commit -m "x" && git push';
  expect(detectGitWork(`${both} 2>&1 | tail -3`).push).toEqual([{ unseen: true, end: 'hidden' }]);
  expect(detectGitWork(both)).toEqual({
    commit: [{ subject: 'x', end: 'shared', sends: true }],
    push: [{}],
  });
});

it.each<[command: string, subject: string | undefined]>([
  ['git commit -am "Round it"', 'Round it'],
  ["git commit -m 'Round $it' -m 'And more'", 'Round $it'],
  ['git commit --message="Say \\"no\\" to `x`"', undefined],
  ['git commit --message="Say \\"no\\""', 'Say "no"'],
  ['git commit -m "Round it\nto cents\n\nBecause."', 'Round it to cents'],
  [
    'git commit -m "$(cat <<\'EOF\'\nRound it for $5\n\nBecause.\nEOF\n)" && git push',
    'Round it for $5',
  ],
  ['git commit -m "$(cat <<EOF\nRound $it\nEOF\n)"', undefined],
  ['git commit -m "Round $it"', undefined],
  ['git commit -m "a"b', undefined],
  ['git commit -F notes.txt', undefined],
  ['git commit --amend --no-edit', undefined],
  ['git commit -F "a -m b.txt"', undefined],
])('reads the message in %s as Git prints it', (command, subject) => {
  expect(detectGitWork(command).commit?.map((step) => step.subject)).toEqual([subject]);
});

it.each<[command: string, isUnseen: boolean]>([
  ['git commit -m x 2>&1', false],
  ['git commit -m x 2>/dev/null', false],
  ['git commit -m x > /dev/null', true],
  ['git commit -m x &>out.txt && ls', true],
  ['git commit -m x | tail -1', true],
  ['{ git commit -m x; git push; } 2>&1 | tail -1', true],
  ['for f in a b; do git commit -m x $f; done | tail -1', true],
  ['(git add -A && git commit -m x); (ls) | tail -1', false],
  ['out=$(git commit -m x 2>&1); echo "$out"', true],
])('knows whether the record of the command has what %s prints', (command, isUnseen) => {
  expect(detectGitWork(command).commit?.map(({ unseen = false }) => unseen)).toEqual([isUnseen]);
});

it('knows what takes over a commit, and what only tries', () => {
  const taken = (command: string) => detectGitWork(command).commit?.map(({ takes }) => takes);
  expect(taken('git revert --no-edit HEAD')).toEqual(['revert']);
  expect(taken('git fetch && git cherry-pick 1a2b3c4 5d6e7f8')).toEqual(['cherry-pick']);
  expect(taken('git switch main && git merge --no-ff fix')).toEqual(['merge']);
  expect(taken('git am < fix.patch')).toEqual(['patch']);
  // It ends in the same way as `git commit`.
  expect(taken('git merge --continue')).toEqual([undefined]);
  for (const command of [
    ...['revert -n HEAD', 'cherry-pick --abort', 'cherry-pick --no-commit x'],
    ...['merge --abort', 'am --skip', 'am --show-current-patch=diff'],
  ])
    expect(detectGitWork(`git ${command}`)).toEqual({});
  for (const command of ['push --dry-run', 'push -n', 'commit --dry-run -m x'])
    expect(detectGitWork(`git ${command}`)).toEqual({ tried: true });
});

it('knows whether another program ran before it, which can print the lines of Git too', () => {
  const isAfter = (command: string) => detectGitWork(command).commit?.[0]?.after === true;
  expect(
    ['npm test && ', './check.sh; ', 'echo "[main 1a2b3c4] x"; '].map((before) =>
      isAfter(`${before}git commit -F notes.txt`),
    ),
  ).toEqual([true, true, true]);
  expect(
    ['', 'cd src && ', 'git add -A && ', 'cat notes.txt; '].map((before) =>
      isAfter(`${before}git commit -F notes.txt`),
    ),
  ).toEqual([false, false, false, false]);
});
