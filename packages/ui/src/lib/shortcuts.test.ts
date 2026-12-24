import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/appStore.ts';
import { modalIsOpen, singleKeyMayAct } from './shortcuts.ts';

class FakeElement {
  isContentEditable = false;
  readonly field: boolean;
  constructor(field = false) {
    this.field = field;
  }
  matches() {
    return this.field;
  }
}
const press = (target: FakeElement, keys: Partial<KeyboardEvent> = {}) =>
  ({ metaKey: false, ctrlKey: false, altKey: false, target, ...keys }) as unknown as KeyboardEvent;
/** A page whose modal surfaces are open (false) or on their way out (true). */
const page = (...leaving: boolean[]) => {
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('document', {
    querySelectorAll: () => leaving.map((out) => ({ closest: () => (out ? {} : null) })),
  });
};

describe('a shortcut that is one bare key', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    useAppStore.setState({ singleKeyShortcuts: true });
  });

  it('acts on the page and not with a modifier or in a field', () => {
    page();
    expect(singleKeyMayAct(press(new FakeElement()))).toBe(true);
    expect(singleKeyMayAct(press(new FakeElement(), { metaKey: true }))).toBe(false);
    expect(singleKeyMayAct(press(new FakeElement(true)))).toBe(false);
  });

  it('does nothing behind an open modal surface, and works again while that one fades out', () => {
    page(false);
    expect(modalIsOpen()).toBe(true);
    expect(singleKeyMayAct(press(new FakeElement()))).toBe(false);
    page(true);
    expect(modalIsOpen()).toBe(false);
    expect(singleKeyMayAct(press(new FakeElement()))).toBe(true);
  });

  it('does nothing once the reader has turned them off', () => {
    page();
    useAppStore.setState({ singleKeyShortcuts: false });
    expect(singleKeyMayAct(press(new FakeElement()))).toBe(false);
  });
});
