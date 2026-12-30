/**
 * Fail-closed TrustZone isolation policy for Tier-2 portfolio catalog recall,
 * cross-repo reference mounting, and remote OSS snapshots.
 *
 * Trust zones:
 * - `personal`
 * - `oss-reference`
 * - `client:<opaque-id>`
 *
 * Security invariants:
 * - New workspaces default to strict workspace-only + `oss-reference` (`allowPersonalRecall = false`)
 *   unless explicitly toggled.
 * - `client:A` rooms/workspaces default to `['client:A', 'oss-reference']` and may never surface,
 *   rank, or cite any other `client:B` zone.
 * - `kind: 'audit'` rooms and `ndaLock: true` workspaces/rooms disable Tier-2 recall completely.
 * - Any malformed zone or empty intersection fails closed with `allowed: false` and `allowedZones: []`.
 */

export type ClientTrustZone = `client:${string}`;
export type TrustZone = 'personal' | 'oss-reference' | ClientTrustZone;

const CLIENT_ZONE_RE = /^client:[a-z0-9][a-z0-9_-]{0,62}$/;

/** True when `v` is a valid canonical `TrustZone` identifier. */
export function isTrustZone(v: unknown): v is TrustZone {
  if (typeof v !== 'string') return false;
  if (v === 'personal' || v === 'oss-reference') return true;
  return CLIENT_ZONE_RE.test(v);
}

/** Parses and validates an untrusted value into a canonical `TrustZone`, or null on failure. */
export function parseTrustZone(v: unknown): TrustZone | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return isTrustZone(trimmed) ? trimmed : null;
}

export function isClientTrustZone(zone: TrustZone): zone is ClientTrustZone {
  return zone.startsWith('client:');
}

/**
 * What the Explorer of 0.10.0 gave to every repository that was marked as a client's. It names no client,
 * so two that have it may belong to two.
 */
export const UNNAMED_CLIENT: ClientTrustZone = 'client:default';

/**
 * The zone of a client by the name a person gives it. Null when it cannot be a zone: a letter that is
 * left out or changed could make two clients one.
 */
export function clientZoneOf(name: string): ClientTrustZone | null {
  const zone = `client:${name.trim().toLowerCase().replace(/\s+/g, '-')}` as const;
  return isTrustZone(zone) ? zone : null;
}

/** A name for the client of a repository, from its folder. Never one that is in use as a zone. */
export function suggestClient(realRoot: string, inUse: ReadonlySet<string>): string {
  const [name = '', around = ''] = realRoot
    .split(/[\\/]/)
    .filter((part) => part !== '')
    .reverse()
    .map((part) =>
      part
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, '-')
        .replace(/^[-_]+/, '')
        .slice(0, 30)
        .replace(/-+$/, ''),
    );
  const free = (one: string) => one !== 'default' && !inUse.has(`client:${one}`);
  const own = name || 'client';
  if (free(own)) return own;
  if (around !== '' && free(`${around}-${own}`)) return `${around}-${own}`;
  let n = 2;
  while (!free(`${own}-${n}`)) n++;
  return `${own}-${n}`;
}

export interface WorkspaceTrustPolicy {
  /** Workspace TrustZone classification; absent means default strict workspace-only + oss-reference. */
  trustZone?: TrustZone;
  /** Explicit opt-in toggle allowing `personal` catalog recall (false by default). */
  allowPersonalRecall?: boolean;
  /** Hard NDA lock disabling all Tier-2 recall and reference mounting (false by default). */
  ndaLock?: boolean;
}

export interface RecallPolicyInput {
  /** Active workspace TrustZone (absent on new/default workspaces). */
  workspaceTrustZone?: unknown;
  /** Optional room-level TrustZone override (must not widen a client workspace to another client). */
  roomTrustZone?: unknown;
  /** Explicit per-workspace opt-in toggle allowing `personal` catalog recall (default false). */
  allowPersonalRecall?: boolean;
  /** Room kind (`audit` disables Tier-2 recall completely). */
  roomKind?: string;
  /** True when either the workspace or the room holds an NDA lock. */
  ndaLock?: boolean;
  /** Optional caller-requested subset of zones (intersected fail-closed with allowed zones). */
  requestedZones?: readonly unknown[];
}

export type RecallDenialReason =
  | 'nda_locked'
  | 'audit_room'
  | 'invalid_zone'
  | 'cross_client_mismatch'
  | 'empty_intersection';

export interface RecallPolicyDecision {
  allowed: boolean;
  /** Exact non-empty list of TrustZones safe to bind into a SQL `WHERE trust_zone IN (?, ...)` predicate. */
  allowedZones: readonly TrustZone[];
  reason?: RecallDenialReason;
}

