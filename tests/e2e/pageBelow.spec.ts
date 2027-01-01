import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { LABELS, wordsIn } from '../../packages/core/dist/facts/index.js';
import { type ExamplePage, examplePages } from '../../packages/core/dist/testing/examplePages.js';
import type { WayHelper, WayStep } from '../../packages/protocol/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import {
  answerWith,
  type BrowserDaemon,
  expect,
  openAddress,
  pageAddress,
  test,
} from './fixtures.ts';

const { changedAfter, failed, long, numbers, odd, passed, requests, withheld } = examplePages;
const say = wordsIn(undefined);
const main = (page: Page) => page.locator('main');
/** What Salidium recorded, beside the words. On a narrow window it is one line over them. */
const record = (page: Page) => page.locator('.sp-record');
const at = (page: Page, place: string) => page.locator(`[id="${place}"]`);
const file = (page: Page, path: string) => at(page, `file-${encodeURIComponent(path)}`);
const step = (page: Page, id: string) => at(page, `step-${encodeURIComponent(id)}`);
const press = (page: Page, name: string | undefined) =>
  page.getByRole('button', { name: name ?? '', exact: true });
const isOpen = (fold: ReturnType<typeof at>) => expect(fold).toHaveAttribute('open', '');
const WIDTHS = [320, 390, 900, 1440];

const changed = (example: ExamplePage, change: Partial<ExamplePage['page']>): ExamplePage => ({
  ...example,
  page: { ...example.page, ...change },
});

/** The page of an example in front of a daemon that also gives what comes on a press. */
async function openPage(page: Page, daemon: BrowserDaemon, example: ExamplePage) {
  const answers = { ...example, asked: [] as string[] };
  const daemonAnswers = await answerWith(page, daemon, [example]);
  await page.route(/\/page\/(?:steps|more|turn|step|lines)\?/, (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const what = pathname.split('/').at(-1);
    answers.asked.push(`${what}?${searchParams}`);
    const { ways, more, page: shown } = answers;
    const id = searchParams.get('step');
    const holds = ways.find((way) =>
      way.entries.some(
        (one) => one.id === id || (one.is === 'helper' && one.steps.some((s) => s.id === id)),
      ),
    );
    const json = {
      steps: id ? holds : ways.find(({ turn }) => turn === searchParams.get('turn')),
      more,
      turn: shown.turns.find((turn) => turn.id === searchParams.get('id')),
      step: undefined,
      lines: undefined,
    }[what as 'steps' | 'more' | 'turn' | 'step' | 'lines'];
    return route.fulfill(json ? { json } : { status: 404 });
  });
  await openAddress(page, pageAddress(daemon, example.page.id));
  await expect(main(page).locator('.sp-hero')).toBeVisible();
  return { answers, show: daemonAnswers.show };
}

/** Brings out the lines of the record where only what they came to stands there. */
async function bringOut(page: Page) {
  const lines = record(page).locator('.sp-track');
  if (await lines.isVisible()) return;
  await record(page).locator('.sp-finding').click();
  await expect(lines).toBeVisible();
}

/** Opens all steps, to which the menu leads. */
async function openSteps(page: Page) {
  await page.getByRole('button', { name: NAMES.details, exact: true }).click();
  await page.getByRole('button', { name: NAMES.allSteps, exact: true }).click();
  await expect(page.locator('#way .sp-ledger').first()).toBeVisible();
}

/** The record has two faces: its own lines, and all steps in their place. */
const FACES = { 'the record': bringOut, 'all steps': openSteps };

/** Opens every fold that is seen, also those inside others and those that come with a press. */
async function openAll(page: Page) {
  const closed = record(page).locator('details:not([open])').filter({ visible: true });
  if ((await closed.count()) > 0) await page.keyboard.press('a');
  await expect(closed).toHaveCount(0);
}

/** What axe finds in the record. */
async function faults(page: Page) {
  const { violations } = await new AxeBuilder({ page }).include('.sp-record').analyze();
  return violations.map(({ id, nodes }) => `${id}: ${nodes[0]?.html}`);
}

