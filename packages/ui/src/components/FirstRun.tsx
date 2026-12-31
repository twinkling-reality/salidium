import { LABELS } from '@salidium/core/facts';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { useAppStore } from '../store/appStore.ts';
import { BrandMark } from './Brand.tsx';
import { DOCS } from './Controls.tsx';
import { NAMES } from './names.ts';
import { Behind } from './session/Behind.tsx';
import { NoticeLine } from './session/NoticeLine.tsx';
import { CopyPress, say } from './session/parts.tsx';
import { Top } from './sessions/Top.tsx';
import { useList } from './sessions/useSessions.ts';

/** The page of the list before the first session: what will stand here, and how it comes to that. */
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
          <BrandMark size={30} decorative />
          <h1>{NAMES.noSessions}</h1>
          {reading && <p className="sp-note">{reading}</p>}
          <p>{say.begin()}</p>
          {!paired && (
            <>
              <p>{say.connect()}</p>
              <CopyPress text={buildSetupAgentPrompt('setup-first-run')} className="sp-act">
                {NAMES.copySetup}
              </CopyPress>
            </>
          )}
          <p className="sp-begin-more">
            {!paired && (
              <a className="sp-out" href="#/explore">
                {NAMES.openProject}
              </a>
            )}
            <a className="sp-out" href={DOCS} target="_blank" rel="noreferrer">
              {LABELS.documentation}
            </a>
          </p>
        </div>
      </main>
    </div>
  );
}
