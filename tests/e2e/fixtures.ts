import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type Page } from '@playwright/test';
import { EventBuilder } from '../../packages/core/dist/testing/eventBuilders.js';
import { type ExamplePage, exampleSummary } from '../../packages/core/dist/testing/examplePages.js';
import { type DaemonHandle, startDaemon } from '../../packages/daemon/dist/index.js';
import type { CanonicalEvent, SessionLines } from '../../packages/protocol/dist/index.js';

const PRIMARY_SESSION = 'claude-code:e2e-primary';

export interface BrowserDaemon {
  url: string;
  token: string;
  salidiumHome: string;
  primarySession: string;
  appendEdit(path: string): void;
  /**
   * Records what an agent does now in a session. The next time it goes on where it stopped. A file
   * whose tests count or archive such sessions takes a daemon of its own (`ownDaemon`).
   */
  record(session: string, what: (agent: EventBuilder) => CanonicalEvent | CanonicalEvent[]): void;
  /**
   * Records something new in a session, so that a page that shows it asks again. The session, with
   * `asked` as its request, is older than the others of the daemon.
   */
  touch(session: string, asked?: string): void;
}

type WorkerFixtures = {
  daemon: BrowserDaemon;
  /** The program that is started as `claude`. A file of tests hands in its own with `test.use`. */
  claude: string;
  /** With `test.use({ ownDaemon: true })` the tests of a file share their daemon with no other file. */
  ownDaemon: boolean;
};

function titled(event: CanonicalEvent, title: string): CanonicalEvent {
  if (event.kind !== 'session.started') return event;
  return { ...event, title };
}

