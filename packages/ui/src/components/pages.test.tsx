import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LABELS } from '@salidium/core/facts';
import { EXAMPLE_NOW, examplePages, exampleSummary } from '@salidium/core/testing/examplePages';
import { act, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App.tsx';
import { ApiClient } from '../api/client.ts';
import { useAppStore } from '../store/appStore.ts';
import { sortIds } from '../store/sessionStoreHelpers.ts';
import { mountWithMiniDom } from '../testing/miniDom.ts';
import { closePages, openPages as open } from '../testing/openPages.tsx';
import { Pages } from './Pages.tsx';

const { passed, failed } = examplePages;
const pageOf = (id: string) => `#/s/${encodeURIComponent(id)}`;

afterEach(closePages);

describe('the address', () => {
  it('names a session, whose page stands there as the daemon answers', async () => {
    const page = await open(pageOf(failed.page.id), [passed, failed]);
    expect(page.html()).toContain(failed.page.turns[0]?.asked?.text);
    expect(page.html()).not.toContain(passed.page.turns[0]?.asked?.text);
    await page.unmount();
  });

  it('leads to all sessions when it names none, and opens none by itself', async () => {
    for (const hash of ['', '#/', '#/nowhere']) {
      const page = await open(hash, [passed, failed]);
      for (const { page: one } of [passed, failed]) {
        expect(page.html(), hash).toContain(one.first);
        expect(page.findByAttr('href', pageOf(one.id)), hash).toBeDefined();
      }
      await page.unmount();
    }
  });

  it('keeps nothing but the session', async () => {
    const replaced = async (hash: string) => {
      const replace = vi.fn();
      const page = await open(hash, [passed], { replace });
      await page.unmount();
      return replace.mock.calls.flat();
    };
    const session = pageOf(passed.page.id);
    expect(await replaced(`${session}?lens=brief`)).toEqual([session]);
    for (const hash of ['', '#', '#/nowhere', '#/s/', '#/?lens=brief'])
      expect(await replaced(hash), hash).toEqual(['#/']);
    for (const hash of [session, '#/']) expect(await replaced(hash), hash).toEqual([]);
    // A link that was cut off in the middle of a sign.
    expect(await replaced('#/s/%E0%A4')).toEqual(['#/s/%25E0%25A4']);
  });

  it('opens storage and operations over the sessions', async () => {
    for (const ingestFocus of ['storage', 'operations'] as const) {
      const replace = vi.fn();
      const page = await open(`#/${ingestFocus}?token=1f`, [passed], { replace });
      expect(useAppStore.getState()).toMatchObject({
        settingsOpen: true,
        settingsTab: 'storage',
        ingestFocus,
      });
      expect(page.html()).toContain(passed.page.first);
      expect(replace.mock.calls).toEqual([['#/']]);
      await page.unmount();
      useAppStore.getState().closeSettings();
    }
  });

  it('ignores storage and operations hashes for a paired device', async () => {
    const kept = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const { ApiClient } = await import('../api/client.ts');
    for (const ingestFocus of ['storage', 'operations'] as const) {
      kept.clear();
      const replace = vi.fn();
      useAppStore.setState({
        api: new ApiClient('salv_0123456789ab'),
        authRealm: 'companion-readonly',
        settingsOpen: false,
        settingsTab: 'appearance',
        ingestFocus: undefined,
      });
      const shown = await mountWithMiniDom(
        <Pages
          hash={`#/${ingestFocus}?token=1f`}
          now={Date.parse(EXAMPLE_NOW)}
          replace={replace}
        />,
      );
      try {
        expect(useAppStore.getState()).toMatchObject({
          settingsOpen: false,
          ingestFocus: undefined,
        });
        expect(kept.get('salidium.ingest')).toBeUndefined();
        expect(replace.mock.calls).toEqual([['#/']]);
      } finally {
        await shown.unmount();
        useAppStore.getState().closeSettings();
      }
    }
  });

  it('closes Settings on Cmd/Ctrl+, from any active tab', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal('history', { replaceState() {} });
    const { ApiClient } = await import('../api/client.ts');
    useAppStore.setState({
      api: new ApiClient('key'),
      authRealm: 'owner',
      authRejected: false,
      loadExplainer: () => {},
      loadCollection: () => {},
      settingsOpen: false,
      settingsTab: 'storage',
    });
    const shown = await mountWithMiniDom(<App />);
    Object.assign(document, { querySelectorAll: () => [] });
    const dispatchComma = () => {
      for (const listener of (window as unknown as { keys: Set<(event: unknown) => void> }).keys) {
        listener({
          key: ',',
          metaKey: false,
          ctrlKey: true,
          altKey: false,
          shiftKey: false,
          preventDefault() {},
        });
      }
    };
    try {
      await act(async () => useAppStore.getState().openSettings('storage'));
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'storage' });
      await act(async () => dispatchComma());
      expect(useAppStore.getState().settingsOpen).toBe(false);

      await act(async () => useAppStore.getState().openSettings('models'));
      expect(useAppStore.getState()).toMatchObject({ settingsOpen: true, settingsTab: 'models' });
      await act(async () => dispatchComma());
      expect(useAppStore.getState().settingsOpen).toBe(false);
    } finally {
      await shown.unmount();
      useAppStore.getState().closeSettings();
    }
  });
});

