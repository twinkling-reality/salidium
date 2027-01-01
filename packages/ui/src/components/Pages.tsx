import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PageClient } from '../api/pageClient.ts';
import { useAppStore } from '../store/appStore.ts';
import { useSetup } from '../store/setupStore.ts';
import { Explorer } from './explorer/Explorer.tsx';
import { isExplorer } from './explorer/place.ts';
import { RawRecord } from './RawRecord.tsx';
import { SettingsPanel } from './SettingsPanel.tsx';
import { Noticed } from './session/NoticeLine.tsx';
import { AroundPages, addressOf, type Notice } from './session/parts.tsx';
import { SessionPage } from './session/SessionPage.tsx';
import { SessionsPage } from './sessions/SessionsPage.tsx';
import { useFollowedSessions } from './sessions/useSessions.ts';

/** The address of the page of a session, and without one that of the list. */
const PAGE = /^#\/s\/([^/?&]+)/;
/** Addresses that open a part of Settings over the list. */
const STORAGE = /^#\/(storage|operations)(?=[/?&]|$)/;

/** A name that is not a whole one, such as a link that was cut off, is taken as it stands. */
function named(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

const sessionIn = (hash: string) => {
  const session = PAGE.exec(hash)?.[1];
  return session && named(session);
};
const at = () => sessionIn(window.location.hash);

interface Address {
  hash: string;
  /** Puts another address in its place, without a step in the history of the browser. */
  replace(hash: string): void;
}

/** The list, or the page of the session that the address names. What else stands in it goes. */
function Sessions({ hash, now, replace }: Address & { now: number }) {
  const openIngest = useAppStore((s) => s.openIngest);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const session = sessionIn(hash);
  const address = addressOf(session);
  useEffect(() => {
    const part = STORAGE.exec(hash)?.[1];
    if (part && !paired) openIngest(part === 'storage' ? 'storage' : 'operations');
    if (hash !== address) replace(address);
  }, [hash, address, replace, openIngest, paired]);
  return session ? (
    <SessionPage key={session} id={session} now={now} />
  ) : (
    <SessionsPage now={now} />
  );
}

/** The program behind the gate: what the address names, with Settings and the raw record over it. */
export function Pages({ hash, now, replace }: Address & { now: number }) {
  useFollowedSessions();
  const api = useAppStore((s) => s.api);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const session = sessionIn(hash);
  const previousSession = useRef(session);
  useLayoutEffect(() => {
    if (previousSession.current === session) return;
    previousSession.current = session;
    if (useAppStore.getState().panel === 'where') useAppStore.getState().closePanel();
  }, [session]);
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
    return { client: new PageClient(api.authToken, refused), to: addressOf, at, tell };
  }, [api]);
  const setup = useSetup((s) => s.open);
  const noticed = useMemo(() => ({ notice, close: () => setNotice(undefined) }), [notice]);
  if (!around) return null;
  return (
    <AroundPages value={around}>
      <div className="sp-under" inert={setup !== undefined}>
        <Noticed value={noticed}>
          {isExplorer(hash) && !paired ? (
            <Explorer now={now} />
          ) : (
            <Sessions hash={hash} now={now} replace={replace} />
          )}
        </Noticed>
        <SettingsPanel />
        <RawRecord />
      </div>
      {setup && <setup.View facts={setup.facts} />}
      {/* The same words for those who hear them. A line that comes in with its words is not read out everywhere. */}
      <p className="sr-only" role="status">
        {notice?.text}
      </p>
    </AroundPages>
  );
}