for (const [name, example] of Object.entries({
  long,
  numbers,
  odd,
  requests,
  withheld,
  changedAfter,
}))
  for (const [face, bring] of Object.entries(FACES))
    test(`${face} of ${name} fits at every width with everything open, in every light`, async ({
      page,
      daemon,
    }) => {
      test.slow();
      // Without motion the colours are those of the other light at once.
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await openPage(page, daemon, example);
      await bring(page);
      await openAll(page);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 900 });
        await bringOut(page);
        const over = await page.evaluate(() =>
          Array.from(document.querySelectorAll('.sp-record *'))
            .filter((one) => {
              const { left, right, width } = one.getBoundingClientRect();
              return width > 0 && !one.closest('pre') && (left < -1 || right > innerWidth + 1);
            })
            .map((one) => `${one.className} ${one.textContent?.slice(0, 40)}`),
        );
        expect(over, `${width} wide`).toEqual([]);
        expect(await faults(page), `${width} wide`).toEqual([]);
      }
      // The colours are the same at every width.
      for (const [colorScheme, contrast] of [
        ['dark', 'no-preference'],
        ['light', 'more'],
        ['dark', 'more'],
      ] as const) {
        await page.emulateMedia({ colorScheme, contrast, reducedMotion: 'reduce' });
        expect(await faults(page), `${colorScheme}, contrast ${contrast}`).toEqual([]);
      }
    });

test('with the wide spacing of a reader no word stands over what is beside it', async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 320, height: 800 });
  for (const example of [long, odd]) {
    await openPage(page, daemon, example);
    // The spacing that a page has to bear, by WCAG 1.4.12.
    await page.addStyleTag({
      content: '.sp * { letter-spacing: 0.12em !important; word-spacing: 0.16em !important; }',
    });
    for (const [face, bring] of Object.entries(FACES)) {
      await bring(page);
      await openAll(page);
      const over = await page.evaluate(() =>
        Array.from(document.querySelectorAll(':is(.sp-main, .sp-record) summary > :not(time)'))
          .filter((one) => {
            const { display, overflowX } = getComputedStyle(one);
            const isBox = display !== 'inline' && display !== 'none' && overflowX === 'visible';
            return isBox && one.scrollWidth > one.clientWidth + 1;
          })
          .map((one) => `${one.className} ${one.textContent?.slice(0, 40)}`),
      );
      expect(over, `${face} of ${example.page.id}`).toEqual([]);
    }
  }
});

test('on a phone everything in the record that is pressed is at least 36 high', async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const example of [long, numbers, requests]) {
    await openPage(page, daemon, example);
    for (const [face, bring] of Object.entries(FACES)) {
      await bring(page);
      await openAll(page);
      const low = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.sp-record :is(a, button, summary)'))
          .filter((one) => one.checkVisibility() && one.getBoundingClientRect().height < 36)
          .map((one) => `${one.className} ${one.textContent?.slice(0, 40)}`),
      );
      expect(low, `${face} of ${example.page.id}`).toEqual([]);
    }
  }
});

test('the keyboard stops at a printed text that scrolls, and at no other', async ({
  page,
  daemon,
}) => {
  const lines = Array.from({ length: 80 }, (_, n) => `line ${n + 1}`).join('\n');
  const [way] = failed.ways;
  const [first, second] = (way?.entries ?? []).filter((one) => one.is === 'step');
  if (!way || !first || !second) throw new Error('two steps are needed');
  const entries = [
    { ...first, printed: { text: lines, of: lines.length } },
    { ...second, printed: { text: 'line 1', of: 6 } },
  ];
  await openPage(page, daemon, { ...failed, ways: [{ ...way, entries }] });
  await openSteps(page);
  await openAll(page);
  const steps = page.locator('#way');
  const texts = steps.locator('.sp-out-text');
  await expect(texts).toHaveCount(2);
  await expect(steps.getByRole('group', { name: LABELS.output, exact: true })).toHaveCount(1);
  await expect(texts.first()).toHaveAttribute('tabindex', '0');
  await expect(texts.last()).not.toHaveAttribute('tabindex');
});

