import type {
  PageWay,
  StoredEvent,
  StoredEventOf,
  ToolFailureCause,
  WayEntry,
  WayHelper,
  WayStep,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { SUPPRESSED } from '../redaction/sensitivePaths.ts';
import type { RunState } from '../state/runState.ts';
import { keptReport } from '../state/subagentRounds.ts';
import type { EventBuilder } from '../testing/eventBuilders.ts';
import { sessionFrom, type Tell } from '../testing/examplePagesBuilder.ts';
import { toldIn } from './told.ts';
import { allLines, requestOfStep, wayOf as wayWith, wholeStep } from './wayOf.ts';
import { wordsIn } from './words.ts';

// Short lists of events, and the steps that a press on the page gives.

const FAILED = ' Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 9 passed (11)\n';
const mark = (n: number) => `\n… [${n} chars omitted by Salidium] …\n`;

type Of = Parameters<typeof wayWith>[4];
/** The steps with all that the events of the session tell. */
const wayOf = (state: RunState, events: readonly StoredEvent[], request: string, of?: Of) =>
  wayWith(state, events, toldIn(events), request, of);
const way = (tell: Tell, request = 'p1', of?: Of) => {
  const { state, events } = sessionFrom(tell);
  return wayOf(state, events, request, of);
};
const stepsIn = (entries: readonly WayEntry[] = []) =>
  entries.filter((one): one is WayStep => one.is === 'step');
const onlyStep = (tell: Tell) => stepsIn(way(tell)?.entries)[0];
const helperIn = (found: PageWay | undefined) =>
  found?.entries.find((one): one is WayHelper => one.is === 'helper');

describe('an answer that was cut at its limit and went on', () => {
  const [a, z] = ['a'.repeat(2_000), 'z'.repeat(2_000)];
  const from = (first: string, last: string, lastMessage: string) =>
    way((b) => {
      const before = b.message('dle');
      const parts = [b.message(first), b.message(last)];
      const more = {
        turnId: 'p1',
        outcome: 'completed',
        parts: parts.map(({ id }) => id),
      } as const;
      const end = b.raw({ id: 'end', kind: 'turn.ended', ...more, lastMessage });
      return [b.turnStarted('Do it'), before, ...parts, end];
    })?.entries.map((one) => (one.is === 'said' ? one.text : one.is));

  it('stands on the page as one, so its parts are not among the steps', () => {
    // The same words, said before, are no part of it.
    expect(from('Cut in the mid', 'dle.', 'Cut in the middle.')).toEqual(['dle']);
  });

  it('gives the page nothing to open where all that was said is that answer', () => {
    const hasSaid = (...said: string[]) => {
      const { page } = sessionFrom((b) => {
        const before = said.map((text) => b.message(text));
        const [first, last] = [b.message('Cut in the mid'), b.message('dle.')];
        const parts = [first.id, last.id];
        const end = { ...b.turnEnded('Cut in the middle.'), parts } as StoredEvent;
        return [b.turnStarted('Do it'), ...before, first, last, end];
      });
      return page.way.said;
    };
    expect(hasSaid()).toBeUndefined();
    expect(hasSaid('I look first.')).toBe(true);
  });

  it('has a part among the steps as far as the answer does not show it whole', () => {
    const cut = `${a}${mark(9)}${z}`;
    expect(from(cut, 'dle.', `${a}${mark(9_000)}dle.`)).toEqual(['dle', a + z]);
  });
});

describe('an answer that was cut in the middle of a password', () => {
  const LONG = 'Please look at every file of the shop. '.repeat(60);
  const HIDDEN = '[SECRET#1]';
  const stepsOf = (pieces: string[], lastMessage: string) =>
    way((b) => {
      const said = pieces.map(
        (text, i) => ({ ...b.message(text), messageId: `m${i}` }) as StoredEvent,
      );
      const parts = said.map(({ id }) => id);
      const more = { turnId: 'p1', outcome: 'completed', parts } as const;
      const end = b.raw({ id: 'end', kind: 'turn.ended', ...more, lastMessage });
      return [b.turnStarted('Do it'), ...said, end];
    })?.entries.map((one) => (one.is === 'said' ? one.text : one.is));

  it('has none of its pieces among the steps', () => {
    const whole = `The word is ${HIDDEN} and it ends.`;
    expect(stepsOf(['The word is mango-', 'Wq8821k and it ends.'], whole)).toEqual([]);
    expect(stepsOf(['The word is mango-', 'Wq', '8821k and it ends.'], whole)).toEqual([]);
  });

  it('shows of a longer one what the answer leaves out, without the halves', () => {
    const pieces = [
      `${LONG}It is mango-`,
      `Wq88`,
      `21k. ${LONG}And heron-`,
      `Zt5530p. ${LONG}End.`,
    ];
    const whole = `${LONG.slice(0, 1_000)}${mark(9_000)}End.`;
    const long = LONG.trim();
    expect(stepsOf(pieces, whole)).toEqual([`${long} It is`, `${long} And`, `${long} End.`]);
    // Nothing is missing where it was cut between two words.
    const between = [`${LONG}It is `, `here. ${LONG}End.`];
    expect(stepsOf(between, whole)).toEqual([`${long} It is`, `here. ${long} End.`]);
  });
});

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

  it('name the commits that were made in them', () => {
    const marks = (command: string, printed: string) =>
      way((b) => [b.turnStarted('Commit it'), b.command('c1', command, printed, { exitCode: 0 })])
        ?.entries.flatMap((one) => (one.is === 'step' ? wordsIn('UTC').seen(one) : []))
        .map(({ text }) => text);
    const [loud, quiet] = ['git commit -m a && git commit -m b', 'git commit -qm a'];
    expect(marks(loud, '[main 0a1b2c3] a\n[main 4d5e6f7] b')).toEqual([
      'commit 0a1b2c3 and 1 more',
    ]);
    expect(marks(`${quiet} && ${quiet}`, '')).toEqual(['2 commits']);
    expect(marks(quiet, '')).toEqual(['commit']);
  });

  it('are found by a step, because a run and a file know nothing else', () => {
    const { state, around } = sessionFrom(tell);
    const found = ['c2', 'x'].map((step) => requestOfStep(state, around, step)?.id);
    expect(found).toEqual(['p2', undefined]);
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

    // One without a step started nothing, because all that it starts is recorded on its own when it
    // ends. Of one that never came back, or left a process running, it is not known.
    const alone = (excerpt?: string) => {
      const { way, facts } = sessionFrom((b) => [
        b.turnStarted('Run the tests'),
        run(b),
        b.toolCalled('call-3', 'exec', { kind: 'other', summary: 'code cell' }),
        excerpt ? b.toolCompleted('call-3', 'exec', { kind: 'generic', excerpt }) : [],
        b.turnEnded('Two fail.'),
      ]).page;
      return [way.steps, facts.after[0]?.wrote];
    };
    const unknown = [expect.objectContaining({ what: 'exec', tool: true })];
    expect(alone('{"exit_code":0,"output":""}')).toEqual([2, []]);
    expect(alone()).toEqual([2, unknown]);
    expect(alone('Process running with session ID 3')).toEqual([2, unknown]);
  });

  it('have a script in which nothing ran while another agent was at work beside it', () => {
    const { state, events, page } = sessionFrom((b) => [
      b.turnStarted('List them'),
      b.subagentStarted('h1', 'Explore', 'List them'),
      b.toolCalled('call-1', 'exec', { kind: 'other', summary: 'code cell' }),
      b.command('c1', 'ls', 'x', { exitCode: 0 }).map((one) => ({ ...one, agentId: 'h1' })),
      b.toolCompleted('call-1', 'exec', { kind: 'generic', excerpt: 'done' }),
    ]);
    const entries = wayOf(state, events, 'p1')?.entries;
    expect(entries).toMatchObject([{ is: 'helper', steps: [{ id: 'c1' }] }, { id: 'call-1' }]);
    expect(page.way.steps).toBe(2);
  });

  it('name as many files as the record of a command counts, listed or not', () => {
    const file = { path: '/repo/app/a.ts', change: 'update' as const, applied: true };
    const changed = { files: [{ ...file, linesAdded: 1, linesRemoved: 1 }], more: 3 };
    const step = onlyStep((b) => [
      b.turnStarted('Generate them'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm run generate' }),
      b.toolCompleted('c1', 'Bash', {
        kind: 'command',
        exit: { code: 0, observation: 'explicit' },
        outputExcerpt: '',
        outputChars: 0,
        truncated: false,
        changed,
      }),
    ]);
    expect(step?.files).toBe(4);
  });

  it('do not repeat a report that was written down in pieces when the request ended', () => {
    const { state, events } = sessionFrom((b) => {
      const start = b.turnStarted('Add a limit');
      const early = b.message('The limit is 10 MB.');
      const pieces = ['The limit is 10 MB.', 'All tests pass.', 'One more word.'].map((one) =>
        b.message(one),
      );
      const end = b.turnEnded('The limit is 10 MB.\n\nAll tests pass.');
      return [start, early, pieces.map((one) => ({ ...one, ts: end.ts })), end];
    });
    // What the agent said before the end stays, with whatever words, and what the report has not.
    expect(wayOf(state, events, 'p1')?.entries).toMatchObject([
      { text: 'The limit is 10 MB.' },
      { text: 'One more word.' },
    ]);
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

describe('a report that two versions of Salidium stored', () => {
  const told = (one: string, other: string) =>
    way((b) => [b.turnStarted('Look'), b.message(one), b.turnEnded(other)])?.entries;

  it('is one, whatever the numbers of what was cut out of it and the place of its hole', () => {
    const long = 'The sum is right again. '.repeat(20);
    expect(told('The key is [SECRET#1].', 'The key is [SECRET#2].')).toEqual([]);
    expect(told(`${long}${mark(40)}Good.`, `${long}Goo${mark(37)}Good.`)).toEqual([]);
    expect(told(`${long}${mark(40)}Good.`, `${long}${mark(40)}Not good.`)).toHaveLength(1);
  });
});

describe('how a step ended', () => {
  it('is what is recorded about it', () => {
    type More = Partial<Pick<StoredEventOf<'tool.failed'>, 'maybeRefused' | 'byHook' | 'exit'>>;
    const failed = (cause: ToolFailureCause, more: More = {}) =>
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
          ...more,
          interrupted: false,
          turnId: 'p1',
        }),
      ])?.how;
    expect([failed('rejected'), failed('denied'), failed('error')]).toEqual([
      'refused',
      'refused',
      'failed',
    ]);
    const codes = [undefined, 137, 3].map((code) =>
      failed('interrupted', code ? { exit: { code, observation: 'explicit' } } : {}),
    );
    expect(codes).toEqual(['interrupted', 'interrupted', 'failed']);
    expect(failed('denied', { byHook: true })).toBe('blocked');
    expect(failed('interrupted', { maybeRefused: true })).toBe('maybe-refused');
    const open = onlyStep((b) => [
      b.turnStarted('x'),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm run dev' }),
    ]);
    expect(open).toMatchObject({ how: 'open', runs: [] });
    expect(open?.end).toBeUndefined();
  });
});

