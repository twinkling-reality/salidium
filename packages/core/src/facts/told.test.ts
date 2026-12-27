import { describe, expect, it } from 'vitest';
import { SUPPRESSED, UNTOLD } from '../redaction/sensitivePaths.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import {
  allPrinted,
  eventsOf,
  isCut,
  isWhole,
  isWithheld,
  lastPrinted,
  NO_TURN,
  outputOf,
  readable,
  toldIn,
  wentOn,
  wordsOf,
} from './told.ts';

const mark = (n: number) => `\n… [${n} chars omitted by Salidium] …\n`;

describe('recorded words', () => {
  it('have their hole as a number and not as a mark in the text', () => {
    expect(wordsOf(`Begin${mark(1_200)}end`, 'raw-1')).toEqual({
      text: 'Beginend',
      gap: { at: 5, n: 1_200, raw: 'raw-1' },
    });
    expect(wordsOf('Whole', 'raw-1')).toEqual({ text: 'Whole' });
  });
});

describe('a recorded command', () => {
  it('is whole when nothing was cut out of it, withheld or masked', () => {
    const texts = ['npm test', `npm${mark(9)}test`, 'npm te…', `echo ${SUPPRESSED} > .env`];
    expect(texts.map(isWhole)).toEqual([true, false, false, false]);
    expect(texts.map(isCut)).toEqual([false, true, true, false]);
    expect(isWhole('TOKEN=[SECRET#1] npm test')).toBe(false);
    expect(texts.map(readable)).toEqual(['npm test', 'npm … test', 'npm te…', 'echo … > .env']);
  });
});

