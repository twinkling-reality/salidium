import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { codexAdapter } from '@salidium/adapter-codex';
import type { ProviderAdapter } from '@salidium/adapter-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSyntheticRollout } from '../../../adapters/codex/src/testing/syntheticRollout.ts';
import { createLogger } from '../logging/logger.ts';
import { SessionPages } from '../sessions/sessionPage.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { COLLECTION_GAP_LEDGER_FILE } from './collectionGaps.ts';
import { readPausedIntervals } from './collectionState.ts';
import { TranscriptTailer } from './transcriptTailer.ts';

const THREAD = '01a00b4a-d527-75c2-bb45-000000000001';
const LATER = '01a00b4a-d527-75c2-bb45-000000000002';
const ASKED = [
  'Fix the flaky retry test and make the suite pass',
  'Also add a regression test for the timeout path',
  'And keep the retry cap at 5',
];

/** Files that were read from their first line on since the last start. */
let read: string[];

const codex: ProviderAdapter = {
  ...codexAdapter,
  createRecordParser(context) {
    const parser = codexAdapter.createRecordParser(context);
    return {
      parseRecord(line, no) {
        if (no === 0) read.push(context.path);
        return parser.parseRecord(line, no);
      },
    };
  },
};

/** Codex as version 0.9.0 reads its newest form: without what was asked and said. */
const older: ProviderAdapter = {
  ...codexAdapter,
  createRecordParser(context) {
    const parser = codexAdapter.createRecordParser(context);
    return {
      parseRecord: (line, no) =>
        parser
          .parseRecord(line, no)
          .filter(({ kind }) => kind !== 'turn.started' && kind !== 'agent.message'),
    };
  },
};

let home: string;
let store: SqliteStore;
let registry: SessionRegistry;
let tailer: TranscriptTailer;

const fileOf = (thread: string) =>
  join(home, '.codex/sessions/2026/08/16', `rollout-2026-08-16T15-57-00-${thread}.jsonl`);

function write(history: 'legacy' | 'paginated', threadId = THREAD): void {
  const { lines } = buildSyntheticRollout({ threadId, history });
  writeFileSync(fileOf(threadId), `${lines.join('\n')}\n`);
}

function open(adapter = codex): void {
  read = [];
  store = new SqliteStore(join(home, 'db.sqlite'));
  registry = new SessionRegistry(store);
  tailer = new TranscriptTailer({
    adapters: [adapter],
    registry,
    store,
    log: createLogger('silent'),
  });
}

function close(): void {
  tailer.stop();
  registry.close();
  store.close();
}

async function start(): Promise<void> {
  open();
  await tailer.start(home, 30);
}

async function restart(): Promise<void> {
  close();
  await start();
}

/** Version 0.9.0 reads what is new to the end of each file, and leaves the store as it does. */
async function readByOlder(): Promise<void> {
  open(older);
  await tailer.start(home, 30);
  close();
  const db = new DatabaseSync(join(home, 'db.sqlite'));
  db.exec("UPDATE sources SET updated_at = replace(updated_at, '+00:00', 'Z')");
  db.close();
}

const events = (thread = THREAD) => registry.eventsAfter(`codex:${thread}`, -1);
const asked = (thread = THREAD) =>
  events(thread).flatMap((e) => (e.kind === 'turn.started' ? [e.prompt] : []));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-read-once-more-'));
  mkdirSync(join(home, '.codex/sessions/2026/08/16'), { recursive: true });
});

afterEach(() => {
  close();
  rmSync(home, { recursive: true, force: true });
});