describe('a patch that Codex refused in a script', () => {
  const NO = 'Script error:\napply_patch verification failed: Failed to find expected lines';
  const edit = (b: EventBuilder, id: string) =>
    b.toolCalled(id, 'apply_patch', { kind: 'fileEdit', path: 'src/a.ts' }, `Edit ${id}`);
  const by = (agentId: string, event: StoredEvent) => ({ ...event, agentId }) as StoredEvent;
  const steps = (tell: Tell) =>
    stepsIn(way((b) => [b.turnStarted('Edit it'), ...tell(b)])?.entries).map((step) => [
      step.id,
      step.how,
    ]);
  const script = (b: EventBuilder, inside: Tell, excerpt = NO, isError = true) => [
    b.toolCalled('s', 'exec', { kind: 'other', summary: 'code cell' }, 'Code cell'),
    ...inside(b),
    b.toolCompleted('s', 'exec', { kind: 'generic', excerpt }, isError),
  ];

  it('was not applied where a hook tells of it, and nothing else is said of any other', () => {
    expect(
      steps((b) => [
        edit(b, 'before'),
        ...script(b, () => [
          b.toolCalled('left', 'Bash', { kind: 'command', command: 'npm run dev' }),
          edit(b, 'refused'),
          ...b.edit('made', '/repo/app/src/b.ts', 1, 1),
        ]),
        edit(b, 'after'),
      ]),
    ).toEqual([
      ['before', 'open'],
      ['left', 'open'],
      ['refused', 'not-applied'],
      ['made', 'done'],
      ['after', 'open'],
    ]);
    expect(steps((b) => script(b, () => [edit(b, 'open')], 'Script completed', false))).toEqual([
      ['open', 'open'],
    ]);
    const { state, events } = sessionFrom((b) => [
      b.turnStarted('Edit it'),
      b.subagentStarted('h1', 'default', 'Help'),
      ...script(b, () => [by('h1', edit(b, 'of-helper'))]),
    ]);
    const helper = helperIn(wayOf(state, events, 'p1'));
    expect(helper?.steps).toMatchObject([{ id: 'of-helper', how: 'open' }]);
  });

  it('is told by its script where no hook tells of it, also when something else ran there', () => {
    const inside = (b: EventBuilder) => b.command('ran', 'cat src/a.ts', 'a');
    expect(steps((b) => script(b, inside))).toEqual([
      ['s', 'failed'],
      ['ran', 'done'],
    ]);
    // The script can go on after it.
    expect(steps((b) => script(b, inside, NO, false))[0]).toEqual(['s', 'failed']);
  });

  it('is looked for in the script that ran then, also when a shorter one ran beside it', () => {
    const shorter = (b: EventBuilder) => [
      b.toolCalled('t', 'exec', { kind: 'other', summary: 'code cell' }, 'Code cell'),
      b.toolCompleted('t', 'exec', { kind: 'generic', excerpt: 'done' }),
    ];
    expect(steps((b) => script(b, () => [...shorter(b), edit(b, 'refused')]))).toEqual([
      ['t', 'done'],
      ['refused', 'not-applied'],
    ]);
  });

  it('takes no more time for each of them when there are many', () => {
    const timeOf = (n: number) => {
      const { state, events } = sessionFrom((b) => [
        b.turnStarted('Edit it'),
        ...Array.from({ length: n }, (_, i) => [
          b.toolCalled(`s${i}`, 'exec', { kind: 'other', summary: 'code cell' }, 'Code cell'),
          edit(b, `e${i}`),
          b.toolCompleted(`s${i}`, 'exec', { kind: 'generic', excerpt: NO }, true),
        ]).flat(),
      ]);
      const told = toldIn(events);
      const times = [0, 1, 2].map(() => {
        const from = process.cpuUsage();
        wayWith(state, events, told, 'p1', { step: `e${n - 1}` });
        const { user, system } = process.cpuUsage(from);
        return user + system;
      });
      return Math.min(...times);
    };
    timeOf(500);
    expect(timeOf(4000) / timeOf(1000)).toBeLessThan(9);
  });
});

