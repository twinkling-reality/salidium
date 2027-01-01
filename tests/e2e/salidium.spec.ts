import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { wordsIn } from '../../packages/core/dist/facts/index.js';
import type { OperationsOverview, WayHelper } from '../../packages/protocol/dist/index.js';
import { NAMES } from '../../packages/ui/src/components/names.ts';
import { expect, openSalidium, test } from './fixtures.ts';

const say = wordsIn(undefined, Date.now());

async function expectNoA11yViolations(page: Page): Promise<void> {
  // Measure contrast at the settled surface, not while the panel fade is blending its text with
  // the dimmed page beneath it. Replaced animations reject `finished` when canceled, so settling
  // must treat that normal lifecycle as completion instead of aborting the accessibility scan.
  await page.evaluate(() =>
    Promise.allSettled(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
        .map((animation) => animation.finished),
    ),
  );
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    results.violations,
    results.violations
      .map((violation) => `${violation.id}: ${violation.help} (${violation.nodes.length})`)
      .join('\n'),
  ).toEqual([]);
}

/** Opens the details of the session and presses what stands there. */
async function choose(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: NAMES.details, exact: true }).click();
  const details = page.getByRole('dialog', { name: NAMES.details, exact: true });
  await details.getByRole('button', { name, exact: true }).click();
}

type Place = 'list' | 'usage' | 'recording' | 'agents' | 'storage' | 'alerts';

/** What stands behind a row of Settings has the place of their list. */
async function goInto(page: Page, place: Place): Promise<Locator> {
  const open = page.locator('.sp-panel');
  if (place === 'list')
    await open.getByRole('button', { name: NAMES.settings, exact: true }).click();
  else await open.locator(`[data-into="${place}"]`).click();
  const there = page.getByTestId(`settings-${place}`);
  await expect(there).toBeVisible();
  return there;
}

/** Settings are one panel over the page, also in a narrow window. */
async function openSettings(page: Page, place: Place = 'list'): Promise<Locator> {
  await page.keyboard.press('ControlOrMeta+,');
  const list = page.getByTestId('settings-list');
  await expect(list).toBeVisible();
  return place === 'list' ? list : goInto(page, place);
}

/** What stands beside a name. */
const beside = (part: Locator, name: string) =>
  part.locator('.sp-set').filter({
    has: part.page().locator('.sp-set-name').getByText(name, { exact: true }),
  });

/** All steps, to which the menu leads. */
async function openSteps(page: Page): Promise<Locator> {
  await choose(page, NAMES.allSteps);
  const way = page.locator('#way');
  await expect(way.locator('.sp-ledger').first()).toBeVisible();
  return way;
}

test('the page builds no code from text, which its own policy forbids', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'the same page');
  await page.addInitScript(() => {
    const refused: string[] = [];
    Object.assign(window, { refused });
    addEventListener('securitypolicyviolation', (event) =>
      refused.push(`${event.effectiveDirective} ${event.sourceFile}`),
    );
  });
  await openSalidium(page, daemon);
  expect(await page.evaluate(() => (window as unknown as { refused: string[] }).refused)).toEqual(
    [],
  );
});

test('a session is saved as a file with its name', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  const saved = page.waitForEvent('download');
  await choose(page, NAMES.saveSession);
  expect((await saved).suggestedFilename()).toBe('salidium-improve-checkout-safeguards.json');
});

