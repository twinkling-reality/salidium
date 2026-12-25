import { formatBytes } from '@salidium/core';
import type {
  DaemonInfo,
  EffectiveOperationalConfig,
  LocalAlert,
  OperationsHealthSnapshot,
  OperationsOverview,
  StorageDeletionPreview,
} from '@salidium/protocol';
import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/client.ts';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { CLI } from '../lib/cli.ts';
import { connectedTools } from '../lib/connectedTools.ts';
import { copyText } from '../lib/copy.ts';
import { relativeTime, shortHome } from '../lib/format.ts';
import { providerIcon, providerKey, providerLabel } from '../lib/providerLabel.ts';
import { useReturnFocus } from '../lib/useReturnFocus.ts';
import { type OperationsAction, useAppStore } from '../store/appStore.ts';
import { Icon } from './Icon.tsx';
import { Loading } from './Loading.tsx';
import {
  formatDeletionRange,
  RECORDS_STAY,
  StorageCompositionView,
} from './StorageComposition.tsx';

function bytesOrUnavailable(bytes: number | null): string {
  return bytes === null ? 'Unavailable' : formatBytes(bytes);
}

function healthLabel(overall: OperationsHealthSnapshot['overall']): string {
  if (overall === 'critical') return 'Critical';
  if (overall === 'attention') return 'Needs attention';
  return 'Healthy';
}

function phaseLabel(phase: NonNullable<OperationsHealthSnapshot['maintenance']>['phase']): string {
  if (phase === 'failure') return 'Did not finish';
  if (phase === 'recovery') return 'Recovering';
  if (phase === 'completed') return 'Finished';
  return 'Running';
}

function alertStateLabel(alert: LocalAlert): string | undefined {
  if (alert.state === 'recovered') return 'Resolved';
  if (alert.state === 'acknowledged') return 'Acknowledged';
  if (alert.severity === 'critical') return 'Action needed';
  if (alert.severity === 'warning') return 'Warning';
  return undefined;
}

function retentionLabel(value: OperationsHealthSnapshot['store']['retention']): string {
  if (value === null) return 'Retention unavailable';
  return value === 'forever' ? 'Kept forever' : `Kept ${value} days`;
}

/**
 * Nothing before about an hour of samples, which is as far back as the daemon keeps them by
 * default: the first minutes read the whole backlog, and that is no day's pace.
 */
export function perDayLabel(
  estimate: OperationsHealthSnapshot['estimates']['storageGrowth'],
): string {
  if (!estimate || estimate.value <= 0 || estimate.sampleWindowSeconds < 55 * 60) return '';
  return `~${formatBytes(estimate.value * 60 * 24)}/day`;
}

function formatWindowMinutes(seconds: number): string {
  const mins = Math.max(1, Math.round(seconds / 60));
  return `${mins} min`;
}

