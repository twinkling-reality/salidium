import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalEvent, SessionSummary } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExplanationAttempt } from '../enrich/explainer.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionCoordinator } from './sessionCoordinator.ts';

const temporaryDirectories: string[] = [];

function turnStarted(sessionId: string): CanonicalEvent {
  return {
    kind: 'turn.started',
    id: `${sessionId}#turn:1:start`,
    sessionId,
    ts: '2026-08-18T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    turnId: 't1',
    prompt: 'Fix the refresh race',
  };
}

function generated(sessionId: string, basedOnSeq: number): ExplanationAttempt {
  return {
    status: 'generated',
    event: {
      kind: 'salidium.explanation',
      id: `${sessionId}#explanation:${basedOnSeq}`,
      sessionId,
      ts: '2026-08-18T00:00:01.000Z',
      tsSource: 'ingest',
      source: { provider: 'claude-code', channel: 'salidium' },
      basedOnSeq,
      model: 'test-model',
      what: { summary: 'The refresh race is fixed.', currently: null },
      why: { summary: 'Two paths overlapped.', lanes: [], chain: ['paths overlapped'] },
      how: {
        summary: 'One owner now refreshes.',
        root: 'SessionManager',
        steps: ['move ownership'],
      },
      approachChange: null,
    },
  };
}

