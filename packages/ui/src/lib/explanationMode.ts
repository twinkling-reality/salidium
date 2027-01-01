import type { ExplainerCadence, ExplainerSettings } from '@salidium/protocol';

export function activeExplanationCadence(
  settings: Pick<ExplainerSettings, 'cadence' | 'envOff'> | undefined,
): ExplainerCadence | undefined {
  if (!settings) return undefined;
  return settings.envOff ? 'off' : settings.cadence;
}
