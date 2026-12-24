import type { LocalAlert } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { storageProjection, storeRefusalLine } from './status.ts';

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

describe('a store that takes no writes', () => {
  it('is said in words, not only as a number of alerts', () => {
    const alert = (deduplicationKey: string) =>
      ({ deduplicationKey, title: 'The disk is full', detail: 'Free some space.' }) as LocalAlert;
    const alerts = (active: LocalAlert[]) =>
      ({ contractVersion: 1, observedAt: '', active, recent: [] }) as const;
    expect(storeRefusalLine(alerts([alert('store-writes')]))).toBe(
      'The disk is full. Free some space.',
    );
    expect(storeRefusalLine(alerts([alert('database-size')]))).toBeUndefined();
  });
});
