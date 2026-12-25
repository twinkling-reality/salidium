import { copiedCommands, copiedFailure, cut, LABELS, near, runGroups } from '@salidium/core/facts';
import type { OtherChange, OtherSum, Run, SessionPage } from '@salidium/protocol';
import { Fragment, type ReactNode } from 'react';
import { useAppStore } from '../../store/appStore.ts';
import {
  CopyPress,
  Ending,
  Fold,
  Go,
  goTo,
  keyed,
  Marks,
  Printed,
  placeOf,
  Raw,
  Soft,
  Some,
  say,
  Time,
  useAround,
} from './parts.tsx';
import { openStep } from './Way.tsx';

type Group = ReturnType<typeof runGroups>[number];
const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** A recorded thing that leads to its step, or to its raw record when no step is known. */
export function Step({
  page,
  step,
  raw,
  children,
}: {
  page: SessionPage;
  step?: string;
  raw?: string;
  children: ReactNode;
}) {
  const openRaw = useAppStore((s) => s.openRaw);
  if (!step && !raw) return children;
  return (
    <button
      type="button"
      className="sp-go"
      onClick={() => {
        if (step) openStep(step);
        else if (raw) openRaw(page.id, raw);
        else goTo(placeOf.way);
      }}
    >
      {children}
      <Ending>{step ? LABELS.toStep : LABELS.toRaw}</Ending>
    </button>
  );
}

function RunFacts({ page, run }: { page: SessionPage; run: Run }) {
  const shown = say.shown(page);
  // Numbers and failures stand large. A run that passed without numbers is one small line, and so
  // is one without a result.
  // When one of several checks failed and nobody knows which, a sentence says so and nothing is red.
  const large = !run.among && (run.counts !== undefined || run.end === 'failed');
  const again = say.again(run, shown);
  const output = say.output(run);
  return (
    <div className="sp-run">
      {large && (
        <p className="sp-big">
          <Marks list={say.results(run)} />
        </p>
      )}
      <p className="sp-cmd">
        <Step page={page} step={run.step} raw={run.raw}>
          <code>
            <Soft text={cut(near(run.command, page), 120)} />
          </code>
        </Step>
        {!run.among && (!large || run.end === 'unknown') && (
          <span>{say.result({ ...run, counts: undefined })}</span>
        )}
        <Time at={run.at}>{say.moment(run.at, shown)}</Time>
      </p>
      {say.notes(page, run).map((note) => (
        <p className="sp-note" key={note}>
          {note}
        </p>
      ))}
      {run.failed && (
        <Some list={run.failed} most={3} more={(n) => say.andMore(n, 'test')}>
          {(list) =>
            keyed(list, (one) => one.name).map(([key, test]) => {
              const elsewhere = say.reason(run, test, shown);
              return (
                <div className="sp-failed" key={key}>
                  <code>
                    <Soft text={test.name} />
                  </code>
                  {test.reason && (
                    <p className="sp-reason">
                      {cut(test.reason, 220)}
                      {elsewhere && (
                        <Step page={page} step={test.step}>
                          {elsewhere}
                        </Step>
                      )}
                    </p>
                  )}
                </div>
              );
            })
          }
        </Some>
      )}
      {again && <p className="sp-note">{again}</p>}
      {run.printed?.withheld && <p className="sp-note">{say.withheld(run.printed)}</p>}
      {output && (
        <Fold className="sp-others sp-text" summary={output}>
          <Printed text={near(run.printed?.text ?? '', page)} />
          <Raw id={run.raw} />
        </Fold>
      )}
      {run.end === 'failed' && (
        <CopyPress className="sp-press" text={() => copiedFailure(say, page, run)}>
          {LABELS.copyFailure}
        </CopyPress>
      )}
    </div>
  );
}

const Names = ({ children }: { children: ReactNode }) => <div className="sp-names">{children}</div>;

/** What another session changed. A press on a name leads to that session. */
export function Theirs({
  page,
  list,
  less,
  sum,
}: {
  page: SessionPage;
  list: readonly OtherChange[];
  less?: number;
  sum?: OtherSum;
}) {
  const { to } = useAround();
  if (!list.length) return null;
  return (
    <>
      <p className="sp-label">{say.other(list, say.shown(page), sum)}</p>
      <Some list={list} most={3} less={less} more={(n) => say.andMore(n, 'file')}>
        {(some) => (
          <Names>
            {keyed(some, (one) => `${one.session} ${one.path}`).map(([key, one]) => (
              <a key={key} href={to(one.session)} title={one.name}>
                <code>
                  <Soft text={one.path} />
                </code>
              </a>
            ))}
          </Names>
        )}
      </Some>
    </>
  );
}

const FileName = ({ path, children }: { path: string; children: ReactNode }) => (
  <Go to={placeOf.file(path)}>{children}</Go>
);

/**
 * Three files stand large, texts for people small and named as such. What is more than fits is one
 * line for both. `more`: so many further ones stand only among the changed files.
 */
