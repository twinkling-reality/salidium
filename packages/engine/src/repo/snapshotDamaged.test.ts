import { execFileSync } from 'node:child_process';
import { chmodSync, statSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { type Files, TestRepo } from '../__fixtures__/testRepo.ts';

let repo: TestRepo | undefined;
const lost: unknown[] = [];
const note = (error: unknown) => lost.push(error);
afterEach(() => {
  process.off('unhandledRejection', note);
  repo?.remove();
});

it('a repository that breaks off while the threads read it is an error, and does not end the process', async () => {
  const files: Files = {};
  for (let i = 0; i < 600; i++)
    files[`src/a${i}.ts`] = Array.from(
      { length: 120 },
      (_, k) => `export const v${i}_${k} = '${(i * 7919 + k * 104729).toString(36)}';\n`,
    ).join('');
  repo = new TestRepo(files);
  const id = execFileSync('git', ['-C', repo.dir, 'rev-parse', 'HEAD:src/a590.ts'], {
    encoding: 'utf8',
  }).trim();
  const object = join(repo.dir, '.git/objects', id.slice(0, 2), id.slice(2));
  chmodSync(object, 0o600);
  truncateSync(object, Math.floor(statSync(object).size / 2));
  process.on('unhandledRejection', note);
  await expect(repo.snapshot()).rejects.toMatchObject({ code: 'git-failed' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(lost).toEqual([]);
});
