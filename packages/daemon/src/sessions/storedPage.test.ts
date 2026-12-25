import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EXAMPLE_NOW, type ExampleName, examplePages } from '@salidium/core/testing/examplePages';
import type { CanonicalEvent, ExplainerCadence, SessionPage } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exampleEvents } from '../../../core/src/testing/examplePagesEvents.ts';
import { daemonPaths } from '../config/daemonConfig.ts';
import {
  pauseCollection,
  readPausedIntervals,
  resumeCollection,
} from '../ingest/collectionState.ts';
import { updateOperationalConfig } from '../operations/configuration.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionPages } from './sessionPage.ts';
import { SessionRegistry } from './sessionRegistry.ts';
import { storedPage } from './storedPage.ts';

const now = () => Date.parse(EXAMPLE_NOW);
const pageOf = async (id = '') => (await storedPage(home, id, now))?.page;
let home: string;
let explainerCadence: ExplainerCadence;

beforeEach(() => {
  explainerCadence = 'off';
  home = mkdtempSync(join(tmpdir(), 'salidium-stored-page-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Records examples as a daemon does, and gives the pages that it would send. */
async function record(...names: ExampleName[]): Promise<SessionPage[]> {
  const store = new SqliteStore(daemonPaths(home).db);
  const registry = new SessionRegistry(store, { now, explainerCadence });
  registry.pausedIntervals = readPausedIntervals(home);
  const pages = new SessionPages(registry, { now });
  const ids = names.map((name) => {
    const { id } = examplePages[name].page;
    registry.ingest(
      id,
      exampleEvents(name).map(({ seq: _, ...one }) => one as CanonicalEvent),
    );
    return id;
  });
  registry.flushAll();
  for (const id of ids) pages.page(id);
  await pages.settled();
  const made = ids.flatMap((id) => pages.page(id) ?? []);
  pages.close();
  registry.close();
  store.close();
  return made;
}

describe('the page of a session without a daemon', () => {
  it('is the page that the daemon sends, with the other sessions of the project compared', async () => {
    const names: ExampleName[] = ['passed', 'failed', 'atWork', 'permission', 'newRequest'];
    const sent = await record(...names);
    expect(sent).toHaveLength(names.length);
    for (const page of sent) {
      expect(page.facts.uncompared).toBeUndefined();
      const stored = await pageOf(page.id);
      expect({ ...stored, ask: undefined, version: '' }).toEqual({
        ...page,
        ask: undefined,
        version: '',
      });
    }
  });

  it('names the pauses that the daemon names', async () => {
    const to = Date.parse(examplePages.passed.page.to ?? '');
    pauseCollection(home, 'manual', new Date(to + 60_000));
    resumeCollection(home, new Date(to + 120_000));
    const [page] = await record('passed');
    expect(page?.facts.pauses).toHaveLength(1);
    const stored = await pageOf(examplePages.passed.page.id);
    expect(stored?.facts.pauses).toEqual(page?.facts.pauses);
  });

  it('says that explanations are off only when they are', async () => {
    explainerCadence = 'session';
    updateOperationalConfig(home, { explainer: { cadence: explainerCadence } });
    const [page] = await record('noCheck');
    const read = async () => (await pageOf(page?.id))?.written;
    expect(await read()).toEqual(page?.written);
    expect(await read()).toEqual({ state: 'none' });
    updateOperationalConfig(home, { explainer: { cadence: 'off' } });
    expect(await read()).toEqual({ state: 'off' });
  });

  it('is nothing for a session that is not stored, and makes no store', async () => {
    expect(await storedPage(home, 'claude-code:nobody', now)).toBeUndefined();
    expect(existsSync(daemonPaths(home).db)).toBe(false);
    await record('passed');
    expect(await storedPage(home, 'claude-code:nobody', now)).toBeUndefined();
  });

  it('is there for a store that an older version wrote, which has no table for pages', async () => {
    const [page] = await record('passed');
    const db = new DatabaseSync(daemonPaths(home).db);
    for (const table of ['put_away', 'rows', 'answers', 'words'])
      db.exec(`DROP TABLE session_${table}`);
    db.close();
    const stored = await pageOf(examplePages.passed.page.id);
    expect(stored?.turns).toEqual(page?.turns);
    expect(stored?.facts).toEqual(page?.facts);
  });
});
