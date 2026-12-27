import { blocks, inOneLine, LABELS, type NotDone, near } from '@salidium/core/facts';
import type { SessionPage as Page, PageTurn, SessionSummary } from '@salidium/protocol';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import '../../styles/page.css';
import { usePageMemory } from '../../lib/pageMemory.ts';
import { keyboardIsIn } from '../../lib/shortcuts.ts';
import { usePublishedHeight } from '../../lib/usePublishedHeight.ts';
import { useAppStore } from '../../store/appStore.ts';
import { DeleteQuestion } from '../DeleteQuestion.tsx';
import { Loading } from '../Loading.tsx';
import { SessionError } from '../SessionError.tsx';
import { SessionsBeside } from '../sessions/SessionsPage.tsx';
import { WhereItSitsPanel } from '../WhereItSitsPanel.tsx';
import { Aloud } from './Aloud.tsx';
import { Parts, type Read, read, startOf, Titles, Told } from './Answer.tsx';
import { Ask } from './Ask.tsx';
import { Bar } from './Bar.tsx';
import { Below } from './Below.tsx';
import { Facts } from './Facts.tsx';
import { More } from './More.tsx';
import { NoticeLine } from './NoticeLine.tsx';
import { useAsOpenPage } from './openPage.ts';
import {
  Absent,
  Ending,
  keyed,
  Left,
  notDone,
  OfSession,
  Printed,
  placeOf,
  Recorded,
  say,
  useAround,
  Who,
} from './parts.tsx';
import { namesOne, Passage, Quoted, Quoting, quotesOf, written } from './Quoted.tsx';
import { Request } from './Request.tsx';
import { useKeyboardStays } from './useKeyboardStays.ts';
import { useNeighbours } from './useNeighbours.ts';
import { useOpenAll } from './useOpenAll.ts';
import { KEYS, usePageKeys } from './usePageKeys.ts';
import { useSessionPage } from './useSessionPage.ts';

/** There the list stands beside the page. In a narrower window it has a page of its own. */
const hasRoom = () => window.matchMedia('(min-width: 1100px)').matches;

const folderName = ({ repoRoot, cwd }: SessionSummary) =>
  (repoRoot ?? cwd).split('/').filter(Boolean).at(-1) ?? cwd;

/** What stands in the bar, over the page and in the tab of the browser. */
function headOf(page: Page | undefined, summary: SessionSummary | undefined) {
  if (page) {
    const name = page.name ?? page.first;
    return { project: page.project, name: name ? near(name, page) : say.noRequest(undefined) };
  }
  const name = summary?.row?.name ?? summary?.row?.first ?? summary?.title;
  return summary && name ? { project: folderName(summary), name: inOneLine(name) } : undefined;
}

/** What the agent waits for, or had asked for when it ended. It stands over everything else. */
function Waiting({ page }: { page: Page }) {
  const { waits } = page;
  if (!waits) return null;
  const there = say.there(page);
  return (
    <div className="sp-now">
      <Who title>{say.waits(page)}</Who>
      {waits.words && (
        <Passage>
          <p className="sp-request" {...written(waits.words)}>
            <Quoted text={waits.words} />
          </p>
        </Passage>
      )}
      {waits.command && (
        <Recorded className="sp-piece">
          <Printed text={near(waits.command, page)} name={LABELS.command} />
        </Recorded>
      )}
      {waits.left !== undefined && <p className="sp-note">{say.notAll(waits)}</p>}
      {waits.more !== undefined && <p className="sp-note">{say.andMore(waits.more, 'question')}</p>}
      {there && <p className="sp-note">{there}</p>}
    </div>
  );
}

/** Whether the agent is at work, or how it ended without an answer to the last that it did. */
function Status({ page, turn }: { page: Page; turn: PageTurn }) {
  const works = say.paused(page, say.shown(page)) ?? say.works(page);
  if (works) return <Who title>{works}</Who>;
  const { end } = turn;
  // What stands over a page with a wait says already that no answer is recorded.
  const silent = page.waits ? undefined : say.silent(turn);
  if (!end || (page.waits && end.how === 'silent')) return null;
  const ended = say.ended(page, turn);
  return (
    <>
      <Who title>{silent ?? ended}</Who>
      {silent && <p className="sp-note">{ended}</p>}
      {end.error && (
        <Recorded className="sp-piece">
          <Printed text={near(end.error, page)} />
        </Recorded>
      )}
    </>
  );
}