test('a lost connection is taken up again, and what comes in then leads to its record', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'the same page');
  let attempts = 0;
  await page.route(/\/api\/stream\?/, async (route) => {
    attempts += 1;
    if (attempts === 1) await route.abort('connectionreset');
    else await route.continue();
  });
  await openSalidium(page, daemon);
  await expect.poll(() => attempts).toBeGreaterThanOrEqual(2);
  await expect(page.locator('.sp-lost')).toHaveCount(0);
  await expectNoA11yViolations(page);

  const gear = page.getByRole('button', { name: NAMES.settings, exact: true });
  await gear.press('Enter');
  const docs = page.locator('.sp-panel').getByRole('link', { name: 'Documentation' });
  await expect(docs).toHaveAttribute('href', 'https://salidium.com/docs');
  await expect(docs).toHaveAttribute('target', '_blank');
  await page.keyboard.press('Escape');
  await expect(docs).toBeHidden();
  await expect(gear).toBeFocused();

  const way = await openSteps(page);
  daemon.appendEdit('/repo/checkout/src/shipping.ts');
  const step = way.locator('.sp-step').filter({ hasText: 'src/shipping.ts' }).last();
  await step.locator('> summary').click();
  const trigger = step.getByRole('button', { name: NAMES.rawRecord });
  await trigger.click();
  const source = page.getByRole('dialog', { name: NAMES.rawRecord });
  await expect(source.getByRole('button', { name: 'Written By Agent' })).toBeVisible();
  await expect(source).toContainText('shipping.ts');
  await expectNoA11yViolations(page);

  await page.keyboard.press('Escape');
  await expect(source).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('settings say who writes explanations, by which model, and what that took', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  await openSalidium(page, daemon);

  const settings = await openSettings(page);
  const explanations = settings.getByRole('group', { name: 'Explanations' });
  const off = explanations.getByRole('button', { name: NAMES.off, exact: true });
  await expect(off).toHaveAttribute('aria-pressed', 'true');
  // While none are written nobody has to choose who writes them.
  const model = settings.getByRole('combobox', { name: 'Explanation Model' });
  await expect(model).toBeDisabled();

  const done = explanations.getByRole('button', { name: 'When Done', exact: true });
  await done.click();
  await expect(done).toHaveAttribute('aria-pressed', 'true');
  await expect(model).toBeEnabled();
  await expect(model).toHaveValue('auto ');
  await expect(model.locator('option').first()).toHaveText('Same As Coding');
  // The model of the open session is one of those that Claude offers.
  await expect(model.locator('optgroup[label="Claude"] option')).toContainText(['', 'test-model']);
  await model.selectOption({ label: 'test-model' });
  await expect(model).toHaveValue('claude test-model');
  await model.selectOption({ label: 'Codex Default' });
  await expect(model).toHaveValue('codex ');
  await expect(settings.getByRole('textbox', { name: 'Model Name' })).toHaveCount(0);
  await model.selectOption({ label: 'Other Model…' });
  await expect(settings.getByRole('textbox', { name: 'Model Name' })).toBeFocused();
  await model.selectOption({ label: 'Same As Coding' });
  await expect(model).toHaveValue('auto ');
  await off.click();
  await expect(off).toHaveAttribute('aria-pressed', 'true');
  await expectNoA11yViolations(page);

  // Nothing was counted, so no number stands there, also not zero.
  const usage = await goInto(page, 'usage');
  await expect(usage).toContainText('No tokens recorded yet.');
  await expect(usage.getByRole('table')).toHaveCount(0);
  await expectNoA11yViolations(page);
});

