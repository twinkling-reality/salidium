import { formatBytes } from '@salidium/core';
import type {
  DaemonInfo,
  LocalAlert,
  OperationsHealthSnapshot,
  OperationsOverview,
} from '@salidium/protocol';
import { type ReactNode, useEffect, useState } from 'react';
import { SILENT } from '../api/client.ts';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { CLI } from '../lib/cli.ts';
import { connectedTools } from '../lib/connectedTools.ts';
import { shortHome } from '../lib/format.ts';
import { type OperationsAction, useAppStore } from '../store/appStore.ts';
import { Loading } from './Loading.tsx';
import { asSentence, Command, Pair, Pairs, Press, Presses, Section } from './panelParts.tsx';
import { RetentionSettings } from './RetentionSettings.tsx';
import { StorageCompositionView } from './StorageComposition.tsx';
import { CopyPress, Fold, keyed, Soft, say, Unseen, useEscape } from './session/parts.tsx';

type Health = OperationsHealthSnapshot;
type Estimate = Health['estimates']['storageGrowth'];
type Agent = DaemonInfo['providers'][number];

const OVERALL: Record<Health['overall'], string> = {
  healthy: 'Healthy',
  attention: 'Needs attention',
  critical: 'Critical',
};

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

/** Whether the agent tells Salidium what it does. */
const CONNECTED: Partial<Record<NonNullable<Agent['hookStatus']>, string>> = {
  configured: 'Connected',
  partial: 'Incomplete',
  invalid: 'Needs repair',
};

