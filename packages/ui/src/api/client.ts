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
  LoginStart,
  OllamaModels,
  OperationalConfigPatch,
  OperationsOverview,
  PersonalizationSettings,
  QueueInspection,
  SessionFreshness,
  SessionSnapshot,
  SetupChoices,
  SetupPace,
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
  LoginStartSchema,
  OllamaModelsSchema,
  OperationsOverviewSchema,
  PersonalizationSettingsSchema,
  SessionFreshnessSchema,
  SetupChoicesSchema,
  SetupPaceSchema,
  SetupSchema,
  StorageCompactResultSchema,
  StorageDeletionPreviewSchema,
  StorageDeletionResultSchema,
  StreamMessageSchema,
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
      // itself, so superseding a search cannot say of a healthy one that it did not respond.
      if (signal?.aborted) throw err;
      throw new ApiError(SILENT, 0);
    }
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
    return EffectiveOperationalConfigSchema.parse(await res.json());
  }

  async drainQueue(): Promise<{ before: QueueInspection; after: QueueInspection }> {
    const res = await fetch('/api/operations/maintenance/drain', {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.status === 401) this.onUnauthorized?.();
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
    return (await res.json()) as { before: QueueInspection; after: QueueInspection };
  }

  async acknowledgeAlert(id: string): Promise<LocalAlertState> {
    const res = await fetch(`/api/operations/alerts/${encodeURIComponent(id)}/acknowledge`, {
      method: 'POST',
      headers: this.headers(),
    });
    if (res.status === 401) this.onUnauthorized?.();
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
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
    }).catch(() => {
      throw new ApiError(SILENT, 0);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
    const answer = StorageDeletionResultSchema.safeParse(await res.json().catch(() => undefined));
    if (!answer.success) throw new ApiError(SILENT, 0);
    return answer.data;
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
      throw new ApiError(payload?.error ?? reported(res.status), res.status);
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
      throw new ApiError(payload?.error ?? reported(res.status), res.status);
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
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
    return (await res.json()) as ExplainerSettings;
  }

  async personalizationSettings(): Promise<PersonalizationSettings> {
    return PersonalizationSettingsSchema.parse(
      await this.get('/api/settings/personalization?saved=1'),
    );
  }

  async deletePersonalizationSettings(): Promise<PersonalizationSettings> {
    const res = await fetch('/api/settings/personalization', {
      method: 'DELETE',
      headers: this.headers(),
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) throw new ApiError(reported(res.status), res.status);
    return PersonalizationSettingsSchema.parse(await res.json());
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

  /** Whether nobody has gone through the setup yet. */
  async setupIsPending(): Promise<boolean> {
    return SetupSchema.parse(await this.get('/api/setup')).pending;
  }

  /** Somebody finished the setup or left it out. */
  async finishSetup(): Promise<void> {
    await this.putSetup('/api/setup', { pending: false });
  }

  async setupChoices(): Promise<SetupChoices> {
    return SetupChoicesSchema.parse(await this.get('/api/setup/choices'));
  }

  async setupPace(): Promise<SetupPace> {
    return SetupPaceSchema.parse(await this.get('/api/setup/pace'));
  }

  /** It answers once the program for the menu bar is built, which takes seconds the first time. */
  async setLoginStart(on: boolean): Promise<LoginStart> {
    return LoginStartSchema.parse(await this.putSetup('/api/setup/login', { on }));
  }

  private async putSetup(path: string, body: unknown): Promise<unknown> {
    const res = await fetch(path, {
      method: 'PUT',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {
      throw new ApiError(SILENT, 0);
    });
    if (res.status === 401) {
      this.onUnauthorized?.();
      throw new ApiError('unauthorized', 401);
    }
    if (!res.ok) {
      const payload = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
      throw new ApiError(payload?.error ?? reported(res.status), res.status);
    }
    return res.json();
  }

  snapshot(sessionId: string): Promise<SessionSnapshot> {
    return this.get(`/api/sessions/${encodeURIComponent(sessionId)}/snapshot?changes=400`);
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
    path: string,
    onMessage: (m: StreamMessage) => void,
    onStatus: (s: 'connecting' | 'open' | 'reconnecting' | 'closed') => void,
  ): () => void {
    let aborted = false;
    let abortCurrent: (() => void) | undefined;
    let attempt = 0;
    const connect = async () => {
      while (!aborted) {
        onStatus(attempt === 0 ? 'connecting' : 'reconnecting');
        try {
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
            const status = await xhrStream(
              path,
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
            if (status === 401) throw new ApiError('unauthorized', 401);
            if (status !== 0 && (status < 200 || status >= 300))
              throw new ApiError(`stream failed: ${status}`, status);
          } else {
            const controller = new AbortController();
            abortCurrent = () => controller.abort();
            // Firefox lets a request wait for an equal one that it could take from its cache. A stream
            // has no end, so in a second window it would wait for ever.
            const res = await fetch(path, {
              cache: 'no-store',
              headers: this.headers(),
              signal: controller.signal,
            });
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

function xhrStream(
  path: string,
  token: string,
  onChunk: (chunk: string) => void,
  onOpen: () => void,
  registerAbort: (abort: () => void) => void,
): Promise<number> {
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
      resolve(xhr.status);
    };
    xhr.onerror = () => reject(new Error('stream failed'));
    xhr.onabort = () => resolve(0);
    registerAbort(() => xhr.abort());
    xhr.send();
  });
}

export class ApiError extends Error {
  readonly status: number;
  readonly preview: StorageDeletionPreview | undefined;
  constructor(message: string, status: number, preview?: StorageDeletionPreview) {
    super(message);
    this.status = status;
    this.preview = preview;
  }
}

/** What went wrong, where the answer does not say it better, or where none came. */
export const reported = (status: number) => `Salidium reported an error (${status})`;
export const SILENT = 'Salidium did not respond';

/** No whole answer came, so it is not known whether Salidium did what it was asked to. */
export const isUnanswered = (error: unknown) => error instanceof ApiError && error.status === 0;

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

/**
 * The saved key, when it is the owner's. Every start of the daemon makes a new one, and one tab gets
 * it for all. A paired device keeps its own key and is paired again by its own link.
 */
export function savedOwnerKey(): string | undefined {
  return getAuthRealm() === 'owner' ? savedToken() : undefined;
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
