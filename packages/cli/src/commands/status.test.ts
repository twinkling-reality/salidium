import type { LocalAlert } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { alertLines, optimizationPreviewLine, storageProjection } from './status.ts';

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

describe('the check before the store is optimized', () => {
  it('names sizes a person can read', () => {
    const preview = { beforeBytes: 4_148_760, requiredFreeBytes: 541_019_672 };
    expect(
      optimizationPreviewLine({ ...preview, queue: { totalFiles: 0 }, canRun: true, blockers: [] }),
    ).toBe(
      'Optimization preview: the store has 4.1 MB, the work needs about 541.0 MB of free disk, and 0 files wait to be read. Ready.',
    );
  });
});

describe('the alerts', () => {
  it('are said in words, each with the command that puts it aside', () => {
    const alert = (id: string, state: LocalAlert['state'], title: string) =>
      ({ id, state, title, detail: 'What to do.' }) as LocalAlert;
    const lines = (...active: LocalAlert[]) =>
      alertLines({ contractVersion: 1, observedAt: '', active, recent: [] });
    expect(lines()).toEqual(['Alerts: none']);
    expect(
      lines(
        alert('c047', 'active', 'The disk is full'),
        alert('d158', 'acknowledged', 'It is large'),
      ),
    ).toEqual([
      'Alerts: 2 active',
      '  The disk is full. What to do.',
      '    Put it aside until it is over: npx salidium maintenance acknowledge c047',
      '  It is large. What to do. (acknowledged)',
    ]);
  });
});
