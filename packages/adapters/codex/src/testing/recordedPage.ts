import { existsSync, readFileSync } from 'node:fs';
import { applyEvent, createInitialState } from '@salidium/core';
import { pageOf, toldIn, wayOf, wordsIn } from '@salidium/core/facts';
import type { CanonicalEvent, StoredEvent, WayEntry } from '@salidium/protocol';
import { codexAdapter } from '../codexAdapter.ts';
import { asStored } from './asStored.ts';

const file = (name: string) => new URL(`./fixtures/${name}.jsonl`, import.meta.url);

/** The lines of a recording that Codex wrote. */
export const recorded = (name: string): string[] =>
  readFileSync(file(name), 'utf8').split('\n').filter(Boolean);

type Arrival = { at: string; events: () => CanonicalEvent[] };

/** What the rollout of a session tells, and what its hooks told while it went on. */
function arrivalsOf(
  lines: readonly string[],
  hookLines: readonly string[],
  late?: number,
): Arrival[] {
  const { id } = JSON.parse(lines[0] ?? '{}').payload;
  const parser = codexAdapter.createRecordParser({
    sessionId: `codex:${id}`,
    providerSessionId: id,
    path: '/tmp/rollout.jsonl',
    observedAt: '2026-12-25T13:00:00.000Z',
  });
  const record = lines.map((line, i) => ({
    at: JSON.parse(line).timestamp as string,
    events: () => parser.parseRecord(line, i),
  }));
  const hooks = hookLines.map((line) => {
    const { at, payload } = JSON.parse(line);
    return { at, events: () => codexAdapter.parseHookPayload(payload, { receivedAt: at }) };
  });
  if (late !== undefined) return [...record.slice(0, late), ...hooks, ...record.slice(late)];
  return [...hooks, ...record].sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * The page of a recorded session with the words that a reader sees. Live it is read as the daemon does
 * it while the session goes on, imported from the rollout alone.
 */
export function recordedPage(name: string, how: 'live' | 'imported') {
  const hasHooks = how === 'live' && existsSync(file(`${name}.hooks`));
  return pageOfLines(recorded(name), hasHooks ? recorded(`${name}.hooks`) : []);
}

/**
 * The same of the lines of a rollout, and of its hooks if there are any. They are read in the order in
 * which they were written, or the hooks behind so many lines as `late` says.
 */
export function pageOfLines(
  lines: readonly string[],
  hookLines: readonly string[] = [],
  late?: number,
) {
  const known = new Set<string>();
  const told = arrivalsOf(lines, hookLines, late).flatMap(({ events }) => events());
  const events = asStored(told).flatMap((event): StoredEvent[] => {
    if (known.has(event.id)) return [];
    known.add(event.id);
    return [{ ...event, seq: known.size } as StoredEvent];
  });
  const [sessionId = '', at = ''] = [events[0]?.sessionId, events.at(-1)?.ts];
  const providerSessionId = sessionId.slice(sessionId.indexOf(':') + 1);
  const state = createInitialState({ sessionId, provider: 'codex', providerSessionId });
  for (const event of events) applyEvent(state, event);
  const around = toldIn(events);
  const page = pageOf(state, Date.parse(at) + 1000, around);
  const say = wordsIn('UTC');
  const stepsOf = (entry: WayEntry): string[] => {
    if (entry.is === 'said') return [];
    if (entry.is === 'helper') return entry.steps.flatMap(stepsOf);
    const how = say.how(entry, page.state === 'works');
    const marks = say.seen(entry).map(({ text }) => text);
    return [[entry.command ?? entry.name, how, ...marks].filter(Boolean).join(' | ')];
  };
  const steps = page.turns.map(({ id }) =>
    (wayOf(state, events, around, id)?.entries ?? []).flatMap(stepsOf),
  );
  return { state, page, say, steps };
}
