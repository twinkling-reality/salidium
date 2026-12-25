import SHOTS from "../docs/shots.json";
import { CliCommandPill } from "../Showcase";
import { Stills } from "./Stills";
import { StageFrame } from "./StageFrame";
import { SAYS_IF_IT_MOVES } from "./moves";
import "./story.css";
import "./stills.css";
import "./stillCharge.css";
import "./stillRecord.css";
import "./stage.css";
import "./controls.css";

/*
 * The landing page below its first screen. One session is told from the code that goes past to the
 * claim the agent made about it, and the lines of that code end as the name at the foot.
 */

const { sessions } = SHOTS;

export function Story() {
  return (
    <div className="story-page">
      <section className="statement site-frame">
        <h2>
          Making software no longer means understanding it.
          <span>You still have to answer for it.</span>
        </h2>
      </section>

      <section className="story site-frame" id="story" aria-label="An example session">
        <script dangerouslySetInnerHTML={{ __html: SAYS_IF_IT_MOVES }} />
        <StageFrame />
        <Stills />
      </section>

      <section className="products site-frame" aria-label="Products">
        <p className="products-note">
          <span className="is-moving">The animation above illustrates</span>
          <span className="is-still">The pictures above illustrate</span> one example session. For your own sessions,
          Salidium lists the changed files with their lines, the checks that ran, and what changed after them. Written
          explanations are optional and use a model you choose.
        </p>
        <article className="product">
          <span className="product-picture">
            {(["light", "dark"] as const).map((theme) => (
              <img
                className={`shot shot-${theme}`}
                src={`/docs/${sessions[theme]}`}
                alt="The page of one session in Salidium: the request, and the first sentence of what the agent answered"
                width={sessions.width}
                height={sessions.height}
                loading="lazy"
                key={theme}
              />
            ))}
          </span>
          <div className="product-foot">
            <div>
              <h3>Salidium Sessions</h3>
              <p>Available now for Claude Code and Codex</p>
            </div>
            <CliCommandPill />
          </div>
        </article>
        <article className="product">
          <span className="product-picture product-picture--live">
            <img
              src="/live-hud-static.png"
              alt="Salidium Live: a question about the code, the answer, and the code it speaks of"
              width={1040}
              height={780}
              loading="lazy"
            />
          </span>
          <div className="product-foot">
            <div>
              <h3>Salidium Live</h3>
              <p>Early access</p>
            </div>
          </div>
        </article>
      </section>

      <section className="ending site-frame" aria-label="Get Salidium">
        <div className="ending-top">
          <p className="story-line">
            Sessions runs on your machine.
            <span>No account. No telemetry. MIT licensed.</span>
          </p>
          <CliCommandPill />
        </div>
        <p className="ending-name" id="ending-name">
          <span>salidium</span>
        </p>
      </section>
      <canvas className="fall" id="fall" aria-hidden="true" />
    </div>
  );
}
