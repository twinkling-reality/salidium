import { LABELS, near, opening, plain } from '@salidium/core/facts';
import type { PageTurn, SessionPage, ShortRun } from '@salidium/protocol';
import { type ReactNode, useCallback, useMemo, useRef, useState } from 'react';
import { Line } from '../sessions/Row.tsx';
import { Parts, read, Told } from './Answer.tsx';
import {
  Absent,
  Fold,
  Left,
  notDone,
  OneLower,
  Printed,
  placeOf,
  Recorded,
  Soft,
  say,
  useAround,
  Who,
} from './parts.tsx';
import { Quoting, quotesOf, written } from './Quoted.tsx';
import { Request } from './Request.tsx';
import { isGone } from './Step.tsx';

/** The requests of a session as far as they are here, and how many older ones are not. */
export interface Requests {
  turns: readonly PageTurn[];
  older: number;
  load(): void;
}

const NONE: readonly PageTurn[] = [];

/** The requests of the page and the older ones that came on a press, without a hole between them. */
export function useRequests(page: SessionPage | undefined): Requests {
  const { client, tell } = useAround();
  const [loaded, setLoaded] = useState<readonly PageTurn[]>([]);
  const seen = useRef(new Map<string, PageTurn>());
  const own = page?.turns ?? NONE;
  const turns = useMemo(() => {
    for (const turn of [...loaded, ...own]) seen.current.set(turn.id, turn);
    // From its first request on, the page says which ones there are.
    const from = own[0]?.n ?? 0;
    for (const [id, { n }] of seen.current)
      if (n >= from && !own.some((turn) => turn.id === id)) seen.current.delete(id);
    const all = [...seen.current.values()].sort((a, b) => a.n - b.n);
    const hole = all.findLastIndex((turn, at) => at > 0 && all[at - 1]?.n !== turn.n - 1);
    return all.slice(Math.max(0, hole));
  }, [loaded, own]);
  const [first] = turns;
  const id = page?.id;
  const load = useCallback(() => {
    if (!first || !id) return;
    client.more(id, 'turns', first.id).then(
      ({ turns: more = [] }) => setLoaded((old) => [...more, ...old]),
      (error) => {
        if (!isGone(error)) return tell({ text: notDone('part', error) });
        seen.current.clear();
        setLoaded([]);
      },
    );
  }, [client, id, first, tell]);
  return { turns, older: Math.max(0, (first?.n ?? 1) - 1), load };
}

const RUNS = 3;

/** One run of an earlier request. A whole sentence stands behind the command that it is about. */
function Ran({ page, turn, run }: { page: SessionPage; turn: PageTurn; run: ShortRun }) {
  const list = say.brief(run, false, say.shownOver(turn));
  // Where one of several checks failed the sentence names them all.
  if (say.among(run)) return <Line of={list} />;
  const command = (
    <code>
      <Soft text={near(run.command, page)} />
    </code>
  );
  if (list.at(-1)?.text.endsWith('.'))
    return (
      <>
        {command}: <Line of={list} />
      </>
    );
  return (
    <>
      <Line of={list} /> {command}
    </>
  );
}

/** What was recorded for an earlier request, in few words. */
function Done({ page, turn }: { page: SessionPage; turn: PageTurn }) {
  const { runs, more, files, commits } = turn.did;
  const changed = say.files(files);
  const list: Array<[key: string, what: ReactNode]> = runs
    .slice(0, RUNS)
    .map((run) => [
      `${run.command} ${run.at}`,
      <Ran key={run.at} page={page} turn={turn} run={run} />,
    ]);
  const checks = say.andMore(Math.max(0, runs.length - RUNS) + more, 'check');
  if (checks) list.push(['checks', checks]);
  if (changed) list.push(['files', [changed, say.lines(files, true)].filter(Boolean).join(' ')]);
  for (const commit of commits)
    list.push([`${commit.sha} ${commit.at}`, say.commit(commit, say.shownOver(turn))]);
  const less = say.andMore(turn.less?.commits ?? 0, 'commit');
  if (less) list.push(['commits', less]);
  if (!list.length) return null;
  return (
    <Recorded className="sp-done">
      <p>
        {list.map(([key, what], at) => (
          <span key={key}>
            {at > 0 && <span className="sr-only">, </span>}
            {what}
          </span>
        ))}
      </p>
    </Recorded>
  );
}

