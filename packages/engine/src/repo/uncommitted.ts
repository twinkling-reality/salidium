import type { WorkingTreeOverlay } from './working-tree.ts';

type Edits = Pick<WorkingTreeOverlay, 'summary' | 'fileState'>;

/**
 * The same answer, in which a line of an edited file says `uncommitted` and no longer names the commit,
 * where another text stands in that line. For an answer about the folder as it is. A comparison also
 * holds lines of the commit, and has to tell the two apart itself.
 */
export function markUncommitted<T>(answer: T, edits: Edits | null): T {
  return edits?.summary().dirty ? (marked(answer, edits) as T) : answer;
}

function marked(value: unknown, edits: Edits): unknown {
  if (Array.isArray(value)) return value.map((item) => marked(item, edits));
  if (!value || typeof value !== 'object') return value;
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) copy[key] = marked(item, edits);
  if (typeof copy.path !== 'string' || !('startLine' in copy) || !('commit' in copy)) return copy;
  if (edits.fileState(copy.path) !== 'working-tree') return copy;
  delete copy.commit;
  return { ...copy, uncommitted: true };
}

/** How a person reads which text an answer is about. */
export function commitLabel(commit: string, edits: Edits | null): string {
  return `${commit.slice(0, 8)}${edits?.summary().dirty ? ' + working tree' : ''}`;
}
