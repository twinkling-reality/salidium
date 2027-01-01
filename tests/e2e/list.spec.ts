import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { LABELS, wordsIn } from '../../packages/core/dist/facts/index.js';
import {
  EXAMPLE_NOW,
  exampleFound,
  examplePages,
  exampleSummary,
  unreadableSummary,
} from '../../packages/core/dist/testing/examplePages.js';
import type { Found, SessionSummary, StreamMessage } from '../../packages/protocol/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import {
  answerWith,
  type BrowserDaemon,
  expect,
  openAddress,
  pageAddress,
  test,
  turn,
} from './fixtures.ts';

const examples = [
  ...new Map(Object.values(examplePages).map((one) => [one.page.id, one])).values(),
];
const { passed, failed, questions, permission, atWork, heard, changedAfter, named, noCheck } =
  examplePages;
const say = wordsIn(undefined);
const NOW = Date.parse(EXAMPLE_NOW);
const summaries = examples.map(exampleSummary);

const rows = (page: Page | Locator) => page.locator('.sp-row');
const rowOf = (page: Page | Locator, id: string) => page.locator(`[data-session="${id}"]`);
const link = (page: Page | Locator, id: string) => rowOf(page, id).locator('> a');
const field = (page: Page) => page.getByRole('searchbox', { name: LABELS.find });
const group = (page: Page, title: string) =>
  page.locator('.sp-group').filter({ has: page.getByRole('heading', { name: title }) });
const topOf = async (row: Locator) => (await row.boundingBox())?.y ?? Number.NaN;
const press = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

/** A session like the first example, so many minutes old. */
const session = (id: string, minutes: number, more: Partial<SessionSummary> = {}) => ({
  ...exampleSummary(passed),
  id,
  lastEventAt: new Date(NOW - minutes * 60_000).toISOString(),
  row: { ...passed.row, first: `Request of ${id}.` },
  ...more,
});

/** Opens the list in front of a daemon with these sessions, whose stream the test writes. */
async function openList(
  page: Page,
  daemon: BrowserDaemon,
  sessions: readonly SessionSummary[],
  {
    total = sessions.length,
    waiting = 0,
    at,
  }: { total?: number; waiting?: number; at?: string } = {},
) {
  const answers = {
    /** The status of the answer to Archive and Restore. */
    putAway: 204,
    pressed: [] as string[],
    found: undefined as Found | undefined,
    /** The search answers only after this. */
    searchedBy: Promise.resolve(),
    searched: [] as string[],
    tell: async (message: StreamMessage) => {
      // The rows can stand there before the page listens.
      await page.waitForFunction(() => 'tellList' in window);
      await page.evaluate((one) => {
        (window as unknown as { tellList(message: unknown): void }).tellList(one);
      }, message);
    },
  };
  await page.clock.setFixedTime(EXAMPLE_NOW);
  await answerWith(page, daemon, examples);
  // The page reads its stream by `fetch`, and in Safari by `XMLHttpRequest`.
  await page.addInitScript(() => {
    const isStream = (path: unknown) => String(path).startsWith('/api/stream?rows=1');
    const toList = (take: (line: string) => void) =>
      Object.assign(window, {
        tellList: (message: unknown) => take(`data: ${JSON.stringify(message)}\n\n`),
      });
    const real = window.fetch;
    window.fetch = (input, init) => {
      if (!isStream(input)) return real(input, init);
      const body = new ReadableStream<Uint8Array>({
        start: (stream) => toList((line) => stream.enqueue(new TextEncoder().encode(line))),
      });
      return Promise.resolve(new Response(body));
    };
    const { open, setRequestHeader, send, abort } = XMLHttpRequest.prototype;
    const streams = new WeakSet<XMLHttpRequest>();
    Object.assign(XMLHttpRequest.prototype, {
      open(this: XMLHttpRequest, method: string, path: string) {
        if (isStream(path)) streams.add(this);
        else open.call(this, method, path, true);
      },
      setRequestHeader(this: XMLHttpRequest, name: string, value: string) {
        if (!streams.has(this)) setRequestHeader.call(this, name, value);
      },
      send(this: XMLHttpRequest, body?: XMLHttpRequestBodyInit) {
        if (!streams.has(this)) return send.call(this, body);
        let text = '';
        Object.defineProperties(this, {
          status: { value: 200 },
          readyState: { value: XMLHttpRequest.LOADING },
          responseText: { get: () => text },
        });
        this.dispatchEvent(new Event('readystatechange'));
        toList((line) => {
          text += line;
          this.dispatchEvent(new ProgressEvent('progress'));
        });
      },
      abort(this: XMLHttpRequest) {
        if (streams.has(this)) this.dispatchEvent(new ProgressEvent('abort'));
        else abort.call(this);
      },
    });
  });
  await page.route(/\/api\/sessions\/rows/, (route) =>
    route.fulfill({
      json: { version: '1', total, waiting, ids: sessions.map(({ id }) => id), sessions },
    }),
  );
  await page.route(/\/api\/sessions\/find/, async (route) => {
    answers.searched.push(new URL(route.request().url()).searchParams.get('q') ?? '');
    await answers.searchedBy;
    return route.fulfill(answers.found ? { json: answers.found } : { status: 500 });
  });
  await page.route(/\/put-away$/, (route) => {
    answers.pressed.push(route.request().method());
    return route.fulfill({ status: answers.putAway });
  });
  await openAddress(page, pageAddress(daemon, at));
  if (sessions.length > 0) await expect(rows(page).first()).toBeAttached();
  return answers;
}

