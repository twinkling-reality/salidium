import { formatBytes } from '@salidium/core';
import type { EffectiveOperationalConfig, StorageDeletionPreview } from '@salidium/protocol';
import { useEffect, useReducer, useRef, useState } from 'react';
import { ApiError, isUnanswered } from '../api/client.ts';
import { many } from '../lib/checkKind.ts';
import { CLI } from '../lib/cli.ts';
import { providerLabel } from '../lib/providerLabel.ts';
import { useReturnFocus } from '../lib/useReturnFocus.ts';
import { useAppStore } from '../store/appStore.ts';
import { between, OnOff, Pick, Press, Presses, Row, Section } from './panelParts.tsx';
import { RECORDS_STAY } from './StorageComposition.tsx';
import { say, useEscape } from './session/parts.tsx';

type Values = EffectiveOperationalConfig['values'];
type Kept = Values['retention']['days']['value'];
type Change = Parameters<ReturnType<typeof useAppStore.getState>['setOperationalConfig']>[0];

const KEPT = [
  ['forever', 'Forever'],
  [30, '30 Days'],
  [90, '90 Days'],
  [365, '365 Days'],
] as const satisfies ReadonlyArray<readonly [Kept, string]>;

const WAITED = [
  [5, '5 Minutes'],
  [10, '10 Minutes'],
  [30, '30 Minutes'],
  [60, '1 Hour'],
] as const;

const SIZES = [1, 5, 10, 20].map((gb) => [gb * 1_000_000_000, `${gb} GB`] as const);

const PAUSES = [
  [5, '5 Minutes'],
  [30, '30 Minutes'],
  [60, '1 Hour'],
  [240, '4 Hours'],
] as const;

/** The terminal takes other values too. */
const inMinutes = (count: number) => `${count} ${count === 1 ? 'Minute' : 'Minutes'}`;

const AGENTS = ['claude-code', 'codex', 'salidium/opencode'] as const;

/** What a stored change is about that only takes effect when Salidium starts again. */
const AFTER_RESTART: Record<string, string> = {
  'history.days': 'how much earlier work is read',
  'git.enabled': 'whether Git is read',
  'providers.enabled': 'which agents are recorded',
};

const isLocked = ({ source }: { source: string }) => source === 'environment';

/** Why a value cannot be changed here. */
const lockOf = (of: { source: string; environment?: string }) =>
  isLocked(of) ? `Set by the environment variable ${of.environment}.` : undefined;

/** One after the other. The store refuses a second change while the first is on its way. */
let last: Promise<void> = Promise.resolve();
const inTurn = (act: () => Promise<void>) => {
  last = last.then(act).catch(() => {});
};

const change = (patch: Change) => inTurn(() => useAppStore.getState().setOperationalConfig(patch));

/** While a value from here is stored all stay in reach, or the keyboard would lose its place. */
const useIsBusy = () =>
  useAppStore(({ operationsPending: now }) => now !== undefined && now !== 'policy');

