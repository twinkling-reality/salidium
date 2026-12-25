import { LABELS } from '@salidium/core/facts';
import type { SessionSummary } from '@salidium/protocol';
import { useCallback } from 'react';
import { flushSync } from 'react-dom';
import { useAppStore } from '../../store/appStore.ts';
import { notDone, say, useAround } from '../session/parts.tsx';
import { rowIn, useList } from './useSessions.ts';

const press = (id: string, away: boolean | undefined) =>
  useList.setState(({ pressed: { [id]: _, ...others } }) => ({
    pressed: away === undefined ? others : { ...others, [id]: away },
  }));

/** The list has it from now on, also when the stream brings it later than the answer. */
function keep(id: string, away: boolean): void {
  useAppStore.setState(({ sessions }) => {
    const session = sessions[id];
    if (!session || (session.away !== undefined) === away) return {};
    const at = away ? new Date().toISOString() : undefined;
    return { sessions: { ...sessions, [id]: { ...session, away: at } } };
  });
}

/**
 * Archives a session, or restores it. The list shows it at once, with the way back beside it. When
 * the daemon refuses, the session stands where it stood, and a line says why. Undefined: this
 * device may only read.
 */
export function usePutAway():
  | ((session: SessionSummary, title: string, away: boolean) => void)
  | undefined {
  const { client, tell } = useAround();
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const putAway = useCallback(
    (session: SessionSummary, title: string, away: boolean) => {
      const { id } = session;
      press(id, away);
      if (away)
        tell({
          text: say.putAway(title.replace(/\.$/, '')),
          act: {
            label: LABELS.takeBack,
            run: () => {
              flushSync(() => putAway(session, title, false));
              const list = document.querySelector('.sp-list');
              if (list) rowIn(list, id)?.querySelector('a')?.focus();
            },
          },
        });
      client.putAway(id, away).then(
        () => {
          keep(id, away);
          press(id, undefined);
        },
        (error) => {
          press(id, undefined);
          tell({ text: notDone(away ? 'archive' : 'restore', error) });
        },
      );
    },
    [client, tell],
  );
  return paired ? undefined : putAway;
}
