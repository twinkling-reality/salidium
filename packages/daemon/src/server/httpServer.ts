import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { basename, extname, join, normalize, resolve, sep } from 'node:path';
import { pipeline, Readable } from 'node:stream';
import type { StoreRawRecord } from '@salidium/adapter-kit';
import {
  type CanvasLinksInput,
  compileSteeringBrief,
  composeCanvasBrief,
  computeSessionDelta,
  createRedactor,
  evaluateCanvasViewQuery,
  isCredentialDumpCommand,
  isSensitiveMcpFileRead,
  isSensitivePath,
  isSensitiveUri,
  parseCanvasViewQuery,
  parseSteeringCommand,
  patchesSensitiveFile,
  projectSession,
  redactEvent,
  type SessionDeltaScope,
  type SessionView,
  type SteeringIntent,
  SUPPRESSED,
} from '@salidium/core';
import type { SessionLinksHandler } from '@salidium/project-map';
import type {
  CanonicalEvent,
  CollectionControlRequest,
  CollectionStatus,
  DaemonInfo,
  EffectiveOperationalConfig,
  EventSource,
  ExplainerSettings,
  ExplainerSettingsRequest,
  LocalAlertState,
  MaintenanceState,
  OllamaModels,
  OperationalConfigPatch,
  OperationsOverview,
  PersonalizationSettings,
  PersonalizationSettingsRequest,
  PersonalizedExplanation,
  QueueInspection,
  SemanticChange,
  SessionAskRequest,
  SessionAskResponse,
  SessionSummary,
  StorageCompactResult,
  StorageComposition,
  StorageDeletionPreview,
  StorageDeletionScope,
  StoredEvent,
  StreamMessage,
} from '@salidium/protocol';
import {
  CanonicalTimestampSchema,
  CollectionControlRequestSchema,
  ExplainerSettingsRequestSchema,
  OperationalConfigPatchSchema,
  PersonalizationSettingsRequestSchema,
  SessionAskRequestSchema,
  StorageDeletionRequestSchema,
  StorageDeletionScopeSchema,
} from '@salidium/protocol';
import { type CompanionConfig, companionBindHost } from '../companion/config.ts';
import type { CompanionCredentialVerifier } from '../companion/credentials.ts';
import type { CompanionStatus, CompanionTlsMaterial } from '../companion/listener.ts';
import { EMPTY_PERSONALIZATION } from '../config/personalization.ts';
import { type createConsumerRoutes, MAX_FEED_BUFFER_BYTES } from '../consumer/routes.ts';
import { type createExplorerRoutes, isExplorerPath } from '../explorer/routes.ts';
import type { HookIngress } from '../ingest/hookIngress.ts';
import { MAX_INGEST_PAYLOAD_BYTES } from '../ingest/limits.ts';
import { TriadBridge } from '../integrations/triadBridge.ts';
import type { Logger } from '../logging/logger.ts';
import { type createProjectMapRoutes, isProjectMapPath } from '../projectMap/routes.ts';
import type { SessionPages } from '../sessions/sessionPage.ts';
import { isUserSession, type SessionRegistry } from '../sessions/sessionRegistry.ts';
import { REST_IS_ERASED_LATER } from '../storage/eraseOutside.ts';
import type { AppliedStorageDeletion } from '../storage/salidiumStore.ts';
import { PageRoutes } from './pageRoutes.ts';
import { startSse } from './sse.ts';

export type AuthRealm = 'owner' | 'companion-readonly';

export interface HttpServerDeps {
  registry: SessionRegistry;
  /** The pages of the sessions, one for both listeners. */
  pages?: SessionPages;
  hooks: HookIngress;
  token: string;
  /** Actual bound port (known only after listen when an ephemeral port is used). */
  port: () => number;
  uiDist?: string;
  info: () => DaemonInfo;
  collection?: {
    status: () => CollectionStatus;
    set: (request: CollectionControlRequest) => CollectionStatus;
    connect?: (provider: string) => CollectionStatus | undefined;
    disconnect: (provider: string) => CollectionStatus | undefined;
  };
  operations?: {
    overview: () => OperationsOverview;
    setConfig: (
      patch: OperationalConfigPatch,
      expectedRevision: number | undefined,
    ) => EffectiveOperationalConfig;
    resetConfig: (
      key: string | undefined,
      expectedRevision: number | undefined,
    ) => EffectiveOperationalConfig;
    inspectQueue: (limit: number) => QueueInspection;
    drainQueue: () => {
      state: MaintenanceState;
      before: QueueInspection;
      after: QueueInspection;
    };
    acknowledgeAlert: (id: string) => LocalAlertState;
    storageComposition: () => StorageComposition;
    analyzeStorage: () => StorageComposition;
    previewStorageDeletion?: (scope: StorageDeletionScope) => StorageDeletionPreview;
    deleteStorage?: (
      scope: StorageDeletionScope,
      expectedSessions: number | undefined,
    ) => AppliedStorageDeletion | Promise<AppliedStorageDeletion>;
    compactStorage?: () => Promise<StorageCompactResult>;
  };
  projectMapRepositories?: {
    allow: (root: string) => Promise<{ root: string; allowedAt: string; added: boolean }>;
    revoke: (root: string) => Promise<boolean>;
  };
  /**
   * The choices that survive a restart. Optional because the routes are the only thing that needs
   * them, and a test that stands the server up to exercise one other route should not have to
   * build a settings store to do it — without this, `/api/settings/*` simply is not there.
   */
  settings?: {
    explainer: () => ExplainerSettings;
    setExplainerSettings: (settings: ExplainerSettingsRequest) => ExplainerSettings;
    /** Installed local models, asked of the loopback Ollama only when the settings UI needs them. */
    ollamaModels?: () => Promise<OllamaModels>;
    personalization: () => PersonalizationSettings;
    setPersonalization: (
      settings: PersonalizationSettingsRequest,
      expectedRevision: string | undefined,
    ) => PersonalizationSettings | 'conflict';
    deletePersonalization: (
      expectedRevision: string | undefined,
    ) => PersonalizationSettings | 'conflict';
    personalize: (
      sessionId: string,
    ) => Promise<
      | { status: 'generated'; presentation: PersonalizedExplanation }
      | { status: 'disabled' | 'unavailable' | 'failed' | 'not-found' | 'stale' }
    >;
    askSession?: (
      sessionId: string,
      request: SessionAskRequest,
      signal?: AbortSignal,
    ) => Promise<
      | { status: 'generated'; answer: SessionAskResponse }
      | {
          status:
            | 'not-found'
            | 'disabled'
            | 'hosted-refused'
            | 'unavailable'
            | 'busy'
            | 'timeout'
            | 'aborted'
            | 'failed';
        }
    >;
  };
  /**
   * The read-only consumer contract under `/consumer/v1`. Optional for the same reason as
   * `settings`; without it those paths are simply not found.
   */
  consumer?: ReturnType<typeof createConsumerRoutes>;
  /**
   * Raw records of providers whose durable record is a database. `read` answers undefined when the
   * provider is not enabled, and then nothing is read, even for events already stored.
   */
  storeRecords?: {
    isStoreProvider: (provider: string) => boolean;
    read: (provider: string, ref: NonNullable<EventSource['ref']>) => StoreRawRecord | undefined;
  };
  /** The events one line of a provider file stands for, read on their own. */
  eventsInRecord?: (event: StoredEvent, line: string) => CanonicalEvent[];
  /**
   * The experimental project map under `/project-map/v0`, read with a consumer credential.
   * Optional for the same reason as `consumer`.
   */
  projectMap?: ReturnType<typeof createProjectMapRoutes>;
  /**
   * Where a session's changed files sit in the codebase, for the interface: the same
   * `salidium.execution-links` document the map routes serve to consumers, under the same opt-in.
   * Optional like `settings`; without it the path is simply not found.
   */
  sessionLinks?: SessionLinksHandler;
  /** Recognizes a paired device's credential. */
  companionAuth?: CompanionCredentialVerifier;
  /**
   * Present on the listener paired devices use and absent on the one for this machine. It decides
   * which credential can open anything at all: the owner token here, a device credential there.
   */
  companion?: {
    config: () => CompanionConfig;
    tls?: CompanionTlsMaterial;
  };
  /** What the owner's CLI asks of the companion listener. Never offered on that listener itself. */
  companionControl?: {
    status: () => CompanionStatus;
    apply: () => Promise<CompanionStatus>;
  };
  triadBridge?: TriadBridge;
  explorer?: ReturnType<typeof createExplorerRoutes>;
  log: Logger;
}