test('a local Ollama model is a distinct writer that offers only installed models', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  // Both answers are stood in for, so this test can never reach a real Ollama or load a model.
  const settings = {
    cadence: 'session',
    backend: 'auto' as string,
    model: null as string | null,
    envOff: false,
    backendLocked: false,
    modelLocked: false,
    activeBackend: 'auto' as string,
    activeModel: null as string | null,
    availableBackends: ['claude', 'codex'],
    routes: {
      claudeCode: { backend: 'claude', model: 'test-explainer' } as {
        backend: string | null;
        model: string | null;
      },
      codex: { backend: 'codex', model: 'Codex CLI default (not pinned)' } as {
        backend: string | null;
        model: string | null;
      },
    },
  };
  const answer = () => {
    if (settings.backend !== 'ollama') return { ...settings };
    const route = settings.model
      ? { backend: 'ollama', model: `${settings.model} · Ollama` }
      : { backend: null, model: null };
    return {
      ...settings,
      activeBackend: 'ollama',
      activeModel: settings.model,
      routes: { claudeCode: route, codex: route },
      ollama: { endpoint: 'http://127.0.0.1:11434', refused: null },
    };
  };
  let modelListRequests = 0;
  await page.route('**/api/settings/explainer/ollama-models', async (route) => {
    modelListRequests += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        state: 'ready',
        endpoint: 'http://127.0.0.1:11434',
        models: ['local-a:1b', 'local-b:7b'],
        reason: null,
      }),
    });
  });
  await page.route('**/api/settings/explainer', async (route) => {
    if (route.request().method() === 'PUT') {
      const change = route.request().postDataJSON() as { backend?: string; model?: string | null };
      if (change.backend !== undefined) settings.backend = change.backend;
      if (change.model !== undefined) settings.model = change.model;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(answer()),
    });
  });
  await openSalidium(page, daemon);
  const list = await openSettings(page);
  const model = list.getByRole('combobox', { name: 'Explanation Model' });
  const local = model.locator('optgroup[label="Ollama"] option');
  // Before it is chosen nobody asks the computer for its models.
  await expect(local).toHaveText(['Local Model']);
  expect(modelListRequests).toBe(0);

  await model.selectOption({ label: 'Local Model' });
  await expect(model).toHaveValue('ollama ');
  // The local route has no default, so nothing is written until the reader picks a model.
  await expect(list).toContainText('No explanations are written until a model is chosen.');
  // It is no switch for explanations: they stay on.
  await expect(
    list
      .getByRole('group', { name: 'Explanations' })
      .getByRole('button', { name: NAMES.off, exact: true }),
  ).toHaveAttribute('aria-pressed', 'false');

  await expect(local).toHaveText(['Choose A Model', 'local-a:1b', 'local-b:7b']);
  await expect(model.locator('option', { hasText: 'Other Model' })).toHaveCount(0);
  await model.selectOption({ label: 'local-b:7b' });
  await expect(model).toHaveValue('ollama local-b:7b');
  await expect(list).not.toContainText('No explanations are written until a model is chosen.');
  expect(settings).toMatchObject({ backend: 'ollama', model: 'local-b:7b' });
  await expectNoA11yViolations(page);
});

test('a narrow window has the same settings', async ({ page, daemon }, testInfo) => {
  test.skip(!testInfo.project.name.includes('narrow'), 'narrow flow');
  await openSalidium(page, daemon);

  const settings = await openSettings(page);
  await expect(settings.getByRole('group', { name: 'Appearance' })).toBeVisible();
  await expect(settings.getByRole('group', { name: 'Explanations' })).toBeVisible();
  await expect(settings.getByRole('combobox', { name: 'Explanation Model' })).toBeVisible();
  await expectNoA11yViolations(page);
  await goInto(page, 'usage');
  await expectNoA11yViolations(page);
});

