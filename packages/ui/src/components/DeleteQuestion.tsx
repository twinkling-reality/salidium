import { formatBytes } from '@salidium/core';
import type { StorageDeletionPreview } from '@salidium/protocol';
import { useEffect, useState } from 'react';
import { isUnanswered } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { Panel, PanelPresence } from './Panel.tsx';
import { asSentence, between, Press, Presses } from './panelParts.tsx';

interface Asked {
  sessionId: string;
  /** How the session is called over its page. */
  title?: string;
  onClose: () => void;
  /** Goes on once the session is deleted. */
  onDeleted: () => void;
}

/**
 * Asks before a session is deleted for good. It is modal, so the question is in sight wherever the
 * page was scrolled to, and the keyboard starts on the answer that keeps the session.
 */
export function DeleteQuestion({ open, ...asked }: Asked & { open: boolean }) {
  return <PanelPresence>{open ? <Question {...asked} /> : null}</PanelPresence>;
}

function Question({ sessionId, title, onClose, onDeleted }: Asked) {
  const api = useAppStore((s) => s.api);
  const forget = useAppStore((s) => s.forgetSession);
  const [preview, setPreview] = useState<StorageDeletionPreview>();
  const [isDeleting, setIsDeleting] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!api) return;
    let current = true;
    api.previewStorageDeletion({ kind: 'session', sessionId }).then(
      (next) => current && setPreview(next),
      // The question is the same without its numbers.
      () => {},
    );
    return () => {
      current = false;
    };
  }, [api, sessionId]);

  const remove = () => {
    setIsDeleting(true);
    setError(undefined);
    forget(sessionId).then(onDeleted, (reason) => {
      setIsDeleting(false);
      setError(
        isUnanswered(reason)
          ? 'Salidium did not answer, so it is not known whether the session was deleted.'
          : `The session was not deleted. ${asSentence(reason instanceof Error ? reason.message : String(reason))}`,
      );
    });
  };
  const range = preview && between(preview.oldestAt, preview.newestAt);
  return (
    <Panel
      modal
      question="delete-session"
      title="Delete this session?"
      onClose={() => {
        if (!isDeleting) onClose();
      }}
    >
      {title && (
        <p>
          <b>{title}</b>
        </p>
      )}
      <div id="delete-session">
        {preview && preview.sessions > 0 && (
          <p className="sp-note">
            {preview.eventCount.toLocaleString()} {preview.eventCount === 1 ? 'entry' : 'entries'},{' '}
            {formatBytes(preview.bytes)}
            {range && `, ${range}`}.
          </p>
        )}
        <p>
          This removes it from Salidium for good and cannot be undone. The agent’s own record of the
          session stays on this machine. Salidium does not read it again, even if the session goes
          on.
        </p>
      </div>
      {error !== undefined && <p role="alert">{error}</p>}
      <Presses>
        <Press off={isDeleting} act={remove}>
          {isDeleting ? 'Deleting…' : 'Delete session'}
        </Press>
        <Press first off={isDeleting} act={onClose}>
          Keep session
        </Press>
      </Presses>
    </Panel>
  );
}
