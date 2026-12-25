import { expect, it } from 'vitest';
import { detectGitWork } from './classifyCommand.ts';

it.each([
  ['git commit -qm "x"', undefined],
  ['git add -A && git commit -qm "x"', undefined],
  ['npm test; git commit -qm "x"', undefined],
  ['git commit -qm "x";\n', undefined],
  ['git commit -qm "$(cat <<\'EOF\'\nOne\n\nTwo; three\nEOF\n)"', undefined],
  ['git commit -qm "x" 2>&1', undefined],
  ['git commit -qm "a" ; git commit -qm "b"', undefined],
  ['git commit -qm "x" && git push -q', 'shared'],
  ['git commit -qm "a; b" && git status', 'shared'],
  // In a shell the pipe belongs to the push. It begins only after the commit was made.
  ['git commit -qm "x" && git push 2>&1 | tail -3', 'shared'],
  ['git commit -qm "x"; git status --short', 'hidden'],
  ['git commit -qm "x"\ngit log -1', 'hidden'],
  ['set -e\ngit commit -qm "x"\ngit log -1', 'hidden'],
  ['git commit -m "x" | tail -3', 'hidden'],
  ['git commit -qm "x" || true', 'hidden'],
  ['git commit -qm "x" && npm test || true', 'hidden'],
  ['git commit -qm "x" & git status', 'hidden'],
  ['git diff --cached --quiet || git commit -qm "x"', 'hidden'],
  ['git diff --quiet || { git add -A; git commit -qm "x"; }', 'hidden'],
])('tells what the end of %s says of the commit', (command, end) => {
  expect(detectGitWork(command).commit).toEqual({ amend: false });
  expect(detectGitWork(command).ends?.commit).toBe(end);
});

it('tells of a push apart from the commit before it', () => {
  const both = 'git commit -qm "x" && git push 2>&1 | tail -3';
  expect(detectGitWork(both).ends).toEqual({ commit: 'shared', push: 'hidden' });
  expect(detectGitWork('git commit -qm "x" && git push')).toEqual({
    commit: { amend: false },
    push: true,
    ends: { commit: 'shared' },
  });
});
