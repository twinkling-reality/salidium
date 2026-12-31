import { createHash, randomBytes } from 'node:crypto';
import {
  ROW_VERSION,
  type SessionLines,
  type SessionPage,
  type SessionRow,
  type SessionSummary,
} from '@salidium/protocol';
import { findSessions } from '../sessions/findSessions.ts';
import { GONE, SessionPages } from '../sessions/sessionPage.ts';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { writeFailure } from '../storage/writeFailure.ts';

/** The list holds this many of the newest sessions, */
export const LIST_NEWEST = 500;
/** and all with an entry in so many days, */
export const LIST_DAYS = 14;
/** but never more than this. */
export const LIST_MOST = 2_000;
const DAY_MS = 24 * 60 * 60_000;

export interface PageAnswer {
  status: number;
  body?: unknown;
}

/** Who asks. A paired device reads and starts nothing. `gone` ends a question that is kept open. */
export interface Reader {
  paired?: boolean;
  gone?: AbortSignal;
}

const OF_SESSION =
  /^\/api\/sessions\/([^/]+)\/(put-away|another-agent|page(?:\/(?:more|turn|steps|step|lines))?)$/;

const refused = (status: number, error: string): PageAnswer => ({ status, body: { error } });
/** What was asked for, or that it is not there. */
const found = (body: unknown, what: string): PageAnswer => {
  // The page changed since the reader got its part. It asks for that part from the beginning.
  if (body === GONE) return refused(409, `${what} is not where it was`);
  return body === undefined ? refused(404, `unknown ${what}`) : { status: 200, body };
};

/** The page for a paired device: nothing that only the computer with Salidium on it can do. */
const forPaired = (page: SessionPage): SessionPage => ({
  ...page,
  ask: { can: 'none', because: 'paired' },
  ...(page.written.state === 'none' || page.written.state === 'off'
    ? { written: { state: 'not-here' as const } }
    : {}),
});

const digest = (value: unknown): string =>
  createHash('sha1').update(JSON.stringify(value)).digest('base64');

/** The routes of the page of a session and of the new list, under `/api/sessions`. */
export class PageRoutes {
  private readonly registry: SessionRegistry;
  private readonly now: () => number;
  private given: SessionPages | undefined;
  private readonly run = randomBytes(8).toString('hex');
  /** Rises with each change that a question finds. */
  private change = 0;
  private head = '';
  /** What each session of the list looked like, and the change with which it began to. */
  private lines = new Map<string, { look: string; since: number }>();

  constructor(registry: SessionRegistry, now: () => number = Date.now, pages?: SessionPages) {
    this.registry = registry;
    this.now = now;
    this.given = pages;
  }

  /** Made at the first question, unless the daemon has them already. */
  private get pages(): SessionPages {
    this.given ??= new SessionPages(this.registry, { now: this.now });
    return this.given;
  }

  /** Undefined when the way is not one of these. */
  answer(
    method: string | undefined,
    url: URL,
    reader: Reader = {},
  ): PageAnswer | Promise<PageAnswer> | undefined {
    if (url.pathname === '/api/sessions/rows' && method === 'GET') {
      const lines = this.changedSince(url.searchParams.get('have') ?? '');
      return lines ? { status: 200, body: lines } : { status: 204 };
    }
    if (url.pathname === '/api/sessions/find' && method === 'GET')
      return this.find(url.searchParams, reader);
    const [, name = '', what = ''] = OF_SESSION.exec(url.pathname) ?? [];
    if (!what) return undefined;
    let sessionId: string;
    try {
      sessionId = decodeURIComponent(name);
    } catch {
      return refused(400, 'invalid percent-encoding in path');
    }
    if (what === 'put-away' && (method === 'PUT' || method === 'DELETE'))
      return this.putAway(sessionId, method === 'PUT');
    if (what === 'another-agent' && (method === 'POST' || method === 'DELETE'))
      return this.askAnother(method, sessionId, reader);
    if (!what.startsWith('page') || method !== 'GET') return undefined;
    if (what === 'page') return this.page(sessionId, url.searchParams.get('have'), reader);
    if (!this.registry.summaryOf(sessionId)) return this.notHere(sessionId);
    return this.registry
      .ready(sessionId)
      .then(() => this.pressed(sessionId, what.slice('page/'.length), url.searchParams));
  }

  /** Searches all sessions. It ends when its reader goes, as with each letter that is typed. */
  private async find(query: URLSearchParams, { gone }: Reader): Promise<PageAnswer> {
    const after = query.get('after');
    const body = await findSessions(this.registry.toSearch(), query.get('q') ?? '', {
      ...(after ? { after } : {}),
      ...(gone ? { signal: gone } : {}),
    });
    return body ? { status: 200, body } : { status: 204 };
  }

  private async page(
    sessionId: string,
    have: string | null,
    { paired, gone }: Reader,
  ): Promise<PageAnswer> {
    const page = await this.pages.answer(sessionId, have ?? undefined, gone);
    if (page === 'same') return { status: 204 };
    if (!page) return this.notHere(sessionId);
    return { status: 200, body: paired ? forPaired(page) : page };
  }

  /** One that was deleted is told apart, because somebody can still have its page open. */
  private notHere(sessionId: string): PageAnswer {
    return this.registry.isDeleted(sessionId)
      ? refused(410, 'the session was deleted')
      : refused(404, 'unknown session');
  }

