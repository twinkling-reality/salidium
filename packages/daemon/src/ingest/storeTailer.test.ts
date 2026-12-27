import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { StoreSource } from '@salidium/adapter-kit';
import { createOpenCodeStoreSource } from '@salidium/adapter-opencode';
import {
  idleData,
  SyntheticOpenCodeStore,
  stepData,
  T0,
  tools,
  userData,
} from '@salidium/adapter-opencode/testing';
import { SessionLookupSchema, SessionReportSchema } from '@salidium/consumer-contract';
import type { StoredEvent } from '@salidium/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createConsumerCredential } from '../consumer/credentials.ts';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import type { Logger } from '../logging/logger.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import type { SalidiumStore } from '../storage/salidiumStore.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { StoreTailer } from './storeTailer.ts';

/*
 * The OpenCode provider end to end inside one daemon process: a synthetic OpenCode 2.0.18 store
 * under a scratch XDG_DATA_HOME, read through the restricted connection, persisted, reported, and
 * re-read for raw evidence. Explanations are off; nothing here starts OpenCode or a model.
 */

const tmp = mkdtempSync(join(tmpdir(), 'salidium-opencode-daemon-'));
const userHome = join(tmp, 'home');
const salidiumHome = join(tmp, 'salidium');
const xdg = join(tmp, 'xdg-data');
const storePath = join(xdg, 'opencode', 'opencode.db');
const PROJECT = join(userHome, 'project');
const previousXdg = process.env.XDG_DATA_HOME;
const previousExplainer = process.env.SALIDIUM_EXPLAINER;
let store: SyntheticOpenCodeStore;
let daemon: DaemonHandle | undefined;
let nativeId: string;
let sessionId: string;
let answerId: string;

function start(providers: string[]): Promise<DaemonHandle> {
  return startDaemon({
    home: salidiumHome,
    userHome,
    port: 0,
    providers: providers as never,
    gitEnrichment: false,
    historyDays: 36_500,
    logLevel: 'silent',
    alertSink: { publish: () => {} },
  });
}

async function api<T>(path: string, token = daemon?.token): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${daemon?.port}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return (await res.json()) as T;
}

