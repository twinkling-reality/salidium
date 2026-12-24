import { type FileRow, lineDelta, NAMED_BY_A_COMMAND } from '@salidium/core';

/** The lines of a change. Nothing where no record says them, which is not the same as no lines. */
export function FileLines({
  counts,
}: {
  counts: { linesAdded: number; linesRemoved: number; linesUnknown?: true };
}) {
  if (!lineDelta(counts)) return null;
  return (
    <>
      {counts.linesUnknown && 'at least '}
      <span className="add">+{counts.linesAdded}</span>
      {counts.linesRemoved > 0 && (
        <>
          {' '}
          <span className="del">-{counts.linesRemoved}</span>
        </>
      )}
    </>
  );
}

/** Where the name of a file comes from, when no record of a change names it. */
export function FileSource({ file }: { file: Pick<FileRow, 'inferred'> }) {
  if (!file.inferred) return null;
  return (
    <span
      className="file-source"
      title="Read from the words of a command. The agent did not record this change itself."
    >
      {NAMED_BY_A_COMMAND}
    </span>
  );
}
