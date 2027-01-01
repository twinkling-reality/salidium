import { type KeyboardEvent, useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import type {
  ExplorerClient,
  ExplorerSearchHitDto,
  ExplorerSearchKind,
} from '../../api/explorerClient.ts';
import { useModalFocus } from '../../lib/useModalFocus.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { File } from './parts.tsx';

type Kind = 'all' | ExplorerSearchKind;

const KINDS: ReadonlyArray<readonly [Kind, string]> = [
  ['all', 'All'],
  ['subsystem', 'Parts'],
  ['symbol', 'Names'],
  ['file', 'Files'],
  ['contract', 'Contracts'],
  ['diagnostic', 'Findings'],
];
/** What one of a kind is called at the end of its line. A file shows by itself what it is. */
const ONE: Readonly<Record<string, string>> = {
  subsystem: 'Part',
  symbol: 'Name',
  file: 'File',
  contract: 'Contract',
  diagnostic: 'Finding',
};
/** So long it waits for the next letter. The index answers in a few milliseconds. */
const QUIET = 35;
const STEPS: Readonly<Record<string, number>> = { ArrowDown: 1, ArrowUp: -1 };

/** Finds a part, a name, a file or a finding of the project. */
export function Search({
  client,
  repoId,
  close,
  choose,
}: {
  client: ExplorerClient;
  repoId: string;
  close: () => void;
  choose: (hit: ExplorerSearchHitDto) => void;
}) {
  const own = useId();
  const box = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [word, setWord] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  /** What was found, and for what. Until the next answer it stays on show. */
  const [found, setFound] = useState<{ of: string; hits: ExplorerSearchHitDto[] }>();
  const hits = found?.hits;
  const asked = `${kind} ${word}`;
  /** Enter was pressed before the answer. It then opens the first thing that is found. */
  const isEntered = useRef(false);
  const [at, setAt] = useState(0);
  const [error, setError] = useState<string>();
  useModalFocus({
    active: true,
    containerRef: box,
    onClose: close,
    initialFocus: (root) => root.querySelector('input'),
  });

  const take = (hit: ExplorerSearchHitDto | undefined) => {
    if (!hit) return;
    close();
    choose(hit);
  };
  const takeEntered = useEffectEvent((hit: ExplorerSearchHitDto | undefined) => {
    if (isEntered.current) take(hit);
    isEntered.current = false;
  });

  useEffect(() => {
    let isLate = false;
    isEntered.current = false;
    const timer = setTimeout(() => {
      client
        .search({ repoId, query: word, limit: 24, ...(kind === 'all' ? {} : { kinds: [kind] }) })
        .then(
          (answer) => {
            if (isLate) return;
            setFound({ of: `${kind} ${word}`, hits: answer.hits });
            setError(undefined);
            setAt(0);
            takeEntered(answer.hits[0]);
          },
          (cause) => {
            if (isLate) return;
            isEntered.current = false;
            setError(cause instanceof Error ? cause.message : 'The search failed.');
          },
        );
    }, QUIET);
    return () => {
      isLate = true;
      clearTimeout(timer);
    };
  }, [client, repoId, word, kind]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: another line is chosen.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [at, hits]);

  const onKeyDown = (event: KeyboardEvent) => {
    // These keys belong to a word that is being put together, as in Japanese. Safari ends that word
    // before the press, and tells it by this number alone.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const by = STEPS[event.key];
    const n = hits?.length ?? 0;
    if (by && n > 0) {
      event.preventDefault();
      setAt((was) => (was + by + n) % n);
    } else if (event.key === 'Enter' && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      if (found?.of === asked) take(hits?.[at]);
      else isEntered.current = true;
    }
  };
  return (
    <div className="ex-search-over">
      <button
        type="button"
        className="ex-search-out"
        aria-label={NAMES.close}
        data-testid="jump-palette-close"
        tabIndex={-1}
        onClick={close}
      />
      <div
        ref={box}
        className="ex-search"
        role="dialog"
        aria-modal="true"
        aria-label={NAMES.search}
        tabIndex={-1}
        data-testid="jump-palette-modal"
        onKeyDown={onKeyDown}
      >
        <div className="ex-search-field">
          <Icon name="search" />
          <input
            type="text"
            role="combobox"
            aria-label="Search the code"
            aria-expanded="true"
            aria-controls={`${own}-list`}
            aria-activedescendant={hits?.[at] ? `${own}-${at}` : undefined}
            aria-autocomplete="list"
            placeholder="Search"
            spellCheck={false}
            autoComplete="off"
            value={word}
            data-testid="jump-palette-input"
            onChange={(event) => setWord(event.target.value)}
          />
        </div>
        <fieldset className="ex-search-kinds">
          <legend className="sr-only">Kind</legend>
          {KINDS.map(([one, label]) => (
            <button
              key={one}
              type="button"
              aria-pressed={one === kind}
              data-testid={`jump-filter-${one}`}
              onClick={() => setKind(one)}
            >
              {label}
            </button>
          ))}
        </fieldset>
        {error && (
          <p className="ex-bad" role="alert">
            {error}
          </p>
        )}
        <div
          ref={list}
          id={`${own}-list`}
          className="ex-search-list"
          role="listbox"
          aria-label="Results"
          data-testid="jump-palette-results"
        >
          {hits?.map((hit, i) => (
            // biome-ignore lint/a11y/useKeyWithClickEvents: the keys act in the field above.
            <div
              key={hit.id}
              id={`${own}-${i}`}
              className="ex-hit"
              role="option"
              tabIndex={-1}
              aria-selected={i === at}
              data-testid="jump-palette-item"
              data-hit-kind={hit.kind}
              onPointerMove={() => setAt(i)}
              onClick={() => take(hit)}
            >
              <span>
                {hit.kind === 'file' ? <File path={hit.path ?? hit.label} /> : hit.label}
                {hit.kind !== 'file' && hit.path && hit.path !== hit.label && (
                  <>
                    {' '}
                    <span className="ex-folder">{hit.path}</span>
                  </>
                )}
              </span>{' '}
              <small>{ONE[hit.kind]}</small>
            </div>
          ))}
        </div>
        {hits?.length === 0 && !error && (
          <p className="ex-search-none" role="status">
            Nothing found.
          </p>
        )}
      </div>
    </div>
  );
}
