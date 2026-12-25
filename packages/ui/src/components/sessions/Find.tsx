import { LABELS } from '@salidium/core/facts';
import type { Found } from '@salidium/protocol';
import { type FormEvent, useEffect, useState } from 'react';
import type { PageClient } from '../../api/pageClient.ts';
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

function Field({ value, type }: { value: string; type(text: string): void }) {
  return (
    <input
      type="search"
      enterKeyHint="search"
      placeholder={LABELS.find}
      aria-label={LABELS.find}
      value={value}
      onChange={(event) => type(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        // It only ends a word that is being put together, as in Japanese. Safari ends that word before
        // the press, and tells it by this number alone.
        if (event.nativeEvent.isComposing || event.keyCode === 229) {
          event.stopPropagation();
          return;
        }
        // The first press empties the field, the next one leaves it.
        event.preventDefault();
        if (value) type('');
        else event.currentTarget.blur();
      }}
    />
  );
}

/**
 * The search over the list, in the bar of its page. Enter opens the first session that was found. When
 * the answer is not there yet, it does so with the answer, as long as the keyboard stays here.
 */
export function Find() {
  const typed = useList((s) => s.word);
  const { word, answer, isRunning } = useFound();
  const [entered, setEntered] = useState<string>();
  const isThere = word === '' || (answer !== undefined && answer.hits.length > 0);
  useEffect(() => {
    if (entered === undefined) return;
    if (entered === word) {
      if (isThere) document.querySelector<HTMLElement>('.sp-list .sp-row a')?.click();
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
        <Field value={typed} type={(text) => useList.setState({ word: text })} />
      </form>
    </search>
  );
}

/**
 * The search beside a session. It leads to the page of the list, where there is room for what is
 * found. So nothing is searched while somebody types, and a press under the field says what does it.
 */
export function FindFromHere() {
  const { to } = useAround();
  const [word, setWord] = useState('');
  const go = (event: FormEvent) => {
    event.preventDefault();
    if (!wordOf(word)) return;
    useList.setState({ word });
    window.location.hash = to();
  };
  return (
    <search className="sp-find">
      <form onSubmit={go}>
        <Field value={word} type={setWord} />
        {wordOf(word) && (
          // The field keeps the keyboard, because the press goes when nobody is in the search.
          <button type="submit" onMouseDown={(event) => event.preventDefault()}>
            {LABELS.find} <kbd>Enter</kbd>
          </button>
        )}
      </form>
    </search>
  );
}
