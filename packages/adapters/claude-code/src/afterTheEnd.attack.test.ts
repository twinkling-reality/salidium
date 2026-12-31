import { applyEvent, createInitialState } from '@salidium/core';
import type { StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { claudeCodeAdapter } from './index.ts';

const SESSION = '11111111-1111-4111-8111-111111111111';
const ID = `claude-code:${SESSION}`;

function read(records: object[]) {
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: ID,
    providerSessionId: SESSION,
    path: '/t/x.jsonl',
    observedAt: '2026-12-01T00:00:00.000Z',
  });
  return records.flatMap((record, i) =>
    parser.parseRecord(
      JSON.stringify({
        uuid: `u${i}`,
        timestamp: `2026-11-01T00:00:0${i}.000Z`,
        cwd: '/repo',
        ...record,
      }),
      i + 1,
    ),
  );
}
const user = (content: string, more: object = {}) => ({
  type: 'user',
  promptId: 'p1',
  message: { content },
  ...more,
});
const answer = (text: string, more: object = {}, message: object = {}) => ({
  type: 'assistant',
  message: { id: text, content: [{ type: 'text', text }], ...message },
  ...more,
});
const failed = answer('API Error: overloaded', { isApiErrorMessage: true });

function turnAfter(events: ReturnType<typeof read>) {
  const state = createInitialState({
    sessionId: ID,
    providerSessionId: SESSION,
    provider: 'claude-code',
    providerSessionId: SESSION,
  });
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.id)) continue; // the store keeps the first event of an id
    applyEvent(state, { ...event, seq: seen.size } as StoredEvent);
    seen.add(event.id);
  }
  return state.turns.at(-1);
}

it('says that a turn failed when an error came after the answer that followed an error', () => {
  const events = read([
    user('fix it'),
    failed,
    answer('All done', {}, { stop_reason: 'end_turn' }),
    user('Stop hook feedback: the tests fail', { isMeta: true }),
    failed,
  ]);
  expect(turnAfter(events)?.outcome).toBe('failed');
});
