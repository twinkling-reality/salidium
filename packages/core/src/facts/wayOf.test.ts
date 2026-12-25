import type { PageWay, StoredEvent, WayEntry, WayHelper, WayStep } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { sessionFrom, type Tell } from '../testing/examplePagesBuilder.ts';
import { allLines, requestOfStep, wayOf, wholeStep } from './wayOf.ts';

// Short lists of events, and the steps that a press on the page gives.

const FAILED = ' Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 9 passed (11)\n';
const mark = (n: number) => `\n… [${n} chars omitted by Salidium] …\n`;

const way = (tell: Tell, request = 'p1', of?: Parameters<typeof wayOf>[3]) => {
  const { state, events } = sessionFrom(tell);
  return wayOf(state, events, request, of);
};
const stepsIn = (entries: readonly WayEntry[] = []) =>
  entries.filter((one): one is WayStep => one.is === 'step');
const onlyStep = (tell: Tell) => stepsIn(way(tell)?.entries)[0];
const helperIn = (found: PageWay | undefined) =>
  found?.entries.find((one): one is WayHelper => one.is === 'helper');

describe('the steps of a request', () => {
  const tell: Tell = (b) => [
    b.turnStarted('Add a limit'),
    b.message('I look at the upload first.'),
    b.edit('e1', '/repo/app/src/upload.ts', 3, 1),
    b.command('c1', 'npx vitest run', FAILED, { exitCode: 1, description: 'Run the tests' }),
    b.message('Two tests expect the old text.'),
    b.toolCalled('e2', 'Edit', { kind: 'fileEdit', path: '/repo/app/src/b.ts' }),
    b.toolFailed('e2', 'Edit', 'String to replace not found'),
    b.turnEnded('Two tests still fail.'),
    b.turnStarted('Go on'),
    b.message('I go on.'),
    b.command('c2', 'git commit -m x', '[main 0a1b2c3d4e] x\n 1 file changed', { exitCode: 0 }),
  ];

  it('stand in their order, with the words of the agent between them', () => {
    expect(way(tell)).toMatchObject({
      turn: 'p1',
      more: 0,
      entries: [
        { is: 'said', text: 'I look at the upload first.' },
        { is: 'step', id: 'e1', path: 'src/upload.ts', how: 'done', files: 1, runs: [] },
        {
          is: 'step',
          id: 'c1',
          title: 'Run the tests',
          command: 'npx vitest run',
          how: 'failed',
          exit: 1,
          runs: [{ end: 'failed', counts: { passed: 9, failed: 2 } }],
          printed: { text: FAILED, of: FAILED.length },
        },
        { is: 'said', text: 'Two tests expect the old text.' },
        { is: 'step', id: 'e2', how: 'not-applied', printed: { text: expect.any(String) } },
      ],
    });
  });

  it('hold nothing of another request, also when all events of the session are given', () => {
    expect(way(tell, 'p2')?.entries).toMatchObject([
      { is: 'said', text: 'I go on.' },
      { is: 'step', id: 'c2', commit: { sha: '0a1b2c3' } },
    ]);
    expect(way(tell, 'p3')).toBeUndefined();
  });

  it('are found by a step, because a run and a file know nothing else', () => {
    const { state } = sessionFrom(tell);
    expect([requestOfStep(state, 'c2')?.id, requestOfStep(state, 'x')]).toEqual(['p2', undefined]);
  });

  it('have no script beside the commands and changes that ran in it', () => {
    const script = (b: EventBuilder, id: string, inside?: (b: EventBuilder) => StoredEvent[]) => [
      b.toolCalled(id, 'exec', { kind: 'other', summary: 'code cell' }),
      ...(inside?.(b) ?? []),
      b.toolCompleted(id, 'exec', { kind: 'generic', excerpt: 'done' }),
    ];
    const run = (b: EventBuilder) => b.command('exec-1', 'npx vitest run', FAILED, { exitCode: 1 });
    const { state, events, page } = sessionFrom((b) => [
      b.turnStarted('Run the tests'),
      script(b, 'call-1', run),
      script(b, 'call-2', () => b.edit('exec-2', '/repo/app/src/a.ts', 1, 1)),
      b.turnEnded('Two fail.'),
    ]);
    const ids = stepsIn(wayOf(state, events, 'p1')?.entries).map(({ id }) => id);
    expect(ids).toEqual(['exec-1', 'exec-2']);
    expect([page.way.steps, page.turns[0]?.did.steps]).toEqual([2, 2]);
    expect(page.facts.after).toMatchObject([{ changed: [{ path: 'src/a.ts' }], wrote: [] }]);

    // What happened in one without a step of its own is not known.
    const alone = sessionFrom((b) => [
      b.turnStarted('Run the tests'),
      run(b),
      script(b, 'call-3'),
      b.turnEnded('Two fail.'),
    ]).page;
    expect(alone.way.steps).toBe(2);
    expect(alone.facts.after).toMatchObject([{ wrote: [{ what: 'exec', tool: true }] }]);
  });

  it('do not repeat the report, which stands on the page', () => {
    const report = `The limit is 10 MB now. ${'It stops there. '.repeat(40)}`.trim();
    const entries = way((b) => [
      b.turnStarted('Add a limit'),
      b.message('I begin.'),
      b.message(report),
      b.turnEnded(report),
    ])?.entries;
    expect(entries).toMatchObject([{ text: 'I begin.' }]);
  });
});

