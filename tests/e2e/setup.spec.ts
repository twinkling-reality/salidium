import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect, type Page } from '@playwright/test';
import { EventBuilder } from '../../packages/core/dist/testing/eventBuilders.js';
import { type DaemonHandle, startDaemon } from '../../packages/daemon/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import { nextKey } from './fixtures.ts';
import { pairDevice } from './pairedDevice.ts';

/*
 * The setup of the first start. Each test has a Salidium folder and agents of its own, because the
 * setup writes into both. The start at login is made up: nothing is built and no login item is made.
 */
interface First {
  url: string;
  token: string;
  salidiumHome: string;
  /** The file with the hooks of an agent */
  hooks: { claude: string; codex: string };
  /** What the start at login was set to, one after the other */
  asked: boolean[];
  handle: DaemonHandle;
}
interface Options {
  agents: ReadonlyArray<'claude' | 'codex'>;
  /** Why the start at login does not work */
  loginFails: string | undefined;
  loginLacks: 'developer-tools' | null;
}

const test = base.extend<Options & { first: First }>({
  agents: [['claude', 'codex'], { option: true }],
  loginFails: [undefined, { option: true }],
  loginLacks: [null, { option: true }],
  first: async ({ agents, loginFails, loginLacks }, use) => {
    const folder = await mkdtemp(join(tmpdir(), 'salidium-setup-e2e-'));
    const [userHome, bin] = [join(folder, 'user'), join(folder, 'bin')];
    await mkdir(bin, { recursive: true });
    await mkdir(userHome, { recursive: true });
    const before = process.env.PATH;
    // Stand-ins, so that no agent of the computer is ever started.
    for (const agent of ['claude', 'codex']) {
      await writeFile(join(bin, agent), '#!/bin/sh\nexit 0\n');
      await chmod(join(bin, agent), 0o700);
      if (agents.some((one) => one === agent)) await mkdir(join(userHome, `.${agent}`));
    }
    process.env.PATH = [bin, before].filter(Boolean).join(delimiter);
    const asked: boolean[] = [];
    let isOn = false;
    const salidiumHome = join(folder, 'salidium');
    const handle = await startDaemon({
      home: salidiumHome,
      userHome,
      port: 0,
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
      uiDist: fileURLToPath(new URL('../../packages/ui/dist', import.meta.url)),
      setup: {
        login: {
          state: () => ({ state: isOn ? 'on' : 'off', lacks: loginLacks }),
          set: async (on) => {
            asked.push(on);
            if (loginFails) throw new Error(loginFails);
            isOn = on;
          },
        },
      },
    });
    const hooks = {
      claude: join(userHome, '.claude', 'settings.json'),
      codex: join(userHome, '.codex', 'hooks.json'),
    };
    await use({
      url: `http://127.0.0.1:${handle.port}`,
      token: handle.token,
      salidiumHome,
      hooks,
      asked,
      handle,
    });
    await handle.stop();
    process.env.PATH = before;
    await rm(folder, { recursive: true, force: true });
  },
});

// Five screens, with the movements between them, take longer than one page.
test.describe.configure({ timeout: 90_000 });

const { step } = test;
const setup = (page: Page) => page.getByRole('dialog', { name: NAMES.setup, exact: true });
const open = async (page: Page, { url, token }: First) => {
  await page.goto(`${url}/#token=${token}`);
  await expect(setup(page)).toHaveAttribute('data-at', 'title');
};
const choice = (page: Page, name: string) => page.getByRole('radio', { name, exact: true });
/** Waits for a step, which has the keyboard on what is chosen in it. */
const at = async (page: Page, name: string, chosen: string) => {
  await expect(page.getByRole('radiogroup', { name, exact: true })).toBeVisible();
  await expect(choice(page, chosen)).toBeChecked();
  await expect(choice(page, chosen)).toBeFocused();
};
const ask = async ({ url, token }: First, path: string) =>
  (await fetch(`${url}${path}`, { headers: { Authorization: `Bearer ${token}` } })).json();
const kept = async (first: First) =>
  (await ask(first, '/api/operations')).config.values.retention.days.value;
