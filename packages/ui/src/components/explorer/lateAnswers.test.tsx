/** What the Explorer does with an answer that fails, or that comes when the question is an old one. */
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExplorerClient, ExplorerSearchHitDto } from '../../api/explorerClient.ts';
import { ExplorerClient as Client } from '../../api/explorerClient.ts';
import { mountWithMiniDom } from '../../testing/miniDom.ts';
import { Compare } from './Compare.tsx';
import { DiagnosticsPanel } from './DiagnosticsPanel.tsx';
import { Search } from './Search.tsx';
import { type Project, useProject } from './useProject.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const [A, B] = ['a'.repeat(16), 'b'.repeat(16)];
const repoOf = (repoId: string, displayName: string) => ({
  repoId,
  displayName,
  commit: 'a'.repeat(40),
  dirty: false,
  trustZone: 'personal' as const,
  ndaLock: false,
});
const overviewOf = (word: string) => {
  const loc = { path: `src/${word}/index.ts`, startLine: 1, endLine: 2 };
  const metrics = { fanIn: 0, fanOut: 0, exportedSymbols: 1, openSoundnessSites: 0 };
  const part = { id: `sub:${word}`, label: `src/${word}`, filePaths: [loc.path], primaryLoc: loc };
  return { subsystems: [{ ...part, metrics }], edges: [] };
};

/** Tells an element what a person did in it. React hears this of no element that is no real one. */
async function tell(element: object | undefined, name: string, target: object, more = {}) {
  const key = Object.keys(element ?? {}).find((one) => one.startsWith('__reactProps$')) ?? '';
  const props = (element as Record<string, Record<string, (event: object) => void>>)[key];
  await act(async () => {
    props?.[name]?.({ target, preventDefault: () => undefined, ...more });
  });
}

/** An answer that the test gives when it wants to. */
function later<T>() {
  let answer: (value: T) => void = () => undefined;
  let refuse: (cause: Error) => void = () => undefined;
  const promise = new Promise<T>((yes, no) => {
    answer = yes;
    refuse = no;
  });
  return { promise, answer, refuse };
}

describe('a project', () => {
  async function open(more: Partial<Record<keyof ExplorerClient, unknown>> = {}) {
    const answers = {
      listRepos: async () => ({ repos: [repoOf(A, 'quokka'), repoOf(B, 'zebra')] }),
      graphOverview: async ({ repoId }: { repoId: string }) => ({
        overview: overviewOf(repoId === A ? 'quokka' : 'zebra'),
      }),
      changeReview: async () => Promise.reject(new Error('no')),
      graphExpand: async ({ nodeId }: { nodeId: string }) => ({ expanded: { nodeId } }),
      getDrift: async () => Promise.reject(new Error('no')),
      contextPack: async () => ({ pack: { text: '', ranges: [], locs: [], truncated: false } }),
      subscribeEvents: () => () => undefined,
      ...more,
    };
    for (const [name, answer] of Object.entries(answers))
      vi.spyOn(Client.prototype, name as 'listRepos').mockImplementation(answer as never);
    let now: Project | undefined;
    const Probe = () => {
      now = useProject('t');
      return null;
    };
    const page = await mountWithMiniDom(<Probe />);
    const project = () => now as Project;
    const settled = (check: () => void) =>
      vi.waitFor(async () => {
        await act(async () => undefined);
        check();
      });
    return { page, project, settled };
  }

  it('asks for the map again when somebody tries again', async () => {
    let isBusy = true;
    const { page, project, settled } = await open({
      graphOverview: async () =>
        isBusy ? Promise.reject(new Error('busy')) : { overview: overviewOf('quokka') },
    });
    await settled(() => expect(project().error).toBe('busy'));
    isBusy = false;
    await act(async () => project().again());
    await settled(() => expect(project().overview).not.toBeNull());
    expect(project().error).toBeUndefined();
    await page.unmount();
  });

  it('opens the file of an address that leads from one project to another', async () => {
    const { page, project, settled } = await open();
    await settled(() => expect(project().overview?.subsystems[0]?.id).toBe('sub:quokka'));
    const { location, moves } = window as unknown as {
      location: { hash: string };
      moves: Set<(event: unknown) => void>;
    };
    location.hash = `#/explore?repoId=${B}&path=src/zebra/index.ts`;
    await act(async () => {
      for (const move of moves) move({});
    });
    await settled(() => expect(project().part?.id).toBe('sub:zebra'));
    expect(project().code.asked?.title).toBe('src/zebra/index.ts');
    await page.unmount();
  });

  it('offers the search for findings again after it failed', async () => {
    let isBusy = true;
    const diagnostics = { findings: [] };
    const { page, project, settled } = await open({
      diagnostics: async () => (isBusy ? Promise.reject(new Error('busy')) : { diagnostics }),
    });
    await settled(() => expect(project().overview).not.toBeNull());
    await act(async () => project().askHealth());
    await settled(() => expect(project().error).toBe('busy'));
    expect(project().wantsHealth).toBe(false);
    isBusy = false;
    await act(async () => project().askHealth());
    await settled(() => expect(project().health).toBe(diagnostics));
    expect(project().wantsHealth).toBe(true);
    await page.unmount();
  });

  it('does not show the way of a call in another project', async () => {
    const slow = later<unknown>();
    const { page, project, settled } = await open({ graphTrace: () => slow.promise });
    await settled(() => expect(project().overview).not.toBeNull());
    const loc = { path: 'src/quokka/index.ts', startLine: 1, endLine: 2 };
    await act(async () => void project().traceFrom({ name: 'run', loc } as never));
    await act(async () => project().select(B));
    await act(async () => slow.answer({ trace: { hops: [], notes: [] } }));
    await settled(() => expect(project().overview?.subsystems[0]?.id).toBe('sub:zebra'));
    expect(project().walk).toBeUndefined();
    await page.unmount();
  });
});

