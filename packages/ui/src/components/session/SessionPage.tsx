import type { SessionPage as Page } from '@salidium/protocol';
import { useEffect, useState } from 'react';
import '../../styles/page.css';
import { SessionsBeside } from '../sessions/SessionsPage.tsx';
import { Below } from './Below.tsx';
import { useAround } from './parts.tsx';

/** The page of one session. */
export function SessionPage({ id, now }: { id: string; now: number }) {
  const { client } = useAround();
  const [page, setPage] = useState<Page>();
  useEffect(() => {
    const asked = new AbortController();
    client.page(id, undefined, asked.signal).then(setPage, () => undefined);
    return () => asked.abort();
  }, [client, id]);
  return (
    <div className="sp">
      <div className="sp-frame">
        <SessionsBeside current={id} now={now} />
        <main className="sp-main session-content" tabIndex={-1}>
          {page && (
            <>
              <h1>{page.name ?? page.first}</h1>
              {page.turns.at(-1)?.asked && <p>{page.turns.at(-1)?.asked?.text}</p>}
              <Below page={page} now={now} />
            </>
          )}
        </main>
      </div>
    </div>
  );
}