/** One session that is older than every choice. */
const recordOld = ({ handle: { registry } }: First) => {
  const old = new EventBuilder('claude-code:old', '2025-01-02T10:00:00.000Z');
  registry.ingest(
    old.sessionId,
    [old.sessionStarted('/repo'), old.turnStarted('Draw the logo'), old.turnEnded('It is drawn.')],
    { cwd: '/repo' },
  );
  registry.flush(old.sessionId);
  // A session that is loaded is never counted as old.
  registry.release(old.sessionId);
};
const openAgain = async (page: Page) => {
  await page.keyboard.press('ControlOrMeta+,');
  await page.getByRole('button', { name: NAMES.setup, exact: true }).click();
  await expect(setup(page)).toHaveAttribute('data-at', 'title');
};

test('the first start asks five things, does them at the end, and never comes again', async ({
  page,
  first,
  browser,
}) => {
  await open(page, first);
  await expect(setup(page)).toBeFocused();
  await page.keyboard.press('a');

  await step('the look shows at once and is kept when it goes on', async () => {
    await at(page, 'Look', 'System');
    await page.keyboard.press('ArrowRight');
    await at(page, 'Look', 'Dark');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });
  await step('the agents are connected at the end and not before', async () => {
    await at(page, 'Agents', 'Connect Both');
    await expect(setup(page)).toContainText('~/.claude/settings.json');
    await expect(setup(page)).toContainText('~/.codex/hooks.json');
    await page.keyboard.press('Enter');
  });
  await step('the background', async () => {
    await at(page, 'Background', NAMES.startAtLogin);
    await expect(setup(page)).toContainText('goes on recording when its window is closed');
    await page.keyboard.press('ArrowDown');
    await expect(setup(page)).toContainText('Waits for npx salidium');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('Enter');
  });
  await step('the history', async () => {
    await at(page, 'History', 'Forever');
    await expect(setup(page)).toContainText('Nothing is deleted. Salidium warns you at 5 GB.');
    // Nothing happened yet in this folder, so nothing is said about the room it takes.
    await expect(setup(page)).not.toContainText('At Your Pace');
    await page.keyboard.press('ArrowUp');
    await at(page, 'History', '1 Year');
    await page.keyboard.press('Enter');
  });
  await step('the explanations', async () => {
    await at(page, 'Explanations', 'Off');
    await page.keyboard.press('ArrowDown');
    await expect(setup(page)).toContainText('It counts toward your usage.');
    expect([existsSync(first.hooks.claude), first.asked, await kept(first)]).toEqual([
      false,
      [],
      'forever',
    ]);
    await page.keyboard.press('Enter');
  });

  await expect(setup(page)).toHaveCount(0);
  await expect(page.locator('main')).toBeFocused();
  await expect.poll(() => first.asked).toEqual([true]);
  for (const file of Object.values(first.hooks))
    expect(readFileSync(file, 'utf8')).toContain('salidium');
  expect(await kept(first)).toBe(365);
  expect((await ask(first, '/api/settings/explainer')).cadence).toBe('session');

  await page.reload();
  await expect(page.getByText(NAMES.noSessions)).toBeVisible();
  await expect(setup(page)).toHaveCount(0);
  const another = await (await browser.newContext()).newPage();
  await another.goto(`${first.url}/#token=${first.token}`);
  await expect(another.getByText(NAMES.noSessions)).toBeVisible();
  await expect(setup(another)).toHaveCount(0);
  await another.context().close();
});

test('whoever skips it gets a program in which nothing was changed', async ({ page, first }) => {
  await open(page, first);
  await page.keyboard.press('Enter');
  await at(page, 'Look', 'System');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('Escape');
  await expect(setup(page)).toHaveAttribute('data-at', 'title');
  await page.getByRole('button', { name: 'Skip Setup' }).click();
  await expect(setup(page)).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(NAMES.noSessions)).toBeVisible();
  await expect(setup(page)).toHaveCount(0);
  expect(await page.locator('html').getAttribute('data-theme')).toBeNull();
  expect(first.asked).toEqual([]);
  expect(Object.values(first.hooks).some((file) => existsSync(file))).toBe(false);
});

