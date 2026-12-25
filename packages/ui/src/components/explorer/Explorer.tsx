import { lazy, Suspense } from 'react';
import { Loading } from '../Loading.tsx';

const Frame = lazy(() => import('./ExplorerFrame.tsx').then((m) => ({ default: m.ExplorerFrame })));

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
