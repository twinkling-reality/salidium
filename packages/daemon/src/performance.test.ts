import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBuilder } from '@salidium/core/testing';
import type { CanonicalEvent, SessionLines, SessionSummary } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from './daemon.ts';
import { PageRoutes } from './server/pageRoutes.ts';
import { SessionPages, storedRow } from './sessions/sessionPage.ts';
import { SessionRegistry } from './sessions/sessionRegistry.ts';
import { SqliteStore } from './storage/sqliteStore.ts';

/**
 * Long-session behaviour: a synthetic session with tens of thousands of events must ingest at
 * a live-friendly rate, open its page without reading it all again, and not bloat storage.
 * Thresholds are generous (CI machines vary) but catch regressions in kind.
 *
 * What a person waits for, the page of a long session and the list, is held by counts and ratios,
 * which are the same on every machine. The bounds of the ingest are readings of the wall clock,
 * which on a shared runner measure the machine as well as the code. So they come from both idle and
 * CPU-saturated runs; an idle-only bound can pass on a developer laptop and fail in CI for no
 * actionable reason.
 *
 *   reading                idle     saturated   bound
 *   per event              0.03 ms   0.35 ms     2 ms
 *   one more event (p50)   0.04 ms   0.10 ms     5 ms
 */
const tmp = mkdtempSync(join(tmpdir(), 'salidium-perf-'));
let daemon: DaemonHandle;
const SESSION = 'claude-code:perf-session';

function buildEvents(turns: number, toolsPerTurn: number): CanonicalEvent[] {
  const b = new EventBuilder(SESSION, '2026-08-16T08:00:00.000Z');
  const events: CanonicalEvent[] = [b.sessionStarted('/repo/perf')];
  for (let t = 0; t < turns; t++) {
    events.push(b.turnStarted(`Task ${t}: improve module ${t % 17}`));
    events.push(b.message(`Working on module ${t % 17}; found that handler ${t} needs a guard.`));
    for (let i = 0; i < toolsPerTurn; i++) {
      const id = `c${t}-${i}`;
      if (i % 3 === 0) events.push(...b.edit(id, `/repo/perf/src/mod${t % 17}/file${i}.ts`, 3, 1));
      else if (i % 7 === 0)
        events.push(
          ...b.command(id, 'pnpm vitest run', ' Tests  120 passed (120)', { exitCode: 0 }),
        );
      else events.push(...b.command(id, `rg pattern${i} src/`, 'src/a.ts:1: match\n'.repeat(20)));
    }
    events.push(b.turnEnded(`Done with module ${t % 17}. Tests pass.`));
  }
  return events;
}

beforeAll(async () => {
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: join(tmp, 'home'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 0,
    logLevel: 'silent',
  });
});

afterAll(async () => {
  await daemon.stop();
  rmSync(tmp, { recursive: true, force: true });
});

