import { copiedFailure, cut, near } from '@salidium/core/facts';
import type { After, Facts, Run, SessionPage } from '@salidium/protocol';
import { calledOf, endOf, isUnsure, scopeOf } from '../../lib/checkKind.ts';
import { NAMES } from '../names.ts';
import { Line } from './Line.tsx';
import { Absent, CopyPress, keyed, Printed, Raw, Soft, Some, say } from './parts.tsx';
import { ToStep } from './ToStep.tsx';

/** What limits the result of a run. That it was a part of the tests stands in its line already. */
export function limitsOf(page: SessionPage, run: Run): string[] {
  const all = say.notes(page, run);
  if (!scopeOf(run)) return all;
  const others = new Set<string>(say.notes(page, { ...run, part: undefined }));
  return all.filter((note) => others.has(note));
}

/** The tests that failed, with what they printed. */
function Failed({ page, run }: { page: SessionPage; run: Run }) {
  const shown = say.shown(page);
  if (!run.failed?.length) return null;
  return (
    <Some list={run.failed} most={3} more={(n) => say.andMore(n, 'test')}>
      {(list) => (
        <ul className="sp-fails">
          {keyed(list, (one) => one.name).map(([key, test]) => {
            const elsewhere = say.reason(run, test, shown);
            return (
              <li key={key}>
                <Soft text={test.name} />
                {test.reason && (
                  <p>
                    <Soft text={cut(test.reason, 220)} />
                    {elsewhere && (
                      <>
                        {' '}
                        <ToStep page={page} step={test.step}>
                          {elsewhere}
                        </ToStep>
                      </>
                    )}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Some>
  );
}

/**
 * The last run of a check. A line leads from it to the right: what stands below came later. What
 * failed in it and what limits its result stand below it, and what it printed opens.
 */
export function CheckLine({ page, run, after }: { page: SessionPage; run: Run; after?: After }) {
  const isBad = run.end === 'failed' && !isUnsure(run);
  const [again, output] = [say.again(run, say.shown(page)), say.output(run)];
  const text = run.printed?.text;
  const limits = limitsOf(page, run);
  const held = after && say.held(after);
  const end = endOf(run);
  return (
    <div className="sp-ln-with">
      <Line
        at={run.at}
        wide={text !== undefined && text !== ''}
        className={`is-check ${isBad ? 'is-bad' : ''}`.trim()}
        name={isBad ? <b className="sp-bad">{end}</b> : end}
      >
        <div className="sp-box">
          <p className="sp-box-head">
            <ToStep page={page} step={run.step} raw={run.raw}>
              <code>
                <Soft text={near(run.command, page)} />
              </code>
            </ToStep>
            <span>{say.result(run)}</span>
          </p>
          {[
            again,
            run.printed && say.withheld(run.printed),
            output,
            ...say.notes(page, run).filter((note) => !limits.includes(note)),
            held,
          ].map(
            (note) =>
              note && (
                <p className="sp-note" key={note}>
                  {note}
                </p>
              ),
          )}
          {text && <Printed className="sp-out-text" text={near(text, page)} />}
          <div className="sp-box-acts">
            {run.end === 'failed' && (
              <CopyPress className="sp-press" text={() => copiedFailure(say, page, run)}>
                {NAMES.copyFailure}
              </CopyPress>
            )}
            <Raw id={run.raw} />
          </div>
        </div>
      </Line>
      {(limits.length > 0 || (run.failed?.length ?? 0) > 0) && (
        <div className="sp-ln-below">
          <Failed page={page} run={run} />
          {limits.map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}
    </div>
  );
}

/** A check that began and has no end in the record. The ring turns while it can still run. */
export function StartedLine({ page, one }: { page: SessionPage; one: Facts['started'][number] }) {
  const runs = page.state === 'works' && !one.left && !one.paused;
  return (
    <Line
      at={one.at}
      className="is-late"
      name={
        <>
          {calledOf(cut(one.label, 60))}
          {runs ? ' running' : ', no end recorded'}
        </>
      }
      size={runs && <span className="sp-works" aria-hidden="true" />}
    >
      <div className="sp-box">
        <p className="sp-box-head">
          <ToStep page={page} step={one.step}>
            <code>
              <Soft text={one.label} />
            </code>
          </ToStep>
        </p>
        <p className="sp-note">{say.started(page, one)}</p>
      </div>
    </Line>
  );
}

type Unsure = Pick<After, 'wrote' | 'perhaps' | 'shared'> & {
  less?: Partial<Record<'wrote' | 'perhaps' | 'shared', number>>;
};

export const isSure = ({ wrote, perhaps, shared = [] }: Unsure) =>
  !wrote.length && !perhaps.length && !shared.length;

/** What may have changed, by name: the record does not say whether it did. */
export function Unsures({ page, of, later }: { page: SessionPage; of: Unsure; later: boolean }) {
  const { wrote, perhaps, shared = [], less } = of;
  const names = (list: readonly string[]) => (
    <ul className="sp-names">
      {list.map((path) => (
        <li key={path}>
          <code>
            <Soft text={near(path, page)} />
          </code>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      {wrote.length > 0 && (
        <>
          <p className="sp-note">{say.wrote(wrote, later)}</p>
          <ul className="sp-names">
            {keyed(wrote, ({ what }) => what).map(([key, one]) => (
              <li key={key}>
                <ToStep page={page} step={one.step}>
                  <code>
                    <Soft text={near(one.what, page)} />
                  </code>
                </ToStep>
                {one.times > 1 && <span className="sp-count"> {say.times(one)}</span>}
              </li>
            ))}
          </ul>
          <Absent n={less?.wrote} what="command" />
        </>
      )}
      {perhaps.length > 0 && (
        <>
          <p className="sp-note">{say.perhaps(perhaps, later)}</p>
          {names(perhaps)}
          <Absent n={less?.perhaps} what="file" />
        </>
      )}
      {shared.length > 0 && (
        <>
          <p className="sp-note">{say.shared(shared, later)}</p>
          {names(shared)}
          <Absent n={less?.shared} what="file" />
        </>
      )}
    </>
  );
}
