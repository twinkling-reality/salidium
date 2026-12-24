import type { ExecutionLinks } from '@salidium/project-map';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/appStore.ts';
import { Loading } from './Loading.tsx';
import { SheetPresence } from './SheetSurface.tsx';
import { StudioSheet } from './StudioSheet.tsx';
import { refetchDelay, WhereItSits } from './WhereItSits.tsx';

/**
 * Floating right-side Project Map sheet: shows where this session's changed files sit in their
 * modules and dependency tree, or lets the user opt a local repository in with one click.
 */
export function WhereItSitsPanel({
  sessionId,
  changedKey,
  past = false,
}: {
  sessionId: string;
  changedKey: string;
  /** The page shows an earlier moment. The map is of the whole session and would name later files. */
  past?: boolean;
}) {
  const api = useAppStore((s) => s.api);
  const open = useAppStore((s) => s.panel) === 'where';
  const closePanel = useAppStore((s) => s.closePanel);
  const rawOpen = useAppStore((s) => s.rawOpen);
  const [state, setState] = useState<
    { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; links: ExecutionLinks }
  >({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [widened, setWidened] = useState(false);
  const [allowingRepository, setAllowingRepository] = useState<string>();
  const [allowError, setAllowError] = useState<string>();
  const retry = useCallback(() => setAttempt((a) => a + 1), []);
  const allowRepository = useCallback(
    (root: string) => {
      if (!api) return;
      setAllowingRepository(root);
      setAllowError(undefined);
      api
        .allowProjectMapRepository(root)
        .then(() => {
          setAllowingRepository(undefined);
          setAttempt((a) => a + 1);
        })
        .catch((err) => {
          setAllowError(err instanceof Error ? err.message : String(err));
        });
    },
    [api],
  );

  const [refetches, setRefetches] = useState(0);
  const lastFetch = useRef(0);
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const seenKey = useRef(changedKey);

  useEffect(() => {
    if (changedKey === seenKey.current) return;
    seenKey.current = changedKey;
    if (!open || pending.current !== undefined) return;
    pending.current = setTimeout(
      () => {
        pending.current = undefined;
        setRefetches((n) => n + 1);
      },
      refetchDelay(lastFetch.current, Date.now()),
    );
  }, [changedKey, open]);

  useEffect(
    () => () => {
      if (pending.current !== undefined) clearTimeout(pending.current);
      pending.current = undefined;
    },
    [],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` and `refetches` are fetch triggers.
  useEffect(() => {
    if (!open || past || !api) return;
    const controller = new AbortController();
    lastFetch.current = Date.now();
    setState((current) => (current.kind === 'ready' ? current : { kind: 'loading' }));
    api
      .sessionLinks(sessionId, controller.signal)
      .then((links) => setState({ kind: 'ready', links }))
      .catch(() => {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      });
    return () => controller.abort();
  }, [open, past, api, sessionId, attempt, refetches]);

  const sheet = open ? (
    <StudioSheet
      ariaLabel="Project Map"
      title="Project Map"
      subtitle="Module boundaries & imports"
      wide
      testId="studio-sheet-where"
      escapeEnabled={rawOpen === undefined}
      onClose={closePanel}
    >
      <div className="where-sheet-scroll scroll-fade">
        {past && (
          <div className="where-empty">
            <p className="sheet-empty">
              The project map covers the whole session, so it is left out at an earlier moment.
            </p>
          </div>
        )}
        {!past && state.kind === 'loading' && (
          <Loading label="Loading project map" size="md" block />
        )}
        {!past && state.kind === 'error' && (
          <div className="where-empty">
            <p className="sheet-empty">Could not load the project map right now.</p>
            <button type="button" className="btn" onClick={retry}>
              Try again
            </button>
          </div>
        )}
        {!past && state.kind === 'ready' && (
          <WhereItSits
            links={state.links}
            widened={widened}
            onWiden={() => setWidened((w) => !w)}
            onRetry={retry}
            onAllowRepository={allowRepository}
            allowingRepository={allowingRepository}
            allowError={allowError}
          />
        )}
      </div>
    </StudioSheet>
  ) : null;
  return <SheetPresence>{sheet}</SheetPresence>;
}
