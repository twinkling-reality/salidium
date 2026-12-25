import { CLI } from './cli.ts';

export type SetupPromptKind =
  | 'explorer-restart'
  | 'repo-map-allow'
  | 'connect-gate'
  | 'setup-first-run'
  | 'service-install'
  | 'storage-cleanup';

/**
 * Builds short, paste-ready prompts so users can ask their coding agent to run local Salidium setup,
 * permission, restart, or storage maintenance commands instead of typing them manually.
 */
export function buildSetupAgentPrompt(
  kind: SetupPromptKind,
  context?: { command?: string; repoPath?: string; storageSize?: string },
): string {
  switch (kind) {
    case 'explorer-restart': {
      const cmd = context?.command ?? `${CLI} restart --no-open`;
      return [
        'Restart the local Salidium daemon from this workspace so the Explorer API routes are loaded:',
        '',
        '```bash',
        cmd,
        '```',
        '',
        'Confirm the daemon restarts cleanly and report its local URL.',
      ].join('\n');
    }
    case 'repo-map-allow': {
      const cmd = context?.command ?? `${CLI} map allow ${context?.repoPath ?? '.'}`;
      return [
        'Allow Salidium to map committed Git history (read-only) for this repository:',
        '',
        '```bash',
        cmd,
        '```',
        '',
        'Confirm the repository was allowed and report any errors.',
      ].join('\n');
    }
    case 'connect-gate': {
      const cmd = context?.command ?? `${CLI} open`;
      return [
        'Open or reconnect my local Salidium workspace by running:',
        '',
        '```bash',
        cmd,
        '```',
        '',
        'If the browser does not open, tell me so. Do not print or read the access token.',
      ].join('\n');
    }
    case 'setup-first-run': {
      return [
        'Check my local Salidium setup and connect hooks for installed coding agents:',
        '',
        '```bash',
        `${CLI} doctor`,
        `${CLI} install-hooks`,
        '```',
        '',
        'Report which agents are connected and confirm local collection is active.',
      ].join('\n');
    }
    case 'service-install': {
      return [
        'Install Salidium as a background login service on this Mac:',
        '',
        '```bash',
        `${CLI} service install`,
        '```',
        '',
        'Confirm the login service and menu-bar control are active.',
      ].join('\n');
    }
    case 'storage-cleanup': {
      const sizeNote = context?.storageSize ? ` (currently ${context.storageSize})` : '';
      return [
        `Inspect and compact Salidium's local storage${sizeNote}:`,
        '',
        '```bash',
        `${CLI} storage composition`,
        `${CLI} storage compact`,
        '```',
        '',
        'Summarize what is using the most space and how much disk space was reclaimed.',
      ].join('\n');
    }
  }
}
