import { near, opening, plain } from '@salidium/core/facts';
import type {
  PageTurn,
  SessionPage,
  WayEntry,
  WayHelper,
  WaySaid,
  WayStep,
} from '@salidium/protocol';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { useAppStore } from '../../store/appStore.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { Told } from './Answer.tsx';
import type { Requests } from './Earlier.tsx';
import { goTo, notDone, placeOf, Recorded, Soft, say, Time, Unseen, useAround } from './parts.tsx';
import { written } from './Quoted.tsx';
import { Helper, isGone, isOpen, marksOf, Quiet, Step } from './Step.tsx';

/** The press that opens the menu in which all steps are asked for. */
const DETAILS = '.sp-details > button';
/** The keyboard is in no part of the page that can be seen. */
const isNowhere = () => {
  const at = document.activeElement;
  return !at || at === document.body || at.closest(`#${placeOf.way}`) !== null;
};

/** A step to which a press leads. */
export const useWanted = create<{ step?: string; turn?: string; helper?: WayHelper }>(() => ({}));

/** Takes another step in the place of the one before, or none. */
const want = (step?: string) => useWanted.setState({ step }, true);

/** Goes to a step. When its request was not opened yet, it is loaded first. */
export function openStep(step: string): void {
  if (goTo(placeOf.step(step))) return;
  want(step);
  goTo(placeOf.way);
}

/** Another agent that took a step. */
const tookOf =
  (step: string) =>
  (entry: WayEntry): entry is WayHelper =>
    entry.is === 'helper' && entry.steps.some(({ id }) => id === step);

interface Chunk {
  entries: WayEntry[];
  more: number;
}

const isRunning = (entry: WayEntry): boolean =>
  entry.is === 'step'
    ? entry.how === 'open'
    : entry.is === 'helper' && (!entry.report || entry.steps.some(isRunning));

/**
 * The steps of a request, once somebody asked for them, a part at a time. With each new page the
 * parts in which something can have changed come again: the last one, and those that still run.
 * `opened`: how often somebody opened all of it.
 */
function useSteps(page: SessionPage, turn: PageTurn, wanted: boolean, opened: number) {
  const { client } = useAround();
  const isThere = useAppStore((s) => s.listConnection === 'open');
  const [chunks, setChunks] = useState<Chunk[]>([]);
  /** The part that did not come, and why. */
  const [lost, setLost] = useState<{ at: number; why: string }>();
  const latest = useRef(chunks);
  latest.current = chunks;
  const missing = useRef<number>(undefined);
  missing.current = lost?.at;
  /** How often each part was asked for. Only the answer to the last question counts. */
  const asked = useRef<number[]>([]);
  const { id, version } = page;

  const ask = useCallback(
    async (at: number, again = false): Promise<void> => {
      const after = latest.current[at - 1]?.entries.at(-1)?.id;
      const mine = (asked.current[at] ?? 0) + 1;
      asked.current[at] = mine;
      try {
        const { entries, more } = await client.steps(id, { turn: turn.id, after });
        if (asked.current[at] !== mine) return;
        setLost(undefined);
        latest.current = [...latest.current];
        latest.current[at] = { entries, more };
        setChunks(latest.current);
      } catch (error) {
        if (asked.current[at] !== mine) return;
        if (!isGone(error) || at === 0 || again)
          return setLost({ at, why: notDone('part', error) });
        await ask(at - 1);
        await ask(at, true);
      }
    },
    [client, id, turn.id],
  );

  // The first part, and one that did not come: again with each new page, once Salidium answers again,
  // and when somebody opens it once more.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each of them is a reason to ask again.
  useEffect(() => {
    if (!wanted) return;
    const at = missing.current ?? (latest.current.length ? undefined : 0);
    if (at !== undefined) void ask(at);
  }, [wanted, ask, version, isThere, opened]);

  const isOver = turn.answer !== undefined || turn.end !== undefined;
  const wasOver = useRef(isOver);
  const isLast = turn.n === page.requests;
  const wasLast = useRef(isLast);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new version may hold new steps.
  useEffect(() => {
    if (!wanted) return;
    const known = latest.current;
    const isOverNow = isOver && !wasOver.current;
    wasOver.current = isOver;
    // Nothing new comes to a request that lies behind, except what belongs to its very end.
    const mayGrow = isLast || wasLast.current;
    wasLast.current = isLast;
    if (isOverNow && known.length > 1) {
      // What was recorded late stands at its time, also in a part that seemed complete.
      void (async () => {
        for (const at of known.keys()) await ask(at);
      })();
      return;
    }
    known.forEach((chunk, at) => {
      if ((mayGrow && at === known.length - 1) || chunk.entries.some(isRunning)) void ask(at);
    });
  }, [wanted, ask, version, isOver, isLast]);

  const seen = new Set<string>();
  const entries = chunks
    .flatMap((chunk) => chunk.entries)
    .filter(({ id }) => !seen.has(id) && seen.add(id));
  return {
    entries,
    more: chunks.at(-1)?.more ?? 0,
    none: chunks.length ? say.noSteps({ turn: turn.id, entries, more: 0 }) : undefined,
    lost: lost?.why,
    load: () => ask(latest.current.length),
  };
}