  /** What a press on the page asks for. */
  private pressed(sessionId: string, what: string, query: URLSearchParams): PageAnswer {
    const { pages } = this;
    const [id, after, step] = ['id', 'after', 'step'].map((name) => query.get(name) ?? '');
    if (what === 'more') {
      const of = query.get('of');
      if (!after || (of !== 'turns' && of !== 'files'))
        return refused(400, 'expected of=turns or of=files, and after');
      if (of === 'files' && !/^\d{1,9}$/.test(after))
        return refused(400, 'expected in after how many files are there already');
      return found(pages.more(sessionId, of, after), of === 'turns' ? 'request' : 'file');
    }
    if (what === 'steps') {
      const turn = query.get('turn');
      if (step) return found(pages.steps(sessionId, { step }), 'step');
      if (!turn) return refused(400, 'expected turn or step');
      const way = pages.steps(sessionId, { turn, ...(after ? { after } : {}) });
      return found(way, way === GONE ? 'entry' : 'request');
    }
    if (what === 'lines') {
      const path = query.get('path');
      return path ? found(pages.lines(sessionId, path), 'file') : refused(400, 'expected path');
    }
    if (!id) return refused(400, 'expected id');
    return what === 'turn'
      ? found(pages.turn(sessionId, id), 'request')
      : found(pages.step(sessionId, id), 'step');
  }

  private async askAnother(
    method: 'POST' | 'DELETE',
    sessionId: string,
    { paired }: Reader,
  ): Promise<PageAnswer> {
    if (paired) return refused(403, 'a paired device can only read');
    if (!this.registry.summaryOf(sessionId)) return refused(404, 'unknown session');
    const { another } = this.pages;
    if (method === 'DELETE') {
      another?.stop(sessionId);
      return { status: 204 };
    }
    if (!another) return refused(409, 'no other agent can be started from here');
    const because = await another.start(sessionId);
    return because ? { status: 409, body: { because } } : { status: 202 };
  }

  /** A summary with what the new list shows beside it, where there is something. */
  line(summary: SessionSummary): SessionSummary {
    const row = this.rowOf(summary);
    const away = this.pages.awayOf(summary);
    return {
      ...summary,
      ...(row ? { row } : {}),
      ...(away ? { away } : {}),
      ...(this.registry.isUnreadable(summary.id) ? { unreadable: true as const } : {}),
    };
  }

  private putAway(sessionId: string, away: boolean): PageAnswer {
    const summary = this.registry.summaryOf(sessionId);
    if (!summary) return refused(404, 'unknown session');
    const { pages } = this.registry;
    try {
      if (away) {
        // A session of this moment may not be in the store yet.
        this.registry.flush(sessionId);
        const at = new Date(this.now()).toISOString();
        if (!pages.putAway(sessionId, at, summary.lastEventAt))
          return refused(503, 'the session is not stored yet');
      } else pages.restore(sessionId);
    } catch (error) {
      if (!writeFailure(error)) throw error;
      return refused(503, 'the store takes no writes');
    }
    this.registry.announce(sessionId);
    return { status: 204 };
  }

  /** None that is older than its session: a check that passed then can have failed since. */
  private rowOf({ id, latestSeq }: SessionSummary): SessionRow | undefined {
    const stored = this.registry.pages.row(id);
    if (stored?.v !== ROW_VERSION) return undefined;
    if (stored.seq < latestSeq && !this.pages.isRowDue(id)) return undefined;
    try {
      return JSON.parse(stored.json) as SessionRow;
    } catch {
      return undefined;
    }
  }

  private newest(): SessionSummary[] {
    const since = new Date(this.now() - LIST_DAYS * DAY_MS).toISOString();
    return this.registry
      .listSessions(LIST_MOST)
      .slice(0, LIST_MOST)
      .filter((s, i) => i < LIST_NEWEST || (s.lastEventAt ?? s.startedAt ?? '') >= since);
  }

  /**
   * The list is compared with itself as it was at the last question, and not put together from
   * what was announced. So nothing that changes a line can be forgotten here.
   */
  private changedSince(have: string): SessionLines | undefined {
    const sessions = this.newest().map((summary) => this.line(summary));
    const ids = sessions.map(({ id }) => id);
    const total = Math.max(this.registry.searchSessions({ limit: 0 }).total, ids.length);
    const waiting = this.registry.countUnread();
    const { pausedSince: paused } = this.registry;

    const next = this.change + 1;
    const lines = new Map<string, { look: string; since: number }>();
    for (const session of sessions) {
      const look = digest(session);
      const before = this.lines.get(session.id);
      lines.set(session.id, before?.look === look ? before : { look, since: next });
    }
    const head = digest([total, waiting, paused, ids]);
    if (head !== this.head || [...lines.values()].some(({ since }) => since === next))
      this.change = next;
    this.head = head;
    this.lines = lines;

    const [run, change] = have.split('.');
    const asked = run === this.run && /^\d+$/.test(change ?? '') ? Number(change) : 0;
    const known = asked > this.change ? 0 : asked;
    if (known === this.change) return undefined;
    return {
      version: `${this.run}.${this.change}`,
      total,
      waiting,
      ...(paused ? { paused } : {}),
      ids,
      sessions: sessions.filter(({ id }) => (lines.get(id)?.since ?? next) > known),
    };
  }
}
