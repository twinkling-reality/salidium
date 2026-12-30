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
import { ApiError, isUnanswered, reported } from '../api/client.ts';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { CLI } from '../lib/cli.ts';
import { useAppStore } from '../store/appStore.ts';
import { Loading } from './Loading.tsx';
import { asSentence, between, Press, Presses, Question } from './panelParts.tsx';
import { CopyPress, Path, say, Unseen } from './session/parts.tsx';

const STORAGE_PATH = '/api/operations/storage';

type PartKey = StorageCompositionPart['key'];
type Store = { totalBytes: number | null; walBytes: number | null };

const PARTS: ReadonlyArray<{ key: PartKey; name: string; note?: ReactNode }> = [
  { key: 'sessions', name: 'Recorded sessions' },
  {
    key: 'checkpoints',
    name: 'Saved states',
    note: 'With them a session opens quickly. They are made again when they are needed.',
  },
  { key: 'provenance', name: 'Where each entry came from' },
  { key: 'structure', name: 'Indexes and metadata', note: 'Of the SQLite database.' },
  {
    key: 'reusable',
    name: 'Freed space',
    note: (
      <>
        Still inside the database file. Compact, or <code>{CLI} storage compact</code>, gives it
        back to the disk.
      </>
    ),
  },
];

/** Said before every deletion: Salidium removes only what it holds itself. */
export const RECORDS_STAY = 'The agents’ own records of these sessions stay on this machine.';

/** What a deletion of one project, or of all history, removes and what stays. */
export function DeletionWords({
  project,
  preview,
}: {
  project?: string;
  preview: Pick<StorageDeletionPreview, 'sessions' | 'bytes' | 'oldestAt' | 'newestAt'>;
}) {
  const range = between(preview.oldestAt, preview.newestAt);
  return (
    <>
      {project === undefined ? (
        'Clearing all history'
      ) : (
        <>
          Deleting <code>{project}</code>
        </>
      )}{' '}
      permanently removes <b>{say.many(preview.sessions, 'session')}</b> (
      {formatBytes(preview.bytes)}
      {range && `, ${range}`}). This cannot be undone.{' '}
      {preview.sessions === 1
        ? 'The agent’s own record of this session stays on this machine.'
        : RECORDS_STAY}
      {project === undefined && ' Your settings and connected agents stay as they are.'}
    </>
  );
}

function authorization(token: string | undefined): HeadersInit {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** How long a scan took. */
const took = (ms: number) => (ms < 1000 ? `${ms}\u00a0ms` : `${(ms / 1000).toFixed(1)}\u00a0s`);

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Why the size on disk can be larger than this total. The total is the database as SQLite reads it;
 * the disk also holds the write log, which repeats pages as they change. Right after start the log
 * is most of what is on disk. The two sizes overlap, so the note never offers them as a sum.
 */
export function writeLogNote(store: Store | undefined, measuredBytes: number): string | undefined {
  if (!store?.walBytes || store.totalBytes === null || store.totalBytes <= measuredBytes) {
    return undefined;
  }
  return `The size on disk is larger because the write log of the database, ${formatBytes(store.walBytes)} now, repeats recent changes.`;
}

/** What takes the space: one line whose parts are the whole, and the same in words. */
function Parts({ composition, store }: { composition: StorageComposition; store?: Store }) {
  const measured = new Map(composition.parts.map((part) => [part.key, part.bytes]));
  const parts = PARTS.map((part) => ({ ...part, bytes: measured.get(part.key) ?? 0 }));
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
      <p className="sp-big">
        {formatBytes(total)}
        {composition.sessions !== null && (
          <small> in {say.many(composition.sessions, 'session')}</small>
        )}
      </p>
      {total > 0 && (
        <div className="sp-shares" aria-hidden="true">
          {parts
            .filter((part) => part.bytes > 0)
            .map((part) => (
              <i key={part.key} data-part={part.key} style={{ width: `${share(part.bytes)}%` }} />
            ))}
        </div>
      )}
      <ul className="sp-parts">
        {parts.map((part) => (
          <li key={part.key}>
            <i data-part={part.key} aria-hidden="true" />
            <span>{part.name}</span>
            <span>
              {formatBytes(part.bytes)} <small>{percent(part.bytes)}</small>
            </span>
            {part.note && <p className="sp-note">{part.note}</p>}
          </li>
        ))}
      </ul>
      {logNote && <p className="sp-note">{logNote}</p>}
    </>
  );
}

