import { LABELS } from '@salidium/core/facts';
import type { ChangedFile, SessionPage } from '@salidium/protocol';
import { FileLines } from './FileLines.tsx';
import { Line } from './Line.tsx';
import { Ending, placeOf, Soft, say, Unseen } from './parts.tsx';
import { isOpen } from './Step.tsx';
import { openStep } from './Way.tsx';

/** Files of one folder that one command changed alike are one line from this number on. */
const ALIKE = 4;

const folderOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));
const baseOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/** One line: a file, or several that one command changed alike. */
export interface FileRow {
  key: string;
  at: string;
  files: ChangedFile[];
}

/** Files of one change go together. An open one stays as it is, alone or among the `joined` ones. */
export function fileRows(
  files: readonly ChangedFile[],
  joined: ReadonlySet<string> = new Set(),
): FileRow[] {
  const alike = new Map<string, ChangedFile[]>();
  for (const file of files) {
    const { path, step, late, added, removed } = file;
    const own = step === undefined || (isOpen(placeOf.file(path)) && !joined.has(path));
    const key = own ? path : [late, step, folderOf(path), added, removed].join('\n');
    alike.set(key, [...(alike.get(key) ?? []), file]);
  }
  return [...alike].flatMap(([key, list]) => {
    const at = list.map((file) => file.at).toSorted()[0] ?? '';
    return list.length < ALIKE
      ? list.map((file) => ({ key: file.path, at: file.at, files: [file] }))
      : [{ key, at, files: list }];
  });
}

/** What a file is called in a line. One of several with the same name has its folder before it. */
export function namesOf(files: readonly ChangedFile[]): (path: string) => string {
  const times = new Map<string, number>();
  for (const { path } of files) times.set(baseOf(path), (times.get(baseOf(path)) ?? 0) + 1);
  return (path) =>
    (times.get(baseOf(path)) ?? 0) > 1 ? path.split('/').slice(-2).join('/') : baseOf(path);
}

export function FileLine({
  page,
  file,
  name,
}: {
  page: SessionPage;
  file: ChangedFile;
  name: string;
}) {
  const { path, late, gone, mayGo, back: step } = file;
  const place = placeOf.file(path);
  const [what, lines, moved, back] = [
    say.newOrGone(file),
    say.lines(file),
    say.movedFrom(file),
    say.putBack(file),
  ];
  return (
    <Line
      id={place}
      of={place}
      at={file.at}
      wide
      className={late ? 'is-late' : ''}
      name={<span title={path}>{name}</span>}
      size={gone || mayGo ? what : (lines ?? what)}
    >
      <div className="sp-box">
        <p className="sp-box-head">
          <code>
            <Soft text={path} />
          </code>
          {what && <span>{what}</span>}
        </p>
        {/* Its place below the check shows it. */}
        {late && <Unseen>{`${say.late(file)}. `}</Unseen>}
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
      </div>
    </Line>
  );
}

/** A line for one file, or one that holds all that a command changed alike in a folder. */
export function FileEntry({
  page,
  row: { at, files },
  nameOf,
}: {
  page: SessionPage;
  row: FileRow;
  nameOf: (path: string) => string;
}) {
  const [first] = files;
  if (!first) return null;
  if (files.length === 1) return <FileLine page={page} file={first} name={nameOf(first.path)} />;
  return (
    <Line
      at={at}
      of={files.map(({ path }) => placeOf.file(path)).join(' ')}
      className={first.late ? 'is-late' : ''}
      name={`${folderOf(first.path) || page.project}/`}
      size={say.many(files.length, 'file')}
    >
      <p className="sp-note">{say.batch(files.length)}</p>
      {files.map((file) => (
        <FileLine key={file.path} page={page} file={file} name={nameOf(file.path)} />
      ))}
    </Line>
  );
}