test('opened again it begins with what is set, and asks twice before it deletes', async ({
  page,
  first,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, first);
  await page.keyboard.press('Escape');
  await expect(setup(page)).toHaveCount(0);
  recordOld(first);

  await openAgain(page);
  await expect(page.getByRole('button', { name: NAMES.close, exact: true })).toBeVisible();
  const go = () => page.keyboard.press('Enter');
  /** From the agents on. Of several presses within one movement the setup keeps only one. */
  const toTheEnd = async () => {
    for (const name of ['Background', 'History', 'Explanations']) {
      await go();
      await expect(page.getByRole('radiogroup', { name, exact: true })).toBeVisible();
    }
    await go();
  };
  await step('nothing is connected, so nothing is chosen', async () => {
    await go();
    await at(page, 'Look', 'System');
    await go();
    await at(page, 'Agents', 'Not Now');
    await go();
    await at(page, 'Background', 'Start By Hand');
    await go();
    await at(page, 'History', 'Forever');
  });
  await step('a shorter history names what goes, and Enter alone does not do it', async () => {
    for (const _ of [1, 2, 3]) await page.keyboard.press('ArrowUp');
    await at(page, 'History', '30 Days');
    await expect(setup(page)).toContainText('1 session older than 30 days is deleted');
    await expect(setup(page)).toContainText('This cannot be undone.');
    await go();
    const remove = page.getByRole('button', { name: 'Delete 1 Session' });
    await expect(remove).toBeFocused();
    expect((await ask(first, '/api/sessions')).length).toBe(1);
    await go();
    await at(page, 'Explanations', 'Off');
    await expect.poll(async () => (await ask(first, '/api/sessions')).length).toBe(0);
    expect(await kept(first)).toBe(30);
  });
  await go();
  await expect(setup(page)).toHaveCount(0);
  expect(first.asked).toEqual([]);
  expect(existsSync(first.hooks.claude)).toBe(false);

  await step('what is connected can be disconnected', async () => {
    await openAgain(page);
    await go();
    await go();
    await at(page, 'Agents', 'Not Now');
    await page.keyboard.press('ArrowUp');
    await at(page, 'Agents', 'Codex');
    await toTheEnd();
    await expect(setup(page)).toHaveCount(0);
    await expect.poll(() => existsSync(first.hooks.codex)).toBe(true);
    await openAgain(page);
    await go();
    await go();
    await at(page, 'Agents', 'Codex');
    await expect(setup(page)).toContainText('Hooks In');
    await page.keyboard.press('ArrowDown');
    await expect(setup(page)).toContainText('Removes Hooks From');
    await toTheEnd();
    await expect(setup(page)).toHaveCount(0);
    await expect
      .poll(() => readFileSync(first.hooks.codex, 'utf8').includes('salidium'))
      .toBe(false);
  });
});