function Projects({
  composition: { projects, projectsOmitted },
  isBusy,
  remove,
}: {
  composition: StorageComposition;
  isBusy: boolean;
  remove(project: string): void;
}) {
  if (projects.length === 0) return null;
  return (
    <>
      <h4>Largest projects</h4>
      <ol className="sp-each">
        {projects.map(({ path, bytes, sessions }) => (
          <li key={path}>
            <span>
              {path ? <Path path={path} /> : 'No folder recorded'}
              <small className="sp-whole">
                {formatBytes(bytes)}, {say.many(sessions, 'session')}
              </small>
            </span>
            {path && (
              <Press className="sp-press" off={isBusy} act={() => remove(path)}>
                Delete<Unseen>{` the sessions of ${path}`}</Unseen>
              </Press>
            )}
          </li>
        ))}
      </ol>
      {projectsOmitted > 0 && (
        <p className="sp-note">
          and {projectsOmitted.toLocaleString()} more{' '}
          {projectsOmitted === 1 ? 'project' : 'projects'}
        </p>
      )}
    </>
  );
}

export function StorageCompositionView({ now, store }: { now: number; store?: Store }) {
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
  /** The first answer has come, whatever it was. From then on this part stays. */
  const [isRead, setIsRead] = useState(false);
  const [starting, setStarting] = useState(false);
  const [pendingScope, setPendingScope] = useState<StorageDeletionScope>();
  const [preview, setPreview] = useState<StorageDeletionPreview>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [confirmCompact, setConfirmCompact] = useState(false);
  const [compactResult, setCompactResult] = useState<StorageCompactResult>();
  const [statusNotice, setStatusNotice] = useState<string>();
  const generation = useRef(0);

  const read = useCallback(async () => {
    if (!api) return;
    const request = ++generation.current;
    try {
      const res = await fetch(STORAGE_PATH, { headers: authorization(api.authToken) });
      if (res.status === 401) {
        unauthorized();
        return;
      }
      if (request !== generation.current) return;
      if (res.status === 404) {
        setOffered(false);
        return;
      }
      if (!res.ok) throw new Error(reported(res.status));
      const next = StorageCompositionSchema.parse(await res.json());
      if (request !== generation.current) return;
      setComposition(next);
      setRequestError(undefined);
      setIsRead(true);
    } catch (error) {
      if (request !== generation.current) return;
      setRequestError(failureMessage(error));
      setIsRead(true);
    }
  }, [api, unauthorized]);

  const start = useCallback(async () => {
    if (!api) return;
    const request = ++generation.current;
    setStarting(true);
    setRequestError(undefined);
    try {
      const res = await fetch(STORAGE_PATH, {
        method: 'POST',
        headers: authorization(api.authToken),
      });
      if (res.status === 401) {
        unauthorized();
        return;
      }
      if (!res.ok) throw new Error(reported(res.status));
      const next = StorageCompositionSchema.parse(await res.json());
      if (request !== generation.current) return;
      setComposition(next);
    } catch (error) {
      if (request === generation.current) setRequestError(failureMessage(error));
    } finally {
      setStarting(false);
    }
  }, [api, unauthorized]);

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

  const keep = useCallback(() => {
    setPendingScope(undefined);
    setPreview(undefined);
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!api || !pendingScope || !preview) return;
    setRequestError(undefined);
    try {
      const result = await deleteStorage(pendingScope, preview.sessions);
      keep();
      setStatusNotice(
        [
          `Deleted ${result.removedSessions.toLocaleString()} ${result.removedSessions === 1 ? 'session' : 'sessions'} (${formatBytes(result.removedBytes)}).`,
          ...(result.notes ?? []),
        ].join(' '),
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
      if (!isUnanswered(error)) return setRequestError(failureMessage(error));
      // The sessions may be gone, so it is asked again with what is left. That no answer came is said
      // at the top.
      setPreviewLoading(true);
      const left = await api.previewStorageDeletion(pendingScope).catch(() => undefined);
      setPreviewLoading(false);
      if (left?.sessions) return setPreview(left);
      keep();
      if (!left) return;
      setStatusNotice('Nothing is left to delete.');
      void start();
    }
  }, [api, pendingScope, preview, deleteStorage, keep, start]);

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

  if (!offered || !isRead) return null;

  const state = composition?.state ?? 'absent';
  const isBusy = starting || running || previewLoading || operationsPending !== undefined;
  const size = store?.totalBytes ? formatBytes(store.totalBytes) : undefined;
  return (
    <section aria-label="Storage breakdown" tabIndex={-1} ref={sectionRef}>
      <h3>Storage breakdown</h3>
      {state === 'absent' && (
        <p className="sp-note">
          Not scanned. A scan of the local database shows how much space the sessions take, and how
          much a deletion has freed.
        </p>
      )}
      {running && (
        <>
          <Loading label="Scanning local database" />
          <p className="sp-note">
            A large database takes a few seconds. Collection keeps running in the background.
          </p>
        </>
      )}
      {state === 'failed' && (
        <p role="alert">
          Storage scan did not finish.{' '}
          {asSentence(composition?.failure ?? 'No error details were returned')}
        </p>
      )}
      {state === 'ready' && composition && (
        <>
          <Parts composition={composition} store={store} />
          <Projects
            composition={composition}
            isBusy={isBusy}
            remove={(project) => void requestDelete({ kind: 'project', project })}
          />
          <p className="sp-note">
            Scanned{' '}
            {composition.computedAt ? `at ${say.listed(composition.computedAt, now)}` : 'earlier'}
            {composition.elapsedMs !== null && `, in ${took(composition.elapsedMs)}`}.
          </p>
        </>
      )}
      {previewLoading && <Loading label="Counting matching sessions" />}
      {pendingScope && preview && (
        <Question
          onClose={() => {
            // It cannot be taken back any more, so Esc must not look as if it did.
            if (operationsPending !== 'storage-delete') keep();
          }}
          text={
            <DeletionWords
              {...(pendingScope.kind === 'project' ? { project: pendingScope.project } : {})}
              preview={preview}
            />
          }
        >
          <Press off={isBusy || preview.sessions === 0} act={() => void confirmDelete()}>
            Delete {say.many(preview.sessions, 'session')}
          </Press>
          <Press off={isBusy} act={keep}>
            Keep sessions
          </Press>
        </Question>
      )}
      {confirmCompact && (
        <Question
          onClose={() => {
            if (operationsPending !== 'storage-compact') setConfirmCompact(false);
          }}
          text="Compacting gives the space of deleted sessions back to the disk. Salidium does not answer until it is done, and then reads what your agents did meanwhile."
        >
          <Press off={isBusy} act={() => void runCompact()}>
            {operationsPending === 'storage-compact' ? 'Compacting…' : 'Compact now'}
          </Press>
          <Press off={isBusy} act={() => setConfirmCompact(false)}>
            Cancel
          </Press>
        </Question>
      )}
      {statusNotice && <p role="status">{statusNotice}</p>}
      {compactResult && (
        <p role="status">
          Compacted from {formatBytes(compactResult.beforeBytes)} to{' '}
          {formatBytes(compactResult.afterBytes)}.
        </p>
      )}
      {requestError && <p role="alert">Storage action failed. {asSentence(requestError)}</p>}
      <Presses>
        <Press off={isBusy} act={() => void start()}>
          {state === 'ready'
            ? 'Rescan storage'
            : state === 'failed'
              ? 'Try again'
              : running
                ? 'Scanning…'
                : 'Analyze storage'}
        </Press>
        <Press
          off={isBusy}
          act={() => {
            keep();
            setConfirmCompact(true);
          }}
        >
          Compact
        </Press>
        <Press off={isBusy} act={() => void requestDelete({ kind: 'all' })}>
          Clear history…
        </Press>
        <CopyPress
          text={buildSetupAgentPrompt('storage-cleanup', size ? { storageSize: size } : {})}
        >
          Copy a cleanup request for an agent
        </CopyPress>
      </Presses>
    </section>
  );
}
