import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { LABELS } from '../../packages/core/dist/facts/index.js';
import { type DaemonHandle, SqliteStore, startDaemon } from '../../packages/daemon/dist/index.js';
import { openAddress } from './fixtures.ts';

function initGitRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', dir], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'dev@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Dev'], { stdio: 'ignore' });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'init'], { stdio: 'ignore' });
}

test.describe('Track 2 Verified Interactive Explorer (E2E + WCAG AA + XSS)', () => {
  let tmpDir = '';
  let handle: DaemonHandle | undefined;
  let baseUrl = '';
  let token = '';
  let activeRepo = '';
  let ossRepo = '';
  let betaRepo = '';

  test.beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'salidium-explorer-e2e-'));
    const home = join(tmpDir, 'salidium-home');
    activeRepo = join(tmpDir, 'active-alpha');
    ossRepo = join(tmpDir, 'oss-router');
    betaRepo = join(tmpDir, 'client-beta');

    // Active repo with layered modules, invariant config, and hostile XSS strings in README/comments
    initGitRepo(activeRepo, {
      'README.md':
        '# <img src=x onerror="window.__salidiumXss=1"> Active Alpha Service\n## <script>window.__salidiumXss=2</script> Architecture\n',
      'package.json': JSON.stringify({
        name: 'active-alpha',
        exports: { '.': './src/api/routes.ts' },
      }),
      'src/db/store.ts':
        '// <svg onload="window.__salidiumXss=3">\nexport function readOrder(id: string): string { return id; }\nexport function unusedExportFn(): number { return 42; }\n',
      'src/service/orders.ts':
        "import { readOrder } from '../db/store.ts';\nexport function loadOrder(id: string): string { return readOrder(id); }\n",
      'src/api/routes.ts':
        "import { loadOrder } from '../service/orders.ts';\nexport function getOrderRoute(id: string): string { return loadOrder(id); }\n",
      '.salidium/invariants.json': JSON.stringify({
        version: 1,
        rules: [
          {
            id: 'db-no-api',
            kind: 'layer-boundary',
            severity: 'must',
            description: 'db layer must not import api routes',
            fromPrefix: 'src/db',
            forbiddenTargetPrefixes: ['src/api'],
          },
        ],
      }),
    });

    // Dirty edit violating the db-no-api invariant
    writeFileSync(
      join(activeRepo, 'src/db/store.ts'),
      'import { getOrderRoute } from \'../api/routes.ts\';\n// <svg onload="window.__salidiumXss=3">\nexport function readOrder(id: string): string { return getOrderRoute(id); }\nexport function unusedExportFn(): number { return 42; }\n',
    );

    initGitRepo(ossRepo, {
      'README.md': '# OSS Router Reference\n<img src=x onerror="window.__salidiumXss=4">\n',
      'src/router.ts': 'export function dispatchHttp(path: string): string { return path; }\n',
    });

    initGitRepo(betaRepo, {
      'src/secret.ts': 'export const CLIENT_BETA_SECRET = "never-cross-zone";\n',
    });

    handle = await startDaemon({
      home,
      userHome: tmpDir,
      port: 0,
      historyDays: 0,
      gitEnrichment: false,
      providers: [],
      logLevel: 'silent',
      uiDist: fileURLToPath(new URL('../../packages/ui/dist', import.meta.url)),
    });
    baseUrl = `http://127.0.0.1:${handle.port}`;
    token = handle.token;

    // Seed a real coding-agent session touching activeRepo so Wave 6 closed-loop attribution
    // renders in both Session detail and Drift Studio.
    const seedStore = new SqliteStore(join(home, 'salidium.db'));
    const nowIso = new Date().toISOString();
    try {
      seedStore.upsertSession({
        id: 'e2e-w6-sess',
        provider: 'claude-code',
        providerSessionId: 'p-e2e-w6',
        cwd: activeRepo,
        repoRoot: activeRepo,
        title: 'Refactor order store',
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
        latestSeq: 2,
      });
      seedStore.insertEvents([
        {
          seq: 1,
          id: 'e2e-ev-1',
          sessionId: 'e2e-w6-sess',
          ts: nowIso,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'turn.started',
          prompt: 'Update order store query',
        },
        {
          seq: 2,
          id: 'e2e-ev-2',
          sessionId: 'e2e-w6-sess',
          ts: nowIso,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'tool.completed',
          callId: 'c-e2e-1',
          toolName: 'Edit',
          isError: false,
          result: {
            kind: 'fileChanges',
            changes: [
              {
                path: join(activeRepo, 'src/db/store.ts'),
                change: 'update',
                linesAdded: 1,
                linesRemoved: 1,
                applied: true,
              },
            ],
          },
        },
      ]);
    } finally {
      seedStore.close();
    }

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    // Pre-register active repo + catalog roots through authenticated daemon API
    const reg = await fetch(`${baseUrl}/api/explorer/repos/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        path: activeRepo,
        trustZone: 'client:alpha',
        label: 'Active Alpha',
      }),
    });
    expect(reg.status).toBe(200);

    expect(
      (
        await fetch(`${baseUrl}/api/explorer/catalog/roots`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            path: ossRepo,
            trustZone: 'oss-reference',
            label: 'OSS Router',
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(`${baseUrl}/api/explorer/catalog/roots`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            path: betaRepo,
            trustZone: 'client:beta',
            label: 'Client Beta',
          }),
        })
      ).status,
    ).toBe(200);
  });

  test.afterAll(async () => {
    await handle?.stop();
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  test('verifies centered hero, dot-grid spatial canvas, inline detail tray, Customize modes, theme toggle, Changes sub-views, XSS safety, and 0 axe-core violations', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await openAddress(page, `${baseUrl}/#/explore?token=${token}`);

    await expect(page.getByTestId('explorer-page')).toBeVisible();
    await expect(page.getByTestId('explorer-understand-panel')).toBeVisible();
    await expect(page.locator('.ex-hero-title')).toHaveText('Active Alpha');

    // 0. Living plain-English Context Cue with inline colored ActionSquircle chips & hover tooltip
    const contextCue = page.getByTestId('explorer-context-cue');
    await expect(contextCue).toBeVisible();
    const reviewChangesSquircle = page.getByTestId('cue-review-changes');
    await expect(reviewChangesSquircle).toBeVisible();
    await reviewChangesSquircle.hover();
    await expect(page.getByRole('tooltip')).toBeVisible();

    // Activate in-place Changes map lens directly on the persistent map (stays in overview)
    await reviewChangesSquircle.click();
    await expect(page.getByTestId('layered-architecture-map')).toBeVisible();
    await expect(page.getByTestId('cue-return-map')).toBeVisible();
    // Activate Health map lens via keyboard shortcut `3`, then return to clean map via `1`
    await page.keyboard.press('3');
    await expect(page.getByTestId('cue-return-map')).toBeVisible();
    await page.keyboard.press('1');
    await expect(page.getByTestId('cue-review-changes')).toBeVisible();

    // 1. Open Dot-Grid Spatial Canvas: structured container nodes, zoom rail, keyboard nav, docked right Inspector + 1-click Live Code
    await expect(page.getByTestId('layered-architecture-map')).toBeVisible();
    await expect(page.getByTestId('layered-architecture-svg')).toBeVisible();
    const firstNode = page.locator('[data-testid^="svg-node-"]').first();
    await expect(firstNode).toBeVisible();

    // Zoom in and reset via zoom rail
    const zoomReset = page.getByTestId('canvas-zoom-reset');
    const initialZoomText = (await zoomReset.textContent())?.trim();
    await page.getByTestId('canvas-zoom-in').click();
    await expect(zoomReset).not.toHaveText(initialZoomText ?? '');
    await zoomReset.click();
    await expect(zoomReset).toHaveText(initialZoomText ?? '100%');

    // Keyboard focus + Enter opens the flush-docked right Module Inspector + auto-loads verified live code
    await firstNode.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('explorer-node-inspector')).toBeVisible();
    await expect(page.getByTestId('inspector-engineering-identity')).toBeVisible();
    await expect(page.getByTestId('soundness-badge').first()).toBeVisible();
    await expect(page.getByTestId('inspector-live-code')).toBeVisible();
    await expect(page.getByTestId('inspector-live-code').locator('pre')).toBeVisible();

    // Open Depth 3 full Context Pack drawer + Pack More deduplication, then close back to Inspector
    await page.getByTestId('inspector-open-pack-btn').click();
    await expect(page.getByTestId('explorer-pack-drawer')).toBeVisible();
    await expect(page.getByTestId('explorer-pack-code')).toBeVisible();
    await page.getByTestId('explorer-pack-more').click();
    await expect(page.getByTestId('explorer-pack-stats')).toBeVisible();
    await page.getByRole('button', { name: 'Close code slice' }).click();
    await expect(page.getByTestId('explorer-pack-drawer')).toBeHidden();
    await expect(page.getByTestId('explorer-node-inspector')).toBeVisible();

    // Trace symbol from docked Inspector -> spotlights trace nodes & shows inline stepper
    await page.getByTestId('trace-symbol-btn').first().click();
    await expect(page.getByTestId('explorer-trace-result')).toBeVisible();
    await page.getByTestId('trace-close-btn').click();
    await expect(page.getByTestId('explorer-trace-result')).toBeHidden();

    // 2. Customize popover (.arrives): Reading mode, Step-by-step walkthrough, Language framing, Metrics
    const customizeBtn = page.getByTestId('explorer-personalize-btn');
    await customizeBtn.click();
    const customizePop = page.getByTestId('explorer-personalize-popover');
    await expect(customizePop).toBeVisible();

    // Switch Language to Compare to... (Django) and toggle technical metrics
    await page.getByTestId('customize-lang-tech').click();
    await page.getByTestId('customize-tech-django').click();
    await page.getByTestId('customize-metrics-toggle').check();

    // Switch How to view -> Reading mode
    await page.getByTestId('customize-mode-reading').click();
    await expect(page.getByTestId('explorer-brief-view')).toBeVisible();

    // Switch How to view -> Step-by-step walkthrough
    await page.getByTestId('customize-mode-guided').click();
    await expect(page.getByTestId('map-tour-dock')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(customizePop).toBeHidden();
    await page.getByTestId('tour-open-slice-btn').click();
    await expect(page.getByTestId('explorer-pack-drawer')).toBeVisible();
    await page.getByTestId('tour-exit-btn').click();
    await expect(page.getByTestId('map-tour-dock')).toBeHidden();

    // Switch Language back to Code via `l` keyboard shortcut and verify ThemeToggle cycles cleanly
    await page.keyboard.press('l');
    const themeBtn = page.getByRole('button', { name: /Theme:/ });
    await themeBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await themeBtn.click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await themeBtn.click();
    await expect(page.locator('html')).not.toHaveAttribute('data-theme', 'dark');

    // 3. Persistent-Map Studio Drawer -> Local edits: map stays live beside drawer, invariant violation, blast-radius, Export Constraints, SSE refresh
    await page.getByTestId('explorer-tab-changes').click();
    await expect(page.getByTestId('explorer-studio-drawer')).toBeVisible();
    await expect(page.getByTestId('explorer-understand-panel')).toBeVisible();
    await expect(page.getByTestId('explorer-review-panel')).toBeVisible();
    await expect(page.getByTestId('review-risk-badge')).toBeVisible();
    await expect(page.getByTestId('review-invariant-violations')).toContainText('db-no-api');
    const expandBtn = page.getByTestId('studio-drawer-expand-btn');
    await expandBtn.click();
    await expect(expandBtn).toHaveAttribute('aria-pressed', 'true');
    await expandBtn.click();
    await expect(expandBtn).toHaveAttribute('aria-pressed', 'false');
    const blastHop = page.getByTestId('blast-hop-btn').first();
    if ((await blastHop.count()) > 0) {
      await blastHop.click();
      await expect(page.getByTestId('explorer-pack-drawer')).toBeVisible();
      await page.getByRole('button', { name: 'Close code slice' }).click();
      await expect(page.getByTestId('explorer-review-panel')).toBeVisible();
    }
    await page.getByTestId('export-constraints-btn').click();
    await expect(page.getByTestId('constraints-preview')).toBeVisible();

    // Live SSE working-tree auto-refresh: edit src/api/routes.ts on disk and confirm ChangeReview updates
    writeFileSync(
      join(activeRepo, 'src/api/routes.ts'),
      "import { loadOrder } from '../service/orders.ts';\nexport function getOrderRoute(id: string): string { return loadOrder(id); }\nexport function liveSseAddedEndpoint(): string { return 'ok'; }\n",
      'utf8',
    );
    await expect(page.getByTestId('explorer-review-panel')).toContainText('src/api/routes.ts', {
      timeout: 8_000,
    });

    // 4. Repo health (Diagnostics): soundness-honest unreferenced exports + toggle withheld
    await page.getByTestId('review-sub-health').click();
    await expect(page.getByTestId('explorer-diagnostics-panel')).toBeVisible();
    await expect(page.getByTestId('unreferenced-exports-summary')).toContainText('Proved unused:');
    await expect(page.getByTestId('unreferenced-exports-summary')).toContainText('Withheld:');
    await page.getByTestId('toggle-unproved-btn').click();

    // 5. History (Drift Studio): record 2 longitudinal snapshots and verify trends, history, session attribution
    await page.getByTestId('review-sub-history').click();
    await expect(page.getByTestId('explorer-drift-panel')).toBeVisible();
    await page.getByTestId('drift-record-btn').click();
    await expect(page.getByTestId('drift-snapshot-count')).toHaveText('1');
    await expect(page.getByTestId('drift-trends-grid')).toBeVisible();
    await page.getByTestId('drift-record-btn').click();
    await expect(page.getByTestId('drift-snapshot-count')).toHaveText('2');
    await expect(page.getByTestId('drift-history-table')).toBeVisible();
    await expect(page.getByTestId('drift-session-attributions')).toBeVisible();
    await expect(page.getByTestId('drift-session-card-e2e-w6-sess')).toBeVisible();

    // 6. Compare: TrustZone isolation (client:beta absent) + valid OSS comparison + NDA lock block
    await page.getByTestId('review-sub-compare').click();
    await expect(page.getByTestId('explorer-compare-panel')).toBeVisible();
    await expect(page.getByTestId('compare-ref-select')).toContainText('oss-router');
    const refSelectText = (await page.getByTestId('compare-ref-select').textContent()) ?? '';
    expect(refSelectText).not.toContain('client-beta');
    expect(refSelectText).not.toContain('Client Beta');

    await page.getByTestId('compare-run-btn').click();
    await expect(page.getByTestId('comparison-entries')).toBeVisible();

    // Enable NDA lock -> compare list becomes empty / blocked
    await page.getByTestId('compare-nda-toggle').check();
    await expect(page.getByTestId('compare-nda-badge')).toBeVisible();
    await expect(page.getByTestId('compare-ref-select')).toContainText(
      'No catalog repos visible under policy',
    );

    // 7. Verify ZERO XSS execution and ZERO em/en dashes in rendered UI text
    const xssFlag = await page.evaluate(
      () => (window as unknown as { __salidiumXss?: unknown }).__salidiumXss,
    );
    expect(xssFlag).toBeUndefined();
    const explorerText = (await page.getByTestId('explorer-page').textContent()) ?? '';
    expect(explorerText).not.toMatch(/[\u2014\u2013]/);

    // 8. Verify ZERO axe-core accessibility violations across Overview + all Changes sub-views in Light & Dark themes
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => {
        document.documentElement.setAttribute('data-theme', t);
      }, theme);

      await page.getByTestId('explorer-tab-overview').click();
      await expect(page.getByTestId('explorer-understand-panel')).toBeVisible();
      const overviewAxe = await new AxeBuilder({ page }).analyze();
      expect(overviewAxe.violations, `Axe violations in ${theme} mode on overview`).toEqual([]);

      await page.getByTestId('explorer-tab-changes').click();
      for (const subId of ['edits', 'health', 'history', 'compare'] as const) {
        await page.getByTestId(`review-sub-${subId}`).click();
        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations, `Axe violations in ${theme} mode on changes/${subId}`).toEqual([]);
      }
    }

    // 9. Responsive narrow viewport check (768x900) with zero horizontal overflow & 0 axe-core violations
    await page.setViewportSize({ width: 768, height: 900 });
    const mobileCloseBtn = page.getByRole('button', { name: /Hide the session list/i });
    if (await mobileCloseBtn.isVisible()) {
      await mobileCloseBtn.click();
    }
    await page.getByTestId('explorer-tab-overview').click();
    await expect(page.getByTestId('explorer-understand-panel')).toBeVisible();
    const overviewOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overviewOverflow, 'Horizontal overflow on overview at 768px').toBeLessThanOrEqual(2);
    const overviewNarrowAxe = await new AxeBuilder({ page }).analyze();
    expect(overviewNarrowAxe.violations, 'Narrow viewport axe violations on overview').toEqual([]);

    await page.getByTestId('explorer-tab-changes').click();
    for (const subId of ['edits', 'history'] as const) {
      await page.getByTestId(`review-sub-${subId}`).click();
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `Horizontal overflow on changes/${subId} at 768px`).toBeLessThanOrEqual(2);
      const narrowAxe = await new AxeBuilder({ page }).analyze();
      expect(narrowAxe.violations, `Narrow viewport axe violations on changes/${subId}`).toEqual(
        [],
      );
    }
  });

  test('Wave 7: Jump Palette, Dataflow Trace Explorer, Affected Tests & Export Bar, Bidirectional Session <-> Canvas Cross-Nav, Bounded 30-Package Rendering & 0 axe violations', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    // Create a large 30-package fixture with real boundary dataflow traces, proved test, and dirty edit.
    const bigRepo = join(tmpDir, 'multi-pkg-scale');
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'multi-pkg-scale', version: '1.0.0', type: 'module' }),
      'packages/pkg01/src/handler.ts': [
        'import { runOrderQuery } from "../../pkg02/src/db.ts";',
        'export async function handleOrder(req: { query: { id: string; url: string } }, db: { query: (s: string) => unknown }) {',
        '  const box = { raw: req.query.id, safe: "ok" };',
        `  db.query(\`SELECT * FROM orders WHERE id = \${box.safe}\`);`,
        '  runOrderQuery(db, box.raw);',
        '  const target = req.query.url;',
        '  await fetch(target);',
        '}',
      ].join('\n'),
      'packages/pkg02/src/db.ts': [
        'export function runOrderQuery(db: { query: (s: string) => unknown }, id: string) {',
        `  return db.query(\`SELECT * FROM orders WHERE id = \${id}\`);`,
        '}',
      ].join('\n'),
      'packages/pkg01/src/handler.test.ts': [
        'import { handleOrder } from "./handler.ts";',
        'export function testHandleOrder() { return typeof handleOrder; }',
      ].join('\n'),
    };
    for (let i = 3; i <= 30; i++) {
      const idx = String(i).padStart(2, '0');
      const prev = String(i - 1).padStart(2, '0');
      files[`packages/pkg${idx}/src/mod${idx}.ts`] =
        `import { runOrderQuery } from "../../pkg02/src/db.ts";\nexport function svc${idx}(x: string): string { return x + "${prev}" + typeof runOrderQuery; }\n`;
    }
    initGitRepo(bigRepo, files);

    // Dirty edit to packages/pkg01/src/handler.ts so ChangeReview, AffectedTests, and Dataflow all fire live.
    writeFileSync(
      join(bigRepo, 'packages/pkg01/src/handler.ts'),
      [
        'import { runOrderQuery } from "../../pkg02/src/db.ts";',
        'export async function handleOrder(req: { query: { id: string; url: string } }, db: { query: (s: string) => unknown }) {',
        '  const box = { raw: req.query.id, safe: "ok" };',
        `  db.query(\`SELECT * FROM orders WHERE id = \${box.safe}\`);`,
        '  runOrderQuery(db, box.raw);',
        '  const target = req.query.url;',
        '  await fetch(target);',
        '  return "updated";',
        '}',
      ].join('\n'),
      'utf8',
    );

    // Seed an attributed session touching packages/pkg01/src/handler.ts in the daemon DB.
    const home = join(tmpDir, 'salidium-home');
    const seedStore = new SqliteStore(join(home, 'salidium.db'));
    const nowIso = new Date().toISOString();
    try {
      seedStore.upsertSession({
        id: 'e2e-w7-scale-sess',
        provider: 'claude-code',
        providerSessionId: 'p-e2e-w7',
        cwd: bigRepo,
        repoRoot: bigRepo,
        title: 'Harden order handler flow',
        status: 'ended',
        startedAt: nowIso,
        lastEventAt: nowIso,
        counts: {
          turns: 1,
          toolCalls: 1,
          filesChanged: 1,
          linesAdded: 3,
          linesRemoved: 1,
          reviewOpen: 0,
          remaining: 0,
        },
        latestSeq: 2,
      });
      seedStore.insertEvents([
        {
          seq: 1,
          id: 'e2e-w7-ev-1',
          sessionId: 'e2e-w7-scale-sess',
          ts: nowIso,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'turn.started',
          prompt: 'Inspect pkg01 handler',
        },
        {
          seq: 2,
          id: 'e2e-w7-ev-2',
          sessionId: 'e2e-w7-scale-sess',
          ts: nowIso,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'tool.completed',
          callId: 'c-w7-1',
          toolName: 'Edit',
          isError: false,
          result: {
            kind: 'fileChanges',
            changes: [
              {
                path: join(bigRepo, 'packages/pkg01/src/handler.ts'),
                change: 'update',
                linesAdded: 1,
                linesRemoved: 1,
                applied: true,
              },
            ],
          },
        },
      ]);
    } finally {
      seedStore.close();
    }

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    const reg = await fetch(`${baseUrl}/api/explorer/repos/register`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        path: bigRepo,
        trustZone: 'personal',
        label: 'Multi Pkg Scale',
      }),
    });
    expect(reg.status).toBe(200);
    const { repo: bigRepoMeta } = (await reg.json()) as { repo: { repoId: string } };

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1280, height: 800 });
    await openAddress(page, `${baseUrl}/#/explore?token=${token}`);
    await expect(page.getByTestId('explorer-page')).toBeVisible();

    // Switch to Multi Pkg Scale via the top-bar repository switcher popover
    await page.getByTestId('explorer-repo-select').click();
    await expect(page.getByTestId('explorer-repo-popover')).toBeVisible();
    await page.getByTestId(`explorer-repo-option-${bigRepoMeta.repoId}`).click();
    await expect(page.locator('.ex-hero-title')).toHaveText('Multi Pkg Scale');
    await expect(page.getByTestId('layered-architecture-map')).toBeVisible();

    // 1. Verify bounded rendering on 30-package fixture (<= 20 visible nodes, zero hairball)
    const svgNodeCount = await page.locator('[data-testid^="svg-node-"]').count();
    expect(svgNodeCount).toBeGreaterThan(0);
    expect(svgNodeCount).toBeLessThanOrEqual(20);

    // 2. Instant Jump Palette via `/` shortcut -> search symbol -> open Context Pack
    await page.keyboard.press('/');
    await expect(page.getByTestId('jump-palette-modal')).toBeVisible();
    await page.getByTestId('jump-palette-input').fill('handleOrder');
    await expect(page.getByTestId('jump-palette-item').first()).toContainText('handleOrder');
    await expect(page.getByTestId('jump-palette-latency')).toContainText('ms');

    // Verify 0 axe-core violations while Jump Palette is open in Light & Dark themes
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      const modalAxe = await new AxeBuilder({ page }).analyze();
      expect(modalAxe.violations, `Jump Palette axe violations in ${theme}`).toEqual([]);
    }
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

    await page.keyboard.press('Enter');
    await expect(page.getByTestId('jump-palette-modal')).not.toBeVisible();
    await expect(page.getByTestId('explorer-pack-drawer')).toBeVisible();

    // Jump Palette subsystem filter jump -> opens inline Module Detail Tray
    await page.getByTestId('explorer-jump-btn').click();
    await expect(page.getByTestId('jump-palette-modal')).toBeVisible();
    await page.getByTestId('jump-filter-subsystem').click();
    await page.getByTestId('jump-palette-input').fill('pkg01');
    await expect(page.getByTestId('jump-palette-item').first()).toContainText('pkg01');
    await page.getByTestId('jump-palette-item').first().click();
    await expect(page.getByTestId('explorer-node-inspector')).toBeVisible();
    await expect(page.getByTestId('inspector-engineering-identity')).toContainText('pkg01');

    // 3. Affected Tests & Export Action Bar + Dataflow Trace Explorer inside Changes -> Local edits
    await page.getByTestId('explorer-tab-changes').click();
    await expect(page.getByTestId('review-affected-tests-bar')).toBeVisible();
    await expect(page.getByTestId('affected-tests-proved-count')).toContainText('proved');
    await expect(page.getByTestId('dataflow-trace-explorer')).toBeVisible();
    await expect(page.getByTestId('dataflow-trace-card').first()).toBeVisible();

    await page.getByTestId('export-sarif-btn').click();
    await expect(page.getByTestId('review-export-status')).toContainText('SARIF 2.1.0');
    await page.getByTestId('export-markdown-btn').click();
    await expect(page.getByTestId('review-export-status')).toContainText('Markdown');

    // 4. Interactive Boundary Dataflow Trace Explorer inside Repo health + Pin to Context Pack
    await page.getByTestId('review-sub-health').click();
    await expect(page.getByTestId('dataflow-trace-explorer')).toBeVisible();
    await expect(page.getByTestId('dataflow-trace-step').first()).toBeVisible();
    await page.getByTestId('pin-dataflow-pack-btn').first().click();
    await expect(page.getByTestId('explorer-pack-drawer')).toBeVisible();
    await page.getByRole('button', { name: 'Close code slice' }).click();
    await expect(page.getByTestId('explorer-studio-drawer')).toBeVisible();

    // 5. Bidirectional Session <-> Canvas Cross-Navigation
    await page.getByTestId('review-sub-history').click();
    await expect(page.getByTestId('drift-session-card-e2e-w7-scale-sess')).toBeVisible();
    await page.getByTestId('highlight-session-map-btn').first().click();
    await expect(page.getByTestId('explorer-understand-panel')).toBeVisible();
    await expect(page.getByTestId('canvas-session-highlight-banner')).toBeVisible();
    const touchedNodes = await page.locator('[data-session-touched="true"]').count();
    expect(touchedNodes).toBeGreaterThan(0);

    // Reverse direction: select highlighted subsystem -> click History in inline tray -> filters History view
    await page.locator('[data-session-touched="true"] button.ex-arch-head').first().click();
    await expect(page.getByTestId('explorer-node-inspector')).toBeVisible();
    await expect(page.getByTestId('filter-drift-sessions-btn')).toBeVisible();
    await page.getByTestId('filter-drift-sessions-btn').click();
    await expect(page.getByTestId('explorer-drift-panel')).toBeVisible();
    await expect(page.getByTestId('drift-subsystem-filter-badge')).toBeVisible();
    await page.getByTestId('drift-clear-subsystem-filter-btn').click();
    await expect(page.getByTestId('drift-subsystem-filter-badge')).not.toBeVisible();

    // 6. Verify 0 axe-core violations across Light/Dark themes and Desktop/Narrow viewports
    await page.setViewportSize({ width: 1280, height: 800 });
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((t) => document.documentElement.setAttribute('data-theme', t), theme);
      await page.getByTestId('explorer-tab-overview').click();
      await expect(page.getByTestId('explorer-understand-panel')).toBeVisible();
      const overAxe = await new AxeBuilder({ page }).analyze();
      expect(overAxe.violations, `Wave 7 axe violations (1280px ${theme} overview)`).toEqual([]);

      await page.getByTestId('explorer-tab-changes').click();
      for (const subId of ['edits', 'health', 'history'] as const) {
        await page.getByTestId(`review-sub-${subId}`).click();
        const axe = await new AxeBuilder({ page }).analyze();
        expect(axe.violations, `Wave 7 axe violations (1280px ${theme} ${subId})`).toEqual([]);
      }
    }
    await page.setViewportSize({ width: 768, height: 900 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    const mobileCloseBtn2 = page.getByRole('button', { name: /Hide the session list/i });
    if (await mobileCloseBtn2.isVisible()) {
      await mobileCloseBtn2.click();
    }
    await page.getByTestId('explorer-tab-overview').click();
    const narrowOverAxe = await new AxeBuilder({ page }).analyze();
    expect(narrowOverAxe.violations, 'Wave 7 axe violations (768px light overview)').toEqual([]);

    await page.getByTestId('explorer-tab-changes').click();
    for (const check of [
      { theme: 'light', subId: 'edits' },
      { theme: 'dark', subId: 'health' },
      { theme: 'dark', subId: 'history' },
    ] as const) {
      await page.evaluate(
        (t) => document.documentElement.setAttribute('data-theme', t),
        check.theme,
      );
      await page.getByTestId(`review-sub-${check.subId}`).click();
      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations, `Wave 7 axe violations (768px ${check.theme} ${check.subId})`).toEqual(
        [],
      );
    }
  });
});