/**
 * The most rows one search will ever return. This is not a paging cursor; it is a ceiling on what
 * a mistaken or hostile caller can ask the daemon to serialise at once.
 */
const MAX_SESSION_LIMIT = 2000;
/** Beyond this replay window the only safe recovery is a fresh reducer snapshot. */
export const MAX_STREAM_REPLAY_EVENTS = 50_000;

/** The whole numbers that the session routes read from a query, each with its least value. */
const SESSION_NUMBERS = { changes: 0, limit: 0, at: -1, after: -1, until: -1 };

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

/** How soon an idle stream ends once its device lost access. A stream with news ends at once. */
const VIEWER_CHECK_MS = 1_000;
/**
 * A reader that is far behind and takes nothing at all for this long is gone. Not much shorter: the
 * system frees its own buffer in large steps, so a slow reader seems to rest between two of them.
 */
export const STALLED_READER_MS = 30_000;
/** So little that a slow reader takes it in far less than that time. */
const STREAM_PIECE_BYTES = 64 * 1024;
/** How many events a stream reads at once from the store for a reader that is behind. */
const STREAM_REPLAY_PAGE = 100;
/**
 * A browser opens at most six connections to one address, so a device with more streams than this
 * has left some behind, as a tablet does that went from one network to another.
 */
export const MAX_DEVICE_STREAMS = 16;

/**
 * The HTTP server: hook ingress, JSON API, server-sent event streams, static UI. The daemon opens
 * one on 127.0.0.1, always, and a second for paired devices only while companion mode is enabled.
 * Security model (see docs/architecture.md): every /api and /hooks request needs the daemon token,
 * which the companion listener never accepts; Host must be a loopback authority, or on the
 * companion listener one of its own addresses; a present Origin must be our own origin (defeats
 * DNS rebinding and cross-site requests from other local pages); API responses are never
 * cacheable; the UI shell gets a strict CSP and loads nothing remote.
 */
/**
 * A settings body is one short JSON object, so it is bounded on its own terms rather than by
 * the ingest limit: an 8 MB allowance for `{"cadence":"turn"}` is a limit that never says no.
 */
const MAX_SETTINGS_BODY_BYTES = 4 * 1024;

const DELTA_FORMS =
  'delta must be since-last-pass, latest-turn, turn:N, subagent, subagent:ID or since-seq:N';

/**
 * Null when the session has no such part yet, and an error when the text names no part at all or
 * one that the session does not have, which would read as a turn that changed nothing.
 */
function resolveDeltaQueryParam(
  rawDelta: string | null,
  view: SessionView,
): SessionDeltaScope | null | { error: string } {
  const wanted = rawDelta?.trim();
  if (!wanted) return null;
  if (wanted === 'since-last-pass' || wanted === 'since-pass') return { kind: 'since-last-pass' };
  if (wanted === 'latest-turn') {
    const last = view.turns.at(-1);
    return last ? { kind: 'turn', turnIndex: last.index } : null;
  }
  if (wanted === 'subagent') {
    const first = view.subagents[0];
    return first ? { kind: 'subagent', subagentId: first.id } : null;
  }
  const [, kind, value = ''] = /^(turn|subagent|since-seq):\s*(\S.*)$/.exec(wanted) ?? [];
  if (kind === 'subagent')
    return view.subagents.some((agent) => agent.id === value)
      ? { kind, subagentId: value }
      : { error: `this session has no subagent ${value}` };
  const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (kind === 'turn' && n >= 1) {
    if (view.turns.some((turn) => turn.index === n - 1)) return { kind, turnIndex: n - 1 };
    const last = view.turns.at(-1);
    return {
      error: `this session has no turn ${n}, ${last ? `its last is ${last.index + 1}` : 'it has none yet'}`,
    };
  }
  if (kind === 'since-seq' && n >= 0) return { kind, sinceSeq: n };
  return { error: DELTA_FORMS };
}

function isPrivateOrTailscaleIpv4(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number.parseInt(p, 10) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a = -1, b = -1] = nums;
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function splitHostPort(authority: string): { hostname: string; portPart: string | undefined } {
  const trimmed = authority.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return { hostname: trimmed, portPart: undefined };
    const hostname = trimmed.slice(0, closeIdx + 1);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.startsWith(':')) {
      return { hostname, portPart: rest.slice(1) };
    }
    return { hostname, portPart: undefined };
  }
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx === -1) {
    return { hostname: trimmed, portPart: undefined };
  }
  return {
    hostname: trimmed.slice(0, colonIdx),
    portPart: trimmed.slice(colonIdx + 1),
  };
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return undefined;
  }
}

/** Only a loopback authority, unless this is the companion listener, which passes its config. */
export function isAllowedHostAuthority(
  authority: string,
  port: number,
  companionConfig?: CompanionConfig,
): boolean {
  if (!authority) return false;
  const expectedPort = String(port);
  const loopbackSet = new Set([
    `127.0.0.1:${expectedPort}`,
    `localhost:${expectedPort}`,
    `[::1]:${expectedPort}`,
  ]);
  const normalized = authority.trim().toLowerCase();
  if (loopbackSet.has(normalized)) return true;

  if (!companionConfig?.enabled) {
    return false;
  }

  if (normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '[::1]') {
    return true;
  }

  const { hostname, portPart } = splitHostPort(normalized);
  const explicitAllowed = new Set(companionConfig.allowedHosts.map((h) => h.trim().toLowerCase()));
  // The addresses its own pairing links carry are always its own.
  const bindHost = companionBindHost(companionConfig).toLowerCase();
  explicitAllowed.add(bindHost.includes(':') ? `[${bindHost}]` : bindHost);
  const pairingHost = hostOf(companionConfig.pairingBaseUrl);
  if (pairingHost) explicitAllowed.add(pairingHost);
  if (explicitAllowed.has(normalized)) {
    return true;
  }

  if (portPart !== undefined && portPart !== expectedPort) {
    return false;
  }

  if (explicitAllowed.has(hostname)) {
    return true;
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.local$/i.test(hostname)) {
    return true;
  }
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+\.ts\.net$/i.test(hostname)) {
    return true;
  }
  if (isPrivateOrTailscaleIpv4(hostname)) {
    return true;
  }

  return false;
}

export function checkHostOrigin(
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
  companionConfig?: CompanionConfig,
  options?: {
    url?: URL;
    hasValidAuth?: boolean;
    consumer?: ReturnType<typeof createConsumerRoutes>;
    projectMap?: ReturnType<typeof createProjectMapRoutes>;
  },
): boolean {
  const consumer = options?.consumer;
  const projectMap = options?.projectMap;
  const hostHeader = req.headers.host ?? '';
  if (!isAllowedHostAuthority(hostHeader, port, companionConfig)) {
    if (consumer) {
      consumer.refuse(res, 421, 'host-not-allowed', 'only a loopback Host is accepted');
    } else if (projectMap) {
      projectMap.refuse(res, 'host-not-allowed', 'only a loopback Host is accepted');
    } else {
      json(res, 421, { error: 'unexpected host' });
    }
    return false;
  }

  const origin = req.headers.origin;
  const originAuthority = origin ? origin.replace(/^https?:\/\//i, '') : undefined;
  const originAllowed =
    originAuthority !== undefined
      ? isAllowedHostAuthority(originAuthority, port, companionConfig)
      : true;
  if (!originAllowed) {
    if (consumer) {
      consumer.refuse(res, 403, 'origin-not-allowed', 'cross-origin requests are refused');
    } else if (projectMap) {
      projectMap.refuse(res, 'origin-not-allowed', 'cross-origin requests are refused');
    } else {
      json(res, 403, { error: 'origin not allowed' });
    }
    return false;
  }

  const url = options?.url ?? new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.headers['sec-fetch-site'] === 'cross-site' && !isShellNavigation(req, url)) {
    const allowedCompanionCrossSite =
      Boolean(companionConfig?.enabled) &&
      Boolean(options?.hasValidAuth) &&
      originAuthority !== undefined &&
      originAllowed;
    if (!allowedCompanionCrossSite) {
      if (consumer) {
        consumer.refuse(res, 403, 'origin-not-allowed', 'cross-site requests are refused');
      } else if (projectMap) {
        projectMap.refuse(res, 'origin-not-allowed', 'cross-site requests are refused');
      } else {
        json(res, 403, { error: 'cross-site request' });
      }
      return false;
    }
  }

  return true;
}

