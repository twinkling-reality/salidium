import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { LABELS, wordsIn } from '../../packages/core/dist/facts/index.js';
import { type ExamplePage, examplePages } from '../../packages/core/dist/testing/examplePages.js';
import { OPERATIONS_CONTRACT_VERSION } from '../../packages/protocol/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import { answerWith, expect, nextKey, openAddress, pageAddress, test } from './fixtures.ts';

const { passed, failed, newRequest, requests, heard, question, numbers } = examplePages;
const say = wordsIn(undefined, Date.now());
const press = (page: Page | Locator, name: string) =>
  page.getByRole('button', { name, exact: true });
const main = (page: Page) => page.locator('main');
/** What Salidium recorded, beside the words. On a narrow window it is one line over them. */
const record = (page: Page) => page.locator('.sp-record');
/** The lines of a file, which a press on its name opens in the record. */
const linesOf = (page: Page) => record(page).locator('details[open] .sp-diff');
/** With two titles an answer is short enough to be seen as it is. From three on they stand over it. */
const threeTitles = {
  ...numbers,
  page: {
    ...numbers.page,
    turns: numbers.page.turns.map((turn) => ({
      ...turn,
      answer: {
        at: '',
        ...turn.answer,
        text: `**In short**

It is done.

${turn.answer?.text}`,
      },
    })),
  },
};

/** The facts of the whole session and what can be done with it, behind the three dots. */
const details = (page: Page) => page.getByRole('dialog', { name: NAMES.details });
const openDetails = async (page: Page) => {
  await press(page, NAMES.details).press('Enter');
  await expect(details(page)).toBeVisible();
};
const inDetails = (page: Page, name: string) => press(details(page), name);

/** On a narrow window the record is one line over the words. A press brings out the rest. */
async function bringOut(page: Page) {
  // A new browser asks first whether the setup is due, and the page comes after the answer.
  await expect(record(page)).toBeAttached();
  const line = page.locator('.sp-finding[aria-expanded="false"]');
  if (await line.isVisible()) await line.click();
}

/** Brings the question to another agent into sight. It has the keyboard then. */
const showQuestion = async (page: Page) => {
  await openDetails(page);
  await inDetails(page, NAMES.askAnother).press('Enter');
  await expect(page.locator('.sp-ask')).toBeInViewport();
};

/** The words of a press as they are seen, without the unseen ending that says where it leads. */
const seenWords = (line: Locator) =>
  line.evaluate((one) => {
    const copy = one.cloneNode(true) as HTMLElement;
    for (const unseen of copy.querySelectorAll('.sp-unseen')) unseen.remove();
    return copy.textContent ?? '';
  });

/** The words of the last request. */
const request = ({ page }: ExamplePage) => page.turns.at(-1)?.asked?.text ?? '';

/*
 * The daemon has sessions of its own, which come into the list at any time, and an example that a test
 * has changed stands at its end from then on. So a test that goes from one session to the next takes
 * `failed` and `numbers`, which no test changes: `numbers` is the next one after `failed`.
 */

/** The address names this session, and its page stands there. */
const isOpen = async (page: Page, example: ExamplePage) => {
  const place = `#/s/${encodeURIComponent(example.page.id)}`;
  await expect.poll(() => new URL(page.url()).hash).toBe(place);
  await expect(main(page).locator('.sp-hero')).toBeVisible();
  const title = example.page.name ?? example.page.first;
  if (title) await expect(main(page).locator('h1')).toContainText(title.slice(0, 24));
};

/** A clipboard that keeps what it gets. For the real one only Chromium has a permission to give. */
const keepCopied = (page: Page) =>
  page.addInitScript(() => {
    let kept = '';
    const writeText = async (text: string) => {
      kept = text;
    };
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText, readText: async () => kept },
    });
  });

/** The same page of a session, with something changed in it. */
const changed = (example: ExamplePage, change: Partial<ExamplePage['page']>): ExamplePage => ({
  ...example,
  page: { ...example.page, ...change },
});

/** The example with an answer that is longer than any window, and a file to open in it. */
const PARAGRAPHS = Array.from({ length: 40 }, (_, n) => `Passage ${n + 1} says what was done.`);
const longAnswer = changed(passed, {
  turns: passed.page.turns.map((turn) => ({
    ...turn,
    answer: { at: turn.answer?.at ?? '', text: PARAGRAPHS.join('\n\n') },
  })),
});

