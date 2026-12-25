import type { SessionPage, SessionRow, StoredEvent } from '@salidium/protocol';
import { readOutputs } from '../facts/outputs.ts';
import { type Around, pageOf } from '../facts/pageOf.ts';
import { rowOf } from '../facts/rowOf.ts';
import { toldIn, type Told as Words } from '../facts/told.ts';
import { createInitialState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { RunState } from '../state/runState.ts';
import { EventBuilder } from './eventBuilders.ts';

/** The state that the events of a session give. */
export function stateOf(
  events: readonly StoredEvent[],
  { id, program: provider, cwd }: Pick<SessionPage, 'id' | 'program' | 'cwd'>,
): RunState {
  const providerSessionId = id.slice(id.indexOf(':') + 1);
  const state = createInitialState({ sessionId: id, provider, providerSessionId, cwd });
  for (const event of events) applyEvent(state, event);
  return state;
}

/** What the events of a session tell beyond its state, as the daemon reads it. */
export function toldOf(state: RunState, events: readonly StoredEvent[]): Words {
  const told = toldIn(events);
  readOutputs(state, told, (seq) => events.filter((event) => event.seq === seq));
  return told;
}

/** What happens in a short session. */
export type Tell = (b: EventBuilder) => ReadonlyArray<StoredEvent | StoredEvent[]>;

export interface Told {
  state: RunState;
  events: StoredEvent[];
  /** What the daemon hands in: what these events tell, and what else a test gives. */
  around: Around;
  page: SessionPage;
  row: SessionRow;
}

/** The moment at which somebody looks. The first event of a short session is at 10:30:05. */
export const LOOKED_AT = Date.parse('2026-08-16T12:00:00.000Z');

/** A short session with the page and the row that its events give, as the daemon makes them. */
export function sessionFrom(tell: Tell, more: Partial<Around> = {}, now = LOOKED_AT): Told {
  const cwd = '/repo/app';
  const b = new EventBuilder();
  const events = [b.sessionStarted(cwd), ...tell(b)].flat();
  const state = stateOf(events, { id: b.sessionId, program: 'claude-code', cwd });
  const around = { ...toldOf(state, events), ...more };
  const page = pageOf(state, now, around);
  return { state, events, around, page, row: rowOf(page) };
}
