import { beginning, near, plain } from '@salidium/core/facts';
import type { PageTurn, SessionPage, Words } from '@salidium/protocol';
import { Absent, Fold, Gap, Go, keyed, Left, placeOf, Soft, say, Who } from './parts.tsx';
import { Passage, Quoted, written } from './Quoted.tsx';

const paragraphs = (text: string) => text.trim().split(/\n\s*\n/);

/** Words of the person, whole, in the paragraphs in which they were written. */
function Asked({ words, load }: { words: Words; load: () => void }) {
  const { text, gap } = words;
  const parts = gap ? [text.slice(0, gap.at), text.slice(gap.at)] : [text];
  const shown = parts.map((part, at) => (
    // biome-ignore-start lint/suspicious/noArrayIndexKey: paragraphs have no name but their place.
    <div key={at}>
      {at > 0 && gap && <Gap gap={gap} />}
      {paragraphs(part).map((one, line) => (
        <Passage key={line}>
          <p className="sp-request" {...written(one)}>
            <Quoted text={one} />
          </p>
        </Passage>
      ))}
    </div>
    // biome-ignore-end lint/suspicious/noArrayIndexKey: as above.
  ));
  return (
    <>
      {shown}
      <Left words={words} load={load} />
    </>
  );
}

/**
 * What the person asked for, and what they added while the agent was at work. A very long request
 * keeps its beginning in sight and opens as a whole.
 */
export function Request({
  page,
  turn,
  load,
}: {
  page: SessionPage;
  turn: PageTurn;
  /** Fetches the whole texts of this request. */
  load: () => void;
}) {
  const { asked, added } = turn;
  const start = asked && beginning(asked.text);
  const last = turn.n === page.requests;
  const [when, nth] = [say.asked(page, turn), say.nth(page, turn)];
  return (
    <>
      {(when || nth) && (
        <Who title>
          {when}
          {nth && (
            <>
              {when && ' · '}
              {last ? (
                <Go to={placeOf.earlier} down>
                  {nth}
                </Go>
              ) : (
                nth
              )}
            </>
          )}
        </Who>
      )}
      {!asked && <p className="sp-request">{say.noRequest(asked)}</p>}
      {asked && start && (
        <Fold
          className="sp-long"
          summary={
            <>
              <span className="sp-request" {...written(start)}>
                <Soft text={near(plain(start), page).replace(/\s+/g, ' ')} />
              </span>
              <span className="sp-more">{say.whole(asked)}</span>
            </>
          }
        >
          <Asked words={asked} load={load} />
        </Fold>
      )}
      {asked && !start && <Asked words={asked} load={load} />}
      {keyed(added, (one) => one.at).map(([key, one]) => (
        <div className="sp-added" key={key}>
          <Who>{say.added(turn, one)}</Who>
          <Asked words={one} load={load} />
        </div>
      ))}
      <Absent n={turn.less?.added} what="message" />
    </>
  );
}