test('the address of a session opens its page and keeps the address', async ({ page, daemon }) => {
  await answerWith(page, daemon, [passed, failed]);
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await expect(main(page)).toContainText(request(failed));
  expect(new URL(page.url()).hash).toBe(`#/s/${encodeURIComponent(failed.page.id)}`);
  await expect(page).toHaveTitle(`${failed.page.first} (${failed.page.project})`);

  await openAddress(page, pageAddress(daemon));
  await expect(page.getByRole('link', { name: passed.page.first })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/');
});

test('what somebody reads stays at its place when the page changes', async ({ page, daemon }) => {
  const daemonAnswers = await answerWith(page, daemon, [longAnswer]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const read = main(page).getByText('Passage 20 says what was done.');
  await read.evaluate((passage) => passage.scrollIntoView({ block: 'center' }));
  const placeOf = (of: Locator) => of.evaluate((passage) => passage.getBoundingClientRect().top);
  const before = await placeOf(read);

  // The agent waits: a box with its question comes in above everything else.
  daemonAnswers.show(changed(longAnswer, { state: 'waits', waits: question.page.waits }));
  await expect(main(page)).toContainText(question.page.waits?.words ?? '');
  expect(Math.abs((await placeOf(read)) - before)).toBeLessThanOrEqual(1);
});

test('what is open stays open when the page changes', async ({ page, daemon }) => {
  const daemonAnswers = await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const name = main(page).locator('button.sp-name').first();
  await name.click();
  await expect(name).toHaveAttribute('aria-expanded', 'true');
  const lines = linesOf(page);
  await expect(lines).toHaveCount(1);
  daemonAnswers.show(changed(passed, { branch: 'another-branch' }));
  await expect(details(page).or(page.locator('.sp-details dl'))).toContainText('another-branch');
  await expect(name).toHaveAttribute('aria-expanded', 'true');
  await expect(lines).toBeVisible();

  // What was opened holds its place, but at the top of the page it never hides that the agent waits.
  daemonAnswers.show(changed(passed, { state: 'waits', waits: question.page.waits }));
  await expect(main(page)).toContainText(question.page.waits?.words ?? '');
  const finding = record(page).locator('.sp-finding');
  await expect(finding).toContainText('Waiting for your answer');
  await expect(finding).toBeInViewport();
  await expect(lines).toBeVisible();
  // The record leads to the question, also when it stands under the edge.
  await record(page).getByRole('button', { name: 'Asks you' }).click();
  await expect(main(page).getByText(question.page.waits?.words ?? '')).toBeInViewport();
});

test('a wait that has ended moves nothing that is open', async ({ page, daemon }) => {
  // The record opens with motion, which would still move the words when their place is measured.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const daemonAnswers = await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const name = main(page).locator('button.sp-name').first();
  await name.click();
  await expect(linesOf(page)).toHaveCount(1);
  const placeOf = () => name.evaluate((press) => press.getBoundingClientRect().top);
  const before = await placeOf();

  // It is said over everything else, but nobody has to answer it now.
  const { waits } = question.page;
  daemonAnswers.show(changed(passed, { state: 'ended', waits }));
  await expect(main(page)).toContainText(waits?.words ?? '');
  expect(Math.abs((await placeOf()) - before)).toBeLessThanOrEqual(1);
});

test('a session that is deleted while its page is open says so', async ({ page, daemon }) => {
  const daemonAnswers = await answerWith(page, daemon, [passed, failed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  await isOpen(page, passed);
  const place = `#/s/${encodeURIComponent(failed.page.id)}`;
  daemonAnswers.remove(passed);
  await expect(main(page)).toContainText(say.deleted());
  await expect(main(page).locator('.sp-hero')).toHaveCount(0);

  // The way on stays by keyboard.
  await page.keyboard.press('j');
  await expect.poll(() => new URL(page.url()).hash).toBe(place);
});

test('an address without a session leads back to the sessions', async ({ page, daemon }) => {
  await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, 'claude-code:nobody'));
  await main(page).getByRole('button', { name: LABELS.sessions, exact: true }).click();
  await expect(page.getByRole('link', { name: passed.page.first })).toBeVisible();
  expect(new URL(page.url()).hash).toBe('#/');
});

test('a page that a newer daemon answers in another form asks to be loaded again', async ({
  page,
  daemon,
}) => {
  const daemonAnswers = await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  await isOpen(page, passed);
  daemonAnswers.show(changed(passed, { format: 2 as 1 }));
  await expect(page.getByRole('status').filter({ hasText: say.outdated() })).toBeVisible();
  // What stood there can still be read.
  await expect(main(page).locator('.sp-hero')).toBeVisible();
  daemonAnswers.show(passed);
  await press(page, NAMES.reload).click();
  await expect(main(page).locator('.sp-hero')).toBeVisible();
  await expect(page.getByText(say.outdated())).toHaveCount(0);
});

test('a new request comes at the top at once, and else waits for a press', async ({
  page,
  daemon,
}) => {
  const asked = newRequest.page.turns.at(-1);
  const line = press(page, say.asksNow(asked?.at ?? ''));
  const daemonAnswers = await answerWith(page, daemon, [longAnswer]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const read = main(page).getByText('Passage 30 says what was done.');
  await read.scrollIntoViewIfNeeded();
  daemonAnswers.show(newRequest);
  await expect(line).toBeVisible();
  await expect(read).toBeInViewport();
  await line.click();
  await expect(main(page)).toContainText(asked?.asked?.text ?? '');
  await expect(line).toHaveCount(0);
  expect(await main(page).evaluate((pane) => pane.scrollTop)).toBe(0);

  daemonAnswers.show(passed);
  await expect(main(page)).toContainText(request(passed));
  await expect(main(page)).not.toContainText(asked?.asked?.text ?? '');
});

test('a new request waits for a press while the lines of a file are open', async ({
  page,
  daemon,
}) => {
  const daemonAnswers = await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const name = main(page).locator('button.sp-name').first();
  await name.click();
  const asked = newRequest.page.turns.at(-1);
  daemonAnswers.show(newRequest);
  await expect(press(page, say.asksNow(asked?.at ?? ''))).toBeVisible();
  await expect(name).toHaveAttribute('aria-expanded', 'true');
  await expect(main(page)).not.toContainText(asked?.asked?.text ?? '');
});

test('a new request waits while the keyboard stands on something, and not after a click', async ({
  page,
  daemon,
}) => {
  await keepCopied(page);
  const copied = changed(passed, { ask: { can: 'copy', because: 'no-program' } });
  const daemonAnswers = await answerWith(page, daemon, [copied]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const copy = press(page, NAMES.copyQuestion);
  await showQuestion(page);
  await expect(copy).toBeFocused();
  await copy.press('Shift');
  const asked = newRequest.page.turns.at(-1);
  const line = press(page, say.asksNow(asked?.at ?? ''));
  daemonAnswers.show(newRequest);
  await expect(line).toBeVisible();
  await expect(copy).toBeFocused();
  await line.press('Enter');
  await expect(main(page)).toContainText(asked?.asked?.text ?? '');
  await expect(main(page)).toBeFocused();

  daemonAnswers.show(copied);
  await copy.click();
  await expect(copy).toContainText(LABELS.copied);
  daemonAnswers.show(newRequest);
  await expect(main(page)).toContainText(asked?.asked?.text ?? '');
  await expect(line).toHaveCount(0);
  expect(await main(page).evaluate((pane) => pane.scrollTop)).toBe(0);
});

test('the keyboard stays on the same thing when a new page takes its place', async ({
  page,
  daemon,
}) => {
  const daemonAnswers = await answerWith(page, daemon, [failed, threeTitles]);
  await openAddress(page, pageAddress(daemon, failed.page.id));
  const failure = record(page)
    .locator('summary')
    .filter({ has: page.locator('.sp-bad') })
    .first();
  const words = (await failure.locator('.sp-ln-name').textContent()) ?? '';
  await bringOut(page);
  await failure.focus();
  const { facts } = failed.page;
  // The same checks ran again.
  const at = new Date(Date.parse(failed.page.last ?? '') + 60_000).toISOString();
  const runs = facts.runs.map((run) => ({ ...run, at }));
  daemonAnswers.show(changed(failed, { facts: { ...facts, runs } }));
  await expect(failure.locator('time')).toHaveText(say.clock(at));
  await expect(failure.locator('.sp-ln-name')).toHaveText(words);
  await expect(failure).toBeFocused();

  await openAddress(page, pageAddress(daemon, numbers.page.id));
  await isOpen(page, numbers);
  const titles = main(page).locator('.sp-titles button');
  const last = await seenWords(titles.last());
  await titles.last().focus();
  const answers = (change: (text: string) => string) =>
    changed(threeTitles, {
      turns: threeTitles.page.turns.map((turn) => ({
        ...turn,
        answer: { at: turn.answer?.at ?? '', text: change(turn.answer?.text ?? '') },
      })),
    });
  daemonAnswers.show(
    answers((text) => text.replace(`**${last}**`, `**More**\n\nIt is.\n\n**${last}**`)),
  );
  await expect(titles.filter({ hasText: 'More' })).toBeVisible();
  expect(await seenWords(titles.last())).toBe(last);
  await expect(titles.last()).toBeFocused();
  daemonAnswers.show(answers(() => 'All prices are whole cents now.'));
  await expect(titles).toHaveCount(0);
  await expect(main(page)).toBeFocused();
});

test('what a press takes away hands the keyboard on', async ({ page, daemon }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const [turn] = longAnswer.page.turns;
  const part = {
    at: turn?.answer?.at ?? '',
    text: PARAGRAPHS.slice(0, 12).join('\n\n'),
    left: 1_200,
  };
  const short = changed(passed, {
    turns: passed.page.turns.map((one) => ({ ...one, answer: part })),
  });
  const daemonAnswers = await answerWith(page, daemon, [short]);
  await page.route(/\/page\/turn\?/, (route) => route.fulfill({ json: turn }));
  await page.route(/\/another-agent$/, (route) => route.fulfill({ status: 202, json: {} }));
  await openAddress(page, pageAddress(daemon, passed.page.id));

  await showQuestion(page);
  const ask = press(main(page), NAMES.askAnother);
  await expect(ask).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(press(page, LABELS.stop)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(ask).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(press(page, LABELS.stop)).toBeFocused();
  const [answered] = heard.page.turns.slice(-1);
  if (!answered) throw new Error('nobody has answered in this example');
  daemonAnswers.show(
    changed(short, {
      turns: short.page.turns.map((one) => ({ ...one, heard: answered.heard })),
      ask: heard.page.ask,
    }),
  );
  await expect(main(page).getByText(say.came(answered) ?? '')).toBeFocused();

  await press(main(page), say.left(part) ?? '').press('Enter');
  await expect(main(page)).toContainText(PARAGRAPHS[39] ?? '');
  await expect(main(page).getByText(PARAGRAPHS[11] ?? '')).toBeFocused();

  await page.locator('.sp-beside a').first().focus();
  await page.keyboard.press('l');
  await expect(page.locator('.sp-beside')).toHaveCount(0);
  await expect(page.locator('.sp-logo:visible, main').first()).toBeFocused();
});

test('a and Esc open and close, and Esc never leaves the page', async ({ page, daemon }) => {
  await answerWith(page, daemon, [failed]);
  await openAddress(page, pageAddress(daemon, failed.page.id));
  const parts = page.locator(':is(.sp-main, .sp-record)');
  // All steps are asked for in the menu, so the key leaves them closed.
  const folds = parts.locator('details:not(.sp-way)');
  await expect(folds.first()).toBeAttached();
  const open = parts.locator('details[open]');
  await page.keyboard.press('a');
  await expect(open).toHaveCount(await folds.count());
  await parts.locator('details button').last().focus();
  await page.keyboard.press('a');
  await expect(open).toHaveCount(0);
  await expect(parts.locator(':is(summary, .sp-finding):focus')).toBeVisible();

  await bringOut(page);
  await folds.first().locator('summary').press('Enter');
  await expect(open).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(open).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.sp-finding[aria-expanded="true"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(main(page).locator('h1')).toContainText(failed.page.name ?? failed.page.first ?? '');
});

test('all steps stand in the place of the record until they close or a line is sought', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  await bringOut(page);
  const steps = record(page).locator('.sp-way');
  const lines = record(page).locator('.sp-ln-of:not(.sp-way, .sp-way *)');
  const count = await lines.count();
  const areSeen = (seen: number) => expect(lines.filter({ visible: true })).toHaveCount(seen);
  const ask = async () => {
    await openDetails(page);
    await inDetails(page, NAMES.allSteps).click();
    await expect(steps).toHaveAttribute('open');
    await areSeen(0);
  };
  expect(count).toBeGreaterThan(0);
  await areSeen(count);

  await ask();
  // The key opens and closes what stands there. It opens no line that is hidden, and the steps stay.
  const inside = steps.locator('details');
  await page.keyboard.press('a');
  await expect(inside.and(page.locator(':not([open])'))).toHaveCount(0);
  await expect(lines.and(page.locator('[open]'))).toHaveCount(0);
  await page.keyboard.press('a');
  await expect(inside.and(page.locator('[open]'))).toHaveCount(0);
  await areSeen(0);
  await page.keyboard.press('Escape');
  await expect(steps).not.toHaveAttribute('open');
  await areSeen(count);

  await ask();
  await main(page).locator('button.sp-name').first().click();
  await expect(linesOf(page)).toBeVisible();
  await expect(steps).not.toHaveAttribute('open');
  await areSeen(count);
});

test('the question is asked by a press, can be stopped, and says why it cannot be asked', async ({
  page,
  daemon,
}) => {
  const daemonAnswers = await answerWith(page, daemon, [passed]);
  const sent: string[] = [];
  let answer = { status: 202, json: {} };
  await page.route(/\/another-agent$/, (route) => {
    sent.push(route.request().method());
    return route.fulfill(answer);
  });
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const ask = press(main(page), NAMES.askAnother);
  await showQuestion(page);
  await expect(main(page)).toContainText(say.apart(passed.page) ?? '');
  expect(sent).toEqual([]);

  await ask.click();
  const looking = say.looking(examplePages.looking.page) ?? '';
  await expect(main(page)).toContainText(looking);
  await expect.poll(() => sent).toEqual(['POST']);
  await press(page, LABELS.stop).click();
  await expect(ask).toBeVisible();
  await expect.poll(() => sent).toEqual(['POST', 'DELETE']);

  answer = { status: 409, json: { because: 'busy' } };
  daemonAnswers.show(changed(passed, { ask: { can: 'start', because: 'busy' } }));
  await expect(main(page)).toContainText(
    say.busy({ ...passed.page, ask: { can: 'start', because: 'busy' } }) ?? '',
  );
  await expect(ask).toHaveCount(0);
  await expect(press(page, LABELS.stop)).toHaveCount(0);

  // It is about an earlier request of this session.
  const since = passed.page.last;
  daemonAnswers.show(changed(passed, { ask: { can: 'start', because: 'busy', since } }));
  await press(page, LABELS.stop).click();
  await expect.poll(() => sent).toEqual(['POST', 'DELETE', 'DELETE']);

  daemonAnswers.show(changed(passed, { turns: heard.page.turns, ask: heard.page.ask }));
  await expect(press(page, NAMES.copyAnswer)).toBeVisible();
});

test('the details open, copy, and give the keyboard back', async ({ page, daemon }) => {
  await keepCopied(page);
  await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  await isOpen(page, passed);
  const dots = press(page, NAMES.details);
  await openDetails(page);
  await expect(details(page)).toBeFocused();
  await expect(dots).toHaveAttribute('aria-expanded', 'true');
  // One Tab after the other leads through all that stands in it.
  for (const one of await details(page).getByRole('button').all()) {
    await page.keyboard.press(nextKey(page));
    await expect(one).toBeFocused();
  }
  await page.keyboard.press('Escape');
  await expect(details(page)).toBeHidden();
  await expect(dots).toBeFocused();
  await openDetails(page);
  const copy = inDetails(page, NAMES.copyHandover);
  await copy.click();
  await expect(details(page).getByText(LABELS.copied)).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(request(passed));
});

test('what goes to another agent holds the whole answer, also when the page holds a part', async ({
  page,
  daemon,
}) => {
  await keepCopied(page);
  const [turn] = longAnswer.page.turns;
  const part = { at: turn?.answer?.at ?? '', text: PARAGRAPHS[0] ?? '', left: 1_200 };
  await answerWith(page, daemon, [
    changed(passed, { turns: passed.page.turns.map((one) => ({ ...one, answer: part })) }),
  ]);
  await page.route(/\/page\/turn\?/, (route) => route.fulfill({ json: turn }));
  await openAddress(page, pageAddress(daemon, passed.page.id));
  await openDetails(page);
  await inDetails(page, NAMES.copyHandover).click();
  await expect(details(page).getByText(LABELS.copied)).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(PARAGRAPHS[39] ?? '');
});

test('the project map and the settings open over the page, and Esc closes only them', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  await isOpen(page, passed);
  const sheet = page.locator('.sp-panel');
  const closes = async () => {
    await expect(sheet).toBeVisible();
    await expect(sheet).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await isOpen(page, passed);
  };
  await openDetails(page);
  await inDetails(page, NAMES.projectMap).press('Enter');
  await closes();
  await expect(press(page, NAMES.details)).toBeFocused();
  // Where the list has no room beside the page, its settings stand on the page of the list.
  await page.keyboard.press('ControlOrMeta+,');
  await closes();
  await expect(press(page, NAMES.details)).toBeFocused();
});

test('Archive goes on to the next session, and the line after it takes it back', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [failed, numbers]);
  const sent: string[] = [];
  await page.route(/\/put-away$/, (route) => {
    const session = new URL(route.request().url()).pathname.split('/')[3] ?? '';
    sent.push(`${route.request().method()} ${decodeURIComponent(session)}`);
    return route.fulfill({ status: 204 });
  });
  const { id, first = '' } = failed.page;
  await openAddress(page, pageAddress(daemon, id));
  await isOpen(page, failed);
  await openDetails(page);
  await inDetails(page, NAMES.archive).click();
  await expect(main(page)).toContainText(request(numbers));
  const line = page.locator('.sp-notice');
  const words = say.putAway(first.replace(/\.$/, ''));
  await expect(line).toContainText(words);
  await expect(page.getByRole('status').filter({ hasText: words })).toBeAttached();
  const { violations } = await new AxeBuilder({ page }).include('.sp-notice').analyze();
  expect(violations.flatMap((one) => one.nodes.map((n) => `${one.id} ${n.html}`))).toEqual([]);
  // From the page one step back leads to it.
  await expect(main(page)).toBeFocused();
  await page.keyboard.press(`Shift+${nextKey(page)}`);
  const back = press(line, LABELS.takeBack);
  await expect(back).toBeFocused();
  await expect(back).toHaveAccessibleDescription(words);
  await page.keyboard.press('Enter');
  await expect(line).toHaveCount(0);
  await expect(main(page)).toBeFocused();
  await expect.poll(() => sent).toEqual([`PUT ${id}`, `DELETE ${id}`]);
});

test('long link titles stay clipped cleanly in the list, and the words begin beside it', async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await answerWith(page, daemon, [failed, examplePages.link]);
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await isOpen(page, failed);
  const side = await page.locator('.sp-beside').boundingBox();
  const bar = await page.locator('.sp-pane').boundingBox();
  if (!side || !bar) throw new Error('missing shell');
  expect(await page.locator('.sp-beside').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  expect(bar.x).toBeGreaterThanOrEqual(side.x + side.width - 1);
});

test('the edges of the search field and of the open row are strong enough to be seen', async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await answerWith(page, daemon, [failed, numbers]);
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await isOpen(page, failed);
  /** The contrast between the line around it and the page. */
  const edgeOf = (what: Locator) =>
    what.evaluate((one) => {
      const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
      if (!paint) throw new Error('nothing can be painted');
      /** How light these colours are, one laid over the other. */
      const light = (...colors: string[]) => {
        for (const color of colors) {
          paint.fillStyle = color;
          paint.fillRect(0, 0, 1, 1);
        }
        const [red = 0, green = 0, blue = 0] = Array.from(
          paint.getImageData(0, 0, 1, 1).data,
          (n) => (n / 255 <= 0.04045 ? n / 255 / 12.92 : ((n / 255 + 0.055) / 1.055) ** 2.4),
        );
        return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      };
      let under: Element | null = one.parentElement;
      while (under && /, 0\)$|transparent/.test(getComputedStyle(under).backgroundColor))
        under = under.parentElement;
      const ground = getComputedStyle(under ?? document.body).backgroundColor;
      const style = getComputedStyle(one);
      const line =
        style.boxShadow !== 'none'
          ? style.boxShadow.replace(/ -?[\d.]+px.*$/, '')
          : style.borderTopColor;
      const both = [light(ground), light(ground, line)];
      return (Math.max(...both) + 0.05) / (Math.min(...both) + 0.05);
    });
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    for (const what of ['.sp-find input', '.sp-row > a[aria-current]'])
      expect(await edgeOf(page.locator(what)), `${what}, ${colorScheme}`).toBeGreaterThan(3);
  }
});

