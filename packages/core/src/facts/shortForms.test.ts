import type {
  PageWay,
  Run,
  SessionPage,
  SessionRow,
  ShortRun,
  WayEntry,
  WayStep,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { EXAMPLE_NOW, examplePages } from '../testing/examplePages.ts';
import { sessionFrom } from '../testing/examplePagesBuilder.ts';
import { exampleScenes } from '../testing/examplePagesScenes.ts';
import { copiedFailure, copiedForAgent, copiedRecord } from './copied.ts';
import { rowGroup } from './rowOf.ts';
import { wayOf } from './wayOf.ts';
import { type Mark, wordsIn } from './words.ts';

// What stands in the list, at an earlier request, at a step and in a copied text says no more than
// the page says of the same run and of the same files, and leaves no limit of it out.

const say = wordsIn('UTC');

interface Session {
  page: SessionPage;
  row: SessionRow;
  ways: readonly PageWay[];
  now: number;
}
const sessions: Array<[name: string, session: Session]> = [
  ...Object.entries(examplePages).map(([name, one]): [string, Session] => [
    name,
    { ...one, now: Date.parse(EXAMPLE_NOW) },
  ]),
  ...Object.entries(exampleScenes).map(([name, tell]): [string, Session] => {
    const { page, row, state, events, around } = sessionFrom(tell);
    const ways = page.turns.flatMap(({ id }) => wayOf(state, events, around, id) ?? []);
    return [name, { page, row, ways, now: Date.parse('2026-08-16T12:00:00.000Z') }];
  }),
];

const stepsOf = (entries: readonly WayEntry[]): WayStep[] =>
  entries.flatMap((one) => (one.is === 'step' ? [one] : one.is === 'helper' ? one.steps : []));
const inOne = (line: readonly Mark[]) => line.map(({ text }) => text).join('');

/** What is known of a run, without the names, which a short form may cut. */
const factsOf = ({ command, check, among, where, half, ...facts }: ShortRun) => ({
  ...facts,
  among: among?.length,
  inside: where?.inside,
});
/** The same without what only the page adds to a short run. */
const shortOf = ({ step, raw, began, branch, rerun, failed, printed, after, ...short }: Run) =>
  short;

/**
 * What a run holds that its line does not say: without it, the line would be the same. The command
 * shows itself that it is cut, and `tool` and `since` say how to read another field.
 */
function unsaid(run: ShortRun, line: (run: ShortRun) => string): string[] {
  const { check, command, at, end, half, tool, since, ...rest } = run;
  return Object.keys(rest).filter((name) => {
    // Where no other check is named, it was another step, and the line says so either way.
    if (name === 'amongStep' && !rest.among?.length) return false;
    // Numbers without a result have the same words when no reason is named and when some output is
    // missing.
    if (name === 'why' && /^(?:unread|part-hidden)$/.test(rest.why ?? '') && rest.counts)
      return false;
    const { [name as keyof ShortRun]: _, ...without } = run;
    return line(without as ShortRun) === line(run);
  });
}

describe.each(sessions)('the session %s', (_name, { page, row, ways, now }) => {
  const { facts, files, turns } = page;
  const works = page.state === 'works';
  const last = page.last ?? '';
  const steps = ways.flatMap(({ entries }) => stepsOf(entries));
  const [first] = facts.runs;

  it('has in the list what the page says of its first run', () => {
    expect(row.run === undefined).toBe(first === undefined);
    if (!row.run || !first) return;
    expect(factsOf(row.run)).toEqual(factsOf(shortOf(first)));
    expect(unsaid(row.run, (run) => say.fact({ ...row, run }, last) ?? '')).toEqual([]);
    expect(row.more + 1).toBe(facts.runs.length + facts.more);
  });

  it('has in the list the files that changed after a run, as the page counts them', () => {
    const late = facts.runs.find((run) =>
      facts.after[run.after]?.changed.some(({ kind }) => kind === 'code'),
    );
    const { changed = [], more = 0 } = facts.after[late?.after ?? -1] ?? {};
    expect(row.late && row.late.names.length + row.late.more).toBe(late && changed.length + more);
    expect(row.late?.again).toBe((late?.again || late?.later) && true);
    // The list of the files names the same ones as the boxes of the runs.
    const known = new Set(
      facts.runs.flatMap((run) => facts.after[run.after]?.changed.map(({ path }) => path) ?? []),
    );
    if (!facts.more && facts.after.every((one) => !one.more) && !files.more)
      expect(files.list.filter((one) => one.late).map(({ path }) => path)).toEqual(
        files.list.filter(({ path }) => known.has(path)).map(({ path }) => path),
      );
  });

  it('says in the list that files may have changed after its run, when the page does', () => {
    const after = facts.after[first?.after ?? -1];
    const isKnown = after?.changed.some(({ kind }) => kind === 'code');
    const told = after && [
      say.perhaps(after.perhaps, true),
      say.shared(after.shared, true),
      say.wrote(after.wrote, true),
    ];
    const isOpen = !isKnown && Boolean(told?.some(Boolean));
    expect(Boolean(row.perhaps)).toBe(isOpen);
    if (!first || (first.why && !first.counts)) return;
    const line = say.fact(row, last) ?? '';
    expect(line.endsWith('Files may have changed since.')).toBe(isOpen);
  });

  it('stands among the quiet ones only when nothing on its page asks for a look', () => {
    if (rowGroup(row, page.last, now) !== 'day') return;
    expect(page.state).toBe('answered');
    expect([page.waits, row.questions, row.late]).toEqual([undefined, undefined, undefined]);
    const failed = facts.runs.filter((run) => run.broke === 'check' || run.end === 'failed');
    expect(failed.filter((run) => !run.amongStep)).toEqual([]);
  });

  it('has at each request and at each step what the page says of the same run', () => {
    const line = (run: ShortRun) => inOne(say.brief(run, works, say.shown(page)));
    const short = [...turns.flatMap(({ did }) => did.runs), ...steps.flatMap((step) => step.runs)];
    for (const run of short) {
      expect(unsaid(run, line)).toEqual([]);
      const same = facts.runs.find(
        ({ at, check, where }) =>
          at === run.at && check === run.check && where?.name === run.where?.name,
      );
      // Whether a later run has a result is told where that later run is known.
      const known = ({ again: _, later: __, ...facts }: ReturnType<typeof factsOf>) => facts;
      if (same) expect(known(factsOf(run))).toEqual(known(factsOf(shortOf(same))));
    }
  });

  it('counts at its requests what it counts in all', () => {
    if (turns.length < page.requests) return;
    const sum = (of: (turn: (typeof turns)[number]) => number) =>
      turns.reduce((all, turn) => all + of(turn), 0);
    expect(sum(({ did }) => did.steps)).toBe(page.way.steps);
    expect(sum(({ did }) => did.commits.length)).toBe(facts.git.commits);
    const { sum: all } = files;
    // A file that is there at the end was made once, and one that is gone was deleted once.
    expect(sum(({ did }) => did.files.gone)).toBeGreaterThanOrEqual(all.gone);
    expect(sum(({ did }) => did.files.files)).toBeGreaterThanOrEqual(all.files);
    // One that a later request deleted again stands at both requests, and in no list.
    const most = all.files + (files.passed?.files ?? 0);
    for (const { did } of turns) expect(did.files.files).toBeLessThanOrEqual(most);
    // Of a new file each request and the list count the lines as they stand then.
    if (!all.least && !sum(({ did }) => did.files.made)) {
      expect(sum(({ did }) => did.files.added)).toBe(all.added);
      expect(sum(({ did }) => did.files.removed)).toBe(all.removed);
    }
  });

  it('is copied with all that limits a result', () => {
    const [record, forAgent] = [copiedRecord(say, page), copiedForAgent(say, page)];
    const shown = say.shown(page);
    for (const run of facts.runs) {
      const said = [say.result(run), ...say.notes(page, run), say.again(run, shown) ?? ''];
      for (const text of [record, forAgent])
        expect(said.filter((one) => !text.includes(one))).toEqual([]);
      const failure = copiedFailure(say, page, run);
      const own = [say.result(run), ...say.notes(page, run)].filter(
        (one) => one !== say.place(run),
      );
      expect(own.filter((one) => !failure.includes(one))).toEqual([]);
      if (run.where?.name) expect(failure).toContain(run.where.name);
    }
    for (const one of facts.after)
      expect([record, forAgent].map((text) => text.includes(say.held(one) ?? ''))).toEqual([
        true,
        true,
      ]);
  });

  it('says to another agent how it ended, or that it goes on', () => {
    const [text, turn] = [copiedForAgent(say, page), turns.at(-1)];
    const bare = (one: string | undefined) => (one ?? '').replace(/\.$/, '');
    expect(text).toContain(bare(turn && say.ended(page, turn)));
    expect(text).toContain(bare(say.works(page)));
    expect(text).toContain(bare(say.waits(page)));
    expect(text.includes('its answer')).toBe(Boolean(turn?.asked && turn.answer));
  });
});
