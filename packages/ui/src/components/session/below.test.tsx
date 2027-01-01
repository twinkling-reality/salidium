import { blocks, LABELS, near, plain } from '@salidium/core/facts';
import { EXAMPLE_NOW, type ExamplePage, examplePages } from '@salidium/core/testing/examplePages';
import type {
  ChangedFile,
  Hunk,
  PageMore,
  PageTurn,
  PageWay,
  SessionPage,
  WayEntry,
  WayHelper,
  WayStep,
} from '@salidium/protocol';
import { act, useState } from 'react';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ApiError } from '../../api/client.ts';
import type { PageClient } from '../../api/pageClient.ts';
import { usePageMemory } from '../../lib/pageMemory.ts';
import { useAppStore } from '../../store/appStore.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { NAMES } from '../names.ts';
import { Details } from './Details.tsx';
import { Drawing } from './Drawing.tsx';
import { EarlierFold, useRequests } from './Earlier.tsx';
import { ExplainedWords } from './ExplainedWords.tsx';
import { useOpened } from './moves.ts';
import { AroundPages, OfSession, placeOf, say } from './parts.tsx';
import { Quoting, quotesOf } from './Quoted.tsx';
import { Record as Recorded } from './Record.tsx';
import { timeOf, titleOf } from './Step.tsx';
import { openStep } from './Way.tsx';
import { NoneWritten } from './Written.tsx';

const all = Object.entries(examplePages);
const { failed, long, named, newRequest, numbers, passed, requests, withheld } = examplePages;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' };
const textOf = (html: string) =>
  html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot);/g, (_, name) => ENTITIES[name] ?? '');
/** Only letters and numbers: marks, breaks and signs of a list are set differently on the page. */
const bare = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '');

/** A part of the document as the small one gives it. */
type Found = ReturnType<Awaited<ReturnType<typeof mountWithMiniDom>>['findByAttr']>;

/** Whether a part of the page stands inside of one with this class. */
const isIn = (node: Found, name: string): boolean => {
  for (let at = node; at; at = at.parentNode as Found)
    if (` ${at.getAttribute?.('class') ?? ''} `.includes(` ${name} `)) return true;
  return false;
};

/** The browser does this on a press on the line of a fold: it opens or closes, and says so. */
function toggle(fold: Found) {
  if (!fold) throw new Error('nothing to open');
  const isOpen = !fold.hasAttribute('open');
  if (isOpen) fold.setAttribute('open', '');
  else fold.removeAttribute('open');
  Object.assign(fold, { open: isOpen });
  for (const { fn } of fold.listeners.toggle ?? [])
    fn({ type: 'toggle', target: fold, srcElement: fold, currentTarget: fold });
}

/** The answer of the daemon to the steps of a request: whole, or behind one of its steps. */
function partOf(ways: readonly PageWay[], turn: string, after?: string): PageWay | undefined {
  const way = ways.find((one) => one.turn === turn);
  if (!way || !after) return way;
  const at = way.entries.findIndex(({ id }) => id === after);
  return { ...way, entries: way.entries.slice(at + 1), more: 0 };
}

const wholeOf = (page: SessionPage, id: string) => {
  const turn = page.turns.find((one) => one.id === id);
  return turn && { ...turn, answer: turn.answer && { ...turn.answer, left: undefined } };
};

let close: (() => Promise<void>) | undefined;

const NOW = Date.parse(EXAMPLE_NOW);

/** The drawing, the earlier requests, the words explained, and what was recorded beside them. */
function Lower({ page }: { page: SessionPage }) {
  const requests = useRequests(page);
  return (
    <>
      <div id="words">
        <Drawing page={page} />
        <EarlierFold page={page} requests={requests} />
        <ExplainedWords page={page} />
        <NoneWritten page={page} />
      </div>
      <Recorded page={page} now={NOW} requests={requests} narrow={false}>
        <Details id={page.id} page={page} isAway={false} />
      </Recorded>
    </>
  );
}

/** The lower half of the page of an example, in front of a daemon that a test plays. */
async function open({ page: first, ways, more }: ExamplePage) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const daemon = {
    ways,
    more: more ?? ({ more: 0 } as PageMore),
    /** The further files, when what comes depends on how many are there already. */
    filesAfter: undefined as ((skip: number) => PageMore) | undefined,
    whole: undefined as WayStep | undefined,
    lines: undefined as Hunk[] | undefined,
    asked: [] as string[],
    broken: false,
    /** What was asked behind is not there any more. */
    gone: false,
    /** What the page said at the edge of the window. */
    told: [] as string[],
  };
  const isGone = () => Promise.reject(new ApiError('gone', 409));
  const ask = <T,>(what: string, answer: () => T | undefined): Promise<T> => {
    daemon.asked.push(what);
    const found = daemon.broken ? undefined : answer();
    return found === undefined ? Promise.reject(new Error(what)) : Promise.resolve(found);
  };
  const holds = (way: PageWay, step: string) =>
    way.entries.some(
      (one) => one.id === step || (one.is === 'helper' && one.steps.some(({ id }) => id === step)),
    );
  const client = {
    more: (_: string, of: string, after: string | number) =>
      daemon.gone
        ? isGone()
        : ask(`${of} after ${after}`, () =>
            typeof after === 'number' ? (daemon.filesAfter?.(after) ?? daemon.more) : daemon.more,
          ),
    turn: (_: string, id: string) => ask(`turn ${id}`, () => wholeOf(shown, id)),
    steps: (_: string, of: { turn: string; after?: string } | { step: string }) => {
      if ('step' in of)
        return ask(`request of ${of.step}`, () => daemon.ways.find((way) => holds(way, of.step)));
      const { turn, after } = of;
      if (after && !daemon.ways.some((way) => holds(way, after))) return isGone();
      return ask(`steps of ${turn}${after ? ` after ${after}` : ''}`, () =>
        partOf(daemon.ways, turn, after),
      );
    },
    step: (_: string, id: string) => ask(`step ${id}`, () => daemon.whole),
    lines: (_: string, path: string) => ask(`lines of ${path}`, () => daemon.lines),
  } as unknown as PageClient;
  let shown = first;
  let set: (page: SessionPage) => void = () => undefined;
  const tell = ({ text }: { text: string }) => void daemon.told.push(text);
  function Page() {
    const [page, setPage] = useState(first);
    set = setPage;
    return (
      <AroundPages value={{ client, to: (id) => `#/s/${id}`, at: () => page.id, tell }}>
        <OfSession value={page.id}>
          <Quoting value={quotesOf(page)}>
            <main id="root">
              <Lower page={page} />
            </main>
          </Quoting>
        </OfSession>
      </AroundPages>
    );
  }
  const mounted = await mountWithMiniDom(<Page />);
  close = mounted.unmount;
  const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 5)));
  return {
    ...mounted,
    daemon,
    settle,
    text: () => textOf(mounted.html()),
    place: (id: string) => mounted.findByAttr('id', id),
    /** Opens or closes a fold, as a press on its line does. */
    async toggle(fold: Found) {
      await act(async () => toggle(fold));
      await settle();
    },
    async press(what: string) {
      const button = mounted.findButtonByText(what);
      if (!button) throw new Error(`no press says ${what}`);
      await act(async () => button.dispatchClick());
      await settle();
    },
    async change(page: Partial<SessionPage>) {
      shown = { ...shown, version: `${shown.version}+`, ...page };
      await act(async () => set(shown));
      await settle();
    },
  };
}