type Item = WayStep | WayHelper | WayStep[];
type Line =
  | { is: 'day'; at: string }
  | { is: 'said'; one: WaySaid }
  | { is: 'record'; items: Item[] };

const LOOKS = 3;

/**
 * The words of the agent on the page, and what it ran between them on the shaded ground. Steps that
 * only looked are joined, except those that `standsAlone` names.
 */
function linesOf(
  entries: readonly WayEntry[],
  day: string,
  working: boolean,
  standsAlone: (step: string) => boolean,
): Line[] {
  const lines: Line[] = [];
  let looks: WayStep[] = [];
  let date = day;
  const put = (item: Item) => {
    const last = lines.at(-1);
    if (last?.is === 'record') last.items.push(item);
    else lines.push({ is: 'record', items: [item] });
  };
  const flush = () => {
    if (looks.length < LOOKS) looks.forEach(put);
    else put(looks);
    looks = [];
  };
  for (const entry of entries) {
    const next = say.day(entry.at);
    if (next !== date) {
      flush();
      lines.push({ is: 'day', at: entry.at });
      date = next;
    }
    if (entry.is === 'step' && !marksOf(entry, working).length && !standsAlone(entry.id)) {
      looks.push(entry);
      continue;
    }
    flush();
    if (entry.is === 'said') lines.push({ is: 'said', one: entry });
    else put(entry);
  }
  flush();
  return lines;
}

function Items({
  page,
  turn,
  items,
  working,
  sought,
}: {
  page: SessionPage;
  turn: string;
  items: readonly Item[];
  working: boolean;
  /** Another agent with the steps up to the one to which a press leads. */
  sought?: WayHelper;
}) {
  return (
    <Recorded className="sp-ledger">
      {items.map((item) => {
        if (Array.isArray(item))
          return <Quiet key={`${item[0]?.id} on`} page={page} steps={item} working={working} />;
        if (item.is === 'helper')
          return (
            <Helper
              key={item.id}
              page={page}
              turn={turn}
              helper={item}
              working={working}
              sought={item.id === sought?.id ? sought : undefined}
            />
          );
        return <Step key={item.id} page={page} step={item} working={working} />;
      })}
    </Recorded>
  );
}

/** What was done for one request, in its order. */
function Steps({
  page,
  turn,
  day,
  wanted,
  opened,
}: {
  page: SessionPage;
  turn: PageTurn;
  /** The day that already stands over these steps. */
  day: string;
  wanted: boolean;
  opened: number;
}) {
  const { entries, more, none, lost, load } = useSteps(page, turn, wanted, opened);
  const target = useWanted((s) => (s.turn === turn.id ? s.step : undefined));
  const sought = useWanted((s) => (s.turn === turn.id ? s.helper : undefined));
  const working = page.state === 'works' && turn.n === page.requests;
  // What the person opened stays where it is: in its line, or in the line that joins it with others.
  const joined = useRef<ReadonlySet<string>>(new Set());
  const lines = linesOf(
    entries,
    day,
    working,
    (step) => isOpen(placeOf.step(step)) && !joined.current.has(step),
  );
  useLayoutEffect(() => {
    joined.current = new Set(
      lines
        .flatMap((line) =>
          line.is === 'record' ? line.items.flatMap((one) => (Array.isArray(one) ? one : [])) : [],
        )
        .map(({ id }) => id),
    );
  });

  // The step that was asked for may stand in a later part.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each part that comes may hold it.
  useEffect(() => {
    if (!target || !entries.length) return;
    if (goTo(placeOf.step(target)) || !more) want();
    else void load();
  }, [target, entries.length, more]);

  return (
    <>
      {lines.map((line): ReactNode => {
        if (line.is === 'day')
          return (
            <p className="sp-note sp-day" key={line.at}>
              {say.day(line.at)}
            </p>
          );
        if (line.is === 'record') {
          const [first] = line.items;
          const key = Array.isArray(first) ? first[0]?.id : first?.id;
          return (
            <Items
              key={key}
              page={page}
              turn={turn.id}
              items={line.items}
              working={working}
              sought={sought}
            />
          );
        }
        const above = say.above(turn, line.one);
        if (above)
          return (
            <p className="sp-note" key={line.one.id}>
              {above}
            </p>
          );
        return (
          <div className="sp-said" key={line.one.id} lang={written(line.one.text).lang}>
            <Time at={line.one.at}>{say.clock(line.one.at)}</Time>
            <div>
              <Told words={line.one} />
            </div>
          </div>
        );
      })}
      {none && <p className="sp-note">{none}</p>}
      {lost && <p className="sp-note">{lost}</p>}
      {more > 0 && (
        <button type="button" className="sp-press" onClick={() => void load()}>
          {say.andMore(more, 'step')}
        </button>
      )}
    </>
  );
}