test('the system draws the bars of scrolling, and none is hidden', async ({ page, daemon }) => {
  await answerWith(page, daemon, [longAnswer, failed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  await expect(main(page)).toContainText('Passage 20 says what was done.');
  const colours = await page.evaluate(() =>
    Array.from(document.querySelectorAll('*'), (one) => getComputedStyle(one))
      .filter((style) => /auto|scroll/.test(`${style.overflowX} ${style.overflowY}`))
      .map((style) => style.scrollbarColor ?? 'auto'),
  );
  expect(colours.length).toBeGreaterThan(0);
  expect([...new Set(colours)]).toEqual(['auto']);
});

test('what is round is drawn round', async ({ page, daemon }) => {
  await answerWith(page, daemon, [failed]);
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await isOpen(page, failed);
  const shapes = await page.evaluate(() =>
    Array.from(document.querySelectorAll('.sp, .sp *')).flatMap((one) =>
      ['', '::before', '::after'].map((part) =>
        getComputedStyle(one, part).getPropertyValue('corner-top-left-shape'),
      ),
    ),
  );
  // Not every browser knows another shape.
  expect([...new Set(shapes)].join(', ')).toMatch(/^(round|superellipse\(1\))?$/);
});

test('every edge is a line where the system gives the colours', async ({
  page,
  daemon,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'it cannot be told to do so');
  await page.setViewportSize({ width: 1440, height: 900 });
  await answerWith(page, daemon, [failed, numbers]);
  await page.route(/\/put-away$/, (route) => route.fulfill({ status: 204 }));
  /** What shows its edge by a shadow or by its ground, and has no line when neither is drawn. */
  const bare = async () => {
    await page.evaluate(() => {
      for (const one of document.querySelectorAll('.sp *'))
        one.toggleAttribute(
          'data-edge',
          one.matches('.sp-notice, .sp-report') || getComputedStyle(one).boxShadow !== 'none',
        );
    });
    await page.emulateMedia({ forcedColors: 'active' });
    const found = await page.locator('.sp [data-edge]').evaluateAll((all) => {
      const lineless = all.filter((one) => {
        const style = getComputedStyle(one);
        return !['top', 'right', 'bottom', 'left'].some(
          (side) =>
            style.getPropertyValue(`border-${side}-style`) !== 'none' &&
            Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0,
        );
      });
      return { edges: all.length, lineless: lineless.map((one) => one.outerHTML.slice(0, 80)) };
    });
    await page.emulateMedia({ forcedColors: 'none' });
    expect(found.edges).toBeGreaterThanOrEqual(1);
    return found.lineless;
  };
  await openAddress(page, pageAddress(daemon, numbers.page.id));
  await isOpen(page, numbers);
  await openDetails(page);
  await inDetails(page, NAMES.archive).click();
  await isOpen(page, failed);
  await expect(page.locator('.sp-notice')).toBeVisible();
  await page.keyboard.press('a');
  await openDetails(page);
  expect(await bare()).toEqual([]);

  await openAddress(page, pageAddress(daemon));
  await expect(page.locator('.sp-list .sp-row').first()).toBeVisible();
  expect(await bare()).toEqual([]);
});

test('every stop of the keyboard has a frame', async ({ page, daemon }) => {
  const table = '| Path | Prices |\n| --- | --- |\n| src/cart.ts | 12 |\n| src/invoice.ts | 3 |';
  const wide = changed(numbers, {
    turns: numbers.page.turns.map((turn) => ({
      ...turn,
      answer: { at: turn.answer?.at ?? '', text: `These are the places.\n\n${table}` },
    })),
  });
  await answerWith(page, daemon, [failed, wide]);
  /** What has the keyboard, and whether a frame shows it. */
  const stop = () =>
    page.evaluate(() => {
      const at = document.activeElement;
      if (!at || at === document.body) return undefined;
      const { outlineStyle, outlineWidth } = getComputedStyle(at);
      const framed = outlineStyle !== 'none' && Number.parseFloat(outlineWidth) > 0;
      return { framed, name: `${at.tagName} ${at.className} ${at.textContent?.slice(0, 40)}` };
    });
  for (const { page: one } of [failed, wide]) {
    await openAddress(page, pageAddress(daemon, one.id));
    await isOpen(page, { page: one } as ExamplePage);
    await page.keyboard.press('a');
    await page.locator('.sp-skip').focus();
    const seen: string[] = [];
    const bare: string[] = [];
    for (let n = 0; n < 150; n += 1) {
      const at = await stop();
      if (!at) break;
      seen.push(at.name);
      if (!at.framed) bare.push(at.name);
      await page.keyboard.press(nextKey(page));
    }
    expect(bare).toEqual([]);
    expect(seen.length).toBeGreaterThan(8);
    expect(seen.some((name) => name.startsWith('SECTION'))).toBe(one.id === wide.page.id);
  }
});

test('Archive takes nobody along who went somewhere else in the meantime', async ({
  page,
  daemon,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await answerWith(page, daemon, [question, failed, numbers]);
  let answers: Array<() => void> = [];
  await page.route(/\/put-away$/, async (route) => {
    await new Promise<void>((resolve) => answers.push(resolve));
    await route.fulfill({ status: 204 });
  });
  const line = page.locator('.sp-notice');
  const told = say.putAway((failed.page.first ?? '').replace(/\.$/, ''));
  for (const other of [`#/s/${encodeURIComponent(question.page.id)}`, '#/']) {
    await openAddress(page, pageAddress(daemon, failed.page.id));
    await isOpen(page, failed);
    await openDetails(page);
    await inDetails(page, NAMES.archive).click();
    await expect.poll(() => answers.length).toBe(1);
    await page.locator(`:is(.sp-beside, .sp-bar) a[href="${other}"]`).first().click();
    await expect(page).toHaveURL(`${daemon.url}/${other}`);
    for (const answer of answers) answer();
    answers = [];
    await expect(line).toContainText(told);
    await expect(page).toHaveURL(`${daemon.url}/${other}`);
  }
});

test('j and k go from session to session, e archives, and all three can be switched off', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [failed, numbers]);
  await page.route(/\/put-away$/, (route) => route.fulfill({ status: 204 }));
  let connected = 0;
  page.on('request', (one) => {
    if (new URL(one.url()).pathname === '/api/stream') connected += 1;
  });
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await isOpen(page, failed);
  await page.keyboard.press('j');
  await isOpen(page, numbers);
  await page.keyboard.press('k');
  await isOpen(page, failed);
  await page.keyboard.press('e');
  await isOpen(page, numbers);
  // On the way from page to page the connection stays.
  expect(connected).toBe(1);

  await page.keyboard.press('ControlOrMeta+,');
  const settings = page.locator('.sp-panel');
  await settings.locator('[data-into="keys"]').click();
  // Each key stands there with what it does.
  await expect(settings.locator('.sp-keys').first()).toContainText('Next Session');
  const [off, on] = [NAMES.off, NAMES.on].map((name) =>
    settings.getByRole('button', { name, exact: true }),
  );
  await expect(on ?? settings).toHaveAttribute('aria-pressed', 'true');
  await off?.click();
  await expect(off ?? settings).toHaveAttribute('aria-pressed', 'true');
  await press(settings, NAMES.close).click();
  await expect(settings).toHaveCount(0);
  for (const key of ['k', 'e']) await page.keyboard.press(key);
  await isOpen(page, numbers);
});

test('on a phone nothing speaks of keys', async ({ browser, browserName, daemon }) => {
  test.skip(browserName === 'firefox', 'it cannot stand for a phone');
  for (const hasTouch of [true, false]) {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch,
      isMobile: hasTouch,
    });
    const page = await context.newPage();
    await answerWith(page, daemon, [passed]);
    await openAddress(page, pageAddress(daemon));
    await press(page, NAMES.settings).click();
    const settings = page.locator('.sp-panel');
    await expect(settings.getByText('Appearance')).toBeVisible();
    await expect(settings.locator('kbd:visible')).toHaveCount(0);
    await expect(settings.locator('[data-into="keys"]:visible')).toHaveCount(hasTouch ? 0 : 1);
    await context.close();
  }
});

