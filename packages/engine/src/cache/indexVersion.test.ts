import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { LinkFileCache } from '../links/extract.ts';
import { buildSnapshot, openSnapshot } from '../repo/snapshot.ts';
import {
  computeManifestSha256,
  INDEX_VERSION,
  loadLinkBlobCache,
  loadOrBuildIndexCache,
  repoLinkBlobCachePath,
  snapshotIndexCachePath,
} from './index-cache.ts';

/*
 * A stored index holds what the scanners of its day saw. The key named the rules for secrets and not the
 * scanners, so a better scanner left the old answers standing until the next commit.
 */

const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'salidium-index-version-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const REPO_ID = '00000000000000b2';

/** They ask the index and the links, and nothing of theirs is stored. */
const ONLY_READ = ['import-map.ts', 'module-cycles.ts', 'repo-imports.ts', 'resolve.ts'];

describe('the version of the stored index', () => {
  /**
   * When this fails, a file that makes the index has changed. If an index or the links of a file would now
   * come out differently, raise `INDEX_VERSION`; when in doubt, raise it, since the index is only made once
   * more. Then write down both values here.
   */
  it('was looked at when a scanner changed', () => {
    const files = ['views/src/lex.ts', 'views/src/sanitize.ts'];
    for (const dir of ['engine/src/symbols/', 'engine/src/links/'])
      for (const file of readdirSync(join(PACKAGES, dir)))
        if (file.endsWith('.ts') && !file.endsWith('.test.ts') && !ONLY_READ.includes(file))
          files.push(`${dir}${file}`);
    const hash = createHash('sha256');
    for (const file of files.sort())
      hash.update(
        `${file}\n${readFileSync(join(PACKAGES, file), 'utf8').replaceAll('\r\n', '\n')}\n`,
      );
    expect({ version: INDEX_VERSION, files: hash.digest('hex').slice(0, 16) }).toEqual({
      version: '2026-12-30.1',
      files: '5c67e26284b8bbc7',
    });
  });

  it('keeps an index and links of an earlier program from being used, and nothing of them stays', async () => {
    const repo = join(root, 'shop');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/price.ts'), 'export const price = (a: number) => a;\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    const snapshotsRoot = join(root, 'snapshots');
    const built = await buildSnapshot({ repoRoot: repo, snapshotsRoot, repoId: REPO_ID });
    const snapshot = openSnapshot(built.dir);
    const links = repoLinkBlobCachePath(snapshotsRoot, REPO_ID) as string;
    const load = () =>
      loadOrBuildIndexCache({ sourceId: REPO_ID, snapshot, linkBlobCachePath: links });
    const rules = snapshot.manifest.rulesVersion;
    const linksHit = () => loadLinkBlobCache(links, rules, new LinkFileCache(), false);
    load();
    expect(load().cacheHit).toBe(true);
    expect(linksHit().hit).toBe(true);

    const index = snapshotIndexCachePath(built.dir);
    const manifest = computeManifestSha256(snapshot);
    const names = () => [...readdirSync(built.dir), ...readdirSync(join(snapshotsRoot, REPO_ID))];
    const before = names();
    // 0.10.0 and 0.10.1 wrote the first word, and the states between them and this version the second.
    for (const word of ['slix-v1', 'slix-v2']) {
      asIf(index, `${word}\0${REPO_ID}\0${snapshot.commit}\0${rules}\0${manifest}`);
      asIf(links, `sllk-v1\0${rules}`);
      expect(linksHit()).toMatchObject({ hit: false, reason: 'key-mismatch' });
      expect(load()).toMatchObject({ cacheHit: false, missReason: 'key-mismatch', saved: true });
      expect(load().cacheHit).toBe(true);
      expect(linksHit().hit).toBe(true);
      expect(names()).toEqual(before);
    }
  });
});

/** Gives a stored file the key that an earlier program gave it. */
function asIf(path: string, key: string): void {
  const stored = readFileSync(path);
  createHash('sha256').update(key).digest().copy(stored, 8);
  writeFileSync(path, stored, { mode: statSync(path).mode & 0o777 });
}
