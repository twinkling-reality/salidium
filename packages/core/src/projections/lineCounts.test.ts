import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { composeCanvasBrief } from '../canvas/composeCanvasSpec.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { recordText } from '../testing/recordText.ts';
import { byLines, projectSession, totalLines } from './projectSession.ts';

const row = (path: string, linesAdded: number, linesUnknown?: true) => ({
  path,
  linesAdded,
  linesRemoved: 0,
  ...(linesUnknown ? { linesUnknown } : {}),
});

function session(work: (b: EventBuilder) => StoredEvent[]) {
  const id = 'claude-code:shell';
  const b = new EventBuilder(id, '2026-12-20T10:00:00.000Z');
  const state = createInitialState({
    sessionId: id,
    provider: 'claude-code',
    providerSessionId: 'shell',
    cwd: '/repo',
  });
  for (const event of [b.sessionStarted('/repo'), b.turnStarted('Rename the rate'), ...work(b)])
    applyEvent(state, event);
  const view = projectSession(state, Date.parse('2026-12-20T12:00:00.000Z'));
  return { view, record: recordText(state) };
}

describe('lines that nobody counted', () => {
  it('puts a change of unknown size before the rest, by name, and never last', () => {
    const files = [
      row('small', 1),
      row('b', 0, true),
      row('none', 0),
      row('floor', 5, true),
      row('a', 0, true),
      row('large', 90),
    ];
    expect(files.sort(byLines).map((f) => f.path)).toEqual([
      'a',
      'b',
      'large',
      'floor',
      'small',
      'none',
    ]);
  });

  it('makes a total a floor as soon as one part of it is not known', () => {
    expect(totalLines([row('a', 3), row('b', 0, true)])).toEqual({
      linesAdded: 3,
      linesRemoved: 0,
      linesUnknown: true,
    });
    expect(totalLines([row('a', 3)])).toEqual({ linesAdded: 3, linesRemoved: 0 });
  });

  it('never gives a count of zero for a file that a command changed', () => {
    const { view, record } = session((b) =>
      b.command('c1', "sed -i '' 's/old/new/' src/rate.ts src/tax.ts", '', { exitCode: 0 }),
    );
    expect(view.changes.files.map((f) => f.path)).toEqual([
      '/repo/src/rate.ts',
      '/repo/src/tax.ts',
    ]);
    expect(record).toContain('Changes: possibly 2 files.\n');
    expect(JSON.stringify(composeCanvasBrief(view).moves)).not.toMatch(/\+0|"additions":0/);
  });

  it('says "at least" for a turn and a session where a command changed one of the files', () => {
    const { view, record } = session((b) => [
      ...b.edit('e1', '/repo/src/pay.ts', 12, 3),
      ...b.command('c1', "sed -i '' 's/old/new/' src/rate.ts", '', { exitCode: 0 }),
    ]);
    expect(view.turns[0]).toMatchObject({ linesAdded: 12, linesUnknown: true });
    expect(record).toContain('Changes: 1 file, possibly 1 more, +12 −3 lines.\n');
  });

  it('names a recorded change of unknown size in the brief before a small one, a guess after it', () => {
    const named = (file: { recorded: boolean }) => {
      const { view } = session((b) => [
        ...b.edit('e1', '/repo/src/large.ts', 90, 30),
        ...b.edit('e2', '/repo/src/small.ts', 2, 1),
        ...b.edit('e3', '/repo/src/tiny.ts', 1, 0),
        ...b.edit('e4', '/repo/src/open.ts', 0, 0),
      ]);
      const open = view.changes.files.find((one) => one.path === '/repo/src/open.ts');
      if (!open) throw new Error('no file');
      Object.assign(open, { linesUnknown: true }, file.recorded ? {} : { aside: true });
      return composeCanvasBrief(view).moves[0]?.plainText;
    };
    expect(named({ recorded: true })).toMatch(/large\.ts.*open\.ts.*\+2 more/);
    expect(named({ recorded: false })).toMatch(/large\.ts.*small\.ts.*\+2 more/);
  });

  it('counts a file that only a command names neither as checked nor as unchecked', () => {
    const { view, record } = session((b) => [
      ...b.edit('e1', '/repo/src/pay.ts', 12, 3),
      ...b.command('t', 'npx vitest run', 'Tests  5 passed (5)', { exitCode: 0 }),
      ...b.command('c1', 'echo a > src/tax.ts', '', { exitCode: 0 }),
    ]);
    expect(record).toContain('Whether it was changed is not recorded: src/tax.ts\n');
    expect(record).toContain('Changes: 1 file, possibly 1 more, ');
    expect(composeCanvasBrief(view).move3Verification).toMatchObject({
      verifiedCount: 1,
      unverifiedCount: 0,
    });
  });
});
