import type { PlanItem, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

/** Rules 20 to 24: what happened is told in the order of its times, whatever order it was read in. */

const ID = 'claude-code:order';
const ROOT = '/work/shop';
const PASS = '      Tests  12 passed (12)\n';
const ok = { kind: 'generic' as const, excerpt: 'ok' };

/** Applies the events in the order given, as a daemon does that read them in that order. */
function read(events: readonly StoredEvent[]) {
  const state = createInitialState({
    sessionId: ID,
    provider: 'claude-code',
    providerSessionId: 'order',
    cwd: ROOT,
  });
  for (const [seq, event] of events.entries()) applyEvent(state, { ...event, seq });
  const now = Date.parse(state.lastEventAt ?? '') + 1000;
  const view = projectSession(state, now);
  return { state, view, summary: summarizeSession(state, now), now };
}

const by = (agentId: string, event: StoredEvent) => ({ ...event, agentId }) as StoredEvent;
/** Moves an event in time, which the builder otherwise counts up. */
const later = (event: StoredEvent, seconds: number): StoredEvent => ({
  ...event,
  ts: new Date(Date.parse(event.ts) + seconds * 1000).toISOString(),
});
const command = (text: string) => ({ kind: 'command' as const, command: text });
const HOLE = '\n… [90000 chars omitted by Salidium] …\n';
const ENDED = { kind: 'turn.ended', turnId: 'p1', outcome: 'completed' } as const;

function begin() {
  const b = new EventBuilder(ID);
  return { b, start: [b.sessionStarted(ROOT), b.turnStarted('Work on the shop')] };
}

describe('rule 20: order is the order of the times', () => {
  it('has a turn without its request before the ones that began after its first step', () => {
    const { b, start } = begin();
    const step = (id: string, seconds: number) =>
      later({ ...b.toolCalled(id, 'Bash', command('ls')), turnId: 'unasked' }, seconds);
    // A helper works on for long, and its file can be read from the end of the work on.
    const { state } = read([...start, step('c2', 300), step('c1', -60)]);
    expect(state.turns.map(({ id, index }) => [id, index])).toEqual([
      ['unasked', 0],
      ['p1', 1],
    ]);
  });

  it('judges a check by when it began, whether the edit is read before or after it', () => {
    const { b, start } = begin();
    const edit = b.edit('e', `${ROOT}/src/pay.ts`, 1, 0);
    const test = b.command('t', 'npm test', PASS);
    const end = b.turnEnded('Done.');
    const inOrder = read([...start, ...edit, ...test, end]);
    const late = read([...start, ...test, end, ...edit]);
    expect(inOrder.summary.trust?.state).toBe('verified');
    expect(late.summary.trust?.state).toBe('verified');
    expect(late.view.verified.runs[0]?.stale).toBe(false);
    expect(late.view.review.items.map((item) => item.rule)).not.toContain('changes-unverified');
  });

  it.each(['add', 'update'] as const)(
    'knows a file as gone that the session removed, when the helper that wrote it is read last: %s',
    (change) => {
      const { b, start } = begin();
      const path = `${ROOT}/src/try.ts`;
      const [call, done] = b.edit('e1', path, 2, 0);
      if (!call || done?.kind !== 'tool.completed' || done.result.kind !== 'fileChanges')
        throw new Error('no edit');
      const changes = done.result.changes.map((one) => ({ ...one, change }));
      const helper = [call, { ...done, result: { ...done.result, changes } }];
      const again = b.edit('e2', path, 1, 1);
      const session = [
        ...b.edit('e3', `${ROOT}/src/pay.ts`, 1, 0),
        ...b.command('c1', 'rm src/try.ts', '', { exitCode: 0 }),
        ...b.command('c2', 'npm test', PASS, { exitCode: 0 }),
      ];
      const known = (events: readonly StoredEvent[]) => {
        const { state, summary } = read(events);
        const { made, gone, inferred, firstChangedAt } = state.files[path] ?? {};
        return { made, gone, inferred, firstChangedAt, trust: summary.trust?.state };
      };
      const inOrder = known([...start, ...helper, ...again, ...session]);
      expect(inOrder).toMatchObject({ gone: true, trust: 'verified' });
      expect(inOrder.made).toBe(change === 'add' ? true : undefined);
      expect(known([...start, ...session, ...helper, ...again])).toEqual(inOrder);
    },
  );

  it('knows whether a file was new by its first change, also when that is read last', () => {
    const { b, start } = begin();
    const path = `${ROOT}/src/try.ts`;
    const [first, then] = ['e1', 'e2'].map((id) => b.edit(id, path, 1, 0));
    const as = (change: 'add' | 'update', events: StoredEvent[] = []) =>
      events.map((e) =>
        e.kind === 'tool.completed' && e.result.kind === 'fileChanges'
          ? {
              ...e,
              result: { ...e.result, changes: e.result.changes.map((c) => ({ ...c, change })) },
            }
          : e,
      );
    const isNew = (events: StoredEvent[]) => read([...start, ...events]).state.files[path]?.made;
    expect(isNew([...as('update', then), ...as('add', first)])).toBe(true);
    expect(isNew([...as('add', then), ...as('update', first)])).toBeUndefined();
  });

  it('puts a turn that is read late before the ones that followed it', () => {
    const b = new EventBuilder(ID);
    const first = [b.sessionStarted(ROOT), b.turnStarted('First'), b.turnEnded('One.')];
    const second = [b.turnStarted('Second'), b.turnEnded('Two.')];
    const { state } = read([first[0] as StoredEvent, ...second, ...first.slice(1)]);
    expect(state.turns.map((turn) => [turn.index, turn.prompt, turn.lastMessage])).toEqual([
      [0, 'First', 'One.'],
      [1, 'Second', 'Two.'],
    ]);
    expect(state.turns.every((turn) => turn.outcome === 'completed')).toBe(true);
  });

  it('leaves a call at work when a turn from before it is read late', () => {
    const b = new EventBuilder(ID);
    const [start, first, second] = [
      b.sessionStarted(ROOT),
      b.turnStarted('First'),
      b.turnStarted('Second'),
    ];
    const call = b.toolCalled('t', 'Bash', command('npm test'));
    const { state } = read([start, second, call, first]);
    expect(state.turns.map((turn) => turn.prompt)).toEqual(['First', 'Second']);
    expect(state.running).toEqual(['t']);
    expect(read([start, first, call, second]).state.running).toEqual(['t']);
  });

  it('puts a turn before the next one also when its end was heard first, and after the next began', () => {
    const b = new EventBuilder(ID);
    const [start, first, end, second] = [
      b.sessionStarted(ROOT),
      b.turnStarted('First'),
      later(b.turnEnded('One.'), 60),
      b.turnStarted('Second'),
    ];
    const { state } = read([start, end, second, first]);
    expect(state.turns.map((turn) => [turn.index, turn.prompt, turn.lastMessage])).toEqual([
      [0, 'First', 'One.'],
      [1, 'Second', undefined],
    ]);
  });

  it('gives no turn to what came before the first of them, whichever is read first', () => {
    const b = new EventBuilder(ID);
    const start = b.sessionStarted(ROOT);
    const early = b.command('t', 'npm test', PASS).map((e) => ({ ...e, turnId: undefined }));
    const turns = [b.turnStarted('One'), b.turnEnded('One.'), b.turnStarted('Two')];
    for (const events of [
      [start, ...early, ...turns],
      [start, ...turns, ...early],
    ]) {
      const { state } = read(events);
      expect(state.activities.t?.turnId).toBeUndefined();
      expect(state.turns.map((turn) => turn.activityIds)).toEqual([[], []]);
    }
  });

  it('puts the turn of a helper in its place when the last words of the helper are read first', () => {
    const b = new EventBuilder(ID);
    const start = b.sessionStarted(ROOT);
    const one = [b.turnStarted('One'), b.message('First.'), b.turnEnded('First.')];
    const two = [b.turnStarted('Two'), b.message('Second.'), b.turnEnded('Second.')];
    const three = [b.turnStarted('Three'), b.message('Third.')];
    const words = by('agent-1', { ...b.message('Repaired.'), turnId: two[0]?.turnId });
    const last = b.turnEnded('Third.');
    const rest = [...one, ...two, ...three, last];
    const turns = (events: StoredEvent[]) =>
      read(events).state.turns.map((turn) => [turn.index, turn.prompt, turn.lastMessage]);
    const inOrder = [
      [0, 'One', 'First.'],
      [1, 'Two', 'Second.'],
      [2, 'Three', 'Third.'],
    ];
    expect(turns([start, ...rest, words])).toEqual(inOrder);
    expect(turns([start, words, ...rest])).toEqual(inOrder);

    // The agent spoke about a notice, and nobody had asked anything.
    const notice = [two[1], two[2]] as StoredEvent[];
    expect(turns([start, words, ...one, ...notice, ...three, last])).toEqual([
      [0, 'One', 'First.'],
      [1, '', 'Second.'],
      [2, 'Three', 'Third.'],
    ]);
  });

  it('keeps a copied request with the one with which version 0.9.0 stored it and its answer', () => {
    const b = new EventBuilder(ID);
    const one = [b.sessionStarted(ROOT), b.turnStarted('One'), b.message('First.')];
    const two = b.turnStarted('Two');
    const { turnId } = one[1] as StoredEvent;
    const rest = [b.message('Second.'), b.turnEnded('Second.')].map((e) => ({ ...e, turnId }));
    const readNow = { ...two, id: `${one[1]?.id}:record-2` };
    const { state } = read([...one, ...rest, readNow]);
    expect(
      state.turns.map(({ prompt, added }) => [prompt, added?.map(({ text }) => text)]),
    ).toEqual([['One', ['Two']]]);
  });

  it('tells a typed command once that version 0.9.0 stored as a request, and without its marks', () => {
    const b = new EventBuilder(ID);
    const one = [b.sessionStarted(ROOT), b.turnStarted('One'), b.turnEnded('One.')];
    const held = b.turnStarted('<bash-input>git status</bash-input>');
    const asked = b.turnStarted('<bash-input>npm test</bash-input>');
    const end = b.turnEnded('It is green.');
    // The later version reads the record again.
    const typed = (turn: StoredEvent | undefined, line: StoredEvent, text: string) => ({
      ...b.toolCalled(text, 'Bash', command(text)),
      ...{ turnId: turn?.turnId, ts: line.ts, byPerson: true as const },
    });
    const events = [...one, held, asked, end];
    events.push(typed(one[1], held, 'git status'), typed(asked, asked, 'npm test'));
    const { turns } = read(events).state;
    expect(turns.map((turn) => [turn.index, turn.prompt, turn.activityIds])).toEqual([
      [0, 'One', ['git status']],
      [1, '! npm test', ['npm test']],
    ]);
  });

  it('gives no turn to what came before the first of them, whichever is read first', () => {
    const b = new EventBuilder(ID);
    const start = b.sessionStarted(ROOT);
    const early = b.command('t', 'npm test', PASS).map((e) => ({ ...e, turnId: undefined }));
    const turns = [b.turnStarted('One'), b.turnEnded('One.'), b.turnStarted('Two')];
    for (const events of [
      [start, ...early, ...turns],
      [start, ...turns, ...early],
    ]) {
      const { state } = read(events);
      expect(state.activities.t?.turnId).toBeUndefined();
      expect(state.turns.map((turn) => turn.activityIds)).toEqual([[], []]);
    }
  });

  it('counts a compaction once that two channels report in either order', () => {
    const { b, start } = begin();
    const one = b.raw({ id: 'compact:a', kind: 'compaction', trigger: 'auto' });
    const same = later(b.raw({ id: 'compact:b', kind: 'compaction', trigger: 'auto' }), -30);
    const next = later(b.raw({ id: 'compact:c', kind: 'compaction', trigger: 'auto' }), 600);
    expect(read([...start, one, same]).state.counters.compactions).toBe(1);
    expect(read([...start, next, one, same]).state.counters.compactions).toBe(2);
  });
});

describe('rule 22: waiting for you', () => {
  it('holds a permission request until its own call has a result', () => {
    const { b, start } = begin();
    const call = b.toolCalled('push', 'Bash', command('git push'), 'Run: git push');
    const asks = b.permission('Bash', 'Run: git push');
    const other = [
      by('agent-1', b.toolCalled('look', 'Read', { kind: 'fileRead', path: 'a.ts' })),
      by('agent-1', b.toolCompleted('look', 'Read', ok)),
    ];
    const open = read([...start, call, asks, ...other]);
    expect(open.summary.status).toBe('waiting');
    expect(open.view.verdict).toMatchObject({
      headline: 'Asked for your permission',
      because: 'No result yet: Run: git push',
      at: asks.ts,
    });
    const done = read([...start, call, asks, ...other, b.toolCompleted('push', 'Bash', ok)]);
    expect(done.summary.status).toBe('working');
    expect(done.view.review.items).toEqual([]);
  });

  it('keeps the request of one agent when another one gets its answer', () => {
    const { b, start } = begin();
    const events = [
      ...start,
      by('agent-1', b.toolCalled('one', 'Bash', command('rm a'), 'Run: rm a')),
      by('agent-1', b.permission('Bash', 'Run: rm a')),
      by('agent-2', b.toolCalled('two', 'Bash', command('rm b'), 'Run: rm b')),
      by('agent-2', b.permission('Bash', 'Run: rm b')),
      by('agent-2', b.toolCompleted('two', 'Bash', ok)),
    ];
    const { view, state } = read(events);
    expect(view.verdict.because).toBe('No result yet: Run: rm a');
    expect(state.waits).toHaveLength(1);
    expect(view.review.items.filter((item) => item.rule === 'waiting-permission')).toHaveLength(1);
  });

  it('holds a request that fits none of two running calls until both have a result', () => {
    const { b, start } = begin();
    const asked = [
      ...start,
      b.toolCalled('push', 'Bash', command('git push'), 'Run: git push'),
      b.toolCalled('list', 'Bash', command('ls'), 'Run: ls'),
      b.permission('Bash', 'Run: git push --no-verify'),
      b.toolCompleted('list', 'Bash', ok),
    ];
    expect(read(asked).summary.status).toBe('waiting');
    const both = [...asked, b.toolCompleted('push', 'Bash', ok)];
    expect(read(both).summary.status).toBe('working');
    // Calls run beside each other, so a further one and a further request are no answer.
    const next = [
      ...asked,
      b.toolCalled('next', 'Read', { kind: 'fileRead', path: 'a.ts' }),
      b.toolCompleted('next', 'Read', ok),
      b.permission('Bash', 'Run: git push'),
      b.toolCompleted('push', 'Bash', ok),
    ];
    expect(read(next.slice(0, -1)).state.waits).toHaveLength(2);
    expect(read(next).summary.status).toBe('working');
  });

  it.each([
    ['is long', `git push origin ${'a-long-name '.repeat(30)}`],
    ['has blanks and a first line without words', '\n  git   push  origin'],
  ])('finds the call of a request whose command %s', (_, text) => {
    const { b, start } = begin();
    const asked = [
      ...start,
      b.toolCalled('dev', 'Bash', command('npm run dev'), 'Run: npm run dev'),
      b.toolCalled('push', 'Bash', command(text), `Run: ${text}`),
      b.permission('Bash', `Run: ${text}`),
    ];
    expect(read(asked).state.waiting?.callId).toBe('push');
    expect(read([...asked, b.toolCompleted('push', 'Bash', ok)]).summary.status).toBe('working');
  });

  it('finds the call also when its record gives the tool another name than the hook', () => {
    const { b, start } = begin();
    const events = [
      ...start,
      b.toolCalled('push', 'exec_command', command('git push'), 'Run: git push'),
      b.toolCalled('list', 'exec_command', command('ls'), 'Run: ls'),
      b.permission('Bash', 'Run: git push'),
      b.toolCompleted('list', 'exec_command', ok),
    ];
    expect(read(events).state.waiting).toMatchObject({ callId: 'push' });
  });

  it('takes a running call for the asked one before one that ended', () => {
    const { b, start } = begin();
    const events = [
      ...start,
      ...b.command('mine', 'npm test', PASS),
      by('agent-1', b.toolCalled('its', 'Bash', command('npm test'), 'Run: npm test')),
      b.permission('Bash', 'Run: npm test'),
      b.toolCalled('look', 'Read', { kind: 'fileRead', path: 'a.ts' }),
    ];
    expect(read(events).state.waiting).toMatchObject({ agentId: 'agent-1', callId: 'its' });
  });

  it('holds the request of a subagent that does not say whose it is', () => {
    const { b, start } = begin();
    const asked = [
      ...start,
      by('agent-1', b.toolCalled('one', 'Bash', command('rm a'), 'Run: rm a')),
      b.permission('Bash', 'Run: rm a'),
      b.toolCalled('look', 'Read', { kind: 'fileRead', path: 'a.ts' }),
      b.toolCompleted('look', 'Read', ok),
    ];
    expect(read(asked).summary.status).toBe('waiting');
    const done = [...asked, by('agent-1', b.toolCompleted('one', 'Bash', ok))];
    expect(read(done).summary.status).toBe('working');
  });

  it('ends the request of a subagent with an interrupted turn or a new start of the program', () => {
    for (const named of [true, false]) {
      const { b, start } = begin();
      const asked = [
        ...start,
        b.toolCalled('d', 'Agent', { kind: 'subagent', description: 'Fix it' }),
        b.raw({ id: 'lane', kind: 'subagent.started', subagentId: 'agent-1' }),
        by('agent-1', b.toolCalled('one', 'Bash', command('rm a'), 'Run: rm a')),
      ];
      const asks = b.permission('Bash', 'Run: rm a');
      asked.push(named ? by('agent-1', asks) : asks);
      const stop = b.raw({ id: 'end', kind: 'turn.ended', turnId: 'p1', outcome: 'interrupted' });
      expect(read([...asked, later(stop, 9)]).state.waits).toEqual([]);
      const again = { ...b.sessionStarted(ROOT), reason: 'resume' } as StoredEvent;
      expect(read([...asked, again, b.turnStarted('Go on')]).state.waits).toEqual([]);
      // It works in the background, so it still asks when the main agent is done.
      expect(read([...asked, b.turnEnded('Done.')]).state.waits).toHaveLength(1);
    }
  });

  it.each(['failed', 'interrupted'] as const)(
    'keeps the request of a background agent when the main turn has %s',
    (outcome) => {
      const { b, start } = begin();
      const asked = [
        ...start,
        b.toolCalled('d', 'Agent', { kind: 'subagent', description: 'Fix it', background: true }),
        b.toolCompleted('d', 'Agent', { kind: 'subagent', agentId: 'a1', status: 'launched' }),
        by('a1', b.toolCalled('one', 'Bash', command('rm a'), 'Run: rm a')),
        by('a1', b.permission('Bash', 'Run: rm a')),
        later(b.raw({ id: 'end', kind: 'turn.ended', turnId: 'p1', outcome }), 9),
      ];
      const { state, summary } = read(asked);
      expect(summary.status).toBe('waiting');
      expect(state.waits).toMatchObject([{ agentId: 'a1', callId: 'one' }]);
      expect(state.subagents.a1?.endedAt).toBeUndefined();
      const answered = later(by('a1', b.toolCompleted('one', 'Bash', ok)), 10);
      expect(read([...asked, answered]).state.waits).toEqual([]);
    },
  );

  describe('of subagents, when the turn of the main agent ends', () => {
    const calls = (b: EventBuilder, id: string, background = false) =>
      b.toolCalled(id, 'Agent', { kind: 'subagent', description: 'Fix it', background });
    const began = (b: EventBuilder, subagentId: string) =>
      b.raw({ id: `began:${subagentId}`, kind: 'subagent.started', subagentId });
    const cameBack = (
      b: EventBuilder,
      id: string,
      agentId: string,
      status: 'launched' | 'completed',
    ) => b.toolCompleted(id, 'Agent', { kind: 'subagent', agentId, status });
    const asks = (b: EventBuilder, agentId: string) => [
      by(agentId, b.toolCalled(`rm-${agentId}`, 'Bash', command(`rm ${agentId}`))),
      by(agentId, b.permission('Bash', `Run: rm ${agentId}`)),
    ];
    const answered = (b: EventBuilder, agentId: string) =>
      by(agentId, b.toolCompleted(`rm-${agentId}`, 'Bash', ok));

    const onItsOwn: Record<string, (b: EventBuilder) => StoredEvent[]> = {
      'that was sent on after its report': (b) => [
        calls(b, 'd'),
        began(b, 'a'),
        cameBack(b, 'd', 'a', 'completed'),
      ],
      'of a workflow': (b) => [began(b, 'a')],
      'of a background subagent': (b) => [
        calls(b, 'd', true),
        began(b, 'other'),
        cameBack(b, 'd', 'other', 'launched'),
        by('other', calls(b, 'in')),
        began(b, 'a'),
      ],
    };
    it.each(
      Object.keys(onItsOwn).flatMap((who) => [
        [who, 'completed'] as const,
        [who, 'failed'] as const,
        [who, 'interrupted'] as const,
      ]),
    )('keeps the request of one %s when it has %s', (who, outcome) => {
      const { b, start } = begin();
      const before = onItsOwn[who]?.(b) ?? [];
      const over = [...start, ...before, ...asks(b, 'a'), b.turnEnded('Done.', outcome)];
      const { state, summary } = read(over);
      expect(summary.status).toBe('waiting');
      expect(state.waits).toMatchObject([{ agentId: 'a', callId: 'rm-a' }]);
      expect(state.subagents.a?.endedAt).toBeUndefined();
      expect(read([...over, answered(b, 'a')]).state.waits).toEqual([]);
    });

    it.each(['failed', 'interrupted'] as const)(
      'ends the requests only of those that it waited for when it has %s',
      (outcome) => {
        const { b, start } = begin();
        const { state } = read([
          ...start,
          calls(b, 'd'),
          calls(b, 'e'),
          calls(b, 'f', true),
          began(b, 'first'),
          began(b, 'second'),
          began(b, 'background'),
          by('second', calls(b, 'in')),
          began(b, 'of the second'),
          began(b, 'of a workflow'),
          ...asks(b, 'first'),
          ...asks(b, 'second'),
          ...asks(b, 'background'),
          ...asks(b, 'of the second'),
          ...asks(b, 'of a workflow'),
          b.toolFailed('d', 'Agent', 'interrupted', undefined, true),
          b.turnEnded(undefined, outcome),
        ]);
        const goOn = ['background', 'of a workflow'];
        expect(state.waits?.map((wait) => wait.agentId)).toEqual(goOn);
        const open = Object.values(state.subagents).filter((lane) => !lane.endedAt);
        expect(open.map((lane) => lane.id)).toEqual(goOn);
      },
    );

    it('goes on with one that was sent on and whose command still runs', () => {
      const { b, start } = begin();
      const tests = by('a', b.toolCalled('t', 'Bash', command('pnpm test')));
      const over = [
        ...start,
        calls(b, 'd'),
        began(b, 'a'),
        by('a', b.raw({ id: 'reported', kind: 'subagent.ended', subagentId: 'a' })),
        cameBack(b, 'd', 'a', 'completed'),
        later(b.raw({ id: 'again', kind: 'subagent.started', subagentId: 'a' }), 1),
        later(tests, 30),
        later(b.turnEnded('Done.'), 31),
      ];
      const { state } = read(over);
      expect(state.subagents.a?.endedAt).toBeUndefined();
      expect(state.activities.t?.status).toBe('running');
      const after = [
        later(by('a', b.toolCompleted('t', 'Bash', ok)), 40),
        later(b.turnStarted('More'), 50),
        later(b.turnEnded('Two.'), 60),
      ];
      expect(read([...over, ...after]).state.subagents.a?.endedAt).toBeUndefined();
      const end = later(b.raw({ id: 'twice', kind: 'subagent.ended', subagentId: 'a' }), 70);
      expect(read([...over, ...after, end]).state.subagents.a?.endedAt).toBe(end.ts);
    });

    describe('and a subagent call was written beside an edit that the person refuses', () => {
      const hook = (event: StoredEvent, seconds = 0) =>
        ({
          ...later(event, seconds),
          source: { provider: 'claude-code', channel: 'hook' },
        }) as StoredEvent;
      const ofType = (b: EventBuilder, id: string, agentType: string) =>
        b.toolCalled(id, 'Agent', { kind: 'subagent', description: 'Fix it', agentType });
      const lane = (b: EventBuilder, subagentId: string, agentType: string) =>
        b.raw({ id: `began:${subagentId}`, kind: 'subagent.started', subagentId, agentType });
      const edits = (b: EventBuilder) =>
        b.toolCalled('e', 'Edit', { kind: 'fileEdit', path: `${ROOT}/a.ts` });
      const refused = (b: EventBuilder) => [
        b.toolFailed('e', 'Edit', 'rejected', undefined, true),
        b.toolFailed('g', 'Agent', 'rejected', undefined, true),
        b.turnEnded(undefined, 'interrupted'),
      ];

      it('keeps the request of a workflow helper that began meanwhile', () => {
        const { b, start } = begin();
        const { state } = read([
          ...start,
          edits(b),
          ofType(b, 'g', 'general-purpose'),
          lane(b, 'w', 'workflow-subagent'),
          ...asks(b, 'w'),
          ...refused(b),
        ]);
        expect(state.waits).toMatchObject([{ agentId: 'w', callId: 'rm-w' }]);
        expect(state.subagents.w?.endedAt).toBeUndefined();
      });

      it('keeps the request of another agent of the same type when the call never began', () => {
        const { b, start } = begin();
        const { state } = read([
          ...start,
          calls(b, 'd', true),
          began(b, 'other'),
          cameBack(b, 'd', 'other', 'launched'),
          edits(b),
          ofType(b, 'g', 'general-purpose'),
          hook(edits(b)),
          by('other', hook(ofType(b, 'in', 'general-purpose'))),
          lane(b, 'a', 'general-purpose'),
          ...asks(b, 'a'),
          ...refused(b),
        ]);
        expect(state.waits).toMatchObject([{ agentId: 'a', callId: 'rm-a' }]);
        expect(state.subagents.a?.endedAt).toBeUndefined();
      });

      it('ends the one that the call started later, and not one that began before that', () => {
        const { b, start } = begin();
        const { state } = read([
          ...start,
          calls(b, 'd', true),
          began(b, 'other'),
          cameBack(b, 'd', 'other', 'launched'),
          edits(b),
          ofType(b, 'g', 'general-purpose'),
          hook(edits(b)),
          by('other', hook(ofType(b, 'in', 'general-purpose'))),
          lane(b, 'a', 'general-purpose'),
          b.toolCompleted('e', 'Edit', ok),
          hook(ofType(b, 'g', 'general-purpose')),
          lane(b, 'c', 'general-purpose'),
          ...asks(b, 'a'),
          ...asks(b, 'c'),
          b.toolFailed('g', 'Agent', 'interrupted', undefined, true),
          b.turnEnded(undefined, 'interrupted'),
        ]);
        expect(state.waits).toMatchObject([{ agentId: 'a', callId: 'rm-a' }]);
        expect(state.subagents.a?.endedAt).toBeUndefined();
        expect(state.subagents.c?.endedAt).toBeDefined();
      });

      it('knows the one it started also when the start is read some milliseconds before the call', () => {
        const { b, start } = begin();
        const { state } = read([
          ...start,
          lane(b, 'c', 'general-purpose'),
          hook(ofType(b, 'g', 'general-purpose'), -4.95),
          ...asks(b, 'c'),
          b.toolFailed('g', 'Agent', 'interrupted', undefined, true),
          b.turnEnded(undefined, 'interrupted'),
        ]);
        expect(state.waits).toEqual([]);
        expect(state.subagents.c?.endedAt).toBeDefined();
      });
    });

    it('takes one that was sent on for done with the turn in which it asks no more', () => {
      const { b, start } = begin();
      const asked = [
        ...start,
        calls(b, 'd'),
        began(b, 'a'),
        cameBack(b, 'd', 'a', 'completed'),
        b.turnEnded('One.'),
        b.turnStarted('More'),
        ...asks(b, 'a'),
        b.turnEnded('Two.'),
      ];
      const waiting = read(asked).state;
      expect(waiting.waits).toHaveLength(1);
      expect(waiting.subagents.a?.endedAt).toBeUndefined();
      const last = [answered(b, 'a'), b.turnStarted('Even more'), b.turnEnded('Three.')];
      expect(read([...asked, ...last]).state.subagents.a?.endedAt).toBeDefined();
    });
  });

  it('holds two requests with the same words, each until its own call has a result', () => {
    const { b, start } = begin();
    const two = (one: string, other: string) => {
      const test = (id: string, agent: string) =>
        by(agent, b.toolCalled(id, 'Bash', command('npm test'), 'Run: npm test'));
      const asks = () => b.permission('Bash', 'Run: npm test');
      const ends = (id: string, agent: string) => by(agent, b.toolCompleted(id, 'Bash', ok));
      const both = [...start, test('a', 'agent-a'), test('b', 'agent-b'), asks(), asks()];
      const left = [...both, ends(one, `agent-${one}`)];
      expect(read(left).state.waits).toMatchObject([{ callId: other }]);
      expect(read([...left, ends(other, `agent-${other}`)]).state.waits).toEqual([]);
    };
    two('a', 'b');
    two('b', 'a');
  });

  it('holds the request of the first of two calls of one tool when the second one ends', () => {
    const { b, start } = begin();
    const tool = 'mcp__shop__add';
    const adds = (id: string) =>
      b.toolCalled(id, tool, { kind: 'mcp', server: 'shop', tool: 'add' }, 'shop: add');
    const asked = [...start, adds('a'), adds('b'), b.permission(tool, 'shop: add')];
    const second = [...asked, b.toolCompleted('b', tool, ok)];
    expect(read(second).summary.status).toBe('waiting');
    expect(read([...second, b.toolCompleted('a', tool, ok)]).summary.status).toBe('working');
    // The answer to the first one is no answer to the second.
    const both = [...asked, b.permission(tool, 'shop: add'), b.toolCompleted('a', tool, ok)];
    expect(read(both).state.waits).toMatchObject([{ callId: 'b' }]);
  });

  it('tells two calls with the same words apart by what they were given', () => {
    const { b, start } = begin();
    const given = (inputMark: string, event: StoredEvent) =>
      ({ ...event, inputMark }) as StoredEvent;
    const calls = (id: string, text: string) =>
      given(text, b.toolCalled(id, 'Bash', command(text), 'Run the tests'));
    const recorded = b.toolCalled('b', 'Bash', command('two'), 'Run the tests');
    for (const both of [
      [calls('a', 'one'), calls('b', 'two')],
      // The record of the session is read before the hook.
      [calls('a', 'one'), recorded, given('two', { ...recorded, id: 'hook' })],
    ]) {
      const asked = [...start, ...both, given('two', b.permission('Bash', 'Run the tests'))];
      expect(read([...asked, b.toolCompleted('a', 'Bash', ok)]).state.waits).toMatchObject([
        { callId: 'b' },
      ]);
      expect(read([...asked, b.toolCompleted('b', 'Bash', ok)]).state.waits).toEqual([]);
    }
  });

  it('does not take another call with the same words for the asked one, whose own is read later', () => {
    const { b, start } = begin();
    const given = (inputMark: string, event: StoredEvent) =>
      ({ ...event, inputMark }) as StoredEvent;
    const call = (id: string) =>
      given(id, b.toolCalled(id, 'Bash', command(`test ${id}`), 'Run the tests'));
    const asks = (id: string) => given(id, b.permission('Bash', 'Run the tests'));
    const done = (id: string) => b.toolCompleted(id, 'Bash', ok);

    // Only the second asks.
    const one = [...start, call('a'), asks('b'), call('b')];
    expect(read(one).state.waits).toHaveLength(1);
    expect(read([...one, done('a')]).state.waits).toHaveLength(1);
    expect(read([...one, done('a'), done('b')]).state.waits).toEqual([]);

    // Both ask.
    const two = [...one, asks('a')];
    expect(read(two).state.waits).toHaveLength(2);
    expect(read([...two, done('a')]).state.waits).toHaveLength(1);
    expect(read([...two, done('a'), done('b')]).state.waits).toEqual([]);
  });

  it('ends a request whose words fit no call with its own command, not with one left running', () => {
    const { b, start } = begin();
    const asked = [
      ...start,
      b.toolCalled('dev', 'Bash', command('pnpm dev'), 'Run: pnpm dev'),
      b.message('The server is up.'),
      b.toolCalled('add', 'Bash', command('pnpm add zod'), 'Run: pnpm add zod'),
      b.permission('Bash', 'network-access https://registry.example.org:443'),
    ];
    expect(read(asked).state.waits).toHaveLength(1);
    expect(read([...asked, b.toolCompleted('add', 'Bash', ok)]).state.waits).toEqual([]);
  });

  it('takes a request for a new call when one with the same words was left running', () => {
    const { b, start } = begin();
    const install = (id: string) => b.toolCalled(id, 'Bash', command('npm install'));
    const asked = (...calls: string[]) => [
      ...start,
      install('left'),
      b.message('It hangs without the network.'),
      ...calls.map(install),
      b.permission('Bash', 'Run: npm install'),
    ];
    const one = asked('again');
    expect(read([...one, b.toolCompleted('left', 'Bash', ok)]).state.waits).toMatchObject([
      { callId: 'again' },
    ]);
    expect(read([...one, b.toolCompleted('again', 'Bash', ok)]).state.waits).toEqual([]);
    // Of the new ones that began together the first asks first.
    expect(read(asked('one', 'two', 'three')).state.waits).toMatchObject([{ callId: 'one' }]);
  });

  it.each([0, 1, 2])(
    'finds the call that is read after its request, beside %d others',
    (others) => {
      const { b, start } = begin();
      const beside = Array.from({ length: others }, (_, n) =>
        b.toolCalled(`dev${n}`, 'Bash', command(`npm run dev${n}`), `Run: npm run dev${n}`),
      );
      const asked = [
        ...start,
        ...beside,
        b.permission('Bash', 'Run: git push'),
        b.toolCalled('push', 'Bash', command('git push'), 'Run: git push'),
        b.toolCalled('look', 'Read', { kind: 'fileRead', path: 'a.ts' }),
        b.toolCompleted('look', 'Read', ok),
      ];
      expect(read(asked).state.waits).toMatchObject([{ callId: 'push' }]);
      expect(read([...asked, b.toolCompleted('push', 'Bash', ok)]).summary.status).toBe('working');
    },
  );

  it('holds a request that is read before its call also when one with the same words has ended', () => {
    const { b, start } = begin();
    const asked = [
      ...start,
      ...b.command('before', 'git push', 'Everything up-to-date'),
      b.toolCalled('dev', 'Bash', command('npm run dev')),
      b.toolCalled('list', 'Bash', command('ls')),
      b.permission('Bash', 'Run: git push'),
      b.toolCompleted('list', 'Bash', ok),
    ];
    expect(read(asked).state.waits).toMatchObject([{ among: ['dev'] }]);
    const found = [...asked, b.toolCalled('push', 'Bash', command('git push'))];
    expect(read(found).state.waits).toMatchObject([{ callId: 'push' }]);
    expect(read([...found, b.toolCompleted('push', 'Bash', ok)]).state.waits).toEqual([]);
  });

  it('does not wait on a request that is read after its result', () => {
    const { b, start } = begin();
    const call = b.toolCalled('push', 'Bash', command('git push'), 'Run: git push');
    const asks = b.permission('Bash', 'Run: git push');
    const result = b.toolCompleted('push', 'Bash', ok);
    expect(read([...start, call, result, asks]).summary.status).toBe('working');
  });

  it('nor when its call is recorded only from the answer on, as in a script of Codex', () => {
    const { b, start } = begin();
    const before = b.command('list', 'git push', 'Everything up-to-date');
    const asks = b.permission('Bash', 'Run: git push');
    const status = (...after: StoredEvent[]) =>
      read([...start, ...before, ...after, asks]).summary.status;
    expect(status(...b.command('push', 'git push', 'Everything up-to-date'))).toBe('working');
    // That of another agent answers nothing, and neither does another command.
    const push = b.command('theirs', 'git push', 'Everything up-to-date');
    expect(status(...push.map((one) => by('agent-1', one)))).toBe('waiting');
    expect(status(...b.command('look', 'git status', 'clean'))).toBe('waiting');
    expect(status()).toBe('waiting');
  });

  it('keeps the result of a finished turn when the program says that nobody typed', () => {
    const { b, start } = begin();
    const idle = (id: string) =>
      b.raw({
        id,
        kind: 'notification',
        notificationType: 'idle_prompt',
        message: 'Claude is waiting for your input',
      });
    const edits = b.edit('e', `${ROOT}/src/pay.ts`, 1, 0);
    const test = b.command('t', 'npm test', PASS);
    const finished = read([...start, ...edits, ...test, b.turnEnded('Done.'), idle('i')]);
    expect(finished.summary.status).toBe('idle');
    expect(finished.view.verdict.tone).toBe('pass');
    // Without an end it is the only sign that the agent stopped.
    expect(read([...start, idle('j')]).summary.status).toBe('waiting');
  });

  it('goes on while the person runs a command of their own', () => {
    const { b, start } = begin();
    const asks = b.permission('Bash', 'Run: git push');
    const typed = b
      .command('mine', 'npm test', PASS)
      .map((event) => ({ ...event, byPerson: true }) as StoredEvent);
    const { state } = read([...start, asks, ...typed]);
    expect(state.waiting).toMatchObject({ summary: 'Run: git push' });
    expect(state.status).toBe('waiting');
  });

  it('is over once the person writes again or the turn ends', () => {
    const { b, start } = begin();
    const asks = b.toolCalled('q', 'AskUserQuestion', {
      kind: 'question',
      questions: ['Which color?'],
    });
    expect(read([...start, asks]).view.verdict.headline).toBe('Waiting for you');
    expect(read([...start, asks, b.turnStarted('Blue')]).summary.status).toBe('working');
    const stopped = later(
      b.raw({ id: 'end', kind: 'turn.ended', turnId: 'p1', outcome: 'interrupted' }),
      9,
    );
    expect(read([...start, asks, stopped]).summary.status).not.toBe('waiting');
  });
});

describe('rule 23: ended, and gone on', () => {
  it('opens again for work after the end, and not for a line of it that is read late', () => {
    const { b, start } = begin();
    const call = b.toolCalled('late', 'Read', { kind: 'fileRead', path: 'a.ts' });
    const done = b.turnEnded('Done.');
    const end = b.sessionEnded();
    expect(read([...start, done, end, call]).summary.status).toBe('ended');
    const more = b.turnStarted('One more thing');
    expect(read([...start, call, done, end, more]).summary.status).toBe('working');
    // The end of the first part, read after the session went on.
    expect(read([...start, call, done, more, end]).summary.status).toBe('working');
  });

  it.each([1, -1])('ended well when it says so in the moment of an error, order %i', (order) => {
    const { b, start } = begin();
    const failed = b.turnEnded(undefined, 'failed', 'Busy');
    const well = { ...b.turnEnded('Done.'), ts: failed.ts };
    const { state } = read([...start, ...[failed, well].toSorted(() => order)]);
    expect(state.turns.map((turn) => [turn.outcome, turn.lastMessage])).toEqual([
      ['completed', 'Done.'],
    ]);
    expect(state.issues).toEqual([]);
  });

  it('takes the last account when a stop hook sends the agent back to work', () => {
    const { b, start } = begin();
    const first = b.turnEnded('All done.');
    const again = b.edit('e', `${ROOT}/src/pay.ts`, 1, 0);
    const second = { ...b.turnEnded('Fixed the lint errors as well.'), id: `${ID}#second` };
    const { state, view } = read([...start, first, ...again, second as StoredEvent]);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]).toMatchObject({
      endedAt: second.ts,
      lastMessage: 'Fixed the lint errors as well.',
    });
    expect(view.report.whatNow?.text).toBe('Fixed the lint errors as well.');
  });

  it.each([
    ['short', 'Cut in the mid', 'dle. Done.'],
    ['long', `${'a'.repeat(6_000)}${HOLE}`, `${'b'.repeat(1_995)}Done.`],
  ])('puts a %s answer that was cut at its limit together, in any order', (_, a, z) => {
    const { b, start } = begin();
    const whole = b.raw({ ...ENDED, id: 'whole', lastMessage: a + z, parts: ['m1', 'm2'] });
    // The hook knows the last part alone. Shortened, it is as long as all of them.
    const part = b.turnEnded(a.length > 1_000 ? `${'b'.repeat(6_000)}${HOLE}${z}` : z);
    // What the agent says after it was sent back is another account, and the last one counts.
    const again = b.raw({ ...ENDED, id: 'again', lastMessage: 'Repaired too.' });
    const lastOf = (...ends: StoredEvent[]) =>
      read([...start, ...ends]).state.turns[0]?.lastMessage;
    expect([lastOf(whole, part), lastOf(part, whole)]).toEqual([a + z, a + z]);
    // A hook that is delivered a moment later tells no other account.
    const twice = later({ ...part, id: 'twice' } as StoredEvent, 60);
    expect([lastOf(whole, twice), lastOf(part, whole, twice)]).toEqual([a + z, a + z]);
    expect(lastOf(whole, part, again)).toBe('Repaired too.');
    expect(lastOf(again, whole, part)).toBe('Repaired too.');
  });

  it('has ended though the person ran a command after it, which was read first', () => {
    const { b, start } = begin();
    const end = b.turnEnded('All done.');
    const run = b.toolCalled('t', 'Bash', command('git status'));
    const turnOf = (call: StoredEvent) => read([...start, call, end]).state.turns[0];
    expect(turnOf({ ...run, byPerson: true } as StoredEvent)).toMatchObject({
      ...{ endedAt: end.ts, lastMessage: 'All done.' },
    });
    // Work of the agent after an end shows that it went on.
    expect(turnOf(run)?.endedAt).toBeUndefined();
  });

  it('takes a result that arrives after its turn was over', () => {
    const { b, start } = begin();
    const [call, result] = b.command('t', 'npm test', PASS);
    const end = b.turnEnded('Started the tests.');
    if (!call || !result) throw new Error('no run');
    expect(read([...start, call, end]).state.activities.t?.status).toBe('unknown');
    const { state, view } = read([...start, call, end, later(result, 60)]);
    expect(state.activities.t?.status).toBe('completed');
    expect(view.verified.runs[0]?.outcome).toBe('pass');
  });

  it('keeps a message the person added while the agent worked', () => {
    const { b, start } = begin();
    const added = b.raw({
      id: 'more',
      kind: 'turn.started',
      turnId: 'p1',
      prompt: 'Also the docs',
    });
    const twice: StoredEvent = {
      ...added,
      id: 'copy',
      source: { provider: 'claude-code', channel: 'hook' },
    };
    const { state } = read([...start, added, twice]);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]).toMatchObject({
      prompt: 'Work on the shop',
      added: [{ text: 'Also the docs' }],
    });
  });

  it('counts how long the agent worked without the time between its turns', () => {
    const b = new EventBuilder(ID);
    const day = 86_400;
    const events = [
      b.sessionStarted(ROOT),
      b.turnStarted('One'),
      b.turnEnded('a'),
      later(b.turnStarted('Two'), day),
      later(b.turnEnded('b'), day),
    ];
    expect(read(events).view.report.runtimeMs).toBe(10_000);
  });

  it('counts a turn that was cut off up to the last work seen in it', () => {
    const b = new EventBuilder(ID);
    const month = 30 * 86_400;
    const events = [
      b.sessionStarted(ROOT),
      b.turnStarted('One'),
      ...b.edit('e1', `${ROOT}/a.ts`, 1, 0),
      b.toolCalled('c1', 'Bash', { kind: 'command', command: 'npm run dev' }),
      later(b.turnStarted('Two'), month),
      later(b.turnEnded('b'), month),
    ];
    const { state, view } = read(events);
    expect(state.turns[0]?.endInferred).toBe(true);
    const seen = Date.parse(events[4]?.ts ?? '') - Date.parse(events[1]?.ts ?? '');
    expect(view.report.runtimeMs).toBe(seen + 5_000);
  });

  it('counts what a turn that was cut off wrote, and not what its helper did after the cut', () => {
    const b = new EventBuilder(ID);
    const zero = b.sessionStarted(ROOT);
    const at = (seconds: number, event: StoredEvent) => ({
      ...event,
      ts: new Date(Date.parse(zero.ts) + seconds * 1000).toISOString(),
    });
    const seconds = (...events: StoredEvent[]) =>
      (read([zero, ...events]).view.report.runtimeMs ?? 0) / 1000;
    const [call, result] = b.command('h', 'npm test', PASS).map((event) => by('h', event));
    if (!call || !result) throw new Error('no events');
    expect(
      seconds(
        at(0, b.turnStarted('One')),
        at(300, b.message('First I look.')),
        at(600, b.message('Then I plan.')),
        at(5000, b.turnStarted('Two')),
        at(5010, b.turnEnded('b')),
      ),
    ).toBe(610);
    expect(
      seconds(
        at(0, b.turnStarted('One')),
        at(5, call),
        at(60, b.turnStarted('Two')),
        at(3600, result),
        at(3600, b.turnEnded('b')),
      ),
    ).toBe(3600);
  });
});