describe('what was printed', () => {
  const colour = String.fromCharCode(27);

  it('has no colours, and not the line that the program of the agent puts over it', () => {
    expect(allPrinted(`Exit code 1\n${colour}[31m2 failed${colour}[39m`)).toEqual({
      text: '2 failed',
    });
    expect(allPrinted('The code 1 failed')).toEqual({ text: 'The code 1 failed' });
  });

  it('is read from its end back to the hole', () => {
    const text = `one\ntwo${mark(500)}three\nfour`;
    expect(lastPrinted(text, false)).toEqual({ text: 'three\nfour', tail: true });
    // Cut without a mark, it begins in the middle of a line.
    expect(lastPrinted('ne\ntwo\nthree', true)).toEqual({ text: 'two\nthree', tail: true });
    expect(lastPrinted('one\ntwo', false)).toEqual({ text: 'one\ntwo' });
    expect(lastPrinted(`one${mark(500)}`, false)).toEqual({ text: 'one' });
  });

  it('is not what the program of the agent writes when a command goes on in the background', () => {
    const printing = (outputExcerpt: string, background?: true) =>
      ({
        kind: 'command',
        exit: { observation: 'unknown' },
        outputExcerpt,
        outputChars: outputExcerpt.length,
        truncated: false,
        ...(background ? { background } : {}),
      }) as const;
    const moved =
      'Command did not complete within its 120s timeout and was moved to the background (ID: task1). Output is being written to: /tmp/task1.output.';
    const all = [
      printing('Command running in background with ID: b1. Output is being written to: /tmp/b1'),
      printing(moved, true),
      printing(`building...\n${moved}`, true),
      printing('building...', true),
      printing('3 files'),
      // Only the record can say that a command goes on. Its program can print the same words.
      printing(`log:\n${moved}`),
    ];
    expect(all.map(outputOf)).toEqual([
      undefined,
      undefined,
      'building...',
      'building...',
      '3 files',
      `log:\n${moved}`,
    ]);
    expect(all.map(wentOn)).toEqual([true, true, true, true, false, false]);
    expect(outputOf({ kind: 'fileRead', path: 'a.ts' })).toBeUndefined();
  });

  it('is not what stands there in the place of secrets', () => {
    expect([SUPPRESSED, `${SUPPRESSED}\n`, UNTOLD, 'x', undefined].map(isWithheld)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe('what the events tell beyond the state', () => {
  it('has every account with which the agent ended a turn, the first one first', () => {
    const b = new EventBuilder();
    const events = [b.turnStarted('Do it'), b.turnEnded('Done.'), b.turnEnded('The tests ended.')];
    expect(toldIn(events).ends?.get('p1')).toMatchObject([
      { text: 'Done.' },
      { text: 'The tests ended.' },
    ]);
    expect(toldIn(events.toReversed()).ends?.get('p1')?.[0]?.text).toBe('Done.');
  });

  it('takes one account that came in twice as one, as whole as it came', () => {
    const b = new EventBuilder();
    const long = `The limit is 10 MB. ${'It stops there. '.repeat(20)}`.trim();
    const told = toldIn([
      b.turnStarted('Do it'),
      b.turnEnded(long.slice(0, 100)),
      b.turnEnded(long.replaceAll(' ', '\n')),
      b.turnEnded(long.slice(0, 60)),
    ]);
    expect(told.ends?.get('p1')?.map(({ text }) => text.length)).toEqual([long.length]);
  });

  it('has it at the time of its last piece, whatever the hook says a little later', () => {
    const b = new EventBuilder();
    const [asked, first, last, hook] = [
      b.turnStarted('Do it'),
      ...['One.', 'One.\n\nTwo.', 'One.\n\nTwo.'].map((text) => b.turnEnded(text)),
    ];
    if (!asked || !first || !last || !hook) throw new Error('missing');
    for (const ends of [
      [first, last, hook],
      [first, hook, last],
      [hook, first, last],
    ])
      expect(toldIn([asked, ...ends]).ends?.get('p1')).toMatchObject([
        { text: 'One.\n\nTwo.', at: last.ts },
      ]);
  });

  it('takes an answer that was cut at its limit and its last part for one', () => {
    const b = new EventBuilder();
    const start = [b.turnStarted('Do it'), b.message('Cut in the mid'), b.message('dle. Done.')];
    const parts = start.slice(1).map(({ id }) => id);
    const ended = { kind: 'turn.ended', turnId: 'p1', outcome: 'completed' } as const;
    const lastMessage = `Cut in the mid${mark(90_000)}dle. Done.`;
    const whole = b.raw({ ...ended, id: 'whole', lastMessage, parts });
    const [part, again] = [b.turnEnded('dle. Done.'), b.turnEnded('Repaired too.')];
    for (const ends of [
      [whole, part, again],
      [part, whole, again],
      [again, part, whole],
    ])
      expect(toldIn([...start, ...ends]).ends?.get('p1')).toMatchObject([
        // Most of what is missing stands in the first part, which was as long as its limit.
        { text: 'Cut in the middle. Done.', gap: { at: 14, n: 90_000, raw: parts[0] } },
        { text: 'Repaired too.' },
      ]);
    // Without such a cut the same words at the end of an answer are an account of their own.
    const [first, second] = [b.turnEnded('I ran them. Done.'), b.turnEnded('Done.')];
    expect(toldIn([first, second]).ends?.get('p1')).toHaveLength(2);
  });

  it('knows by its last piece what a hook told, whatever stands at the cut', () => {
    const b = new EventBuilder();
    const start = [b.turnStarted('Do it'), b.message('It is mango-'), b.message('Wq8821k.')];
    const parts = start.slice(1).map(({ id }) => id);
    const ended = { kind: 'turn.ended', turnId: 'p1', outcome: 'completed' } as const;
    const whole = b.raw({ ...ended, id: 'whole', lastMessage: 'It is [SECRET#1].', parts });
    // Late as it comes, it is the same end. Other words at the end are another one.
    const [part, other] = [b.turnEnded('Wq8821k.'), b.turnEnded('Done.')];
    const late = { ...part, ts: '2026-08-16T23:00:00.000Z' } as typeof part;
    for (const ends of [
      [whole, part, other],
      [part, other, whole],
      [whole, other, late],
    ]) {
      const told = toldIn([...start, ...ends]);
      expect(told.ends?.get('p1')?.map(({ text }) => text)).toEqual(['It is [SECRET#1].', 'Done.']);
      expect(told.opens?.size).toBe(0);
    }
  });

  it('takes such an answer for one while its last message is written down in pieces', () => {
    const b = new EventBuilder();
    const start = [b.turnStarted('Do it'), b.message('Cut in the mid')];
    const parts = [start[1]?.id ?? ''];
    const [thinking, first, last] = ['', 'dle.', 'dle.\n\nDone.'].map((text, index) => {
      const lastMessage = `Cut in the mid${text}`;
      return b.raw({
        ...{ id: `end-${index}`, kind: 'turn.ended', turnId: 'p1', outcome: 'completed' },
        ...{ lastMessage, parts: text ? [...parts, 'm2'] : parts },
      });
    });
    const source = { provider: 'claude-code', channel: 'hook' } as const;
    const hook = { ...b.turnEnded('dle.\n\nDone.'), id: 'by-hook', source };
    if (!thinking || !first || !last) throw new Error('missing');
    for (const ends of [
      [hook, thinking, first, last],
      [thinking, hook, first, last],
      [thinking, first, hook, last],
      [thinking, first, last, hook],
    ])
      expect(toldIn([...start, ...ends]).ends?.get('p1')).toMatchObject([
        { text: 'Cut in the middle.\n\nDone.' },
      ]);
  });

  it('has the last words of an agent, but not those of its helpers', () => {
    const b = new EventBuilder();
    const [first, last] = [b.message('I look at it.'), b.message('I found it.')];
    const helper = { ...b.message('I helped.'), agentId: 'h1' };
    const told = toldIn([b.turnStarted('Do it'), last, first, helper]);
    expect(told.spoke?.get('p1')).toMatchObject({ id: last.id, text: 'I found it.' });
    // Of an agent that was stopped these are no answer.
    expect(toldIn([b.turnEnded('I begin', 'interrupted')]).ends?.size).toBe(0);
  });

  it('gives an entry without a turn to the turn that began last', () => {
    const b = new EventBuilder();
    const { turnId: _, ...bare } = [b.turnStarted('Do it'), b.message('I look.')][1] ?? {};
    const start = b.raw({ id: 'x', kind: 'turn.started', turnId: 'p9', prompt: 'Go' });
    const told = toldIn([start, bare as ReturnType<typeof b.message>]);
    expect([...(told.spoke?.keys() ?? [])]).toEqual(['p9']);
  });

  it('has the branches that the session names, and not those of a helper', () => {
    const b = new EventBuilder();
    const now = (id: string, gitBranch?: string) =>
      b.raw({ id, kind: 'session.updated', gitBranch });
    const told = toldIn([
      ...[b.sessionStarted(), now('1', 'main'), now('2', 'feature'), now('3', 'main'), now('4')],
      { ...now('5', 'other'), agentId: 'h1' },
    ]);
    expect(told.branches?.map(({ name, left }) => [name, left])).toEqual([
      ['main', true],
      ['feature', true],
      ['main', undefined],
    ]);
    // A program that names its branch only at a start may have been on others in between.
    const start = (id: string, gitBranch: string) =>
      b.raw({ id, kind: 'session.started', cwd: '/repo/app', gitBranch });
    expect(toldIn([start('6', 'main'), start('7', 'feature')]).branches?.[0]?.left).toBe(undefined);
  });

  it('has the models that answered in the order of their first use, and the last one', () => {
    const b = new EventBuilder();
    const now = (id: string, model: string) => b.raw({ id, kind: 'session.updated', model });
    const told = toldIn([
      b.sessionStarted('/repo/app', 'only-set'),
      ...[now('1', 'opus'), now('2', 'haiku'), now('3', 'opus'), now('4', '<synthetic>')],
      { ...now('5', 'sonnet'), agentId: 'h1' },
    ]);
    expect([[...(told.models ?? [])], told.model]).toEqual([['opus', 'haiku'], 'opus']);
  });

  it('counts the model of the start when it answered before the first change', () => {
    const b = new EventBuilder();
    const now = (id: string, model: string) => b.raw({ id, kind: 'session.updated', model });
    const begins = [b.sessionStarted('/repo/app', 'small'), b.turnStarted('Do it')];
    const told = toldIn([...begins, b.message('Done.'), now('1', 'large')]);
    expect([[...(told.models ?? [])], told.model]).toEqual([['small', 'large'], 'large']);
    // Without words of the agent nobody knows that.
    expect([...(toldIn([...begins, now('2', 'large')]).models ?? [])]).toEqual(['large']);
    // Words that the program wrote itself are of no model.
    const itself = [...begins, now('3', '<synthetic>'), b.message('No answer.'), now('4', 'large')];
    expect([...(toldIn(itself).models ?? [])]).toEqual(['large']);
  });

  it('keeps commands that are too long for the state, and no others', () => {
    const b = new EventBuilder();
    const long = `npm test ${'a'.repeat(1_300)}`;
    const events = [...b.command('c1', long, ''), ...b.command('c2', 'npm test', '')];
    expect([...(toldIn(events).commands ?? [])]).toEqual([['c1', long]]);
  });
});

describe('the events of some turns', () => {
  it('are those that name one of them, and those without a turn that follow its beginning', () => {
    const b = new EventBuilder();
    const one = [b.turnStarted('One'), b.message('First.')];
    const two = [b.turnStarted('Two'), b.message('Second.')];
    const { turnId: _, ...bare } = b.message('Bare.');
    const events = [...one, ...two, bare as (typeof one)[number]];
    expect(eventsOf(events, new Set(['p1']))).toEqual(one);
    expect(eventsOf(events, new Set(['p2']))).toEqual([...two, bare]);
    // Those before the first turn have a name of their own.
    expect(eventsOf([bare as (typeof one)[number], ...one], new Set([NO_TURN]))).toEqual([bare]);
  });
});
