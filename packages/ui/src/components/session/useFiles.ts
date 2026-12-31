import type { ChangedFile, SessionPage } from '@salidium/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { goTo, notDone, placeOf, useAround, useSought } from './parts.tsx';
import { isOpen } from './Step.tsx';

const pathsOf = (files: readonly ChangedFile[]) => new Set(files.map(({ path }) => path));

/**
 * All files that stand there: those of the page, and the further ones as far as they are wanted. The
 * newest change comes first, so with every change others can fall out of the list of the page. An
 * open one stays, and what was loaded is loaded anew, because a later run can have changed what is
 * said of it. Until that is there, everything stays as it stood.
 */
export function useFiles({ id, files: { list, more } }: SessionPage) {
  const { client, tell } = useAround();
  /** So many of the further files are wanted. */
  const [wanted, setWanted] = useState({ count: 0 });
  /** This one too, because a press on its name leads to it. */
  const sought = useSought((s) => s.place);
  const [loaded, setLoaded] = useState<{
    behind: typeof list;
    files: readonly ChangedFile[];
    isAll: boolean;
    sought?: string;
  }>({ behind: list, files: [], isAll: true });
  const stood = useRef<readonly ChangedFile[]>([]);
  const isOfList = loaded.behind === list;
  const further = isOfList ? loaded.files : [];
  const own = pathsOf(list);
  const sure = [...list, ...further.filter(({ path }) => !own.has(path))];
  const known = pathsOf(sure);
  const kept = (isOfList && loaded.isAll ? [] : stood.current).filter(
    ({ path }) => !known.has(path) && (wanted.count > 0 || isOpen(placeOf.file(path))),
  );
  const files = [...sure, ...kept];
  useLayoutEffect(() => {
    stood.current = files;
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: it goes on from what is there when a list or a wish is new.
  useEffect(() => {
    let isLate = false;
    const open = pathsOf(kept.filter(({ path }) => isOpen(placeOf.file(path))));
    const load = async () => {
      let [all, left] = [further, more - further.length];
      const isMissing = () =>
        sought !== undefined && !all.some(({ path }) => placeOf.file(path) === sought);
      while (left > 0 && (all.length < wanted.count || open.size > 0 || isMissing())) {
        const { files: next = [], more: rest } = await client.more(
          id,
          'files',
          list.length + all.length,
        );
        if (isLate) return;
        for (const { path } of next) open.delete(path);
        all = [...all, ...next];
        left = next.length ? rest : 0;
        setLoaded({ behind: list, files: all, isAll: false });
      }
      if (all.length || kept.length || sought)
        setLoaded({ behind: list, files: all, isAll: true, sought });
    };
    load().catch((error) => {
      if (isLate) return;
      tell({ text: notDone('part', error) });
      useSought.setState({ place: undefined });
    });
    return () => {
      isLate = true;
    };
  }, [client, id, list, wanted, sought]);
  useEffect(() => {
    if (!sought || loaded.sought !== sought) return;
    goTo(sought);
    useSought.setState({ place: undefined });
  }, [sought, loaded]);
  useEffect(() => () => useSought.setState({ place: undefined }), []);
  return {
    files,
    more: Math.max(0, list.length + more - files.length),
    isLoaded: wanted.count > 0,
    load: () => setWanted(({ count }) => ({ count: Math.max(count, further.length) + 1 })),
  };
}