test('settings report what Salidium does and takes, and control the recording', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  const narrow = page.viewportSize()?.width === 390;
  const list = await openSettings(page);
  await expect(beside(list, 'Recording')).toContainText('Active');
  await expect(beside(list, 'Alerts')).toContainText('None');
  await expect(list.getByRole('combobox', { name: 'Keep History' })).toHaveValue('forever');

  const recording = await goInto(page, 'recording');
  // The keyboard goes along, and comes back to the row afterwards.
  await expect(recording).toBeFocused();
  await expect(beside(recording, 'Waiting Files')).toContainText(/None|\d/);
  await expect(beside(recording, 'Address')).toContainText('127.0.0.1:');
  await expect(beside(recording, 'Gaps')).toContainText('None');
  await expectNoA11yViolations(page);
  await goInto(page, 'list');
  await expect(list.locator('[data-into="recording"]')).toBeFocused();

  const storage = await goInto(page, 'storage');
  await expect(beside(storage, 'Size On Disk')).toContainText(/\d.*B/);
  // The store of the test is far below the size at which Salidium warns.
  await expect(storage).not.toContainText('at which Salidium warns');
  await goInto(page, 'list');

  // A shorter time deletes sessions, so it asks first.
  const kept = list.getByRole('combobox', { name: 'Keep History' });
  await kept.focus();
  await kept.selectOption('30');
  const question = list.getByRole('alert').filter({ hasText: '30 days' });
  await expect(question).toContainText(/cannot be undone|nothing to delete/);
  await expect(kept).toBeFocused();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toHaveCount(0);
  await expect(kept).toHaveValue('forever');
  await expect(kept).toBeFocused();

  const alerts = await goInto(page, 'alerts');
  await expect(beside(alerts, 'Open Alerts')).toContainText('None');
  const queueAge = alerts.getByRole('combobox', { name: 'Files Wait' });
  await queueAge.focus();
  await queueAge.selectOption('30');
  await expect(queueAge).toHaveValue('30');
  await expect(queueAge).toBeFocused();
  const notifications = alerts.getByRole('group', { name: 'Notifications' });
  const on = notifications.getByRole('button', { name: NAMES.on, exact: true });
  await on.click();
  await expect(on).toHaveAttribute('aria-pressed', 'true');
  await alerts.getByRole('button', { name: 'Restore Defaults' }).click();
  await expect(queueAge).not.toHaveValue('30');
  await expect(on).toHaveAttribute('aria-pressed', 'false');
  // Nothing of one's own is left, so there is nothing to put back.
  await expect(alerts.getByRole('button', { name: 'Restore Defaults' })).toHaveCount(0);
  await expectNoA11yViolations(page);
  await goInto(page, 'list');

  const stored: string[] = [];
  page.on('request', (one) => {
    if (one.method() === 'PUT') stored.push(new URL(one.url()).pathname);
  });
  await list.getByRole('button', { name: 'Pause recording' }).focus();
  await page.keyboard.down('Enter');
  await expect(list.getByRole('button', { name: 'Resume recording' })).toBeVisible();
  for (let held = 0; held < 3; held++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(beside(list, 'Recording')).toContainText('Paused');
  await list.getByRole('button', { name: 'Resume recording' }).click();
  await expect(list.getByRole('button', { name: 'Pause recording' })).toBeVisible();
  expect(stored, 'Enter that is held pauses once').toEqual(['/api/collection', '/api/collection']);
  await goInto(page, 'recording');
  const gaps = recording.getByRole('region', { name: 'Gaps' });
  await expect(gaps).toContainText('You paused collection');
  await expect(gaps).toContainText(
    'What your agents did during the pause was left out, as you asked',
  );

  const layout = await recording.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      width: Math.round(rect.width),
      left: Math.round(rect.left),
      right: Math.round(innerWidth - rect.right),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  // It stands in the middle of the window, and fills a narrow one.
  expect(layout.width).toBeLessThanOrEqual(narrow ? 390 : 620);
  expect(Math.abs(layout.left - layout.right)).toBeLessThanOrEqual(1);
  expect(layout.left).toBeGreaterThanOrEqual(0);
  expect(layout.overflow).toBe(0);

  await page.keyboard.press('Escape');
  await expect(list).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.sp-panel')).toHaveCount(0);
});

/*
 * The measurement, from never having run to parts that add up to the file.
 *
 * It is the one panel section that is not a reading of something already on the wire: it starts a
 * worker, polls, and then draws. All three of those had only a static harness behind them, so this
 * is the part of the release that had been verified by looking at it once.
 */