test('a key that comes before the next page stands goes on from there and archives nothing', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [failed, numbers]);
  const sent: string[] = [];
  await page.route(/\/put-away$/, (route) => {
    sent.push(route.request().url());
    return route.fulfill({ status: 204 });
  });
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await isOpen(page, failed);
  /** Both keys come before the program can draw anything. */
  const together = (keys: string[]) =>
    page.evaluate((pressed) => {
      for (const key of pressed) window.dispatchEvent(new KeyboardEvent('keydown', { key }));
    }, keys);
  await together(['j', 'k']);
  await isOpen(page, failed);
  await together(['j', 'e']);
  await isOpen(page, numbers);
  expect(sent).toEqual([]);
});

test('Delete asks before it deletes, and then goes on to the next session', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [failed, numbers]);
  const deleted: unknown[] = [];
  await page.route('**/api/operations/storage/delete', (route) => {
    const { scope } = route.request().postDataJSON() as { scope: unknown };
    deleted.push(scope);
    return route.fulfill({
      json: {
        contractVersion: OPERATIONS_CONTRACT_VERSION,
        scope,
        removedSessions: 1,
        removedEvents: 5,
        removedBytes: 100,
        oldestAt: null,
        newestAt: null,
      },
    });
  });
  await openAddress(page, pageAddress(daemon, failed.page.id));
  await isOpen(page, failed);
  const ask = async () => {
    await openDetails(page);
    await inDetails(page, NAMES.delete).press('Enter');
    await expect(page.getByRole('alertdialog')).toBeVisible();
  };
  await ask();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(press(page, NAMES.details)).toBeFocused();
  expect(deleted).toEqual([]);
  await ask();
  await press(page.getByRole('alertdialog'), 'Delete Session').click();
  await expect(main(page)).toContainText(request(numbers));
  expect(deleted).toEqual([{ kind: 'session', sessionId: failed.page.id }]);
});

