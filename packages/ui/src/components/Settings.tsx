import type {
  ExplainerBackend,
  ExplainerSettings,
  ExplainerUsage,
  OllamaModels,
  ProviderId,
} from '@salidium/protocol';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { activeExplanationCadence } from '../lib/explanationMode.ts';
import { knownAs } from '../lib/modelName.ts';
import { cleanModelLabel } from '../lib/sessionHygiene.ts';
import { useAppStore } from '../store/appStore.ts';
import { ToolsSection } from './IngestStorage.tsx';
import { Loading } from './Loading.tsx';
import { NAMES } from './names.ts';
import { asSentence, Choice, Into, Row, SET_BY_ENVIRONMENT, Select } from './panelParts.tsx';

const CADENCES = [
  { value: 'off', label: NAMES.off },
  { value: 'session', label: 'When Done' },
  { value: 'turn', label: 'Each Reply' },
] as const;

const CODEX_MODELS = ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'];

/** The session that is open behind Settings, as far as they speak of it. */
interface OpenSession {
  provider?: ProviderId;
  workModel?: string;
}

/** A program with one of its models. Without a model the program chooses. */
interface Way {
  backend: ExplainerBackend;
  model: string | null;
}
interface Named extends Way {
  name: string;
}
const keyOf = ({ backend, model }: Way) => `${backend} ${model ?? ''}`;

/** What is in force. The environment of the daemon can overrule what is stored. */
function wayOf(explainer: ExplainerSettings): Way {
  const { backend, model, backendLocked, modelLocked, activeBackend, activeModel } = explainer;
  return {
    backend: (backendLocked && activeBackend) || backend,
    model: modelLocked ? activeModel : model,
  };
}

/** Every program that can write explanations, with the models to choose from. */
function waysOf(
  explainer: ExplainerSettings,
  { provider, workModel }: OpenSession,
  installed: readonly string[],
): ReadonlyArray<{ label?: string; ways: Named[] }> {
  const now = wayOf(explainer);
  const coding = cleanModelLabel(workModel);
  const can = (one: 'claude' | 'codex') =>
    now.backend === one || explainer.availableBackends?.includes(one);
  /** The models of one program, each once, and always the one that is chosen. */
  const of = (backend: ExplainerBackend, models: ReadonlyArray<string | undefined>): Named[] =>
    Array.from(new Set([...models, ...(now.backend === backend ? [now.model] : [])]))
      .filter((model) => typeof model === 'string' && model !== '')
      .map((model) => ({ backend, model: model as string, name: knownAs(model as string) }));
  // It is known by its name only while no other model is chosen.
  const { claudeCode } = explainer.routes;
  const own = claudeCode.backend === 'claude' && !now.model ? claudeCode.model : null;
  return [
    { ways: [{ backend: 'auto', model: null, name: 'Same As Coding' }, ...of('auto', [])] },
    ...(can('claude')
      ? [
          {
            label: 'Claude',
            ways: [
              { backend: 'claude', model: null, name: own ? knownAs(own) : 'Claude Default' },
              ...of('claude', [provider === 'claude-code' ? coding : undefined]).filter(
                ({ model }) => model !== own,
              ),
            ] satisfies Named[],
          },
        ]
      : []),
    ...(can('codex')
      ? [
          {
            label: 'Codex',
            ways: [
              { backend: 'codex', model: null, name: 'Codex Default' },
              ...of('codex', [...CODEX_MODELS, provider === 'codex' ? coding : undefined]),
            ] satisfies Named[],
          },
        ]
      : []),
    {
      label: 'Ollama',
      // Its models are not asked for before it is chosen, and it has none of its own accord.
      ways: [
        {
          backend: 'ollama',
          model: null,
          name: now.backend === 'ollama' ? 'Choose A Model' : 'Local Model',
        },
        ...of('ollama', now.backend === 'ollama' ? installed : []),
      ],
    },
  ];
}

/** What keeps explanations from being written although they are switched on. */
function problemOf(explainer: ExplainerSettings, ollama: OllamaModels | undefined): string {
  if (explainer.envOff) return 'An environment variable turns explanations off.';
  if (explainer.cadence === 'off') return '';
  if (explainer.activeBackend !== 'ollama') {
    if (explainer.routes.claudeCode.backend || explainer.routes.codex.backend) return '';
    return explainer.backendLocked
      ? 'The program that an environment variable sets for explanations is not available.'
      : 'No program that can write explanations is installed on this computer.';
  }
  if (explainer.ollama?.refused) return `Ollama address refused: ${explainer.ollama.refused}.`;
  const endpoint = explainer.ollama?.endpoint ?? ollama?.endpoint;
  if (ollama?.state === 'unreachable')
    return `Ollama is not responding${endpoint ? ` at ${endpoint}` : ''}.`;
  if (ollama?.state === 'ready' && ollama.models.length === 0)
    return 'Ollama has no model installed. Salidium never downloads one.';
  return explainer.activeModel ? '' : 'No explanations are written until a model is chosen.';
}

