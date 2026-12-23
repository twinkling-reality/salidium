import { type TriadStatus, TriadStatusSchema } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { connectedTools } from './connectedTools.ts';

/** Read through the schema, so a field the daemon does not send cannot be tested here. */
const triad = (over: { seorak?: object; palate?: object; noru?: object } = {}): TriadStatus =>
  TriadStatusSchema.parse({
    seorak: { discovered: false, reachable: false, ...over.seorak },
    palate: { discovered: false, mcpConfigured: false, ...over.palate },
    noru: { discovered: false, mcpConfigured: false, ...over.noru },
  });

describe('connectedTools', () => {
  it('lists nothing when nothing was found', () => {
    expect(connectedTools(undefined)).toEqual([]);
    expect(connectedTools(triad())).toEqual([]);
  });

  it('never says a design check passed', () => {
    const found = { discovered: true, mcpConfigured: true };
    expect(connectedTools(triad({ palate: { ...found, designChecksCount: 0 } }))).toEqual([
      { name: 'Palate', detail: 'no design checks recorded', tone: 'muted' },
    ]);
    expect(connectedTools(triad({ palate: { ...found, designChecksCount: 1 } }))).toEqual([
      { name: 'Palate', detail: '1 design check recorded', tone: 'muted' },
    ]);
  });

  it('shows the cost and headroom Seorak reported, and only while it answers', () => {
    const seorak = { discovered: true, totalCostUsd: 12.5, rateLimitHeadroomPct: 40.2 };
    expect(connectedTools(triad({ seorak: { ...seorak, reachable: true } }))).toEqual([
      { name: 'Seorak', detail: 'online · $12.50 · 40% headroom', tone: 'ok' },
    ]);
    expect(connectedTools(triad({ seorak: { ...seorak, reachable: false } }))).toEqual([
      { name: 'Seorak', detail: 'offline', tone: 'muted' },
    ]);
  });

  it('does not call Noru connected because it is installed', () => {
    expect(connectedTools(triad({ noru: { discovered: true } }))).toEqual([
      { name: 'Noru', detail: 'no captures recorded', tone: 'muted' },
    ]);
    const used = triad({ noru: { mcpConfigured: true, visualCapturesCount: 2 } });
    expect(connectedTools(used)).toEqual([
      { name: 'Noru', detail: '2 captures recorded', tone: 'ok' },
    ]);
  });
});
