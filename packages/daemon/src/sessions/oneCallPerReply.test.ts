import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import { codexAdapter } from '@salidium/adapter-codex';
import type { CanonicalEvent, ExplainerCadence } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { explainWithStatus } from '../enrich/explainer.ts';
import type { ExplainerBackend } from '../enrich/explainerBackends.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { IDLE_END_MS, OTHER_WAY_MS } from './sessionCoordinator.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/*
 * Somebody pays for each explanation. The end of a reply is told twice, by a hook and by the
 * record of the provider, in either order and up to some seconds apart. That is one reply, so it
 * is one call, and the call has what both of them tell.
 */

const ID = '55555555-5555-4555-8555-555555555555';
const AT = Date.parse('2026-08-16T10:00:00.000Z');
const at = (seconds: number) => new Date(AT + seconds * 1000).toISOString();

const FOUND = 'Found the cause: the discount is taken off twice.';
const DONE = 'The total is right now.';
const NEXT_FOUND = 'The receipt has its own sum.';
const NEXT = 'The receipt shows it as well.';

/** One session, as its provider tells it: a hook tells what stands in capitals, the record the rest. */
interface Told {
  id: string;
  ask: CanonicalEvent[];
  ASK: CanonicalEvent[];
  /** What the agent says while it works, which no hook tells. */
  found: CanonicalEvent[];
  done: CanonicalEvent[];
  DONE: CanonicalEvent[];
  /** A stop hook sent the agent back to work, and then it ended for good. */
  BACK: CanonicalEvent[];
  DONE_NOW: CanonicalEvent[];
  nextAsk: CanonicalEvent[];
  NEXT_ASK: CanonicalEvent[];
  nextFound: CanonicalEvent[];
  nextDone: CanonicalEvent[];
  NEXT_DONE: CanonicalEvent[];
  OVER: CanonicalEvent[];
}

const common = { session_id: ID, cwd: '/w/shop' };
const check = { tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 'c1' };
const CHECKED = 'The total is right now, and the tests say so.';

function claude(): Told {
  const id = `claude-code:${ID}`;
  const hook = (name: string, turn: string, seconds: number, payload: object = {}) =>
    claudeCodeAdapter.parseHookPayload(
      { ...common, prompt_id: turn, hook_event_name: name, ...payload },
      { receivedAt: at(seconds), run: `1-${seconds}-aa` },
    );
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: id,
    providerSessionId: ID,
    path: '/t/main.jsonl',
    observedAt: at(0),
  });
  let line = 0;
  const record = (seconds: number, entry: object) => {
    line += 1;
    const named = { cwd: '/w/shop', sessionId: ID, uuid: `u${line}`, timestamp: at(seconds) };
    return parser.parseRecord(JSON.stringify({ ...named, ...entry }), line);
  };
  const user = (seconds: number, promptId: string, content: string) =>
    record(seconds, { type: 'user', promptId, message: { role: 'user', content } });
  const agent = (seconds: number, text: string, stop_reason: string) =>
    record(seconds, {
      type: 'assistant',
      message: {
        id: `m${seconds}`,
        role: 'assistant',
        content: [{ type: 'text', text }],
        stop_reason,
      },
    });
  // In the order of the file, because the parser goes on from the line before.
  return {
    id,
    ASK: hook('UserPromptSubmit', 'p1', 0, { prompt: 'Fix the total' }),
    ask: user(0, 'p1', 'Fix the total'),
    found: agent(5, FOUND, 'tool_use'),
    done: agent(10, DONE, 'end_turn'),
    DONE: hook('Stop', 'p1', 10.2, { last_assistant_message: DONE }),
    BACK: hook('PreToolUse', 'p1', 11, check),
    DONE_NOW: hook('Stop', 'p1', 14, { last_assistant_message: CHECKED }),
    NEXT_ASK: hook('UserPromptSubmit', 'p2', 20, { prompt: 'And the receipt?' }),
    nextAsk: user(20, 'p2', 'And the receipt?'),
    nextFound: agent(25, NEXT_FOUND, 'tool_use'),
    nextDone: agent(30, NEXT, 'end_turn'),
    NEXT_DONE: hook('Stop', 'p2', 30.2, { last_assistant_message: NEXT }),
    OVER: hook('SessionEnd', 'p1', 10.3, { reason: 'other' }),
  };
}

