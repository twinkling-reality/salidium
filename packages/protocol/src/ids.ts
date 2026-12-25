import type { ProviderId } from './provenance.ts';

/**
 * Salidium session id: `<provider>:<providerSessionId>`. Deterministic so that hook payloads
 * and transcript records for the same provider session converge on one Salidium session.
 */
export function makeSessionId(provider: ProviderId, providerSessionId: string): string {
  return `${provider}:${providerSessionId}`;
}

export function parseSessionId(id: string): { provider: string; providerSessionId: string } | null {
  const i = id.indexOf(':');
  if (i <= 0) return null;
  return { provider: id.slice(0, i), providerSessionId: id.slice(i + 1) };
}

/**
 * Deterministic event id within a session. Adapters compose these from provider identifiers
 * (tool_use_id, record uuid, rollout line number). The store keeps one event for each id, so what
 * is read or delivered twice must get the same one, and two happenings never the same. A hook and
 * the durable record share an id only where a name that both know belongs to one happening.
 * Otherwise each has its own, and the reducer sees that they tell the same. An id is not redacted:
 * nothing goes into it that is cut out of its event, and no digest of that, by which a guess could be
 * tried. `everyId.test.ts` in the daemon holds an answer to all this for each kind.
 */
export function makeEventId(sessionId: string, ...parts: Array<string | number>): string {
  return `${sessionId}#${parts.join(':')}`;
}
