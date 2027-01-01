import { formatBytes } from '@salidium/core';
import type {
  DaemonInfo,
  LocalAlert,
  LoginStart,
  OperationsHealthSnapshot,
  OperationsOverview,
} from '@salidium/protocol';
import { type ReactNode, useEffect, useState } from 'react';
import { SILENT } from '../api/client.ts';
import { connectedTools } from '../lib/connectedTools.ts';
import { startsLarge } from '../lib/finding.ts';
import { shortHome } from '../lib/format.ts';
import { providerLabel } from '../lib/providerLabel.ts';
import { type OperationsAction, useAppStore } from '../store/appStore.ts';
import { errorMessage } from '../store/sessionStoreHelpers.ts';
import { Loading } from './Loading.tsx';
import { NAMES } from './names.ts';
import { asSentence, Into, OnOff, Press, Row, Section } from './panelParts.tsx';
import { AlertLimits, ReadAgents, RetentionSettings } from './RetentionSettings.tsx';
import { StorageCompositionView } from './StorageComposition.tsx';
import { Fold, keyed, Soft, say, Unseen, useEscape } from './session/parts.tsx';

type Health = OperationsHealthSnapshot;
type Estimate = Health['estimates']['storageGrowth'];
type Agent = DaemonInfo['providers'][number];

const UNKNOWN = 'Not Known';

const PHASES: Partial<Record<NonNullable<Health['maintenance']>['phase'], string>> = {
  failure: 'Did not finish',
  recovery: 'Recovering',
  completed: 'Finished',
};

const DOING: Record<OperationsAction, string> = {
  policy: 'Saving preferences',
  reset: 'Restoring defaults',
  drain: 'Reading the waiting files',
  alert: 'Dismissing the alert',
  disconnect: 'Disconnecting agent',
  connect: 'Connecting agent',
  'storage-delete': 'Deleting session history',
  'storage-compact': 'Compacting storage',
  collection: 'Updating collection',
};

const minutes = (seconds: number) => {
  const count = Math.max(1, Math.round(seconds / 60));
  return `${count} ${count === 1 ? 'minute' : 'minutes'}`;
};

/**
 * Nothing before about an hour of samples, which is as far back as the daemon keeps them by
 * default: the first minutes read the whole backlog, and that is no day's pace.
 */
export function perDayLabel(estimate: Estimate): string {
  if (!estimate || estimate.value <= 0 || estimate.sampleWindowSeconds < 55 * 60) return '';
  return `about ${formatBytes(estimate.value * 60 * 24)} per day`;
}

/** How Salidium itself does, asked again every few seconds while Settings are open. */
export function useOverview(isAsked: boolean): number {
  const api = useAppStore((state) => state.api);
  const load = useAppStore((state) => state.loadCollection);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!api || !isAsked) return;
    load();
    const timer = setInterval(() => {
      setNow(Date.now());
      load();
    }, 5_000);
    return () => clearInterval(timer);
  }, [api, load, isAsked]);
  return now;
}

/** Something went wrong. The reason is what the program said, so it stands below in its own words. */
function Failure({ why, children }: { why: string; children: ReactNode }) {
  return (
    <div role="alert">
      <p>
        {children}
        {why.length <= 200 && ` ${asSentence(why)}`}
      </p>
      {why.length > 200 && (
        <Fold className="sp-others" summary="What Salidium reported">
          <pre>{why}</pre>
        </Fold>
      )}
    </div>
  );
}

/** What is being done just now, and what did not work. */
function Doing() {
  const hasState = useAppStore((state) => state.operations !== undefined);
  const error = useAppStore((state) => state.collectionError);
  const pending = useAppStore((state) => state.operationsPending);
  const actionError = useAppStore((state) => state.operationsActionError);
  return (
    <div className="sp-set-says">
      {error && (
        <Failure why={error}>
          {hasState
            ? 'The state could not be loaded again, so this is the last one that is known.'
            : 'Could not reach the local service.'}
        </Failure>
      )}
      {actionError === SILENT ? (
        <p role="alert">Salidium did not answer, so it is not known whether this was done.</p>
      ) : (
        actionError && <Failure why={actionError}>Action could not be completed.</Failure>
      )}
      {pending && pending !== 'policy' && <Loading label={DOING[pending]} />}
    </div>
  );
}