async function events(): Promise<StoredEvent[]> {
  const body = await api<StoredEvent[] | { error: string }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/events?after=-1&limit=1000`,
  );
  return Array.isArray(body) ? body : [];
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error('timeout waiting');
    await sleep(50);
  }
}

function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

beforeAll(async () => {
  process.env.XDG_DATA_HOME = xdg;
  process.env.SALIDIUM_EXPLAINER = 'off';
  mkdirSync(join(xdg, 'opencode'), { recursive: true });
  mkdirSync(PROJECT, { recursive: true });
  store = new SyntheticOpenCodeStore(storePath);
  nativeId = store.session({ directory: PROJECT, title: 'Fix add', timeCreated: T0 });
  sessionId = `salidium/opencode:${nativeId}`;
  store.message(nativeId, 'user', userData('Fix add and run the tests', T0 + 10));
  store.message(
    nativeId,
    'assistant',
    stepData(T0 + 20, [tools.edit('call_e1', T0 + 21, `${PROJECT}/math.js`, 'math.js')], {
      finish: 'tool-calls',
    }),
  );
  store.message(
    nativeId,
    'assistant',
    stepData(
      T0 + 30,
      [
        tools.shell(
          'call_s1',
          T0 + 31,
          'node --test math.test.js',
          0,
          'ℹ tests 2\nℹ pass 2\nℹ fail 0\n',
        ),
      ],
      { finish: 'tool-calls' },
    ),
  );
  answerId = store.message(
    nativeId,
    'assistant',
    stepData(T0 + 40, [{ type: 'text', text: 'Fixed add; tests pass.' }], { finish: 'stop' }),
  ).id;
  store.message(nativeId, 'idle', idleData('succeeded', T0 + 50));
});

afterAll(async () => {
  await daemon?.stop();
  store.close();
  if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = previousXdg;
  if (previousExplainer === undefined) delete process.env.SALIDIUM_EXPLAINER;
  else process.env.SALIDIUM_EXPLAINER = previousExplainer;
  rmSync(tmp, { recursive: true, force: true });
});

describe('OpenCode through the daemon', () => {
  it('reads the store into a report, live, and changes no OpenCode file', async () => {
    const before = digest(storePath);
    daemon = await start(['salidium/opencode']);
    const summary = await waitFor(async () => {
      const list = await api<Array<{ id: string; provider: string }>>('/api/sessions');
      return list.find((s) => s.id === sessionId);
    });
    expect(summary.provider).toBe('salidium/opencode');
    const stored = await waitFor(async () => {
      const all = await events();
      return all.some((e) => e.kind === 'turn.ended') ? all : undefined;
    });
    expect(stored.filter((e) => e.kind === 'tool.completed')).toHaveLength(2);

    // A new turn written while the daemon runs is read on the next poll.
    store.message(nativeId, 'user', userData('Now the failing file', T0 + 100));
    store.message(
      nativeId,
      'assistant',
      stepData(
        T0 + 110,
        [
          tools.shell(
            'call_s2',
            T0 + 111,
            'node --test failing.test.js',
            1,
            'ℹ tests 1\nℹ pass 0\nℹ fail 1\n',
          ),
        ],
        { finish: 'stop' },
      ),
    );
    store.message(nativeId, 'idle', idleData('succeeded', T0 + 120));
    await waitFor(async () => {
      const all = await events();
      return all.filter((e) => e.kind === 'turn.ended').length === 2 ? true : undefined;
    });

    const info = await api<{
      providers: Array<{
        id: string;
        displayName: string;
        sourcesWatched: number;
        hooksInstalled: boolean;
      }>;
    }>('/api/info');
    expect(info.providers).toEqual([
      expect.objectContaining({
        id: 'salidium/opencode',
        displayName: 'OpenCode',
        sourcesWatched: 1,
        hooksInstalled: false,
      }),
    ]);
    expect(digest(storePath)).toBe(before);
  });

  it('opens raw evidence through the restricted connection and fails closed on change', async () => {
    const all = await events();
    const edit = all.find((e) => e.kind === 'tool.completed' && e.toolName === 'edit');
    const raw = await api<{ raw: { content: Array<{ name: string }> } | null; reason?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(edit?.id ?? '')}`,
    );
    expect(raw.raw?.content[0]?.name).toBe('edit');

    const answer = all.find(
      (e) => e.kind === 'agent.message' && e.source.ref?.recordId?.includes(answerId),
    );
    store.update(
      nativeId,
      answerId,
      stepData(T0 + 40, [{ type: 'text', text: 'Rewritten.' }], { finish: 'stop' }),
    );
    const changed = await api<{ raw: unknown; reason?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(answer?.id ?? '')}`,
    );
    expect(changed).toMatchObject({ raw: null, reason: 'provider record changed since ingestion' });
  });

  it('suppresses a raw view whose part names a sensitive file, even when its event does not', async () => {
    const step = store.message(
      nativeId,
      'assistant',
      stepData(T0 + 60, [
        { type: 'text', text: 'Patching two files.' },
        {
          type: 'tool',
          id: 'call_pp',
          name: 'patch',
          executed: false,
          state: {
            status: 'completed',
            input: {
              patchText:
                '*** Begin Patch\n*** Update File: src/a.ts\n@@\n+x\n*** Update File: .env\n@@\n+SYNTHETIC_SECRET=not-real\n*** End Patch',
            },
            content: [{ type: 'text', text: 'Success.' }],
            metadata: {},
          },
          time: { created: T0 + 61, completed: T0 + 62 },
        },
      ]),
    );
    const all = await waitFor(async () => {
      const list = await events();
      return list.some((e) => e.kind === 'tool.called' && e.callId === `${step.id}/call_pp`)
        ? list
        : undefined;
    });
    const called = all.find((e) => e.kind === 'tool.called' && e.callId === `${step.id}/call_pp`);
    const raw = await api<{ raw: unknown; reason?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(called?.id ?? '')}`,
    );
    expect(raw).toMatchObject({
      raw: null,
      reason: 'suppressed: sensitive file contents or credential dump',
    });
    const text = all.find((e) => e.kind === 'agent.message' && e.source.ref?.line === step.seq);
    const shown = await api<{ raw: unknown }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(text?.id ?? '')}`,
    );
    expect(JSON.stringify(shown.raw)).toContain('Patching two files.');
    expect(JSON.stringify(shown.raw)).not.toContain('SYNTHETIC_SECRET');
  });

  it.each([
    ['filesystem_read_file', 70],
    ['file_system_read_file', 80],
    ['my_fs_read_text_file', 90],
  ])(
    'suppresses an MCP read (%s) of a sensitive file in the stored event and the raw view',
    async (name, at) => {
      const step = store.message(
        nativeId,
        'assistant',
        stepData(T0 + at, [
          {
            type: 'tool',
            id: 'call_mcp',
            name,
            executed: false,
            state: {
              status: 'completed',
              input: { file_path: `${PROJECT}/.env` },
              content: [{ type: 'text', text: 'SYNTHETIC_MCP_SECRET=not-real' }],
              metadata: {},
            },
            time: { created: T0 + at + 1, completed: T0 + at + 2 },
          },
        ]),
      );
      const callId = `${step.id}/call_mcp`;
      const all = await waitFor(async () => {
        const list = await events();
        return list.some((e) => e.kind === 'tool.completed' && e.callId === callId)
          ? list
          : undefined;
      });
      const completed = all.find((e) => e.kind === 'tool.completed' && e.callId === callId);
      expect(JSON.stringify(completed)).not.toContain('SYNTHETIC_MCP_SECRET');
      for (const event of all.filter((e) => 'callId' in e && e.callId === callId)) {
        const raw = await api<{ raw: unknown; reason?: string }>(
          `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(event.id)}`,
        );
        expect(raw.raw).toBeNull();
        expect(raw.reason).toMatch(/^suppressed/);
      }
    },
  );

  it.each([
    ['filesystem_read_file', { uri: `file://${PROJECT}/%2Eenv` }, 100],
    ['file_system_read_file', { file_path: `file://localhost${PROJECT}/.%65nv.local` }, 110],
    ['read', { filePath: `${PROJECT}//./.ENV.` }, 120],
    ['read', { filePath: `${PROJECT}/src/../%2Essh/id_rsa` }, 130],
    ['filesystem_read_file', { uri: `${PROJECT}/%ZZ/notes.md` }, 135],
    ['shell', { command: 'sudo cat .env' }, 136],
    ['shell', { command: 'git show HEAD:.env' }, 137],
  ] as const)(
    'suppresses a %s of an encoded sensitive path in the stored event and the raw view',
    async (name, input, at) => {
      const step = store.message(
        nativeId,
        'assistant',
        stepData(T0 + at, [
          {
            type: 'tool',
            id: 'call_enc',
            name,
            executed: false,
            state: {
              status: 'completed',
              input,
              content: [{ type: 'text', text: 'SYNTHETIC_ENCODED_SECRET=not-real' }],
              metadata: {},
            },
            time: { created: T0 + at + 1, completed: T0 + at + 2 },
          },
        ]),
      );
      const callId = `${step.id}/call_enc`;
      const all = await waitFor(async () => {
        const list = await events();
        return list.some((e) => e.kind === 'tool.completed' && e.callId === callId)
          ? list
          : undefined;
      });
      const mine = all.filter((e) => 'callId' in e && e.callId === callId);
      expect(mine.length).toBeGreaterThan(0);
      expect(JSON.stringify(mine)).not.toContain('SYNTHETIC_ENCODED_SECRET');
      for (const event of mine) {
        const raw = await api<{ raw: unknown; reason?: string }>(
          `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(event.id)}`,
        );
        expect(raw.raw).toBeNull();
        expect(raw.reason).toMatch(/^suppressed/);
      }
    },
  );

  it.each([
    [`file://${PROJECT}/%2Eenv`, 140],
    [`file://${PROJECT}/.%65nv.local`, 150],
    [`file://localhost${PROJECT}/%2essh/ID_RSA`, 160],
    [`file://${PROJECT}/.E%4EV.`, 170],
  ])('refuses the raw view of a prompt attaching %s', async (uri, at) => {
    const message = store.message(nativeId, 'user', {
      time: { created: T0 + at },
      text: `attached ${at}`,
      files: [
        {
          data: Buffer.from('SYNTHETIC_ATTACHED_SECRET=not-real').toString('base64'),
          mime: 'text/plain',
          source: { type: 'uri', uri },
          name: 'notes.txt',
        },
      ],
    });
    const prompt = await waitFor(async () =>
      (await events()).find((e) => e.source.ref?.recordId === `${nativeId}/${message.id}`),
    );
    const raw = await api<{ raw: unknown; reason?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(prompt.id)}`,
    );
    expect(raw).toMatchObject({
      raw: null,
      reason: 'suppressed: sensitive file contents or credential dump',
    });
  });

  it('keeps the raw view of a web fetch whose address holds a literal percent', async () => {
    const step = store.message(
      nativeId,
      'assistant',
      stepData(T0 + 190, [
        {
          type: 'tool',
          id: 'call_web',
          name: 'webfetch',
          executed: false,
          state: {
            status: 'completed',
            input: { url: 'https://example.com/?q=100%' },
            content: [{ type: 'text', text: 'ordinary page' }],
            metadata: {},
          },
          time: { created: T0 + 191, completed: T0 + 192 },
        },
      ]),
    );
    const callId = `${step.id}/call_web`;
    const completed = await waitFor(async () =>
      (await events()).find((e) => e.kind === 'tool.completed' && e.callId === callId),
    );
    const raw = await api<{ raw: unknown; reason?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(completed.id)}`,
    );
    expect(JSON.stringify(raw.raw)).toContain('ordinary page');
  });

  it('keeps the raw view of a read whose native path holds a literal percent', async () => {
    const step = store.message(
      nativeId,
      'assistant',
      stepData(T0 + 180, [
        {
          type: 'tool',
          id: 'call_pct',
          name: 'read',
          executed: false,
          state: {
            status: 'completed',
            input: { filePath: `${PROJECT}/docs/100%.md` },
            content: [{ type: 'text', text: 'ordinary notes' }],
            metadata: {},
          },
          time: { created: T0 + 181, completed: T0 + 182 },
        },
      ]),
    );
    const callId = `${step.id}/call_pct`;
    const completed = await waitFor(async () =>
      (await events()).find((e) => e.kind === 'tool.completed' && e.callId === callId),
    );
    const raw = await api<{ raw: unknown; reason?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(completed.id)}`,
    );
    expect(JSON.stringify(raw.raw)).toContain('ordinary notes');
  });

  it('answers a consumer v1 lookup by provider salidium/opencode and the OpenCode session id', async () => {
    const { token } = createConsumerCredential(salidiumHome, 'local-tool-test');
    const discovery = await (
      await fetch(`http://127.0.0.1:${daemon?.port}/consumer/v1/discovery`)
    ).json();
    expect(discovery.providers).toEqual([{ id: 'salidium/opencode' }]);
    const lookup = await api<unknown>(
      `/consumer/v1/sessions/lookup?provider=${encodeURIComponent('salidium/opencode')}&sessionId=${encodeURIComponent(nativeId)}`,
      token,
    );
    const parsed = SessionLookupSchema.parse(lookup);
    expect(parsed.session).toMatchObject({ id: sessionId });
    const report = SessionReportSchema.parse(
      await api<unknown>(`/consumer/v1/sessions/${encodeURIComponent(sessionId)}/report`, token),
    );
    expect(report.session).toMatchObject({
      id: sessionId,
      native: { provider: 'salidium/opencode', sessionId: nativeId },
    });
  });

  it('resumes from durable cursors after a restart without duplicating events', async () => {
    const count = (await events()).length;
    await daemon?.stop();
    const db = new SqliteStore(join(salidiumHome, 'salidium.db'));
    const cursors = db.allSources().filter((s) => s.provider === 'salidium/opencode');
    db.close();
    expect(cursors).toEqual([
      expect.objectContaining({
        path: `${storePath}#${nativeId}`,
        sessionId,
        inode: expect.any(Number),
      }),
    ]);
    daemon = await start(['salidium/opencode']);
    await sleep(1500);
    expect((await events()).length).toBe(count);
  });

  it('reads nothing, raw evidence included, once OpenCode is disabled', async () => {
    const opencodeEvent = (await events()).find((e) => e.kind === 'tool.completed');
    await daemon?.stop();
    daemon = await start([]);
    store.message(nativeId, 'user', userData('ignored while disabled', T0 + 500));
    await sleep(1500);
    expect(
      (await events()).some(
        (e) => e.kind === 'turn.started' && e.prompt === 'ignored while disabled',
      ),
    ).toBe(false);
    const raw = await api<{ raw: unknown; reason?: string }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(opencodeEvent?.id ?? '')}`,
    );
    expect(raw).toMatchObject({
      raw: null,
      reason: 'this provider is not enabled in Salidium, so its store is not read',
    });
  });
});

describe('StoreTailer multi-store contract (locateAll)', () => {
  it('polls every store returned by source.locateAll without provider-id hardcoding', async () => {
    const polledPaths: string[] = [];
    const readPaths: string[] = [];
    const source: StoreSource = {
      locateAll: () => ['/synthetic/primary.db', '/synthetic/extra-a.db'],
      changeIndicators: () => [],
      poll: (req) => {
        polledPaths.push(req.path);
        return { batches: [], more: false };
      },
      readRawRecord: (path, ref) => {
        readPaths.push(`${path}|${ref.path ?? ''}`);
        return { raw: '{}', paths: [], commands: [] };
      },
    };
    const tailer = new StoreTailer({
      providers: [{ id: 'acme/custom-store' as never, source }],
      registry: { ingest: () => 0, flush: () => true } as unknown as SessionRegistry,
      store: {
        pendingReingestJobs: () => [],
        allSources: () => [],
        upsertSource: () => {},
        startReingestJob: () => {},
        finishReingestJob: () => {},
      } as unknown as SalidiumStore,
      log: {
        info: () => {},
        warn: () => {},
        debug: () => {},
        error: () => {},
      } as unknown as Logger,
      env: {},
      pollIntervalMs: 60_000,
    });
    await tailer.start('/synthetic-home', 7);
    tailer.readRawRecord('acme/custom-store', {
      path: '/synthetic/extra-a.db',
      recordId: 'r1',
      recordHash: 'sha256:0',
    });
    tailer.stop();

    expect(polledPaths).toEqual(['/synthetic/primary.db', '/synthetic/extra-a.db']);
    expect(readPaths).toEqual(['/synthetic/extra-a.db|/synthetic/extra-a.db']);
  });

  it('ingests and opens raw evidence across both primary and SALIDIUM_EXTRA_OPENCODE_STORES stores', async () => {
    const multiTmp = mkdtempSync(join(tmpdir(), 'salidium-opencode-multistore-'));
    const multiHome = join(multiTmp, 'home');
    const multiSalidium = join(multiTmp, 'salidium');
    const multiXdg = join(multiTmp, 'xdg');
    const primaryDbPath = join(multiXdg, 'opencode', 'opencode.db');
    const extraDbPath = join(multiTmp, 'isolated-agent', 'opencode.db');
    const projectDir = join(multiHome, 'repo');
    mkdirSync(join(multiXdg, 'opencode'), { recursive: true });
    mkdirSync(join(multiTmp, 'isolated-agent'), { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    const prevXdg = process.env.XDG_DATA_HOME;
    const prevExtra = process.env.SALIDIUM_EXTRA_OPENCODE_STORES;
    const prevExplainer = process.env.SALIDIUM_EXPLAINER;
    process.env.XDG_DATA_HOME = multiXdg;
    process.env.SALIDIUM_EXTRA_OPENCODE_STORES = extraDbPath;
    process.env.SALIDIUM_EXPLAINER = 'off';

    const primaryStore = new SyntheticOpenCodeStore(primaryDbPath);
    const extraStore = new SyntheticOpenCodeStore(extraDbPath);
    let multiDaemon: DaemonHandle | undefined;
    try {
      const primaryNativeId = primaryStore.session({
        directory: projectDir,
        title: 'Primary store session',
        timeCreated: T0,
      });
      primaryStore.message(primaryNativeId, 'user', userData('Primary prompt', T0 + 10));
      primaryStore.message(primaryNativeId, 'idle', idleData('succeeded', T0 + 20));

      const extraNativeId = extraStore.session({
        directory: projectDir,
        title: 'Extra store session',
        timeCreated: T0,
      });
      extraStore.message(extraNativeId, 'user', userData('Extra prompt', T0 + 10));
      extraStore.message(
        extraNativeId,
        'assistant',
        stepData(T0 + 20, [tools.edit('call_extra_e1', T0 + 21, `${projectDir}/a.js`, 'a.js')], {
          finish: 'stop',
        }),
      );
      extraStore.message(extraNativeId, 'idle', idleData('succeeded', T0 + 30));

      multiDaemon = await startDaemon({
        home: multiSalidium,
        userHome: multiHome,
        port: 0,
        providers: ['salidium/opencode'] as never,
        gitEnrichment: false,
        historyDays: 36_500,
        logLevel: 'silent',
        alertSink: { publish: () => {} },
      });

      const localApi = async <T>(path: string): Promise<T> => {
        const res = await fetch(`http://127.0.0.1:${multiDaemon?.port}${path}`, {
          headers: { Authorization: `Bearer ${multiDaemon?.token}` },
        });
        return (await res.json()) as T;
      };

      const primarySessionId = `salidium/opencode:${primaryNativeId}`;
      const extraSessionId = `salidium/opencode:${extraNativeId}`;

      await waitFor(async () => {
        const list = await localApi<Array<{ id: string }>>('/api/sessions');
        return list.some((s) => s.id === primarySessionId) &&
          list.some((s) => s.id === extraSessionId)
          ? true
          : undefined;
      });

      const info = await localApi<{
        providers: Array<{ id: string; sourcesWatched: number }>;
      }>('/api/info');
      expect(info.providers).toEqual([
        expect.objectContaining({ id: 'salidium/opencode', sourcesWatched: 2 }),
      ]);

      const extraEvents = await waitFor(async () => {
        const list = await localApi<StoredEvent[]>(
          `/api/sessions/${encodeURIComponent(extraSessionId)}/events?after=-1&limit=100`,
        );
        return list.some((e) => e.kind === 'tool.completed') ? list : undefined;
      });
      const extraEdit = extraEvents.find((e) => e.kind === 'tool.completed');
      const raw = await localApi<{ raw: { content: Array<{ name: string }> } | null }>(
        `/api/sessions/${encodeURIComponent(extraSessionId)}/raw/${encodeURIComponent(extraEdit?.id ?? '')}`,
      );
      expect(raw.raw?.content[0]?.name).toBe('edit');
    } finally {
      await multiDaemon?.stop();
      primaryStore.close();
      extraStore.close();
      if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = prevXdg;
      if (prevExtra === undefined) delete process.env.SALIDIUM_EXTRA_OPENCODE_STORES;
      else process.env.SALIDIUM_EXTRA_OPENCODE_STORES = prevExtra;
      if (prevExplainer === undefined) delete process.env.SALIDIUM_EXPLAINER;
      else process.env.SALIDIUM_EXPLAINER = prevExplainer;
      rmSync(multiTmp, { recursive: true, force: true });
    }
  });
});

