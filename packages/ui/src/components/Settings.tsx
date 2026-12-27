import type {
  ExplainerBackend,
  ExplainerRoute,
  ExplainerSettings,
  ExplainerUsage,
  OllamaModels,
  ProviderId,
} from '@salidium/protocol';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { activeExplanationCadence, EXPLANATION_MODE_COPY } from '../lib/explanationMode.ts';
import { isAutomaticModel, modelName } from '../lib/modelName.ts';
import { cleanModelLabel } from '../lib/sessionHygiene.ts';
import { useAppStore } from '../store/appStore.ts';
import { Loading } from './Loading.tsx';
import { asSentence, Choice, Pair, Pairs, SET_BY_ENVIRONMENT, Section } from './panelParts.tsx';
import { Fold } from './session/parts.tsx';

const CADENCES = (['off', 'session', 'turn'] as const).map((value) => ({
  value,
  label: EXPLANATION_MODE_COPY[value].label,
}));

const BACKENDS: ReadonlyArray<{ value: ExplainerBackend; label: string }> = [
  { value: 'auto', label: 'Same as coding' },
  { value: 'claude', label: 'Claude' },
  { value: 'codex', label: 'Codex' },
  // Not "Local only", which means no model call at all. This one is a call that stays here.
  { value: 'ollama', label: 'Local model' },
];

const NAMES = { claude: 'Claude Code', codex: 'Codex', ollama: 'Ollama' } as const;

interface Model {
  /** null leaves the choice to the agent. */
  value: string | null;
  name: string;
  note: string;
}

const CODEX_MODELS: readonly Model[] = [
  { value: 'gpt-5.6-sol', name: 'gpt-5.6-sol', note: 'Highest capability' },
  { value: 'gpt-5.6-terra', name: 'gpt-5.6-terra', note: 'Balanced' },
  { value: 'gpt-5.6-luna', name: 'gpt-5.6-luna', note: 'Lightweight' },
];

/** The session that is open beside Settings, as far as Models speak of it. */
interface OpenSession {
  provider?: ProviderId;
  workModel?: string;
  sessionUsage?: ExplainerUsage;
  generatedModel?: string;
}

/** Who writes the summaries of this session, or those of every session when none is open. */
function routeOf(
  { routes, backend }: ExplainerSettings,
  provider: ProviderId | undefined,
): { route?: ExplainerRoute; writer: ExplainerRoute['backend'] } {
  const own =
    provider === 'codex'
      ? routes.codex
      : provider === 'claude-code'
        ? routes.claudeCode
        : undefined;
  const writer = own?.backend ?? (backend === 'auto' ? null : backend);
  const route =
    own ?? (writer === 'claude' ? routes.claudeCode : writer === 'codex' ? routes.codex : own);
  return { route, writer };
}

/** The models to choose from, each once. */
function modelsFor(
  { model }: ExplainerSettings,
  { route, writer }: ReturnType<typeof routeOf>,
  { provider, workModel }: OpenSession,
  installed: readonly string[],
): Model[] {
  // Ollama has no default, and a name that is not installed would only fail. Salidium loads none.
  if (writer === 'ollama')
    return installed.map((name) => ({ value: name, name, note: 'Installed in Ollama' }));
  const coding = cleanModelLabel(workModel);
  const works =
    (provider === 'codex' && writer === 'codex') ||
    (provider === 'claude-code' && writer === 'claude');
  const all: Model[] = [
    writer === 'claude' && !model && route?.model
      ? { value: null, name: route.model, note: 'Salidium default' }
      : {
          value: null,
          name: 'Automatic',
          note: writer ? `${NAMES[writer]} chooses` : 'Uses the coding agent',
        },
    ...(coding && works ? [{ value: coding, name: coding, note: 'Current coding model' }] : []),
    ...(writer === 'codex' ? CODEX_MODELS : []),
    ...(model ? [{ value: model, name: model, note: 'Current selection' }] : []),
  ];
  return all.filter((one, at) => all.findIndex(({ value }) => value === one.value) === at);
}