/** Whether something is recorded now, and the press that changes it. */
function Recording({ health, now }: { health?: Health; now: number }) {
  const set = useAppStore((state) => state.setCollection);
  const isBusy = useAppStore((state) => state.operationsPending !== undefined);
  const { state, pauseExpiresAt } = health?.collection ?? {};
  const isActive = state === 'active';
  return (
    <Row name="Recording">
      {state && (
        <Press off={isBusy} act={() => void set(isActive ? 'pause' : 'resume')}>
          {isActive ? 'Pause' : 'Resume'}
          <Unseen>{' recording'}</Unseen>
        </Press>
      )}
      <Into name="Recording" to="recording">
        {!state
          ? UNKNOWN
          : isActive
            ? 'Active'
            : pauseExpiresAt
              ? `Paused Until ${say.listed(pauseExpiresAt, now)}`
              : 'Paused'}
      </Into>
    </Row>
  );
}

/** What keeps an agent from telling Salidium what it does. Undefined: nothing. */
function lackOf({ id, hookStatus, hookTrust }: Agent): string | undefined {
  if (!hookStatus || hookStatus === 'not-configured') return 'Not Connected';
  if (hookStatus !== 'configured') return 'Needs Repair';
  if (id !== 'codex') return undefined;
  if (hookTrust === 'untrusted') return 'Needs Approval';
  if (hookTrust === 'modified') return 'Changed Since Approval';
  return hookTrust === 'trusted' || hookTrust === 'managed' ? undefined : 'Approval Not Known';
}

const nameOf = ({ displayName, id }: Agent) => displayName ?? providerLabel(id);

/** The connected agents by name, or what one of them needs. */
function agentsOf(info: DaemonInfo | undefined): string {
  if (!info) return UNKNOWN;
  const lacking = info.providers.find(
    (one) => one.hookStatus && one.hookStatus !== 'not-configured' && lackOf(one),
  );
  if (lacking) return lackOf(lacking) ?? '';
  const connected = info.providers.filter((one) => lackOf(one) === undefined);
  return connected.length > 0 ? connected.map(nameOf).join(', ') : 'None Connected';
}

/** What Salidium does on this computer: a row for each thing, and more behind it. */
export function IngestStorageContent({ now = Date.now() }: { now?: number }) {
  const overview = useAppStore((state) => state.operations);
  const info = useAppStore((state) => state.collectionInfo);
  const open = overview?.alerts.active.length;
  const size = overview?.health.store.totalBytes;
  return (
    <>
      <Doing />
      <Recording health={overview?.health} now={now} />
      <Row name="Agents">
        <Into name="Agents" to="agents">
          {agentsOf(info)}
        </Into>
      </Row>
      <Row name="Storage">
        <Into name="Storage" to="storage">
          {typeof size === 'number' ? formatBytes(size) : UNKNOWN}
        </Into>
      </Row>
      {overview && <RetentionSettings config={overview.config} />}
      <Row name="Alerts">
        <Into name="Alerts" to="alerts">
          {open === undefined ? UNKNOWN : open > 0 ? <b className="sp-bad">{open} Open</b> : 'None'}
        </Into>
      </Row>
    </>
  );
}

/** What Salidium does with its own files just now, or why that did not end well. */
function Maintenance({ at }: { at: NonNullable<Health['maintenance']> }) {
  const isFailure = at.phase === 'failure';
  return (
    <div
      className="sp-confirm"
      role={isFailure ? 'alert' : 'status'}
      aria-live={isFailure ? 'assertive' : 'polite'}
    >
      <p className="sp-phase">
        <b>{PHASES[at.phase] ?? 'Running'}</b>
        {at.progress !== null && <span>{Math.round(at.progress * 100)}%</span>}
      </p>
      <p>{at.message}</p>
      {at.failure && <p>{at.failure}</p>}
      {at.progress !== null && (
        <progress aria-label="Maintenance progress" value={at.progress} max={1} />
      )}
    </div>
  );
}