/** Nothing stands out of the window, at every width and in every light. */
async function fits(page: Page): Promise<void> {
  for (const width of [320, 390, 900, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const over = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.sp *'))
        .filter((one) => {
          const { left, right, width } = one.getBoundingClientRect();
          return width > 0 && !one.closest('.sr-only') && (left < -1 || right > innerWidth + 1);
        })
        .map((one) => `${one.className} ${one.textContent?.slice(0, 40)}`),
    );
    expect(over, `${width} wide`).toEqual([]);
    for (const [colorScheme, contrast] of [
      ['light', 'no-preference'],
      ['dark', 'no-preference'],
      ['light', 'more'],
      ['dark', 'more'],
    ] as const) {
      await page.emulateMedia({ colorScheme, contrast, reducedMotion: 'reduce' });
      const { violations } = await new AxeBuilder({ page }).include('.sp').analyze();
      expect(
        violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`),
        `${width} wide, ${colorScheme}, contrast ${contrast}`,
      ).toEqual([]);
    }
  }
}

test('the list fits at every width with everything open, in every light', async ({
  page,
  daemon,
}) => {
  test.slow();
  await openList(page, daemon, [...summaries, unreadableSummary], { total: 5_000, waiting: 12 });
  while ((await page.locator('.sp-list details:not([open]) > summary').count()) > 0)
    await page.locator('.sp-list details:not([open]) > summary').first().click();
  await fits(page);
});

test('a long project name stays inside the list, and the frame of the keyboard keeps off the words', async ({
  page,
  daemon,
}) => {
  const names = ['lane-understanding-b-e32bcc', 'WWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWWW'];
  await page.setViewportSize({ width: 1440, height: 900 });
  await openList(
    page,
    daemon,
    names.map((name, at) => session(name, at, { cwd: `/repo/${name}`, repoRoot: `/repo/${name}` })),
  );
  const list = await page.locator('.sp-list').boundingBox();
  const end = (list?.x ?? 0) + (list?.width ?? 0);
  for (const name of names) {
    const title = group(page, name).locator('.sp-group-title');
    const box = await title.boundingBox();
    expect((box?.x ?? 0) + (box?.width ?? 0), name).toBeLessThanOrEqual(end);
  }
  await page.keyboard.press('j');
  const [row, title] = [
    link(page, names[0] ?? ''),
    rowOf(page, names[0] ?? '').locator('.sp-row-title'),
  ];
  await expect(row).toBeFocused();
  const [frame, words] = [await row.boundingBox(), await title.boundingBox()];
  expect((words?.x ?? 0) - (frame?.x ?? 0)).toBeGreaterThanOrEqual(8);
});

test('the first start stands under the bar of the list and fits at every width, in every light', async ({
  page,
  daemon,
}) => {
  test.slow();
  await openList(page, daemon, [], { waiting: 12 });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(NAMES.noSessions);
  await expect(page.locator('.sp-bar')).toContainText('Salidium');
  await fits(page);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const one of await page.locator('.sp-begin :is(a, button)').all())
    expect((await one.boundingBox())?.height).toBeGreaterThanOrEqual(36);
  // The code of a project can be seen before any session is.
  await page.getByRole('link', { name: NAMES.openProject, exact: true }).click();
  await expect(page.getByTestId('explorer-page')).toBeVisible();
});

test('on a phone everything that is pressed is at least 36 high', async ({ page, daemon }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openList(page, daemon, summaries);
  const low = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.sp :is(a, button, summary, input)'))
      .filter((one) => one.checkVisibility() && one.getBoundingClientRect().height < 36)
      .map((one) => `${one.className} ${one.textContent?.slice(0, 40)}`),
  );
  expect(low).toEqual([]);
});

test('the keys go through the rows, open one, and stay out of the search field', async ({
  page,
  daemon,
}) => {
  await openList(page, daemon, summaries);
  const links = rows(page).locator('> a');
  await page.keyboard.press('j');
  await expect(links.nth(0)).toBeFocused();
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await page.keyboard.press('k');
  await expect(links.nth(1)).toBeFocused();
  await expect(links.nth(1)).toBeInViewport({ ratio: 1 });

  await page.keyboard.press('/');
  await expect(field(page)).toBeFocused();
  await page.keyboard.type('jke/');
  await expect(field(page)).toHaveValue('jke/');
  await page.keyboard.press('Escape');
  await expect(field(page)).toHaveValue('');
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(field(page)).not.toBeFocused();

  await page.keyboard.press('j');
  const id = await rows(page).first().getAttribute('data-session');
  await page.keyboard.press('Enter');
  await expect.poll(() => new URL(page.url()).hash).toBe(`#/s/${encodeURIComponent(id ?? '')}`);
});

test('the keys go past a fold that was closed again', async ({ page, daemon }) => {
  const blank = exampleSummary(examplePages.blank);
  await openList(page, daemon, [
    session('a', 1),
    { ...blank, id: 'another' },
    blank,
    session('z', 2, { away: '2026-07-01T09:00:00.000Z' }),
  ]);
  const fold = page.locator('.sp-others').first();
  await page.locator('.sp-group summary', { hasText: /^Archived/ }).click();
  await fold.locator('summary').click();
  await link(page, blank.id).click();
  await expect(page.locator('main.sp-session')).toBeVisible();
  await page.goBack();
  // The session one comes from is inside, so its fold is open.
  await expect(link(page, blank.id)).toBeFocused();
  await fold.locator('summary').click();
  await expect(link(page, blank.id)).toBeHidden();
  await link(page, 'a').focus();
  await page.keyboard.press('j');
  await expect(link(page, 'z')).toBeFocused();
  await page.keyboard.press('k');
  await expect(link(page, 'a')).toBeFocused();
});

test('no single key does anything once they are turned off', async ({ page, daemon }) => {
  const answers = await openList(page, daemon, summaries);
  await press(page, NAMES.settings).click();
  await page.locator('[data-into="keys"]').click();
  await page.locator('.sp-panel').getByRole('button', { name: NAMES.off, exact: true }).click();
  await press(page, NAMES.close).click();
  await expect(page.locator('.sp-panel')).toHaveCount(0);
  await link(page, passed.page.id).focus();
  await page.keyboard.press('j');
  await page.keyboard.press('e');
  await page.keyboard.press('/');
  await expect(link(page, passed.page.id)).toBeFocused();
  expect(answers.pressed).toEqual([]);
});

test('an archived session goes at once and comes back on a press', async ({ page, daemon }) => {
  const answers = await openList(page, daemon, [session('a', 1), session('b', 2), session('c', 3)]);
  const archive = page.locator('.sp-group').filter({
    has: page.locator('summary', { hasText: /^Archived/ }),
  });
  await link(page, 'b').focus();
  await page.keyboard.press('e');
  await expect(archive).toBeAttached();
  // The place of the keyboard in the list stays, and the way back stands there.
  await expect(link(page, 'c')).toBeFocused();
  const told = page.locator('.sp-notice').filter({ hasText: say.putAway('Request of b') });
  await expect(told).toBeVisible();
  await told.getByRole('button', { name: LABELS.takeBack }).click();
  await expect(archive).toHaveCount(0);
  await expect(link(page, 'b')).toBeFocused();
  await expect(told).toHaveCount(0);
  await expect(rows(page).locator('.sp-row-title')).toHaveText([
    'Request of a.',
    'Request of b.',
    'Request of c.',
  ]);
  expect(answers.pressed).toEqual(['PUT', 'DELETE']);

  // The same key brings it back from among the archived ones. New work does so by itself.
  await page.keyboard.press('e');
  await expect(archive).toBeAttached();
  await archive.locator('> details > summary').click();
  await expect(rowOf(archive, 'b')).toBeVisible();
  await link(page, 'b').focus();
  await page.keyboard.press('e');
  await expect(archive).toHaveCount(0);
  await link(page, 'a').focus();
  await page.keyboard.press('e');
  await expect(archive).toBeAttached();
  await answers.tell({ type: 'session', summary: session('a', 0) });
  await expect(archive).toHaveCount(0);
});

test('the list stays where it is when a session is archived', async ({ page, daemon }) => {
  const days = Array.from({ length: 30 }, (_, at) => {
    const folder = `/repo/project-${at % 10}`;
    return session(`s${at}`, at * 60, { cwd: folder, repoRoot: folder });
  });
  await openList(page, daemon, days);
  const list = page.locator('.sp-list');
  for (const [id, next, down] of [
    ['s0', 's10', 0],
    ['s4', 's14', 200],
  ] as const) {
    await link(page, id).focus();
    await list.evaluate((one, top) => one.scrollTo(0, top), down);
    await page.keyboard.press('e');
    await expect(
      page.locator('.sp-group').filter({ has: page.locator('summary', { hasText: /^Archived/ }) }),
    ).toBeAttached();
    await expect(link(page, next)).toBeFocused();
    await expect(list).toHaveJSProperty('scrollTop', down);
  }
});

test('a session that the daemon does not archive stands in its place again', async ({
  page,
  daemon,
}) => {
  const answers = await openList(page, daemon, [session('a', 1), session('b', 2)]);
  answers.putAway = 404;
  await link(page, 'a').focus();
  await page.keyboard.press('e');
  await expect.poll(() => answers.pressed).toEqual(['PUT']);
  await expect(group(page, say.group('away'))).toHaveCount(0);
  await expect(rows(page).first()).toHaveAttribute('data-session', 'a');
  await expect(page.locator('.sp-notice')).not.toContainText(say.putAway('Request of a'));
  await expect(page.locator('.sp-notice')).not.toBeEmpty();
});

test('the search shows where its word stands, and Esc brings everything back', async ({
  page,
  daemon,
}) => {
  const answers = await openList(page, daemon, summaries);
  const status = page.locator('.sp-view [role="status"]');
  const all = await rows(page).count();
  answers.found = {
    word: 'cent',
    of: 5_000,
    hits: [
      { id: failed.page.id, in: 'command', text: 'grep -rn "cent" src', project: 'ledger' },
      {
        id: 'older',
        in: 'answer',
        text: `${'word '.repeat(60)}cent ${'word '.repeat(60)}`,
        title: 'Round the tide table',
        project: 'harbor',
        last: '2025-03-04T09:00:00.000Z',
      },
    ],
    part: 0,
    waiting: 12,
  };
  await page.keyboard.press('/');
  await page.keyboard.type('cent');
  await expect(rows(page)).toHaveCount(2);
  await expect(status).toHaveText(say.found(answers.found));
  await expect(page.locator('.sp-list')).toContainText(say.unsearched(answers.found) ?? '');
  await expect(rowOf(page, failed.page.id).locator('mark')).toHaveText('cent');
  await expect(rowOf(page, 'older')).toContainText('Round the tide table');
  await expect(rowOf(page, 'older').locator('.sp-hit')).toHaveText(/^…word .* cent .* word…$/);

  // What needs somebody stands first, and the other one under the name of its project.
  await expect(page.locator('.sp-group h2 .sp-group-title')).toHaveText([NAMES.needsYou, 'harbor']);
  await page.keyboard.press('Escape');
  await expect(rows(page)).toHaveCount(all);
  await expect(status).toHaveText(say.many(summaries.length, 'session'));

  await page.keyboard.type('cent');
  await expect(rows(page)).toHaveCount(2);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(failed.page.id)));
  // Going back leads to what was found.
  await page.goBack();
  await expect(field(page)).toHaveValue('cent');
  await expect(rows(page)).toHaveCount(2);
});