describe('a command that the person ran', () => {
  const say = wordsIn('UTC');
  const byPerson = (event: StoredEvent) => ({ ...event, byPerson: true }) as StoredEvent;
  const typed = (b: EventBuilder) =>
    b.command('c1', 'npx vitest run', FAILED, { observation: 'unknown' }).map(byPerson);

  it('is a step and a run of theirs, and nobody knows its exit code', () => {
    const { state, events, page, row } = sessionFrom((b) => [
      b.turnStarted('!npx vitest run'),
      ...typed(b),
      b.turnEnded('Two tests fail.'),
    ]);
    const [step] = stepsIn(wayOf(state, events, 'p1')?.entries);
    expect(step).toMatchObject({ how: 'unknown', runs: [{ end: 'failed' }] });
    expect(step && say.seen(step).map(({ text }) => text)).toEqual([
      'run by you',
      '9\u00a0passed',
      '2\u00a0failed',
    ]);
    // The step says it for all that ran in it.
    expect(step?.runs[0]).not.toHaveProperty('byPerson');
    const [run] = page.facts.runs;
    expect(run && say.notes(page, run)).toEqual(['You ran this, not the agent.']);
    expect(say.fact(row, page.last ?? '')).toBe('9\u00a0passed, 2\u00a0failed (run by you)');
  });

  it('leaves the request before it as it was, when the agent was not asked about it', () => {
    const { page } = sessionFrom((b) => [
      b.turnStarted('Fix the tests'),
      b.turnEnded('They are fixed.'),
      ...typed(b),
    ]);
    expect(page.state).toBe('answered');
    expect(page.turns).toMatchObject([{ answer: { text: 'They are fixed.' }, did: { steps: 1 } }]);
    expect(page.turns[0]).not.toHaveProperty('end');
  });

  it('is no request without words when it was the first thing in a session', () => {
    const { state, events, page } = sessionFrom((b) => [
      ...typed(b),
      b.turnStarted('Why do they fail?'),
      b.turnEnded('Because of the date.'),
    ]);
    expect(page.turns).toMatchObject([{ n: 1, asked: { text: 'Why do they fail?' } }]);
    expect(page.turns[0]?.did).toMatchObject({ steps: 1, runs: [{ end: 'failed' }] });
    expect(stepsIn(wayOf(state, events, 'p1')?.entries)).toMatchObject([{ id: 'c1' }]);
  });

  it('is nothing that the agent did while its own command runs, or its script', () => {
    const works: Tell = (b) => [
      b.turnStarted('Start it'),
      b.toolCalled('own', 'Bash', { kind: 'command', command: 'npm start' }),
      ...['c1', 'c2'].flatMap((id) => b.command(id, 'ls', 'x').map(byPerson)),
    ];
    const { page } = sessionFrom(works, {}, Date.parse('2026-08-16T10:31:00.000Z'));
    expect(page.now).toMatchObject({ command: 'npm start' });
    const script = sessionFrom((b) => [
      b.turnStarted('Look'),
      b.toolCalled('call-1', 'exec', { kind: 'other', summary: 'code cell' }),
      ...typed(b),
      b.toolCompleted('call-1', 'exec', { kind: 'generic', excerpt: 'done' }),
    ]);
    const { entries } = wayOf(script.state, script.events, 'p1') ?? {};
    expect(stepsIn(entries).map(({ id }) => id)).toEqual(['call-1', 'c1']);
  });
});

