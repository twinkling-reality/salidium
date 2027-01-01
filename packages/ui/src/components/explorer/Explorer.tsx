import { LABELS } from '@salidium/core/facts';
import { lazy, type ReactNode, Suspense } from 'react';
import { BrandMark } from '../Brand.tsx';
import { NAMES } from '../names.ts';
import { Unseen } from '../session/parts.tsx';
import { SessionsBeside } from '../sessions/SessionsPage.tsx';

/** The frame of the Explorer, for what stands there in its place. */
const Sheet = ({ beside, children }: { beside?: ReactNode; children: ReactNode }) => (
  <div className="sp sp-shell">
    {beside}
    <div className="sp-pane">
      <main className="sp-main sp-session" tabIndex={-1}>
        <div className="sp-read">{children}</div>
      </main>
    </div>
  </div>
);

/**
 * Stands in the place of the Explorer when its part of the program did not come. An update gives that
 * part another name, and a page that stayed open over it knows only the old one. A browser may keep
 * the failure too, so what helps is a new page.
 */
const NotLoaded = () => (
  <Sheet>
    <header className="sp-hero">
      <BrandMark size={34} className="sp-hero-mark" decorative />
      <h1 className="sp-hero-title">Reload Needed</h1>
    </header>
    <div className="sp-says" role="alert">
      <p>Salidium may have been updated since this page was opened.</p>
      <button type="button" className="sp-act" onClick={() => window.location.reload()}>
        {NAMES.reload}
      </button>
      <a className="sp-out" href="#/">
        {LABELS.sessions}
      </a>
    </div>
  </Sheet>
);

/** Its styles are a file of their own and come first. Whichever of the two is gone, it is caught here. */
async function load() {
  try {
    const { ExplorerFrame } = await import('./ExplorerFrame.tsx');
    return { default: ExplorerFrame };
  } catch {
    return { default: NotLoaded };
  }
}

const Frame = lazy(load);

/** The Explorer. It is loaded when somebody opens it. */
export function Explorer({ now }: { now: number }) {
  return (
    <Suspense
      fallback={
        <Sheet beside={<SessionsBeside now={now} />}>
          <p className="sp-says" role="status">
            <span className="sp-works" aria-hidden="true" />
            <Unseen>Loading explorer</Unseen>
          </p>
        </Sheet>
      }
    >
      <Frame now={now} />
    </Suspense>
  );
}