test('Esc that ends a word of an input method leaves the field as it is', async ({
  page,
  daemon,
}) => {
  await openList(page, daemon, summaries);
  await field(page).fill('にほん');
  for (const told of [{ isComposing: true }, { keyCode: 229 }]) {
    await field(page).evaluate(
      (input, more) =>
        input.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...more }),
        ),
      told,
    );
    await expect(field(page)).toHaveValue('にほん');
    await expect(field(page)).toBeFocused();
  }
  await field(page).press('Escape');
  await expect(field(page)).toHaveValue('');
});

test('Enter opens a session only when it was found for the word in the field', async ({
  page,
  daemon,
}) => {
  const answers = await openList(page, daemon, summaries);
  const status = page.locator('.sp-view [role="status"]');
  const list = page.url();
  const all = await rows(page).count();
  const searchFor = async (word: string) => {
    await field(page).fill(word);
    await page.keyboard.press('Enter');
  };
  const nothingOpened = async () => {
    await expect(field(page)).toBeFocused();
    expect(page.url()).toBe(list);
  };

  // The search fails: these are all sessions, and none of them was found.
  await searchFor('euro');
  const { length } = summaries;
  await expect(status).toHaveText(
    `${say.notDone('search', 'error')} ${say.unfound(length, length)}`,
  );
  await expect(rows(page)).toHaveCount(all);
  await nothingOpened();

  answers.found = exampleFound.none;
  await searchFor(exampleFound.none.word);
  await expect(status).toHaveText(say.found(exampleFound.none));
  await expect(rows(page)).toHaveCount(0);
  await nothingOpened();

  // Pressed before the answer is there, it waits for it.
  await field(page).fill('');
  await expect(rows(page)).toHaveCount(all);
  let answer = () => {};
  answers.searchedBy = new Promise((done) => {
    answer = done;
  });
  answers.found = {
    word: 'cent',
    of: 28,
    hits: [{ id: failed.page.id, in: 'command', text: 'grep -rn "cent" src', project: 'ledger' }],
    part: 0,
    waiting: 0,
  };
  await searchFor('cent');
  await expect.poll(() => answers.searched).toContain('cent');
  await expect(status).toHaveText(say.searching(0, summaries.length) ?? '');
  await expect(rows(page)).toHaveCount(all);
  await nothingOpened();
  answer();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(failed.page.id)));
});

