import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The module as a window loads it that finds these things kept. */
async function opened(kept: Map<string, string>) {
  vi.resetModules();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => kept.set(key, value),
  });
  return import('./pageMemory.ts');
}

const kept = new Map<string, string>();
beforeEach(() => {
  kept.clear();
  return () => vi.unstubAllGlobals();
});

describe('what the browser keeps of the new pages', () => {
  it('keeps that the help and the explained words were closed', async () => {
    const { usePageMemory } = await opened(kept);
    expect(usePageMemory.getState()).toMatchObject({ helpClosed: false, wordsOff: false });
    usePageMemory.getState().closeHelp();
    usePageMemory.getState().switchWordsOff();
    const again = await opened(kept);
    expect(again.usePageMemory.getState()).toMatchObject({ helpClosed: true, wordsOff: true });
  });

  it('explains a word in the first session with it, and six at once', async () => {
    const { usePageMemory, wordsToExplain } = await opened(kept);
    const used = ['commit', 'branch', 'type', 'lint', 'mock', 'cache', 'hook', 'seed'];
    const first = wordsToExplain('a', used, usePageMemory.getState().explained);
    expect(first).toEqual(used.slice(0, 6));
    usePageMemory.getState().explain('a', first);
    const { explained } = usePageMemory.getState();
    expect(wordsToExplain('a', used, explained)).toEqual(first);
    expect(wordsToExplain('b', used, explained)).toEqual(['hook', 'seed']);
  });

  it('keeps what another window explained meanwhile', async () => {
    const one = await opened(kept);
    const two = await opened(kept);
    one.usePageMemory.getState().explain('a', ['commit']);
    two.usePageMemory.getState().explain('b', ['commit', 'branch']);
    expect(two.usePageMemory.getState().explained).toEqual({ commit: 'a', branch: 'b' });
  });

  it('begins anew when what is kept cannot be read', async () => {
    kept.set('salidium.page.explained', '{"commit": 3, "branch": "a"');
    const { usePageMemory } = await opened(kept);
    expect(usePageMemory.getState().explained).toEqual({});
  });
});
