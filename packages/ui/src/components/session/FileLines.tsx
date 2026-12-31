import { change, replaced } from '@salidium/core/facts';
import type { ChangedFile, Hunk } from '@salidium/protocol';
import { useState } from 'react';
import { useScrolls } from '../../lib/useScrolls.ts';
import { NAMES } from '../names.ts';
import { keyed, notDone, Raw, say, useAround } from './parts.tsx';

const SIGNS: Record<string, [name: string, sign: string]> = {
  '+': ['new', '+'],
  '-': ['old', '\u2212'],
};

/**
 * Changed lines, or some of them. Between an old line and the new one in its place the changed
 * signs are marked, except when the two differ almost everywhere.
 */
export function Lines({
  hunk,
  from = 0,
  to = hunk.lines.length,
}: {
  hunk: Hunk;
  from?: number;
  to?: number;
}) {
  const marks = new Map<number, [from: number, to: number]>();
  for (const one of replaced(hunk.lines)) {
    const { from: begin, end } = change(one.old, one.now);
    marks.set(one.at, [begin, one.old.length - end]);
    marks.set(one.to, [begin, one.now.length - end]);
  }
  // An old line has the number that it had, every other one the number that it has.
  let [old, now] = [hunk.oldStart, hunk.newStart];
  const places = hunk.lines.map(([sign]) => {
    const at = sign === '-' ? old : now;
    if (sign !== '+') old += 1;
    if (sign !== '-') now += 1;
    return at;
  });
  const shown = hunk.lines.slice(from, to);
  const filled = shown.filter((line) => line.trim().length > 1);
  const indent = filled.length
    ? Math.min(...filled.map((line) => line.slice(1).search(/\S|$/)))
    : 0;
  return (
    <pre className="sp-lines">
      {shown.map((line, at) => {
        const [name, sign] = SIGNS[line[0] ?? ''] ?? ['same', ' '];
        const text = line.slice(1 + indent);
        const [a, b] = (marks.get(from + at) ?? [0, 0]).map((n) => Math.max(0, n - indent)) as [
          number,
          number,
        ];
        const marked = b > a && b - a < text.trim().length * 0.6;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: a line has no name but its place.
          <span className={`is-${name}`} key={at} data-at={places[from + at]}>
            <i>{sign}</i>
            <code>
              {marked ? (
                <>
                  {text.slice(0, a)}
                  <mark>{text.slice(a, b)}</mark>
                  {text.slice(b)}
                </>
              ) : (
                text || ' '
              )}
            </code>
          </span>
        );
      })}
    </pre>
  );
}

/**
 * The lines of the last change of a file. What the page left out comes on a press. `inStep`: they
 * stand in the step that made them, which leads to its raw record itself.
 */
export function FileLines({
  session,
  file,
  inStep = false,
}: {
  session: string;
  file: ChangedFile;
  inStep?: boolean;
}) {
  const { client, tell } = useAround();
  const [whole, setWhole] = useState<{ of: string; hunks: Hunk[] }>();
  /** Changed once more, the file has other lines. */
  const last = `${file.at} ${file.changes}`;
  const all = whole?.of === last ? whole.hunks : undefined;
  const hunks = all ?? file.hunks ?? [];
  const [box, scrolls] = useScrolls<HTMLDivElement>(`${last} ${all?.length}`);
  return (
    <>
      {[say.lastOf(file), say.withheld(file) ?? say.noLines(file), say.yours(file)].map(
        (text) =>
          text && (
            <p className="sp-note" key={text}>
              {text}
            </p>
          ),
      )}
      {hunks.length > 0 && (
        <div
          className="sp-diff"
          ref={box}
          {...(scrolls && { tabIndex: 0, role: 'group', 'aria-label': file.path })}
        >
          {keyed(hunks, (one) => String(one.newStart)).map(([key, hunk]) => (
            <div key={key}>
              {hunks.length > 1 && <p className="sr-only">{say.atLine(hunk)}</p>}
              <Lines hunk={hunk} />
            </div>
          ))}
        </div>
      )}
      {file.left && !all && (
        <button
          type="button"
          className="sp-press"
          data-once
          onClick={() => {
            client.lines(session, file.path).then(
              (hunks) => setWhole({ of: last, hunks }),
              (error) => tell({ text: notDone('part', error) }),
            );
          }}
        >
          {NAMES.allLines}
        </button>
      )}
      {!inStep && <Raw id={file.raw} />}
    </>
  );
}
