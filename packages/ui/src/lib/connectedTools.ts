import type { TriadStatus } from '@salidium/protocol';

export interface ConnectedTool {
  name: string;
  detail: string;
  /** `ok` only for something the daemon saw working. Being installed is not that. */
  tone: 'ok' | 'muted';
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * What the other tools on this machine recorded, for those that have something to tell. That one
 * is installed says nothing a reader can use, so it is not listed for that alone.
 *
 * The daemon counts what Palate and Noru left in the recorded sessions. It never learns the result
 * of a design check, so nothing here may say that one passed.
 */
export function connectedTools(triad: TriadStatus | undefined): ConnectedTool[] {
  if (!triad) return [];
  const { seorak, palate, noru } = triad;
  const tools: ConnectedTool[] = [];
  if (seorak.discovered && seorak.reachable) {
    const detail: string[] = [];
    if (typeof seorak.totalCostUsd === 'number')
      detail.push(`$${seorak.totalCostUsd.toFixed(2)} spent`);
    if (typeof seorak.rateLimitHeadroomPct === 'number')
      detail.push(`${Math.round(seorak.rateLimitHeadroomPct)}% of the usage limit left`);
    if (detail.length > 0) tools.push({ name: 'Seorak', detail: detail.join(' · '), tone: 'ok' });
  }
  const checks = palate.designChecksCount ?? 0;
  if (checks > 0)
    tools.push({
      name: 'Palate',
      detail: `${count(checks, 'design check', 'design checks')} recorded`,
      tone: 'muted',
    });
  const captures = noru?.visualCapturesCount ?? 0;
  if (captures > 0)
    tools.push({
      name: 'Noru',
      detail: `${count(captures, 'screen capture', 'screen captures')} recorded`,
      tone: 'ok',
    });
  return tools;
}
