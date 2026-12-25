/*
 * A real Salidium daemon with made-up sessions, for pictures and films and to look around in.
 *
 * Nothing here is a mock. The events of `demo-sessions.mjs` go through the daemon's own ingest,
 * which validates and redacts them. Everything a page shows, such as the changed files, the checks
 * and what came after them, is worked out by the product from these events and not written down
 * here. If the product works it out differently, the pictures change with it.
 *
 *   node scripts/demo-daemon.mjs
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../packages/daemon/dist/index.js';
import { demoSessions, MAIN } from './demo-sessions.mjs';

/** Where the pages are. Everything that opens one takes its address from here. */
const PAGES = '#/next';

/*
 * The instant that a picture calls now, a Thursday afternoon. The times of the sessions are measured
 * back from it and the browser reads it too (`capture-context.mjs`), so that the same code gives the
 * same picture today and next year. With the real time "26 min ago" becomes "27 min ago" between two
 * pictures, and a real change cannot be told from that.
 */
export const CAPTURE_INSTANT = Date.parse('2026-08-20T16:20:00.000Z');

/**
 * Starts the daemon with the sessions in it. `at`: what the sessions and the daemon call now. For a
 * person who looks around it is the real time, so that the ages on the page are true.
 */
export async function startDemo({ at = Date.now() } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'salidium-demo-'));
  const handle = await startDaemon({
    // It calls a session at work only while its last entry is younger than 15 minutes.
    now: () => at,
    home: join(temporary, 'salidium'),
    userHome: join(temporary, 'providers'),
    port: 0,
    historyDays: 0,
    gitEnrichment: false,
    // No program of an agent is found, and a new home uses no model. So nothing is added later, and
    // no picture depends on what a model writes in that minute.
    providers: [],
    logLevel: 'silent',
    uiDist: fileURLToPath(new URL('../packages/ui/dist', import.meta.url)),
  });

  const sessions = new Map();
  for (const { slug, id, cwd, events } of demoSessions(at)) {
    handle.registry.ingest(id, events, { cwd });
    handle.registry.flush(id);
    sessions.set(slug, id);
  }

  const origin = `http://127.0.0.1:${handle.port}`;
  const open = (page) => `${origin}/${PAGES}${page}?token=${handle.token}`;
  return {
    now: at,
    /** The list of the sessions. */
    list: open(''),
    /** The page of a session, by its name in `demo-sessions.mjs`. */
    page(slug = MAIN) {
      const id = sessions.get(slug);
      if (!id) throw new Error(`the demo has no session "${slug}"`);
      return open(`/s/${encodeURIComponent(id)}`);
    },
    /** What a browser sees that has no key. */
    withoutKey: `${origin}/${PAGES}`,
    async stop() {
      await handle.stop();
      await rm(temporary, { recursive: true, force: true });
    },
  };
}

// Started directly it stays, to look around in.
if (import.meta.url === `file://${process.argv[1]}`) {
  const demo = await startDemo();
  console.log(`The list:  ${demo.list}`);
  console.log(`A session: ${demo.page()}`);
  const stop = async () => {
    await demo.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
