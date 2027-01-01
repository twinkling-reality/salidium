import { copiedForAgent, copiedRecord, LABELS, near } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { many } from '../../lib/checkKind.ts';
import { copyText } from '../../lib/copy.ts';
import { downloadSessionExport } from '../../lib/sessionExport.ts';
import { useAppStore } from '../../store/appStore.ts';
import { useDismiss } from '../Controls.tsx';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { dayOf } from './Head.tsx';
import {
  Absent,
  ByHand,
  goTo,
  notDone,
  placeOf,
  Soft,
  say,
  useAround,
  useEscape,
} from './parts.tsx';
import { isSure, Unsures, unsureName } from './RecordChecks.tsx';

/** What is known under one name, each sentence on a line of its own. */
function Fact({
  name,
  of,
  children,
}: {
  name: string;
  of: ReadonlyArray<string | undefined>;
  children?: ReactNode;
}) {
  const known = of.filter((one) => one);
  if (!known.length && ![children].flat().some(Boolean)) return null;
  return (
    <>
      <dt>{name}</dt>
      <dd>
        {known.map((one) => (
          <p key={one}>
            <Soft text={one ?? ''} />
          </p>
        ))}
        {children}
      </dd>
    </>
  );
}

/** A sentence that counts something, and behind it what it counts. */
function Counted({ says, children }: { says?: string; children: ReactNode }) {
  return (
    <details>
      <summary>
        <span>{says}</span>
        <Icon name="down" />
      </summary>
      {children}
    </details>
  );
}

/** A few words under a name. Where more is known than they say, they open it. */
function Brief({
  name,
  says,
  of,
  children,
}: {
  name: string;
  says?: string;
  of: ReadonlyArray<string | undefined>;
  children?: ReactNode;
}) {
  const known = of.filter((one) => one);
  if (!says) return <Fact name={name} of={known} />;
  if (!known.length && ![children].flat().some(Boolean)) return <Fact name={name} of={[says]} />;
  return (
    <>
      <dt>{name}</dt>
      <dd>
        <Counted says={says}>
          <div className="sp-pop-more">
            {known.map((one) => (
              <p key={one}>
                <Soft text={one ?? ''} />
              </p>
            ))}
            {children}
          </div>
        </Counted>
      </dd>
    </>
  );
}

/** Files that were changed elsewhere, by name. */
function Outside({ page }: { page: SessionPage }) {
  const { outside } = page.files;
  const says = say.outside(page.files);
  if (!outside?.paths.length) return says && <p>{says}</p>;
  return (
    <Counted says={says}>
      <ul className="sp-names">
        {outside.paths.map((path) => (
          <li key={path}>
            <code>
              <Soft text={near(path, page)} />
            </code>
          </li>
        ))}
      </ul>
      <Absent n={outside.files + (outside.perhaps ?? 0) - outside.paths.length} what="file" />
    </Counted>
  );
}

/** What is known of the session as a whole, and what of it is known only in part. */
function Facts({ page }: { page: SessionPage }) {
  const { facts, files, from, to = page.last } = page;
  const { wrote, perhaps, shared, less } = files;
  const shown = say.shown(page);
  const sum = [say.files(files.sum), say.lines(files.sum, true)].filter(Boolean).join(', ');
  const together = (list: ReadonlyArray<string | undefined>) => list.filter(Boolean).join(' ');
  const has = (list: ReadonlyArray<string | false | undefined>) => list.filter(Boolean).join(', ');
  const changed = files.sum.files > 0 && has([many(files.sum.files, 'file'), say.lines(files.sum)]);
  const { commits, unsure: open, elsewhere } = facts.git;
  const isCommitted = commits > 0 || open?.commits || elsewhere;
  const unsure = { wrote, perhaps, shared, less };
  // Without a check the record names them itself.
  const isNamed = facts.runs.length > 0 && !isSure(unsure);
  // The times of one day stand in the head already.
  const hasTimes = from && (page.state === 'works' || (to && dayOf(from) !== dayOf(to)));
  return (
    <dl>
      <Fact name={LABELS.agent} of={[say.agent(page)]} />
      <Brief
        name={LABELS.git}
        says={has([
          page.branch,
          commits > 0 && many(commits, 'commit'),
          files.sum.files > 0 && !isCommitted && 'no commit',
          facts.git.pushed !== undefined && 'pushed',
        ])}
        of={[
          page.switched ? say.branch(page) : undefined,
          isCommitted ? say.commits(page) : undefined,
          say.behind(facts),
          say.leftOut(facts),
          say.pushed(page),
        ]}
      />
      <Brief
        name={LABELS.changed}
        says={changed || ((sum || say.noFiles(page)) && 'No files')}
        of={[
          together([
            sum.replace(/ lines?$/, '') === changed ? undefined : sum || say.noFiles(page),
            say.folder(files),
          ]),
          say.passed(files),
          isNamed ? undefined : say.maybe(files),
        ]}
      >
        {isNamed && (
          <Counted says={say.maybe(files) ?? unsureName(unsure)}>
            <Unsures page={page} of={unsure} later={false} />
          </Counted>
        )}
        {say.outside(files) && <Outside page={page} />}
      </Brief>
      <Fact name={NAMES.checks} of={[say.none(facts), say.cutOff(facts), say.uncompared(facts)]} />
      <Fact name={NAMES.background} of={[say.background(facts)]} />
      <Fact name={LABELS.plan} of={[say.plan(facts)]} />
      {hasTimes && (
        <Fact
          name={NAMES.time}
          of={[
            together([
              say.moment(from, shown),
              to && `to ${say.moment(to, shown)}`,
              say.works(page),
            ]),
          ]}
        />
      )}
    </dl>
  );
}

