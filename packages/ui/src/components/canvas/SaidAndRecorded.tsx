import { type SessionView, saidAndRecorded } from '@salidium/core';
import { useState } from 'react';
import { basename, timeOfDay } from '../../lib/format.ts';

const INITIAL_LIMIT = 6;

/** Each sentence of the agent beside the run or the change it speaks of. The reader judges. */
export function SaidAndRecorded({
  view,
  onOpenFile,
  onHoverFile,
  onRef,
}: {
  view: SessionView;
  onOpenFile: (path: string, ref?: string) => void;
  onHoverFile?: (path: string | null) => void;
  onRef: (ref: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const { rows, unrecorded } = saidAndRecorded(view);
  if (rows.length === 0) return null;
  const visible = showAll ? rows : rows.slice(0, INITIAL_LIMIT);

  return (
    <section className="said" aria-label="What the agent said, and what was recorded">
      <div className="said-head" aria-hidden="true">
        <span>What the agent said</span>
        <span>What was recorded</span>
      </div>
      <ul className="said-list">
        {visible.map((row) => {
          const { ref } = row;
          const [file] = row.files;
          const run = file
            ? undefined
            : view.verified.runs.find((candidate) => `call:${candidate.callId}` === ref);
          const opens = file
            ? basename(file)
            : run
              ? `${run.label}, ${timeOfDay(run.at)}`
              : undefined;
          return (
            <li
              key={row.id}
              className="said-row"
              onMouseEnter={() => file && onHoverFile?.(file)}
              onMouseLeave={() => file && onHoverFile?.(null)}
            >
              <div>
                <q className="said-quote">{row.said}</q>
                <span className="said-when">{row.at ? timeOfDay(row.at) : 'Marked as done'}</span>
              </div>
              <div>
                <p className="said-record">{row.recorded}.</p>
                {ref && opens && (
                  <button
                    type="button"
                    className="said-open"
                    onClick={() => (file ? onOpenFile(file, ref) : onRef(ref))}
                  >
                    {opens}
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {rows.length > INITIAL_LIMIT && (
        <button type="button" className="ver-expand-btn mono" onClick={() => setShowAll(!showAll)}>
          {showAll ? 'Show fewer' : `Show all ${rows.length}`}
        </button>
      )}
      {unrecorded > 0 && (
        <p className="said-rest">
          {unrecorded === 1
            ? '1 other sentence names no check and no changed file, so nothing was recorded about it.'
            : `${unrecorded} other sentences name no check and no changed file, so nothing was recorded about them.`}
        </p>
      )}
    </section>
  );
}
