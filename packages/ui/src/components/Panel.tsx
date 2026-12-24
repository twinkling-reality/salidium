import { useRef } from 'react';
import { useModalFocus } from '../lib/useModalFocus.ts';
import { useStaysMounted } from '../lib/useStaysMounted.ts';
import { type PanelId, useAppStore } from '../store/appStore.ts';
import { Icon } from './Icon.tsx';

/**
 * A section of the report, summoned over the page instead of living in it.
 *
 * The page used to carry every section at once and let one control decide how many were present.
 * That produced several screens of evidence with the main diagram sharing the page with blocks
 * nobody had asked for. Depth was the wrong instrument: a reader does
 * not want *more of the document*, they want one answer, and then to put it away.
 *
 * So the document is the diagram, and each of the other sections is a thing you open. The panel
 * behaves as a modal dialog for the same reasons the raw drawer does: focus moves into it, Tab
 * cycles inside it, Escape and the backdrop close it, and focus returns to whatever opened it —
 * which here is the badge that states the fact the panel is about.
 */
export function Panel({
  id,
  title,
  children,
}: {
  id: PanelId;
  title: string;
  children: React.ReactNode;
}) {
  const open = useAppStore((s) => s.panel) === id;
  const closePanel = useAppStore((s) => s.closePanel);
  const cardRef = useRef<HTMLDivElement>(null);
  useModalFocus({ active: open, containerRef: cardRef, onClose: closePanel });
  const mounted = useStaysMounted(open);

  /*
   * Not `!open`: the scrim fades out rather than disappearing, and a subtree React has already
   * removed has nothing left to fade. It stays from the first time it is opened.
   */
  if (!mounted) return null;
  return (
    <div
      className={`panel-scrim arrives ${open ? 'is-open' : ''}`}
      /* Unreachable for the 180ms it spends fading, not merely once it has gone; see `App`. */
      inert={!open}
    >
      {/* The close control is inside the dialog. The backdrop is pointer affordance only, so it
          stays out of the tab order and the modal has exactly one keyboard boundary. */}
      <div className="panel-backdrop" aria-hidden="true" onClick={closePanel} />
      <div
        className={`panel-card panel-card-${id}`}
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
      >
        <div className="panel-head">
          <h2 className="panel-title">{title}</h2>
          <button type="button" className="panel-close" onClick={closePanel} title="Close (Esc)">
            <Icon name="close" />
          </button>
        </div>
        <div className="panel-body">{children}</div>
      </div>
    </div>
  );
}