/** What keeps the summaries from being written although they are switched on. */
function problemOf(explainer: ExplainerSettings, ollama: OllamaModels | undefined): string {
  if (explainer.envOff) return 'Summaries are disabled by an environment variable.';
  if (explainer.cadence === 'off') return '';
  if (explainer.activeBackend !== 'ollama') {
    if (explainer.routes.claudeCode.backend || explainer.routes.codex.backend) return '';
    return explainer.backendLocked
      ? 'The summary provider that an environment variable sets is not available.'
      : 'No summary provider is installed on this machine.';
  }
  if (explainer.ollama?.refused) return `Ollama address refused: ${explainer.ollama.refused}.`;
  const endpoint = explainer.ollama?.endpoint ?? ollama?.endpoint;
  if (ollama?.state === 'unreachable')
    return `Ollama is not responding${endpoint ? ` at ${endpoint}` : ''}.`;
  if (ollama?.state === 'ready' && ollama.models.length === 0)
    return 'No Ollama models are installed yet. Salidium never downloads models automatically.';
  return explainer.activeModel ? '' : 'Choose an installed Ollama model to enable local summaries.';
}

/** Which models work, and which ones write the summaries. */
function Models({ explainer, session }: { explainer: ExplainerSettings; session: OpenSession }) {
  const { routes } = explainer;
  const none = (
    <Pair name="Summaries" note="No model calls">
      Local only
    </Pair>
  );
  const isOn = activeExplanationCadence(explainer) !== 'off';
  if (!session.provider) {
    if (!isOn) return none;
    if (explainer.activeBackend === 'ollama')
      return (
        <Pair name="Local model" note="Ollama on this machine">
          {routes.claudeCode.model ?? 'Unavailable'}
        </Pair>
      );
    return (
      <>
        <Pair name="Claude">{routes.claudeCode.model ?? 'Unavailable'}</Pair>
        <Pair name="Codex">{modelName(routes.codex.model)}</Pair>
      </>
    );
  }
  const { route } = routeOf(explainer, session.provider);
  const next = cleanModelLabel(route?.model);
  const written = cleanModelLabel(session.generatedModel);
  const shown = written ?? next;
  return (
    <>
      <Pair name="Coding">{cleanModelLabel(session.workModel) ?? 'Not reported'}</Pair>
      {isOn ? (
        <Pair
          name="Summaries"
          note={
            route?.backend === 'ollama'
              ? 'Ollama on this machine'
              : isAutomaticModel(shown) &&
                `${route?.backend ? NAMES[route.backend] : 'The agent'} chooses the model`
          }
        >
          {modelName(shown)}
        </Pair>
      ) : (
        none
      )}
      {isOn && written && next && written !== next && <Pair name="Next">{modelName(next)}</Pair>}
    </>
  );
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

/** The model that writes the summaries: one of the known ones, or any other by its name. */
function ModelChoice({
  explainer,
  models,
  writer,
}: {
  explainer: ExplainerSettings;
  models: readonly Model[];
  writer: ExplainerRoute['backend'];
}) {
  const set = useAppStore((state) => state.setExplainerSettings);
  const [draft, setDraft] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const isLocked = explainer.modelLocked;
  const use = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const model = draft.trim();
    if (!model || isLocked) return;
    set({ model });
    const fold = event.currentTarget.closest('details');
    if (fold) fold.open = false;
    fold?.querySelector('summary')?.focus();
  };
  return (
    <Fold summary={explainer.model ? 'Change the model' : 'Choose a model'}>
      {isLocked && <p className="sp-note">{SET_BY_ENVIRONMENT}</p>}
      <ul className="sp-picks" aria-label="Models for the summaries">
        {models.map((one) => {
          const isChosen = one.value === (explainer.model ?? null);
          return (
            <li key={one.value ?? 'automatic'}>
              <button
                type="button"
                aria-pressed={isChosen}
                disabled={isLocked}
                onClick={() => set({ model: one.value })}
              >
                <span>
                  {one.name} <small>{one.note}</small>
                </span>
                {isChosen && <i aria-hidden="true">✓</i>}
              </button>
            </li>
          );
        })}
      </ul>
      {writer !== 'ollama' && !isLocked && (
        <Fold
          summary="Other model"
          onOpen={() => {
            setDraft(explainer.model ?? '');
            field.current?.focus();
          }}
        >
          <form className="sp-form" onSubmit={use}>
            <label>
              Model name
              <input
                ref={field}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={writer === 'claude' ? 'claude-…' : 'gpt-…'}
                maxLength={120}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button type="submit" className="sp-btn" disabled={!draft.trim()}>
              Use
            </button>
          </form>
        </Fold>
      )}
    </Fold>
  );
}

