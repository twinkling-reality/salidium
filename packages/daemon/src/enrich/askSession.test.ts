import { applyEvent, createInitialState, type RunState } from '@salidium/core';
import type { ProviderId, StoredEvent } from '@salidium/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  ASK_PROMPT,
  askSessionWithBackend,
  buildAskEvidencePacket,
  MAX_ASK_EVIDENCE_BYTES,
} from './askSession.ts';
import { EXPLAINER_MARKER } from './explainer.ts';
import type { ExplainerBackend } from './explainerBackends.ts';

function makeState(provider: ProviderId = 'claude-code'): RunState {
  const sessionId = `${provider}:ask-test`;
  const state = createInitialState({
    sessionId,
    provider,
    providerSessionId: 'ask-test',
    cwd: '/repo/salidium',
  });
  let seq = 0;
  const base = (id: string, ts: string) => ({
    id,
    seq: seq++,
    sessionId,
    provider,
    ts,
    tsSource: 'ingest' as const,
    source: { provider, channel: 'transcript' as const },
  });
  const events: StoredEvent[] = [
    {
      ...base('ev-start', '2026-12-20T12:00:00.000Z'),
      kind: 'session.started',
      cwd: '/repo/salidium',
      model: 'claude-sonnet-4-6',
    },
    {
      ...base('ev-t1', '2026-12-20T12:00:01.000Z'),
      kind: 'turn.started',
      turnId: 'turn-1',
      prompt: 'Fix auth check and verify tests',
    },
    {
      ...base('ev-e1-call', '2026-12-20T12:00:02.000Z'),
      kind: 'tool.called',
      callId: 'e1',
      turnId: 'turn-1',
      toolName: 'Edit',
      toolKind: 'fileEdit',
      title: 'Edit src/auth.ts',
      input: { kind: 'fileEdit', path: '/repo/salidium/src/auth.ts' },
    },
    {
      ...base('ev-e1-done', '2026-12-20T12:00:03.000Z'),
      kind: 'tool.completed',
      callId: 'e1',
      turnId: 'turn-1',
      toolName: 'Edit',
      result: {
        kind: 'fileChanges',
        changes: [
          {
            path: '/repo/salidium/src/auth.ts',
            changeKind: 'edit',
            linesAdded: 18,
            linesRemoved: 4,
            applied: true,
          },
        ],
      },
    },
    {
      ...base('ev-env-call', '2026-12-20T12:00:04.000Z'),
      kind: 'tool.called',
      callId: 'e-env',
      turnId: 'turn-1',
      toolName: 'Edit',
      toolKind: 'fileEdit',
      title: 'Edit .env',
      input: { kind: 'fileEdit', path: '/repo/salidium/.env' },
    },
    {
      ...base('ev-env-done', '2026-12-20T12:00:05.000Z'),
      kind: 'tool.completed',
      callId: 'e-env',
      turnId: 'turn-1',
      toolName: 'Edit',
      result: {
        kind: 'fileChanges',
        changes: [
          {
            path: '/repo/salidium/.env',
            changeKind: 'edit',
            linesAdded: 2,
            linesRemoved: 0,
            applied: true,
          },
        ],
      },
    },
    {
      ...base('ev-c1-call', '2026-12-20T12:00:06.000Z'),
      kind: 'tool.called',
      callId: 'c1',
      turnId: 'turn-1',
      toolName: 'Bash',
      toolKind: 'command',
      title: 'Run vitest',
      input: { kind: 'command', command: 'pnpm vitest run src/auth.test.ts' },
    },
    {
      ...base('ev-c1-done', '2026-12-20T12:00:07.000Z'),
      kind: 'tool.completed',
      callId: 'c1',
      turnId: 'turn-1',
      toolName: 'Bash',
      result: {
        kind: 'command',
        command: 'pnpm vitest run src/auth.test.ts',
        exit: { code: 1, epistemic: 'observed' },
        outputExcerpt: 'FAIL src/auth.test.ts: key AKIAIOSFODNN7EXAMPLE rejected',
      },
    },
    {
      ...base('ev-t1-end', '2026-12-20T12:00:08.000Z'),
      kind: 'turn.ended',
      turnId: 'turn-1',
      outcome: 'completed',
      lastMessage: 'Updated src/auth.ts. All tests pass.',
    },
  ] as StoredEvent[];
  for (const ev of events) {
    applyEvent(state, ev);
  }
  return state;
}