export function createHttpServer(deps: HttpServerDeps): Server {
  const { registry, hooks, token, log, companion } = deps;
  const tokenBuf = Buffer.from(token);
  const redactor = createRedactor();
  const pageRoutes = new PageRoutes(registry, undefined, deps.pages);
  const fallbackTriadBridge = deps.triadBridge ?? new TriadBridge();

  const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
    void handle(req, res).catch((err) => {
      log.warn('request failed', { url: req.url, err: String(err) });
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
    });
  };

  const server: Server = companion?.tls
    ? (createHttpsServer(companion.tls, requestHandler) as unknown as Server)
    : createServer(requestHandler);

  /** Which device each open reply on the companion listener belongs to. */
  const viewers = new Map<ServerResponse, string>();
  function stillPermitted(res: ServerResponse): boolean {
    const device = viewers.get(res);
    if (device === undefined) return true;
    return Boolean(companion?.config().enabled && deps.companionAuth?.stillValid(device));
  }
  if (companion) {
    const check = setInterval(() => {
      for (const res of [...viewers.keys()]) if (!stillPermitted(res)) res.destroy();
    }, VIEWER_CHECK_MS);
    check.unref();
    server.on('close', () => clearInterval(check));
  }

  /**
   * What each stream still has to hand to its reader, and when that reader last took something. It
   * goes out in pieces, each when the one before was taken: of all that is written at once, Node says
   * only at the end that it was taken, however long a slow reader has been reading.
   */
  const outboxes = new WeakMap<ServerResponse, { waiting: Readable; takenAt: number }>();
  /** The open streams of paired devices, the oldest first. */
  const deviceStreams = new Set<ServerResponse>();

  /** Opens a stream. `more` is asked each time that its reader took something. */
  function openStream(res: ServerResponse, more: () => void): void {
    const device = viewers.get(res);
    if (device !== undefined) {
      const open = [...deviceStreams].filter((other) => viewers.get(other) === device);
      // The oldest and not this one: a device that connects is there, and an old stream may not be.
      const [oldest] = open;
      if (oldest && open.length >= MAX_DEVICE_STREAMS) {
        deviceStreams.delete(oldest);
        oldest.destroy();
      }
      deviceStreams.add(res);
      res.on('close', () => deviceStreams.delete(res));
    }
    startSse(res);
    const outbox = { waiting: new Readable({ read() {} }), takenAt: Date.now() };
    outboxes.set(res, outbox);
    res.on('drain', () => {
      outbox.takenAt = Date.now();
      more();
    });
    outbox.waiting.pipe(res);
  }

  /**
   * Whether more can wait for this reader. What does not fit is not lost: the stream takes it from
   * where it is kept, once the reader has taken enough. Ends the stream if its device has lost access
   * since it opened, or has stopped reading, as a tablet does that went to sleep. The page connects
   * again and catches up.
   */
  function hasRoom(res: ServerResponse): boolean {
    const outbox = outboxes.get(res);
    if (!outbox || res.destroyed) return false;
    const { waiting } = outbox;
    if (waiting.readableLength === 0) outbox.takenAt = Date.now();
    const full = waiting.readableLength > MAX_FEED_BUFFER_BYTES;
    if (!stillPermitted(res) || (full && Date.now() - outbox.takenAt > STALLED_READER_MS)) {
      res.destroy();
      return false;
    }
    return !full;
  }

  function sendMessage(res: ServerResponse, message: StreamMessage): void {
    const text = Buffer.from(`data: ${JSON.stringify(message)}\n\n`);
    for (let at = 0; at < text.length; at += STREAM_PIECE_BYTES)
      outboxes.get(res)?.waiting.push(text.subarray(at, at + STREAM_PIECE_BYTES));
  }

  /** Ends a stream after what already waits for its reader. */
  function endStream(res: ServerResponse): void {
    outboxes.get(res)?.waiting.push(null);
    outboxes.delete(res);
  }

  /** Says now and then that the stream is alive, and looks whether its reader still is. */
  function heartbeat(res: ServerResponse, more?: () => void): void {
    const beat = setInterval(() => {
      if (!hasRoom(res)) return;
      sendMessage(res, { type: 'heartbeat', at: new Date().toISOString() });
      more?.();
    }, 15_000);
    res.on('close', () => clearInterval(beat));
  }

  function authenticateRealm(req: IncomingMessage, res: ServerResponse): AuthRealm | null {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return null;
    const rawToken = header.slice(7).trim();
    if (!rawToken) return null;
    const provided = Buffer.from(rawToken);
    if (!companion && provided.length === tokenBuf.length && timingSafeEqual(provided, tokenBuf)) {
      return 'owner';
    }
    const device = deps.companionAuth?.verify(rawToken);
    if (!device) return null;
    if (companion) {
      viewers.set(res, device.id);
      res.once('close', () => viewers.delete(res));
    }
    return 'companion-readonly';
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const port = deps.port();
    const companionCfg = companion?.config();
    const authRealm = authenticateRealm(req, res);

    // The guard is identical for every path; only the body a consumer route refuses with differs,
    // so that everything under /consumer answers in the contract's error envelope.
    const consumer =
      (url.pathname === '/consumer' || url.pathname.startsWith('/consumer/')) && deps.consumer
        ? deps.consumer
        : undefined;
    const projectMap =
      isProjectMapPath(url.pathname) && deps.projectMap ? deps.projectMap : undefined;

    if (
      !checkHostOrigin(req, res, port, companionCfg, {
        url,
        hasValidAuth: authRealm !== null,
        consumer,
        projectMap,
      })
    ) {
      return;
    }

    /*
     * The consumer contract has its own credential and never accepts the owner token, and the owner
     * routes below never accept a consumer credential. Companion viewer credentials are strictly
     * forbidden from accessing `/consumer/*`, which the companion listener does not carry at all.
     */
    if (url.pathname === '/consumer' || url.pathname.startsWith('/consumer/')) {
      if (authRealm === 'companion-readonly') {
        res.setHeader('Cache-Control', 'no-store');
        return json(res, 403, { error: 'Companion viewer credentials are read-only' });
      }
      if (deps.consumer) return deps.consumer.handle(req, res, url);
      res.setHeader('Cache-Control', 'no-store');
      return json(res, 404, { error: 'not found' });
    }

    // The project map is read with a consumer credential, or with an owner / companion-readonly token on GET.
    if (isProjectMapPath(url.pathname)) {
      res.setHeader('Cache-Control', 'no-store');
      if (authRealm === 'companion-readonly' && !companion) {
        return json(res, 403, { error: 'A paired device uses the companion address' });
      }
      if (authRealm === 'companion-readonly' && !isReadOnlyHttpMethod(req.method)) {
        res.setHeader('X-Salidium-Realm', authRealm);
        return json(res, 403, { error: 'Companion viewer credentials are read-only' });
      }
      if (authRealm !== null) {
        res.setHeader('X-Salidium-Realm', authRealm);
        if (
          isReadOnlyHttpMethod(req.method) &&
          (url.pathname === '/project-map/v0/status' || !deps.projectMap)
        ) {
          if (url.pathname === '/project-map/v0/status') {
            return json(res, 200, {
              format: 'salidium.project-map-status',
              version: 0,
              status: 'ok',
              authRealm,
            });
          }
          if (url.pathname === '/project-map/v0/repositories') {
            return json(res, 200, {
              format: 'salidium.project-map-repositories',
              version: 0,
              repositories: [],
            });
          }
        }
      }
      if (deps.projectMap) {
        await deps.projectMap.handle(req, res, url);
        return;
      }
      if (authRealm === null) {
        return json(res, 401, { error: 'unauthorized' });
      }
      return json(res, 404, { error: 'not found' });
    }

    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/hooks/')) {
      res.setHeader('Cache-Control', 'no-store');
      if (!authRealm) return json(res, 401, { error: 'unauthorized' });
      if (url.pathname.startsWith('/api/')) {
        res.setHeader('X-Salidium-Realm', authRealm);
      }
      if (authRealm === 'companion-readonly') {
        if (!companion) {
          return json(res, 403, { error: 'A paired device uses the companion address' });
        }
        if (url.pathname.startsWith('/hooks/')) {
          return json(res, 403, { error: 'Companion viewer credentials are read-only' });
        }
        if (!isReadOnlyHttpMethod(req.method) || !isAllowedCompanionApiPath(url.pathname)) {
          return json(res, 403, { error: 'Companion viewer credentials are read-only' });
        }
      }
    }

    if (req.method === 'POST' && url.pathname.startsWith('/hooks/')) {
      const provider = url.pathname.slice('/hooks/'.length);
      const body = await readBody(req, MAX_INGEST_PAYLOAD_BYTES);
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return json(res, 400, { error: 'invalid json' });
      }
      const accepted = hooks.handle(provider, payload);
      res.statusCode = 204;
      res.setHeader('X-Salidium-Accepted', String(accepted));
      res.end();
      return;
    }

    if (isReadOnlyHttpMethod(req.method) && url.pathname === '/api/health') {
      return json(res, 200, { ok: true, status: 'healthy', authRealm });
    }
    if (url.pathname === '/api/companion' && deps.companionControl) {
      if (req.method === 'GET') return json(res, 200, deps.companionControl.status());
      if (req.method === 'POST') return json(res, 200, await deps.companionControl.apply());
      return json(res, 405, { error: 'method not allowed' });
    }
    if (isExplorerPath(url.pathname) && deps.explorer) {
      await deps.explorer.handle(req, res, url);
      return;
    }
    if (isReadOnlyHttpMethod(req.method) && url.pathname === '/api/info') {
      return json(res, 200, { ...deps.info(), authRealm });
    }
    if (isReadOnlyHttpMethod(req.method) && url.pathname === '/api/integrations/triad') {
      const triad = await fallbackTriadBridge.getStatus({ force: true });
      return json(res, 200, triad);
    }
    if (isReadOnlyHttpMethod(req.method) && url.pathname === '/api/operations' && deps.operations) {
      const overview = deps.operations.overview();
      if (deps.triadBridge) {
        const triad = await deps.triadBridge.getStatus();
        return json(res, 200, { ...overview, triad });
      }
      return json(res, 200, overview);
    }
    if (url.pathname === '/api/operations/config' && deps.operations) {
      if (req.method === 'GET') return json(res, 200, deps.operations.overview().config);
      const expected = revisionHeader(req);
      if (expected === 'invalid')
        return json(res, 400, { error: 'If-Match must be a revision number' });
      if (req.method === 'PUT') {
        const body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          return json(res, 400, { error: 'invalid json' });
        }
        const parsed = OperationalConfigPatchSchema.safeParse(payload);
        if (!parsed.success) return json(res, 400, { error: 'invalid operational configuration' });
        try {
          return json(res, 200, deps.operations.setConfig(parsed.data, expected));
        } catch (error) {
          if (String(error).includes('configuration changed'))
            return json(res, 409, { error: 'configuration changed' });
          throw error;
        }
      }
      if (req.method === 'DELETE') {
        try {
          return json(
            res,
            200,
            deps.operations.resetConfig(url.searchParams.get('key') ?? undefined, expected),
          );
        } catch (error) {
          if (String(error).includes('configuration changed'))
            return json(res, 409, { error: 'configuration changed' });
          if (String(error).includes('unknown configuration key'))
            return json(res, 400, { error: 'unknown configuration key' });
          throw error;
        }
      }
      return json(res, 405, { error: 'method not allowed' });
    }
    if (req.method === 'GET' && url.pathname === '/api/operations/queue' && deps.operations) {
      const asked = Number(url.searchParams.get('limit') ?? 25);
      if (!Number.isFinite(asked) || asked < 0)
        return json(res, 400, { error: 'limit must be a nonnegative number' });
      return json(res, 200, deps.operations.inspectQueue(Math.min(Math.trunc(asked), 200)));
    }
    if (
      req.method === 'POST' &&
      url.pathname === '/api/operations/maintenance/drain' &&
      deps.operations
    )
      return json(res, 200, deps.operations.drainQueue());
    if (url.pathname === '/api/operations/storage' && deps.operations) {
      if (req.method === 'GET') return json(res, 200, deps.operations.storageComposition());
      /*
       * A POST because it starts work, not because it changes anything: the measurement is
       * read-only and its answer replaces the previous one. It returns immediately with the
       * running state and the caller polls the GET.
       */
      if (req.method === 'POST') return json(res, 200, deps.operations.analyzeStorage());
      return json(res, 405, { error: 'method not allowed' });
    }
    if (
      url.pathname === '/api/operations/storage/preview' &&
      deps.operations?.previewStorageDeletion
    ) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return json(res, 400, { error: 'invalid json' });
      }
      const candidate =
        payload && typeof payload === 'object' && 'scope' in payload ? payload.scope : payload;
      const parsed = StorageDeletionScopeSchema.safeParse(candidate);
      if (!parsed.success) return json(res, 400, { error: 'invalid deletion scope' });
      return json(res, 200, deps.operations.previewStorageDeletion(parsed.data));
    }
    if (url.pathname === '/api/operations/storage/delete' && deps.operations?.deleteStorage) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return json(res, 400, { error: 'invalid json' });
      }
      const parsed = StorageDeletionRequestSchema.safeParse(payload);
      if (!parsed.success) return json(res, 400, { error: 'invalid deletion request' });
      try {
        const outcome = await deps.operations.deleteStorage(
          parsed.data.scope,
          parsed.data.expectedSessions,
        );
        if (outcome.status === 'conflict') {
          return json(res, 409, { error: 'session count changed', preview: outcome.current });
        }
        return json(res, 200, outcome.result);
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (url.pathname === '/api/operations/storage/compact' && deps.operations?.compactStorage) {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      try {
        return json(res, 200, await deps.operations.compactStorage());
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    const acknowledge = /^\/api\/operations\/alerts\/([^/]+)\/acknowledge$/.exec(url.pathname);
    if (req.method === 'POST' && acknowledge?.[1] && deps.operations) {
      const alertId = decodeSegment(acknowledge[1]);
      if (alertId === undefined) return badEncoding(res);
      try {
        return json(res, 200, deps.operations.acknowledgeAlert(alertId));
      } catch (error) {
        if (String(error).includes('unknown alert'))
          return json(res, 404, { error: 'unknown alert' });
        throw error;
      }
    }
    if (url.pathname === '/api/collection' && deps.collection) {
      if (req.method === 'GET') return json(res, 200, deps.collection.status());
      if (req.method === 'PUT') {
        const body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          return json(res, 400, { error: 'invalid json' });
        }
        const parsed = CollectionControlRequestSchema.safeParse(payload);
        if (!parsed.success) return json(res, 400, { error: 'invalid collection control' });
        return json(res, 200, deps.collection.set(parsed.data));
      }
      return json(res, 405, { error: 'method not allowed' });
    }
    const hookRoute = /^\/api\/collection\/hooks\/([^/]+)$/.exec(url.pathname);
    if (hookRoute?.[1] && deps.collection) {
      const provider = decodeSegment(hookRoute[1]);
      if (provider === undefined) return badEncoding(res);
      const change =
        req.method === 'DELETE'
          ? deps.collection.disconnect
          : req.method === 'POST'
            ? deps.collection.connect
            : undefined;
      if (change) {
        try {
          const status = change(provider);
          return status ? json(res, 200, status) : json(res, 404, { error: 'unknown provider' });
        } catch (error) {
          return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
      }
      return json(res, 405, { error: 'method not allowed' });
    }
    if (url.pathname === '/api/project-map/repositories' && deps.projectMapRepositories) {
      if (req.method !== 'POST' && req.method !== 'DELETE')
        return json(res, 405, { error: 'method not allowed' });
      const body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
      let payload: unknown;
      try {
        payload = JSON.parse(body);
      } catch {
        return json(res, 400, { error: 'invalid json' });
      }
      const root =
        payload &&
        typeof payload === 'object' &&
        'root' in payload &&
        typeof payload.root === 'string'
          ? payload.root.trim()
          : '';
      if (!root) return json(res, 400, { error: 'repository root is required' });
      try {
        if (req.method === 'POST') {
          const allowed = await deps.projectMapRepositories.allow(root);
          return json(res, 200, allowed);
        }
        const revoked = await deps.projectMapRepositories.revoke(root);
        return revoked ? json(res, 200, { revoked: root }) : json(res, 404, { error: 'not found' });
      } catch (error) {
        return json(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (req.method === 'GET' && url.pathname === '/api/sessions')
      return json(res, 200, registry.listSessions());
    /*
     * Matching a query is the daemon's job, not the browser's: the list is capped, so filtering
     * only what was served can miss matches that exist outside the current page.
     *
     * A sibling route rather than a `q=` on /api/sessions, which stays an array: the list route has
     * three consumers (the UI's initial load, the `salidium view` picker, the daemon's own test)
     * and changing its shape breaks all of them, one of them silently. It must be tested before the
     * `/api/sessions/:id` pattern below, which would otherwise read `search` as a session id.
     *
     * `limit=0` is a real request — the panel asking what the store holds while it shows rows it
     * already has — so the floor is 0, not 1. NaN is guarded explicitly rather than clamped with
     * Math.min, which passes it straight through to the SQL LIMIT.
     */
    if (req.method === 'GET' && url.pathname === '/api/sessions/search') {
      const asked = url.searchParams.get('limit');
      const n = asked === null ? Number.NaN : Number(asked);
      const limit = Number.isFinite(n)
        ? Math.min(Math.max(Math.trunc(n), 0), MAX_SESSION_LIMIT)
        : undefined;
      return json(
        res,
        200,
        registry.searchSessions({ query: url.searchParams.get('q') ?? '', limit }),
      );
    }
    /*
     * The explainer's stop. A GET so the surface can open already showing what is in force, and a
     * PUT because setting it twice is setting it once — this is a value being replaced, not an
     * action being taken, and a retried request must not compound.
     *
     * The body is parsed by the same schema the client sends, so a cadence the daemon does not
     * know is a 400 rather than a silently ignored write: the panel would otherwise report back
     * the stop it asked for while the daemon kept the old one.
     */
    if (url.pathname === '/api/settings/explainer' && deps.settings) {
      if (req.method === 'GET') return json(res, 200, deps.settings.explainer());
      if (req.method === 'PUT') {
        const body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          return json(res, 400, { error: 'invalid json' });
        }
        const parsed = ExplainerSettingsRequestSchema.safeParse(payload);
        if (!parsed.success) return json(res, 400, { error: 'invalid explainer setting' });
        return json(res, 200, deps.settings.setExplainerSettings(parsed.data));
      }
      return json(res, 405, { error: 'method not allowed' });
    }

    if (url.pathname === '/api/settings/explainer/ollama-models' && deps.settings?.ollamaModels) {
      if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
      return json(res, 200, await deps.settings.ollamaModels());
    }

    if (url.pathname === '/api/settings/personalization' && deps.settings) {
      // The note is the owner's own. A page on a paired device asks for the setting at its start.
      if (req.method === 'GET')
        return json(
          res,
          200,
          authRealm === 'owner' ? deps.settings.personalization() : EMPTY_PERSONALIZATION,
        );
      if (req.method === 'PUT') {
        const body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          return json(res, 400, { error: 'invalid json' });
        }
        const parsed = PersonalizationSettingsRequestSchema.safeParse(payload);
        if (!parsed.success) return json(res, 400, { error: 'invalid personalization profile' });
        const expected = req.headers['if-match'];
        const result = deps.settings.setPersonalization(
          parsed.data,
          typeof expected === 'string' ? expected : undefined,
        );
        return result === 'conflict'
          ? json(res, 409, { error: 'personalization revision changed' })
          : json(res, 200, result);
      }
      if (req.method === 'DELETE') {
        const expected = req.headers['if-match'];
        const result = deps.settings.deletePersonalization(
          typeof expected === 'string' ? expected : undefined,
        );
        return result === 'conflict'
          ? json(res, 409, { error: 'personalization revision changed' })
          : json(res, 200, result);
      }
      return json(res, 405, { error: 'method not allowed' });
    }

    if (req.method === 'GET' && url.pathname === '/api/stream')
      return streamSummaries(res, url.searchParams.get('rows') === '1');

    const gone = new AbortController();
    res.once('close', () => gone.abort());
    const page = await pageRoutes.answer(req.method, url, {
      paired: authRealm === 'companion-readonly',
      gone: gone.signal,
    });
    if (page) {
      if (gone.signal.aborted) return;
      if (page.body !== undefined) return json(res, page.status, page.body);
      res.writeHead(page.status).end();
      return;
    }

    const m = /^\/api\/sessions\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
    if (m?.[1]) {
      const sessionId = decodeSegment(m[1]);
      if (sessionId === undefined) return badEncoding(res);
      const rest = m[2] ?? '';
      if (req.method === 'DELETE' && rest === '') {
        const leftBehind = [...registry.forget(sessionId)];
        const erased = await registry.eraseForgotten().catch(() => false);
        if (!erased) leftBehind.push(REST_IS_ERASED_LATER);
        return json(res, 200, { ok: true, ...(leftBehind.length > 0 ? { leftBehind } : {}) });
      }
      if (req.method === 'POST' && rest === 'personalized-presentation' && deps.settings) {
        const result = await deps.settings.personalize(sessionId);
        if (result.status === 'generated') return json(res, 200, result.presentation);
        if (result.status === 'not-found') return json(res, 404, { error: 'unknown session' });
        if (result.status === 'stale')
          return json(res, 409, { error: 'personalization changed while generating' });
        if (result.status === 'disabled')
          return json(res, 409, { error: 'written Why and How is local only' });
        if (result.status === 'unavailable')
          return json(res, 409, {
            error: 'a generated explanation and enabled profile are required',
          });
        return json(res, 502, { error: 'personalized presentation failed' });
      }
      if (req.method === 'POST' && rest === 'ask' && deps.settings?.askSession) {
        let body: string;
        try {
          body = await readBody(req, MAX_SETTINGS_BODY_BYTES);
        } catch {
          return json(res, 413, { error: 'question payload too large' });
        }
        let payload: unknown;
        try {
          payload = JSON.parse(body);
        } catch {
          return json(res, 400, { error: 'invalid json' });
        }
        const parsed = SessionAskRequestSchema.safeParse(payload);
        if (!parsed.success) return json(res, 400, { error: 'invalid question request' });
        const controller = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) controller.abort();
        };
        res.on('close', onClose);
        try {
          const result = await deps.settings.askSession(sessionId, parsed.data, controller.signal);
          if (res.writableEnded) return;
          if (result.status === 'generated') return json(res, 200, result.answer);
          if (result.status === 'not-found') return json(res, 404, { error: 'unknown session' });
          if (result.status === 'disabled')
            return json(res, 409, {
              code: 'local-only',
              error: 'Model synthesis is off in Local only mode.',
            });
          if (result.status === 'hosted-refused')
            return json(res, 409, {
              code: 'hosted-refused',
              error:
                'Hosted models do not run on OpenCode sessions. Select a local Ollama model in Settings > Models.',
            });
          if (result.status === 'unavailable')
            return json(res, 409, {
              code: 'unavailable',
              error: 'No configured model backend is available.',
            });
          if (result.status === 'busy')
            return json(res, 429, {
              code: 'busy',
              error: 'Another model call is already running. Try again in a moment.',
            });
          if (result.status === 'timeout')
            return json(res, 504, {
              code: 'timeout',
              error: 'Model synthesis timed out before returning an answer.',
            });
          if (result.status === 'aborted')
            return json(res, 499, { code: 'failed', error: 'Request canceled.' });
          return json(res, 502, {
            code: 'failed',
            error: 'Model synthesis could not produce a grounded answer.',
          });
        } finally {
          res.off('close', onClose);
        }
      }
      if (req.method !== 'GET' && req.method !== 'HEAD')
        return json(res, 405, { error: 'method not allowed' });
      for (const [name, least] of Object.entries(SESSION_NUMBERS)) {
        const value = Number(url.searchParams.get(name) ?? least);
        if (!Number.isInteger(value) || value < least)
          return json(res, 400, { error: `${name} must be a whole number, at least ${least}` });
      }
      switch (true) {
        case rest === '':
        case rest === 'snapshot': {
          const snap = registry.snapshot(sessionId, Number(url.searchParams.get('changes') ?? 300));
          return snap ? json(res, 200, snap) : json(res, 404, { error: 'unknown session' });
        }
        case rest === 'view': {
          const at = url.searchParams.get('at');
          const state = at
            ? registry.stateAt(sessionId, Number(at))?.state
            : registry.snapshot(sessionId, 0)?.state;
          if (!state) return json(res, 404, { error: 'unknown session' });
          return json(res, 200, projectSession(state as never));
        }
        case rest === 'brief': {
          const at = url.searchParams.get('at');
          const state = at
            ? registry.stateAt(sessionId, Number(at))?.state
            : registry.snapshot(sessionId, 0)?.state;
          if (!state) return json(res, 404, { error: 'unknown session' });
          const view = projectSession(state as never);
          let links: CanvasLinksInput | undefined;
          if (deps.sessionLinks) {
            const linksResult = await deps.sessionLinks({
              sessionId,
              query: new URLSearchParams(),
            });
            if ('body' in linksResult) {
              links = linksResult.body as unknown as CanvasLinksInput;
            }
          }
          const rawQuery = url.searchParams.get('query');
          const viewAlgebra = rawQuery?.trim()
            ? evaluateCanvasViewQuery(view, parseCanvasViewQuery(rawQuery, view), links)
            : null;
          const explicitDeltaScope = resolveDeltaQueryParam(url.searchParams.get('delta'), view);
          if (explicitDeltaScope && 'error' in explicitDeltaScope)
            return json(res, 400, explicitDeltaScope);
          const effectiveDeltaScope = explicitDeltaScope ?? viewAlgebra?.inferredDeltaScope ?? null;
          const delta = effectiveDeltaScope
            ? computeSessionDelta(view, effectiveDeltaScope, links)
            : null;

          const steerParams = url.searchParams.getAll('steer');
          const steeringIntents: SteeringIntent[] = [];
          for (const rawSteer of steerParams) {
            for (const segment of rawSteer
              .split(';')
              .map((s) => s.trim())
              .filter(Boolean)) {
              const parsed = parseSteeringCommand(segment, view, links);
              if (parsed) steeringIntents.push(parsed);
            }
          }
          const steering =
            steeringIntents.length > 0 || url.searchParams.get('draftSteering') === '1'
              ? compileSteeringBrief(view, steeringIntents, {
                  sessionId,
                  links,
                  delta,
                  structural: deps.explorer?.getCachedSessionStructuralSummary(sessionId),
                })
              : null;
          const brief = composeCanvasBrief(view, {
            links,
            explanation: view.explained,
            delta,
            ...(links?.crossLaneOverlaps ? { crossLaneOverlaps: links.crossLaneOverlaps } : {}),
            ...(links?.freshness ? { freshness: links.freshness } : {}),
          });
          return json(res, 200, {
            sessionId,
            brief,
            grounding: view.grounding,
            freshness: links?.freshness ?? null,
            delta,
            viewAlgebra,
            steering,
          });
        }
        case rest === 'state': {
          const atTime = url.searchParams.get('atTime');
          if (atTime) {
            if (!CanonicalTimestampSchema.safeParse(atTime).success)
              return json(res, 400, { error: 'atTime must be a UTC timestamp with milliseconds' });
            const r = registry.stateAtTime(sessionId, atTime);
            return r
              ? json(res, 200, { state: r.state, seq: r.state.latestSeq, atTime })
              : json(res, 404, { error: 'unknown session' });
          }
          const at = Number(url.searchParams.get('at') ?? Number.MAX_SAFE_INTEGER);
          const r = registry.stateAt(sessionId, at);
          return r
            ? json(res, 200, { state: r.state, seq: r.state.latestSeq })
            : json(res, 404, { error: 'unknown session' });
        }
        case rest === 'events': {
          const after = Number(url.searchParams.get('after') ?? -1);
          const until = url.searchParams.get('until');
          const limit = Math.min(Number(url.searchParams.get('limit') ?? 5000), 20000);
          return json(
            res,
            200,
            registry.eventsAfter(sessionId, after, until ? Number(until) : undefined, limit),
          );
        }
        case rest === 'changes': {
          const after = Number(url.searchParams.get('after') ?? -1);
          const until = Number(url.searchParams.get('until') ?? Number.MAX_SAFE_INTEGER);
          return json(res, 200, registry.changesRange(sessionId, after, until));
        }
        case rest === 'stream': {
          return streamSession(res, sessionId, Number(url.searchParams.get('after') ?? -1));
        }
        case rest === 'links' && deps.sessionLinks !== undefined: {
          const result = await deps.sessionLinks({ sessionId, query: url.searchParams });
          if ('body' in result) return json(res, 200, result.body);
          // Not found reads as it does on every other session route.
          return json(res, result.status, {
            error: result.status === 404 ? 'unknown session' : result.message,
          });
        }
        case rest.startsWith('raw/'): {
          const eventId = decodeSegment(rest.slice(4));
          if (eventId === undefined) return badEncoding(res);
          return rawRecord(res, sessionId, eventId);
        }
        default:
          return json(res, 404, { error: 'not found' });
      }
    }

    if (
      req.method === 'GET' &&
      deps.uiDist &&
      !url.pathname.startsWith('/api/') &&
      !url.pathname.startsWith('/hooks/')
    ) {
      return serveStatic(res, deps.uiDist, url.pathname);
    }
    return json(res, 404, { error: 'not found' });
  }
  server.on('close', () => deps.consumer?.close());

  /** `rows`: for a reader that has asked for the list itself. Each summary comes as a line of it. */
  function streamSummaries(res: ServerResponse, rows: boolean): void {
    // The last word on each session. A reader that is behind has no use for the ones before it.
    const news = new Map<string, StreamMessage>();
    const handOver = () => {
      for (const [id, message] of news) {
        if (!hasRoom(res)) return;
        news.delete(id);
        sendMessage(res, message);
      }
    };
    const tell = (id: string, message: StreamMessage) => {
      news.set(id, message);
      handOver();
    };
    openStream(res, handOver);
    const changed = (summary: SessionSummary) => {
      if (!isUserSession(summary)) return;
      tell(summary.id, { type: 'session', summary: rows ? pageRoutes.line(summary) : summary });
    };
    if (!rows) for (const s of registry.listSessions()) tell(s.id, { type: 'session', summary: s });
    const unsub = registry.subscribeSummaries(changed);
    const unsubAnnounced = rows ? registry.subscribeAnnouncements(changed) : undefined;
    const unsubRemoved = registry.subscribeRemovals((id) =>
      tell(id, { type: 'sessionRemoved', id }),
    );
    res.on('close', () => {
      unsub();
      unsubAnnounced?.();
      unsubRemoved();
    });
    heartbeat(res);
  }

  function streamSession(res: ServerResponse, sessionId: string, after: number): void {
    // Establish that this is a real session before installing a subscriber. Older behavior opened
    // a healthy-looking stream for an id that could never produce an event.
    const initial = registry.snapshot(sessionId, 0);
    if (!initial) {
      json(res, 404, { error: 'unknown session' });
      return;
    }
    const read = (from: number) =>
      registry.eventsAfter(sessionId, from, undefined, STREAM_REPLAY_PAGE);
    const inOrder = (events: StoredEvent[], from: number) =>
      events.every((event, index) => event.seq === from + index + 1);
    let next: StoredEvent[] | undefined = read(after);
    const latestSeq = Math.max(initial.seq, registry.snapshot(sessionId, 0)?.seq ?? -1);
    const reason =
      after > latestSeq
        ? 'cursor-ahead'
        : latestSeq - after > MAX_STREAM_REPLAY_EVENTS
          ? 'backlog-exceeded'
          : latestSeq > after && (next.length === 0 || !inOrder(next, after))
            ? 'history-gap'
            : undefined;
    if (reason) {
      json(res, 409, {
        error: 'resnapshot-required',
        reason,
        sessionId,
        after,
        latestSeq,
      });
      return;
    }

    let sent = after;
    let newest = latestSeq;
    // Whether the session has, or may have, events that this stream has not sent yet. One that the
    // store could not write is told all the same, and is read once it stands there.
    let behind = true;
    const send = (events: StoredEvent[], changes: SemanticChange[]) => {
      for (const event of events) sendMessage(res, { type: 'event', event });
      if (changes.length) sendMessage(res, { type: 'changes', changes });
      sent = events.at(-1)?.seq ?? sent;
    };
    const catchUp = () => {
      try {
        while (behind && hasRoom(res)) {
          const events = next ?? read(sent);
          next = undefined;
          // The page asks again from here, and is then told to begin with a new snapshot.
          if (!inOrder(events, sent)) return endStream(res);
          behind = events.length === STREAM_REPLAY_PAGE || (events.at(-1)?.seq ?? sent) < newest;
          if (events.length === 0) return;
          // The events first: the page gets on with them, also when their changes cannot be read.
          const from = sent;
          send(events, []);
          send([], registry.changesRange(sessionId, from, sent));
        }
      } catch (error) {
        log.warn('a stream ended because the history could not be read', { err: String(error) });
        endStream(res);
      }
    };
    openStream(res, catchUp);
    // Before the first events are sent, so nothing is lost between the two.
    const unsub = registry.subscribe(sessionId, (events, changes) => {
      newest = events.at(-1)?.seq ?? newest;
      if (behind || !hasRoom(res)) behind = true;
      else send(events, changes);
    });
    res.on('close', unsub);
    catchUp();
    heartbeat(res, catchUp);
  }

  async function rawRecord(res: ServerResponse, sessionId: string, eventId: string): Promise<void> {
    const asked = registry.eventById(sessionId, eventId);
    if (!asked) return json(res, 404, { error: 'unknown event' });
    // A hook has no record to show. What it saw first may since have been read from the session file.
    const recorded = eventId.endsWith(':hook')
      ? registry.eventById(sessionId, eventId.slice(0, -':hook'.length))
      : undefined;
    const event = recorded ?? asked;
    if (isSuppressedRecord(asked) || isSuppressedRecord(event))
      return json(res, 200, {
        event,
        raw: null,
        reason: 'suppressed: sensitive file contents or credential dump',
      });
    const ref = event.source.ref;
    if (deps.storeRecords?.isStoreProvider(event.source.provider)) {
      if (!ref?.path || !ref.recordId)
        return json(res, 200, { event, raw: null, reason: 'no provider record (derived event)' });
      const read = deps.storeRecords.read(event.source.provider, ref);
      if (!read)
        return json(res, 200, {
          event,
          raw: null,
          reason: 'this provider is not enabled in Salidium, so its store is not read',
        });
      if (read.raw === undefined) return json(res, 200, { event, raw: null, reason: read.reason });
      // The source names the paths and commands in what it returned; suppress as for events.
      if (
        read.paths.some(isSensitivePath) ||
        read.uris?.some(isSensitiveUri) ||
        read.commands.some(isCredentialDumpCommand)
      )
        return json(res, 200, {
          event,
          raw: null,
          reason: 'suppressed: sensitive file contents or credential dump',
        });
      let record: unknown;
      try {
        record = JSON.parse(redactor.redact(read.raw).text);
      } catch {
        record = redactor.redact(read.raw).text;
      }
      return json(res, 200, { event, raw: record, path: ref.path, recordId: ref.recordId });
    }
    if (!ref?.path || ref.line === undefined)
      return json(res, 200, {
        event,
        raw: null,
        reason: 'no provider record (hook or derived event)',
      });
    // An archived Codex session moves with its name. The hash below says whether it is the record.
    const { path: readFrom } = ref;
    const path = existsSync(readFrom)
      ? readFrom
      : registry
          .sourcePaths(sessionId)
          .find((source) => basename(source) === basename(readFrom) && existsSync(source));
    if (!path)
      return json(res, 200, { event, raw: null, reason: 'provider file no longer on disk' });
    const read = await readLine(path, ref.line, MAX_INGEST_PAYLOAD_BYTES);
    if (read.oversized)
      return json(res, 200, {
        event,
        raw: null,
        reason: `provider record exceeds ${MAX_INGEST_PAYLOAD_BYTES} bytes; raw suppressed`,
      });
    const line = read.line;
    if (line === undefined)
      return json(res, 200, { event, raw: null, reason: 'record not found at recorded line' });
    const sidecar = ref.recordHash
      ? undefined
      : registry.rawFingerprint(sessionId, eventId, ref.path, ref.line);
    const expectedHash = ref.recordHash ?? sidecar?.recordHash;
    if (expectedHash && recordHash(line.trim()) !== expectedHash)
      return json(res, 200, {
        event,
        raw: null,
        reason: 'provider record changed since ingestion',
      });
    // Codex rollout rows historically had no stable provider record id. Without an ingestion-time
    // hash, reading the current line would present mutable file contents as historical evidence.
    if (!expectedHash && event.source.provider === 'codex')
      return json(res, 200, {
        event,
        raw: null,
        reason: 'raw fingerprint unavailable; re-ingest this session to verify the provider line',
      });
    if (!expectedHash && ref.recordId && providerRecordId(line) !== ref.recordId)
      return json(res, 200, {
        event,
        raw: null,
        reason: 'provider record changed since ingestion',
      });
    if (!expectedHash && !ref.recordId)
      return json(res, 200, {
        event,
        raw: null,
        reason: 'raw record identity unavailable; re-ingest this session',
      });
    // A patch is one step with the name of its first file; the record holds them all.
    if (sharesSuppressedRecord(event, line) || patchesSensitiveFile(line))
      return json(res, 200, {
        event,
        raw: null,
        reason: 'suppressed: sensitive file contents or credential dump',
      });
    let record: unknown;
    try {
      record = JSON.parse(redactor.redact(line).text);
    } catch {
      record = redactor.redact(line).text;
    }
    return json(res, 200, {
      event,
      raw: record,
      path: ref.path,
      line: ref.line,
      ...(sidecar
        ? { fingerprint: { capturedAt: sidecar.capturedAt, origin: sidecar.origin } }
        : {}),
    });
  }

  /**
   * One provider record can stand for several events: a tool call and the usage of the message it
   * was in, or two calls. The whole record is shown, so it is withheld when any of them is. The
   * record is read again for its events, and what was stored for each, or beside this one from the
   * same line, is asked too: a result does not say which file it came from, its stored event does.
   */
  function sharesSuppressedRecord(event: StoredEvent, line: string): boolean {
    const ref = event.source.ref;
    const beside = registry
      .eventsAfter(event.sessionId, event.seq - 64, event.seq + 64, 128)
      .filter(
        (other) => other.source.ref?.path === ref?.path && other.source.ref?.line === ref?.line,
      );
    if (beside.some(isSuppressedRecord)) return true;
    // The notice that a command in the background ended can repeat the whole command.
    const call = /^(.*):(?:result|failed):final$/.exec(event.id)?.[1];
    const called = call && registry.eventById(event.sessionId, `${call}:call`);
    if (called && isSuppressedRecord(called)) return true;
    return (deps.eventsInRecord?.(event, line) ?? []).some((read) => {
      const stored = registry.eventById(event.sessionId, read.id);
      return (
        isSuppressedRecord(redactEvent(read, createRedactor()).event) ||
        (stored !== undefined && isSuppressedRecord(stored))
      );
    });
  }

  function recordHash(line: string): string {
    return `sha256:${createHash('sha256').update(line).digest('hex')}`;
  }

  function providerRecordId(line: string): string | undefined {
    try {
      const parsed = JSON.parse(line) as { uuid?: unknown; id?: unknown };
      return typeof parsed.uuid === 'string'
        ? parsed.uuid
        : typeof parsed.id === 'string'
          ? parsed.id
          : undefined;
    } catch {
      return undefined;
    }
  }

  function serveStatic(res: ServerResponse, dist: string, pathname: string): void {
    const decoded = decodeSegment(pathname);
    if (decoded === undefined || decoded.includes('\0')) {
      badEncoding(res);
      return;
    }
    const resolvedDist = existsSync(dist) ? realpathSync(dist) : resolve(dist);
    const distPrefix = resolvedDist.endsWith(sep) ? resolvedDist : `${resolvedDist}${sep}`;
    const trimmed = decoded.replace(/^[/\\]+/, '');
    const normalized = normalize(trimmed);
    if (
      normalized === '..' ||
      normalized.startsWith(`..${sep}`) ||
      normalized.includes(`${sep}..`)
    ) {
      json(res, 403, { error: 'forbidden' });
      return;
    }
    const candidate =
      normalized === '' || normalized === '.'
        ? join(resolvedDist, 'index.html')
        : resolve(resolvedDist, normalized);
    if (candidate !== resolvedDist && !candidate.startsWith(distPrefix)) {
      json(res, 403, { error: 'forbidden' });
      return;
    }
    let file = candidate;
    if (!existsSync(file) || statSync(file).isDirectory()) {
      file = join(resolvedDist, 'index.html');
    } else {
      const realFile = realpathSync(file);
      if (realFile !== resolvedDist && !realFile.startsWith(distPrefix)) {
        json(res, 403, { error: 'forbidden' });
        return;
      }
      file = realFile;
    }
    if (!existsSync(file)) {
      json(res, 404, { error: 'ui not built' });
      return;
    }
    const ext = extname(file);
    res.setHeader('Content-Type', MIME[ext] ?? 'application/octet-stream');
    if (ext === '.html') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      );
      res.setHeader('X-Frame-Options', 'DENY');
      // A page on another site that opened this one keeps no handle on it.
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.end(readFileSync(file));
      return;
    }
    const isHashedAsset = file.startsWith(`${resolvedDist}${sep}assets${sep}`);
    res.setHeader(
      'Cache-Control',
      isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
    );
    // Closes the file also when the page is gone before it has all of it, or when it cannot be read.
    pipeline(createReadStream(file), res, () => {});
  }

  return server;
}

