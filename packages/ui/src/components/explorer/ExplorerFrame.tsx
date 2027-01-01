import { useEffect, useState } from 'react';
import { singleKeyMayAct } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import { addressOf } from '../session/parts.tsx';
import { SessionsBeside } from '../sessions/SessionsPage.tsx';
import { hasRoom, Unfold, useNarrow } from '../Unfold.tsx';
import '../../styles/explorer.css';
import { ExplorerPage } from './ExplorerPage.tsx';

/** The code of a project in the same frame as a session, with the same list beside it. */
export function ExplorerFrame({ now }: { now: number }) {
  const token = useAppStore((s) => s.api?.authToken);
  const toggle = useAppStore((s) => s.toggleSidebar);
  const isNarrow = useNarrow();
  const [repo, setRepo] = useState('');
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || !['l', '['].includes(event.key) || !singleKeyMayAct(event)) return;
      event.preventDefault();
      if (hasRoom()) toggle();
      else window.location.hash = addressOf();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toggle]);
  if (!token) return null;
  const back = <Unfold />;
  return (
    <div className="sp sp-shell">
      <button
        type="button"
        className="sp-skip"
        onClick={() => document.querySelector<HTMLElement>('.ex-main')?.focus()}
      >
        Skip To Project
      </button>
      <SessionsBeside repo={repo} now={now} />
      {!isNarrow && back}
      <ExplorerPage token={token} now={now} narrow={isNarrow} back={back} onProject={setRepo} />
    </div>
  );
}
