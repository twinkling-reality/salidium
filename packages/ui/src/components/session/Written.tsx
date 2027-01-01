import type { SessionPage } from '@salidium/protocol';
import { useState } from 'react';
import { useAppStore } from '../../store/appStore.ts';
import { storageGet, storageSet } from '../../store/storagePreferences.ts';
import { NAMES } from '../names.ts';

/** That somebody saw where explanations are turned on. */
const OFFERED = 'salidium.explanations.offered';

/**
 * The offer of a drawing where explanations are off. Once it was followed no page makes it again, and
 * none makes it while the agent works or waits for the person.
 */
export function NoneWritten({ page }: { page: SessionPage }) {
  const openSettings = useAppStore((s) => s.openSettings);
  const [isOffered] = useState(() => storageGet(OFFERED) !== null);
  const isOver = page.state !== 'waits' && page.state !== 'works';
  if (isOffered || !isOver || page.written.state !== 'off') return null;
  return (
    <p className="sp-unwritten">
      <button
        type="button"
        className="sp-btn"
        onClick={() => {
          storageSet(OFFERED, 'yes');
          openSettings('models');
        }}
      >
        {NAMES.turnOnExplanations}
      </button>
    </p>
  );
}
