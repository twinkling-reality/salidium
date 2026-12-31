import { cut, LABELS } from '@salidium/core/facts';
import type { Facts as Recordings, SessionPage } from '@salidium/protocol';
import { Fragment, type ReactNode } from 'react';
import { Absent, Go, keyed, placeOf, Recorded, Soft, Some, say, Unseen } from './parts.tsx';
import { Runs, Theirs } from './Runs.tsx';
import { ToStep as Step } from './ToStep.tsx';

const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const NUMBER = /([\d.]+)/;

/** A line in which a number was changed, whole, with the number marked. */
function Swapped({ line, other }: { line: string; other: string }) {
  const beside = other.split(NUMBER);
  return (
    <p className="sp-big">
      <code>
        {line.split(NUMBER).map((part, at) =>
          part === beside[at] ? (
            part
          ) : (
            // biome-ignore lint/suspicious/noArrayIndexKey: the parts of one line have no name but their place.
            <mark key={at}>{part}</mark>
          ),
        )}
      </code>
    </p>
  );
}

/** Numbers that were changed in test files: the line as it was and the line as it is. */
function Numbers({ facts }: { facts: Recordings }) {
  const title = say.numbers(facts);
  if (!title) return null;
  return (
    <div className="sp-numbers">
      <p className="sp-label">{title}</p>
      <Some
        list={facts.numbers}
        most={3}
        less={facts.less?.numbers}
        more={(n) => say.andMore(n, 'number')}
      >
        {(list) =>
          keyed(list, (one) => `${one.path} ${one.before} ${one.now}`).map(([key, one]) => (
            <div className="sp-swap" key={key}>
              <p>
                <Go to={placeOf.file(one.path)}>{one.test ?? <Soft text={nameOf(one.path)} />}</Go>
              </p>
              {one.test && (
                <p className="sp-note">
                  <Soft text={nameOf(one.path)} />
                </p>
              )}
              <p className="sp-note">{say.line('before')}</p>
              <Swapped line={one.before} other={one.now} />
              <p className="sp-note">{say.line('after')}</p>
              <Swapped line={one.now} other={one.before} />
            </div>
          ))
        }
      </Some>
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** What Salidium recorded, always at this place and in this order, also when there is nothing. */
export function Facts({ page, compact = false }: { page: SessionPage; compact?: boolean }) {
  const { facts, files, way } = page;
  const shown = say.shown(page);
  const [none, cutOff, sum, maybe, plan] = [
    say.none(facts),
    say.cutOff(facts),
    say.files(files.sum),
    say.maybe(files),
    say.plan(facts),
  ];
  const [claim, passed, outside, uncompared, background, stashes, folder, lostTests] = [
    say.claim(facts),
    say.passed(files),
    say.outside(files),
    say.uncompared(facts),
    say.background(facts),
    say.stashes(facts, shown),
    say.folder(files),
    say.lostTests(facts.lostTests),
  ];
  const git = [
    ...[say.branch(page), say.commits(page), say.behind(facts), say.leftOut(facts)],
    say.pushed(page),
  ].filter((one) => one !== undefined);
  return (
    <Recorded as="aside" className="sp-facts" by={placeOf.facts}>
      <h2 id={placeOf.facts}>{say.recorded(page)}</h2>
      {facts.pauses.map((pause) => (
        <p className="sp-hole" key={pause.from}>
          {say.hole(page, pause)}
        </p>
      ))}
      <Absent n={facts.less?.pauses} what="pause" />
      {none && <p>{none}</p>}
      {claim && <p className="sp-note">{claim}</p>}
      <Runs page={page} />
      {lostTests && <p className="sp-note">{lostTests}</p>}
      <Numbers facts={facts} />
      {keyed(facts.started, (one) => one.label).map(([key, one]) => (
        <div className="sp-run" key={key}>
          <p className="sp-cmd">
            <Step page={page} step={one.step}>
              <code>
                <Soft text={cut(one.label, 60)} />
              </code>
            </Step>
          </p>
          <p className="sp-note">{say.started(page, one)}</p>
        </div>
      ))}
      <Absent n={facts.less?.started} what="check" />
      {background && <p className="sp-note">{background}</p>}
      {keyed(facts.apart, (one) => one.run.at).map(([key, one]) => (
        <p className="sp-note sp-apart" key={key}>
          {say.tried(one, shown)}
        </p>
      ))}
      <Absent n={facts.less?.apart} what="check" />
      {stashes && <p className="sp-note sp-apart">{stashes}</p>}
      {facts.others.length > 0 && (
        <div className="sp-after">
          <Theirs page={page} list={facts.others} less={facts.less?.others} sum={facts.otherSum} />
        </div>
      )}
      {uncompared && <p className="sp-note">{uncompared}</p>}
      {cutOff && <p className="sp-note">{cutOff}</p>}
      {!compact && (
        <dl>
          {way.steps > 0 && (
            <Row label={LABELS.changed}>
              {sum ? (
                <>
                  <Go to={placeOf.changed} down>
                    {sum}
                  </Go>{' '}
                  <span className="sp-count">{say.lines(files.sum, true)}</span>
                </>
              ) : (
                say.noFiles(page)
              )}
              {folder && <p className="sp-note">{folder}</p>}
              {passed && (
                <p className="sp-note">
                  <Soft text={passed} />
                </p>
              )}
              {maybe && <p className="sp-note">{maybe}</p>}
              {outside && <p className="sp-note">{outside}</p>}
            </Row>
          )}
          {git.length > 0 && (
            <Row label={LABELS.git}>
              {git.map((one, at) => (
                <Fragment key={one}>
                  {at > 0 && ' '}
                  <Soft text={one} />
                </Fragment>
              ))}
            </Row>
          )}
          {way.steps > 0 && (
            <Row label={LABELS.steps}>
              <Go to={placeOf.way} down>
                <span aria-hidden="true">{way.steps}</span>
                <Unseen>{say.many(way.steps, 'step')}</Unseen>
              </Go>
            </Row>
          )}
          {plan && <Row label={LABELS.plan}>{plan}</Row>}
          <Row label={LABELS.agent}>
            <Soft text={say.agent(page)} />
          </Row>
        </dl>
      )}
    </Recorded>
  );
}
