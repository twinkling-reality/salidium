import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { lastExchange } from './lastExchange.ts';
import { projectSession } from './projectSession.ts';

/** Turns as `[request, answer]`. One without an answer stays open. */
function exchange(...turns: Array<[string, string?]>) {
  const b = new EventBuilder('claude-code:said', '2026-12-20T10:00:00.000Z');
  const events: StoredEvent[] = [b.sessionStarted('/repo')];
  turns.forEach(([prompt, answer], at) => {
    events.push(b.raw({ id: `t${at}`, kind: 'turn.started', turnId: `turn-${at}`, prompt }));
    if (answer) events.push({ ...b.turnEnded(answer), turnId: `turn-${at}` } as StoredEvent);
  });
  const state = createInitialState({
    sessionId: 'claude-code:said',
    provider: 'claude-code',
    providerSessionId: 'said',
  });
  for (const event of events) applyEvent(state, event);
  const { request, answer } = lastExchange(
    projectSession(state, Date.parse('2026-12-20T12:00:00.000Z')),
  );
  return { request: request?.text, answer: answer?.text, earlier: answer?.earlier };
}

const MOVE = 'Move the invoices to the new table.';
const MOVED = 'Moved 120 invoices.';

describe('the last request and the last answer', () => {
  it.each(['/compact', '/compact keep the names', '/model', '/usage', '/exit'])(
    'pass over %s, which the client answers itself',
    (command) => {
      expect(exchange([MOVE, MOVED], [command])).toEqual({
        request: MOVE,
        answer: MOVED,
        earlier: false,
      });
    },
  );

  it.each(['/review the header', '/compactness is what I want', 'Now the credit notes.'])(
    'take %s for a request',
    (request) => {
      expect(exchange([MOVE, MOVED], [request])).toEqual({
        request,
        answer: MOVED,
        earlier: true,
      });
    },
  );

  it('show such a command when it has an answer, or when there is nothing else', () => {
    expect(exchange([MOVE, MOVED], ['/compact', 'Compacted.'])).toMatchObject({
      request: '/compact',
      answer: 'Compacted.',
      earlier: false,
    });
    expect(exchange(['/model'])).toMatchObject({ request: '/model', answer: undefined });
  });

  it('hold what a person pasted, without the tags of the client', () => {
    expect(
      exchange(['Why?\n<pasted_content id="4c51">\nTypeError: x\n</pasted_content>\nFix it.'])
        .request,
    ).toBe('Why?\nTypeError: x\nFix it.');
  });

  it.each([
    'Why does the page show <pasted_content> in my text?',
    'Remove the word <system-reminder> from render.ts please.',
    // The program wrote these words. Its tag says so.
    'Fix the tax.\n<system-reminder>\nThe date has changed.',
  ])('keep a tag that is named or has no end: %s', (request) => {
    expect(exchange([request]).request).toBe(request);
  });
});
