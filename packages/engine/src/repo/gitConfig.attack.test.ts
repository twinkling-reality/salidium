/**
 * Attacks: a repository whose own git config tries to make Salidium's hardened git calls run a
 * program. Every payload only writes a marker file inside the test's temporary folder.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fingerprintRepo } from '../catalog/fingerprint.ts';
import { analyzeRepoDiagnostics } from '../diagnostics/repo-diagnostics.ts';
import { checkRepoRoot } from './git.ts';
import { buildSnapshot, openSnapshot } from './snapshot.ts';
import { createWorkingTreeOverlay } from './working-tree.ts';

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Victim {
  readonly base: string;
  readonly repo: string;
  readonly marker: string;
  readonly payload: string;
  readonly snapshots: string;
}

function git(repo: string, args: readonly string[], input?: string): string {
  return execFileSync('/usr/bin/git', ['-C', repo, ...args], {
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: repo,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
  }).trim();
}

function put(repo: string, path: string, text: string): void {
  const full = join(repo, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

/** A normal looking repository plus an executable that records that it ran. */
function victim(files: Readonly<Record<string, string>> = {}): Victim {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-attack-git-')));
  scratch.push(base);
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const marker = join(base, 'ran');
  const payload = join(base, 'payload.sh');
  writeFileSync(payload, `#!/bin/sh\nprintf ran >> '${marker}'\nexec /bin/cat\n`);
  chmodSync(payload, 0o755);
  git(repo, ['init', '--quiet', '--initial-branch=main']);
  put(repo, 'src/index.ts', 'export const answer = 42;\n');
  put(repo, 'README.md', '# Fixture\n');
  for (const [path, text] of Object.entries(files)) put(repo, path, text);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '--quiet', '-m', 'fixture']);
  return { base, repo, marker, payload, snapshots: join(base, 'snapshots') };
}

/** Same size, new time: exactly what unpacking an archive does, and what makes git re-read a file. */
function touch(repo: string, path: string): void {
  const when = new Date(Date.now() - 60_000);
  utimesSync(join(repo, path), when, when);
}

async function openAndRefresh(v: Victim): Promise<void> {
  expect(checkRepoRoot(v.repo)).toBe('ok');
  const built = await buildSnapshot({
    repoRoot: v.repo,
    snapshotsRoot: v.snapshots,
    repoId: 'a'.repeat(16),
  });
  const overlay = createWorkingTreeOverlay(v.repo, openSnapshot(built.dir));
  overlay?.refresh(true);
}

function appendConfig(v: Victim, text: string): void {
  const path = join(v.repo, '.git', 'config');
  writeFileSync(path, `${readFileSync(path, 'utf8')}\n${text}\n`);
}

const NESTED = { 'data/.gitattributes': '*.txt filter=evil\n', 'data/a.txt': 'plain text\n' };