/** What waits to be read, where Salidium runs, and what it could not record. */
export function RecordingPage({ now }: { now: number }) {
  const health = useAppStore((state) => state.operations?.health);
  const home = useAppStore((state) => state.collectionInfo?.home);
  const read = useAppStore((state) => state.drainQueue);
  const isBusy = useAppStore((state) => state.operationsPending !== undefined);
  if (!health) return <Doing />;
  const { collection, daemon, estimates, maintenance, queue } = health;
  const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
  const hasWaiting = queue.files !== null && queue.files > 0;
  return (
    <>
      <Doing />
      {maintenance && <Maintenance at={maintenance} />}
      <Row name="Waiting Files">
        <span>
          {queue.files === null
            ? UNKNOWN
            : queue.files === 0
              ? 'None'
              : [queue.files.toLocaleString(), queue.bytes !== null && formatBytes(queue.bytes)]
                  .filter(Boolean)
                  .join(', ')}
        </span>
        {hasWaiting && collection.state === 'active' && (
          <Press off={isBusy} act={() => void read().catch(() => {})}>
            Read Now
          </Press>
        )}
      </Row>
      {hasWaiting && queue.oldestAt && (
        <Row name="Oldest File">
          <span>{say.listed(queue.oldestAt, now)}</span>
        </Row>
      )}
      {hasWaiting && estimates.timeToEmpty && (
        <Row name="Read In">
          <span>About {minutes(estimates.timeToEmpty.value)}</span>
        </Row>
      )}
      {daemon.startedAt && (
        <Row name="Running Since">
          <span>{say.listed(daemon.startedAt, now)}</span>
        </Row>
      )}
      <Row name="Address">
        <code>127.0.0.1:{port}</code>
      </Row>
      {home && (
        <Row name="Data Folder">
          <code>
            <Soft text={shortHome(home)} />
          </code>
        </Row>
      )}
      <StartAtLogin />
      <LedgerSection health={health} now={now} />
    </>
  );
}

/** Whether Salidium comes back with the computer. The first time its program is built, in seconds. */
function StartAtLogin() {
  const api = useAppStore((state) => state.api);
  const [login, setLogin] = useState<LoginStart>();
  const [wanted, setWanted] = useState<boolean>();
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    let current = true;
    api?.setupChoices().then(
      (choices) => current && setLogin(choices.login),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [api]);
  if (!api || !login || login.state === 'unavailable') return null;
  const isBusy = wanted !== undefined;
  const set = (on: boolean) => {
    setWanted(on);
    setProblem(undefined);
    api
      .setLoginStart(on)
      .then(setLogin, (error) => setProblem(startsLarge(asSentence(errorMessage(error)))))
      .finally(() => setWanted(undefined));
  };
  return (
    <Row
      name={NAMES.startAtLogin}
      note={
        login.lacks ? (
          <>
            Run <code>xcode-select --install</code> first.
          </>
        ) : (
          problem && <span role="alert">{problem}</span>
        )
      }
    >
      {isBusy && <span role="status">{wanted ? 'Turning On' : 'Turning Off'}</span>}
      <OnOff
        name={NAMES.startAtLogin}
        on={wanted ?? login.state === 'on'}
        disabled={isBusy || login.lacks !== null}
        set={set}
      />
    </Row>
  );
}

const canConnect = ({ id }: Agent) => id === 'claude-code' || id === 'codex';

/** An agent, whether it is connected, and the presses that change this. `first`: it was never used. */
export function AgentRow({ agent, first = false }: { agent: Agent; first?: boolean }) {
  const connect = useAppStore((state) => state.connectHooks);
  const disconnect = useAppStore((state) => state.disconnectHooks);
  const isBusy = useAppStore((state) => state.operationsPending !== undefined);
  const [isAsked, setIsAsked] = useState(false);
  useEscape(isAsked, () => setIsAsked(false));
  const status = agent.hookStatus ?? 'not-configured';
  const name = nameOf(agent);
  const isOffered = canConnect(agent) && status !== 'configured';
  return (
    <Row name={name}>
      {!(first && isOffered) && <span>{lackOf(agent) ?? 'Connected'}</span>}
      {isOffered && (
        <Press off={isBusy} act={() => void connect(agent.id)}>
          {status === 'not-configured' ? 'Connect' : 'Repair'}
          <Unseen>{` ${name}`}</Unseen>
        </Press>
      )}
      {!first && (status === 'configured' || status === 'partial') && (
        <Press
          off={isBusy}
          className={isAsked ? 'sp-btn is-bad' : 'sp-btn'}
          onBlur={() => setIsAsked(false)}
          act={() => {
            setIsAsked(!isAsked);
            if (isAsked) void disconnect(agent.id);
          }}
        >
          {isAsked ? 'Confirm Disconnect' : 'Disconnect'}
          <Unseen>{` ${name}`}</Unseen>
        </Press>
      )}
    </Row>
  );
}