describe('a session of the newest Codex that version 0.9.0 read without its words', () => {
  it('gets them after the update, once, and nothing twice', async () => {
    write('paginated');
    await readByOlder();
    open();
    const known = events().map(({ id }) => id);
    expect(asked()).toEqual([]);
    expect(known.length).toBeGreaterThan(10);

    await restart();
    expect(asked()).toEqual(ASKED);
    const ids = events().map(({ id }) => id);
    expect(ids.slice(0, known.length)).toEqual(known);
    expect(new Set(ids).size).toBe(ids.length);
    expect(read).toEqual([fileOf(THREAD)]);

    await restart();
    expect(read).toEqual([]);
    expect(events()).toHaveLength(ids.length);
  });

  it('gets them also when the person went back to 0.9.0 for a while', async () => {
    write('paginated');
    await start();
    expect(asked()).toEqual(ASKED);
    close();

    write('paginated', LATER);
    await readByOlder();
    await start();
    expect(asked(LATER)).toEqual(ASKED);
  });

  it('stays deleted when the person deleted it', async () => {
    write('paginated');
    await readByOlder();
    open();
    registry.forget(`codex:${THREAD}`);
    await restart();
    expect(read).toEqual([]);
    expect(store.getSession(`codex:${THREAD}`)).toBeUndefined();
  });

  it('stays archived until somebody goes on in it', async () => {
    const { lines } = buildSyntheticRollout({ threadId: THREAD, history: 'paginated' });
    const said = lines.findLastIndex((line) => line.includes('"AgentMessage"'));
    const upTo = (end: number) =>
      writeFileSync(fileOf(THREAD), `${lines.slice(0, end).join('\n')}\n`);
    upTo(said + 1);
    await readByOlder();
    open();
    const id = `codex:${THREAD}`;
    const last = () => registry.summaryOf(id)?.lastEventAt ?? '';
    const before = last();
    registry.pages.putAway(id, '2026-08-17T10:00:00.000Z', before);

    await restart();
    expect(last() > before).toBe(true);
    expect(registry.pages.putAwayOf(id)?.lastEventAt).toBe(last());

    const goesOn = lines[said]?.replace(
      /"timestamp":"[^"]+"/,
      '"timestamp":"2026-08-17T11:00:00.000Z"',
    );
    lines.splice(said + 1, lines.length, goesOn?.replace(/"id":"[^"]+"/, '"id":"msg_later"') ?? '');
    upTo(said + 2);
    await restart();
    expect(last()).toBe('2026-08-17T11:00:00.000Z');
    expect(registry.pages.putAwayOf(id)?.lastEventAt).not.toBe(last());
  });

  it('is the only one that is read again: not an older form, and none that is new', async () => {
    write('legacy');
    await readByOlder();
    write('paginated', LATER);
    await start();
    expect(asked(LATER)).toEqual(ASKED);
    expect(read).toEqual([fileOf(LATER)]);
    // Nor is the older form looked at again at the next start.
    expect(store.nextReadByOlder('codex', '')).toBeUndefined();
  });

  it('comes after a session that is new, because it is mostly over', async () => {
    write('paginated');
    await readByOlder();
    write('paginated', LATER);
    // The newest of the two on the disk is the one that is known already.
    utimesSync(fileOf(LATER), new Date(), new Date(Date.now() - 60_000));
    await start();
    expect(read).toEqual([fileOf(LATER), fileOf(THREAD)]);
  });

  it('waits for the end of the pause, when Salidium is paused at the first start', async () => {
    write('paginated');
    await readByOlder();
    open();
    tailer.pause();
    await tailer.start(home, 30);
    expect(asked()).toEqual([]);

    tailer.resume();
    await vi.waitFor(() => expect(asked()).toEqual(ASKED));
    expect(read).toEqual([fileOf(THREAD)]);
  });

  it('waits for the next start when nothing can be written, and that start is none that failed', async () => {
    write('paginated');
    await readByOlder();
    open();
    store.enqueueReingest = () => {
      throw new Error('database or disk is full');
    };
    await expect(tailer.start(home, 30)).resolves.toBeUndefined();
    expect(asked()).toEqual([]);

    await restart();
    expect(asked()).toEqual(ASKED);
  });

  it('holds up no new session when it was broken off and nothing can be written after that', async () => {
    write('paginated');
    await readByOlder();
    open();
    // Salidium ends before the job is done.
    store.finishReingestJob = () => tailer.stop();
    await tailer.start(home, 30);
    expect(store.pendingReingestJobs()).toHaveLength(1);
    close();

    write('paginated', LATER);
    open();
    store.startReingestJob = () => {
      throw new Error('database or disk is full');
    };
    await expect(tailer.start(home, 30)).resolves.toBeUndefined();
    expect(asked(LATER)).toEqual(ASKED);
  });

  it('is looked for once when a pause ends while that goes on', async () => {
    write('paginated');
    write('paginated', LATER);
    await readByOlder();
    open();
    // The end of the pause looks through the folders first, and that can be over at once.
    const scans = tailer as unknown as { scanRoots(): Promise<void> };
    vi.spyOn(scans, 'scanRoots').mockResolvedValue();
    const nextReadByOlder = store.nextReadByOlder.bind(store);
    const looks: string[] = [];
    store.nextReadByOlder = (provider, after) => {
      if (looks.push(after) === 1) {
        tailer.pause();
        tailer.resume();
      }
      return nextReadByOlder(provider, after);
    };
    await tailer.start(home, 30);
    expect(looks).toEqual(['', fileOf(THREAD), fileOf(LATER)]);
    expect(read).toEqual([fileOf(THREAD), fileOf(LATER)]);
  });

  it.each(['stop', 'pause'] as const)('is not looked for any more after a %s', async (ends) => {
    write('legacy');
    write('legacy', LATER);
    await readByOlder();
    open();
    const nextReadByOlder = store.nextReadByOlder.bind(store);
    const looks: string[] = [];
    store.nextReadByOlder = (provider, after) => {
      looks.push(after);
      tailer[ends]();
      return nextReadByOlder(provider, after);
    };
    await tailer.start(home, 30);
    expect(looks).toEqual(['']);
  });

  it('leaves a turn for other work also between files that need no second reading', async () => {
    write('legacy');
    write('legacy', LATER);
    await readByOlder();
    open();
    let turn = 0;
    let counting: NodeJS.Immediate | undefined;
    const next = () => {
      turn += 1;
      counting = setImmediate(next);
    };
    const turns: number[] = [];
    const nextReadByOlder = store.nextReadByOlder.bind(store);
    store.nextReadByOlder = (...args) => {
      if (!counting) next();
      turns.push(turn);
      return nextReadByOlder(...args);
    };
    await tailer.start(home, 30);
    clearImmediate(counting);
    expect(turns).toHaveLength(3);
    expect(new Set(turns).size).toBe(3);
  });

  it.each(['collection-paused', 'collection-stopped'])(
    'gets no words from a time that version 0.9.0 wrote down as %s, when it may have been paused',
    async (reason) => {
      write('paginated');
      await start();
      const [first, second, third] = events().flatMap((e) => (e.kind === 'turn.started' ? e : []));
      close();
      rmSync(join(home, 'db.sqlite'));
      await readByOlder();
      const paused = {
        ...{ reason, firstDroppedAt: second?.ts, recoveredAt: second?.ts },
        ...{ provider: null, event: null, pressure: null, exactCount: null },
      };
      const ledger = { version: 1, omittedEpisodes: 0, episodes: [paused] };
      writeFileSync(join(home, COLLECTION_GAP_LEDGER_FILE), JSON.stringify(ledger));
      open();
      registry.setPauses(readPausedIntervals(home), undefined);
      await tailer.start(home, 30);
      expect([first, third].every(Boolean)).toBe(true);
      expect(asked()).toEqual([ASKED[0], ASKED[2]]);
      expect(JSON.stringify(events())).not.toContain(ASKED[1]);

      // Nobody knows whether it was a pause, so the page tells of none.
      const pages = new SessionPages(registry);
      expect(pages.page(`codex:${THREAD}`)?.facts.pauses).toEqual([]);
      pages.close();
    },
  );

  it('is read at the next start, when Salidium ends in the middle of it', async () => {
    write('paginated');
    await readByOlder();
    // Older than the days that a start looks back on its own.
    utimesSync(fileOf(THREAD), 0, 0);
    open({
      ...codex,
      createRecordParser(context) {
        tailer.stop();
        return codex.createRecordParser(context);
      },
    });
    await tailer.start(home, 30);
    expect(asked()).toEqual([]);

    await restart();
    expect(asked()).toEqual(ASKED);
  });

  it('leaves a turn for other work after each file, so that the page gets its answers', async () => {
    write('paginated');
    write('paginated', LATER);
    await readByOlder();
    let turn = 0;
    const next = () => {
      turn += 1;
      counting = setImmediate(next);
    };
    let counting = setImmediate(next);
    const turns: number[] = [];
    open({
      ...codex,
      createRecordParser(context) {
        turns.push(turn);
        return codex.createRecordParser(context);
      },
    });
    await tailer.start(home, 30);
    clearImmediate(counting);
    expect(turns).toHaveLength(2);
    expect(turns[1]).toBeGreaterThan(turns[0] ?? 0);
  });

  it('waits for its file, when that cannot be reached at the first start', async () => {
    write('paginated');
    await readByOlder();
    renameSync(join(home, '.codex'), join(home, 'away'));
    await start();
    expect(asked()).toEqual([]);

    renameSync(join(home, 'away'), join(home, '.codex'));
    await restart();
    expect(asked()).toEqual(ASKED);
  });

  it('does not enqueue Codex rollouts when Codex is not an enabled adapter', async () => {
    write('paginated');
    await readByOlder();
    read = [];
    store = new SqliteStore(join(home, 'db.sqlite'));
    registry = new SessionRegistry(store);
    const claudeOnly: ProviderAdapter = {
      id: 'claude-code',
      sessionRoots: () => [],
      matchSessionFile: () => undefined,
      createRecordParser: () => ({ parseRecord: () => [] }),
      parseHookPayload: () => [],
      transcriptPathFromHook: () => undefined,
    };
    tailer = new TranscriptTailer({
      adapters: [claudeOnly],
      registry,
      store,
      log: createLogger('silent'),
    });
    await tailer.start(home, 30);
    expect(store.reingestJobs()).toEqual([]);
    expect(store.nextReadByOlder('codex', '')).toBeDefined();
  });

  it('detects paginated mode when the first session_meta line exceeds 256 KB', async () => {
    const { lines } = buildSyntheticRollout({ threadId: THREAD, history: 'paginated' });
    const meta = JSON.parse(lines[0] ?? '{}') as { payload?: Record<string, unknown> };
    const { history_mode: _old, ...restPayload } = meta.payload ?? {};
    const expandedMeta = JSON.stringify({
      ...meta,
      payload: {
        ...restPayload,
        padding: 'x'.repeat(270 * 1024),
        history_mode: 'paginated',
      },
    });
    // Put history_mode after the 256 KB padding so the old single-chunk read misses it.
    const rest = lines.slice(1).join('\n');
    writeFileSync(fileOf(THREAD), `${expandedMeta}\n${rest}\n`);
    await readByOlder();
    utimesSync(fileOf(THREAD), 0, 0);
    open();
    await tailer.start(home, 30);
    expect(asked()).toEqual(ASKED);
  });
});

