import { LABELS } from '@salidium/core/facts';
import type { Found } from '@salidium/protocol';
import { type FormEvent, useEffect, useState } from 'react';
import type { PageClient } from '../../api/pageClient.ts';
import { notDone, useAround } from '../session/parts.tsx';
import { useList } from './useSessions.ts';

/** So long the search waits for the next letter. */
const QUIET = 150;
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
  let found: Found | undefined;
  do {
    const one = await client.find(word, found?.next, signal);
    if (signal.aborted) return;
    found = found ? joined(found, one) : one;
    useList.setState({ found, searching: found.next !== undefined });
  } while (found.next !== undefined);
}

/** Searches all sessions for what is typed. The rows of an earlier word stay until there are new ones. */
export function useSearch(): void {
  const { client, tell } = useAround();
  const word = useList((s) => wordOf(s.word));
  useEffect(() => {
    if (!word) {
      useList.setState({ found: undefined, searching: false });
      return;
    }
    const stop = new AbortController();
    const timer = setTimeout(() => {
      useList.setState({ searching: true });
      searchAll(client, word, stop.signal).catch((error) => {
        if (stop.signal.aborted) return;
        useList.setState({ searching: false });
        tell({ text: notDone('search', error) });
      });
    }, QUIET);
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [client, tell, word]);
}

function Field({ value, type }: { value: string; type(text: string): void }) {
  return (
    <input
      type="search"
      placeholder={LABELS.find}
      aria-label={LABELS.find}
      value={value}
      onChange={(event) => type(event.target.value)}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        // The first press empties the field, the next one leaves it.
        event.preventDefault();
        if (value) type('');
        else event.currentTarget.blur();
      }}
    />
  );
}

/** The search over the list, in the bar of its page. Enter opens the first session. */
export function Find() {
  const word = useList((s) => s.word);
  return (
    <search className="sp-find">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          document.querySelector<HTMLElement>('.sp-list .sp-row a')?.click();
        }}
      >
        <Field value={word} type={(text) => useList.setState({ word: text })} />
      </form>
    </search>
  );
}

/** The search beside a session. It leads to the page of the list, where there is room for what is found. */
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
      </form>
    </search>
  );
}
