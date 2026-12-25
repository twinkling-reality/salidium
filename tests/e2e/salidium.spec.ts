import AxeBuilder from '@axe-core/playwright';
import type { OperationsOverview } from '../../packages/protocol/dist/index.js';
import { expect, openSalidium, test } from './fixtures.ts';

async function expectNoA11yViolations(page: import('@playwright/test').Page): Promise<void> {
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

/** Session tools that are not on the toolbar itself live in its "More session actions" menu. */
async function chooseSessionAction(
  page: import('@playwright/test').Page,
  name: string,
): Promise<void> {
  await page.getByRole('button', { name: 'More session actions' }).click();
  await page.getByRole('menuitem', { name }).click();
}

/** Appearance, Models and Storage are tabs of one settings sheet. */
async function openModelSettings(
  page: import('@playwright/test').Page,
): Promise<import('@playwright/test').Locator> {
  await page.locator('.toolbar').getByRole('button', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Models', exact: true }).click();
  return page.getByRole('complementary', { name: 'Models & Usage' });
}

async function openStorageSettings(
  page: import('@playwright/test').Page,
): Promise<import('@playwright/test').Locator> {
  await chooseSessionAction(page, 'Ingest & Storage');
  return page.getByRole('complementary', { name: 'Ingest & Storage' });
}

const PERSONALIZE_EDITOR = 'Personalize terms and examples';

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

test('generated diagrams, personalization, and report export keep their boundaries', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  const narrow = page.viewportSize()?.width === 390;
  if (narrow) {
    await page.getByRole('button', { name: 'Hide the session list' }).click();
  }

  const explanation = page.getByRole('region', { name: 'Generated explanation' });
  await expect(explanation).toBeVisible();
  await expect(explanation.getByRole('heading', { name: 'Why' })).toBeVisible();
  await expect(explanation.getByRole('heading', { name: 'How' })).toBeVisible();
  await expect(explanation.getByRole('heading', { name: 'Approach changed' })).toBeVisible();
  await expect(explanation.locator('#sec-why ol, #sec-why ul')).toHaveCount(3);
  await expect(explanation.locator('#sec-how ul')).toHaveCount(1);

  const colors = await explanation.evaluate((region) => {
    const why = region.querySelector<HTMLElement>('#sec-why .fd-lane');
    const how = region.querySelector<HTMLElement>('#sec-how .fd-branches .fd-node');
    const background = getComputedStyle(region).backgroundColor;
    const channels = (value: string) => {
      const numbers = value.match(/[\d.]+/g)?.map(Number) ?? [];
      return value.startsWith('color(srgb')
        ? numbers.slice(0, 3).map((number) => number * 255)
        : numbers.slice(0, 3);
    };
    const luminance = (value: string) => {
      const [r = 0, g = 0, b = 0] = channels(value).map((number) => {
        const channel = number / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (a: string, b: string) => {
      const [lighter = 0, darker = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
      return (lighter + 0.05) / (darker + 0.05);
    };
    const whyBorder = why ? getComputedStyle(why).borderColor : '';
    const howBorder = how ? getComputedStyle(how).borderColor : '';
    return {
      why: whyBorder,
      how: howBorder,
      whyContrast: contrast(whyBorder, background),
      howContrast: contrast(howBorder, background),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(colors.why).not.toBe('');
  expect(colors.how).not.toBe('');
  expect(colors.why).not.toBe(colors.how);
  expect(colors.whyContrast).toBeGreaterThanOrEqual(3);
  expect(colors.howContrast).toBeGreaterThanOrEqual(3);
  expect(colors.overflow).toBe(0);
  await expectNoA11yViolations(page);

  const theme = page.getByRole('button', { name: /Theme:/ });
  await theme.click();
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expectNoA11yViolations(page);

  await chooseSessionAction(page, 'Personalize terms');
  const personalize = page.getByRole('region', { name: PERSONALIZE_EDITOR });
  await personalize
    .getByLabel('Explanation style')
    .fill('I run payment operations. Use restaurant kitchens and logistics as examples.');
  await expect(personalize).toContainText('Unsaved changes');
  await personalize.getByRole('button', { name: 'Save terms', exact: true }).click();
  await expect(personalize).toContainText('Saved on this machine');
  // Explanations are off, so saving the note must not offer to send it to a model.
  await expect(personalize.getByRole('button', { name: 'Apply', exact: true })).toHaveCount(0);
  await expectNoA11yViolations(page);
  const deleteTerms = personalize.getByRole('button', {
    name: 'Delete saved terms',
    exact: true,
  });
  await expect(deleteTerms.locator('svg')).toHaveCount(1);
  await expect
    .poll(() => deleteTerms.evaluate((button) => getComputedStyle(button).borderTopWidth))
    .toBe('1px');
  await deleteTerms.click();
  await expect(personalize).toContainText('Not saved');
  await chooseSessionAction(page, 'Personalize terms');
  await expect(personalize).toBeHidden();

  const downloadPromise = page.waitForEvent('download');
  await chooseSessionAction(page, 'Export JSON');
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toBe('salidium-improve-checkout-safeguards.json');
});

test('an explicit personalization call stays reversible and presentation-only', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'the responsive dialog is covered above');
  let profile = {
    version: 2 as const,
    enabled: false,
    revision: 'none',
    profile: { guidance: '' },
  };
  let failGeneration = false;
  await page.route('**/api/settings/personalization', async (route) => {
    if (route.request().method() === 'PUT') {
      const request = route.request().postDataJSON() as Pick<typeof profile, 'enabled' | 'profile'>;
      profile = { version: 2, revision: 'e2e-profile', ...request };
    } else if (route.request().method() === 'DELETE') {
      profile = {
        version: 2,
        enabled: false,
        revision: 'none',
        profile: { guidance: '' },
      };
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(profile),
    });
  });
  await page.route('**/api/settings/explainer', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        cadence: 'session',
        backend: 'auto',
        model: null,
        envOff: false,
        backendLocked: false,
        modelLocked: false,
        activeBackend: 'auto',
        activeModel: null,
        availableBackends: ['claude', 'codex'],
        routes: {
          claudeCode: { backend: 'claude', model: 'test-explainer' },
          codex: { backend: 'codex', model: 'Codex CLI default (not pinned)' },
        },
      }),
    });
  });
  await page.route('**/api/sessions/**/personalized-presentation', async (route) => {
    if (failGeneration) {
      await route.fulfill({ status: 500, body: 'generation failed' });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        basedOnSeq: 6,
        model: 'test-personalizer',
        generatedAt: '2026-08-23T18:00:00.000Z',
        profileRevision: 'e2e-profile',
        what: {
          summary: 'Checkout validation now blocks an invalid cart before payment.',
          currently: null,
        },
        why: {
          summary: 'Two tickets reach one payment gate.',
          lanes: [
            { title: 'Cart ticket', steps: ['Read every cart line', 'Reject a bad quantity'] },
            {
              title: 'Checkout ticket',
              steps: ['Read the submitted total', 'Reject a stale total'],
            },
          ],
          chain: ['Both tickets must pass', 'Payment can start'],
        },
        how: {
          summary: 'One worker checks both tickets.',
          root: 'checkout guard',
          steps: ['Check every cart line', 'Compare the submitted total', 'Return one safe result'],
        },
        approachChange: {
          from: 'Validate after payment starts',
          fromSteps: ['Create the payment request', 'Reject the invalid cart'],
          why: 'The rejected cart could already have started a payment.',
          to: 'Validate before payment starts',
          toSteps: ['Check the cart first', 'Start one valid payment'],
        },
        analogies: {
          why: 'Like two order tickets reaching one kitchen pass.',
          how: 'Like one expediter checking both tickets.',
        },
      }),
    });
  });

  await openSalidium(page, daemon);
  const panel = page.getByRole('region', { name: PERSONALIZE_EDITOR });
  await chooseSessionAction(page, 'Personalize terms');
  await panel
    .getByLabel('Explanation style')
    .fill('I run a restaurant kitchen. Use kitchen tickets and handoffs as examples.');
  await panel.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(panel, 'a finished personalization puts its editor away').toBeHidden();

  // The report's own control says whether this report is currently personalized.
  const explanation = page.getByRole('region', { name: 'Generated explanation' });
  const editTerms = explanation.getByRole('button', { name: 'Edit terms', exact: true });
  await expect(editTerms).toBeVisible();
  await editTerms.click();
  await expect(panel.getByRole('button', { name: 'Applied', exact: true })).toBeDisabled();
  await expect(panel).toContainText('Saved on this machine');
  await panel.getByRole('button', { name: `Close ${PERSONALIZE_EDITOR}` }).click();
  await expect(panel).toBeHidden();
  await expect(explanation.locator('.ev-brief-saved-terms')).toContainText(
    'I run a restaurant kitchen',
  );
  await expect(explanation).toContainText('Two tickets reach one payment gate.');
  await expect(explanation).toContainText('In your terms');
  await expect(explanation).toContainText('Personalized by test-personalizer');
  const originalVersion = explanation.getByRole('button', { name: 'Original', exact: true });
  const personalizedVersion = explanation.getByRole('button', {
    name: 'Personalized',
    exact: true,
  });
  await expect(personalizedVersion).toHaveAttribute('aria-pressed', 'true');
  await originalVersion.click();
  await expect(originalVersion).toHaveAttribute('aria-pressed', 'true');
  // Reading the original does not discard the personalized version or hide that there is one.
  await expect(personalizedVersion).toHaveAttribute('aria-pressed', 'false');
  await expect(explanation).toContainText(
    'Two checks converge before the payment request can start.',
  );
  await expect(explanation).not.toContainText('In your terms');
  await personalizedVersion.click();
  await expect(personalizedVersion).toHaveAttribute('aria-pressed', 'true');
  await expect(explanation).toContainText('Two tickets reach one payment gate.');
  await expectNoA11yViolations(page);

  failGeneration = true;
  await editTerms.click();
  await panel.getByLabel('Explanation style').fill('Use logistics handoffs instead.');
  await expect(panel).toContainText('Unsaved changes');
  await panel.getByRole('button', { name: 'Apply', exact: true }).click();
  await expect(panel).toContainText('Saved, but this report was not updated. Try again.');
  await expect(panel).toContainText('Saved on this machine');
  await expect(
    explanation.getByRole('button', { name: 'Personalize terms', exact: true }),
  ).toBeVisible();
  await expect(originalVersion).toHaveCount(0);
  await expect(explanation).toContainText('Generated by test-explainer');

  await page.reload();
  await expect(
    explanation.getByRole('button', { name: 'Personalize terms', exact: true }),
  ).toBeVisible();
  await chooseSessionAction(page, 'Personalize terms');
  await expect(panel.getByLabel('Explanation style')).toHaveValue(
    'Use logistics handoffs instead.',
  );
  await expect(panel).toContainText('Saved on this machine');
});