/** The beginning of the answer, or the last words of the agent while there is none. */
function Start({ page, turn, answer }: { page: Page; turn: PageTurn; answer?: Read }) {
  const words = turn.answer ?? turn.spoke;
  return (
    <div className="sp-start" lang={words && written(words.text).lang}>
      <Status page={page} turn={turn} />
      {turn.answer && answer && (
        <>
          <Who title>{say.answered(turn)}</Who>
          <Titles of={answer} text={turn.answer.text} key={turn.id} />
          <Parts of={answer} to={startOf(answer)} named />
        </>
      )}
      {!turn.answer && turn.spoke && (
        <>
          <Who title>{say.spoke(turn)}</Who>
          <Told words={turn.spoke} page={page} />
        </>
      )}
    </div>
  );
}

/** The rest of the answer, what the agent added to it, and its last words when it went on after it. */
function Rest({
  page,
  turn,
  answer,
  load,
}: {
  page: Page;
  turn: PageTurn;
  answer?: Read;
  load: () => void;
}) {
  const from = answer ? startOf(answer) : 0;
  const goesOn = answer && say.goesOn(answer.parts.length - from);
  const left = [turn.answer, ...turn.later, turn.spoke].find((one) => one?.left);
  const less = turn.less?.later;
  const spoke = turn.answer && turn.spoke;
  if (!goesOn && !turn.later.length && !left && !less && !spoke) return null;
  return (
    <div className="sp-rest" lang={turn.answer && written(turn.answer.text).lang}>
      {answer && goesOn && (
        <>
          <h2 className="sp-who sp-goes">{goesOn}</h2>
          <Parts of={answer} from={from} named />
        </>
      )}
      {keyed(turn.later, (one) => one.at).map(([key, one]) => (
        <div className="sp-added" key={key}>
          <Who>{say.addedLater(turn, one)}</Who>
          <Told words={one} page={page} />
        </div>
      ))}
      <Absent n={less} what="message" />
      {spoke && (
        <div className="sp-added">
          <Who>{say.spoke(turn)}</Who>
          <Told words={spoke} page={page} />
        </div>
      )}
      <Left words={left} load={load} />
    </div>
  );
}

/** What the page is, until the person has read it once. */
function Help({ names }: { names: boolean }) {
  const { helpClosed, closeHelp } = usePageMemory();
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  if (helpClosed) return null;
  return (
    <p className="sp-help">
      {say.help(names, !paired).join(' ')}{' '}
      <button type="button" className="sp-press" onClick={closeHelp} data-once>
        {LABELS.close}
        <Ending>{LABELS.ofHelp}</Ending>
      </button>
    </p>
  );
}

/** The last request. Once somebody asked for its whole texts, they come again with each new page. */
function useLastTurn(page: Page): [turn: PageTurn | undefined, load: () => void] {
  const { client, tell } = useAround();
  const [wanted, setWanted] = useState(false);
  const [whole, setWhole] = useState<PageTurn>();
  const last = page.turns.at(-1);
  const { id, version } = page;
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new version may hold new words.
  useEffect(() => {
    if (!wanted || !last) return;
    let late = false;
    client.turn(id, last.id).then(
      (turn) => {
        if (!late) setWhole(turn);
      },
      (error) => {
        if (late) return;
        tell({ text: notDone('part', error) });
        // What did not come can be asked for again.
        setWhole(undefined);
        setWanted(false);
      },
    );
    return () => {
      late = true;
    };
  }, [client, tell, wanted, id, last?.id, version]);
  const turn = whole && whole.id === last?.id ? { ...whole, end: last.end } : last;
  return [turn, useCallback(() => setWanted(true), [])];
}

