import { createHash, randomBytes } from 'node:crypto';
import {
  ROW_VERSION,
  type SessionLines,
  type SessionRow,
  type SessionSummary,
} from '@salidium/protocol';
import type { SessionRegistry } from '../sessions/sessionRegistry.ts';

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

const digest = (value: unknown): string =>
  createHash('sha1').update(JSON.stringify(value)).digest('base64');

/** The routes of the page of a session and of the new list, under `/api/sessions`. */
export class PageRoutes {
  private readonly registry: SessionRegistry;
  private readonly now: () => number;
  private readonly run = randomBytes(8).toString('hex');
  /** Rises with each change that a question finds. */
  private change = 0;
  private head = '';
  /** What each session of the list looked like, and the change with which it began to. */
  private lines = new Map<string, { look: string; since: number }>();

  constructor(registry: SessionRegistry, now: () => number = Date.now) {
    this.registry = registry;
    this.now = now;
  }

  /** Undefined when the way is not one of these. */
  answer(method: string | undefined, url: URL): PageAnswer | undefined {
    if (url.pathname === '/api/sessions/rows' && method === 'GET') {
      const lines = this.changedSince(url.searchParams.get('have') ?? '');
      return lines ? { status: 200, body: lines } : { status: 204 };
    }
    const putAway = /^\/api\/sessions\/([^/]+)\/put-away$/.exec(url.pathname)?.[1];
    if (putAway && (method === 'PUT' || method === 'DELETE')) {
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(putAway);
      } catch {
        return { status: 400, body: { error: 'invalid percent-encoding in path' } };
      }
      return this.putAway(sessionId, method === 'PUT')
        ? { status: 204 }
        : { status: 404, body: { error: 'unknown session' } };
    }
    return undefined;
  }

  /** A summary with what the new list shows beside it, where there is something. */
  line(summary: SessionSummary): SessionSummary {
    const row = this.rowOf(summary.id);
    const away = this.awayOf(summary);
    return {
      ...summary,
      ...(row ? { row } : {}),
      ...(away ? { away } : {}),
      ...(this.registry.isUnreadable(summary.id) ? { unreadable: true as const } : {}),
    };
  }

  private putAway(sessionId: string, away: boolean): boolean {
    const summary = this.registry.summaryOf(sessionId);
    if (!summary) return false;
    const { pages } = this.registry;
    if (away) {
      // A session of this moment may not be in the store yet.
      this.registry.flush(sessionId);
      const at = new Date(this.now()).toISOString();
      if (!pages.putAway(sessionId, at, summary.lastEventAt)) return false;
    } else pages.restore(sessionId);
    this.registry.announce(sessionId);
    return true;
  }

  /** Work brings a session back. What Salidium itself records does not move `lastEventAt`. */
  private awayOf({ id, lastEventAt = '' }: SessionSummary): string | undefined {
    const away = this.registry.pages.putAwayOf(id);
    return away && lastEventAt <= (away.lastEventAt ?? '') ? away.at : undefined;
  }

  private rowOf(sessionId: string): SessionRow | undefined {
    const stored = this.registry.pages.row(sessionId);
    if (stored?.v !== ROW_VERSION) return undefined;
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

    const next = this.change + 1;
    const lines = new Map<string, { look: string; since: number }>();
    for (const session of sessions) {
      const look = digest(session);
      const before = this.lines.get(session.id);
      lines.set(session.id, before?.look === look ? before : { look, since: next });
    }
    const head = digest([total, waiting, ids]);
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
      ids,
      sessions: sessions.filter(({ id }) => (lines.get(id)?.since ?? next) > known),
    };
  }
}
