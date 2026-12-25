import type { SessionRow } from '@salidium/protocol';
import { WORKING_STALE_MS } from '../projections/summarizeSession.ts';

/** The groups of the list in their order. `day` stands for one group for each day. */
export const ROW_GROUPS = [
  'waiting',
  'holds',
  'unanswered',
  'red',
  'behindRun',
  'atWork',
  'day',
  'blank',
] as const;
export type RowGroup = (typeof ROW_GROUPS)[number];

/**
 * Where a row stands: the first thing in it that waits for the person decides. `last`: the time of
 * the last entry. An agent of which nothing came for 15 minutes is not called at work any more.
 */
export function rowGroup(row: SessionRow, last: string | undefined, now: number): RowGroup {
  if (row.state === 'waits') return 'waiting';
  if (row.state === 'blank') return 'blank';
  if (row.state === 'works' && last && now - Date.parse(last) <= WORKING_STALE_MS) return 'atWork';
  if (row.questions) return 'holds';
  if (row.state === 'ended') return 'unanswered';
  if (row.run?.end === 'failed') return 'red';
  return row.late ? 'behindRun' : 'day';
}
