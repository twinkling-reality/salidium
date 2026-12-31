import { copiedForAgent, copiedRecord, LABELS } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { many } from '../../lib/checkKind.ts';
import { copyText } from '../../lib/copy.ts';
import { downloadSessionExport } from '../../lib/sessionExport.ts';
import { useAppStore } from '../../store/appStore.ts';
import { useDismiss } from '../Controls.tsx';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { ByHand, Go, notDone, placeOf, Soft, say, useAround, useEscape } from './parts.tsx';

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </>
  );
}

/** What is known of the session as a whole. */
function Facts({ page, close }: { page: SessionPage; close: () => void }) {
  const { facts, files, way } = page;
  const shown = say.shown(page);
  const [none, plan, changed, folder] = [
    say.none(facts),
    say.plan(facts),
    [say.files(files.sum), say.lines(files.sum, true)].filter(Boolean).join(', '),
    say.folder(files),
  ];
  const git = [
    ...[say.branch(page), say.commits(page), say.behind(facts), say.leftOut(facts)],
    say.pushed(page),
  ].filter((one) => one !== undefined);
  const { from, to = page.last } = page;
  return (
    <dl>
      <Fact name={LABELS.agent}>
        <Soft text={say.agent(page)} />
      </Fact>
      {git.length > 0 && (
        <Fact name={LABELS.git}>
          <Soft text={git.join(' ')} />
        </Fact>
      )}
      {(changed || say.noFiles(page)) && (
        <Fact name={LABELS.changed}>
          {changed || say.noFiles(page)}
          {folder && ` ${folder}`}
        </Fact>
      )}
      {none && <Fact name={NAMES.checks}>{none}</Fact>}
      {plan && <Fact name={LABELS.plan}>{plan}</Fact>}
      {from && (
        <Fact name={NAMES.time}>
          {say.moment(from, shown)}
          {to && ` to ${say.moment(to, shown)}`}
          {say.works(page) && ` ${say.works(page)}`}
        </Fact>
      )}
      {way.steps > 0 && (
        <Fact name={LABELS.steps}>
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: the press inside of it has the keys. */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: as above. */}
          <span onClick={close}>
            <Go to={placeOf.way}>
              {way.steps}
              <span className="sr-only">{` ${many(way.steps, 'step').replace(/^\S+ /, '')}`}</span>
            </Go>
          </span>
        </Fact>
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
  const copyForAgent = async (of: SessionPage) => {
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
        {page && <Facts page={page} close={close} />}
        <div className="sp-pop-acts">
          {page && (
            <>
              {ask && press(NAMES.askAnother, ask)}
              {press(NAMES.copyForAgent, () => copyForAgent(page), {
                stays: true,
                isDone: copied === 'agent',
              })}
              {press(NAMES.copyFacts, () => copy('facts', copiedRecord(say, page)), {
                stays: true,
                isDone: copied === 'facts',
              })}
              {press(NAMES.saveFile, () => save(page), { stays: true })}
              {press(NAMES.rawRecord, newestRecord)}
              {page.files.sum.files > 0 && press(NAMES.projectMap, () => openPanel('where'))}
            </>
          )}
          {putAway && press(isAway ? NAMES.restore : NAMES.archive, putAway)}
        </div>
        {page && remove && (
          <div className="sp-pop-acts">{press(NAMES.delete, remove, { className: 'is-bad' })}</div>
        )}
        {byHand !== undefined && <ByHand text={byHand} onClose={closeByHand} />}
      </div>
      <span className="sr-only" aria-live="polite">
        {copied ? LABELS.copied : ''}
      </span>
    </div>
  );
}
