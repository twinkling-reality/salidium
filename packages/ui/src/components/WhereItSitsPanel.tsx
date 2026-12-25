import { LABELS } from '@salidium/core/facts';
import type { ExecutionLinks } from '@salidium/project-map';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/appStore.ts';
import { Loading } from './Loading.tsx';
import { Panel, PanelPresence } from './Panel.tsx';
import { type Allowing, refetchDelay, WhereItSits } from './WhereItSits.tsx';

/** The project map of a session. A closed one asks for nothing and keeps what it had. */
export function WhereItSitsPanel({
  sessionId,
  changedKey,
}: {
  sessionId: string;
  changedKey: string;
}) {
  const api = useAppStore((s) => s.api);
  const open = useAppStore((s) => s.panel) === 'where';
  const closePanel = useAppStore((s) => s.closePanel);
  const [state, setState] = useState<
    { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; links: ExecutionLinks }
  >({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [allowing, setAllowing] = useState<Allowing>();
  const again = useCallback(() => setAttempt((a) => a + 1), []);
  const allow = (root: string) => {
    if (!api) return;
    setAllowing({ root });
    api.allowProjectMapRepository(root).then(
      () => {
        setAllowing(undefined);
        again();
      },
      (error) =>
        setAllowing({ root, error: error instanceof Error ? error.message : String(error) }),
    );
  };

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
    if (!open || !api) return;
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
  }, [open, api, sessionId, attempt, refetches]);

  const panel = open ? (
    <Panel
      title={LABELS.map}
      testId="project-map"
      views={
        <p className="sp-note">
          Where the changed files belong, what they import and what imports them.
        </p>
      }
      onClose={closePanel}
    >
      {state.kind === 'loading' && <Loading label="Loading the project map" size="md" block />}
      {state.kind === 'error' && (
        <section role="alert">
          <p>The project map was not loaded.</p>
          <button type="button" className="sp-btn" onClick={again}>
            Try again
          </button>
        </section>
      )}
      {state.kind === 'ready' && (
        <WhereItSits links={state.links} again={again} allow={allow} allowing={allowing} />
      )}
    </Panel>
  ) : null;
  return <PanelPresence>{panel}</PanelPresence>;
}