/** What a shorter time deletes, counted before anything goes. */
export function useOlder(days: Kept | undefined) {
  const api = useAppStore((state) => state.api);
  const [preview, setPreview] = useState<StorageDeletionPreview>();
  const [isCounting, setIsCounting] = useState(false);
  const [hasFailed, setHasFailed] = useState(false);
  const [round, countAgain] = useReducer((times: number) => times + 1, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each round counts once more.
  useEffect(() => {
    setPreview(undefined);
    setIsCounting(false);
    setHasFailed(false);
    if (!api || typeof days !== 'number') return;
    let current = true;
    setIsCounting(true);
    api
      .previewStorageDeletion({ kind: 'retention', days })
      .then((next) => current && setPreview(next))
      .catch(() => current && setHasFailed(true))
      .finally(() => current && setIsCounting(false));
    return () => {
      current = false;
    };
  }, [api, days, round]);
  return { preview, setPreview, isCounting, hasFailed, countAgain };
}

function OlderWords({
  days,
  preview,
}: {
  days: number;
  preview: StorageDeletionPreview | undefined;
}) {
  const range = preview && between(preview.oldestAt, preview.newestAt);
  const kept = preview?.kept;
  return (
    <p>
      {!preview ? (
        `Keeping ${days} days permanently removes unpinned sessions with no activity in the last ${days} days. This cannot be undone.`
      ) : preview.sessions > 0 ? (
        <>
          Keeping {days} days permanently removes <b>{say.many(preview.sessions, 'session')}</b> (
          {formatBytes(preview.bytes)}
          {range && `, ${range}`}). This cannot be undone.
        </>
      ) : (
        `There is nothing to delete right now. From now on, sessions with no activity in the last ${days} days are deleted automatically.`
      )}{' '}
      {RECORDS_STAY}
      {kept !== undefined &&
        ` ${kept.toLocaleString()} older ${
          kept === 1 ? 'session stays' : 'sessions stay'
        } for now and may hold work Salidium has not read: the agent used the file since, or its folder is not there.`}
    </p>
  );
}

/** How long sessions are kept. A shorter time deletes some of them, so it asks first. */
export function RetentionSettings({ config }: { config: EffectiveOperationalConfig }) {
  const { days } = config.values.retention;
  const remove = useAppStore((state) => state.deleteStorage);
  const isBusy = useIsBusy();
  const [wanted, setWanted] = useState<Kept>();
  const { preview, setPreview, isCounting, countAgain } = useOlder(wanted);
  const question = useRef<HTMLDivElement>(null);
  const isAsked = typeof wanted === 'number';
  useReturnFocus(isAsked, question);
  useEscape(isAsked, () => {
    if (!isBusy) setWanted(undefined);
  });
  useEffect(() => {
    if (isAsked) question.current?.scrollIntoView?.({ block: 'nearest' });
  }, [isAsked]);
  // It holds by now, as after a deletion whose answer was lost. There is nothing to ask any more.
  useEffect(() => {
    if (wanted === days.value) setWanted(undefined);
  }, [wanted, days.value]);
  const length = (value: Kept) => (value === 'forever' ? Number.POSITIVE_INFINITY : value);
  const keep = (next: Kept) => {
    setWanted(undefined);
    change({ retention: { days: next } });
  };
  const agree = () => {
    if (typeof wanted !== 'number') return;
    if (!preview) return keep(wanted);
    remove({ kind: 'retention', days: wanted }, preview.sessions).then(
      () => setWanted(undefined),
      (error) => {
        // It is another number by now, so the question stands there again with that one.
        if (error instanceof ApiError && error.status === 409 && error.preview)
          setPreview(error.preview);
        // They may be gone although no answer came.
        else if (isUnanswered(error)) countAgain();
      },
    );
  };
  return (
    <>
      <Pick
        label="Keep History"
        note={lockOf(days)}
        value={wanted ?? days.value}
        options={KEPT}
        disabled={isBusy || isLocked(days)}
        choose={(next) => (length(next) < length(days.value) ? setWanted(next) : keep(next))}
      />
      {isAsked && (
        <div ref={question} className="sp-confirm" role="alert">
          {isCounting ? (
            <p>Counting sessions older than {wanted} days…</p>
          ) : (
            <OlderWords days={wanted} preview={preview} />
          )}
          <Presses>
            <Press off={isBusy} act={() => setWanted(undefined)}>
              Cancel
            </Press>
            <Press
              className={preview?.sessions === 0 ? 'sp-btn' : 'sp-btn is-bad'}
              off={isBusy || isCounting}
              act={agree}
            >
              {!preview
                ? 'Delete Older Sessions'
                : preview.sessions > 0
                  ? `Delete ${many(preview.sessions, 'Session')}`
                  : `Keep ${wanted} Days`}
            </Press>
          </Presses>
        </div>
      )}
    </>
  );
}

/** From when on Salidium says that something is wrong with itself, and how. */
export function AlertLimits({ config }: { config: EffectiveOperationalConfig }) {
  const { alerts } = config.values;
  const isBusy = useIsBusy();
  const { nativeNotifications, queueAgeMinutes, databaseSizeBytes, cooldownMinutes } = alerts;
  const own = Object.entries(alerts)
    .filter(([, { source }]) => source === 'stored')
    .map(([key]) => `alerts.${key}`);
  return (
    <>
      <Row name="Notifications" note={lockOf(nativeNotifications)}>
        <OnOff
          name="Notifications"
          on={nativeNotifications.value}
          disabled={isBusy || isLocked(nativeNotifications)}
          set={(on) => change({ alerts: { nativeNotifications: on } })}
        />
      </Row>
      <Section title="Warn When">
        <Pick
          label="Files Wait"
          note={lockOf(queueAgeMinutes)}
          value={queueAgeMinutes.value}
          options={WAITED}
          other={inMinutes}
          disabled={isBusy || isLocked(queueAgeMinutes)}
          choose={(next) => change({ alerts: { queueAgeMinutes: next } })}
        />
        <Pick
          label="Storage Reaches"
          note={lockOf(databaseSizeBytes)}
          value={databaseSizeBytes.value}
          options={SIZES}
          other={formatBytes}
          disabled={isBusy || isLocked(databaseSizeBytes)}
          choose={(next) => change({ alerts: { databaseSizeBytes: next } })}
        />
        <Pick
          label="Repeat After"
          note={lockOf(cooldownMinutes)}
          value={cooldownMinutes.value}
          options={PAUSES}
          other={inMinutes}
          disabled={isBusy || isLocked(cooldownMinutes)}
          choose={(next) => change({ alerts: { cooldownMinutes: next } })}
        />
        {own.length > 0 && (
          <Row name="Defaults">
            <Press
              off={isBusy}
              act={() => {
                for (const key of own)
                  inTurn(() => useAppStore.getState().resetOperationalConfig(key));
              }}
            >
              Restore Defaults
            </Press>
          </Row>
        )}
      </Section>
    </>
  );
}

/** Whose sessions Salidium reads. */
export function ReadAgents({ config }: { config: EffectiveOperationalConfig }) {
  const { enabled } = config.values.providers;
  const isBusy = useIsBusy();
  const waiting = config.restartRequired.map((key) => AFTER_RESTART[key] ?? key);
  return (
    <Section title="Recorded">
      {AGENTS.map((agent) => {
        const name = `${providerLabel(agent)}${agent === 'salidium/opencode' ? ' (Beta)' : ''}`;
        return (
          <Row key={agent} name={name}>
            <OnOff
              name={name}
              on={enabled.value.includes(agent)}
              disabled={isBusy || isLocked(enabled)}
              set={(on) =>
                inTurn(() => {
                  const { operations, setOperationalConfig } = useAppStore.getState();
                  // What is on when its turn comes, or the second of two would undo the first.
                  const now = operations?.config.values.providers.enabled ?? enabled;
                  const others = now.value.filter((one) => one !== agent);
                  return setOperationalConfig({
                    providers: { enabled: on ? [...others, agent] : others },
                  });
                })
              }
            />
          </Row>
        );
      })}
      <div className="sp-set-says">
        {isLocked(enabled) && <p>{lockOf(enabled)}</p>}
        <p role="status">
          {waiting.length > 0 && (
            <>
              Restart Salidium with <code>{CLI} restart</code> to change{' '}
              {new Intl.ListFormat('en-GB').format(waiting)}.
            </>
          )}
        </p>
      </div>
    </Section>
  );
}
