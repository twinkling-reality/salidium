/** A line of uncommitted text is not a line of the commit that is checked out, and no answer says so. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type EngineCliOptions,
  runDiagnosticsCommand,
  runGraphCommand,
  runPackCommand,
} from './engineCli.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';

const made: string[] = [];

afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PRICE = 'export function price(n: number): number {\n  return n;\n}\n';
const TOTAL =
  "import { price } from './price.ts';\nexport function total(n: number): number {\n  return price(n) + 1;\n}\n";

/** `price` stands in line 1 of the commit, and in line 6 of the folder. */
function repo() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-uncommitted-')));
  made.push(base);
  const root = join(base, 'made-up');
  const git = (...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
      cwd: base,
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  git('init', '-q', '-b', 'main', root);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src/price.ts'), PRICE);
  writeFileSync(join(root, 'src/total.ts'), TOTAL);
  git('-C', root, 'add', '-A');
  git('-C', root, 'commit', '-q', '-m', 'first');
  writeFileSync(join(root, 'src/price.ts'), `${'// made up\n'.repeat(5)}${PRICE}`);
  return { root, home: join(base, 'home'), commit: git('-C', root, 'rev-parse', 'HEAD') };
}

type Command = (argv: readonly string[], options: EngineCliOptions) => Promise<number>;

async function run(command: Command, r: ReturnType<typeof repo>, ...argv: string[]) {
  let text = '';
  const add = (more: string): void => {
    text += more;
  };
  await command(argv, { home: r.home, cwd: r.root, io: { out: add, err: add } });
  return text;
}

type Place = { path: string; startLine: number; commit?: string; uncommitted?: true };

function places(value: unknown): Place[] {
  if (!value || typeof value !== 'object') return [];
  const own = 'path' in value && 'startLine' in value ? [value as Place] : [];
  return [...own, ...Object.values(value).flatMap(places)];
}

function check(answer: unknown, commit: string): void {
  const found = places(answer).filter((place) => 'commit' in place || 'uncommitted' in place);
  expect(found.length).toBeGreaterThan(0);
  for (const place of found) {
    if (place.path === 'src/price.ts') {
      expect(place).toMatchObject({ uncommitted: true });
      expect(place).not.toHaveProperty('commit');
    } else expect(place).toMatchObject({ commit });
  }
}

describe('uncommitted text', () => {
  it.each<[string, Command, string[]]>([
    ['graph overview', runGraphCommand, ['graph', 'overview', '.']],
    ['graph expand', runGraphCommand, ['graph', 'expand', 'file:src/price.ts', '.']],
    ['graph trace', runGraphCommand, ['graph', 'trace', '.', '--symbol=price']],
    ['graph impact', runGraphCommand, ['graph', 'impact', '.', '--symbol=price']],
    ['pack', runPackCommand, ['pack', '.', '--query=price']],
  ])('is not given a commit by %s', async (_, command, argv) => {
    const r = repo();
    check(JSON.parse(await run(command, r, ...argv, '--json')), r.commit);
  });

  it.each<[string, Record<string, unknown>]>([
    ['graph_trace', { symbol: 'price' }],
    ['graph_trace', { symbol: 'price', mode: 'impact' }],
    ['context_pack', { query: 'price' }],
  ])('is not given a commit by the tool %s %o', async (name, args) => {
    const r = repo();
    const answer = await handleEngineMcpToolCall(1, name, args, r.home, r.root);
    check(
      (answer as { result: { structuredContent: unknown } }).result.structuredContent,
      r.commit,
    );
  });

  it('is named where a command prints the commit', async () => {
    const r = repo();
    const short = r.commit.slice(0, 8);
    for (const [command, ...argv] of [
      [runPackCommand, 'pack', '.', '--query=price'],
      [runGraphCommand, 'graph', 'overview', '.'],
      [runDiagnosticsCommand, 'diagnostics', '.'],
    ] as const)
      expect(await run(command, r, ...argv)).toContain(`(${short} + working tree)`);
    writeFileSync(join(r.root, 'src/price.ts'), PRICE);
    expect(await run(runPackCommand, r, 'pack', '.', '--query=price')).toContain(`(${short})`);
  });

  it('replaces what the commit declares in the same file', async () => {
    const r = repo();
    const expanded = await run(runGraphCommand, r, 'graph', 'expand', 'file:src/price.ts', '.');
    expect(expanded.match(/decl function price .*/g)).toEqual([
      'decl function price (src/price.ts:6-8)',
    ]);
    expect(await run(runDiagnosticsCommand, r, 'diagnostics', '.')).not.toContain('function price');
  });
});
