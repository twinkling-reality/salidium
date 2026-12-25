import { LABELS } from '@salidium/core/facts';
import type { ReactNode } from 'react';
import { usePublishedHeight } from '../../lib/usePublishedHeight.ts';
import { useAppStore } from '../../store/appStore.ts';
import { BrandMark } from '../Brand.tsx';
import { say, useAround } from './parts.tsx';

/** The bar over the pages: the way to the list, what stands here, and its presses. */
export function Bar({
  title,
  outdated = false,
  children,
}: {
  title?: string;
  /** The daemon answers in a form that this window does not know. */
  outdated?: boolean;
  children: ReactNode;
}) {
  const { to } = useAround();
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const connection = useAppStore((s) => s.listConnection);
  const lost = connection === 'reconnecting' || connection === 'closed';
  return (
    <header className="sp-bar" ref={usePublishedHeight('--topbar-space')}>
      <div>
        <a className="sp-logo" href={to()}>
          <BrandMark size={18} decorative />
          <span>{LABELS.sessions}</span>
        </a>
        <p>{title}</p>
        {paired && (
          <span className="companion-realm-badge" data-testid="companion-realm-badge">
            {LABELS.readOnly}
          </span>
        )}
        <nav aria-label={LABELS.bar}>{children}</nav>
      </div>
      {(outdated || lost) && (
        <div className="sp-lost" role="status">
          {outdated ? say.outdated() : say.offline()}
          {outdated && (
            <button type="button" className="sp-press" onClick={() => window.location.reload()}>
              {LABELS.reload}
            </button>
          )}
        </div>
      )}
    </header>
  );
}
