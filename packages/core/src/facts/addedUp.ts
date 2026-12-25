import type { ChangedFile } from '@salidium/protocol';

/**
 * Whether the lines of a file are those of all its changes added up, so that a line that was changed
 * twice counts twice. Where lines only came, or only went, that is the same as at the end.
 */
export const isAddedUp = ({
  added,
  removed,
  changes,
}: Pick<ChangedFile, 'added' | 'removed' | 'changes'>): boolean =>
  changes > 1 && added > 0 && removed > 0;