test('what is open stays open and at its place when the page changes', async ({ page, daemon }) => {
  // Without its step a file stands in a line of its own.
  const list = long.page.files.list.slice(0, 3).map((one) => ({ ...one, step: undefined }));
  const files = { ...long.page.files, list, more: 0 };
  const { answers, show } = await openPage(page, daemon, changed(long, { files }));
  await bringOut(page);
  const [first] = list;
  const row = file(page, first?.path ?? '');
  // It stands with others behind a line of its own. That is opened first.
  const around = row.locator('xpath=ancestor::details[not(@open)]');
  while ((await around.count()) > 0) await around.first().locator('> summary').click();
  await row.locator('> summary').click();
  const more = ['a', 'b'].map((name) => ({ ...first, path: `src/${name}.ts` })) as typeof list;
  show(changed(long, { files: { ...files, list: [...more, ...list] } }));
  await expect(file(page, 'src/a.ts')).toBeAttached();
  await isOpen(row);
  await openSteps(page);
  const test5 = step(page, 'sync-5');
  await test5.locator('> summary').click();
  await expect(test5).toContainText('npm test');
  // What stands at the top of the window is what somebody reads.
  await page.locator('#way').evaluate((one) => one.scrollIntoView());
  const placeOf = () => test5.evaluate((one) => one.getBoundingClientRect().top);
  const before = await placeOf();

  // A further step at the end.
  const [way] = long.ways;
  const last = way?.entries.at(-1) as WayStep;
  const later = { ...last, id: 'sync-9', title: 'Look once more' };
  answers.ways = [
    { ...way, turn: way?.turn ?? '', more: 0, entries: [...(way?.entries ?? []), later] },
  ];
  show(changed(long, { version: 'later-step', files: { ...files, list: [...more, ...list] } }));
  await expect(step(page, 'sync-9')).toBeAttached();
  await isOpen(test5);
  expect(Math.abs((await placeOf()) - before)).toBeLessThanOrEqual(1);
});

test('a file that changed after the check opens to its lines, by the keyboard too', async ({
  page,
  daemon,
}) => {
  await openPage(page, daemon, changedAfter);
  await bringOut(page);
  const path = changedAfter.page.facts.after[0]?.changed[0]?.path ?? '';
  await file(page, path).locator('> summary').press('Enter');
  await isOpen(file(page, path));
  await expect(file(page, path).locator('> summary')).toBeFocused();
  await expect(file(page, path)).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(file(page, path)).not.toHaveAttribute('open', '');
});

/** Opens the first check of the record, and presses what it ran. */
async function openCheck(page: Page) {
  const check = record(page)
    .locator('details')
    .filter({ has: page.locator('> summary.is-check') })
    .first();
  await check.locator('> summary').click();
  await check.locator('.sp-box-head .sp-go').click();
}

test('a check of the record leads to its step, whose request is loaded first', async ({
  page,
  daemon,
}) => {
  const { answers } = await openPage(page, daemon, passed);
  await bringOut(page);
  const id = passed.page.facts.runs[0]?.step ?? '';
  await openCheck(page);
  await isOpen(step(page, id));
  await expect(step(page, id).locator('> summary')).toBeFocused();
  expect(answers.asked).toContain(`steps?step=${id}`);
});

test('a run of a subagent leads to its step, however many stand before it', async ({
  page,
  daemon,
}) => {
  const [way] = long.ways;
  const helper = way?.entries.find((one) => one.id === 'agent-look');
  const [first] = helper?.is === 'helper' ? helper.steps : [];
  if (!way || helper?.is !== 'helper' || !first) throw new Error('no subagent');
  const far = { ...first, id: 'help-300' };
  const answer = (one: WayHelper) => ({
    ...way,
    entries: way.entries.map((entry) => (entry.id === one.id ? one : entry)),
  });
  const runs = long.page.facts.runs.map((run) => ({ ...run, step: far.id }));
  const whole = answer({ ...helper, steps: [...helper.steps, far] });
  await openPage(page, daemon, {
    ...changed(long, { facts: { ...long.page.facts, runs } }),
    ways: [answer({ ...helper, more: 1 }), whole],
  });
  await bringOut(page);
  await openCheck(page);
  await isOpen(step(page, helper.id));
  await isOpen(step(page, far.id));
  await expect(step(page, far.id).locator('> summary')).toBeFocused();
});

