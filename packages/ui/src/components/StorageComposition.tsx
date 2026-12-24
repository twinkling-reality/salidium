import { formatBytes } from '@salidium/core';
import type {
  StorageCompactResult,
  StorageComposition,
  StorageCompositionPart,
  StorageDeletionPreview,
  StorageDeletionScope,
} from '@salidium/protocol';
import { StorageCompositionSchema } from '@salidium/protocol';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, resolveToken } from '../api/client.ts';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { CLI } from '../lib/cli.ts';
import { copyText } from '../lib/copy.ts';
import { durationMs, relativeTime } from '../lib/format.ts';
import { useReturnFocus, useTakeFocus } from '../lib/useReturnFocus.ts';
import { useAppStore } from '../store/appStore.ts';
import { Icon } from './Icon.tsx';
import { Loading } from './Loading.tsx';

const STORAGE_PATH = '/api/operations/storage';

type PartKey = StorageCompositionPart['key'];

const PART_LABEL: Record<PartKey, string> = {
  sessions: 'Recorded sessions',
  checkpoints: 'Replay checkpoints',
  provenance: 'Provenance records',
  structure: 'Indexes and overhead',
  reusable: 'Reclaimable space',
};

const PART_ORDER: PartKey[] = ['sessions', 'checkpoints', 'provenance', 'structure', 'reusable'];

function partNote(key: PartKey): ReactNode {
  if (key === 'checkpoints') return 'Cached replay snapshots. Rebuilt automatically if needed.';
  if (key === 'structure') return 'SQLite indexes and internal metadata.';
  if (key === 'reusable')
    return (
      <>
        Freed space waiting inside the database file. Run Compact or{' '}
        <code className="mono">{CLI} storage compact</code> to return it to disk.
      </>
    );
  return undefined;
}

/** Said before every deletion: Salidium removes only what it holds itself. */
export const RECORDS_STAY = "The agents' own records of these sessions stay on this machine.";

/** What a deletion of one project, or of all history, removes and what stays. */
export function DeletionWords({
  project,
  preview,
}: {
  project?: string;
  preview: Pick<StorageDeletionPreview, 'sessions' | 'bytes' | 'oldestAt' | 'newestAt'>;
}) {
  const range = formatDeletionRange(preview.oldestAt, preview.newestAt);
  return (
    <>
      {project === undefined ? (
        'Clearing all history'
      ) : (
        <>
          Deleting <code className="mono">{project}</code>
        </>
      )}{' '}
      permanently removes{' '}
      <strong>
        {preview.sessions.toLocaleString()} {preview.sessions === 1 ? 'session' : 'sessions'}
      </strong>{' '}
      ({formatBytes(preview.bytes)}
      {range ? `, ${range}` : ''}). This cannot be undone.{' '}
      {preview.sessions === 1
        ? "The agent's own record of this session stays on this machine."
        : RECORDS_STAY}
      {project === undefined && ' Your settings and connected agents stay as they are.'}
    </>
  );
}

export function formatDeletionRange(oldestAt: string | null, newestAt: string | null): string {
  const shortDate = (iso: string) => iso.slice(0, 10);
  if (oldestAt && newestAt) {
    const start = shortDate(oldestAt);
    const end = shortDate(newestAt);
    return start === end ? `from ${start}` : `from ${start} to ${end}`;
  }
  if (oldestAt) return `from ${shortDate(oldestAt)}`;
  if (newestAt) return `up to ${shortDate(newestAt)}`;
  return '';
}

function projectTail(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : path;
}

