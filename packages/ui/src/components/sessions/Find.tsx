import { LABELS } from '@salidium/core/facts';
import type { Found } from '@salidium/protocol';
import { useEffect, useState } from 'react';
import type { PageClient } from '../../api/pageClient.ts';
import { Icon } from '../Icon.tsx';
import { NAMES } from '../names.ts';
import { notDone, useAround } from '../session/parts.tsx';
import { useList } from './useSessions.ts';

/** So long the search waits for the next letter. */
const QUIET = 150;
/**
 * So long a search goes on before the page says how far it is. Below a second nobody loses their
 * thought (Nielsen, Usability Engineering, 1993), and a line that comes and goes would disturb it.
 */
const SLOW = 1_000;
const wordOf = (typed: string) => typed.trim().replace(/\s+/g, ' ');

/** Two answers of one search as one. The numbers of sessions belong to the part that each looked at. */
const joined = (before: Found, one: Found): Found => ({
  ...one,
  of: before.of + one.of,
  hits: [...before.hits, ...one.hits],
  more: (before.more ?? 0) + (one.more ?? 0),
  part: before.part + one.part,
});

/** Asks until all sessions are searched. What is found shows from the first answer on. */
async function searchAll(client: PageClient, word: string, signal: AbortSignal): Promise<void> {
  let next: string | undefined;
  do {
    const one = await client.find(word, next, signal);
    if (signal.aborted) return;
    // What was deleted since the answer before is no longer in it.
    const before = next === undefined ? undefined : useList.getState().found?.all;
    useList.setState({ found: { of: word, all: before ? joined(before, one) : one } });
    next = one.next;
  } while (next !== undefined);
}

/**
 * Searches all sessions for what is typed. The rows of an earlier word stay until there are new
 * ones, or until the search for this one failed.
 */
export function useSearch(): void {
  const { client } = useAround();
  const word = useList((s) => wordOf(s.word));
  useEffect(() => {
    useList.setState({ failed: undefined, slow: undefined, ...(word ? {} : { found: undefined }) });
    if (!word) return;
    const stop = new AbortController();
    const timer = setTimeout(() => {
      searchAll(client, word, stop.signal).catch((error) => {
        if (stop.signal.aborted) return;
        useList.setState(({ found }) => ({
          failed: { of: word, why: notDone('search', error) },
          found: found?.of === word ? found : undefined,
        }));
      });
    }, QUIET);
    const slow = setTimeout(() => useList.setState({ slow: word }), QUIET + SLOW);
    return () => {
      clearTimeout(timer);
      clearTimeout(slow);
      stop.abort();
    };
  }, [client, word]);
}

/** What is known of the word in the field, and what the rows show meanwhile. */
export function useFound() {
  const word = useList((s) => wordOf(s.word));
  const found = useList((s) => s.found);
  const failed = useList((s) => s.failed);
  const slow = useList((s) => s.slow);
  const answer = word && found?.of === word ? found.all : undefined;
  const why = word && failed?.of === word ? failed.why : undefined;
  const isRunning = word !== '' && !why && (!answer || answer.next !== undefined);
  return {
    word,
    /** The answer for this word, also when only a part of the sessions is searched yet. */
    answer,
    /** Why the search did not come to its end. */
    why,
    isRunning,
    isSlow: isRunning && slow === word,
    /** What the rows show: this answer, or the one for the word before. */
    shown: word ? found : undefined,
  };
}

/**
 * The search over all sessions. What is found takes the place of the rows. Enter opens the first of
 * it. When the answer is not there yet, it does so with the answer, as long as the keyboard stays.
 */
export function Find() {
  const typed = useList((s) => s.word);
  const { word, answer, isRunning } = useFound();
  const [entered, setEntered] = useState<string>();
  const isThere = word === '' || (answer !== undefined && answer.hits.length > 0);
  const type = (text: string) => useList.setState({ word: text });
  useEffect(() => {
    if (entered === undefined) return;
    if (entered === word) {
      if (isThere) document.querySelector<HTMLElement>('.sp-nav .sp-row a')?.click();
      else if (isRunning) return;
    }
    setEntered(undefined);
  }, [entered, word, isThere, isRunning]);
  return (
    <search className="sp-find">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setEntered(word);
        }}
        onBlur={() => setEntered(undefined)}
      >
        <Icon name="search" />
        <input
          type="search"
          enterKeyHint="search"
          placeholder={NAMES.search}
          aria-label={LABELS.find}
          value={typed}
          onChange={(event) => type(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            // It only ends a word that is being put together, as in Japanese. Safari ends that word
            // before the press, and tells it by this number alone.
            if (event.nativeEvent.isComposing || event.keyCode === 229) {
              event.stopPropagation();
              return;
            }
            // The first press empties the field, the next one leaves it.
            event.preventDefault();
            if (typed) type('');
            else event.currentTarget.blur();
          }}
        />
      </form>
    </search>
  );
}