function Body({ page, now, again }: { page: Page; now: number; again: () => void }) {
  const side = usePublishedHeight('--sp-side');
  const [turn, load] = useLastTurn(page);
  const answer = useMemo(() => turn?.answer && read(turn.answer, page), [turn, page]);
  const quotes = useMemo(() => quotesOf(page), [page]);
  const names = useMemo(
    () =>
      page.turns.some((one) =>
        [one.asked, ...one.added, one.answer, ...one.later, one.spoke].some(
          (words) => words && blocks(words).some((b) => 'text' in b && namesOne(quotes, b.text)),
        ),
      ),
    [page, quotes],
  );
  if (!turn) return null;
  return (
    <Quoting value={quotes}>
      <div className="sp-top">
        <Waiting page={page} />
        <Request page={page} turn={turn} load={load} key={turn.id} />
        <Ask page={page} again={again} />
      </div>
      <Start page={page} turn={turn} answer={answer} />
      <div className="sp-side" ref={side}>
        <Facts page={page} />
        <Help names={names} />
      </div>
      <Rest page={page} turn={turn} answer={answer} load={load} />
      <div className="sp-below">
        <Below page={page} now={now} />
      </div>
    </Quoting>
  );
}

function Keys({ paired }: { paired: boolean }) {
  const on = useAppStore((s) => s.singleKeyShortcuts);
  if (!on) return null;
  return (
    <p className="sp-keys">
      {KEYS.filter(([, what]) => !paired || what !== LABELS.keyAway).map(
        ([keys, what]): ReactNode => (
          <span key={keys}>
            {keys.split(' ').map((key) => (
              <kbd key={key}>{key}</kbd>
            ))}{' '}
            {what}
          </span>
        ),
      )}
    </p>
  );
}