test('what is using this space measures on request and accounts for the whole file', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  const ingest = await openSettings(page, 'storage');
  const composition = ingest.getByRole('region', { name: 'Storage Breakdown' });
  await expect(composition).toBeVisible();

  // Before a scan no part has a size, and none stands there as zero.
  const measure = composition.getByRole('button', { name: 'Scan Storage' });
  await expect(measure).toBeEnabled();
  await expect(composition).not.toContainText(/\d+(?:\.\d+)? (?:B|KB|MB|GB)/);
  await expect(composition.locator('.sp-shares')).toHaveCount(0);

  await measure.click();
  await expect(composition.getByRole('button', { name: 'Scan Again' })).toBeEnabled({
    timeout: 20_000,
  });

  for (const part of [
    'Recorded Sessions',
    'Saved States',
    'Entry Sources',
    'Database Indexes',
    'Freed Space',
  ])
    await expect(beside(composition, part)).toContainText(/\d+(?:\.\d+)? (?:B|KB|MB|GB)/);
  // Never presented as live.
  await expect(beside(composition, 'Breakdown')).toContainText(/Scanned .+/);

  /*
   * The lines are the claim that the parts are the whole, so they are checked as geometry rather than
   * as text: together they have to fill one, not merely exist.
   */
  const filled = await composition
    .locator('.sp-shares > i')
    .evaluateAll((nodes) =>
      nodes.reduce(
        (total, node) => total + Number.parseFloat((node as HTMLElement).style.width),
        0,
      ),
    );
  expect(filled).toBeGreaterThan(99.5);
  expect(filled).toBeLessThanOrEqual(100.5);

  // The fixture records one project, and a truncated list would have to say it was truncated.
  await expect(composition.getByRole('heading', { name: 'Largest Projects' })).toBeVisible();
  await expect(composition.locator('ol > li').first()).toContainText(/session/);

  const layout = await ingest.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(layout).toBe(0);
  await expectNoA11yViolations(page);
});

test('rare operations failures remain legible and actionable', async ({
  page,
  daemon,
}, testInfo) => {
  await page.route('**/api/operations', async (route) => {
    const response = await route.fetch();
    const overview = (await response.json()) as OperationsOverview;
    const at = overview.health.observedAt;
    const alert = {
      id: 'visual-maintenance-failure',
      deduplicationKey: 'maintenance-failure:visual-audit',
      kind: 'maintenance-failure' as const,
      severity: 'critical' as const,
      state: 'active' as const,
      title: 'Maintenance needs recovery',
      detail: 'The optimized copy did not match the source digest. The original store is intact.',
      firstSeenAt: at,
      lastSeenAt: at,
      lastTransitionAt: at,
      acknowledgedAt: null,
      recoveredAt: null,
      notificationEligible: true,
    };
    const recovered = {
      ...alert,
      id: 'visual-recovered-gap',
      deduplicationKey: 'collection-gap:visual-recovered',
      kind: 'collection-gap' as const,
      severity: 'notice' as const,
      state: 'recovered' as const,
      title: 'Salidium missed some activity',
      detail: 'A period of agent activity went unrecorded.',
      recoveryTitle: 'Salidium is recording everything again',
      recoveryDetail: 'Collection is complete from here on.',
      acknowledgedAt: null,
      recoveredAt: at,
    };
    overview.health.overall = 'critical';
    overview.health.maintenance = {
      version: 1,
      operationId: 'visual-audit',
      kind: 'storage-optimize',
      phase: 'failure',
      startedAt: at,
      updatedAt: at,
      progress: 0.65,
      message: 'Verification stopped before replacement.',
      failure: 'Logical digest mismatch; source store preserved.',
    };
    overview.alerts = {
      contractVersion: 1,
      observedAt: at,
      active: [alert],
      recent: [alert, recovered],
    };
    await route.fulfill({ response, json: overview });
  });

  await openSalidium(page, daemon);
  const list = await openSettings(page);
  // That something is wrong stands in the list already.
  await expect(beside(list, 'Alerts')).toContainText('1 Open');

  /*
   * Every state a reader sees here is in words, not in the enum that produced it.
   *
   * The maintenance row printed "failure · 65%", and an alert's only state line was
   * "notice · recovered".
   */
  const recording = await goInto(page, 'recording');
  await expect(recording.getByText('Verification stopped before replacement.')).toBeVisible();
  await expect(
    recording.getByText('Logical digest mismatch; source store preserved.'),
  ).toBeVisible();
  const maintenance = recording.getByRole('alert').filter({ hasText: 'Verification stopped' });
  await expect(maintenance.getByText('Did not finish', { exact: true })).toBeVisible();
  await expect(maintenance.getByText('65%', { exact: true })).toBeVisible();
  await expect(
    recording.getByRole('progressbar', { name: 'Maintenance progress' }),
  ).toHaveAttribute('value', '0.65');
  await page.screenshot({
    path: testInfo.outputPath('operations-maintenance-failure.png'),
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
  });
  await expectNoA11yViolations(page);
  await goInto(page, 'list');

  const ingest = await goInto(page, 'alerts');
  await expect(ingest.getByText('Maintenance needs recovery')).toBeVisible();
  await expect(ingest.getByText('The original store is intact.')).toBeVisible();
  await expect(ingest.getByText('Action Needed', { exact: true })).toBeVisible();

  /*
   * A resolved alert is shown in its own words rather than the ones that raised it.
   *
   * The row rendered `title` and `detail` whatever the state, so the recovered entry repeated the
   * problem in the present tense and differed from an active one by a CSS class. The macOS
   * notification had the same fault from the same source: "Recovered: The durable queue is
   * growing".
   */
  await expect(ingest.getByRole('heading', { name: 'Recently Resolved' })).toBeVisible();
  await expect(ingest.getByText('Salidium is recording everything again')).toBeVisible();
  await expect(ingest.getByText('Collection is complete from here on.')).toBeVisible();
  await expect(ingest.getByText('Salidium missed some activity')).toHaveCount(0);
  await expect(ingest.getByText('Resolved', { exact: true })).toBeVisible();
  // Only the alert that is still open can be dismissed.
  await expect(ingest.getByRole('button', { name: 'Dismiss' })).toHaveCount(1);
  await expect(ingest.getByRole('button', { name: 'Dismiss' })).toBeVisible();
  await ingest.getByText('Maintenance needs recovery').scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath('operations-critical-alert.png'),
    fullPage: true,
    animations: 'disabled',
    caret: 'hide',
  });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBe(0);
  await expectNoA11yViolations(page);
});

