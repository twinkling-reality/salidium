import { LABELS } from '@salidium/core/facts';
import { CLI } from '../lib/cli.ts';
import { type LiveError, useAppStore } from '../store/appStore.ts';
import { NAMES } from './names.ts';
import { asSentence, Presses } from './panelParts.tsx';
import { say } from './session/parts.tsx';

const TITLES: Record<LiveError['kind'], string> = {
  'not-found': 'Salidium has no session at this address',
  unreachable: 'Salidium cannot be reached',
  failed: 'This session could not be loaded',
};

/** Why no session stands here, and what one can do. */
export function SessionError({
  error,
  onRetry,
  onBack,
}: {
  error: LiveError;
  onRetry: () => void;
  onBack: () => void;
}) {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  return (
    <div className="sp-says" role="alert">
      <p className="sp-request">{TITLES[error.kind]}</p>
      <p>
        {error.kind === 'not-found'
          ? 'It may have been deleted, or another installation of Salidium recorded it. The list shows every session that is here.'
          : error.kind === 'unreachable'
            ? say.restart(CLI, paired)
            : asSentence(error.message)}
      </p>
      <Presses>
        <button type="button" className="sp-btn" onClick={onRetry}>
          {NAMES.tryAgain}
        </button>
        {error.kind === 'not-found' && (
          <button type="button" className="sp-btn" onClick={onBack}>
            {LABELS.sessions}
          </button>
        )}
      </Presses>
    </div>
  );
}
