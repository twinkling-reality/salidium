import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';

export const COMPANION_CONFIG_FILE = 'companion.json';

export interface CompanionTlsConfig {
  certPath: string;
  keyPath: string;
}

export interface CompanionConfig {
  enabled: boolean;
  bindHost: string;
  allowedHosts: string[];
  pairingBaseUrl?: string;
  tls?: CompanionTlsConfig;
  updatedAt: string;
}

export interface EnableCompanionOptions {
  bindHost?: string;
  allowedHosts?: string[];
  pairingBaseUrl?: string;
  tls?: CompanionTlsConfig;
}

export interface DiscoveredCompanionAddresses {
  primaryUrl: string;
  urls: string[];
  hostnames: string[];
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
    bindHost: z.string().min(1),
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
    bindHost: '127.0.0.1',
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

export function saveCompanionConfig(dataDir: string, config: CompanionConfig): CompanionConfig {
  const normalized: CompanionConfig = {
    enabled: Boolean(config.enabled),
    bindHost: config.bindHost.trim() || (config.enabled ? '0.0.0.0' : '127.0.0.1'),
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
  const next: CompanionConfig = {
    enabled: true,
    bindHost:
      options.bindHost?.trim() ||
      (existing.bindHost && existing.bindHost !== '127.0.0.1' ? existing.bindHost : '0.0.0.0'),
    allowedHosts: mergedAllowed,
    ...(options.pairingBaseUrl !== undefined
      ? options.pairingBaseUrl
        ? { pairingBaseUrl: options.pairingBaseUrl }
        : {}
      : existing.pairingBaseUrl
        ? { pairingBaseUrl: existing.pairingBaseUrl }
        : {}),
    ...(options.tls !== undefined
      ? { tls: options.tls }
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
    bindHost: '127.0.0.1',
    updatedAt: new Date().toISOString(),
  };
  return saveCompanionConfig(dataDir, next);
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

export function discoverCompanionAddresses(
  port: number,
  config?: CompanionConfig,
): DiscoveredCompanionAddresses {
  const scheme = config?.tls?.certPath && config?.tls?.keyPath ? 'https' : 'http';
  const ipv4Candidates: string[] = [];

  try {
    const nets = networkInterfaces();
    for (const entries of Object.values(nets)) {
      if (!entries) continue;
      for (const entry of entries) {
        const family = String(entry.family);
        if ((family === 'IPv4' || family === '4') && !entry.internal && entry.address) {
          ipv4Candidates.push(entry.address);
        }
      }
    }
  } catch {
    // Ignore OS interface enumeration errors in restricted environments.
  }

  ipv4Candidates.sort((a, b) => scoreIpv4Address(a) - scoreIpv4Address(b) || a.localeCompare(b));

  const hostnames: string[] = [];
  const addHostname = (h: string) => {
    const trimmed = h.trim();
    if (!trimmed) return;
    if (!hostnames.includes(trimmed)) {
      hostnames.push(trimmed);
    }
  };

  for (const ip of ipv4Candidates) {
    addHostname(ip);
  }

  try {
    const rawHost = hostname().trim();
    if (rawHost) {
      const baseHost = rawHost.replace(/\.local\.?$/i, '').replace(/\s+/g, '-');
      if (baseHost && baseHost !== 'localhost') {
        addHostname(`${baseHost}.local`);
      }
    }
  } catch {
    // Ignore hostname errors.
  }

  if (config?.allowedHosts) {
    for (const allowed of config.allowedHosts) {
      addHostname(allowed);
    }
  }

  const urls: string[] = [];
  const addUrl = (u: string) => {
    const normalized = u.replace(/\/+$/, '');
    if (normalized && !urls.includes(normalized)) {
      urls.push(normalized);
    }
  };

  if (config?.pairingBaseUrl?.trim()) {
    addUrl(config.pairingBaseUrl.trim());
  }

  for (const host of hostnames) {
    if (/^https?:\/\//i.test(host)) {
      addUrl(host);
    } else if (host.includes(':') && !host.startsWith('[')) {
      addUrl(`${scheme}://${host}`);
    } else {
      addUrl(`${scheme}://${host}:${port}`);
    }
  }

  if (urls.length === 0) {
    const fallbackHost = '127.0.0.1';
    addHostname(fallbackHost);
    addUrl(`${scheme}://${fallbackHost}:${port}`);
  }

  return {
    primaryUrl: urls[0] ?? `${scheme}://127.0.0.1:${port}`,
    urls,
    hostnames,
  };
}