interface RecordedExit {
  found: boolean;
  display: string;
  visibility: string;
  opacity: string;
  running: string[];
  /** Descendants still drawn on the frame the exit began, and so still there to be kept out of. */
  painted: number;
  inert: boolean;
}

/*
 * Recording the exit rather than sampling for it.
 *
 * The probe here used to read `getComputedStyle` one round trip after the click that dismissed the
 * surface, which is a race against the 180ms it is measuring. Under the load of three engines
 * running in parallel the round trip lost: Chromium failed two runs in three against a stylesheet
 * that was working, because the fade had already finished by the time the question was asked. The
 * listener is installed before the dismissal instead and samples inside the page on the frame the
 * transition is created, so the measurement cannot arrive late whatever the machine is doing.
 */
async function watchExit(page: import('@playwright/test').Page, selector: string): Promise<void> {
  await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`nothing matches ${sel}`);
    const recorded: RecordedExit = {
      found: true,
      display: '',
      visibility: '',
      opacity: '',
      running: [],
      painted: 0,
      inert: false,
    };
    const scope = window as unknown as { __exit: RecordedExit; __exitDone: Promise<void> };
    scope.__exit = recorded;
    /*
     * Transition events are queued rather than dispatched inside the style recalculation, so a
     * question asked the instant after the click can still beat the answer to it. This resolves
     * once the exit has both started and settled, and the sample above was taken when it started,
     * so reading late costs nothing and reading early is no longer possible. The deadline is what
     * turns "no transition was ever created" into a failed assertion rather than a hung test.
     */
    scope.__exitDone = new Promise<void>((resolve) => {
      const deadline = performance.now() + 2_000;
      const tick = () => {
        const running = el.getAnimations().some((animation) => animation.playState === 'running');
        if ((recorded.running.length > 0 && !running) || performance.now() > deadline) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    el.addEventListener('transitionrun', (event) => {
      if (event.target !== el) return;
      if (recorded.running.length === 0) {
        const style = getComputedStyle(el);
        recorded.display = style.display;
        recorded.visibility = style.visibility;
        recorded.opacity = style.opacity;
        recorded.inert = el.hasAttribute('inert');
        recorded.painted = [...el.querySelectorAll('a[href], button, input')].filter(
          (node) =>
            node.getClientRects().length > 0 && getComputedStyle(node).visibility === 'visible',
        ).length;
      }
      recorded.running.push((event as TransitionEvent).propertyName);
    });
  }, selector);
}

async function recordedExit(page: import('@playwright/test').Page): Promise<RecordedExit> {
  return page.evaluate(async () => {
    const scope = window as unknown as { __exit?: RecordedExit; __exitDone?: Promise<void> };
    await scope.__exitDone;
    return (
      scope.__exit ?? {
        found: false,
        display: '',
        visibility: '',
        opacity: '',
        running: [],
        painted: 0,
        inert: false,
      }
    );
  });
}

