import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ProviderAdapter } from '@salidium/adapter-kit';
import type { CanonicalEvent, SessionSummary } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../logging/logger.ts';
import { recordPath } from '../sessions/sessionPage.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { TranscriptTailer } from './transcriptTailer.ts';

const parsedByteLengths: number[] = [];

/** A minimal adapter: every JSON line `{ "n": <number> }` becomes an agent.message event. */
const lineAdapter: ProviderAdapter = {
  id: 'claude-code',
  sessionRoots: (home) => [join(home, 'root')],
  matchSessionFile: (path) =>
    path.endsWith('/s1.jsonl')
      ? { sessionId: 'claude-code:s1', providerSessionId: 's1' }
      : undefined,
  createRecordParser: (ctx) => ({
    parseRecord(line: string, lineNo: number): CanonicalEvent[] {
      parsedByteLengths.push(Buffer.byteLength(line));
      const parsed = JSON.parse(line) as { n: number };
      return [
        {
          id: `${ctx.sessionId}#msg:${parsed.n}`,
          sessionId: ctx.sessionId,
          ts: new Date(1_700_000_000_000 + lineNo).toISOString(),
          tsSource: 'provider',
          source: { provider: 'claude-code', channel: 'transcript' },
          kind: 'agent.message',
          text: `line ${parsed.n}`,
        },
      ];
    },
  }),
  parseHookPayload: () => [],
  transcriptPathFromHook: () => undefined,
};

let tmp: string;
let store: SqliteStore;
let registry: SessionRegistry;
let tailer: TranscriptTailer;
let file: string;