describe('subagents', () => {
  it('lets one that runs in the background go on after the turn', () => {
    const { b, start } = begin();
    const call = b.toolCalled('d', 'Agent', {
      kind: 'subagent',
      agentType: 'review',
      description: 'Look at it',
      background: true,
    });
    const launched = b.toolCompleted('d', 'Agent', {
      kind: 'subagent',
      agentId: 'a1',
      status: 'launched',
    });
    const work = by('a1', b.toolCalled('r', 'Read', { kind: 'fileRead', path: 'a.ts' }));
    const { state } = read([...start, call, launched, work, b.turnEnded('Started a review.')]);
    expect(state.subagents.a1?.endedAt).toBeUndefined();
    expect(state.activities.r?.status).toBe('running');
    const ended = read([
      ...start,
      call,
      launched,
      work,
      b.turnEnded('Started a review.'),
      b.subagentEnded('a1', 'No problems.'),
    ]);
    expect(ended.state.subagents.a1).toMatchObject({ lastMessage: 'No problems.' });
    expect(ended.state.subagents.a1?.endedAt).toBeDefined();
  });

  it('knows one by its work when its start was not recorded', () => {
    const { b, start } = begin();
    const work = by('a1', b.toolCalled('r', 'Read', { kind: 'fileRead', path: 'a.ts' }));
    const { view } = read([...start, work, b.subagentEnded('a1', 'Read it.')]);
    expect(view.subagents).toMatchObject([{ id: 'a1', toolCalls: 1, lastMessage: 'Read it.' }]);
  });
});

