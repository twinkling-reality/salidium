import { inOneLine, LABELS, type NotDone, near, programName } from '@salidium/core/facts';
import type { SessionPage as Page, PageTurn, SessionSummary } from '@salidium/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import '../../styles/page.css';
import '../../styles/below.css';
import '../../styles/record.css';
import '../../styles/drawing.css';
import { questionOf } from '../../lib/finding.ts';
import { keyboardIsIn } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import { DeleteQuestion } from '../DeleteQuestion.tsx';
import { NAMES } from '../names.ts';
import { SessionError } from '../SessionError.tsx';
import { SessionsBeside } from '../sessions/SessionsPage.tsx';
import { hasRoom, Unfold, useNarrow } from '../Unfold.tsx';
import { WhereItSitsPanel } from '../WhereItSitsPanel.tsx';
import { Aloud } from './Aloud.tsx';
import { Parts, read, Titles, Told } from './Answer.tsx';
import { Ask } from './Ask.tsx';
import { Behind } from './Behind.tsx';
import { Details } from './Details.tsx';
import { Drawing } from './Drawing.tsx';
import { EarlierFold, type Requests, useRequests } from './Earlier.tsx';
import { ExplainedWords } from './ExplainedWords.tsx';
import { Head } from './Head.tsx';
import { NoticeLine } from './NoticeLine.tsx';
import { useAsOpenPage } from './openPage.ts';
import {
  Absent,
  goTo,
  keyed,
  Left,
  notDone,
  OfSession,
  Printed,
  placeOf,
  Recorded,
  say,
  Unseen,
  useAround,
  useEscape,
  Who,
} from './parts.tsx';
import { Quoted, Quoting, quotesOf, written } from './Quoted.tsx';
import { Record } from './Record.tsx';
import { Request } from './Request.tsx';
import { useKeyboardStays } from './useKeyboardStays.ts';
import { useNeighbours } from './useNeighbours.ts';
import { useOpenAll } from './useOpenAll.ts';
import { usePageKeys } from './usePageKeys.ts';
import { useSessionPage } from './useSessionPage.ts';
import { useShine } from './useShine.ts';
import { NoneWritten } from './Written.tsx';

const folderName = ({ repoRoot, cwd }: SessionSummary) =>
  (repoRoot ?? cwd).split('/').filter(Boolean).at(-1) ?? cwd;

function headOf(page: Page | undefined, summary: SessionSummary | undefined) {
  if (page) {
    const name = page.name ?? page.first;
    return { project: page.project, name: name ? near(name, page) : say.noRequest(undefined) };
  }
  const name = summary?.row?.name ?? summary?.row?.first ?? summary?.title;
  return summary && name ? { project: folderName(summary), name: inOneLine(name) } : undefined;
}

