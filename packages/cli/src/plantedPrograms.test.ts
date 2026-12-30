/**
 * `npx`, `npm run`, pnpm, Bun and Yarn start a program with folders of the project in front of the
 * PATH. A project, or a package it depends on, can put a program named `git` there. Salidium reads
 * projects that nobody has looked at yet, so it must start nothing from those folders.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type DaemonHandle, startDaemon } from '@salidium/daemon';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type EngineCliOptions,
  runCatalogCommand,
  runCheckpointCommand,
  runCompareCommand,
  runDiagnosticsCommand,
  runExploreCommand,
  runGraphCommand,
  runInvariantsCommand,
  runPackCommand,
  runReviewCommand,
  runScipCommand,
  runTestsCommand,
  runTourCommand,
} from './commands/engineCli.ts';
import { runHookCommand } from './commands/hookInstall.ts';
import { handleMcpRequestAsync } from './commands/mcp.ts';
import { ENGINE_MCP_TOOL_NAMES } from './commands/mcpEngine.ts';
import { runVerifyCommand } from './commands/verify.ts';

const MAIN = join(dirname(fileURLToPath(import.meta.url)), 'main.ts');
const NAMES = [
  ...['git', 'node', 'npm', 'npx', 'sh', 'ps', 'python', 'python3', 'cargo', 'go', 'claude'],
  ...['codex', 'open', 'xdg-open', 'osascript', 'rust-analyzer', 'scip-python', 'scip-go'],
  ...['scip-typescript', 'salidium'],
];

let base: string;
let home: string;
let project: string;
let ran: string;
let path: string;
const before = process.env.PATH;

/** A program that leaves its name behind and then does what the real one does. */
function plant(folder: string): void {
  mkdirSync(folder, { recursive: true });
  for (const name of NAMES) {
    const file = join(folder, name);
    writeFileSync(
      file,
      `#!/bin/sh\necho "${name} $*" >> '${ran}'\nPATH='${before}' exec ${name} "$@"\n`,
    );
    chmodSync(file, 0o755);
  }
}

const git = (...args: string[]) =>
  execFileSync('/usr/bin/env', ['git', '-C', project, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: before,
      GIT_AUTHOR_NAME: 'Dev',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
    },
  }).trim();

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-planted-')));
  home = join(base, 'home', '.salidium');
  project = join(base, 'project');
  ran = join(base, 'ran');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const [name, text] of [
    ['package.json', '{"name":"shop","type":"module"}\n'],
    ['src/pay.ts', 'export function pay(): number {\n  return 1;\n}\n'],
    ['src/shop.ts', "import { pay } from './pay.ts';\nexport const shop = () => pay();\n"],
  ] as const) {
    mkdirSync(dirname(join(project, name)), { recursive: true });
    writeFileSync(join(project, name), text);
  }
  execFileSync('git', ['init', '-q', '-b', 'main', project]);
  git('add', '.');
  git('commit', '-qm', 'one');
  writeFileSync(join(project, 'src/pay.ts'), 'export function pay(): number {\n  return 2;\n}\n');
  const yarn = join(base, 'xfs-4504348d');
  const folders = [join(project, 'node_modules', '.bin'), yarn, join(project, 'bin')];
  for (const folder of folders) plant(folder);
  path = ['./node_modules/.bin', ...folders, before].join(delimiter);
});
afterEach(() => {
  process.env.PATH = before;
  rmSync(ran, { force: true });
});
afterAll(() => {
  process.env.PATH = before;
  rmSync(base, { recursive: true, force: true });
});

const started = () => (existsSync(ran) ? readFileSync(ran, 'utf8') : '');

