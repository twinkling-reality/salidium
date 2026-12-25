import { type ExecutionLinks, ExecutionLinksSchema } from '@salidium/project-map';
import type {
  CollectionControlRequest,
  CollectionStatus,
  CrossLaneOverlap,
  DaemonInfo,
  EffectiveOperationalConfig,
  ExplainerSettings,
  ExplainerSettingsRequest,
  LocalAlertState,
  OllamaModels,
  OperationalConfigPatch,
  OperationsOverview,
  PersonalizationSettings,
  PersonalizationSettingsRequest,
  PersonalizedExplanation,
  QueueInspection,
  SemanticChange,
  SessionAskErrorCode,
  SessionAskRequest,
  SessionAskResponse,
  SessionFreshness,
  SessionList,
  SessionSnapshot,
  SessionSummary,
  StorageCompactResult,
  StorageDeletionPreview,
  StorageDeletionResult,
  StorageDeletionScope,
  StoredEvent,
  StreamMessage,
} from '@salidium/protocol';
import {
  CollectionStatusSchema,
  CrossLaneOverlapSchema,
  EffectiveOperationalConfigSchema,
  LocalAlertStateSchema,
  OllamaModelsSchema,
  OperationsOverviewSchema,
  PersonalizationSettingsSchema,
  PersonalizedExplanationSchema,
  SessionAskErrorCodeSchema,
  SessionAskResponseSchema,
  SessionFreshnessSchema,
  StorageCompactResultSchema,
  StorageDeletionPreviewSchema,
  StorageDeletionResultSchema,
  StreamMessageSchema,
  StreamResnapshotRequiredSchema,
} from '@salidium/protocol';

export type UiExecutionLinks = ExecutionLinks & {
  crossLaneOverlaps?: CrossLaneOverlap[];
  freshness?: SessionFreshness;
};

/**
 * Thin client for the daemon's loopback API. The token arrives in the URL fragment when the CLI
 * opens the UI and is kept in localStorage; every request sends it as a bearer header (so it
 * never appears in server logs or referrers) and streams are consumed with fetch, not
 * EventSource, so the same header applies.
 */
export class ApiClient {
  private readonly token: string;
  private readonly onUnauthorized: (() => void) | undefined;

  /** `onUnauthorized` fires once the daemon rejects the token (401) on any request or stream. */
  constructor(token: string, opts: { onUnauthorized?: () => void } = {}) {
    this.token = token;
    this.onUnauthorized = opts.onUnauthorized;
  }

  get authToken(): string {
    return this.token;
  }

  private headers(): HeadersInit {
    return { Authorization: `Bearer ${this.token}` };
  }

  private async get<T>(path: string, signal?: AbortSignal): Promise<T> {
    let res: Response;
    try {
      res = await fetch(path, { headers: this.headers(), signal });
    } catch (err) {
      // A request the caller cancelled is not an unreachable daemon. Let the abort through as
      // itself, so superseding a search cannot raise "daemon unreachable" over a healthy one.
      if (signal?.aborted) throw err;
      throw new ApiError(
        `daemon unreachable${err instanceof Error && err.message ? ` (${err.message})` : ''}`,
        0,
      );
    }
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return (await res.json()) as T;
  }

  info(): Promise<DaemonInfo> {
    return this.get('/api/info');
  }

  operations(): Promise<OperationsOverview> {
    return this.get('/api/operations').then((value) => OperationsOverviewSchema.parse(value));
  }

  async setOperationalConfig(
    patch: OperationalConfigPatch,
    expectedRevision: number,
  ): Promise<EffectiveOperationalConfig> {
    const res = await fetch('/api/operations/config', {
      method: 'PUT',
      headers: {
        ...this.headers(),
        'Content-Type': 'application/json',
        'If-Match': String(expectedRevision),
      },
      body: JSON.stringify(patch),
    });
    if (res.status === 401) this.onUnauthorized?.();
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return EffectiveOperationalConfigSchema.parse(await res.json());
  }

  async resetOperationalConfig(
    key: string | undefined,
    expectedRevision: number,
  ): Promise<EffectiveOperationalConfig> {
    const query = key ? `?key=${encodeURIComponent(key)}` : '';
    const res = await fetch(`/api/operations/config${query}`, {
      method: 'DELETE',
      headers: { ...this.headers(), 'If-Match': String(expectedRevision) },
    });
    if (res.status === 401) this.onUnauthorized?.();
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return EffectiveOperationalConfigSchema.parse(await res.json());
  }

