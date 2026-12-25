import { PAGE_FORMAT, type SessionPage } from '@salidium/protocol';
import { askDaemon, RefusedError } from './daemonAnswer.ts';

const OTHER_VERSION =
  'the daemon that runs is another version of Salidium than this command; run `npx salidium restart`';
/** How often a page is asked for once more, while the daemon still compares other sessions. */
const TRIES = 3;
const PAUSE_MS = 250;

/**
 * The page of a session as the daemon has it. The daemon answers before it has read the other
 * sessions of the project. This program prints only once, so it asks again until they are compared.
 */
export async function daemonPage(
  daemon: { port: number; token: string },
  sessionId: string,
): Promise<SessionPage> {
  const ask = async (have = ''): Promise<SessionPage | undefined> => {
    const route = `/api/sessions/${encodeURIComponent(sessionId)}/page${have && `?have=${encodeURIComponent(have)}`}`;
    const answer = await askDaemon(daemon, route);
    if (answer.status === 204) return undefined;
    if (answer.status === 410) throw new Error(`no session ${sessionId}`);
    if (answer.status === 404) {
      const { error } = (await answer.json().catch(() => ({}))) as { error?: string };
      throw new Error(error === 'unknown session' ? `no session ${sessionId}` : OTHER_VERSION);
    }
    if (!answer.ok) throw new RefusedError(`the page of ${sessionId}`, answer.status, sessionId);
    const page = (await answer.json()) as SessionPage;
    if (page.format !== PAGE_FORMAT) throw new Error(OTHER_VERSION);
    return page;
  };
  let page = await ask();
  // The first question brings the page that the daemon has at hand, the second one the page of now.
  if (page) page = (await ask(page.version)) ?? page;
  for (let tries = 0; page?.facts.uncompared && tries < TRIES; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    const next = await ask(page.version);
    if (!next) break;
    page = next;
  }
  if (!page) throw new Error(OTHER_VERSION);
  return page;
}