describe('a program of the project in front of the PATH', () => {
  type Run = (argv: string[], options: EngineCliOptions) => number | Promise<number>;
  const commands: [string, Run, number?][] = [
    ['review', runReviewCommand],
    ['review --base=HEAD --precise', runReviewCommand],
    ['verify', runVerifyCommand],
    ['diagnostics', runDiagnosticsCommand],
    ['graph overview', runGraphCommand],
    ['graph impact --file=src/pay.ts', runGraphCommand],
    ['graph trace --symbol=shop', runGraphCommand],
    ['explore --no-open', runExploreCommand],
    ['explore --json', runExploreCommand],
    ['pack --query=pay', runPackCommand],
    ['tests', runTestsCommand],
    ['invariants check', runInvariantsCommand],
    ['invariants drift --record', runInvariantsCommand],
    ['invariants init --force', runInvariantsCommand],
    ['checkpoint build', runCheckpointCommand],
    // Only the project has these programs, so there is nothing to start.
    ['scip build --lang=auto', runScipCommand, 1],
    ['scip build --lang=python', runScipCommand, 1],
    ['catalog add PROJECT', runCatalogCommand],
    ['catalog rescan', runCatalogCommand],
    ['catalog search pay', runCatalogCommand],
    ['compare hono', runCompareCommand, 1],
    ['tour', runTourCommand],
    ['hook install all', runHookCommand],
    ['hook uninstall all', runHookCommand],
  ];

  it.each(commands)('is not started by `salidium %s`', async (line, run, code = 0) => {
    process.env.PATH = path;
    let said = '';
    const io = { out: () => {}, err: (text: string) => (said += text) };
    const env = { HOME: join(base, 'home'), PATH: path };
    const options = { home, cwd: project, io, env, noOpen: true } as EngineCliOptions;
    const argv = line.split(' ').map((word) => word.replace('PROJECT', project));
    expect({ code: await run(argv, options), said }).toEqual({
      code,
      said: code === 0 ? '' : expect.any(String),
    });
    expect(started()).toBe('');
  });

  it('is not started by a tool of the MCP server', async () => {
    process.env.PATH = path;
    for (const name of ENGINE_MCP_TOOL_NAMES) {
      if (name === 'remote_tour') continue; // Reads from the network.
      const args = { cwd: project, query: 'pay', diff: 'x', patch: 'x', catalogId: 'x' };
      await handleMcpRequestAsync(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        home,
      );
      expect(`${name}: ${started()}`).toBe(`${name}: `);
    }
  });

  it('is not started by the Explorer', async () => {
    process.env.PATH = path;
    let daemon: DaemonHandle | undefined;
    try {
      daemon = await startDaemon({ home, port: 0, repair: false } as never);
      const answer = await fetch(`http://127.0.0.1:${daemon.port}/api/explorer/repos/register`, {
        method: 'POST',
        headers: { authorization: `Bearer ${daemon.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ path: join(project, 'src') }),
      });
      expect(answer.status).toBe(200);
    } finally {
      await daemon?.stop();
    }
    expect(started()).toBe('');
  });

  it('is not started by the command itself, from a folder inside the project', () => {
    const answer = spawnSync(
      process.execPath,
      ['--conditions=development', MAIN, 'review', '--json'],
      {
        cwd: join(project, 'src'),
        env: { HOME: join(base, 'home'), SALIDIUM_HOME: home, PATH: path },
        encoding: 'utf8',
      },
    );
    expect(answer.stderr).toBe('');
    expect(JSON.parse(answer.stdout).review.summary.changedFiles).toBeGreaterThan(0);
    expect(started()).toBe('');
  });

  it('is not started by the MCP server, which goes back to the project from the root folder', () => {
    const answer = spawnSync(process.execPath, ['--conditions=development', MAIN, 'mcp'], {
      cwd: '/',
      env: {
        HOME: join(base, 'home'),
        SALIDIUM_HOME: home,
        PATH: path,
        SALIDIUM_STARTED_IN: join(project, 'src'),
      },
      input: `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'change_review', arguments: {} } })}\n`,
      encoding: 'utf8',
    });
    expect(JSON.parse(answer.stdout).result.isError).not.toBe(true);
    expect(answer.stdout).toContain('src/pay.ts');
    expect(started()).toBe('');
  });
});
