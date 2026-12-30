/** A request can only narrow what is stored for the repository that it comes from. */
import { describe, expect, it } from 'vitest';
import {
  clientZoneOf,
  narrowPolicy,
  resolveAllowedRecallZones,
  type StoredPolicy,
  suggestClient,
  type TrustZone,
} from './trust-zones.ts';

const stored = (trustZone: TrustZone | null, over: Partial<StoredPolicy> = {}): StoredPolicy => ({
  trustZone,
  ndaLock: false,
  allowPersonalRecall: false,
  ...over,
});
const zones = (from: StoredPolicy, request: Parameters<typeof narrowPolicy>[1] = {}) =>
  resolveAllowedRecallZones(narrowPolicy(from, request)).allowedZones;

describe('narrowPolicy', () => {
  it('another zone in the request leaves what the two have in common', () => {
    const quokka = stored('client:quokka');
    expect(zones(quokka)).toEqual(['client:quokka', 'oss-reference']);
    expect(zones(quokka, { trustZone: 'client:quokka' })).toEqual([
      'client:quokka',
      'oss-reference',
    ]);
    expect(zones(quokka, { trustZone: 'client:zebra' })).toEqual(['oss-reference']);
    expect(zones(quokka, { trustZone: 'oss-reference' })).toEqual(['oss-reference']);
  });

  it('personal needs a stored yes and a request for it', () => {
    const ask = { allowPersonal: true };
    expect(zones(stored('personal'))).toEqual(['oss-reference']);
    expect(zones(stored('personal'), ask)).toEqual(['oss-reference', 'personal']);
    expect(zones(stored('client:quokka'), ask)).toEqual(['client:quokka', 'oss-reference']);
    expect(zones(stored('client:quokka', { allowPersonalRecall: true }), ask)).toContain(
      'personal',
    );
    expect(zones(stored(null), { ...ask, trustZone: 'personal' })).toEqual(['oss-reference']);
  });

  it('a lock cannot be taken off, and can be asked for', () => {
    expect(zones(stored('personal', { ndaLock: true }), { ndaLock: false })).toEqual([]);
    expect(zones(stored('personal'), { ndaLock: true })).toEqual([]);
    expect(zones(stored('personal'), { audit: true })).toEqual([]);
  });
});

describe('the name of a client', () => {
  it('becomes a zone, and only capitals and spaces make no difference', () => {
    expect(clientZoneOf(' Quokka  Ltd ')).toBe('client:quokka-ltd');
    expect(clientZoneOf('acme_2')).toBe('client:acme_2');
    // Were a letter left out, C and C++ would be one client.
    for (const name of ['', ' ', 'C++', 'Müller', 'a/b', 'client:acme', '-a', 'x'.repeat(64)]) {
      expect(clientZoneOf(name)).toBeNull();
    }
  });

  it('is suggested from the folder, and never one that is in use', () => {
    const suggest = (path: string, ...inUse: string[]) => suggestClient(path, new Set(inUse));
    expect(suggest('/work/Quokka Ltd')).toBe('quokka-ltd');
    expect(suggest('/quokka/web', 'client:web')).toBe('quokka-web');
    expect(suggest('/quokka/web', 'client:web', 'client:quokka-web')).toBe('web-2');
    // What the Explorer gave to every client until now is nobody's name.
    expect(suggest('/work/default')).toBe('work-default');
    for (const path of ['/work/会社', '/', `/work/${'long '.repeat(40)}`, '/work/--a--']) {
      expect(clientZoneOf(suggest(path))).toBe(`client:${suggest(path)}`);
    }
  });
});
