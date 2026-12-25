import { LABELS } from '@salidium/core/facts';
import { lazy, Suspense } from 'react';
import { Loading } from '../Loading.tsx';
import { Bar } from '../session/Bar.tsx';

/**
 * Stands in the place of the Explorer when its part of the program did not come. An update gives that
 * part another name, and a page that stayed open over it knows only the old one. A browser may keep
 * the failure too, so what helps is a new page.
 */
function NotLoaded() {
  return (
    <div className="sp">
      <Bar title={LABELS.explorer}>{null}</Bar>
      <main className="sp-main sp-list">
        <div role="alert">
          <h1 className="sp-request">The Explorer was not loaded</h1>
          <p>
            Salidium may have been updated since this page was opened. Reload the page to open the
            Explorer.
          </p>
          <button type="button" className="sp-btn" onClick={() => window.location.reload()}>
            {LABELS.reload}
          </button>
        </div>
      </main>
    </div>
  );
}

const Frame = lazy(() =>
  import('./ExplorerFrame.tsx').then(
    (m) => ({ default: m.ExplorerFrame }),
    () => ({ default: NotLoaded }),
  ),
);

/** The Explorer. It is loaded when somebody opens it. */
export function Explorer({ now }: { now: number }) {
  return (
    <Suspense
      fallback={
        <main className="main-empty">
          <Loading label="Loading explorer" size="md" />
        </main>
      }
    >
      <Frame now={now} />
    </Suspense>
  );
}