/*
 * What the closed surface is worth to the keyboard, asked rather than inferred.
 *
 * A count of client rects answered this while the closed state was `display: none`, because a
 * closed surface had no boxes at all. `visibility: hidden` leaves every rect exactly where layout
 * put it, and the property under test was never whether a row has a box: it is whether the
 * keyboard can land on one. So each candidate is offered focus and asked whether it took it.
 */
function settled(
  page: import('@playwright/test').Page,
  selector: string,
): Promise<{ found: boolean; visibility: string; candidates: number; focusable: number }> {
  return page.evaluate(async (sel) => {
    const el = document.querySelector(sel);
    if (!el) return { found: false, visibility: '', candidates: 0, focusable: 0 };
    await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
    const restore = document.activeElement as HTMLElement | null;
    const candidates = [...el.querySelectorAll<HTMLElement>('a[href], button, input')];
    let focusable = 0;
    for (const node of candidates) {
      node.focus();
      if (document.activeElement === node) focusable += 1;
    }
    restore?.focus?.();
    return {
      found: true,
      visibility: getComputedStyle(el).visibility,
      candidates: candidates.length,
      focusable,
    };
  }, selector);
}

test('session evidence, source drill-through, and live updates remain accessible', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  let streamAttempts = 0;
  await page.route('**/api/sessions/**/stream**', async (route) => {
    streamAttempts += 1;
    if (streamAttempts === 1) await route.abort('connectionreset');
    else await route.continue();
  });
  await openSalidium(page, daemon);
  await expect.poll(() => streamAttempts).toBeGreaterThanOrEqual(2);
  await expectNoA11yViolations(page);

  /*
   * The report is the screen the product's own vocabulary appears on, so it is the screen that has
   * to carry a route to what defines it. This used to be reachable only before a reader's first
   * run had ever happened, which is to say never again afterwards.
   */
  const moreActions = page.getByRole('button', { name: 'More session actions' });
  await moreActions.click();
  const docs = page.getByRole('menuitem', { name: 'Documentation' });
  await expect(docs).toBeVisible();
  await expect(docs).toHaveAttribute('href', 'https://salidium.com/docs');
  await expect(docs).toHaveAttribute('target', '_blank');
  await page.keyboard.press('Escape');
  await expect(docs).toBeHidden();
  await expect(moreActions).toBeFocused();

  const evidenceTrigger = page.getByRole('button', { name: 'Evidence', exact: true });
  await evidenceTrigger.click();
  const evidence = page.getByRole('complementary', { name: 'Session evidence', exact: true });
  await expect(evidence).toBeVisible();
  await expect(evidence).toContainText('1 of 1 file verified since last edit');
  await expect(evidence.getByRole('tab', { name: /Files\s*1/ })).toBeVisible();
  await expect(evidence.getByRole('tab', { name: /Checks\s*1/ })).toBeVisible();
  await expect(evidence.getByRole('tab', { name: /Trail\s*1/ })).toBeVisible();
  await expectNoA11yViolations(page);

  await evidence.getByRole('tab', { name: /Checks/ }).click();
  await expect(evidence).toContainText('Passing 12/12');
  await evidence.getByRole('tab', { name: /Trail/ }).click();
  await expect(evidence.getByRole('heading', { name: /Turns\s*1/ })).toBeVisible();
  await evidence.getByRole('tab', { name: /Files/ }).click();
  await expect(evidence.getByRole('button', { name: /cart\.ts/ })).toBeVisible();

  daemon.appendEdit('/repo/checkout/src/shipping.ts');
  await expect(evidence.getByRole('tab', { name: /Files\s*2/ })).toBeVisible();
  // The new edit has no check after it, so the panel must not count it as verified.
  await expect(evidence).toContainText('1 of 2 files verified since last edit');

  const recordTrigger = evidence.getByRole('button', { name: /shipping\.ts/ });
  await recordTrigger.click();
  const source = page.locator('.drawer[role="dialog"]');
  await expect(source).toBeVisible();
  await expect(source.getByRole('button', { name: 'Provider record' })).toBeVisible();
  await expectNoA11yViolations(page);

  await page.keyboard.press('Escape');
  await expect(source).toBeHidden();
  await expect(recordTrigger).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(evidence).toBeHidden();
});

test('sessions without evidence omit the control and panel', async ({ page, daemon }, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  await openSalidium(page, daemon);

  const find = page.getByRole('textbox', { name: 'Find a session by name, repo or id' });
  await find.fill('empty-session');
  await page.getByRole('button', { name: /Empty transcript/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Empty transcript' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Evidence' })).toHaveCount(0);
  await expect(
    page.getByRole('complementary', { name: 'Session evidence', exact: true }),
  ).toHaveCount(0);
  await expectNoA11yViolations(page);
});

