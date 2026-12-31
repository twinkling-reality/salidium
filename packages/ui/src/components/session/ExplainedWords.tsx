import { LABELS } from '@salidium/core/facts';
import type { SessionPage } from '@salidium/protocol';
import { useEffect, useMemo } from 'react';
import { usePageMemory, wordsToExplain } from '../../lib/pageMemory.ts';
import { NAMES } from '../names.ts';
import { Ending, say } from './parts.tsx';

/** Words of the answers that not everybody knows, each in the first session that uses it. */
export function ExplainedWords({ page }: { page: SessionPage }) {
  const { wordsOff, switchWordsOff, explained, explain } = usePageMemory();
  const used = useMemo(() => say.words(page), [page]);
  const words = wordsToExplain(page.id, used?.list.map(({ word }) => word) ?? [], explained);
  const names = words.join('\n');
  useEffect(() => {
    if (!wordsOff && names) explain(page.id, names.split('\n'));
  }, [wordsOff, names, explain, page.id]);
  if (wordsOff || !used || !words.length) return null;
  return (
    <div className="sp-words">
      <h2 className="sp-who">{used.title}</h2>
      <dl>
        {used.list
          .filter(({ word }) => words.includes(word))
          .map(({ word, meaning }) => (
            <div key={word}>
              <dt>{word}</dt> <dd>{meaning}</dd>
            </div>
          ))}
      </dl>
      <button type="button" className="sp-press" onClick={switchWordsOff}>
        {NAMES.hideTerms}
        <Ending>{LABELS.ofWords}</Ending>
      </button>
    </div>
  );
}