test('going back leads to the place where one was', async ({ page, daemon }) => {
  const many = Array.from({ length: 40 }, (_, at) => session(`s${at}`, at));
  await openList(page, daemon, [...many, exampleSummary(failed)]);
  const list = page.locator('.sp-list');
  const goAndComeBack = async (row: Locator) => {
    await row.press('Enter');
    await expect(page.locator('.sp-session')).toBeVisible();
    await expect(list).toHaveCount(0);
    await page.goBack();
    await expect(list).toBeVisible();
    await expect(row).toBeFocused();
  };
  await list.locator('summary').first().click();
  const row = link(list, 's30');
  await row.evaluate((one) => one.scrollIntoView({ block: 'center' }));
  const before = await topOf(row);
  await goAndComeBack(row);
  expect(Math.abs((await topOf(row)) - before)).toBeLessThanOrEqual(1);
  // It is the place in the list that comes back, and not only the row, also for one who is quick.
  await list.evaluate((one) => {
    one.scrollTo(0, 100);
    one.querySelector<HTMLElement>('[data-session="s2"] > a')?.click();
  });
  await expect(page.locator('.sp-session')).toBeVisible();
  await expect(list).toHaveCount(0);
  await page.goBack();
  await expect(link(list, 's2')).toBeFocused();
  await expect(list).toHaveJSProperty('scrollTop', 100);
});