test('a request and its answer stand there once, and nothing is fetched from elsewhere', async ({
  page,
  daemon,
}) => {
  const elsewhere: string[] = [];
  page.on('request', (one) => {
    if (!/^(data|blob):/.test(one.url()) && !one.url().startsWith(daemon.url))
      elsewhere.push(one.url());
  });
  await answerWith(page, daemon, [longAnswer]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  for (const text of [request(passed), PARAGRAPHS[7] ?? ''])
    await expect(main(page).locator('p').filter({ hasText: text })).toHaveCount(1);
  expect(elsewhere).toEqual([]);
});

test('the name of a file opens its lines in the record, and Esc gives the keyboard back', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const name = main(page).locator('button.sp-name').first();
  await name.press('Enter');
  const lines = linesOf(page);
  await expect(lines).toHaveCount(1);
  await expect(record(page).locator(':focus')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(lines).toHaveCount(0);
  await expect(name).toBeFocused();
});

test('what the answer says of the tests opens their run in the record', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [passed]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const said = press(main(page), 'All 48 tests pass');
  await said.click();
  await expect(said).toHaveAttribute('aria-expanded', 'true');
  const run = record(page).locator('details[open]');
  await expect(run).toHaveCount(1);
  await expect(run).toContainText('48 passed');
  await said.click();
  await expect(run).toHaveCount(0);
});

