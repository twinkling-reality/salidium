import { LABELS, near } from '@salidium/core/facts';
import type { ChangedFile, Files, Run, SessionPage, Wrote } from '@salidium/protocol';
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FileLangMark } from '../FileLangMark.tsx';
import { FileLines } from './FileLines.tsx';
import {
  Absent,
  Ending,
  Fold,
  goTo,
  notDone,
  Path,
  placeOf,
  Recorded,
  Soft,
  say,
  useAround,
  useSought,
} from './parts.tsx';
import { isOpen } from './Step.tsx';
import { openStep } from './Way.tsx';

/** So many lines stand there at once, the rest is one press away. */
const ROWS = 20;
/** Files of one folder that one command changed alike are one line from this number on. */
const ALIKE = 4;

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

/** One line of the list: a file, or several that one command changed alike. */
interface Row {
  key: string;
  title?: string;
  files: ChangedFile[];
}

/**
 * Files that changed after the last run of a check come first, under the name of that check, and
 * texts for people behind the others. The order of the daemon stays within these groups. An open file
 * stays where it is, alone or among the `joined` ones, so that it does not close.
 */
function rowsOf(
  page: SessionPage,
  files: readonly ChangedFile[],
  joined: ReadonlySet<string>,
): Row[] {
  const others = say.earlier(files);
  const { runs } = page.facts;
  const place = ({ late, lateWhere, kind }: ChangedFile) => {
    // Two runs of one name took place in different folders.
    const isIt = ({ check, where }: Run) =>
      check === late && (!lateWhere || where?.name === lateWhere.name);
    const at = late === undefined ? -1 : runs.findIndex(isIt);
    const group = late === undefined ? runs.length + 1 : at < 0 ? runs.length : at;
    return group * 2 + (kind === 'code' ? 0 : 1);
  };
  const rows: Row[] = [];
  const alike = new Map<string, Row>();
  for (const file of files.toSorted((a, b) => place(a) - place(b))) {
    const title = say.late(file) ?? others;
    const own =
      file.step === undefined || (isOpen(placeOf.file(file.path)) && !joined.has(file.path));
    const key = [title, file.step, folderOf(file.path), file.added, file.removed].join('\n');
    const known = own ? undefined : alike.get(key);
    if (known) {
      known.files.push(file);
      continue;
    }
    const row = { key, title, files: [file] };
    rows.push(row);
    if (!own) alike.set(key, row);
  }
  return rows.flatMap((row) =>
    row.files.length < ALIKE
      ? row.files.map((file) => ({ key: file.path, title: row.title, files: [file] }))
      : [row],
  );
}

/** Open, and not behind the press for further files. It is not put there while it is open. */
const staysIn = ({ files }: Row) =>
  files.some(({ path }) => {
    const place = placeOf.file(path);
    return isOpen(place) && !document.getElementById(place)?.closest('.sp-further');
  });

function FileRow({ page, file }: { page: SessionPage; file: ChangedFile }) {
  const what = say.newOrGone(file);
  const moved = say.movedFrom(file);
  const [back, step] = [say.putBack(file), file.back];
  return (
    <Fold
      id={placeOf.file(file.path)}
      className="sp-file"
      summary={
        <>
          <FileLangMark path={file.path} />
          <Path path={file.path} />
          {what && <span className={`sp-is ${file.late ? 'sp-warn' : ''}`.trim()}>{what}</span>}
          <span className="sp-count">
            {file.added > 0 && <span className="sp-diff-add">+{file.added}</span>}
            {file.added > 0 && file.removed > 0 && ' '}
            {file.removed > 0 && <span className="sp-diff-del">&minus;{file.removed}</span>}
            {file.added === 0 && file.removed === 0 && say.lines(file)}
          </span>
        </>
      }
    >
      {moved && <p className="sp-note">{moved}</p>}
      {back && step && (
        <p className="sp-note">
          <button type="button" className="sp-go" onClick={() => openStep(step)}>
            {back}
            <Ending>{LABELS.toStep}</Ending>
          </button>
        </p>
      )}
      <FileLines session={page.id} file={file} />
    </Fold>
  );
}

function Batch({ page, files }: { page: SessionPage; files: readonly ChangedFile[] }) {
  const [first] = files;
  if (!first) return null;
  const all = {
    ...first,
    added: files.reduce((sum, one) => sum + one.added, 0),
    removed: files.reduce((sum, one) => sum + one.removed, 0),
  };
  const folder = folderOf(first.path);
  return (
    <Fold
      className="sp-file sp-batch"
      summary={
        <>
          <span className="sp-path">
            {folder && (
              <>
                <b>
                  <Soft text={`${folder}/`} />
                </b>{' '}
              </>
            )}
            <span>{say.batch(files.length)}</span>
          </span>
          <span className="sp-count">{say.lines(all)}</span>
        </>
      }
    >
      {files.map((file) => (
        <FileRow key={file.path} page={page} file={file} />
      ))}
    </Fold>
  );
}

