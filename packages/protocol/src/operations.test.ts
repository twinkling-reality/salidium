import { expect, it } from 'vitest';
import { EffectiveOperationalConfigSchema } from './operations.ts';

const of = <T>(value: T) => ({ value, source: 'default' as const });
const answer = (more: object = {}) => ({
  contractVersion: 1,
  schemaVersion: 1,
  revision: 3,
  observedAt: '2027-01-01T00:00:00.000Z',
  restartRequired: [],
  values: {
    history: { days: of(7) },
    retention: { days: of('forever') },
    git: { enabled: of(true) },
    providers: { enabled: of(['claude-code', 'codex']) },
    explainer: { cadence: of('off'), backend: of('claude'), model: of(null) },
    health: { sampleIntervalSeconds: of(30), historyMinutes: of(60) },
    alerts: {
      queueAgeMinutes: of(10),
      queueGrowthFiles: of(100),
      databaseSizeBytes: of(5_368_709_120),
      cooldownMinutes: of(30),
      nativeNotifications: of(false),
    },
    ...more,
  },
});

it('the settings of a daemon from before an update can still be read', () => {
  const now = EffectiveOperationalConfigSchema.parse(answer());
  const before = answer({ ui: { operationsDetail: of('summary') } });
  expect(EffectiveOperationalConfigSchema.parse(before)).toEqual(now);
  expect(() => EffectiveOperationalConfigSchema.parse(answer({ other: 1 }))).toThrow();
});