test('models and usage keeps both ledgers and explanation controls in one rail', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  await openSalidium(page, daemon);

  const models = await openModelSettings(page);
  await expect(models.getByRole('heading', { name: 'Models' })).toBeVisible();
  await expect(models).toContainText('test-model');
  await expect(models).toContainText('No token data');
  await expect(models.getByRole('heading', { name: 'Explanation' })).toBeVisible();
  await expect(models.getByRole('button', { name: 'Local only' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(models).toContainText('No model calls');
  await expect(models.getByRole('button', { name: 'Same as coding' })).toHaveCount(0);
  await expect(models.getByRole('button', { name: 'Choose a model' })).toHaveCount(0);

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
  await expect(models.getByRole('textbox', { name: 'Model name' })).toHaveCount(0);
  await models.getByRole('button', { name: 'Choose a model' }).click();
  const modelChoices = models.getByRole('list', { name: 'Explanation model choices' });
  await expect(modelChoices).toBeVisible();
  await expect(
    modelChoices.getByRole('button', { name: /test-model Current coding model/ }),
  ).toBeVisible();
  await expect(
    modelChoices.getByRole('button', {
      name: /claude-haiku-4-5-20251001 Salidium default/,
    }),
  ).toHaveAttribute('aria-current', 'true');
  await modelChoices.getByRole('button', { name: /test-model Current coding model/ }).click();
  await expect(
    modelChoices.getByRole('button', { name: /test-model Current coding model/ }),
  ).toHaveAttribute('aria-current', 'true');
  await models.getByRole('button', { name: 'Codex' }).click();
  await expect(
    modelChoices.getByRole('button', { name: /Automatic Codex chooses/ }),
  ).toHaveAttribute('aria-current', 'true');
  await expect(models.getByRole('textbox', { name: 'Model name' })).toHaveCount(0);
  await modelChoices.getByRole('button', { name: /Other model/ }).click();
  await expect(models.getByRole('textbox', { name: 'Model name' })).toBeVisible();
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
  const models = await openModelSettings(page);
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

  await models.getByRole('button', { name: 'Choose a model' }).click();
  const choices = models.getByRole('list', { name: 'Explanation model choices' });
  await expect(choices.getByRole('button')).toHaveCount(2);
  await expect(choices.getByRole('button', { name: /Automatic/ })).toHaveCount(0);
  await expect(choices.getByRole('button', { name: /Other model/ })).toHaveCount(0);
  await choices.getByRole('button', { name: /local-b:7b Installed in Ollama/ }).click();
  await expect(
    choices.getByRole('button', { name: /local-b:7b Installed in Ollama/ }),
  ).toHaveAttribute('aria-current', 'true');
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

  const sessions = page.getByRole('dialog', { name: 'Salidium' });
  await expect(sessions).toBeVisible();
  await expect(sessions.getByRole('button', { name: 'Explanation model and usage' })).toHaveCount(
    0,
  );
  await sessions.getByRole('button', { name: 'Hide the session list' }).click();
  const models = await openModelSettings(page);

  await expect(sessions).toBeHidden();
  await expect(models).toBeVisible();
  await expect(models.getByRole('heading', { name: 'Models' })).toBeVisible();
  await expect(models.getByRole('heading', { name: 'Explanation' })).toBeVisible();
  await expect(models.getByRole('heading', { name: 'Usage' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: 'Explanation' })).toHaveCount(0);
  await expectNoA11yViolations(page);
});

test('ingest and storage reports local cost and controls collection', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  const narrow = page.viewportSize()?.width === 390;
  if (narrow) {
    await page.getByRole('button', { name: 'Hide the session list' }).click();
  }

  const ingest = await openStorageSettings(page);
  await expect(ingest).toBeVisible();
  await expect(ingest).toHaveAttribute('id', 'ingest-storage-inspector');
  await expect(ingest.getByTitle('Hide Ingest & Storage')).toBeFocused();
  const overview = ingest.getByRole('region', { name: 'Overview' });
  await expect(overview).toContainText('Healthy');
  await expect(overview.locator('.ops-stat-card', { hasText: 'Collection' })).toContainText(
    'Active',
  );
  await expect(overview.locator('.ops-stat-card', { hasText: 'Queue' })).toContainText('waiting');
  await expect(overview).toContainText('Kept forever');
  /*
   * Where the store stands against the size that raises an alert.
   *
   * Retention defaults to keeping everything and the only signal that the store had grown was that
   * alert firing at 5 GB, which arrives once there are already 5 GB. A fixture store is small
   * enough that the room left rounds to the whole mark, which is the case that used to render as
   * "5.00 GB below the 5.00 GB warning mark".
   */
  await expect(overview).toContainText('alerts at 5.00 GB');
  await overview.getByText('Activity rates').click();
  await expect(overview.getByText('Queue rate')).toBeVisible();
  await expect(overview.getByText('Drain rate')).toBeVisible();

  const alerts = ingest.getByRole('region', { name: 'Alerts', exact: true });
  await expect(alerts).toContainText('No active alerts');
  const service = ingest.getByRole('region', { name: 'Background service' });
  await expect(service).toContainText('Closing this tab does not stop collection');
  await expect(service).toContainText('127.0.0.1:');
  await expect(service).toContainText('this Mac only');
  const gaps = ingest.getByRole('region', { name: 'Collection gaps' });
  await expect(gaps).toContainText('No gaps recorded');

  const policy = ingest.getByRole('button', { name: /Retention & alerts/ });
  await policy.click();
  const queueAgePolicy = ingest
    .locator('.operations-settings > label')
    .filter({ hasText: 'Warn if queue waits' });
  await queueAgePolicy.locator('select').selectOption('30');
  await expect(queueAgePolicy.locator('.setting-source')).toHaveText('Customized');
  const nativeNotifications = ingest.getByRole('checkbox', { name: /Desktop notifications/ });
  await nativeNotifications.click();
  await expect(nativeNotifications).toBeChecked();
  await ingest.getByRole('button', { name: 'Reset to defaults' }).click();
  await expect(policy).toHaveAttribute('aria-expanded', 'false');
  await policy.click();
  await expect(queueAgePolicy.locator('select')).not.toHaveValue('30');
  await expect(queueAgePolicy.locator('.setting-source')).toHaveCount(0);
  await expect(nativeNotifications).not.toBeChecked();

  await ingest.getByRole('button', { name: 'Pause collection' }).click();
  await expect(ingest.getByRole('button', { name: 'Resume collection' })).toBeVisible();
  await expect(overview.getByText('Paused', { exact: true })).toBeVisible();
  await ingest.getByRole('button', { name: 'Resume collection' }).click();
  await expect(ingest.getByRole('button', { name: 'Pause collection' })).toBeVisible();
  await expect(gaps).toContainText('Collection paused');
  await expect(gaps).toContainText('Live hook events were not captured during this window');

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
  if (page.viewportSize()?.width === 390) {
    await page.getByRole('button', { name: 'Hide the session list' }).click();
  }
  const ingest = await openStorageSettings(page);
  const composition = ingest.locator('.is-composition');
  await expect(composition).toBeVisible();

  // Never measured is a state it says out loud, rather than a store of no size.
  await expect(composition).toContainText('Not scanned');
  await expect(composition).toContainText('Scan the local database to see how much space');
  const measure = composition.getByRole('button', { name: 'Analyze storage' });
  await expect(measure).toBeEnabled();

  await measure.click();
  await expect(composition.getByRole('button', { name: 'Rescan storage' })).toBeEnabled({
    timeout: 20_000,
  });
  await expect(composition).toContainText('Scanned');

  for (const part of [
    'Recorded sessions',
    'Replay checkpoints',
    'Provenance records',
    'Indexes and overhead',
    'Reclaimable space',
  ]) {
    await expect(composition.getByText(part, { exact: true })).toBeVisible();
  }
  // The parts that are not obvious from their names say what they are.
  await expect(composition).toContainText('Rebuilt automatically if needed');
  await expect(composition).toContainText('SQLite indexes and internal metadata');
  // Never presented as live.
  await expect(composition).toContainText(/Snapshot from .+\(.+\)\./);

  /*
   * The bar is the claim that the parts are the whole, so it is checked as geometry rather than as
   * text: the segments have to fill it, not merely exist.
   */
  const filled = await composition
    .locator('.composition-part')
    .evaluateAll((nodes) =>
      nodes.reduce(
        (total, node) => total + Number.parseFloat((node as HTMLElement).style.width),
        0,
      ),
    );
  expect(filled).toBeGreaterThan(99.5);
  expect(filled).toBeLessThanOrEqual(100.5);

  // The fixture records one project, and a truncated list would have to say it was truncated.
  await expect(composition.getByRole('heading', { name: 'Largest workspaces' })).toBeVisible();
  await expect(composition.locator('.composition-projects li').first()).toBeVisible();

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
  const narrow = testInfo.project.name.includes('narrow');
  if (narrow) await page.getByRole('button', { name: 'Hide the session list' }).click();
  const ingest = await openStorageSettings(page);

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
  if (page.viewportSize()?.width === 390) {
    await page.getByRole('button', { name: 'Hide the session list' }).click();
  }
  const ingest = await openStorageSettings(page);
  const policy = ingest.getByRole('button', { name: /Retention & alerts/ });
  if ((await policy.getAttribute('aria-expanded')) !== 'true') await policy.click();
  const reset = ingest.getByRole('button', { name: 'Reset to defaults' });
  await expect(reset).toBeEnabled();
  await reset.click();

  await expect(ingest.getByText('Restoring defaults')).toBeVisible();
  await expect(reset).toBeDisabled();
  finishReset();
  await expect(ingest.getByRole('alert')).toContainText(
    'Action could not be completed. request failed: 500',
  );
  await expect(reset).toBeEnabled();
  expect(pageErrors).toEqual([]);
});

test('a compact desktop keeps Personalize reachable and its editor inside the page', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'compact desktop breakpoint');
  const reset = await fetch(`${daemon.url}/api/settings/explainer`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ cadence: 'off' }),
  });
  expect(reset.ok).toBe(true);
  await page.setViewportSize({ width: 886, height: 942 });
  await openSalidium(page, daemon);

  const sessions = page.getByRole('dialog', { name: 'Salidium' });
  await sessions.getByRole('button', { name: 'Hide the session list' }).click();
  await expect(page.getByRole('button', { name: 'More session actions' })).toBeInViewport({
    ratio: 1,
  });
  await page.getByRole('button', { name: 'More session actions' }).click();
  const personalizeControl = page.getByRole('menuitem', { name: 'Personalize terms' });
  await expect(personalizeControl).toBeInViewport({ ratio: 1 });
  await expect(personalizeControl.locator('svg')).toHaveCount(1);
  await personalizeControl.click();
  const personalize = page.getByRole('region', { name: PERSONALIZE_EDITOR });
  await expect(personalize.getByLabel('Explanation style')).toBeInViewport({ ratio: 1 });
  await expect(personalize.getByRole('button', { name: 'Save terms', exact: true })).toBeInViewport(
    { ratio: 1 },
  );

  const layout = await personalize.locator('.ex-personalize').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      right: Math.round(innerWidth - rect.right),
      width: Math.round(rect.width),
      sheets: document.querySelectorAll('.studio-sheet').length,
      overflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  expect(layout.width).toBeLessThanOrEqual(512);
  expect(layout.right).toBeGreaterThan(0);
  expect(layout.sheets, 'the editor does not arrive as a sheet over the report').toBe(0);
  expect(layout.overflow).toBe(0);

  await page.setViewportSize({ width: 320, height: 568 });
  await expect(personalize.getByLabel('Explanation style')).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBe(0);
  await expectNoA11yViolations(page);
});

