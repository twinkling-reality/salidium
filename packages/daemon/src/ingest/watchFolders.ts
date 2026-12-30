import {
  type Dirent,
  type FSWatcher,
  lstatSync,
  readdirSync,
  type Stats,
  statSync,
  watch,
} from 'node:fs';
import { basename, join, sep } from 'node:path';

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;
const isGone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes(codeOf(error) ?? '');

/**
 * Tells of each file that is new or changed below a folder.
 *
 * Linux has no such watch of its own. Node makes one out of a watch per folder, and when a folder that
 * comes later cannot be watched, at the limit of the system for example, Node throws where nobody can
 * catch it. That ended the daemon. Here the error stays with its folder, and the others go on.
 */
export class FolderWatch {
  private readonly folders = new Map<string, { watcher: FSWatcher; inode: number }>();
  private readonly unwatched = new Set<string>();
  private closed = false;
  private readonly root: string;
  private readonly tell: {
    onFile: (path: string) => void;
    onFailure: (error: unknown) => void;
    watchOne: typeof watch;
  };

  /** Throws when the folder itself cannot be watched. */
  constructor(
    root: string,
    tell: {
      onFile: (path: string) => void;
      onFailure: (error: unknown) => void;
      /** Test seam for the limit of the system. */
      watchOne?: typeof watch;
    },
  ) {
    this.root = root;
    this.tell = { watchOne: watch, ...tell };
    this.open(root, false, true);
  }

  get size(): number {
    return this.folders.size;
  }

  get isWhole(): boolean {
    return this.unwatched.size === 0;
  }

  close(): void {
    this.closed = true;
    for (const { watcher } of this.folders.values()) watcher.close();
    this.folders.clear();
    this.unwatched.clear();
  }

  /** Watches what could not be watched before, and tells of the files in it. */
  tryAgain(): void {
    for (const folder of [...this.unwatched]) {
      this.unwatched.delete(folder);
      if (this.at(folder)?.isDirectory()) this.open(folder, true);
    }
  }

  private open(folder: string, isNew: boolean, isStart = false): void {
    if (this.closed) return;
    try {
      const { ino: inode } = statSync(folder);
      const watcher = this.tell.watchOne(folder, (event, name) => {
        if (!name || this.closed) return;
        // A folder tells its own end under its own name. One that is made again at once can have the
        // same inode.
        if (event === 'rename' && String(name) === basename(folder)) {
          this.forget(folder);
          this.look(folder);
        }
        this.look(join(folder, String(name)));
      });
      watcher.on('error', (error) => this.fail(folder, error));
      this.folders.set(folder, { watcher, inode });
    } catch (error) {
      if (isStart) throw error;
      if (!isGone(error)) this.fail(folder, error);
      return;
    }
    // Read after the watch began, so that nothing falls between the two.
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      // Gone since, which the folder above tells, or for the periodic look.
      return;
    }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) this.open(path, isNew);
      else if (isNew) this.tell.onFile(path);
    }
  }

  /** What is there now, or nothing when it is gone or cannot be looked at. Only the root may be a link. */
  private at(path: string): Stats | undefined {
    try {
      return path === this.root ? statSync(path) : lstatSync(path);
    } catch {
      return undefined;
    }
  }

  private look(path: string): void {
    const there = this.at(path);
    const known = this.folders.get(path);
    if (there?.isDirectory()) {
      if (known?.inode === there.ino || this.unwatched.has(path)) return;
      this.forget(path);
      this.open(path, true);
      return;
    }
    if (known || this.unwatched.has(path)) this.forget(path);
    if (there) this.tell.onFile(path);
  }

  private fail(folder: string, error: unknown): void {
    if (this.closed) return;
    this.forget(folder);
    this.unwatched.add(folder);
    this.tell.onFailure(error);
  }

  private forget(folder: string): void {
    const isIn = (path: string) => path === folder || path.startsWith(folder + sep);
    for (const [path, { watcher }] of this.folders)
      if (isIn(path)) {
        watcher.close();
        this.folders.delete(path);
      }
    for (const path of this.unwatched) if (isIn(path)) this.unwatched.delete(path);
  }
}
