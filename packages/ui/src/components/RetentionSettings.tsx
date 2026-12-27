import { formatBytes } from '@salidium/core';
import type { EffectiveOperationalConfig, StorageDeletionPreview } from '@salidium/protocol';
import { useEffect, useReducer, useRef, useState } from 'react';
import { ApiError, isUnanswered } from '../api/client.ts';
import { CLI } from '../lib/cli.ts';
import { providerLabel } from '../lib/providerLabel.ts';
import { useReturnFocus } from '../lib/useReturnFocus.ts';
import { useAppStore } from '../store/appStore.ts';
import { between, Pick, Press, Presses, Switch } from './panelParts.tsx';
import { RECORDS_STAY } from './StorageComposition.tsx';
import { say, useEscape } from './session/parts.tsx';

type Values = EffectiveOperationalConfig['values'];
type Kept = Values['retention']['days']['value'];
type Change = Parameters<ReturnType<typeof useAppStore.getState>['setOperationalConfig']>[0];

const KEPT = [
  ['forever', 'Forever'],
  [30, '30 days'],
  [90, '90 days'],
  [365, '365 days'],
] as const satisfies ReadonlyArray<readonly [Kept, string]>;

const WAITED = [
  [5, '5 minutes'],
  [10, '10 minutes'],
  [30, '30 minutes'],
  [60, '1 hour'],
] as const;

const SIZES = [1, 5, 10, 20].map((gb) => [gb * 1_000_000_000, `${gb} GB`] as const);

const PAUSES = [
  [5, '5 minutes'],
  [30, '30 minutes'],
  [60, '1 hour'],
  [240, '4 hours'],
] as const;

const MEASURED = [
  [15, '15 minutes'],
  [60, '1 hour'],
  [360, '6 hours'],
  [1440, '24 hours'],
] as const;

/** The terminal takes other values too. */
const inMinutes = (count: number) => `${count} ${count === 1 ? 'minute' : 'minutes'}`;

const AGENTS = ['claude-code', 'codex', 'salidium/opencode'] as const;

/** What a stored change is about that only takes effect when Salidium starts again. */
const AFTER_RESTART: Record<string, string> = {
  'history.days': 'how much earlier work is read',
  'git.enabled': 'whether Git is read',
  'providers.enabled': 'which agents are enabled',
};

/** Where a value comes from, when it is not the one that Salidium brings along. */
const sourceOf = ({ source, environment }: { source: string; environment?: string }) =>
  source === 'environment'
    ? `Set by the environment variable ${environment}`
    : source === 'stored' && 'Customized';

const isSetElsewhere = ({ source }: { source: string }) => source === 'environment';

/** What a shorter time deletes, counted before anything goes. */
function useOlder(days: Kept | undefined) {
  const api = useAppStore((state) => state.api);
  const [preview, setPreview] = useState<StorageDeletionPreview>();
  const [isCounting, setIsCounting] = useState(false);
  const [round, countAgain] = useReducer((last: number) => last + 1, 0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each round counts once more.
  useEffect(() => {
    setPreview(undefined);
    setIsCounting(false);
    if (!api || typeof days !== 'number') return;
    let current = true;
    setIsCounting(true);
    api
      .previewStorageDeletion({ kind: 'retention', days })
      .then((next) => current && setPreview(next))
      .catch(() => {})
      .finally(() => current && setIsCounting(false));
    return () => {
      current = false;
    };
  }, [api, days, round]);
  return { preview, setPreview, isCounting, countAgain };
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
function Retention({
  days,
  isBusy,
  change,
}: {
  days: Values['retention']['days'];
  isBusy: boolean;
  change(patch: Change): void;
}) {
  const remove = useAppStore((state) => state.deleteStorage);
  const [wanted, setWanted] = useState<Kept>();
  const { preview, setPreview, isCounting, countAgain } = useOlder(wanted);
  const question = useRef<HTMLDivElement>(null);
  const isAsked = typeof wanted === 'number';
  useReturnFocus(isAsked, question);
  useEscape(isAsked, () => {
    if (!isBusy) setWanted(undefined);
  });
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
        label="Keep session history"
        note={sourceOf(days)}
        value={wanted ?? days.value}
        options={KEPT}
        disabled={isBusy || isSetElsewhere(days)}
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
            <Press off={isBusy || isCounting} act={agree}>
              {!preview
                ? 'Delete older sessions'
                : preview.sessions > 0
                  ? `Delete ${say.many(preview.sessions, 'session')}`
                  : `Keep ${wanted} days`}
            </Press>
            <Press off={isBusy} act={() => setWanted(undefined)}>
              Cancel
            </Press>
          </Presses>
        </div>
      )}
    </>
  );
}

