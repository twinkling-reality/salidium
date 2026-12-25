import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { test as base, expect } from '@playwright/test';
import { EventBuilder } from '../../packages/core/dist/testing/eventBuilders.js';
import { SqliteStore, startDaemon } from '../../packages/daemon/dist/index.js';
import { openAddress } from './fixtures.ts';
import { pairDevice } from './pairedDevice.ts';

function initGitRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'e2e@salidium.local'], {
    cwd: dir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Salidium E2E'], { cwd: dir, stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

base.describe('Session Q&A & Session <-> Engine Structural Loop (E2E + WCAG AA)', () => {
  let tmpDir: string;
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  let baseUrl: string;
  let token: string;
  let home: string;

  base.beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'salidium-e2e-qa-'));
    home = join(tmpDir, 'salidium-home');
    const repoDir = join(tmpDir, 'sample-repo');

    initGitRepo(repoDir, {
      'package.json': JSON.stringify({ name: 'sample-repo', version: '1.0.0', type: 'module' }),
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'ui-no-db',
            kind: 'layer-boundary',
            severity: 'must',
            fromPrefix: 'src/ui',
            forbiddenTargetPrefixes: ['src/db'],
            description: 'UI layer must not import database modules directly',
          },
        ],
      }),
      'src/db/store.ts': 'export function queryRows() { return [1, 2, 3]; }\n',
      'src/ui/panel.ts': 'export function renderPanel() { return "clean"; }\n',
    });

    // Introduce a live working-tree invariant violation
    writeFileSync(
      join(repoDir, 'src/ui/panel.ts'),
      'import { queryRows } from "../db/store.ts";\nexport function renderPanel() { return queryRows().length; }\n',
      'utf8',
    );

    const userHome = join(tmpDir, 'user-home');
    mkdirSync(userHome, { recursive: true });
    const uiDist = join(process.cwd(), 'packages/ui/dist');
    daemon = await startDaemon({
      home,
      userHome,
      port: 0,
      uiDist,
      historyDays: 0,
      gitEnrichment: false,
      providers: [],
      logLevel: 'silent',
    });
    baseUrl = `http://127.0.0.1:${daemon.port}`;
    token = daemon.token;

    const store = new SqliteStore(join(home, 'salidium.db'));
    const nowIso = new Date().toISOString();
    try {
      store.upsertSession({
        id: 'e2e-qa-struct-sess',
        provider: 'claude-code',
        providerSessionId: 'p-qa-1',
        cwd: repoDir,
        repoRoot: repoDir,
        title: 'Wire panel summary view',
        status: 'ended',
        startedAt: nowIso,
        lastEventAt: nowIso,
        counts: {
          turns: 1,
          toolCalls: 1,
          filesChanged: 1,
          linesAdded: 2,
          linesRemoved: 1,
          reviewOpen: 0,
          remaining: 0,
        },
        latestSeq: 3,
      });
      store.insertEvents([
        {
          seq: 1,
          id: 'qa-ev-0',
          sessionId: 'e2e-qa-struct-sess',
          ts: nowIso,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'session.started',
          cwd: repoDir,
          title: 'Wire panel summary view',
        },
        {
          seq: 2,
          id: 'qa-ev-1',
          sessionId: 'e2e-qa-struct-sess',
          ts: nowIso,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'turn.started',
          prompt: 'Update src/ui/panel.ts to show row counts',
        },
        {
          seq: 3,
          id: 'qa-ev-2',
          sessionId: 'e2e-qa-struct-sess',
          ts: nowIso,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'tool.completed',
          callId: 'c-qa-edit-1',
          toolName: 'Edit',
          isError: false,
          result: {
            kind: 'fileChanges',
            changes: [
              {
                path: join(repoDir, 'src/ui/panel.ts'),
                change: 'update',
                applied: true,
                linesAdded: 2,
                linesRemoved: 1,
              },
            ],
          },
        },
      ]);
    } finally {
      store.close();
    }
  });

  base.afterAll(async () => {
    await daemon?.stop();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  base(
    'verifies More menu stacking above StudioSheet, Session Q&A, structural attribution, 1-click Explorer drill-down, and 0 axe violations across themes',
    async ({ page }) => {
      const consoleErrors: string[] = [];
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      page.on('pageerror', (err) => consoleErrors.push(String(err)));

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 1280, height: 800 });
      await openAddress(page, `${baseUrl}/#token=${token}`);
      await expect(page.locator('h1.masthead-title')).toHaveText('Wire panel summary view');

      // 1. Structural attribution badge loads and exposes concrete broken rule in popover
      const structBtn = page.getByTestId('session-structural-delta');
      await expect(structBtn).toBeVisible();
      await expect(structBtn).toContainText('1 rule broken');
      await structBtn.click();
      await expect(page.locator('.masthead-impact-findings')).toContainText('Rule ui-no-db');
      await expect(page.locator('.masthead-impact-findings')).toContainText('src/ui/panel.ts');
      await structBtn.click();

      // At an earlier moment nothing is said of the files as they are now
      await page.keyboard.press('r');
      const moment = page.getByRole('slider', { name: /as it stood/ });
      await moment.focus();
      await moment.press('Home');
      await expect(page.locator('.scrub-note')).toBeVisible();
      await expect(structBtn).toHaveCount(0);
      await page.keyboard.press('l');
      await expect(page.locator('.scrub-note')).toHaveCount(0);
      await expect(structBtn).toBeVisible();
      await page.keyboard.press('r');
      await expect(page.locator('.session-docked-panel')).toHaveCount(0);

      // 2. Open History sheet at rest (Ask tab hidden), then click More -> Ask about session without occlusion
      await page.getByRole('button', { name: 'History', exact: true }).click();
      await expect(page.getByTestId('studio-sheet-history')).toBeVisible();
      await expect(page.locator('.studio-sheet-tab', { hasText: /^Ask$/ })).toHaveCount(0);

      await page.getByTestId('session-more-btn').click();
      await page.getByTestId('menu-ask-session').click();
      await expect(page.getByTestId('studio-sheet-ask')).toBeVisible();
      await expect(page.getByTestId('session-ask-sheet')).toBeVisible();

      // 3. Ask structural question -> deterministic answer + strict Local only state + Explorer link
      await page.getByTestId('ask-sheet-input').fill('Which rules are broken?');
      await page.getByTestId('ask-sheet-submit').click();
      await expect(page.getByTestId('ask-local-answer')).toContainText(
        'Engine analysis flagged 1 broken invariant',
      );
      await expect(page.getByTestId('ask-local-answer')).toContainText(
        'Invariant broken: ui-no-db',
      );
      await expect(page.getByTestId('ask-model-blocked')).toContainText(
        'Model synthesis is off in Local only mode.',
      );
      const deepLink = page.getByTestId('ask-ev-explorer-link').first();
      await expect(deepLink).toBeVisible();

      // 4. 0 axe-core WCAG 2.1 AA violations with Ask sheet open in both Light and Dark themes
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations, `SessionAskSheet axe violations (${theme})`).toEqual([]);
      }
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

      // 5. Clicking Inspect in Explorer drills straight into lazy-loaded ExplorerPage pinned to the offending file + line
      await deepLink.click();
      await expect(page.getByTestId('explorer-page')).toBeVisible();
      await expect(page.getByTestId('explorer-node-inspector')).toBeVisible();
      await expect(page.getByTestId('explorer-node-inspector')).toContainText('src/ui/panel.ts');
      await expect(page.getByTestId('explorer-node-inspector')).toContainText('queryRows');
      await page.getByRole('button', { name: 'Back to Local edits' }).click();
      await expect(page.getByTestId('explorer-studio-drawer')).toBeVisible();

      expect(consoleErrors).toEqual([]);
    },
  );

  base(
    'companion-readonly keeps local Q&A working while hiding model synthesis and Explorer controls with zero network errors',
    async ({ browser }) => {
      const minted = await pairDevice(
        { url: baseUrl, token, salidiumHome: home },
        'e2e-qa-companion',
      );
      const context = await browser.newContext({ viewport: { width: 1024, height: 768 } });
      try {
        const page = await context.newPage();
        const failed403s: string[] = [];
        page.on('response', (res) => {
          if (res.status() === 403) failed403s.push(`${res.status()} ${res.url()}`);
        });

        await openAddress(page, `${minted.url}/#companion=${minted.token}`);
        await expect(page.locator('h1.masthead-title')).toHaveText('Wire panel summary view');

        // Explorer switcher is hidden in companion-readonly
        await expect(page.getByTestId('nav-explorer-btn')).toHaveCount(0);

        // Open Ask via keyboard `?`
        await page.keyboard.press('?');
        await expect(page.getByTestId('session-ask-sheet')).toBeVisible();
        await page.getByTestId('ask-sheet-input').fill('Which files are unverified?');
        await page.getByTestId('ask-sheet-submit').click();
        await expect(page.getByTestId('ask-local-answer')).toContainText('panel.ts');
        await expect(page.getByTestId('ask-model-section')).toHaveCount(0);

        // Zero background 403 requests fired by SessionView on companion-readonly
        expect(failed403s).toEqual([]);
      } finally {
        await context.close();
      }
    },
  );

  base('keeps long names and every tab inside the page', async ({ page }) => {
    const id = 'claude-code:e2e-long-names';
    const b = new EventBuilder(id, new Date().toISOString());
    const long = `${'invoice-reconciliation-'.repeat(8)}service-file.ts`;
    const passed = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
    daemon.registry.ingest(
      id,
      [
        b.sessionStarted('/work/shop'),
        b.turnStarted('Round the prices'),
        ...b.edit('e1', '/work/shop/src/pay.ts', 6, 2),
        ...b.command('t1', 'npx vitest run', passed, { exitCode: 0 }),
        ...b.edit('e2', `/work/shop/src/${long}`, 3, 1),
        ...b.command('s1', "sed -i '' s/a/b/ src/reconciliation-of-all-invoices.ts", ''),
        b.turnEnded('Rounded.'),
      ],
      { cwd: '/work/shop' },
    );
    daemon.registry.flush(id);
    const beyond = (selector: string) =>
      page
        .locator(selector)
        .evaluateAll((found) =>
          found.flatMap((element) =>
            element.scrollWidth > element.clientWidth + 1
              ? [`${element.className}: ${element.scrollWidth} in ${element.clientWidth}`]
              : [],
          ),
        );
    const tabs = page.locator('[id^="session-view-tab-"]');
    await page.setViewportSize({ width: 1024, height: 800 });
    await openAddress(page, `${baseUrl}/#token=${token}`);
    await page.evaluate((x) => {
      location.hash = `#/s/${encodeURIComponent(x)}`;
    }, id);
    await expect(page.locator('h1.masthead-title')).toHaveText('Round the prices');
    expect(await beyond('.session-topbar-start, .session-topbar-tabs-host')).toEqual([]);

    await page.setViewportSize({ width: 320, height: 800 });
    const hide = page.getByRole('button', { name: 'Hide the session list' });
    if (await hide.isVisible()) await hide.click();
    for (let index = 0; index < (await tabs.count()); index += 1) {
      await tabs.nth(index).click();
      await expect(tabs.nth(index)).toHaveAttribute('aria-selected', 'true');
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
        `the page with tab ${index} open`,
      ).toBeLessThanOrEqual(0);
      expect(await beyond('.session-content, .flow-label, .masthead-verdict')).toEqual([]);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#session-view-tab-brief').click();
    await page.locator(`button[title$="${long}"]`).first().click();
    await expect(page.locator('.ev-popover-title')).toBeVisible();
    expect(await beyond('.ev-popover-title')).toEqual([]);
  });
});
