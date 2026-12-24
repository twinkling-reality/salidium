import type { SessionView } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { stillFailingMethods } from './EvidenceSheet.tsx';

const run = (callId: string, method: string, outcome: string, at = callId) => ({
  id: callId,
  callId,
  method,
  outcome,
  at,
  scope: 'full',
});

describe('a check that is still failing', () => {
  it('is named by what it is, not by the first word of its text', () => {
    const view = {
      left: {
        items: [
          { source: 'verification', status: 'failing', text: '4/12 tests failed', refs: ['c1'] },
          { source: 'plan', status: 'pending', text: 'Write docs', refs: [] },
        ],
      },
      verified: { runs: [run('c2', 'lint', 'pass'), run('c1', 'test', 'fail')] },
    } as unknown as SessionView;
    expect(stillFailingMethods(view)).toEqual(['test']);
  });
});
