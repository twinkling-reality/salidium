import type { SalidiumStore } from '../storage/salidiumStore.ts';

const DAYS = 7;
const DAY_MS = 24 * 60 * 60_000;
/** Keys, indexes and fingerprints take nearly as much again as the contents. Measured on real sessions. */
const FILE_PER_CONTENT = 1.9;
/** So long the daemon adds up without answering anybody else. */
const SLICE_MS = 15;

/**
 * What one day of the last seven took in the store, or null when nothing happened in them. Sizes are
 * read and no text, but a store of many gigabytes still takes a moment, so it is done in slices.
 */
export async function bytesPerDay(
  store: Pick<SalidiumStore, 'sessionsSince' | 'bytesSince'>,
  now = Date.now(),
): Promise<number | null> {
  if (!store.sessionsSince || !store.bytesSince) return null;
  const since = new Date(now - DAYS * DAY_MS).toISOString();
  let bytes = 0;
  let rested = performance.now();
  for (const session of store.sessionsSince(since))
    for (const part of store.bytesSince(session, since)) {
      bytes += part;
      if (performance.now() - rested < SLICE_MS) continue;
      await new Promise((resolve) => setImmediate(resolve));
      rested = performance.now();
    }
  return bytes > 0 ? Math.round((bytes * FILE_PER_CONTENT) / DAYS) : null;
}