/** What Ollama has installed. It is asked only while it is the chosen writer, and never kept. */
function useOllama(isChosen: boolean): OllamaModels | undefined {
  const api = useAppStore((state) => state.api);
  const [models, setModels] = useState<OllamaModels>();
  useEffect(() => {
    setModels(undefined);
    if (!api || !isChosen) return;
    let current = true;
    api
      .ollamaModels()
      .catch(
        (): OllamaModels => ({ state: 'unreachable', endpoint: null, models: [], reason: null }),
      )
      .then((answer) => current && setModels(answer));
    return () => {
      current = false;
    };
  }, [api, isChosen]);
  return models;
}

const OTHER = 'other';

/** The program and the model that write explanations: one of the known ones, or any other by its name. */
function ModelRow({
  explainer,
  session,
  ollama,
}: {
  explainer: ExplainerSettings;
  session: OpenSession;
  ollama?: OllamaModels;
}) {
  const set = useAppStore((state) => state.setExplainerSettings);
  const [isOther, setIsOther] = useState(false);
  const [draft, setDraft] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const { cadence, envOff, backendLocked, modelLocked } = explainer;
  const now = wayOf(explainer);
  const all = waysOf(explainer, session, ollama?.models ?? []);
  const isOff = envOff || cadence === 'off';
  const isLocked = backendLocked || modelLocked;
  useEffect(() => {
    if (isOther) field.current?.focus();
  }, [isOther]);
  // Where only the model is set elsewhere, another program can be chosen, and the model stays.
  const cannot = ({ backend, model }: Way) =>
    (backendLocked && backend !== now.backend) ||
    (modelLocked && model !== null && model !== now.model);
  const choose = (key: string) => {
    setIsOther(key === OTHER);
    if (key === OTHER) return;
    const way = all.flatMap(({ ways }) => ways).find((one) => keyOf(one) === key);
    if (!way || key === keyOf(now)) return;
    const change = {
      ...(way.backend === now.backend ? {} : { backend: way.backend }),
      ...(modelLocked ? {} : { model: way.model }),
    };
    if (Object.keys(change).length > 0) set(change);
  };
  const use = (event: FormEvent) => {
    event.preventDefault();
    const model = draft.trim();
    if (!model) return;
    set({ model });
    setIsOther(false);
    setDraft('');
  };
  const options = (ways: Named[]) =>
    ways.map((one) => (
      <option key={keyOf(one)} value={keyOf(one)} disabled={cannot(one)}>
        {one.name}
      </option>
    ));
  return (
    <>
      <Row name="Explanation Model" note={isLocked && !isOff && SET_BY_ENVIRONMENT}>
        <Select
          name="Explanation Model"
          value={isOther ? OTHER : keyOf(now)}
          disabled={isOff}
          choose={choose}
        >
          {all.map(({ label, ways }) =>
            label ? (
              <optgroup key={label} label={label}>
                {options(ways)}
              </optgroup>
            ) : (
              options(ways)
            ),
          )}
          {now.backend !== 'ollama' && !modelLocked && <option value={OTHER}>Other Model…</option>}
        </Select>
      </Row>
      {isOther && !isOff && (
        <form className="sp-set sp-form" onSubmit={use}>
          <label className="sp-set-name" htmlFor="explanation-model">
            Model Name
          </label>
          <div className="sp-set-acts">
            <input
              id="explanation-model"
              ref={field}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={now.backend === 'claude' ? 'claude-…' : 'gpt-…'}
              maxLength={120}
              autoComplete="off"
              spellCheck={false}
            />
            <button type="submit" className="sp-btn" disabled={!draft.trim()}>
              Use
            </button>
          </div>
        </form>
      )}
    </>
  );
}

