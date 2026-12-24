import { isDeepStrictEqual } from 'node:util';
import type { FileChange, StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { summarizeSession } from '../projections/summarizeSession.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState, reviveState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';
import type { RunState } from './runState.ts';

/**
 * Answers are kept from one event to the next, so that long sessions stay fast. One that is not
 * renewed is a wrong sentence that only a restart of the daemon heals. So made-up sessions are read
 * twice here: once in memory, and once from what was written down after every event.
 */
const ROOT = '/repo/app';
const FILES = [
  'a.ts',
  'web/b.ts',
  'web/c.ts',
  'notes.md',
  'coverage/x.json',
  'run.log',
  '/tmp/x.sh',
];
const COMMANDS = [
  'npx vitest run',
  'cd web && npx tsc --noEmit',
  'npx vitest run web/b.test.ts',
  'npm run build && npx vitest run',
  'ls',
  'python3 gen.py',
];
const SAYINGS = ['All tests pass.', 'Typecheck and tests pass.', 'Done.'];

function numbers(seed: number) {
  let last = seed * 7919 + 13;
  return (below: number) => {
    last = (last * 1664525 + 1013904223) % 4294967296;
    return Math.floor((last / 4294967296) * below);
  };
}

/** How a call is read: by whom, how many seconds back, and whether its result comes later. */
interface Way {
  agentId?: string;
  back?: number;
  late?: boolean;
}

function madeUp(seed: number): StoredEvent[] {
  const next = numbers(seed);
  const pick = <T>(from: readonly T[]) => from[next(from.length)] as T;
  // Few files, so that the same one is made, moved, removed and named again.
  const files = [pick(FILES), pick(FILES), pick(FILES)];
  const path = () => {
    const name = pick(files);
    return name.startsWith('/') ? name : `${ROOT}/${name}`;
  };
  const b = new EventBuilder();
  const events: StoredEvent[] = [b.sessionStarted(ROOT), b.turnStarted('Go')];
  const waiting: StoredEvent[] = [];
  const anyWay = (): Way => ({
    ...(next(3) === 0 ? { agentId: `h${next(2)}` } : {}),
    back: next(4) === 0 ? next(40) : 0,
    late: next(5) === 0,
  });
  const send = ([called, done]: [StoredEvent, StoredEvent], { agentId, back = 0, late }: Way) => {
    const as = (event: StoredEvent) => {
      const ts = new Date(Date.parse(event.ts) - back * 1000).toISOString();
      return { ...event, ...(agentId ? { agentId } : {}), ts } as StoredEvent;
    };
    events.push(as(called));
    (late ? waiting : events).push(as(done));
  };
  const resume = () => {
    const done = waiting.shift();
    if (done) events.push({ ...done, ts: events.at(-1)?.ts ?? done.ts });
  };
  const change = (kind: FileChange['change'], name = path(), movedFrom?: string): FileChange => {
    const lines = { linesAdded: next(3), linesRemoved: next(3), applied: true };
    return { path: name, change: kind, ...lines, ...(movedFrom ? { movedFrom } : {}) };
  };
  const changes = () => {
    const kind = pick(['add', 'update', 'delete', 'move'] as const);
    const first = change(kind, path(), kind === 'move' ? path() : undefined);
    return next(2) ? [first] : [first, change(pick(['add', 'update', 'delete'] as const))];
  };
  let calls = 0;
  const edit = (made: FileChange[], way: Way) => {
    const id = `c${calls++}`;
    const called = b.toolCalled(id, 'Edit', { kind: 'fileEdit', path: made[0]?.path ?? '' });
    send([called, b.toolCompleted(id, 'Edit', { kind: 'fileChanges', changes: made })], way);
  };
  const run = (command: string, way: Way, fails = false, made?: FileChange[]) => {
    const id = `c${calls++}`;
    const prints = fails ? ' Tests  2 failed | 1 passed (3)\n' : ' Tests  3 passed (3)\n';
    const done = b.toolCompleted(id, 'Bash', {
      kind: 'command',
      exit: { observation: 'explicit', code: fails ? 1 : 0 },
      outputExcerpt: prints,
      outputChars: prints.length,
      truncated: false,
      ...(made ? { changed: { files: made } } : {}),
    });
    send([b.toolCalled(id, 'Bash', { kind: 'command', command }), done], way);
    return id;
  };
  const otherTurn = () =>
    events.push({ ...b.message(pick(SAYINGS)), turnId: `p${events.length}` } as StoredEvent);
  /** Sessions of these alone have no list of changed files, only the words of the commands. */
  const withoutList = [
    () => run(pick(COMMANDS), anyWay(), next(4) === 0),
    () => run(pick([`rm ${path()}`, `mv ${path()} ${path()}`, `echo x > ${path()}`]), anyWay()),
    () => events.push(b.turnEnded(pick(SAYINGS))),
    () => events.push(b.turnStarted('Go on')),
    otherTurn,
    resume,
    // A file that is made and removed again, so that only words are left of what changed.
    () => {
      const name = path();
      edit([change('add', name)], anyWay());
      edit([change('delete', name)], {});
      run('npx vitest run', anyWay());
      run(`echo x > ${path()}`, {});
    },
  ];
  const scenes = [
    ...withoutList,
    () => edit(changes(), anyWay()),
    () => edit(changes(), anyWay()),
    () => run(pick(COMMANDS), anyWay(), next(4) === 0, changes()),
    // Another session was at work in the folder during a command.
    () => {
      const command = pick(['python3 gen.py', `echo x > ${path()}`]);
      const callId = run(command, {}, false, next(2) ? changes() : undefined);
      const shared = { callId, paths: files.map(path) };
      events.push(b.raw({ id: `f${calls}`, kind: 'file.located', files: [], shared } as never));
    },
    // Moved away and back in one call that is read late.
    () => {
      const [here, there] = [path(), path()];
      const back = [change('move', here), change('move', here, there)];
      edit([change('update', here)], {});
      edit([change('move', there, here), ...back], { back: 20 });
    },
    // A command writes a report, and the record that somebody edited it before is read later.
    () => {
      const report = `${ROOT}/coverage/x.json`;
      run('python3 gen.py', {}, false, [change('update', report)]);
      edit([change('update', report)], { agentId: 'h1', back: 20 });
    },
    // A document that becomes something else after the tests.
    () => {
      const notes = `${ROOT}/notes.md`;
      edit([change('update', notes)], {});
      run('npx vitest run', {});
      edit([change('move', path(), notes)], {});
    },
    // A turn that goes on after it said that it was done, and that the next one ends.
    () => {
      const name = path();
      edit([change('update', name)], {});
      run('npx vitest run', {});
      events.push(b.turnEnded('All tests pass.'));
      edit([change('update', name)], { agentId: 'h1' });
      run('ls', { agentId: 'h1' });
      run('ls', { late: true });
      otherTurn();
      resume();
    },
  ];
  const from = next(4) === 0 ? withoutList : scenes;
  for (let left = 3 + next(8); left > 0; left -= 1) pick(from)();
  return [...events, ...waiting].map((event, seq) => ({ ...event, seq }));
}

const text = (value: unknown) => JSON.stringify(value);
const written = <T>(value: T): T => JSON.parse(text(value));
/** Where two values differ first. The order of their fields says nothing. */
function difference(a: unknown, b: unknown, path = ''): string | undefined {
  if (isDeepStrictEqual(a, b)) return undefined;
  if (typeof a === 'object' && typeof b === 'object' && a && b) {
    const [left, right] = [a, b] as Record<string, unknown>[];
    for (const key of Object.keys({ ...left, ...right })) {
      const found = difference(left?.[key], right?.[key], `${path}.${key}`);
      if (found) return found;
    }
  }
  return `${path}: ${text(a)} is ${text(b)} when read back`;
}
const shown = (state: RunState) => {
  const now = Date.parse('2026-08-16T12:00:00.000Z');
  return { view: projectSession(state, now), summary: summarizeSession(state, now) };
};

it('says the same of a session in memory and of one that was read back after every event', () => {
  const different: string[] = [];
  for (let seed = 1; seed <= Number(process.env.READ_BACK_SESSIONS ?? 120); seed += 1) {
    const session = { sessionId: 's', provider: 'claude-code', providerSessionId: 's', cwd: ROOT };
    const kept = createInitialState(session as never);
    let read = createInitialState(session as never);
    for (const event of madeUp(seed)) {
      read = reviveState(written(read));
      applyEvent(kept, event);
      applyEvent(read, event);
      const [one, other] = [
        { state: kept, ...shown(kept) },
        { state: read, ...shown(read) },
      ];
      const found =
        text(one) === text(other) ? undefined : difference(written(one), written(other));
      if (found === undefined) continue;
      different.push(`session ${seed}, event ${event.seq}${found.slice(0, 300)}`);
      break;
    }
  }
  expect(different).toEqual([]);
}, 120_000);