describe('how a step ended', () => {
  it('is what is recorded about it', () => {
    const failed = (cause: 'rejected' | 'denied' | 'error') =>
      onlyStep((b) => [
        b.turnStarted('x'),
        b.toolCalled('c1', 'Bash', { kind: 'command', command: 'rm -r build' }),
        b.raw({
          id: 'f1',
          kind: 'tool.failed',
          callId: 'c1',
          toolName: 'Bash',
          errorExcerpt: 'No',
          cause,
          interrupted: false,
          turnId: 'p1',
        }),
      ])?.how;
    expect([failed('rejected'), failed('denied'), failed('error')]).toEqual([
      'refused',
      'refused',
      'failed',
    ]);
    const open = onlyStep((b) => [
      b.turnStarted('x'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm run dev' }),
    ]);
    expect(open).toMatchObject({ how: 'open', runs: [] });
    expect(open?.end).toBeUndefined();
  });
});

describe('what a step printed', () => {
  const printing = (output: string, command = 'ls') =>
    sessionFrom((b) => [b.turnStarted('x'), b.command('c1', command, output, { exitCode: 0 })]);

  it('begins in the list, and is whole for one step', () => {
    const { state, events } = printing('line\n'.repeat(3_000));
    const [listed] = stepsIn(wayOf(state, events, 'p1')?.entries);
    expect([listed?.printed?.text.length, listed?.printed?.of]).toEqual([4_000, 15_000]);
    expect(wholeStep(state, events, 'c1')?.printed).toEqual({
      text: 'line\n'.repeat(3_000),
      of: 15_000,
    });
    expect(wholeStep(state, events, 'c9')).toBeUndefined();
  });

  it('has its hole as a number', () => {
    const { state, events } = printing(`one${mark(1_000)}two`);
    expect(stepsIn(wayOf(state, events, 'p1')?.entries)[0]?.printed).toEqual({
      text: 'one',
      of: 1_006,
    });
    expect(wholeStep(state, events, 'c1')?.printed).toEqual({
      text: 'onetwo',
      of: 1_006,
      gap: { at: 3, n: 1_000 },
    });
  });

  it('is said to be withheld, and the mark of Salidium stands nowhere', () => {
    const { state, events } = printing(SUPPRESSED, `echo ${SUPPRESSED} >> .env && cat .env`);
    const found = wayOf(state, events, 'p1');
    expect(stepsIn(found?.entries)).toMatchObject([
      { command: 'echo … >> .env && cat .env', printed: { text: '', withheld: true } },
    ]);
    expect(JSON.stringify([found, wholeStep(state, events, 'c1')])).not.toContain(SUPPRESSED);
  });

  it('is said to be withheld beside the lines that were kept', () => {
    const { state, events } = printing(`${SUPPRESSED}\n${FAILED}`, 'cat .env && npx vitest run');
    const printed = { text: FAILED, of: SUPPRESSED.length + 1 + FAILED.length, withheld: true };
    expect(stepsIn(wayOf(state, events, 'p1')?.entries)).toMatchObject([{ printed }]);
    expect(wholeStep(state, events, 'c1')?.printed).toEqual(printed);
  });

  it('is not what stands there while the command goes on', () => {
    const { state, events } = printing('Command running in background with ID: b1. Output is x');
    expect(stepsIn(wayOf(state, events, 'p1')?.entries)[0]?.printed).toBeUndefined();
    // One that was moved there at its time limit had printed something before.
    const moved = sessionFrom((b) => {
      const outputExcerpt =
        'building...\nCommand was moved to the background (ID: t1). Output is being written to: /tmp/t1';
      return [
        b.turnStarted('Build it'),
        b.toolCalled('c1', 'Bash', { kind: 'command', command: 'make' }),
        b.toolCompleted('c1', 'Bash', {
          kind: 'command',
          exit: { observation: 'unknown' },
          outputExcerpt,
          outputChars: outputExcerpt.length,
          truncated: false,
          background: true,
        }),
      ];
    });
    const [step] = stepsIn(wayOf(moved.state, moved.events, 'p1')?.entries);
    expect(step?.printed?.text).toBe('building...');
  });

  it('is cut short when all together are too long, and each keeps its beginning', () => {
    const { state, events } = sessionFrom((b) => [
      b.turnStarted('x'),
      ...Array.from({ length: 120 }, (_, index) =>
        b.command(`c${index}`, 'ls', 'line\n'.repeat(2_000), { exitCode: 0 }),
      ),
    ]);
    const lengths = stepsIn(wayOf(state, events, 'p1')?.entries).map(
      ({ printed }) => printed?.text.length ?? 0,
    );
    expect(lengths.slice(0, 40).every((n) => n === 4_000)).toBe(true);
    expect(lengths.slice(60).every((n) => n === 200)).toBe(true);
  });

  it('comes with the whole command, which the list cuts too', () => {
    const command = `echo ${'a'.repeat(6_000)}`;
    const { state, events } = printing('a', command);
    expect(stepsIn(wayOf(state, events, 'p1')?.entries)[0]?.command).toHaveLength(4_001);
    expect(wholeStep(state, events, 'c1')?.command).toBe(command);
  });
});

describe('another agent', () => {
  const report = `All ports are listed. ${'There is one more. '.repeat(60)}`.trim();
  const helping =
    (steps: number, words = report): Tell =>
    (b) => [
      b.turnStarted('Check the ports'),
      b.toolCalled('t1', 'Task', { kind: 'subagent', description: 'List them' }),
      b.subagentStarted('h1', 'Explore', 'List them'),
      ...Array.from({ length: steps }, (_, index) => inside(b, `s${index}`)),
      { ...b.message(words), agentId: 'h1' },
      b.subagentEnded('h1', words),
      b.toolCompleted('t1', 'Task', {
        kind: 'subagent',
        status: 'completed',
        agentId: 'h1',
        summaryExcerpt: words,
      }),
      b.edit('e1', '/repo/app/a.ts', 1, 0),
    ];
  const inside = (b: EventBuilder, id: string): StoredEvent[] =>
    b.command(id, `ls ${id}`, 'x', { exitCode: 0 }).map((one) => ({ ...one, agentId: 'h1' }));

  it('stands as one entry with its steps and its whole report, and its call is no step', () => {
    const entries = way(helping(2))?.entries;
    expect(entries).toMatchObject([
      {
        is: 'helper',
        id: 'h1',
        what: 'List them',
        report: { text: report },
        steps: [{ id: 's0' }, { id: 's1' }],
      },
      { is: 'step', id: 'e1' },
    ]);
    expect(entries).toHaveLength(2);
  });

  it('has the hole of its report as a number', () => {
    const found = helperIn(way(helping(1, `Begin${mark(900)}end of it`)));
    expect(found?.report).toMatchObject({ text: 'Beginend of it', gap: { at: 5, n: 900 } });
  });

  it('gives 200 of its steps, and the next ones behind the last of them', () => {
    const tell = helping(450);
    const first = way(tell);
    expect(first).toMatchObject({ more: 0, entries: [{ is: 'helper', more: 250 }, { id: 'e1' }] });
    const last = helperIn(first)?.steps.at(-1)?.id;
    expect(last).toBe('s199');
    const next = way(tell, 'p1', { after: last });
    expect(next?.entries).toHaveLength(1);
    expect(helperIn(next)).toMatchObject({ id: 'h1', more: 50 });
    expect(helperIn(next)?.steps).toHaveLength(200);
    expect(helperIn(next)?.steps[0]?.id).toBe('s200');
    // Behind the whole entry comes what the agent did itself.
    expect(way(tell, 'p1', { after: 'h1' })?.entries).toMatchObject([{ id: 'e1' }]);
    // A run or a file leads to its own step, however far down it stands.
    expect(helperIn(way(tell, 'p1', { step: 's420' }))?.steps).toHaveLength(450);
  });
});

describe('many steps', () => {
  const tell: Tell = (b) => [
    b.turnStarted('Change all'),
    ...Array.from({ length: 450 }, (_, index) =>
      b.edit(`e${index}`, `/repo/app/src/f${index}.ts`, 1, 0),
    ),
  ];
  const ids = (found: PageWay | undefined) => [
    found?.entries.length,
    found?.entries.at(-1)?.id,
    found?.more,
  ];

  it('come 200 at a time, and go on behind the last one that is there', () => {
    expect(ids(way(tell))).toEqual([200, 'e199', 250]);
    expect(ids(way(tell, 'p1', { after: 'e199' }))).toEqual([200, 'e399', 50]);
    expect(ids(way(tell, 'p1', { after: 'e399' }))).toEqual([50, 'e449', 0]);
    expect(ids(way(tell, 'p1', { after: 'e449' }))).toEqual([0, undefined, 0]);
    // An entry that is gone has nothing behind it. The page then loads the steps again.
    expect(way(tell, 'p1', { after: 'x' })).toBeUndefined();
  });

  it('come as far as the step that is wanted', () => {
    expect(ids(way(tell, 'p1', { step: 'e10' }))).toEqual([200, 'e199', 250]);
    expect(ids(way(tell, 'p1', { step: 'e200' }))).toEqual([400, 'e399', 50]);
  });
});

describe('the lines of a file', () => {
  it('are all those of its last change, which the state cuts at twenty pieces', () => {
    const hunks = Array.from({ length: 30 }, (_, index) => ({
      oldStart: index * 10 + 1,
      oldLines: 1,
      newStart: index * 10 + 1,
      newLines: 1,
      lines: ['-old', '+new'],
    }));
    const change = { change: 'update' as const, linesAdded: 30, linesRemoved: 30, applied: true };
    const path = '/repo/app/src/a.ts';
    const { state, events, page } = sessionFrom((b) => [
      b.turnStarted('x'),
      b.toolCalled('e1', 'Edit', { kind: 'fileEdit', path }),
      b.toolCompleted('e1', 'Edit', { kind: 'fileChanges', changes: [{ ...change, path, hunks }] }),
      b.edit('e2', '/repo/app/.env', 1, 0, ['+KEY=1']),
    ]);
    expect(page.files.list[0]).toMatchObject({ path: 'src/a.ts', left: 1 });
    expect(page.files.list[0]?.hunks).toHaveLength(20);
    expect(allLines(state, events, 'src/a.ts')).toEqual(hunks);
    expect(allLines(state, events, '.env')).toEqual([]);
    expect(allLines(state, events, 'src/b.ts')).toEqual([]);
  });
});