describe('what a person of 0.9 finds again', () => {
  it('is the order by project, when it was chosen there and not changed here', async () => {
    const kept = new Map([['salidium:sidebar-group-mode', 'project']]);
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
    });
    const isByProject = async (choose?: string) => {
      const page = await open('#/', [passed]);
      if (choose) await act(async () => page.findButtonByText(choose)?.dispatchClick());
      const chosen = page.findButtonByText(LABELS.byProject)?.getAttribute('aria-pressed');
      await page.unmount();
      return chosen;
    };
    expect(await isByProject()).toBe('true');
    expect(await isByProject(LABELS.waitsFirst)).toBe('false');
    expect(await isByProject()).toBe('false');
    kept.clear();
    kept.set('salidium:sidebar-group-mode', 'recent');
    expect(await isByProject()).toBe('false');
  });
});

describe('Settings beside the page of a session', () => {
  it('name its model and what it used, and beside the list no session', async () => {
    const usage = {
      messages: 7,
      inputTokens: 1_234,
      outputTokens: 567,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const { page } = passed;
    const model = 'claude-opus-4-8';
    useAppStore.setState({
      loadExplainer: () => {},
      explainer: {
        cadence: 'session',
        backend: 'auto',
        model: null,
        envOff: false,
        backendLocked: false,
        modelLocked: false,
        activeBackend: 'auto',
        activeModel: null,
        availableBackends: ['claude'],
        routes: {
          claudeCode: { backend: 'claude', model: 'claude-haiku-4-5' },
          codex: { backend: null, model: null },
        },
      },
    });
    const settings = async (hash: string) => {
      const shown = await open(hash, [{ ...passed, page: { ...page, usage, model } }]);
      await act(async () => useAppStore.getState().openSettings('models'));
      const html = shown.html();
      await shown.unmount();
      useAppStore.getState().closeSettings();
      return html.slice(html.indexOf('data-testid="settings-models"'));
    };
    const beside = await settings(pageOf(page.id));
    expect(beside).toContain('<dt>Responses</dt><dd>7</dd>');
    expect(beside).toContain('<dt>Input</dt><dd>1,234 tokens</dd>');
    expect(beside).toContain(model);
    const alone = await settings('#/');
    expect(alone).toContain('Usage');
    expect(alone).not.toContain('<dt>Responses</dt>');
    expect(alone).not.toContain(model);
  });
});

describe('the project map panel across sessions', () => {
  it('closes when leaving a session, switching sessions, or on a session with no changed files', async () => {
    const empty = {
      ...passed,
      page: {
        ...passed.page,
        id: 'claude-code:empty',
        files: {
          ...passed.page.files,
          list: [],
          perhaps: [],
          shared: [],
          wrote: [],
          more: 0,
          sum: { files: 0, added: 0, removed: 0, made: 0, gone: 0, perhaps: 0 },
        },
      },
    };
    const examples = [failed, passed, empty];
    vi.stubGlobal('fetch', async (path: string) => {
      const { pathname } = new URL(path, 'http://daemon.test');
      const id = /^\/api\/sessions\/([^/]+)\/page$/.exec(pathname)?.[1];
      if (!id) return new Promise<Response>(() => undefined);
      const found = examples.find((one) => one.page.id === decodeURIComponent(id))?.page;
      return found ? Response.json(found) : new Response(null, { status: 404 });
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    const sessions = Object.fromEntries(examples.map((one) => [one.page.id, exampleSummary(one)]));
    useAppStore.setState({
      api: new ApiClient('key'),
      sessions,
      sessionOrder: sortIds(sessions),
      sessionsLoaded: true,
      panel: undefined,
    });
    let navigate = (_hash: string) => {};
    function Host() {
      const [hash, setHash] = useState(pageOf(failed.page.id));
      navigate = setHash;
      return <Pages hash={hash} now={Date.parse(EXAMPLE_NOW)} replace={() => {}} />;
    }
    const mounted = await mountWithMiniDom(<Host />);
    const wait = async () => {
      while (mounted.html().includes(LABELS.loading))
        await act(() => new Promise<void>((done) => setTimeout(done)));
    };
    try {
      await wait();

      // Leaving session to list closes it, and returning does not reopen it.
      await act(async () => useAppStore.getState().openPanel('where'));
      expect(useAppStore.getState().panel).toBe('where');
      await act(async () => navigate('#/'));
      expect(useAppStore.getState().panel).toBeUndefined();
      await act(async () => navigate(pageOf(failed.page.id)));
      await wait();
      expect(useAppStore.getState().panel).toBeUndefined();

      // Switching from one session to another closes it.
      await act(async () => useAppStore.getState().openPanel('where'));
      await act(async () => navigate(pageOf(passed.page.id)));
      await wait();
      expect(useAppStore.getState().panel).toBeUndefined();

      // Opening it on a session with 0 changed files closes it without rendering project-map.
      await act(async () => navigate(pageOf(empty.page.id)));
      await wait();
      await act(async () => useAppStore.getState().openPanel('where'));
      expect(useAppStore.getState().panel).toBeUndefined();
      expect(mounted.html()).not.toContain('data-testid="project-map"');
    } finally {
      await mounted.unmount();
      useAppStore.setState({ panel: undefined });
    }
  });
});

describe('the styles of the pages', () => {
  it('name no value that nobody sets, because it would silently be nothing', () => {
    const ui = new URL('../', import.meta.url).pathname;
    const read = (path: string) => readFileSync(join(ui, path), 'utf8');
    const all = readdirSync(ui, { recursive: true, encoding: 'utf8' })
      .filter((path) => /\.(css|tsx?)$/.test(path) && !/\.test\.tsx?$/.test(path))
      .map(read)
      .join('\n');
    const set = new Set(
      Array.from(all.matchAll(/(--[\w-]+)['"\]]*\s*:|['"](--[\w-]+)['"]/g), (m) => m[1] ?? m[2]),
    );
    for (const file of ['page', 'below', 'list', 'panels'])
      for (const [, name = ''] of read(`styles/${file}.css`).matchAll(/var\((--[\w-]+)\)/g))
        expect(set, `${name} in ${file}.css`).toContain(name);
  });

  it('leave the page and the list alone in the sheet of the panels, which is loaded beside them', () => {
    const ui = new URL('../', import.meta.url).pathname;
    const read = (path: string) => readFileSync(join(ui, path), 'utf8');
    const classes = (text: string) => text.match(/\b(?:sp|is)-[\w-]+/g) ?? [];
    const ofPages = new Set(
      ['session', 'sessions'].flatMap((folder) =>
        readdirSync(join(ui, 'components', folder))
          .filter((path) => path.endsWith('.tsx') && !path.endsWith('.test.tsx'))
          .flatMap((path) => classes(read(`components/${folder}/${path}`))),
      ),
    );
    // A page asks whether one is open, and has none in it.
    ofPages.delete('sp-panel');
    const sheet = read('styles/panels.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const reaching = Array.from(sheet.matchAll(/([^{}]+)\{/g), ([, selector = '']) =>
      // A comma inside of `:is()` begins no selector of its own.
      selector.replace(/\([^()]*\)/g, (all) => all.replaceAll(',', ' ')).split(','),
    )
      .flat()
      .filter((selector) => classes(selector).length > 0)
      .filter((selector) => classes(selector).every((name) => ofPages.has(name)));
    expect(reaching).toEqual([]);
  });

  it('gives the copy fallback textarea a 3:1 boundary token', () => {
    const ui = new URL('../', import.meta.url).pathname;
    const css = readFileSync(join(ui, 'styles/page.css'), 'utf8');
    const rule = /\.sp-byhand textarea\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('var(--sp-stop)');
  });
});