describe('the plan', () => {
  const step = (id: string, status: PlanItem['status'], text = `Step ${id}`): PlanItem => ({
    id,
    status,
    text,
  });

  it('never calls a cancelled step done', () => {
    const { b, start } = begin();
    const steps = [step('1', 'completed'), step('2', 'cancelled')];
    const { view } = read([...start, b.plan(steps)]);
    expect(view.left.glance).toBe('1 plan step done, 1 cancelled');
  });

  it('keeps the status of a step whose text alone was changed', () => {
    const { b, start } = begin();
    const { state } = read([
      ...start,
      b.plan([step('1', 'completed')], 'merge'),
      b.plan([{ ...step('1', 'pending', 'New words'), statusKnown: false }], 'merge'),
    ]);
    expect(state.plan.items).toEqual([step('1', 'completed', 'New words')]);
  });
});

describe('rule 24: changes no edit tool reported', () => {
  const snapshot = (
    b: EventBuilder,
    trigger: 'session.started' | 'turn.ended',
    dirty: string[],
    repoRoot = ROOT,
    head = 'a'.repeat(40),
  ) =>
    b.raw({
      id: `git:${trigger}:${repoRoot}`,
      kind: 'git.snapshot',
      trigger,
      repoRoot,
      head,
      branch: 'main',
      dirty: dirty.map((path) => ({ path, status: 'M' })),
    });

  it.each([
    ['what Git shows', 'python3 fix.py', ['old.ts', 'a.ts', 'b.ts'], 'Git shows 2 changed files.'],
    [
      'a command that may write',
      'python3 fix.py',
      ['old.ts'],
      'Commands ran that may have changed files: fix.py.',
    ],
    [
      'a program nobody knows',
      'frobnicate all',
      ['old.ts'],
      'Commands ran that may have changed files: frobnicate.',
    ],
    ['only commands that read', 'git status', ['old.ts'], undefined],
  ])('says %s', (_what, text, dirty, says) => {
    const { b, start } = begin();
    const { view } = read([
      ...start,
      snapshot(b, 'session.started', ['old.ts']),
      ...b.command('c', text, ''),
      b.turnEnded('Done.'),
      snapshot(b, 'turn.ended', dirty),
    ]);
    expect(view.verdict).toMatchObject({
      headline: says ? 'No edits recorded' : 'No files changed',
    });
    expect(view.verdict.because).toBe(
      says ? `No edits recorded by edit tools. ${says}` : undefined,
    );
    expect(view.changes.glance).toContain(says ? 'No edits recorded' : 'No files changed');
  });

  it('does not take the branch or the changes of another repository for its own', () => {
    const { b, start } = begin();
    const { state } = read([
      ...start,
      snapshot(b, 'session.started', []),
      {
        ...snapshot(b, 'turn.ended', ['x.ts'], '/work/other', 'b'.repeat(40)),
        branch: 'dev',
      } as StoredEvent,
    ]);
    expect(state.gitBranch).toBe('main');
    expect(state.git.head).toBe('a'.repeat(40));
    expect(state.git.newlyDirty ?? 0).toBe(0);
    expect(state.git.headMoves).toEqual([]);
  });

  it('finds the commits of a command that also adds, and says when no id was printed', () => {
    const { b, start } = begin();
    const both = b.command(
      'c1',
      'git add -A && git commit -m "Fix" | tail -1',
      '[main 1234567] Fix\n 1 file changed',
    );
    const quiet = b.command('c2', 'git commit -qm "More"', '');
    const clean = 'nothing to commit, working tree clean';
    const nothing = b.command('c3', 'git commit -m "x"', clean, { exitCode: 1 });
    const { state, view } = read([...start, ...both, ...quiet, ...nothing]);
    expect(state.git.commits.map((commit) => commit.sha)).toEqual(['1234567', '']);
    expect(JSON.stringify(view)).not.toContain('???');
  });
});

describe('a file that is moved', () => {
  it('keeps its history under the new name', () => {
    const { b, start } = begin();
    const move = b.toolCompleted('m', 'apply_patch', {
      kind: 'fileChanges',
      changes: [
        {
          path: `${ROOT}/new.ts`,
          movedFrom: `${ROOT}/old.ts`,
          change: 'move',
          linesAdded: 0,
          linesRemoved: 0,
          applied: true,
        },
      ],
    });
    const { view } = read([...start, ...b.edit('e', `${ROOT}/old.ts`, 4, 1), move]);
    expect(view.changes.files).toMatchObject([
      { path: `${ROOT}/new.ts`, changeCount: 2, linesAdded: 4, linesRemoved: 1 },
    ]);
  });
});