function codex(): Told {
  const id = `codex:${ID}`;
  const hook = (name: string, turn: string, seconds: number, payload: object = {}) =>
    codexAdapter.parseHookPayload(
      { ...common, turn_id: turn, hook_event_name: name, ...payload },
      { receivedAt: at(seconds), run: `1-${seconds}-aa` },
    );
  const parser = codexAdapter.createRecordParser({
    sessionId: id,
    providerSessionId: ID,
    path: '/t/rollout.jsonl',
    observedAt: at(0),
  });
  let line = 0;
  const record = (seconds: number, payload: object) => {
    line += 1;
    const entry = { timestamp: at(seconds), type: 'event_msg', payload };
    return parser.parseRecord(JSON.stringify(entry), line);
  };
  const ask = (seconds: number, turn_id: string, message: string) => [
    ...record(seconds, { type: 'task_started', turn_id }),
    ...record(seconds, { type: 'user_message', message }),
  ];
  const done = (seconds: number, turn_id: string, message: string) => [
    ...record(seconds, { type: 'agent_message', message, phase: 'final_answer' }),
    ...record(seconds, { type: 'task_complete', turn_id, last_agent_message: message }),
  ];
  return {
    id,
    ASK: hook('UserPromptSubmit', 't1', 0, { prompt: 'Fix the total' }),
    ask: ask(0, 't1', 'Fix the total'),
    found: record(5, { type: 'agent_message', message: FOUND, phase: 'commentary' }),
    done: done(10, 't1', DONE),
    DONE: hook('Stop', 't1', 10.2, { last_assistant_message: DONE }),
    BACK: hook('PreToolUse', 't1', 11, check),
    DONE_NOW: hook('Stop', 't1', 14, { last_assistant_message: CHECKED }),
    NEXT_ASK: hook('UserPromptSubmit', 't2', 20, { prompt: 'And the receipt?' }),
    nextAsk: ask(20, 't2', 'And the receipt?'),
    nextFound: record(25, { type: 'agent_message', message: NEXT_FOUND, phase: 'commentary' }),
    nextDone: done(30, 't2', NEXT),
    NEXT_DONE: hook('Stop', 't2', 30.2, { last_assistant_message: NEXT }),
    OVER: hook('SessionEnd', 't1', 10.3, { reason: 'other' }),
  };
}

/** What the helper was asked, in order. It answers when the test says so. */
let asked: string[] = [];
let answers: Array<{ answer: (output: string) => void; fail: () => void }> = [];

const helper: ExplainerBackend = {
  id: 'made-up',
  isAvailable: () => true,
  generate({ evidence }) {
    asked.push(evidence);
    return new Promise((resolve, reject) => {
      answers.push({
        answer: (output) => resolve({ output, model: 'made-up' }),
        fail: () => reject(new Error('made up')),
      });
    });
  },
};

const WRITTEN = JSON.stringify({
  what: { summary: 'The total was wrong.', currently: null },
  why: { summary: 'The discount counted twice.', lanes: [], chain: ['counted twice'] },
  how: { summary: 'It counts once.', root: null, steps: ['count once'] },
  approachChange: null,
});

const settled = () => new Promise((resolve) => setImmediate(resolve));
async function answered(how: 'well' | 'failed' = 'well'): Promise<void> {
  const next = answers.shift();
  if (!next) throw new Error('nothing was asked that could be answered');
  if (how === 'well') next.answer(WRITTEN);
  else next.fail();
  await settled();
}
/** Nothing is due any more that somebody would have to pay for. */
async function never(): Promise<void> {
  vi.advanceTimersByTime(2 * IDLE_END_MS);
  await settled();
}

let home = '';
let store: SqliteStore;
let registry: SessionRegistry;
const started = (cadence: ExplainerCadence, explainSince = at(-60), now = AT + 15_000) =>
  new SessionRegistry(store, {
    explainerCadence: cadence,
    explainSession: (state, signal) => explainWithStatus(state, { backend: helper, signal }),
    explainSince,
    now: () => now,
  });

beforeEach(() => {
  // Only what the coordinator waits with. A promise still comes to its end by itself.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  asked = [];
  answers = [];
  home = mkdtempSync(join(tmpdir(), 'salidium-one-call-'));
  store = new SqliteStore(join(home, 'db'));
  registry = started('turn');
});
afterEach(() => {
  registry.close();
  store.close();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
});