export const test = base.extend<object, WorkerFixtures>({
  claude: ['#!/bin/sh\nexit 0\n', { option: true, scope: 'worker' }],
  ownDaemon: [false, { option: true, scope: 'worker' }],
  daemon: [
    async ({ browserName: _browserName, claude }, use) => {
      const temporary = await mkdtemp(join(tmpdir(), 'salidium-browser-e2e-'));
      const originalPath = process.env.PATH;
      let handle: DaemonHandle | undefined;
      try {
        const salidiumHome = join(temporary, 'salidium');
        const providerBin = join(temporary, 'providers-bin');
        await mkdir(salidiumHome, { recursive: true });
        await mkdir(providerBin, { recursive: true });
        // The settings surface needs both provider routes to exist on every test machine. These
        // trusted-path stand-ins are never invoked because the fixture keeps explanations Off.
        for (const [command, program] of Object.entries({
          claude,
          codex: '#!/bin/sh\nexit 0\n',
        })) {
          const path = join(providerBin, command);
          await writeFile(path, program);
          await chmod(path, 0o700);
        }
        process.env.PATH = [providerBin, originalPath].filter(Boolean).join(delimiter);
        // Browser fixtures exercise the explanation controls, not a real paid helper invocation.
        // Start at Off so a developer's locally installed CLI can never be called by a test run.
        await writeFile(
          join(salidiumHome, 'settings.json'),
          JSON.stringify({
            explainerCadence: 'off',
            explainerBackend: 'auto',
            explainerModel: null,
          }),
          { mode: 0o600 },
        );
        handle = await startDaemon({
          home: salidiumHome,
          userHome: join(temporary, 'providers'),
          port: 0,
          historyDays: 0,
          gitEnrichment: false,
          providers: [],
          logLevel: 'silent',
          uiDist: fileURLToPath(new URL('../../packages/ui/dist', import.meta.url)),
        });

        const primary = new EventBuilder(PRIMARY_SESSION, '2026-08-19T14:00:00.000Z');
        const explanation = {
          id: 'explanation',
          kind: 'salidium.explanation' as const,
          basedOnSeq: 6,
          model: 'test-explainer',
          what: {
            summary: 'Checkout validation now blocks an invalid cart before payment.',
            currently: null,
          },
          why: {
            summary: 'Two checks converge before the payment request can start.',
            lanes: [
              {
                title: 'Cart contents',
                steps: ['Read the cart lines', 'Reject invalid quantities'],
              },
              {
                title: 'Checkout request',
                steps: ['Read the submitted total', 'Reject a stale total'],
              },
            ],
            chain: ['Both checks must pass', 'Payment can start'],
          },
          how: {
            summary: 'One guard coordinates the cart and submitted total.',
            root: 'checkout guard',
            steps: [
              'Validate every cart line',
              'Compare the submitted total',
              'Return one safe result',
            ],
          },
          approachChange: {
            from: 'Validate after payment starts',
            fromSteps: ['Create the payment request', 'Reject the invalid cart'],
            why: 'The rejected cart could already have started a payment.',
            to: 'Validate before payment starts',
            toSteps: ['Check the cart first', 'Start one valid payment'],
          },
        };
        const first: CanonicalEvent[] = [
          titled(primary.sessionStarted('/repo/checkout'), 'Improve checkout safeguards'),
          primary.turnStarted('Improve checkout safeguards'),
          primary.message('I am tightening the checkout validation and will verify the result.'),
          ...primary.edit('edit-cart', '/repo/checkout/src/cart.ts', 8, 2),
          ...primary.command('test-cart', 'pnpm test', 'Tests  12 passed (12)', { exitCode: 0 }),
          primary.raw(explanation),
        ];
        handle.registry.ingest(PRIMARY_SESSION, first, { cwd: '/repo/checkout' });
        handle.registry.flush(PRIMARY_SESSION);

        /*
         * A session that handed work to other agents.
         *
         * `Delegated`, `DelegatedRow` and the `Disclosure` they sit in render only when a session
         * has subagents, and until now no fixture in this repository had one, so three components
         * shipped without ever being drawn. Two lanes, unalike on purpose: one that wrote back far
         * enough to be clamped, which is the only way the "more" control appears at all, and one
         * that ended without reporting, which is a different fact from never having started.
         */
        const fanout = new EventBuilder('claude-code:e2e-fanout', '2026-08-19T13:00:00.000Z');
        handle.registry.ingest(
          fanout.sessionId,
          [
            titled(fanout.sessionStarted('/repo/api'), 'Find the unbounded queries'),
            fanout.turnStarted('Find the unbounded queries'),
            ...fanout.command('look', 'ls src', 'orders\nreports', { exitCode: 0 }),
            fanout.subagentStarted('orders', 'explore', 'Read the orders endpoints'),
            fanout.subagentStarted('reports', 'explore', 'Read the reporting endpoints'),
            fanout.subagentEnded(
              'orders',
              'Four handlers under src/orders read the table without a limit, and the worst of them selects every order for a tenant before slicing a page of twenty out of it in memory. All four take the cursor helper that src/invoices already uses, so the change is the same four lines in each place, and the tests for it are the ones that already cover invoices. The reporting endpoints were left alone because they run behind a job rather than a request, and the admin list is bounded in practice by how far anyone scrolls, though nothing in the code says so.',
            ),
            fanout.subagentEnded('reports'),
            fanout.turnEnded('The orders endpoints take a cursor now.'),
          ],
          { cwd: '/repo/api' },
        );
        handle.registry.flush(fanout.sessionId);

        const empty = new EventBuilder('claude-code:empty-session', '2026-08-19T12:00:00.000Z');
        handle.registry.ingest(
          empty.sessionId,
          [titled(empty.sessionStarted('/repo/empty'), 'Empty transcript')],
          { cwd: '/repo/empty' },
        );
        handle.registry.flush(empty.sessionId);

        let nextEdit = 0;
        const agents = new Map<string, EventBuilder>();
        type Does = (agent: EventBuilder) => CanonicalEvent | CanonicalEvent[];
        const record = (session: string, since: string, first: Does, what: Does) => {
          const known = agents.get(session);
          const agent = known ?? new EventBuilder(session, since);
          agents.set(session, agent);
          const begins = known ? [] : [agent.sessionStarted('/repo/example'), first(agent)].flat();
          handle?.registry.ingest(session, [...begins, what(agent)].flat(), {
            cwd: '/repo/example',
          });
          handle?.registry.flush(session);
        };
        await use({
          url: `http://127.0.0.1:${handle.port}`,
          token: handle.token,
          salidiumHome,
          primarySession: PRIMARY_SESSION,
          appendEdit(path: string) {
            nextEdit += 1;
            handle?.registry.ingest(
              PRIMARY_SESSION,
              primary.edit(`live-edit-${nextEdit}`, path, 3, 1),
            );
            handle?.registry.flush(PRIMARY_SESSION);
          },
          record: (session, what) => record(session, new Date().toISOString(), () => [], what),
          touch: (session, asked = '') =>
            record(
              session,
              '2026-08-19T06:00:00.000Z',
              (agent) => agent.turnStarted(asked),
              (agent) => agent.message('Something new.'),
            ),
        });
      } finally {
        await handle?.stop();
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
        await rm(temporary, { recursive: true, force: true });
      }
    },
    { scope: 'worker' },
  ],
});