test('no row moves under the pointer or under the keyboard', async ({ page, daemon }) => {
  // Lower than the list in every state, because a list that fits its window cannot hold anything.
  await page.setViewportSize({ width: 1440, height: 420 });
  const works = (id: string, minutes: number, more: Partial<SessionSummary> = {}) =>
    session(id, minutes, { row: { ...atWork.row, first: `Request of ${id}.` }, ...more });
  const needs = (id: string) =>
    session(id, 0, { row: { ...permission.row, first: `Request of ${id}.` } });
  const answers = await openList(page, daemon, [
    ...Array.from({ length: 9 }, (_, at) => works(`w${at}`, at)),
    ...Array.from({ length: 12 }, (_, at) => session(`s${at}`, 60 + at)),
  ]);
  // With some fonts a row is no whole number of pixels high, and WebKit scrolls by whole ones.
  await page.addStyleTag({ content: '[data-session] { height: 30.35px; }' });
  const under = rowOf(page, 'w5');
  await link(page, 'w5').hover();
  const before = await topOf(under);
  // Others come in above it, and it would go to the top itself.
  for (const id of ['n1', 'n2', 'n3']) await answers.tell({ type: 'session', summary: needs(id) });
  await answers.tell({ type: 'session', summary: needs('w5') });
  await expect(rowOf(page, 'n3')).toBeAttached();
  await expect(under).toContainText('Asks for permission');
  expect(Math.abs((await topOf(under)) - before)).toBeLessThanOrEqual(1);
  await expect(rowOf(group(page, passed.page.project), 'w5')).toBeAttached();
  await page.mouse.move(0, 0);
  await expect(rowOf(group(page, NAMES.needsYou), 'w5')).toBeAttached();

  // The same for the keyboard, which also keeps its row when ten others stand before it.
  await link(page, 'w8').focus();
  const at = await topOf(rowOf(page, 'w8'));
  for (const id of ['x1', 'x2', 'x3', 'x4']) {
    await answers.tell({ type: 'session', summary: works(id, 0) });
    await expect(rowOf(page, id)).toBeAttached();
  }
  await expect(link(page, 'w8')).toBeFocused();
  expect(Math.abs((await topOf(rowOf(page, 'w8'))) - at)).toBeLessThanOrEqual(1);
});

