import { create } from 'zustand';
import { storageGet, storageSet } from '../store/storagePreferences.ts';

const HELP_KEY = 'salidium.page.help';
const WORDS_KEY = 'salidium.page.words';
const EXPLAINED_KEY = 'salidium.page.explained';
/** So many words are explained in one session. */
const AT_ONCE = 6;

/** Which session explained a word first. */
type Explained = Record<string, string>;

/** What the person closed on the new pages. This browser keeps it, and nobody else hears of it. */
interface PageMemory {
  helpClosed: boolean;
  wordsOff: boolean;
  explained: Explained;
  closeHelp(): void;
  switchWordsOff(): void;
  /** Keeps that these words were explained in this session. */
  explain(session: string, words: readonly string[]): void;
}

function storedExplained(): Explained {
  try {
    const kept: unknown = JSON.parse(storageGet(EXPLAINED_KEY) ?? '{}');
    if (!kept || typeof kept !== 'object') return {};
    return Object.fromEntries(
      Object.entries(kept).filter((entry): entry is [string, string] => {
        return typeof entry[1] === 'string';
      }),
    );
  } catch {
    return {};
  }
}

/**
 * The words to explain in this session, out of those that it uses. A word is explained in the first
 * session that is opened with it. In the next one it is known, and another word has its place.
 */
export function wordsToExplain(
  session: string,
  used: readonly string[],
  explained: Readonly<Explained>,
): string[] {
  return used.filter((word) => (explained[word] ?? session) === session).slice(0, AT_ONCE);
}

export const usePageMemory = create<PageMemory>((set) => ({
  helpClosed: storageGet(HELP_KEY) === '0',
  wordsOff: storageGet(WORDS_KEY) === '0',
  explained: storedExplained(),
  closeHelp: () => {
    storageSet(HELP_KEY, '0');
    set({ helpClosed: true });
  },
  switchWordsOff: () => {
    storageSet(WORDS_KEY, '0');
    set({ wordsOff: true });
  },
  explain: (session, words) => {
    // Read once more, because another window may have explained a word meanwhile.
    const kept = storedExplained();
    const fresh = words.filter((word) => !(word in kept));
    if (fresh.length === 0) return;
    const explained = { ...kept, ...Object.fromEntries(fresh.map((word) => [word, session])) };
    storageSet(EXPLAINED_KEY, JSON.stringify(explained));
    set({ explained });
  },
}));