test('opened from a session it shows the repository of the session, also when another one has its name', async ({
  page,
}) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-explorer-from-')));
  const home = join(folder, 'home');
  const repos = ['first', 'second'].map((one) => join(folder, one, 'ledger'));
  for (const repo of repos) initGitRepo(repo, { 'src/sum.ts': 'export const sum = 1;\n' });
  const daemon = await startDaemon({
    home,
    userHome: folder,
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    providers: [],
    logLevel: 'silent',
    uiDist: fileURLToPath(new URL('../../packages/ui/dist', import.meta.url)),
  });
  try {
    const store = new SqliteStore(join(home, 'salidium.db'));
    repos.forEach((repoRoot, at) => {
      const ts = new Date(Date.now() - 60_000 * (repos.length - at)).toISOString();
      const id = `claude-code:in-${at}`;
      const none = { turns: 1, toolCalls: 0, filesChanged: 0, linesAdded: 0, linesRemoved: 0 };
      store.upsertSession({
        id,
        provider: 'claude-code',
        providerSessionId: `in-${at}`,
        cwd: repoRoot,
        repoRoot,
        title: `Sum up ${at}`,
        status: 'ended',
        startedAt: ts,
        lastEventAt: ts,
        counts: { ...none, reviewOpen: 0, remaining: 0 },
        latestSeq: 1,
      });
      store.insertEvents([
        {
          seq: 1,
          id: `begin-${at}`,
          sessionId: id,
          ts,
          tsSource: 'provider',
          source: { channel: 'transcript', provider: 'claude-code' },
          kind: 'turn.started',
          prompt: `Sum up ${at}`,
        },
      ]);
    });
    store.close();
    const url = `http://127.0.0.1:${daemon.port}`;
    const answer = await fetch(`${url}/api/explorer/repos`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    const known: Array<{ repoId: string; displayName: string }> = (await answer.json()).repos;
    expect(known.map(({ displayName }) => displayName)).toEqual(['ledger', 'ledger']);
    const [newest, older] = known.map(({ repoId }) => `sidebar-repo-${repoId}`);

    const chosen = page.getByTestId('explorer-sidebar').locator('[aria-current="true"]');
    for (const [address, repo] of [
      ['#/s/claude-code%3Ain-0', older],
      ['#/s/claude-code%3Ain-1', newest],
      ['#/', newest],
    ]) {
      await openAddress(page, `${url}/${address}?token=${daemon.token}`);
      await page.getByRole('button', { name: LABELS.more, exact: true }).click();
      await page.getByRole('menuitem', { name: LABELS.explorer, exact: true }).click();
      await expect(chosen).toHaveAttribute('data-testid', repo ?? 'none');
    }
  } finally {
    await daemon.stop();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('a repository that is added again is opened only after a second press of the button', async ({
  page,
}) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-explorer-lock-')));
  const home = join(folder, 'home');
  const repo = join(folder, 'ledger');
  initGitRepo(repo, { 'src/sum.ts': 'export const sum = 1;\n' });
  const daemon = await startDaemon({
    home,
    userHome: folder,
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    providers: [],
    logLevel: 'silent',
    uiDist: fileURLToPath(new URL('../../packages/ui/dist', import.meta.url)),
  });
  try {
    const url = `http://127.0.0.1:${daemon.port}`;
    const headers = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };
    await fetch(`${url}/api/explorer/repos/register`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ path: repo, trustZone: 'client:ledger', ndaLock: true }),
    });
    const entry = async () =>
      (await (await fetch(`${url}/api/explorer/repos`, { headers })).json()).repos[0];

    await page.setViewportSize({ width: 1440, height: 900 });
    await openAddress(page, `${url}/#/explore?token=${daemon.token}`);
    const side = page.getByTestId('explorer-sidebar');
    const add = side.getByRole('button', { name: 'Add repository' });
    await side.getByRole('button', { name: '+ Add' }).click();
    await side.getByLabel('Repository path').fill(repo);
    await add.click();
    await expect(side.getByRole('alert')).toContainText('take its NDA lock off');

    // Closing the form is a no: the same input is asked about again.
    await side.getByRole('button', { name: 'Cancel' }).click();
    await side.getByRole('button', { name: '+ Add' }).click();
    await add.click();
    await expect(side.getByRole('alert')).toContainText('press the button again');
    expect(await entry()).toMatchObject({ ndaLock: true, trustZone: 'client:ledger' });

    // The comparison of a locked repository keeps the lock.
    await page.getByTestId('explorer-tab-changes').click();
    await page.getByTestId('review-sub-compare').click();
    await expect(page.getByTestId('compare-nda-toggle')).toBeChecked();
    await expect(page.getByTestId('compare-nda-toggle')).toBeDisabled();

    await add.click();
    await expect(add).toBeHidden();
    // Its client was not asked about, and stays.
    expect(await entry()).toMatchObject({ ndaLock: false, trustZone: 'client:ledger' });
  } finally {
    await daemon.stop();
    rmSync(folder, { recursive: true, force: true });
  }
});