/** What another agent answered about an earlier request, quoted whole. */
function Heard({ page, turn }: { page: SessionPage; turn: PageTurn }) {
  const text = turn.heard?.text ?? '';
  const quotes = useMemo(() => quotesOf(page, true), [page]);
  const answer = useMemo(() => read({ text }), [text]);
  return (
    <Fold className="sp-whole-answer" summary={say.came(turn)}>
      <p className="sp-limit">{say.limit(turn)}</p>
      <Quoting value={quotes}>
        <div className="sp-heard" {...written(text)}>
          <Parts of={answer} />
        </div>
      </Quoting>
    </Fold>
  );
}

/** A request that lies behind: whole, with its answer and what was recorded for it. */
function EarlierRequest({ page, turn: recorded }: { page: SessionPage; turn: PageTurn }) {
  const { client, tell } = useAround();
  const [whole, setWhole] = useState<PageTurn>();
  const turn = whole ?? recorded;
  const load = () => {
    client
      .turn(page.id, recorded.id)
      .then(setWhole, (error) => tell({ text: notDone('part', error) }));
  };
  const answer = useMemo(() => turn.answer && read(turn.answer), [turn.answer]);
  const rest = answer && turn.answer && say.answer(turn, answer.parts);
  const left = [turn.answer, ...turn.later, turn.spoke].find((one) => one?.left);
  const ended = say.ended(page, turn);
  return (
    <article className="sp-earlier">
      <Request page={page} turn={turn} load={load} />
      {turn.answer && answer && (
        <div className="sp-answer" lang={written(turn.answer.text).lang}>
          <Who>{say.answered(turn)}</Who>
          <Parts of={answer} to={1} />
          {rest && (
            <Fold className="sp-whole-answer" summary={rest}>
              <Parts of={answer} from={1} />
            </Fold>
          )}
        </div>
      )}
      {turn.later.map((one) => (
        <div className="sp-answer" key={one.at}>
          <Who>{say.addedLater(turn, one)}</Who>
          <Told words={one} />
        </div>
      ))}
      <Absent n={turn.less?.later} what="message" />
      {(ended || turn.spoke) && (
        <div className="sp-answer">
          {ended && (
            <Who>
              {say.silent(turn)} {ended}
            </Who>
          )}
          {turn.end?.error && <Printed className="sp-piece" text={near(turn.end.error, page)} />}
          {turn.spoke && (
            <>
              <Who>{say.spoke(turn)}</Who>
              <Told words={turn.spoke} />
            </>
          )}
        </div>
      )}
      <Left words={left} load={load} />
      {turn.heard && <Heard page={page} turn={turn} />}
      <Done page={page} turn={turn} />
    </article>
  );
}

const WHOLE = 3;

/** The newest three earlier requests stand there, the others are a line each. */
function Past({ page, requests }: { page: SessionPage; requests: Requests }) {
  const past = requests.turns.filter((turn) => turn.n < page.requests);
  const behind = past.length > WHOLE + 1 || requests.older ? past.slice(0, -WHOLE) : [];
  return (
    <OneLower>
      {behind.length + requests.older > 0 && (
        <Fold className="sp-older" summary={say.older(behind.length + requests.older)}>
          {requests.older > 0 && (
            <button type="button" className="sp-press" onClick={requests.load}>
              {say.older(requests.older)}
            </button>
          )}
          {behind.map((turn) => (
            <Fold
              key={turn.id}
              className="sp-older"
              summary={
                turn.asked ? (
                  <Soft text={near(plain(opening(turn.asked.text)), page)} />
                ) : (
                  say.noRequest(turn.asked)
                )
              }
            >
              <EarlierRequest page={page} turn={turn} />
            </Fold>
          ))}
        </Fold>
      )}
      {past.slice(behind.length).map((turn) => (
        <EarlierRequest key={turn.id} page={page} turn={turn} />
      ))}
    </OneLower>
  );
}

const countOf = ({ turns, older }: Requests, { requests }: SessionPage) =>
  turns.filter((turn) => turn.n < requests).length + older;

/** The earlier requests under their own title. */
export function Earlier({ page, requests }: { page: SessionPage; requests: Requests }) {
  if (!countOf(requests, page)) return null;
  return (
    <section id={placeOf.earlier}>
      <h2>{LABELS.earlier}</h2>
      <Past page={page} requests={requests} />
    </section>
  );
}

/** The same behind one press, over the last request. */
export function EarlierFold({ page, requests }: { page: SessionPage; requests: Requests }) {
  const n = countOf(requests, page);
  if (!n) return null;
  return (
    <section id={placeOf.earlier} className="sp-before" aria-label={LABELS.earlier}>
      <details>
        <summary>
          <h2>{`${n} Earlier`}</h2>
        </summary>
        <Past page={page} requests={requests} />
      </details>
    </section>
  );
}
