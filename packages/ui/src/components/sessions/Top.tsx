import { LABELS } from '@salidium/core/facts';
import { useAppStore } from '../../store/appStore.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { useAround } from '../session/parts.tsx';

/**
 * What stands over the rows on every page: the name of the program where the Mac window has its
 * three buttons, and Settings. `fold` takes the list away, where something else stands beside it.
 */
export function Top({ fold }: { fold?: () => void }) {
  const { to } = useAround();
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const toggleSettings = useAppStore((s) => s.toggleSettings);
  return (
    <header className="sp-top sp-bar">
      <a className="sp-logo" href={to()}>
        Salidium
      </a>
      {paired && (
        <span
          className="companion-realm-badge"
          data-testid="companion-realm-badge"
          title={LABELS.readOnly}
        >
          {NAMES.readOnly}
        </span>
      )}
      <button
        type="button"
        className="sp-icon"
        aria-label={NAMES.settings}
        title={NAMES.settings}
        onClick={() => toggleSettings('appearance')}
      >
        <Icon name="settings" />
      </button>
      {fold && (
        <button
          type="button"
          className="sp-icon"
          aria-label={NAMES.hideList}
          title={NAMES.hideList}
          onClick={fold}
        >
          <Icon name="panel" />
        </button>
      )}
    </header>
  );
}