/** The first step of an example. */
const stepIn = ({ ways }: ExamplePage): string =>
  ways[0]?.entries.find((one) => one.is === 'step')?.id ?? 'none';

const wayFold = (shown: Awaited<ReturnType<typeof open>>) =>
  shown.place(placeOf.way)?.findAll((node) => node.tagName === 'DETAILS')[0];

afterEach(async () => {
  await close?.();
  close = undefined;
  vi.unstubAllGlobals();
  usePageMemory.setState({ wordsOff: false, explained: {} });
});

describe.each(all)('below the answer of the example %s', (_, example) => {
  const { page, ways } = example;

  it('stands each changed file with its lines, or says why there are none', async () => {
    const shown = await open(example);
    const { files } = page;
    for (const file of files.list) {
      const row = shown.place(placeOf.file(file.path));
      const text = bare(row?.textContent ?? '');
      expect(text, file.path).toContain(bare(file.path.split('/').at(-1) ?? ''));
      for (const { lines } of file.hunks ?? [])
        for (const line of lines) expect(text).toContain(bare(line));
      const why = say.withheld(file) ?? say.noLines(file);
      if (why) expect(text).toContain(bare(why));
    }
    for (const path of files.perhaps) expect(bare(shown.text())).toContain(bare(near(path, page)));
    const labels = [
      files.perhaps.length ? say.perhaps(files.perhaps, false) : undefined,
      // Commands alone are named by their line, and by a sentence only where files stand beside them.
      files.perhaps.length + (files.shared?.length ?? 0)
        ? say.wrote(files.wrote, false)
        : files.wrote.length
          ? page.facts.runs.length
            ? say.maybe(files)
            : 'may have changed files'
          : undefined,
      say.outside(files),
      say.andMore(files.more, 'file'),
    ];
    for (const label of labels) if (label) expect(shown.text()).toContain(label);
  });

  it('stands each step with its command, how it ended and its raw record', async () => {
    const shown = await open(example);
    if (!page.way.steps) return expect(shown.place(placeOf.way)).toBeUndefined();
    expect(shown.text()).toContain(say.way(page));
    expect(shown.daemon.asked).toEqual([]);
    await shown.toggle(wayFold(shown));
    for (const one of shown.place(placeOf.way)?.findAll(isClosedRequest) ?? [])
      await shown.toggle(one);
    for (const entry of ways.flatMap((way): WayEntry[] => way.entries)) {
      const steps = entry.is === 'step' ? [entry] : entry.is === 'helper' ? entry.steps : [];
      for (const step of steps) {
        const row = shown.place(placeOf.step(step.id));
        const text = row?.textContent ?? '';
        expect(text).toContain(step.command ?? step.path ?? '');
        for (const mark of say.seen(step)) expect(text).toContain(mark.text);
        const how = say.how(step, page.state === 'works');
        if (how) expect(text).toContain(how);
        expect(row?.findAll((node) => node.textContent === NAMES.rawRecord)).toHaveLength(1);
        const edited = page.files.list.find((file) => file.step === step.id);
        for (const { lines } of (!step.command && edited?.hunks) || [])
          for (const line of lines) expect(bare(text)).toContain(bare(line.slice(1)));
      }
      const above = page.turns.some((turn) => entry.is === 'said' && say.above(turn, entry));
      if (entry.is === 'said' && !above)
        expect(bare(shown.text())).toContain(bare(near(plain(entry.text), page)));
    }
  });

  it('stands each earlier request with its answer and what was recorded for it', async () => {
    const shown = await open(example);
    const text = bare(shown.place(placeOf.earlier)?.textContent ?? '');
    for (const turn of page.turns.slice(0, -1)) {
      const { did } = turn;
      for (const sentence of [
        say.asked(page, turn),
        say.nth(page, turn),
        say.answered(turn),
        say.silent(turn),
        say.ended(page, turn),
        say.spoke(turn),
        say.files(did.files),
        say.came(turn),
        say.limit(turn),
        ...did.runs.map((run) =>
          say
            .brief(run, false, say.shownOver(turn))
            .map(({ text }) => text)
            .join(''),
        ),
        ...did.commits.map((commit) => say.commit(commit, say.shownOver(turn))),
      ])
        if (sentence) expect(text).toContain(bare(sentence));
      for (const words of [turn.asked, ...turn.added, turn.answer, ...turn.later, turn.spoke])
        for (const block of words ? blocks(words) : [])
          if ('text' in block) expect(text).toContain(bare(near(plain(block.text), page)));
    }
  });

  it('says what a model wrote, and when, and nothing where there is no explanation', async () => {
    const shown = await open(example);
    const { what, why, how, approachChange: other } = page.written;
    for (const sentence of [
      say.explained(page),
      say.dropped(page),
      say.chosen(page),
      what?.summary,
      what?.currently,
      why?.summary,
      ...(why?.chain ?? []),
      ...(why?.lanes ?? []).flatMap((lane) => [lane.title, ...lane.steps]),
      how?.summary,
      ...(how?.steps ?? []),
      other?.why,
    ])
      if (sentence) expect(shown.text()).toContain(sentence);
    const { state } = page.written;
    const drawn = shown.findByAttr('aria-label', NAMES.explanation);
    expect(drawn !== undefined).toBe(['ready', 'writing', 'failed'].includes(state));
    const missing = say.writing(page);
    if (missing) expect(shown.text().includes(missing)).toBe(['writing', 'failed'].includes(state));
  });
});

describe('where explanations are turned off', () => {
  const off = Object.values(examplePages).find(({ page }) => page.written.state === 'off');
  if (!off) throw new Error('no example has them turned off');

  it('one press at the end leads to where they are turned on, until somebody followed it', async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
    });
    const shown = await open(off);
    expect(shown.place('words')?.textContent).toMatch(new RegExp(`${NAMES.turnOnExplanations}$`));
    await shown.press(NAMES.turnOnExplanations);
    expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'models' });
    useAppStore.getState().closeSettings();
    await close?.();
    const later = await open(off);
    expect(later.findButtonByText(NAMES.turnOnExplanations)).toBeUndefined();
  });

  it.each(['waits', 'works'] as const)('nothing offers them while the agent %s', async (state) => {
    const shown = await open({ ...off, page: { ...off.page, state } });
    expect(shown.findButtonByText(NAMES.turnOnExplanations)).toBeUndefined();
  });
});

