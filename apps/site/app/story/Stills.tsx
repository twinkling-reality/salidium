import { COLUMNS } from "./filesLayout.ts";
import { GROUPS, statusAt, type Stroke, strokes, track } from "./recordLayout.ts";
import { CHANGED_FILES, CLAIM, counts, ORDER, type ChangedFile } from "./session.ts";
import { CLAIMED, SENDERS, SENTENCES, TOLD } from "./words.ts";

/*
 * The story as three still pictures, out of the same session and the same layout as the moving one.
 * They are the page for a reader without JavaScript, for one who asked for no motion, and for a
 * window too low for the stage. The moving story takes their place when it is ready.
 */

const MARKS = { "+": "is-added", "-": "is-removed", " ": "is-kept" } as const;
type Mark = keyof typeof MARKS;

/** A whole file from afar: a bar for every line. */
function Bars({ file }: { file: ChangedFile }) {
  const path = (mark: Mark) =>
    file.lines
      .map((line, n) => {
        const text = line.slice(1);
        const start = text.length - text.trimStart().length;
        return line[0] === mark && text.trim() ? `M${start} ${n * 2 + 1}H${Math.min(COLUMNS, text.length)}` : "";
      })
      .join("");
  return (
    <svg
      className="still-bars"
      viewBox={`0 0 ${COLUMNS} ${file.lines.length * 2}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {(Object.keys(MARKS) as Mark[]).map((mark) => (
        <path key={mark} className={MARKS[mark]} d={path(mark)} />
      ))}
    </svg>
  );
}

function FileName({ file }: { file: ChangedFile }) {
  const { added, removed } = counts(file);
  return (
    <p className="still-file">
      {file.name.split(/(?=\.)/)[0]}
      <wbr />
      {file.name.split(/(?=\.)/)[1]}{" "}
      <span>
        +{added} -{removed}
      </span>
    </p>
  );
}

/** The lines of a file as they are read, with their marks. */
function Code({ lines, name }: { lines: readonly string[]; name: string }) {
  return (
    // On a phone the long lines scroll, so the keyboard has to reach them.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
    <pre className="still-code" role="region" aria-label={name} tabIndex={0}>
      {lines.map((line, n) => {
        const text = line.slice(1).trimStart();
        return (
          <code className={MARKS[line[0] as Mark]} key={n}>
            {line.slice(0, line.length - text.length)}
            <span>{text}</span>
            {"\n"}
          </code>
        );
      })}
    </pre>
  );
}

const [service] = CHANGED_FILES;
const lineOf = (text: string) => service.lines.findIndex((line) => line.includes(text));

function FilesPicture() {
  const first = lineOf("async charge(");
  return (
    <div className="still-stage still-files">
      <div className="still-page">
        <FileName file={service} />
        <Code
          name={`Changes in ${service.name}`}
          lines={service.lines.slice(first - 1, lineOf("idempotencyKey: chargeKey") + 3)}
        />
      </div>
      {CHANGED_FILES.slice(1).map((file) => (
        <div className="still-column" key={file.name}>
          <FileName file={file} />
          <Bars file={file} />
        </div>
      ))}
    </div>
  );
}

function ChargePicture() {
  const key = lineOf("idempotencyKey: chargeKey");
  return (
    <div className="still-stage still-charge">
      <ul className="still-senders">
        {SENDERS.map((sender) => (
          <li key={sender}>
            Order {ORDER} {sender}
          </li>
        ))}
      </ul>
      <div className="still-card">
        <Code
          name="The Stripe call with the idempotency key"
          lines={service.lines
            .slice(key - 1, key + 2)
            .map((line, n) => `${n === 1 ? "+" : " "} ${line.slice(5)}`)}
        />
      </div>
      <dl className="still-results">
        <div>
          <dt>Both orders, without the key</dt>
          <dd className="is-warn">Charged twice</dd>
        </div>
        <div>
          <dt>Both orders, with the key</dt>
          <dd className="is-ok">Charged once</dd>
        </div>
      </dl>
    </div>
  );
}

const WIDTH = 1000;

function RecordPicture() {
  const all = strokes(58);
  const line = track(WIDTH + 120, all);
  const at = (x: number) => +(x - line.start).toFixed(1);
  const path = (takes: (stroke: Stroke, n: number) => boolean) =>
    all
      .map((stroke, n) =>
        takes(stroke, n) ? `M${at(line.xs[n])} ${+(64 - stroke.up).toFixed(1)}V${+(64 + stroke.down).toFixed(1)}` : "",
      )
      .join("");
  const said = CLAIM.lastIndexOf(" ") + 1;
  return (
    <div className="still-stage still-record">
      <blockquote className="still-claim">
        “{CLAIM.slice(0, said)}
        <span>{CLAIM.slice(said)}</span>”
      </blockquote>
      <p className="still-status">{statusAt(1, line, all).text}</p>
      <svg className="still-strokes" viewBox={`0 0 ${WIDTH} 128`} preserveAspectRatio="none" aria-hidden="true">
        <path className="is-ink" d={path(({ tone }) => tone === "ink")} />
        <path className="is-ok" d={path(({ tone }) => tone === "ok")} />
        {/* On a phone all 118 would run into one block. */}
        <path className="is-ok is-few" d={path(({ tone }, n) => tone === "ok" && n % 4 === 0)} />
        <path className="is-warn" d={path(({ tone }) => tone === "warn")} />
      </svg>
      <ol className="still-groups">
        {GROUPS.map((name, n) => (
          <li key={name} style={{ left: `${(at(line.spans[n][0]) / WIDTH) * 100}%` }}>
            {name}
          </li>
        ))}
        <li className="still-claimed">{CLAIMED}</li>
      </ol>
    </div>
  );
}

const PICTURES = [FilesPicture, ChargePicture, RecordPicture];

export function Stills() {
  return (
    <div className="stills">
      {PICTURES.map((Picture, n) => (
        <figure className="still" key={SENTENCES[n]}>
          <Picture />
          <figcaption className="story-line">
            {SENTENCES[n]}
            <span className="sr-only"> {TOLD[n]}</span>
          </figcaption>
        </figure>
      ))}
    </div>
  );
}