test('a title over the answer leads to its part and takes the keyboard along', async ({
  page,
  daemon,
}) => {
  await answerWith(page, daemon, [threeTitles]);
  await openAddress(page, pageAddress(daemon, numbers.page.id));
  const last = main(page).locator('.sp-titles button').last();
  const title = await seenWords(last);
  await last.click();
  const part = main(page).locator('.sp-part:focus');
  await expect(part.locator('h3, p').first()).toHaveText(title);
  await expect(part).toBeInViewport();
});

test('over a long answer stand six titles, each on one line, and a press brings the rest', async ({
  page,
  daemon,
}) => {
  const long =
    'What is still open after the change of the time zone in all three places of the mail';
  const name = (at: number) => (at % 5 ? `Part ${at + 1}` : `${long} ${at + 1}`);
  const text = Array.from({ length: 25 }, (_, at) => `## ${name(at)}\n\nWords.`).join('\n\n');
  await answerWith(page, daemon, [
    changed(passed, {
      turns: passed.page.turns.map((turn) => ({
        ...turn,
        answer: { at: turn.answer?.at ?? '', text },
      })),
    }),
  ]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const titles = main(page).locator('.sp-titles .sp-go');
  const more = main(page)
    .locator('.sp-titles')
    .getByRole('button', { name: say.andMore(19, 'title') });
  await expect(titles).toHaveCount(6);
  /** Titles that take more than one line. */
  const faults = () =>
    main(page)
      .locator('.sp-titles')
      .evaluate((line) => {
        const names = Array.from(line.querySelectorAll('.sp-go'));
        const lineHeight = Number.parseFloat(getComputedStyle(line).lineHeight);
        return [
          ...names
            .filter((one) => {
              const { paddingTop, paddingBottom } = getComputedStyle(one);
              const around = Number.parseFloat(paddingTop) + Number.parseFloat(paddingBottom);
              return one.getBoundingClientRect().height - around > lineHeight + 1;
            })
            .map((one) => one.textContent),
          ...(line.scrollWidth > line.clientWidth ? ['too wide'] : []),
        ];
      });
  expect(await faults()).toEqual([]);
  await more.press('Enter');
  await expect(titles).toHaveCount(25);
  await expect(titles.nth(6)).toBeFocused();
  await expect(more).toHaveCount(0);
  expect(await faults()).toEqual([]);
});

test('a text that the browser does not copy stands there to be copied by hand', async ({
  page,
  daemon,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined });
    document.execCommand = () => false;
  });
  await answerWith(page, daemon, [heard]);
  await openAddress(page, pageAddress(daemon, heard.page.id));
  await press(page, NAMES.copyAnswer).click();
  await expect(main(page)).toContainText(say.notCopied());
  await expect(main(page).locator('textarea')).toHaveValue(
    heard.page.turns.at(-1)?.heard?.text ?? '',
  );
  await expect(press(page, NAMES.copyAnswer)).not.toContainText(LABELS.copied);
  await page.keyboard.press('Escape');
  await expect(main(page).locator('textarea')).toHaveCount(0);
  await expect(press(page, NAMES.copyAnswer)).toBeFocused();
});