/*
 * The section that quotes a delegated agent verbatim, which nothing could reach until a fixture
 * had one. It guards three things at once: that the disclosure counts the lanes and how many of
 * them reported, that a lane which ended silently says so rather than being dropped, and that the
 * "more" control appears over a statement with something behind it and not over one without.
 *
 * The last of those is why the two lanes are deliberately unalike. A control over text with
 * nothing behind it is worse than no control, and only a measurement can tell the two apart.
 */
test('a session that delegated says what came back', async ({ page, daemon }, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  await openSalidium(page, daemon);

  const find = page.getByRole('textbox', { name: 'Find a session by name, repo or id' });
  await find.fill('e2e-fanout');
  await page.getByRole('button', { name: /Find the unbounded queries/ }).click();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Find the unbounded queries' }),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Evidence', exact: true }).click();
  const evidence = page.getByRole('complementary', { name: 'Session evidence', exact: true });
  await evidence.getByRole('tab', { name: /Trail/ }).click();
  await expect(evidence.getByRole('heading', { name: /Delegated agents\s*2/ })).toBeVisible();

  const rows = evidence.locator('.ev-agent-row');
  await expect(rows).toHaveCount(2);
  const silent = rows.filter({ hasText: 'Read the reporting endpoints' });
  await expect(silent).toContainText('Finished without reporting back');

  const reported = rows.filter({ hasText: 'Read the orders endpoints' });
  const statement = reported.locator('.ev-agent-msg');
  const clamped = await statement.evaluate((el) => el.scrollHeight - el.clientHeight > 1);
  expect(clamped, 'the fixture statement is long enough to be cut off at this width').toBe(true);
  const more = reported.getByRole('button', { name: 'Show more' });
  await expect(more, 'so the control that opens it is offered').toBeVisible();

  await more.click();
  await expect(reported.getByRole('button', { name: 'Show less' })).toBeVisible();
  const opened = await statement.evaluate((el) => el.scrollHeight - el.clientHeight > 1);
  expect(opened, 'and opening it shows the whole statement').toBe(false);

  /* The lane that ended silently has nothing behind it, so it is offered no control at all. */
  await expect(silent.getByRole('button', { name: 'Show more' })).toHaveCount(0);

  await expectNoA11yViolations(page);
});

test('narrow session navigation is a contained modal across resize', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(!testInfo.project.name.includes('narrow'), 'narrow flow');
  await openSalidium(page, daemon);

  const sessions = page.getByRole('dialog', { name: 'Salidium' });
  const close = page.locator('aside.side').getByTitle('Hide the session list ([)');
  await expect(sessions).toBeVisible();
  await expect(close).toBeFocused();
  await expect(page.locator('main')).toHaveAttribute('inert', '');
  await expect(page.locator('.side-backdrop')).toHaveJSProperty('tagName', 'DIV');
  await expect(page.locator('.side-backdrop')).not.toHaveAttribute('tabindex', /.+/);

  const focusables = sessions.locator(
    'a[href]:visible, button:not([disabled]):visible, input:not([disabled]):visible, select:not([disabled]):visible, textarea:not([disabled]):visible, [tabindex]:not([tabindex="-1"]):visible',
  );
  const first = focusables.first();
  const last = focusables.last();
  await last.focus();
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();
  await first.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(last).toBeFocused();

  await page.evaluate(() => {
    const outside = document.createElement('button');
    outside.id = 'outside-focus-probe';
    document.querySelector('main')?.append(outside);
    outside.focus();
  });
  await expect
    .poll(() => sessions.evaluate((dialog) => dialog.contains(document.activeElement)))
    .toBe(true);
  await expectNoA11yViolations(page);

  await page.keyboard.press('Escape');
  await expect(sessions).toBeHidden();
  const reopen = page.locator('.mobile-side-trigger').getByTitle('Show the session list ([)');
  await expect(reopen).toBeFocused();

  await reopen.click();
  await expect(close).toBeFocused();
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(page.getByRole('dialog', { name: 'Salidium' })).toHaveCount(0);
  await expect(page.locator('aside.side')).toBeVisible();
  await expect(close).toBeFocused();
  await expect(page.locator('main')).not.toHaveAttribute('inert', '');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('dialog', { name: 'Salidium' })).toBeVisible();
  await expect(close).toBeFocused();
});

