import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as views from '@salidium/views';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadIndexCache,
  loadLinkBlobCache,
  loadOrBuildIndexCache,
  repoLinkBlobCachePath,
  snapshotIndexCachePath,
} from '../cache/index-cache.ts';
import { LinkFileCache } from '../links/extract.ts';
import { buildSnapshot, openSnapshot, RULES_VERSION } from './snapshot.ts';

/*
 * A stored copy holds what the rules of its day let through. The version used to be a hash of five
 * functions, and the tables of names and shapes stand outside them, so a better table reached no
 * copy that was already there.
 */

const VIEWS = fileURLToPath(new URL('../../../views/src/', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'salidium-rules-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const REPO_ID = '0123456789abcdef';

function repository(name: string, files: Record<string, string>): string {
  const repo = join(root, name);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  return repo;
}

describe('the version of the rules', () => {
  /**
   * When this fails, a file with rules has changed. If a copy made before would now be cleaned
   * differently, raise `SNAPSHOT_RULES_VERSION`. Then write down both values here.
   */
  it('was looked at when a file with rules changed', () => {
    const hash = createHash('sha256');
    const files = readdirSync(VIEWS).filter((f) =>
      /^(?:exclude|redact.*|sensitive.*)\.ts$/.test(f),
    );
    for (const file of files.filter((f) => !f.endsWith('.test.ts')).sort()) {
      hash.update(`${file}\n${readFileSync(join(VIEWS, file), 'utf8').replaceAll('\r\n', '\n')}\n`);
    }
    expect({
      version: views.SNAPSHOT_RULES_VERSION,
      files: hash.digest('hex').slice(0, 16),
    }).toEqual({ version: '2026-12-29.8', files: 'c99592a073e81d24' });
    expect(RULES_VERSION).toContain(views.SNAPSHOT_RULES_VERSION);
  });
});

describe('what was stored under older rules', () => {
  const files = {
    'package.json': '{ "name": "shop", "type": "module" }\n',
    'src/pay.ts': 'export const LIMIT = 1;\n',
  };

  it('is made anew: the copy, the index beside it and the links of the repository', async () => {
    const repo = repository('copy', files);
    const snapshotsRoot = join(root, 'snapshots');
    const build = () => buildSnapshot({ repoRoot: repo, snapshotsRoot, repoId: REPO_ID });
    const first = await build();
    const links = repoLinkBlobCachePath(snapshotsRoot, REPO_ID) as string;
    const made = loadOrBuildIndexCache({
      sourceId: 'shop',
      snapshot: openSnapshot(first.dir),
      linkBlobCachePath: links,
    });
    expect(made.saved).toBe(true);
    expect((await build()).reused).toBe(true);

    // The same copy as a release with other rules would have left it.
    const manifestPath = join(first.dir, 'manifest.json');
    const manifest = readFileSync(manifestPath, 'utf8');
    writeFileSync(manifestPath, manifest.replace(RULES_VERSION, 'be12b27afd8ca303'));
    const old = openSnapshot(first.dir);
    expect(
      loadIndexCache(snapshotIndexCachePath(first.dir), {
        sourceId: 'shop',
        snapshot: old,
        unlinkCorrupt: false,
      }),
    ).toMatchObject({ hit: false, reason: 'key-mismatch' });
    expect(loadLinkBlobCache(links, 'be12b27afd8ca303', new LinkFileCache(), false)).toMatchObject({
      hit: false,
      reason: 'key-mismatch',
    });

    const again = await build();
    expect(again.reused).toBe(false);
    expect(openSnapshot(again.dir).manifest.rulesVersion).toBe(RULES_VERSION);
    // The folder was replaced as a whole, so nothing of the index or the facts beside it is left.
    expect(
      readdirSync(again.dir).filter((f) => f.endsWith('.slix') || f === 'precise.json'),
    ).toEqual([]);
  });
});

describe('compiler facts, also from an imported file', () => {
  afterEach(() => {
    vi.doUnmock('@salidium/views');
    vi.resetModules();
  });

  it('name the rules their text was cleaned with, so other rules refuse them', async () => {
    const here = (await import('../precise/extract-types.ts')).ANALYZER;
    vi.resetModules();
    vi.doMock('@salidium/views', () => ({ ...views, SNAPSHOT_RULES_VERSION: '2020-01-01.1' }));
    const older = (await import('../precise/extract-types.ts')).ANALYZER;
    expect(older).toMatch(/analyzer [0-9a-f]{16}$/);
    expect(older).not.toBe(here);
  });
});