type Copied = 'agent' | 'facts';

/**
 * What is needed now and then: the facts of the whole session, and what can be done with it. It
 * stands behind the three dots over the record.
 */
export function Details({
  id,
  page,
  title,
  isAway,
  putAway,
  remove,
  ask,
}: {
  id: string;
  page?: SessionPage;
  title?: string;
  isAway: boolean;
  /** Archives the session or takes it back. Absent where that is not possible. */
  putAway?: () => void;
  /** Asks whether to delete it. */
  remove?: () => void;
  /** Brings the question to another agent into sight. Absent where nobody can be asked. */
  ask?: () => void;
}) {
  const { client, tell } = useAround();
  const api = useAppStore((s) => s.api);
  const openPanel = useAppStore((s) => s.openPanel);
  const openRaw = useAppStore((s) => s.openRaw);
  const entries = useAppStore((s) => s.sessions[id]?.latestSeq);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<Copied>();
  const [byHand, setByHand] = useState<string>();
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    setOpen(false);
    setByHand(undefined);
  }, []);
  const root = useDismiss(open, close);
  const closeByHand = useCallback(() => {
    setByHand(undefined);
    box.current?.focus();
  }, []);
  useEscape(byHand !== undefined, closeByHand);
  useEffect(() => {
    if (open) box.current?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (what: Copied, text: string) => {
    const done = (await copyText(text)) === 'copied';
    setCopied(done ? what : undefined);
    setByHand(done ? undefined : text);
  };
  const copyHandover = async (of: SessionPage) => {
    const last = of.turns.at(-1);
    const turns = last ? [await client.whole(of.id, last)] : [];
    await copy('agent', copiedForAgent(say, { ...of, turns }));
  };
  const save = async (of: SessionPage) => {
    const { program, cwd, model } = of;
    downloadSessionExport(
      { id: of.id, provider: program, title: title ?? cwd, cwd, ...(model ? { model } : {}) },
      await client.view(id),
    );
  };
  const newestRecord = async () => {
    if (!api) return;
    // The list holds the newest sessions only, and not one that was found by a search.
    const seq = entries ?? (await api.snapshot(id)).seq;
    const [newest] = await api.events(id, seq - 1, seq, 1);
    if (newest) openRaw(id, newest.id);
    else tell({ text: 'No raw record is available for this session.' });
  };
  const press = (
    label: string,
    run: () => unknown,
    { stays = false, isDone = false, className = '' } = {},
  ) => (
    <button
      type="button"
      className={className || undefined}
      onClick={() => {
        if (!stays) {
          close();
          // What it opens gives the keyboard back to where it was then.
          button.current?.focus();
        }
        void Promise.resolve(run()).catch((error) => tell({ text: notDone('part', error) }));
      }}
    >
      {/* It keeps its name for those who hear it. That it is done is said once, below. */}
      {isDone ? (
        <>
          <span aria-hidden="true">{LABELS.copied}</span>
          <span className="sr-only">{label}</span>
        </>
      ) : (
        label
      )}
    </button>
  );
  if (!page && !putAway) return null;
  return (
    <div className="sp-details" ref={root}>
      <button
        ref={button}
        type="button"
        className="sp-icon"
        aria-label={NAMES.details}
        title={NAMES.details}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setByHand(undefined);
          setOpen((was) => !was);
        }}
      >
        <Icon name="more" />
      </button>
      <div
        className="sp-pop"
        role="dialog"
        aria-label={NAMES.details}
        tabIndex={-1}
        ref={box}
        hidden={!open}
      >
        {page && (
          <>
            <div className="sp-pop-acts">
              {say.way(page) && press(NAMES.allSteps, () => goTo(placeOf.way))}
              {page.files.sum.files > 0 && press(NAMES.projectMap, () => openPanel('where'))}
              {press(NAMES.rawRecord, newestRecord)}
            </div>
            <div className="sp-pop-acts">
              {ask && press(NAMES.askAnother, ask)}
              {press(NAMES.copyHandover, () => copyHandover(page), {
                stays: true,
                isDone: copied === 'agent',
              })}
              {press(NAMES.copySummary, () => copy('facts', copiedRecord(say, page)), {
                stays: true,
                isDone: copied === 'facts',
              })}
              {press(NAMES.saveSession, () => save(page), { stays: true })}
            </div>
          </>
        )}
        <div className="sp-pop-acts">
          {putAway && press(isAway ? NAMES.restore : NAMES.archive, putAway)}
          {page && remove && press(NAMES.delete, remove, { className: 'is-bad' })}
        </div>
        {/* Last, because nobody knows how long it is, and a press has to stay where it was. */}
        {page && <Facts page={page} />}
        {byHand !== undefined && <ByHand text={byHand} onClose={closeByHand} />}
      </div>
      <span className="sr-only" aria-live="polite">
        {copied ? LABELS.copied : ''}
      </span>
    </div>
  );
}
