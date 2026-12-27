import { existsSync } from 'node:fs';
import type { RunState } from '@salidium/core';
import type { SessionPage } from '@salidium/protocol';
import { daemonPaths } from '../config/daemonConfig.ts';
import { pausedSince, readPausedIntervals, readRecordingGaps } from '../ingest/collectionState.ts';
import { DEFAULT_OPERATIONAL_CONFIG, readOperationalConfig } from '../operations/configuration.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { effectiveCadence } from './sessionCoordinator.ts';
import { SessionPages } from './sessionPage.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/**
 * The page of a session for a program that runs beside the daemon or without one, read from the
 * store alone, and the state that it was made of. While a session is at work, a state that was read
 * apart from it can be older than the page. It answers once, so it waits until the other sessions
 * of the project are compared. Undefined when the store holds no entry of this session.
 */
export async function storedPage(
  home: string,
  sessionId: string,
  now: () => number = Date.now,
): Promise<{ page: SessionPage; state: RunState } | undefined> {
  const { db } = daemonPaths(home);
  if (!existsSync(db)) return undefined;
  const store = new SqliteStore(db, { readOnly: true });
  try {
    const { explainer } = readOperationalConfig(home).stored.settings;
    const chosen = explainer?.cadence ?? DEFAULT_OPERATIONAL_CONFIG.explainer.cadence;
    // Nothing is written here. The page says whether explanations are off.
    const registry = new SessionRegistry(store, {
      now,
      explainerCadence: effectiveCadence(chosen),
    });
    registry.pausedIntervals = readPausedIntervals(home);
    registry.pausedSince = pausedSince(home, now());
    registry.recordingGaps = readRecordingGaps(home);
    const pages = new SessionPages(registry, { now });
    try {
      if (!pages.page(sessionId)) return undefined;
      await pages.settled();
      const read = pages.pageAndState(sessionId);
      return read && read.state.latestSeq >= 0 ? read : undefined;
    } finally {
      pages.close();
      registry.close();
    }
  } finally {
    store.close();
  }
}
