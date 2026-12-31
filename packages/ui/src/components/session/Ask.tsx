import { LABELS, type NotDone } from '@salidium/core/facts';
import type { PageTurn, SessionPage } from '@salidium/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { PageClient } from '../../api/pageClient.ts';
import { NAMES } from '../names.ts';
import { Parts, read } from './Answer.tsx';
import { CopyPress, notDone, say, useAround } from './parts.tsx';
import { Quoting, quotesOf, written } from './Quoted.tsx';

/** All requests with their whole words: the question carries them when no file holds the conversation. */
async function wholeTurns(client: PageClient, page: SessionPage): Promise<PageTurn[]> {
  const turns = [...page.turns];
  while (turns.length < page.requests) {
    const { turns: older = [] } = await client.more(page.id, 'turns', turns[0]?.id ?? '');
    if (!older.length) break;
    turns.unshift(...older);
  }
  return Promise.all(turns.map((turn) => client.whole(page.id, turn)));
}

/** Session for which the user just pressed Ask, so Heard takes focus when its answer arrives. */
let askingSession: string | undefined;

/** What another agent answered, quoted whole, without links and in one colour. */
function Heard({ page, turn }: { page: SessionPage; turn: PageTurn }) {
  const text = turn.heard?.text ?? '';
  const quotes = useMemo(() => quotesOf(page, true), [page]);
  const answer = useMemo(() => read({ text }), [text]);
  const whoRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (askingSession === page.id) {
      askingSession = undefined;
      whoRef.current?.focus({ preventScroll: true });
    }
  }, [page.id]);
  return (
    <>
      {/* The keyboard goes there when the answer takes the place of a press. */}
      <p className="sp-who" tabIndex={-1} ref={whoRef}>
        {say.came(turn)}
      </p>
      <p className="sp-limit">{say.limit(turn)}</p>
      <Quoting value={quotes}>
        <div className="sp-heard" {...written(text)}>
          <Parts of={answer} />
        </div>
      </Quoting>
      <CopyPress text={text}>{NAMES.copyAnswer}</CopyPress>
    </>
  );
}

/**
 * The one question to another agent, about the last request. It is asked by a press, never by
 * itself, and its answer opens in the same place. Where no agent can be started, the question can
 * be copied.
 */
export function Ask({
  page,
  again,
  mode = 'inline',
}: {
  page: SessionPage;
  again: () => void;
  mode?: 'inline' | 'compact';
}) {
  const { client, tell } = useAround();
  /** The version of the page on which it was pressed: until another one comes, it is being asked. */
  const [pressed, setPressed] = useState<string>();
  const turn = page.turns.at(-1);
  const { ask } = page;
  const still = say.stillLooking(page);
  if (!turn || (!turn.heard && ask.can === 'none' && !still)) return null;
  const looking = ask.state === 'looking' || pressed === page.version;
  const failed = (what: NotDone) => (error: unknown) => {
    setPressed(undefined);
    tell({ text: notDone(what, error) });
  };
  const start = () => {
    askingSession = page.id;
    setPressed(page.version);
    client.askAnother(page.id).then((because) => {
      if (because) {
        askingSession = undefined;
        setPressed(undefined);
      }
      again();
    }, failed('ask'));
  };
  const busy = say.busy(page);
  const stop = (
    <button
      type="button"
      className="sp-btn"
      onClick={() => {
        askingSession = undefined;
        setPressed(undefined);
        client.stopAsking(page.id).then(again, failed('stop'));
      }}
    >
      {LABELS.stop}
    </button>
  );
  // A time beside it is that of a question about an earlier request here, or of one that failed.
  const isOwn = ask.since !== undefined && ask.state === undefined;
  const press = busy ? (
    isOwn && stop
  ) : ask.can === 'start' ? (
    <button type="button" className="sp-btn" onClick={start}>
      {NAMES.askAnother}
    </button>
  ) : (
    <CopyPress
      text={
        ask.file ? say.prompt(page) : async () => say.prompt(page, await wholeTurns(client, page))
      }
    >
      {NAMES.copyQuestion}
    </CopyPress>
  );
  if (mode === 'compact') {
    if (turn.heard || looking || still) {
      return (
        <div className="sp-ask sp-ask-compact">
          <p className="sp-note">
            {turn.heard
              ? say.came(turn)
              : (still ?? say.looking({ ...page, ask: { ...ask, state: 'looking' } }))}
          </p>
          {(looking || still) && stop}
        </div>
      );
    }
    const lead = say.failure(page) ?? say.apart(page);
    const tail = [say.offer(page), say.unseen(page)].filter(Boolean).join(' ');
    return (
      <div className="sp-ask sp-ask-compact">
        {press}
        <div className="sp-ask-compact-text">
          {lead && <p className="sp-note">{lead}</p>}
          {busy && <p className="sp-note">{busy}</p>}
          {tail && <p className="sp-note">{tail}</p>}
        </div>
      </div>
    );
  }
  return (
    <section className="sp-ask sp-ask-active" aria-label={LABELS.another}>
      {turn.heard ? (
        <Heard page={page} turn={turn} />
      ) : looking || still ? (
        <div className="sp-state">
          <p>{still ?? say.looking({ ...page, ask: { ...ask, state: 'looking' } })}</p>
          {stop}
        </div>
      ) : (
        <>
          <div className="sp-state">
            <p>{say.failure(page) ?? say.apart(page)}</p>
            {busy && <p className="sp-note">{busy}</p>}
            {press}
          </div>
          <p className="sp-note">
            {say.offer(page)} {say.unseen(page)}
          </p>
        </>
      )}
    </section>
  );
}
