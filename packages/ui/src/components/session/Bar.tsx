import { LABELS } from '@salidium/core/facts';
import type { ReactNode } from 'react';
import { CLI } from '../../lib/cli.ts';
import { usePublishedHeight } from '../../lib/usePublishedHeight.ts';
import { useAppStore } from '../../store/appStore.ts';
import { BrandMark } from '../Brand.tsx';
import { say, useAround } from './parts.tsx';
import type { Failed } from './useSessionPage.ts';

/** Why what stands below may not be what the daemon knows now, and what to do when it is not there. */
function useBehind(failed: Failed['kind'] | undefined, paired: boolean): string | undefined {
  const connection = useAppStore((s) => s.listConnection);
  const list = useAppStore((s) => s.daemonError);
  // The daemon answers in a form that this window does not know.
  if (failed === 'format') return say.outdated();
  const isLost = connection === 'reconnecting' || connection === 'closed';
  if (!isLost && !failed && !list) return undefined;
  const silent = failed ? failed === 'unreachable' : list?.unreachable;
  const why = isLost ? say.offline() : say.notDone('page', silent ? 'offline' : 'error');
  return silent ? `${why} ${say.restart(CLI, paired)}` : why;
}

/** The bar over the pages: the way to the list, what stands here, and its presses. */
export function Bar({
  title,
  folder,
  failed,
  children,
}: {
  title?: string;
  /** Where the session worked, in full. The title has only the last part of it. */
  folder?: string;
  /** What went wrong when the page below was asked for once more. */
  failed?: Failed['kind'];
  children: ReactNode;
}) {
  const { to } = useAround();
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const behind = useBehind(failed, paired);
  return (
    <header className="sp-bar" ref={usePublishedHeight('--topbar-space')}>
      <div>
        <a className="sp-logo" href={to()}>
          <BrandMark size={18} decorative />
          <span>{LABELS.sessions}</span>
        </a>
        <p title={folder}>{title}</p>
        {paired && (
          <span className="companion-realm-badge" data-testid="companion-realm-badge">
            {LABELS.readOnly}
          </span>
        )}
        <nav aria-label={LABELS.bar}>{children}</nav>
      </div>
      {behind && (
        <div className="sp-lost" role="status">
          {behind}
          {failed === 'format' && (
            <button type="button" className="sp-press" onClick={() => window.location.reload()}>
              {LABELS.reload}
            </button>
          )}
        </div>
      )}
    </header>
  );
}
