import { useAppStore } from '../store/appStore.ts';
import { BrandMark } from './Brand.tsx';
import { ConnectAgents } from './IngestStorage.tsx';
import { NAMES } from './names.ts';
import { Behind } from './session/Behind.tsx';
import { NoticeLine } from './session/NoticeLine.tsx';
import { say } from './session/parts.tsx';
import { Top } from './sessions/Top.tsx';
import { useList } from './sessions/useSessions.ts';

/** The page of the list before the first session: where one is started, and which agents are connected. */
export function FirstRun() {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const reading = say.reading(useList((s) => s.waiting));
  return (
    <div className="sp sp-shell is-first">
      <div className="sp-nav">
        <Top />
        <Behind />
      </div>
      <NoticeLine />
      <main className="sp-main sp-pane session-content" tabIndex={-1}>
        <div className="sp-begin first-run">
          <BrandMark size={34} decorative />
          <h1>{NAMES.noSessions}</h1>
          <p>{reading ?? 'Start one in Claude Code or Codex.'}</p>
          {!paired && (
            <>
              <ConnectAgents />
              <a className="sp-btn" href="#/explore">
                {NAMES.openProject}
              </a>
            </>
          )}
        </div>
      </main>
    </div>
  );
}
