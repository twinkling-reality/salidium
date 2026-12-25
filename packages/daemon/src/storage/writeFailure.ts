const SQLITE_READONLY = 8;
const SQLITE_IOERR = 10;
const SQLITE_FULL = 13;
const SQLITE_CANTOPEN = 14;

/** Why the store takes no writes: a full disk, or a disk that refuses them for another reason. */
export interface WriteFailure {
  reason: 'disk-full' | 'refused';
  message: string;
}

/** Reads an error of a write. Nothing for one that passes by itself, such as a lock held elsewhere. */
export function writeFailure(error: unknown): WriteFailure | undefined {
  if (!(error instanceof Error) || !('errcode' in error)) return undefined;
  const code = Number(error.errcode) & 0xff;
  if (code === SQLITE_FULL) return { reason: 'disk-full', message: error.message };
  return code === SQLITE_READONLY || code === SQLITE_IOERR || code === SQLITE_CANTOPEN
    ? { reason: 'refused', message: error.message }
    : undefined;
}

export function diskIsFull(error: unknown): boolean {
  return writeFailure(error)?.reason === 'disk-full';
}
