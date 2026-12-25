import { type ComponentProps, useEffect, useMemo, useState } from 'react';
import type { NextPages } from '../App.tsx';
import { PageClient } from '../api/pageClient.ts';
import { useAppStore } from '../store/appStore.ts';
import { Explorer } from './explorer/Explorer.tsx';
import { isExplorer } from './explorer/place.ts';
import { RawDrawer } from './RawDrawer.tsx';
import { SettingsSheet } from './SettingsSheet.tsx';
import { AroundPages, type Notice, useEscape } from './session/parts.tsx';
import { SessionPage } from './session/SessionPage.tsx';
import { SessionsPage } from './sessions/SessionsPage.tsx';
import { useFollowedSessions } from './sessions/useSessions.ts';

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

const sessionIn = (hash: string) => {
  const session = ADDRESS.exec(hash)?.[1];
  return session && named(session);
};
const at = () => sessionIn(window.location.hash);

/** A word at the edge of the window after a press, with one press beside it. */
function Told({ notice, close }: { notice?: Notice; close: () => void }) {
  useEscape(notice !== undefined, close);
  return (
    <div className="sp-notice" role="status">
      {notice && (
        <>
          {notice.text}{' '}
          {notice.act && (
            <button
              type="button"
              onClick={() => {
                notice.act?.run();
                close();
              }}
            >
              {notice.act.label}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** The list, or the page of the session that the address names. What else stands in it goes. */
function Sessions({ hash, now, replace }: ComponentProps<NextPages['Page']>) {
  const session = sessionIn(hash);
  const address = to(session);
  useEffect(() => {
    if (hash !== address) replace(address);
  }, [hash, address, replace]);
  return session ? (
    <SessionPage key={session} id={session} now={now} />
  ) : (
    <SessionsPage now={now} />
  );
}

/** What stands around each of them. */
function Pages({ hash, now, replace }: ComponentProps<NextPages['Page']>) {
  useFollowedSessions();
  const api = useAppStore((s) => s.api);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  /** It stays for the page on which it came up, and goes with the next one. */
  const [notice, setNotice] = useState<Notice & { at: string }>();
  useEffect(() => {
    setNotice((last) => (last?.at === hash ? last : undefined));
  }, [hash]);
  const around = useMemo(() => {
    if (!api) return undefined;
    // Several requests can be refused at once, so a late refusal must not hit the client after it.
    const refused = () => {
      const { api: current, unauthorized } = useAppStore.getState();
      if (current === api) unauthorized();
    };
    const tell = (one: Notice) => setNotice({ ...one, at: window.location.hash });
    return { client: new PageClient(api.authToken, refused), to, at, tell };
  }, [api]);
  if (!around) return null;
  return (
    <AroundPages value={around}>
      {isExplorer(hash) && !paired ? (
        <Explorer now={now} />
      ) : (
        <Sessions hash={hash} now={now} replace={replace} />
      )}
      <SettingsSheet />
      <RawDrawer />
      <Told notice={notice} close={() => setNotice(undefined)} />
    </AroundPages>
  );
}

export const next: NextPages = { has: (hash) => ADDRESS.test(hash), Page: Pages };