function authorization(): HeadersInit {
  const token = resolveToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why Local store can be larger than this total. The total is the database as SQLite reads it;
 * the disk also holds the write log, which repeats pages as they change. Right after start the log
 * is most of what is on disk. The two sizes overlap, so the note never offers them as a sum.
 */
export function writeLogNote(
  store: { totalBytes: number | null; walBytes: number | null } | undefined,
  measuredBytes: number,
): string | undefined {
  if (!store?.walBytes || store.totalBytes === null || store.totalBytes <= measuredBytes) {
    return undefined;
  }
  return `Local store is larger because its write log, ${formatBytes(store.walBytes)} now, repeats recent changes.`;
}

function Parts({
  composition,
  store,
}: {
  composition: StorageComposition;
  store?: { totalBytes: number | null; walBytes: number | null };
}) {
  const measured = new Map(composition.parts.map((part) => [part.key, part.bytes]));
  const parts = PART_ORDER.map((key) => ({ key, bytes: measured.get(key) ?? 0 }));
  const named = parts.reduce((sum, part) => sum + part.bytes, 0);
  const total = composition.fileBytes && composition.fileBytes > 0 ? composition.fileBytes : named;
  const logNote = writeLogNote(store, total);
  const share = (bytes: number) => (total > 0 ? (bytes / total) * 100 : 0);
  const percent = (bytes: number) => {
    const value = share(bytes);
    return value > 0 && value < 1 ? 'under 1%' : `${Math.round(value)}%`;
  };
  return (
    <>
      <p className="composition-total">
        <strong className="num">{formatBytes(total)}</strong>
        {composition.sessions === null ? null : (
          <small>
            {composition.sessions.toLocaleString()} session
            {composition.sessions === 1 ? '' : 's'}
          </small>
        )}
      </p>
      {total > 0 && (
        <div className="composition-bar" aria-hidden="true">
          {parts
            .filter((part) => part.bytes > 0)
            .map((part) => (
              <span
                className={`composition-part is-${part.key}`}
                key={part.key}
                style={{ width: `${share(part.bytes)}%` }}
              />
            ))}
        </div>
      )}
      <p className="sr-only">
        {formatBytes(total)} in total:{' '}
        {parts
          .map(
            (part) => `${PART_LABEL[part.key]} ${formatBytes(part.bytes)}, ${percent(part.bytes)}`,
          )
          .join('; ')}
        .
      </p>
      {logNote && <p className="composition-log-note">{logNote}</p>}
      <ul className="composition-legend">
        {parts.map((part) => {
          const note = partNote(part.key);
          return (
            <li key={part.key}>
              <span className={`composition-swatch is-${part.key}`} aria-hidden="true" />
              <span className="composition-legend-label">{PART_LABEL[part.key]}</span>
              <span className="composition-legend-bytes">{formatBytes(part.bytes)}</span>
              {note && <small className="composition-legend-note">{note}</small>}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function Projects({
  composition,
  busy,
  onForgetProject,
}: {
  composition: StorageComposition;
  busy: boolean;
  onForgetProject: (projectPath: string) => void;
}) {
  if (composition.projects.length === 0) return null;
  const peak = Math.max(1, ...composition.projects.map((project) => project.bytes));
  return (
    <>
      <h4 className="ops-sub-title">Largest workspaces</h4>
      <ol className="composition-projects">
        {composition.projects.map((project) => (
          <li key={project.path}>
            <span className="composition-project-name mono" title={project.path || undefined}>
              <bdi>{project.path ? projectTail(project.path) : 'No workspace recorded'}</bdi>
            </span>
            <span className="composition-project-bytes num">{formatBytes(project.bytes)}</span>
            <span className="composition-project-bar" aria-hidden="true">
              <span style={{ width: `${(project.bytes / peak) * 100}%` }} />
            </span>
            <span className="composition-project-count num">
              {project.sessions.toLocaleString()} session{project.sessions === 1 ? '' : 's'}
              {project.path ? (
                <>
                  {' · '}
                  <button
                    type="button"
                    className="link"
                    aria-label={`Delete ${projectTail(project.path)}`}
                    disabled={busy}
                    onClick={() => onForgetProject(project.path)}
                  >
                    Delete
                  </button>
                </>
              ) : null}
            </span>
          </li>
        ))}
      </ol>
      {composition.projectsOmitted > 0 && (
        <p className="composition-omitted">
          {composition.projectsOmitted.toLocaleString()} more{' '}
          {composition.projectsOmitted === 1 ? 'workspace' : 'workspaces'} not shown
        </p>
      )}
    </>
  );
}

/**
 * A question under the control that raised it. It takes the keyboard, since its answer is not next
 * in the page, and gives it back when the reader decides against it.
 */
function ConfirmCard({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useReturnFocus(true, ref);
  useTakeFocus(true, ref);
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  return (
    <div
      ref={ref}
      className="ops-confirm-card"
      role="alertdialog"
      aria-label="Confirm"
      aria-describedby="storage-confirm-text"
      tabIndex={-1}
    >
      {children}
    </div>
  );
}

export function StorageCompositionView({
  now,
  storageSizeText,
  store,
}: {
  now: number;
  storageSizeText?: string;
  store?: { totalBytes: number | null; walBytes: number | null };
}) {
  const api = useAppStore((state) => state.api);
  const unauthorized = useAppStore((state) => state.unauthorized);
  const operationsPending = useAppStore((state) => state.operationsPending);
  const deleteStorage = useAppStore((state) => state.deleteStorage);
  const compactStorage = useAppStore((state) => state.compactStorage);
  const ingestFocus = useAppStore((state) => state.ingestFocus);
  const clearIngestFocus = useAppStore((state) => state.clearIngestFocus);
  const sessionsLoaded = useAppStore((state) => state.sessionsLoaded);
  const sectionRef = useRef<HTMLElement>(null);
  const [composition, setComposition] = useState<StorageComposition>();
  const [requestError, setRequestError] = useState<string>();
  const [offered, setOffered] = useState(true);
  const [starting, setStarting] = useState(false);
  const [pendingScope, setPendingScope] = useState<StorageDeletionScope>();
  const [preview, setPreview] = useState<StorageDeletionPreview>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmCompact, setConfirmCompact] = useState(false);
  const [compactResult, setCompactResult] = useState<StorageCompactResult>();
  const [statusNotice, setStatusNotice] = useState<string>();
  const [cleanupPromptCopied, setCleanupPromptCopied] = useState(false);
  const generation = useRef(0);

  useEffect(() => {
    if (!cleanupPromptCopied) return;
    const t = setTimeout(() => setCleanupPromptCopied(false), 1800);
    return () => clearTimeout(t);
  }, [cleanupPromptCopied]);

  const read = useCallback(async () => {
    const request = ++generation.current;
    try {
      const res = await fetch(STORAGE_PATH, { headers: authorization() });
      if (res.status === 401) {
        unauthorized();
        return;
      }
      if (request !== generation.current) return;
      if (res.status === 404) {
        setOffered(false);
        return;
      }
      if (!res.ok) throw new Error(`request failed: ${res.status}`);
      const next = StorageCompositionSchema.parse(await res.json());
      if (request !== generation.current) return;
      setComposition(next);
      setRequestError(undefined);
    } catch (error) {
      if (request === generation.current) setRequestError(failureMessage(error));
    }
  }, [unauthorized]);

  const start = useCallback(async () => {
    const request = ++generation.current;
    setStarting(true);
    setRequestError(undefined);
    try {
      const res = await fetch(STORAGE_PATH, { method: 'POST', headers: authorization() });
      if (res.status === 401) {
        unauthorized();
        return;
      }
      if (!res.ok) throw new Error(`request failed: ${res.status}`);
      const next = StorageCompositionSchema.parse(await res.json());
      if (request !== generation.current) return;
      setComposition(next);
    } catch (error) {
      if (request === generation.current) setRequestError(failureMessage(error));
    } finally {
      setStarting(false);
    }
  }, [unauthorized]);

  useEffect(() => {
    if (!api) return;
    void read();
  }, [api, read]);

  const running = composition?.state === 'running';
  useEffect(() => {
    if (!api || !running) return;
    const timer = setInterval(() => void read(), 1_500);
    return () => clearInterval(timer);
  }, [api, running, read]);

  useEffect(() => {
    if (ingestFocus !== 'storage' || !composition || !sessionsLoaded) return;
    sectionRef.current?.scrollIntoView?.({
      block: 'start',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
    if (composition.state === 'absent' && !starting) {
      void start();
    }
    clearIngestFocus();
  }, [ingestFocus, composition, sessionsLoaded, starting, start, clearIngestFocus]);

  const requestDelete = useCallback(
    async (scope: StorageDeletionScope) => {
      if (!api) return;
      setConfirmCompact(false);
      setCompactResult(undefined);
      setStatusNotice(undefined);
      setRequestError(undefined);
      setPendingScope(scope);
      setPreview(undefined);
      setPreviewLoading(true);
      try {
        const nextPreview = await api.previewStorageDeletion(scope);
        setPreview(nextPreview);
      } catch (error) {
        setRequestError(failureMessage(error));
        setPendingScope(undefined);
      } finally {
        setPreviewLoading(false);
      }
    },
    [api],
  );

  const confirmDelete = useCallback(async () => {
    if (!pendingScope || !preview) return;
    setRequestError(undefined);
    try {
      const result = await deleteStorage(pendingScope, preview.sessions);
      setPendingScope(undefined);
      setPreview(undefined);
      setStatusNotice(
        `Deleted ${result.removedSessions.toLocaleString()} ${result.removedSessions === 1 ? 'session' : 'sessions'} (${formatBytes(result.removedBytes)}).`,
      );
      void start();
      // The button that asked may have gone with what it deleted.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) sectionRef.current?.focus();
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.preview) {
        setPreview(error.preview);
        setRequestError(
          'Session count changed while you were reviewing. Confirm the updated total.',
        );
        return;
      }
      setRequestError(failureMessage(error));
    }
  }, [pendingScope, preview, deleteStorage, start]);

  const runCompact = useCallback(async () => {
    setRequestError(undefined);
    setStatusNotice(undefined);
    try {
      const result = await compactStorage();
      setConfirmCompact(false);
      setCompactResult(result);
      void start();
    } catch (error) {
      setRequestError(failureMessage(error));
    }
  }, [compactStorage, start]);

  if (!offered) return null;
  if (!composition && !requestError) return null;

  const state = composition?.state ?? 'absent';
  const busy = starting || running || previewLoading || operationsPending !== undefined;
  const action =
    state === 'ready'
      ? 'Rescan storage'
      : state === 'failed'
        ? 'Try again'
        : running
          ? 'Scanning…'
          : 'Analyze storage';
  const stamp =
    state === 'ready'
      ? `Scanned ${relativeTime(composition?.computedAt ?? undefined, now)}`.trim()
      : running
        ? 'Scanning'
        : state === 'failed'
          ? 'Scan failed'
          : 'Not scanned';

  return (
    <section
      className="is-section is-composition"
      aria-labelledby="is-composition-title"
      tabIndex={-1}
      ref={sectionRef}
    >
      <div className="ops-section-head">
        <h3 className="ops-section-title" id="is-composition-title">
          Storage breakdown
        </h3>
        <span className="ops-meta-tag">{stamp}</span>
      </div>
      {state === 'absent' && (
        <p className="ops-helper-text">
          Scan the local database to see how much space goes to sessions, replay snapshots, and
          reclaimable space.
        </p>
      )}
      {running && (
        <>
          <div className="operations-action-status">
            <Loading label="Scanning local database" />
          </div>
          <p className="ops-helper-text">
            Scanning every stored event takes a few seconds on large databases. Collection keeps
            running in the background.
          </p>
        </>
      )}
      {state === 'failed' && (
        <p className="ops-error-banner" role="alert">
          Storage scan did not finish. {composition?.failure ?? 'No error details were returned.'}
        </p>
      )}
      {state === 'ready' && composition && (
        <>
          <Parts composition={composition} store={store} />
          <Projects
            composition={composition}
            busy={busy}
            onForgetProject={(projectPath) =>
              void requestDelete({ kind: 'project', project: projectPath })
            }
          />
          <p className="ops-helper-text">
            Snapshot from {relativeTime(composition.computedAt ?? undefined, now) || 'earlier'}
            {composition.elapsedMs === null ? '' : ` (${durationMs(composition.elapsedMs)})`}.
          </p>
        </>
      )}
      {previewLoading && (
        <div className="operations-action-status">
          <Loading label="Counting matching sessions" />
        </div>
      )}
      {pendingScope && preview && (
        <ConfirmCard>
          <p id="storage-confirm-text">
            <DeletionWords
              {...(pendingScope.kind === 'project' ? { project: pendingScope.project } : {})}
              preview={preview}
            />
          </p>
          <div className="ops-action-row">
            <button
              type="button"
              className="ops-btn ops-btn-danger"
              disabled={busy || preview.sessions === 0}
              onClick={() => void confirmDelete()}
            >
              Delete {preview.sessions.toLocaleString()}{' '}
              {preview.sessions === 1 ? 'session' : 'sessions'}
            </button>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() => {
                setPendingScope(undefined);
                setPreview(undefined);
              }}
            >
              Keep sessions
            </button>
          </div>
        </ConfirmCard>
      )}
      {confirmCompact && (
        <ConfirmCard>
          <p id="storage-confirm-text">
            Compacting gives the space of deleted sessions back to the disk. Salidium does not
            answer until it is done, and then reads what your agents did meanwhile.
          </p>
          <div className="ops-action-row">
            <button
              type="button"
              className="ops-btn ops-btn-primary"
              disabled={busy}
              onClick={() => void runCompact()}
            >
              {operationsPending === 'storage-compact' ? 'Compacting…' : 'Compact now'}
            </button>
            <button
              type="button"
              className="ops-btn"
              disabled={busy}
              onClick={() => setConfirmCompact(false)}
            >
              Cancel
            </button>
          </div>
        </ConfirmCard>
      )}
      {statusNotice && (
        <p className="ops-helper-text" role="status">
          {statusNotice}
        </p>
      )}
      {compactResult && (
        <p className="ops-helper-text" role="status">
          Compacted from {formatBytes(compactResult.beforeBytes)} to{' '}
          {formatBytes(compactResult.afterBytes)} (reclaimed{' '}
          {formatBytes(Math.max(0, compactResult.beforeBytes - compactResult.afterBytes))}).
        </p>
      )}
      {requestError && (
        <p className="ops-error-banner" role="alert">
          Storage action failed. {requestError}
        </p>
      )}
      <div className="ops-storage-actions">
        <div className="ops-action-row">
          <button
            type="button"
            className="ops-btn ops-btn-primary"
            disabled={busy}
            onClick={() => void start()}
          >
            {action}
          </button>
          <button
            type="button"
            className="ops-btn"
            disabled={busy}
            onClick={() => {
              setPendingScope(undefined);
              setPreview(undefined);
              setConfirmCompact(true);
            }}
          >
            Compact
          </button>
          <button
            type="button"
            className="ops-btn ops-btn-danger"
            disabled={busy}
            onClick={() => void requestDelete({ kind: 'all' })}
          >
            Clear history…
          </button>
        </div>
        <button
          type="button"
          className={`agent-prompt-link ${cleanupPromptCopied ? 'is-copied' : ''}`}
          onClick={() => {
            void copyText(
              buildSetupAgentPrompt('storage-cleanup', { storageSize: storageSizeText }),
            ).then((res) => {
              if (res === 'copied') setCleanupPromptCopied(true);
            });
          }}
        >
          <Icon name={cleanupPromptCopied ? 'check' : 'copy'} />
          <span>
            {cleanupPromptCopied
              ? 'Copied cleanup prompt'
              : 'Copy storage cleanup prompt for agent'}
          </span>
        </button>
      </div>
    </section>
  );
}
