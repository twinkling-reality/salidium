import { CLI } from '../../lib/cli.ts';
import { useAppStore } from '../../store/appStore.ts';
import { NAMES } from '../names.ts';
import { say } from './parts.tsx';
import type { Failed } from './useSessionPage.ts';

function useBehind(failed: Failed['kind'] | undefined, paired: boolean): string | undefined {
  const connection = useAppStore((s) => s.listConnection);
  const list = useAppStore((s) => s.daemonError);
  if (failed === 'format') return say.outdated();
  const isLost = connection === 'reconnecting' || connection === 'closed';
  if (!isLost && !failed && !list) return undefined;
  const silent = failed ? failed === 'unreachable' : list?.unreachable;
  const why = isLost ? say.offline() : say.notDone('page', silent ? 'offline' : 'error');
  return silent ? `${why} ${say.restart(CLI, paired)}` : why;
}

/** Says that what is shown may be old, and what helps. Nothing while all is well. */
export function Behind({ failed }: { failed?: Failed['kind'] }) {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const behind = useBehind(failed, paired);
  if (!behind) return null;
  return (
    <div className="sp-lost" role="status">
      {behind}
      {failed === 'format' && (
        <button type="button" className="sp-press" onClick={() => window.location.reload()}>
          {NAMES.reload}
        </button>
      )}
    </div>
  );
}