/** A request in Activity that is not open. */
const isClosedRequest = (node: NonNullable<Found>) =>
  /sp-turn/.test(node.getAttribute('class') ?? '') &&
  node.tagName === 'DETAILS' &&
  !node.hasAttribute('open');

describe('the times of a session in its menu', () => {
  const at = (day: number, hour: number) => new Date(2026, 7, day, hour).toISOString();
  const { page } = examplePages.named;

  it.each([
    ['are left out on one day, which the head names', at(3, 9), at(3, 11), 'answered', false],
    [
      'stand there over several days, of which the head names no hour',
      at(3, 9),
      at(4, 11),
      'answered',
      true,
    ],
    ['stand there while the agent works, with what it does', at(3, 9), at(3, 11), 'works', true],
  ] as const)('%s', async (_, from, to, state, isThere) => {
    const shown = await open({ ...examplePages.named, page: { ...page, from, to, state } });
    expect(shown.html().includes(`<dt>${NAMES.time}</dt>`)).toBe(isThere);
  });
});

describe('changed files', () => {
  const { list, more } = long.page.files;
  /** All files of the long example, the newest first, as the daemon gives them by their number. */
  const ranked = [...list, ...(long.more?.files ?? [])];
  const SOME = 5;

  /** The long example, whose further files come five at a time. */
  async function openFurther() {
    const shown = await open(long);
    shown.daemon.filesAfter = (skip) => ({
      files: ranked.slice(skip, skip + SOME),
      more: Math.max(0, ranked.length - skip - SOME),
    });
    // The small document finds nothing around a part by itself.
    const [any] = shown.place('changed')?.findAll(({ tagName }) => tagName === 'DETAILS') ?? [];
    const parts = Object.getPrototypeOf(any);
    const { closest } = parts;
    onTestFinished(() => void Object.assign(parts, { closest }));
    parts.closest = function (this: Found, name: string) {
      return isIn(this, name.slice(1)) ? this : null;
    };
    /** How many files stand there, and whether one stands there twice. */
    const there = () => {
      const isFile = (id: string | null) => id?.startsWith(placeOf.file('')) ?? false;
      const found =
        shown.place('changed')?.findAll((node) => isFile(node.getAttribute('id'))) ?? [];
      const files = new Set(found.map((node) => node.getAttribute('id'))).size;
      return { files, isTwice: found.length !== files };
    };
    const left = (n: number) => say.andMore(more - n, 'file') ?? '';
    return { shown, there, left };
  }

  it('that were left out come on a press, with how many are still missing', async () => {
    const { shown, there, left } = await openFurther();
    await shown.press(left(0));
    expect(shown.daemon.asked).toEqual([`files after ${list.length}`]);
    expect(there()).toEqual({ files: list.length + SOME, isTwice: false });
    await shown.press(left(SOME));
    expect(shown.daemon.asked.at(-1)).toBe(`files after ${list.length + SOME}`);
    expect(there()).toEqual({ files: list.length + 2 * SOME, isTwice: false });
    expect(shown.findButtonByText(left(2 * SOME))).toBeDefined();
  });

  it('that did not come are said to be missing, and come on the next press', async () => {
    const { shown, there, left } = await openFurther();
    await shown.press(left(0));
    shown.daemon.broken = true;
    await shown.press(left(SOME));
    expect(shown.daemon.told).toEqual([say.notDone('part', 'error')]);
    shown.daemon.broken = false;
    await shown.press(left(SOME));
    expect(there()).toEqual({ files: list.length + 2 * SOME, isTwice: false });
    expect(shown.daemon.told).toHaveLength(1);
  });

  /** The agent changes files that nobody saw yet. They are the newest, so others fall out of the page. */
  function changeOthers(shown: Awaited<ReturnType<typeof open>>) {
    const [first] = ranked;
    if (!first) throw new Error('no file');
    const fresh = Array.from({ length: 3 }, (_, n) => ({ ...first, path: `src/fresh${n}.ts` }));
    ranked.unshift(...fresh);
    const files = { ...long.page.files, list: ranked.slice(0, list.length), more: more + 3 };
    return shown.change({ files });
  }

  it('that are open stay open when the agent changes others, and none stands there twice', async () => {
    const { shown, there, left } = await openFurther();
    await shown.press(left(0));
    const opened = [list.at(-1), ranked[list.length + 1]].map((file) => file?.path ?? '');
    for (const path of opened) await shown.toggle(shown.place(placeOf.file(path)));
    const places = opened.map((path) => shown.place(placeOf.file(path)));
    await changeOthers(shown);
    // The same places, not new ones that are closed.
    const isSame = (path: string, at: number) => shown.place(placeOf.file(path)) === places[at];
    expect(opened.map(isSame)).toEqual([true, true]);
    expect(there()).toEqual({ files: list.length + SOME, isTwice: false });
    ranked.splice(0, 3);
  });

  it('that no check missed stand in a fold and are loaded as soon as it opens', async () => {
    const { facts, files } = long.page;
    const of = { ...long.page, facts: { ...facts, runs: [], after: [] }, files };
    const shown = await open({ ...long, page: of });
    shown.daemon.filesAfter = (skip) => ({ files: ranked.slice(skip, skip + SOME), more: 0 });
    const fold = () =>
      shown
        .place('changed')
        ?.findAll(
          (node) => node.tagName === 'DETAILS' && isIn(node.parentNode as Found, 'sp-further'),
        )[0];
    const before = fold();
    await shown.toggle(before);
    expect(shown.daemon.asked).toEqual([`files after ${list.length}`]);
    expect(fold() === before && before?.hasAttribute('open')).toBe(true);
    await shown.toggle(before);
    await shown.toggle(before);
    expect(shown.daemon.asked).toHaveLength(1);
  });

  it('that are open stay also when no further ones were loaded', async () => {
    const { shown, there } = await openFurther();
    const path = list.at(-1)?.path ?? '';
    await shown.toggle(shown.place(placeOf.file(path)));
    await changeOthers(shown);
    expect(shown.place(placeOf.file(path))?.hasAttribute('open')).toBe(true);
    expect(there().isTwice).toBe(false);
    ranked.splice(0, 3);
  });

  it('that a later command may have put back lead to that command', async () => {
    const [first] = failed.page.files.list;
    const step = failed.ways[0]?.entries.find((one) => one.is === 'step');
    if (!first || !step) throw new Error('no file and no step');
    const list = [{ ...first, back: step.id }];
    const files = { ...failed.page.files, list };
    const shown = await open({ ...failed, page: { ...failed.page, files } });
    vi.stubGlobal('HTMLDetailsElement', shown.place(placeOf.way)?.constructor);
    Object.assign(Object.getPrototypeOf(shown.place(placeOf.way)), { scrollIntoView() {} });
    await shown.press(`${say.putBack({ ...first, back: step.id })}, ${LABELS.toStep}`);
    await shown.settle();
    expect(shown.daemon.asked).toContain(`request of ${step.id}`);
    expect(shown.place(placeOf.step(step.id)) === undefined).toBe(false);
  });

  it('that one name in an answer stands for open as names that lead to their lines', async () => {
    const [first] = failed.page.files.list;
    if (!first) throw new Error('no file');
    const list = ['locales/de.json', 'locales/fr.json'].map((path) => ({ ...first, path }));
    const at = requests.page.turns.findIndex(({ answer }) => answer);
    const turns = requests.page.turns.map((turn, index) =>
      index === at && turn.answer
        ? { ...turn, answer: { ...turn.answer, text: 'All of `locales/*.json` have it.' } }
        : turn,
    );
    const files = { ...requests.page.files, list };
    const shown = await open({ ...requests, page: { ...requests.page, turns, files } });
    const [de, fr] = list.map(({ path }) => placeOf.file(path));
    const name = shown.findButtonByText(`locales/*.json, ${LABELS.toFile}`);
    // It lights up both, and each press leads to the next of them.
    expect(name?.getAttribute('data-of')).toBe(`${de} ${fr}`);
    const led: string[] = [];
    const byId = vi.spyOn(document, 'getElementById').mockImplementation((id) => {
      led.push(id);
      return null;
    });
    const press = async () => {
      led.length = 0;
      await act(async () => name?.dispatchClick());
      return led[0];
    };
    expect(await press()).toBe(de);
    for (const [open, next] of [
      [de, fr],
      [fr, de],
    ] as const) {
      await act(async () => useOpened.setState({ places: new Set([open ?? '']) }));
      expect(await press()).toBe(next);
    }
    byId.mockRestore();
    useOpened.setState({ places: new Set() });
  });

  it('that a later step changed again are named in the step before, which has no lines', async () => {
    const [way] = failed.ways;
    const [file] = failed.page.files.list;
    const step = way?.entries.find((one) => one.is === 'step');
    if (!way || !file || step?.is !== 'step') throw new Error('no step');
    const { path } = file;
    const one = { ...step, command: undefined, printed: undefined, runs: [], path, files: 1 };
    const entries = [
      { ...one, id: 'before' },
      { ...one, id: 'last' },
      { ...one, id: 'read', files: 0 },
    ];
    const list = [{ ...file, step: 'last', changes: 2 }];
    const shown = await open({
      ...failed,
      page: { ...failed.page, files: { ...failed.page.files, list } },
      ways: [{ ...way, entries }],
    });
    await shown.toggle(wayFold(shown));
    const says = (id: string) =>
      shown.place(placeOf.step(id))?.textContent.includes(say.earlierLines(file));
    expect(['before', 'last', 'read'].map(says)).toEqual([true, false, false]);
    const last = shown.place(placeOf.step('last'))?.textContent ?? '';
    const note = say.lastOf({ ...file, changes: 2 });
    if (!note) throw new Error('nothing is said of the changes before');
    const [line = ''] = file.hunks?.[0]?.lines ?? [];
    expect(last.indexOf(note)).toBeGreaterThan(0);
    expect(last.indexOf(note)).toBeLessThan(last.indexOf(line.trim().slice(1).trim()));
  });

  it('that the page names after their step leave the press for its raw record where it is', async () => {
    const [way] = failed.ways;
    const [file] = failed.page.files.list;
    const step = way?.entries.find((one) => one.is === 'step');
    if (!way || !file || step?.is !== 'step') throw new Error('no step');
    const edit = { ...step, command: undefined, printed: undefined, runs: [], path: file.path };
    const files = (list: ChangedFile[]) => ({ files: { ...failed.page.files, list } });
    const shown = await open({
      ...failed,
      page: { ...failed.page, ...files([]) },
      ways: [{ ...way, entries: [edit] }],
    });
    await shown.toggle(wayFold(shown));
    const raw = () =>
      shown
        .place(placeOf.step(step.id))
        ?.findAll((node) => node.textContent === NAMES.rawRecord)[0];
    const before = raw();
    expect(before).toBeDefined();
    await shown.change(files([{ ...file, step: step.id }]));
    const [line = ''] = file.hunks?.[0]?.lines ?? [];
    expect(shown.place(placeOf.step(step.id))?.textContent).toContain(line.slice(1).trim());
    expect(raw() === before).toBe(true);
  });

  it('that one command changed alike are one line', async () => {
    const shown = await open(numbers);
    expect(shown.text()).toContain(say.batch(4));
  });

  it('at the project root omit the leading slash in a batch summary', async () => {
    const [first] = numbers.page.files.list;
    if (!first) throw new Error('no file');
    const list = ['alpha.ts', 'beta.ts', 'gamma.ts', 'delta.ts'].map((path) => ({
      ...first,
      path,
      step: 'cmd-1',
      added: 2,
      removed: 1,
    }));
    const shown = await open({
      ...numbers,
      page: { ...numbers.page, files: { ...numbers.page.files, list } },
    });
    // The line names the project, because these files lie in no folder of it.
    const [summary] = (
      shown.place(placeOf.changed)?.findAll((node) => node.tagName === 'SUMMARY') ?? []
    )
      .map(({ textContent }) => textContent)
      .filter((text) => text.includes(say.many(4, 'file')));
    expect(summary).toContain(`${numbers.page.project}/`);
    expect(summary).not.toContain(' /');
  });

  it('of one folder and one command keep apart what they changed differently', async () => {
    const warned = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const [, example] of all) {
      await open(example);
      await close?.();
      close = undefined;
    }
    expect(warned.mock.calls).toEqual([]);
    warned.mockRestore();
  });

  it('outside of the project that are not named are counted, also those that perhaps changed', async () => {
    const outside = { files: 3, scratch: 0, perhaps: 4, paths: ['/tmp/a.log', '/tmp/b.log'] };
    const { page } = numbers;
    const shown = await open({ ...numbers, page: { ...page, files: { ...page.files, outside } } });
    expect(shown.text()).toContain(say.andMore(5, 'file'));
  });

  it('that hold credentials show no line and no mark of what was hidden', async () => {
    const shown = await open(withheld);
    const row = shown.place(placeOf.file('.env'));
    expect(row?.textContent).toContain(say.withheld({ withheld: true }));
    expect(row?.textContent).not.toContain(say.noLines({} as ChangedFile));
    expect(row?.findAll((node) => node.tagName === 'PRE')).toEqual([]);
  });

  it('keep their place in the list while they are open', async () => {
    const shown = await open(long);
    // One that stands in sight, and not in the fold of the earlier ones.
    const first = long.page.files.list.find(
      ({ path }) => !isIn(shown.place(placeOf.file(path)), 'sp-further'),
    );
    if (!first) throw new Error('no file');
    await shown.toggle(shown.place(placeOf.file(first.path)));
    const before = shown.place(placeOf.file(first.path));
    Object.assign(Object.getPrototypeOf(before), { closest: () => null });
    // So many files change after it that it would be one of those behind the press.
    const later = Array.from({ length: 22 }, (_, at) => ({
      ...first,
      path: `src/new-${at}.ts`,
      added: at + 1,
    }));
    await shown.change({
      files: { ...long.page.files, list: [...later, ...long.page.files.list] },
    });
    const after = shown.place(placeOf.file(first.path));
    expect(after).toBe(before);
    expect(after?.hasAttribute('open')).toBe(true);
  });
});