test('operations mutations expose pending and failed action states without an unhandled error', async ({
  page,
  daemon,
}) => {
  let finishReset = (): void => undefined;
  const resetReleased = new Promise<void>((resolve) => {
    finishReset = resolve;
  });
  await page.route('**/api/operations/config*', async (route) => {
    if (route.request().method() !== 'DELETE') {
      await route.continue();
      return;
    }
    await resetReleased;
    await route.fulfill({ status: 500, body: 'reset failed' });
  });
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await openSalidium(page, daemon);
  const ingest = await openSettings(page, 'alerts');
  await ingest.getByRole('combobox', { name: 'Files Wait' }).selectOption('30');
  const reset = ingest.getByRole('button', { name: 'Restore Defaults' });
  await expect(reset).toBeEnabled();
  await reset.click();

  await expect(ingest.getByText('Restoring defaults')).toBeVisible();
  await expect(reset).toBeDisabled();
  finishReset();
  await expect(ingest.getByRole('alert')).toContainText(
    'Action could not be completed. Salidium reported an error (500).',
  );
  await expect(reset).toBeEnabled();
  expect(pageErrors).toEqual([]);
});

test('what other agents did stands with what came back, or that nothing did', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon, 'claude-code:e2e-fanout');
  const way = await openSteps(page);
  const helper = (asked: string) => way.locator('.sp-helper').filter({ hasText: asked });
  const silent = helper('Read the reporting endpoints');
  await expect(silent).toContainText(say.noReport({} as WayHelper) ?? '');
  const reported = helper('Read the orders endpoints');
  await expect(reported).not.toContainText(say.noReport({} as WayHelper) ?? '');
  await reported.locator('> summary').click();
  // All of it, to its last words.
  const last = reported.getByText('though nothing in the code says so.');
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
  await expectNoA11yViolations(page);
});