describe.each([
  ['Claude Code', claude],
  ['Codex', codex],
])('a reply of %s', (_, provider) => {
  it.each(['the record', 'the hook'])('is one call when %s tells its end first', async (first) => {
    const told = provider();
    const record = [...told.found, ...told.done];
    const [one, other] = first === 'the hook' ? [told.DONE, record] : [record, told.DONE];
    registry.ingest(told.id, told.ASK);
    registry.ingest(told.id, told.ask);
    registry.ingest(told.id, one);
    await settled();
    expect(asked).toEqual([]);
    registry.ingest(told.id, other);
    expect(asked).toHaveLength(1);
    // The words that only the record has are in it, whichever way was the first.
    expect(asked[0]).toContain(FOUND);
    expect(asked[0]).toContain(DONE);
    await answered();
    await never();
    expect(asked).toHaveLength(1);
  });

  it('is one call at once when no hook tells anything', async () => {
    const told = provider();
    registry.ingest(told.id, [...told.ask, ...told.found, ...told.done]);
    expect(asked).toHaveLength(1);
    await answered();
    registry.ingest(told.id, [...told.nextAsk, ...told.nextDone]);
    expect(asked).toHaveLength(2);
    await answered();
    await never();
    expect(asked).toHaveLength(2);
  });

  it.each(['the record', 'the hook'])('is one call when only %s tells its end', async (way) => {
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
    registry.ingest(told.id, way === 'the hook' ? told.DONE : told.done);
    vi.advanceTimersByTime(OTHER_WAY_MS - 1);
    expect(asked).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(DONE);
    await answered();
    await never();
    expect(asked).toHaveLength(1);
  });

  it.each([
    ['the record', 'under way'],
    ['the record', 'over'],
    ['the record', 'over and the next request at work'],
    ['the hook', 'under way'],
    ['the hook', 'over'],
    ['the hook', 'over and the next request at work'],
  ])('is not asked about again when %s comes while the call is %s', async (late, call) => {
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
    registry.ingest(told.id, late === 'the hook' ? told.done : told.DONE);
    vi.advanceTimersByTime(OTHER_WAY_MS);
    expect(asked).toHaveLength(1);
    if (call !== 'under way') await answered();
    const next = call === 'under way' || call === 'over' ? [] : [told.nextAsk, told.nextFound];
    if (late === 'the hook') {
      registry.ingest(told.id, next.flat());
      registry.ingest(told.id, told.DONE);
    } else {
      registry.ingest(told.id, [...told.done, ...next.flat()]);
    }
    if (call === 'under way') await answered();
    await never();
    expect(asked).toHaveLength(1);
  });

  it.each(['under way', 'over'])(
    'is told once more when the late way brings new words while the call is %s',
    async (call) => {
      const told = provider();
      registry.ingest(told.id, [...told.ASK, ...told.ask]);
      registry.ingest(told.id, told.DONE);
      vi.advanceTimersByTime(OTHER_WAY_MS);
      expect(asked).toHaveLength(1);
      expect(asked[0]).not.toContain(FOUND);
      if (call === 'over') await answered();
      registry.ingest(told.id, [...told.found, ...told.done]);
      if (call === 'under way') {
        expect(asked).toHaveLength(1);
        await answered();
      }
      expect(asked).toHaveLength(2);
      expect(asked[1]).toContain(FOUND);
      await answered();
      await never();
      expect(asked).toHaveLength(2);
    },
  );

  it('is asked about when it is over, and not when a stop hook sent the agent back', async () => {
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
    registry.ingest(told.id, told.DONE);
    registry.ingest(told.id, told.BACK);
    vi.advanceTimersByTime(OTHER_WAY_MS);
    expect(asked).toEqual([]);
    registry.ingest(told.id, told.DONE_NOW);
    vi.advanceTimersByTime(OTHER_WAY_MS);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(CHECKED);
    await answered();
    await never();
    expect(asked).toHaveLength(1);
  });

  it('that ended while another one was explained is told with one more call', async () => {
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
    registry.ingest(told.id, told.done);
    registry.ingest(told.id, told.DONE);
    expect(asked).toHaveLength(1);
    registry.ingest(told.id, told.NEXT_ASK);
    registry.ingest(told.id, told.NEXT_DONE);
    registry.ingest(told.id, [...told.nextAsk, ...told.nextDone]);
    expect(asked).toHaveLength(1);
    await answered();
    expect(asked).toHaveLength(2);
    expect(JSON.parse(asked[1] ?? '')).toMatchObject({ ask: 'And the receipt?' });
    expect(asked[1]).toContain(NEXT);
    await answered();
    await never();
    expect(asked).toHaveLength(2);
  });

  it('that ended while another one was explained waits for its other way too', async () => {
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
    registry.ingest(told.id, told.DONE);
    vi.advanceTimersByTime(OTHER_WAY_MS);
    // Both ways have told the first end by now, which would be a reason to ask once more.
    registry.ingest(told.id, told.done);
    registry.ingest(told.id, told.NEXT_ASK);
    registry.ingest(told.id, told.NEXT_DONE);
    await answered();
    expect(asked).toHaveLength(1);
    registry.ingest(told.id, [...told.nextAsk, ...told.nextFound, ...told.nextDone]);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain(NEXT_FOUND);
    await answered();
    await never();
    expect(asked).toHaveLength(2);
  });

  it('is what its call is about, also when the next request came right behind it', async () => {
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
    registry.ingest(told.id, told.DONE);
    // One reading of the file, in which the next request stands already.
    registry.ingest(told.id, [...told.done, ...told.nextAsk]);
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0] ?? '')).toMatchObject({ ask: 'Fix the total' });
    await answered();
    registry.ingest(told.id, told.NEXT_ASK);
    registry.ingest(told.id, told.nextDone);
    registry.ingest(told.id, told.NEXT_DONE);
    expect(asked).toHaveLength(2);
    expect(JSON.parse(asked[1] ?? '')).toMatchObject({ ask: 'And the receipt?' });
    await answered();
    await never();
    expect(asked).toHaveLength(2);
  });

  it.each(['failed', 'stopped'])(
    'whose call %s is not asked about again by the other way, and the next one is',
    async (how) => {
      const told = provider();
      registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
      registry.ingest(told.id, told.done);
      vi.advanceTimersByTime(OTHER_WAY_MS);
      expect(asked).toHaveLength(1);
      if (how === 'stopped') {
        registry.setExplainerCadence('off');
        registry.setExplainerCadence('turn');
      }
      await answered('failed');
      registry.ingest(told.id, told.DONE);
      await never();
      expect(asked).toHaveLength(1);
      registry.ingest(told.id, told.NEXT_ASK);
      registry.ingest(told.id, told.NEXT_DONE);
      registry.ingest(told.id, [...told.nextAsk, ...told.nextDone]);
      expect(asked).toHaveLength(2);
    },
  );

  it('is one call at the end of the session, with what the record told after that end', async () => {
    registry.close();
    registry = started('session');
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask]);
    registry.ingest(told.id, told.DONE);
    registry.ingest(told.id, told.OVER);
    await settled();
    expect(asked).toEqual([]);
    registry.ingest(told.id, [...told.found, ...told.done]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(FOUND);
    await answered();
    // Neither the silence after it nor another end of the same session is a new one.
    await never();
    registry.ingest(told.id, claudeOver(told));
    await never();
    expect(asked).toHaveLength(1);
  });

  it('is not explained as the end of the session while the agent works on the next one', async () => {
    registry.close();
    registry = started('session');
    const told = provider();
    registry.ingest(told.id, [...told.ask, ...told.done]);
    vi.advanceTimersByTime(IDLE_END_MS - 1);
    registry.ingest(told.id, told.nextAsk);
    vi.advanceTimersByTime(IDLE_END_MS - 1);
    registry.ingest(told.id, told.nextFound);
    vi.advanceTimersByTime(IDLE_END_MS - 1);
    await settled();
    expect(asked).toEqual([]);
    registry.ingest(told.id, told.nextDone);
    await never();
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0] ?? '')).toMatchObject({ ask: 'And the receipt?' });
  });

  it.each(['answered', 'failed'])(
    'whose call was %s is not asked about again after a restart with the next one at work',
    async (how) => {
      const told = provider();
      registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
      registry.ingest(told.id, told.done);
      vi.advanceTimersByTime(OTHER_WAY_MS);
      await answered(how === 'answered' ? 'well' : 'failed');
      registry.ingest(told.id, [...told.nextAsk, ...told.nextFound]);
      registry.close();
      registry = started('turn');
      registry.ingest(told.id, told.DONE);
      await never();
      expect(asked).toHaveLength(1);
      registry.ingest(told.id, told.nextDone);
      registry.ingest(told.id, told.NEXT_DONE);
      expect(asked).toHaveLength(2);
      expect(JSON.parse(asked[1] ?? '')).toMatchObject({ ask: 'And the receipt?' });
    },
  );

  it.each([
    ['had failed', 'turn'],
    ['had failed', 'session'],
    ['was under way', 'turn'],
  ] as const)(
    'is asked about after a restart when the call of an earlier one %s, with the stop %s',
    async (how, cadence) => {
      registry.close();
      registry = started(cadence);
      const told = provider();
      registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found, ...told.done]);
      registry.ingest(told.id, cadence === 'turn' ? told.DONE : told.OVER);
      vi.advanceTimersByTime(OTHER_WAY_MS);
      expect(asked).toHaveLength(1);
      if (how === 'had failed') await answered('failed');
      registry.ingest(told.id, told.NEXT_ASK);
      registry.ingest(told.id, [...told.nextAsk, ...told.nextFound]);
      registry.ingest(told.id, told.NEXT_DONE);
      const status = () => registry.summaryOf(told.id)?.explanationStatus;
      expect(status()).toBe(how === 'had failed' ? undefined : 'generating');
      registry.close();
      registry = started(cadence);
      expect(status()).toBeUndefined();
      registry.ingest(told.id, told.nextDone);
      if (cadence === 'session') registry.ingest(told.id, claudeOver(told));
      vi.advanceTimersByTime(OTHER_WAY_MS);
      expect(asked).toHaveLength(2);
      expect(JSON.parse(asked[1] ?? '')).toMatchObject({ ask: 'And the receipt?' });
    },
  );

  it.each([
    ['a restart before', undefined],
    ['a restart during', 'failed'],
    ['the death of the daemon during', 'failed'],
  ])('is one call with %s it', async (what, status) => {
    const told = provider();
    registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
    registry.ingest(told.id, told.done);
    if (status) {
      vi.advanceTimersByTime(OTHER_WAY_MS);
      expect(asked).toHaveLength(1);
      // Long enough for the row to be written. Then the daemon ends without an answer.
      vi.advanceTimersByTime(1000);
    }
    if (what.startsWith('the death')) {
      // What it writes when it ends in order is missing in what stood on the disk before.
      for (const part of ['db', 'db-wal'])
        copyFileSync(join(home, part), join(home, `left-${part}`));
      registry.close();
      store.close();
      store = new SqliteStore(join(home, 'left-db'));
    } else registry.close();
    registry = started('turn', at(10.1));
    // No call is under way any more, so nobody may be told to wait for it.
    expect(registry.readSession(told.id)?.summary.explanationStatus).toBe(status);
    registry.ingest(told.id, told.DONE);
    await never();
    expect(asked).toHaveLength(1);
    if (!status) await answered();
    registry.ingest(told.id, told.NEXT_ASK);
    registry.ingest(told.id, told.NEXT_DONE);
    registry.ingest(told.id, [...told.nextAsk, ...told.nextDone]);
    expect(asked).toHaveLength(2);
  });
});