describe('long sessions', () => {
  it('ingests ~30k events quickly and opens its page without reading them again', async () => {
    const events = buildEvents(300, 48); // ~30k events
    expect(events.length).toBeGreaterThan(28_000);
    const coordinator = daemon.registry.get(SESSION, { cwd: '/repo/perf' });
    const t0 = performance.now();
    // Ingest in bursts, as the tailer would.
    for (let i = 0; i < events.length; i += 200) coordinator.ingest(events.slice(i, i + 200));
    const ingestMs = performance.now() - t0;
    const perEvent = ingestMs / events.length;
    // Live path: applying one more event must stay sub-millisecond even at this size.
    //
    // Measured as one wall-clock sample it was the flakiest assertion here, and not because the
    // threshold was tight: the true cost is ~0.17 ms against a 5 ms bound, and it still read
    // 301 ms once on a machine that was busy backfilling. A sample that short measures the
    // scheduler as much as the code, so the fix is a better statistic rather than a looser bound.
    // A descheduled sample moves the median of fifty by nothing; a real regression moves every
    // sample, so the assertion keeps its teeth. The worst sample is printed but not asserted on,
    // because it is a fact about the machine.
    const b = new EventBuilder(SESSION, '2026-08-17T08:00:00.000Z');
    const singles: number[] = [];
    for (let i = 0; i < 50; i++) {
      // An explicit id: the builder's own `msg:<seq>` counter restarts per builder, so a second
      // builder's messages collide with the first's and dedupe away.
      const late = {
        id: `late:${i}`,
        kind: 'agent.message' as const,
        text: 'one more',
        phase: 'commentary' as const,
      };
      const one = b.raw(late);
      const t1 = performance.now();
      coordinator.ingest([one]);
      singles.push(performance.now() - t1);
    }
    singles.sort((x, y) => x - y);
    const singleMs = singles[Math.floor(singles.length / 2)] ?? 0;
    const singleWorstMs = singles[singles.length - 1] ?? 0;
    coordinator.flush();
    coordinator.checkpoint();

    // As after a restart: nothing of the session is in memory, and its page is opened.
    const store = new SqliteStore(join(tmp, 'salidium', 'salidium.db'));
    const registry = new SessionRegistry(store);
    const pages = new SessionPages(registry);
    const fromStore = vi.spyOn(store, 'eventsAfter');
    const page = pages.page(SESSION);
    const readAgain = fromStore.mock.results.reduce((sum, { value }) => sum + value.length, 0);
    pages.close();
    registry.close();
    store.close();
    expect(page?.requests).toBe(300);
    expect((page?.files.list.length ?? 0) + (page?.files.more ?? 0)).toBe(17 * 16);

    const t4 = performance.now();
    const events2 = daemon.registry.eventsAfter(SESSION, -1, undefined, 100_000);
    const readMs = performance.now() - t4;
    expect(events2.length).toBe(events.length + singles.length);

    const dbBytes = statSync(join(tmp, 'salidium', 'salidium.db')).size;
    const summary = {
      events: events.length,
      ingestMs: Math.round(ingestMs),
      perEventUs: Math.round(perEvent * 1000),
      singleEventMedianMs: +singleMs.toFixed(3),
      singleEventWorstMs: +singleWorstMs.toFixed(3),
      readAgain,
      readAllMs: Math.round(readMs),
      dbMB: +(dbBytes / 1e6).toFixed(1),
    };
    process.stdout.write(`perf ${JSON.stringify(summary)}\n`);
    expect(perEvent).toBeLessThan(2); // per event end to end (reduce + redact + queue)
    expect(singleMs).toBeLessThan(5);
    // The page comes from the last checkpoint and not from the beginning.
    expect(readAgain).toBeLessThan(events.length / 100);
    expect(dbBytes).toBeLessThan(200 * 1024 * 1024);
  }, 120_000);
});

describe('the page of a long session', () => {
  const text = (n: number, length: number) =>
    `Request ${n}. ${'All of it, please. '.repeat(500)}`.slice(0, length);

  /** `turns` requests with 20 runs of a check each, and a change before each run. */
  function work(id: string, turns: number, files = 40, root = '/repo/perf'): CanonicalEvent[] {
    const b = new EventBuilder(id, '2026-08-16T08:00:00.000Z');
    const events: CanonicalEvent[] = [b.sessionStarted(root)];
    for (let t = 0; t < turns; t++) {
      events.push(b.turnStarted(text(t, 5_000)));
      for (let i = 0; i < 20; i++) {
        const file = `${root}/src/part${(t * 20 + i) % files}/index.ts`;
        events.push(...b.edit(`e${t}-${i}`, file, 3, 1));
        const command = `npx vitest run src/part${t}/case${i}.test.ts`;
        events.push(...b.command(`c${t}-${i}`, command, ' Tests  1 passed (1)', { exitCode: 0 }));
      }
      events.push(b.turnEnded(text(t, 8_000)));
    }
    return events;
  }
  function put(id: string, events: CanonicalEvent[]): void {
    const coordinator = daemon.registry.get(id);
    for (let i = 0; i < events.length; i += 500) coordinator.ingest(events.slice(i, i + 500));
    coordinator.flush();
  }

  /*
   * The time of the processor and not of the clock, and the least of several: on a busy machine
   * the others hold how long this program had to wait. The bound is a ratio, so the machine
   * cancels out. Work that grows with the square of the runs comes out at 4.
   */
  it('costs at most 2.5 times as much for twice the runs', () => {
    const [half, whole] = ['claude-code:half', 'claude-code:whole'];
    put(half, work(half, 20));
    put(whole, work(whole, 40));
    const costOf = (id: string) => {
      const pages = new SessionPages(daemon.registry);
      const before = process.cpuUsage();
      const page = pages.page(id);
      const { user, system } = process.cpuUsage(before);
      pages.close();
      expect(page?.facts.runs).toHaveLength(40);
      return user + system;
    };
    const costs = { half: [] as number[], whole: [] as number[] };
    for (let i = 0; i < 15; i++) {
      costs.half.push(costOf(half));
      costs.whole.push(costOf(whole));
    }
    const least = { half: Math.min(...costs.half), whole: Math.min(...costs.whole) };
    process.stdout.write(`page ${JSON.stringify(least)} us\n`);
    expect(least.whole / least.half).toBeLessThanOrEqual(2.5);
  }, 120_000);

  it('stays below 256 KB and its row below 1.5 KB, with all that can stand in them', async () => {
    const { registry } = daemon;
    const id = 'claude-code:full';
    const root = '/repo/full';
    put(id, work(id, 60, 1_200, root));
    const { state } = registry.readSession(id) ?? {};
    if (!state) throw new Error('no session');
    for (const turn of state.turns)
      registry.pages.writeAnswer(id, {
        turnId: turn.id,
        seq: 1,
        at: turn.startedAt,
        seconds: 40,
        program: 'claude',
        text: text(1, 8_000),
        rules: 1,
      });
    for (let n = 0; n < 45; n++) {
      const other = `claude-code:other-${n}`;
      const b = new EventBuilder(other, `2026-08-17T08:${10 + n}:00.000Z`);
      const events = [b.sessionStarted(root), b.turnStarted('Work beside it')];
      for (let i = 0; i < 30; i++)
        events.push(...b.edit(`x${i}`, `${root}/src/part${i}/index.ts`, 1, 1));
      put(other, [...events, b.turnEnded('Done.')]);
    }
    const pages = new SessionPages(registry);
    pages.page(id);
    await pages.settled();
    const page = pages.page(id);
    pages.close();
    if (!page) throw new Error('no page');
    expect(page.facts.uncompared).toBe(5);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(256 * 1024);
    expect(Buffer.byteLength(storedRow(page, 1).json)).toBeLessThanOrEqual(1_536);
    expect([page.turns.length, page.requests]).toEqual([20, 60]);
    expect(page.files.list.length + page.files.more).toBe(1_200);
    expect(page.facts.runs.length + page.facts.more).toBe(1_200);
  }, 120_000);
});

