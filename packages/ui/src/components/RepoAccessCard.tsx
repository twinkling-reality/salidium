import { buildSetupAgentPrompt } from '../lib/agentPrompts.ts';
import { CLI } from '../lib/cli.ts';
import { useAppStore } from '../store/appStore.ts';
import { asSentence, Command, Press } from './panelParts.tsx';
import { CopyPress, Fold } from './session/parts.tsx';
import type { Allowing } from './WhereItSits.tsx';

/** A path as one shell word, so the command can be pasted as shown. */
export function shellWord(path: string): string {
  return /^[A-Za-z0-9_./~+-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

/** Asks for the permission to read one repository for the project map, and says what that means. */
export function RepoAccessCard({
  root,
  allow,
  allowing,
}: {
  root: string;
  allow?: (root: string) => void;
  /** It was pressed. With an error it can be pressed again. */
  allowing?: Allowing;
}) {
  const paired = useAppStore((s) => s.authRealm === 'companion-readonly');
  if (paired)
    return (
      <p>
        The project map is not allowed for this repository. That is decided on the computer that
        runs Salidium.
      </p>
    );
  const isAllowing = allowing !== undefined && allowing.error === undefined;
  const command = `${CLI} map allow ${shellWord(root)}`;
  return (
    <>
      <p>
        Allow Salidium to read this repository, to show which modules and files connect to these
        changes.
      </p>
      <ul className="sp-points">
        <li>
          It reads the committed files, and of those not committed yet only the ones that the
          session changed.
        </li>
        <li>It reads them on this computer, and only when a map is asked for.</li>
        <li>You can take it back at any time with one command.</li>
      </ul>
      {allow && (
        <Press off={isAllowing} act={() => allow(root)}>
          {isAllowing ? 'Allowing…' : 'Allow this repository'}
        </Press>
      )}
      {allowing?.error && <p role="alert">Not allowed. {asSentence(allowing.error)}</p>}
      <Fold className="sp-others" summary="Allow it in a terminal">
        <Command text={command} />
        <CopyPress
          className="sp-press"
          text={buildSetupAgentPrompt('repo-map-allow', { command, repoPath: root })}
        >
          Copy as a request for an agent
        </CopyPress>
        <p className="sp-label">To take it back:</p>
        <Command text={`${CLI} map revoke ${shellWord(root)}`} />
      </Fold>
    </>
  );
}
