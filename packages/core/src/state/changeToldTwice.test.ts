import { relative } from 'node:path';
import type { FileChange, StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

/*
 * Version 0.9.0 stored of a patch that a hook of Codex told only the names of its files, and nothing
 * of what was done with them. The record of the same patch tells it, and is read later. It was
 * finished before the hook ran.
 */

const ROOT = '/repo/app';
const START = Date.parse('2026-12-25T11:00:00.000Z');

const lines = (sign: '+' | '-', count: number) =>
  Array.from({ length: count }, (_, i) => `${sign}line ${i}`);
const change = (path: string, more: Partial<FileChange>): FileChange => ({
  path: `${ROOT}/${path}`,
  change: 'update',
  linesAdded: 0,
  linesRemoved: 0,
  applied: true,
  ...more,
});
const add = (path: string, linesAdded: number) => change(path, { change: 'add', linesAdded });
const remove = (path: string, linesRemoved: number) =>
  change(path, { change: 'delete', linesRemoved });
const edit = (path: string, linesAdded: number, linesRemoved: number) => {
  const pieces = [...lines('+', linesAdded), ...lines('-', linesRemoved)];
  const hunk = { oldStart: 1, oldLines: linesRemoved, newStart: 1, newLines: linesAdded };
  return change(path, { linesAdded, linesRemoved, hunks: [{ ...hunk, lines: pieces }] });
};
const move = (from: string, to: string, added: number, removed: number) => ({
  ...edit(to, added, removed),
  change: 'move' as const,
  movedFrom: `${ROOT}/${from}`,
});

const b = new EventBuilder();
const at = (e: StoredEvent, seconds: number): StoredEvent => ({
  ...e,
  ts: new Date(START + seconds * 1000).toISOString(),
});
const begin = [at(b.sessionStarted(ROOT), 0), at(b.turnStarted('Tidy the shop'), 1)];
/** What the record of a patch tells. */
const recordOf = (callId: string, second: number, ...changes: FileChange[]) => [
  at(b.toolCompleted(callId, 'apply_patch', { kind: 'fileChanges', changes }), second),
];
/** What the hook tells of the same patch, a tenth of a second later: of a moved file the old name. */
const hookOf = (callId: string, second: number, ...changes: FileChange[]) => {
  const named = changes.map(({ path, movedFrom }) => change('', { path: movedFrom ?? path }));
  return recordOf(callId, second + 0.1, ...named).map((e) => ({
    ...e,
    id: `${e.id}:hook`,
    source: { provider: 'codex' as const, channel: 'hook' as const },
  }));
};
const run = (callId: string, second: number) => {
  const [called, completed] = b.command(callId, 'pnpm vitest run', ' Tests  3 passed (3)\n', {
    exitCode: 0,
  });
  return [called, completed].map((e, i) => at(e as StoredEvent, second + i / 10));
};

const read = (events: StoredEvent[]) => {
  const { state, ...told } = readWhole(events);
  return told;
};

function readWhole(events: StoredEvent[]) {
  const state = createInitialState({
    sessionId: b.sessionId,
    provider: 'codex',
    providerSessionId: 'test-session',
    cwd: ROOT,
  });
  events.forEach((e, seq) => {
    applyEvent(state, { ...e, seq });
  });
  const { filesChanged, linesAdded, linesRemoved } = state.counters;
  return {
    state,
    files: Object.fromEntries(
      Object.values(state.files).map(({ path, ...file }) => {
        const { firstChangedAt, lastChangedAt, lastChangeSeq, ...rest } = file;
        return [path.slice(ROOT.length + 1), { ...rest, kinds: file.kinds.toSorted() }];
      }),
    ),
    counters: { filesChanged, linesAdded, linesRemoved },
    touched: state.turns.flatMap((turn) => turn.filesTouched.toSorted()),
    outdated: state.verifications.map((one) => one.stale === true),
  };
}

describe('a patch that the hook names before the record tells it', () => {
  const patch = [add('new.ts', 3), remove('gone.ts', 2), move('old.ts', 'moved.ts', 1, 1)];

  it('leaves the files as the record alone does: made, gone and moved, each changed once', () => {
    const alone = read([...begin, ...recordOf('p', 2, ...patch, edit('kept.ts', 4, 1))]);
    expect(alone.files).toMatchObject({
      'new.ts': { made: true, changeCount: 1, kinds: ['add'], linesAdded: 3 },
      'gone.ts': { gone: true, changeCount: 1, kinds: ['delete'], linesRemoved: 2 },
      'moved.ts': { changeCount: 1, kinds: ['move'], linesAdded: 1, linesRemoved: 1 },
      'kept.ts': { changeCount: 1, kinds: ['update'], linesAdded: 4, linesRemoved: 1 },
    });
    const all = [...patch, edit('kept.ts', 4, 1)];
    expect(read([...begin, ...hookOf('p', 2, ...all), ...recordOf('p', 2, ...all)])).toEqual(alone);
  });

  it('counts a file once whose name version 0.9.0 stored as it stands in the patch', () => {
    const beside = { ...edit('', 2, 0), path: '/repo/lib/price.ts' };
    const all = [...patch, edit('routes/$id.ts', 4, 1), beside];
    const inShort = hookOf('p', 2, ...all).map((e) => {
      if (e.kind !== 'tool.completed' || e.result.kind !== 'fileChanges') return e;
      const changes = e.result.changes.map((c) => ({ ...c, path: `./${relative(ROOT, c.path)}` }));
      return { ...e, result: { ...e.result, changes } };
    });
    const alone = read([...begin, ...recordOf('p', 2, ...all)]);
    expect(alone.counters.filesChanged).toBe(5);
    expect(read([...begin, ...inShort, ...recordOf('p', 2, ...all)])).toEqual(alone);
  });

  it('does so for files that the session had changed before', () => {
    const before = [
      ...recordOf('a', 2, edit('gone.ts', 5, 2), edit('old.ts', 6, 3)),
      ...recordOf('b', 3, edit('moved.ts', 1, 0)),
    ];
    const alone = read([...begin, ...before, ...recordOf('p', 4, ...patch)]);
    const both = [...hookOf('p', 4, ...patch), ...recordOf('p', 4, ...patch)];
    expect(read([...begin, ...before, ...both])).toEqual(alone);
    expect(alone.files['gone.ts']).toMatchObject({ gone: true, changeCount: 2 });
  });

  it('keeps the way of a file whose earlier name the session knows', () => {
    const steps = [
      [edit('old.ts', 6, 3)],
      [move('old.ts', 'between.ts', 0, 0)],
      [move('between.ts', 'new.ts', 1, 1)],
    ];
    const told = steps.map((changes, i) => ({ id: `p${i}`, second: 2 + i, changes }));
    const alone = told.flatMap((p) => recordOf(p.id, p.second, ...p.changes));
    const both = told.flatMap((p) => [
      ...hookOf(p.id, p.second, ...p.changes),
      ...recordOf(p.id, p.second, ...p.changes),
    ]);
    const expected = read([...begin, ...alone]);
    expect(Object.keys(expected.files)).toEqual(['new.ts']);
    expect(expected.files['new.ts']).toMatchObject({ changeCount: 3, linesAdded: 7 });
    expect(read([...begin, ...both])).toEqual(expected);
  });

  it('knows who made a file when the next patch is named before the first is told', () => {
    const first = [add('new.ts', 3)];
    const second = [edit('new.ts', 2, 1)];
    const late = [
      ...hookOf('p', 2, ...first),
      ...hookOf('q', 3, ...second),
      ...recordOf('p', 2, ...first),
      ...recordOf('q', 3, ...second),
    ];
    const alone = [...recordOf('p', 2, ...first), ...recordOf('q', 3, ...second)];
    const { files } = read([...begin, ...late]);
    expect(files).toEqual(read([...begin, ...alone]).files);
    expect(files['new.ts']).toMatchObject({ made: true, changeCount: 2, linesAdded: 5 });
  });

  it('goes on with a moved file that the next patch names before its move is told', () => {
    const before = recordOf('a', 2, add('old.ts', 6));
    const first = [move('old.ts', 'new.ts', 1, 0)];
    const second = [edit('new.ts', 2, 3)];
    const next = at(b.turnStarted('And the price'), 3.5);
    const late = [
      ...hookOf('p', 3, ...first),
      ...[next, ...hookOf('q', 4, ...second)],
      ...recordOf('p', 3, ...first),
      ...recordOf('q', 4, ...second),
    ];
    const alone = [...recordOf('p', 3, ...first), next, ...recordOf('q', 4, ...second)];
    const expected = read([...begin, ...before, ...alone]);
    expect(expected.files).toMatchObject({
      'new.ts': { made: true, changeCount: 3, linesAdded: 9, linesRemoved: 3 },
    });
    expect(read([...begin, ...before, ...late])).toEqual(expected);
  });

  it('leaves a file there that the next patch wrote again after this one deleted it', () => {
    const first = [remove('a.ts', 3)];
    const second = [add('a.ts', 2)];
    const late = [
      ...hookOf('p', 2, ...first),
      ...hookOf('q', 3, ...second),
      ...recordOf('p', 2, ...first),
      ...recordOf('q', 3, ...second),
    ];
    const { files } = read([...begin, ...late]);
    expect(files['a.ts']).toMatchObject({ changeCount: 2, linesAdded: 2, linesRemoved: 3 });
    expect(files['a.ts']?.gone).toBeUndefined();
    expect(files['a.ts']?.made).toBeUndefined();

    // The record of the second one has not come yet, and the last change is that one all the same.
    const { state } = readWhole([...begin, ...late.slice(0, 3)]);
    const file = state.files[`${ROOT}/a.ts`];
    expect(file).toMatchObject({ lastCallId: 'q', lastChangedAt: late[1]?.ts });
    expect(file?.gone).toBeUndefined();
  });

  it('is sure of a file that only the words of a command named, when a patch moves one there', () => {
    const guess = b
      .command('g', 'node write.mjs > moved.ts', '', { exitCode: 0 })
      .map((e, i) => at(e, 2 + i / 10));
    const first = [move('old.ts', 'moved.ts', 1, 1)];
    expect(read([...begin, ...guess]).files['moved.ts']?.inferred).toBe(true);
    const { files } = read([
      ...[...begin, ...guess],
      ...[...hookOf('p', 4, ...first), ...recordOf('p', 4, ...first)],
    ]);
    expect(files['moved.ts']).toMatchObject({ lastCallId: 'p', linesAdded: 1 });
    expect(files['moved.ts']?.inferred).toBeUndefined();
  });

  it('goes on with a file that a command moved, when the next patch is told before that', () => {
    const [called, moved] = b.command('m', 'git mv a.ts b.ts', '', { exitCode: 0 });
    const early = b.toolCompleted('m', 'exec_command', {
      ...{ kind: 'command', outputExcerpt: '', outputChars: 0, truncated: false },
      exit: { observation: 'unknown' },
    });
    const hook = { provider: 'codex' as const, channel: 'hook' as const };
    const told = [at(called as StoredEvent, 3), { ...at(early, 3.1), id: 'm:hook', source: hook }];
    const [first, second] = [[add('a.ts', 2)], [edit('b.ts', 2, 1)]];
    const late = [
      ...[...recordOf('p', 2, ...first), ...told, ...recordOf('q', 4, ...second)],
      at(moved as StoredEvent, 3.2),
    ];
    const { files } = read([...begin, ...late]);
    expect(Object.keys(files)).toEqual(['b.ts']);
    expect(files['b.ts']).toMatchObject({ made: true, linesAdded: 4, linesRemoved: 1 });
  });

  it('does not outdate a run that began after the patch and before its record was read', () => {
    const late = [...hookOf('p', 2, ...patch), ...run('t', 3), ...recordOf('p', 2, ...patch)];
    const { outdated, files } = read([...begin, ...late]);
    expect(outdated).toEqual([false]);
    expect(files['new.ts']?.made).toBe(true);
  });

  it('does not outdate a run with a new file in the temporary folder', () => {
    const note = { ...add('note.txt', 3), path: '/tmp/note.txt' };
    const code = edit('a.ts', 1, 0);
    const both = [...hookOf('p', 3, note), ...recordOf('p', 3, note)];
    const { outdated } = read([...begin, ...run('t', 2), ...both]);
    expect(outdated).toEqual([false]);
    const later = [...hookOf('q', 4, code), ...recordOf('q', 4, code)];
    expect(read([...begin, ...run('t', 2), ...both, ...later]).outdated).toEqual([true]);
    // Only the words of this command name its file, and that counts where no file has a record.
    const named = b.command('w', 'echo 1 > b.ts', '').map((e) => at(e, 2.5));
    expect(read([...begin, ...run('t', 2), ...named, ...both]).outdated).toEqual([true]);
  });
});