function Rows({ page, rows, before }: { page: SessionPage; rows: readonly Row[]; before?: Row }) {
  return rows.map(({ key, title, files }, at) => {
    const [first] = files;
    const above = at === 0 ? before?.title : rows[at - 1]?.title;
    const alone = files.length === 1;
    return (
      <Fragment key={key}>
        {title && title !== above && <p className="sp-label">{title}</p>}
        {alone && first ? (
          <FileRow page={page} file={first} />
        ) : (
          <Batch page={page} files={files} />
        )}
      </Fragment>
    );
  });
}

/** The first of a list in lines of their own, and the rest behind a press. */
function First<T>({
  list,
  less = 0,
  what,
  children,
}: {
  list: readonly T[];
  less?: number;
  what: 'file' | 'command';
  children: (one: T) => ReactNode;
}) {
  const rest = list.slice(ROWS);
  return (
    <>
      {list.slice(0, ROWS).map(children)}
      {rest.length > 0 ? (
        <Fold className="sp-file sp-further" summary={say.andMore(rest.length + less, what)}>
          {rest.map(children)}
          <Absent n={less} what={what} />
        </Fold>
      ) : (
        <Absent n={less} what={what} />
      )}
    </>
  );
}

const Command = ({ page, one }: { page: SessionPage; one: Wrote }) => {
  const { step } = one;
  const name = <Soft text={near(one.what, page)} />;
  const what = one.tool ? name : <code>{name}</code>;
  return (
    <p className="sp-file">
      {step ? (
        <button type="button" className="sp-go" onClick={() => openStep(step)}>
          {what}
          <Ending>{LABELS.toStep}</Ending>
        </button>
      ) : (
        what
      )}
      {one.times > 1 && <span className="sp-is">{say.times(one)}</span>}
    </p>
  );
};

/** Files outside of the project: only that they changed, and where. */
function Outside({ page, outside }: { page: SessionPage; outside: Files['outside'] }) {
  if (!outside) return null;
  return (
    <Fold className="sp-file sp-outside" summary={say.outside(page.files)}>
      {outside.paths.map((path) => (
        <p className="sp-file" key={path}>
          <code>
            <Soft text={near(path, page)} />
          </code>
        </p>
      ))}
      <Absent n={outside.files + (outside.perhaps ?? 0) - outside.paths.length} what="file" />
    </Fold>
  );
}

const pathsOf = (files: readonly ChangedFile[]) => new Set(files.map(({ path }) => path));

/**
 * All files that stand there: those of the page, and the further ones as far as they are wanted. The
 * newest change comes first, so with every change others can fall out of the list of the page. An
 * open one stays, and what was loaded is loaded anew, because a later run can have changed what is
 * said of it. Until that is there, everything stays as it stood.
 */
function useFiles({ id, files: { list, more } }: SessionPage) {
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
    load: () => setWanted(({ count }) => ({ count: Math.max(count, further.length) + 1 })),
  };
}

/** Every changed file with its lines, and at the end what only the words of commands say. */
export function ChangedFiles({ page }: { page: SessionPage }) {
  const joined = useRef<ReadonlySet<string>>(new Set());
  const { list, perhaps, shared = [], wrote, less, outside } = page.files;
  const { files, more, load } = useFiles(page);
  const rows = rowsOf(page, files, joined.current);
  useLayoutEffect(() => {
    const batches = rows.filter((row) => row.files.length > 1);
    joined.current = new Set(batches.flatMap((row) => row.files.map(({ path }) => path)));
  });
  if (![files, perhaps, shared, wrote].some((one) => one.length) && !outside) return null;

  const shown = rows.filter((row, at) => at < ROWS || staysIn(row));
  const rest = rows.filter((row) => !shown.includes(row));
  const hidden = rest.reduce((sum, row) => sum + row.files.length, 0);
  return (
    <section id={placeOf.changed}>
      <h2>{LABELS.files}</h2>
      <Recorded className="sp-record">
        <Rows page={page} rows={shown} />
        {hidden + more > 0 && (
          <Fold
            className="sp-file sp-further"
            summary={say.andMore(hidden + more, 'file')}
            onOpen={() => {
              if (more && files.length === list.length) load();
            }}
          >
            <Rows page={page} rows={rest} before={shown.at(-1)} />
            {more > 0 && (
              <button type="button" className="sp-press" onClick={load}>
                {say.andMore(more, 'file')}
              </button>
            )}
          </Fold>
        )}
        {[
          { title: say.shared(shared, false), paths: shared, further: less?.shared },
          { title: say.perhaps(perhaps, false), paths: perhaps, further: less?.perhaps },
        ].map(
          ({ title, paths, further }) =>
            title && (
              <Fragment key={title}>
                <p className="sp-label">{title}</p>
                <First list={paths} less={further} what="file">
                  {(path) => (
                    <p className="sp-file" key={path} id={placeOf.file(path)}>
                      <Path path={path} />
                    </p>
                  )}
                </First>
              </Fragment>
            ),
        )}
        {wrote.length > 0 && (
          <>
            <p className="sp-label">{say.wrote(wrote, false)}</p>
            <First list={wrote} less={less?.wrote} what="command">
              {(one) => <Command key={`${one.step} ${one.what}`} page={page} one={one} />}
            </First>
          </>
        )}
        <Outside page={page} outside={outside} />
      </Recorded>
    </section>
  );
}