/** How long sessions are kept, when Salidium warns, and which agents it reads. */
export function RetentionSettings({ config }: { config: EffectiveOperationalConfig }) {
  const save = useAppStore((state) => state.setOperationalConfig);
  const reset = useAppStore((state) => state.resetOperationalConfig);
  const pending = useAppStore((state) => state.operationsPending);
  const { retention, alerts, health, providers, ui } = config.values;
  // While a value from here is stored all stay in reach, or the keyboard would lose its place.
  const isBusy = pending !== undefined && pending !== 'policy';
  const isStoredOpen = ui.operationsDetail.value === 'expanded';
  // It opens as it was left. A reset forgets that, and does not close it under the reader's hands.
  const [isOpen] = useState(isStoredOpen);
  // One after the other. The store refuses a second one while the first is on its way.
  const last = useRef(Promise.resolve());
  const inTurn = (act: () => Promise<void>) => {
    last.current = last.current.then(act).catch(() => {});
  };
  const change = (patch: Change) => inTurn(() => save(patch));
  const enabled = providers.enabled.value;
  return (
    <section aria-label="Retention & alerts">
      <details
        className="sp-fold"
        open={isOpen}
        onToggle={(event) => {
          const { open } = event.currentTarget;
          if (open !== isStoredOpen)
            change({ ui: { operationsDetail: open ? 'expanded' : 'summary' } });
        }}
      >
        <summary>
          <h3>Retention &amp; alerts</h3>
          <small>How long sessions are kept, when Salidium warns, which agents it reads</small>
        </summary>
        <Retention days={retention.days} isBusy={isBusy} change={change} />
        <Switch
          label="Desktop notifications"
          note={sourceOf(alerts.nativeNotifications) || 'Alert titles only, never session content.'}
          on={alerts.nativeNotifications.value}
          off={isBusy || isSetElsewhere(alerts.nativeNotifications)}
          set={(nativeNotifications) => change({ alerts: { nativeNotifications } })}
        />
        <Pick
          label="Warn when files wait for"
          note={sourceOf(alerts.queueAgeMinutes)}
          value={alerts.queueAgeMinutes.value}
          options={WAITED}
          other={inMinutes}
          disabled={isBusy || isSetElsewhere(alerts.queueAgeMinutes)}
          choose={(queueAgeMinutes) => change({ alerts: { queueAgeMinutes } })}
        />
        <Pick
          label="Warn when the size on disk reaches"
          note={sourceOf(alerts.databaseSizeBytes)}
          value={alerts.databaseSizeBytes.value}
          options={SIZES}
          other={formatBytes}
          disabled={isBusy || isSetElsewhere(alerts.databaseSizeBytes)}
          choose={(databaseSizeBytes) => change({ alerts: { databaseSizeBytes } })}
        />
        <Pick
          label="Pause between alerts"
          note={sourceOf(alerts.cooldownMinutes)}
          value={alerts.cooldownMinutes.value}
          options={PAUSES}
          other={inMinutes}
          disabled={isBusy || isSetElsewhere(alerts.cooldownMinutes)}
          choose={(cooldownMinutes) => change({ alerts: { cooldownMinutes } })}
        />
        <Pick
          label="Keep activity rates for"
          note={sourceOf(health.historyMinutes)}
          value={health.historyMinutes.value}
          options={MEASURED}
          other={inMinutes}
          disabled={isBusy || isSetElsewhere(health.historyMinutes)}
          choose={(historyMinutes) => change({ health: { historyMinutes } })}
        />
        <h4>Enabled agents</h4>
        <p className="sp-note">
          {sourceOf(providers.enabled) || 'A change applies when Salidium starts again.'}
        </p>
        {AGENTS.map((agent) => (
          <Switch
            key={agent}
            label={`${providerLabel(agent)}${agent === 'salidium/opencode' ? ' (beta)' : ''}`}
            on={enabled.includes(agent)}
            off={isBusy || isSetElsewhere(providers.enabled)}
            set={(on) =>
              inTurn(() => {
                // What is enabled when its turn comes, or the second of two would undo the first.
                const now = useAppStore.getState().operations?.config.values.providers.enabled;
                const others = (now?.value ?? enabled).filter((one) => one !== agent);
                return save({ providers: { enabled: on ? [...others, agent] : others } });
              })
            }
          />
        ))}
        {config.restartRequired.length > 0 && (
          <p role="status">
            Restart Salidium with <code>{CLI} restart</code> to apply what was changed:{' '}
            {new Intl.ListFormat('en-GB').format(
              config.restartRequired.map((key) => AFTER_RESTART[key] ?? key),
            )}
            .
          </p>
        )}
        <Presses>
          <Press off={isBusy} act={() => inTurn(() => reset())}>
            Reset to defaults
          </Press>
        </Presses>
        <p className="sp-note">The limits that protect your data cannot be changed here.</p>
      </details>
    </section>
  );
}