function pauseExpiry(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function hookStatus(provider: DaemonInfo['providers'][number]): {
  label: string;
  tone: 'good' | 'warn' | 'muted';
} {
  if (provider.hookStatus === 'configured') return { label: 'Connected', tone: 'good' };
  if (provider.hookStatus === 'partial') return { label: 'Incomplete', tone: 'warn' };
  if (provider.hookStatus === 'invalid') return { label: 'Needs repair', tone: 'warn' };
  return { label: 'Not connected', tone: 'muted' };
}

function trustStatus(provider: DaemonInfo['providers'][number]): string | undefined {
  if (provider.id !== 'codex' || provider.hookStatus === 'not-configured') return undefined;
  if (provider.hookTrust === 'trusted') return 'Approved';
  if (provider.hookTrust === 'managed') return 'Managed';
  if (provider.hookTrust === 'untrusted') return 'Approval required';
  if (provider.hookTrust === 'modified') return 'Changed since approval';
  return 'Trust unavailable';
}

function actionLabel(action: OperationsAction): string {
  if (action === 'policy') return 'Saving preferences';
  if (action === 'reset') return 'Restoring defaults';
  if (action === 'drain') return 'Draining queue';
  if (action === 'alert') return 'Acknowledging alert';
  if (action === 'disconnect') return 'Disconnecting agent';
  if (action === 'connect') return 'Connecting agent';
  if (action === 'storage-delete') return 'Deleting session history';
  if (action === 'storage-compact') return 'Compacting storage';
  return 'Updating collection';
}

function rateLabel(
  estimate: OperationsHealthSnapshot['estimates']['queueVelocity'],
  kind: 'queue' | 'storage',
  absent = 'Idle',
): string {
  if (!estimate) return absent;
  const shown =
    kind === 'storage'
      ? formatBytes(Math.abs(estimate.value))
      : Math.abs(estimate.value).toFixed(1);
  const zero = /^[0.]+(?: B)?$/.test(shown);
  if (zero) return kind === 'storage' ? '0 B/min' : '0 files/min';
  const sign = estimate.value > 0 ? '+' : '-';
  return `${sign}${shown}${kind === 'storage' ? '/min' : ' files/min'}`;
}

function OverviewSection({ overview, now }: { overview: OperationsOverview; now: number }) {
  const { health } = overview;
  const warnBytes = overview.config.values.alerts.databaseSizeBytes.value;
  const overStorageWarn = health.store.totalBytes !== null && health.store.totalBytes >= warnBytes;
  const storageSub =
    health.store.totalBytes === null
      ? retentionLabel(health.store.retention)
      : overStorageWarn
        ? `Past ${formatBytes(warnBytes)} alert · ${retentionLabel(health.store.retention)}`
        : `${retentionLabel(health.store.retention)} · alerts at ${formatBytes(warnBytes)}`;

  const queueFiles = health.queue.files;
  const queueEmpty = queueFiles === 0;
  const queuePrimary =
    queueFiles === null
      ? 'Unavailable'
      : queueEmpty
        ? 'Caught up'
        : `${queueFiles.toLocaleString()} ${queueFiles === 1 ? 'file' : 'files'}`;
  const queueSub =
    queueFiles === null
      ? 'Queue unreadable'
      : queueEmpty
        ? '0 waiting'
        : `${bytesOrUnavailable(health.queue.bytes)}${
            health.queue.oldestAt ? ` · oldest ${relativeTime(health.queue.oldestAt, now)}` : ''
          }`;

  const qv = health.estimates.queueVelocity;
  const sg = health.estimates.storageGrowth;
  const isIdle =
    queueEmpty && (!qv || Math.abs(qv.value) < 0.05) && (!sg || Math.abs(sg.value) < 1);
  const perDay = perDayLabel(sg);
  const windowLabel = qv
    ? formatWindowMinutes(qv.sampleWindowSeconds)
    : `${health.history.retentionMinutes} min`;

  const drainDisplay = queueEmpty
    ? 'Idle'
    : health.estimates.drainRate
      ? rateLabel(health.estimates.drainRate, 'queue')
      : qv === null
        ? 'Waiting for data'
        : 'Steady';

  const etaDisplay = queueEmpty
    ? 'Caught up'
    : health.estimates.timeToEmpty
      ? `${Math.max(1, Math.round(health.estimates.timeToEmpty.value / 60))} min`
      : 'Estimating';

  const rateGrid = (
    <div className="ops-rates-grid">
      <div className="ops-rate-cell">
        <span className="ops-rate-label">Queue rate</span>
        <span className="ops-rate-val mono">{rateLabel(qv, 'queue', 'Waiting')}</span>
      </div>
      <div className="ops-rate-cell">
        <span className="ops-rate-label">Drain rate</span>
        <span className="ops-rate-val mono">{drainDisplay}</span>
      </div>
      <div className="ops-rate-cell">
        <span className="ops-rate-label">Storage growth</span>
        <span className="ops-rate-val mono">
          {rateLabel(sg, 'storage', 'Waiting')}
          {perDay ? ` (${perDay})` : ''}
        </span>
      </div>
      <div className="ops-rate-cell">
        <span className="ops-rate-label">Time to empty</span>
        <span className="ops-rate-val mono">{etaDisplay}</span>
      </div>
    </div>
  );

  return (
    <section className="is-section ops-overview" aria-labelledby="is-readout">
      <div className="ops-section-head">
        <h3 className="ops-section-title" id="is-readout">
          Overview
        </h3>
        <span className={`ops-health-pill is-${health.overall}`}>
          <span className="ops-health-dot" aria-hidden="true" />
          {healthLabel(health.overall)}
        </span>
      </div>

      <div className="ops-stat-grid">
        <div className="ops-stat-card">
          <span className="ops-stat-label">Collection</span>
          <span className="ops-stat-value">
            <span
              className={`ops-inline-dot ${health.collection.state === 'active' ? 'is-good' : 'is-warn'}`}
              aria-hidden="true"
            />
            {health.collection.state === 'active' ? 'Active' : 'Paused'}
          </span>
          <span className="ops-stat-sub">
            {health.collection.pauseExpiresAt
              ? `Until ${pauseExpiry(health.collection.pauseExpiresAt)}`
              : 'Watching local agents'}
          </span>
        </div>

        <div className="ops-stat-card">
          <span className="ops-stat-label">Queue</span>
          <span className="ops-stat-value">{queuePrimary}</span>
          <span className="ops-stat-sub">{queueSub}</span>
        </div>

        <div className={`ops-stat-card ${overStorageWarn ? 'is-warn' : ''}`}>
          <span className="ops-stat-label">Local store</span>
          <span className="ops-stat-value mono num">
            {bytesOrUnavailable(health.store.totalBytes)}
          </span>
          <span className="ops-stat-sub">{storageSub}</span>
        </div>

        <div className="ops-stat-card">
          <span className="ops-stat-label">Service</span>
          <span className="ops-stat-value">{health.daemon.pid ? 'Running' : 'Unavailable'}</span>
          <span className="ops-stat-sub mono">
            {health.daemon.pid ? `PID ${health.daemon.pid}` : 'No active PID'}
            {health.daemon.startedAt ? ` · ${relativeTime(health.daemon.startedAt, now)}` : ''}
          </span>
        </div>
      </div>

      {isIdle ? (
        <details className="ops-disclosure">
          <summary>
            <span>Activity rates</span>
            <span className="ops-disclosure-meta">Idle · {windowLabel}</span>
          </summary>
          <div className="ops-disclosure-body">{rateGrid}</div>
        </details>
      ) : (
        <div className="ops-rates-panel">
          <div className="ops-rates-head">
            <span>Activity rates</span>
            <span>Last {windowLabel}</span>
          </div>
          {rateGrid}
        </div>
      )}
    </section>
  );
}

function RuntimeSection({
  health,
  info,
  now,
}: {
  health: OperationsHealthSnapshot;
  info: DaemonInfo | undefined;
  now: number;
}) {
  const [cmdCopied, setCmdCopied] = useState(false);
  const [promptCopied, setPromptCopied] = useState(false);
  const port = window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
  const serviceCmd = `${CLI} service install`;

  useEffect(() => {
    if (!cmdCopied) return;
    const t = setTimeout(() => setCmdCopied(false), 1800);
    return () => clearTimeout(t);
  }, [cmdCopied]);

  useEffect(() => {
    if (!promptCopied) return;
    const t = setTimeout(() => setPromptCopied(false), 1800);
    return () => clearTimeout(t);
  }, [promptCopied]);

  return (
    <section className="is-section ops-runtime" aria-labelledby="operations-runtime-title">
      <div className="ops-section-head">
        <h3 className="ops-section-title" id="operations-runtime-title">
          Background service
        </h3>
        <span className="ops-meta-tag">Local only</span>
      </div>

      <dl className="ops-kv-card">
        <div className="ops-kv-row">
          <dt>Process</dt>
          <dd className="mono">
            {health.daemon.pid ? `PID ${health.daemon.pid}` : 'Unavailable'}
            {health.daemon.startedAt && (
              <span className="ops-kv-sub">
                started {relativeTime(health.daemon.startedAt, now)}
              </span>
            )}
          </dd>
        </div>
        <div className="ops-kv-row">
          <dt>Address</dt>
          <dd className="mono">
            127.0.0.1:{port}
            <span className="ops-kv-sub">this Mac only</span>
          </dd>
        </div>
        <div className="ops-kv-row">
          <dt>Data folder</dt>
          <dd className="ops-kv-path mono" title={info?.home}>
            <bdi>{info?.home ? shortHome(info.home) : 'Unavailable'}</bdi>
          </dd>
        </div>
      </dl>

      <p className="ops-helper-text">
        Closing this tab does not stop collection. Salidium keeps running in the background.
      </p>

      <details className="ops-disclosure">
        <summary>
          <span>Run at login &amp; CLI commands</span>
        </summary>
        <div className="ops-disclosure-body">
          <p className="ops-helper-text is-tight">
            Install the macOS login service for automatic restarts and a menu-bar control:
          </p>
          <div className="repo-grant-cmd">
            <span className="repo-grant-prompt mono" aria-hidden="true">
              $
            </span>
            <code className="mono">{serviceCmd}</code>
            <button
              type="button"
              className={`repo-grant-copy ${cmdCopied ? 'is-copied' : ''}`}
              onClick={() => {
                void copyText(serviceCmd).then((res) => {
                  if (res === 'copied') setCmdCopied(true);
                });
              }}
              title={cmdCopied ? 'Copied' : 'Copy command'}
              aria-label="Copy service install command"
            >
              <Icon name={cmdCopied ? 'check' : 'copy'} />
            </button>
          </div>
          <div className="ops-cli-foot">
            <span className="ops-helper-text is-tight">
              Reopen anytime with <code className="mono">{CLI} open</code> or watch via{' '}
              <code className="mono">{CLI} status --watch</code>.
            </span>
            <button
              type="button"
              className={`agent-prompt-link ${promptCopied ? 'is-copied' : ''}`}
              onClick={() => {
                void copyText(buildSetupAgentPrompt('service-install')).then((res) => {
                  if (res === 'copied') setPromptCopied(true);
                });
              }}
            >
              <Icon name={promptCopied ? 'check' : 'copy'} />
              <span>{promptCopied ? 'Copied agent prompt' : 'Copy setup prompt for agent'}</span>
            </button>
          </div>
        </div>
      </details>
    </section>
  );
}

function ControlsSection({
  overview,
  info,
}: {
  overview: OperationsOverview;
  info: DaemonInfo | undefined;
}) {
  const setCollection = useAppStore((state) => state.setCollection);
  const drainQueue = useAppStore((state) => state.drainQueue);
  const disconnectHooks = useAppStore((state) => state.disconnectHooks);
  const connectHooks = useAppStore((state) => state.connectHooks);
  const pending = useAppStore((state) => state.operationsPending);
  const [confirmProvider, setConfirmProvider] = useState<string>();
  const { health } = overview;

  return (
    <section className="is-section" aria-labelledby="is-controls">
      <div className="ops-section-head">
        <h3 className="ops-section-title" id="is-controls">
          Collection &amp; agents
        </h3>
      </div>

      <div className="ops-action-row">
        <button
          type="button"
          className="ops-btn"
          disabled={pending !== undefined}
          onClick={() =>
            void setCollection(health.collection.state === 'active' ? 'pause' : 'resume')
          }
        >
          {health.collection.state === 'active' ? 'Pause collection' : 'Resume collection'}
        </button>
        <button
          type="button"
          className="ops-btn"
          disabled={
            pending !== undefined ||
            health.collection.state === 'paused' ||
            health.queue.files === 0
          }
          onClick={() => void drainQueue().catch(() => {})}
        >
          Drain queue
        </button>
      </div>
      <p className="ops-helper-text">
        Pausing stops new capture for up to 24 hours without deleting saved sessions.
      </p>

      {health.maintenance && (
        <div
          className={`ops-notice-card is-${health.maintenance.phase}`}
          role={health.maintenance.phase === 'failure' ? 'alert' : 'status'}
          aria-live={health.maintenance.phase === 'failure' ? 'assertive' : 'polite'}
        >
          <div className="ops-notice-head">
            <span>{phaseLabel(health.maintenance.phase)}</span>
            {health.maintenance.progress !== null && (
              <span className="mono">{Math.round(health.maintenance.progress * 100)}%</span>
            )}
          </div>
          <p>{health.maintenance.message}</p>
          {health.maintenance.failure && (
            <small className="ops-notice-error">{health.maintenance.failure}</small>
          )}
          {health.maintenance.progress !== null && (
            <progress
              aria-label="Maintenance progress"
              value={health.maintenance.progress}
              max={1}
            />
          )}
        </div>
      )}

      {(info?.providers ?? []).length > 0 && (
        <div className="ops-provider-list">
          {(info?.providers ?? []).map((provider) => {
            const connected =
              provider.hookStatus === 'configured' || provider.hookStatus === 'partial';
            const canConnect =
              (provider.id === 'claude-code' || provider.id === 'codex') &&
              (provider.hookStatus === 'not-configured' ||
                provider.hookStatus === 'partial' ||
                provider.hookStatus === 'invalid');
            const confirming = confirmProvider === provider.id;
            const status = hookStatus(provider);
            const trust = trustStatus(provider);
            return (
              <div
                className="ops-provider-row"
                data-provider={providerKey(provider.id)}
                key={provider.id}
              >
                <div className="ops-provider-lead">
                  <span className="ops-provider-mark" aria-hidden="true">
                    <Icon name={providerIcon(provider.id)} />
                  </span>
                  <div className="ops-provider-id">
                    <span className="ops-provider-name">{provider.displayName ?? provider.id}</span>
                    <span className={`ops-provider-state is-${status.tone}`}>
                      {status.label}
                      {trust ? ` · ${trust}` : ''}
                    </span>
                  </div>
                </div>
                <div className="ops-provider-acts">
                  {canConnect && (
                    <button
                      type="button"
                      className="ops-btn is-compact"
                      disabled={pending !== undefined}
                      onClick={() => void connectHooks(provider.id)}
                    >
                      {provider.hookStatus === 'not-configured' ? 'Connect' : 'Repair'}
                    </button>
                  )}
                  {connected && (
                    <button
                      type="button"
                      className={`ops-btn is-compact ${confirming ? 'ops-btn-danger' : ''}`}
                      disabled={pending !== undefined}
                      onBlur={() => setConfirmProvider(undefined)}
                      onClick={() => {
                        if (!confirming) {
                          setConfirmProvider(provider.id);
                          return;
                        }
                        setConfirmProvider(undefined);
                        void disconnectHooks(provider.id);
                      }}
                    >
                      {confirming ? 'Confirm disconnect?' : 'Disconnect'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function Source({ source, environment }: { source: string; environment?: string }) {
  if (source === 'default') return null;
  return (
    <small className="setting-source">
      {source === 'environment' ? `Locked by ${environment}` : 'Customized'}
    </small>
  );
}

function PolicySettings({ config }: { config: EffectiveOperationalConfig }) {
  const api = useAppStore((state) => state.api);
  const save = useAppStore((state) => state.setOperationalConfig);
  const reset = useAppStore((state) => state.resetOperationalConfig);
  const deleteStorage = useAppStore((state) => state.deleteStorage);
  const pending = useAppStore((state) => state.operationsPending);
  const [open, setOpen] = useState(config.values.ui.operationsDetail.value === 'expanded');
  const change = (patch: Parameters<typeof save>[0]) => void save(patch).catch(() => {});
  const locked = (source: string) => source === 'environment';
  const busy = pending !== undefined;
  const retention = config.values.retention.days.value;
  const [proposedRetention, setProposedRetention] = useState<typeof retention>();
  const [retentionPreview, setRetentionPreview] = useState<StorageDeletionPreview>();
  const [retentionPreviewLoading, setRetentionPreviewLoading] = useState(false);
  const span = (value: typeof retention) =>
    value === 'forever' ? Number.POSITIVE_INFINITY : value;
  const narrows = (value: typeof retention) => span(value) < span(retention);

  useEffect(() => {
    setOpen(config.values.ui.operationsDetail.value === 'expanded');
  }, [config.values.ui.operationsDetail.value]);

  useEffect(() => {
    if (!api || proposedRetention === undefined || proposedRetention === 'forever') {
      setRetentionPreview(undefined);
      setRetentionPreviewLoading(false);
      return;
    }
    let cancelled = false;
    setRetentionPreview(undefined);
    setRetentionPreviewLoading(true);
    void api
      .previewStorageDeletion({ kind: 'retention', days: proposedRetention })
      .then((next) => {
        if (!cancelled) setRetentionPreview(next);
      })
      .catch(() => {
        if (!cancelled) setRetentionPreview(undefined);
      })
      .finally(() => {
        if (!cancelled) setRetentionPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, proposedRetention]);

  const confirmRef = useRef<HTMLDivElement>(null);
  useReturnFocus(typeof proposedRetention === 'number', confirmRef);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    void save({ ui: { operationsDetail: next ? 'expanded' : 'summary' } }).catch(() => {
      setOpen(config.values.ui.operationsDetail.value === 'expanded');
    });
  };
  const retentionRange = retentionPreview
    ? formatDeletionRange(retentionPreview.oldestAt, retentionPreview.newestAt)
    : '';

  return (
    <section className="is-section operations-policy" aria-labelledby="operations-policy-title">
      <button
        className={`ops-fold-btn ${open ? 'is-open' : ''}`}
        type="button"
        aria-expanded={open}
        aria-controls="operations-policy-settings"
        disabled={busy}
        onClick={toggle}
      >
        <span className="ops-fold-copy">
          <span className="ops-section-title" id="operations-policy-title">
            Retention &amp; alerts
          </span>
          <small>History limits, thresholds, and enabled agents</small>
        </span>
        <Icon name="chevron-down" />
      </button>
      {open && (
        <div className="operations-settings" id="operations-policy-settings">
          <label>
            <span>
              Keep session history
              <Source {...config.values.retention.days} />
            </span>
            <select
              value={proposedRetention ?? retention}
              disabled={busy || locked(config.values.retention.days.source)}
              onChange={(event) => {
                const next =
                  event.target.value === 'forever'
                    ? ('forever' as const)
                    : (Number(event.target.value) as 30 | 90 | 365);
                if (narrows(next)) setProposedRetention(next);
                else {
                  setProposedRetention(undefined);
                  change({ retention: { days: next } });
                }
              }}
            >
              <option value="forever">Forever</option>
              <option value="30">30 days</option>
              <option value="90">90 days</option>
              <option value="365">365 days</option>
            </select>
          </label>
          {proposedRetention !== undefined && proposedRetention !== 'forever' && (
            <div className="ops-confirm-card" role="alert" ref={confirmRef}>
              <p>
                {retentionPreviewLoading ? (
                  `Counting sessions older than ${proposedRetention} days…`
                ) : retentionPreview ? (
                  retentionPreview.sessions > 0 ? (
                    <>
                      Keeping {proposedRetention} days permanently removes{' '}
                      <strong>
                        {retentionPreview.sessions.toLocaleString()}{' '}
                        {retentionPreview.sessions === 1 ? 'session' : 'sessions'}
                      </strong>{' '}
                      ({formatBytes(retentionPreview.bytes)}
                      {retentionRange ? `, ${retentionRange}` : ''}). This cannot be undone.
                    </>
                  ) : (
                    `There is nothing to delete right now. From now on, sessions with no activity in the last ${proposedRetention} days are deleted automatically.`
                  )
                ) : (
                  `Keeping ${proposedRetention} days permanently removes unpinned sessions with no activity in the last ${proposedRetention} days. This cannot be undone.`
                )}
                {!retentionPreviewLoading && ` ${RECORDS_STAY}`}
                {retentionPreview?.kept !== undefined &&
                  ` ${retentionPreview.kept.toLocaleString()} older ${
                    retentionPreview.kept === 1 ? 'session stays' : 'sessions stay'
                  } for now and may hold work Salidium has not read: the agent used the file since, or its folder is not there.`}
              </p>
              <div className="ops-action-row">
                <button
                  type="button"
                  className="ops-btn ops-btn-danger"
                  disabled={busy || retentionPreviewLoading}
                  onClick={() => {
                    const days = proposedRetention;
                    if (retentionPreview) {
                      void deleteStorage({ kind: 'retention', days }, retentionPreview.sessions)
                        .then(() => {
                          setProposedRetention(undefined);
                          setRetentionPreview(undefined);
                        })
                        .catch((error) => {
                          if (error instanceof ApiError && error.status === 409 && error.preview) {
                            setRetentionPreview(error.preview);
                          }
                        });
                      return;
                    }
                    setProposedRetention(undefined);
                    change({ retention: { days } });
                  }}
                >
                  {retentionPreview
                    ? retentionPreview.sessions > 0
                      ? `Delete ${retentionPreview.sessions.toLocaleString()} ${retentionPreview.sessions === 1 ? 'session' : 'sessions'}`
                      : `Keep ${proposedRetention} days`
                    : 'Delete older sessions'}
                </button>
                <button
                  type="button"
                  className="ops-btn"
                  disabled={busy}
                  onClick={() => setProposedRetention(undefined)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
          <label className="operations-notification">
            <span>
              Desktop notifications
              <Source {...config.values.alerts.nativeNotifications} />
              <small className="setting-help">Alert titles only, never session content.</small>
            </span>
            <input
              type="checkbox"
              checked={config.values.alerts.nativeNotifications.value}
              disabled={busy || locked(config.values.alerts.nativeNotifications.source)}
              onChange={(event) =>
                change({ alerts: { nativeNotifications: event.target.checked } })
              }
            />
          </label>
          <label>
            <span>
              Warn if queue waits
              <Source {...config.values.alerts.queueAgeMinutes} />
            </span>
            <select
              value={config.values.alerts.queueAgeMinutes.value}
              disabled={busy || locked(config.values.alerts.queueAgeMinutes.source)}
              onChange={(event) =>
                change({ alerts: { queueAgeMinutes: Number(event.target.value) } })
              }
            >
              <option value="5">5 minutes</option>
              <option value="10">10 minutes</option>
              <option value="30">30 minutes</option>
              <option value="60">1 hour</option>
            </select>
          </label>
          <label>
            <span>
              Warn when storage hits
              <Source {...config.values.alerts.databaseSizeBytes} />
            </span>
            <select
              value={config.values.alerts.databaseSizeBytes.value}
              disabled={busy || locked(config.values.alerts.databaseSizeBytes.source)}
              onChange={(event) =>
                change({ alerts: { databaseSizeBytes: Number(event.target.value) } })
              }
            >
              {[1, 5, 10, 20].map((gb) => (
                <option value={gb * 1000 * 1000 * 1000} key={gb}>
                  {gb} GB
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>
              Alert cooldown
              <Source {...config.values.alerts.cooldownMinutes} />
            </span>
            <select
              value={config.values.alerts.cooldownMinutes.value}
              disabled={busy || locked(config.values.alerts.cooldownMinutes.source)}
              onChange={(event) =>
                change({ alerts: { cooldownMinutes: Number(event.target.value) } })
              }
            >
              <option value="5">5 minutes</option>
              <option value="30">30 minutes</option>
              <option value="60">1 hour</option>
              <option value="240">4 hours</option>
            </select>
          </label>
          <label>
            <span>
              Health history window
              <Source {...config.values.health.historyMinutes} />
            </span>
            <select
              value={config.values.health.historyMinutes.value}
              disabled={busy || locked(config.values.health.historyMinutes.source)}
              onChange={(event) =>
                change({ health: { historyMinutes: Number(event.target.value) } })
              }
            >
              <option value="15">15 minutes</option>
              <option value="60">1 hour</option>
              <option value="360">6 hours</option>
              <option value="1440">24 hours</option>
            </select>
          </label>
          <fieldset disabled={busy || locked(config.values.providers.enabled.source)}>
            <legend>Enabled agents (applies on restart)</legend>
            {(['claude-code', 'codex', 'salidium/opencode'] as const).map((provider) => {
              const enabled = config.values.providers.enabled.value.includes(provider);
              return (
                <label className="operations-check" key={provider}>
                  <input
                    type="checkbox"
                    checked={enabled}
                    onChange={() =>
                      change({
                        providers: {
                          enabled: enabled
                            ? config.values.providers.enabled.value.filter((id) => id !== provider)
                            : [...config.values.providers.enabled.value, provider],
                        },
                      })
                    }
                  />
                  {providerLabel(provider)}
                  {provider === 'salidium/opencode' && ' (beta)'}
                </label>
              );
            })}
          </fieldset>
          {config.restartRequired.length > 0 && (
            <p className="ops-notice-inline" role="status">
              Restart Salidium to apply changes to {config.restartRequired.join(', ')}.
            </p>
          )}
          <div className="ops-action-row">
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() => void reset().catch(() => {})}
            >
              Reset to defaults
            </button>
          </div>
          <p className="ops-helper-text is-tight">
            Core storage safety limits and trust boundaries stay locked to protect local data.
          </p>
        </div>
      )}
    </section>
  );
}

function AlertsSection({ alerts }: { alerts: OperationsOverview['alerts'] }) {
  const acknowledge = useAppStore((state) => state.acknowledgeAlert);
  const pending = useAppStore((state) => state.operationsPending);
  const activeIds = new Set(alerts.active.map((alert) => alert.id));
  const recoveredRaw = alerts.recent.filter(
    (alert) => alert.state === 'recovered' && !activeIds.has(alert.id),
  );
  const recovered = recoveredRaw.reduce<Array<{ alert: LocalAlert; count: number }>>(
    (acc, alert) => {
      const title = alert.recoveryTitle ?? alert.title;
      const detail = alert.recoveryDetail ?? alert.detail;
      const existing = acc.find(
        (entry) =>
          (entry.alert.recoveryTitle ?? entry.alert.title) === title &&
          (entry.alert.recoveryDetail ?? entry.alert.detail) === detail,
      );
      if (existing) existing.count += 1;
      else acc.push({ alert, count: 1 });
      return acc;
    },
    [],
  );

  const alertRow = (alert: LocalAlert, allowAcknowledge: boolean, count = 1) => {
    const stateTag = alertStateLabel(alert);
    return (
      <li
        key={alert.id}
        className={`ops-alert-card is-${alert.severity} ${alert.state === 'recovered' ? 'is-recovered' : ''}`}
        aria-live={
          alert.severity === 'critical' && alert.state === 'active' ? 'assertive' : undefined
        }
        aria-atomic={alert.severity === 'critical' && alert.state === 'active' ? true : undefined}
      >
        <div className="ops-alert-body">
          <div className="ops-alert-head">
            <span className="ops-alert-title">
              {alert.state === 'recovered' ? (alert.recoveryTitle ?? alert.title) : alert.title}
            </span>
            {count > 1 && <span className="ops-alert-tag mono">{count}x</span>}
            {stateTag && <span className="ops-alert-tag">{stateTag}</span>}
          </div>
          <p className="ops-alert-detail">
            {alert.state === 'recovered' ? (alert.recoveryDetail ?? alert.detail) : alert.detail}
          </p>
        </div>
        {allowAcknowledge && alert.state === 'active' && (
          <button
            type="button"
            className="ops-btn is-compact"
            disabled={pending !== undefined}
            onClick={() => void acknowledge(alert.id).catch(() => {})}
          >
            {pending === 'alert' ? 'Saving…' : 'Dismiss'}
          </button>
        )}
      </li>
    );
  };

  return (
    <section className="is-section" aria-labelledby="operations-alerts-title">
      <div className="ops-section-head">
        <h3 className="ops-section-title" id="operations-alerts-title">
          Alerts
        </h3>
        <span className="ops-meta-tag">
          {alerts.active.length === 0 ? 'All clear' : `${alerts.active.length} active`}
        </span>
      </div>
      <div className="ops-alerts-stack" aria-live="polite" aria-relevant="additions text">
        {alerts.active.length === 0 ? (
          <p className="ops-empty-line">No active alerts.</p>
        ) : (
          <ol className="ops-alerts-list">{alerts.active.map((alert) => alertRow(alert, true))}</ol>
        )}
        {recovered.length > 0 && (
          <details className="ops-disclosure">
            <summary>
              <span>Recently resolved</span>
              <span className="ops-disclosure-meta">{recoveredRaw.length}</span>
            </summary>
            <div className="ops-disclosure-body">
              <ol className="ops-alerts-list is-recent">
                {recovered.map(({ alert, count }) => alertRow(alert, false, count))}
              </ol>
            </div>
          </details>
        )}
      </div>
    </section>
  );
}

/** Salidium was off for longer than it reads back, so what is missing never comes. */
const TOO_OLD_TO_READ = {
  title: 'Salidium was not recording',
  left: 'Part of this time is too long ago to be read back, so it is not recorded',
};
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

export function LedgerSection({ health, now }: { health: OperationsHealthSnapshot; now: number }) {
  const entries = [
    ...health.gaps.activeEpisodes.map((gap) => ({ ...gap, active: true })),
    ...health.gaps.recoveredEpisodes
      .slice(-10)
      .reverse()
      .map((gap) => ({ ...gap, active: false })),
  ];
  return (
    <section className="is-section" aria-labelledby="is-ledger">
      <div className="ops-section-head">
        <h3 className="ops-section-title" id="is-ledger">
          Collection gaps
        </h3>
        <span className="ops-meta-tag">{entries.length === 0 ? 'None' : entries.length}</span>
      </div>
      {entries.length === 0 ? (
        <p className="ops-empty-line">No gaps recorded.</p>
      ) : (
        <ol className="ops-ledger-list">
          {entries.map((entry) => (
            <li key={JSON.stringify(entry)} className="ops-ledger-row">
              <span
                className={`ops-inline-dot ${entry.active ? 'is-warn' : 'is-muted'}`}
                aria-hidden="true"
              />
              <div className="ops-ledger-copy">
                <span className="ops-ledger-title">
                  {GAP_WORDS[entry.reason]?.title ??
                    (entry.active ? 'Active capture gap' : 'Capture gap recovered')}
                </span>
                <span className="ops-ledger-sub">
                  {GAP_WORDS[entry.reason]?.left ?? entry.event ?? 'Some events may be missing'}
                  {entry.firstDroppedAt ? ` · ${relativeTime(entry.firstDroppedAt, now)}` : ''}
                </span>
              </div>
            </li>
          ))}
        </ol>
      )}
      {health.gaps.omitted > 0 && (
        <p className="ops-helper-text is-tight">
          {health.gaps.omitted.toLocaleString()} older{' '}
          {health.gaps.omitted === 1 ? 'entry' : 'entries'} omitted.
        </p>
      )}
    </section>
  );
}

/** What other tools on this machine recorded. Nothing stands here while none of them did. */
export function ToolsSection({ triad }: { triad: OperationsOverview['triad'] }) {
  const tools = connectedTools(triad);
  if (tools.length === 0) return null;
  return (
    <section className="is-section" aria-labelledby="is-tools">
      <div className="ops-section-head">
        <h3 className="ops-section-title" id="is-tools">
          Tools on this machine
        </h3>
      </div>
      <dl className="ops-kv-card">
        {tools.map(({ name, detail }) => (
          <div className="ops-kv-row" key={name}>
            <dt>{name}</dt>
            <dd>{detail}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function IngestStorageContent() {
  const api = useAppStore((state) => state.api);
  const overview = useAppStore((state) => state.operations);
  const info = useAppStore((state) => state.collectionInfo);
  const loading = useAppStore((state) => state.collectionLoading);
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

  const hasActiveAlerts = (overview?.alerts.active.length ?? 0) > 0;
  const storageSizeText =
    overview?.health.store.totalBytes !== null && overview?.health.store.totalBytes !== undefined
      ? formatBytes(overview.health.store.totalBytes)
      : undefined;

  return (
    <div className="studio-sheet-body models-usage-body scroll-fade">
      {!overview && loading && <Loading label="Checking local service" block />}
      {error && (
        <p className="ops-error-banner" role="alert">
          {overview
            ? 'Could not refresh status; showing last update.'
            : 'Could not reach the local service.'}{' '}
          {error}
        </p>
      )}
      {actionError && (
        <p className="ops-error-banner" role="alert">
          Action could not be completed. {actionError}
        </p>
      )}
      {pending && (
        <div className="operations-action-status">
          <Loading label={actionLabel(pending)} />
        </div>
      )}
      {overview && (
        <div className="is-body">
          <OverviewSection overview={overview} now={now} />
          {hasActiveAlerts && <AlertsSection alerts={overview.alerts} />}
          <StorageCompositionView
            now={now}
            storageSizeText={storageSizeText}
            store={overview.health.store}
          />
          <ControlsSection overview={overview} info={info} />
          <RuntimeSection health={overview.health} info={info} now={now} />
          <ToolsSection triad={overview.triad} />
          {!hasActiveAlerts && <AlertsSection alerts={overview.alerts} />}
          <PolicySettings config={overview.config} />
          <LedgerSection health={overview.health} now={now} />
        </div>
      )}
    </div>
  );
}
