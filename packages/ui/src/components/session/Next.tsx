import { useMemo } from 'react';
import type { NextPages } from '../../App.tsx';
import { PageClient } from '../../api/pageClient.ts';
import { useAppStore } from '../../store/appStore.ts';
import { RawDrawer } from '../RawDrawer.tsx';
import { SettingsSheet } from '../SettingsSheet.tsx';
import { SessionsPage } from '../sessions/SessionsPage.tsx';
import { useFollowedSessions } from '../sessions/useSessions.ts';
import { AroundPages } from './parts.tsx';
import { SessionPage } from './SessionPage.tsx';

/**
 * Where the new page of a session and the new list stand until they take the place of today's.
 * Nothing in the program leads there. The address is written here and nowhere else, and only
 * `main.tsx` hands this file to the program: without that line the new pages and their styles are
 * not in the build.
 */
const HOME = '#/next';
const ADDRESS = /^#\/next(?:\/s\/([^/?&]+))?(?=[/?&]|$)/;

const to = (session?: string) => (session ? `${HOME}/s/${encodeURIComponent(session)}` : HOME);

/** A name that is not a whole one, such as a link that was cut off, is taken as it stands. */
function named(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function Page({ hash, now }: { hash: string; now: number }) {
  useFollowedSessions();
  const api = useAppStore((s) => s.api);
  const around = useMemo(() => {
    if (!api) return undefined;
    // Several requests can be refused at once, so a late refusal must not hit the client after it.
    const refused = () => {
      const { api: current, unauthorized } = useAppStore.getState();
      if (current === api) unauthorized();
    };
    return { client: new PageClient(api.authToken, refused), to };
  }, [api]);
  if (!around) return null;
  const session = ADDRESS.exec(hash)?.[1];
  return (
    <AroundPages value={around}>
      {session ? (
        <SessionPage key={session} id={named(session)} now={now} />
      ) : (
        <SessionsPage now={now} />
      )}
      <SettingsSheet now={now} canInspectCanvas={false} />
      <RawDrawer />
    </AroundPages>
  );
}

export const next: NextPages = { has: (hash) => ADDRESS.test(hash), Page };
