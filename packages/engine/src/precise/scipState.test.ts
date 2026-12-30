import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadPreciseRuntime } from '../index.ts';
import { buildSnapshot, openSnapshot } from '../repo/snapshot.ts';
import {
  encodeScipIndex,
  importScipFileToRepo,
  SCIP_CACHE_FILE,
  SCIP_FILES_FILE,
  SCIP_SYMBOL_KIND,
  SCIP_SYMBOL_ROLE,
} from './scip.ts';

/*
 * A SCIP index names its files by path only. It was used for whatever stood at that path later, and
 * answered "complete" for calls that were not there when it was made.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-scip-state-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const REPO_ID = '0123456789abcdef';
let count = 0;

function repository(files: Record<string, string>) {
  const base = join(root, String(++count));
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('config', 'core.autocrlf', 'false');
  const write = (more: Record<string, string>) => {
    for (const [path, text] of Object.entries(more)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  };
  const snapshotsRoot = join(base, 'snapshots');
  const commit = async () => {
    git('add', '-A', '-f');
    git('commit', '-qm', 'state');
    const built = await buildSnapshot({ repoRoot: repo, snapshotsRoot, repoId: REPO_ID });
    return openSnapshot(built.dir);
  };
  write(files);
  return { base, repo, snapshotsRoot, write, commit };
}

/** An index with one function in the first line of each file. */
function indexOf(base: string, paths: readonly string[]): string {
  const file = join(base, 'made.scip');
  const symbol = (path: string) => `rust-analyzer cargo app 0.1.0 ${path.replace(/\W/g, '_')}().`;
  writeFileSync(
    file,
    encodeScipIndex({
      metadata: {
        version: 0,
        toolInfo: { name: 'rust-analyzer', version: '1.0.0', arguments: [] },
        projectRoot: 'file:///repo',
        textDocumentEncoding: 1,
      },
      documents: paths.map((path) => ({
        relativePath: path,
        language: 'rust',
        positionEncoding: 1,
        occurrences: [
          {
            range: [0, 7, 10],
            enclosingRange: [0, 0, 0, 15],
            symbol: symbol(path),
            symbolRoles: SCIP_SYMBOL_ROLE.Definition,
            syntaxKind: 0,
          },
        ],
        symbols: [
          {
            symbol: symbol(path),
            kind: SCIP_SYMBOL_KIND.Function,
            displayName: 'pay',
            enclosingSymbol: '',
            relationships: [],
          },
        ],
      })),
      externalSymbols: [],
    }),
  );
  return file;
}

async function load(r: ReturnType<typeof repository>, snapshot: ReturnType<typeof openSnapshot>) {
  const { loadRepoScipPrecise } = await loadPreciseRuntime();
  return loadRepoScipPrecise(r.repo, snapshot, r.snapshotsRoot, REPO_ID);
}

const importIt = (r: ReturnType<typeof repository>, scipPath: string, startedAt?: number) =>
  importScipFileToRepo({
    scipPath,
    repoRoot: r.repo,
    repoId: REPO_ID,
    snapshotsRoot: r.snapshotsRoot,
    ...(startedAt === undefined ? {} : { startedAt }),
  });