export { expect };

/**
 * Opens an address with a key in it. The page takes the key out of its address while it is loading,
 * and in Firefox `goto` then sometimes waits in vain for the end of that, so the page is asked.
 */
export async function openAddress(
  page: import('@playwright/test').Page,
  address: string,
): Promise<void> {
  await page.goto(address, { waitUntil: 'commit' });
  await expect.poll(() => page.evaluate(() => document.readyState)).toBe('complete');
}

/** The address of the page of a session, or of the list, with the key in it. */
export function pageAddress(daemon: BrowserDaemon, session?: string): string {
  const place = session ? `#/s/${encodeURIComponent(session)}` : '#/';
  return `${daemon.url}/${place}?token=${daemon.token}`;
}

/** Opens the page of a session of the daemon, else of the first one, and waits until it stands. */
export async function openSalidium(
  page: import('@playwright/test').Page,
  daemon: BrowserDaemon,
  session = daemon.primarySession,
): Promise<void> {
  await openAddress(page, pageAddress(daemon, session));
  await expect(page.locator('main .sp-hero')).toBeVisible();
}

/**
 * Answers for made-up sessions in the place of the daemon: with them in the list, and with the page
 * of each. `show` puts another answer in the place of one, `remove` takes one away, and the open page
 * hears of it as it does from the daemon.
 */
export async function answerWith(
  page: import('@playwright/test').Page,
  daemon: BrowserDaemon,
  examples: ExamplePage[],
): Promise<{ show(example: ExamplePage): void; remove(example: ExamplePage): void }> {
  const answers = new Map(examples.map((example) => [example.page.id, example]));
  const list = () => [...answers.values()].map((example) => exampleSummary(example));
  let version = 1;
  await page.route(/\/api\/sessions$/, (route) => route.fulfill({ json: list() }));
  // When its key comes a second time, the program asks which of its sessions are still there.
  await page.route(/\/api\/sessions\/search\?/, (route) => {
    const sessions = list();
    return route.fulfill({
      json: { query: '', sessions, matched: sessions.length, total: sessions.length },
    });
  });
  await page.route(/\/api\/sessions\/rows(?:\?|$)/, (route) => {
    if (new URL(route.request().url()).searchParams.get('have') === String(version))
      return route.fulfill({ status: 204 });
    const sessions = list();
    const lines: SessionLines = {
      version: String(version),
      total: sessions.length,
      waiting: 0,
      ids: sessions.map(({ id }) => id),
      sessions,
    };
    return route.fulfill({ json: lines });
  });
  await page.route(/\/api\/sessions\/[^/]+\/page(?:\?|$)/, (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const example = answers.get(decodeURIComponent(pathname.split('/')[3] ?? ''));
    if (!example) return route.fulfill({ status: 404 });
    if (searchParams.get('have') === example.page.version) return route.fulfill({ status: 204 });
    return route.fulfill({ json: example.page });
  });
  return {
    show(example) {
      version += 1;
      answers.set(example.page.id, {
        ...example,
        page: { ...example.page, version: String(version) },
      });
      daemon.touch(example.page.id, example.page.first);
    },
    remove({ page: { id, first } }) {
      version += 1;
      answers.delete(id);
      daemon.touch(id, first);
    },
  };
}

/** The key to the next control. Safari leaves out the buttons unless Option is held, or the system says so. */
export const nextKey = (page: Page): string =>
  page.context().browser()?.browserType().name() === 'webkit' ? 'Alt+Tab' : 'Tab';

/** Somebody sees this window from now on, or nobody. */
export const turn = (page: Page, to: DocumentVisibilityState) =>
  page.evaluate((state) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, to);
