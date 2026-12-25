import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Page } from '@playwright/test';
import { type BrowserDaemon, test } from './fixtures.ts';

const KINDS = ['token', 'bare', 'plain', 'plain-replace', 'plain-coop'] as const;

const PAGE = '<!doctype html><title>plain</title><p>hello</p><script type="module" src="/a.js"></script>';

async function plainServer(seen: string[], start: number, coop: boolean) {
  const server = createServer((request, response) => {
    seen.push(`${Date.now() - start} server ${request.url}`);
    const script = request.url === '/a.js';
    response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    if (coop) response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    response.end(script ? "if (location.hash) history.replaceState(null, '', '/');" : PAGE);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

const wait = (ms: number) => new Promise<'late'>((done) => setTimeout(() => done('late'), ms));

async function open(page: Page, daemon: BrowserDaemon, kind: (typeof KINDS)[number], label: string) {
  const start = Date.now();
  const seen: string[] = [];
  const at = (text: string) => seen.push(`${Date.now() - start} ${text}`);
  const short = (url: string) => url.replace(/token=[0-9a-f]+/, 'token=..').slice(0, 90);
  page.on('request', (r) => at(`request ${short(r.url())}`));
  page.on('response', (r) => at(`response ${r.status()} ${short(r.url())}`));
  page.on('requestfailed', (r) => at(`failed ${short(r.url())} ${r.failure()?.errorText}`));
  page.on('framenavigated', (f) => at(`navigated ${short(f.url())}`));
  page.on('domcontentloaded', () => at('domcontentloaded'));
  page.on('load', () => at('load'));
  page.on('console', (m) => at(`console ${m.text().slice(0, 120)}`));
  const plain = kind.startsWith('plain') ? await plainServer(seen, start, kind === 'plain-coop') : undefined;
  const address = plain
    ? `${plain.url}/${kind === 'plain-replace' ? '#token=0123' : ''}`
    : `${daemon.url}/${kind === 'token' ? `#token=${daemon.token}` : ''}`;
  const opened = page.goto(address, { waitUntil: 'commit' }).then(
    () => Date.now() - start,
    (error: Error) => `error ${error.message.split('\n')[0]}`,
  );
  const first = await Promise.race([opened, wait(8_000)]);
  if (first !== 'late') {
    console.log(`OPEN ${label} ${kind} ${first}`);
  } else {
    const inside = await Promise.race([
      page
        .evaluate(() => ({
          href: location.pathname + location.hash.slice(0, 7),
          state: document.readyState,
          now: Math.round(performance.now()),
          text: document.body?.innerText.slice(0, 80),
          entry: performance.getEntriesByType('navigation').map((e) => {
            const n = e as PerformanceNavigationTiming;
            return [n.fetchStart, n.connectStart, n.requestStart, n.responseStart, n.loadEventEnd].map(
              Math.round,
            );
          }),
        }))
        .catch((error: Error) => error.message.split('\n')[0]),
      wait(4_000),
    ]);
    const later = await Promise.race([opened, wait(12_000)]);
    console.log(
      `HANG ${label} ${kind} ${JSON.stringify({ url: short(page.url()), inside, later, seen: seen.slice(0, 40) })}`,
    );
  }
  plain?.server.closeAllConnections();
  plain?.server.close();
}

export function openings(label: string, kinds: readonly (typeof KINDS)[number][], count: number) {
  for (let i = 0; i < count; i++)
    for (const kind of kinds)
      test(`${label} ${kind} ${i}`, async ({ page, daemon }) => {
        test.setTimeout(60_000);
        await open(page, daemon, kind, label);
      });
}