beforeEach(() => {
  parsedByteLengths.length = 0;
  tmp = mkdtempSync(join(tmpdir(), 'salidium-tail-'));
  mkdirSync(join(tmp, 'root'), { recursive: true });
  file = join(tmp, 'root', 's1.jsonl');
  store = new SqliteStore(join(tmp, 'db.sqlite'));
  registry = new SessionRegistry(store);
  tailer = new TranscriptTailer({
    adapters: [lineAdapter],
    registry,
    store,
    log: createLogger('silent'),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  tailer.stop();
  registry.close();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function messages(): Promise<string[]> {
  await sleep(150);
  return registry
    .eventsAfter('claude-code:s1', -1)
    .map((e) => (e.kind === 'agent.message' ? e.text : e.kind));
}

describe('TranscriptTailer', () => {
  it('discovers and backfills a provider root created after startup', async () => {
    tailer.stop();
    rmSync(join(tmp, 'root'), { recursive: true, force: true });
    tailer = new TranscriptTailer({
      adapters: [lineAdapter],
      registry,
      store,
      log: createLogger('silent'),
      rootDiscoveryIntervalMs: 20,
    });
    tailer.start(tmp, 30);

    mkdirSync(join(tmp, 'root'), { recursive: true });
    writeFileSync(file, '{"n":1}\n');

    const started = Date.now();
    while (registry.eventsAfter('claude-code:s1', -1).length === 0) {
      if (Date.now() - started > 2000) throw new Error('new provider root was not discovered');
      await sleep(10);
    }
    expect(await messages()).toEqual(['line 1']);
    expect(tailer.watchedCount).toBe(1);
  });

  it('backfills a newly-created root even when its filesystem watcher cannot attach', async () => {
    tailer.stop();
    rmSync(join(tmp, 'root'), { recursive: true, force: true });
    tailer = new TranscriptTailer({
      adapters: [lineAdapter],
      registry,
      store,
      log: createLogger('silent'),
      rootDiscoveryIntervalMs: 20,
      watchRoot: (() => {
        throw new Error('recursive watch unavailable');
      }) as typeof import('node:fs').watch,
    });
    tailer.start(tmp, 30);

    mkdirSync(join(tmp, 'root'), { recursive: true });
    writeFileSync(file, '{"n":1}\n');

    const started = Date.now();
    while (registry.eventsAfter('claude-code:s1', -1).length === 0) {
      if (Date.now() - started > 2000) throw new Error('unwatched root was not backfilled');
      await sleep(10);
    }
    expect(await messages()).toEqual(['line 1']);
  });

  it('goes on when something in the folder of an agent cannot be watched', async () => {
    await tailer.start(tmp, 30);
    symlinkSync('loop', join(tmp, 'root', 'loop'));
    await sleep(100);
    writeFileSync(file, '{"n":1}\n');
    await vi.waitFor(() =>
      expect(registry.eventsAfter('claude-code:s1', -1).map((e) => e.kind)).toEqual([
        'agent.message',
      ]),
    );
  });

  it('says why something new comes late, once, until every folder is watched', async () => {
    tailer.stop();
    let isFull = true;
    const warn = vi.fn();
    mkdirSync(join(tmp, 'other'));
    const watched = vi.fn((root: string) => {
      if (isFull && root.endsWith('other'))
        throw Object.assign(new Error('made up'), { code: 'ENOSPC' });
      return Object.assign(new EventEmitter(), { close() {} });
    });
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      tailer = new TranscriptTailer({
        adapters: [
          { ...lineAdapter, sessionRoots: (home) => [join(home, 'root'), join(home, 'other')] },
        ],
        registry,
        store,
        log: { ...createLogger('silent'), warn },
        watchRoot: watched as unknown as typeof import('node:fs').watch,
      });
      await tailer.start(tmp, 30);
      await vi.advanceTimersByTimeAsync(130_000);
      expect(watched.mock.calls.length).toBeGreaterThan(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(tailer.unwatched).toContain('raise fs.inotify.max_user_watches with sysctl');
      isFull = false;
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(61_000);
        expect(tailer.unwatched).toBeUndefined();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives other work a turn while it reads many small files', async () => {
    tailer.stop();
    let turn = 0;
    const readIn = new Map<number, number>();
    tailer = new TranscriptTailer({
      adapters: [
        {
          ...lineAdapter,
          matchSessionFile: (path) => {
            const id = basename(path, '.jsonl');
            return { sessionId: `claude-code:${id}`, providerSessionId: id };
          },
          createRecordParser: (ctx) => {
            const parser = lineAdapter.createRecordParser(ctx);
            return {
              parseRecord(line, lineNo) {
                // As long as a session of a few minutes takes.
                for (const end = performance.now() + 5; performance.now() < end; );
                readIn.set(turn, (readIn.get(turn) ?? 0) + 1);
                return parser.parseRecord(line, lineNo);
              },
            };
          },
        },
      ],
      registry,
      store,
      log: createLogger('silent'),
      // It would report the files that were written a moment ago once more, each in a turn of its own.
      watchRoot: (() =>
        Object.assign(new EventEmitter(), {
          close() {},
        })) as unknown as typeof import('node:fs').watch,
    });
    for (let n = 0; n < 40; n++) writeFileSync(join(tmp, 'root', `small${n}.jsonl`), '{"n":1}\n');
    let isRead = false;
    const others = () => {
      turn += 1;
      if (!isRead) setImmediate(others);
    };
    others();
    await tailer.start(tmp, 30);
    isRead = true;

    expect([...readIn.values()].reduce((sum, files) => sum + files)).toBe(40);
    expect(Math.max(...readIn.values())).toBeLessThanOrEqual(4);
  });

  it('keeps a few new lines of an open session in the same turn in which it reads them', async () => {
    writeFileSync(file, '{"n":1}\n');
    await tailer.start(tmp, 30);
    const read = new Promise<number | undefined>((resolve) => {
      const ingest = registry.ingest.bind(registry);
      vi.spyOn(registry, 'ingest').mockImplementation((...given) => {
        setImmediate(() => resolve(store.getSource(file)?.byteOffset));
        return ingest(...given);
      });
    });
    appendFileSync(file, '{"n":2}\n');
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 60_000);
    tailer.track(file);
    expect(await read).toBe(statSync(file).size);
  });

  it('persists accepted events before advancing the source cursor', async () => {
    writeFileSync(file, '{"n":1}\n');
    tailer.track(file);
    const started = Date.now();
    while (!store.getSource(file)) {
      if (Date.now() - started > 2000) throw new Error('source cursor was not persisted');
      await sleep(2);
    }

    expect(store.getSource(file)?.byteOffset).toBe(8);
    expect(store.latestSeq('claude-code:s1')).toBe(0);
  });

  it("never tracks transcripts written by Salidium's own explainer", async () => {
    const previousHome = process.env.SALIDIUM_HOME;
    const explainerFile = join(tmp, 'state', 'explainer', 's1.jsonl');
    try {
      process.env.SALIDIUM_HOME = join(tmp, 'state');
      mkdirSync(join(tmp, 'state', 'explainer'), { recursive: true });
      writeFileSync(explainerFile, '{"n":1}\n');
      tailer.track(explainerFile);
      await sleep(60);
      expect(tailer.watchedCount).toBe(0);
      expect(store.getSource(explainerFile)).toBeUndefined();
    } finally {
      if (previousHome === undefined) delete process.env.SALIDIUM_HOME;
      else process.env.SALIDIUM_HOME = previousHome;
    }
  });

  it('evicts idle parser state and recreates it when the source grows', async () => {
    tailer.stop();
    tailer = new TranscriptTailer({
      adapters: [lineAdapter],
      registry,
      store,
      log: createLogger('silent'),
      sweepIntervalMs: 10,
      sourceIdleMs: 20,
    });
    void tailer.start(tmp, 30);
    writeFileSync(file, '{"n":1}\n');
    tailer.track(file);
    expect(await messages()).toEqual(['line 1']);
    const started = Date.now();
    while (tailer.watchedCount !== 0) {
      if (Date.now() - started > 1000) throw new Error('idle parser state was not evicted');
      await sleep(10);
    }
    appendFileSync(file, '{"n":2}\n');
    tailer.track(file);
    expect(await messages()).toEqual(['line 1', 'line 2']);
  });

  it('keeps a missing durable re-ingestion job retryable until the provider file returns', async () => {
    store.upsertSource({
      path: file,
      sessionId: 'claude-code:s1',
      provider: 'claude-code',
      byteOffset: 8,
      lineNo: 1,
    });
    const source = store.getSource(file);
    if (!source) throw new Error('source cursor was not stored');
    store.enqueueReingest(source);
    tailer.start(tmp, 0);

    const missingStarted = Date.now();
    while (store.reingestJobs()[0]?.status !== 'missing') {
      if (Date.now() - missingStarted > 2000) throw new Error('missing job was not recorded');
      await sleep(10);
    }
    expect(store.pendingReingestJobs()[0]?.status).toBe('missing');

    tailer.stop();
    writeFileSync(file, '{"n":9}\n');
    tailer = new TranscriptTailer({
      adapters: [lineAdapter],
      registry,
      store,
      log: createLogger('silent'),
    });
    tailer.start(tmp, 0);
    const completedStarted = Date.now();
    while (store.reingestJobs()[0]?.status !== 'completed') {
      if (Date.now() - completedStarted > 2000)
        throw new Error('returned file was not re-ingested');
      await sleep(10);
    }
    expect(await messages()).toEqual(['line 9']);
    expect(store.reingestJobs()[0]?.attempts).toBe(2);
  });

  it('keeps an interrupted durable re-ingestion job retryable until the whole file is read', async () => {
    const records = `${Array.from({ length: 14_000 }, (_, index) =>
      JSON.stringify({ n: index, padding: 'x'.repeat(100) }),
    ).join('\n')}\n`;
    writeFileSync(file, records);
    store.enqueueReingest({
      path: file,
      sessionId: 'claude-code:s1',
      provider: 'claude-code',
      byteOffset: Buffer.byteLength(records),
      lineNo: 14_000,
    });

    const interrupted = tailer.start(tmp, 0);
    tailer.stop();
    await interrupted;

    expect(store.reingestJobs()[0]?.status).toBe('failed');
    expect(store.getSource(file)?.byteOffset ?? 0).toBeLessThan(statSync(file).size);

    tailer = new TranscriptTailer({
      adapters: [lineAdapter],
      registry,
      store,
      log: createLogger('silent'),
    });
    await tailer.start(tmp, 0);

    expect(store.reingestJobs()[0]?.status).toBe('completed');
    expect(store.getSource(file)?.byteOffset).toBe(statSync(file).size);
    expect(store.latestSeq('claude-code:s1')).toBe(13_999);
  });

  it('leaves the recovery cursor unchanged when the related flush fails', async () => {
    const transaction = store.transaction.bind(store);
    let failOnce = true;
    store.transaction = (<T>(fn: () => T): T => {
      if (failOnce) {
        failOnce = false;
        throw new Error('temporary write failure');
      }
      return transaction(fn);
    }) as typeof store.transaction;
    writeFileSync(file, '{"n":1}\n');

    tailer.track(file);
    await sleep(20);

    expect(registry.peek('claude-code:s1')?.state.latestSeq).toBe(0);
    expect(store.latestSeq('claude-code:s1')).toBe(-1);
    expect(store.getSource(file)).toBeUndefined();
    // The coordinator's retry can persist the event later, but advancing the cursor remains the
    // tailer's responsibility on a subsequent read/restart.
    await sleep(120);
    expect(store.latestSeq('claude-code:s1')).toBe(0);
    expect(store.getSource(file)).toBeUndefined();
  });

  describe('when the database refuses a write', () => {
    /** Records that name their line and hash, as the real adapters' do. */
    const fingerprinted: ProviderAdapter = {
      ...lineAdapter,
      createRecordParser: (ctx) => {
        const parser = lineAdapter.createRecordParser(ctx);
        return {
          parseRecord: (line, lineNo) =>
            parser.parseRecord(line, lineNo).map((event) => ({
              ...event,
              source: {
                ...event.source,
                ref: {
                  path: ctx.path,
                  line: lineNo,
                  recordHash: `sha256:${createHash('sha256').update(line).digest('hex')}`,
                },
              },
            })),
        };
      },
    };

    function restart(): void {
      tailer.stop();
      registry.close();
      store.close();
      store = new SqliteStore(join(tmp, 'db.sqlite'));
      registry = new SessionRegistry(store);
      tailer = new TranscriptTailer({
        adapters: [fingerprinted],
        registry,
        store,
        log: createLogger('silent'),
        sweepIntervalMs: 50,
      });
    }

    const stored = () =>
      store
        .eventsAfter('claude-code:s1', -1)
        .map((event) => (event.kind === 'agent.message' ? event.text : event.kind));

    it('keeps turns read while another process holds the lock after a restart', async () => {
      restart();
      writeFileSync(file, '{"n":1}\n{"n":2}\n');
      tailer.track(file);
      await messages();
      restart();

      appendFileSync(file, '{"n":3}\n');
      const other = new DatabaseSync(join(tmp, 'db.sqlite'));
      try {
        other.exec('BEGIN IMMEDIATE');
        tailer.track(file);
        // The store waits a second for the lock before it gives up, so the read has failed by now.
        await sleep(100);
        other.exec('COMMIT');
      } finally {
        other.close();
      }
      appendFileSync(file, '{"n":4}\n');
      tailer.track(file);
      await expect.poll(stored).toEqual(['line 1', 'line 2', 'line 3', 'line 4']);
      await expect.poll(() => store.getSource(file)?.byteOffset).toBe(statSync(file).size);
      restart();
      expect(stored()).toEqual(['line 1', 'line 2', 'line 3', 'line 4']);
    });

    it('reads the lines again when the store fails before it takes them', async () => {
      restart();
      await tailer.start(tmp, 0);
      const existing = store.existingEventIds.bind(store);
      let failures = 2;
      store.existingEventIds = (...args) => {
        if (failures-- > 0)
          throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' });
        return existing(...args);
      };
      writeFileSync(file, '{"n":1}\n{"n":2}\n');
      tailer.track(file);
      await expect.poll(stored).toEqual(['line 1', 'line 2']);
      await expect.poll(() => store.getSource(file)?.byteOffset).toBe(statSync(file).size);
    });

    it('goes on after an error that reading again would only repeat', async () => {
      restart();
      await tailer.start(tmp, 0);
      const existing = store.existingEventIds.bind(store);
      store.existingEventIds = (sessionId, ids) => {
        if (ids.some((id) => id.endsWith('msg:1'))) throw new Error('cannot apply this record');
        return existing(sessionId, ids);
      };
      writeFileSync(file, '{"n":1}\n');
      tailer.track(file);
      await sleep(150);
      appendFileSync(file, '{"n":2}\n');
      tailer.track(file);
      await expect.poll(stored).toEqual(['line 2']);
    });
  });

  it('delivers a record written across two appends exactly once', async () => {
    writeFileSync(file, '{"n":1}\n{"n":2');
    tailer.track(file);
    expect(await messages()).toEqual(['line 1']);
    appendFileSync(file, '}\n');
    tailer.track(file);
    expect(await messages()).toEqual(['line 1', 'line 2']);
    // Two unterminated fragments, then the newline: still exactly one record, offset never negative.
    appendFileSync(file, '{"n":');
    tailer.track(file);
    await sleep(100);
    appendFileSync(file, '3');
    tailer.track(file);
    await sleep(100);
    appendFileSync(file, '}\n{"n":4}\n');
    tailer.track(file);
    expect(await messages()).toEqual(['line 1', 'line 2', 'line 3', 'line 4']);
  });

  it('re-ingests from the start after truncation without duplicating events', async () => {
    writeFileSync(file, '{"n":1}\n{"n":2}\n');
    tailer.track(file);
    expect(await messages()).toEqual(['line 1', 'line 2']);
    writeFileSync(file, '{"n":1}\n'); // truncated / rewritten shorter
    tailer.track(file);
    await sleep(100);
    appendFileSync(file, '{"n":2}\n{"n":5}\n');
    tailer.track(file);
    expect(await messages()).toEqual(['line 1', 'line 2', 'line 5']);
  });

  it('bounds a hostile newline-free record, warns once, and recovers at the next record', async () => {
    tailer.stop();
    tailer = new TranscriptTailer({
      adapters: [lineAdapter],
      registry,
      store,
      log: createLogger('silent'),
      maxRecordBytes: 64,
    });
    writeFileSync(file, 'x'.repeat(80));
    tailer.track(file);
    await sleep(150);

    const first = registry.eventsAfter('claude-code:s1', -1);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      kind: 'ingest.warning',
      code: 'truncated-record',
      detail: 'provider record exceeded 64 bytes and was skipped',
    });
    expect(store.getSource(file)?.byteOffset).toBe(80);
    expect(parsedByteLengths).toEqual([]);

    // Restart from the durable cursor after the oversized record was still unterminated. The
    // tailer safely replays/dedupes its warning, discards through the newline, then resumes.
    tailer.stop();
    appendFileSync(file, `${'y'.repeat(100)}\n{"n":7}\n`);
    tailer = new TranscriptTailer({
      adapters: [lineAdapter],
      registry,
      store,
      log: createLogger('silent'),
      maxRecordBytes: 64,
    });
    tailer.track(file);
    expect(await messages()).toEqual(['ingest.warning', 'line 7']);
    expect(
      registry.eventsAfter('claude-code:s1', -1).filter((event) => event.kind === 'ingest.warning'),
    ).toHaveLength(1);
    expect(Math.max(...parsedByteLengths)).toBeLessThanOrEqual(64);
    expect(store.getSource(file)?.byteOffset).toBe(Buffer.byteLength(readFileForLength()));
  });
});

describe('a record that is too large, in the file of a session and in that of its helper', () => {
  const adapter: ProviderAdapter = {
    ...lineAdapter,
    matchSessionFile: (path) => ({
      sessionId: 'claude-code:s1',
      providerSessionId: 's1',
      ...(path.endsWith('/agent-h1.jsonl') ? { agentId: 'h1' } : {}),
    }),
  };
  const tooLong = `${'x'.repeat(80)}\n`;
  const WAIT = { timeout: 10_000 };
  const read = (path: string, text: string) => {
    writeFileSync(path, text);
    tailer.track(path);
  };
  const told = () =>
    registry
      .eventsAfter('claude-code:s1', -1)
      .map(({ id, source }) => [id.split('#')[1], source.ref?.path]);
  let helper: string;

  beforeEach(() => {
    helper = join(tmp, 'root', 'agent-h1.jsonl');
    tailer.stop();
    tailer = new TranscriptTailer({
      adapters: [adapter],
      registry,
      store,
      log: createLogger('silent'),
      maxRecordBytes: 64,
    });
  });

  it('is told for both, also on the same line', async () => {
    read(file, tooLong);
    await expect.poll(told, WAIT).toHaveLength(1);
    read(helper, tooLong);
    await expect.poll(told, WAIT).toEqual([
      ['ingest:warning:truncated-record:0', file],
      ['ingest:warning:truncated-record:h1:0', helper],
    ]);
  });

  it('is not told again for the helper when version 0.9.0 did, which gave it the short name', async () => {
    registry.ingest('claude-code:s1', [
      {
        id: 'claude-code:s1#ingest:warning:truncated-record:0',
        sessionId: 'claude-code:s1',
        ts: '2026-08-19T10:00:00.000Z',
        tsSource: 'ingest',
        source: {
          provider: 'claude-code',
          channel: 'transcript',
          ref: { path: helper, line: 0 },
        },
        kind: 'ingest.warning',
        code: 'truncated-record',
        detail: 'provider record exceeded 64 bytes and was skipped',
      },
    ]);
    read(helper, `${tooLong}{"n":1}\n`);
    await expect.poll(told, WAIT).toEqual([
      ['ingest:warning:truncated-record:0', helper],
      ['msg:1', undefined],
    ]);
  });
});

describe('the file of a session that is read for the first time', () => {
  const WAIT = { timeout: 10_000 };
  const read = (path: string, text: string) => {
    appendFileSync(path, text);
    tailer.track(path);
    return expect.poll(() => store.getSource(path)?.byteOffset, WAIT).toBe(statSync(path).size);
  };

  beforeEach(() => {
    tailer.stop();
    const adapter: ProviderAdapter = {
      ...lineAdapter,
      matchSessionFile: (path) => ({
        sessionId: 'claude-code:s1',
        providerSessionId: 's1',
        ...(path.endsWith('/agent-h1.jsonl') ? { agentId: 'h1' } : {}),
      }),
    };
    tailer = new TranscriptTailer({
      adapters: [adapter],
      registry,
      store,
      log: createLogger('silent'),
    });
  });

  it('is told to a page that waits, because no entry comes after it', async () => {
    const found: Array<string | undefined> = [];
    const look = (summary: SessionSummary) => found.push(recordPath(registry, summary));
    registry.subscribeSummaries(look);
    registry.subscribeAnnouncements(look);
    await read(file, '{"n":1}\n');
    expect(found.at(-1)).toBe(file);
  });

  it('is told once, and that of a helper never', async () => {
    const told: string[] = [];
    registry.subscribeAnnouncements(({ id }) => told.push(id));
    await read(join(tmp, 'root', 'agent-h1.jsonl'), '{"n":1}\n');
    expect(told).toEqual([]);
    await read(file, '{"n":2}\n');
    await read(file, '{"n":3}\n');
    expect(told).toEqual(['claude-code:s1']);
  });
});

function readFileForLength(): string {
  return `${'x'.repeat(80)}${'y'.repeat(100)}\n{"n":7}\n`;
}
