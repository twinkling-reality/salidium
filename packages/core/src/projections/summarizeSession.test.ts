import { SessionSummarySchema } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { summarizeSession } from './summarizeSession.ts';

describe('the title of a session that got none', () => {
  const titled = (...prompts: string[]) => {
    const state = createInitialState({
      sessionId: 'codex:s1',
      provider: 'codex',
      providerSessionId: 's1',
      cwd: '/repo',
    });
    const at = '2026-05-01T12:00:00.000Z';
    for (const [index, prompt] of prompts.entries())
      applyEvent(state, {
        id: `e${index}`,
        seq: index,
        sessionId: state.sessionId,
        ts: at,
        tsSource: 'provider',
        source: { provider: 'codex', channel: 'transcript' },
        kind: 'turn.started',
        turnId: `t${index}`,
        prompt,
      });
    return summarizeSession(state, Date.parse(at)).title;
  };

  it.each(['[image]', '[audio]', '[Image #1]\n[image]', '[Image #1] [Image #2]'])(
    'is the first request with words, not %s',
    (attached) => {
      expect(titled(attached, 'Add a dark mode switch')).toBe('Add a dark mode switch');
      expect(titled('Move the menu', attached)).toBe('Move the menu');
      expect(titled(attached)).toBe(attached.split('\n')[0]);
    },
  );
});

describe('summarizeSession trust summary', () => {
  it('groups repeated review items into distinct warningGroups and prefers specific warnings', () => {
    const state = createInitialState({
      sessionId: 'claude-code:s1',
      provider: 'claude-code',
      providerSessionId: 's1',
      cwd: '/repo',
    });
    state.counters.filesChanged = 2;
    state.files['/repo/a.ts'] = {
      path: '/repo/a.ts',
      changeCount: 1,
      linesAdded: 10,
      linesRemoved: 2,
      kinds: ['update'],
      firstChangedAt: '2026-05-01T12:00:00.000Z',
      lastChangedAt: '2026-05-01T12:00:00.000Z',
      lastChangeSeq: 3,
      lastCallId: 'c1',
      turnIds: ['t1'],
    };
    for (let i = 0; i < 6; i++) {
      state.review.push({
        id: `rm-${i}`,
        rule: 'destructive:rm-rf',
        severity: 'medium',
        label: 'Recursive force delete',
        summary: 'Recursive force delete: rm -rf tmp',
        refs: [`call-${i}`],
        createdSeq: 10 + i,
        createdAt: '2026-05-01T12:01:00.000Z',
        epistemic: 'observed',
      });
    }
    state.review.push({
      id: 'unver-1',
      rule: 'changes-unverified',
      severity: 'medium',
      label: 'Edited after last verification',
      summary: '1 file edited with no passing check',
      refs: ['c1'],
      createdSeq: 20,
      createdAt: '2026-05-01T12:02:00.000Z',
      epistemic: 'observed',
    });

    const summary = summarizeSession(state, Date.parse('2026-05-01T12:05:00.000Z'));
    expect(summary.counts.reviewOpen).toBe(7);
    expect(summary.trust).toEqual({
      state: 'unchecked',
      warningGroups: 2,
      highestSeverity: 'medium',
      topWarning: 'Recursive force delete',
      topWarningCount: 6,
    });
  });

  it('says that the line counts are floors once a change gave none', () => {
    const state = createInitialState({
      sessionId: 'claude-code:s1',
      provider: 'claude-code',
      providerSessionId: 's1',
      cwd: '/repo',
    });
    state.latestSeq = 4;
    state.counters.linesAdded = 12;
    expect(summarizeSession(state).counts).not.toHaveProperty('linesUnknown');
    state.counters.linesUnknown = true;
    const { counts } = SessionSummarySchema.parse(summarizeSession(state));
    expect(counts).toMatchObject({ linesAdded: 12, linesUnknown: true });
  });

  it('marks session verified only when a full-scope code-covering pass follows all edits', () => {
    const state = createInitialState({
      sessionId: 'claude-code:s2',
      provider: 'claude-code',
      providerSessionId: 's2',
      cwd: '/repo',
    });
    state.counters.filesChanged = 1;
    state.files['/repo/a.ts'] = {
      path: '/repo/a.ts',
      changeCount: 1,
      linesAdded: 5,
      linesRemoved: 1,
      kinds: ['update'],
      firstChangedAt: '2026-05-01T12:00:00.000Z',
      lastChangedAt: '2026-05-01T12:00:00.000Z',
      lastChangeSeq: 3,
      lastCallId: 'c1',
      turnIds: ['t1'],
    };
    state.verifications.push({
      id: 'v1',
      callId: 'call-v1',
      at: '2026-05-01T12:01:00.000Z',
      seq: 5,
      command: 'pnpm test',
      method: 'test',
      outcome: 'pass',
      scope: 'full',
      exit: { code: 0, observation: 'explicit' },
      outcomeEpistemic: 'observed',
      caveats: [],
      stale: false,
    });

    const summary = summarizeSession(state, Date.parse('2026-05-01T12:05:00.000Z'));
    expect(summary.trust?.state).toBe('verified');
    expect(summary.trust?.warningGroups).toBe(0);
    expect(summary.lastVerification?.method).toBe('test');
    expect(summary.lastVerification?.scope).toBe('full');
  });

  it('marks lint-only or failed checks accurately and read-only when no files changed', () => {
    const readOnlyState = createInitialState({
      sessionId: 'claude-code:s3',
      provider: 'claude-code',
      providerSessionId: 's3',
      cwd: '/repo',
    });
    expect(summarizeSession(readOnlyState).trust?.state).toBe('read-only');

    const failedState = createInitialState({
      sessionId: 'claude-code:s4',
      provider: 'claude-code',
      providerSessionId: 's4',
      cwd: '/repo',
    });
    failedState.verifications.push({
      id: 'v-fail',
      callId: 'call-fail',
      at: '2026-05-01T12:01:00.000Z',
      seq: 5,
      command: 'pnpm test',
      method: 'test',
      outcome: 'fail',
      scope: 'full',
      exit: { code: 1, observation: 'explicit' },
      outcomeEpistemic: 'observed',
      caveats: [],
      stale: false,
    });
    expect(summarizeSession(failedState).trust?.state).toBe('failed');
  });
});