test('the keyboard goes with its row while the person is in another window', async ({
  page,
  daemon,
}) => {
  const works = (id: string, minutes: number) => session(id, minutes, { row: atWork.row });
  const answers = await openList(page, daemon, [
    works('w1', 1),
    works('w2', 2),
    ...Array.from({ length: 5 }, (_, at) => session(`s${at}`, 60 + at)),
  ]);
  const isDone = async (id: string, minutes: number) => {
    await answers.tell({ type: 'session', summary: session(id, minutes) });
    await expect(rowOf(page, id)).toContainText(`Request of ${id}.`);
    await expect(rowOf(page, id).getByRole('img', { name: NAMES.working })).toHaveCount(0);
  };
  // This is all that a page hears when another window gets the keyboard.
  const leave = (id: string) =>
    link(page, id).evaluate((row) =>
      row.dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
    );

  await link(page, 'w2').focus();
  await leave('w2');
  await isDone('w2', 10);
  await expect(link(page, 'w2')).toBeFocused();
  await page.keyboard.press('j');
  await expect(link(page, 's0')).toBeFocused();

  await link(page, 'w1').focus();
  await turn(page, 'hidden');
  await isDone('w1', 5);
  await turn(page, 'visible');
  await expect(link(page, 'w1')).toBeFocused();
  await page.keyboard.press('j');
  await expect(link(page, 'w2')).toBeFocused();

  // Nor does its row go into a fold.
  await link(page, 's1').focus();
  await leave('s1');
  for (const at of Array.from({ length: 12 }).keys())
    await answers.tell({ type: 'session', summary: session(`n${at}`, at / 10) });
  await expect(rowOf(page, 'n11')).toBeAttached();
  await expect(link(page, 's1')).toBeFocused();
});

test('a paired device reads the list and archives nothing', async ({ page, daemon }) => {
  await page.route(/\/api\/info$/, async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ json: { ...(await answer.json()), authRealm: 'companion-readonly' } });
  });
  const answers = await openList(page, daemon, summaries);
  // That it only reads does not take the room of the search, also not on a phone.
  await expect(page.getByText(NAMES.readOnly)).toBeVisible();
  const search = await page.locator('.sp-find input').boundingBox();
  expect(search?.width).toBeGreaterThan(180);
  await link(page, passed.page.id).focus();
  await page.keyboard.press('e');
  await page.keyboard.press('j');
  await expect(link(page, passed.page.id)).not.toBeFocused();
  expect(answers.pressed).toEqual([]);
});

