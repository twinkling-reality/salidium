import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CODEX_EXTRA_HOMES_ENV, codexAdapter, codexHomes } from './codexAdapter.ts';

describe('codexAdapter sessionRoots and SALIDIUM_EXTRA_CODEX_HOMES', () => {
  const originalCodexHome = process.env.CODEX_HOME;
  const originalExtraHomes = process.env.SALIDIUM_EXTRA_CODEX_HOMES;

  afterEach(() => {
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalExtraHomes === undefined) delete process.env.SALIDIUM_EXTRA_CODEX_HOMES;
    else process.env.SALIDIUM_EXTRA_CODEX_HOMES = originalExtraHomes;
  });

  it('returns the default sessions and archived_sessions directories when no extra homes are set', () => {
    delete process.env.CODEX_HOME;
    delete process.env.SALIDIUM_EXTRA_CODEX_HOMES;
    expect(codexAdapter.sessionRoots('/Users/alice')).toEqual([
      join('/Users/alice', '.codex', 'sessions'),
      join('/Users/alice', '.codex', 'archived_sessions'),
    ]);
  });

  it('takes an empty CODEX_HOME for none, as Codex does', () => {
    expect(codexHomes('/Users/alice', { CODEX_HOME: '' })).toEqual([
      join('/Users/alice', '.codex'),
    ]);
  });

  it('includes default home first and deduplicates colon-separated extra codex homes', () => {
    expect(
      codexHomes('/Users/alice', {
        [CODEX_EXTRA_HOMES_ENV]: '/tmp/codex-a:/tmp/codex-b:/tmp/codex-a',
      }),
    ).toEqual([join('/Users/alice', '.codex'), '/tmp/codex-a', '/tmp/codex-b']);
  });

  it('includes sessions and archived_sessions for each extra codex home', () => {
    delete process.env.CODEX_HOME;
    process.env.SALIDIUM_EXTRA_CODEX_HOMES = '/tmp/sandbox-1:/tmp/sandbox-2:/tmp/sandbox-1';
    const roots = codexAdapter.sessionRoots('/Users/alice');
    expect(roots).toEqual([
      join('/Users/alice', '.codex', 'sessions'),
      join('/Users/alice', '.codex', 'archived_sessions'),
      join('/tmp/sandbox-1', 'sessions'),
      join('/tmp/sandbox-1', 'archived_sessions'),
      join('/tmp/sandbox-2', 'sessions'),
      join('/tmp/sandbox-2', 'archived_sessions'),
    ]);
  });

  it('matches rollout session files under default and extra codex homes', () => {
    const threadId = '12345678-1234-1234-1234-123456789abc';
    const match = codexAdapter.matchSessionFile(
      `/tmp/sandbox-1/sessions/2026/10/02/rollout-2026-10-02T12-00-00-${threadId}.jsonl`,
    );
    expect(match).toEqual({
      sessionId: `codex:${threadId}`,
      providerSessionId: threadId,
    });
    expect(codexAdapter.matchSessionFile('/tmp/sandbox-1/history.jsonl')).toBeUndefined();
  });
});
