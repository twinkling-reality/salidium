import type { ChangedFile, Run, SessionPage, SessionRow } from '@salidium/protocol';
import type { Say } from '../facts/words.ts';

/** The folder of a run as a line names it that means this one run. */
const folderOf = ({ where }: Run) => where ?? { name: '', inside: true };

/**
 * Where a page contradicts itself: of one run it says in one place that a file changed after it, and
 * in another place that the file did not. A line among the changed files, or in the list of all
 * sessions, means each run whose name it has, so one that names two runs is such a place too.
 */
export function contradictionsOf(say: Say, page: SessionPage, row?: SessionRow): string[] {
  const { runs, after, more: further } = page.facts;
  const found: string[] = [];
  const cameAfter = (run: Run) => after[run.after] ?? { changed: [], more: 0 };
  const isAfter = (run: Run, path: string) =>
    cameAfter(run).changed.some((one) => one.path === path);
  /** The runs that a line names, however it names them. */
  const meantBy = (line: string | undefined, name: (run: Run, folder: boolean) => unknown) =>
    runs.filter((run) => line && [true, false].some((folder) => name(run, folder) === line));
  const isOne = (line: string, meant: readonly Run[]) => {
    if (meant.length !== 1 && !further) found.push(`“${line}” names ${meant.length} runs`);
  };

  const others = say.earlier(page.files.list);
  for (const file of page.files.list) {
    const line = say.late(file);
    const meant = meantBy(line, ({ check, again, ...run }, folder) =>
      say.late({
        late: check,
        ...(again ? { lateAgain: true } : {}),
        ...(folder ? { lateWhere: folderOf({ check, ...run } as Run) } : {}),
      } satisfies Partial<ChangedFile>),
    );
    if (line) isOne(line, meant);
    for (const run of runs) {
      const isNamed = meant.includes(run);
      if (isNamed && !isAfter(run, file.path) && !cameAfter(run).more)
        found.push(`${file.path}: “${line}”, and not at ${run.command}`);
      if (!line && isAfter(run, file.path))
        found.push(`${file.path}: “${others ?? 'no line'}”, and after ${run.command}`);
    }
  }

  const late = row?.late;
  if (row && late) {
    const line = say.changedAfter(row) ?? '';
    const meant = meantBy(line, (run, folder) => {
      const { again: _again, where: _where, ...names } = late;
      return say.changedAfter({
        ...row,
        late: {
          ...{ ...names, check: run.check },
          ...(run.again ? { again: true } : {}),
          ...(folder ? { where: folderOf(run) } : {}),
        },
      });
    });
    isOne(line, meant);
    for (const run of meant)
      for (const { name } of late.names)
        if (!cameAfter(run).changed.some(({ path }) => path.endsWith(name)))
          found.push(`${name}: “${line}”, and not at ${run.command}`);
  }
  return found;
}