describe('files that changed after two runs of one name', () => {
  it('say each which of them did not see it, by its folder', async () => {
    const [run] = passed.page.facts.runs;
    const [file] = named.page.files.list;
    if (!run || !file) throw new Error('no run or no file');
    const places = [
      { name: 'api', inside: true },
      { name: 'web', inside: true },
    ];
    const list = [0, 1, 0, 1].map((at, n) => ({
      ...{ ...file, path: `src/part-${n}.ts`, step: undefined },
      ...{ late: 'npm test', lateWhere: places[at] },
    }));
    const shown = await open({
      ...named,
      page: {
        ...named.page,
        facts: {
          ...named.page.facts,
          runs: places.map((where) => ({ ...run, check: 'npm test', where })),
        },
        files: { ...named.page.files, list },
      },
    });
    const text = bare(shown.place(placeOf.changed)?.textContent ?? shown.text());
    for (const one of list.slice(0, 2)) {
      const title = bare(say.late(one) ?? '');
      expect(title).not.toBe('');
      expect(text.split(title), title).toHaveLength(3);
    }
  });
});

describe('An earlier request', () => {
  it('shows below its answer that the agent went on and broke off', async () => {
    const [first, ...others] = requests.page.turns.slice(-3);
    if (!first?.answer) throw new Error('no answer');
    const broke: PageTurn = {
      ...first,
      end: { how: 'stopped', at: first.answer.at },
      spoke: { id: 'last', at: first.answer.at, text: 'Now I look at the leap years.' },
    };
    const page = { ...requests.page, turns: [broke, ...others] };
    const shown = await open({ ...requests, page });
    const text = shown.place(placeOf.earlier)?.textContent ?? '';
    const places = [
      say.answered(broke),
      say.ended(page, broke),
      say.spoke(broke),
      broke.spoke?.text,
    ].map((sentence) => text.indexOf(sentence ?? 'none'));
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(places[0]).toBeGreaterThanOrEqual(0);
    expect(text).not.toContain(say.silent({ ...broke, answer: undefined }));
  });
});

