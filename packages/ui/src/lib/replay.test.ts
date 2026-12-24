import { createInitialState } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { projectReplay } from './replay.ts';

describe('a session rewound to the middle of its work', () => {
  it('is at work there, however long ago that was', () => {
    const state = createInitialState({
      sessionId: 's',
      provider: 'claude-code',
      providerSessionId: 's',
      cwd: '/repo',
    });
    state.status = 'working';
    state.startedAt = '2026-01-05T10:00:00.000Z';
    state.lastEventAt = '2026-01-05T10:04:00.000Z';
    const months = Date.parse('2026-06-01T00:00:00.000Z');
    expect(projectReplay(state, months).strip.status).toBe('working');
  });
});
