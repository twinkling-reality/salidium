import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONSUMER_TOKEN_PATTERN,
  ExecutionBriefDocumentSchema,
  parseExecutionBrief,
} from '@salidium/consumer-contract';
import { applyEvent, createInitialState, type RunState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import type { SessionSummary } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../logging/logger.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import {
  ConsumerCredentialVerifier,
  createConsumerCredential,
  TOKEN_PATTERN,
} from './credentials.ts';
import { consumerDiscovery } from './discovery.ts';
import { createConsumerRoutes } from './routes.ts';
import {
  CONSUMER_CANARIES,
  CONSUMER_JSON_SECRET,
  CONSUMER_SECRET,
  consumerScenario,
  SCENARIO_CLOCK,
  SCENARIO_SESSIONS,
} from './scenario.ts';

function buildFixtureSession(at: number): { state: RunState; summary: SessionSummary } {
  const sessionId = 'claude-code:sess-brief-42';
  const startedAt = '2026-11-07T18:00:00.000Z';
  const b = new EventBuilder(sessionId, startedAt);
  const state = createInitialState({
    sessionId,
    provider: 'claude-code',
    providerSessionId: 'sess-brief-42',
    cwd: '/Users/test/repo',
  });
  const events = [
    b.sessionStarted('/Users/test/repo', 'claude-opus-5'),
    b.turnStarted('Verify consumer brief endpoint'),
    ...b.edit('c1', '/Users/test/repo/src/index.ts', 12, 3),
    ...b.command('c2', 'pnpm vitest run', 'Tests  4 passed (4)', { exitCode: 0 }),
    b.turnEnded('Verified the brief endpoint.'),
    b.sessionEnded(),
  ];
  for (const event of events) applyEvent(state, event);
  state.title = 'Verify consumer brief endpoint';

  const summary: SessionSummary = {
    ...summarizeSession(state, at),
    title: 'Verify consumer brief endpoint',
    titleSource: 'provider',
    status: 'ended',
  };

  return { state, summary };
}

describe('Consumer v1.2 credentials (salc_ and salidium_consumer_) and brief routes', () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'salidium-consumer-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('verifies both salidium_consumer_ and salc_ tokens against CONSUMER_TOKEN_PATTERN and serves validated v1.2 execution briefs', async () => {
    const home = makeTempDir();
    const std = createConsumerCredential(home, 'standard-tool');
    const short = createConsumerCredential(home, 'short-tool', { prefix: 'salc' });

    expect(std.token).toMatch(TOKEN_PATTERN);
    expect(short.token).toMatch(TOKEN_PATTERN);
    expect(std.token).toMatch(CONSUMER_TOKEN_PATTERN);
    expect(short.token).toMatch(CONSUMER_TOKEN_PATTERN);
    expect(std.token.startsWith('salidium_consumer_')).toBe(true);
    expect(short.token.startsWith('salc_')).toBe(true);

    const verifier = new ConsumerCredentialVerifier(home);
    expect(verifier.verify(std.token)?.id).toBe(std.credential.id);
    expect(verifier.verify(short.token)?.id).toBe(short.credential.id);

    // Also accepts a salc_ presentation of an existing credential's id + secret
    const stdSuffix = std.token.slice('salidium_consumer_'.length);
    expect(verifier.verify(`salc_${stdSuffix}`)?.id).toBe(std.credential.id);

    const clock = Date.parse('2026-11-07T18:10:00.000Z');
    const { state, summary } = buildFixtureSession(clock);
    const registry = {
      listSessions: () => [summary],
      summaryOf: (id: string) => (id === summary.id ? summary : undefined),
      readSession: (id: string) => (id === summary.id ? { state, summary } : undefined),
      subscribeSummaries: () => () => {},
      subscribeRemovals: () => () => {},
    } as unknown as SessionRegistry;

    let port = 47822;
    const routes = createConsumerRoutes({
      registry,
      credentials: verifier,
      discovery: () =>
        consumerDiscovery({
          port,
          providers: ['claude-code'],
          experimental: [],
          pid: process.pid,
          instanceId: '0123456789abcdef0123456789abcdef',
          startedAt: '2026-11-07T18:00:00.000Z',
          version: '0.1.0',
          now: clock,
        }),
      now: () => clock,
      log: createLogger('silent'),
    });

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void routes.handle(req, res, url);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });

    try {
      const baseUrl = `http://127.0.0.1:${port}`;

      const res1 = await fetch(
        `${baseUrl}/consumer/v1/executions/claude-code/sess-brief-42/brief?delta=last-pass&query=files:*.ts&steer=true`,
        {
          headers: { Authorization: `Bearer ${short.token}` },
        },
      );
      expect(res1.status).toBe(200);
      const rawDoc1 = await res1.json();
      const doc1 = parseExecutionBrief(rawDoc1);
      expect(ExecutionBriefDocumentSchema.parse(rawDoc1)).toEqual(rawDoc1);
      expect(doc1.format).toBe('salidium.execution-brief');
      expect(doc1.contract).toEqual({ name: 'salidium.consumer', major: 1, minor: 2 });
      expect(doc1.execution).toEqual({
        executionId: 'claude-code:sess-brief-42',
        provider: 'claude-code',
        sessionId: 'sess-brief-42',
        status: 'ended',
      });
      expect(doc1.brief).toBeDefined();
      expect(doc1.grounding).toBeDefined();
      expect(doc1.delta).not.toBeNull();
      expect(doc1.viewMatch).not.toBeNull();
      expect(doc1.steeringBrief).not.toBeNull();

      const res2 = await fetch(
        `${baseUrl}/consumer/v1/sessions/${encodeURIComponent(summary.id)}/brief?delta=baseline`,
        {
          headers: { Authorization: `Bearer ${std.token}` },
        },
      );
      expect(res2.status).toBe(200);
      const doc2 = parseExecutionBrief(await res2.json());
      expect(doc2.format).toBe('salidium.execution-brief');
      expect(doc2.contract).toEqual({ name: 'salidium.consumer', major: 1, minor: 2 });
      expect(doc2.delta?.newlyPassingChecks[0]?.command).toBe('test (vitest)');
      expect(doc2.delta?.newlyPassingChecks[0]?.failureExcerpt).toBeUndefined();
    } finally {
      routes.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('redacts secrets and strips raw command lines, failure output, prompts, and subagent briefs on /consumer/v1/.../brief', async () => {
    const home = makeTempDir();
    const { token } = createConsumerCredential(home, 'canary-auditor', { prefix: 'salc' });
    const verifier = new ConsumerCredentialVerifier(home);

    const sessionsById = new Map<string, { state: RunState; summary: SessionSummary }>();
    for (const item of consumerScenario()) {
      const [provider, providerSessionId] = item.sessionId.split(':') as [
        'claude-code' | 'codex',
        string,
      ];
      const state = createInitialState({
        sessionId: item.sessionId,
        provider,
        providerSessionId,
        cwd: '/Users/dev/acme/checkout',
      });
      let seq = 0;
      for (const ev of item.events) {
        applyEvent(state, { ...ev, seq: seq++ } as never);
      }
      const summary = summarizeSession(state, SCENARIO_CLOCK);
      sessionsById.set(item.sessionId, { state, summary });
    }

    const registry = {
      listSessions: () => [...sessionsById.values()].map((s) => s.summary),
      summaryOf: (id: string) => sessionsById.get(id)?.summary,
      readSession: (id: string) => sessionsById.get(id),
      subscribeSummaries: () => () => {},
      subscribeRemovals: () => () => {},
    } as unknown as SessionRegistry;

    let port = 47822;
    const routes = createConsumerRoutes({
      registry,
      credentials: verifier,
      discovery: () =>
        consumerDiscovery({
          port,
          providers: ['claude-code', 'codex'],
          experimental: [],
          pid: process.pid,
          instanceId: 'abcdef0123456789abcdef0123456789',
          startedAt: '2026-09-20T16:00:00.000Z',
          version: '0.1.0',
          now: SCENARIO_CLOCK,
        }),
      now: () => SCENARIO_CLOCK,
      log: createLogger('silent'),
    });

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      void routes.handle(req, res, url);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });

    try {
      const baseUrl = `http://127.0.0.1:${port}`;
      const targets = [
        SCENARIO_SESSIONS.verified,
        SCENARIO_SESSIONS.failing,
        SCENARIO_SESSIONS.working,
      ];

      for (const target of targets) {
        const res = await fetch(
          `${baseUrl}/consumer/v1/executions/${target.provider}/${target.sessionId}/brief?delta=baseline&steer=verify-first:src/images/resolveUrl.ts`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        expect(res.status).toBe(200);
        const rawText = await res.text();
        for (const canary of Object.values(CONSUMER_CANARIES)) {
          expect(rawText).not.toContain(canary);
        }
        expect(rawText).not.toContain(CONSUMER_SECRET);
        expect(rawText).not.toContain(CONSUMER_JSON_SECRET);

        const parsed = parseExecutionBrief(rawText);
        expect(parsed.format).toBe('salidium.execution-brief');
        for (const row of [
          ...(parsed.delta?.regressedChecks ?? []),
          ...(parsed.delta?.newlyPassingChecks ?? []),
        ]) {
          expect(row.failureExcerpt).toBeUndefined();
          expect(row.command).toMatch(
            /^(?:test|typecheck|lint|build|design|other)(?: \([^)]+\))?$/,
          );
        }
        for (const methodEntry of parsed.brief.move3Verification?.methods ?? []) {
          if (methodEntry.command !== undefined) {
            expect(methodEntry.command).toMatch(
              /^(?:test|typecheck|lint|build|design|other)(?: \([^)]+\))?$/,
            );
          }
        }
      }

      // Stale working session (> 15 minutes silent) transitions cleanly to 'idle'
      const staleClockRoutes = createConsumerRoutes({
        registry,
        credentials: verifier,
        discovery: () =>
          consumerDiscovery({
            port,
            providers: ['claude-code'],
            experimental: [],
            pid: process.pid,
            instanceId: 'abcdef0123456789abcdef0123456789',
            startedAt: '2026-09-20T16:00:00.000Z',
            version: '0.1.0',
            now: SCENARIO_CLOCK + 30 * 60_000,
          }),
        now: () => SCENARIO_CLOCK + 30 * 60_000,
        log: createLogger('silent'),
      });
      const staleServer = createServer((req, res) => {
        void staleClockRoutes.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'));
      });
      await new Promise<void>((r) => staleServer.listen(0, '127.0.0.1', () => r()));
      try {
        const stalePort = (staleServer.address() as AddressInfo).port;
        const staleRes = await fetch(
          `http://127.0.0.1:${stalePort}/consumer/v1/executions/${SCENARIO_SESSIONS.working.provider}/${SCENARIO_SESSIONS.working.sessionId}/brief`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        expect(staleRes.status).toBe(200);
        const staleDoc = parseExecutionBrief(await staleRes.json());
        expect(staleDoc.execution.status).toBe('idle');
      } finally {
        staleClockRoutes.close();
        await new Promise<void>((r) => staleServer.close(() => r()));
      }
    } finally {
      routes.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
