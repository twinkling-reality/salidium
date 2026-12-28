import { LABELS } from '@salidium/core/facts';
import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { useAppStore } from '../store/appStore.ts';
import { DOCS } from './Controls.tsx';
import { Bar } from './session/Bar.tsx';
import { More } from './session/More.tsx';
import { CopyPress, say } from './session/parts.tsx';
import { useList } from './sessions/useSessions.ts';

/** The page of the list before the first session: what will stand here, and how it comes to that. */
export function FirstRun() {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  const reading = say.reading(useList((s) => s.waiting));
  return (
    <div className="sp sp-index-shell first-run">
      <Bar showBrand>
        <More />
      </Bar>
      <main className="sp-main sp-list session-content" tabIndex={-1}>
        <div className="sp-begin">
          <h1 className="sp-request">{LABELS.noSessions}</h1>
          {reading && <p className="sp-note">{reading}</p>}
          <p>{say.begin()}</p>
          {!paired && (
            <>
              <p>{say.connect()}</p>
              <CopyPress text={buildSetupAgentPrompt('setup-first-run')}>
                {LABELS.copySetup}
              </CopyPress>
            </>
          )}
          <p>
            <a className="sp-out" href={DOCS} target="_blank" rel="noreferrer">
              {LABELS.documentation}
            </a>
          </p>
        </div>
      </main>
    </div>
  );
}
