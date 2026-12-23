import { resolveFileLanguage, splitFilenameExt } from '../lib/fileLanguage.ts';

/**
 * 6x6px rounded-square file language cue. Geometrically distinct from circular verification
 * indicators, with a hollow framed square when the file is a test or spec file.
 */
export function FileLangMark({
  path,
  className = '',
}: {
  path: string | undefined;
  className?: string;
}) {
  const meta = resolveFileLanguage(path);
  return (
    <span
      className={`file-lang-mark ${className}`.trim()}
      data-lang={meta.family}
      data-test-file={meta.isTest ? 'true' : undefined}
      title={meta.isTest ? `${meta.label} test` : meta.label}
      aria-hidden="true"
    />
  );
}

/** Renders a filename with subtle suffix tinting in Vivid expression mode (weight 400 mono). */
export function FileNameLabel({ name, path }: { name: string; path?: string }) {
  const meta = resolveFileLanguage(path ?? name);
  const { stem, ext } = splitFilenameExt(name);
  if (!ext || meta.family === 'other') {
    return <span className="file-lang-name">{name}</span>;
  }
  return (
    <span className="file-lang-name">
      {stem}
      <span className="file-lang-ext" data-lang={meta.family}>
        {ext}
      </span>
    </span>
  );
}
