import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { buildSyntheticTranscript } from '@salidium/adapter-claude-code/testing';
import { codexAdapter } from '@salidium/adapter-codex';
import type { ProviderAdapter } from '@salidium/adapter-kit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildSyntheticRollout } from '../../../adapters/codex/src/testing/syntheticRollout.ts';
import { createLogger } from '../logging/logger.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { TranscriptTailer } from './transcriptTailer.ts';

/** A small repeatable generator, so a failing seed can be run again. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const storeError = () =>
  Object.assign(new Error('database or disk is full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 });

const FAILS = new Set([
  'transaction',
  'recordRawFingerprint',
  'upsertSource',
  'saveCheckpoint',
  'existingEventIds',
  'sessionTombstone',
  'isSessionTombstoned',
]);
/** A store that refuses calls while `outage` says so, before or in the middle of a transaction. */
function flaky(real: SqliteStore, outage: () => boolean, next: () => number): SqliteStore {
  return new Proxy(real, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== 'function') return value;
      const call = value.bind(target) as (...args: unknown[]) => unknown;
      if (!FAILS.has(String(key))) return call;
      return (...args: unknown[]) => {
        if (!outage() || next() < 0.4) return call(...args);
        if (key === 'transaction' && next() < 0.5)
          return call(() => {
            (args[0] as () => unknown)();
            throw storeError();
          });
        throw storeError();
      };
    },
  });
}

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'salidium-outage-'));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

interface Source {
  adapter: ProviderAdapter;
  sessionId: string;
  dir: string;
  name: string;
  text: string;
}
function claude(): Source {
  const built = buildSyntheticTranscript({ cwd: '/repo/app' });
  return {
    adapter: claudeCodeAdapter,
    sessionId: `claude-code:${built.sessionId}`,
    dir: join('.claude', 'projects', '-repo-app'),
    name: `${built.sessionId}.jsonl`,
    text: `${built.lines.join('\n')}\n`,
  };
}
function codex(): Source {
  const built = buildSyntheticRollout();
  const lines = built.lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)));
  return {
    adapter: codexAdapter,
    sessionId: `codex:${built.threadId}`,
    dir: join('.codex', 'sessions', '2026', '08', '16'),
    name: `rollout-2026-08-16T15-57-00-${built.threadId}.jsonl`,
    text: `${lines.join('\n')}\n`,
  };
}

async function run(source: Source, seed: number, faults: boolean) {
  const next = random(seed);
  const root = join(tmp, `${faults ? 'f' : 'c'}${seed}`);
  mkdirSync(join(root, source.dir), { recursive: true });
  const file = join(root, source.dir, source.name);
  writeFileSync(file, '');
  let down = false;
  let store!: SqliteStore;
  let registry!: SessionRegistry;
  let tailer!: TranscriptTailer;
  const open = () => {
    store = new SqliteStore(join(root, 'db.sqlite'));
    const seen = faults ? flaky(store, () => down, next) : store;
    registry = new SessionRegistry(seen);
    tailer = new TranscriptTailer({
      adapters: [source.adapter],
      registry,
      store: seen,
      log: createLogger('silent'),
      sweepIntervalMs: 20,
    });
    tailer.track(file);
  };
  const crash = () => {
    tailer.stop();
    registry.peek(source.sessionId)?.discard();
    store.close();
  };
  open();
  const sweep = setInterval(() => tailer.track(file), 15);
  let at = 0;
  while (at < source.text.length) {
    const size = 1 + Math.floor(next() * (source.text.length / 6));
    appendFileSync(file, source.text.slice(at, at + size));
    at += size;
    if (!faults) continue;
    down = next() < 0.6;
    await sleep(10 + Math.floor(next() * 40));
    if (next() < 0.25) {
      crash();
      open();
    }
  }
  down = false;
  const size = statSync(file).size;
  for (let i = 0; i < 200 && store.getSource(file)?.byteOffset !== size; i++) await sleep(20);
  registry.flushAll();
  const events = registry.eventsAfter(source.sessionId, -1);

  const usage = store.usageTotals(false);

  clearInterval(sweep);
  tailer.stop();
  registry.close();
  store.close();
  return {
    ids: events.map((event) => event.id),
    turns: events.filter((event) => event.kind === 'turn.started').length,

    usage: JSON.stringify(usage),
  };
}

describe('a database that refuses writes on and off while a session is read', () => {
  it.each([
    ['claude-code', claude],
    ['codex', codex],
  ] as const)(
    'loses nothing and doubles nothing for %s',
    async (_name, make) => {
      const source = make();
      const clean = await run(source, 0, false);
      expect(clean.ids.length).toBeGreaterThan(20);
      const wrong: string[] = [];
      for (let seed = 1; seed <= 25; seed++) {
        const got = await run(source, seed, true);
        const missing = clean.ids.filter((id) => !got.ids.includes(id)).length;
        const extra = got.ids.length - new Set(got.ids).size;
        const order = missing === 0 && got.ids.join() !== clean.ids.join();
        if (missing || extra || order || got.usage !== clean.usage)
          wrong.push(
            `seed ${seed}: missing ${missing}, doubled ${extra}, order ${order}, usage ${got.usage === clean.usage}`,
          );
      }
      expect(wrong).toEqual([]);
    },
    120_000,
  );
});
