import { isDeepStrictEqual } from 'node:util';
import type { FileChange, StoredEvent } from '@salidium/protocol';
import { expect, it, vi } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState, reviveState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

/** How often a file is held against a run: what grew with the square of the length. */
const work = vi.hoisted(() => ({ comparisons: 0 }));
vi.mock('../verification/folders.ts', async (original) => {
  const folders = await original<typeof import('../verification/folders.ts')>();
  return {
    ...folders,
    isWithinFolder: (folder: string, path: string) => {
      work.comparisons += 1;
      return folders.isWithinFolder(folder, path);
    },
  };
});
vi.mock('../verification/judgeRuns.ts', async (original) => {
  const runs = await original<typeof import('../verification/judgeRuns.ts')>();
  return {
    ...runs,
    beganAfter: (...args: Parameters<typeof runs.beganAfter>) => {
      work.comparisons += 1;
      return runs.beganAfter(...args);
    },
  };
});

const newState = (b: EventBuilder) =>
  createInitialState({ sessionId: b.sessionId, provider: 'claude-code', providerSessionId: 'x' });

const HELPERS = 20;

/** Helpers go on working after the turn of the main agent has ended. */
function helpersAtWork(length: number): { b: EventBuilder; events: StoredEvent[] } {
  const b = new EventBuilder();
  const events: StoredEvent[] = [b.sessionStarted(), b.turnStarted('rebuild the shop')];
  const by = (helper: number, made: StoredEvent[]) =>
    events.push(...made.map((e) => ({ ...e, agentId: `h${helper}` }) as StoredEvent));
  for (let i = 0; i < HELPERS; i++) events.push(b.subagentStarted(`h${i}`, 'general', `part ${i}`));
  for (let i = 0; i < 60; i++)
    by(i % HELPERS, b.edit(`e${i}`, `/repo/app/p${i % 6}/f${i}.ts`, 3, 1));
  events.push(b.turnEnded('The helpers are at work.'));
  for (let n = 1; events.length < length; n++) {
    const p = `p${n % 6}`;
    if (n % 12 === 0) by(n % HELPERS, b.edit(`x${n}`, `/repo/app/${p}/f${n % 60}.ts`, 2, 1));
    else if (n % 15 === 0)
      by(n % HELPERS, b.command(`t${n}`, `cd ${p} && npx vitest run`, 'ok', { exitCode: n % 2 }));
    else
      by(n % HELPERS, b.command(`c${n}`, `sed -n 1,80p ${p}/f${n % 60}.ts`, 'x', { exitCode: 0 }));
  }
  return { b, events };
}

it('needs about twice the work for a session of twice the length', () => {
  const workFor = (length: number) => {
    const { b, events } = helpersAtWork(length);
    const state = newState(b);
    work.comparisons = 0;
    for (const event of events) applyEvent(state, event);
    return work.comparisons;
  };
  const [once, twice] = [workFor(1500), workFor(3000)];
  expect(twice / once).toBeLessThan(2.3);
});

it('looks at the files once when another session changed one of them, and not once for each run', () => {
  const workFor = (rounds: number) => {
    const b = new EventBuilder();
    const state = newState(b);
    const events = [b.sessionStarted(), b.turnStarted('rebuild the shop')];
    for (let n = 0; n < rounds; n++) {
      events.push(...b.edit(`e${n}`, `/repo/app/src/a${n}.ts`, 1, 1));
      const [called, ended] = b.command(`t${n}`, 'npx vitest run', 'ok', { exitCode: 0 });
      const path = `/repo/app/lib/b${n}.ts`;
      const change = { path, change: 'update', linesAdded: 1, linesRemoved: 0, applied: true };
      if (ended?.kind === 'tool.completed' && ended.result.kind === 'command')
        ended.result.changed = { files: [change as FileChange], complete: true };
      const shared = { callId: `t${n}`, paths: [path] };
      const mark = b.raw({ id: `s${n}`, kind: 'file.located', files: [], shared } as never);
      events.push(...([called, ended, mark] as StoredEvent[]));
    }
    work.comparisons = 0;
    for (const event of events) applyEvent(state, event);
    expect(Object.values(state.files).filter(({ shared }) => shared)).toHaveLength(rounds);
    return work.comparisons;
  };
  const [once, twice] = [workFor(60), workFor(120)];
  // Every run is asked for every mark. It was about eight times when each asked every file.
  expect(twice / once).toBeLessThan(5);
});

it('reads each step of a session a few times for its report, however many helpers it has', () => {
  const { b, events } = helpersAtWork(1500);
  const state = newState(b);
  for (const event of events) applyEvent(state, event);
  let reads = 0;
  for (const [id, activity] of Object.entries(state.activities))
    state.activities[id] = new Proxy(activity, {
      get: (target, key) => {
        reads += 1;
        return Reflect.get(target, key);
      },
    });
  const { subagents } = projectSession(state);
  expect(subagents.filter((lane) => lane.filesChanged?.length)).toHaveLength(HELPERS);
  expect(reads / state.activityOrder.length).toBeLessThan(80);
});

/** The same numbers in every run. */
function numbers(seed: number): (below: number) => number {
  let a = seed;
  return (below) => {
    a = (a * 1664525 + 1013904223) % 4294967296;
    return Math.floor((a / 4294967296) * below);
  };
}

