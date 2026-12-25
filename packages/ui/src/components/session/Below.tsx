import type { SessionPage } from '@salidium/protocol';
import '../../styles/below.css';
import { ChangedFiles } from './ChangedFiles.tsx';
import { Earlier, useRequests } from './Earlier.tsx';
import { ExplainedWords } from './ExplainedWords.tsx';
import { Way } from './Way.tsx';
import { NoneWritten, Written } from './Written.tsx';

/**
 * What stands under the answer: the words explained, earlier requests, why and how, the changed
 * files with their lines, and how it went.
 */
export function Below({ page }: { page: SessionPage; now: number }) {
  const requests = useRequests(page);
  return (
    <>
      <ExplainedWords page={page} />
      <Earlier page={page} requests={requests} />
      <Written page={page} />
      <ChangedFiles page={page} />
      <Way page={page} requests={requests} />
      <NoneWritten page={page} />
    </>
  );
}