/** Before the first session: whether what an agent does can be seen here, and the press for it. */
export function ConnectAgents() {
  useOverview(true);
  const info = useAppStore((state) => state.collectionInfo);
  const agents = info?.providers.filter(canConnect);
  // Until they are known their place is kept, so that nothing above them moves.
  if (agents?.length === 0) return null;
  return (
    <div className="sp-agents" aria-busy={!agents}>
      {agents?.map((agent) => (
        <AgentRow key={agent.id} agent={agent} first />
      ))}
      <Doing />
    </div>
  );
}

/** Which agents report to Salidium as they work, and whose sessions it reads. */
export function AgentsPage() {
  const agents = useAppStore((state) => state.collectionInfo?.providers);
  const config = useAppStore((state) => state.operations?.config);
  return (
    <>
      <Doing />
      {agents?.map((agent) => (
        <AgentRow key={agent.id} agent={agent} />
      ))}
      {config && <ReadAgents config={config} />}
    </>
  );
}

const stateOf = ({ state, severity }: LocalAlert): string | undefined => {
  if (state === 'recovered') return 'Resolved';
  if (state === 'acknowledged') return 'Dismissed';
  return severity === 'critical' ? 'Action Needed' : severity === 'warning' ? 'Warning' : undefined;
};

function Alert({ alert, times = 1 }: { alert: LocalAlert; times?: number }) {
  const dismiss = useAppStore((state) => state.acknowledgeAlert);
  const pending = useAppStore((state) => state.operationsPending);
  const isOver = alert.state === 'recovered';
  const isOpen = alert.state === 'active';
  const isUrgent = isOpen && alert.severity === 'critical';
  const state = [stateOf(alert), times > 1 && say.many(times, 'time')].filter(Boolean).join(', ');
  return (
    <li {...(isUrgent ? { 'aria-live': 'assertive', 'aria-atomic': true } : {})}>
      <Row
        name={
          <>
            <b className={isUrgent ? 'sp-bad' : undefined}>
              {isOver ? (alert.recoveryTitle ?? alert.title) : alert.title}
            </b>
            <span>{isOver ? (alert.recoveryDetail ?? alert.detail) : alert.detail}</span>
          </>
        }
      >
        {state && <span>{state}</span>}
        {isOpen && (
          <Press off={pending !== undefined} act={() => void dismiss(alert.id).catch(() => {})}>
            Dismiss
          </Press>
        )}
      </Row>
    </li>
  );
}

/** What went wrong with Salidium itself, and from when on it says so. */
export function AlertsPage() {
  const overview = useAppStore((state) => state.operations);
  if (!overview) return <Doing />;
  const { active, recent } = overview.alerts;
  const open = new Set(active.map(({ id }) => id));
  const over = recent.filter(({ id, state }) => state === 'recovered' && !open.has(id));
  // The same alert that came and went several times stands there once, with its number.
  const words = (one: LocalAlert) =>
    `${one.recoveryTitle ?? one.title}\n${one.recoveryDetail ?? one.detail}`;
  const each = over.filter((one, at) => over.findIndex((it) => words(it) === words(one)) === at);
  return (
    <>
      <Doing />
      <div aria-live="polite" aria-relevant="additions text">
        {active.length === 0 ? (
          <Row name="Open Alerts">
            <span>None</span>
          </Row>
        ) : (
          <ol className="sp-each">
            {active.map((alert) => (
              <Alert key={alert.id} alert={alert} />
            ))}
          </ol>
        )}
      </div>
      <AlertLimits config={overview.config} />
      {over.length > 0 && (
        <Section title="Recently Resolved">
          <ol className="sp-each">
            {each.map((alert) => (
              <Alert
                key={alert.id}
                alert={alert}
                times={over.filter((it) => words(it) === words(alert)).length}
              />
            ))}
          </ol>
        </Section>
      )}
    </>
  );
}