describe('a session', () => {
  // Its silence counts as its end at about the time at which the registry unloads it.
  it.each(['is explained', 'waits for that after a sleep of the computer'])(
    'that fell silent is not unloaded while it %s',
    async (when) => {
      registry.close();
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
        now: AT,
      });
      registry = started('session');
      const told = claude();
      registry.ingest(told.id, [...told.ask, ...told.found, ...told.done]);
      if (when !== 'is explained') vi.setSystemTime(AT + 10 * IDLE_END_MS);
      vi.advanceTimersByTime(IDLE_END_MS);
      expect(asked).toHaveLength(1);
      vi.advanceTimersByTime(60_000);
      await answered();
      vi.advanceTimersByTime(60_000);
      expect(registry.peek(told.id)).toBeUndefined();
      expect(registry.summaryOf(told.id)?.explanationStatus).toBe('generated');
      expect(asked).toHaveLength(1);
    },
  );

  it.each(['is explained', 'waits for the other way to tell its end'])(
    'is not unloaded for the cleaning of its text while it %s',
    async (when) => {
      const told = claude();
      registry.ingest(told.id, [...told.ASK, ...told.ask, ...told.found]);
      registry.ingest(told.id, told.done);
      if (when === 'is explained') registry.ingest(told.id, told.DONE);
      expect(registry.release(told.id)).toBe(false);
      vi.advanceTimersByTime(OTHER_WAY_MS);
      expect(asked).toHaveLength(1);
      await answered();
      expect(registry.release(told.id)).toBe(true);
      expect(registry.summaryOf(told.id)?.explanationStatus).toBe('generated');
    },
  );
});

/** The same session ends once more, later and without anything new. */
const claudeOver = ({ OVER }: Told) =>
  OVER.map((event) => ({ ...event, id: `${event.id}-again`, ts: at(14) }) as CanonicalEvent);