const CATEGORY = 'unmatched-contract';
it('the findings are those of the last question, also when an older one is answered later', async () => {
  const asked: Array<ReturnType<typeof later<unknown>>> = [];
  const client = {
    diagnostics: () => {
      const one = later<unknown>();
      asked.push(one);
      return one.promise;
    },
  } as unknown as ExplorerClient;
  const answer = (n: number) => ({
    diagnostics: {
      summary: { totalFindings: 1, notShown: 0, byCategory: { [CATEGORY]: 1 }, bySeverity: {} },
      findings: [
        {
          id: `f${n}`,
          category: CATEGORY,
          severity: 'info',
          title: `Finding ${n}`,
          detail: '',
          path: `src/file${n}.ts`,
          locs: [],
        },
      ],
    },
  });
  const panel = (edits: number) => (
    <DiagnosticsPanel client={client} repoId="a" edits={edits} onOpenPack={() => undefined} />
  );
  const shown = await mountWithMiniDom(panel(0));
  await shown.update(panel(1));
  expect(asked).toHaveLength(2);
  await act(async () => asked[1]?.answer(answer(2)));
  await act(async () => asked[0]?.answer(answer(1)));
  expect(shown.html()).toContain('file2.ts');
  expect(shown.html()).not.toContain('file1.ts');
  await shown.unmount();
});

it('a comparison does not appear once the choice behind it was changed', async () => {
  const slow = later<unknown>();
  const client = {
    listCatalogRepos: async () => ({
      repos: [{ catalogId: 'c', displayName: 'diary', trustZone: 'personal' }],
    }),
    compareRepos: () => slow.promise,
  } as unknown as ExplorerClient;
  const said = vi.fn();
  const repo = { ...repoOf(A, 'quokka'), allowPersonalRecall: true };
  const shown = await mountWithMiniDom(
    <Compare client={client} repo={repo as never} openCode={() => undefined} tell={said} />,
  );
  await tell(shown.findAllByTag('form')[0], 'onSubmit', {});
  await tell(shown.findAllByTag('input').at(-1), 'onChange', { checked: false });
  await act(async () => slow.answer({ reference: { displayName: 'diary' } }));
  expect(said).not.toHaveBeenCalled();
  await shown.unmount();
});

describe('Enter in the search', () => {
  const hit = (label: string) => ({ id: label, kind: 'symbol', label }) as ExplorerSearchHitDto;
  async function open() {
    const asked: Array<{ query: string } & ReturnType<typeof later<unknown>>> = [];
    const client = {
      search: ({ query }: { query: string }) => {
        const one = { query, ...later<unknown>() };
        asked.push(one);
        return one.promise;
      },
    } as unknown as ExplorerClient;
    const [choose, close] = [vi.fn(), vi.fn()];
    const shown = await mountWithMiniDom(
      <Search client={client} repoId="a" close={close} choose={choose} />,
    );
    const field = () => shown.findAllByTag('input')[0];
    vi.stubGlobal('HTMLInputElement', class {});
    const enter = (nativeEvent = {}) =>
      tell(shown.findByAttr('role', 'dialog'), 'onKeyDown', new HTMLInputElement(), {
        key: 'Enter',
        nativeEvent,
      });
    const isAsked = (query: string) =>
      vi.waitFor(() => {
        const one = asked.find((all) => all.query === query);
        if (!one) throw new Error(`nobody asked for ${query}`);
        return one;
      });
    return { shown, field, enter, isAsked, choose };
  }

  it('waits for what belongs to the word', async () => {
    const { shown, field, enter, isAsked, choose } = await open();
    const first = await isAsked('');
    await act(async () => first.answer({ hits: [hit('other')] }));
    await tell(field(), 'onChange', { value: 'useCode' });
    await enter();
    expect(choose).not.toHaveBeenCalled();
    const second = await isAsked('useCode');
    await act(async () => second.answer({ hits: [hit('useCode')] }));
    expect(choose).toHaveBeenCalledExactlyOnceWith(hit('useCode'));
    await shown.unmount();
  });

  it('only ends a word that is being put together', async () => {
    const { shown, enter, isAsked, choose } = await open();
    const first = await isAsked('');
    await act(async () => first.answer({ hits: [hit('other')] }));
    await enter({ isComposing: true });
    expect(choose).not.toHaveBeenCalled();
    await enter();
    expect(choose).toHaveBeenCalledOnce();
    await shown.unmount();
  });
});
