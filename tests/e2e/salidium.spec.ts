import AxeBuilder from '@axe-core/playwright';
import type { Locator, Page } from '@playwright/test';
import { LABELS, wordsIn } from '../../packages/core/dist/facts/index.js';
import type { OperationsOverview, WayHelper } from '../../packages/protocol/dist/index.js';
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

/** Opens "More" and presses what stands there. */
async function choose(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: LABELS.more, exact: true }).click();
  await page.getByRole('menuitem', { name }).click();
}

/** Appearance, Models and Storage are the parts of one panel. In a narrow window it is modal. */
async function openSettings(page: Page, part: 'Models' | 'Storage'): Promise<Locator> {
  await choose(page, LABELS.settings);
  await page.getByRole('button', { name: part, exact: true }).click();
  const isNarrow = page.viewportSize()?.width === 390;
  return page.getByRole(isNarrow ? 'dialog' : 'complementary', { name: `Settings: ${part}` });
}

/** What stands beside a name. */
const beside = (part: Locator, name: string) =>
  part.locator('.sp-pairs > div').filter({ has: part.page().getByText(name, { exact: true }) });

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
  await choose(page, LABELS.save);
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

  const more = page.getByRole('button', { name: LABELS.more, exact: true });
  await more.click();
  const docs = page.getByRole('menuitem', { name: LABELS.documentation });
  await expect(docs).toHaveAttribute('href', 'https://salidium.com/docs');
  await expect(docs).toHaveAttribute('target', '_blank');
  await page.keyboard.press('Escape');
  await expect(docs).toBeHidden();
  await expect(more).toBeFocused();

  await page.getByRole('tab', { name: /Activity/ }).click();
  const way = page.locator('#way');
  daemon.appendEdit('/repo/checkout/src/shipping.ts');
  const step = way.locator('.sp-step').filter({ hasText: 'src/shipping.ts' }).last();
  await step.locator('> summary').click();
  const trigger = step.getByRole('button', { name: LABELS.raw });
  await trigger.click();
  const source = page.getByRole('dialog');
  await expect(source.getByRole('button', { name: 'As the agent wrote it' })).toBeVisible();
  await expect(source).toContainText('shipping.ts');
  await expectNoA11yViolations(page);

  await page.keyboard.press('Escape');
  await expect(source).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test('models and usage keeps both ledgers and explanation controls in one rail', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  await openSalidium(page, daemon);

  const models = await openSettings(page, 'Models');
  await expect(models.getByRole('heading', { name: 'Models' })).toBeVisible();
  await expect(models).toContainText('test-model');
  await expect(models).toContainText('No token data');
  await expect(models.getByRole('heading', { name: 'Explanation', exact: true })).toBeVisible();
  await expect(models.getByRole('button', { name: 'Local only' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(models).toContainText('No model calls');
  await expect(models.getByRole('button', { name: 'Same as coding' })).toHaveCount(0);
  await expect(models.locator('summary', { hasText: /a model|the model/ })).toHaveCount(0);

  await models.getByRole('button', { name: 'When done' }).click();
  await expect(models).toContainText('claude-haiku-4-5-20251001');
  await expect(models.getByRole('button', { name: 'Same as coding' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(models.getByRole('button', { name: 'When done' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await models.locator('summary', { hasText: 'Choose a model' }).click();
  const modelChoices = models.getByRole('list', { name: 'Models for the summaries' });
  await expect(modelChoices).toBeVisible();
  await expect(
    modelChoices.getByRole('button', { name: /test-model Current coding model/ }),
  ).toBeVisible();
  await expect(
    modelChoices.getByRole('button', {
      name: /claude-haiku-4-5-20251001 Salidium default/,
    }),
  ).toHaveAttribute('aria-pressed', 'true');
  await modelChoices.getByRole('button', { name: /test-model Current coding model/ }).click();
  await expect(
    modelChoices.getByRole('button', { name: /test-model Current coding model/ }),
  ).toHaveAttribute('aria-pressed', 'true');
  await models.getByRole('button', { name: 'Codex' }).click();
  await expect(
    modelChoices.getByRole('button', { name: /Automatic Codex chooses/ }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(models.getByRole('textbox', { name: 'Model name' })).toHaveCount(0);
  await models.locator('summary', { hasText: 'Other model' }).click();
  await expect(models.getByRole('textbox', { name: 'Model name' })).toBeFocused();
  await expect(models.getByRole('heading', { name: 'Usage' })).toBeVisible();
  await expect(models).toContainText('all runs');
  await expect(page.getByRole('dialog', { name: 'Explanation' })).toHaveCount(0);
  await models.getByRole('button', { name: 'Local only' }).click();
  await expect(models.getByRole('button', { name: 'Local only' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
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
  const models = await openSettings(page, 'Models');
  expect(modelListRequests).toBe(0);

  await models.getByRole('button', { name: 'Local model', exact: true }).click();
  await expect(models.getByRole('button', { name: 'Local model', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(models).toContainText('Runs locally through Ollama (http://127.0.0.1:11434)');
  await expect(models).toContainText('Nothing leaves this machine');
  // The local route has no default, so nothing is written until the reader picks a model.
  await expect(models).toContainText('Choose an installed Ollama model to enable local summaries.');
  // Local only still means no model call; the two are never the same button.
  await expect(models.getByRole('button', { name: 'Local only', exact: true })).toHaveAttribute(
    'aria-pressed',
    'false',
  );

  await models.locator('summary', { hasText: 'Choose a model' }).click();
  const choices = models.getByRole('list', { name: 'Models for the summaries' });
  await expect(choices.getByRole('button')).toHaveCount(2);
  await expect(choices.getByRole('button', { name: /Automatic/ })).toHaveCount(0);
  await expect(models.locator('summary', { hasText: 'Other model' })).toHaveCount(0);
  await choices.getByRole('button', { name: /local-b:7b Installed in Ollama/ }).click();
  await expect(
    choices.getByRole('button', { name: /local-b:7b Installed in Ollama/ }),
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(models).toContainText('local-b:7b · Ollama');
  await expect(models).not.toContainText('Choose an installed Ollama model');
  expect(settings).toMatchObject({ backend: 'ollama', model: 'local-b:7b' });
  await expectNoA11yViolations(page);
});

test('the narrow layout uses the same models and usage rail', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(!testInfo.project.name.includes('narrow'), 'narrow flow');
  await openSalidium(page, daemon);

  const models = await openSettings(page, 'Models');
  await expect(models).toBeVisible();
  await expect(models.getByRole('heading', { name: 'Models' })).toBeVisible();
  await expect(models.getByRole('heading', { name: 'Explanation', exact: true })).toBeVisible();
  await expect(models.getByRole('heading', { name: 'Usage' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Explanation' })).toHaveCount(0);
  await expectNoA11yViolations(page);
});

test('ingest and storage reports local cost and controls collection', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  const narrow = page.viewportSize()?.width === 390;
  const ingest = await openSettings(page, 'Storage');
  await expect(ingest).toBeVisible();
  // The keyboard stays at the press that was used.
  await expect(ingest.getByRole('button', { name: 'Storage', exact: true })).toBeFocused();
  const overview = ingest.getByRole('region', { name: 'Overview' });
  await expect(overview).toContainText('Healthy');
  await expect(beside(overview, 'Collection')).toContainText('Active');
  await expect(beside(overview, 'Waiting to be read')).toContainText(/Nothing|file/);
  await expect(overview).toContainText('Kept forever');
  /*
   * Where the store stands against the size that raises an alert.
   *
   * Retention defaults to keeping everything and the only signal that the store had grown was that
   * alert firing at 5 GB, which arrives once there are already 5 GB. A fixture store is small
   * enough that the room left rounds to the whole mark, which is the case that used to render as
   * "5.00 GB below the 5.00 GB warning mark".
   */
  await expect(beside(overview, 'Size on disk').first()).toContainText('Salidium warns at 5 GB.');
  // They stand open while files wait, and in a fold while nothing happens.
  const rates = overview.locator('summary', { hasText: 'Activity rates' });
  if (await rates.isVisible()) await rates.click();
  await expect(beside(overview, 'Files that wait')).toBeVisible();
  await expect(beside(overview, 'All are read in')).toBeVisible();

  const alerts = ingest.getByRole('region', { name: 'Alerts', exact: true });
  await expect(alerts).toContainText('No active alerts');
  const service = ingest.getByRole('region', { name: 'Background service' });
  await expect(service).toContainText('Closing this tab does not stop collection');
  await expect(service).toContainText('127.0.0.1:');
  await expect(service).toContainText('Reachable from this computer only.');
  const gaps = ingest.getByRole('region', { name: 'Collection gaps' });
  await expect(gaps).toContainText('No gaps recorded');

  await ingest.locator('summary', { hasText: 'Retention & alerts' }).click();
  // A shorter time deletes sessions, so it asks first.
  const kept = ingest.getByRole('combobox', { name: /Keep session history/ });
  await kept.focus();
  await kept.selectOption('30');
  const question = ingest.getByRole('alert').filter({ hasText: '30 days' });
  await expect(question).toContainText(/cannot be undone|nothing to delete/);
  await expect(kept).toBeFocused();
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toHaveCount(0);
  await expect(kept).toHaveValue('forever');
  await expect(kept).toBeFocused();

  const queueAge = ingest.getByRole('combobox', { name: /Warn when files wait for/ });
  await queueAge.focus();
  await queueAge.selectOption('30');
  await expect(queueAge).toHaveAccessibleName(/Customized/);
  await expect(queueAge).toBeFocused();
  const nativeNotifications = ingest.getByRole('switch', { name: 'Desktop notifications' });
  await nativeNotifications.click();
  await expect(nativeNotifications).toBeChecked();
  await ingest.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(queueAge).not.toHaveValue('30');
  await expect(queueAge).not.toHaveAccessibleName(/Customized/);
  await expect(nativeNotifications).not.toBeChecked();

  const stored: string[] = [];
  page.on('request', (one) => {
    if (one.method() === 'PUT') stored.push(new URL(one.url()).pathname);
  });
  await ingest.getByRole('button', { name: 'Pause collection' }).focus();
  await page.keyboard.down('Enter');
  await expect(ingest.getByRole('button', { name: 'Resume collection' })).toBeVisible();
  for (let held = 0; held < 3; held++) await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(beside(overview, 'Collection')).toContainText('Paused');
  await ingest.getByRole('button', { name: 'Resume collection' }).click();
  await expect(ingest.getByRole('button', { name: 'Pause collection' })).toBeVisible();
  expect(stored, 'Enter that is held pauses once').toEqual(['/api/collection', '/api/collection']);
  await expect(gaps).toContainText('You paused collection');
  await expect(gaps).toContainText(
    'What your agents did during the pause was left out, as you asked',
  );

  const layout = await ingest.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      width: Math.round(rect.width),
      right: Math.round(innerWidth - rect.right),
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  // The sheet floats over the page's right edge: inside the window, and on a desktop leaving most
  // of the report readable beside it.
  expect(layout.width).toBeLessThanOrEqual(narrow ? 390 : 520);
  expect(layout.right).toBeGreaterThanOrEqual(0);
  expect(layout.overflow).toBe(0);
  await expectNoA11yViolations(page);

  await page.keyboard.press('Escape');
  await expect(ingest).toBeHidden();
});

/*
 * The measurement, from never having run to a bar whose parts add up to the file.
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
  const ingest = await openSettings(page, 'Storage');
  const composition = ingest.getByRole('region', { name: 'Storage breakdown' });
  await expect(composition).toBeVisible();

  // Never measured is a state it says out loud, rather than a store of no size.
  await expect(composition).toContainText('Not scanned');
  await expect(composition).toContainText('A scan of the local database shows how much space');
  const measure = composition.getByRole('button', { name: 'Analyze storage' });
  await expect(measure).toBeEnabled();

  await measure.click();
  await expect(composition.getByRole('button', { name: 'Rescan storage' })).toBeEnabled({
    timeout: 20_000,
  });

  for (const part of [
    'Recorded sessions',
    'Saved states',
    'Where each entry came from',
    'Indexes and metadata',
    'Freed space',
  ]) {
    await expect(composition.getByText(part, { exact: true })).toBeVisible();
  }
  // The parts that are not obvious from their names say what they are.
  await expect(composition).toContainText('They are made again when they are needed.');
  await expect(composition).toContainText('Of the SQLite database.');
  // Never presented as live.
  await expect(composition).toContainText(/Scanned at .+, in .+\./);

  /*
   * The bar is the claim that the parts are the whole, so it is checked as geometry rather than as
   * text: the segments have to fill it, not merely exist.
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
  await expect(composition.getByRole('heading', { name: 'Largest projects' })).toBeVisible();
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
  const ingest = await openSettings(page, 'Storage');

  /*
   * Every state a reader sees here is in words, not in the enum that produced it.
   *
   * The badge printed `health.overall` straight through, so a critical store said "critical" in
   * lower case beside a heading that says "Needs attention"; the maintenance row printed
   * "failure · 65%"; and an alert's only state line was "notice · recovered".
   */
  await expect(ingest.getByText('Critical', { exact: true })).toBeVisible();
  await expect(ingest.getByText('Maintenance needs recovery')).toBeVisible();
  await expect(ingest.getByText('The original store is intact.')).toBeVisible();
  await expect(ingest.getByText('Verification stopped before replacement.')).toBeVisible();
  await expect(ingest.getByText('Logical digest mismatch; source store preserved.')).toBeVisible();
  const maintenance = ingest.getByRole('alert').filter({ hasText: 'Verification stopped' });
  await expect(maintenance.getByText('Did not finish', { exact: true })).toBeVisible();
  await expect(maintenance.getByText('65%', { exact: true })).toBeVisible();
  await expect(ingest.getByRole('progressbar', { name: 'Maintenance progress' })).toHaveAttribute(
    'value',
    '0.65',
  );
  await expect(ingest.getByText('Action needed', { exact: true })).toBeVisible();

  /*
   * A resolved alert is shown in its own words rather than the ones that raised it.
   *
   * The row rendered `title` and `detail` whatever the state, so the recovered entry repeated the
   * problem in the present tense and differed from an active one by a CSS class. The macOS
   * notification had the same fault from the same source: "Recovered: The durable queue is
   * growing".
   */
  await ingest.getByText('Recently resolved').click();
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
  await ingest.getByText('Verification stopped before replacement.').scrollIntoViewIfNeeded();
  await page.screenshot({
    path: testInfo.outputPath('operations-maintenance-failure.png'),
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
  const ingest = await openSettings(page, 'Storage');
  const policy = ingest.locator('details', { hasText: 'Retention & alerts' });
  if (!(await policy.evaluate((fold: HTMLDetailsElement) => fold.open)))
    await policy.locator('> summary').click();
  const reset = ingest.getByRole('button', { name: 'Reset to defaults' });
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
  await page.getByRole('tab', { name: /Activity/ }).click();
  const way = page.locator('#way');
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
test('the panel that slides in also slides out, and cannot be reached while it does', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'wide flow');
  await openSalidium(page, daemon);
  await choose(page, LABELS.settings);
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
  const storage = await openSettings(page, 'Storage');
  await storage.getByRole('button', { name: 'Close' }).click();
  await expect(storage).toBeHidden();
  await expect(page.getByRole('button', { name: LABELS.more, exact: true })).toBeFocused();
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
  await page.getByRole('tab', { name: /Checks/ }).click();
  await expect(page.locator('main .sp-facts')).toContainText(long);
  await page.getByRole('tab', { name: /Activity/ }).click();
  for (const summary of await page.locator('.sp-below > section > details > summary').all())
    await summary.click();
  await expect(page.locator('#way .sp-step').filter({ hasText: long }).first()).toBeVisible();
  for (const width of [320, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const over = await page.evaluate(() =>
      Array.from(document.querySelectorAll('.sp *'))
        .filter((one) => {
          const { left, right, width } = one.getBoundingClientRect();
          return width > 0 && !one.closest('pre') && (left < -1 || right > innerWidth + 1);
        })
        .map((one) => `${one.className} ${one.textContent?.slice(0, 40)}`),
    );
    expect(over, `${width} wide`).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  }
});
