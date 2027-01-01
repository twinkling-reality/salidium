import { Activity, useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { getAuthRealm, readTokenFromHash, resolveToken } from './api/client.ts';
import { Gate } from './components/Gate.tsx';
import { Pages } from './components/Pages.tsx';
import { modalIsOpen } from './lib/shortcuts.ts';
import { useAppStore } from './store/appStore.ts';
import { lookForSetup, useSetup } from './store/setupStore.ts';
import { THEME_KEY } from './store/storagePreferences.ts';

/** The time of now, renewed twice a minute, so that what depends on it stays true. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}

/** The address, once a key in it was taken out, and a way to put another in its place. */
function useAddress(): [hash: string, replace: (hash: string) => void] {
  const setToken = useAppStore((s) => s.setToken);
  const [hash, setHash] = useState(() => window.location.hash);
  // Before any page looks at the address, because a page writes its own and the key would be lost.
  useLayoutEffect(() => {
    const read = () => {
      // On the way from one page to another the connection stays, unless a key came along.
      const token = useAppStore.getState().api ? readTokenFromHash() : resolveToken();
      if (token) setToken(token, getAuthRealm());
      setHash(window.location.hash);
    };
    read();
    // The terminal may hand over the key to a tab that is open already.
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, [setToken]);
  const replace = useCallback((to: string) => {
    history.replaceState(null, '', `${window.location.pathname}${to}`);
    setHash(to);
  }, []);
  return [hash, replace];
}

export function App() {
  const api = useAppStore((s) => s.api);
  const setToken = useAppStore((s) => s.setToken);
  const authRejected = useAppStore((s) => s.authRejected);
  const takeSavedKey = useAppStore((s) => s.takeSavedKey);
  const syncStoredTheme = useAppStore((s) => s.syncStoredTheme);
  const loadExplainer = useAppStore((s) => s.loadExplainer);
  const loadCollection = useAppStore((s) => s.loadCollection);
  const isOwner = useAppStore((s) => s.authRealm === 'owner');
  // A paired device has nothing to set up, and is not asked.
  const isKnown = useSetup((s) => s.isKnown) || !isOwner;
  const [hash, replace] = useAddress();
  const now = useNow();

  useEffect(() => {
    if (!api) return;
    loadExplainer();
    loadCollection();
  }, [api, loadExplainer, loadCollection]);

  useEffect(() => {
    if (api && isOwner) void lookForSetup(api);
  }, [api, isOwner]);

  // What another tab chose for the look of the program counts here too.
  useEffect(() => {
    const onStorage = ({ key }: StorageEvent) => {
      if (key === THEME_KEY) syncStoredTheme();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [syncStoredTheme]);

  // The same with a new key, which one tab gets after a restart. A tab that rested meanwhile may have
  // heard nothing of it, so it looks once more when it is seen again.
  useEffect(() => {
    const onSeen = () => {
      if (document.visibilityState === 'visible') takeSavedKey();
    };
    window.addEventListener('storage', takeSavedKey);
    document.addEventListener('visibilitychange', onSeen);
    return () => {
      window.removeEventListener('storage', takeSavedKey);
      document.removeEventListener('visibilitychange', onSeen);
    };
  }, [takeSavedKey]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { key, metaKey, ctrlKey, altKey, shiftKey } = event;
      if (key !== ',' || !(metaKey || ctrlKey) || altKey || shiftKey) return;
      event.preventDefault();
      // Settings are modal themselves, and these keys close them again, whatever they show.
      if (modalIsOpen('[data-testid^="settings-"]')) return;
      const { settingsOpen, closeSettings, openSettings } = useAppStore.getState();
      if (settingsOpen) closeSettings();
      else openSettings('appearance');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const isWaiting = !api || authRejected !== false;
  return (
    <>
      {api && isKnown && (
        // While the gate asks for a new key, the pages rest behind it with all that is open in them.
        <Activity mode={isWaiting ? 'hidden' : 'visible'}>
          <Pages hash={hash} now={now} replace={replace} />
        </Activity>
      )}
      {isWaiting && <Gate authRejected={authRejected} onToken={setToken} />}
    </>
  );
}