test('older requests come on a press and stand before the others', async ({ page, daemon }) => {
  await openPage(page, daemon, requests);
  await page.locator('#earlier > details > summary').click();
  await page.locator('#earlier .sp-older > summary').first().click();
  await press(page, say.older(2)).first().click();
  const names = page.locator('#earlier .sp-older .sp-older > summary');
  await expect(names.first()).toHaveText(requests.more?.turns?.[0]?.asked?.text ?? '');
  await expect(press(page, say.older(2))).toHaveCount(0);
});

test('a step says in words that it failed, was refused or did not apply', async ({
  page,
  daemon,
}) => {
  await openPage(page, daemon, long);
  await openSteps(page);
  for (const entry of long.ways[0]?.entries ?? []) {
    if (entry.is !== 'step' || entry.how === 'done') continue;
    const how = say.how(entry, false);
    await expect(step(page, entry.id).locator('> summary')).toContainText(how ?? '');
  }
});

test('a line that joins steps takes the keyboard along', async ({ page, daemon }) => {
  const [way] = passed.ways;
  const some = way?.entries.find((one) => one.is === 'step');
  if (!way || some?.is !== 'step') throw new Error('no step');
  const look = (n: number): WayStep => {
    const { commit, exit, ...plain } = some;
    return { ...plain, id: `look-${n}`, title: `Look ${n}`, how: 'done', runs: [], files: 0 };
  };
  const waysTo = (n: number) => [
    { ...way, entries: Array.from({ length: n }, (_, at) => look(at + 1)) },
  ];
  const { answers, show } = await openPage(page, daemon, { ...passed, ways: waysTo(2) });
  await openSteps(page);
  await step(page, 'look-2').locator('> summary').focus();
  answers.ways = waysTo(3);
  await show(changed(passed, { version: 'three' }));
  const line = page.locator('#way .sp-quiet > summary');
  await expect(line).toContainText(say.many(3, 'step') ?? '');
  await expect(line).toBeFocused();
});

test('the raw record of a step opens over the page', async ({ page, daemon }) => {
  await openPage(page, daemon, passed);
  await openSteps(page);
  const [first] = passed.ways[0]?.entries.filter((one) => one.is === 'step') ?? [];
  const row = step(page, first?.id ?? '');
  // It may stand among steps that only looked.
  await row.evaluate((one) => {
    for (let fold: Element | null = one; fold; fold = fold.parentElement)
      if (fold instanceof HTMLDetailsElement) fold.open = true;
  });
  await row.getByRole('button', { name: NAMES.rawRecord }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
});

test('a term is explained in the first session that uses it, and not in the next', async ({
  page,
  daemon,
}) => {
  const using = Object.values(examplePages).find(
    (one) => (say.words(one.page)?.list.length ?? 0) > 0,
  );
  if (!using) throw new Error('no example uses a term');
  const next = changed(using, { id: 'claude-code:next' });
  const title = say.words(using.page)?.title ?? '';
  await answerWith(page, daemon, [using, next]);
  await openAddress(page, pageAddress(daemon, using.page.id));
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await openAddress(page, pageAddress(daemon, next.page.id));
  await expect(main(page).locator('.sp-hero')).toBeVisible();
  await expect(page.getByRole('heading', { name: title })).toHaveCount(0);
});

test('words that run from right to left keep their direction below too', async ({
  page,
  daemon,
}) => {
  const [way] = passed.ways;
  const text = 'אני מחפש את הקובץ src/mail/reminder.ts לפני השינוי.';
  const entries = [
    { is: 'said' as const, id: 'rtl', at: passed.page.from ?? '', text },
    ...(way?.entries ?? []),
  ];
  await openPage(page, daemon, { ...passed, ways: [{ turn: way?.turn ?? '', entries, more: 0 }] });
  await openSteps(page);
  await expect(record(page).locator('.sp-said p', { hasText: 'אני' })).toHaveAttribute(
    'dir',
    'rtl',
  );
});