afterEach(() => {
  for (const path of temporaryDirectories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('explanation runtime status', () => {
  it.each(['unavailable', 'failed'] as const)(
    'reports %s without calling it a different outcome',
    async (status) => {
      const path = mkdtempSync(join(tmpdir(), 'salidium-explanation-status-'));
      temporaryDirectories.push(path);
      const store = new SqliteStore(join(path, 'test.db'));
      const sessionId = `claude-code:${status}`;
      const summaries: SessionSummary[] = [];
      const coordinator = SessionCoordinator.load({
        sessionId,
        provider: 'claude-code',
        providerSessionId: status,
        store,
        listener: { onEvents: () => {}, onSummary: (summary) => summaries.push(summary) },
        options: {
          explain: true,
          cadence: 'turn',
          flushDelayMs: 10_000,
          explainSession: async () => ({ status }),
        },
      });
      coordinator.ingest([turnStarted(sessionId)]);
      coordinator.requestExplanation();
      expect(coordinator.summary.explanationStatus).toBe('generating');
      await new Promise((resolve) => setImmediate(resolve));
      expect(coordinator.summary.explanationStatus).toBe(status);
      coordinator.close();
      store.close();
      expect(summaries.at(-1)?.explanationStatus).toBe(status);
    },
  );

  it('reports disabled without invoking an explainer or claiming failure', () => {
    const path = mkdtempSync(join(tmpdir(), 'salidium-explanation-off-'));
    temporaryDirectories.push(path);
    const store = new SqliteStore(join(path, 'test.db'));
    const sessionId = 'claude-code:disabled';
    let calls = 0;
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'disabled',
      store,
      listener: { onEvents: () => {}, onSummary: () => {} },
      options: {
        explain: false,
        explainSession: async () => {
          calls += 1;
          return { status: 'failed' };
        },
      },
    });
    coordinator.ingest([turnStarted(sessionId)]);
    coordinator.requestExplanation();
    expect(calls).toBe(0);
    expect(coordinator.summary.explanationStatus).toBe('disabled');
    expect(coordinator.summary).not.toHaveProperty('explainFailed');
    coordinator.close();
    store.close();
  });

  it('keeps an outcome that arrives after its events were already flushed', async () => {
    const path = mkdtempSync(join(tmpdir(), 'salidium-explanation-persist-'));
    temporaryDirectories.push(path);
    const store = new SqliteStore(join(path, 'test.db'));
    const sessionId = 'claude-code:persist';
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'persist',
      store,
      listener: { onEvents: () => {}, onSummary: () => {} },
      options: {
        explain: true,
        cadence: 'turn',
        flushDelayMs: 10_000,
        explainSession: async () => ({ status: 'unavailable' }),
      },
    });
    coordinator.ingest([turnStarted(sessionId)]);
    coordinator.flush();
    expect(store.getSession(sessionId)?.explanationStatus).toBeUndefined();
    coordinator.requestExplanation();
    await new Promise((resolve) => setImmediate(resolve));
    expect(coordinator.summary.explanationStatus).toBe('unavailable');
    coordinator.flush();
    expect(store.getSession(sessionId)?.explanationStatus).toBe('unavailable');
    coordinator.close();
    store.close();
  });

  it('reports a hosted explainer as unavailable for OpenCode before any attempt', () => {
    const path = mkdtempSync(join(tmpdir(), 'salidium-explanation-opencode-'));
    temporaryDirectories.push(path);
    const store = new SqliteStore(join(path, 'test.db'));
    const sessionId = 'salidium/opencode:live';
    let calls = 0;
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'salidium/opencode',
      providerSessionId: 'live',
      store,
      listener: { onEvents: () => {}, onSummary: () => {} },
      options: {
        cadence: 'session',
        flushDelayMs: 10_000,
        explainerChoice: () => ({ backend: 'codex', model: null }),
        explainSession: async () => {
          calls += 1;
          return { status: 'failed' };
        },
      },
    });
    coordinator.ingest([turnStarted(sessionId)]);
    expect(calls).toBe(0);
    expect(coordinator.summary.explanationStatus).toBe('unavailable');
    coordinator.flush();
    expect(store.getSession(sessionId)?.explanationStatus).toBeUndefined();
    coordinator.close();
    store.close();
  });

  it('does not treat a local explainer as a refusal for OpenCode', () => {
    const path = mkdtempSync(join(tmpdir(), 'salidium-explanation-ollama-'));
    temporaryDirectories.push(path);
    const store = new SqliteStore(join(path, 'test.db'));
    const sessionId = 'salidium/opencode:local';
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'salidium/opencode',
      providerSessionId: 'local',
      store,
      listener: { onEvents: () => {}, onSummary: () => {} },
      options: {
        cadence: 'session',
        flushDelayMs: 10_000,
        explainerChoice: () => ({ backend: 'ollama', model: 'local:1b' }),
      },
    });
    coordinator.ingest([turnStarted(sessionId)]);
    expect(coordinator.summary.explanationStatus).toBeUndefined();
    coordinator.close();
    store.close();
  });

  it('reports generated after accepting the validated explanation event', async () => {
    const path = mkdtempSync(join(tmpdir(), 'salidium-explanation-generated-'));
    temporaryDirectories.push(path);
    const store = new SqliteStore(join(path, 'test.db'));
    const sessionId = 'claude-code:generated';
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'generated',
      store,
      listener: { onEvents: () => {}, onSummary: () => {} },
      options: {
        explain: true,
        cadence: 'turn',
        flushDelayMs: 10_000,
        explainSession: async (state) => generated(sessionId, state.latestSeq),
      },
    });
    coordinator.ingest([turnStarted(sessionId)]);
    coordinator.requestExplanation();
    await new Promise((resolve) => setImmediate(resolve));
    expect(coordinator.summary.explanationStatus).toBe('generated');
    expect(coordinator.state.explained?.model).toBe('test-model');
    coordinator.close();
    store.close();
  });

  it('explains a turn that ends while an earlier one is being explained', async () => {
    const path = mkdtempSync(join(tmpdir(), 'salidium-explanation-overlap-'));
    temporaryDirectories.push(path);
    const store = new SqliteStore(join(path, 'test.db'));
    const sessionId = 'claude-code:overlap';
    const waiting: Array<() => void> = [];
    const turns: number[] = [];
    const coordinator = SessionCoordinator.load({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'overlap',
      store,
      listener: { onEvents: () => {}, onSummary: () => {} },
      options: {
        explain: true,
        cadence: 'turn',
        flushDelayMs: 10_000,
        explainSince: '2026-01-01T00:00:00.000Z',
        now: () => Date.parse('2026-08-18T00:05:00.000Z'),
        explainSession: (state) => {
          turns.push(state.turns.length);
          const { latestSeq } = state;
          return new Promise((resolve) => {
            waiting.push(() => resolve(generated(sessionId, latestSeq)));
          });
        },
      },
    });
    const turn = (n: number): CanonicalEvent[] => {
      const start = turnStarted(sessionId);
      const at = (second: number) => `2026-08-18T00:0${n}:0${second}.000Z`;
      return [
        {
          ...start,
          id: `${sessionId}#turn:${n}:start`,
          turnId: `t${n}`,
          ts: at(0),
          prompt: `Request ${n}`,
        } as CanonicalEvent,
        {
          ...start,
          id: `${sessionId}#turn:${n}:end`,
          turnId: `t${n}`,
          ts: at(1),
          kind: 'turn.ended',
          outcome: 'completed',
        } as CanonicalEvent,
      ];
    };
    const settled = () => new Promise((resolve) => setImmediate(resolve));
    coordinator.ingest(turn(1));
    coordinator.ingest(turn(2));
    coordinator.ingest(turn(3));
    expect(turns).toEqual([1]);
    waiting.shift()?.();
    await settled();
    // One more for all that ended meanwhile, and none after that.
    expect(turns).toEqual([1, 3]);
    waiting.shift()?.();
    await settled();
    expect(turns).toEqual([1, 3]);
    coordinator.close();
    store.close();
  });
});
