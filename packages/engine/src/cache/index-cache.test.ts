import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { extractLinks, getSharedLinkFileCache, LinkFileCache } from '../links/extract.ts';
import {
  buildSnapshot,
  type OpenSnapshot,
  openSnapshot,
  removeSnapshots,
} from '../repo/snapshot.ts';
import type { SymbolIndex } from '../symbols/symbols.ts';
import {
  computeManifestSha256,
  loadLinkBlobCache,
  loadOrBuildIndexCache,
  repoLinkBlobCachePath,
  saveLinkBlobCache,
  snapshotIndexCachePath,
} from './index-cache.ts';

const root = mkdtempSync(join(tmpdir(), 'salidium-index-cache-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const REPO_ID = '00000000000000a1';

async function snapshotOf(
  name: string,
  files: Record<string, string>,
  at = { snapshotsRoot: join(root, `${name}-snapshots`), repoId: REPO_ID },
): Promise<OpenSnapshot> {
  const repo = join(root, name);
  mkdirSync(join(repo, 'src'), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  for (const [path, text] of Object.entries(files)) writeFileSync(join(repo, path), text);
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  const built = await buildSnapshot({ repoRoot: repo, ...at });
  return openSnapshot(built.dir);
}

describe('a stored symbol index', () => {
  /*
   * 0.10.1 read a function whose return type is written out as an object as if it had no body. An
   * index it stored for a commit has the same gap, so it is made again rather than used.
   */
  it('of an earlier scanner is made again', async () => {
    const snapshot = await snapshotOf('stored', {
      'src/price.ts':
        'export function price(a: number): { total: number } {\n  return { total: a };\n}\n',
    });
    const load = () => loadOrBuildIndexCache({ sourceId: REPO_ID, snapshot });
    expect(load().cacheHit).toBe(false);
    expect(load().cacheHit).toBe(true);

    const path = snapshotIndexCachePath(snapshot.dir);
    const stored = readFileSync(path);
    createHash('sha256')
      .update(
        `slix-v1\0${REPO_ID}\0${snapshot.commit}\0${snapshot.manifest.rulesVersion}\0${computeManifestSha256(snapshot)}`,
      )
      .digest()
      .copy(stored, 8);
    writeFileSync(path, stored, { mode: 0o600 });
    const again = load();
    expect(again.missReason).toBe('key-mismatch');
    expect(again.symbols.declsInFile('src/price.ts').map((d) => d.name)).toContain('price');
    expect(load().cacheHit).toBe(true);
  });

  /*
   * The names of `export { a as b } from` are a Map, and JSON wrote it as `{}`. Every later command on
   * that commit then failed with "re.names.has is not a function".
   */
  it('gives back the names a file exports on', async () => {
    const snapshot = await snapshotOf('reexports', {
      'src/pay.ts': 'export function total(a: number): number {\n  return a;\n}\n',
      'src/index.ts': "export { total as sum } from './pay';\n",
      'src/use.ts': "import { sum } from './index';\nexport const n = () => sum(1);\n",
    });
    const load = () => loadOrBuildIndexCache({ sourceId: REPO_ID, snapshot });
    const built = load();
    const loaded = load();
    expect(loaded.cacheHit).toBe(true);
    expect(loaded.symbols.toCachePayload()).toEqual(built.symbols.toCachePayload());

    // An edit is read on top of the stored index, and asks it what `index.ts` exports on.
    const edited = (base: SymbolIndex) =>
      base.withWorkingTreeOverlay({
        overrides: {
          'src/use.ts': "import { sum } from './index';\nexport const m = () => sum(2);\n",
        },
        deleted: [],
      });
    expect(edited(loaded.symbols).stats.resolved).toEqual(edited(built.symbols).stats.resolved);
  });

  it('gives back everything else it was made with, in every language', async () => {
    const snapshot = await snapshotOf('languages', {
      'package.json':
        '{"name":"@acme/shop","main":"src/index.ts","exports":{".":"./src/index.ts"},"dependencies":{"left":"^1.0.0"}}\n',
      'go.mod': 'module example.test/shop\n',
      'Cargo.toml': '[package]\nname = "shop-core"\nversion = "0.1.0"\n',
      'pyproject.toml': '[project]\nname = "shop"\ndependencies = ["flask>=3"]\n',
      'src/index.ts': "export * from './a';\nexport { b as c, default } from './b';\n",
      'src/a.ts':
        "import left from 'left';\nexport class A {\n  run() {\n    return left();\n  }\n}\n",
      'src/b.ts': 'export function b() {}\nexport default b;\n',
      'src/lib.rs': 'pub mod deep;\npub use crate::deep::{run as go, stop};\n',
      'src/deep.rs':
        'pub trait T {}\npub struct S;\nimpl T for S {}\npub fn run() {}\npub fn stop() {}\n',
      'src/__init__.py': 'from .pay import total as amount\nfrom .pay import *\n',
      'src/pay.py': '@app.get("/pay")\ndef total(a):\n    return a\n',
      'src/main.go': 'package main\n\nfunc main() { run() }\nfunc run() {}\n',
    });
    const linkBlobCachePath = join(root, 'languages-links', 'links-blobs.slix');
    const load = () =>
      loadOrBuildIndexCache({
        sourceId: REPO_ID,
        snapshot,
        linkBlobCachePath,
        linkOptions: { fileCache: new LinkFileCache() },
      });
    const built = load();
    const loaded = load();
    expect(loaded.cacheHit).toBe(true);
    expect(loaded.symbols.toCachePayload()).toEqual(built.symbols.toCachePayload());
    expect(loaded.sourceLinks).toEqual(built.sourceLinks);

    const first = new LinkFileCache();
    extractLinks(REPO_ID, snapshot, { fileCache: first });
    const path = join(root, 'links-again', 'links-blobs.slix');
    const rules = snapshot.manifest.rulesVersion;
    expect(saveLinkBlobCache(path, rules, snapshot, first)).toBe(true);
    const second = new LinkFileCache();
    expect(loadLinkBlobCache(path, rules, second).hit).toBe(true);
    expect(second.exportEntries(snapshot)).toEqual(first.exportEntries(snapshot));
  });
});

/*
 * What is stored beside the copies of the code holds names, paths and addresses from it. After a
 * repository was removed, none of that may be left, also not in what is stored for another one.
 */
describe('what is stored for a repository that was removed', () => {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  /** The files below a folder that hold a word, packed or not. */
  const holding = (dir: string, word: string): string[] =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => {
        const bytes = readFileSync(path);
        const at = bytes.indexOf(magic);
        const text =
          at < 0 ? bytes : Buffer.concat([bytes, zstdDecompressSync(bytes.subarray(at))]);
        return text.includes(word);
      });
  const filesOf = (word: string) => ({
    'package.json': `{"name":"${word}-app"}\n`,
    'src/app.ts': `app.get('/api/${word}/invoice', (req, res) => res.end());\n`,
  });
  const QUOKKA = '00000000000000a2';
  const OTHER = '00000000000000a3';

  async function indexed(word: string, snapshotsRoot: string, repoId: string) {
    const snapshot = await snapshotOf(`${word}-${basename(snapshotsRoot)}`, filesOf(word), {
      snapshotsRoot,
      repoId,
    });
    const linkBlobCachePath = repoLinkBlobCachePath(snapshotsRoot, repoId) as string;
    const index = () => loadOrBuildIndexCache({ sourceId: repoId, snapshot, linkBlobCachePath });
    index();
    return { snapshot, index, linkBlobCachePath };
  }

  it('is not in the files of a repository that the same program opened later', async () => {
    const snapshotsRoot = join(root, 'later');
    await indexed('quokka', snapshotsRoot, QUOKKA);
    const other = await indexed('zebrafish', snapshotsRoot, OTHER);
    expect(holding(join(snapshotsRoot, OTHER), 'zebrafish')).toContain(other.linkBlobCachePath);
    expect(holding(join(snapshotsRoot, OTHER), 'quokka')).toEqual([]);
  });

  it('is gone from the files that an earlier version stored for others', async () => {
    const snapshotsRoot = join(root, 'earlier');
    await indexed('quokka', snapshotsRoot, QUOKKA);
    const other = await indexed('zebrafish', snapshotsRoot, OTHER);
    // 0.10.1 stored what it knew of every repository in the file of each.
    writeFileSync(other.linkBlobCachePath, 'quokka');
    removeSnapshots(snapshotsRoot, QUOKKA);
    expect(holding(snapshotsRoot, 'quokka')).toEqual([]);
  });

  it('is not written again by a program that was still reading its copy', async () => {
    const snapshotsRoot = join(root, 'still-reading');
    const { snapshot, linkBlobCachePath } = await indexed('quokka', snapshotsRoot, QUOKKA);
    const texts = new Map(snapshot.manifest.files.map((f) => [f.path, snapshot.read(f.path)]));
    const inMemory: OpenSnapshot = { ...snapshot, read: (path) => texts.get(path) ?? null };
    removeSnapshots(snapshotsRoot, QUOKKA);
    getSharedLinkFileCache().clear();
    loadOrBuildIndexCache({ sourceId: QUOKKA, snapshot: inMemory, linkBlobCachePath });
    expect(existsSync(join(snapshotsRoot, QUOKKA))).toBe(false);
  });
});