test('rewind reveals a separate control area and preserves the selected report', async ({
  page,
  daemon,
}) => {
  await openSalidium(page, daemon);
  if ((page.viewportSize()?.width ?? 0) <= 900) {
    await page.getByRole('button', { name: 'Hide the session list' }).click();
  }
  const report = page.getByRole('region', { name: 'Generated explanation' });
  await expect(report).toBeVisible();
  const content = page.locator('.session-content');
  const closed = await content.boundingBox();
  expect(closed).not.toBeNull();

  const tray = page.locator('.rewind');
  const toggleRewind = () => chooseSessionAction(page, 'Rewind timeline');
  await toggleRewind();
  await expect(page.locator('.tl-segment').first()).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const report = document.querySelector('.session-content')?.getBoundingClientRect();
        const dock = document.querySelector('.session-dock-host')?.getBoundingClientRect();
        return report && dock ? report.bottom - dock.top : Infinity;
      }),
    )
    .toBeLessThanOrEqual(1);
  const opened = await content.boundingBox();
  expect(opened?.y, 'revealing controls keeps the report header in place').toBe(closed?.y);
  expect(opened?.width, 'revealing controls does not rescale or rewrap the report').toBe(
    closed?.width,
  );
  expect(opened?.height ?? Infinity).toBeLessThan(closed?.height ?? 0);

  // This is a real point-in-time reconstruction: the first recorded turn precedes the
  // generated explanation, so it must disappear rather than merely select a turn control.
  const segments = page.locator('.tl-segment');
  const toolbarHeight = await page
    .getByRole('button', { name: 'More session actions' })
    .evaluate((button) => button.getBoundingClientRect().height);
  const segmentHeights = await segments.evaluateAll((buttons) =>
    buttons.map((button) => button.getBoundingClientRect().height),
  );
  expect(segmentHeights.every((height) => height === toolbarHeight)).toBe(true);
  await expect(segments.first()).toHaveClass(/\bbtn\b/);
  await expect(page.locator('.rewind .tl-header')).toHaveCount(0);
  await expect(page.locator('.tl-band')).toHaveCount(await segments.count());
  const firstBand = await page
    .locator('.tl-band')
    .first()
    .evaluate((band) => {
      const track = band.closest('.tl-track') as HTMLElement;
      const turn = track.querySelector('.tl-segment') as HTMLElement;
      const bandBox = band.getBoundingClientRect();
      const turnBox = turn.getBoundingClientRect();
      return {
        width: bandBox.width,
        offset: Math.abs(bandBox.left - turnBox.left),
        painted:
          getComputedStyle(band).backgroundColor !== 'rgba(0, 0, 0, 0)' ||
          getComputedStyle(band).backgroundImage !== 'none',
      };
    });
  expect(firstBand.width, 'the recorded turn has a visible span on the rail').toBeGreaterThan(0);
  expect(firstBand.offset, 'the turn selector begins at its recorded span').toBeLessThanOrEqual(1);
  expect(firstBand.painted, 'the recorded turn span is painted').toBe(true);
  await segments.first().click();
  await expect(page.locator('.scrub-note')).toContainText('Later changes are hidden');
  await expect(report).toBeHidden();
  const slider = page.getByRole('slider', {
    name: 'Show the session as it stood at a moment in time',
  });
  const turnStart = Number(await slider.inputValue());
  const nextChange = String(turnStart + 1);
  await expect(segments.first()).toHaveClass(/is-on/);
  await slider.focus();
  await slider.press('ArrowRight');
  await expect(slider).toHaveValue(nextChange);
  await expect(segments.first()).toHaveClass(/is-on/);

  await slider.press('ArrowLeft');
  await expect(slider).toHaveValue(String(turnStart));
  await slider.press('ArrowRight');
  await expect(slider).toHaveValue(nextChange);
  await expect(slider).toHaveAttribute('aria-valuetext', /later events hidden/);
  await expect(page.locator('.rewind')).not.toContainText(/Moment \d+ of \d+/);

  await toggleRewind();
  await expect(tray).toBeHidden();
  await expect(page.locator('.scrub-note')).toBeVisible();
  await expect(report).toBeHidden();
  await toggleRewind();
  await expect(slider).toHaveValue(nextChange);
  await expect(segments.first()).toHaveClass(/is-on/);

  const now = page.locator('.rewind').getByRole('button', { name: 'Now', exact: true });
  await now.click();
  await expect(page.locator('.scrub-note')).toBeHidden();
  await expect(report).toBeVisible();
  await expect(slider).toHaveAttribute('aria-valuetext', 'now, following live');

  // The fixture's passing check happened before its explanation. A badge must replay that
  // event, not just decorate the rail or select the beginning of its containing turn.
  const markerAppearance = await page.locator('.tl-badge').evaluateAll((badges) =>
    badges.map((badge) => ({
      tone: badge.getAttribute('data-tone'),
      palette: badge.getAttribute('data-palette'),
      gradient: getComputedStyle(badge).backgroundImage,
      label: badge.getAttribute('aria-label') ?? '',
      title: badge.getAttribute('title'),
      count: badge.querySelector('.btn-marker-count')?.textContent ?? null,
    })),
  );
  const workMarker = markerAppearance.find((marker) => marker.tone === 'work');
  const passMarker = markerAppearance.find((marker) => marker.tone === 'pass');
  expect(workMarker, 'the fixture records a file edit').toBeDefined();
  expect(passMarker, 'the fixture records a passing check').toBeDefined();
  expect(passMarker?.palette, 'both events belong to the same recorded turn').toBe(
    workMarker?.palette,
  );
  expect(passMarker?.gradient, 'outcomes do not change the owning turn color').toBe(
    workMarker?.gradient,
  );
  expect(passMarker?.gradient).not.toBe('none');
  for (const marker of markerAppearance) {
    const count = Number(marker.label.match(/^(\d+) recorded events:/)?.[1] ?? 1);
    expect(marker.count, 'a grouped badge exposes its count without opening its label').toBe(
      count > 1 ? (count > 99 ? '99+' : String(count)) : null,
    );
    expect(marker.title).toBe(marker.label);
  }
  const checkBadge = page.locator('.tl-badge[data-tone="pass"]').first();
  await expect(checkBadge).toHaveAttribute('aria-label', /check|pass|pnpm/i);
  await checkBadge.click();
  await expect(page.locator('.scrub-note')).toBeVisible();
  await expect(report).toBeHidden();
  expect(Number(await slider.inputValue())).toBeGreaterThan(turnStart);
  const markerAlignment = await checkBadge.evaluate((badge) => {
    const playhead = badge.closest('.tl-track')?.querySelector('.tl-playhead');
    if (!playhead) return Infinity;
    const badgeBox = badge.getBoundingClientRect();
    const playheadBox = playhead.getBoundingClientRect();
    return Math.abs(badgeBox.left + badgeBox.width / 2 - playheadBox.left - playheadBox.width / 2);
  });
  expect(markerAlignment, 'the playhead lands on the selected event badge').toBeLessThanOrEqual(1);
  await now.click();
  await expect(page.locator('.scrub-note')).toBeHidden();
  await expect(report).toBeVisible();

  await slider.focus();
  await slider.press('Home');
  await expect(slider).toHaveValue('0');
  await expect(page.locator('.scrub-note')).toBeVisible();
  await slider.press('End');
  await expect(slider).toHaveValue((await slider.getAttribute('max')) ?? '');
  await expect(page.locator('.scrub-note')).toBeHidden();
  await expectNoA11yViolations(page);

  const theme = page.getByRole('button', { name: /Theme:/ });
  await theme.click();
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expectNoA11yViolations(page);

  // The canvas has colours of its own, which stayed light in dark once.
  await page.getByRole('tab', { name: 'Overview' }).click();
  const cards = page.locator('.canvas-shell .sys-tier');
  await expect(cards.first()).toBeVisible();
  const light = await cards.evaluateAll((all) => {
    const paint = document.createElement('canvas').getContext('2d');
    return all.filter((card) => {
      if (!paint) return true;
      paint.fillStyle = getComputedStyle(card).backgroundColor;
      paint.fillRect(0, 0, 1, 1);
      const [red = 255, green = 255, blue = 255] = paint.getImageData(0, 0, 1, 1).data;
      return red + green + blue > 200;
    }).length;
  });
  expect(light, 'cards that are light in dark').toBe(0);

  await slider.focus();
  await slider.press('Escape');
  await expect(tray).toBeHidden();
});

