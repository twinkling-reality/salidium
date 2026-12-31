import { type FormEvent, useEffect, useId, useState } from 'react';
import type {
  CatalogRepoDto,
  CompareResponseDto,
  ExplorerClient,
  ExplorerRepoSummary,
} from '../../api/explorerClient.ts';
import { type OpenCode, Row, Trouble } from './parts.tsx';

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** Two projects beside each other, theme by theme. Which ones may be seen is decided by their zones. */
export function Compare({
  client,
  repo,
  openCode,
  tell,
}: {
  client: ExplorerClient;
  repo: ExplorerRepoSummary;
  openCode: OpenCode;
  tell: (text: string) => void;
}) {
  const own = useId();
  const { repoId } = repo;
  const [others, setOthers] = useState<CatalogRepoDto[]>();
  const [chosen, setChosen] = useState('');
  const [topic, setTopic] = useState('');
  const [isWide, setIsWide] = useState(repo.allowPersonalRecall);
  const [isLockedHere, setIsLockedHere] = useState(false);
  // The lock of the repository cannot be taken off for one comparison.
  const ndaLock = isLockedHere || repo.ndaLock;
  const [answer, setAnswer] = useState<CompareResponseDto>();
  const [error, setError] = useState<string>();
  const [isRunning, setIsRunning] = useState(false);
  const [round, setRound] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a press asks again.
  useEffect(() => {
    let isLate = false;
    setError(undefined);
    client.listCatalogRepos({ repoId, allowPersonal: isWide, ndaLock }).then(
      ({ repos }) => {
        if (isLate) return;
        setOthers(repos);
        setChosen((was) =>
          repos.some((one) => one.catalogId === was) ? was : (repos[0]?.catalogId ?? ''),
        );
      },
      (cause) => {
        if (!isLate)
          setError(cause instanceof Error ? cause.message : 'The projects could not be loaded.');
      },
    );
    return () => {
      isLate = true;
    };
  }, [client, repoId, isWide, ndaLock, round]);

  const compare = async (event: FormEvent) => {
    event.preventDefault();
    if (!chosen || isRunning) return;
    setIsRunning(true);
    setError(undefined);
    setAnswer(undefined);
    try {
      const now = await client.compareRepos({
        repoId,
        referenceCatalogId: chosen,
        ...(topic.trim() ? { topic: topic.trim() } : {}),
        allowPersonal: isWide,
        ndaLock,
      });
      setAnswer(now);
      tell(`Compared with ${now.reference.displayName}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The comparison was refused.');
    } finally {
      setIsRunning(false);
    }
  };
  const none = others?.length === 0;
  return (
    <div className="ex-list" data-testid="explorer-compare-panel">
      <h2 className="sr-only">Compare</h2>
      <form className="ex-add ex-compare" onSubmit={compare}>
        <label htmlFor={`${own}-with`}>Compare With</label>
        <select
          id={`${own}-with`}
          className="ex-field"
          value={chosen}
          data-testid="compare-ref-select"
          onChange={(event) => setChosen(event.target.value)}
        >
          {none && <option value="">No other project may be seen from here</option>}
          {others?.map(({ catalogId, displayName, trustZone }) => (
            <option key={catalogId} value={catalogId}>
              {displayName} ({trustZone})
            </option>
          ))}
        </select>
        <label htmlFor={`${own}-topic`}>Theme</label>
        <input
          id={`${own}-topic`}
          type="text"
          className="ex-field"
          value={topic}
          placeholder="All"
          onChange={(event) => setTopic(event.target.value)}
        />
        <label className="ex-check">
          <input
            type="checkbox"
            checked={isWide}
            onChange={(event) => setIsWide(event.target.checked)}
          />
          Personal Projects Too
        </label>
        <label className="ex-check">
          <input
            type="checkbox"
            checked={ndaLock}
            disabled={repo.ndaLock}
            data-testid="compare-nda-toggle"
            onChange={(event) => setIsLockedHere(event.target.checked)}
          />
          NDA Lock
        </label>
        <button
          type="submit"
          className="sp-act"
          data-testid="compare-run-btn"
          aria-disabled={isRunning || !chosen || undefined}
        >
          Compare
        </button>
      </form>
      {error && (
        <div data-testid="compare-error-banner">
          <Trouble text={error} again={() => setRound((n) => n + 1)} />
        </div>
      )}
      {answer && (
        <div data-testid="comparison-entries">
          {answer.view.entries.map(({ topic: name, active, reference, tradeoff }) => (
            <section
              className="ex-group ex-pair"
              key={`${name} ${active.loc.path} ${reference.loc.path}`}
            >
              <h3>{name}</h3>
              <div>
                <h4>{answer.view.activeLabel}</h4>
                <p>{active.summary}</p>
                <Row
                  name={baseOf(active.loc.path)}
                  title={active.loc.path}
                  act={() => openCode({ title: name, locs: [active.loc], note: active.summary })}
                />
              </div>
              <div>
                <h4>{answer.view.referenceLabel}</h4>
                <p>{reference.summary}</p>
                <Row name={baseOf(reference.loc.path)} title={reference.loc.path} />
              </div>
              <p className="sp-note">{tradeoff}</p>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
