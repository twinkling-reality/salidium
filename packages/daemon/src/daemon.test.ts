import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildSyntheticTranscript } from '@salidium/adapter-claude-code/testing';
import type {
  EffectiveOperationalConfig,
  LocalAlert,
  OperationsOverview,
  QueueInspection,
  SessionSnapshot,
  SessionSummary,
} from '@salidium/protocol';
import {
  EffectiveOperationalConfigSchema,
  OperationsOverviewSchema,
  QueueInspectionSchema,
} from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from './daemon.ts';
import {
  configurationStamp,
  createFileOperationalConfigBackend,
  readOperationalConfig,
  reconcileRetention,
  updateOperationalConfig,
} from './operations/configuration.ts';
import { SqliteStore } from './storage/sqliteStore.ts';

const tmp = mkdtempSync(join(tmpdir(), 'salidium-test-'));
const userHome = join(tmp, 'home');
const salidiumHome = join(tmp, 'salidium');
const { sessionId: pid, lines } = buildSyntheticTranscript({ cwd: join(userHome, 'repo') });
const projectDir = join(userHome, '.claude', 'projects', '-home-repo');
const transcriptPath = join(projectDir, `${pid}.jsonl`);
let daemon: DaemonHandle;

async function api<T>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${daemon.token}`,
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting');
    await sleep(50);
  }
}

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeAll(async () => {
  mkdirSync(projectDir, { recursive: true });
  // Write the transcript except the last few records; the rest is appended live later.
  writeFileSync(transcriptPath, `${lines.slice(0, 12).join('\n')}\n`);
  daemon = await startDaemon({
    home: salidiumHome,
    userHome,
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 30,
    logLevel: 'silent',
  });
});

afterAll(async () => {
  await daemon.stop();
  rmSync(tmp, { recursive: true, force: true });
});

describe('daemon', () => {
  it('cleans up the listener and store when post-listen startup fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-startup-cleanup-'));
    const home = join(root, 'salidium');
    mkdirSync(join(home, 'spool'), { recursive: true });
    writeFileSync(join(home, 'spool', 'pending'), 'blocks the pending directory');
    const port = await availablePort();
    await expect(
      startDaemon({
        home,
        userHome: join(root, 'providers'),
        port,
        providers: [],
        historyDays: 0,
        gitEnrichment: false,
        logLevel: 'silent',
      }),
    ).rejects.toThrow();
    expect(existsSync(join(home, 'daemon.json'))).toBe(false);

    rmSync(join(home, 'spool', 'pending'));
    const recovered = await startDaemon({
      home,
      userHome: join(root, 'providers'),
      port,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    await recovered.stop();
    rmSync(root, { recursive: true, force: true });
  });

  it('routes alert transitions to the configured sink when native notifications are enabled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-notification-daemon-'));
    const home = join(root, 'salidium');
    const pending = join(home, 'spool', 'pending');
    mkdirSync(pending, { recursive: true });
    // No provider is enabled, so this envelope is retained unread and waits. A quarantined file
    // would not do: it is kept as evidence, not as work, and holds no queue age.
    const waiting = join(pending, 'claude-code_visual.ready.json');
    writeFileSync(waiting, 'metadata-only test fixture');
    const old = new Date(Date.now() - 2 * 60_000);
    utimesSync(waiting, old, old);
    updateOperationalConfig(home, {
      alerts: { nativeNotifications: true, queueAgeMinutes: 1 },
    });
    const received: LocalAlert[] = [];
    const controlled = await startDaemon({
      home,
      userHome: join(root, 'providers'),
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
      alertSink: { publish: (alert) => void received.push(structuredClone(alert)) },
    });
    try {
      await waitFor(async () => received.find((alert) => alert.kind === 'queue-age'));
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ kind: 'queue-age', state: 'active' });
    } finally {
      await controlled.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reschedules health sampling and evaluates changed alert thresholds immediately', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-live-health-config-'));
    const home = join(root, 'salidium');
    const pending = join(home, 'spool', 'pending');
    mkdirSync(pending, { recursive: true });
    const queued = join(pending, 'claude-code_visual.ready.json');
    writeFileSync(queued, 'metadata-only test fixture');
    const old = new Date(Date.now() - 2 * 60_000);
    utimesSync(queued, old, old);
    updateOperationalConfig(home, {
      health: { sampleIntervalSeconds: 300 },
      alerts: { nativeNotifications: true, queueAgeMinutes: 10 },
    });
    const received: LocalAlert[] = [];
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    const controlled = await startDaemon({
      home,
      userHome: join(root, 'providers'),
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
      alertSink: { publish: (alert) => void received.push(structuredClone(alert)) },
    });
    try {
      const oldSchedule = setTimeoutSpy.mock.calls.findIndex((call) => call[1] === 300_000);
      expect(oldSchedule).toBeGreaterThanOrEqual(0);
      const oldTimer = setTimeoutSpy.mock.results[oldSchedule]?.value;

      const current = (
        await fetch(`http://127.0.0.1:${controlled.port}/api/operations`, {
          headers: { Authorization: `Bearer ${controlled.token}` },
        })
      ).json() as Promise<OperationsOverview>;
      const revision = (await current).config.revision;
      const changed = await fetch(`http://127.0.0.1:${controlled.port}/api/operations/config`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${controlled.token}`,
          'Content-Type': 'application/json',
          'If-Match': String(revision),
        },
        body: JSON.stringify({
          health: { sampleIntervalSeconds: 5 },
          alerts: { queueAgeMinutes: 1 },
        }),
      });

      expect(changed.status).toBe(200);
      expect(clearTimeoutSpy).toHaveBeenCalledWith(oldTimer);
      expect(setTimeoutSpy.mock.calls.some((call) => call[1] === 5_000)).toBe(true);
      await waitFor(async () => received.find((alert) => alert.kind === 'queue-age'));
      expect(received).toHaveLength(1);
    } finally {
      await controlled.stop();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('serves the versioned operations contract and applies configuration optimistically', async () => {
    const overviewResponse = await api<OperationsOverview>('/api/operations');
    expect(overviewResponse.status).toBe(200);
    const overview = OperationsOverviewSchema.parse(overviewResponse.body);
    expect(overview.contractVersion).toBe(1);
    expect(overview.health.queue.availability).toBe('exact');
    expect(overview.health.store.availability).toBe('exact');

    const changedResponse = await api<EffectiveOperationalConfig>('/api/operations/config', {
      method: 'PUT',
      headers: { 'If-Match': String(overview.config.revision) },
      body: JSON.stringify({ ui: { operationsDetail: 'expanded' } }),
    });
    expect(changedResponse.status).toBe(200);
    const changed = EffectiveOperationalConfigSchema.parse(changedResponse.body);
    expect(changed.revision).toBe(overview.config.revision + 1);
    expect(changed.values.ui.operationsDetail).toMatchObject({
      value: 'expanded',
      source: 'stored',
    });

    const stale = await api<{ error: string }>('/api/operations/config', {
      method: 'PUT',
      headers: { 'If-Match': String(overview.config.revision) },
      body: JSON.stringify({ ui: { operationsDetail: 'summary' } }),
    });
    expect(stale).toEqual({ status: 409, body: { error: 'configuration changed' } });

    const restoredResponse = await api<EffectiveOperationalConfig>(
      '/api/operations/config?key=ui.operationsDetail',
      { method: 'DELETE', headers: { 'If-Match': String(changed.revision) } },
    );
    expect(restoredResponse.status).toBe(200);
    const restored = EffectiveOperationalConfigSchema.parse(restoredResponse.body);
    expect(restored.values.ui.operationsDetail).toMatchObject({
      value: 'summary',
      source: 'default',
    });

    const queueResponse = await api<QueueInspection>('/api/operations/queue?limit=0');
    expect(queueResponse.status).toBe(200);
    const queue = QueueInspectionSchema.parse(queueResponse.body);
    expect(queue.entries).toEqual([]);
    expect(queue.entriesTruncated).toBe(queue.totalFiles !== 0);
  });

  it('pauses and resumes both collection paths through the authenticated control', async () => {
    const home = join(tmp, 'collection-control');
    const controlled = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    try {
      const headers = {
        Authorization: `Bearer ${controlled.token}`,
        'Content-Type': 'application/json',
      };
      const paused = await fetch(`http://127.0.0.1:${controlled.port}/api/collection`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ action: 'pause', reason: 'manual' }),
      });
      expect(paused.status).toBe(200);
      expect(await paused.json()).toMatchObject({ state: 'paused', pause: { reason: 'manual' } });
      expect(existsSync(join(home, 'hooks-paused'))).toBe(true);
      const hook = await fetch(`http://127.0.0.1:${controlled.port}/hooks/claude-code`, {
        method: 'POST',
        headers,
        body: '{}',
      });
      expect(hook.status).toBe(204);
      expect(hook.headers.get('x-salidium-accepted')).toBe('0');

      const resumed = await fetch(`http://127.0.0.1:${controlled.port}/api/collection`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ action: 'resume' }),
      });
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toMatchObject({
        state: 'active',
        pause: null,
        gaps: { recovered: [{ reason: 'collection-paused', exactCount: null }] },
      });
      expect(existsSync(join(home, 'hooks-paused'))).toBe(false);
    } finally {
      await controlled.stop();
    }
  });

  it('does not create a retention sweep under the default Forever policy', async () => {
    const home = join(tmp, 'retention-forever');
    const seeded = new SqliteStore(join(home, 'salidium.db'));
    seeded.upsertSession({
      id: 'codex:kept-by-default',
      provider: 'codex',
      providerSessionId: 'kept-by-default',
      cwd: '/repo',
      status: 'ended',
      startedAt: '2020-01-01T00:00:00.000Z',
      lastEventAt: '2020-01-01T00:00:00.000Z',
      endedAt: '2020-01-01T00:00:00.000Z',
      latestSeq: 0,
      counts: {
        turns: 0,
        toolCalls: 0,
        filesChanged: 0,
        linesAdded: 0,
        linesRemoved: 0,
        reviewOpen: 0,
        remaining: 0,
      },
    });
    seeded.close();
    const retained = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
      retentionSweepIntervalMs: 10,
    });
    try {
      await sleep(60);
      expect(retained.registry.listSessions().map((session) => session.id)).toContain(
        'codex:kept-by-default',
      );
    } finally {
      await retained.stop();
    }
  });

  it('applies an opted-in retention policy after startup discovery', async () => {
    const home = join(tmp, 'retention-startup');
    mkdirSync(home, { recursive: true });
    const db = join(home, 'salidium.db');
    const expired = 'codex:expired-at-start';
    const seeded = new SqliteStore(db);
    seeded.upsertSession({
      id: expired,
      provider: 'codex',
      providerSessionId: 'expired-at-start',
      cwd: '/repo',
      status: 'ended',
      startedAt: '2020-01-01T00:00:00.000Z',
      lastEventAt: '2020-01-01T00:00:00.000Z',
      endedAt: '2020-01-01T00:00:00.000Z',
      latestSeq: -1,
      counts: {
        turns: 0,
        toolCalls: 0,
        filesChanged: 0,
        linesAdded: 0,
        linesRemoved: 0,
        reviewOpen: 0,
        remaining: 0,
      },
    });
    seeded.setRetentionPolicy(30);
    seeded.close();

    const retained = await startDaemon({
      home,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
      retentionSweepIntervalMs: 10,
    });
    try {
      await waitFor(async () =>
        retained.registry.listSessions().some((session) => session.id === expired)
          ? undefined
          : true,
      );
      expect(retained.registry.snapshot(expired)).toBeUndefined();
    } finally {
      await retained.stop();
    }

    const reopened = new SqliteStore(db, { readOnly: true });
    try {
      expect(reopened.getSession(expired)).toBeUndefined();
      expect(reopened.isSessionTombstoned(expired)).toBe(true);
    } finally {
      reopened.close();
    }
  });

  it('starts no second one on the history of one that runs, and one after it has ended', async () => {
    const home = mkdtempSync(join(tmp, 'one-writer-'));
    const options = {
      home,
      userHome,
      port: 0,
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    } as const;
    const first = await startDaemon(options);
    const record = readFileSync(join(home, 'daemon.json'), 'utf8');
    await expect(startDaemon({ ...options, historyWaitMs: 0 })).rejects.toThrow(
      /another Salidium process \(\d+\) is using the history/,
    );
    expect(readFileSync(join(home, 'daemon.json'), 'utf8')).toBe(record);

    // One that is ending is waited for, as on a restart.
    const second = startDaemon(options);
    await first.stop();
    await (await second).stop();
  });

  it('ends once and in order when it is asked twice, as by a second Ctrl-C', async () => {
    const home = join(tmp, 'asked-twice');
    const asked = await startDaemon({
      home,
      userHome: join(tmp, 'asked-twice-user'),
      port: 0,
      providers: [],
      gitEnrichment: false,
      logLevel: 'silent',
    });
    void asked.stop();
    // `salidium daemon` ends its process as soon as this is done.
    await asked.stop();
    expect(existsSync(join(home, 'daemon.json'))).toBe(false);
  });

  it('stops promptly while a browser-style event stream is open', async () => {
    const streamHome = join(tmp, 'stream-stop');
    const streamed = await startDaemon({
      home: streamHome,
      userHome,
      port: 0,
      providers: [],
      gitEnrichment: false,
      historyDays: 0,
      logLevel: 'silent',
    });
    const controller = new AbortController();
    const response = await fetch(`http://127.0.0.1:${streamed.port}/api/stream`, {
      headers: { Authorization: `Bearer ${streamed.token}` },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);

    const outcome = await Promise.race([
      streamed.stop().then(() => 'stopped'),
      sleep(1_000).then(() => 'timed out'),
    ]);
    controller.abort();
    expect(outcome).toBe('stopped');
  });

  it('does not ask Ollama for its models while the local route is not selected', async () => {
    const { status, body } = await api<{ state: string; models: string[] }>(
      '/api/settings/explainer/ollama-models',
    );
    expect(status).toBe(200);
    expect(body).toMatchObject({ state: 'refused', models: [] });
  });

  it('clears a model chosen for one writer when the API switches to another', async () => {
    const put = (body: unknown) =>
      api<{ backend: string; model: string | null }>('/api/settings/explainer', {
        method: 'PUT',
        body: JSON.stringify(body),
      });
    expect((await put({ backend: 'ollama', model: 'local:1b' })).body).toMatchObject({
      backend: 'ollama',
      model: 'local:1b',
    });
    // Restating the same writer keeps the model.
    expect((await put({ backend: 'ollama' })).body.model).toBe('local:1b');
    expect((await put({ backend: 'claude' })).body).toMatchObject({
      backend: 'claude',
      model: null,
    });
    // Naming both still sets both.
    expect((await put({ backend: 'codex', model: 'gpt-5.6-luna' })).body.model).toBe(
      'gpt-5.6-luna',
    );
    expect((await put({ backend: 'auto', model: null })).body).toMatchObject({
      backend: 'auto',
      model: null,
    });
  });

  it('rejects unauthenticated, wrong-host and cross-origin requests', async () => {
    const base = `http://127.0.0.1:${daemon.port}`;
    expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
    // fetch() refuses to override Host; use node:http to simulate a DNS-rebinding request.
    const hostStatus = await new Promise<number>((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: daemon.port,
          path: '/api/sessions',
          headers: { Authorization: `Bearer ${daemon.token}`, Host: 'evil.example:80' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(hostStatus).toBe(421);
    expect(
      (
        await fetch(`${base}/api/sessions`, {
          headers: { Authorization: `Bearer ${daemon.token}`, Origin: 'https://evil.example' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/api/sessions`, {
          headers: {
            Authorization: `Bearer ${daemon.token}`,
            Origin: `http://127.0.0.1:${daemon.port}`,
          },
        })
      ).status,
    ).toBe(200);
  });

  it('backfills the transcript found on disk, then follows appends and hook payloads', async () => {
    const sessions = await waitFor(async () => {
      const r = await api<SessionSummary[]>('/api/sessions');
      return r.body.length ? r.body : undefined;
    });
    expect(sessions[0]?.id).toBe(`claude-code:${pid}`);
    const sid = encodeURIComponent(sessions[0]?.id ?? '');
    let snap = (await api<SessionSnapshot>(`/api/sessions/${sid}/snapshot`)).body;
    expect(snap.summary.counts.filesChanged).toBe(1);
    // Append the remaining records live; the tailer should pick them up.
    appendFileSync(transcriptPath, `${lines.slice(12).join('\n')}\n`);
    snap = await waitFor(async () => {
      const s = (await api<SessionSnapshot>(`/api/sessions/${sid}/snapshot`)).body;
      return s.summary.counts.filesChanged === 2 && s.summary.counts.turns === 2 ? s : undefined;
    });
    expect(snap.summary.lastVerification?.outcome).toBe('pass');
    expect(snap.changes.some((c) => c.summary.includes('45/45 tests passed'))).toBe(true);
    // A hook payload for a tool call the transcript already recorded is retained as separate raw
    // evidence, but lower fidelity must not change the transcript-derived projection.
    const before = snap.seq;
    const beforeCounts = snap.summary.counts;
    const post = await api<undefined>('/hooks/claude-code', {
      method: 'POST',
      body: JSON.stringify({
        session_id: pid,
        hook_event_name: 'PostToolUse',
        prompt_id: 'aaaaaaaa-0000-4000-8000-000000000001',
        tool_name: 'Edit',
        tool_use_id: 'toolu_01BBBB',
        tool_input: {},
        tool_response: { filePath: '/x', structuredPatch: [] },
        transcript_path: transcriptPath,
        cwd: join(userHome, 'repo'),
      }),
    });
    expect(post.status).toBe(204);
    const after = (await api<SessionSnapshot>(`/api/sessions/${sid}/snapshot`)).body;
    expect(after.seq).toBe(before + 1);
    expect(after.summary.counts).toEqual(beforeCounts);
    // A genuinely new hook event is accepted.
    await api('/hooks/claude-code', {
      method: 'POST',
      body: JSON.stringify({
        session_id: pid,
        hook_event_name: 'PermissionRequest',
        prompt_id: 'aaaaaaaa-0000-4000-8000-000000000002',
        tool_name: 'Bash',
        tool_input: { command: 'git push origin main' },
        transcript_path: transcriptPath,
        cwd: join(userHome, 'repo'),
      }),
    });
    const waiting = await waitFor(async () => {
      const s = (await api<SessionSnapshot>(`/api/sessions/${sid}/snapshot`)).body;
      return s.summary.status === 'waiting' ? s : undefined;
    });
    expect(waiting.summary.counts.reviewOpen).toBeGreaterThan(0);
  });

  it('serves point-in-time state, raw records and streams', async () => {
    const sid = encodeURIComponent(`claude-code:${pid}`);
    const snap = (await api<SessionSnapshot>(`/api/sessions/${sid}/snapshot`)).body;
    const firstTurnEnd = snap.changes.find((c) => c.summary.startsWith('Turn complete'));
    expect(firstTurnEnd).toBeDefined();
    const at = (
      await api<{ state: { turns: unknown[]; counters: { filesChanged: number } }; seq: number }>(
        `/api/sessions/${sid}/state?at=${firstTurnEnd?.seq}`,
      )
    ).body;
    expect(at.state.turns).toHaveLength(1);
    expect(at.seq).toBe(firstTurnEnd?.seq);
    const view = (
      await api<{ verdict: { headline: string }; now: { what: unknown[] } }>(
        `/api/sessions/${sid}/view?at=${firstTurnEnd?.seq}`,
      )
    ).body;
    expect(view.verdict.headline).toBeTruthy();
    const events = (
      await api<Array<{ id: string; kind: string }>>(`/api/sessions/${sid}/events?after=-1&limit=5`)
    ).body;
    expect(events).toHaveLength(5);
    const editEvent = (
      await api<Array<{ id: string; kind: string }>>(
        `/api/sessions/${sid}/events?after=-1&limit=200`,
      )
    ).body.find((e) => e.kind === 'tool.completed');
    const raw = (
      await api<{ raw: { type: string } | null }>(
        `/api/sessions/${sid}/raw/${encodeURIComponent(editEvent?.id ?? '')}`,
      )
    ).body;
    expect(raw.raw?.type).toBe('user');
    // Stream: it replays from `after`, behind a comment that can arrive on its own.
    const controller = new AbortController();
    const res = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions/${sid}/stream?after=-1`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
      signal: controller.signal,
    });
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let told = '';
    for (let done = !reader; !done && !/\ndata: .*\n\n/.test(told); ) {
      const chunk = await reader?.read();
      done = chunk?.done ?? true;
      told += decoder.decode(chunk?.value, { stream: true });
    }
    expect(told).toContain('data: {"type":"event"');
    controller.abort();
  });

  it('survives a restart with state and history intact, and drains a spool', async () => {
    const sid = `claude-code:${pid}`;
    const before = (await api<SessionSnapshot>(`/api/sessions/${encodeURIComponent(sid)}/snapshot`))
      .body;
    await daemon.stop();
    // Simulate a hook that fired while the daemon was down.
    mkdirSync(join(salidiumHome, 'spool'), { recursive: true });
    writeFileSync(
      join(salidiumHome, 'spool', 'claude-code.20260816.jsonl'),
      `${JSON.stringify({ provider: 'claude-code', receivedAt: new Date().toISOString(), payload: { session_id: pid, hook_event_name: 'SessionEnd', reason: 'other', transcript_path: transcriptPath, cwd: join(userHome, 'repo') } })}\n`,
    );
    daemon = await startDaemon({
      home: salidiumHome,
      userHome,
      port: 0,
      providers: ['claude-code'],
      gitEnrichment: false,
      historyDays: 30,
      logLevel: 'silent',
    });
    const after = await waitFor(async () => {
      const s = (await api<SessionSnapshot>(`/api/sessions/${encodeURIComponent(sid)}/snapshot`))
        .body;
      return s.summary.status === 'ended' ? s : undefined;
    });
    // The permission was still open. In a session that is over, nobody waits for it any more.
    expect(before.summary.counts.reviewOpen).toBe(1);
    expect(after.summary.counts).toEqual({ ...before.summary.counts, reviewOpen: 0 });
    expect(after.seq).toBe(before.seq + 1);
    const allChanges = after.changes;
    expect(allChanges.map((c) => c.summary)).toContain('Session ended');
    expect(allChanges.map((c) => c.summary)).toContain('Changed SessionManager.ts (+2 −1)');
  });
});

describe('daemon storage and hook guards', () => {
  it('fails retention deletion before deleting sessions when operations-config.json cannot be updated', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-ret-order-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    try {
      const oldTs = '2020-01-01T00:00:00.000Z';
      d.registry.ingest('claude-code:old-ret', [
        {
          id: 'claude-code:old-ret#0',
          sessionId: 'claude-code:old-ret',
          ts: oldTs,
          tsSource: 'provider',
          source: { provider: 'claude-code', channel: 'transcript' },
          kind: 'session.started',
          cwd: '/repo',
        },
        {
          id: 'claude-code:old-ret#1',
          sessionId: 'claude-code:old-ret',
          ts: oldTs,
          tsSource: 'provider',
          source: { provider: 'claude-code', channel: 'transcript' },
          kind: 'turn.started',
          turnId: 't1',
          prompt: 'keep me on failure',
        },
      ]);
      d.registry.flushAll();
      // Force operations-config.json updates to throw EISDIR.
      mkdirSync(join(home, 'operations-config.json'), { recursive: true });

      const res = await fetch(`http://127.0.0.1:${d.port}/api/operations/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: { kind: 'retention', days: 30 } }),
      });
      expect(res.status).toBe(400);
      expect(d.registry.listSessions().map((s) => s.id)).toContain('claude-code:old-ret');
      const db = new SqliteStore(join(home, 'salidium.db'), { readOnly: true });
      try {
        expect(db.getSession('claude-code:old-ret')).toBeDefined();
        expect(db.retentionPolicy()).toBe('forever');
        expect(db.retentionAgreement()).not.toBe('changed');
      } finally {
        db.close();
      }
    } finally {
      await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restarts storage composition measurement when compact fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-compact-stuck-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const post = (path: string) =>
      fetch(`http://127.0.0.1:${d.port}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${d.token}`, 'Content-Type': 'application/json' },
      });
    const get = (path: string) =>
      fetch(`http://127.0.0.1:${d.port}${path}`, {
        headers: { Authorization: `Bearer ${d.token}` },
      });
    try {
      const startRes = await post('/api/operations/storage');
      expect(startRes.status).toBe(200);
      expect(((await startRes.json()) as { state: string }).state).toBe('running');
      // Force acquireMaintenanceLock to fail by placing a live lock owned by this process.
      mkdirSync(join(home, 'maintenance.lock'), { recursive: true });
      writeFileSync(
        join(home, 'maintenance.lock', 'owner.json'),
        JSON.stringify({
          version: 1,
          pid: process.pid,
          acquiredAt: new Date().toISOString(),
        }),
      );
      const compactRes = await post('/api/operations/storage/compact');
      expect(compactRes.status).toBe(400);
      await expect
        .poll(
          async () => {
            const body = (await (await get('/api/operations/storage')).json()) as { state: string };
            return body.state;
          },
          { timeout: 5000, interval: 50 },
        )
        .toMatch(/^(ready|failed)$/);
    } finally {
      rmSync(join(home, 'maintenance.lock'), { recursive: true, force: true });
      await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('validates provider settings before writing relay.sh on hook connect', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-connect-validate-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(join(provHome, '.claude'), { recursive: true });
    writeFileSync(join(provHome, '.claude', 'settings.json'), '{not valid json');
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: ['claude-code'],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    try {
      const relayPath = join(home, 'hooks', 'relay.sh');
      if (existsSync(relayPath)) rmSync(relayPath);
      const res = await fetch(`http://127.0.0.1:${d.port}/api/collection/hooks/claude-code`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
      });
      expect(res.status).toBe(400);
      expect(existsSync(relayPath)).toBe(false);
    } finally {
      await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rolls back SQLite retention even when rolling back operations-config.json throws', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-ret-cfg-throw-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const configPath = join(home, 'operations-config.json');
    const spy = vi
      .spyOn(SqliteStore.prototype, 'applyStorageDeletion')
      .mockImplementationOnce(() => {
        rmSync(configPath, { force: true });
        mkdirSync(configPath, { recursive: true });
        throw new Error('simulated deleteSessions failure');
      });
    try {
      const res = await fetch(`http://127.0.0.1:${d.port}/api/operations/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: { kind: 'retention', days: 30 } }),
      });
      expect(res.status).toBe(400);
      const db = new SqliteStore(join(home, 'salidium.db'), { readOnly: true });
      try {
        expect(db.retentionPolicy()).toBe('forever');
        expect(db.retentionAgreement()).toBe('agreed');
        expect(db.retentionStamp()).toBe('0');
      } finally {
        db.close();
      }
    } finally {
      spy.mockRestore();
      await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not roll back retention when onRemoved throws after commit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-ret-post-commit-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    let d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const oldTs = '2020-01-01T00:00:00.000Z';
    d.registry.ingest('claude-code:old-committed', [
      {
        id: 'claude-code:old-committed#0',
        sessionId: 'claude-code:old-committed',
        ts: oldTs,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'transcript' },
        kind: 'session.started',
        cwd: '/repo',
      },
      {
        id: 'claude-code:old-committed#1',
        sessionId: 'claude-code:old-committed',
        ts: oldTs,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'transcript' },
        kind: 'turn.started',
        turnId: 't1',
        prompt: 'old session',
      },
    ]);
    d.registry.flushAll();
    await d.stop();

    d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const origOnRemoved = d.registry.onRemoved;
    d.registry.onRemoved = () => {
      throw new Error('simulated onRemoved failure');
    };
    try {
      const res = await fetch(`http://127.0.0.1:${d.port}/api/operations/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: { kind: 'retention', days: 30 } }),
      });
      expect(res.status).toBe(400);
      const file = readOperationalConfig(home).stored;
      expect(file.settings.retention?.days).toBe(30);
      const db = new SqliteStore(join(home, 'salidium.db'), { readOnly: true });
      try {
        expect(db.getSession('claude-code:old-committed')).toBeUndefined();
        expect(db.retentionPolicy()).toBe(30);
        expect(db.retentionAgreement()).toBe('agreed');
        expect(db.retentionStamp()).toBe(configurationStamp(file));
      } finally {
        db.close();
      }
    } finally {
      d.registry.onRemoved = origOnRemoved;
      await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps retention_stamp aligned with restored config revision on rollback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-ret-stamp-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    updateOperationalConfig(
      home,
      { retention: { days: 30 } },
      { now: new Date('2026-12-01T00:00:00.000Z') },
    );
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const spy = vi
      .spyOn(SqliteStore.prototype, 'applyStorageDeletion')
      .mockImplementationOnce(() => ({
        status: 'conflict',
        current: {
          contractVersion: 1,
          scope: { kind: 'retention', days: 90 },
          sessions: 0,
          eventCount: 0,
          bytes: 0,
          oldestAt: null,
          newestAt: null,
        },
      }));
    try {
      const res = await fetch(`http://127.0.0.1:${d.port}/api/operations/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: { kind: 'retention', days: 90 } }),
      });
      expect(res.status).toBe(409);
      const file = readOperationalConfig(home).stored;
      expect(file.revision).toBe(3);
      expect(file.settings.retention?.days).toBe(30);
      const db = new SqliteStore(join(home, 'salidium.db'), { readOnly: true });
      try {
        expect(db.retentionPolicy()).toBe(30);
        expect(db.retentionAgreement()).toBe('agreed');
        expect(db.retentionStamp()).toBe(configurationStamp(file));
      } finally {
        db.close();
      }
    } finally {
      spy.mockRestore();
      await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not leave a new operations-config.json behind on rollback when retention was unset', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-ret-unset-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const spy = vi
      .spyOn(SqliteStore.prototype, 'applyStorageDeletion')
      .mockImplementationOnce(() => ({
        status: 'conflict',
        current: {
          contractVersion: 1,
          scope: { kind: 'retention', days: 30 },
          sessions: 0,
          eventCount: 0,
          bytes: 0,
          oldestAt: null,
          newestAt: null,
        },
      }));
    try {
      expect(existsSync(join(home, 'operations-config.json'))).toBe(false);
      const res = await fetch(`http://127.0.0.1:${d.port}/api/operations/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: { kind: 'retention', days: 30 } }),
      });
      expect(res.status).toBe(409);
      expect(existsSync(join(home, 'operations-config.json'))).toBe(false);
      const db = new SqliteStore(join(home, 'salidium.db'), { readOnly: true });
      try {
        expect(db.retentionPolicy()).toBe('forever');
        expect(db.retentionAgreement()).toBe('agreed');
        expect(db.retentionStamp()).toBe('0');
      } finally {
        db.close();
      }
    } finally {
      spy.mockRestore();
      await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps longer retention when operations-config.json drifted before an aborted retention delete', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-ret-drift-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const spy = vi
      .spyOn(SqliteStore.prototype, 'applyStorageDeletion')
      .mockImplementationOnce(() => ({
        status: 'conflict',
        current: {
          contractVersion: 1,
          scope: { kind: 'retention', days: 90 },
          sessions: 0,
          eventCount: 0,
          bytes: 0,
          oldestAt: null,
          newestAt: null,
        },
      }));
    let stopped = false;
    try {
      // Wait for initial backfill's settleRetention call to finish.
      await sleep(150);
      writeFileSync(
        join(home, 'operations-config.json'),
        JSON.stringify({
          version: 1,
          revision: 1,
          updatedAt: '2026-12-01T00:00:00.000Z',
          settings: { retention: { days: 30 } },
        }),
      );
      const res = await fetch(`http://127.0.0.1:${d.port}/api/operations/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: { kind: 'retention', days: 90 } }),
      });
      expect(res.status).toBe(409);
      await d.stop();
      stopped = true;
      const db = new SqliteStore(join(home, 'salidium.db'));
      try {
        expect(db.retentionPolicy()).toBe('forever');
        expect(db.retentionAgreement()).toBe('agreed');
        const diff = reconcileRetention(createFileOperationalConfigBackend(home), db);
        expect(diff).toBeUndefined();
        expect(db.retentionPolicy()).toBe('forever');
        expect(readOperationalConfig(home).stored.settings.retention?.days).toBe('forever');
      } finally {
        db.close();
      }
    } finally {
      spy.mockRestore();
      if (!stopped) await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps prior retention_stamp when operations-config.json drifts between settleRetention and read', async () => {
    const root = mkdtempSync(join(tmpdir(), 'salidium-ret-drift-race-'));
    const home = join(root, 'salidium');
    const provHome = join(root, 'home');
    mkdirSync(home, { recursive: true });
    mkdirSync(provHome, { recursive: true });
    const d = await startDaemon({
      home,
      userHome: provHome,
      port: 0,
      providers: [],
      historyDays: 0,
      gitEnrichment: false,
      logLevel: 'silent',
    });
    const configPath = join(home, 'operations-config.json');
    const origPreview = SqliteStore.prototype.previewStorageDeletion;
    const previewSpy = vi
      .spyOn(SqliteStore.prototype, 'previewStorageDeletion')
      .mockImplementationOnce(function (this: SqliteStore, ...args) {
        writeFileSync(
          configPath,
          JSON.stringify({
            version: 1,
            revision: 1,
            updatedAt: '2026-12-01T00:00:00.000Z',
            settings: { retention: { days: 30 } },
          }),
        );
        return origPreview.apply(this, args);
      });
    const deleteSpy = vi
      .spyOn(SqliteStore.prototype, 'applyStorageDeletion')
      .mockImplementationOnce(() => ({
        status: 'conflict',
        current: {
          contractVersion: 1,
          scope: { kind: 'retention', days: 90 },
          sessions: 0,
          eventCount: 0,
          bytes: 0,
          oldestAt: null,
          newestAt: null,
        },
      }));
    let stopped = false;
    try {
      await sleep(150);
      const res = await fetch(`http://127.0.0.1:${d.port}/api/operations/storage/delete`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${d.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ scope: { kind: 'retention', days: 90 } }),
      });
      expect(res.status).toBe(409);
      await d.stop();
      stopped = true;
      const file = readOperationalConfig(home).stored;
      expect(file.settings.retention?.days).toBe(30);
      const db = new SqliteStore(join(home, 'salidium.db'));
      try {
        expect(db.retentionPolicy()).toBe('forever');
        expect(db.retentionAgreement()).toBe('agreed');
        expect(db.retentionStamp()).toBe('0');
        expect(db.retentionStamp()).not.toBe(configurationStamp(file));
        const diff = reconcileRetention(createFileOperationalConfigBackend(home), db);
        expect(diff).toEqual({ file: 30, store: 'forever' });
        expect(db.retentionPolicy()).toBe('forever');
        expect(readOperationalConfig(home).stored.settings.retention?.days).toBe('forever');
      } finally {
        db.close();
      }
    } finally {
      previewSpy.mockRestore();
      deleteSpy.mockRestore();
      if (!stopped) await d.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
