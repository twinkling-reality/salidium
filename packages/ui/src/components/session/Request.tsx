import { beginning, near, plain } from '@salidium/core/facts';
import type { PageTurn, SessionPage, Words } from '@salidium/protocol';
import { Absent, Fold, Gap, keyed, Left, Soft, say, Unseen, Who } from './parts.tsx';
import { Quoted, written } from './Quoted.tsx';

const paragraphs = (text: string) => text.trim().split(/\n\s*\n/);

/** Words of the person, whole, in the paragraphs in which they were written. */
function Paragraphs({ words, load }: { words: Words; load: () => void }) {
  const { text, gap } = words;
  const parts = gap ? [text.slice(0, gap.at), text.slice(gap.at)] : [text];
  const shown = parts.map((part, at) => (
    // biome-ignore-start lint/suspicious/noArrayIndexKey: paragraphs have no name but their place.
    <div key={at}>
      {at > 0 && gap && <Gap gap={gap} />}
      {paragraphs(part).map((one, line) => (
        <p className="sp-request" key={line} {...written(one)}>
          <Quoted text={one} />
        </p>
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

const Asked = (words: { words: Words; load: () => void }) => (
  <div className="sp-asked">
    <Paragraphs {...words} />
  </div>
);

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
  const who = [say.asked(page, turn), say.nth(page, turn)].filter(Boolean).join(', ');
  return (
    <>
      {/* Its box shows whose words these are. Those who hear the page do not see it. */}
      {who && (
        <Who title>
          <Unseen>{who}</Unseen>
        </Who>
      )}
      {!asked && <p className="sp-note">{say.noRequest(asked)}</p>}
      {asked && start && (
        <Fold
          className="sp-asked sp-long"
          summary={
            <>
              <span className="sp-request" {...written(start)}>
                <Soft text={near(plain(start), page).replace(/\s+/g, ' ')} />
              </span>
              <span className="sp-more">{say.whole(asked)}</span>
            </>
          }
        >
          <Paragraphs words={asked} load={load} />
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
