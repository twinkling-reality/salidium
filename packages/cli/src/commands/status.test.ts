import type { LocalAlert } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { storageProjection, storeAlertLines } from './status.ts';

const growth = (minutes: number) => ({
  value: 5_000_000,
  unit: 'bytes/minute' as const,
  sampleWindowSeconds: minutes * 60,
  samples: 10,
  basis: 'derived' as const,
});

describe('the outlook of the store', () => {
  it('makes no day out of the first minutes, in which Salidium reads what was there before', () => {
    expect(storageProjection(9_900_000, growth(2), 5_000_000_000)).not.toMatch(/a day/);
    expect(storageProjection(9_900_000, growth(60), 5_000_000_000)).toMatch(/a day at this rate/);
  });
});

describe('what the alerts say about the store', () => {
  it('is said in words, not only as a number of alerts', () => {
    const alert = (deduplicationKey: string, kind: LocalAlert['kind'], title: string) =>
      ({ deduplicationKey, kind, title, detail: 'What to do.' }) as LocalAlert;
    const active = [
      alert('store-writes', 'daemon-health', 'The disk is full'),
      alert('database-size', 'database-size', 'It is large'),
      alert('daemon-health', 'daemon-health', 'Something else'),
    ];
    expect(storeAlertLines({ contractVersion: 1, observedAt: '', active, recent: [] })).toEqual([
      'The disk is full. What to do.',
      'It is large. What to do.',
    ]);
  });
});
