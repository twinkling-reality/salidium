import { type FormEvent, useEffect, useId, useState } from 'react';
import type {
  CatalogRepoDto,
  CompareResponseDto,
  ExplorerClient,
  ExplorerRepoSummary,
} from '../../api/explorerClient.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { keyed } from '../session/parts.tsx';
import { Loading, type OpenCode, Row, Trouble } from './parts.tsx';
import { zoneName } from './zoneChoice.tsx';

const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

type Side = CompareResponseDto['view']['entries'][number]['active'];

/** What the engine found in one of them. The file stands below where it names something in it. */
function Found({ of: { summary, loc }, open }: { of: Side; open?: () => void }) {
  const pieces = summary.split('`');
  return (
    <td>
      <p>
        {keyed(pieces, (piece) => piece).map(([key, piece], at) =>
          at % 2 ? <code key={key}>{piece}</code> : piece,
        )}
      </p>
      {pieces.length > 1 && (
        <Row name={baseOf(loc.path)} title={loc.path} {...(open ? { act: open } : {})} />
      )}
    </td>
  );
}

/** Two projects beside each other, topic by topic. Which ones may be seen is decided by their zones. */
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
    // It may hold a project that is closed from now on.
    setAnswer(undefined);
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
  const hasOthers = others !== undefined && others.length > 0;
  return (
    <div className="ex-list" data-testid="explorer-compare-panel">
      <h2 className="sr-only">Compare</h2>
      {!others && !error && <Loading />}
      {others && (
        <form
          className={`ex-add ex-compare ${hasOthers ? '' : 'is-none'}`.trim()}
          onSubmit={compare}
        >
          {hasOthers ? (
            <>
              <label htmlFor={`${own}-with`}>Compare With</label>
              <span className="ex-select">
                <select
                  id={`${own}-with`}
                  className="ex-field"
                  value={chosen}
                  data-testid="compare-ref-select"
                  onChange={(event) => setChosen(event.target.value)}
                >
                  {others.map(({ catalogId, displayName, trustZone }) => (
                    <option key={catalogId} value={catalogId}>
                      {displayName} ({zoneName(trustZone)})
                    </option>
                  ))}
                </select>
                <Icon name="down" />
              </span>
              <label htmlFor={`${own}-topic`}>Topic</label>
              <input
                id={`${own}-topic`}
                type="text"
                className="ex-field"
                value={topic}
                placeholder="All"
                onChange={(event) => setTopic(event.target.value)}
              />
            </>
          ) : (
            <p className="ex-none" role="status">
              {NAMES.nothingToCompare}
            </p>
          )}
          <label className="ex-check">
            <input
              type="checkbox"
              checked={isWide}
              onChange={(event) => setIsWide(event.target.checked)}
            />
            Personal Projects Too
          </label>
          {(hasOthers || ndaLock) && (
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
          )}
          {hasOthers && (
            <button
              type="submit"
              className="sp-act"
              data-testid="compare-run-btn"
              aria-disabled={isRunning || !chosen || undefined}
            >
              Compare
            </button>
          )}
        </form>
      )}
      {error && (
        <div data-testid="compare-error-banner">
          <Trouble text={error} again={() => setRound((n) => n + 1)} />
        </div>
      )}
      {answer && (
        <table className="ex-pairs" data-testid="comparison-entries">
          <thead>
            <tr>
              <th scope="col">{answer.view.activeLabel}</th>
              <th scope="col">{answer.view.referenceLabel}</th>
            </tr>
          </thead>
          {answer.view.entries.map(({ topic: name, active, reference }) => (
            <tbody key={`${name} ${active.loc.path} ${reference.loc.path}`}>
              <tr>
                <th colSpan={2} scope="rowgroup">
                  {name}
                </th>
              </tr>
              <tr>
                <Found
                  of={active}
                  open={() => openCode({ title: name, locs: [active.loc], note: active.summary })}
                />
                <Found of={reference} />
              </tr>
            </tbody>
          ))}
        </table>
      )}
    </div>
  );
}
