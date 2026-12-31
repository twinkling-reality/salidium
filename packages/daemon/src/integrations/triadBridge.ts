import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RecordedChecks } from '../sessions/recentChecks.ts';

export const DEFAULT_SEORAK_URL = 'http://127.0.0.1:4317';
export const DEFAULT_TRIAD_CACHE_TTL_MS = 10_000;
export const DEFAULT_TRIAD_TIMEOUT_MS = 400;

export interface SeorakTriadStatus {
  installed: boolean;
  detected: boolean;
  discovered: boolean;
  reachable: boolean;
  homeDir: string;
  url: string;
  activeSessions: number | null;
  totalCostUsd: number | null;
  rateLimitHeadroomPct: number | null;
  lineSurvivalPct: number | null;
  lastCheckedAt: string;
}

export interface PalateTriadStatus {
  installed: boolean;
  detected: boolean;
  discovered: boolean;
  mcpConfigured: boolean;
  homeDir: string;
  configuredIn: string[];
  /** Null while the recorded sessions are not counted. */
  designChecksCount: number | null;
  tasteProfileFound: boolean;
}

export interface NoruTriadStatus {
  installed: boolean;
  detected: boolean;
  discovered: boolean;
  mcpConfigured: boolean;
  appPath: string | null;
  homeDir: string;
  configuredIn: string[];
  /** Missing while the recorded sessions are not counted. */
  visualCapturesCount?: number;
}

export interface TriadStatus {
  updatedAt: string;
  checkedAt: string;
  seorak: SeorakTriadStatus;
  palate: PalateTriadStatus;
  noru: NoruTriadStatus;
}

export interface TriadBridgeOptions {
  userHome?: string;
  seorakHome?: string;
  seorakUrl?: string;
  palateHome?: string;
  noruHome?: string;
  noruAppPaths?: string[];
  ttlMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** What the recorded sessions hold. Nothing while they are not counted. */
  recordedChecks?: () => RecordedChecks | undefined;
}

export interface GetTriadStatusOptions {
  force?: boolean;
  designChecksCount?: number;
  visualCapturesCount?: number;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function extractMetricsFromPayload(
  payload: unknown,
  current: {
    activeSessions: number | null;
    totalCostUsd: number | null;
    rateLimitHeadroomPct: number | null;
    lineSurvivalPct: number | null;
  },
): void {
  if (!payload || typeof payload !== 'object') return;
  const obj = payload as Record<string, unknown>;

  if (current.activeSessions === null) {
    const direct =
      toFiniteNumber(obj.activeSessions) ??
      toFiniteNumber(obj.active_sessions) ??
      (Array.isArray(obj.sessions) ? obj.sessions.length : null);
    if (direct !== null) current.activeSessions = Math.max(0, Math.trunc(direct));
  }

  if (current.totalCostUsd === null) {
    const cost =
      toFiniteNumber(obj.totalCostUsd) ??
      toFiniteNumber(obj.total_cost_usd) ??
      toFiniteNumber(obj.costUsd) ??
      toFiniteNumber(obj.cost_usd);
    if (cost !== null) current.totalCostUsd = cost;
  }

  if (current.rateLimitHeadroomPct === null) {
    const headroom =
      toFiniteNumber(obj.rateLimitHeadroomPct) ??
      toFiniteNumber(obj.rate_limit_headroom_pct) ??
      toFiniteNumber(obj.headroomPct) ??
      toFiniteNumber(obj.headroom_pct);
    if (headroom !== null) current.rateLimitHeadroomPct = headroom;
  }

  if (current.lineSurvivalPct === null) {
    const survival =
      toFiniteNumber(obj.lineSurvivalPct) ??
      toFiniteNumber(obj.line_survival_pct) ??
      toFiniteNumber(obj.survivalPct);
    if (survival !== null) current.lineSurvivalPct = survival;
  }

  if (obj.summary && typeof obj.summary === 'object') {
    extractMetricsFromPayload(obj.summary, current);
  }
  if (obj.metrics && typeof obj.metrics === 'object') {
    extractMetricsFromPayload(obj.metrics, current);
  }
}

function fileMatchesPattern(filePath: string, pattern: RegExp): boolean {
  try {
    if (!existsSync(filePath)) return false;
    const content = readFileSync(filePath, 'utf8');
    return pattern.test(content);
  } catch {
    return false;
  }
}

/** Nothing when one of the folders is there and cannot be read. */
function countCaptureBundles(folders: string[]): number | undefined {
  let count = 0;
  for (const folder of folders) {
    try {
      count += readdirSync(folder).filter((name) => /^capture_/i.test(name)).length;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        return undefined;
    }
  }
  return count;
}

export class TriadBridge {
  private readonly userHome: string;
  private readonly seorakHome: string;
  private readonly seorakUrl: string;
  private readonly palateHome: string;
  private readonly noruHome: string;
  private readonly noruAppPaths: string[];
  private readonly ttlMs: number;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly recordedChecks: (() => RecordedChecks | undefined) | undefined;