test('2,000 sessions come in at once, and the list goes on answering', async ({ page, daemon }) => {
  const many = Array.from({ length: 2_000 }, (_, at) => session(`s${at}`, at * 3));
  await openList(page, daemon, many, { total: 7_000 });
  await expect(page.locator('.sp-list')).toContainText(say.newest(2_000, 7_000) ?? '');
  // Only what is in sight is drawn.
  expect(await rows(page).count()).toBeLessThanOrEqual(30);
  await page.locator('.sp-list .sp-group > .sp-others > summary').first().click();
  await expect.poll(() => rows(page).count()).toBeGreaterThan(30);
});

test.describe('beside a session', () => {
  test.skip(({ viewport }) => (viewport?.width ?? 0) < 1100, 'there is no room for it');

  /** What stands cut off at the beginning of the list, unless the open row is its last and it goes no further. */
  const cutOff = (page: Page) =>
    page.locator('.sp-beside-scroll').evaluate((nav) => {
      if (Array.from(nav.querySelectorAll('.sp-row')).at(-1)?.querySelector('[aria-current]'))
        return [];
      const { top } = nav.getBoundingClientRect();
      return Array.from(nav.querySelectorAll('h2, .sp-row'))
        .map((part) => ({ place: part.getBoundingClientRect(), text: part.textContent }))
        .filter(({ place }) => place.top < top && place.bottom > top + 8)
        .map(({ text }) => text);
    });

  test('the open session stands there whole, and the list begins with a whole row', async ({
    page,
    daemon,
  }) => {
    test.slow();
    // In some of these windows a high row stands where the list would begin.
    const places = [passed, failed, questions, heard, named, noCheck].flatMap((one) =>
      [720, 900].map((height) => ({ one, height })),
    );
    for (const { one, height } of places) {
      await page.setViewportSize({ width: 1440, height });
      // Otherwise the list stays where it was for the session before, when the next one is in sight.
      await page.goto('about:blank');
      await openList(page, daemon, summaries, { at: one.page.id });
      const list = page.locator('.sp-beside');
      await expect(rowOf(list, one.page.id).locator('[aria-current]')).toHaveCount(1);
      await expect(list.locator('[aria-current="true"]')).toBeInViewport({ ratio: 1 });
      const what = `${one.page.id} in a window ${height} high`;
      await expect.poll(() => cutOff(page), what).toEqual([]);
    }
  });

  test('the list begins with a whole row also when late letters make it shorter', async ({
    page,
    daemon,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openList(page, daemon, summaries, { at: noCheck.page.id });
    const current = page.locator('.sp-beside [aria-current="true"]');
    await expect(current).toBeInViewport({ ratio: 1 });
    const before = await page.locator('.sp-beside-scroll').evaluate((nav) => nav.scrollTop);
    // Lower rows, as other letters give them. The browser then moves the list to its new end.
    await page.addStyleTag({ content: '.sp-beside .sp-row > a { height: 22px }' });
    const moved = await page.locator('.sp-beside-scroll').evaluate(async (nav) => {
      for (const _ of [1, 2]) await new Promise(requestAnimationFrame);
      return nav.scrollTop;
    });
    expect(moved).toBeLessThanOrEqual(before);
    await page.evaluate(async () => {
      const late = new FontFace('Late', 'url(/fonts/geist-latin.woff2)');
      document.fonts.add(late);
      await late.load();
    });
    await expect.poll(() => cutOff(page)).toEqual([]);
    await expect(current).toBeInViewport({ ratio: 1 });
  });

  test('the open session stays in sight when what is known of it comes after the list', async ({
    page,
    daemon,
  }) => {
    const bare = summaries.map(({ row: _, ...one }) => one);
    const answers = await openList(page, daemon, bare, { at: changedAfter.page.id });
    const current = page.locator('.sp-beside [aria-current="true"]');
    await expect(current).toBeInViewport({ ratio: 1 });
    for (const summary of summaries) await answers.tell({ type: 'session', summary });
    await expect(page.locator('.sp-beside')).toContainText(NAMES.needsYou);
    await expect(current).toBeInViewport({ ratio: 1 });

    // Whoever scrolled looks for something else, and the list stays there.
    const list = page.locator('.sp-beside-scroll');
    await list.hover();
    await page.mouse.wheel(0, 900);
    await expect(current).not.toBeInViewport();
    await page.mouse.move(700, 450);
    const down = await list.evaluate((one) => one.scrollTop);
    await answers.tell({
      type: 'session',
      summary: { ...exampleSummary(changedAfter), row: passed.row },
    });
    const behind = group(page, NAMES.needsYou);
    await expect(rowOf(behind, changedAfter.page.id)).toHaveCount(0);
    expect(await list.evaluate((one) => one.scrollTop)).toBeGreaterThan(down / 2);
  });

  test('nothing in it is hard to read or without a name, in every light', async ({
    page,
    daemon,
  }) => {
    await openList(page, daemon, [...summaries, unreadableSummary], { at: passed.page.id });
    for (const [colorScheme, contrast] of [
      ['light', 'no-preference'],
      ['dark', 'no-preference'],
      ['light', 'more'],
      ['dark', 'more'],
    ] as const) {
      await page.emulateMedia({ colorScheme, contrast, reducedMotion: 'reduce' });
      const { violations } = await new AxeBuilder({ page }).include('.sp-beside').analyze();
      expect(
        violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`),
        `${colorScheme}, contrast ${contrast}`,
      ).toEqual([]);
    }
  });

  test('its rows keep a long link in one line', async ({ page, daemon }) => {
    const { first } = examplePages.link.row;
    const row = { ...passed.row, name: 'Check the export', first };
    await openList(page, daemon, [session('linked', 1, { row })], { at: 'linked' });
    const title = page.locator('.sp-beside .sp-row-title').first();
    await expect(title).toBeVisible();
    const lines = await title.evaluate(
      (one) => one.clientHeight / Number.parseFloat(getComputedStyle(one).lineHeight),
    );
    expect(lines).toBeLessThanOrEqual(1.5);
  });

  test('a line in it that is too long ends in dots', async ({ page, daemon }) => {
    const titleText = 'Before the office gets the two files of this month and more words';
    const row = { ...passed.row, name: titleText };
    await openList(page, daemon, [session('long', 1, { row })], { at: 'long' });
    const title = page.locator('.sp-beside .sp-row-title').first();
    await expect(title).toContainText(titleText);
    const [display, dots, tooLong] = await title.evaluate((one) => {
      const { display, textOverflow } = getComputedStyle(one);
      return [display, textOverflow, one.scrollWidth > one.clientWidth];
    });
    expect([display, dots, tooLong]).toEqual(['block', 'ellipsis', true]);
  });

  test('a session that is folded away stands there opened', async ({ page, daemon }) => {
    const many = Array.from({ length: 40 }, (_, at) => session(`s${at}`, at));
    await openList(page, daemon, many, { at: 's30' });
    const current = page.locator('.sp-beside [aria-current="true"]');
    await expect(current).toContainText('Request of s30.');
    await expect(current).toBeInViewport({ ratio: 1 });
    // What opens the others is high enough to be pressed.
    const others = page.locator('.sp-beside .sp-others > summary');
    for (const one of await others.all())
      expect((await one.boundingBox())?.height).toBeGreaterThanOrEqual(24);
    expect(await others.count()).toBeGreaterThan(0);
  });

  for (const by of ['Enter', 'a press'])
    test(`its search shows what it finds in its place, and ${by} opens it`, async ({
      page,
      daemon,
    }) => {
      const answers = await openList(page, daemon, summaries, { at: passed.page.id });
      answers.found = {
        word: 'cent',
        of: 28,
        hits: [{ id: failed.page.id, in: 'answer', text: 'half a cent', project: 'ledger' }],
        part: 0,
        waiting: 0,
      };
      const beside = page.locator('.sp-beside');
      const typed = beside.getByRole('searchbox');
      await page.keyboard.press('/');
      await expect(typed).toBeFocused();
      await page.keyboard.type('cent');
      await expect(rows(beside)).toHaveCount(1);
      await expect(rowOf(beside, failed.page.id).locator('mark')).toHaveText('cent');
      // The session that is open stays open meanwhile.
      const place = (id: string) => `#/s/${encodeURIComponent(id)}`;
      expect(new URL(page.url()).hash).toBe(place(passed.page.id));
      if (by === 'Enter') await page.keyboard.press('Enter');
      else await link(beside, failed.page.id).click();
      await expect.poll(() => new URL(page.url()).hash).toBe(place(failed.page.id));
      await expect(typed).toHaveValue('cent');
      // The word goes to the daemon only. The address, which the browser remembers, does not hold it.
      expect(page.url()).not.toContain('cent');
    });
});