test('two clients are separate in both directions, and two that share a zone are named', async ({
  page,
}) => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-explorer-clients-')));
  const home = join(folder, 'home');
  const at = (name: string) => join(folder, 'work', name);
  for (const name of ['quokka', 'zebra', 'lib', 'acme-web']) {
    initGitRepo(at(name), {
      'README.md': `# ${name}\n## ${name} billing\n`,
      'src/bill.ts': `export function ${name.replace('-', '')}Bill(): number {\n  return 1;\n}\n`,
    });
  }
  const daemon = await startDaemon({
    home,
    userHome: folder,
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    providers: [],
    logLevel: 'silent',
    uiDist: fileURLToPath(new URL('../../packages/ui/dist', import.meta.url)),
  });
  try {
    const url = `http://127.0.0.1:${daemon.port}`;
    const headers = { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' };
    const ask = async (path: string, body: Record<string, unknown>) =>
      fetch(`${url}/api/explorer/${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
    await ask('catalog/roots', { path: join(folder, 'work'), trustZone: 'oss-reference' });
    await ask('catalog/roots', { path: at('acme-web'), trustZone: 'client:acme' });
    // As 0.10.0 left them: both are "Client".
    const ids: Record<string, string> = {};
    for (const name of ['quokka', 'zebra']) {
      const answer = await ask('repos/register', { path: at(name), trustZone: 'client:default' });
      ids[name] = (await answer.json()).repo.repoId;
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    await openAddress(page, `${url}/#/explore?token=${daemon.token}`);
    const side = page.getByTestId('explorer-sidebar');
    const add = side.getByRole('button', { name: 'Add repository' });
    const zone = side.getByLabel('Trust zone');
    const client = side.getByLabel('Name of the client');
    await expect(side.getByRole('note')).toContainText(/(quokka, zebra|zebra, quokka) can see/);

    await side.getByRole('button', { name: '+ Add' }).click();
    await expect(zone.locator('option')).toHaveText([
      'Zone: as it is, or personal if new',
      'Personal',
      'OSS reference',
      'Client (isolated)',
    ]);
    await expect(client).toBeHidden();
    // The zone of the command line is shown before anything is chosen, and so is that of the Explorer.
    await side.getByLabel('Repository path').fill(at('acme-web'));
    await expect(zone.locator('option').first()).toHaveText('Zone now: client:acme');
    await zone.selectOption('Client (isolated)');
    await expect(client).toHaveValue('acme');
    // When the two places name two clients, neither is shown as if it were in force.
    const both = await ask('repos/register', { path: at('acme-web'), client: 'other' });
    const row = `sidebar-repo-${(await both.json()).repo.repoId}`;
    await page.reload();
    await expect(page.getByTestId(row)).toContainText('2 clients');
    await expect(page.getByTestId(row)).toHaveAttribute(
      'title',
      'client:acme and client:other, hidden from both',
    );
    await side.getByRole('button', { name: '+ Add' }).click();
    await zone.selectOption('Client (isolated)');
    await side.getByLabel('Repository path').fill(at('quokka'));
    await expect(zone.locator('option').first()).toHaveText('Zone now: client:default');
    await expect(client).toHaveValue('quokka');

    await client.fill('Quokka & Co');
    await add.click();
    await expect(side.getByRole('alert')).toContainText('"Quokka & Co" cannot be the name');
    await client.fill('Quokka Ltd');
    await add.click();
    await expect(side.getByRole('alert')).toContainText(
      'take it from client:default to client:quokka-ltd',
    );
    await add.click();
    await expect(add).toBeHidden();
    await expect(side.getByRole('note')).toBeHidden();

    for (const [mine, other] of [
      ['quokka', 'zebra'],
      ['zebra', 'quokka'],
    ] as const) {
      await page.getByTestId(`sidebar-repo-${ids[mine]}`).click();
      await expect(page.locator('.ex-hero-title')).toHaveText(mine);

      await page.getByTestId('explorer-jump-btn').click();
      await page.getByTestId('jump-palette-input').fill(`${mine}Bill`);
      await expect(page.getByTestId('jump-palette-item').first()).toContainText(`${mine}Bill`);
      await page.getByTestId('jump-palette-input').fill(`${other}Bill`);
      await expect(page.getByTestId('jump-palette-item')).toHaveCount(0);
      await page.keyboard.press('Escape');

      await page.getByTestId('explorer-tab-changes').click();
      await page.getByTestId('review-sub-compare').click();
      const choices = page.getByTestId('compare-ref-select');
      await expect(choices).toContainText('lib');
      await expect(choices).not.toContainText(other);
      await expect(choices).not.toContainText('acme-web');
      const refused = await ask('catalog/compare', {
        repoId: ids[mine],
        referenceCatalogId: ids[other],
        trustZone: 'client:quokka-ltd',
      });
      expect(refused.status).toBe(403);
      expect(await refused.text()).not.toContain('bill.ts');
      await page.getByTestId('explorer-tab-overview').click();
    }
    const axe = await new AxeBuilder({ page })
      .include('[data-testid="explorer-sidebar"]')
      .analyze();
    expect(axe.violations).toEqual([]);
  } finally {
    await daemon.stop();
    rmSync(folder, { recursive: true, force: true });
  }
});
