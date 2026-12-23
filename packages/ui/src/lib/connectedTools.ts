import type { TriadStatus } from '@salidium/protocol';

export interface ConnectedTool {
  name: string;
  detail: string;
  /** `ok` only for something the daemon saw working. Being installed is not that. */
  tone: 'ok' | 'muted';
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The other tools the daemon found on this machine, in the words of what it reported.
 *
 * It finds Palate and Noru by their folders and by their names in an agent's settings, and counts
 * what their tools left in the recorded sessions. It never learns the result of a design check, so
 * nothing here may say that one passed.
 */
export function connectedTools(triad: TriadStatus | undefined): ConnectedTool[] {
  if (!triad) return [];
  const tools: ConnectedTool[] = [];
  const { seorak, palate, noru } = triad;
  if (seorak.discovered) {
    const detail = seorak.reachable ? ['online'] : ['offline'];
    if (seorak.reachable && typeof seorak.totalCostUsd === 'number')
      detail.push(`$${seorak.totalCostUsd.toFixed(2)}`);
    if (seorak.reachable && typeof seorak.rateLimitHeadroomPct === 'number')
      detail.push(`${Math.round(seorak.rateLimitHeadroomPct)}% headroom`);
    tools.push({
      name: 'Seorak',
      detail: detail.join(' · '),
      tone: seorak.reachable ? 'ok' : 'muted',
    });
  }
  if (palate.discovered) {
    const checks = palate.designChecksCount ?? 0;
    tools.push({
      name: 'Palate',
      detail:
        checks > 0
          ? `${count(checks, 'design check', 'design checks')} recorded`
          : 'no design checks recorded',
      tone: 'muted',
    });
  }
  if (noru && (noru.discovered || noru.detected || noru.mcpConfigured)) {
    const captures = noru.visualCapturesCount ?? 0;
    tools.push({
      name: 'Noru',
      detail:
        captures > 0
          ? `${count(captures, 'capture', 'captures')} recorded`
          : 'no captures recorded',
      tone: captures > 0 ? 'ok' : 'muted',
    });
  }
  return tools;
}