describe('Activity', () => {
  it('names no request any more that the page does not have', async () => {
    const { page } = requests;
    const shown = await open(requests);
    await shown.toggle(wayFold(shown));
    const gone = page.turns.at(-1)?.asked?.text ?? '';
    expect(shown.text()).toContain(gone);
    await shown.change({ requests: page.requests - 1, turns: page.turns.slice(0, -1) });
    expect(shown.text()).not.toContain(gone);
  });

  it('holds nothing open while it is closed itself', async () => {
    const shown = await open(newRequest);
    expect(shown.html()).not.toMatch(/<details[^>]* open/);
    await shown.toggle(wayFold(shown));
    expect(shown.html().match(/<details[^>]* open/g)).toHaveLength(2);
  });

  it('says beside the result that the rest of an output was not kept', async () => {
    const [way] = passed.ways;
    const step = way?.entries.find((one) => one.is === 'step');
    if (!way || !step) throw new Error('no step');
    const printed = { text: '318 passed', of: 4_000, withheld: true } as const;
    const shown = await open({ ...passed, ways: [{ ...way, entries: [{ ...step, printed }] }] });
    await shown.toggle(wayFold(shown));
    const text = shown.place(placeOf.step(step.id))?.textContent ?? '';
    expect(text).toContain(say.withheld(printed));
    expect(text).toContain('318 passed');
    expect(text).not.toContain(say.left({ text: '', left: 3_990 }));
  });

  it('asks for the steps only when it is opened, and for those of one request alone', async () => {
    const shown = await open(requests);
    expect(shown.daemon.asked).toEqual([]);
    await shown.toggle(wayFold(shown));
    expect(shown.daemon.asked).toEqual([`steps of ${requests.page.turns.at(-1)?.id}`]);
  });

  it('goes on where a part ends', async () => {
    const [way] = long.ways;
    if (!way) throw new Error('no steps');
    const half = { ...way, entries: way.entries.slice(0, 4), more: way.entries.length - 4 };
    const shown = await open({ ...long, ways: [half] });
    await shown.toggle(wayFold(shown));
    shown.daemon.ways = [way];
    await shown.press(say.andMore(half.more, 'step') ?? '');
    expect(shown.daemon.asked.at(-1)).toBe(`steps of ${way.turn} after ${half.entries.at(-1)?.id}`);
    for (const { id, is } of way.entries)
      if (is === 'step') expect(shown.place(placeOf.step(id)), id).toBeDefined();
    expect(shown.text()).not.toContain(say.andMore(half.more, 'step'));
  });

  it('reads every part anew when the request has ended, with what was recorded late', async () => {
    const last = long.page.turns.at(-1);
    // Nothing in them is still at work.
    const entries = (long.ways[0]?.entries ?? []).filter((one) => one.is === 'step');
    const [step] = entries;
    if (!last || !step) throw new Error('no steps');
    const way = { turn: last.id, entries, more: 0 };
    const half = { ...way, entries: way.entries.slice(0, 4), more: way.entries.length - 4 };
    const others = long.page.turns.slice(0, -1);
    const atWork = { ...last, answer: undefined, end: undefined };
    const page = { ...long.page, turns: [...others, atWork] };
    const shown = await open({ ...long, page, ways: [half] });
    await shown.toggle(wayFold(shown));
    shown.daemon.ways = [way];
    await shown.press(say.andMore(half.more, 'step') ?? '');
    const late = { ...step, id: 'late' };
    shown.daemon.ways = [{ ...way, entries: [late, ...way.entries] }];
    await shown.change({});
    expect(shown.place(placeOf.step('late')) === undefined).toBe(true);
    await shown.change({ turns: long.page.turns });
    expect(shown.place(placeOf.step('late')) === undefined).toBe(false);
    for (const { id } of entries.slice(0, 6))
      expect(shown.place(placeOf.step(id)) !== undefined, id).toBe(true);
  });

  it('begins a part anew when the entry before it is gone', async () => {
    const [way] = long.ways;
    if (!way) throw new Error('no steps');
    const half = { ...way, entries: way.entries.slice(0, 4), more: way.entries.length - 4 };
    const shown = await open({ ...long, ways: [half] });
    await shown.toggle(wayFold(shown));
    shown.daemon.ways = [way];
    await shown.press(say.andMore(half.more, 'step') ?? '');
    const left = way.entries.filter(({ id }) => id !== half.entries.at(-1)?.id);
    shown.daemon.ways = [{ ...way, entries: left }];
    await shown.change({});
    await shown.settle();
    for (const { id, is } of left)
      if (is === 'step') expect(shown.place(placeOf.step(id)), id).toBeDefined();
    expect(shown.place(placeOf.step(half.entries.at(-1)?.id ?? ''))).toBeUndefined();
    expect(shown.text()).not.toContain(say.notDone('part', 'error'));
  });

  it('asks again with each new page, and what is open stays open', async () => {
    const shown = await open(passed);
    await shown.toggle(wayFold(shown));
    const [way] = passed.ways;
    const step = way?.entries.find((one) => one.is === 'step');
    if (!way || step?.is !== 'step') throw new Error('no step');
    await shown.toggle(shown.place(placeOf.step(step.id)));
    const before = shown.place(placeOf.step(step.id));
    const next = { ...step, id: 'one-more', title: 'One more step', raw: 'one-more:result' };
    shown.daemon.ways = [{ ...way, entries: [...way.entries, next] }];
    await shown.change({ way: { ...passed.page.way, steps: passed.page.way.steps + 1 } });
    expect(shown.text()).toContain('One more step');
    expect(shown.place(placeOf.step(step.id))).toBe(before);
    expect(before?.hasAttribute('open')).toBe(true);
    expect(wayFold(shown)?.hasAttribute('open')).toBe(true);
  });

  it('asks again only for the last request, and for the one before it once more', async () => {
    const shown = await open(requests);
    await shown.toggle(wayFold(shown));
    const [before, last] = requests.page.turns.slice(-2).map(({ id }) => id);
    const ofRequest = shown
      .place(placeOf.way)
      ?.findAll((node) => /\bsp-turn\b/.test(node.getAttribute('class') ?? ''))
      .at(-2);
    await shown.toggle(ofRequest);
    expect(shown.daemon.asked).toEqual([`steps of ${last}`, `steps of ${before}`]);
    /** What is asked for when this page comes. */
    const askedBy = async (page: Partial<SessionPage>) => {
      shown.daemon.asked.length = 0;
      await shown.change(page);
      return shown.daemon.asked;
    };
    expect(await askedBy({})).toEqual([`steps of ${last}`]);
    // Its last steps may have come together with the next request.
    const n = requests.page.requests + 1;
    const [turn] = requests.page.turns.slice(-1);
    const turns = [...requests.page.turns, { ...(turn as PageTurn), id: 'next', n }];
    expect(await askedBy({ turns, requests: n })).toContain(`steps of ${last}`);
    expect(await askedBy({})).not.toContain(`steps of ${last}`);
  });

  it('puts three steps that only looked into one line, and leaves an open one alone', async () => {
    const [way] = passed.ways;
    const step = way?.entries.find((one) => one.is === 'step');
    if (!way || step?.is !== 'step') throw new Error('no step');
    const look = (at: number): WayStep => ({
      ...step,
      id: `look-${at}`,
      title: `Look ${at}`,
      how: 'done',
      runs: [],
      files: 0,
      commit: undefined,
      exit: undefined,
    });
    const shown = await open({ ...passed, ways: [{ ...way, entries: [look(1), look(2)] }] });
    await shown.toggle(wayFold(shown));
    const together = `${say.many(3, 'step')}: `;
    expect(shown.text()).not.toContain(together);
    shown.daemon.ways = [{ ...way, entries: [look(1), look(2), look(3)] }];
    await shown.toggle(shown.place(placeOf.step('look-1')));
    await shown.change({});
    expect(shown.text()).not.toContain(together);
    await shown.toggle(shown.place(placeOf.step('look-1')));
    await shown.change({});
    expect(shown.text()).toContain(together);
    // Opened in that line, a step stays there, and so do the others.
    await shown.toggle(shown.place(placeOf.step('look-2')));
    shown.daemon.ways = [{ ...way, entries: [look(1), look(2), look(3), look(4)] }];
    await shown.change({});
    expect(shown.text()).toContain(`${say.many(4, 'step')}: `);
    expect(shown.place(placeOf.step('look-2'))?.hasAttribute('open')).toBe(true);
  });

  it('says that the daemon did not answer, and tries it again with the next page', async () => {
    const shown = await open(passed);
    shown.daemon.broken = true;
    await shown.toggle(wayFold(shown));
    expect(shown.text()).toContain(say.notDone('part', 'error'));
    shown.daemon.broken = false;
    await shown.change({});
    expect(shown.text()).not.toContain(say.notDone('part', 'error'));
  });

  describe('that did not come', () => {
    const lost = say.notDone('part', 'error');
    /** The daemon went away before somebody opened it. */
    const openLost = async (example: ExamplePage) => {
      useAppStore.setState({ listConnection: 'reconnecting' });
      const shown = await open(example);
      shown.daemon.broken = true;
      await shown.toggle(wayFold(shown));
      expect(shown.text()).toContain(lost);
      return shown;
    };
    const answers = async (shown: Awaited<ReturnType<typeof open>>) => {
      shown.daemon.broken = false;
      await act(async () => useAppStore.setState({ listConnection: 'open' }));
      await shown.settle();
    };
    afterEach(() => useAppStore.setState({ listConnection: 'connecting' }));

    it('comes when the daemon answers again', async () => {
      const shown = await openLost(passed);
      await answers(shown);
      expect(shown.text()).not.toContain(lost);
      expect(shown.place(placeOf.step(stepIn(passed)))).toBeDefined();
    });

    it('comes when somebody opens it once more', async () => {
      const shown = await openLost(passed);
      await shown.toggle(wayFold(shown));
      shown.daemon.broken = false;
      await shown.toggle(wayFold(shown));
      expect(shown.text()).not.toContain(lost);
      expect(shown.place(placeOf.step(stepIn(passed)))).toBeDefined();
    });

    it('comes also when it was a further part', async () => {
      const [way] = passed.ways;
      const at = way?.entries.findIndex((one) => one.id === stepIn(passed)) ?? -1;
      if (!way || at < 0) throw new Error('no step');
      const next = { ...(way.entries[at] as WayStep), id: 'later-1' };
      const first = { ...way, entries: way.entries.slice(0, at + 1), more: 1 };
      const shown = await open({ ...passed, ways: [first] });
      await shown.toggle(wayFold(shown));
      shown.daemon.broken = true;
      await shown.press(say.andMore(1, 'step') ?? '');
      expect(shown.text()).toContain(lost);
      shown.daemon.ways = [{ ...first, entries: [...first.entries, next], more: 0 }];
      await answers(shown);
      expect(shown.text()).not.toContain(lost);
      expect(shown.place(placeOf.step('later-1'))).toBeDefined();
    });
  });

  it('shows the beginning and the end of a long output, and the rest of it on a press', async () => {
    const [way] = long.ways;
    const step = way?.entries.find((one) => one.id === 'sync-5');
    if (!way || step?.is !== 'step' || !step.printed?.gap) throw new Error('no long output');
    const { text, gap } = step.printed;
    const left = 5_000;
    const shown = await open({
      ...long,
      ways: [{ ...way, entries: [{ ...step, printed: { ...step.printed, left } }] }],
    });
    await shown.toggle(wayFold(shown));
    const printed = () => bare(shown.place(placeOf.step(step.id))?.textContent ?? '');
    const press = say.left({ text: '', left }) ?? '';
    const parts = [text.slice(0, gap.at), say.gap(gap, left), text.slice(gap.at), press];
    const at = parts.map((part) => printed().lastIndexOf(bare(part)));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    shown.daemon.whole = { ...step, printed: { text: 'all of it', of: 'all of it'.length } };
    await shown.press(press);
    expect(printed()).toContain(bare('all of it'));
    expect(printed()).not.toContain(bare(say.gap(gap, left)));
  });

  it('has no empty place behind an output whose end is not there', async () => {
    const [way] = passed.ways;
    const step = way?.entries.find((one) => one.is === 'step');
    if (!way || !step) throw new Error('no step');
    const text = 'the beginning';
    const printed = { text, of: 4_000, gap: { at: text.length, n: 3_987 } };
    const shown = await open({ ...passed, ways: [{ ...way, entries: [{ ...step, printed }] }] });
    await shown.toggle(wayFold(shown));
    const at = shown.place(placeOf.step(step.id));
    const boxes = at?.findAll((node) => node.getAttribute('class') === 'sp-out-text');
    expect(boxes?.map(({ textContent }) => textContent)).toEqual([text]);
    expect(at?.textContent).toContain(say.gap(printed.gap));
  });

  it('offers no more of an output than was kept', async () => {
    const step = long.ways[0]?.entries.find((one) => one.id === 'sync-5');
    if (step?.is !== 'step' || !step.printed?.gap) throw new Error('no long output');
    const shown = await open(long);
    await shown.toggle(wayFold(shown));
    const printed = bare(shown.place(placeOf.step(step.id))?.textContent ?? '');
    expect(printed).toContain(bare(say.gap(step.printed.gap)));
    expect(printed).not.toContain(bare('more characters'));
  });

  it('shows the further steps of a subagent on a press', async () => {
    const [way] = long.ways;
    if (!way) throw new Error('no steps');
    const helped = way.entries.map((one) =>
      one.is === 'helper' && one.id === 'agent-look' ? { ...one, more: 1 } : one,
    );
    const shown = await open({ ...long, ways: [{ ...way, entries: helped }] });
    await shown.toggle(wayFold(shown));
    const helper = way.entries.find((one) => one.id === 'agent-look');
    const [first] = helper?.is === 'helper' ? helper.steps : [];
    if (helper?.is !== 'helper' || !first) throw new Error('no subagent');
    const next = { ...first, id: 'help-9', title: 'Read what was found' };
    shown.daemon.ways = [{ ...way, entries: [first as WayEntry, { ...helper, steps: [next] }] }];
    await shown.press(say.andMore(1, 'step') ?? '');
    expect(shown.place(placeOf.step('help-1'))).toBeDefined();
    expect(shown.place(placeOf.step('help-9'))).toBeDefined();
  });

  it('loads the steps of a subagent as far as the one to which a press leads', async () => {
    const [way] = long.ways;
    const helper = way?.entries.find((one) => one.id === 'agent-look');
    const [first] = helper?.is === 'helper' ? helper.steps : [];
    if (!way || helper?.is !== 'helper' || !first) throw new Error('no subagent');
    const far = { ...first, id: 'help-300', title: 'Run the last check' };
    const answer = (one: WayHelper): PageWay => ({
      ...way,
      entries: way.entries.map((entry) => (entry.id === one.id ? one : entry)),
    });
    const whole = answer({ ...helper, steps: [...helper.steps, far] });
    const shown = await open({ ...long, ways: [answer({ ...helper, more: 1 }), whole] });
    const at = (id: string) => shown.place(placeOf.step(id)) as { open?: boolean } | undefined;
    vi.stubGlobal('HTMLDetailsElement', shown.place(placeOf.way)?.constructor);
    Object.assign(Object.getPrototypeOf(shown.place(placeOf.way)), { scrollIntoView() {} });
    await shown.toggle(wayFold(shown));
    expect(at(far.id) === undefined).toBe(true);
    await act(async () => openStep(far.id));
    await shown.settle();
    expect(at(far.id)?.open).toBe(true);
    expect(shown.text()).not.toContain(say.andMore(1, 'step'));
  });

  it('opens for a step of an earlier request, and loads that request first', async () => {
    const shown = await open(requests);
    vi.stubGlobal('HTMLDetailsElement', shown.place(placeOf.way)?.constructor);
    Object.assign(Object.getPrototypeOf(shown.place(placeOf.way)), { scrollIntoView() {} });
    await act(async () => openStep('req-4'));
    await shown.settle();
    await shown.settle();
    expect(shown.daemon.asked).toContain('request of req-4');
    expect(shown.place(placeOf.step('req-4'))).toBeDefined();
    expect(shown.place(placeOf.step('req-3'))).toBeUndefined();
  });
});