describe('the title of a session that a program made from what was said in it', () => {
  let folder: string;
  let openCode: SyntheticOpenCodeStore;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'salidium-opencode-titles-'));
    mkdirSync(join(folder, 'opencode'));
    openCode = new SyntheticOpenCodeStore(join(folder, 'opencode', 'opencode.db'));
  });
  afterEach(() => {
    openCode.close();
    rmSync(folder, { recursive: true, force: true });
  });

  const tell = (title: string, value: string) => {
    const id = openCode.session({ directory: '/made/up/shop', title, timeCreated: T0 });
    openCode.message(id, 'user', userData('Set the login up', T0));
    const printed = `HOOK_ROUTE=${value}\n${'# A line of the file.\n'.repeat(250)}`;
    const reads = tools.shell('call_1', T0 + 1000, 'cat .env', 0, printed);
    openCode.message(id, 'assistant', stepData(T0 + 1000, [reads], { finish: 'tool-calls' }));
    openCode.message(id, 'idle', idleData('succeeded', T0 + 2000));
    return id;
  };

  /** The titles that are stored after Salidium started and read all, or only its first round. */
  const readTitles = async (ids: string[], budget: object = {}, isStopped = false) => {
    const database = new SqliteStore(join(folder, 'salidium.db'));
    const registry = new SessionRegistry(database);
    const source = createOpenCodeStoreSource();
    const poll: typeof source.poll = (request) => {
      if (isStopped) queueMicrotask(() => tailer.stop());
      return source.poll({ ...request, ...budget });
    };
    const nothing = () => {};
    const tailer = new StoreTailer({
      providers: [{ id: 'salidium/opencode', source: { ...source, poll } }],
      registry,
      store: database,
      log: { info: nothing, warn: nothing, debug: nothing, error: nothing } as unknown as Logger,
      env: { XDG_DATA_HOME: folder },
      pollIntervalMs: 60_000,
    });
    await tailer.start(folder, 36_500);
    const titles = ids.map((id) =>
      registry
        .eventsAfter(`salidium/opencode:${id}`, -1)
        .flatMap((event) => (event.kind === 'session.updated' && event.title) || []),
    );
    await tailer.stop();
    registry.close();
    database.close();
    return titles;
  };

  it.each([
    ['one row', { rowBudget: 1 }],
    // The long row of each session waits, and the next session is begun.
    ['less than its longest row', { byteBudget: 3000 }],
  ])('is stored only when all is read, with rounds of %s', async (_, budget) => {
    // Only what the command printed says that the word in the title is a secret.
    const told = [
      tell('Login with heron-Zt5530p', 'heron-Zt5530p'),
      tell('Again with raven-Kx7741m', 'raven-Kx7741m'),
      tell('Login of the shop', 'none'),
    ];
    expect(await readTitles(told, budget)).toEqual([
      ['Login with [SECRET#1]'],
      ['Again with [SECRET#1]'],
      ['Login of the shop'],
    ]);
  });

  it('hides the value also when Salidium was stopped before it was stored', async () => {
    const told = [
      tell('Login with heron-Zt5530p', 'heron-Zt5530p'),
      tell('Again with raven-Kx7741m', 'raven-Kx7741m'),
    ];
    // Three rows are the first session.
    expect(await readTitles(told, { rowBudget: 3 }, true)).toEqual([[], []]);
    expect(await readTitles(told)).toEqual([['Login with [SECRET#1]'], ['Again with [SECRET#1]']]);
  });

  it('hides the value also when nothing but the title is new after a start', async () => {
    const id = tell('Login of the shop', 'heron-Zt5530p');
    await readTitles([id]);
    openCode.setTitle(id, 'Login with heron-Zt5530p', T0 + 5000);
    expect(await readTitles([id])).toEqual([['Login of the shop', 'Login with [SECRET#1]']]);
  });

  it('keeps deferred titles across multi-round polls, holds cursors, and flushes before returning', async () => {
    const makeEvent = (sessionId: string, id: string, extra: Record<string, unknown>) =>
      ({
        id,
        sessionId,
        ts: '2026-12-01T00:00:00.000Z',
        tsSource: 'provider',
        source: { provider: 'acme/once', channel: 'transcript' },
        ...extra,
      }) as never;

    const runScenario = async (mode: 'overwrite' | 'emptyRound2' | 'pauseAfterRound1') => {
      const dbPath = join(folder, `${mode}.db`);
      const database = new SqliteStore(dbPath);
      const registry = new SessionRegistry(database);
      const sessionId = 'acme/once:s1';
      const key = `/synthetic/${mode}.db#s1`;
      let round = 0;
      let tailer: StoreTailer | undefined;
      const source: StoreSource = {
        locateAll: () => [`/synthetic/${mode}.db`],
        changeIndicators: () => [],
        poll: () => {
          round += 1;
          if (round === 1) {
            if (mode === 'pauseAfterRound1') queueMicrotask(() => tailer?.pause());
            return {
              more: true,
              batches: [
                {
                  cursor: { key, sessionId, providerSessionId: 's1', position: 5, count: 6 },
                  events: [
                    makeEvent(sessionId, `${sessionId}#0`, { kind: 'session.started', cwd: '/r' }),
                    makeEvent(sessionId, `${sessionId}#1`, {
                      kind: 'turn.started',
                      turnId: 't1',
                      prompt: 'Hello',
                    }),
                    makeEvent(sessionId, `${sessionId}#2`, {
                      kind: 'session.updated',
                      title: 'Important Title',
                    }),
                  ],
                },
              ],
            };
          }
          if (mode === 'emptyRound2') return { more: false, batches: [] };
          return {
            more: false,
            batches: [
              {
                cursor: { key, sessionId, providerSessionId: 's1', position: 6, count: 7 },
                events: [
                  makeEvent(sessionId, `${sessionId}#3`, {
                    kind: 'agent.message',
                    text: 'Answer',
                    phase: 'final',
                  }),
                ],
              },
            ],
          };
        },
        readRawRecord: () => ({ raw: undefined, reason: 'none' }),
      };
      const nothing = () => {};
      tailer = new StoreTailer({
        providers: [{ id: 'acme/once' as never, source }],
        registry,
        store: database,
        log: { info: nothing, warn: nothing, debug: nothing, error: nothing } as unknown as Logger,
        pollIntervalMs: 60_000,
      });
      await tailer.start(folder, 36_500);
      const immediateTitle = database.getSession(sessionId)?.title;
      const immediateSource = database.getSource(key);
      tailer.stop();
      registry.close();
      database.close();
      return {
        immediateTitle,
        immediateLineNo: immediateSource?.lineNo,
        immediateByteOffset: immediateSource?.byteOffset,
      };
    };

    expect(await runScenario('overwrite')).toEqual({
      immediateTitle: 'Important Title',
      immediateLineNo: 7,
      immediateByteOffset: 7,
    });
    expect(await runScenario('emptyRound2')).toEqual({
      immediateTitle: 'Important Title',
      immediateLineNo: 6,
      immediateByteOffset: 6,
    });
    expect(await runScenario('pauseAfterRound1')).toEqual({
      immediateTitle: 'Hello',
      immediateLineNo: undefined,
      immediateByteOffset: undefined,
    });
  });
});
