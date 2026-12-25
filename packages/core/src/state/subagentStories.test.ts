import type { CanonicalEvent, StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { createInitialState } from './createInitialState.ts';
import { applyEvent } from './reducer.ts';

/*
 * Made-up sessions with subagents, of which is known what became of each. A hook and the record both
 * tell of them: a hook as late as it arrives, the record line by line in the order of each file, and
 * both at once when the daemon had slept. Whatever comes first, the state must say the same in the
 * end. Each rule about the rounds of a subagent is needed by some of these.
 */
const ID = 'claude-code:stories';

/** Numbers that look like chance and are the same in each run. */
function chanceOf(seed: number) {
  let last = seed * 7919 + 13;
  const next = () => {
    last = (Math.imul(last, 1664525) + 1013904223) >>> 0;
    return last / 2 ** 32;
  };
  for (let i = 0; i < 5; i++) next();
  return {
    of: (part: number) => next() < part,
    between: (least: number, most: number) => least + next() * (most - least),
  };
}
type Chance = ReturnType<typeof chanceOf>;

interface Told {
  way: 'hook' | 'record';
  /** When it happened, and when the record has the line. */
  at: number;
  written: number;
  file: string;
  id: string;
  event: object;
}
interface Subagent {
  id: string;
  isWaitedFor: boolean;
  /** When its first call was written, if that names it, and when it began. */
  startedAt: [least: number, most: number];
  endsAt: number;
  reports: string[];
  calls: number;
  /** Rounds that ended or were killed, and those that ended by themselves with nobody waiting. */
  ends: number;
  alone: number;
  rounds: number;
  /** The person stopped the last round. Nothing but the record of the turn tells it. */
  isStopped: boolean;
  /** Writes the line of a report that the main agent did not wait for. */
  notice?: (written: number) => void;
}

function story(chance: Chance) {
  const told: Told[] = [];
  const all: Subagent[] = [];
  let count = 0;
  let turnId = 'p1';
  let now = 0;

  type Kind = CanonicalEvent['kind'];
  const tell = (way: Told['way'], at: number, kind: Kind, id: string, rest: object, file = '') =>
    told.push({ way, at, written: at, file, id, event: { kind, turnId, ...rest } });
  const calls = (at: number, callId: string, input: object, agentId?: string) => {
    const call = { callId, input, title: callId, toolName: 'any', ...(agentId ? { agentId } : {}) };
    // The record tells when the call was written, and the hook when it began.
    tell('record', at, 'tool.called', `tool:${callId}:call`, call, agentId);
    tell('hook', at + chance.between(0.05, 0.3), 'tool.called', `tool:${callId}:call:hook`, call);
  };
  const comesBack = (at: number, callId: string, result: object, agentId?: string) => {
    const rest = {
      callId,
      toolName: 'any',
      result,
      isError: false,
      ...(agentId ? { agentId } : {}),
    };
    tell('hook', at, 'tool.completed', `tool:${callId}:result:hook`, rest);
    tell('record', at + 0.05, 'tool.completed', `tool:${callId}:result`, rest, agentId);
  };
  const work = (at: number, agentId?: string) => {
    const callId = `x${++count}`;
    const over = at + chance.between(0.4, 2.5);
    calls(at, callId, { kind: 'command', command: `make ${callId}` }, agentId);
    comesBack(over, callId, { kind: 'generic', excerpt: 'ok' }, agentId);
    return over;
  };
  const asks = () => {
    turnId = `p${++count}`;
    for (const way of ['hook', 'record'] as const)
      tell(way, now, 'turn.started', `turn:${turnId}:start:${way}`, { prompt: `Go on, ${turnId}` });
    now += 1;
  };

  /** One round of work. Whoever waits for it gets the report, and otherwise a notice comes later. */
  const round = (one: Subagent, from: number, isStopped = false) => {
    let at = from + chance.between(0.6, 1.6);
    while (chance.of(0.35)) {
      one.calls += 1;
      at = work(at, one.id) + chance.between(0.6, 1.6);
    }
    one.rounds += 1;
    one.endsAt = Math.max(at, from + chance.between(2, 8));
    one.isStopped = isStopped;
    if (isStopped) return undefined;
    one.ends += 1;
    const isKilled = !one.isWaitedFor && chance.of(0.25);
    const report =
      isKilled || chance.of(0.1) ? undefined : `Report ${chance.of(0.5) ? 1 : ++count}.`;
    if (report) one.reports.push(report);
    const end = { subagentId: one.id, lastMessage: report };
    const n = ++count;
    if (!isKilled && !one.isWaitedFor) one.alone += 1;
    if (!isKilled)
      tell('hook', one.endsAt, 'subagent.ended', `subagent:${one.id}:end:hook:${n}`, end);
    if (!one.isWaitedFor)
      one.notice = (written) => {
        one.notice = undefined;
        const id = `subagent:${one.id}:end:line${n}`;
        tell('record', one.endsAt + 0.25, 'subagent.ended', id, end);
        Object.assign(told.at(-1) ?? {}, { written });
      };
    return report;
  };
  const starts = (one: Subagent, at: number) => {
    const id = `subagent:${one.id}:start`;
    tell('hook', at, 'subagent.started', `${id}:hook:${++count}`, { subagentId: one.id });
    // The first line of its own file. Nothing in there tells the later rounds.
    if (one.rounds === 0)
      tell('record', at, 'subagent.started', id, { subagentId: one.id }, one.id);
  };
  const back = (one: Subagent, status: string, report?: string) => ({
    kind: 'subagent',
    agentId: one.id,
    status,
    summaryExcerpt: report,
  });

  /** Calls of one message, which run beside each other. The person can stop them all. */
  const launch = (ones: Subagent[]) => {
    const isStopped = ones.every((one) => one.isWaitedFor) && chance.of(0.25);
    const written = now;
    let over = now;
    for (const one of ones) {
      const callId = `call${++count}`;
      calls(written, callId, { kind: 'subagent', background: !one.isWaitedFor });
      const began = written + chance.between(0.3, 0.45);
      starts(one, began);
      if (one.rounds === 0) one.startedAt = [isStopped ? began : written, began];
      const report = round(one, began, isStopped);
      over = Math.max(over, one.isWaitedFor ? one.endsAt + 0.4 : began + 0.4);
      if (!one.isWaitedFor) comesBack(began + 0.1, callId, back(one, 'launched'));
      else if (!isStopped) comesBack(one.endsAt + 0.1, callId, back(one, 'completed', report));
    }
    now = over + chance.between(0.4, 1.4);
    if (!isStopped) return;
    // Only the record tells it.
    tell('record', over, 'turn.ended', `turn:${turnId}:end:line${++count}`, {
      outcome: 'interrupted',
    });
    asks();
  };
  const sendOn = (one: Subagent) => {
    const callId = `send${++count}`;
    calls(now, callId, { kind: 'generic', excerpt: 'Go on' });
    comesBack(now + 0.4, callId, { kind: 'generic', excerpt: 'ok' });
    one.isWaitedFor = false;
    starts(one, now + 0.42);
    const id = `subagent:${one.id}:start:${callId}`;
    tell('record', now + 0.45, 'subagent.started', id, { subagentId: one.id });
    round(one, now + 0.42);
    now += chance.between(0.9, 1.9);
  };
  const notices = () => {
    for (const one of all) if (one.endsAt + 0.3 < now) one.notice?.(now);
  };

  asks();
  for (let step = 0; step < 9; step++) {
    notices();
    const idle = all.find((one) => one.endsAt < now && !one.notice && one.rounds < 4);
    if (all.length < 3 && chance.of(0.5)) {
      const isWaitedFor = chance.of(0.6);
      const ones = Array.from({ length: isWaitedFor && chance.of(0.3) ? 2 : 1 }, () => {
        const rest = { reports: [], calls: 0, ends: 0, alone: 0, rounds: 0, isStopped: false };
        const one: Subagent = {
          id: `s${++count}`,
          isWaitedFor,
          startedAt: [0, 0],
          endsAt: 0,
          ...rest,
        };
        all.push(one);
        return one;
      });
      launch(ones);
    } else if (idle && chance.of(0.8)) {
      idle.isWaitedFor = chance.of(0.5);
      if (idle.isWaitedFor) launch([idle]);
      else sendOn(idle);
    } else if (chance.of(0.6)) now = work(now) + chance.between(0.5, 1.5);
    else {
      for (const way of ['hook', 'record'] as const)
        tell(way, now, 'turn.ended', `turn:${turnId}:end:${way}`, { outcome: 'completed' });
      now += chance.between(1, 9);
      notices();
      asks();
    }
  }
  now = Math.max(now, ...all.map((one) => one.endsAt + 1));
  notices();
  return { told, all };
}

/** The order in which the daemon reads them, and the time that a hook gets when it arrives. */
function read(told: readonly Told[], chance: Chance, latest: number, sleeps: boolean) {
  const naps: Array<[number, number]> = [];
  for (let at = chance.between(0, 6); sleeps && at < 200; at += chance.between(5, 21))
    naps.push([at, at + chance.between(3, 9)]);
  const wakes = (at: number) => naps.find(([from, to]) => at >= from && at < to)?.[1];
  const lines = new Map<string, number>();
  const inOrder = told.toSorted((a, b) => a.written - b.written);
  return inOrder
    .map((one) => {
      const isHook = one.way === 'hook';
      const at = one.written + chance.between(0.02, isHook ? latest : 0.5);
      const waits = wakes(at);
      const before = isHook ? 0 : (lines.get(one.file) ?? 0);
      const arrives = Math.max(waits === undefined ? at : waits + one.written / 1e4, before);
      if (!isHook) lines.set(one.file, arrives + 1e-6);
      // What waited in a file has the time at which the hook ran.
      return { ...one, arrives, at: isHook && waits === undefined ? arrives : one.at };
    })
    .toSorted((a, b) => a.arrives - b.arrives);
}

const at = (seconds: number) =>
  new Date(Date.parse('2026-08-16T10:00:00.000Z') + Math.round(seconds * 1000)).toISOString();

it.each([
  ['told at once', 0.25, false, ['hook', 'record']],
  ['told by hooks that are late', 1.5, false, ['hook', 'record']],
  ['told in parts, because the daemon slept', 0.25, true, ['hook', 'record']],
  ['told by the record alone', 0, false, ['record']],
] as const)('says of each subagent what became of it: %s', (name, latest, sleeps, ways) => {
  const wrong: string[] = [];
  for (let seed = 1; seed <= 150; seed++) {
    const chance = chanceOf(seed);
    const { told, all } = story(chance);
    const state = createInitialState({
      sessionId: ID,
      provider: 'claude-code',
      providerSessionId: 'stories',
    });
    const known = new Set<string>();
    const log: string[] = [];
    const heard = told.filter(({ way }) => (ways as readonly string[]).includes(way));
    for (const { way, at: when, id, event } of read(heard, chance, latest, sleeps)) {
      if (known.has(id)) continue;
      known.add(id);
      const channel = way === 'hook' ? 'hook' : 'transcript';
      const source = { provider: 'claude-code', channel };
      const seq = known.size;
      const whole = { id: `${ID}#${id}`, sessionId: ID, seq, ts: at(when), source, ...event };
      log.push(...applyEvent(state, whole as StoredEvent).map(({ summary }) => summary));
    }
    for (const one of all) {
      const lane = state.subagents[one.id];
      const says = {
        isOver: lane?.endedAt !== undefined,
        report: lane?.lastMessage,
        calls: lane?.toolCalls,
        isBeside: one.isStopped ? undefined : lane?.background === true,
      };
      const truth = {
        isOver: true,
        report: one.reports.at(-1),
        calls: one.calls,
        isBeside: one.isStopped ? undefined : !one.isWaitedFor,
      };
      for (const key of Object.keys(truth) as Array<keyof typeof truth>)
        if (says[key] !== truth[key])
          wrong.push(`${seed} ${one.id} ${key}: ${says[key]}, not ${truth[key]}`);
      const [least, most] = one.startedAt.map(at);
      const start = lane?.startedAt ?? '';
      if (start < (least ?? '') || start > ((ways.length > 1 ? most : least) ?? ''))
        wrong.push(`${seed} ${one.id} startedAt: ${start}, not ${least} to ${most}`);
      // Whoever waited has the line of the call, and of one that was killed the line can come after
      // the next start.
      const lines = log.filter((line) => line === `Subagent finished: ${one.id}`).length;
      if (lines > one.ends || (name === 'told at once' && lines < one.alone))
        wrong.push(`${seed} ${one.id} lines: ${lines}, not ${one.alone} to ${one.ends}`);
    }
  }
  expect(wrong).toEqual([]);
});