describe('an older session that Codex has written down again in its newer form', () => {
  /** `codex migrate-rollouts` numbers the items, and keeps the times and all other lines. */
  const writtenAgain = () => {
    const { lines } = buildSyntheticRollout({ threadId: THREAD, history: 'paginated' });
    return `${lines.join('\n').replace(/"id":"msg_(\d+)"/g, '"id":"item-$1"')}\n`;
  };
  const told = () =>
    events().flatMap((e) => {
      if (e.kind === 'turn.started') return [e.prompt];
      if (e.kind === 'agent.message') return [e.text];
      return e.kind === 'compaction' ? ['compacted'] : [];
    });

  it('has its requests, words and compactions once', async () => {
    write('legacy');
    await start();
    const once = told();
    expect(once).toEqual(expect.arrayContaining([...ASKED, 'compacted']));
    writeFileSync(fileOf(THREAD), writtenAgain());
    await restart();
    expect(read).toEqual([fileOf(THREAD)]);
    expect(told()).toEqual(once);
  });

  it('has them once also when nothing was saved in between', () => {
    const legacy = buildSyntheticRollout({ threadId: THREAD, history: 'legacy' }).lines;
    const id = `codex:${THREAD}`;
    const reads = (lines: string[]) => {
      const path = fileOf(THREAD);
      const context = { sessionId: id, providerSessionId: THREAD, path, observedAt: '' };
      const parser = codexAdapter.createRecordParser(context);
      registry.ingest(
        id,
        lines.flatMap((line, no) => parser.parseRecord(line, no)),
      );
    };
    open();
    reads(legacy);
    expect(store.latestSeq(id)).toBe(-1);
    reads(writtenAgain().trim().split('\n'));
    registry.flush(id);
    const twice = told();
    expect(twice).toEqual(expect.arrayContaining([...ASKED, 'compacted']));
    expect(new Set(twice).size).toBe(twice.length);
  });

  it('has them once also where version 0.9.0 stored a secret in them that is hidden now', async () => {
    const [said, curl] = ['Adding a timeout regression test.', 'curl -u me:'];
    const withSecret = (file: string) => file.replaceAll(said, `${curl}Kq83hdPz71xx ${said}`);
    const { lines } = buildSyntheticRollout({ threadId: THREAD, history: 'legacy' });
    writeFileSync(fileOf(THREAD), withSecret(`${lines.join('\n')}\n`));
    await start();
    const once = told();
    close();
    const db = new DatabaseSync(join(home, 'db.sqlite'));
    const { changes } = db
      .prepare('UPDATE events SET json = replace(json, ?, ?) WHERE json LIKE ?')
      .run(`${curl}[PASSWORD#1]`, `${curl}Kq83hdPz71xx`, `%${curl}[PASSWORD#1]%`);
    db.close();
    expect(changes).toBeGreaterThan(0);
    writeFileSync(fileOf(THREAD), withSecret(writtenAgain()));
    await start();
    expect(told()).toHaveLength(once.length);
  });

  it('has them all when it was not read before, and what comes after that', async () => {
    write('legacy');
    await start();
    const once = told();
    close();
    rmSync(join(home, 'db.sqlite'));
    writeFileSync(fileOf(THREAD), writtenAgain());
    await start();
    expect(told()).toEqual(once);

    const item = {
      type: 'AgentMessage',
      id: 'item-99',
      content: [{ type: 'Text', text: 'More.' }],
    };
    const payload = { type: 'item_completed', thread_id: THREAD, item };
    const line = { timestamp: '2026-08-17T12:00:00.000Z', type: 'event_msg', payload };
    writeFileSync(fileOf(THREAD), `${writtenAgain()}${JSON.stringify(line)}\n`);
    await restart();
    expect(told()).toEqual([...once, 'More.']);
  });
});
