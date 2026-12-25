import { GROUPS } from "./recordLayout";
import { CHANGED_FILES, counts, ORDER } from "./session";
import { StoryStage } from "./StoryStage";
import { SENDERS, SENTENCES, SWITCH, TOLD } from "./words";

/**
 * The stage of the moving story and the real elements on it, in the order in which they are read
 * and reached with the keyboard. The server renders them, `props.ts` puts them in their places.
 */
export function StageFrame() {
  return (
    <StoryStage>
      <div className="story-stage">
        <canvas aria-hidden="true" />
        <div role="group" aria-label={SENTENCES[0]}>
          <p className="story-told">{TOLD[0]}</p>
          {CHANGED_FILES.map((file) => {
            const { added, removed } = counts(file);
            return (
              <button className="story-file" type="button" aria-expanded="false" key={file.name}>
                {file.name}{" "}
                <i>
                  +{added} -{removed}
                </i>
              </button>
            );
          })}
        </div>
        <div role="group" aria-label={SENTENCES[1]}>
          <p className="story-told">{TOLD[1]}</p>
          {SENDERS.map((sender) => (
            <span className="story-sender" aria-hidden="true" key={sender}>
              Order {ORDER} <br />
              {sender}
            </span>
          ))}
          <button className="story-switch" type="button" role="switch" aria-checked="false" aria-label={SWITCH}>
            <span className="story-ask" />
          </button>
          <p className="story-told" aria-live="polite" data-outcome />
          {SENDERS.map((sender) => (
            <span className="story-result" aria-hidden="true" key={sender} />
          ))}
        </div>
        <div role="group" aria-label={SENTENCES[2]}>
          <p className="story-told">{TOLD[2]}</p>
          {GROUPS.map((group) => (
            <span className="story-group" aria-hidden="true" key={group}>
              {group}
            </span>
          ))}
          <div
            className="story-handle"
            role="slider"
            tabIndex={0}
            aria-label="Place in the record of the session"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={0}
          >
            <span>
              <svg width="14" height="8" viewBox="0 0 14 8" fill="none" aria-hidden="true">
                <path d="M4 1 1 4l3 3M10 1l3 3-3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </span>
          </div>
        </div>
      </div>
      <div className="story-foot" aria-hidden="true">
        <div className="story-sentences">
          {SENTENCES.map((sentence) => (
            <p className="story-line" key={sentence}>
              {sentence}
            </p>
          ))}
        </div>
        <p className="story-path" />
      </div>
    </StoryStage>
  );
}