function isReadOnlyHttpMethod(method: string | undefined): boolean {
  return method === 'GET' || method === 'HEAD' || method === 'OPTIONS';
}

function isAllowedCompanionApiPath(pathname: string): boolean {
  if (
    pathname === '/api/health' ||
    pathname === '/api/info' ||
    pathname === '/api/operations' ||
    pathname === '/api/operations/config' ||
    pathname === '/api/operations/queue' ||
    pathname === '/api/operations/storage' ||
    pathname === '/api/collection' ||
    pathname === '/api/settings/explainer' ||
    pathname === '/api/settings/personalization' ||
    pathname === '/api/sessions' ||
    pathname === '/api/sessions/search' ||
    pathname === '/api/sessions/rows' ||
    pathname === '/api/stream' ||
    pathname === '/api/integrations/triad'
  ) {
    return true;
  }
  const sessionMatch = /^\/api\/sessions\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (!sessionMatch?.[1]) return false;
  const rest = sessionMatch[2] ?? '';
  if (
    rest === '' ||
    rest === 'snapshot' ||
    rest === 'view' ||
    rest === 'brief' ||
    rest === 'links' ||
    rest === 'events' ||
    rest === 'changes' ||
    rest === 'state' ||
    rest === 'stream' ||
    rest === 'page' ||
    rest.startsWith('page/') ||
    rest.startsWith('raw/')
  ) {
    return true;
  }
  return false;
}

