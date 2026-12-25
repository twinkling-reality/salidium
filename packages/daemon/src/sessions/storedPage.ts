import { existsSync } from 'node:fs';
import type { SessionPage } from '@salidium/protocol';
import { daemonPaths } from '../config/daemonConfig.ts';
import { readPausedIntervals } from '../ingest/collectionState.ts';
import { DEFAULT_OPERATIONAL_CONFIG, readOperationalConfig } from '../operations/configuration.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { effectiveCadence } from './sessionCoordinator.ts';
import { SessionPages } from './sessionPage.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/**
 * The page of a session for a program that runs beside the daemon or without one, read from the
 * store alone. It answers once, so it waits until the other sessions of the project are compared.
 * Undefined when the store does not hold this session.
 */
export async function storedPage(
  home: string,
  sessionId: string,
  now: () => number = Date.now,
): Promise<SessionPage | undefined> {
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
    const pages = new SessionPages(registry, { now });
    try {
      if (!pages.page(sessionId)) return undefined;
      await pages.settled();
      return pages.page(sessionId);
    } finally {
      pages.close();
      registry.close();
    }
  } finally {
    store.close();
  }
}
