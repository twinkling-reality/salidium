import { mkdtempSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonInfo, SessionAskResponse, SessionSummary } from '@salidium/protocol';
import { SessionAskResponseSchema } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompanionCredentialVerifier } from '../companion/credentials.ts';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { createHttpServer } from './httpServer.ts';

const OWNER_TOKEN = 'owner-secret-token';
const COMPANION_TOKEN = 'salv_companion_readonly_token';

let dir: string;
let store: SqliteStore;
let registry: SessionRegistry;
let server: Server;
let base: string;
let nextOutcome:
  | { status: 'generated'; answer: SessionAskResponse }
  | {
      status:
        | 'not-found'
        | 'disabled'
        | 'hosted-refused'
        | 'unavailable'
        | 'busy'
        | 'timeout'
        | 'failed';
    };

function makeSummary(id: string): SessionSummary {
  return {
    id,
    provider: 'claude-code',
    providerSessionId: id,
    cwd: '/repo',
    title: 'Fix auth token expiry',
    status: 'ended',
    startedAt: '2026-12-20T12:00:00.000Z',
    lastEventAt: '2026-12-20T12:05:00.000Z',
    latestSeq: 5,
    counts: {
      turns: 1,
      toolCalls: 2,
      filesChanged: 1,
      linesAdded: 10,
      linesRemoved: 2,
      reviewOpen: 0,
      remaining: 0,
    },
  } as unknown as SessionSummary;
}

const VALID_ANSWER: SessionAskResponse = {
  question: 'Why did vitest fail?',
  answer: 'Vitest failed on token expiry checks in auth.ts.',
  confidence: 'supported',
  evidencePoints: [
    { statement: 'auth.ts was modified and vitest exited non-zero.', citationIds: ['E1'] },
  ],
  citations: [
    {
      id: 'E1',
      kind: 'check',
      label: 'vitest run',
      detail: 'test fail',
      ref: 'c1',
      epistemic: 'observed',
    },
  ],
  gaps: [],
  suggestedFollowUpForAgent: 'Fix the expiry assertion in src/auth.ts and re-run vitest.',
  epistemic: 'explained',
  model: 'claude-haiku-4-5-20251001',
  backend: 'claude',
  basedOnSeq: 5,
  generatedAt: '2026-12-20T12:06:00.000Z',
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'salidium-ask-route-'));
  store = new SqliteStore(join(dir, 'test.db'));
  store.upsertSession(makeSummary('s1'));
  registry = new SessionRegistry(store);
  nextOutcome = { status: 'generated', answer: VALID_ANSWER };

  const companionAuth = {
    verify: (raw: string) => raw === COMPANION_TOKEN,
  } as unknown as CompanionCredentialVerifier;

  server = createHttpServer({
    registry,
    hooks: { handle: () => 0 } as unknown as HookIngress,
    token: OWNER_TOKEN,
    companionAuth,
    port: () => (server.address() as AddressInfo).port,
    info: () => ({}) as unknown as DaemonInfo,
    settings: {
      explainer: () => ({}) as never,
      setExplainerSettings: () => ({}) as never,
      personalization: () => ({}) as never,
      setPersonalization: () => ({}) as never,
      deletePersonalization: () => ({}) as never,
      personalize: async () => ({ status: 'unavailable' }),
      askSession: async (sessionId) => {
        if (sessionId !== 's1') return { status: 'not-found' };
        return nextOutcome;
      },
    },
    log: { info: () => {}, warn: () => {}, debug: () => {} },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  registry.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('POST /api/sessions/:id/ask', () => {
  it('enforces owner authentication and blocks companion-readonly credentials', async () => {
    const unauth = await fetch(`${base}/api/sessions/s1/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Why did tests fail?' }),
    });
    expect(unauth.status).toBe(401);

    const companion = await fetch(`${base}/api/sessions/s1/ask`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${COMPANION_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ question: 'Why did tests fail?' }),
    });
    expect(companion.status).toBe(403);
  });

  it('validates request payloads and returns structured errors for Local only, busy, and timeout', async () => {
    const bad = await fetch(`${base}/api/sessions/s1/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'x' }),
    });
    expect(bad.status).toBe(400);

    nextOutcome = { status: 'disabled' };
    const localOnly = await fetch(`${base}/api/sessions/s1/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Why did vitest fail?' }),
    });
    expect(localOnly.status).toBe(409);
    expect(await localOnly.json()).toMatchObject({ code: 'local-only' });

    nextOutcome = { status: 'busy' };
    const busy = await fetch(`${base}/api/sessions/s1/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Why did vitest fail?' }),
    });
    expect(busy.status).toBe(429);
    expect(await busy.json()).toMatchObject({ code: 'busy' });

    nextOutcome = { status: 'timeout' };
    const timeout = await fetch(`${base}/api/sessions/s1/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Why did vitest fail?' }),
    });
    expect(timeout.status).toBe(504);
    expect(await timeout.json()).toMatchObject({ code: 'timeout' });
  });

  it('returns a validated SessionAskResponse on success', async () => {
    nextOutcome = { status: 'generated', answer: VALID_ANSWER };
    const ok = await fetch(`${base}/api/sessions/s1/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'Why did vitest fail?' }),
    });
    expect(ok.status).toBe(200);
    const parsed = SessionAskResponseSchema.parse(await ok.json());
    expect(parsed.citations).toHaveLength(1);
    expect(parsed.epistemic).toBe('explained');
  });
});