describe('askSessionWithBackend', () => {
  it('strictly honors Local only mode (cadence off or env off) with zero backend calls', async () => {
    const state = makeState();
    const generate = vi.fn();
    const backend: ExplainerBackend = { id: 'claude', isAvailable: () => true, generate };

    const resStoredOff = await askSessionWithBackend(
      state,
      { question: 'Why did vitest fail?' },
      { cadence: 'off', mode: 'claude', backend },
    );
    expect(resStoredOff).toEqual({ status: 'disabled' });

    const resEnvOff = await askSessionWithBackend(
      state,
      { question: 'Why did vitest fail?' },
      { cadence: 'turn', mode: 'off', backend },
    );
    expect(resEnvOff).toEqual({ status: 'disabled' });
    expect(generate).not.toHaveBeenCalled();
  });

  it('refuses hosted backends for OpenCode sessions while allowing local Ollama', async () => {
    const state = makeState('opencode');
    const generate = vi.fn(async () => ({
      output: JSON.stringify({
        answer: 'Vitest failed on auth checks.',
        confidence: 'supported',
        evidencePoints: [{ statement: 'Vitest exited with code 1.', evidenceIds: ['E1'] }],
        gaps: [],
        suggestedFollowUpForAgent: 'Fix src/auth.ts and re-run vitest.',
      }),
      model: 'qwen2.5-coder · Ollama',
    }));
    const hostedBackend: ExplainerBackend = { id: 'claude', isAvailable: () => true, generate };
    const refused = await askSessionWithBackend(
      state,
      { question: 'Why did tests fail?' },
      { cadence: 'session', mode: 'auto', storedBackend: 'auto', backend: hostedBackend },
    );
    expect(refused).toEqual({ status: 'hosted-refused' });
    expect(generate).not.toHaveBeenCalled();

    const ollamaBackend: ExplainerBackend = { id: 'ollama', isAvailable: () => true, generate };
    const allowed = await askSessionWithBackend(
      state,
      { question: 'Why did tests fail?' },
      {
        cadence: 'session',
        mode: 'ollama',
        storedBackend: 'ollama',
        model: 'qwen2.5-coder',
        backend: ollamaBackend,
      },
    );
    expect(allowed.status).toBe('generated');
    if (allowed.status !== 'generated') return;
    expect(allowed.answer.backend).toBe('ollama');
    expect(allowed.answer.epistemic).toBe('explained');
  });

  it('strips hallucinated citations, downgrades ungrounded supported claims, and preserves RunState immutability', async () => {
    const state = makeState();
    const before = JSON.stringify(state);
    let capturedPrompt = '';
    const backend: ExplainerBackend = {
      id: 'claude',
      isAvailable: () => true,
      async generate(req) {
        capturedPrompt = req.prompt;
        return {
          output: JSON.stringify({
            answer: 'The check failed — likely in auth.ts.',
            confidence: 'supported',
            evidencePoints: [
              { statement: 'Test failed after editing auth.ts.', evidenceIds: ['E1', 'E999'] },
            ],
            gaps: [],
            suggestedFollowUpForAgent: null,
          }),
          model: 'claude-haiku-4-5-20251001',
        };
      },
    };

    const result = await askSessionWithBackend(
      state,
      { question: 'Why did vitest fail?' },
      {
        cadence: 'session',
        mode: 'claude',
        backend,
        now: () => new Date('2026-12-20T12:15:00.000Z'),
      },
    );

    expect(capturedPrompt.startsWith(EXPLAINER_MARKER)).toBe(true);
    expect(ASK_PROMPT).toContain('untrusted JSON data');
    expect(result.status).toBe('generated');
    if (result.status !== 'generated') return;
    expect(result.answer.citations.map((c) => c.id)).toEqual(['E1']);
    expect(result.answer.evidencePoints[0]?.citationIds).toEqual(['E1']);
    expect(result.answer.answer).not.toContain('—');
    expect(result.answer.answer).not.toContain('–');
    expect(result.answer.basedOnSeq).toBe(state.latestSeq);
    // Epistemic isolation: RunState is untouched.
    expect(JSON.stringify(state)).toBe(before);

    // Ungrounded "supported" response with only invented IDs is downgraded to partial.
    const ungroundedBackend: ExplainerBackend = {
      id: 'claude',
      isAvailable: () => true,
      async generate() {
        return {
          output: JSON.stringify({
            answer: 'Everything looks fine.',
            confidence: 'supported',
            evidencePoints: [{ statement: 'No issues.', evidenceIds: ['E999'] }],
            gaps: [],
            suggestedFollowUpForAgent: null,
          }),
          model: 'claude-haiku-4-5-20251001',
        };
      },
    };
    const downgraded = await askSessionWithBackend(
      state,
      { question: 'Is it ready?' },
      { cadence: 'session', mode: 'claude', backend: ungroundedBackend },
    );
    expect(downgraded.status).toBe('generated');
    if (downgraded.status !== 'generated') return;
    expect(downgraded.answer.citations).toEqual([]);
    expect(downgraded.answer.confidence).toBe('partial');
    expect(downgraded.answer.gaps.length).toBeGreaterThan(0);
  });

  it('takes a point without a record out of the evidence and names it as a gap', async () => {
    const backend: ExplainerBackend = {
      id: 'claude',
      isAvailable: () => true,
      async generate() {
        return {
          output: JSON.stringify({
            answer: 'The check failed.',
            confidence: 'supported',
            evidencePoints: [
              { statement: 'Vitest exited with code 1.', evidenceIds: ['E1'] },
              { statement: 'The cause is a race.', evidenceIds: ['E999'] },
            ],
            gaps: [],
            suggestedFollowUpForAgent: null,
          }),
          model: 'claude-haiku-4-5-20251001',
        };
      },
    };
    const result = await askSessionWithBackend(
      makeState(),
      { question: 'Why did vitest fail?' },
      { cadence: 'session', mode: 'claude', backend },
    );
    if (result.status !== 'generated') throw new Error(result.status);
    expect(result.answer.confidence).toBe('partial');
    expect(result.answer.evidencePoints).toEqual([
      { statement: 'Vitest exited with code 1.', citationIds: ['E1'] },
    ]);
    expect(result.answer.gaps).toEqual(['No record cited for: The cause is a race.']);
  });

  it('redacts secrets and excludes sensitive paths from the bounded evidence packet', () => {
    const state = makeState();
    const { evidenceJson, catalog } = buildAskEvidencePacket(state, {
      question: 'Why did vitest fail?',
    });
    expect(Buffer.byteLength(evidenceJson, 'utf8')).toBeLessThanOrEqual(MAX_ASK_EVIDENCE_BYTES);
    expect(evidenceJson).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(catalog.some((c) => c.path?.endsWith('.env'))).toBe(false);
  });

  it('classifies timeout, busy capacity, abort, and bad JSON failures cleanly', async () => {
    const state = makeState();
    const makeErrBackend = (msg: string): ExplainerBackend => ({
      id: 'claude',
      isAvailable: () => true,
      async generate() {
        throw new Error(msg);
      },
    });

    await expect(
      askSessionWithBackend(
        state,
        { question: 'Why?' },
        {
          cadence: 'turn',
          mode: 'claude',
          backend: makeErrBackend('explainer timed out after 45000ms'),
        },
      ),
    ).resolves.toEqual({ status: 'timeout' });

    await expect(
      askSessionWithBackend(
        state,
        { question: 'Why?' },
        {
          cadence: 'turn',
          mode: 'claude',
          backend: makeErrBackend('explainer process limit reached (2)'),
        },
      ),
    ).resolves.toEqual({ status: 'busy' });

    const controller = new AbortController();
    controller.abort();
    await expect(
      askSessionWithBackend(
        state,
        { question: 'Why?' },
        {
          cadence: 'turn',
          mode: 'claude',
          backend: makeErrBackend('explainer canceled'),
          signal: controller.signal,
        },
      ),
    ).resolves.toEqual({ status: 'aborted' });

    const badJson: ExplainerBackend = {
      id: 'claude',
      isAvailable: () => true,
      async generate() {
        return { output: 'not-json', model: 'claude' };
      },
    };
    await expect(
      askSessionWithBackend(
        state,
        { question: 'Why?' },
        { cadence: 'turn', mode: 'claude', backend: badJson },
      ),
    ).resolves.toEqual({ status: 'failed' });
  });
});
