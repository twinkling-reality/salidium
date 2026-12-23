/**
 * Child process for the precise backend: `node child.ts <snapshotDir> <outFile> <commit> <limits>`.
 * Started by `run.ts` with a minimal environment, its own process group, a deadline and a memory
 * watch. Opens the snapshot read only (every read checked against the manifest), runs the
 * compiler over it, and writes the facts as JSON to `<outFile>` (created new, 0600).
 */
import { closeSync, existsSync, openSync, realpathSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSnapshot } from '../repo/snapshot.ts';
import { extractPrecise } from './extract.ts';

/** The compiler's own lib folder: the platform package installed beside `typescript`. */
export function bundledLibDir(): string | null {
  try {
    const pkg = realpathSync(fileURLToPath(import.meta.resolve('typescript/package.json')));
    const dir = join(
      dirname(dirname(pkg)),
      '@typescript',
      `typescript-${process.platform}-${process.arch}`,
      'lib',
    );
    return existsSync(join(dir, 'lib.d.ts')) ? realpathSync(dir) : null;
  } catch {
    return null;
  }
}

const [snapshotDir, outFile, commit, limitsJson] = process.argv.slice(2);
if (!snapshotDir || !outFile || !commit) {
  process.stderr.write('usage: child <snapshotDir> <outFile> <commit> [limits json]\n');
  process.exit(2);
}
let limits: {
  maxFiles?: number;
  maxDecls?: number;
  maxSites?: number;
  maxReadBytes?: number;
  maxTypes?: number;
} = {};
try {
  limits = limitsJson ? (JSON.parse(limitsJson) as typeof limits) : {};
} catch {
  process.exit(2);
}
const snapshot = openSnapshot(snapshotDir);
if (snapshot.commit !== commit) process.exit(3);
const facts = extractPrecise(snapshot, { commit, libDir: bundledLibDir(), ...limits });
const fd = openSync(outFile, 'wx', 0o600);
try {
  writeSync(fd, JSON.stringify(facts));
} finally {
  closeSync(fd);
}