/** Salidium was off for longer than it reads back, so what is missing never comes. */
const TOO_OLD_TO_READ = {
  title: 'Salidium was not recording',
  left: 'Part of this time is too long ago to be read back, so it is not recorded',
};
/** What the hooks write when they had to leave events out, since too many were waiting. */
const UNDER_LOAD = ['pressure', 'lifecycle-reserve-full', 'ordinary-capacity-full'];
/** Gaps that are no loss of events under load, each with what is not recorded because of it. */
const GAP_WORDS: Record<string, { title: string; left: string }> = {
  'collection-stopped': TOO_OLD_TO_READ,
  'collection-stopped-past-history': TOO_OLD_TO_READ,
  'collection-paused': {
    title: 'You paused collection',
    left: 'What your agents did during the pause was left out, as you asked',
  },
  'collection-pause-marker-invalid': {
    title: 'A pause could not be read',
    left: 'What your agents did until it was lifted is not recorded',
  },
  'session-forgotten': {
    title: 'Deleted sessions were used again',
    left: 'A deleted session is not recorded again, so the new work in it is left out',
  },
};

interface Gap {
  reason: string;
  event: string | null;
  isOpen: boolean;
}

/** Only load is named as the cause. Any other reason is about one record, or it is not known here. */
function lost({ reason, event, isOpen }: Gap): { title: string; left?: string } {
  const kind = event ? ` (${event})` : '';
  if (!UNDER_LOAD.includes(reason)) return { title: `Some activity may be missing${kind}` };
  return {
    title: isOpen ? 'Some activity is not being recorded' : 'Some activity was not recorded',
    left: `Salidium could not keep up${kind}`,
  };
}

/** What is not recorded, and why. */
export function LedgerSection({ health, now }: { health: Health; now: number }) {
  const { activeEpisodes, recoveredEpisodes, omitted } = health.gaps;
  const gaps = [
    ...activeEpisodes.map((gap) => ({ ...gap, isOpen: true })),
    ...recoveredEpisodes
      .slice(-10)
      .reverse()
      .map((gap) => ({ ...gap, isOpen: false })),
  ];
  if (gaps.length === 0)
    return (
      <Row name="Gaps">
        <span>None</span>
      </Row>
    );
  return (
    <Section title="Gaps">
      <ol className="sp-each">
        {keyed(gaps, (gap) => JSON.stringify(gap)).map(([key, gap]) => {
          const { title, left } = GAP_WORDS[gap.reason] ?? lost(gap);
          return (
            <li key={key}>
              <Row
                name={
                  <>
                    <b>{title}</b>
                    {left && <span>{left}.</span>}
                  </>
                }
              >
                {gap.firstDroppedAt && <span>{say.listed(gap.firstDroppedAt, now)}</span>}
              </Row>
            </li>
          );
        })}
      </ol>
      {omitted > 0 && <p className="sp-note">and {omitted.toLocaleString()} older</p>}
    </Section>
  );
}

/** What other tools on this machine recorded. Nothing stands here while none of them did. */
export function ToolsSection({ triad }: { triad: OperationsOverview['triad'] }) {
  const tools = connectedTools(triad);
  if (tools.length === 0) return null;
  return (
    <Section title="Other Tools">
      {tools.map(({ name, detail }) => (
        <Row key={name} name={name}>
          <span>{detail.replaceAll(' · ', ', ')}</span>
        </Row>
      ))}
    </Section>
  );
}

/** What the sessions take on this computer. */
export function StoragePage({ now }: { now: number }) {
  const health = useAppStore((state) => state.operations?.health);
  const limit = useAppStore(
    (state) => state.operations?.config.values.alerts.databaseSizeBytes.value,
  );
  const { store, estimates } = health ?? {};
  const size = store?.totalBytes;
  const perDay = perDayLabel(estimates?.storageGrowth ?? null);
  return (
    <>
      <Doing />
      <Row
        name="Size On Disk"
        note={
          typeof size === 'number' &&
          limit !== undefined &&
          size >= limit && (
            <span className="sp-bad">{`More than ${formatBytes(limit).replace(/\.0+\b/, '')}, at which Salidium warns.`}</span>
          )
        }
      >
        <span>{typeof size === 'number' ? formatBytes(size) : UNKNOWN}</span>
      </Row>
      {perDay && (
        <Row name="Growth">
          <span>{perDay.replace(/^a/, 'A')}</span>
        </Row>
      )}
      <StorageCompositionView now={now} store={store} />
    </>
  );
}
