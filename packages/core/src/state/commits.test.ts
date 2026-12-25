import type { GitOperation, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

/** What the state keeps of commits and pushes after these commands, each with what it printed. */
function gitAfter(...commands: Array<[command: string, printed?: string, op?: GitOperation]>) {
  const b = new EventBuilder();
  const events: StoredEvent[] = [b.sessionStarted('/repo/app'), b.turnStarted('Commit it')];
  for (const [index, [command, printed = '', gitOperation]] of commands.entries())
    events.push(
      b.toolCalled(`c${index}`, 'Bash', { kind: 'command', command }),
      b.toolCompleted(`c${index}`, 'Bash', {
        ...{ kind: 'command', exit: { code: 0, observation: 'explicit' } },
        ...{ outputExcerpt: printed, outputChars: printed.length, truncated: false, gitOperation },
      }),
    );
  const [sessionId, providerSessionId] = ['claude-code:t', 't'];
  const state = createInitialState({ sessionId, provider: 'claude-code', providerSessionId });
  for (const event of events) applyEvent(state, event);
  return state.git;
}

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
