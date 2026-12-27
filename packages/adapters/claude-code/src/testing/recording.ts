import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  applyEvent,
  createInitialState,
  createRedactor,
  KnownValues,
  redactEvent,
} from '@salidium/core';
import { pageOf, rowOf, toldIn, wayOf, wordsIn } from '@salidium/core/facts';
import {
  type CanonicalEvent,
  CanonicalEventSchema,
  makeSessionId,
  type StoredEvent,
} from '@salidium/protocol';
import { claudeCodeAdapter } from '../claudeCodeAdapter.ts';

/*
 * `fixtures/` holds pieces of sessions that the real Claude Code recorded: the lines of a record
 * and, beside it, the hooks that the program called, each with its time. The version stands first in
 * the name. They were cleaned: the project is /Users/me/shop, ids are short, lines and fields that
 * the adapter does not read are missing, and so is most of the program's own long sentences. A
 * helper has a record of its own, `<name>.agent-<its id>.jsonl`.
 */
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));
const linesOf = (file: string) =>
  readFileSync(FIXTURES + file, 'utf8')
    .split('\n')
    .filter(Boolean);

/**
 * `import`: the record alone, and after it those of its helpers. `live`: with the hooks, everything
 * at its time. Nothing guarantees that order, so the hooks can also come `hooks first` or, after a
 * time without Salidium, `hooks last`.
 */
export type Way = 'import' | 'live' | 'hooks first' | 'hooks last';
export const LIVE: readonly Way[] = ['live', 'hooks first', 'hooks last'];
export const WAYS: readonly Way[] = ['import', ...LIVE];

/** What Salidium stores and shows of a session whose events come in this order. */
function shownOf(id: string, events: readonly CanonicalEvent[]) {
  const sessionId = makeSessionId('claude-code', id);
  const state = createInitialState({ sessionId, provider: 'claude-code', providerSessionId: id });
  const stored: StoredEvent[] = [];
  const ids = new Set<string>();
  const redactor = createRedactor(0, new KnownValues());
  for (const event of events) {
    if (ids.has(event.id)) continue; // the store keeps the first event of an id
    ids.add(event.id);
    const redacted = redactEvent(CanonicalEventSchema.parse(event), redactor);
    const one = { ...redacted.event, seq: ids.size };
    stored.push(one);
    applyEvent(state, one);
  }
  const now = Date.parse(state.lastEventAt ?? '') + 3_600_000;
  const told = toldIn(stored);
  const page = pageOf(state, now, told);
  const entries = page.turns.flatMap(({ id }) => wayOf(state, stored, told, id)?.entries ?? []);
  return {
    ...{ state, events: stored, page, row: rowOf(page), say: wordsIn('UTC', now) },
    steps: entries.flatMap((one) => (one.is === 'step' ? [one] : [])),
    said: entries.flatMap((one) => (one.is === 'said' ? [one.text] : [])),
    helpers: entries.flatMap((one) => (one.is === 'helper' ? [one] : [])),
  };
}

const sessionOf = (line = '{}') => String(JSON.parse(line).sessionId);

function parserOf(id: string, path: string, agentId?: string) {
  return claudeCodeAdapter.createRecordParser({
    ...{ sessionId: makeSessionId('claude-code', id), providerSessionId: id },
    ...{ path, observedAt: '2026-12-25T00:00:00.000Z', ...(agentId ? { agentId } : {}) },
  });
}

/** The same of a record that a test writes itself. */
export function imported(lines: readonly string[]) {
  const id = sessionOf(lines[0]);
  const parser = parserOf(id, '/made-up');
  const events = lines.flatMap((line, index) => parser.parseRecord(line, index + 1));
  return shownOf(id, [...events, ...(parser.flush?.() ?? [])]);
}

/** The same of one of these recordings. */
export function replay(name: string, way: Way) {
  const records = readdirSync(FIXTURES)
    .filter((file) => file === `${name}.jsonl` || file.startsWith(`${name}.agent-`))
    .sort((a, b) => a.length - b.length)
    .map((file) => ({ lines: linesOf(file), agentId: /\.agent-(.+)\.jsonl$/.exec(file)?.[1] }));
  const id = sessionOf(records[0]?.lines[0]);
  const read = records.flatMap(({ lines, agentId }) => {
    const parser = parserOf(id, `/${name}`, agentId);
    let at = '';
    return lines.map((line, index) => {
      at = String(JSON.parse(line).timestamp ?? at);
      return { at, hooked: false, events: () => parser.parseRecord(line, index + 1) };
    });
  });
  const hooks = (way === 'import' ? [] : linesOf(`${name}.hooks.jsonl`)).flatMap((line, index) => {
    const { at, payload } = JSON.parse(line);
    if (payload.session_id !== id) return [];
    const events = () =>
      claudeCodeAdapter.parseHookPayload(payload, { receivedAt: at, run: `1-${index}-aa` });
    return [{ at: String(at), hooked: true, events }];
  });
  const first = way === 'hooks last' ? 1 : -1;
  const inOrder = [...hooks, ...read].sort((a, b) => {
    if (way === 'import') return 0;
    if (way !== 'live' && a.hooked !== b.hooked) return a.hooked ? first : -first;
    return a.at < b.at ? -1 : a.at > b.at ? 1 : 0;
  });
  return shownOf(
    id,
    inOrder.flatMap(({ events }) => events()),
  );
}
