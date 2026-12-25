import { formatBytes } from '@salidium/core';
import type { StorageDeletionPreview } from '@salidium/protocol';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useModalFocus } from '../lib/useModalFocus.ts';
import { useAppStore } from '../store/appStore.ts';
import { formatDeletionRange } from './StorageComposition.tsx';

/** The next session in the list, or the page itself when the list is not on the screen. */
function focusAfterDeletion(): void {
  const row = document.querySelector<HTMLElement>('.side.is-open [aria-current="true"]');
  (row ?? document.querySelector<HTMLElement>('main'))?.focus();
}

/**
 * Asks before a session is deleted for good. It is modal, so the question is on the screen
 * wherever the report was scrolled to, and the keyboard starts on the answer that keeps the session.
 */
export function DeleteSessionDialog({
  open,
  onClose,
  sessionId,
  openerRef,
  onDeleted = () => requestAnimationFrame(focusAfterDeletion),
}: {
  open: boolean;
  onClose: () => void;
  sessionId: string;
  /** Gets the keyboard back when the session stays. */
  openerRef: RefObject<HTMLElement | null>;
  /** Goes on once the session is deleted. */
  onDeleted?: () => void;
}) {
  const api = useAppStore((s) => s.api);
  const forgetSession = useAppStore((s) => s.forgetSession);
  const [preview, setPreview] = useState<StorageDeletionPreview>();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string>();
  const dialogRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);
  const close = () => {
    if (!deleting) onClose();
  };

  useModalFocus({
    active: open,
    containerRef: dialogRef,
    onClose: close,
    initialFocus: () => keepRef.current,
    restoreFocus: () => openerRef.current,
  });

  useEffect(() => {
    if (!open || !api) {
      setPreview(undefined);
      setError(undefined);
      return;
    }
    let cancelled = false;
    void api
      .previewStorageDeletion({ kind: 'session', sessionId })
      .then((next) => {
        if (!cancelled) setPreview(next);
      })
      .catch(() => {
        if (!cancelled) setPreview(undefined);
      });
    return () => {
      cancelled = true;
    };
  }, [open, api, sessionId]);

  if (!open) return null;

  const range = preview ? formatDeletionRange(preview.oldestAt, preview.newestAt) : '';
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: the backdrop only adds a pointer way to cancel, which Escape and the button also do.
    <div
      className="session-cmdk-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        className="session-cmdk-modal confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="delete-session-title"
        aria-describedby="delete-session-text"
        tabIndex={-1}
      >
        <h2 className="confirm-dialog-title" id="delete-session-title">
          Delete this session?
        </h2>
        <p id="delete-session-text">
          {preview && preview.sessions > 0
            ? `${preview.eventCount.toLocaleString()} ${preview.eventCount === 1 ? 'event' : 'events'}, ${formatBytes(preview.bytes)}${range ? `, ${range}` : ''}. `
            : ''}
          This removes it from Salidium for good and cannot be undone. The agent's own record of the
          session stays on this machine. Salidium does not read it again, even if the session goes
          on.
        </p>
        {error && (
          <p className="confirm-dialog-error" role="alert">
            {error}
          </p>
        )}
        <div className="confirm-dialog-acts">
          <button
            type="button"
            className="btn is-confirm"
            disabled={deleting}
            onClick={() => {
              setDeleting(true);
              setError(undefined);
              forgetSession(sessionId).then(onDeleted, (err) => {
                setDeleting(false);
                setError(err instanceof Error ? err.message : String(err));
              });
            }}
          >
            {deleting ? 'Deleting...' : 'Delete 1 session'}
          </button>
          <button ref={keepRef} type="button" className="btn" disabled={deleting} onClick={onClose}>
            Keep session
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