/**
 * A browser's top-level navigation to the interface shell document: `GET /` with no query, marked
 * as a navigation to a document. Browsers set these headers themselves and set them truthfully, so
 * a page on another site cannot dress a fetch, a frame, or an asset request as one.
 */
function isShellNavigation(req: IncomingMessage, url: URL): boolean {
  return (
    req.method === 'GET' &&
    url.pathname === '/' &&
    url.search === '' &&
    req.headers['sec-fetch-mode'] === 'navigate' &&
    req.headers['sec-fetch-dest'] === 'document'
  );
}

/**
 * The ingest layer structurally suppresses reads of credential files and env dumps; the raw
 * drill-through must not reopen them from disk. Regex redaction alone cannot cover a whole .env.
 */
function isSuppressedRecord(event: CanonicalEvent): boolean {
  // Whatever ingest withheld, in any field: a command that writes `.env`, a failed edit of it.
  if (JSON.stringify(event).includes(SUPPRESSED)) return true;
  if (event.kind === 'tool.called') {
    const i = event.input;
    if (
      (i.kind === 'fileRead' || i.kind === 'fileWrite' || i.kind === 'fileEdit') &&
      isSensitivePath(i.path)
    )
      return true;
    if (i.kind === 'command' && isCredentialDumpCommand(i.command)) return true;
    if (i.kind === 'other' && i.sensitive) return true;
    if (i.kind === 'mcp' && isSensitiveMcpFileRead(i)) return true;
    if (i.kind === 'search' && i.path !== undefined && isSensitivePath(i.path)) return true;
    return false;
  }
  if (event.kind === 'tool.failed') return event.errorExcerpt.startsWith('[contents suppressed');
  if (event.kind === 'tool.completed') {
    const r = event.result;
    if (r.kind === 'fileRead' && (r.suppressed || isSensitivePath(r.path))) return true;
    if (r.kind === 'command' && r.outputExcerpt.startsWith('[contents suppressed')) return true;
    if (r.kind === 'generic' && r.excerpt?.startsWith('[contents suppressed')) return true;
    if (
      r.kind === 'fileChanges' &&
      r.changes.some(
        (c) =>
          isSensitivePath(c.path) || (c.movedFrom !== undefined && isSensitivePath(c.movedFrom)),
      )
    )
      return true;
  }
  return false;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

/**
 * `decodeURIComponent` throws on a malformed escape such as `%E0%A4%A`. That is the client's
 * mistake, so it answers 400 through `badEncoding` rather than reaching the 500 handler.
 */
function decodeSegment(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function badEncoding(res: ServerResponse): void {
  json(res, 400, { error: 'invalid percent-encoding in path' });
}

function revisionHeader(req: IncomingMessage): number | undefined | 'invalid' {
  const raw = req.headers['if-match'];
  if (raw === undefined) return undefined;
  if (Array.isArray(raw) || !/^\d+$/.test(raw)) return 'invalid';
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : 'invalid';
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Reads the Nth `\n`-delimited line (same splitting as the tailer, so line numbers agree) without
 * buffering preceding records and with the same hostile-record ceiling as ingest.
 */
function readLine(
  path: string,
  lineNo: number,
  limit: number,
): Promise<{ line?: string; oversized?: true }> {
  return new Promise((resolve, reject) => {
    const stream = createReadStream(path);
    let current = 0;
    let size = 0;
    const parts: Buffer[] = [];
    let settled = false;
    const finish = (result: { line?: string; oversized?: true }) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      resolve(result);
    };
    stream.on('data', (chunk: Buffer | string) => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      let start = 0;
      while (start < data.length) {
        const nl = data.indexOf(0x0a, start);
        const end = nl === -1 ? data.length : nl;
        if (current === lineNo && end > start) {
          const piece = data.subarray(start, end);
          size += piece.length;
          if (size > limit) {
            finish({ oversized: true });
            return;
          }
          parts.push(Buffer.from(piece));
        }
        if (nl === -1) return;
        if (current === lineNo) {
          finish({ line: Buffer.concat(parts, size).toString('utf8') });
          return;
        }
        current++;
        start = nl + 1;
      }
    });
    stream.on('end', () => {
      if (settled) return;
      resolve(
        current === lineNo && size ? { line: Buffer.concat(parts, size).toString('utf8') } : {},
      );
    });
    stream.on('error', (err) => {
      if (!settled) reject(err);
    });
  });
}
