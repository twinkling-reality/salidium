import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { runTestsCommand } from './engineCli.ts';

const root = mkdtempSync(join(tmpdir(), 'salidium-tests-text-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** What `salidium tests` prints after `src/pay.ts` was edited. */
async function testsAfterEdit(name: string, test: string): Promise<string> {
  const dir = join(root, name);
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  write('src/pay.ts', 'export const total = (a: number) => a + 1;\n');
  write('test/other.test.ts', test);
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('add', '.');
  git('commit', '-q', '-m', 'first');
  write('src/pay.ts', 'export const total = (a: number) => a + 2;\n');
  let out = '';
  const io = { out: (text: string) => (out += text), err: (text: string) => (out += text) };
  await runTestsCommand(['tests'], { home: join(root, 'home'), cwd: dir, io });
  return out;
}

it('says that no test covers a change when every import was followed', async () => {
  const text = await testsAfterEdit('known', "test('t', () => 1);\n");
  expect(text).toContain('0/1 tests (0 proved, 0 heuristic, 100% reduction)');
  expect(text).toContain('has 0 affected tests covering it.');
});

it('names what it could not follow, and claims no reduction then', async () => {
  const text = await testsAfterEdit(
    'unknown',
    "import { all } from '../dist/all.js';\ntest('t', () => all());\n",
  );
  expect(text).toContain('0/1 tests (0 proved, 0 heuristic, not complete)\n');
  expect(text).not.toContain('reduction');
  expect(text).toContain('A test can be missing from this list:');
  expect(text).toContain('test/other.test.ts:1 (../dist/all.js)');
  expect(text).not.toContain('0 affected tests covering it');
});
