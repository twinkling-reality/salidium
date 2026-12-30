/**
 * What the Explorer says about the index it uses: when this version has no compiler index, and when
 * the index of the uncommitted edits could not be made.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LoadedPrecise } from '../../../engine/src/precise/cache.ts';
import { type DaemonHandle, startDaemon } from '../daemon.ts';

const fails = vi.hoisted(() => ({ commit: null as string | null, edits: null as string | null }));
vi.mock('../../../engine/src/precise/cache.ts', async (load) => {
  const real = await load<typeof import('../../../engine/src/precise/cache.ts')>();
  const none = (failure: string) =>
    ({ index: null, failure, reused: false, ms: 0 }) as unknown as LoadedPrecise;
  return {
    ...real,
    loadOrBuildPrecise: async (...args: Parameters<typeof real.loadOrBuildPrecise>) =>
      fails.commit ? none(fails.commit) : real.loadOrBuildPrecise(...args),
    buildWorkingTreePrecise: async (...args: Parameters<typeof real.buildWorkingTreePrecise>) =>
      fails.edits ? none(fails.edits) : real.buildWorkingTreePrecise(...args),
  };
});

let root = '';
let daemon: DaemonHandle | null = null;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'salidium-index-status-'));
});
afterEach(async () => {
  await daemon?.stop();
  daemon = null;
  fails.commit = null;
  fails.edits = null;
  rmSync(root, { recursive: true, force: true });
});

interface Repo {
  repoId: string;
  preciseStatus: string;
  preciseNotes: string[];
  compilerBacked: boolean;
  compilerBuildComplete: boolean | null;
}

async function open() {
  const repo = join(root, 'shop');
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), '{ "name": "shop", "private": true }\n');
  writeFileSync(join(repo, 'src/pay.ts'), 'export function checkout(): number {\n  return 1;\n}\n');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args]);
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-qm', 'first');
  const handle = await startDaemon({ home: join(root, 'home'), port: 0 });
  daemon = handle;
  const headers = { Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json' };
  const post = async <T>(path: string, body: object): Promise<T> => {
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/explorer/${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    const answer = await res.json();
    expect({ path, status: res.status, answer }).toMatchObject({ status: 200 });
    return answer as T;
  };
  return { repo, post };
}

const upgrade = { wait: true, force: true };

describe('the index of the Explorer', () => {
  it('says that this version has none, and leaves nothing to try again', async () => {
    fails.commit = 'not-in-this-version';
    fails.edits = 'not-in-this-version';
    const { repo, post } = await open();
    const { repo: known } = await post<{ repo: Repo }>('repos/register', { path: repo });
    const answer = await post<{ repo: Repo }>('precise/upgrade', {
      repoId: known.repoId,
      ...upgrade,
    });
    expect(answer.repo).toMatchObject({
      preciseStatus: 'unavailable',
      compilerBacked: false,
      compilerBuildComplete: null,
      preciseNotes: [
        'The compiler index is not part of this version of Salidium. The name-based index is used instead.',
      ],
    });
  });

  it('does not show the index of the commit for edits that it does not know', async () => {
    const { repo, post } = await open();
    const { repo: known } = await post<{ repo: Repo }>('repos/register', { path: repo });
    const repoId = known.repoId;
    const clean = await post<{ repo: Repo }>('precise/upgrade', { repoId, ...upgrade });
    expect(clean.repo).toMatchObject({ preciseStatus: 'ready', compilerBuildComplete: true });

    fails.edits = 'timeout';
    writeFileSync(
      join(repo, 'src/new.ts'),
      "import { checkout } from './pay.js';\nexport function main(): number {\n  return checkout();\n}\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    const edited = await post<{ repo: Repo }>('precise/upgrade', { repoId, ...upgrade });
    expect(edited.repo).toMatchObject({
      preciseStatus: 'failed',
      compilerBacked: false,
      compilerBuildComplete: null,
      preciseNotes: [
        'The compiler index was not ready in time. The name-based index is used instead.',
      ],
    });
    const { impact } = await post<{
      impact: { affectedFiles: string[]; soundness: { complete: boolean } };
    }>('graph/impact', { repoId, symbol: 'checkout' });
    expect(impact.affectedFiles).toContain('src/new.ts');
    expect(impact.soundness.complete).toBe(false);
  });
});