test('rewind stays usable beside narrow history with reduced motion', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(!testInfo.project.name.includes('narrow'), 'short narrow viewport');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 320, height: 568 });
  await openSalidium(page, daemon);
  await page.getByRole('button', { name: 'Hide the session list' }).click();
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.getByRole('complementary', { name: 'Session history' })).toBeVisible();
  await chooseSessionAction(page, 'Rewind timeline');
  await expect(page.locator('.tl-segment').first()).toBeVisible();

  const geometry = await page.evaluate(() => {
    const pane = document.querySelector('.session-main') as HTMLElement;
    const surface = document.querySelector('.session-surface') as HTMLElement;
    const content = document.querySelector('.session-content') as HTMLElement;
    const foot = document.querySelector('.session-dock-host') as HTMLElement;
    const strip = document.querySelector('.tl-segments') as HTMLElement;
    const surfaceBox = surface.getBoundingClientRect();
    const footBox = foot.getBoundingClientRect();
    const paneBox = pane.getBoundingClientRect();
    const stripBox = strip.getBoundingClientRect();
    return {
      documentOverflow: document.documentElement.scrollWidth - innerWidth,
      contentHeight: content.clientHeight,
      contentBottom: content.getBoundingClientRect().bottom,
      surfaceBottom: surfaceBox.bottom,
      footTop: footBox.top,
      footBottom: footBox.bottom,
      paneBottom: paneBox.bottom,
      stripLeft: stripBox.left,
      stripRight: stripBox.right,
      motion: surface.getAnimations().length + foot.getAnimations({ subtree: true }).length,
    };
  });
  expect(geometry.documentOverflow).toBe(0);
  expect(
    geometry.contentHeight,
    'history and replay leave a scrollable report visible',
  ).toBeGreaterThan(40);
  expect(geometry.contentBottom).toBeLessThanOrEqual(geometry.surfaceBottom + 1);
  expect(geometry.contentBottom).toBeLessThanOrEqual(geometry.footTop + 1);
  expect(geometry.footBottom).toBeLessThanOrEqual(geometry.paneBottom + 1);
  expect(geometry.stripLeft).toBeGreaterThanOrEqual(0);
  expect(geometry.stripRight).toBeLessThanOrEqual(320);
  expect(geometry.motion).toBe(0);

  const first = page.locator('.tl-segment').first();
  // Pressed as a reader would, so a control painted under another surface fails here.
  await first.click({ trial: true, timeout: 5_000 });
  await first.focus();
  await first.press('Enter');
  await expect(page.locator('.scrub-note')).toBeVisible();
  await expect(first).toHaveClass(/is-on/);
  await page.getByRole('slider').focus();
  await page.getByRole('slider').press('End');
  await expect(page.locator('.scrub-note')).toBeHidden();

  const lastContentVisible = await page.locator('.session-content').evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    const article = element.querySelector('article');
    return article
      ? article.getBoundingClientRect().bottom <= element.getBoundingClientRect().bottom + 1
      : false;
  });
  expect(lastContentVisible, 'the end of the report can be read above the replay controls').toBe(
    true,
  );
  await expectNoA11yViolations(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await openModelSettings(page);
  await expect(page.getByRole('complementary', { name: 'Models & Usage' })).toBeVisible();
  await expect(page.locator('.rewind')).toBeVisible();
  await expect
    .poll(() => page.locator('.session-content').evaluate((element) => element.clientHeight))
    .toBeGreaterThan(150);
});

/*
 * Everything that arrives with motion leaves the same way, which is a rule no unit test can hold:
 * it is a claim about what the stylesheet does across two frames of a real compositor.
 *
 * The assertion is deliberately about the mechanism rather than about a duration. A surface has
 * left properly when three things are true at once: it is still painted on the frame it was
 * dismissed, a transition is actually running on it, and once that has settled it is
 * `visibility: hidden` and so holds nothing the keyboard can reach.
 *
 * The failure this guards against is the one the whole pass was about, and it looks identical in
 * a screenshot to a correct exit: the element simply is not there on the next frame. It caught
 * exactly that in Firefox, where the `display`-carried version of the idiom ran nothing at all;
 * the reason, and what replaced it, are recorded at `.arrives` in `scale.css`.
 */