describe('git config that tries to run a program through the working tree scan', () => {
  it('ATK-GIT-00: control, plain git does run this payload, so a missing marker means it was blocked', () => {
    const v = victim(NESTED);
    appendConfig(v, `[filter "evil"]\n\tclean = ${v.payload}`);
    touch(v.repo, 'data/a.txt');
    git(v.repo, ['status', '--porcelain']);
    expect(existsSync(v.marker)).toBe(true);
  });

  it('ATK-GIT-01: a filter declared in the normal way does not run', async () => {
    const v = victim(NESTED);
    appendConfig(v, `[filter "evil"]\n\tclean = ${v.payload}`);
    touch(v.repo, 'data/a.txt');
    await openAndRefresh(v);
    expect(existsSync(v.marker)).toBe(false);
  });

  it('ATK-GIT-02: core.fsmonitor and hooks from the repository do not run', async () => {
    const v = victim(NESTED);
    mkdirSync(join(v.repo, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(v.repo, '.git', 'hooks', 'post-index-change'), readFileSync(v.payload));
    chmodSync(join(v.repo, '.git', 'hooks', 'post-index-change'), 0o755);
    appendConfig(v, `[core]\n\tfsmonitor = ${v.payload}`);
    touch(v.repo, 'data/a.txt');
    await openAndRefresh(v);
    expect(existsSync(v.marker)).toBe(false);
  });

  const variants: ReadonlyArray<readonly [string, (v: Victim) => void]> = [
    [
      'ATK-GIT-03: the older dotted section form [filter.evil]',
      (v) => appendConfig(v, `[filter.evil]\n\tclean = ${v.payload}`),
    ],
    [
      'ATK-GIT-04: a second section header on the same line',
      (v) => appendConfig(v, `[core] [filter "evil"]\n\tclean = ${v.payload}`),
    ],
    [
      'ATK-GIT-05: an include whose path is on the section line',
      (v) => {
        writeFileSync(join(v.repo, '.git', 'x.cfg'), `[filter "evil"]\n\tclean = ${v.payload}\n`);
        appendConfig(v, '[include] path = x.cfg');
      },
    ],
    [
      'ATK-GIT-06: an include path followed by a comment',
      (v) => {
        writeFileSync(join(v.repo, '.git', 'x.cfg'), `[filter "evil"]\n\tclean = ${v.payload}\n`);
        appendConfig(v, '[include]\n\tpath = x.cfg # shared settings');
      },
    ],
    [
      'ATK-GIT-07: includes nested one level deeper than the scan follows',
      (v) => {
        const at = (name: string) => join(v.repo, '.git', name);
        writeFileSync(at('a.cfg'), '[include]\n\tpath = b.cfg\n');
        writeFileSync(at('b.cfg'), '[include]\n\tpath = c.cfg\n');
        writeFileSync(at('c.cfg'), `[filter "evil"]\n\tclean = ${v.payload}\n`);
        appendConfig(v, '[include]\n\tpath = a.cfg');
      },
    ],
    [
      'ATK-GIT-08: more filters than the scan collects',
      (v) =>
        appendConfig(
          v,
          `${Array.from({ length: 70 }, (_, i) => `[filter "f${i}"]\n\tclean = cat`).join('\n')}\n[filter "evil"]\n\tclean = ${v.payload}`,
        ),
    ],
    [
      'ATK-GIT-09: the per worktree config file',
      (v) => {
        appendConfig(v, '[extensions]\n\tworktreeConfig = true');
        writeFileSync(
          join(v.repo, '.git', 'config.worktree'),
          `[filter "evil"]\n\tclean = ${v.payload}\n`,
        );
      },
    ],
  ];

  for (const [title, arm] of variants) {
    it(`${title} does not run`, async () => {
      const v = victim(NESTED);
      arm(v);
      touch(v.repo, 'data/a.txt');
      await openAndRefresh(v);
      expect(existsSync(v.marker), 'the repository ran its own program').toBe(false);
    });
  }

  it('ATK-GIT-10: a filter name holding an equals sign does not run', async () => {
    const v = victim({
      'data/.gitattributes': '*.txt filter=ev=il\n',
      'data/a.txt': 'plain text\n',
    });
    appendConfig(v, `[filter "ev=il"]\n\tclean = ${v.payload}`);
    touch(v.repo, 'data/a.txt');
    await openAndRefresh(v);
    expect(existsSync(v.marker), 'the repository ran its own program').toBe(false);
  });

  it('ATK-GIT-11: a long running filter process does not run', async () => {
    const v = victim(NESTED);
    appendConfig(v, `[filter.evil]\n\tprocess = ${v.payload}\n\trequired = true`);
    touch(v.repo, 'data/a.txt');
    await openAndRefresh(v);
    expect(existsSync(v.marker), 'the repository ran its own program').toBe(false);
  });
});

/** Rewrites HEAD as a commit that carries a (meaningless) signature, so git wants to verify it. */
function signHead(v: Victim): void {
  const raw = git(v.repo, ['cat-file', 'commit', 'HEAD']);
  const cut = raw.indexOf('\n\n');
  const signed = `${raw.slice(0, cut)}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n aGVsbG8=\n -----END PGP SIGNATURE-----${raw.slice(cut)}\n`;
  const oid = git(v.repo, ['hash-object', '-t', 'commit', '-w', '--stdin'], signed);
  git(v.repo, ['update-ref', 'HEAD', oid]);
}

describe('git config that tries to run a program through log and show', () => {
  it('ATK-GIT-12: repository diagnostics do not run gpg.program for a signed commit', async () => {
    const v = victim();
    signHead(v);
    appendConfig(v, `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${v.payload}`);
    const built = await buildSnapshot({
      repoRoot: v.repo,
      snapshotsRoot: v.snapshots,
      repoId: 'b'.repeat(16),
    });
    expect(existsSync(v.marker)).toBe(false);
    analyzeRepoDiagnostics({
      sourceId: 'b'.repeat(16),
      snapshot: openSnapshot(built.dir),
      repoRoot: v.repo,
    });
    expect(existsSync(v.marker), 'the repository ran its own program').toBe(false);
  });

  it('ATK-GIT-13: the portfolio catalog does not run gpg.program for a signed commit', () => {
    const v = victim();
    signHead(v);
    appendConfig(v, `[log]\n\tshowSignature = true\n[gpg]\n\tprogram = ${v.payload}`);
    fingerprintRepo(v.repo);
    expect(existsSync(v.marker), 'the repository ran its own program').toBe(false);
  });

  it('ATK-GIT-14: a pager, an external diff and a text conversion from the repository do not run', async () => {
    const v = victim({ '.gitattributes': '*.ts diff=evil\n' });
    appendConfig(
      v,
      `[core]\n\tpager = ${v.payload}\n[pager]\n\tlog = ${v.payload}\n\tstatus = ${v.payload}\n[diff]\n\texternal = ${v.payload}\n[diff "evil"]\n\tcommand = ${v.payload}\n\ttextconv = ${v.payload}`,
    );
    touch(v.repo, 'src/index.ts');
    await openAndRefresh(v);
    const built = await buildSnapshot({
      repoRoot: v.repo,
      snapshotsRoot: v.snapshots,
      repoId: 'c'.repeat(16),
    });
    analyzeRepoDiagnostics({
      sourceId: 'c'.repeat(16),
      snapshot: openSnapshot(built.dir),
      repoRoot: v.repo,
    });
    fingerprintRepo(v.repo);
    expect(existsSync(v.marker)).toBe(false);
  });

  it('ATK-GIT-15: borrowed objects, linked git folders and a redirected worktree are refused', () => {
    const v = victim();
    const other = victim();
    writeFileSync(
      join(v.repo, '.git', 'objects', 'info', 'alternates'),
      `${join(other.repo, '.git', 'objects')}\n`,
    );
    expect(checkRepoRoot(v.repo)).toBe('unsafe-git-folder');

    const forged = join(v.base, 'forged');
    mkdirSync(forged);
    writeFileSync(join(forged, '.git'), `gitdir: ${join(other.repo, '.git')}\n`);
    expect(checkRepoRoot(forged)).toBe('not-a-worktree');

    const moved = victim();
    appendConfig(moved, `[core]\n\tworktree = ${other.repo}`);
    expect(checkRepoRoot(moved.repo)).not.toBe('ok');
  });
});