describe('what a step printed', () => {
  const printing = (output: string, command = 'ls') =>
    sessionFrom((b) => [b.turnStarted('x'), b.command('c1', command, output, { exitCode: 0 })]);

  const listed = (output: string) => {
    const { state, events } = printing(output);
    const [step] = stepsIn(wayOf(state, events, 'p1')?.entries);
    return { listed: step?.printed, whole: wholeStep(state, events, 'c1')?.printed };
  };

  it('has its beginning and its end in the list, and is whole for one step', () => {
    const [start, end] = ['a'.repeat(3_000), `${'z'.repeat(979)}\n      1 failed (12)\n`];
    const output = `${start}${'m'.repeat(92)}${end}`;
    expect(listed(output)).toEqual({
      listed: { text: start + end, of: output.length, gap: { at: 3_000, n: 92 }, left: 92 },
      whole: { text: output, of: output.length },
    });
    const { state, events } = printing('x');
    expect(wholeStep(state, events, 'c9')).toBeUndefined();
  });

  it('has the hole of its record as a number', () => {
    const short = { text: 'onetwo', of: 1_006, gap: { at: 3, n: 1_000 } };
    expect(listed(`one${mark(1_000)}two`)).toEqual({ listed: short, whole: short });
  });

  it('counts what the record lacks beside what comes on a press', () => {
    const long = listed(`${'a'.repeat(6_000)}${mark(9_000)}${'z'.repeat(6_000)}`);
    expect(long.listed).toEqual({
      text: 'a'.repeat(3_000) + 'z'.repeat(1_000),
      of: 21_000,
      gap: { at: 3_000, n: 17_000 },
      left: 8_000,
    });
    expect(long.whole).toMatchObject({ of: 21_000, gap: { at: 6_000, n: 9_000 } });
    // A hole near the beginning or the end takes no words from its other side.
    const early = listed(`${'a'.repeat(10)}${mark(9_000)}${'z'.repeat(6_000)}`).listed;
    expect(early).toMatchObject({
      text: 'a'.repeat(10) + 'z'.repeat(1_000),
      gap: { at: 10, n: 14_000 },
      left: 5_000,
    });
    const late = listed(`${'a'.repeat(6_000)}${mark(9_000)}${'z'.repeat(10)}`).listed;
    expect(late).toMatchObject({
      text: 'a'.repeat(3_000) + 'z'.repeat(10),
      gap: { at: 3_000, n: 12_000 },
      left: 3_000,
    });
  });

  it('says how many are missing when its event is not stored, and promises none of them', () => {
    const only = (tell: Tell) => {
      const { state, events } = sessionFrom((b) => [b.turnStarted('x'), ...tell(b)]);
      const rest = events.filter(({ kind }) => !/^tool\.(?:completed|failed)$/.test(kind));
      const [step] = stepsIn(wayOf(state, rest, 'p1')?.entries);
      expect(step && wholeStep(state, rest, step.id)?.printed).toEqual(step?.printed);
      return step;
    };
    const long = 'a'.repeat(5_000);
    for (const exitCode of [0, 1]) {
      const step = only((b) => [b.command('c1', 'ls', long, { exitCode })]);
      const gap = { at: 239, n: 4_761 };
      expect(step?.printed).toEqual({ text: long.slice(0, 239), of: 5_000, gap });
      expect(step && wordsIn('UTC').printed(step)).toBe('the first 239 of 5,000 characters');
    }
    // How long the message of a tool was is not known then.
    const failed = only((b) => [
      b.toolCalled('e1', 'Edit', { kind: 'fileEdit', path: '/repo/app/a.ts' }),
      b.toolFailed('e1', 'Edit', long),
    ]);
    expect(failed?.printed).toMatchObject({ of: 399, gap: { at: 399, n: 0 } });
    // A short one is whole in the state too, also when it ends with that sign itself.
    for (const text of ['ok', 'Working…']) {
      const short = only((b) => [b.command('c1', 'ls', text, { exitCode: 0 })]);
      expect(short?.printed).toEqual({ text, of: text.length });
    }
  });

  it('is cut between whole signs', () => {
    const pair = String.fromCodePoint(0x1f642);
    const { text = '', gap, left } = listed(`a${pair.repeat(3_000)}b`).listed ?? {};
    expect([text.length, gap, left]).toEqual([3_998, { at: 2_999, n: 2_004 }, 2_004]);
    expect(text).toBe(`a${pair.repeat(1_499)}${pair.repeat(499)}b`);
  });

  it('is said to be withheld, and the mark of Salidium stands nowhere', () => {
    const { state, events } = printing(SUPPRESSED, `echo ${SUPPRESSED} >> .env && cat .env`);
    const found = wayOf(state, events, 'p1');
    expect(stepsIn(found?.entries)).toMatchObject([
      { command: 'echo … >> .env && cat .env', printed: { text: '', withheld: true } },
    ]);
    expect(JSON.stringify([found, wholeStep(state, events, 'c1')])).not.toContain(SUPPRESSED);
  });

  it('is what one of two records holds when the other one was withheld', () => {
    const twice = (...outputs: string[]) => {
      const { state, events } = sessionFrom((b) => [
        b.turnStarted('x'),
        outputs.flatMap((output, at) =>
          b
            .command('c1', 'cat a.txt', output, { exitCode: 0 })
            .slice(at ? 1 : 0)
            .map((one) => ({ ...one, id: `${one.id}:${at}` })),
        ),
      ]);
      return stepsIn(wayOf(state, events, 'p1')?.entries)[0]?.printed?.text;
    };
    expect(twice(SUPPRESSED, 'ok')).toBe('ok');
    expect(twice('A text that is longer than that mark.'.repeat(3), SUPPRESSED)).toMatch(/^A text/);
    expect([twice('ab', 'abc'), twice('abc', 'ab')]).toEqual(['abc', 'abc']);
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

  it('is cut short when all together are too long, and each keeps its beginning and its end', () => {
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

it('has the answer of the person behind a question, and nothing else that came back of it', () => {
  const asked = (excerpt?: string) =>
    onlyStep((b) => [
      b.turnStarted('Show prices'),
      b.toolCalled(
        'q1',
        'AskUserQuestion',
        { kind: 'question', questions: ['Cents?'] },
        'Ask: Cents?',
      ),
      b.toolCompleted('q1', 'AskUserQuestion', { kind: 'generic', excerpt }),
    ])?.name;
  expect(asked('Your answer: Euros')).toBe('Ask: Cents? Your answer: Euros');
  expect(asked('Your questions have been answered: "Cents?"="Euros".')).toBe('Ask: Cents?');
  expect(asked()).toBe('Ask: Cents?');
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

  it('has its kind beside what it was asked, when the program gives one', () => {
    const line = (agentType?: string, description?: string) => {
      const start = { id: 'h1:start', kind: 'subagent.started', subagentId: 'h1' } as const;
      const found = way((b) => [
        b.turnStarted('Look for it'),
        b.raw({ ...start, agentType, description }),
      ]);
      const helper = helperIn(found);
      return helper && wordsIn('UTC').helper(helper);
    };
    expect(line('Explore', 'Find every caller')).toBe('Subagent (Explore): Find every caller');
    expect(line('Explore')).toBe('Subagent (Explore)');
    expect(line(undefined, 'Find every caller')).toBe('Subagent: Find every caller');
    expect(line('', '')).toBe('Subagent');
    // The name of one that the person wrote can be anything.
    expect(line(`my\nown ${'agent '.repeat(20)}`)).toMatch(/^Subagent \(my ⏎ own (?:agent ?)+…\)$/);
  });

  it('stands at the request of its steps alone when its start is read last and names none', () => {
    const { state, events } = sessionFrom((b) => [
      b.turnStarted('Check the ports'),
      ...inside(b, 's0'),
      b.turnEnded('Checked.'),
      b.turnStarted('Thanks'),
      { ...b.subagentStarted('h1', 'Explore', 'List them'), turnId: undefined },
    ]);
    const at = (request: string) => wayOf(state, events, request)?.entries.length;
    expect([at('p1'), at('p2')]).toEqual([1, 0]);
  });

  it('has its last words as its report, and not the longest thing that it said', () => {
    const found = way((b) => [
      b.turnStarted('Look for it'),
      b.subagentStarted('h1', 'Explore', 'Look for it'),
      { ...b.message(`I look at all of it. ${'And at more. '.repeat(20)}`), agentId: 'h1' },
      { ...b.message('Two files hold it.'), agentId: 'h1' },
      b.subagentEnded('h1', 'Two files hold it.'),
    ]);
    expect(helperIn(found)?.report).toMatchObject({ text: 'Two files hold it.' });
  });

  it.each([
    ['is shorter', `${report} It took long.`, report],
    ['begins with a mark', `## Ports\n\n${report}`, `## Ports\n\n${report} All of them.`],
  ])('has its newest report when that one %s and begins like the first', (_, first, second) => {
    const again: Tell = (b) => [
      ...helping(1, first)(b),
      { ...b.message(second), agentId: 'h1' },
      { ...b.subagentEnded('h1', second), id: 'end2' },
    ];
    expect(helperIn(way(again))?.report).toEqual({ text: second });
  });

  describe('that got more than one task', () => {
    const begins = (b: EventBuilder, n = 0) =>
      b.raw({
        id: `subagent:h1:start${n ? `:c${n}` : ''}`,
        kind: 'subagent.started',
        subagentId: 'h1',
      });
    const over = (b: EventBuilder, lastMessage?: string) => {
      const end = b.subagentEnded('h1', lastMessage);
      return { ...end, id: `${end.id}:${end.seq}` };
    };
    const byHook = (one: StoredEvent): StoredEvent => ({
      ...one,
      id: `${one.id}:hook`,
      source: { ...one.source, channel: 'hook' },
    });
    const next = (b: EventBuilder) => [b.turnEnded('It goes on.'), b.turnStarted('Go on')];
    /** Its report in each request, or whether it has none there or is not there at all. */
    const reports = (tell: Tell) => {
      const { state, events } = sessionFrom((b) => [b.turnStarted('Look'), ...tell(b)]);
      return state.turns.map(({ id }) => {
        const helper = helperIn(wayOf(state, events, id));
        return helper ? (helper.report?.text ?? 'no report') : 'not there';
      });
    };

    const headingsAndNumber =
      (...last: Array<(b: EventBuilder) => StoredEvent>): Tell =>
      (b) => [
        ...[begins(b), ...inside(b, 's0'), ...next(b)],
        ...[over(b, 'Three headings.'), begins(b, 1), ...inside(b, 's1'), ...next(b)],
        ...next(b),
        ...[...inside(b, 's2'), ...last.map((tell) => tell(b))],
      ];

    it('has in each request the report of the task that its steps there belong to', () => {
      const all = headingsAndNumber((b) => over(b, 'Four plants.'));
      const [headings, number] = ['Three headings.', 'Four plants.'];
      expect(reports(all)).toEqual([headings, number, 'not there', number]);
    });

    it('has no report of a task that is not over, or that ended without words', () => {
      const none = ['Three headings.', 'no report', 'not there', 'no report'];
      expect(reports(headingsAndNumber())).toEqual(none);
      expect(reports(headingsAndNumber((b) => over(b)))).toEqual(none);
    });

    it('has the report of its last step when it got both tasks in one request', () => {
      const one =
        (...second: string[]): Tell =>
        (b) => [
          ...[begins(b), ...inside(b, 's0'), over(b, 'First.'), begins(b, 1)],
          ...[...second.flatMap((id) => inside(b, id)), over(b, 'Second.')],
        ];
      expect(reports(one('s1'))).toEqual(['Second.']);
      expect(reports(one())).toEqual(['First.']);
    });

    it('has the report of the task that began last in a request without a step', () => {
      expect(
        reports((b) => [
          ...[begins(b), over(b, 'First.'), begins(b, 1), ...next(b)],
          ...[over(b, 'Second.'), ...next(b)],
        ]),
      ).toEqual(['Second.', 'Second.', 'not there']);
    });

    it.each([
      ['are the same', 'Done.', 'Done.'],
      ['begin alike', `${report} One.`, `${report} Two.`],
      ['are one inside the other', report, `## Ports\n\n${report}`],
    ])('has each of two reports that %s', (_, first, second) => {
      const told = reports((b) => [
        ...[begins(b), ...inside(b, 's0'), { ...b.message(first), agentId: 'h1' }, over(b, first)],
        ...[...next(b), begins(b, 1), ...inside(b, 's1')],
        ...[{ ...b.message(second), agentId: 'h1' }, over(b, second), ...next(b)],
        ...[begins(b, 2), ...inside(b, 's2')],
      ]);
      expect(told).toEqual([first, second, 'no report']);
    });

    it('has one task when a hook sent it back to its work', () => {
      expect(
        reports((b) => [
          ...[begins(b), ...inside(b, 's0'), byHook(over(b, 'Not yet.')), ...next(b)],
          ...[...inside(b, 's1'), byHook(over(b, 'All of it.'))],
        ]),
      ).toEqual(['All of it.', 'All of it.']);
    });

    // Codex tells nowhere that it was sent on.
    it('has the next task behind a report when nobody tells that it was sent on', () => {
      const tell =
        (...last: Array<(b: EventBuilder) => StoredEvent>): Tell =>
        (b) => [
          ...[begins(b), ...inside(b, 's0'), byHook(over(b, 'First.')), over(b)],
          ...[over(b, 'First.'), ...next(b), ...inside(b, 's1'), ...last.map((one) => one(b))],
        ];
      expect(reports(tell())).toEqual(['First.', 'no report']);
      expect(reports(tell((b) => over(b, 'Second.')))).toEqual(['First.', 'Second.']);
    });

    it('has a report that stands far behind the request, read by the number of its entry', () => {
      const { state, events } = sessionFrom((b) => [
        ...[b.turnStarted('Look'), begins(b), ...inside(b, 's0'), ...next(b)],
        ...Array.from({ length: 12 }, (_, n) => [
          ...[over(b, `${report} ${n}.`), ...next(b), begins(b, n + 1), ...inside(b, `n${n}`)],
        ]).flat(),
      ]);
      const near = events.filter(({ turnId }) => turnId === 'p1');
      const read: number[] = [];
      const found = wayWith(state, near, toldIn(events), 'p1', {}, (seq) => {
        read.push(seq);
        return events.filter((one) => one.seq === seq);
      });
      expect(helperIn(found)?.report).toEqual({ text: `${report} 0.` });
      expect(read).toHaveLength(1);
    });

    const atIso = (s: number) =>
      new Date(Date.parse('2026-08-16T10:31:00.000Z') + s * 1000).toISOString();
    const hookAt = (one: StoredEvent, s: number): StoredEvent => ({
      ...one,
      id: `${one.id}:h:${s}`,
      ts: atIso(s),
      tsSource: 'ingest',
      source: { ...one.source, channel: 'hook' },
    });
    const recAt = (one: StoredEvent, s: number): StoredEvent => ({
      ...one,
      id: `${one.id}:r:${s}`,
      ts: atIso(s),
    });

    it('keeps the report of a single-task helper when a hook step arrives just after its end', () => {
      // Claude Code shape: record end at 4.02s right after hook end at 4.0s, late PreToolUse at 4.1s.
      expect(
        reports((b) => [
          hookAt(begins(b), 0.6),
          hookAt(over(b, 'One.'), 4),
          recAt(over(b, 'One.'), 4.02),
          hookAt(
            { ...b.toolCalled('s1', 'Read', { kind: 'fileRead', path: '/a' }), agentId: 'h1' },
            4.1,
          ),
          hookAt(
            {
              ...b.toolCompleted('s1', 'Read', { kind: 'generic', excerpt: 'ok' }),
              agentId: 'h1',
            },
            4.2,
          ),
        ]),
      ).toEqual(['One.']);
      // Codex older-helper shape: wait record end at 5.0s after late PreToolUse at 4.1s.
      expect(
        reports((b) => [
          recAt(begins(b), 1),
          hookAt(begins(b), 1.05),
          hookAt(over(b, 'One.'), 4),
          hookAt(
            { ...b.toolCalled('s1', 'Read', { kind: 'fileRead', path: '/a' }), agentId: 'h1' },
            4.1,
          ),
          recAt(over(b, 'One.'), 5),
        ]),
      ).toEqual(['One.']);
    });

    it('keeps the report of the second task when a hook step arrives just after its end', () => {
      expect(
        reports((b) => [
          hookAt(begins(b), 1),
          hookAt(over(b, 'First.'), 4),
          recAt(over(b, 'First.'), 4.02),
          recAt(b.turnEnded('Done 1.'), 5),
          recAt(b.turnStarted('Next'), 20),
          hookAt(begins(b, 1), 21),
          hookAt(over(b, 'Second.'), 24),
          recAt(over(b, 'Second.'), 24.02),
          hookAt(
            { ...b.toolCalled('s2', 'Read', { kind: 'fileRead', path: '/b' }), agentId: 'h1' },
            24.1,
          ),
        ]),
      ).toEqual(['First.', 'Second.']);
    });

    it('shows no report for an active hooks-only step in a later request after a missing start', () => {
      expect(
        reports((b) => [
          hookAt(begins(b), 1),
          hookAt(
            { ...b.toolCalled('s1', 'Read', { kind: 'fileRead', path: '/a' }), agentId: 'h1' },
            2,
          ),
          hookAt(over(b, 'First.'), 4),
          hookAt(b.turnEnded('Done 1.'), 6),
          hookAt(b.turnStarted('Next'), 20),
          hookAt(
            { ...b.toolCalled('s2', 'Read', { kind: 'fileRead', path: '/b' }), agentId: 'h1' },
            22,
          ),
        ]),
      ).toEqual(['First.', 'no report']);
    });

    it('shows no report when the final task stays open after a hook end in the same request', () => {
      expect(
        reports((b) => [
          hookAt(begins(b), 1),
          hookAt(over(b, 'First.'), 4),
          hookAt(b.turnEnded('Done 1.'), 6),
          hookAt(b.turnStarted('Next'), 20),
          hookAt(begins(b, 1), 21),
          hookAt(over(b, 'Not yet.'), 24),
          hookAt(
            { ...b.toolCalled('s2', 'Read', { kind: 'fileRead', path: '/b' }), agentId: 'h1' },
            35,
          ),
        ]),
      ).toEqual(['First.', 'no report']);
    });

    it('falls back to lane lastMessage for a single-task helper without a round report', () => {
      const { state, events } = sessionFrom((b) => [
        b.turnStarted('Look'),
        begins(b),
        ...inside(b, 's0'),
        over(b, 'State report.'),
      ]);
      const lane = state.subagents.h1;
      expect(lane).toBeDefined();
      if (!lane?.rounds[0]) return;
      lane.rounds[0].report = undefined;
      if (lane.rounds[0].end) delete lane.rounds[0].end.words;
      expect(helperIn(wayOf(state, events, 'p1'))?.report).toEqual({ text: 'State report.' });
    });

    it('prefers own message from the same task and ignores longer ones from later tasks', () => {
      const shared = 'Checked every file in detail. '.repeat(26);
      const cut = keptReport(shared);
      const task1Long = `${shared}First task ending.`;
      const task2Long = `${shared}Second task ending much longer.`;
      const { state, events } = sessionFrom((b) => [
        ...[b.turnStarted('Look'), begins(b), ...inside(b, 's0')],
        ...[{ ...b.message(task1Long), agentId: 'h1' }, ...next(b)],
        ...[over(b, cut), begins(b, 1), ...inside(b, 's1')],
        ...[{ ...b.message(task2Long), agentId: 'h1' }, over(b, cut)],
      ]);
      const seen = events.filter(({ kind, turnId }) => kind === 'agent.message' || turnId === 'p1');
      const found = wayWith(state, seen, toldIn(events), 'p1', {}, () => []);
      expect(helperIn(found)?.report).toEqual({ text: task1Long });
    });

    it('keeps stored round words when the referenced report entry cannot be read', () => {
      const { state, events } = sessionFrom((b) => [
        ...[b.turnStarted('Look'), begins(b), ...inside(b, 's0'), ...next(b)],
        ...[over(b, 'Kept words.'), begins(b, 1), ...inside(b, 's1'), over(b, 'Second.')],
      ]);
      const near = events.filter(({ turnId }) => turnId === 'p1');
      const found = wayWith(state, near, toldIn(events), 'p1', {}, () => []);
      expect(helperIn(found)?.report).toEqual({ text: 'Kept words.' });
    });

    it('reads a report recorded on a subagent tool result', () => {
      const full = 'Returned from the first subagent call with every detail. '.repeat(14).trim();
      const { state, events } = sessionFrom((b) => [
        b.turnStarted('Look'),
        b.toolCalled('c1', 'Agent', { kind: 'subagent', description: 'First' }),
        begins(b),
        ...inside(b, 's0'),
        b.toolCompleted('c1', 'Agent', {
          kind: 'subagent',
          agentId: 'h1',
          status: 'completed',
          summaryExcerpt: full,
        }),
        ...next(b),
        b.toolCalled('c2', 'Agent', { kind: 'subagent', description: 'Second' }),
        begins(b, 1),
        ...inside(b, 's1'),
        b.toolCompleted('c2', 'Agent', {
          kind: 'subagent',
          agentId: 'h1',
          status: 'completed',
          summaryExcerpt: 'Second.',
        }),
      ]);
      const near = events.filter(({ turnId }) => turnId === 'p1');
      const found = wayWith(state, near, toldIn(events), 'p1', {}, (seq) =>
        events.filter((one) => one.seq === seq),
      );
      expect(helperIn(found)?.report).toEqual({ text: full });
    });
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

describe('a session without a step', () => {
  const say = wordsIn('UTC');
  const heading = (tell: Tell) => {
    const { page } = sessionFrom(tell);
    expect(page.way.steps).toBe(0);
    return [say.way(page), say.whose(page)];
  };

  it('has an activity when other agents reported, because their words stand nowhere else', () => {
    const report = 'Three ports are open.';
    const tell: Tell = (b) => [
      b.turnStarted('Check the ports'),
      b.toolCalled('t1', 'Task', { kind: 'subagent', description: 'List them' }),
      b.subagentStarted('h1', 'Explore', 'List them'),
      b.subagentEnded('h1', report),
      b.toolCompleted('t1', 'Task', { kind: 'subagent', status: 'completed', agentId: 'h1' }),
      b.turnEnded('Three of them.'),
    ];
    expect(heading(tell)).toEqual([
      '1 subagent',
      'Comments and the reports of subagents are the agents’ own words.',
    ]);
    // The start of one can be missing, as in a session that was read from its middle on.
    const late: Tell = (b) => [b.turnStarted('Check the ports'), b.subagentEnded('h1', report)];
    expect(heading(late)[0]).toBe('1 subagent');
    for (const one of [tell, late])
      expect(helperIn(way(one))).toMatchObject({ report: { text: report }, steps: [] });
  });

  it('has an activity when the agent said something before its answer', () => {
    const answer = `It is done. ${'And here is why. '.repeat(30)}`.trim();
    const tell: Tell = (b) => [
      b.turnStarted('Explain it'),
      b.message('I think about it first.'),
      b.message(answer),
      b.turnEnded(answer),
    ];
    expect(heading(tell)).toEqual(['comments of the agent', 'Comments are the agent’s own words.']);
    expect(way(tell)?.entries).toMatchObject([{ is: 'said', text: 'I think about it first.' }]);
  });

  it('has none when all that the agent said stands at the top already', () => {
    const answer = `It is done. ${'And here is why. '.repeat(30)}`.trim();
    const tells: Tell[] = [
      (b) => [b.turnStarted('Explain it'), b.message(answer), b.turnEnded(answer)],
      (b) => [b.turnStarted('Explain it'), b.message('OK'), b.turnEnded('OK')],
      // A long account is written down in pieces at the moment of its end.
      (b) => {
        const [piece, end] = [b.message(answer.slice(0, 300)), b.turnEnded(answer)];
        return [b.turnStarted('Explain it'), { ...piece, ts: end.ts }, end];
      },
      // It was stopped, and its last message stands there instead of an answer.
      (b) => [b.turnStarted('Explain it'), b.message('I think about it.')],
      (b) => [b.turnStarted('Explain it')],
    ];
    for (const tell of tells) expect(heading(tell)).toEqual([undefined, undefined]);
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
