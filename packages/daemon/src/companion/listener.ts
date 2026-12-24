import { readFileSync, statSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Server as TlsServer } from 'node:tls';
import type { Logger } from '../logging/logger.ts';
import {
  type CompanionConfig,
  type CompanionTlsConfig,
  companionBindHost,
  companionScheme,
} from './config.ts';

export interface CompanionTlsMaterial {
  cert: Buffer;
  key: Buffer;
}

interface CompanionEndpoint {
  host: string;
  port: number;
  scheme: 'http' | 'https';
}

/** What the companion listener is doing now, which the stored configuration alone cannot say. */
export type CompanionStatus =
  | { state: 'off' }
  | ({ state: 'listening' } & CompanionEndpoint)
  | ({ state: 'failed'; reason: string } & CompanionEndpoint);

export interface CompanionListenerOptions {
  config: () => CompanionConfig;
  /** The port to use when the configuration names none. 0 lets the system choose. */
  defaultPort: () => number;
  createServer: (surface: { tls?: CompanionTlsMaterial; port: () => number }) => Server;
  log: Logger;
}

/** How soon a change made by another process, the CLI, takes effect. */
const CONFIG_CHECK_MS = 1_000;
/** An address can come back, as a laptop's does when it returns to its network. */
const RETRY_MS = 10_000;
/** A stranger holding connections open must not use up the daemon's file descriptors. */
const MAX_CONNECTIONS = 64;

function readCertificate(tls: CompanionTlsConfig): CompanionTlsMaterial {
  return { cert: readFileSync(tls.certPath), key: readFileSync(tls.keyPath) };
}

/** Changes with either file. `undefined` while one of them is not there. */
function certificateSignature(tls: CompanionTlsConfig): string | undefined {
  try {
    return [tls.certPath, tls.keyPath]
      .map((path) => statSync(path, { bigint: true }))
      .map((stat) => `${stat.ino}:${stat.size}:${stat.mtimeNs}`)
      .join(' ');
  } catch {
    return undefined;
  }
}

/**
 * The second listener, for paired devices. It exists only while companion mode is enabled, follows
 * the stored configuration without a restart, and never touches the loopback listener: one that
 * cannot open says why and tries again, and Salidium carries on.
 */
export function createCompanionListener(options: CompanionListenerOptions) {
  const { config, log } = options;
  let status: CompanionStatus = { state: 'off' };
  let applied: string | undefined;
  let retryAt = 0;
  let open: { server: Server; sockets: Set<Socket>; certificate: string | undefined } | undefined;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;

  async function shut(): Promise<void> {
    const current = open;
    open = undefined;
    if (!current) return;
    const done = new Promise<void>((resolve) => current.server.close(() => resolve()));
    // `closeAllConnections` leaves out a connection that has not finished its TLS handshake.
    for (const socket of current.sockets) socket.destroy();
    await done;
  }

  async function listen(endpoint: CompanionEndpoint, wanted: CompanionConfig): Promise<number> {
    const certificate = wanted.tls && certificateSignature(wanted.tls);
    const tls = wanted.tls && readCertificate(wanted.tls);
    let port = endpoint.port;
    const server = options.createServer({ ...(tls ? { tls } : {}), port: () => port });
    server.maxConnections = MAX_CONNECTIONS;
    const sockets = new Set<Socket>();
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', (error) => {
        server.close();
        reject(error);
      });
      server.listen(endpoint.port, endpoint.host, () => {
        server.removeAllListeners('error');
        server.on('error', (error) => log.warn('companion listener error', { err: String(error) }));
        resolve();
      });
    });
    port = (server.address() as AddressInfo).port;
    open = { server, sockets, certificate };
    return port;
  }

  /**
   * Certificates are renewed in place, one file after the other. A pair that does not work leaves
   * the one in use, and is tried again when a file changes.
   */
  function renewCertificate(tls: CompanionTlsConfig | undefined): void {
    const signature = tls && certificateSignature(tls);
    if (!tls || !open || signature === undefined || signature === open.certificate) return;
    open.certificate = signature;
    try {
      (open.server as Server & TlsServer).setSecureContext(readCertificate(tls));
      log.info('companion certificate renewed');
    } catch (error) {
      log.warn('companion certificate changed and cannot be used yet', { err: String(error) });
    }
  }

  async function follow(retry: boolean): Promise<void> {
    const wanted = config();
    if (closed || !wanted.enabled) {
      applied = undefined;
      await shut();
      status = { state: 'off' };
      return;
    }
    const endpoint: CompanionEndpoint = {
      host: companionBindHost(wanted),
      port: wanted.port ?? options.defaultPort(),
      scheme: companionScheme(wanted),
    };
    const key = JSON.stringify([endpoint, wanted.tls]);
    if (key === applied) {
      if (status.state === 'listening') {
        renewCertificate(wanted.tls);
        return;
      }
      if (!retry && Date.now() < retryAt) return;
    }
    const firstTry = key !== applied;
    applied = key;
    await shut();
    try {
      const port = await listen(endpoint, wanted);
      status = { state: 'listening', ...endpoint, port };
      log.info('companion listener open', { ...endpoint, port });
    } catch (error) {
      retryAt = Date.now() + RETRY_MS;
      status = {
        state: 'failed',
        ...endpoint,
        reason: error instanceof Error ? error.message : String(error),
      };
      if (firstTry) log.warn('companion listener could not open; will keep trying', { ...status });
    }
  }

  function step(retry: boolean): Promise<CompanionStatus> {
    queue = queue.then(() => follow(retry));
    return queue.then(() => status);
  }

  return {
    status: (): CompanionStatus => status,
    /**
     * Takes up the stored configuration now, and answers with what came of it. The first call also
     * starts following later changes, so a daemon that never got to listen never opens this either.
     */
    apply(): Promise<CompanionStatus> {
      if (!closed && !timer) {
        timer = setInterval(() => void step(false), CONFIG_CHECK_MS);
        timer.unref();
      }
      return step(true);
    },
    async close(): Promise<void> {
      closed = true;
      clearInterval(timer);
      await step(true);
    },
  };
}