describe('the list with 1,000 sessions', () => {
  const NOW = Date.parse('2026-08-17T08:00:00.000Z');
  const lists: Array<{ store: SqliteStore; registry: SessionRegistry }> = [];
  afterAll(() => {
    for (const { store, registry } of lists) {
      registry.close();
      store.close();
    }
  });

  /** As the program finds them at its start: in the store with their rows, and none in memory. */
  function listOf(count: number) {
    const store = new SqliteStore(join(tmp, `list-${count}.db`));
    const registry = new SessionRegistry(store, { now: () => NOW });
    lists.push({ store, registry });
    const b = new EventBuilder('claude-code:row', '2026-08-16T08:00:00.000Z');
    registry.ingest('claude-code:row', [
      b.sessionStarted('/repo/perf'),
      b.turnStarted('Add the discount'),
      ...b.edit('e', '/repo/perf/src/pay.ts', 3, 1),
      ...b.command('c', 'npx vitest run', ' Tests  12 passed (12)', { exitCode: 0 }),
      b.turnEnded('Done.'),
    ]);
    const pages = new SessionPages(registry, { now: () => NOW });
    const page = pages.page('claude-code:row');
    const summary = registry.summaryOf('claude-code:row');
    pages.close();
    if (!page || !summary) throw new Error('no session');
    const row = storedRow(page, summary.latestSeq);
    registry.forget('claude-code:row');
    store.transaction(() => {
      for (let n = 0; n < count; n++) {
        const id = `claude-code:${n}`;
        store.upsertSession({
          ...summary,
          id,
          providerSessionId: `${n}`,
          lastEventAt: new Date(NOW - (n + 1) * 60_000).toISOString(),
        } as SessionSummary);
        registry.pages.writeRow(id, row);
      }
    });
    return { store, registry };
  }
  const ask = (registry: SessionRegistry) =>
    new PageRoutes(registry, () => NOW).answer(
      'GET',
      new URL('http://127.0.0.1/api/sessions/rows'),
    ) as { body: SessionLines };

  // Work that grows with the square of the sessions comes out at 16.
  it('opens none of them, and costs at most 6 times as much as with 250', () => {
    const [quarter, whole] = [listOf(250), listOf(1_000)];
    const opened = [
      vi.spyOn(whole.store, 'eventsAfter'),
      vi.spyOn(whole.registry, 'get'),
      vi.spyOn(whole.registry, 'readSession'),
    ];
    const { ids, sessions } = ask(whole.registry).body;
    expect([ids.length, sessions.filter((one) => one.row).length]).toEqual([1_000, 1_000]);
    for (const reading of opened) expect(reading).not.toHaveBeenCalled();

    const costs = { quarter: [] as number[], whole: [] as number[] };
    for (let i = 0; i < 15; i++)
      for (const [name, { registry }] of Object.entries({ quarter, whole })) {
        const before = process.cpuUsage();
        ask(registry);
        const { user, system } = process.cpuUsage(before);
        costs[name as keyof typeof costs].push(user + system);
      }
    const least = { quarter: Math.min(...costs.quarter), whole: Math.min(...costs.whole) };
    process.stdout.write(`list ${JSON.stringify(least)} us\n`);
    expect(least.whole / least.quarter).toBeLessThanOrEqual(6);
  }, 120_000);
});