test('also the first time it names what goes, when Salidium ran before without its page', async ({
  page,
  first,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  recordOld(first);
  await open(page, first);
  for (const name of ['Look', 'Agents', 'Background', 'History']) {
    await page.keyboard.press('Enter');
    await expect(page.getByRole('radiogroup', { name, exact: true })).toBeVisible();
  }
  for (const _ of [1, 2, 3]) await page.keyboard.press('ArrowUp');
  await at(page, 'History', '30 Days');
  await expect(page.getByRole('button', { name: 'Delete 1 Session' })).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await at(page, 'Background', NAMES.startAtLogin);
  expect((await ask(first, '/api/sessions')).length).toBe(1);
});

test('nothing is deleted by a key that is held, by a hurried one, or by a choice made meanwhile', async ({
  page,
  first,
}) => {
  recordOld(first);
  await open(page, first);
  await page.keyboard.press('Enter');
  for (const [name, chosen] of [
    ['Look', 'System'],
    ['Agents', 'Connect Both'],
    ['Background', NAMES.startAtLogin],
  ] as const) {
    await at(page, name, chosen);
    await page.keyboard.press('Enter');
  }
  await at(page, 'History', 'Forever');
  const remove = page.getByRole('button', { name: 'Delete 1 Session' });
  const sessions = async () => (await ask(first, '/api/sessions')).length;

  await step('the older ones could not be counted', async () => {
    await page.route('**/storage/preview', (route) => route.fulfill({ status: 500, body: '{}' }));
    await page.keyboard.press('ArrowUp');
    await expect(setup(page)).toContainText('The older sessions could not be counted.');
    await page.unroute('**/storage/preview');
    // A large store needs seconds for it, and the button says so.
    let go = () => {};
    const wait = new Promise<void>((resolve) => {
      go = resolve;
    });
    await page.route('**/storage/preview', async (route) => {
      await wait;
      await route.continue();
    });
    await page.getByRole('button', { name: 'Count Again' }).click();
    await expect(page.getByRole('button', { name: 'Counting' })).toBeVisible();
    await page.keyboard.press('Enter');
    await at(page, 'History', '1 Year');
    go();
    await expect(remove).toBeVisible();
    await page.unroute('**/storage/preview');
    await at(page, 'History', '1 Year');
  });
  await step('Enter is held down', async () => {
    // A key that goes down again without having come up repeats.
    for (const _ of [1, 2, 3, 4]) await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await expect(remove).toBeFocused();
    expect(await sessions()).toBe(1);
  });
  await step('Enter twice, the second time before the number is there', async () => {
    await page.keyboard.press('Escape');
    await at(page, 'Background', NAMES.startAtLogin);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(remove).toBeVisible();
    await page.waitForTimeout(400);
    expect(await sessions()).toBe(1);
  });
  await step('it fails, and the words go with the choice', async () => {
    await page.route('**/storage/delete', (route) => route.fulfill({ status: 500, body: '{}' }));
    await remove.click();
    await expect(setup(page)).toContainText('The sessions could not be deleted.');
    await page.unroute('**/storage/delete');
    await choice(page, '1 Year').focus();
    await page.keyboard.press('ArrowUp');
    await at(page, 'History', '90 Days');
    await expect(setup(page)).toContainText('1 session older than 90 days is deleted');
  });
  await step('another choice while it runs', async () => {
    let go = () => {};
    const wait = new Promise<void>((resolve) => {
      go = resolve;
    });
    await page.route('**/storage/delete', async (route) => {
      await wait;
      await route.continue();
    });
    await remove.click();
    await expect(page.getByRole('button', { name: 'Deleting' })).toBeVisible();
    await page.keyboard.press('ArrowUp');
    await page.locator('.su-list label', { hasText: '30 Days' }).click();
    await expect(choice(page, '90 Days')).toBeChecked();
    go();
    await at(page, 'Explanations', 'Off');
    expect(await kept(first)).toBe(90);
  });
  await page.route('**/hooks/codex', (route) => route.fulfill({ status: 500, body: '{}' }));
  await page.keyboard.press('Enter');
  await expect(setup(page)).toHaveCount(0);
  // One that fails takes none of the others with it.
  await expect(page.locator('.sp-notice')).toHaveText(/^.?Codex could not be connected\.Settings$/);
  expect(first.asked).toEqual([true]);
  expect(await kept(first)).toBe(90);
});

test.describe('with one agent and without the tools of Apple', () => {
  test.use({ agents: ['claude'], loginLacks: 'developer-tools' });
  test('only what is possible can be chosen', async ({ page, first }) => {
    // The stand-in for Codex is on the path, and only its folder is missing.
    process.env.PATH = '/usr/bin:/bin';
    await open(page, first);
    await page.keyboard.press('Enter');
    await at(page, 'Look', 'System');
    await page.keyboard.press('Enter');
    await at(page, 'Agents', 'Claude Code');
    await expect(page.getByRole('radio')).toHaveCount(2);
    await page.keyboard.press('Enter');
    await at(page, 'Background', 'Start By Hand');
    await expect(page.getByRole('radio')).toHaveCount(1);
    await expect(setup(page)).toContainText('xcode-select --install');
  });
});

test.describe('when the start at login does not work', () => {
  test.use({ loginFails: 'the compiler ended with 1' });
  test('the page says so after the setup, and Settings says why', async ({ page, first }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await open(page, first);
    for (const name of ['Look', 'Agents', 'Background', 'History', 'Explanations']) {
      await page.keyboard.press('Enter');
      await expect(page.getByRole('radiogroup', { name, exact: true })).toBeVisible();
    }
    await page.getByRole('button', { name: 'Start', exact: true }).click();
    const notice = page.locator('.sp-notice');
    await expect(notice).toContainText('Salidium could not be set to start at login.');
    await notice.getByRole('button', { name: NAMES.settings }).click();
    const row = page.locator('.sp-set', { hasText: NAMES.startAtLogin });
    await row.getByRole('button', { name: NAMES.on, exact: true }).click();
    await expect(row.getByRole('alert')).toHaveText('The compiler ended with 1.');
    await expect(row.getByRole('button', { name: NAMES.off, exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });
});

test('the keyboard stays in it, and each part can be read by ear', async ({ page, first }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await open(page, first);
  const inside = () =>
    page.evaluate(() => document.activeElement?.closest('[role="dialog"]')?.ariaLabel);
  for (const name of ['', 'Look', 'Agents', 'Background', 'History', 'Explanations']) {
    if (name) {
      await setup(page).focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('radiogroup', { name, exact: true })).toBeVisible();
    }
    const { violations } = await new AxeBuilder({ page })
      // White words take the opposite of what lies under them, which it cannot work out.
      .disableRules(['color-contrast'])
      .analyze();
    expect(violations.map(({ id, nodes }) => [id, nodes[0]?.html])).toEqual([]);
    const [next, back] = [nextKey(page), `Shift+${nextKey(page)}`];
    for (const key of [next, next, next, back, back, back]) {
      await page.keyboard.press(key);
      expect(await inside(), `${key} in ${name}`).toBe(NAMES.setup);
    }
  }
});

test('everything has its room in every window', async ({ page, first }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await open(page, first);
  const overlaps = () =>
    page.evaluate(() => {
      const box = (selector: string) =>
        [...document.querySelectorAll(selector)]
          .map((one) => one.getBoundingClientRect())
          .filter(({ width, height }) => width > 0 && height > 0);
      const words = box('.su-side > *, .su-look label');
      // A picture ends where its part of the window ends.
      const [scene] = box('.su-scene.is-here');
      const pictures = box('.su-scene.is-here .su-sheet, .su-scene.is-here .su-mac').map((one) => ({
        left: Math.max(one.left, scene?.left ?? 0),
        top: one.top,
        right: Math.min(one.right, scene?.right ?? 0),
        bottom: Math.min(one.bottom, scene?.bottom ?? 0),
      }));
      if (words.length > 0 && document.querySelector('.su-look'))
        pictures.push(...box('.su-pane .su-app'));
      const presses = box('.su-back, .su-next');
      const others = [...presses, ...box('.su-way'), ...pictures];
      const found: string[] = [];
      for (const { left, right, top, bottom } of [...words, ...box('.su-back, .su-next')])
        if (left < 0 || right > innerWidth || top < 0 || bottom > innerHeight)
          found.push(`outside at ${Math.round(left)} ${Math.round(top)}`);
      for (const one of others)
        for (const word of words)
          if (
            one.left < word.right - 1 &&
            word.left < one.right - 1 &&
            one.top < word.bottom - 1 &&
            word.top < one.bottom - 1
          )
            found.push(`over the words at ${Math.round(one.left)} ${Math.round(one.top)}`);
      for (const way of box('.su-way'))
        for (const one of pictures)
          if (
            one.left < way.right + 8 &&
            way.left < one.right + 8 &&
            one.top < way.bottom + 8 &&
            way.top < one.bottom + 8
          )
            found.push(`a picture at the lines at ${Math.round(way.top)}`);
      for (const press of presses)
        for (const one of pictures)
          if (
            one.left < press.right + 16 &&
            press.left < one.right + 16 &&
            one.top < press.bottom &&
            press.top < one.bottom
          )
            found.push(`a picture at the press at ${Math.round(press.left)}`);
      return found;
    });
  for (const name of ['Look', 'Agents', 'Background', 'History', 'Explanations']) {
    await page.keyboard.press('Enter');
    await expect(page.getByRole('radiogroup', { name, exact: true })).toBeVisible();
    // Its own window on a Mac has three buttons at the top, so the lines stand lower there.
    for (const [width, height, isMac] of [
      [1440, 900, true],
      [1024, 681, true],
      [900, 600, true],
      [1440, 900],
      [1920, 1080],
      [1280, 800],
      [1000, 560],
      [1024, 640],
      [900, 600],
      [768, 1024],
      [390, 844],
      [360, 740],
    ] as const) {
      await page.evaluate(
        (on) => document.documentElement.toggleAttribute('data-window', on),
        isMac === true,
      );
      await page.setViewportSize({ width, height });
      const where = `${name} at ${width} by ${height}${isMac ? ' in the Mac window' : ''}`;
      await expect.poll(overlaps, { message: where }).toEqual([]);
    }
  }
});

test('a paired device is not asked and learns nothing of it', async ({ page, first }) => {
  const device = await pairDevice(first, 'iPad');
  for (const [path, method] of [
    ['/api/setup', 'GET'],
    ['/api/setup', 'PUT'],
    ['/api/setup/choices', 'GET'],
    ['/api/setup/pace', 'GET'],
    ['/api/setup/login', 'PUT'],
  ] as const) {
    const answer = await fetch(`${device.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${device.token}` },
      ...(method === 'PUT' ? { body: JSON.stringify({ pending: false }) } : {}),
    });
    expect([path, method, answer.status]).toEqual([path, method, 403]);
  }
  await page.goto(`${device.url}/#companion=${device.token}`);
  await expect(page.getByText(NAMES.noSessions)).toBeVisible();
  await expect(setup(page)).toHaveCount(0);
  expect((await ask(first, '/api/setup')).pending).toBe(true);
});
