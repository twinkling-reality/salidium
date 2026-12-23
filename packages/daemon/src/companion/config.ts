import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isIPv6 } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

export const COMPANION_CONFIG_FILE = 'companion.json';
/** Where the companion listens until someone names an address: this machine, and nothing else. */
export const DEFAULT_COMPANION_BIND_HOST = '127.0.0.1';

export interface CompanionTlsConfig {
  certPath: string;
  keyPath: string;
}

export interface CompanionConfig {
  enabled: boolean;
  /** Absent until someone names one. Only an explicit choice ever changes it. */
  bindHost?: string;
  /** Absent means the port after Salidium's own. */
  port?: number;
  allowedHosts: string[];
  pairingBaseUrl?: string;
  tls?: CompanionTlsConfig;
  updatedAt: string;
}

export interface EnableCompanionOptions {
  bindHost?: string;
  port?: number;
  allowedHosts?: string[];
  pairingBaseUrl?: string;
  tls?: CompanionTlsConfig;
}

export interface DiscoveredCompanionAddresses {
  /** Absent when no other device has an address to use. */
  primaryUrl?: string;
  urls: string[];
}

const CompanionTlsSchema = z
  .object({
    certPath: z.string().min(1),
    keyPath: z.string().min(1),
  })
  .strict();

const CompanionConfigSchema = z
  .object({
    enabled: z.boolean(),
    bindHost: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
    allowedHosts: z.array(z.string()),
    pairingBaseUrl: z.string().optional(),
    tls: CompanionTlsSchema.optional(),
    updatedAt: z.string(),
  })
  .strict();

export function companionConfigPath(dataDir: string): string {
  return join(dataDir, COMPANION_CONFIG_FILE);
}

export function defaultCompanionConfig(): CompanionConfig {
  return {
    enabled: false,
    allowedHosts: [],
    updatedAt: new Date(0).toISOString(),
  };
}

function writePrivateCompanionConfig(filePath: string, config: CompanionConfig): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms that restrict directory chmod.
  }
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
  chmodSync(filePath, 0o600);
}

export function loadCompanionConfig(dataDir: string): CompanionConfig {
  const filePath = companionConfigPath(dataDir);
  if (!existsSync(filePath)) {
    return defaultCompanionConfig();
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return CompanionConfigSchema.parse(raw);
  } catch {
    return defaultCompanionConfig();
  }
}

/**
 * `loadCompanionConfig` for a caller that asks on every request and every streamed message: one
 * `stat` while the file stays as it is.
 */
