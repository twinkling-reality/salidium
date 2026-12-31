import { formatBytes } from '@salidium/core';
import type {
  StorageComposition,
  StorageCompositionPart,
  StorageDeletionPreview,
  StorageDeletionScope,
} from '@salidium/protocol';
import { StorageCompositionSchema } from '@salidium/protocol';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, isUnanswered, reported } from '../api/client.ts';
import { many } from '../lib/checkKind.ts';
import { shortHome } from '../lib/format.ts';
import { useAppStore } from '../store/appStore.ts';
import { Loading } from './Loading.tsx';
import { asSentence, between, Press, Question, Row, Section } from './panelParts.tsx';
import { Path, say, Unseen } from './session/parts.tsx';

const STORAGE_PATH = '/api/operations/storage';

type PartKey = StorageCompositionPart['key'];
type Store = { totalBytes: number | null; walBytes: number | null };

/** What the space goes to. Freed space stands apart, since something can be done about it. */
const PARTS: ReadonlyArray<{ key: PartKey; name: string }> = [
  { key: 'sessions', name: 'Recorded Sessions' },
  { key: 'checkpoints', name: 'Saved States' },
  { key: 'provenance', name: 'Entry Sources' },
  { key: 'structure', name: 'Database Indexes' },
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

/** A part of the whole, as a line that is as long as its share. */
const Share = ({ bytes, of }: { bytes: number; of: number }) => (
  <span className="sp-shares" aria-hidden="true">
    <i style={{ width: `${of > 0 ? (bytes / of) * 100 : 0}%` }} />
  </span>
);

/** What the sessions take, and what can be deleted. It is measured only when somebody asks for that. */
export function StorageCompositionView({ now, store }: { now: number; store?: Store }) {
  const api = useAppStore((state) => state.api);
  const unauthorized = useAppStore((state) => state.unauthorized);
  const operationsPending = useAppStore((state) => state.operationsPending);
  const deleteStorage = useAppStore((state) => state.deleteStorage);
  const compactStorage = useAppStore((state) => state.compactStorage);
  const ingestFocus = useAppStore((state) => state.ingestFocus);
  const clearIngestFocus = useAppStore((state) => state.clearIngestFocus);
  const sessionsLoaded = useAppStore((state) => state.sessionsLoaded);
  const said = useRef<HTMLDivElement>(null);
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

  // Whoever came by the address of this page came for the numbers.
  useEffect(() => {
    if (ingestFocus !== 'storage' || !composition || !sessionsLoaded) return;
    if (composition.state === 'absent' && !starting) void start();
    clearIngestFocus();
  }, [ingestFocus, composition, sessionsLoaded, starting, start, clearIngestFocus]);

  const requestDelete = useCallback(
    async (scope: StorageDeletionScope) => {
      if (!api) return;
      setConfirmCompact(false);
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
          `Deleted ${say.many(result.removedSessions, 'session')} (${formatBytes(result.removedBytes)}).`,
          ...(result.notes ?? []),
        ].join(' '),
      );
      void start();
      // The press that asked may have gone with what it deleted.
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) said.current?.focus();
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
      const { beforeBytes, afterBytes } = await compactStorage();
      setConfirmCompact(false);
      setStatusNotice(`Compacted from ${formatBytes(beforeBytes)} to ${formatBytes(afterBytes)}.`);
      void start();
    } catch (error) {
      setRequestError(failureMessage(error));
    }
  }, [compactStorage, start]);

  if (!offered || !isRead) return null;

  const state = composition?.state ?? 'absent';
  const isBusy = starting || running || previewLoading || operationsPending !== undefined;
  const measured = state === 'ready' ? composition : undefined;
  const bytesOf = (key: PartKey) => measured?.parts.find((part) => part.key === key)?.bytes ?? 0;
  const parts = PARTS.map((part) => ({ ...part, bytes: bytesOf(part.key) }));
  const freed = bytesOf('reusable');
  const total = measured?.fileBytes || parts.reduce((sum, { bytes }) => sum + bytes, freed);
  const logNote = measured && writeLogNote(store, total);
  /** The question whether to delete this, below the row that asked for it. */
  const askedAbout = (project?: string): ReactNode => {
    if (!pendingScope) return null;
    if (project !== (pendingScope.kind === 'project' ? pendingScope.project : undefined))
      return null;
    if (!preview) return previewLoading && <Loading label="Counting sessions" />;
    return (
      <Question
        onClose={() => {
          // It cannot be taken back any more, so Esc must not look as if it did.
          if (operationsPending !== 'storage-delete') keep();
        }}
        text={
          <DeletionWords
            {...(project === undefined ? {} : { project: shortHome(project) })}
            preview={preview}
          />
        }
      >
        <Press off={isBusy} act={keep}>
          Keep Sessions
        </Press>
        <Press
          className="sp-btn is-bad"
          off={isBusy || preview.sessions === 0}
          act={() => void confirmDelete()}
        >
          Delete {many(preview.sessions, 'Session')}
        </Press>
      </Question>
    );
  };
  return (
    <section aria-label="Storage Breakdown">
      <Row name="Breakdown" note={logNote}>
        {running || starting ? (
          <Loading label="Scanning storage" />
        ) : (
          measured?.computedAt && <span>Scanned {say.listed(measured.computedAt, now)}</span>
        )}
        <Press off={isBusy} act={() => void start()}>
          {state === 'ready' ? 'Scan Again' : state === 'failed' ? 'Try Again' : 'Scan Storage'}
        </Press>
      </Row>
      {measured && (
        <ul className="sp-each">
          {parts.map(({ key, name, bytes }) => (
            <li key={key}>
              <Row name={name}>
                <span>{formatBytes(bytes)}</span>
                <Share bytes={bytes} of={total} />
              </Row>
            </li>
          ))}
        </ul>
      )}
      <Row name="Freed Space">
        {measured && <span>{formatBytes(freed)}</span>}
        <Press
          off={isBusy}
          act={() => {
            keep();
            setConfirmCompact(true);
          }}
        >
          Free Up Space
        </Press>
        {measured && <Share bytes={freed} of={total} />}
      </Row>
      {confirmCompact && (
        <Question
          onClose={() => {
            if (operationsPending !== 'storage-compact') setConfirmCompact(false);
          }}
          text="Compacting gives the space of deleted sessions back to the disk. Salidium does not answer until it is done, and then reads what your agents did meanwhile."
        >
          <Press off={isBusy} act={() => setConfirmCompact(false)}>
            Cancel
          </Press>
          <Press off={isBusy} act={() => void runCompact()}>
            {operationsPending === 'storage-compact' ? 'Compacting…' : 'Compact Now'}
          </Press>
        </Question>
      )}
      <Row name="All Sessions">
        {typeof measured?.sessions === 'number' && (
          <span>{measured.sessions.toLocaleString()}</span>
        )}
        <Press
          className="sp-btn is-bad"
          off={isBusy}
          act={() => void requestDelete({ kind: 'all' })}
        >
          Clear History
        </Press>
      </Row>
      {askedAbout()}
      <div className="sp-set-says" ref={said} tabIndex={-1}>
        <p role="status">{statusNotice}</p>
        {state === 'failed' && (
          <p role="alert">
            Storage scan did not finish.{' '}
            {asSentence(composition?.failure ?? 'No error details were returned')}
          </p>
        )}
        {requestError && <p role="alert">Storage action failed. {asSentence(requestError)}</p>}
      </div>
      {measured && measured.projects.length > 0 && (
        <Section title="Largest Projects">
          <ol className="sp-each">
            {measured.projects.map(({ path, bytes, sessions }) => (
              <li key={path}>
                <Row
                  name={
                    <>
                      {path ? <Path path={shortHome(path)} /> : 'No Folder Recorded'}
                      <span>{say.many(sessions, 'session')}</span>
                    </>
                  }
                >
                  <span>{formatBytes(bytes)}</span>
                  {path && (
                    <Press
                      off={isBusy}
                      act={() => void requestDelete({ kind: 'project', project: path })}
                    >
                      Delete<Unseen>{` the sessions of ${path}`}</Unseen>
                    </Press>
                  )}
                </Row>
                {path && askedAbout(path)}
              </li>
            ))}
          </ol>
          {measured.projectsOmitted > 0 && (
            <p className="sp-note">and {many(measured.projectsOmitted, 'more project')}</p>
          )}
        </Section>
      )}
    </section>
  );
}
