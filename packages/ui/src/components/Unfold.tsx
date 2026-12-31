import { LABELS } from '@salidium/core/facts';
import { useMedia } from '../lib/useMedia.ts';
import { useAppStore } from '../store/appStore.ts';
import { Icon } from './Icon.tsx';
import { NAMES } from './names.ts';
import { useAround } from './session/parts.tsx';

/** From this width on the list has room beside a page. Below the second one the record lies over it. */
const ROOM = '(min-width: 1100px)';
const NARROW = '(max-width: 899px)';

export const hasRoom = () => window.matchMedia(ROOM).matches;
export const useNarrow = () => useMedia(NARROW);

/** On a paired device: it can read, and change nothing. */
export const ReadOnly = () => (
  <span
    className="companion-realm-badge"
    data-testid="companion-realm-badge"
    title={LABELS.readOnly}
  >
    {NAMES.readOnly}
  </span>
);

/** The list says it over its rows. A page says it where no list stands beside it. */
export function ReadOnlyHere() {
  const isPaired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const isOpen = useAppStore((s) => s.sidebarOpen);
  const isRoomy = useMedia(ROOM);
  return isPaired && !(isRoomy && isOpen) ? <ReadOnly /> : null;
}

/** The press that brings the list back. Where the list has no room it is a page of its own. */
export function Unfold() {
  const { to } = useAround();
  const isRoomy = useMedia(ROOM);
  const isOpen = useAppStore((s) => s.sidebarOpen);
  const toggle = useAppStore((s) => s.toggleSidebar);
  const same = {
    className: 'sp-icon sp-unfold',
    'aria-label': NAMES.showList,
    title: NAMES.showList,
  };
  if (!isRoomy)
    return (
      <a {...same} href={to()}>
        <Icon name="panel" />
      </a>
    );
  if (isOpen) return null;
  return (
    <button {...same} type="button" onClick={toggle}>
      <Icon name="panel" />
    </button>
  );
}