function Changed({ list, more }: { list: Group['after']['changed']; more: number }) {
  const code = list.filter((one) => one.kind === 'code');
  const texts = list.filter((one) => one.kind === 'text');
  const small = code.length > 3 ? [] : texts.slice(0, 4);
  const rest = [...code.slice(3), ...texts.slice(small.length)];
  const further = more > 0 && (
    <p className="sp-note">
      <Go to={placeOf.changed}>{say.andMore(more, 'file')}</Go>
    </p>
  );
  return (
    <>
      {code.slice(0, 3).map(({ path }) => (
        <div key={path}>
          <p className="sp-big">
            <FileName path={path}>
              <Soft text={nameOf(path)} />
            </FileName>
          </p>
          {folderOf(path) && (
            <p className="sp-note">
              <Soft text={folderOf(path)} />
            </p>
          )}
        </div>
      ))}
      {small.length > 0 && (
        <p className="sp-note">
          {say.document(small.length)}{' '}
          {small.map(({ path }, at) => (
            <span key={path}>
              {at > 0 && ', '}
              <FileName path={path}>
                <Soft text={path} />
              </FileName>
            </span>
          ))}
        </p>
      )}
      {rest.length > 0 ? (
        <Fold className="sp-others" summary={say.andMore(rest.length + more, 'file')}>
          <Names>
            {rest.map(({ path }) => (
              <FileName path={path} key={path}>
                <code>
                  <Soft text={path} />
                </code>
              </FileName>
            ))}
          </Names>
          {further}
        </Fold>
      ) : (
        further
      )}
    </>
  );
}

/** What came after runs that share it. */
function Later({ page, group }: { page: SessionPage; group: Group }) {
  const { after, runs } = group;
  const { changed, perhaps, shared = [], wrote, others, more = 0 } = after;
  const gone = changed.some((one) => one.gone);
  const repeat = copiedCommands(say, group);
  const held = say.held(after);
  const isOpen = [changed, perhaps, shared, wrote, others].some((list) => list.length);
  if (!isOpen && !held) return null;
  return (
    <div className="sp-after">
      {[
        {
          title: say.after(after, runs.length),
          list: changed.filter((one) => !one.gone),
          further: gone ? 0 : more,
        },
        {
          title: say.gone(after, runs.length),
          list: changed.filter((one) => one.gone),
          further: more,
        },
      ].map(
        ({ title, list, further }) =>
          title && (
            <div key={title}>
              <p className="sp-label">{title}</p>
              <Changed list={list} more={further} />
            </div>
          ),
      )}
      {[
        { title: say.shared(shared, true), list: shared, less: after.less?.shared },
        { title: say.perhaps(perhaps, true), list: perhaps, less: after.less?.perhaps },
      ].map(
        ({ title, list, less }) =>
          title && (
            <Fragment key={title}>
              <p className="sp-label">{title}</p>
              <Some list={list} most={3} less={less} more={(n) => say.andMore(n, 'file')}>
                {(some) => (
                  <Names>
                    {some.map((path) => (
                      <FileName path={path} key={path}>
                        <code>
                          <Soft text={path} />
                        </code>
                      </FileName>
                    ))}
                  </Names>
                )}
              </Some>
            </Fragment>
          ),
      )}
      {wrote.length > 0 && (
        <>
          <p className="sp-label">{say.wrote(wrote, true)}</p>
          <Some
            list={wrote}
            most={2}
            less={after.less?.wrote}
            more={(n) => say.andMore(n, 'command')}
          >
            {(list) => (
              <Names>
                {list.map((one) => (
                  <Step page={page} step={one.step} key={one.what}>
                    <code>
                      <Soft text={near(one.what, page)} />
                    </code>
                  </Step>
                ))}
              </Names>
            )}
          </Some>
        </>
      )}
      <Theirs page={page} list={others} less={after.less?.others} sum={after.otherSum} />
      {held && <p className="sp-note">{held}</p>}
      {repeat && (
        <CopyPress className="sp-press" text={repeat.text}>
          {repeat.label}
        </CopyPress>
      )}
    </div>
  );
}

/** What makes a run the same one when its check runs again: its command and its place, not its time. */
const runName = (run?: Run) => `${run?.command} ${run?.where?.name ?? ''}`;

/** So many checks that passed stand there, and one more when it would be the only one behind a press. */
const PASSED = 3;

/** The runs of a group. Behind a press are only some that passed, with nothing that limits it. */
function Together({ page, runs }: { page: SessionPage; runs: readonly Run[] }) {
  const print = (list: readonly Run[]) =>
    keyed(list, runName).map(([key, run]) => <RunFacts page={page} run={run} key={key} />);
  const shown = say.shown(page);
  const passed = runs.filter(
    (run) => run.end === 'passed' && !say.notes(page, run).length && !say.again(run, shown),
  );
  const rest = passed.length > PASSED + 1 ? passed.slice(PASSED) : [];
  return (
    <>
      {print(runs.filter((run) => !rest.includes(run)))}
      {rest.length > 0 && (
        <Fold className="sp-others sp-checks" summary={say.andMore(rest.length, 'check')}>
          {print(rest)}
        </Fold>
      )}
    </>
  );
}

const GROUPS = 3;

/**
 * The last run of each check, failed ones first. Runs with the same later changes stand together.
 * Three such groups stand there, and each further one in which a check failed.
 */
export function Runs({ page }: { page: SessionPage }) {
  const { facts } = page;
  const groups = runGroups(facts);
  if (!groups.length) return null;
  const print = (list: readonly Group[]) =>
    keyed(list, ({ runs }) => runName(runs[0])).map(([key, group]) => (
      <div className="sp-runs" key={key}>
        <Together page={page} runs={group.runs} />
        <Later page={page} group={group} />
      </div>
    ));
  const isOpen = ({ runs }: Group, at: number) =>
    at < GROUPS || runs.some((run) => run.end === 'failed');
  const rest = groups.filter((group, at) => !isOpen(group, at));
  const hidden = rest.reduce((sum, group) => sum + group.runs.length, 0);
  return (
    <>
      <p className="sp-label">{say.lastRun(facts)}</p>
      {print(groups.filter(isOpen))}
      {rest.length > 0 && (
        <Fold className="sp-others sp-checks" summary={say.andMore(hidden, 'check')}>
          {print(rest)}
        </Fold>
      )}
      {facts.more > 0 && <p className="sp-note">{say.andMore(facts.more, 'check')}</p>}
    </>
  );
}