/** One of several requests: a line of its own, and its steps come when it is opened. */
function Request({
  page,
  turn,
  day,
  wanted,
  opened,
}: {
  page: SessionPage;
  turn: PageTurn;
  day?: string;
  wanted: boolean;
  opened: number;
}) {
  const last = turn.n === page.requests;
  const [open, setOpen] = useState(last);
  const target = useWanted((s) => s.step !== undefined && s.turn === turn.id);
  // Nothing counts as opened by the person while the whole Activity is closed.
  const isOpen = wanted && (open || target);
  const own = turn.at ? say.day(turn.at) : day;
  return (
    <>
      {turn.at && own !== day && <p className="sp-note sp-day">{own}</p>}
      <details
        className="sp-fold sp-turn"
        open={isOpen}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary>
          {turn.at && <Time at={turn.at}>{say.clock(turn.at)}</Time>}
          <span className="sp-what">
            {turn.asked ? (
              <Soft text={near(plain(opening(turn.asked.text)), page)} />
            ) : (
              say.noRequest(turn.asked)
            )}
          </span>
          <span className="sp-is">{say.many(turn.did.steps, 'step')}</span>
        </summary>
        <Steps page={page} turn={turn} day={own ?? ''} wanted={isOpen} opened={opened} />
      </details>
    </>
  );
}

/**
 * The way from the request to the answer, by request. It stands in the record once somebody asked
 * for it, and goes again when it is closed.
 */
export function Way({ page, requests }: { page: SessionPage; requests: Requests }) {
  const { client } = useAround();
  const [opened, setOpened] = useState(0);
  const { step, turn } = useWanted();
  const { turns, older, load } = requests;

  // Which request holds the step that was asked for.
  useEffect(() => {
    if (!step || turn) return;
    let late = false;
    client.steps(page.id, { step }).then(
      ({ turn, entries }) => {
        if (!late) useWanted.setState({ turn, helper: entries.find(tookOf(step)) });
      },
      () => {
        if (!late) want();
      },
    );
    return () => {
      late = true;
    };
  }, [client, page.id, step, turn]);
  // It may be one of the older requests, which are not on the page yet.
  useEffect(() => {
    if (!step || !turn || turns.some(({ id }) => id === turn)) return;
    if (older) load();
    else want();
  }, [step, turn, turns, older, load]);
  useEffect(() => () => want(), []);

  const what = say.way(page);
  if (!what) return null;
  const [only] = turns;
  const wanted = opened > 0 || step !== undefined;
  const body = (
    <>
      <p className="sp-note">{say.whose(page)}</p>
      {page.requests === 1 && only ? (
        <Steps
          page={page}
          turn={only}
          day={only.at ? say.day(only.at) : ''}
          wanted={wanted}
          opened={opened}
        />
      ) : (
        <>
          {older > 0 && (
            <button type="button" className="sp-press" onClick={load}>
              {say.older(older)}
            </button>
          )}
          {turns.map((one, at) => {
            const before = turns[at - 1]?.at;
            return (
              <Request
                key={one.id}
                page={page}
                turn={one}
                day={before && say.day(before)}
                wanted={wanted}
                opened={opened}
              />
            );
          })}
        </>
      )}
    </>
  );
  return (
    <section id={placeOf.way} className="sp-all" aria-label={NAMES.allSteps}>
      <details
        className="sp-ln-of is-wide sp-way"
        onToggle={({ currentTarget: steps }) => {
          if (steps.open) setOpened((n) => n + 1);
          // Closed it is gone, so the keyboard goes back to where it was asked for.
          else if (isNowhere())
            steps.closest('.sp-record')?.querySelector<HTMLElement>(DETAILS)?.focus();
        }}
      >
        <summary className="sp-ln is-text">
          <span className="sp-ln-time" /> <h2 className="sp-ln-name">{NAMES.allSteps}</h2>
          <Icon name="close" />
        </summary>
        <div className="sp-inside sp-steps">
          <Unseen>{`${what}. `}</Unseen>
          {body}
        </div>
      </details>
    </section>
  );
}
