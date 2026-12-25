import { useState } from 'react';
import { connectedTools } from '../lib/connectedTools.ts';
import { useAppStore } from '../store/appStore.ts';
import { useDismiss } from './Controls.tsx';

export function TopbarStatusPills() {
  const authRealm = useAppStore((s) => s.authRealm);
  const operations = useAppStore((s) => s.operations);
  const [open, setOpen] = useState(false);
  const popRef = useDismiss(open, () => setOpen(false));
  const tools = connectedTools(operations?.triad);
  const working = tools.some((tool) => tool.tone === 'ok');

  return (
    <>
      {tools.length > 0 && (
        <div className="pop" ref={popRef}>
          <button
            type="button"
            className={`btn topbar-btn triad-trigger ${open ? 'is-on' : ''}`}
            data-testid="triad-vitals-pill"
            aria-expanded={open}
            title="What other tools on this machine recorded"
            onClick={() => setOpen((cur) => !cur)}
          >
            <span className={`triad-dot ${working ? 'is-ok' : ''}`} aria-hidden="true" />
            <span>Tools</span>
            <span className="mono num">{tools.length}</span>
          </button>
          <div className={`pop-panel is-narrow triad-pop arrives ${open ? 'is-open' : ''}`}>
            <div className="pop-head">
              <span>Tools on this machine</span>
            </div>
            <ul className="triad-list">
              {tools.map((entry) => (
                <li key={entry.name} className="triad-row">
                  <span className="triad-row-name">
                    <span className={`triad-dot is-${entry.tone}`} aria-hidden="true" />
                    {entry.name}
                  </span>
                  <span className="triad-row-detail mono">{entry.detail}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {authRealm === 'companion-readonly' && (
        <span className="companion-realm-badge" data-testid="companion-realm-badge">
          Companion · Read-only
        </span>
      )}
    </>
  );
}