export function companionConfigReader(dataDir: string): () => CompanionConfig {
  const filePath = companionConfigPath(dataDir);
  let signature: string | undefined;
  let config = defaultCompanionConfig();
  return () => {
    let next = 'absent';
    try {
      const stat = statSync(filePath, { bigint: true });
      next = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch {
      // Absent, or not readable: either way there is no companion mode.
    }
    if (next !== signature) {
      signature = next;
      config = loadCompanionConfig(dataDir);
    }
    return config;
  };
}

export function saveCompanionConfig(dataDir: string, config: CompanionConfig): CompanionConfig {
  const normalized: CompanionConfig = {
    enabled: Boolean(config.enabled),
    ...(config.bindHost?.trim() ? { bindHost: config.bindHost.trim() } : {}),
    ...(config.port ? { port: config.port } : {}),
    allowedHosts: Array.from(
      new Set(config.allowedHosts.map((h) => h.trim()).filter((h) => h.length > 0)),
    ),
    ...(config.pairingBaseUrl?.trim() ? { pairingBaseUrl: config.pairingBaseUrl.trim() } : {}),
    ...(config.tls ? { tls: { certPath: config.tls.certPath, keyPath: config.tls.keyPath } } : {}),
    updatedAt: config.updatedAt || new Date().toISOString(),
  };
  writePrivateCompanionConfig(companionConfigPath(dataDir), normalized);
  return normalized;
}

export function enableCompanionMode(
  dataDir: string,
  options: EnableCompanionOptions = {},
): CompanionConfig {
  const existing = loadCompanionConfig(dataDir);
  const mergedAllowed = Array.from(
    new Set([...existing.allowedHosts, ...(options.allowedHosts ?? [])]),
  );
  const bindHost = options.bindHost?.trim() || existing.bindHost;
  const port = options.port ?? existing.port;
  const next: CompanionConfig = {
    enabled: true,
    ...(bindHost ? { bindHost } : {}),
    ...(port ? { port } : {}),
    allowedHosts: mergedAllowed,
    ...(options.pairingBaseUrl !== undefined
      ? options.pairingBaseUrl
        ? { pairingBaseUrl: options.pairingBaseUrl }
        : {}
      : existing.pairingBaseUrl
        ? { pairingBaseUrl: existing.pairingBaseUrl }
        : {}),
    // Absolute, because the daemon opens them from a folder of its own.
    ...(options.tls !== undefined
      ? {
          tls: {
            certPath: resolve(options.tls.certPath),
            keyPath: resolve(options.tls.keyPath),
          },
        }
      : existing.tls
        ? { tls: existing.tls }
        : {}),
    updatedAt: new Date().toISOString(),
  };
  return saveCompanionConfig(dataDir, next);
}

export function disableCompanionMode(dataDir: string): CompanionConfig {
  const existing = loadCompanionConfig(dataDir);
  const next: CompanionConfig = {
    ...existing,
    enabled: false,
    updatedAt: new Date().toISOString(),
  };
  return saveCompanionConfig(dataDir, next);
}

export function companionBindHost(config: CompanionConfig): string {
  return config.bindHost ?? DEFAULT_COMPANION_BIND_HOST;
}

export function companionScheme(config: CompanionConfig): 'http' | 'https' {
  return config.tls ? 'https' : 'http';
}

/** Whether only this machine can reach a listener on that address. */
export function isLoopbackAddress(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

function isEveryAddress(host: string): boolean {
  return host === '0.0.0.0' || host === '::';
}

function scoreIpv4Address(ip: string): number {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return 99;
  }
  const [a = 0, b = 0] = parts;
  if (a === 192 && b === 168) return 1;
  if (a === 10) return 2;
  if (a === 172 && b >= 16 && b <= 31) return 3;
  if (a === 100 && b >= 64 && b <= 127) return 4; // Tailscale CGNAT
  if (a === 100) return 5;
  if (a === 169 && b === 254) return 50; // Link-local fallback
  return 10;
}

/** This machine's network addresses, the most likely home or office one first. */
export function localNetworkAddresses(): string[] {
  const addresses: string[] = [];
  try {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && !entry.internal && entry.address)
          addresses.push(entry.address);
      }
    }
  } catch {
    // Ignore OS interface enumeration errors in restricted environments.
  }
  return addresses.sort((a, b) => scoreIpv4Address(a) - scoreIpv4Address(b) || a.localeCompare(b));
}

function localHostname(): string | undefined {
  try {
    const base = hostname()
      .trim()
      .replace(/\.local\.?$/i, '')
      .replace(/\s+/g, '-');
    return base && base !== 'localhost' ? `${base}.local` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The addresses another device can open, and only those the listener answers on: every address of
 * this machine when it listens on all of them, the one it was given otherwise, and none when that
 * one is loopback. An address the person gave for the pairing link comes first.
 */
export function discoverCompanionAddresses(
  port: number,
  config: CompanionConfig,
): DiscoveredCompanionAddresses {
  const urls = new Set<string>();
  if (config.enabled) {
    if (config.pairingBaseUrl?.trim()) urls.add(config.pairingBaseUrl.trim().replace(/\/+$/, ''));
    const bindHost = companionBindHost(config);
    if (!isLoopbackAddress(bindHost)) {
      const own = isEveryAddress(bindHost)
        ? [...localNetworkAddresses(), localHostname()]
        : [bindHost];
      for (const host of [...own, ...config.allowedHosts]) {
        if (!host) continue;
        const authority = isIPv6(host) ? `[${host}]` : host;
        urls.add(
          /:\d+$/.test(authority.replace(/^\[.*\]/, ''))
            ? `${companionScheme(config)}://${authority}`
            : `${companionScheme(config)}://${authority}:${port}`,
        );
      }
    }
  }
  const [primaryUrl] = urls;
  return { ...(primaryUrl ? { primaryUrl } : {}), urls: [...urls] };
}
