import type { RunState } from '@salidium/core';
import type { SessionStatus } from '@salidium/protocol';

export function statusGlyph(status: SessionStatus): { glyph: string; label: string; cls: string } {
  switch (status) {
    case 'working':
      return { glyph: '●', label: 'Working', cls: 'st-working' };
    case 'waiting':
      return { glyph: '◐', label: 'Waiting for you', cls: 'st-waiting' };
    case 'idle':
      return { glyph: '○', label: 'Idle', cls: 'st-idle' };
    case 'ended':
      return { glyph: '◌', label: 'Ended', cls: 'st-ended' };
    default:
      return { glyph: '·', label: 'Unknown', cls: 'st-unknown' };
  }
}

/**
 * What the Where it sits document is computed from: the changed files, where they were found, and
 * the turn-end anchor. Every event would refetch a document that a live session rarely changes.
 */
export function whereKey(state: RunState): string {
  return [
    Object.keys(state.files).length,
    Object.keys(state.fileLocations ?? {}).length,
    state.git.atTurnEnd?.at ?? '',
    state.git.atStart?.at ?? '',
  ].join('|');
}