const DENY = (reason: RecallDenialReason): RecallPolicyDecision => ({
  allowed: false,
  allowedZones: [],
  reason,
});

/**
 * Resolves the exact fail-closed set of TrustZones permitted for a SQL catalog query or
 * reference mount. Callers MUST pass `allowedZones` directly into a parameterized SQL `IN (...)`
 * clause BEFORE any FTS5/BM25 scoring, ranking, or result shaping.
 */
export function resolveAllowedRecallZones(input: RecallPolicyInput): RecallPolicyDecision {
  if (input.ndaLock === true) return DENY('nda_locked');
  if (input.roomKind === 'audit') return DENY('audit_room');

  let wsZone: TrustZone | undefined;
  if (input.workspaceTrustZone !== undefined && input.workspaceTrustZone !== null) {
    if (!isTrustZone(input.workspaceTrustZone)) return DENY('invalid_zone');
    wsZone = input.workspaceTrustZone;
  }

  let roomZone: TrustZone | undefined;
  if (input.roomTrustZone !== undefined && input.roomTrustZone !== null) {
    if (!isTrustZone(input.roomTrustZone)) return DENY('invalid_zone');
    roomZone = input.roomTrustZone;
  }

  // Never allow a room to switch from one client workspace to a different client zone or widen out of a client workspace.
  if (wsZone && roomZone && wsZone !== roomZone) {
    if (isClientTrustZone(wsZone) || isClientTrustZone(roomZone)) {
      return DENY('cross_client_mismatch');
    }
  }

  const effectiveZone = roomZone ?? wsZone;
  const allowPersonal = input.allowPersonalRecall === true;
  const base = new Set<TrustZone>(['oss-reference']);

  if (effectiveZone === undefined) {
    // New/default workspaces are strictly workspace-only + oss-reference unless personal recall is explicitly toggled on.
    if (allowPersonal) base.add('personal');
  } else if (effectiveZone === 'oss-reference') {
    if (allowPersonal) base.add('personal');
  } else if (effectiveZone === 'personal') {
    // Explicitly personal room/workspace allows personal recall unless explicitly turned off.
    if (input.allowPersonalRecall !== false) base.add('personal');
  } else if (isClientTrustZone(effectiveZone)) {
    // Client zone sees only its own client:<id> + oss-reference by default; personal requires explicit opt-in toggle.
    base.add(effectiveZone);
    if (allowPersonal) base.add('personal');
  }

  let finalZones: TrustZone[] = [...base];

  if (input.requestedZones !== undefined) {
    if (!Array.isArray(input.requestedZones) || input.requestedZones.length === 0) {
      return DENY('empty_intersection');
    }
    const requested = new Set<TrustZone>();
    for (const raw of input.requestedZones) {
      if (!isTrustZone(raw)) return DENY('invalid_zone');
      requested.add(raw);
    }
    finalZones = finalZones.filter((z) => requested.has(z));
    if (finalZones.length === 0) return DENY('empty_intersection');
  }

  // Deterministic canonical order for parameterized SQL caching and predictable tests.
  finalZones.sort();
  return { allowed: true, allowedZones: finalZones };
}

/** Fail-closed check verifying whether a candidate repo in `candidateZone` may be mounted under `policy`. */
export function canMountFromTrustZone(candidateZone: unknown, policy: RecallPolicyInput): boolean {
  if (!isTrustZone(candidateZone)) return false;
  const decision = resolveAllowedRecallZones(policy);
  return decision.allowed && decision.allowedZones.includes(candidateZone);
}

/** What a repository may see, as the person set it. */
export interface StoredPolicy {
  /** Null when nobody chose a zone: then only open code is shown. */
  trustZone: TrustZone | null;
  ndaLock: boolean;
  allowPersonalRecall: boolean;
}

/**
 * The policy for a request from a repository. The zone and the lock are what is stored for it, and the
 * request can only narrow them: another zone in it leaves what the two have in common.
 */
export function narrowPolicy(
  stored: StoredPolicy,
  request: { trustZone?: TrustZone; allowPersonal?: boolean; ndaLock?: boolean; audit?: boolean },
): RecallPolicyInput {
  const allowPersonalRecall =
    request.allowPersonal === true &&
    (stored.trustZone === 'personal' || stored.allowPersonalRecall);
  return {
    ...(stored.trustZone ? { workspaceTrustZone: stored.trustZone } : {}),
    allowPersonalRecall,
    ndaLock: stored.ndaLock || request.ndaLock === true,
    ...(request.audit === true ? { roomKind: 'audit' } : {}),
    ...(request.trustZone
      ? {
          requestedZones: resolveAllowedRecallZones({
            workspaceTrustZone: request.trustZone,
            allowPersonalRecall,
          }).allowedZones,
        }
      : {}),
  };
}
