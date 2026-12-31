import type { StoredEvent } from '@salidium/protocol';
import { useEffect, useReducer, useState } from 'react';
import { type Fact, recordFacts } from '../lib/recordFacts.ts';
import { useAppStore } from '../store/appStore.ts';
import { Icon } from './Icon.tsx';
import { Loading } from './Loading.tsx';
import { NAMES } from './names.ts';
import { Panel, PanelPresence } from './Panel.tsx';
import { asSentence, Choice, Presses, Section } from './panelParts.tsx';
import {
  CopyPress,
  Fold,
  keyed,
  Printed,
  Recorded,
  Soft,
  say,
  Time,
  Unseen,
} from './session/parts.tsx';

interface Raw {
  event: StoredEvent;
  raw: unknown;
  path?: string;
  line?: number;
  reason?: string;
}

const SIDES = [
  { value: 'stored', label: 'Stored By Salidium' },
  { value: 'written', label: 'Written By Agent' },
] as const;

/** Why there is no line of the agent's own, by what the daemon says. Any other reason stands as it came. */
const NOT_THERE: ReadonlyArray<[RegExp, string]> = [
  [
    /derived event|no provider record identity/,
    'No file of the agent holds this entry. It came to Salidium directly from the agent, or Salidium worked it out.',
  ],
  [/^suppressed/, 'This line is not shown, because it may hold passwords or keys.'],
  [/raw suppressed$/, 'This line is too long to be shown.'],
  [/is not enabled/, 'This agent is turned off in Settings, so its records are not read.'],
  [/no longer on disk/, 'The agent’s file is no longer on this computer.'],
  [
    /changed since|not found at|has moved/,
    'The agent’s file has changed since Salidium read it, so the line for this entry is no longer known.',
  ],
  [
    /re-ingest/,
    'Salidium cannot tell whether this is still the line that it read, so it is not shown.',
  ],
];
const whyNotThere = (reason = 'The agent’s own record of this entry is missing') =>
  NOT_THERE.find(([known]) => known.test(reason))?.[1] ?? asSentence(reason);

const asText = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2);

/**
 * The record behind a statement of the page, by which a person can check it. It has two sides: what
 * Salidium read out of the record and stored, and the line that the agent itself wrote into its file.
 * When the two disagree, the page is wrong.
 */
export function RawRecord() {
  const at = useAppStore((s) => s.rawOpen);
  return (
    <PanelPresence>{at ? <Entry session={at.sessionId} entry={at.eventId} /> : null}</PanelPresence>
  );
}

