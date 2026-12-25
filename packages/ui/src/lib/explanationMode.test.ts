import { describe, expect, it } from 'vitest';
import { activeExplanationCadence, EXPLANATION_MODE_COPY } from './explanationMode.ts';

describe('visible explanation mode', () => {
  it('names the stored choice and applies the environment kill switch', () => {
    expect(EXPLANATION_MODE_COPY.turn.label).toBe('Each reply');
    expect(activeExplanationCadence({ cadence: 'session', envOff: false })).toBe('session');
    expect(activeExplanationCadence({ cadence: 'turn', envOff: true })).toBe('off');
    expect(EXPLANATION_MODE_COPY.off).toEqual({ label: 'Local only', detail: 'No model calls' });
  });
});
