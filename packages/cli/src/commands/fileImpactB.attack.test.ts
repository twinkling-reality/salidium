import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { allowRepository, DaemonProjectMapService } from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { computeFileImpactSync } from './mcp.ts';

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(root: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** A real repository with a real map of its commit, asked the way an agent asks. */
async function project(files: Record<string, string>) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-impact-')));
  made.push(base);
  const root = join(base, 'repo');
  const home = join(base, 'home');
  write(root, files);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', root, ...args], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: base,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    }).trim();
  git('init', '-q');
  const commit = async () => {
    git('add', '-A');
    git('commit', '-qm', 'files');
  };
  await commit();
  allowRepository(home, root, join(root, '.git'));
  const built = await new DaemonProjectMapService({ home }).getMap(root, git('rev-parse', 'HEAD'));
  if (!built.ok) throw new Error(built.refusal.message);
  const impact = (path: string) => {
    const report = computeFileImpactSync(home, { files: [path], cwd: root }).files[0];
    if (!report) throw new Error('no report');
    return report;
  };
  return { root, impact, commit };
}

describe('file impact of a file used by a route whose name holds dots', () => {
  it.each(['app/docs/[...slug]/page.ts', 'app/docs/plain/page.ts'])(
    'reads the unsaved change of %s',
    async (route) => {
      const { root, impact } = await project({
        'package.json': '{"name":"shop"}',
        'lib/prices.ts': 'export const total = 1;\n',
        'lib/cart.ts': "import { total } from './prices.ts';\nexport const cart = total;\n",
        'lib/prices.test.ts': "import { total } from './prices.ts';\nexport const seen = total;\n",
        [route]: 'export default 1;\n',
      });
      write(root, {
        [route]: "import { total } from '../../../lib/prices.ts';\nexport default total;\n",
      });
      const report = impact('lib/prices.ts');
      const users = report.dependents?.map((one) => one.path) ?? [];
      expect(report.answer === 'incomplete' || users.includes(route)).toBe(true);
    },
  );
});