test('light and dark change with a press, and words keep their own direction', async ({
  page,
  daemon,
}) => {
  const hebrew = String.fromCodePoint(0x5e9, 0x5dc, 0x5d5, 0x5dd);
  const turned = changed(passed, {
    turns: passed.page.turns.map((turn) => ({
      ...turn,
      asked: { text: `${hebrew} ${hebrew} \`src/mail.ts\`` },
    })),
  });
  await answerWith(page, daemon, [turned]);
  await openAddress(page, pageAddress(daemon, passed.page.id));
  const request = main(page).locator('.sp-request').first();
  await expect(request).toHaveCSS('direction', 'rtl');
  const ground = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const before = await ground();
  await page.keyboard.press('ControlOrMeta+,');
  await page.locator('.sp-panel').getByRole('button', { name: 'Dark', exact: true }).click();
  await expect.poll(ground).not.toBe(before);
});

test.describe('at every width', () => {
  test.skip(({ viewport }) => viewport?.width !== 1440, 'each test sets its own widths');

  for (const mode of ['light', 'dark', 'higher contrast'] as const)
    test(`the page is readable and usable, ${mode}`, async ({ page, daemon }) => {
      test.slow();
      await page.emulateMedia({
        colorScheme: mode === 'dark' ? 'dark' : 'light',
        contrast: mode === 'higher contrast' ? 'more' : 'no-preference',
        reducedMotion: 'reduce',
      });
      // The list beside is looked at with the list.
      const examples = [failed, numbers, requests, heard];
      await answerWith(page, daemon, examples);
      for (const width of [320, 390, 900, 1440]) {
        await page.setViewportSize({ width, height: 800 });
        for (const { page: one } of examples) {
          await openAddress(page, pageAddress(daemon, one.id));
          await isOpen(page, { page: one } as ExamplePage);
          await page.keyboard.press('a');
          const { violations } = await new AxeBuilder({ page })
            .include('.sp')
            .exclude('.sp-beside')
            .analyze();
          const found = violations.flatMap(({ id, nodes }) =>
            nodes.map((n) => `${id} ${n.target}`),
          );
          expect(found, `${one.id} at ${width}`).toEqual([]);
          // The pane must not end outside of the window, and nothing in it may be wider than it.
          const wider = await main(page).evaluate((pane) =>
            Math.max(
              pane.getBoundingClientRect().right - window.innerWidth,
              pane.scrollWidth - pane.clientWidth,
            ),
          );
          expect(wider, `${one.id} at ${width} is wider than the window`).toBeLessThanOrEqual(0);
        }
      }
    });

  for (const [width, list] of [
    [1440, 'beside'],
    [1440, 'hidden'],
    [1000, 'on a page of its own'],
    [390, 'on a page of its own'],
  ] as const)
    test(`a word typed right after / is searched for at ${width}, the list ${list}`, async ({
      page,
      daemon,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await answerWith(page, daemon, [failed, numbers]);
      const sent: string[] = [];
      await page.route(/\/put-away$/, (route) => {
        sent.push(route.request().url());
        return route.fulfill({ status: 204 });
      });
      await openAddress(page, pageAddress(daemon, failed.page.id));
      await isOpen(page, failed);
      if (list === 'hidden') {
        await page.keyboard.press('l');
        await expect(page.locator('.sp-beside')).toHaveCount(0);
      }
      // Its letters are keys of the page and of the list: l, e and a.
      await page.keyboard.press('/');
      await page.keyboard.type('release');
      const field = page.getByRole('searchbox', { name: LABELS.find });
      await expect(field).toBeFocused();
      await expect(field).toHaveValue('release');
      expect(sent).toEqual([]);
    });

  test('a long session stays short, and says how much is behind each press', async ({
    page,
    daemon,
  }) => {
    const { long } = examplePages;
    await page.setViewportSize({ width: 1440, height: 900 });
    await answerWith(page, daemon, [long]);
    await openAddress(page, pageAddress(daemon, long.page.id));
    const facts = record(page);
    await expect(facts).toContainText(say.recorded(long.page));
    const closed = await facts.locator('.sp-track').evaluate((one) => one.scrollHeight);
    expect(closed).toBeLessThan(1_800);
    const printed: unknown[] = long.page.facts.runs.map((run) => say.output(run));
    for (const summary of await facts.locator('summary:visible').allTextContents())
      if (!printed.includes(summary)) expect(summary).toMatch(/\d/);
  });

  test('what the checks came to stays in sight while a long answer is read', async ({
    page,
    daemon,
  }) => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await answerWith(page, daemon, [longAnswer]);
    await openAddress(page, pageAddress(daemon, passed.page.id));
    await main(page).getByText('Passage 39 says what was done.').scrollIntoViewIfNeeded();
    await expect(record(page).locator('.sp-finding')).toBeInViewport({ ratio: 1 });
  });

  test('on a phone the finding stands at the top and opens the record', async ({
    page,
    daemon,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await answerWith(page, daemon, [longAnswer]);
    await openAddress(page, pageAddress(daemon, passed.page.id));
    await expect(main(page).locator('.sp-hero')).toBeVisible();
    const finding = record(page).locator('.sp-finding');
    await expect(finding).toBeInViewport({ ratio: 1 });
    expect((await finding.boundingBox())?.height).toBeGreaterThanOrEqual(36);
    await expect(record(page).locator('.sp-track')).toBeHidden();
    await finding.click();
    await expect(record(page).locator('.sp-track')).toBeVisible();
  });

  test('on a phone the lines of the record are high enough to press, and none of them breaks apart', async ({
    page,
    daemon,
  }) => {
    const { changedAfter } = examplePages;
    await answerWith(page, daemon, [changedAfter]);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await openAddress(page, pageAddress(daemon, changedAfter.page.id));
      await expect(record(page)).toContainText(say.recorded(changedAfter.page));
      await record(page).locator('.sp-finding').click();
      const lines = await record(page)
        .locator('summary.sp-ln:visible')
        .evaluateAll((all) =>
          all.map((one) => {
            const [time, name, size] = ['time', 'name', 'size'].map((part) =>
              one.querySelector(`.sp-ln-${part}`),
            );
            // The words alone: the room around them is not the same for all three.
            const top = (part?: Element | null) => {
              if (!part?.textContent) return undefined;
              const words = document.createRange();
              words.selectNodeContents(part);
              return words.getClientRects()[0]?.top;
            };
            const tops = [top(time), top(name), top(size)].filter((n) => n !== undefined);
            return {
              height: one.getBoundingClientRect().height,
              apart: Math.max(...tops) - Math.min(...tops),
              sizeLines: size ? size.getClientRects().length : 1,
            };
          }),
        );
      expect(lines.length).toBeGreaterThan(2);
      for (const { height, apart, sizeLines } of lines) {
        expect(height).toBeGreaterThanOrEqual(36);
        expect(apart).toBeLessThan(6);
        expect(sizeLines).toBe(1);
      }
      await record(page).locator('.sp-finding').click();
    }
  });

  test('the order for the keyboard is the order for the eye, also on a phone', async ({
    page,
    daemon,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await answerWith(page, daemon, [failed]);
    await openAddress(page, pageAddress(daemon, failed.page.id));
    await isOpen(page, failed);
    // What was recorded stands over the words here, and is opened with one press.
    await record(page).locator('.sp-finding').click();
    const tops = await page.locator('.sp-shell').evaluate((pane) =>
      Array.from(pane.querySelectorAll('button, a, summary'))
        .filter((one) => one.checkVisibility())
        .map((one) => Math.round(one.getBoundingClientRect().top / 40)),
    );
    expect(tops.length).toBeGreaterThan(5);
    expect(tops).toEqual(tops.toSorted((a, b) => a - b));
  });
});
