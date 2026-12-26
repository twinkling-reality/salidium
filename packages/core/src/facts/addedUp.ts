import type { ChangedFile } from '@salidium/protocol';

/**
 * Whether the lines of a file are those of its recorded changes added up, so that a line that was
 * changed twice counts twice. Where lines only came, or only went, that is the same as at the end.
 * With `least` a change without a record can have done the opposite, so then one is enough.
 */
export const isAddedUp = ({
  added,
  removed,
  changes,
  least,
}: Pick<ChangedFile, 'added' | 'removed' | 'changes' | 'least'>): boolean =>
  added > 0 && removed > 0
    ? changes > 1 || least === true
    : changes > 1 && least === true && added + removed > 0;
