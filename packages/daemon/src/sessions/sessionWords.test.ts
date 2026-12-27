import { createInitialState, type RunState, replayEvents, SUPPRESSED } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import {
  bare,
  cleanCut,
  cutAt,
  isOnlyAPart,
  letterAt,
  piecesOf,
  sessionWords,
} from './sessionWords.ts';

const MOST = 60 * 1024;

type Happened = (b: EventBuilder) => Array<StoredEvent | StoredEvent[]>;

/** The state of a session in which this happened, as it is read from its stored events. */
function stateOf(happened: Happened): RunState {
  const b = new EventBuilder();
  const [provider, providerSessionId] = ['claude-code' as const, 'test-session'];
  const state = createInitialState({ sessionId: b.sessionId, provider, providerSessionId });
  return replayEvents(state, [b.sessionStarted(), ...happened(b)].flat()).state;
}
const wordsOf = (happened: Happened): string => sessionWords(stateOf(happened)).words;
const listed = (words: string): string[] =>
  piecesOf(words).map(({ in: part, text }) => `${part}: ${text}`);

describe('the words of a session', () => {
  it('stand by their parts, what a person remembers first, and the newest first in each', () => {
    const words = wordsOf((b) => [
      b.turnStarted('Round the cents.\n\nThe total is wrong by one.'),
      b.toolCalled('r1', 'Read', { kind: 'fileRead', path: '/repo/app/README.md' }),
      b.toolFailed('r1', 'Read', 'No such file'),
      b.toolCalled('g1', 'Grep', { kind: 'search', query: 'sum', path: '/repo/app/src' }),
      b.edit('e1', '/repo/app/src/total.ts', 1, 1, [' const sum = 3;', '-return sum;', '+done;']),
      b.command('c1', 'pnpm test', '1 \u001b[31mfail\u001b[1med\u001b[0m: total', {
        exitCode: 1,
        description: 'Run tests',
      }),
      b.turnEnded('The total is **rounded**.'),
      b.turnStarted('Write it down.'),
      b.raw({ id: 'added', kind: 'turn.started', prompt: 'And the tax too.' }),
      b.subagentStarted('a1', 'Explore', 'Look for other sums'),
      b.subagentEnded('a1', 'Two more sums in cart.ts.'),
      b.toolCalled('q1', 'AskUserQuestion', { kind: 'question', questions: ['Which log?'] }),
      b.toolCompleted('q1', 'AskUserQuestion', { kind: 'generic', excerpt: 'The changelog.' }),
      b.edit('e2', '/repo/app/CHANGELOG.md', 1, 0, ['+Totals are rounded.']),
      b.turnEnded('Written, and the tax is next.'),
    ]);
    expect(listed(words)).toEqual([
      'request: And the tax too.',
      'request: Write it down.',
      'request: Round the cents. The total is wrong by one.',
      'answer: Written, and the tax is next.',
      'answer: Which log?',
      'answer: The total is rounded.',
      'file: /repo/app/CHANGELOG.md',
      'file: /repo/app/src/total.ts',
      'file: /repo/app/README.md',
      'command: pnpm test',
      'command: Run tests',
      'command: sum',
      'command: /repo/app/src',
      'command: Look for other sums',
      'line: Totals are rounded.',
      'line: return sum;',
      'line: done;',
      'line: const sum = 3;',
      'printed: 1 failed: total',
      'printed: Two more sums in cart.ts.',
      'printed: The changelog.',
      'printed: No such file',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('carry the number of the entry they were made of', () => {
    const state = stateOf((b) => [b.turnStarted('One'), b.turnEnded('Two')]);
    expect(sessionWords(state).seq).toBe(2);
  });

  it('hold a text once, in the part where a person looks first', () => {
    const words = wordsOf((b) => [
      b.turnStarted('pnpm test'),
      Array.from({ length: 30 }, (_, i) => b.command(`c${i}`, 'pnpm test', 'waiting')).flat(),
    ]);
    expect(listed(words)).toEqual(['request: pnpm test', 'printed: waiting']);
  });

  it('hold the first line of the newest message as its answer while a request has no end', () => {
    const words = wordsOf((b) => [
      b.turnStarted('Go'),
      b.message('One'),
      b.command('c', 'ls', ''),
      b.message('Two\nThree'),
    ]);
    expect(listed(words)).toEqual(['request: Go', 'answer: Two', 'command: ls', 'answer: One']);
    expect(isOnlyAPart(words)).toBe(true);
  });

  it('hold sentences of what the agent said on the way, behind the files and commands', () => {
    // Of a line of this length the state holds the beginning as well.
    const first = `The mango index is stale, ${'as is each one made from it, '.repeat(5)}I see.`;
    const words = wordsOf((b) => [
      b.turnStarted('Go'),
      b.message(first),
      b.command('c1', 'ls', 'a.ts'),
      b.message('**Rebuilding the index**'),
      b.message('I rebuilt it.\n\n```ts\nconst index = [];\n```'),
      b.message('I found that two are left.\n\nI will remove the old one.'),
      b.subagentStarted('a1', 'Explore', 'Look'),
      { ...b.message('Its size is wrong.', 'final'), agentId: 'a1' } as StoredEvent,
      { ...b.message('Two sums\n\nare *off* by one.'), agentId: 'a1' } as StoredEvent,
      b.subagentEnded('a1', 'Two sums are off by one.'),
      b.turnEnded('Done.'),
    ]);
    expect(listed(words)).toEqual([
      'request: Go',
      'answer: Done.',
      'command: ls',
      'command: Look',
      'answer: Its size is wrong.',
      'answer: I found that two are left.',
      'answer: I will remove the old one.',
      'answer: I rebuilt it.',
      `answer: ${first}`,
      'printed: Two sums are off by one.',
      'printed: a.ts',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('hold the first and the newest message of a request by their first lines', () => {
    const words = wordsOf((b) => [
      b.turnStarted('Go'),
      b.message('**Looking for the mango**'),
      b.message('**Peeling it**'),
      b.message('**Weighing it**'),
      b.turnEnded('Done.'),
    ]);
    expect(listed(words)).toEqual([
      'request: Go',
      'answer: Done.',
      'answer: Weighing it',
      'answer: Looking for the mango',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('hold a message between two others that does not stand in the account', () => {
    const words = wordsOf((b) => [
      b.turnStarted('Go'),
      b.message('The tax is added.'),
      b.message('The build is ❌ now.'),
      b.message('All tests pass.'),
      b.turnEnded('The tax is added. The build is ✅ now. All tests pass.'),
    ]);
    expect(listed(words)).toEqual([
      'request: Go',
      'answer: The tax is added. The build is ✅ now. All tests pass.',
      'answer: The build is ❌ now.',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('are the whole session when the agent said nothing beside its account', () => {
    const account = '## Done\n\n- The **total** is `rounded`, see [it](a.md).\n- All tests pass 👍';
    const words = wordsOf((b) => [
      b.turnStarted('Go'),
      b.message(account),
      b.turnEnded(account),
      b.turnStarted('And?'),
      b.message('👍'),
      b.turnEnded('👍'),
    ]);
    expect(listed(words)).toEqual([
      'request: And?',
      'request: Go',
      'answer: 👍',
      'answer: Done',
      'answer: The total is rounded, see it (a.md).',
      'answer: All tests pass 👍',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('hold the sentences of an account that was replaced when its request ended once more', () => {
    const words = wordsOf((b) => [
      b.turnStarted('Go'),
      b.message('The mango is rounded, all tests pass.'),
      b.turnEnded('The mango is rounded, all tests pass.'),
      b.raw({
        id: 'end',
        kind: 'turn.ended',
        outcome: 'completed',
        lastMessage: 'The server in the background has ended.',
      }),
      b.command('c1', 'ls', 'a.ts'),
    ]);
    expect(listed(words)).toEqual([
      'request: Go',
      'answer: The server in the background has ended.',
      'answer: The mango is rounded, all tests pass.',
      'command: ls',
      'printed: a.ts',
    ]);
    expect(isOnlyAPart(words)).toBe(true);
  });

  it('hold the unchanged lines of a change behind the changed ones of all files', () => {
    const [NOTE, only] = ['\\ No newline at end of file', 'const only = 1;'];
    const words = wordsOf((b) => [
      b.edit('e1', '/a.ts', 1, 0, [' const a = 1;', '+a;', '', NOTE]),
      b.edit('e2', '/b.ts', 1, 1, [` ${only}`, '-b;', '+c;', ` ${only}`]),
    ]);
    expect(listed(words).slice(2)).toEqual([
      'line: b;',
      'line: c;',
      'line: a;',
      `line: ${only}`,
      'line: const a = 1;',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('hold what else the page shows: branch, plan, tools, helpers and commits', () => {
    const git = { commit: { sha: 'abcdef1234567', kind: 'committed' } } as const;
    const exit = { code: 0, observation: 'explicit' } as const;
    const words = wordsOf((b) => [
      b.raw({ id: 'branch', kind: 'session.updated', gitBranch: 'fix/mango' }),
      b.turnStarted('Go'),
      b.plan([
        { id: '1', text: 'Peel the *mango*', status: 'completed' },
        { id: '2', text: 'Eat it', status: 'pending' },
      ]),
      b.toolCalled('o1', 'Skill', { kind: 'other', summary: 'Skill mango' }, 'Use skill mango'),
      b.toolCompleted('o1', 'Skill', { kind: 'generic' }),
      b.subagentStarted('a1', 'Explore', 'Look for mango'),
      b.raw({ id: 'a2', kind: 'subagent.started', subagentId: 'a2', agentType: 'Plan' }),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'git commit -qm x' }),
      b.toolCompleted('c1', 'Bash', {
        kind: 'command',
        exit,
        outputExcerpt: '',
        outputChars: 0,
        truncated: false,
        gitOperation: git,
      }),
      b.turnEnded('Done.'),
    ]);
    expect(listed(words)).toEqual([
      'project: fix/mango',
      'request: Go',
      'answer: Done.',
      'command: git commit -qm x',
      'command: Use skill mango',
      'command: Plan',
      'command: Look for mango',
      'answer: Peel the mango',
      'answer: Eat it',
      'printed: abcdef1234567',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('hold the branch of the worktree, or else the one that the program or Git told', () => {
    const state = stateOf((b) => [b.turnStarted('Go')]);
    const named = () => listed(sessionWords(state).words)[0];
    expect(named()).toBe('request: Go');
    state.git.branch = 'one';
    expect(named()).toBe('project: one');
    state.gitBranch = 'two';
    expect(named()).toBe('project: two');
    state.worktree = { root: '/tmp/shop', mainRoot: '/dev/shop', name: 'shop', branch: 'three' };
    expect(named()).toBe('project: three');
  });

  it('hold why the plan was changed', () => {
    const state = stateOf((b) => [
      b.turnStarted('Go'),
      b.plan([{ id: '1', text: 'Peel it', status: 'pending' }]),
    ]);
    state.plan.explanation = 'The *ripe* ones first';
    expect(listed(sessionWords(state).words)).toEqual([
      'request: Go',
      'answer: Peel it',
      'answer: The ripe ones first',
    ]);
  });

  it('hold what an agent waits for, as long as no step has it', () => {
    const asked = (id: string, summary: string) =>
      ({ id, kind: 'permission.requested', toolName: 'Bash', summary }) as const;
    const alone = wordsOf((b) => [b.turnStarted('Go'), b.raw(asked('p', 'Run: rm -rf mango'))]);
    expect(listed(alone)).toEqual(['request: Go', 'command: rm -rf mango']);
    expect(isOnlyAPart(alone)).toBe(false);

    // A state of an older Salidium knows only the newest one.
    const older = stateOf((b) => [b.turnStarted('Go'), b.raw(asked('p', 'Run: rm -rf mango'))]);
    delete older.waits;
    expect(sessionWords(older).words).toBe(alone);

    const long = `echo ${'mango '.repeat(50)}`;
    const known = wordsOf((b) => [
      b.turnStarted('Go'),
      b.toolCalled('c', 'Bash', { kind: 'command', command: long }),
      b.raw(asked('p', `Run: ${long}`.slice(0, 199).concat('…'))),
    ]);
    expect(listed(known)).toEqual(['request: Go', `command: ${long.trim()}`]);
    expect(isOnlyAPart(known)).toBe(false);

    const message = 'Claude needs your input: which mango?';
    const input = wordsOf((b) => [
      b.turnStarted('Go'),
      b.raw({ id: 'n', kind: 'notification', notificationType: 'agent_needs_input', message }),
    ]);
    expect(listed(input)).toEqual(['request: Go', `answer: ${message}`]);

    // The question of an answer, of which the state notes only the beginning.
    const question = `Which ${'ripe '.repeat(120)}mango do you want?`;
    const last = stateOf((b) => [b.turnStarted('Go'), b.turnEnded(question)]);
    expect(last.waits?.[0]?.summary).toMatch(/^Which .*…$/);
    expect(listed(sessionWords(last).words)).toEqual(['request: Go', `answer: ${question}`]);
    expect(isOnlyAPart(sessionWords(last).words)).toBe(false);
  });

  it('hold what each kind of step was given and what it gave, and why a request failed', () => {
    const words = wordsOf((b) => [
      b.turnStarted('Go'),
      b.toolCalled('w1', 'WebFetch', { kind: 'webFetch', target: 'https://fruit.test/peel' }),
      b.toolCompleted('w1', 'WebFetch', { kind: 'generic', excerpt: 'Peel it by hand' }),
      b.toolCalled('w2', 'WebSearch', { kind: 'webSearch', target: 'ripe mango' }),
      b.toolCalled('m', 'mcp__shop__buy', {
        kind: 'mcp',
        server: 'shop',
        tool: 'buy',
        argsExcerpt: '{"fruit":"pear"}',
      }),
      b.toolCalled('t', 'Task', { kind: 'subagent', description: 'Weigh it' }),
      b.toolCompleted('t', 'Task', {
        kind: 'subagent',
        status: 'completed',
        summaryExcerpt: 'It weighs little.',
      }),
      b.turnEnded(undefined, 'failed', 'The connection was lost'),
    ]);
    expect(listed(words)).toEqual([
      'request: Go',
      'command: Weigh it',
      'command: shop buy {"fruit":"pear"}',
      'command: ripe mango',
      'command: https://fruit.test/peel',
      'printed: The connection was lost',
      'printed: It weighs little.',
      'printed: Peel it by hand',
    ]);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('hold the newest first of everything of which a session has more than one', () => {
    const failed = { exitCode: 1 };
    const words = wordsOf((b) => [
      b.turnStarted('First request'),
      b.raw({ id: 'more1', kind: 'turn.started', prompt: 'Second request' }),
      b.raw({ id: 'more2', kind: 'turn.started', prompt: 'Third request' }),
      b.toolCalled('q1', 'Ask', { kind: 'question', questions: ['First question?'] }),
      b.toolCalled('q2', 'Ask', { kind: 'question', questions: ['Second question?'] }),
      b.subagentStarted('a1', 'Explore', 'First task'),
      b.subagentEnded('a1', 'First report'),
      b.subagentStarted('a2', 'Explore', 'Second task'),
      b.subagentEnded('a2', 'Second report'),
      b.command('c1', 'pnpm test', 'First check failed', failed),
      b.command('c2', 'pnpm lint', 'Second check failed', failed),
      ...['aaaaaaa', 'bbbbbbb'].map((sha, i) =>
        b.command(`g${i}`, `git commit -m ${i}`, `[main ${sha}] ${i}`),
      ),
      b.turnEnded('First answer'),
      b.turnStarted('Fourth request'),
      b.turnEnded('Second answer'),
    ]);
    const isIn = (part: string) => (piece: string) => piece.startsWith(`${part}: `);
    const pieces = listed(words);
    expect(pieces.filter(isIn('request'))).toEqual([
      'request: Fourth request',
      'request: Third request',
      'request: Second request',
      'request: First request',
    ]);
    expect(pieces.filter(isIn('answer'))).toEqual([
      'answer: Second answer',
      'answer: First answer',
      'answer: Second question?',
      'answer: First question?',
    ]);
    expect(pieces.filter(isIn('command'))).toEqual([
      'command: git commit -m 1',
      'command: git commit -m 0',
      'command: pnpm lint',
      'command: pnpm test',
      'command: Second task',
      'command: First task',
    ]);
    expect(pieces.filter(isIn('printed'))).toEqual([
      'printed: Second check failed',
      'printed: First check failed',
      'printed: Second report',
      'printed: First report',
      'printed: bbbbbbb',
      'printed: aaaaaaa',
      'printed: [main bbbbbbb] 1',
      'printed: [main aaaaaaa] 0',
    ]);
  });

  it('hold the end of what a failed command printed, also when nobody knows which step failed', () => {
    const output = `${'waiting for it\n'.repeat(2_000)}The mango was not peeled`;
    for (const command of ['pnpm test', 'pnpm test && node deploy.mjs', 'pnpm test | tail -99']) {
      const words = wordsOf((b) => [b.command('c', command, output, { exitCode: 1 })]);
      expect(words, command).toContain('The mango was not peeled');
    }
  });

  it('hold the last word of a text that is too short to be shortened', () => {
    const words = wordsOf((b) => [b.command('c', 'ls', 'Installing…')]);
    expect(listed(words)).toEqual(['command: ls', 'printed: Installing…']);
  });

  it('mark where a long report of Codex was cut, which has no sign there', () => {
    const b = new EventBuilder('codex:test');
    const report = `Two sums are off by one. ${'word '.repeat(140)}`.slice(0, 600);
    const events = [
      b.sessionStarted(),
      b.subagentStarted('a', 'x', 'Look'),
      b.subagentEnded('a', report),
    ];
    const own = { sessionId: b.sessionId, provider: 'codex' as const, providerSessionId: 'test' };
    const { words } = sessionWords(replayEvents(createInitialState(own), events).state);
    expect(listed(words).at(-1)).toMatch(/^printed: Two sums .* word…$/);
  });

  it('hold both names of a file that was moved', () => {
    const [path, movedFrom] = ['/repo/app/total.ts', '/repo/app/sum.ts'];
    const change = { path, movedFrom, change: 'move', linesAdded: 0, linesRemoved: 0 } as const;
    const words = wordsOf((b) => [
      b.toolCalled('p1', 'apply_patch', { kind: 'fileEdit', path }),
      b.toolCompleted('p1', 'apply_patch', {
        kind: 'fileChanges',
        changes: [{ ...change, applied: true }],
      }),
    ]);
    expect(listed(words)).toEqual([`file: ${path}`, `file: ${movedFrom}`]);
  });

  it('hold the home folder in short, as the page shows it, and that of somebody else as it is', () => {
    const wordsIn = (cwd: string, home: string, by: (path: string) => string = (path) => path) => {
      const b = new EventBuilder();
      const [provider, providerSessionId] = ['claude-code' as const, 'test-session'];
      const state = createInitialState({ sessionId: b.sessionId, provider, providerSessionId });
      const path = by(`${home}/dev/shop/a.ts`);
      const events = [
        b.sessionStarted(by(cwd)),
        b.turnStarted(`Look at ${path}, ${by(`${home}2/b.ts`)} and /home/deploy/app.`),
        b.edit('e', path, 1, 0, [`+import '${path}';`]),
        b.command('c', `cat ${path} ${path}`, `${path}:3: no`),
        b.turnEnded(`It is [there](${path}).`),
      ];
      return listed(sessionWords(replayEvents(state, events.flat()).state).words);
    };
    const inShort = [
      'request: Look at ~/dev/shop/a.ts, /Users/mia2/b.ts and /home/deploy/app.',
      'answer: It is there (~/dev/shop/a.ts).',
      'file: ~/dev/shop/a.ts',
      'command: cat ~/dev/shop/a.ts ~/dev/shop/a.ts',
      "line: import '~/dev/shop/a.ts';",
      'printed: ~/dev/shop/a.ts:3: no',
    ];
    expect(wordsIn('/Users/mia/dev/shop', '/Users/mia')).toEqual(inShort);
    expect(wordsIn('/Users/mia', '/Users/mia')).toEqual(inShort);
    expect(wordsIn('/home/mia/dev/shop', '/home/mia')).toEqual(
      inShort.map((text) => text.replace('/Users/mia2', '/home/mia2')),
    );
    const windows = (path: string) => path.replaceAll('/', '\\').replace(/^/, 'C:');
    expect(wordsIn('/Users/mia/dev/shop', '/Users/mia', windows)).toContain(
      'command: cat ~\\dev\\shop\\a.ts ~\\dev\\shop\\a.ts',
    );
    expect(wordsIn('/srv/app', '/Users/mia')).toContain('file: /Users/mia/dev/shop/a.ts');
  });

  it('know the home folder also when the session ran in a worktree elsewhere', () => {
    const state = stateOf((b) => [b.edit('e', '/Users/mia/dev/shop/a.ts', 1, 0, ['+one'])]);
    const file = () => listed(sessionWords(state).words)[0];
    expect(file()).toBe('file: /Users/mia/dev/shop/a.ts');
    state.repoRoot = '/Users/mia/dev/shop';
    expect(file()).toBe('file: ~/dev/shop/a.ts');
    state.repoRoot = '/tmp/trees/shop';
    state.worktree = { root: '/tmp/trees/shop', mainRoot: '/Users/mia/dev/shop', name: 'shop' };
    expect(file()).toBe('file: ~/dev/shop/a.ts');
  });

  it('are nothing for a session in which nothing happened yet', () => {
    const words = wordsOf(() => []);
    expect(piecesOf(words)).toEqual([]);
    expect(isOnlyAPart(words)).toBe(false);
    expect(piecesOf('')).toEqual([]);
  });

  it('are neither marks nor titles that Salidium wrote', () => {
    const words = wordsOf((b) => [
      b.turnStarted('The beginning\n… [812 chars omitted by Salidium] …\nand the end'),
      b.toolCalled('r1', 'Read', { kind: 'fileRead', path: '/repo/app/a.ts' }, 'Read ~/a.ts'),
      b.command('c1', 'cat > .env <<EOF\nWORD=mango\nEOF\necho written', 'written'),
    ]);
    expect(listed(words)).toEqual([
      'request: The beginning',
      'request: and the end',
      'file: /repo/app/.env',
      'file: /repo/app/a.ts',
      'command: cat > .env <<EOF WORD=',
      'command: EOF echo written',
      'printed: written',
    ]);
    expect(isOnlyAPart(words)).toBe(true);
  });

  it('survive the signs that part them in a recorded text', () => {
    const text = 'a\u0000b\tc\u000bd\fe\r\nf\u2028g\ud83dh';
    const words = wordsOf((b) => [b.turnStarted(text), b.turnEnded('\u000b\fThe end')]);
    expect(listed(words)).toEqual(['request: a b c d e f g h', 'answer: The end']);
    expect(isOnlyAPart(words)).toBe(false);
  });
});

describe('the words of an answer', () => {
  it.each([
    [
      'its marks',
      '## Result\n\nThe **total** is `a` *b* ~~c~~.',
      ['Result', 'The total is a b c.'],
    ],
    ['a line end', 'The\ntotal\n\n---\n\n> is\n> one', ['The total', 'is one']],
    ['a list', '- [x] One\n- [ ] Two\n- Three\n4. Four', ['☑ One', '☐ Two', 'Three', '4. Four']],
    ['a table', '| a | **b** |\n|---|---|\n| 1 | 2 |', ['a | b', '1 | 2']],
    ['its code', '```src/a.ts\nconst a = `**b**`;\n```', ['src/a.ts', 'const a = `**b**`;']],
    ['a link', 'See [the guide](docs/a.md:12), please.', ['See the guide (docs/a.md:12), please.']],
    [
      'an address',
      '<https://a.test/b> and https://a.test/c',
      ['https://a.test/b and https://a.test/c'],
    ],
    [
      'a link in a text without spaces',
      '**[手引き](docs/a.md:12)**を参照',
      ['手引き (docs/a.md:12)を参照', '手引きを参照', 'docs/a.mdを参照'],
    ],
    [
      'an address in such a text',
      '[手引き](https://a.test/b)を参照',
      ['手引き (https://a.test/b)を参照', '手引きを参照'],
    ],
    ['a sign that nobody sees', 'A pass\u200bword', ['A pass\u200bword']],
    ['such a sign and its name', '[U+200B] in a\u200bb', ['[U+200B] in a[U+200B]b']],
  ])('are those that the page shows: %s', (_, answer, shown) => {
    const words = wordsOf((b) => [b.turnStarted('Go'), b.turnEnded(answer)]);
    const pieces = piecesOf(words).filter((piece) => piece.in === 'answer');
    expect(pieces.map(({ text }) => text)).toEqual(shown);
    expect(isOnlyAPart(words)).toBe(false);
  });

  it('are those of a request too, which the page shows in its own lines', () => {
    const words = wordsOf((b) => [
      b.turnStarted('# The *total*\n- see [it](a.md)'),
      b.raw({ id: 'added', kind: 'turn.started', prompt: 'And `the tax`.' }),
    ]);
    expect(listed(words)).toEqual([
      'request: And the tax.',
      'request: # The total - see it (a.md)',
    ]);
  });
});

describe('a session is searched only in part when a gap is where a person would look', () => {
  const LEFT_OUT = '… [812 chars omitted by Salidium] …';
  const lines = ['-a', '+b'];
  const DOTS = `${'Wait and '.repeat(20)}wait…`;
  const cases: Array<[why: string, only: boolean, Happened]> = [
    ['everything in it is short', false, (b) => [b.edit('e', '/a.ts', 1, 1, lines)]],
    ['a text ends with dots', false, (b) => [b.turnStarted(DOTS), b.turnEnded(DOTS)]],
    ['an output ends with dots', false, (b) => [b.command('c', 'ls', 'Installing…')]],
    ['an answer is a sign', false, (b) => [b.turnStarted('Go'), b.message('?'), b.turnEnded('?')]],
    [
      'the newest message is a sign in front of code',
      true,
      (b) => [b.turnStarted('Go'), b.message('...\n\n```\ncode\n```')],
    ],
    [
      'a message on the way is a sign in front of code',
      false,
      (b) => [b.turnStarted('Go'), b.message('...\n\n```\ncode\n```'), b.turnEnded('Done.')],
    ],
    ['the middle of a request is left out', true, (b) => [b.turnStarted(`a\n${LEFT_OUT}\nb`)]],
    ['something is withheld', false, (b) => [b.command('c', 'cat .env', 'W=1')]],
    ['a result came without its call', false, (b) => b.command('c', 'ls', 'a.ts').slice(1)],
    ['an output is longer', false, (b) => [b.command('c', 'ls', 'word '.repeat(100))]],
    [
      'an output is longer, and a secret stands where it was cut',
      false,
      (b) => [b.command('c', 'ls', `${'word '.repeat(42)}API_KEY=production-value-of-the-server.`)],
    ],
    [
      'the agent said something on the way',
      false,
      (b) => [b.turnStarted('Go'), b.message('I look at the tax.'), b.turnEnded('Done.')],
    ],
    [
      'the agent spoke, and the person stopped it',
      false,
      (b) => [
        b.turnStarted('Go'),
        b.message('I look at the tax.\nThen at the total.'),
        b.raw({ id: 'end', kind: 'turn.ended', outcome: 'interrupted' }),
      ],
    ],
    [
      'the agent spoke, and no end of the request is recorded',
      true,
      (b) => [
        b.turnStarted('Go'),
        b.message('The tax is in.\nSo is the total.'),
        b.turnStarted('And?'),
      ],
    ],
    [
      'there is too much of what was printed',
      false,
      (b) =>
        Array.from({ length: 600 }, (_, i) =>
          b.command(`c${i}`, 'ls', `${i} ${'word '.repeat(45)}`),
        ).flat(),
    ],
    [
      'an answer was replaced',
      true,
      (b) => [
        b.turnStarted('Go'),
        b.message('The tax is rounded.'),
        b.turnEnded('The tax is rounded.'),
        b.raw({ id: 'end', kind: 'turn.ended', outcome: 'completed', lastMessage: 'Ended.' }),
      ],
    ],
    ['a command is longer', true, (b) => [b.command('c', 'echo '.repeat(400), '')]],
    ['a line is longer', false, (b) => [b.edit('e', '/a.ts', 1, 0, [`+${'word '.repeat(300)}`])]],
    [
      'a file was changed twice',
      false,
      (b) => [b.edit('e', '/a.ts', 1, 1, lines), b.edit('f', '/a.ts', 1, 0, ['+c'])],
    ],
    [
      'it was, and lines beside the last change are held',
      false,
      (b) => [
        b.edit('e', '/a.ts', 1, 1, lines),
        b.edit('f', '/a.ts', 1, 0, [' x', '+c', ' y', ' z']),
      ],
    ],
    [
      'a file was written whole',
      false,
      (b) => [
        b.toolCalled('w', 'Write', { kind: 'fileWrite', path: '/a.ts' }),
        b.toolCompleted('w', 'Write', {
          kind: 'fileChanges',
          changes: [
            { path: '/a.ts', change: 'add', linesAdded: 9, linesRemoved: 0, applied: true },
          ],
        }),
      ],
    ],
    ['a command changed a file', false, (b) => [b.command('c', "sed -i '' s/a/b/ a.ts", '')]],
    ['there is too much', true, (b) => [b.turnStarted('word '.repeat(20_000)), b.turnEnded('ok')]],
  ];
  it.each(cases)('%s: %s', (_, only, happened) => {
    expect(isOnlyAPart(wordsOf(happened))).toBe(only);
  });
});

describe('the room for the words of a session', () => {
  it.each(['a', 'ü', '\u5b57', '👍🏽', '👨‍👩‍👧‍👦', 'e\u0301', 'word '])(
    'ends between two letters: %s',
    (letter) => {
      const long = letter.repeat(200_000 / letter.length);
      // A newer request moves the place at which the room ends.
      for (const newer of ['x', 'xy', 'xyz']) {
        const words = wordsOf((b) => [b.turnStarted(long), b.turnStarted(newer)]);
        const [first, kept, ...others] = piecesOf(words);
        expect([first?.text, others]).toEqual([newer, []]);
        expect(kept?.text.replaceAll(letter.trim(), '').trim()).toBe('');
        expect(Buffer.byteLength(words)).toBeLessThanOrEqual(MOST);
        expect(Buffer.byteLength(words)).toBeGreaterThan(MOST - 100);
      }
    },
  );

  it('is given first to what a person remembers first, and to the newest', () => {
    const words = wordsOf((b) =>
      Array.from({ length: 200 }, (_, i) => [
        b.turnStarted(`Request ${i}`),
        b.edit(`e${i}`, `/repo/app/${i}.ts`, 1, 0, [`+line ${i}`]),
        b.command(`c${i}`, `echo ${i} ${'\u9577\u3044 '.repeat(150)}`, `printed ${i}`),
        b.turnEnded(`Answer ${i}`),
      ]).flat(),
    );
    const counted = Map.groupBy(piecesOf(words), (piece) => piece.in);
    expect(counted.get('request')).toHaveLength(200);
    expect(counted.get('answer')).toHaveLength(200);
    expect(counted.get('file')).toHaveLength(200);
    expect(counted.get('command')?.length).toBeLessThan(100);
    expect(counted.get('command')?.[0]?.text).toMatch(/^echo 199 /);
    expect([counted.get('line'), counted.get('printed')]).toEqual([undefined, undefined]);
    expect(Buffer.byteLength(words)).toBeLessThanOrEqual(MOST);
    expect(isOnlyAPart(words)).toBe(true);
  });

  it('holds the beginning of a line of two hundred thousand letters, and what follows it', () => {
    const packed = 'function(a,b){return}'.repeat(10_000);
    const words = wordsOf((b) => [b.edit('e1', '/repo/app/a.js', 2, 0, [`+${packed}`, '+next'])]);
    const lines = piecesOf(words).filter((piece) => piece.in === 'line');
    expect(lines.map(({ text }) => text)).toEqual([`${packed.slice(0, 1_000)}…`, 'next']);
  });

  it('is not filled by lines without end: they are not all read', () => {
    let read = 0;
    const lines = new Proxy(Array<string>(500_000).fill('+0,0'), {
      get(target, key) {
        read += 1;
        return Reflect.get(target, key);
      },
    });
    const state = stateOf((b) => [b.edit('e1', '/repo/app/a.csv', 500_000, 0, ['+0,0'])]);
    const hunk = state.files['/repo/app/a.csv']?.lastHunks?.[0];
    if (hunk) hunk.lines = lines;
    expect(listed(sessionWords(state).words)).toEqual(['file: /repo/app/a.csv', 'line: 0,0']);
    expect(read).toBeLessThan(100_000);
  });
});

describe('what Salidium withholds', () => {
  const KEY = `sk-ant-api03-${'aB3dE5gH7jK9mN1pQ3rS5tU7vW9xY1zA3bC5dE7f'.repeat(2)}G9hJ1kL3mN5pAA`;
  const PEM = 'MIIEpAIBAAKCAQEA04up8hoqzS1+APIB0RhjXyObwHQnOzhAk5Bd7mhkSbPkyhP1';
  const MARKED = `Use ${KEY.slice(0, 7)}**${KEY.slice(7)}** for it`;
  const long = `${'echo step; '.repeat(150)}cat .env`;

  const SCRIPT = { kind: 'other', summary: 'code cell' } as const;
  const branch = (gitBranch: string) => ({ id: 'b', kind: 'session.updated', gitBranch }) as const;
  const why = (explanation: string) => ({
    id: 'p',
    kind: 'plan.updated' as const,
    mode: 'replace' as const,
    items: [],
    explanation,
  });
  const asks = (summary: string) =>
    ({ id: 'a', kind: 'permission.requested', toolName: 'Bash', summary }) as const;
  const idle = { id: 'i', kind: 'notification', notificationType: 'idle_prompt' } as const;
  function moved(b: EventBuilder, movedFrom: string, path: string, lines?: string[]) {
    const hunks = lines && [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 0, lines }];
    const counts = { linesAdded: 0, linesRemoved: lines?.length ?? 0 };
    return b.toolCompleted(path, 'apply_patch', {
      kind: 'fileChanges',
      changes: [{ path, movedFrom, change: 'move', hunks, ...counts, applied: true }],
    });
  }

  /** Each of them stands in a state that an older Salidium, which knew fewer rules, has recorded. */
  const cases: Array<[where: string, secret: string, Happened]> = [
    ['in a request', KEY, (b) => [b.turnStarted(`Use ${KEY} for it`)]],
    [
      'added to a request',
      KEY,
      (b) => [b.raw({ id: 'more', kind: 'turn.started', prompt: `Use ${KEY} for it` })],
    ],
    ['in an answer', KEY, (b) => [b.turnStarted('Go'), b.turnEnded(`I used ${KEY} for it`)]],
    ['between marks', KEY, (b) => [b.turnStarted(MARKED), b.turnEnded(MARKED)]],
    [
      'in what was said on the way',
      KEY,
      (b) => [b.turnStarted('Go'), b.message(`I used ${KEY} for it.`), b.turnEnded('Done.')],
    ],
    [
      'in a question',
      KEY,
      (b) => [b.toolCalled('q', 'Ask', { kind: 'question', questions: [`Is it ${KEY} or not?`] })],
    ],
    ['in a command', KEY, (b) => [b.command('c', `curl -H "x-api-key: ${KEY}" a.test`, '')]],
    [
      'in what a tool was given',
      KEY,
      (b) => [
        b.toolCalled('m', 'mcp__shop__buy', {
          kind: 'mcp',
          server: 'shop',
          tool: 'buy',
          argsExcerpt: JSON.stringify({ name: KEY }),
        }),
      ],
    ],
    ['in the name of a branch', KEY, (b) => [b.raw(branch(`fix/${KEY}`))]],
    ['in a plan', KEY, (b) => [b.plan([{ id: '1', text: `Try ${KEY}`, status: 'pending' }])]],
    ['in the reason for a plan', KEY, (b) => [b.raw(why(`Try ${KEY}`))]],
    ['in the task of a helper', KEY, (b) => [b.subagentStarted('a', 'Explore', `Try ${KEY}`)]],
    [
      'in the report of a helper',
      KEY,
      (b) => [b.subagentStarted('a', 'Explore', 'Look'), b.subagentEnded('a', `I used ${KEY}`)],
    ],
    ['in the title of a step', KEY, (b) => [b.toolCalled('o', 'Skill', SCRIPT, `Use ${KEY}`)]],
    ['in what waits for a yes', KEY, (b) => [b.turnStarted('Go'), b.raw(asks(`Run: a ${KEY}`))]],
    [
      'written into such a file after a yes',
      'mango',
      (b) => [b.turnStarted('Go'), b.raw(asks("Run: echo 'mango' > .env"))],
    ],
    [
      'in what waits for an answer',
      KEY,
      (b) => [b.turnStarted('Go'), b.raw({ ...idle, message: `Is it ${KEY} or not?` })],
    ],
    ['in what it is for', KEY, (b) => [b.command('c', 'ls', '', { description: `Try ${KEY}` })]],
    ['in an output', KEY, (b) => [b.command('c', 'node a.js', `key: ${KEY}`)]],
    ['in an error', KEY, (b) => [b.turnStarted('Go'), b.turnEnded('', 'failed', `Bad ${KEY}`)]],
    ['in the name of a file', KEY, (b) => [b.edit('e', `/tmp/${KEY}`, 1, 0, ['+x'])]],
    [
      'in the name of a file that was read',
      KEY,
      (b) => [b.toolCalled('r', 'Read', { kind: 'fileRead', path: `/tmp/${KEY}` })],
    ],
    ['in the old name of a file', KEY, (b) => [moved(b, `/tmp/${KEY}`, '/r/b.txt')]],
    ['in a changed line', KEY, (b) => [b.edit('e', '/repo/app/a.ts', 1, 0, [`+key = "${KEY}"`])]],
    [
      'over some lines',
      PEM,
      (b) => [
        b.edit('e', '/repo/app/a.ts', 3, 0, ['+-----BEGIN RSA PRIVATE KEY-----', `+${PEM}`, '+x']),
      ],
    ],
    ['in a file that holds secrets', 'mango', (b) => [b.edit('e', '/r/.env', 1, 0, ['+W=mango'])]],
    ['beside a change', KEY, (b) => [b.edit('e', '/repo/app/a.ts', 1, 0, [` "${KEY}"`, '+x'])]],
    ['beside one in it', 'mango', (b) => [b.edit('e', '/r/.env', 1, 0, [' W=mango', '+V=1'])]],
    ['written into such a file', 'mango', (b) => [b.command('c', "echo 'mango' > .env", '')]],
    ['printed from such a file', 'mango', (b) => [b.command('c', 'cat .env', 'W=mango')]],
    [
      'printed as an error',
      'mango',
      (b) => [
        b.toolCalled('c', 'Bash', { kind: 'command', command: 'cat .env; exit 1' }),
        b.toolFailed('c', 'Bash', 'W=mango', 1),
      ],
    ],
    [
      'found in such a file',
      'mango',
      (b) => [
        b.toolCalled('g', 'Grep', { kind: 'search', query: 'W', path: '/repo/app/.env' }),
        b.toolCompleted('g', 'Grep', { kind: 'generic', excerpt: 'W=mango' }),
      ],
    ],
    [
      'printed by the script around such a command',
      'mango',
      (b) => [
        b.toolCalled('s', 'exec', SCRIPT),
        b.command('exec-1', 'cat .env', SUPPRESSED),
        b.toolCompleted('s', 'exec', { kind: 'generic', excerpt: 'W=mango' }),
      ],
    ],
    [
      'fetched from such a command in the background',
      'mango',
      (b) => [
        b.toolCalled('c', 'Bash', { kind: 'command', command: 'cat .env', background: true }),
        b.toolCalled('o', 'BashOutput', { kind: 'other', summary: 'BashOutput' }),
        b.toolCompleted('o', 'BashOutput', { kind: 'generic', excerpt: 'W=mango' }),
      ],
    ],
    [
      'in a file that was moved out of such a file, twice',
      'mango',
      (b) => [moved(b, '/r/.env', '/r/a.txt', ['-W=mango']), moved(b, '/r/a.txt', '/r/b.txt')],
    ],
    ['printed by a command that was cut', 'mango', (b) => [b.command('c', long, 'W=mango')]],
    [
      'printed by nobody knows what',
      'mango',
      (b) => b.command('c', 'cat .env', 'W=mango').slice(1),
    ],
    [
      'written by a command that was cut',
      'mango',
      (b) => [b.command('c', `cat > .env <<'EOF'\nW=mango\n${'V=1\n'.repeat(500)}EOF`, '')],
    ],
  ];
  it.each(cases)('is no word of a session: %s', (_, secret, happened) => {
    const state = stateOf((b) => [b.turnStarted('Begin'), ...happened(b)]);
    expect(JSON.stringify(state)).toContain(secret.slice(-9));
    const { words } = sessionWords(state);
    expect(words).toContain('Begin');
    expect(words).not.toContain(secret.slice(-9));
    expect(words).not.toContain(secret.slice(0, 20).slice(-9));
  });

  /** The key begins 30 letters before a place, so that the state cuts it there. */
  const until = (place: number): string => `${'word '.repeat(place / 5 - 6)}${KEY}`;
  const [FIRST, LAST] = [KEY.slice(0, 25), KEY.slice(-19)];
  const turned = [...PEM].reverse().join('');
  const halves: Array<[where: string, half: string, Happened]> = [
    ['of an output', FIRST, (b) => [b.command('c', 'node a.js', until(240))]],
    [
      'of an error',
      FIRST,
      (b) => [
        b.toolCalled('c', 'Bash', { kind: 'command', command: 'node a.js' }),
        b.toolFailed('c', 'Bash', until(400), 1),
      ],
    ],
    ['of a command', FIRST, (b) => [b.command('c', until(1200), '')]],
    ['of the first line of a message', FIRST, (b) => [b.message(until(300))]],
    [
      'of the report of a subagent',
      FIRST,
      (b) => [b.subagentStarted('a', 'Explore', 'Look'), b.subagentEnded('a', until(600))],
    ],
    [
      'of what a command is for',
      FIRST,
      (b) => [b.command('c', 'ls', '', { description: `${until(500).slice(0, 500)}…` })],
    ],
    [
      'of the task of a subagent',
      FIRST,
      (b) => [b.subagentStarted('a', 'Explore', `${until(500).slice(0, 500)}…`)],
    ],
    [
      'of the last lines of a failed check',
      LAST,
      (b) => [b.command('c', 'pnpm test', `${KEY} ${'word '.repeat(156)}`, { exitCode: 1 })],
    ],
    [
      'of a key over some lines',
      turned.slice(0, 7),
      (b) => [
        b.command(
          'c',
          'node a.js',
          `word -----BEGIN RSA PRIVATE KEY-----\n${`${PEM}\n`.repeat(3)}${turned}`,
        ),
      ],
    ],
  ];
  it.each(halves)('is no word of a session where the state cut it: at the end %s', (...one) => {
    const [, half, happened] = one;
    const state = stateOf((b) => [b.turnStarted('Begin'), ...happened(b)]);
    expect(JSON.stringify(state)).toContain(half);
    const { words } = sessionWords(state);
    expect(words).toContain('word');
    expect(words).not.toContain(half.slice(0, 13));
  });

  it('is no more than that: another script and another moved file are words', () => {
    const words = wordsOf((b) => [
      b.toolCalled('s1', 'exec', SCRIPT),
      b.command('exec-1', 'ls', 'a.ts'),
      b.toolCompleted('s1', 'exec', { kind: 'generic', excerpt: 'one file' }),
      b.toolCalled('s2', 'exec', SCRIPT),
      b.command('exec-2', 'cat .env', SUPPRESSED),
      b.toolCompleted('s2', 'exec', { kind: 'generic', excerpt: 'W=mango' }),
      moved(b, '/r/a.ts', '/r/b.ts', ['-total']),
    ]);
    expect(listed(words)).toEqual([
      'file: /r/b.ts',
      'file: /r/a.ts',
      'command: apply_patch',
      'command: cat .env',
      'command: other',
      'command: ls',
      'line: total',
      'printed: a.ts',
      'printed: one file',
    ]);
  });
});

describe('bare', () => {
  it.each([
    ['rounded.', 'rounded'],
    ['(docs/a.md).', 'docs/a.md'],
    ['„mango“,', 'mango'],
    ['「手引き」。', '手引き'],
    ['“mango…”', 'mango'],
    ['total(),', 'total()'],
    ['(total())', 'total()'],
    ['f(x)))).', 'f(x)'],
    ['rows[0]', 'rows[0]'],
    ['.env', '.env'],
    ["it's", "it's"],
    ['->', '->'],
    ['...', '...'],
    ['$?', '$?'],
    ['', ''],
  ])('makes %j %j', (word, out) => {
    expect(bare(word)).toBe(out);
  });
});

describe('cleanCut', () => {
  const rules = (text: string): string => text.replaceAll('secret', '[1]');
  const long = 'word '.repeat(20).trim();
  const dense = '日本語'.repeat(30);

  it.each([
    ['the whole text when nothing was cut', 'a secret here…', 'a [1] here…'],
    ['no word that was cut', `${long} secr…`, `${long}…`],
    ['nothing of a secret at the end', `${long} secret…`, `${long}…`],
    ['a text without spaces to its end', `${dense}…`, `${dense}…`],
    ['nothing of a single word', `${'a'.repeat(99)}…`, ''],
  ])('gives %s', (_, text, out) => {
    expect(cleanCut(text, rules)).toBe(out);
  });
});

describe('cutAt', () => {
  it.each([
    ['in front of a word', 'one two three', 5, 'one '],
    ['also where words have no space between them', '日本語でテスト', 5, '日本語で'],
    ['in front of a letter of a very long word', `${'a'.repeat(80)}e\u0301b`, 81, 'a'.repeat(80)],
    ['at the end of a text that is shorter', 'one two', 9, 'one two'],
  ])('is %s', (_, text, at, before) => {
    expect(text.slice(0, cutAt(text, at))).toBe(before);
  });
});

describe('letterAt', () => {
  it('takes signs that hang together without end one by one, and never half of a pair', () => {
    const chain = `${'\u{1f468}\u200d'.repeat(40)}!`;
    expect([0, 1, 2, 3, 4].map((at) => letterAt(chain, at))).toEqual([
      { index: 0, end: 2 },
      { index: 0, end: 2 },
      { index: 2, end: 3 },
      { index: 3, end: 5 },
      { index: 3, end: 5 },
    ]);
  });

  it('gives the whole letter around a place, and the end behind the last one', () => {
    const text = 'a👨‍👩‍👧‍👦e\u0301';
    const family = text.length - 3;
    for (let at = 1; at <= family; at += 1)
      expect(letterAt(text, at)).toEqual({ index: 1, end: family + 1 });
    expect(letterAt(text, text.length - 1)).toEqual({ index: family + 1, end: text.length });
    expect(letterAt(text, text.length)).toEqual({ index: text.length, end: text.length });
  });
});
