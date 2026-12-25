import { CLI } from '../lib/cli.ts';
import { type LiveError, useAppStore } from '../store/appStore.ts';

export function SessionError({
  error,
  onRetry,
  onBack,
}: {
  error: LiveError;
  onRetry: () => void;
  /** The way to the sessions on the new pages. Without it, no session is open any more. */
  onBack?: () => void;
}) {
  const select = useAppStore((s) => s.select);
  return (
    <div className="main-empty">
      <div className="session-error" role="alert">
        {error.kind === 'not-found' && (
          <>
            <p className="session-error-title">This session is not in the store</p>
            <p className="muted">
              It may have been forgotten, or the daemon was restarted with a fresh store. Pick
              another session from the list.
            </p>
          </>
        )}
        {error.kind === 'unreachable' && (
          <>
            <p className="session-error-title">Cannot reach the Salidium daemon</p>
            <p className="muted">
              {error.message}. Start it again with <code>{CLI}</code> in a terminal.
            </p>
          </>
        )}
        {error.kind === 'failed' && (
          <>
            <p className="session-error-title">Could not load this session</p>
            <p className="muted mono">{error.message}</p>
          </>
        )}
        <div className="session-error-actions">
          <button type="button" className="btn btn-accent" onClick={onRetry}>
            Try again
          </button>
          {error.kind === 'not-found' && (
            <button type="button" className="btn" onClick={onBack ?? (() => select(undefined))}>
              Back to sessions
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