describe('earlier requests', () => {
  it('have their titles one step below the title over all of them, and those of their answers one more', async () => {
    const text = '# The first half\n\nIt is done.\n\n# The second half\n\nIt is not.';
    const at = requests.page.turns.findIndex(({ answer }) => answer);
    const turns = requests.page.turns.map((turn, index) =>
      index === at && turn.answer ? { ...turn, answer: { ...turn.answer, text } } : turn,
    );
    const shown = await open({ ...requests, page: { ...requests.page, turns } });
    const titles = (place: string) =>
      (shown.place(place)?.findAll((node) => /^H\d$/.test(node.tagName)) ?? []).map(
        ({ tagName, textContent }) => [tagName, textContent],
      );
    const [over, ...inside] = titles(placeOf.earlier);
    expect(over).toEqual([
      'H2',
      `${turns.length - 1 + (requests.page.requests - turns.length)} Earlier`,
    ]);
    expect(inside.filter(([tag]) => tag === 'H3')).toHaveLength(turns.length - 1);
    expect(inside.filter(([tag]) => tag === 'H4').map(([, words]) => words)).toEqual([
      'The first half',
      'The second half',
    ]);
    expect(inside.filter(([tag]) => tag !== 'H3' && tag !== 'H4')).toEqual([]);
  });

  it('that are not on the page come on a press and stand before the others', async () => {
    const shown = await open(requests);
    const [first] = requests.page.turns;
    await shown.press(say.older((first?.n ?? 1) - 1) ?? '');
    expect(shown.daemon.asked).toEqual([`turns after ${first?.id}`]);
    const text = bare(shown.place(placeOf.earlier)?.textContent ?? '');
    const places = [...(requests.more?.turns ?? []), ...requests.page.turns.slice(0, -1)].map(
      (turn) => text.indexOf(bare(say.nth(requests.page, turn) ?? '')),
    );
    expect(places.every((at) => at >= 0)).toBe(true);
    expect(places).toEqual(places.toSorted((a, b) => a - b));
    expect(shown.findButtonByText(say.older(2) ?? '')).toBeUndefined();
  });

  it('begin anew when the first of them is gone, and say when nothing came', async () => {
    const shown = await open(requests);
    shown.daemon.broken = true;
    await shown.press(say.older(2) ?? '');
    expect(shown.daemon.told).toEqual([say.notDone('part', 'error')]);
    shown.daemon.broken = false;
    shown.daemon.gone = true;
    await shown.press(say.older(2) ?? '');
    shown.daemon.gone = false;
    await shown.press(say.older(2) ?? '');
    expect(shown.daemon.told).toHaveLength(1);
    expect(shown.findButtonByText(say.older(2) ?? '')).toBeUndefined();
  });

  it('show the rest of a shortened text on a press', async () => {
    const shown = await open(requests);
    await shown.press(say.left({ text: '', left: 640 }) ?? '');
    expect(shown.daemon.asked).toEqual([`turn ${requests.page.turns[1]?.id}`]);
    expect(shown.text()).not.toContain(say.left({ text: '', left: 640 }));
  });

  it('are none when there was one request', async () => {
    const shown = await open(passed);
    expect(shown.place(placeOf.earlier)).toBeUndefined();
  });

  it('hold the last one as soon as there is a new one', async () => {
    const shown = await open(newRequest);
    const [before] = newRequest.page.turns;
    const text = bare(shown.place(placeOf.earlier)?.textContent ?? '');
    expect(text).toContain(bare(near(plain(before?.asked?.text ?? ''), newRequest.page)));
  });
});