/** Edits, renames, checks, late and better records and new folders, in any order. */
function mixedSession(seed: number, length: number): { b: EventBuilder; events: StoredEvent[] } {
  const next = numbers(seed);
  const b = new EventBuilder();
  const events: StoredEvent[] = [b.sessionStarted(), b.turnStarted('fix the shop')];
  const file = () => `/repo/app/${next(2) ? 'packages/a/' : ''}src/f${next(5)}.ts`;
  const said = ['All tests pass.', 'Done. The typecheck passes.', 'The tests fail.', 'Moved it.'];
  const command = (id: string, text: string, exitCode = 0) => {
    const [called, completed] = b.command(id, text, 'output', { exitCode }) as [
      StoredEvent,
      StoredEvent,
    ];
    const late = next(4) === 0;
    // The hook reports first, and the transcript has the better record.
    const hook = { ...completed, id: `${completed.id}:hook`, source: { ...completed.source } };
    hook.source.channel = 'hook';
    if (next(3) === 0) events.push(called, hook as StoredEvent, completed);
    else {
      events.push(called);
      (late ? waiting : events).push(completed);
    }
  };
  const waiting: StoredEvent[] = [];
  for (let n = 0; n < length; n++) {
    const id = `c${n}`;
    const kind = next(13);
    if (kind < 3) events.push(...b.edit(id, file(), 1 + next(5), 1));
    else if (kind < 5) command(id, 'npx vitest run', next(3) ? 0 : 1);
    else if (kind === 5) command(id, 'cd packages/a && npx tsc --noEmit', next(3) ? 0 : 1);
    else if (kind === 6) command(id, `npx vitest run src/f${next(5)}.test.ts`);
    else if (kind === 7) command(id, `mv ${file()} ${file()}`);
    else if (kind === 8) command(id, `echo x > ${file()} && npm test`);
    else if (kind === 9) command(id, 'git status');
    else if (kind === 10) events.push(b.turnEnded(said[next(said.length)]));
    else if (kind === 11) events.push(b.turnStarted(`go on ${n}`));
    else if (waiting.length > 0) events.push(...waiting.splice(next(waiting.length), 1));
    else events.push(b.raw({ id, kind: 'session.updated', cwd: next(2) ? '/repo/app' : '/repo' }));
  }
  return { b, events: events.map((event, seq) => ({ ...event, seq })) };
}

const plain = (state: RunState): RunState => JSON.parse(JSON.stringify(state));

it('keeps nothing that a session read back from its checkpoint would judge in another way', () => {
  for (let seed = 1; seed <= 8; seed++) {
    const { b, events } = mixedSession(seed, 45);
    const state = newState(b);
    for (const event of events) {
      const readBack = reviveState(plain(state));
      applyEvent(state, event);
      applyEvent(readBack, event);
      const [live, again] = [plain(state), plain(readBack)];
      if (!isDeepStrictEqual(live, again))
        expect(live, `session ${seed}, event ${event.seq}`).toEqual(again);
    }
    expect(projectSession(state, 0)).toEqual(projectSession(reviveState(plain(state)), 0));
  }
});

it('judges a turn again when it went on and another one ended it', () => {
  const b = new EventBuilder();
  const looks = (id: string) => b.command(id, 'ls', 'x', { exitCode: 0 });
  const ended = [
    b.sessionStarted(),
    b.turnStarted('fix the cart'),
    ...b.edit('e1', '/repo/app/src/cart.ts', 2, 1),
    ...b.command('t1', 'npx vitest run', 'output', { exitCode: 0 }),
    b.turnEnded('All tests pass.'),
  ];
  const helper = [...b.edit('e2', '/repo/app/src/cart.ts', 1, 1), ...looks('c1')].map(
    (event) => ({ ...event, agentId: 'h1' }) as StoredEvent,
  );
  const [called, completed] = looks('c2') as [StoredEvent, StoredEvent];
  const next = { ...b.message('Now the other part.'), turnId: 'p2' } as StoredEvent;
  const late = { ...completed, ts: next.ts, seq: next.seq + 1 } as StoredEvent;
  const state = newState(b);
  const claims = () => state.review.filter((item) => item.rule === 'claim-without-evidence');
  for (const event of [...ended, ...helper, called, next]) applyEvent(state, event);
  expect(claims()).toEqual([]);
  applyEvent(state, late);
  expect(claims().map((item) => item.label)).toEqual([
    'Agent reports checks passing, but files were edited after the last passing check',
  ]);
});

it('keeps a file as it was only for the command that wrote it last', () => {
  // Of a command that only a hook told the folder is not known, so its files may turn out as others.
  const sizeOf = (requests: number) => {
    const b = new EventBuilder('codex:folders');
    const state = newState(b);
    applyEvent(state, b.sessionStarted());
    for (let i = 0; i < requests; i++) {
      const told = [b.turnStarted('Go on'), ...b.command(`c${i}`, `echo ${i} >> notes.ts`, '')];
      for (const event of told)
        applyEvent(state, { ...event, source: { ...event.source, channel: 'hook' } });
    }
    return JSON.stringify(state).length;
  };
  expect(sizeOf(400)).toBeLessThan(2.5 * sizeOf(200));
});
