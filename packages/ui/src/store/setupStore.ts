import type {
  DaemonInfo,
  EffectiveOperationalConfig,
  ExplainerSettings,
  SetupChoices,
} from '@salidium/protocol';
import type { ComponentType } from 'react';
import { create } from 'zustand';
import type { ApiClient } from '../api/client.ts';
import { storageGet, storageSet } from './storagePreferences.ts';

/** That it was gone through once, so that the page does not wait for the answer any more. */
const SETUP_KEY = 'salidium.setup';
/** So long nothing is drawn while it is not known, or the page would stand there for a moment first. */
const WAIT_MS = 700;

/** How everything is set when the setup opens. It starts from there. */
export interface SetupFacts {
  /** It came up by itself, so it begins with what we advise. */
  isFirst: boolean;
  choices: SetupChoices;
  config: EffectiveOperationalConfig;
  explainer: ExplainerSettings;
  info: DaemonInfo;
}

interface SetupState {
  /** It is known whether the setup comes first. */
  isKnown: boolean;
  open: { View: ComponentType<{ facts: SetupFacts }>; facts: SetupFacts } | undefined;
}

export const useSetup = create<SetupState>(() => ({
  isKnown: storageGet(SETUP_KEY) === '1',
  open: undefined,
}));

/** Opens it with what is set now. It is a part of its own, since most days nobody needs it. */
export async function openSetup(api: ApiClient, isFirst = false): Promise<void> {
  const [{ Setup }, choices, { config }, explainer, info] = await Promise.all([
    import('../components/setup/Setup.tsx'),
    api.setupChoices(),
    api.operations(),
    api.explainerSettings(),
    api.info(),
  ]);
  const facts = { isFirst, choices, config, explainer, info };
  useSetup.setState({ isKnown: true, open: { View: Setup, facts } });
}

export function closeSetup(): void {
  useSetup.setState({ open: undefined });
}

/** That nobody has to see it again, here and in every other browser. */
export async function finishSetup(api: ApiClient): Promise<void> {
  storageSet(SETUP_KEY, '1');
  await api.finishSetup();
}

/** Looks whether it has to come up. A daemon that does not answer has other worries. */
export async function lookForSetup(api: ApiClient): Promise<void> {
  const timer = setTimeout(() => useSetup.setState({ isKnown: true }), WAIT_MS);
  try {
    if (await api.setupIsPending()) await openSetup(api, true);
    else storageSet(SETUP_KEY, '1');
  } catch {
    // The page comes without it, and the next one asks again.
  } finally {
    clearTimeout(timer);
    useSetup.setState({ isKnown: true });
  }
}
