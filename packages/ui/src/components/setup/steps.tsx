import type { EffectiveOperationalConfig, ExplainerCadence } from '@salidium/protocol';
import type { ReactNode } from 'react';
import { CLI } from '../../lib/cli.ts';
import { activeExplanationCadence } from '../../lib/explanationMode.ts';
import { providerLabel } from '../../lib/providerLabel.ts';
import { type Theme, useAppStore } from '../../store/appStore.ts';
import type { SetupFacts } from '../../store/setupStore.ts';
import { NAMES } from '../names.ts';

export type AgentId = 'claude-code' | 'codex';
export type Kept = EffectiveOperationalConfig['values']['retention']['days']['value'];

/** What was chosen, or what is set while nobody chose yet. */
export interface Picks {
  look: Theme;
  agents: 'both' | AgentId | 'none';
  background: 'login' | 'hand';
  history: Kept;
  explain: ExplainerCadence;
}
export type StepId = keyof Picks;

export interface Option {
  value: Picks[StepId];
  label: string;
  say?: ReactNode;
  /** One thing about it that is worth a look, with its name over it. */
  fact?: readonly [name: string, value: ReactNode];
}
export interface Step {
  id: StepId;
  name: string;
  options: readonly Option[];
}

const DAY: Partial<Record<Kept, readonly [label: string, after: string]>> = {
  30: ['30 Days', '30 days'],
  90: ['90 Days', '90 days'],
  365: ['1 Year', 'a year'],
};

/** So that nobody reads more into an estimate than there is. */
function roughly(bytes: number): string {
  const mb = bytes / 1_000_000;
  if (mb >= 950) return `${Math.round(mb / 1000)} GB`;
  return mb >= 10 ? `${Math.round(mb / 10) * 10} MB` : `${Math.max(1, Math.round(mb))} MB`;
}

/** The agents that are on this computer and whose settings can be read. */
export function agentsOf({ choices, info }: SetupFacts): AgentId[] {
  const isBroken = (id: string) =>
    info.providers.find((one) => one.id === id)?.hookStatus === 'invalid';
  return choices.agents
    .filter(({ id, found }) => found && !isBroken(id))
    .map(({ id }) => id)
    .filter((id): id is AgentId => id === 'claude-code' || id === 'codex');
}

export const toldOf = (pick: Picks['agents'], agents: readonly AgentId[]): AgentId[] =>
  agents.filter((id) => pick === 'both' || pick === id);

const statusOf = ({ info }: SetupFacts, id: AgentId) =>
  info.providers.find((one) => one.id === id)?.hookStatus ?? 'not-configured';
/** It reports already, or was told to and something of that is missing. */
const isConnected = (facts: SetupFacts, id: AgentId) =>
  ['configured', 'partial'].includes(statusOf(facts, id));

/** What has to change in the settings of the agents for this choice. */
export function hooksFor(facts: SetupFacts, pick: Picks['agents']) {
  const agents = agentsOf(facts);
  const told = toldOf(pick, agents);
  return {
    told,
    add: told.filter((id) => statusOf(facts, id) !== 'configured'),
    remove: agents.filter((id) => !told.includes(id) && isConnected(facts, id)),
  };
}

const Files = ({ facts, of }: { facts: SetupFacts; of: readonly AgentId[] }) =>
  facts.choices.agents
    .filter(({ id }) => of.some((one) => one === id))
    .map(({ id, settingsPath }) => <code key={id}>{settingsPath}</code>);

function hooksFact(facts: SetupFacts, pick: Picks['agents']): Option['fact'] {
  const { told, add, remove } = hooksFor(facts, pick);
  if (add.length > 0) return ['Adds Hooks To', <Files key="files" facts={facts} of={add} />];
  if (remove.length > 0)
    return ['Removes Hooks From', <Files key="files" facts={facts} of={remove} />];
  if (told.length > 0) return ['Hooks In', <Files key="files" facts={facts} of={told} />];
  return ['Adds Hooks To', 'Nothing'];
}

function agentsStep(facts: SetupFacts): Step | undefined {
  const agents = agentsOf(facts);
  if (agents.length === 0) return undefined;
  const trust = facts.info.providers.find(({ id }) => id === 'codex')?.hookTrust;
  // Codex asks its owner once before it runs a hook.
  const allow = trust !== 'trusted' && trust !== 'managed' && (
    <>
      {' '}
      Type <code>/hooks</code> in Codex once to allow that.
    </>
  );
  const left = (id: AgentId) =>
    agents.length > 1 &&
    `${providerLabel(id === 'codex' ? 'claude-code' : 'codex')} is recorded too, but not when it asks for permission.`;
  const option = (value: Picks['agents'], label: string, say: ReactNode): Option => ({
    value,
    label,
    say,
    fact: hooksFact(facts, value),
  });
  const sees = agents.length > 1 ? 'they ask' : 'it asks';
  const isOne = agents.length === 1;
  return {
    id: 'agents',
    name: 'Agents',
    options: [
      ...(isOne
        ? []
        : [
            option(
              'both',
              'Connect Both',
              <>Salidium sees when they ask you for permission.{allow}</>,
            ),
          ]),
      ...agents.map((id) =>
        option(
          id,
          providerLabel(id),
          <>
            {left(id) || `Salidium sees when ${sees} you for permission.`}
            {id === 'codex' && allow}
          </>,
        ),
      ),
      option(
        'none',
        'Not Now',
        isOne
          ? 'It is recorded, but not when it asks for permission.'
          : 'They are recorded, but not when they ask for permission.',
      ),
    ],
  };
}

