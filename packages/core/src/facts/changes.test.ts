import type { FileChange, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { sessionFrom } from '../testing/examplePagesBuilder.ts';
import { wordsIn } from './words.ts';

// A change that several records name, and what counts of it.

const say = wordsIn('UTC');
const PAY = '/repo/app/src/pay.ts';
const lines = (added: number, removed: number, more: Partial<FileChange> = {}): FileChange => ({
  ...{ path: PAY, change: 'update', applied: true, linesAdded: added, linesRemoved: removed },
  ...more,
});

const began = (b: EventBuilder, id: string, command: string) =>
  b.toolCalled(id, 'Bash', { kind: 'command', command });
/** The end of a command with the files that its program found changed. */
const ended = (b: EventBuilder, id: string, ...files: FileChange[]) =>
  b.toolCompleted(id, 'Bash', {
    ...{ kind: 'command', exit: { code: 0, observation: 'explicit' } },
    ...{ outputExcerpt: '', outputChars: 0, truncated: false },
    changed: { files, complete: true },
  });

/** `order`: in which these events are read, when that is not the order in which they took place. */
const told = (tell: (b: EventBuilder) => StoredEvent[], order?: readonly number[]) => {
  const { files, turns } = sessionFrom((b) => {
    const asked = b.turnStarted('Change it');
    const all = tell(b);
    const read = order?.map((at) => all[at] as StoredEvent) ?? all;
    // The number of an event says when it was read.
    const inOrder = read.map((event, at) => ({ ...event, seq: all[at]?.seq ?? event.seq }));
    return [asked, ...inOrder, b.turnEnded('Done.')];
  }).page;
  return {
    sum: say.lines(files.sum, true),
    turn: say.lines(turns[0]?.did.files ?? files.sum, true),
    list: files.list.map((file) => [say.newOrGone(file), say.lines(file), file.step]),
  };
};

describe('an edit while a command runs, of which that command has a list', () => {
  const once = {
    ...{ sum: '+3 −1 lines', turn: '+3 −1 lines' },
    list: [[undefined, '+3 −1', 'e1']],
  };
  const meanwhile = (b: EventBuilder) => [
    began(b, 'c1', 'npx vitest run'),
    ...b.edit('e1', PAY, 3, 1),
    ended(b, 'c1', lines(3, 1)),
  ];

  it('counts once', () => {
    expect(told(meanwhile)).toEqual(once);
  });

  it('counts once when the record of the edit is read after the list', () => {
    // The steps of a subagent stand in a file of their own.
    expect(told(meanwhile, [0, 3, 1, 2])).toEqual(once);
  });

  it('counts each edit once when there were several, and not the difference beside them', () => {
    expect(
      told((b) => [
        began(b, 'c1', 'npx vitest run'),
        ...b.edit('e1', PAY, 1, 1),
        ...b.edit('e2', PAY, 1, 1),
        ended(b, 'c1', lines(1, 1)),
      ]),
    ).toEqual({
      ...{ sum: '+2 −2 lines in 2 changes', turn: '+2 −2 lines in 2 changes' },
      list: [['2 changes', '+2 −2', 'e2']],
    });
  });

  it('leaves to the command what goes beyond that, as the least that it can be', () => {
    const beyond = told((b) => [
      began(b, 'c1', 'npm run codegen'),
      ...b.edit('e1', PAY, 3, 1),
      ended(b, 'c1', lines(5, 4)),
    ]);
    expect(beyond.list).toEqual([['2 recorded changes', 'at least +5 −4', 'c1']]);
    // Its words name the file, so it changed it too, though nobody can tell the lines apart.
    const named = told((b) => [
      began(b, 'c1', "sed -i '' 's/a/b/' src/pay.ts && npx vitest run"),
      ...b.edit('e1', PAY, 1, 1),
      ended(b, 'c1', lines(1, 1)),
    ]);
    expect(named.list).toEqual([['2 recorded changes', 'at least +1 −1', 'c1']]);
  });

  it('is another one than an edit before the command or after it', () => {
    const before = told((b) => [
      ...b.edit('e1', PAY, 3, 1),
      began(b, 'c1', 'npm run codegen'),
      ended(b, 'c1', lines(3, 1)),
    ]);
    const after = told((b) => [
      began(b, 'c1', 'npm run codegen'),
      ended(b, 'c1', lines(3, 1)),
      ...b.edit('e1', PAY, 3, 1),
    ]);
    expect(before.list).toEqual([['2 changes', '+6 −2', 'c1']]);
    expect(after.list).toEqual([['2 changes', '+6 −2', 'e1']]);
  });
});

describe('what only the words of a command say', () => {
  it('is no change beside a recorded one, but then the number of lines is the least', () => {
    const sed = (b: EventBuilder) =>
      b.command('c1', "sed -i '' 's/a/b/' src/pay.ts", '', { exitCode: 0 });
    expect(told((b) => [...sed(b), ...b.edit('e1', PAY, 1, 1)]).list).toEqual([
      ['1 recorded change', 'at least +1 −1', 'e1'],
    ]);
  });

  it('is no doubt when Git only put back what a commit has', () => {
    const git = (b: EventBuilder, id: string, command: string, output = '') =>
      b.command(id, command, output, { exitCode: 0 });
    const commit = (b: EventBuilder) => git(b, 'g1', 'git commit -am x', '[main 4f1c2aa] x\n');
    const back = 'git checkout -- src/pay.ts';
    const sed = "sed -i '' 's/a/b/' src/pay.ts";
    const twice = ['+2 −2', 'e2'];
    const lists = (...steps: Array<(b: EventBuilder) => StoredEvent[]>) =>
      told((b) => [
        ...b.edit('e1', PAY, 1, 1),
        ...steps.flatMap((step) => step(b)),
        ...b.edit('e2', PAY, 1, 1),
      ]).list;
    expect(lists(commit, (b) => git(b, 'c1', back))).toEqual([['2 changes', ...twice]]);
    // Without that commit the first change went.
    const least = [['2 recorded changes', `at least ${twice[0]}`, twice[1]]];
    expect(lists((b) => git(b, 'c1', back))).toEqual(least);
    // The last step of the command counts.
    expect(lists(commit, (b) => git(b, 'c1', `${sed} && ${back}`))).toEqual([
      ['2 changes', ...twice],
    ]);
    expect(lists(commit, (b) => git(b, 'c1', `${back} && ${sed}`))).toEqual(least);
  });

  it('counts when it removed the file for sure', () => {
    const remove = (b: EventBuilder) => b.command('c1', 'rm src/pay.ts', '', { exitCode: 0 });
    const write = (b: EventBuilder, id: string) => [
      b.toolCalled(id, 'Write', { kind: 'fileWrite', path: PAY }),
      b.toolCompleted(id, 'Write', {
        kind: 'fileChanges',
        changes: [lines(4, 0, { change: 'add' })],
      }),
    ];
    expect(told((b) => [...b.edit('e1', PAY, 1, 1), ...remove(b)]).list).toEqual([
      ['deleted, 2 recorded changes', 'at least +1 −1', 'c1'],
    ]);
    expect(told((b) => [...remove(b), ...write(b, 'e1')]).list).toEqual([
      ['2 recorded changes', 'at least +4', 'e1'],
    ]);
    // Of a file that is new here only what it holds counts, however often it was made.
    expect(told((b) => [...write(b, 'e1'), ...remove(b), ...write(b, 'e2')]).list).toEqual([
      ['new', '+4', 'e2'],
    ]);
  });
});
