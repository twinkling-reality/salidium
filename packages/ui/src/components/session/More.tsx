import { copiedForAgent, copiedRecord, LABELS } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { copyText } from '../../lib/copy.ts';
import { downloadSessionExport } from '../../lib/sessionExport.ts';
import { SETTINGS_KEY } from '../../lib/shortcuts.ts';
import { useAppStore } from '../../store/appStore.ts';
import { useResolvedPolarity } from '../AppearanceSettings.tsx';
import { DOCS, useDismiss } from '../Controls.tsx';
import { DeleteSessionDialog } from '../DeleteSessionDialog.tsx';
import { openExplorer } from '../explorer/place.ts';
import { ByHand, notDone, say, useAround, useEscape } from './parts.tsx';

/** The address of the page on which an item was chosen last, until the next page comes. */
let leftAt: string | undefined;

/** What is needed now and then. Without a page it holds what works in the whole program. */
export function More({
  id,
  page,
  title,
  leave = () => {},
}: {
  id?: string;
  page?: SessionPage;
  title?: string;
  /** Goes on to another session, once this one is deleted. */
  leave?: () => void;
}) {
  const { client, tell } = useAround();
  const api = useAppStore((s) => s.api);
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const isDark = useResolvedPolarity(useAppStore((s) => s.theme)) === 'dark';
  const isDarkThere = useResolvedPolarity('system') === 'dark';
  const setTheme = useAppStore((s) => s.setTheme);
  const keys = useAppStore((s) => s.singleKeyShortcuts);
  const setKeys = useAppStore((s) => s.setSingleKeyShortcuts);
  const isListOpen = useAppStore((s) => s.sidebarOpen);
  const toggleList = useAppStore((s) => s.toggleSidebar);
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  const openPanel = useAppStore((s) => s.openPanel);
  const openRaw = useAppStore((s) => s.openRaw);
  const entries = useAppStore((s) => (id ? s.sessions[id]?.latestSeq : undefined));
  const folder = useAppStore((s) => (id ? s.sessions[id]?.repoRoot : undefined)) ?? page?.cwd;

  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [byHand, setByHand] = useState<string>();
  const [deleting, setDeleting] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const root = useDismiss(
    open,
    useCallback(() => setOpen(false), []),
  );
  useEscape(byHand !== undefined, () => {
    setByHand(undefined);
    button.current?.focus();
  });
  // An item can lead to a page that has no More. Whoever comes back from there stands at it again.
  useEffect(() => {
    const isBack = leftAt === window.location.hash;
    leftAt = undefined;
    if (isBack) button.current?.focus({ preventScroll: true });
  }, []);
  // The question whether to delete stands over the whole window, and so it would over the gate.
  useLayoutEffect(() => () => setDeleting(false), []);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async (text: string) => {
    const done = (await copyText(text)) === 'copied';
    setCopied(done);
    setByHand(done ? undefined : text);
  };
  const copyForAgent = async (of: SessionPage) => {
    const last = of.turns.at(-1);
    const turns = last ? [await client.whole(of.id, last)] : [];
    await copy(copiedForAgent(say, { ...of, turns }));
  };
  const save = async (of: SessionPage) => {
    const { id, program, cwd, model } = of;
    downloadSessionExport(
      { id, provider: program, title: title ?? cwd, cwd, ...(model ? { model } : {}) },
      await client.view(id),
    );
  };
  const newestRecord = async (session: string) => {
    if (!api) return;
    // The list holds the newest sessions only, and not one that was found by a search.
    const seq = entries ?? (await api.snapshot(session)).seq;
    const [newest] = await api.events(session, seq - 1, seq, 1);
    if (newest) openRaw(session, newest.id);
  };
  const item = (
    label: ReactNode,
    run: () => unknown,
    { className, on }: { className?: string; on?: boolean } = {},
  ) => (
    <button
      type="button"
      // What is on or off says so. The others only act.
      {...(on === undefined
        ? { role: 'menuitem' }
        : { role: 'menuitemcheckbox', 'aria-checked': on })}
      className={className}
      onClick={() => {
        setOpen(false);
        // The item goes. What it opens gives the keyboard back to where it was then.
        button.current?.focus();
        leftAt = window.location.hash;
        void Promise.resolve(run()).catch((error) => tell({ text: notDone('part', error) }));
      }}
    >
      {label}
      {on && <i aria-hidden="true">✓</i>}
    </button>
  );
  return (
    <div className="sp-more-of" ref={root}>
      <button
        ref={button}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
      >
        <span aria-live="polite">{copied ? LABELS.copied : LABELS.more}</span>
      </button>
      {open && (
        <div className="sp-menu pop-panel" role="menu" aria-label={LABELS.more}>
          {page && (
            <>
              {page.files.sum.files > 0 && item(LABELS.map, () => openPanel('where'))}
              {item(LABELS.copyForAgent, () => copyForAgent(page))}
              {item(LABELS.copyRecord, () => copy(copiedRecord(say, page)))}
              {item(LABELS.raw, () => newestRecord(page.id))}
              {item(LABELS.save, () => save(page))}
              <hr />
            </>
          )}
          {item(isDark ? LABELS.light : LABELS.dark, () =>
            // The side that the computer shows is not fixed: the page follows the computer again.
            setTheme(isDark !== isDarkThere ? 'system' : isDark ? 'light' : 'dark'),
          )}
          {id &&
            item(isListOpen ? LABELS.hideList : LABELS.showList, toggleList, {
              className: 'sp-wide-only',
            })}
          {item(LABELS.keys, () => setKeys(!keys), { on: keys })}
          {!paired && item(LABELS.explorer, () => openExplorer(folder))}
          {item(
            <>
              {LABELS.settings} <kbd>{SETTINGS_KEY}</kbd>
            </>,
            () => toggleSettings(),
          )}
          <a role="menuitem" href={DOCS} target="_blank" rel="noreferrer">
            {LABELS.documentation}
          </a>
          {page && !paired && (
            <>
              <hr />
              {item(LABELS.delete, () => setDeleting(true))}
            </>
          )}
        </div>
      )}
      {byHand !== undefined && <ByHand text={byHand} />}
      {id && (
        <DeleteSessionDialog
          open={deleting}
          onClose={() => setDeleting(false)}
          sessionId={id}
          openerRef={button}
          onDeleted={leave}
        />
      )}
    </div>
  );
}