test('a surface that arrives with motion also leaves with it', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  await openSalidium(page, daemon);

  // The menus that arrive over the report's corner.
  for (const [name, selector] of [
    ['More session actions', '.session-more-menu'],
    ['More copy for agent options', '.agent-copy-menu'],
  ] as const) {
    const trigger = page.getByRole('button', { name });
    await trigger.click();
    await expect(page.locator(`${selector}.is-open`)).toBeVisible();
    await watchExit(page, selector);
    await trigger.click();
    const leaving = await recordedExit(page);
    // Asserted before the two below, which a vanished element would otherwise satisfy by absence.
    expect(leaving.found, `${name}: still in the document while it leaves`).toBe(true);
    expect(leaving.running, `${name}: leaves over time`).toContain('opacity');
    expect(leaving.visibility, `${name}: still painted while it leaves`).toBe('visible');
    expect(leaving.display, `${name}: still holds a box while it leaves`).not.toBe('none');
    const closed = await settled(page, selector);
    expect(closed.visibility).toBe('hidden');
    expect(closed.candidates, `${name}: there was something in it to reach`).toBeGreaterThan(0);
    expect(closed.focusable, `${name}: holds nothing focusable once closed`).toBe(0);
  }

  // The scrubber at the pane's foot arrives without motion, so it may leave without it. What it
  // may not do is keep its controls in the keyboard order.
  await chooseSessionAction(page, 'Rewind timeline');
  const tray = page.locator('.session-docked-panel');
  await expect(tray).toBeVisible();
  expect(await tray.evaluate((element) => element.getAnimations().length)).toBe(0);
  await chooseSessionAction(page, 'Rewind timeline');
  await expect(tray).toHaveCount(0);

  /*
   * The foreground reserves the measured tray height while it is open. After the tray leaves,
   * the foreground must fill the pane again rather than leave an empty band underneath it.
   */
  await expect
    .poll(() =>
      page.evaluate(() => {
        const pane = document.querySelector('.session-main') as HTMLElement;
        const report = document.querySelector('.session-content') as HTMLElement;
        return Math.abs(
          pane.getBoundingClientRect().bottom - report.getBoundingClientRect().bottom,
        );
      }),
    )
    .toBeLessThanOrEqual(1);
});

/*
 * The same rule for the sheet that Evidence, History and Settings share.
 *
 * It slides in over 200ms, so it has to leave over time as well. The exit is recorded from inside
 * the page, as above, by watching whether the sheet is still painted on the frame after it was
 * dismissed.
 */
test('the inspector sheet that slides in also leaves with motion', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(testInfo.project.name.includes('narrow'), 'desktop flow');
  await openSalidium(page, daemon);
  await page.getByRole('button', { name: 'Evidence', exact: true }).click();
  const sheet = page.locator('.studio-sheet');
  await expect(sheet).toBeVisible();
  const arrives = await sheet.evaluate(async (element) => {
    const { animationName } = getComputedStyle(element);
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
    return animationName;
  });
  expect(arrives, 'the sheet arrives with motion').not.toBe('none');

  const leaving = await sheet.evaluate(async (element) => {
    element.querySelector<HTMLButtonElement>('button[title="Close (Esc)"]')?.click();
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return { painted: element.isConnected, moving: element.getAnimations().length > 0 };
  });
  expect(leaving.painted, 'the sheet is still in the document while it leaves').toBe(true);
  expect(leaving.moving, 'and leaves over time').toBe(true);
  await expect(sheet).toBeHidden();
});

/*
 * Putting a tool away hands the keyboard back to the control that opened it.
 *
 * Focus that falls to the page body sends the next Tab to the top of the document, so a keyboard
 * reader loses their place every time they look at a setting.
 */
for (const tool of ['Ingest & Storage', 'Personalize terms', 'Rewind timeline']) {
  test(`closing ${tool} returns the keyboard to the session menu`, async ({ page, daemon }) => {
    await openSalidium(page, daemon);
    if (page.viewportSize()?.width === 390) {
      await page.getByRole('button', { name: 'Hide the session list' }).click();
    }
    const surface = page.locator('.studio-sheet, .session-docked-panel');
    await chooseSessionAction(page, tool);
    await expect(surface).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(surface).toBeHidden();
    await expect(page.getByRole('button', { name: 'More session actions' })).toBeFocused();
  });
}

test('closing Evidence returns the keyboard to its toolbar control', async ({ page, daemon }) => {
  await openSalidium(page, daemon);
  if (page.viewportSize()?.width === 390) {
    await page.getByRole('button', { name: 'Hide the session list' }).click();
  }
  const trigger = page.getByRole('button', { name: 'Evidence', exact: true });
  await trigger.click();
  const evidence = page.getByRole('complementary', { name: 'Session evidence', exact: true });
  await expect(evidence).toBeVisible();
  // From inside the sheet, which is where a keyboard reader is when they close it.
  await evidence.getByRole('button', { name: 'Close Session evidence' }).focus();
  await page.keyboard.press('Escape');
  await expect(evidence).toBeHidden();
  await expect(trigger).toBeFocused();
});

/*
 * The toolbar wraps to several rows on a narrow screen. A sheet placed for a one-row toolbar puts
 * its own tabs and close control underneath it, and a touch reader has no Escape key.
 */
test('a narrow screen can reach the tabs and close control of a sheet', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(!testInfo.project.name.includes('narrow'), 'narrow flow');
  await openSalidium(page, daemon);
  await page.getByRole('button', { name: 'Hide the session list' }).click();
  await page.locator('.toolbar').getByRole('button', { name: 'Settings' }).click();
  const sheet = page.locator('.studio-sheet');
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Storage', exact: true }).click();
  await expect(sheet).toHaveAttribute('aria-label', 'Ingest & Storage');
  await sheet.getByRole('button', { name: 'Hide Ingest & Storage' }).click();
  await expect(sheet).toBeHidden();
});

/*
 * The same rule on the surface where it is most visible and hardest to get right.
 *
 * The session list is one element playing two parts. Wide, it is a grid column and folding it
 * rewrites the shell's tracks in a frame, so it deliberately keeps no motion at all; narrow, it
 * is a drawer standing out of flow over the document, where it slides. Only the second is
 * asserted here, because only the second has a gesture to hold it to.
 *
 * `inert` is the half of this that CSS cannot state. A drawer spends 180ms painted after it has
 * been dismissed, and for that time it still holds thirty focusable rows; the keyboard must not
 * be able to walk back into a list the reader has just put away.
 */
test('the session list drawer slides out and is unreachable while it does', async ({
  page,
  daemon,
}, testInfo) => {
  test.skip(!testInfo.project.name.includes('narrow'), 'narrow flow');
  await openSalidium(page, daemon);

  const drawer = page.locator('aside.side');
  await expect(drawer).toBeVisible();
  await expect(drawer).not.toHaveAttribute('inert', '');

  await watchExit(page, 'aside.side');
  await drawer.getByTitle('Hide the session list ([)').click();

  const leaving = await recordedExit(page);
  expect(leaving.visibility, 'the drawer is still painted while it leaves').toBe('visible');
  expect(leaving.running, 'it slides as well as fades').toEqual(
    expect.arrayContaining(['opacity', 'transform']),
  );
  expect(leaving.inert, 'and is inert for every frame of it').toBe(true);
  /*
   * Its rows are still drawn, which is the whole reason the line above matters: the drawer is
   * still `visibility: visible` and still holds thirty focusable rows, so nothing but `inert` is
   * keeping the keyboard out of them. If this ever reads zero the drawer has stopped being
   * painted on the frame it was dismissed and the assertion above proves nothing.
   */
  expect(leaving.painted, 'its rows are still painted while it leaves').toBeGreaterThan(0);

  await expect(drawer).toBeHidden();
  await expect(page.locator('.side-backdrop')).toBeHidden();
});