/** How many tokens the answers took. */
function Usage({
  title,
  usage,
  preparing = false,
}: {
  title: string;
  usage?: ExplainerUsage;
  preparing?: boolean;
}) {
  const tokens = (count: number) => `${count.toLocaleString()} tokens`;
  return (
    <>
      <h4>{title}</h4>
      {usage && !preparing ? (
        <Pairs>
          <Pair name="Responses">{usage.messages.toLocaleString()}</Pair>
          <Pair name="Input">{tokens(usage.inputTokens)}</Pair>
          <Pair name="Output">{tokens(usage.outputTokens)}</Pair>
          <Pair name="Cache read">{tokens(usage.cacheReadTokens)}</Pair>
          <Pair name="Cache write">{tokens(usage.cacheWriteTokens)}</Pair>
        </Pairs>
      ) : (
        <p className="sp-note">
          {preparing ? <Loading label="Preparing token history" /> : 'No token data yet'}
        </p>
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
    <section aria-label="Saved terms">
      <p role="status" tabIndex={-1} ref={line}>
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
          Delete saved terms
        </button>
      )}
    </section>
  );
}

/** Who writes the summaries of a session and when, and what they and the session cost in tokens. */
export function ExplanationSettings(session: OpenSession) {
  const api = useAppStore((state) => state.api);
  const explainer = useAppStore((state) => state.explainer);
  const explainerError = useAppStore((state) => state.explainerError);
  const load = useAppStore((state) => state.loadExplainer);
  const set = useAppStore((state) => state.setExplainerSettings);
  const isLocal = explainer?.activeBackend === 'ollama';
  const isPreparing = explainer?.usageStatus === 'preparing';
  const ollama = useOllama(isLocal);

  useEffect(() => {
    if (api) load();
  }, [api, load]);
  useEffect(() => {
    if (!api || !isPreparing) return;
    const timer = window.setInterval(() => load(), 2_000);
    return () => window.clearInterval(timer);
  }, [api, isPreparing, load]);

  if (!explainer) return <Loading label="Loading model settings" block />;

  const cadence = activeExplanationCadence(explainer) ?? 'off';
  const isOn = cadence !== 'off';
  const endpoint = explainer.ollama?.endpoint ?? ollama?.endpoint;
  const way = routeOf(explainer, session.provider);
  return (
    <>
      <Section title="Models">
        <Pairs>
          <Models explainer={explainer} session={session} />
        </Pairs>
      </Section>
      <Section title="Explanation">
        {explainerError && (
          <p role="alert">Could not save model settings. {asSentence(explainerError)}</p>
        )}
        <p role="status">{problemOf(explainer, ollama)}</p>
        <h4>Session summaries</h4>
        <Choice
          name="Session summaries"
          value={explainer.cadence}
          options={CADENCES}
          choose={(value) => set({ cadence: value })}
        />
        <p className="sp-note">{EXPLANATION_MODE_COPY[cadence].detail}.</p>
        {isOn && (
          <>
            <h4>Summary provider</h4>
            <Choice
              name="Summary provider"
              value={explainer.backend}
              options={BACKENDS}
              disabled={explainer.backendLocked}
              choose={(backend) => {
                if (backend !== explainer.backend) set({ backend, model: null });
              }}
            />
            {explainer.backendLocked && <p className="sp-note">{SET_BY_ENVIRONMENT}</p>}
            {isLocal && (
              <p className="sp-note">
                Runs locally through Ollama{endpoint ? ` (${endpoint})` : ''}. Nothing leaves this
                machine.
              </p>
            )}
            <ModelChoice
              explainer={explainer}
              writer={way.writer}
              models={modelsFor(explainer, way, session, ollama?.models ?? [])}
            />
          </>
        )}
      </Section>
      <SavedTerms />
      <Section title="Usage">
        {session.provider && <Usage title="Session" usage={session.sessionUsage} />}
        <Usage title="Explanations, all runs" usage={explainer.usage} preparing={isPreparing} />
      </Section>
    </>
  );
}