describe('the terms', () => {
  it('stand in the first session that uses them, and not in the next', async () => {
    const example = all
      .map(([, one]) => one)
      .find(({ page }) => (say.words(page)?.list.length ?? 0) > 0);
    if (!example) throw new Error('no example explains a word');
    const { title } = say.words(example.page) ?? {};
    const first = await open(example);
    expect(first.text()).toContain(title);
    await close?.();
    const again = await open(example);
    expect(again.text()).toContain(title);
    await close?.();
    const other = await open({ ...example, page: { ...example.page, id: 'claude-code:other' } });
    expect(other.text()).not.toContain(title);
  });

  it('go away for good on a press', async () => {
    const example = all
      .map(([, one]) => one)
      .find(({ page }) => (say.words(page)?.list.length ?? 0) > 0);
    if (!example) throw new Error('no example explains a word');
    const shown = await open(example);
    await shown.press(`${NAMES.hideTerms}, ${LABELS.ofWords}`);
    expect(shown.text()).not.toContain(say.words(example.page)?.title);
  });
});

describe('text of a person, an agent or a program', () => {
  it('is never a link that opens by itself, a picture or a piece of the page', async () => {
    const evil = '<img src=x onerror=alert(1)> ![a](https://a.test/x.png)';
    const [way] = failed.ways;
    const step = way?.entries.find((one) => one.is === 'step');
    if (!way || step?.is !== 'step') throw new Error('no step');
    const shown = await open({
      ...failed,
      ways: [
        {
          ...way,
          entries: [
            { is: 'said', id: 'm', at: step.at, text: evil },
            { ...step, title: evil, command: evil, printed: { text: evil, of: evil.length } },
          ],
        },
      ],
    });
    await shown.toggle(wayFold(shown));
    expect(shown.text()).toContain('onerror');
    expect(shown.place('root')?.findAll((node) => node.tagName === 'IMG')).toEqual([]);
  });

  it('gives a step without a title the first command in it that does something', () => {
    const { page } = failed;
    const step = failed.ways.flatMap(({ entries }) => entries).find((one) => one.is === 'step');
    if (step?.is !== 'step') throw new Error('no step');
    const called = (of: Partial<WayStep>) =>
      titleOf({ ...step, title: undefined, name: undefined, command: undefined, ...of }, page);
    expect(called({ command: 'cd web && mkdir -p out\nnpm run build', path: 'web' })).toBe(
      'npm run build',
    );
    expect(called({ command: "python3 - <<'E'\nprint(1)\nE" })).toBe(LABELS.script);
    expect(called({ path: 'web/a.ts' })).toBe('web/a.ts');
    expect(called({ title: 'Build it', command: 'npm run build' })).toBe('Build it');
  });

  it('gives an edit the time at which it was made, as the record does, and a command its start', () => {
    const step = failed.ways.flatMap(({ entries }) => entries).find((one) => one.is === 'step');
    if (step?.is !== 'step') throw new Error('no step');
    const [at, end] = ['2026-08-16T09:50:10.000Z', '2026-08-16T09:51:40.000Z'];
    const edit = { ...step, at, end, command: undefined, path: 'web/a.ts', files: 1 };
    expect(timeOf(edit)).toBe(end);
    expect(timeOf({ ...edit, end: undefined })).toBe(at);
    expect(timeOf({ ...edit, files: 0 })).toBe(at);
    expect(timeOf({ ...edit, command: 'npm run build' })).toBe(at);
  });

  it('breaks a long name at its joints', async () => {
    const [first] = named.page.files.list;
    if (!first) throw new Error('no file');
    const path = 'src/a-very-long-folder/theNameOfAFileThatNeverEndsAndGoesOn.config.ts';
    const shown = await open({
      ...named,
      page: { ...named.page, files: { ...named.page.files, list: [{ ...first, path }] } },
    });
    expect(shown.place(placeOf.file(path))?.innerHTML).toContain('<wbr>');
  });
});
