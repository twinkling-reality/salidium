import { type FileRow, lineDelta, sourceOf } from '@salidium/core';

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
export function FileSource({ file }: { file: Pick<FileRow, 'inferred' | 'shared'> }) {
  const source = sourceOf(file);
  if (!source) return null;
  return (
    <span
      className="file-source"
      title={
        file.shared
          ? 'A command of this session is recorded to have changed it, while another session worked in the same folder and changed it too.'
          : 'Read from the words of a command. The agent did not record this change itself.'
      }
    >
      {source}
    </span>
  );
}
