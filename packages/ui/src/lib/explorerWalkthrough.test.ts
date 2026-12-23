import { expect, it } from 'vitest';
import { needsWalkthrough } from './explorerWalkthrough.ts';

it('asks for a walkthrough once in Guided mode, also when it comes back empty', () => {
  expect(needsWalkthrough('guided', null)).toBe(true);
  expect(needsWalkthrough('guided', { view: { steps: [] } })).toBe(false);
  expect(needsWalkthrough('explore', null)).toBe(false);
});
