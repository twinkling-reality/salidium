import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildSnapshot, openSnapshot } from './snapshot.ts';

/*
 * A snapshot is a readable copy of a repository's committed text, kept in Salidium's own folder.
 * Redaction only recognizes values that look like credentials, so a host name or a customer's name
 * in a committed `.env` is protected by leaving the file out and by nothing else. Search, review
 * and the graph filter the same paths again on the way out, which is why their tests cannot tell
 * whether the copy itself is clean. This one reads the copy.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-exclusions-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Plain words, so that no redaction rule can be what keeps them out. */
const CANARY = 'plainwordcanary';

const ALLOWED = ['README.md', 'src/environment.ts', 'src/keys/index.ts'];

const EXCLUDED: Record<string, string[]> = {
  sensitive: [
    '.env',
    '.env.production',
    'packages/api/.ENV',
    '.npmrc',
    '.aws/credentials',
    '.ssh/config',
    '.kube/config',
    'id_ed25519',
    'certs/server.pem',
    'config/app-secrets.yaml',
    'infra/prod.tfstate',
    'infra/state.tfstate.backup',
    'ios/GoogleService-Info.plist',
    'data/users.sqlite',
    'secrets/notes.md',
    'Private/plan.md',
  ],
  'agent-config': ['CLAUDE.md', '.mcp.json', '.claude/commands/deploy.md'],
  'git-metadata': ['GIT~1/config'],
  'invalid-path': ['src/back\\slash.ts'],
};

/** Every byte the snapshot folder holds, manifests and indexes included. */
function everythingUnder(dir: string): string {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'))
    .join('\n');
}

describe('what a snapshot leaves out', () => {
  for (const storage of ['files', 'packed'] as const)
    it(`keeps excluded files out of the copy itself, stored as ${storage}`, async () => {
      const repo = join(root, storage);
      mkdirSync(repo);
      const git = (args: string[], input?: string) =>
        execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', input }).trim();
      git(['init', '-q']);
      git(['config', 'user.email', 'test@example.invalid']);
      git(['config', 'user.name', 'Test']);
      // Written straight to the index: some of these names cannot be created on every file system,
      // and Git itself refuses the last kind unless told otherwise.
      const kept = git(['hash-object', '-w', '--stdin'], 'kept in the copy\n');
      const excluded = git(['hash-object', '-w', '--stdin'], `host = ${CANARY}\n`);
      const entries = [
        ...ALLOWED.map((path) => `100644 ${kept}\t${path}`),
        ...Object.values(EXCLUDED).flatMap((paths) =>
          paths.map((path) => `100644 ${excluded}\t${path}`),
        ),
      ];
      git(
        ['-c', 'core.protectNTFS=false', 'update-index', '-z', '--index-info'],
        entries.map((entry) => `${entry}\0`).join(''),
      );
      git(['commit', '-q', '-m', 'first']);

      const { dir } = await buildSnapshot({
        repoRoot: repo,
        snapshotsRoot: join(root, `${storage}-snapshots`),
        repoId: '0123456789abcdef',
        storage,
      });
      const snapshot = openSnapshot(dir);

      expect(snapshot.manifest.files.map((file) => file.path).sort()).toEqual([...ALLOWED].sort());
      for (const [reason, paths] of Object.entries(EXCLUDED))
        for (const path of paths) {
          // Git's id of the content is all that is kept of it, to tell later that it changed.
          expect(snapshot.manifest.dropped).toContainEqual({
            path,
            reason,
            blob: expect.stringMatching(/^[0-9a-f]{40}$/),
          });
          expect(snapshot.read(path)).toBeNull();
        }
      expect(everythingUnder(dir)).toContain('kept in the copy');
      expect(everythingUnder(dir)).not.toContain(CANARY);
    });
});