  private cachedStatus: TriadStatus | null = null;
  private cachedAt = 0;

  constructor(options: TriadBridgeOptions = {}) {
    this.userHome = options.userHome ?? homedir();
    this.seorakHome =
      options.seorakHome ?? process.env.SEORAK_HOME ?? join(this.userHome, '.seorak');
    this.seorakUrl = (options.seorakUrl ?? process.env.SEORAK_URL ?? DEFAULT_SEORAK_URL).replace(
      /\/+$/,
      '',
    );
    this.palateHome =
      options.palateHome ?? process.env.PALATE_HOME ?? join(this.userHome, '.palate');
    this.noruHome = options.noruHome ?? process.env.NORU_HOME ?? join(this.userHome, '.noru');
    this.noruAppPaths = options.noruAppPaths ?? [
      '/Applications/Noru.app',
      join(this.userHome, 'Applications', 'Noru.app'),
    ];
    this.ttlMs = options.ttlMs ?? DEFAULT_TRIAD_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TRIAD_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.recordedChecks = options.recordedChecks;
  }

  private async fetchJsonWithTimeout(url: string): Promise<{ ok: boolean; body: unknown }> {
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return { ok: false, body: null };
      }
      try {
        const body = (await response.json()) as unknown;
        return { ok: true, body };
      } catch {
        return { ok: true, body: null };
      }
    } catch {
      return { ok: false, body: null };
    }
  }

  private discoverPalate(designChecksCount: number | null): PalateTriadStatus {
    const palateDirExists = existsSync(this.palateHome);
    const tasteProfileFound =
      existsSync(join(this.palateHome, 'taste.json')) ||
      existsSync(join(this.palateHome, 'profile.json')) ||
      existsSync(join(this.palateHome, 'config.json')) ||
      palateDirExists;

    const configuredIn: string[] = [];
    const claudeJson = join(this.userHome, '.claude.json');
    const claudeSettings = join(this.userHome, '.claude', 'settings.json');
    const codexConfig = join(this.userHome, '.codex', 'config.toml');

    if (
      fileMatchesPattern(claudeJson, /palate/i) ||
      fileMatchesPattern(claudeSettings, /palate/i)
    ) {
      configuredIn.push('claude-code');
    }
    if (fileMatchesPattern(codexConfig, /palate/i)) {
      configuredIn.push('codex');
    }
    if (palateDirExists && !configuredIn.includes('palate-home')) {
      configuredIn.push('palate-home');
    }

    const mcpConfigured = configuredIn.includes('claude-code') || configuredIn.includes('codex');
    const installed = palateDirExists || mcpConfigured;

    return {
      installed,
      detected: installed,
      discovered: installed,
      mcpConfigured,
      homeDir: this.palateHome,
      configuredIn,
      designChecksCount,
      tasteProfileFound,
    };
  }

  private discoverNoru(sessionVisualCapturesCount: number | undefined): NoruTriadStatus {
    let foundAppPath: string | null = null;
    for (const candidate of this.noruAppPaths) {
      if (existsSync(candidate)) {
        foundAppPath = candidate;
        break;
      }
    }

    const noruDirExists = existsSync(this.noruHome);
    const appSupportNoru = join(this.userHome, 'Library', 'Application Support', 'Noru');
    const appSupportBundle = join(this.userHome, 'Library', 'Application Support', 'com.noru.app');
    const appSupportExists = existsSync(appSupportNoru) || existsSync(appSupportBundle);

    const configuredIn: string[] = [];
    const claudeJson = join(this.userHome, '.claude.json');
    const claudeSettings = join(this.userHome, '.claude', 'settings.json');
    const codexConfig = join(this.userHome, '.codex', 'config.toml');
    const noruPattern = /\bnoru(?:-mcp|_mcp|\b)/i;

    if (
      fileMatchesPattern(claudeJson, noruPattern) ||
      fileMatchesPattern(claudeSettings, noruPattern)
    ) {
      configuredIn.push('claude-code');
    }
    if (fileMatchesPattern(codexConfig, noruPattern)) {
      configuredIn.push('codex');
    }
    if (foundAppPath) {
      configuredIn.push('macos-app');
    }
    if (noruDirExists || appSupportExists) {
      configuredIn.push('noru-home');
    }

    const mcpConfigured = configuredIn.includes('claude-code') || configuredIn.includes('codex');
    const installed = Boolean(foundAppPath) || noruDirExists || appSupportExists || mcpConfigured;

    const onDisk = countCaptureBundles([
      this.noruHome,
      join(this.noruHome, 'captures'),
      join(appSupportNoru, 'captures'),
    ]);
    // `salidium setup` knows no sessions, so it names the captures on the disk, and never says none.
    const inSessions =
      sessionVisualCapturesCount ?? (this.recordedChecks || !onDisk ? undefined : 0);

    return {
      installed,
      detected: installed,
      discovered: installed,
      mcpConfigured,
      appPath: foundAppPath,
      homeDir: this.noruHome,
      configuredIn,
      ...(inSessions === undefined || onDisk === undefined
        ? {}
        : { visualCapturesCount: inSessions + onDisk }),
    };
  }

  private async probeSeorak(checkedAtIso: string): Promise<SeorakTriadStatus> {
    const dirExists = existsSync(this.seorakHome);
    const metrics = {
      activeSessions: null as number | null,
      totalCostUsd: null as number | null,
      rateLimitHeadroomPct: null as number | null,
      lineSurvivalPct: null as number | null,
    };

    let reachable = false;
    const primaryHealth = await this.fetchJsonWithTimeout(`${this.seorakUrl}/api/v1/health`);
    if (primaryHealth.ok) {
      reachable = true;
      extractMetricsFromPayload(primaryHealth.body, metrics);
    } else {
      const fallbackHealth = await this.fetchJsonWithTimeout(`${this.seorakUrl}/healthz`);
      if (fallbackHealth.ok) {
        reachable = true;
        extractMetricsFromPayload(fallbackHealth.body, metrics);
      }
    }

    if (reachable) {
      const needsSummary =
        metrics.activeSessions === null ||
        metrics.totalCostUsd === null ||
        metrics.rateLimitHeadroomPct === null ||
        metrics.lineSurvivalPct === null;

      if (needsSummary) {
        const summaryRes = await this.fetchJsonWithTimeout(`${this.seorakUrl}/api/v1/summary`);
        if (summaryRes.ok) {
          extractMetricsFromPayload(summaryRes.body, metrics);
        }
      }

      if (metrics.activeSessions === null) {
        const sessionsRes = await this.fetchJsonWithTimeout(`${this.seorakUrl}/api/v1/sessions`);
        if (sessionsRes.ok) {
          if (Array.isArray(sessionsRes.body)) {
            metrics.activeSessions = sessionsRes.body.length;
          } else {
            extractMetricsFromPayload(sessionsRes.body, metrics);
          }
        }
      }
    }

    const installed = dirExists || reachable;
    return {
      installed,
      detected: installed,
      discovered: installed,
      reachable,
      homeDir: this.seorakHome,
      url: this.seorakUrl,
      activeSessions: metrics.activeSessions,
      totalCostUsd: metrics.totalCostUsd,
      rateLimitHeadroomPct: metrics.rateLimitHeadroomPct,
      lineSurvivalPct: metrics.lineSurvivalPct,
      lastCheckedAt: checkedAtIso,
    };
  }

  async getStatus(options: GetTriadStatusOptions = {}): Promise<TriadStatus> {
    const currentTime = this.now();
    if (!options.force && this.cachedStatus !== null && currentTime - this.cachedAt < this.ttlMs) {
      if (options.designChecksCount !== undefined || options.visualCapturesCount !== undefined) {
        return {
          ...this.cachedStatus,
          palate:
            options.designChecksCount !== undefined
              ? {
                  ...this.cachedStatus.palate,
                  designChecksCount: options.designChecksCount,
                }
              : this.cachedStatus.palate,
          noru:
            options.visualCapturesCount !== undefined
              ? {
                  ...this.cachedStatus.noru,
                  visualCapturesCount: options.visualCapturesCount,
                }
              : this.cachedStatus.noru,
        };
      }
      return this.cachedStatus;
    }

    const checkedAtIso = new Date(currentTime).toISOString();
    const recorded = this.recordedChecks?.();
    const checksCount = options.designChecksCount ?? recorded?.designChecks ?? null;
    const capturesCount = options.visualCapturesCount ?? recorded?.visualCaptures;

    const [seorak, palate, noru] = await Promise.all([
      this.probeSeorak(checkedAtIso),
      Promise.resolve(this.discoverPalate(checksCount)),
      Promise.resolve(this.discoverNoru(capturesCount)),
    ]);

    const status: TriadStatus = {
      updatedAt: checkedAtIso,
      checkedAt: checkedAtIso,
      seorak,
      palate,
      noru,
    };

    this.cachedStatus = status;
    this.cachedAt = currentTime;
    return status;
  }
}
