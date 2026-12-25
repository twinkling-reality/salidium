import {
  type Ask,
  type Found,
  type Hunk,
  PAGE_FORMAT,
  type PageMore,
  type PageTurn,
  type PageWay,
  type SessionPage,
  type WayStep,
} from '@salidium/protocol';
import { ApiError } from './client.ts';

/** The daemon answers in a form that this window does not know. It has to be loaded again. */
export class OtherFormat extends Error {
  constructor() {
    super('the page has another format');
  }
}

type Query = Record<string, string | number | undefined>;

/** Asks the daemon for the page of a session and for what a press on it brings. */
export class PageClient {
  private readonly token: string;
  private readonly onUnauthorized: () => void;

  constructor(token: string, onUnauthorized: () => void) {
    this.token = token;
    this.onUnauthorized = onUnauthorized;
  }

  /** The page. Undefined when it is still the one with the version `have`. */
  async page(id: string, have?: string, signal?: AbortSignal): Promise<SessionPage | undefined> {
    const res = await this.ask('GET', `${encodeURIComponent(id)}/page`, { have }, signal);
    if (res.status === 204) return undefined;
    const page = (await res.json()) as SessionPage;
    if (page.format !== PAGE_FORMAT) throw new OtherFormat();
    return page;
  }

  /** Older requests or further files. `after` is the last one that is there already. */
  more(id: string, of: 'turns' | 'files', after: string): Promise<PageMore> {
    return this.json(`${encodeURIComponent(id)}/page/more`, { of, after });
  }

  /** One request with its whole texts. */
  turn(id: string, turn: string): Promise<PageTurn> {
    return this.json(`${encodeURIComponent(id)}/page/turn`, { id: turn });
  }

  /**
   * The steps of a request, those behind `after` when some are there already. A run, a file and a
   * failed test know only their step: with it comes the request that holds it, named in `turn`.
   */
  steps(id: string, of: { turn: string; after?: string } | { step: string }): Promise<PageWay> {
    return this.json(`${encodeURIComponent(id)}/page/steps`, of);
  }

  /** One step with its whole command and all that was recorded of its output. */
  step(id: string, step: string): Promise<WayStep> {
    return this.json(`${encodeURIComponent(id)}/page/step`, { id: step });
  }

  /** All lines of the last change of a file. */
  lines(id: string, path: string): Promise<Hunk[]> {
    return this.json(`${encodeURIComponent(id)}/page/lines`, { path });
  }

  /** Searches all sessions. `after` goes on where an answer before ended. */
  find(word: string, after?: string, signal?: AbortSignal): Promise<Found> {
    return this.json('find', { q: word, after }, signal);
  }

  async putAway(id: string, away: boolean): Promise<void> {
    await this.ask(away ? 'PUT' : 'DELETE', `${encodeURIComponent(id)}/put-away`);
  }

  /** Asks another agent. Gives the reason when none can be started, else nothing. */
  async askAnother(id: string): Promise<Ask['because']> {
    const res = await this.ask('POST', `${encodeURIComponent(id)}/another-agent`);
    if (res.status !== 409) return undefined;
    return ((await res.json()) as Pick<Ask, 'because'>).because ?? 'busy';
  }

  async stopAsking(id: string): Promise<void> {
    await this.ask('DELETE', `${encodeURIComponent(id)}/another-agent`);
  }

  private async json<T>(path: string, query: Query, signal?: AbortSignal): Promise<T> {
    return (await (await this.ask('GET', path, query, signal)).json()) as T;
  }

  private async ask(
    method: string,
    path: string,
    query: Query = {},
    signal?: AbortSignal,
  ): Promise<Response> {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query))
      if (value !== undefined) params.set(name, String(value));
    const search = params.size > 0 ? `?${params}` : '';
    let res: Response;
    try {
      res = await fetch(`/api/sessions/${path}${search}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}` },
        signal,
      });
    } catch (err) {
      // A request that was called back is no daemon that does not answer.
      if (signal?.aborted) throw err;
      throw new ApiError('daemon unreachable', 0);
    }
    if (res.status === 401) {
      this.onUnauthorized();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok && !(method === 'POST' && res.status === 409))
      throw new ApiError(`request failed: ${res.status}`, res.status);
    return res;
  }
}