/** The page of one session. */
export function SessionPage({ id, now }: { id: string; now: number }) {
  const { client, to, at, tell } = useAround();
  const main = useRef<HTMLElement>(null);
  const { page, fresh, error, show, again } = useSessionPage(id, main, now);
  /** The session that the person was asked about, whether to delete it. */
  const [asked, setAsked] = useState<string>();
  // When the gate takes the place of the page, the question is over. Nobody finds it open after that.
  useLayoutEffect(() => () => setAsked(undefined), []);
  const summary = useAppStore((s) => s.sessions[id]);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const toggleList = useAppStore((s) => s.toggleSidebar);
  const mapOpen = useAppStore((s) => s.panel === 'where');
  const closePanel = useAppStore((s) => s.closePanel);
  const neighboursOf = useNeighbours(id);
  const { next } = neighboursOf(id);
  const head = headOf(page, summary);
  const title = head && `${head.project}: ${head.name}`;
  const away = summary?.away ?? page?.away;
  const isGone = error?.kind === 'not-found' || error?.kind === 'deleted';
  /** A paired device changes nothing, and what is gone cannot be put away. */
  const canPutAway = !paired && !isGone;
  const hasChangedFiles = page !== undefined && page.files.sum.files > 0;

  useEffect(() => {
    if (page && !hasChangedFiles && mapOpen) closePanel();
  }, [page, hasChangedFiles, mapOpen, closePanel]);

  useAsOpenPage(page);
  useKeyboardStays(main);
  // The keyboard scrolls the page from the start, and a reader of the screen begins at its title.
  useEffect(() => {
    if (!keyboardIsIn('.sp-bar')) main.current?.focus({ preventScroll: true });
  }, []);
  const tab = head && `${head.name} · ${head.project}`;
  useEffect(() => {
    if (!tab) return;
    document.title = tab;
    return () => {
      document.title = 'Salidium';
    };
  }, [tab]);

  const goTo = (one: SessionSummary | undefined) => {
    window.location.hash = to(one?.id);
  };
  const failed = (what: NotDone) => (error: unknown) => tell({ text: notDone(what, error) });
  const putAway = async () => {
    if (!canPutAway) return;
    await client.putAway(id, !away);
    if (away) return;
    // The answer can come after the person went somewhere else.
    if (next && at() === id) goTo(next);
    tell({
      text: say.putAway((head?.name ?? '').replace(/\.$/, '')),
      act: {
        label: LABELS.takeBack,
        run: () => void client.putAway(id, false).catch(failed('restore')),
      },
    });
  };
  const press = () => void putAway().catch(failed(away ? 'restore' : 'archive'));
  const openAll = useOpenAll(main, page?.turns.at(-1)?.id);
  usePageKeys({
    openAll,
    // The next key can come before the page of the last one stands. It goes on from the address,
    // and nothing is put away that is not shown yet.
    step: (by) => {
      const around = neighboursOf(at() ?? id);
      const one = by === 1 ? around.next : around.previous;
      if (one) goTo(one);
    },
    list: () => (hasRoom() ? toggleList() : goTo(undefined)),
    putAway: () => {
      if (at() === id) press();
    },
    // The field has the keyboard before the next letter comes, or the letters of a word would be keys.
    find: () => {
      flushSync(() => {
        if (hasRoom()) {
          if (!useAppStore.getState().sidebarOpen) toggleList();
          return;
        }
        goTo(undefined);
        // The browser tells of the new address only later.
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      const field = document.querySelector<HTMLInputElement>('.sp-find input');
      field?.focus();
      // The word of an earlier search makes way for the new one.
      field?.select();
    },
  });
  return (
    <OfSession value={id}>
      <div className="sp">
        <button
          type="button"
          className="sp-skip"
          onClick={() => main.current?.focus({ preventScroll: true })}
        >
          {LABELS.skip}
        </button>
        <Bar
          title={title}
          folder={page?.cwd ?? summary?.cwd}
          failed={page || error?.kind === 'format' ? error?.kind : undefined}
        >
          <More id={id} page={page} title={head?.name} remove={() => setAsked(id)} />
          {canPutAway && (
            <button type="button" onClick={press}>
              {away ? LABELS.takeBack : LABELS.putAway}
            </button>
          )}
          {next && (
            <a href={to(next.id)} className="sp-next">
              {LABELS.next}
              {next.title && <span {...written(next.title)}>: {inOneLine(next.title)}</span>}
            </a>
          )}
        </Bar>
        <div className="sp-frame">
          <SessionsBeside current={id} now={now} />
          <NoticeLine />
          <main
            className="sp-main sp-session session-content"
            tabIndex={-1}
            ref={main}
            aria-labelledby={placeOf.session}
          >
            <h1 className="sr-only" id={placeOf.session}>
              {title}
            </h1>
            {fresh && (
              <button type="button" className="sp-btn sp-fresh" onClick={show}>
                {say.asksNow(fresh.turns.at(-1)?.at ?? fresh.last ?? '')}
              </button>
            )}
            {page ? (
              <Body page={page} now={now} again={again} />
            ) : error?.kind === 'deleted' ? (
              <div className="sp-top">
                <p className="sp-request">{say.deleted()}</p>
                <button type="button" className="sp-btn" onClick={() => goTo(undefined)}>
                  {LABELS.sessions}
                </button>
              </div>
            ) : error && error.kind !== 'format' ? (
              <SessionError
                error={{ message: error.message, kind: error.kind }}
                onRetry={again}
                onBack={() => goTo(undefined)}
              />
            ) : (
              <div className="sp-top">
                {head && <p className="sp-request">{head.name}</p>}
                {!error && <Loading label={LABELS.loading} />}
              </div>
            )}
            {page && <Keys paired={paired} />}
          </main>
        </div>
        <Aloud page={fresh ?? page} deleted={error?.kind === 'deleted'} />
        {page && hasChangedFiles && (
          <WhereItSitsPanel
            sessionId={id}
            changedKey={`${page.files.sum.files} ${page.files.sum.added} ${page.files.sum.removed}`}
          />
        )}
        <DeleteQuestion
          open={asked === id && !isGone}
          sessionId={id}
          title={head?.name}
          onClose={() => setAsked(undefined)}
          onDeleted={() => {
            setAsked(undefined);
            goTo(next);
          }}
        />
      </div>
    </OfSession>
  );
}
