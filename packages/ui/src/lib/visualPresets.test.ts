import { describe, expect, it } from 'vitest';
import {
  canvasStyleToOverrideVars,
  DEFAULT_CANVAS_STYLE_CONFIG,
  hasCustomCanvasLayout,
  hasCustomCanvasPalette,
  resetCanvasPalette,
} from './visualPresets.ts';

describe('visualPresets override decoupling', () => {
  it('emits zero inline overrides when config matches defaults so global theme and density win', () => {
    expect(hasCustomCanvasPalette(DEFAULT_CANVAS_STYLE_CONFIG)).toBe(false);
    expect(hasCustomCanvasLayout(DEFAULT_CANVAS_STYLE_CONFIG)).toBe(false);
    expect(canvasStyleToOverrideVars(DEFAULT_CANVAS_STYLE_CONFIG)).toEqual({});
  });

  it('emits only modified layout tokens without injecting hardcoded light palette colors', () => {
    const vars = canvasStyleToOverrideVars({
      ...DEFAULT_CANVAS_STYLE_CONFIG,
      cornerRadiusPx: 20,
      cardBlurPx: 14,
    });
    expect(vars['--custom-radius']).toBe('20px');
    expect(vars['--custom-card-blur']).toBe('14px');
    expect(vars['--custom-canvas-bg']).toBeUndefined();
    expect(vars['--custom-text-color']).toBeUndefined();
    expect(vars['--custom-padding']).toBeUndefined();
  });

  it('emits palette overrides when a color field changes and clears only palette on resetCanvasPalette', () => {
    const custom = {
      ...DEFAULT_CANVAS_STYLE_CONFIG,
      cardBgColor: '#1b2230',
      connectorStyle: 'straight' as const,
      cornerRadiusPx: 16,
    };
    expect(hasCustomCanvasPalette(custom)).toBe(true);
    const vars = canvasStyleToOverrideVars(custom);
    expect(vars['--custom-card-bg']).toBeDefined();
    expect(vars['--custom-radius']).toBe('16px');

    const cleaned = resetCanvasPalette(custom);
    expect(hasCustomCanvasPalette(cleaned)).toBe(false);
    expect(cleaned.connectorStyle).toBe('straight');
    expect(cleaned.cornerRadiusPx).toBe(16);
  });
});
