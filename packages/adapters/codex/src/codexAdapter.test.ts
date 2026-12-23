import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codexAdapter, parseExtraCodexHomes } from './codexAdapter.ts';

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

  it('parses colon- and comma-separated SALIDIUM_EXTRA_CODEX_HOMES and trims whitespace', () => {
    expect(parseExtraCodexHomes(' /tmp/codex-a : /tmp/codex-b , , /tmp/codex-c ')).toEqual([
      '/tmp/codex-a',
      '/tmp/codex-b',
      '/tmp/codex-c',
    ]);
  });

  it('includes sessions, archived_sessions, and root path for each extra codex home (deduplicated)', () => {
    delete process.env.CODEX_HOME;
    process.env.SALIDIUM_EXTRA_CODEX_HOMES = '/tmp/sandbox-1:/tmp/sandbox-2, /tmp/sandbox-1 ';
    const roots = codexAdapter.sessionRoots('/Users/alice');
    expect(roots).toEqual([
      join('/Users/alice', '.codex', 'sessions'),
      join('/Users/alice', '.codex', 'archived_sessions'),
      join('/tmp/sandbox-1', 'sessions'),
      join('/tmp/sandbox-1', 'archived_sessions'),
      '/tmp/sandbox-1',
      join('/tmp/sandbox-2', 'sessions'),
      join('/tmp/sandbox-2', 'archived_sessions'),
      '/tmp/sandbox-2',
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
  });

  it('matches rollouts when SALIDIUM_EXTRA_CODEX_HOMES points directly at sessions or flat rollout directories without matching unrelated jsonl files', () => {
    const threadId = '12345678-1234-1234-1234-123456789abc';
    process.env.SALIDIUM_EXTRA_CODEX_HOMES = '/tmp/direct-sessions/:/tmp/flat-rollouts';

    expect(
      codexAdapter.matchSessionFile(
        `/tmp/direct-sessions/2026/10/02/rollout-2026-10-02T12-00-00-${threadId}.jsonl`,
      ),
    ).toEqual({
      sessionId: `codex:${threadId}`,
      providerSessionId: threadId,
    });
    expect(
      codexAdapter.matchSessionFile(
        `/tmp/flat-rollouts/rollout-2026-10-02T12-00-00-${threadId}.jsonl`,
      ),
    ).toEqual({
      sessionId: `codex:${threadId}`,
      providerSessionId: threadId,
    });

    // Rejects arbitrary unrelated .jsonl files inside configured extra homes and sibling prefix paths
    expect(codexAdapter.matchSessionFile('/tmp/flat-rollouts/history.jsonl')).toBeUndefined();
    expect(codexAdapter.matchSessionFile(`/tmp/flat-rollouts/${threadId}.jsonl`)).toBeUndefined();
    expect(
      codexAdapter.matchSessionFile(
        `/tmp/flat-rollouts-other/rollout-2026-10-02T12-00-00-${threadId}.jsonl`,
      ),
    ).toBeUndefined();
  });
});