function backgroundStep({ choices: { login } }: SetupFacts): Step {
  const canStart = login.state !== 'unavailable' && !login.lacks;
  return {
    id: 'background',
    name: NAMES.background,
    options: [
      ...(canStart
        ? [
            {
              value: 'login',
              label: NAMES.startAtLogin,
              say: 'Salidium goes on recording when its window is closed. You find it in the menu bar.',
              fact: ['After A Restart', 'Starts by itself'],
            } satisfies Option,
          ]
        : []),
      {
        value: 'hand',
        label: 'Start By Hand',
        say: (
          <>
            Salidium goes on recording when its window is closed.
            {login.lacks && (
              <>
                {' '}
                To let it start at login, run <code>xcode-select --install</code> first.
              </>
            )}
          </>
        ),
        fact: [
          'After A Restart',
          <>
            Waits for <code>{CLI}</code>
          </>,
        ],
      },
    ],
  };
}

function historyStep({ config }: SetupFacts, perDay: number | null): Step | undefined {
  const { retention, alerts } = config.values;
  if (retention.days.source === 'environment') return undefined;
  const pace = (words: string) =>
    perDay === null ? undefined : (['At Your Pace', `About ${words}`] as const);
  const own = retention.days.value;
  const days = [30, 90, 365, ...(own === 'forever' || DAY[own] ? [] : [own])].sort((a, b) => a - b);
  return {
    id: 'history',
    name: 'History',
    options: [
      ...days.map((value): Option => {
        const [label, after] = DAY[value as Kept] ?? [`${value} Days`, `${value} days`];
        return {
          value: value as Kept,
          label,
          say: `A session is deleted after ${after} without activity. Pinned ones stay.`,
          fact: pace(roughly((perDay ?? 0) * value)),
        };
      }),
      {
        value: 'forever',
        label: 'Forever',
        say: `Nothing is deleted. Salidium warns you at ${roughly(alerts.databaseSizeBytes.value)}.`,
        fact: pace(`${roughly((perDay ?? 0) * 365)} each year`),
      },
    ],
  };
}

function explainStep({ explainer }: SetupFacts): Step | undefined {
  // The environment of the daemon holds them off.
  if (explainer.envOff) return undefined;
  const { activeBackend, routes } = explainer;
  const isLocal = activeBackend === 'ollama';
  const hasWriter = isLocal || routes.claudeCode.backend !== null || routes.codex.backend !== null;
  const say = !hasWriter
    ? 'They are written once Claude Code or Codex is installed on this computer.'
    : isLocal
      ? 'A model on this computer also explains why and how.'
      : 'Your agent also explains why and how. It counts toward your usage.';
  return {
    id: 'explain',
    name: 'Explanations',
    options: [
      {
        value: 'off',
        label: NAMES.off,
        say: 'You read what your agent wrote.',
        fact: ['Model Calls', 'None'],
      },
      {
        value: 'session',
        label: 'When Done',
        say,
        fact: ['Model Calls', 'One when a session ends'],
      },
      { value: 'turn', label: 'Each Reply', say, fact: ['Model Calls', 'One after each reply'] },
    ],
  };
}

const LOOK: Step = {
  id: 'look',
  name: 'Look',
  options: [
    { value: 'light', label: 'Light' },
    { value: 'system', label: 'System' },
    { value: 'dark', label: 'Dark' },
  ],
};

/** What can be chosen on this computer. A step without a choice is left out. */
export const stepsOf = (facts: SetupFacts, perDay: number | null): Step[] =>
  [
    LOOK,
    agentsStep(facts),
    backgroundStep(facts),
    historyStep(facts, perDay),
    explainStep(facts),
  ].filter((step) => step !== undefined);

/** What is chosen when it opens: for a new one what we advise, and later what is set. */
export function picksOf(facts: SetupFacts): Picks {
  const { choices, config, explainer, isFirst } = facts;
  const agents = agentsOf(facts);
  const told = isFirst ? agents : agents.filter((id) => isConnected(facts, id));
  const canStart = choices.login.state !== 'unavailable' && !choices.login.lacks;
  return {
    look: useAppStore.getState().theme,
    agents: told.length > 1 ? 'both' : (told[0] ?? 'none'),
    background: choices.login.state === 'on' || (isFirst && canStart) ? 'login' : 'hand',
    history: config.values.retention.days.value,
    explain: activeExplanationCadence(explainer) ?? 'off',
  };
}