/*
 * What arrives with motion leaves with motion. While it leaves it is still seen, and nothing in it
 * may take the keyboard then. The page itself notes how it stood when it began to go: a question
 * from here comes late.
 */
test('the panel that comes with motion also leaves with it, and cannot be reached while it does', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'wide flow');
  await openSalidium(page, daemon);
  await openSettings(page);
  const sheet = page.locator('.sp-panel');
  await expect(sheet).toBeVisible();
  const arrives = await sheet.evaluate(async (element) => {
    const { animationName } = getComputedStyle(element);
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
    return animationName;
  });
  expect(arrives).not.toBe('none');
  await sheet.evaluate((element) => {
    const leaving = new Promise((resolve) => {
      element.addEventListener('transitionrun', (event) => {
        if (event.target !== element) return;
        const { visibility } = getComputedStyle(element);
        resolve({ visibility, inert: element.hasAttribute('inert') });
      });
    });
    Object.assign(window, { leaving });
  });
  await sheet.getByRole('button', { name: 'Close' }).click();
  expect(await page.evaluate(() => (window as unknown as { leaving: unknown }).leaving)).toEqual({
    visibility: 'visible',
    inert: true,
  });
  await expect(sheet).toBeHidden();
});

test('a narrow screen can reach the parts of Settings and the press that closes them', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(!testInfo.project.name.includes('narrow'), 'narrow flow');
  await openSalidium(page, daemon);
  const storage = await openSettings(page, 'storage');
  await storage.getByRole('button', { name: NAMES.close, exact: true }).click();
  await expect(storage).toBeHidden();
  await expect(page.locator('main')).toBeFocused();
});

test('long names stay inside the page', async ({ page, daemon }, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'sets its own widths');
  const id = 'claude-code:e2e-long-names';
  const long = `${'invoice-reconciliation-'.repeat(8)}service-file.ts`;
  daemon.record(id, (agent) => [
    agent.turnStarted(`Round the prices in src/${long}.`),
    ...agent.edit('e1', '/repo/example/src/pay.ts', 6, 2),
    ...agent.command('t1', 'npx vitest run', 'Tests  12 passed (12)', { exitCode: 0 }),
    ...agent.edit('e2', `/repo/example/src/${long}`, 3, 1),
    ...agent.command('s1', `sed -i '' s/a/b/ src/${long}`, ''),
    agent.turnEnded(`Rounded in \`src/${long}\`.`),
  ]);
  await openSalidium(page, daemon, id);
  const fits = async () => {
    await page.keyboard.press('a');
    for (const width of [320, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      const over = () =>
        page.evaluate(() =>
          Array.from(document.querySelectorAll('.sp *'))
            .filter((one) => {
              const { left, right, width } = one.getBoundingClientRect();
              return width > 0 && !one.closest('pre') && (left < -1 || right > innerWidth + 1);
            })
            .map((one) => `${one.className} ${one.textContent?.slice(0, 40)}`),
        );
      // The page takes a moment to follow a window that changed.
      await expect.poll(over, `${width} wide`).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
      // Chromium wraps at a soft break even in a line that must not wrap.
      const wrapped = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.sp wbr'))
          .filter((one) => {
            const { display, whiteSpace } = getComputedStyle(one);
            return display !== 'none' && whiteSpace.startsWith('nowrap');
          })
          .map((one) => `${one.parentElement?.className} ${one.parentElement?.textContent}`),
      );
      expect(wrapped, `${width} wide`).toEqual([]);
    }
  };
  await expect(page.locator('.sp-record')).toContainText(long);
  await fits();
  const way = await openSteps(page);
  await expect(way.locator('.sp-step').filter({ hasText: long }).first()).toBeVisible();
  await fits();
});
