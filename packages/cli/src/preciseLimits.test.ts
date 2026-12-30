/** The programs and workers that `--precise` starts: they end with Salidium, and keep their limit. */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const MAIN = join(import.meta.dirname, 'main.ts');
let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-precise-limits-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

async function until(holds: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!holds() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
  return holds();
}

/** The children of a process that still run. */
function childrenOf(parent: number): number[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,stat='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(([, ppid, stat = 'Z']) => ppid === String(parent) && !stat.startsWith('Z'))
    .map(([pid]) => Number(pid));
}

function runs(pid: number): boolean {
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).startsWith(
      'Z',
    );
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === 'win32')('Ctrl-C during --precise', () => {
  it.each(['SIGINT', 'SIGTERM'] as const)(
    'ends the compiler and removes its folder at %s',
    async (signal) => {
      const repo = join(base, 'repo');
      const temp = join(base, 'temp');
      mkdirSync(join(repo, 'src'), { recursive: true });
      mkdirSync(temp);
      writeFileSync(join(repo, 'tsconfig.json'), '{"include":["src"]}');
      for (let i = 0; i < 400; i++)
        writeFileSync(
          join(repo, `src/f${i}.ts`),
          `import { f${(i + 1) % 400} } from './f${(i + 1) % 400}.ts';\nexport function f${i}(): number {\n  return f${(i + 1) % 400}() + ${i};\n}\n`,
        );
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=D', '-c', 'user.email=d@example.com', ...args], {
          cwd: repo,
        });
      git('init', '-q');
      git('add', '.');
      git('commit', '-qm', 'one');

      const cli = spawn(
        process.execPath,
        ['--conditions=development', MAIN, 'review', '.', '--precise'],
        {
          cwd: repo,
          stdio: 'ignore',
          env: {
            HOME: base,
            SALIDIUM_HOME: join(base, 'state'),
            PATH: process.env.PATH,
            TMPDIR: temp,
          },
        },
      );
      const ended = new Promise((resolve) => cli.once('exit', (_code, by) => resolve(by)));
      const folders = () => readdirSync(temp).filter((name) => name.includes('precise-inc'));
      let compilers: number[] = [];
      expect(
        await until(() => {
          compilers = folders().length > 0 ? childrenOf(cli.pid as number) : [];
          return compilers.length > 0;
        }, 60_000),
      ).toBe(true);
      cli.kill(signal);
      expect(await ended).toBe(signal);
      expect(folders()).toEqual([]);
      expect(await until(() => !compilers.some(runs), 1_000)).toBe(true);
    },
    120_000,
  );
});

describe('the memory limit of the worker that loads compiler facts', () => {
  it('holds when NODE_OPTIONS gives node more', () => {
    const script = join(base, 'load.mts');
    const from = (path: string) =>
      JSON.stringify(join(import.meta.dirname, '../../engine/src', path));
    writeFileSync(
      script,
      `import { mkdirSync, writeFileSync } from 'node:fs';
import { getHeapStatistics } from 'node:v8';
import { loadPacked } from ${from('precise/cache.ts')};
const file = ${JSON.stringify(join(base, 'facts.json'))};
writeFileSync(file, JSON.stringify({ decls: Array.from({ length: 900000 }, (_, i) => ({ i })) }));
const before = getHeapStatistics().heap_size_limit;
const snapshot = { commit: 'a', manifest: { files: [] } };
const loaded = await loadPacked(file, snapshot, { maxBytes: 1e9, timeoutMs: 60000, heapMb: 32 });
console.log(loaded.why, before === getHeapStatistics().heap_size_limit);
`,
    );
    const load = (options: string) =>
      execFileSync(process.execPath, ['--conditions=development', script], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, NODE_OPTIONS: options },
      }).trim();
    // 'stale' is what the worker says after it has read all of it.
    expect(load('')).toBe('failed true');
    expect(load('--max-old-space-size=2048')).toBe('failed true');
  }, 60_000);
});
