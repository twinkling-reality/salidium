import { describe, expect, it } from 'vitest';
import { activeExplanationCadence } from './explanationMode.ts';

describe('visible explanation mode', () => {
  it('takes the stored choice and applies the environment kill switch', () => {
    expect(activeExplanationCadence({ cadence: 'session', envOff: false })).toBe('session');
    expect(activeExplanationCadence({ cadence: 'turn', envOff: true })).toBe('off');
  });
});