  async drainQueue(): Promise<{ before: QueueInspection; after: QueueInspection }> {
    const res = await fetch('/api/operations/maintenance/drain', {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.status === 401) this.onUnauthorized?.();
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return (await res.json()) as { before: QueueInspection; after: QueueInspection };
  }

  async acknowledgeAlert(id: string): Promise<LocalAlertState> {
    const res = await fetch(`/api/operations/alerts/${encodeURIComponent(id)}/acknowledge`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.status === 401) this.onUnauthorized?.();
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return LocalAlertStateSchema.parse(await res.json());
  }

  async setCollection(action: CollectionControlRequest['action']): Promise<CollectionStatus> {
    const res = await fetch('/api/collection', {
      method: 'PUT',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, reason: 'manual' }),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return CollectionStatusSchema.parse(await res.json());
  }

  async disconnectHooks(provider: string): Promise<CollectionStatus> {
    const res = await fetch(`/api/collection/hooks/${encodeURIComponent(provider)}`, {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return CollectionStatusSchema.parse(await res.json());
  }

  async connectHooks(provider: string): Promise<CollectionStatus> {
    const res = await fetch(`/api/collection/hooks/${encodeURIComponent(provider)}`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return CollectionStatusSchema.parse(await res.json());
  }

  async previewStorageDeletion(scope: StorageDeletionScope): Promise<StorageDeletionPreview> {
    const res = await fetch('/api/operations/storage/preview', {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(scope),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return StorageDeletionPreviewSchema.parse(await res.json());
  }

  async deleteStorage(
    scope: StorageDeletionScope,
    expectedSessions?: number,
  ): Promise<StorageDeletionResult> {
    const res = await fetch('/api/operations/storage/delete', {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope,
        ...(expectedSessions !== undefined ? { expectedSessions } : {}),
      }),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (res.status === 409) {
      const payload = (await res.json().catch(() => undefined)) as
        | { error?: string; preview?: unknown }
        | undefined;
      const preview = payload?.preview
        ? StorageDeletionPreviewSchema.safeParse(payload.preview)
        : undefined;
      throw new ApiError(
        payload?.error ?? 'session count changed before deletion',
        409,
        preview?.success ? preview.data : undefined,
      );
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return StorageDeletionResultSchema.parse(await res.json());
  }

  async compactStorage(): Promise<StorageCompactResult> {
    const res = await fetch('/api/operations/storage/compact', {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) {
      const payload = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
      throw new ApiError(payload?.error ?? `request failed: ${res.status}`, res.status);
    }
    return StorageCompactResultSchema.parse(await res.json());
  }

  async allowProjectMapRepository(
    root: string,
  ): Promise<{ root: string; allowedAt: string; added: boolean }> {
    const res = await fetch('/api/project-map/repositories', {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ root }),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) {
      const payload = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
      throw new ApiError(payload?.error ?? `request failed: ${res.status}`, res.status);
    }
    return (await res.json()) as { root: string; allowedAt: string; added: boolean };
  }

  /**
   * What the explainer will use, when it runs, and what Salidium has observed it consume.
   *
   * The write answers with the same shape the read does, rather than 204, so the surface never has
   * to guess what it now holds: the daemon's environment can be holding the explainer off, and the
   * usage beside the control moves independently of the choices being made.
   */
  explainerSettings(): Promise<ExplainerSettings> {
    return this.get('/api/settings/explainer');
  }

  /** The models installed in the local Ollama. Asking is a loopback request, so only on demand. */
  async ollamaModels(): Promise<OllamaModels> {
    return OllamaModelsSchema.parse(await this.get('/api/settings/explainer/ollama-models'));
  }

  async setExplainerSettings(settings: ExplainerSettingsRequest): Promise<ExplainerSettings> {
    const res = await fetch('/api/settings/explainer', {
      method: 'PUT',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(settings),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return (await res.json()) as ExplainerSettings;
  }

  async personalizationSettings(): Promise<PersonalizationSettings> {
    return PersonalizationSettingsSchema.parse(await this.get('/api/settings/personalization'));
  }

  async setPersonalizationSettings(
    settings: PersonalizationSettingsRequest,
    expectedRevision: string,
  ): Promise<PersonalizationSettings> {
    const res = await fetch('/api/settings/personalization', {
      method: 'PUT',
      headers: {
        ...this.headers(),
        'Content-Type': 'application/json',
        'If-Match': expectedRevision,
      },
      body: JSON.stringify(settings),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return PersonalizationSettingsSchema.parse(await res.json());
  }

  async deletePersonalizationSettings(expectedRevision: string): Promise<PersonalizationSettings> {
    const res = await fetch('/api/settings/personalization', {
      method: 'DELETE',
      headers: { ...this.headers(), 'If-Match': expectedRevision },
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return PersonalizationSettingsSchema.parse(await res.json());
  }

  async personalizedPresentation(sessionId: string): Promise<PersonalizedExplanation> {
    const res = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/personalized-presentation`,
      { method: 'POST', headers: this.headers() },
    );
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(`request failed: ${res.status}`, res.status);
    return PersonalizedExplanationSchema.parse(await res.json());
  }

  /**
   * Explicit, on-demand single-turn model synthesis grounded in the session's redacted evidence.
   * Rejects cleanly in Local only mode, on OpenCode with hosted backends, or when companion-readonly.
   */
  async askSession(
    sessionId: string,
    request: SessionAskRequest,
    signal?: AbortSignal,
  ): Promise<SessionAskResponse> {
    let res: Response;
    try {
      res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/ask`, {
        method: 'POST',
        headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ApiError(
        `daemon unreachable${err instanceof Error && err.message ? ` (${err.message})` : ''}`,
        0,
      );
    }
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) {
      const payload = (await res.json().catch(() => undefined)) as
        | { error?: string; code?: unknown }
        | undefined;
      const parsedCode = SessionAskErrorCodeSchema.safeParse(payload?.code);
      throw new ApiError(
        payload?.error ?? `request failed: ${res.status}`,
        res.status,
        undefined,
        parsedCode.success ? parsedCode.data : undefined,
      );
    }
    return SessionAskResponseSchema.parse(await res.json());
  }

  sessions(): Promise<SessionSummary[]> {
    return this.get('/api/sessions');
  }

  /**
   * Sessions matching every word of `query`, searched over the whole store rather than over the
   * rows this client happens to hold, with the size of the matched set and of the store beside
   * them. `limit` 0 asks for those two numbers alone — which is what the default view needs, since
   * it is already showing the rows. Omitting it takes the daemon's page size.
   *
   * `signal` is how a superseded search is cancelled. It is not the only guard: the response
   * echoes the query it answers, so one that arrives late is discarded rather than painted over
   * newer typing.
   */
  searchSessions(
    query: string,
    opts: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<SessionList> {
    const q = query.trim();
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    return this.get(`/api/sessions/search?${params}`, opts.signal);
  }

  /**
   * Where the session's changed files sit in the codebase. Parsed, because the panel draws status
   * words from its enumerations and a document of another shape must not reach it half-understood.
   * Preserves optional daemon-attached `crossLaneOverlaps` and `freshness` when valid.
   */
  sessionLinks(sessionId: string, signal?: AbortSignal): Promise<UiExecutionLinks> {
    return this.get(`/api/sessions/${encodeURIComponent(sessionId)}/links`, signal).then(
      (value) => {
        const base = ExecutionLinksSchema.parse(value);
        if (!value || typeof value !== 'object') {
          return base;
        }
        const record = value as Record<string, unknown>;
        const overlaps =
          'crossLaneOverlaps' in record
            ? CrossLaneOverlapSchema.array().safeParse(record.crossLaneOverlaps)
            : undefined;
        const freshness =
          'freshness' in record ? SessionFreshnessSchema.safeParse(record.freshness) : undefined;
        return {
          ...base,
          ...(overlaps?.success ? { crossLaneOverlaps: overlaps.data } : {}),
          ...(freshness?.success ? { freshness: freshness.data } : {}),
        };
      },
    );
  }

  snapshot(sessionId: string): Promise<SessionSnapshot> {
    return this.get(`/api/sessions/${encodeURIComponent(sessionId)}/snapshot?changes=400`);
  }

  stateAtTime(sessionId: string, ts: string): Promise<{ state: unknown; seq: number }> {
    return this.get(
      `/api/sessions/${encodeURIComponent(sessionId)}/state?atTime=${encodeURIComponent(ts)}`,
    );
  }

  changes(sessionId: string, afterSeq = -1, untilSeq?: number): Promise<SemanticChange[]> {
    const until = untilSeq === undefined ? '' : `&until=${untilSeq}`;
    return this.get(
      `/api/sessions/${encodeURIComponent(sessionId)}/changes?after=${afterSeq}${until}`,
    );
  }

  events(
    sessionId: string,
    afterSeq: number,
    untilSeq?: number,
    limit = 5000,
  ): Promise<StoredEvent[]> {
    const until = untilSeq === undefined ? '' : `&until=${untilSeq}`;
    return this.get(
      `/api/sessions/${encodeURIComponent(sessionId)}/events?after=${afterSeq}${until}&limit=${limit}`,
    );
  }

  raw(
    sessionId: string,
    eventId: string,
  ): Promise<{ event: StoredEvent; raw: unknown; path?: string; line?: number; reason?: string }> {
    return this.get(
      `/api/sessions/${encodeURIComponent(sessionId)}/raw/${encodeURIComponent(eventId)}`,
    );
  }

  /**
   * Opens a server-sent event stream and dispatches parsed messages. Returns an abort function.
   * Reconnects with backoff until aborted; `onStatus` reports connection state.
   */
  stream(
    path: string | (() => string),
    onMessage: (m: StreamMessage) => void,
    onStatus: (s: 'connecting' | 'open' | 'reconnecting' | 'closed') => void,
    onResnapshotRequired?: () => void,
  ): () => void {
    let aborted = false;
    let abortCurrent: (() => void) | undefined;
    let attempt = 0;
    const connect = async () => {
      while (!aborted) {
        onStatus(attempt === 0 ? 'connecting' : 'reconnecting');
        try {
          const url = typeof path === 'function' ? path() : path;
          let buffer = '';
          const consume = (chunk: string) => {
            buffer += chunk;
            let idx = buffer.indexOf('\n\n');
            while (idx !== -1) {
              const frame = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              for (const line of frame.split('\n')) {
                if (!line.startsWith('data: ')) continue;
                try {
                  const message = StreamMessageSchema.safeParse(JSON.parse(line.slice(6)));
                  if (message.success) onMessage(message.data);
                } catch {
                  /* ignore malformed frame */
                }
              }
              idx = buffer.indexOf('\n\n');
            }
          };

          if (needsProgressiveXhr()) {
            const result = await xhrStream(
              url,
              this.token,
              consume,
              () => {
                onStatus('open');
                attempt = 0;
              },
              (abort) => {
                abortCurrent = abort;
              },
            );
            if (result.status === 409) {
              const parsed = StreamResnapshotRequiredSchema.safeParse(parseJson(result.body));
              if (parsed.success) {
                onStatus('closed');
                onResnapshotRequired?.();
                return;
              }
            }
            if (result.status === 401) throw new ApiError('unauthorized', 401);
            if (result.status !== 0 && (result.status < 200 || result.status >= 300))
              throw new ApiError(`stream failed: ${result.status}`, result.status);
          } else {
            const controller = new AbortController();
            abortCurrent = () => controller.abort();
            // Firefox lets a request wait for an equal one that it could take from its cache. A stream
            // has no end, so in a second window it would wait for ever.
            const res = await fetch(url, {
              cache: 'no-store',
              headers: this.headers(),
              signal: controller.signal,
            });
            if (res.status === 409) {
              const parsed = StreamResnapshotRequiredSchema.safeParse(await res.json());
              if (parsed.success) {
                onStatus('closed');
                onResnapshotRequired?.();
                return;
              }
            }
            if (!res.ok || !res.body)
              throw new ApiError(`stream failed: ${res.status}`, res.status);
            onStatus('open');
            attempt = 0;
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            for (;;) {
              const { value, done } = await reader.read();
              if (done) break;
              consume(decoder.decode(value, { stream: true }));
            }
          }
        } catch (err) {
          if (aborted) break;
          if (err instanceof ApiError && err.status === 401) {
            onStatus('closed');
            this.onUnauthorized?.();
            return;
          }
        }
        if (aborted) break;
        attempt++;
        await new Promise((r) => setTimeout(r, Math.min(15000, 500 * 2 ** Math.min(attempt, 5))));
      }
      onStatus('closed');
    };
    void connect();
    return () => {
      aborted = true;
      abortCurrent?.();
    };
  }
}

/**
 * WebKit exposes fetch response bodies as ReadableStreams but can hold a live HTTP response until
 * it ends. XHR progress events are incremental in the same engines and still allow the bearer
 * header EventSource cannot send, so WebKit uses that transport with the identical frame parser.
 */
function needsProgressiveXhr(): boolean {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return (
    /AppleWebKit/i.test(agent) &&
    !/(?:Chrome|Chromium|Edg|OPR)\//i.test(agent) &&
    typeof XMLHttpRequest !== 'undefined'
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function xhrStream(
  path: string,
  token: string,
  onChunk: (chunk: string) => void,
  onOpen: () => void,
  registerAbort: (abort: () => void) => void,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let seen = 0;
    let opened = false;
    const openedOnce = () => {
      if (opened || xhr.status !== 200) return;
      opened = true;
      onOpen();
    };
    const consume = () => {
      openedOnce();
      if (xhr.status !== 200 || xhr.responseText.length <= seen) return;
      onChunk(xhr.responseText.slice(seen));
      seen = xhr.responseText.length;
    };

    xhr.open('GET', path);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.onreadystatechange = () => {
      if (xhr.readyState >= XMLHttpRequest.HEADERS_RECEIVED) openedOnce();
      if (xhr.readyState === XMLHttpRequest.LOADING) consume();
    };
    xhr.onprogress = consume;
    xhr.onload = () => {
      consume();
      resolve({ status: xhr.status, body: xhr.responseText });
    };
    xhr.onerror = () => reject(new Error('stream failed'));
    xhr.onabort = () => resolve({ status: 0, body: '' });
    registerAbort(() => xhr.abort());
    xhr.send();
  });
}

export class ApiError extends Error {
  readonly status: number;
  readonly preview: StorageDeletionPreview | undefined;
  readonly code: SessionAskErrorCode | undefined;
  constructor(
    message: string,
    status: number,
    preview?: StorageDeletionPreview,
    code?: SessionAskErrorCode,
  ) {
    super(message);
    this.status = status;
    this.preview = preview;
    this.code = code;
  }
}

export type AuthRealm = 'owner' | 'companion-readonly';

const TOKEN_KEY = 'salidium.token';
const ALT_TOKEN_KEY = 'salidium_token';
const AUTH_REALM_KEY = 'salidium_auth_realm';

/**
 * A token from the address bar that the daemon has not accepted yet, while another one is saved. It
 * stays in this tab until then: a link with a wrong key would otherwise sign out every tab.
 */
let unproven: { token: string; realm: AuthRealm } | undefined;

export function setAuthRealm(realm: AuthRealm): void {
  if (unproven) {
    unproven.realm = realm;
    return;
  }
  if (typeof localStorage === 'undefined') return;
  localStorage.setItem(AUTH_REALM_KEY, realm);
}

export function getAuthRealm(): AuthRealm {
  if (unproven) return unproven.realm;
  if (typeof localStorage === 'undefined') return 'owner';
  if (localStorage.getItem(AUTH_REALM_KEY) === 'companion-readonly') {
    return 'companion-readonly';
  }
  const stored = localStorage.getItem(ALT_TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY) ?? '';
  return stored.startsWith('salv_') ? 'companion-readonly' : 'owner';
}

/*
 * The token lives in localStorage, so every tab of this interface shares one sign-in and a link
 * that names a session opens it in a new tab without a trip to the terminal. localStorage belongs
 * to this exact origin, port included, and the daemon rotates the token on every start, so a stale
 * one fails once, is forgotten, and the gate asks again.
 */

function scrubHashToken(hash: string, key: 'companion' | 'token'): void {
  const qIdx = hash.indexOf('?');
  let cleaned: string;
  if (qIdx >= 0) {
    const route = hash.slice(0, qIdx);
    const params = new URLSearchParams(hash.slice(qIdx + 1));
    params.delete(key);
    const rest = params.toString();
    cleaned = rest ? `${route}?${rest}` : route;
  } else {
    const pattern = key === 'companion' ? /[#?&]?companion=[^&#\s]+/ : /[#?&]?token=[^&#\s]+/;
    cleaned = hash.replace(pattern, '').replace(/^#[?&]/, '#');
  }
  const nextUrl = `${window.location.pathname}${window.location.search ?? ''}${cleaned === '#' ? '' : cleaned}`;
  const hist =
    typeof window !== 'undefined' && window.history
      ? window.history
      : typeof history !== 'undefined'
        ? history
        : undefined;
  hist?.replaceState(null, '', nextUrl);
}

function savedToken(): string | undefined {
  if (typeof localStorage === 'undefined') return undefined;
  return localStorage.getItem(ALT_TOKEN_KEY) ?? localStorage.getItem(TOKEN_KEY) ?? undefined;
}

function takeFromLink(token: string, realm: AuthRealm): void {
  const saved = savedToken();
  if (saved && saved !== token) unproven = { token, realm };
  else rememberToken(token, realm);
}

/** The daemon answered this token, so it is the one to keep for every tab. */
export function tokenAccepted(token: string): void {
  if (unproven && unproven.token === token) rememberToken(token, unproven.realm);
}

/**
 * Drops a token the daemon refused and returns the one to go back to: the saved token, when it was
 * another one that was refused. Otherwise the refused token is forgotten in every tab. That it was
 * a paired device stays known, or its first screen after a reload would be the owner's.
 */
export function tokenRefused(token: string): string | undefined {
  const realm = getAuthRealm();
  unproven = undefined;
  const saved = savedToken();
  if (saved && saved !== token) return saved;
  clearToken();
  if (realm === 'companion-readonly') setAuthRealm(realm);
  return undefined;
}

/** A paired device whose access was removed, until it is paired again. */
export function lostAccess(): boolean {
  return !unproven && !savedToken() && getAuthRealm() === 'companion-readonly';
}

/** Reads `#companion=<token>` or `#token=<token>` from the URL hash, takes token + realm, and scrubs the hash. */
export function readTokenFromHash(): string | undefined {
  if (typeof window === 'undefined' || !window.location?.hash) return undefined;
  const hash = window.location.hash;
  const rawParams = hash.startsWith('#') ? hash.slice(1) : hash;
  const params = new URLSearchParams(rawParams);

  const companionParam =
    params.get('companion') ?? /(?:^|[#?&])companion=([A-Za-z0-9_-]+)/.exec(hash)?.[1];
  if (companionParam) {
    takeFromLink(companionParam, 'companion-readonly');
    scrubHashToken(hash, 'companion');
    return companionParam;
  }

  const tokenParam =
    params.get('token') ?? /(?:^|[#?&])token=(salv_[A-Za-z0-9_-]+|[0-9a-f]+)/.exec(hash)?.[1];
  if (tokenParam) {
    takeFromLink(tokenParam, tokenParam.startsWith('salv_') ? 'companion-readonly' : 'owner');
    scrubHashToken(hash, 'token');
    return tokenParam;
  }

  return undefined;
}

/** Reads the token from the URL fragment (once) or localStorage; strips it from the URL. */
export function resolveToken(): string | undefined {
  const fromHash = readTokenFromHash();
  return fromHash ?? unproven?.token ?? savedToken();
}

/**
 * Keeps a token the reader pasted, so it survives a reload exactly as one delivered in the URL
 * does. `resolveToken` already writes the hash's token here; this is the same store, reached from
 * the other door.
 */
export function rememberToken(token: string, realm?: AuthRealm): void {
  unproven = undefined;
  localStorage.setItem(ALT_TOKEN_KEY, token);
  localStorage.setItem(TOKEN_KEY, token);
  setAuthRealm(realm ?? (token.startsWith('salv_') ? 'companion-readonly' : 'owner'));
}

/**
 * The token out of anything a reader is plausibly holding: the bare value, or the whole URL the
 * CLI printed, which is what you get from selecting a line of terminal output. `undefined` when it
 * is neither, so the gate can say so rather than storing a string that will only fail later.
 */
export function readToken(input: string): string | undefined {
  const text = input.trim();
  const inCompanionUrl = /companion=(salv_[A-Za-z0-9_-]{8,}|[0-9a-f]{16,})/.exec(text);
  if (inCompanionUrl?.[1]) return inCompanionUrl[1];
  const inTokenUrl = /token=(salv_[A-Za-z0-9_-]{8,}|[0-9a-f]+)/.exec(text);
  if (inTokenUrl?.[1]) return inTokenUrl[1];
  if (/^salv_[A-Za-z0-9_-]{8,}$/.test(text)) return text;
  return /^[0-9a-f]{16,}$/.test(text) ? text : undefined;
}

/** Forgets a token the daemon rejected, in every tab, so the gate asks for a fresh `salidium open`. */
export function clearToken(): void {
  unproven = undefined;
  localStorage.removeItem(ALT_TOKEN_KEY);
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(AUTH_REALM_KEY);
  // A tab from a build that kept the token per tab still holds a copy; drop it with the rest.
  sessionStorage.removeItem(ALT_TOKEN_KEY);
  sessionStorage.removeItem(TOKEN_KEY);
}
