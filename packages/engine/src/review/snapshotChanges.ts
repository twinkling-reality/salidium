/**
 * What differs between two copies of a repository. A copy hides secrets and leaves files out, so
 * two of them can look the same although the files are not. Such a change is counted, and `notRead`
 * says what about it was not read.
 */
import type { ManifestFile, OpenSnapshot } from '../repo/snapshot.ts';
import { shownPath } from '../repo/working-tree.ts';
import type { NotRead } from './notRead.ts';

export interface SnapshotChanges {
  /** The changed files that can be read, sorted. */
  readonly paths: string[];
  readonly notRead: NotRead[];
}

/** Why a copy leaves a file out, by the reason in its manifest. */
const LEFT_OUT: Readonly<Record<string, string>> = {
  sensitive: 'held back, because its name or folder says that it may hold secrets',
  'agent-config': 'held back, because it tells an agent what to do',
  'git-metadata': 'held back, because its name looks like a folder of git',
  'invalid-path': 'its name holds characters that are not read',
  symlink: 'a link, which is not followed',
  submodule: 'a submodule with changes, and Salidium does not look into submodules',
  'too-large': 'too large to read',
  binary: 'not UTF-8 text',
  'not-text': 'not UTF-8 text',
  'lone-carriage-return': 'it has line ends that cannot be counted',
  collision: 'its name differs from another file only in capital letters or accents',
};
const leftOut = (reason: string): string => LEFT_OUT[reason] ?? 'not a plain file';

/** Whether the file is the same in git, not only in what is shown of it. */
const same = (a: ManifestFile, b: ManifestFile): boolean =>
  a.sha256 === b.sha256 && a.blob === b.blob;

/** What the change of a file holds that nobody sees here, or null. */
function unseen(before: ManifestFile | undefined, after: ManifestFile): string | null {
  if (before?.sha256 === after.sha256)
    // Without anything hidden the bytes differ in a way that no reader sees.
    return after.redactions.length > 0 ? 'the change is inside a value that is hidden here' : null;
  const line = after.redactions.find((r) => r.code !== undefined)?.line;
  return line === undefined ? null : `code on line ${line} is hidden here together with a secret`;
}

export function snapshotChanges(
  before: OpenSnapshot,
  after: OpenSnapshot,
  wanted: (path: string) => boolean = () => true,
): SnapshotChanges {
  const paths: string[] = [];
  const notRead: NotRead[] = [];
  const note = (path: string, reason: string): void => {
    notRead.push({ path: shownPath(Buffer.from(path)), reason });
  };
  const old = new Map(before.manifest.files.map((f) => [f.path, f]));
  const oldLeftOut = new Map(before.manifest.dropped.map((d) => [d.path, d]));
  const now = new Set(after.manifest.files.map((f) => f.path));
  const nowLeftOut = new Set(after.manifest.dropped.map((d) => d.path));

  for (const file of after.manifest.files) {
    const was = old.get(file.path);
    if ((was && same(was, file)) || !wanted(file.path)) continue;
    paths.push(file.path);
    const why = unseen(was, file);
    if (why !== null) note(file.path, why);
    else if (oldLeftOut.has(file.path)) note(file.path, 'what it held before was not read');
  }
  for (const { path } of before.manifest.files)
    if (!now.has(path) && !nowLeftOut.has(path) && wanted(path)) paths.push(path);
  for (const file of after.manifest.dropped) {
    const was = oldLeftOut.get(file.path);
    if ((was && was.reason === file.reason && was.blob === file.blob) || !wanted(file.path))
      continue;
    note(file.path, leftOut(file.reason));
  }
  for (const { path } of before.manifest.dropped)
    if (!nowLeftOut.has(path) && !now.has(path) && wanted(path))
      note(path, 'deleted, and it was not read before');
  return { paths: paths.sort(), notRead };
}