/** An entry, and the ones before and after it in the order in which Salidium stored them. */
function useEntry(session: string, entry: string) {
  const api = useAppStore((s) => s.api);
  const [raw, setRaw] = useState<Raw>();
  const [error, setError] = useState<string>();
  const [around, setAround] = useState<{ before?: string; after?: string }>({});
  const [asked, again] = useReducer((times: number) => times + 1, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `asked` asks once more.
  useEffect(() => {
    if (!api) return;
    // The person can be at the next entry before the answer about this one comes.
    let late = false;
    setRaw(undefined);
    setError(undefined);
    setAround({});
    api.raw(session, entry).then(
      (one) => {
        if (late) return;
        setRaw(one);
        // Their numbers have no gaps. At both ends of a session one of the two is missing.
        const { seq } = one.event;
        const idOf = (near: StoredEvent[], at: number) => near.find((e) => e.seq === at)?.id;
        api.events(session, seq - 2, seq + 1, 3).then(
          (near) => {
            if (!late) setAround({ before: idOf(near, seq - 1), after: idOf(near, seq + 1) });
          },
          // The entry itself stands there also without its neighbours.
          () => undefined,
        );
      },
      (reason) => {
        if (!late) setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      late = true;
    };
  }, [api, session, entry, asked]);
  return { raw, error, around, again };
}

function Entry({ session, entry }: { session: string; entry: string }) {
  const { raw, error, around, again } = useEntry(session, entry);
  const [side, setSide] = useState<(typeof SIDES)[number]['value']>('stored');
  const open = useAppStore((s) => s.openRaw);
  const close = useAppStore((s) => s.closeRaw);
  const { before, after } = around;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { key, metaKey, ctrlKey, altKey, shiftKey } = event;
      if (event.defaultPrevented || metaKey || ctrlKey || altKey || shiftKey) return;
      if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
      if (event.target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      const to = key === 'ArrowLeft' ? before : after;
      if (to) open(session, to);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, session, before, after]);

  /** It keeps the keyboard also when there is no further one, so it is not switched off. */
  const step = (label: string, key: string, way: string, to: string | undefined) => (
    <button
      type="button"
      className={`sp-icon ${way}`}
      aria-label={label}
      title={`${label} (${key})`}
      aria-disabled={!to || undefined}
      onClick={() => to && open(session, to)}
    >
      <Icon name="down" />
    </button>
  );
  return (
    <Panel
      title={NAMES.rawRecord}
      wide
      views={<Choice name="Side" value={side} options={SIDES} choose={setSide} />}
      acts={
        <>
          {step('Previous Entry', '←', 'sp-back-to', before)}
          {step('Next Entry', '→', 'sp-on-to', after)}
        </>
      }
      onClose={close}
    >
      {error !== undefined && (
        <section role="alert">
          <p>This entry was not loaded. {asSentence(error)}</p>
          <button type="button" className="sp-btn" onClick={again}>
            {NAMES.tryAgain}
          </button>
        </section>
      )}
      {!raw && error === undefined && <Loading label="Loading the entry" block />}
      {raw && (side === 'stored' ? <Stored raw={raw} /> : <Written raw={raw} />)}
    </Panel>
  );
}

/** Takes both sides away as a file, to show somebody else that they disagree. */
function save({ event, path, line, raw, reason }: Raw) {
  const both = { event, provider: { path, line, record: raw, reason } };
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(both, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = `salidium-${event.seq}-${event.kind}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function Head({ raw, text }: { raw: Raw; text: string }) {
  const { title, meta } = recordFacts(raw.event);
  return (
    <>
      <h3 className="sp-entry">{title}</h3>
      <p className="sp-note">{meta.replace(' · ', ', ')}</p>
      <Presses>
        <CopyPress text={text}>Copy Entry</CopyPress>
        <button type="button" className="sp-btn" onClick={() => save(raw)}>
          {NAMES.saveFile}
        </button>
      </Presses>
    </>
  );
}

/** What was read out of the record comes first, and all of it can be opened to check that. */
function Stored({ raw }: { raw: Raw }) {
  const { facts, origin } = recordFacts(raw.event);
  const all = asText(raw.event);
  return (
    <>
      <section>
        <Head raw={raw} text={all} />
        <Facts list={facts} />
      </section>
      <Section title="How We Know">
        <Facts list={origin} />
        <Fold className="sp-others" summary="Whole Entry">
          <Whole text={all} />
        </Fold>
      </Section>
    </>
  );
}

function Written({ raw: found }: { raw: Raw }) {
  const { raw, path, line = 0, reason } = found;
  const text = raw === null || raw === undefined ? undefined : asText(raw);
  return (
    <section>
      <Head raw={found} text={text ?? asText(found.event)} />
      {path !== undefined && (
        <Facts list={[{ label: 'Line', value: `${path}:${line + 1}`, mono: true, copy: true }]} />
      )}
      {text === undefined ? <p>{whyNotThere(reason)}</p> : <Whole text={text} />}
    </section>
  );
}

const Whole = ({ text }: { text: string }) => (
  <Recorded className="sp-piece">
    <pre>{text}</pre>
  </Recorded>
);

const Facts = ({ list }: { list: Fact[] }) => (
  <dl className="sp-pairs">
    {keyed(list, ({ label, value }) => `${label} ${value}`).map(([key, one]) => (
      <One key={key} fact={one} />
    ))}
  </dl>
);

/** A fact with its name. What a program printed or ran stands on the ground of what was recorded. */
function One({ fact: { label, value, mono, block, copy, note, time } }: { fact: Fact }) {
  return (
    <div className={block ? 'is-block' : undefined}>
      <dt>
        <Soft text={label} />
      </dt>
      <dd>
        {block && mono ? (
          <Recorded className="sp-piece" of={label}>
            <Printed text={value} name={label} />
          </Recorded>
        ) : block ? (
          <p className="sp-own">{value}</p>
        ) : time ? (
          <Time at={value}>{say.moment(value)}</Time>
        ) : mono ? (
          <code>
            <Soft text={value} />
          </code>
        ) : (
          <span>{value}</span>
        )}
        {note && (
          <span className="sp-note">
            {' '}
            <Soft text={note} />
          </span>
        )}
        {copy && (
          <CopyPress className="sp-press" text={value}>
            Copy<Unseen>{` the ${label.toLowerCase()}`}</Unseen>
          </CopyPress>
        )}
      </dd>
    </div>
  );
}
