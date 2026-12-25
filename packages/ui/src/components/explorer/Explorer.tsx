import { LABELS } from '@salidium/core/facts';
import { lazy, Suspense } from 'react';
import { Loading } from '../Loading.tsx';
import { Press, Presses } from '../panelParts.tsx';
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
          <Presses>
            <Press act={() => window.location.reload()}>{LABELS.reload}</Press>
          </Presses>
        </div>
      </main>
    </div>
  );
}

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
        <main className="main-empty">
          <Loading label="Loading explorer" size="md" />
        </main>
      }
    >
      <Frame now={now} />
    </Suspense>
  );
}