/** Whether Codex runs what Salidium added to it. */
const APPROVED: Partial<Record<NonNullable<Agent['hookTrust']>, string>> = {
  trusted: 'approved',
  managed: 'managed',
  untrusted: 'approval required',
  modified: 'changed since approval',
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

/** How fast something grows or shrinks. */
function change(
  estimate: Estimate,
  print: (count: number) => string,
  less: 'less' | 'fewer',
): string {
  if (!estimate) return 'Not measured yet';
  const shown = print(Math.abs(estimate.value));
  if (/^[0.]+(?: B)?$/.test(shown)) return 'No change';
  return `${shown} ${estimate.value > 0 ? 'more' : less} per minute`;
}

function Rates({ health }: { health: Health }) {
  const { queueVelocity: files, storageGrowth: size, timeToEmpty } = health.estimates;
  const isEmpty = health.queue.files === 0;
  const isStill =
    isEmpty && (!files || Math.abs(files.value) < 0.05) && (!size || Math.abs(size.value) < 1);
  const day = perDayLabel(size);
  const since = files
    ? minutes(files.sampleWindowSeconds)
    : minutes(health.history.retentionMinutes * 60);
  const pairs = (
    <Pairs>
      <Pair name="Files that wait">{change(files, (count) => count.toFixed(1), 'fewer')}</Pair>
      <Pair name="All are read in">
        {isEmpty
          ? 'None wait'
          : timeToEmpty
            ? `About ${minutes(timeToEmpty.value)}`
            : 'Not known yet'}
      </Pair>
      <Pair name="Size on disk">
        {change(size, formatBytes, 'less')}
        {day && `, ${day}`}
      </Pair>
    </Pairs>
  );
  if (isStill)
    return (
      <Fold
        summary={
          <>
            Activity rates <small>idle, last {since}</small>
          </>
        }
      >
        {pairs}
      </Fold>
    );
  return (
    <>
      <h4>
        Activity rates <small>last {since}</small>
      </h4>
      {pairs}
    </>
  );
}

function Overview({ overview, now }: { overview: OperationsOverview; now: number }) {
  const { overall, collection, queue, store, daemon } = overview.health;
  // As it stands in the choice below, without ".00".
  const limit = formatBytes(overview.config.values.alerts.databaseSizeBytes.value).replace(
    /\.0+\b/,
    '',
  );
  const isOver =
    store.totalBytes !== null &&
    store.totalBytes >= overview.config.values.alerts.databaseSizeBytes.value;
  const kept =
    store.retention === null
      ? 'How long it is kept is not known.'
      : store.retention === 'forever'
        ? 'Kept forever.'
        : `Kept for ${store.retention} days.`;
  const isActive = collection.state === 'active';
  return (
    <Section title="Overview">
      <p className="sp-big">{OVERALL[overall]}</p>
      <Pairs>
        <Pair
          name="Collection"
          note={
            isActive
              ? 'The sessions of your agents are recorded.'
              : `Nothing new is recorded${
                  collection.pauseExpiresAt
                    ? ` until ${say.listed(collection.pauseExpiresAt, now)}`
                    : ''
                }.`
          }
        >
          {isActive ? 'Active' : 'Paused'}
        </Pair>
        <Pair
          name="Waiting to be read"
          note={
            queue.files === null
              ? 'The waiting files could not be counted.'
              : queue.files > 0 &&
                queue.oldestAt &&
                `The oldest since ${say.listed(queue.oldestAt, now)}.`
          }
        >
          {queue.files === null
            ? 'Not known'
            : queue.files === 0
              ? 'Nothing'
              : `${say.many(queue.files, 'file')}${queue.bytes === null ? '' : `, ${formatBytes(queue.bytes)}`}`}
        </Pair>
        <Pair
          name="Size on disk"
          note={
            store.totalBytes === null
              ? kept
              : `${kept} ${isOver ? `More than the ${limit} at which Salidium warns.` : `Salidium warns at ${limit}.`}`
          }
        >
          {store.totalBytes === null ? 'Not known' : formatBytes(store.totalBytes)}
        </Pair>
        <Pair
          name="Service"
          note={
            daemon.pid && daemon.startedAt && `Started at ${say.listed(daemon.startedAt, now)}.`
          }
        >
          {daemon.pid ? 'Running' : 'Not known'}
        </Pair>
      </Pairs>
      <Rates health={overview.health} />
    </Section>
  );
}

function Service({ health, info }: { health: Health; info: DaemonInfo | undefined }) {
  const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
  return (
    <Section title="Background service">
      <Pairs>
        <Pair name="Process ID">{health.daemon.pid ?? 'Not known'}</Pair>
        <Pair name="Address" note="Reachable from this computer only.">
          <code>127.0.0.1:{port}</code>
        </Pair>
        <Pair name="Data folder">
          {info?.home ? (
            <code>
              <Soft text={shortHome(info.home)} />
            </code>
          ) : (
            'Not known'
          )}
        </Pair>
      </Pairs>
      <p className="sp-note">
        Closing this tab does not stop collection. Salidium keeps running in the background.
      </p>
      <Fold summary="Run at login & CLI commands">
        <p>
          This command installs the macOS login service, which starts Salidium again by itself and
          adds a control to the menu bar.
        </p>
        <Command text={`${CLI} service install`} />
        <p>
          <code>{CLI} open</code> opens this page again, and <code>{CLI} status --watch</code> shows
          the state in a terminal.
        </p>
        <CopyPress text={buildSetupAgentPrompt('service-install')}>
          Copy as a request for an agent
        </CopyPress>
      </Fold>
    </Section>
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
      {at.failure && <p className="sp-note">{at.failure}</p>}
      {at.progress !== null && (
        <progress aria-label="Maintenance progress" value={at.progress} max={1} />
      )}
    </div>
  );
}

/** An agent, whether it is connected, and the presses that change this. */
export function AgentRow({ agent }: { agent: Agent }) {
  const connect = useAppStore((state) => state.connectHooks);
  const disconnect = useAppStore((state) => state.disconnectHooks);
  const isBusy = useAppStore((state) => state.operationsPending !== undefined);
  const [isAsked, setIsAsked] = useState(false);
  useEscape(isAsked, () => setIsAsked(false));
  const status = agent.hookStatus ?? 'not-configured';
  const name = agent.displayName ?? agent.id;
  const isKnown = agent.id === 'claude-code' || agent.id === 'codex';
  const approval =
    agent.id === 'codex' && status !== 'not-configured'
      ? (APPROVED[agent.hookTrust ?? 'unknown'] ?? 'approval not known')
      : undefined;
  return (
    <li>
      <span>
        <b>{name}</b>
        <small>
          {CONNECTED[status] ?? 'Not connected'}
          {approval && `, ${approval}`}
        </small>
      </span>
      <Presses>
        {isKnown && status !== 'configured' && (
          <Press off={isBusy} act={() => void connect(agent.id)}>
            {status === 'not-configured' ? 'Connect' : 'Repair'}
            <Unseen>{` ${name}`}</Unseen>
          </Press>
        )}
        {(status === 'configured' || status === 'partial') && (
          <Press
            off={isBusy}
            onBlur={() => setIsAsked(false)}
            act={() => {
              setIsAsked(!isAsked);
              if (isAsked) void disconnect(agent.id);
            }}
          >
            {isAsked ? 'Confirm disconnect?' : 'Disconnect'}
            <Unseen>{` ${name}`}</Unseen>
          </Press>
        )}
      </Presses>
    </li>
  );
}

function Collection({ health, info }: { health: Health; info: DaemonInfo | undefined }) {
  const set = useAppStore((state) => state.setCollection);
  const read = useAppStore((state) => state.drainQueue);
  const isBusy = useAppStore((state) => state.operationsPending !== undefined);
  const isActive = health.collection.state === 'active';
  const agents = info?.providers ?? [];
  return (
    <Section title="Collection & agents">
      <Presses>
        <Press off={isBusy} act={() => void set(isActive ? 'pause' : 'resume')}>
          {isActive ? 'Pause collection' : 'Resume collection'}
        </Press>
        <Press
          off={isBusy || !isActive || health.queue.files === 0}
          act={() => void read().catch(() => {})}
        >
          Read the waiting files now
        </Press>
      </Presses>
      <p className="sp-note">
        A pause lasts up to 24 hours. What is recorded already stays, and nothing new is recorded
        until it ends.
      </p>
      {health.maintenance && <Maintenance at={health.maintenance} />}
      {agents.length > 0 && (
        <ul className="sp-each">
          {agents.map((agent) => (
            <AgentRow key={agent.id} agent={agent} />
          ))}
        </ul>
      )}
    </Section>
  );
}

const stateOf = ({ state, severity }: LocalAlert): string | undefined => {
  if (state === 'recovered') return 'Resolved';
  if (state === 'acknowledged') return 'Dismissed';
  return severity === 'critical' ? 'Action needed' : severity === 'warning' ? 'Warning' : undefined;
};

function Alert({ alert, times = 1 }: { alert: LocalAlert; times?: number }) {
  const dismiss = useAppStore((state) => state.acknowledgeAlert);
  const pending = useAppStore((state) => state.operationsPending);
  const isOver = alert.state === 'recovered';
  const isOpen = alert.state === 'active';
  const isUrgent = isOpen && alert.severity === 'critical';
  const state = stateOf(alert);
  return (
    <li {...(isUrgent ? { 'aria-live': 'assertive', 'aria-atomic': true } : {})}>
      <span>
        <b>{isOver ? (alert.recoveryTitle ?? alert.title) : alert.title}</b>
        {state && <small>{state}</small>}
        {times > 1 && <small>{say.many(times, 'time')}</small>}
        <span>{isOver ? (alert.recoveryDetail ?? alert.detail) : alert.detail}</span>
      </span>
      {isOpen && (
        <Press off={pending !== undefined} act={() => void dismiss(alert.id).catch(() => {})}>
          Dismiss
        </Press>
      )}
    </li>
  );
}

function Alerts({ alerts: { active, recent } }: { alerts: OperationsOverview['alerts'] }) {
  const open = new Set(active.map(({ id }) => id));
  const over = recent.filter(({ id, state }) => state === 'recovered' && !open.has(id));
  // The same alert that came and went several times stands there once, with its number.
  const words = (one: LocalAlert) =>
    `${one.recoveryTitle ?? one.title}\n${one.recoveryDetail ?? one.detail}`;
  const each = over.filter((one, at) => over.findIndex((it) => words(it) === words(one)) === at);
  return (
    <Section title="Alerts">
      <div aria-live="polite" aria-relevant="additions text">
        {active.length === 0 ? (
          <p>No active alerts.</p>
        ) : (
          <ol className="sp-each">
            {active.map((alert) => (
              <Alert key={alert.id} alert={alert} />
            ))}
          </ol>
        )}
        {over.length > 0 && (
          <Fold
            summary={
              <>
                Recently resolved <small>{over.length}</small>
              </>
            }
          >
            <ol className="sp-each">
              {each.map((alert) => (
                <Alert
                  key={alert.id}
                  alert={alert}
                  times={over.filter((it) => words(it) === words(alert)).length}
                />
              ))}
            </ol>
          </Fold>
        )}
      </div>
    </Section>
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

export function LedgerSection({ health, now }: { health: Health; now: number }) {
  const { activeEpisodes, recoveredEpisodes, omitted } = health.gaps;
  const gaps = [
    ...activeEpisodes.map((gap) => ({ ...gap, isOpen: true })),
    ...recoveredEpisodes
      .slice(-10)
      .reverse()
      .map((gap) => ({ ...gap, isOpen: false })),
  ];
  return (
    <Section title="Collection gaps">
      {gaps.length === 0 ? (
        <p>No gaps recorded.</p>
      ) : (
        <ol className="sp-each">
          {keyed(gaps, (gap) => JSON.stringify(gap)).map(([key, gap]) => {
            const { title, left } = GAP_WORDS[gap.reason] ?? lost(gap);
            return (
              <li key={key}>
                <span>
                  <b>{title}</b>
                  {gap.firstDroppedAt && <small>{say.listed(gap.firstDroppedAt, now)}</small>}
                  {left && <span>{left}.</span>}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {omitted > 0 && <p className="sp-note">and {omitted.toLocaleString()} older</p>}
    </Section>
  );
}

/** What other tools on this machine recorded. Nothing stands here while none of them did. */
export function ToolsSection({ triad }: { triad: OperationsOverview['triad'] }) {
  const tools = connectedTools(triad);
  if (tools.length === 0) return null;
  return (
    <Section title="Tools on this machine">
      <Pairs>
        {tools.map(({ name, detail }) => (
          <Pair key={name} name={name}>
            {detail}
          </Pair>
        ))}
      </Pairs>
    </Section>
  );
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
        <Fold summary="What Salidium reported">
          <pre>{why}</pre>
        </Fold>
      )}
    </div>
  );
}

export function IngestStorageContent() {
  const api = useAppStore((state) => state.api);
  const overview = useAppStore((state) => state.operations);
  const info = useAppStore((state) => state.collectionInfo);
  const isLoading = useAppStore((state) => state.collectionLoading);
  const error = useAppStore((state) => state.collectionError);
  const pending = useAppStore((state) => state.operationsPending);
  const actionError = useAppStore((state) => state.operationsActionError);
  const load = useAppStore((state) => state.loadCollection);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!api) return;
    load();
    const timer = setInterval(() => {
      setNow(Date.now());
      load();
    }, 5_000);
    return () => clearInterval(timer);
  }, [api, load]);

  const alerts = overview && <Alerts alerts={overview.alerts} />;
  const hasAlerts = overview !== undefined && overview.alerts.active.length > 0;
  return (
    <>
      {!overview && isLoading && <Loading label="Checking local service" block />}
      {/* It stays in sight, since the press may stand far below. */}
      <div className="sp-doing">
        {error && (
          <Failure why={error}>
            {overview
              ? 'The state could not be loaded again, so this is the last one that is known.'
              : 'Could not reach the local service.'}
          </Failure>
        )}
        {actionError === SILENT ? (
          <p role="alert">Salidium did not answer, so it is not known whether this was done.</p>
        ) : (
          actionError && <Failure why={actionError}>Action could not be completed.</Failure>
        )}
        {pending && <Loading label={DOING[pending]} />}
      </div>
      {overview && (
        <>
          <Overview overview={overview} now={now} />
          {hasAlerts && alerts}
          <StorageCompositionView now={now} store={overview.health.store} />
          <Collection health={overview.health} info={info} />
          <Service health={overview.health} info={info} />
          <ToolsSection triad={overview.triad} />
          {!hasAlerts && alerts}
          <RetentionSettings config={overview.config} />
          <LedgerSection health={overview.health} now={now} />
        </>
      )}
    </>
  );
}
