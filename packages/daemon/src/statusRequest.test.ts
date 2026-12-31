import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvent, createInitialState, REDUCER_VERSION, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type { OperationsOverview } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from './daemon.ts';
import { createLogger } from './logging/logger.ts';
import { RecentChecks } from './sessions/recentChecks.ts';
import { SessionRegistry } from './sessions/sessionRegistry.ts';
import { createSqliteStore } from './storage/sqliteStore.ts';

const roots: string[] = [];
const daemons: DaemonHandle[] = [];
const closing: Array<() => void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of closing.splice(0)) close();
  for (const daemon of daemons.splice(0)) await daemon.stop();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A home with stored sessions, each with one design check, read last by the given reducer. */
function homeWith(sessions: number, reducerVersion: string): string {
  const root = mkdtempSync(join(tmpdir(), 'salidium-status-'));
  roots.push(root);
  const home = join(root, 'salidium');
  mkdirSync(home, { mode: 0o700 });
  const store = createSqliteStore(join(home, 'salidium.db'));
  for (let i = 0; i < sessions; i++) {
    const id = `claude-code:s${i}`;
    const at = new Date(Date.now() - (i + 1) * 60 * 60_000).toISOString();
    const b = new EventBuilder(id, at);
    const events = [
      b.sessionStarted('/repo/app'),
      b.turnStarted('Check the design'),
      b.toolCalled('d1', 'mcp__palate__check_design', {
        kind: 'mcp',
        server: 'palate',
        tool: 'check_design',
      }),
      b.toolCompleted('d1', 'mcp__palate__check_design', {
        kind: 'generic',
        excerpt: '{"passed": true}',
      }),
      b.turnEnded('Done.'),
    ];
    store.insertEvents(events);
    const state = createInitialState({
      sessionId: id,
      provider: 'claude-code',
      providerSessionId: `s${i}`,
      cwd: '/repo/app',
    });
    for (const event of events) applyEvent(state, event);
    expect(state.verifications.filter((v) => v.method === 'design')).toHaveLength(1);
    store.upsertSession(summarizeSession(state, Date.parse(at)));
    store.saveCheckpoint(id, state.latestSeq, reducerVersion, state);
  }
  store.close();
  return root;
}

async function daemonOn(root: string): Promise<DaemonHandle> {
  const daemon = await startDaemon({
    home: join(root, 'salidium'),
    userHome: join(root, 'home'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 0,
    historyWarmup: false,
    logLevel: 'silent',
  });
  daemons.push(daemon);
  return daemon;
}

async function overviewOf(daemon: DaemonHandle): Promise<OperationsOverview> {
  const answer = await fetch(`http://127.0.0.1:${daemon.port}/api/operations`, {
    headers: { Authorization: `Bearer ${daemon.token}` },
  });
  expect(answer.status).toBe(200);
  return (await answer.json()) as OperationsOverview;
}

describe('the status request', () => {
  it('reads no session that an update left to be read again', async () => {
    const daemon = await daemonOn(homeWith(3, '1.0.0-old'));
    const reads = vi.spyOn(SessionRegistry.prototype, 'readSession');
    const overview = await overviewOf(daemon);
    expect(reads).not.toHaveBeenCalled();
    // Nobody has counted yet, and that is not the same as none.
    expect(overview.triad?.palate.designChecksCount).toBeNull();
    expect(overview.triad?.noru?.visualCapturesCount).toBeUndefined();
  });

  it('answers before it has counted, and counts one session at a time behind the answer', async () => {
    const daemon = await daemonOn(homeWith(3, REDUCER_VERSION));
    const reads = vi.spyOn(SessionRegistry.prototype, 'readSession');
    expect((await overviewOf(daemon)).triad?.palate.designChecksCount).toBeNull();
    await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(3), 5_000);
  });
});

describe('the counts of recorded checks', () => {
  function checksOn(root: string, isPaused?: () => boolean) {
    const store = createSqliteStore(join(root, 'salidium', 'salidium.db'));
    const registry = new SessionRegistry(store);
    const log = createLogger('silent');
    const checks = new RecentChecks({ registry, store, log, ...(isPaused ? { isPaused } : {}) });
    closing.push(() => {
      checks.close();
      registry.close();
      store.close();
    });
    return { store, registry, checks };
  }

  it('reads a session once, and again only when it went on', async () => {
    const { store, registry, checks } = checksOn(homeWith(3, REDUCER_VERSION));
    const reads = vi.spyOn(registry, 'readSession');
    expect(checks.counts()).toBeUndefined();
    await vi.waitFor(
      () => expect(checks.counts()).toEqual({ designChecks: 3, visualCaptures: 0 }),
      {
        timeout: 5_000,
      },
    );
    for (let i = 0; i < 5; i++) checks.counts();
    expect(reads).toHaveBeenCalledTimes(3);

    const later = new EventBuilder('claude-code:s1', new Date().toISOString());
    const one = later.raw({
      id: 'late',
      kind: 'agent.message',
      text: 'One more thing.',
      phase: 'commentary',
    });
    store.insertEvents([{ ...one, seq: store.latestSeq('claude-code:s1') + 1 }]);
    expect(checks.counts()).toBeUndefined();
    await vi.waitFor(() => expect(checks.counts()?.designChecks).toBe(3), { timeout: 5_000 });
    expect(reads).toHaveBeenCalledTimes(4);
  });

  it('counts a session in memory without reading it, and remembers it', () => {
    const { registry, checks } = checksOn(homeWith(2, REDUCER_VERSION));
    registry.get('claude-code:s0', { cwd: '/repo/app' });
    registry.get('claude-code:s1', { cwd: '/repo/app' });
    const reads = vi.spyOn(registry, 'readSession');
    expect(checks.counts()).toEqual({ designChecks: 2, visualCaptures: 0 });
    registry.release('claude-code:s1');
    expect(checks.counts()).toEqual({ designChecks: 2, visualCaptures: 0 });
    expect(reads).not.toHaveBeenCalled();
  });

  it('reads nothing during maintenance', async () => {
    const { registry, checks } = checksOn(homeWith(2, REDUCER_VERSION), () => true);
    const reads = vi.spyOn(registry, 'readSession');
    expect(checks.counts()).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads).not.toHaveBeenCalled();
  });
});
