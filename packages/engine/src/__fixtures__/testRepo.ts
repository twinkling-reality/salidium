import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildSnapshot, type OpenSnapshot, openSnapshot } from '../repo/snapshot.ts';
import { createWorkingTreeOverlay, type WorkingTreeOverlay } from '../repo/working-tree.ts';

export const REPO_ID = '00000000000000a1';

/** Text by path; null deletes the file. */
export type Files = Record<string, string | null>;

/** A made-up repository in a temporary folder, with one commit that holds `files`. */
export class TestRepo {
  readonly dir: string;
  private readonly snapshots: string;

  constructor(files: Files) {
    const root = mkdtempSync(join(tmpdir(), 'salidium-test-repo-'));
    this.dir = join(root, 'repo');
    this.snapshots = join(root, 'snapshots');
    mkdirSync(this.dir);
    this.git('init', '-q', '-b', 'main');
    this.git('config', 'user.email', 'test@example.invalid');
    this.git('config', 'user.name', 'Test');
    this.commit(files);
  }

  git(...args: string[]): void {
    execFileSync('git', ['-C', this.dir, ...args], { stdio: 'ignore' });
  }

  write(files: Files): void {
    for (const [path, text] of Object.entries(files)) {
      const to = join(this.dir, path);
      if (text === null) rmSync(to);
      else {
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, text);
      }
    }
  }

  commit(files: Files): void {
    this.write(files);
    this.git('add', '-A', '-f');
    this.git('commit', '-q', '--allow-empty', '-m', 'commit');
  }

  async snapshot(): Promise<OpenSnapshot> {
    const built = await buildSnapshot({
      repoRoot: this.dir,
      snapshotsRoot: this.snapshots,
      repoId: REPO_ID,
    });
    return openSnapshot(built.dir);
  }

  /** The edits on disk since the last commit. */
  edits(base: OpenSnapshot): WorkingTreeOverlay {
    const overlay = createWorkingTreeOverlay(this.dir, base);
    if (!overlay) throw new Error('no working tree');
    overlay.refresh(true);
    return overlay;
  }

  remove(): void {
    rmSync(dirname(this.dir), { recursive: true, force: true });
  }
}
