import type { StoredEvent } from '@salidium/protocol';
import { pageOf, recordedLines, toldIn, wordsIn } from '../facts/index.ts';
import type { RunState } from '../state/runState.ts';

/** What the page of a session says that was recorded, as "Copy" hands it out, with plain spaces. */
export function recordText(state: RunState, events: readonly StoredEvent[] = []): string {
  const now = Date.parse(state.lastEventAt ?? '') + 60_000;
  return recordedLines(wordsIn('UTC'), pageOf(state, now, toldIn(events)))
    .join('\n')
    .replace(/\s/g, (space) => (space === '\n' ? space : ' '));
}
