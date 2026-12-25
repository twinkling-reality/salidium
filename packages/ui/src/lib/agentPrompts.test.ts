import { describe, expect, it } from 'vitest';
import { buildSetupAgentPrompt } from './agentPrompts.ts';

describe('prompts about the local workspace', () => {
  it('gives commands that work after npx salidium', () => {
    for (const kind of [
      'repo-map-allow',
      'connect-gate',
      'setup-first-run',
      'service-install',
      'storage-cleanup',
      'explorer-restart',
    ] as const) {
      const commands = /```bash\n([\s\S]*?)```/.exec(buildSetupAgentPrompt(kind))?.[1]?.trim();
      for (const line of commands?.split('\n') ?? ['none'])
        expect(line, kind).toMatch(/^npx salidium [a-z]/);
    }
  });

  it('builds paste-ready setup and maintenance prompts', () => {
    const restart = buildSetupAgentPrompt('explorer-restart');
    expect(restart).toContain('npx salidium restart --no-open');
    const cleanup = buildSetupAgentPrompt('storage-cleanup', { storageSize: '14.00 GB' });
    expect(cleanup).toContain('14.00 GB');
    expect(cleanup).toContain('salidium storage compact');
    const allow = buildSetupAgentPrompt('repo-map-allow', {
      command: 'salidium map allow /Users/dev/app',
    });
    expect(allow).toContain('salidium map allow /Users/dev/app');
  });

  it('never ask an agent for the access token', () => {
    for (const kind of ['connect-gate', 'explorer-restart'] as const)
      expect(buildSetupAgentPrompt(kind)).not.toMatch(/with token|#token/i);
  });
});
