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

  it('leaves out a tool that was found and has nothing to tell', () => {
    const found = { discovered: true, mcpConfigured: true };
    expect(connectedTools(triad({ palate: found, noru: found }))).toEqual([]);
    expect(connectedTools(triad({ seorak: { discovered: true, reachable: true } }))).toEqual([]);
    const away = { discovered: true, reachable: false, totalCostUsd: 12.5 };
    expect(connectedTools(triad({ seorak: away }))).toEqual([]);
  });

  it('says in plain words what the others recorded, and never that a design check passed', () => {
    const seorak = { discovered: true, reachable: true, totalCostUsd: 12.5 };
    expect(
      connectedTools(
        triad({
          seorak: { ...seorak, rateLimitHeadroomPct: 40.2 },
          palate: { discovered: true, designChecksCount: 1 },
          noru: { mcpConfigured: true, visualCapturesCount: 2 },
        }),
      ),
    ).toEqual([
      { name: 'Seorak', detail: '$12.50 spent · 40% of the usage limit left', tone: 'ok' },
      { name: 'Palate', detail: '1 design check recorded', tone: 'muted' },
      { name: 'Noru', detail: '2 screen captures recorded', tone: 'ok' },
    ]);
  });
});