/** The terms of the person's own that Salidium once explained in. They are only here to be deleted. */
export function SavedTerms() {
  const settings = useAppStore((state) => state.personalization);
  const load = useAppStore((state) => state.loadPersonalization);
  const remove = useAppStore((state) => state.deletePersonalization);
  const [said, setSaid] = useState<'deleted' | 'not deleted'>();
  const line = useRef<HTMLParagraphElement>(null);

  useEffect(() => load(), [load]);

  const isSaved = settings !== undefined && settings.revision !== 'none';
  if (!isSaved && !said) return null;
  return (
    <section aria-label="Saved Terms" className="sp-set">
      <p role="status" tabIndex={-1} ref={line} className="sp-set-name">
        {said === 'deleted'
          ? 'Saved terms deleted.'
          : said === 'not deleted'
            ? 'Not deleted. Try again.'
            : 'Your saved terms are no longer used.'}
      </p>
      {isSaved && (
        <button
          type="button"
          className="sp-btn"
          onClick={() => {
            // The press goes with the terms, so the keyboard goes to what is said about them.
            void remove().then(
              () => {
                setSaid('deleted');
                line.current?.focus();
              },
              () => setSaid('not deleted'),
            );
          }}
        >
          Delete Saved Terms
        </button>
      )}
    </section>
  );
}

/** When explanations are written, and by which model. */
export function ExplanationSettings({ first, ...session }: OpenSession & { first?: boolean }) {
  const api = useAppStore((state) => state.api);
  const explainer = useAppStore((state) => state.explainer);
  const explainerError = useAppStore((state) => state.explainerError);
  const load = useAppStore((state) => state.loadExplainer);
  const set = useAppStore((state) => state.setExplainerSettings);
  const ollama = useOllama(explainer?.activeBackend === 'ollama');

  useEffect(() => {
    if (api) load();
  }, [api, load]);

  if (!explainer)
    return (
      <Row name="Explanations">
        <Loading label="Loading model settings" />
      </Row>
    );
  const cadence = activeExplanationCadence(explainer) ?? 'off';
  const problem = problemOf(explainer, ollama);
  return (
    <>
      <Row name="Explanations">
        <Choice
          first={first}
          name="Explanations"
          value={cadence}
          options={CADENCES}
          disabled={explainer.envOff}
          choose={(value) => {
            if (value !== cadence) set({ cadence: value });
          }}
        />
      </Row>
      <ModelRow explainer={explainer} session={session} ollama={ollama} />
      <div className="sp-set-says">
        {explainerError && (
          <p role="alert">Could not save model settings. {asSentence(explainerError)}</p>
        )}
        <p role="status">{problem}</p>
      </div>
      <Row name="Usage">
        <Into name="Usage" to="usage">
          Tokens
        </Into>
      </Row>
      <SavedTerms />
    </>
  );
}

const TOKENS = [
  ['Input', 'inputTokens'],
  ['Output', 'outputTokens'],
  ['Cache Read', 'cacheReadTokens'],
  ['Cache Write', 'cacheWriteTokens'],
  ['Model Calls', 'messages'],
] as const satisfies ReadonlyArray<readonly [string, keyof ExplainerUsage]>;

/** How many tokens the open session and all explanations took, and what other tools here recorded. */
export function UsagePage({ session }: { session?: ExplainerUsage }) {
  const api = useAppStore((state) => state.api);
  const explainer = useAppStore((state) => state.explainer);
  const triad = useAppStore((state) => state.operations?.triad);
  const load = useAppStore((state) => state.loadExplainer);
  const isPreparing = explainer?.usageStatus === 'preparing';
  useEffect(() => {
    if (!api || !isPreparing) return;
    const timer = window.setInterval(() => load(), 2_000);
    return () => window.clearInterval(timer);
  }, [api, isPreparing, load]);
  const columns = [
    { name: 'This Session', usage: session },
    { name: 'Explanations', usage: isPreparing ? undefined : explainer?.usage },
  ].filter((one): one is { name: string; usage: ExplainerUsage } => one.usage !== undefined);
  return (
    <>
      {columns.length > 0 ? (
        <table className="sp-use">
          <thead>
            <tr>
              <td />
              {columns.map(({ name }) => (
                <th key={name} scope="col">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {TOKENS.map(([name, key]) => (
              <tr key={key}>
                <th scope="row">{name}</th>
                {columns.map((one) => (
                  <td key={one.name}>{one.usage[key].toLocaleString()}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        !isPreparing && <p className="sp-set-says">No tokens recorded yet.</p>
      )}
      {isPreparing && <Loading label="Preparing token history" block />}
      {triad && <ToolsSection triad={triad} />}
    </>
  );
}
