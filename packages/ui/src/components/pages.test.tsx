import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LABELS } from '@salidium/core/facts';
import { examplePages } from '@salidium/core/testing/examplePages';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '../store/appStore.ts';
import { closePages, openPages as open } from '../testing/openPages.tsx';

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
});
