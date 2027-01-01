import { providerLabel } from '../../lib/providerLabel.ts';
import { useAppStore } from '../../store/appStore.ts';
import type { SetupFacts } from '../../store/setupStore.ts';
import { hooksFor, type Picks } from './steps.tsx';

/** One after the other, because the program makes one change at a time. */
async function change(what: () => Promise<unknown>, problem: string): Promise<string | undefined> {
  try {
    // What an earlier change left there says nothing about this one.
    useAppStore.setState({ operationsActionError: undefined });
    await what();
    return useAppStore.getState().operationsActionError && problem;
  } catch {
    return problem;
  }
}

/**
 * Does what was chosen, where it is not so already, and answers with what did not work. The start at
 * login comes last: its program may have to be built first, which takes seconds.
 */
export async function apply(facts: SetupFacts, picks: Picks): Promise<string[]> {
  const { api, operations, connectHooks, disconnectHooks, setOperationalConfig } =
    useAppStore.getState();
  if (!api) return ['Salidium is not connected, so nothing was changed.'];
  const { add, remove } = hooksFor(facts, picks.agents);
  const { choices, explainer } = facts;
  // It may have been shortened on the way, when sessions had to go for it.
  const config = operations?.config ?? facts.config;
  const login = picks.background === 'login';
  const problems = [
    ...(await inTurn(add, (id) =>
      change(() => connectHooks(id), `${providerLabel(id)} could not be connected.`),
    )),
    ...(await inTurn(remove, (id) =>
      change(() => disconnectHooks(id), `${providerLabel(id)} could not be disconnected.`),
    )),
    picks.history !== config.values.retention.days.value &&
      (await change(
        () => setOperationalConfig({ retention: { days: picks.history } }),
        'How long sessions are kept could not be saved.',
      )),
    !explainer.envOff &&
      picks.explain !== explainer.cadence &&
      (await change(
        async () =>
          useAppStore.setState({
            explainer: await api.setExplainerSettings({ cadence: picks.explain }),
          }),
        'The choice for explanations could not be saved.',
      )),
    choices.login.state !== 'unavailable' &&
      login !== (choices.login.state === 'on') &&
      (await change(
        () => api.setLoginStart(login),
        login ? 'Salidium could not be set to start at login.' : 'Salidium still starts at login.',
      )),
  ];
  return problems.filter((one) => typeof one === 'string');
}

async function inTurn<T, R>(all: readonly T[], act: (one: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (const one of all) done.push(await act(one));
  return done;
}