/** The last request. What the page left out of its texts comes on a press, and again with each new page. */
function useLastTurn(page: Page): [turn: PageTurn | undefined, load: () => void] {
  const { client, tell } = useAround();
  const [wanted, setWanted] = useState(false);
  const [whole, setWhole] = useState<PageTurn>();
  const last = page.turns.at(-1);
  const { id, version } = page;
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch on page version change.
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

/** What the agent answered, what it added later, and what it said last when no answer came. */
function Answer({ turn, load }: { turn: PageTurn; load: () => void }) {
  const { answer: words, later, spoke } = turn;
  const answer = useMemo(() => words && read(words), [words]);
  const left = [words, ...later, spoke].find((one) => one?.left);
  const first = words ?? spoke;
  const who = words ? say.answered(turn) : spoke && say.spoke(turn);
  return (
    <div className="sp-review-answer" lang={first && written(first.text).lang}>
      {/* Its place shows whose words these are. Those who hear the page do not see it. */}
      {who && (
        <Who title>
          <Unseen>{who}</Unseen>
        </Who>
      )}
      {words && answer && (
        <>
          <Titles of={answer} text={words.text} key={turn.id} />
          <Parts of={answer} named />
        </>
      )}
      {!words && spoke && <Told words={spoke} />}
      {keyed(later, (one) => one.at).map(([key, one]) => (
        <div className="sp-added" key={key}>
          <Who>{say.addedLater(turn, one)}</Who>
          <Told words={one} />
        </div>
      ))}
      <Absent n={turn.less?.later} what="message" />
      {words && spoke && (
        <div className="sp-added">
          <Who>{say.spoke(turn)}</Who>
          <Told words={spoke} />
        </div>
      )}
      <Left words={left} load={load} />
    </div>
  );
}

/**
 * What a yes would run: the command as it was recorded, all of it that is there, and below it what
 * the agent says that it is for.
 */
function Wanted({ page, waits }: { page: Page; waits: NonNullable<Page['waits']> }) {
  const { command = '', words } = waits;
  return (
    <>
      <p>
        {programName(page.program)} {page.state === 'ended' ? 'asked' : 'asks'} to run
      </p>
      <Recorded>
        <div className="sp-wanted" data-of="asked">
          <Printed className="sp-code" text={near(command, page)} name={LABELS.command} />
        </div>
        {waits.left !== undefined && <p className="sp-note">{say.notAll(waits)}</p>}
      </Recorded>
      {words && (
        <p {...written(words)}>
          “<Quoted text={words} />”
        </p>
      )}
    </>
  );
}

/** What the agent waits for, or how it came to its end without an answer. `asks`: its answer asks something. */
function End({ page, turn, asks }: { page: Page; turn: PageTurn; asks: boolean }) {
  const { waits } = page;
  const { end } = turn;
  if (asks)
    return (
      <div className="sp-end">
        <p>{say.there({ ...page, state: 'waits' })}</p>
      </div>
    );
  if (!waits && !end) return null;
  return (
    <div className="sp-end" id={waits && placeOf.asked}>
      {waits?.command && <Wanted page={page} waits={waits} />}
      {waits?.words && !waits.command && (
        <p {...written(waits.words)}>
          <mark data-of="asked">
            <Quoted text={waits.words} />
          </mark>
        </p>
      )}
      {/* The finding over the record says it already. Those who hear the page hear it here too. */}
      {waits && (
        <p className={say.there(page) ? undefined : 'sr-only'}>
          <Unseen>{`${say.waits(page)}. `}</Unseen>
          {say.there(page)}
        </p>
      )}
      {waits?.more !== undefined && (
        <p className="sp-note">{say.andMore(waits.more, 'question')}</p>
      )}
      {end && !waits && say.silent(turn) && <p className="sp-note">{say.silent(turn)}</p>}
      {end && (!waits || end.how !== 'silent') && say.ended(page, turn) && (
        <p className="sp-note">{say.ended(page, turn)}</p>
      )}
    </div>
  );
}

/** Whether another agent looks at it, or did. */
const wasAsked = (page: Page) =>
  Boolean(page.turns.at(-1)?.heard || page.ask.state || say.stillLooking(page));

/** Whether it can be asked now, or why not is said. Not while one looks at it, or when it answered. */
const canBeAsked = (page: Page) =>
  page.ask.can !== 'none' && (page.ask.state === 'failed' || !wasAsked(page));

/** What is read: the drawing, then what was asked and what the agent answered. */
function Words({
  page,
  now,
  requests,
  again,
  isAsking,
}: {
  page: Page;
  now: number;
  requests: Requests;
  again: () => void;
  isAsking: boolean;
}) {
  const [turn, load] = useLastTurn(page);
  const asks = questionOf(page, now) !== undefined;
  if (!turn) return null;
  return (
    <>
      <Drawing page={page} />
      <EarlierFold page={page} requests={requests} />
      <Request page={page} turn={turn} load={load} key={turn.id} />
      <Answer turn={turn} load={load} />
      <End page={page} turn={turn} asks={asks} />
      <div id={placeOf.ask} hidden={!wasAsked(page) && !isAsking}>
        <Ask page={page} again={again} />
      </div>
      <ExplainedWords page={page} />
      {!asks && <NoneWritten page={page} />}
    </>
  );
}

/**
 * One session. The words stand on the sheet in the middle, and what Salidium recorded lies on the
 * glass beside them, in the order in which it happened. On a narrow window the record is one line
 * over the words.
 */
export function SessionPage({ id, now }: { id: string; now: number }) {
  const { client, to, at, tell } = useAround();
  const shell = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLElement>(null);
  const { page, fresh, error, show, again } = useSessionPage(id, main, now);
  const requests = useRequests(page);
  const quotes = useMemo(() => page && quotesOf(page), [page]);
  const [asked, setAsked] = useState<string>();
  const [isAsking, setIsAsking] = useState(false);
  useLayoutEffect(() => () => setAsked(undefined), []);
  const summary = useAppStore((s) => s.sessions[id]);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const toggleList = useAppStore((s) => s.toggleSidebar);
  const mapOpen = useAppStore((s) => s.panel === 'where');
  const closePanel = useAppStore((s) => s.closePanel);
  const isNarrow = useNarrow();
  const neighboursOf = useNeighbours(id, now);
  const { next } = neighboursOf(id);
  const head = headOf(page, summary);
  const title = head?.name ?? 'Session';
  const away = summary?.away ?? page?.away;
  const isGone = error?.kind === 'not-found' || error?.kind === 'deleted';
  const canPutAway = !paired && !isGone;
  const hasChangedFiles = page !== undefined && page.files.sum.files > 0;

  useEffect(() => {
    if (page && !hasChangedFiles && mapOpen) closePanel();
  }, [page, hasChangedFiles, mapOpen, closePanel]);

  useAsOpenPage(page);
  useKeyboardStays(main);
  useShine(shell);
  useEffect(() => {
    if (!keyboardIsIn('.sp-bar')) main.current?.focus({ preventScroll: true });
  }, []);
  const tabTitle = head && `${head.name} (${head.project})`;
  useEffect(() => {
    if (!tabTitle) return;
    document.title = tabTitle;
    return () => {
      document.title = 'Salidium';
    };
  }, [tabTitle]);

  const goToSession = (one: string | undefined) => {
    window.location.hash = to(one);
  };
  const failed = (what: NotDone) => (err: unknown) => tell({ text: notDone(what, err) });
  const putAway = async () => {
    if (!canPutAway) return;
    await client.putAway(id, !away);
    if (away) return;
    if (next && at() === id) goToSession(next);
    tell({
      text: say.putAway((head?.name ?? '').replace(/\.$/, '')),
      act: {
        label: LABELS.takeBack,
        run: () => void client.putAway(id, false).catch(failed('restore')),
      },
    });
  };
  const press = () => void putAway().catch(failed(away ? 'restore' : 'archive'));
  const ask = () => {
    flushSync(() => setIsAsking(true));
    goTo(placeOf.ask);
    const place = document.getElementById(placeOf.ask);
    place?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  };
  useEscape(isAsking && page !== undefined && !wasAsked(page), () => {
    setIsAsking(false);
    shell.current?.querySelector<HTMLElement>('.sp-details > button')?.focus();
  });
  const openAll = useOpenAll(shell, page?.turns.at(-1)?.id);
  usePageKeys({
    openAll,
    step: (by) => {
      const around = neighboursOf(at() ?? id);
      const one = by === 1 ? around.next : around.previous;
      if (one) goToSession(one);
    },
    list: () => (hasRoom() ? toggleList() : goToSession(undefined)),
    putAway: () => {
      if (at() === id) press();
    },
    find: () => {
      flushSync(() => {
        if (hasRoom()) {
          if (!useAppStore.getState().sidebarOpen) toggleList();
          return;
        }
        goToSession(undefined);
        window.dispatchEvent(new HashChangeEvent('hashchange'));
      });
      const field = document.querySelector<HTMLInputElement>('.sp-find input');
      field?.focus();
      field?.select();
    },
  });

  const back = <Unfold />;
  const details = (
    <Details
      id={id}
      page={page}
      title={head?.name}
      isAway={Boolean(away)}
      putAway={canPutAway ? press : undefined}
      remove={canPutAway ? () => setAsked(id) : undefined}
      ask={page && canBeAsked(page) ? ask : undefined}
    />
  );
  const record = page?.turns.length ? (
    <Record key="record" page={page} now={now} requests={requests} narrow={isNarrow} back={back}>
      {details}
    </Record>
  ) : page || !error || isNarrow ? (
    <div className="sp-top sp-bar sp-alone" key="record">
      {isNarrow && back}
      {!isGone && details}
    </div>
  ) : undefined;
  const sheet = (
    <div className="sp-pane" key="sheet">
      <Behind failed={page || error?.kind === 'format' ? error?.kind : undefined} />
      <NoticeLine />
      <main
        className="sp-main sp-session session-content"
        tabIndex={-1}
        ref={main}
        aria-labelledby={placeOf.session}
      >
        <div className="sp-read">
          {fresh && (
            <button type="button" className="sp-btn sp-fresh" onClick={show}>
              {say.asksNow(fresh.turns.at(-1)?.at ?? fresh.last ?? '')}
            </button>
          )}
          {error?.kind === 'deleted' && !page ? (
            <div className="sp-says">
              <p>{say.deleted()}</p>
              <button type="button" className="sp-btn" onClick={() => goToSession(undefined)}>
                {LABELS.sessions}
              </button>
            </div>
          ) : !page && error && error.kind !== 'format' ? (
            <SessionError
              error={{ message: error.message, kind: error.kind as 'failed' }}
              onRetry={again}
              onBack={() => goToSession(undefined)}
            />
          ) : (
            <>
              <Head page={page} title={title} folder={summary?.repoRoot} now={now} />
              {page ? (
                <Words
                  page={page}
                  now={now}
                  requests={requests}
                  again={again}
                  isAsking={isAsking}
                />
              ) : (
                !error && (
                  <div className="sp-says" role="status">
                    <span className="sp-works" aria-hidden="true" />
                    <Unseen>{LABELS.loading}</Unseen>
                  </div>
                )
              )}
            </>
          )}
        </div>
      </main>
    </div>
  );
  return (
    <OfSession value={id}>
      <Quoting value={quotes}>
        <div className="sp sp-shell" ref={shell}>
          <button
            type="button"
            className="sp-skip"
            onClick={() => main.current?.focus({ preventScroll: true })}
          >
            {NAMES.skip}
          </button>
          <SessionsBeside current={id} now={now} />
          {!isNarrow && back}
          {isNarrow ? [record, sheet] : [sheet, record]}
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
              goToSession(next);
            }}
          />
        </div>
      </Quoting>
    </OfSession>
  );
}