describe('a SCIP index and the state of the files it was made for', () => {
  it('fits a file that has not changed, whatever has to be cleaned in it', async () => {
    const key = ['sk', 'live', 'q8Zr2Tn6Yb4Wc9Vd1Xe7Hf3K'].join('_');
    const files = {
      'src/plain.rs': 'pub fn pay() {}\n',
      'src/windows.rs': 'pub fn pay() {}\r\n// second line\r\n',
      'src/marked.rs': '\uFEFFpub fn pay() {}\n',
      'src/secret.rs': `pub fn pay() {}\nconst API_KEY: &str = "${key}";\n`,
    };
    const r = repository(files);
    const snapshot = await r.commit();
    expect(importIt(r, indexOf(r.base, Object.keys(files))).ok).toBe(true);
    const loaded = await load(r, snapshot);
    expect(loaded).toMatchObject({ ok: true, notes: [] });
    if (!loaded?.ok) return;
    expect(loaded.summary).toMatchObject({ matchedDocuments: 4, oldFiles: [] });
    expect(loaded.index.buildComplete).toBe(true);
  });

  it('is left out for a file that was changed and committed after it', async () => {
    const r = repository({ 'src/a.rs': 'pub fn pay() {}\n', 'src/b.rs': 'pub fn pay() {}\n' });
    await r.commit();
    importIt(r, indexOf(r.base, ['src/a.rs', 'src/b.rs']));
    r.write({ 'src/b.rs': 'pub fn pay() { crate::a::pay() }\n', 'src/c.rs': 'pub fn c() {}\n' });
    const loaded = await load(r, await r.commit());
    expect(loaded?.ok).toBe(true);
    if (!loaded?.ok) return;
    expect(loaded.index.buildComplete).toBe(false);
    expect(loaded.index.declsInFile('src/b.rs')).toEqual([]);
    expect(loaded.notes).toEqual([
      'The SCIP index is old for 1 file (src/b.rs). Salidium uses names there. To renew the index, run `salidium scip build`.',
      'The SCIP index has nothing about 1 file (src/c.rs). Salidium uses names there.',
    ]);
  });

  it('is not used at all when every file has changed', async () => {
    const r = repository({ 'src/a.rs': 'pub fn pay() {}\n' });
    await r.commit();
    importIt(r, indexOf(r.base, ['src/a.rs']));
    r.write({ 'src/a.rs': 'pub fn other() {}\n' });
    const loaded = await load(r, await r.commit());
    expect(loaded).toMatchObject({ ok: false, reason: 'old-index' });
    expect(loaded?.notes[0]).toContain('The SCIP index is old for 1 file (src/a.rs).');
  });

  it('is not used when it was stored by 0.10.0, which kept no state of the files', async () => {
    const r = repository({ 'src/a.rs': 'pub fn pay() {}\n' });
    const snapshot = await r.commit();
    importIt(r, indexOf(r.base, ['src/a.rs']));
    rmSync(join(r.snapshotsRoot, REPO_ID, SCIP_FILES_FILE));
    const loaded = await load(r, snapshot);
    expect(loaded).toMatchObject({ ok: false, reason: 'old-index' });
    expect(loaded?.notes[0]).toMatch(/did not record .* run `salidium scip build`\.$/);
  });

  it('is not used when another index lies in its place', async () => {
    const r = repository({ 'src/a.rs': 'pub fn pay() {}\n', 'src/b.rs': 'pub fn pay() {}\n' });
    const snapshot = await r.commit();
    importIt(r, indexOf(r.base, ['src/a.rs', 'src/b.rs']));
    const other = indexOf(r.base, ['src/a.rs']);
    execFileSync('cp', [other, join(r.snapshotsRoot, REPO_ID, SCIP_CACHE_FILE)]);
    expect(await load(r, snapshot)).toMatchObject({ ok: false, reason: 'old-index' });
  });

  it('does not speak for a file that was saved while it was made, or after it', async () => {
    const r = repository({ 'src/a.rs': 'pub fn pay() {}\n', 'src/b.rs': 'pub fn pay() {}\n' });
    const snapshot = await r.commit();
    const before = Date.now() / 1000 - 600;
    const made = indexOf(r.base, ['src/a.rs', 'src/b.rs']);
    utimesSync(join(r.repo, 'src/a.rs'), before - 60, before - 60);
    utimesSync(made, before, before);
    importIt(r, made);
    const loaded = await load(r, snapshot);
    expect(loaded?.ok && loaded.summary.oldFiles).toEqual(['src/b.rs']);
    // The same through `scip build`, which knows when the indexer was started.
    importIt(r, made, Date.now() - 3_600_000);
    expect(await load(r, snapshot)).toMatchObject({ ok: false, reason: 'old-index' });
  });
});
