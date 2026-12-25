import type { SessionView } from '@salidium/core';
import { visible } from '@salidium/core/facts';
import {
  type Ask,
  type Found,
  type Hunk,
  PAGE_FORMAT,
  type PageMore,
  type PageTurn,
  type PageWay,
  type SessionLines,
  type SessionPage,
  type WayStep,
  type Words,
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
  /** Files with hidden signs in their names, as the daemon knows them. */
  private readonly paths = new Map<string, string>();

  constructor(token: string, onUnauthorized: () => void) {
    this.token = token;
    this.onUnauthorized = onUnauthorized;
  }

  /** The sessions of the list, after the first time only those that changed. Undefined: none did. */
  async rows(have?: string, signal?: AbortSignal): Promise<SessionLines | undefined> {
    const res = await this.ask('GET', 'rows', { have }, signal);
    return res.status === 204 ? undefined : this.read<SessionLines>(res);
  }

  /** The page. Undefined when it is still the one with the version `have`. */
  async page(id: string, have?: string, signal?: AbortSignal): Promise<SessionPage | undefined> {
    const res = await this.ask('GET', `${encodeURIComponent(id)}/page`, { have }, signal);
    if (res.status === 204) return undefined;
    const page = await this.read<SessionPage>(res);
    if (page.format !== PAGE_FORMAT) throw new OtherFormat();
    return page;
  }

  /** Older requests than one, or further files after so many that are there already. */
  more(id: string, ...[of, after]: ['turns', string] | ['files', number]): Promise<PageMore> {
    return this.json(`${encodeURIComponent(id)}/page/more`, { of, after: `${after}` });
  }

  /** One request with its whole texts. */
  turn(id: string, turn: string): Promise<PageTurn> {
    return this.json(`${encodeURIComponent(id)}/page/turn`, { id: turn });
  }

  /** The same request, asked for only when some of its texts were left out. */
  async whole(id: string, turn: PageTurn): Promise<PageTurn> {
    const texts = [turn.asked, turn.answer, ...turn.added, ...turn.later];
    return texts.some((one) => one?.left) ? this.turn(id, turn.id) : turn;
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
    return this.json(`${encodeURIComponent(id)}/page/lines`, { path: this.real(path) });
  }

  /** The whole report, for the file in which a person keeps it. */
  async view(id: string): Promise<SessionView> {
    return (await (await this.ask('GET', `${encodeURIComponent(id)}/view`)).json()) as SessionView;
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

  private real(path: string): string {
    return this.paths.get(path) ?? path;
  }

  /**
   * An answer with its hidden signs shown. All of it can come out of a folder that somebody else
   * filled: commands, names, printed text, the words of an agent.
   */
  private async read<T>(res: Response): Promise<T> {
    return this.shown(await res.json()) as T;
  }

  private shown(value: unknown, name?: string): unknown {
    if (typeof value === 'string') {
      const text = visible(value);
      if (name === 'path' && text !== value) this.paths.set(text, value);
      return text;
    }
    if (Array.isArray(value)) return value.map((one) => this.shown(one, name));
    if (!value || typeof value !== 'object') return value;
    const all = Object.fromEntries(
      Object.entries(value).map(([key, one]) => [key, this.shown(one, key)]),
    );
    // A sign that is shown takes more room, so the place of a hole behind it moves.
    const { text, gap } = value as Partial<Words>;
    if (text && gap) all.gap = { ...gap, at: visible(text.slice(0, gap.at)).length };
    return all;
  }

  private async json<T>(path: string, query: Query, signal?: AbortSignal): Promise<T> {
    return this.read<T>(await this.ask('GET', path, query, signal));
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
