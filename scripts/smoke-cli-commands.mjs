import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/*
 * One real call per command group against the packed CLI, on a repository of four files. A bundling
 * fault breaks single commands and leaves `help` and the daemon working, so those two passing says
 * nothing about the rest. Everything runs with an empty home of its own: nothing here may read or
 * write what belongs to the person running it.
 */
const cli = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: node scripts/smoke-cli-commands.mjs CLI');

const root = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-commands-')));
const home = join(root, 'home');
const repo = join(root, 'repo');
mkdirSync(home);
mkdirSync(join(repo, 'src'), { recursive: true });

const env = {
  PATH: process.env.PATH,
  TMPDIR: process.env.TMPDIR,
  HOME: home,
  SALIDIUM_HOME: join(root, 'state'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  CODEX_HOME: join(home, '.codex'),
  XDG_DATA_HOME: join(home, '.local/share'),
  SALIDIUM_PORT: '0',
  SALIDIUM_HISTORY_DAYS: '0',
  SALIDIUM_EXPLAINER: 'off',
  GIT_CONFIG_NOSYSTEM: '1',
};

function run(args, input = '') {
  const [command, first] = cli.endsWith('.mjs') ? [process.execPath, [cli]] : [cli, []];
  const result = spawnSync(command, [...first, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env,
    input,
    timeout: 60_000,
  });
  if (result.error) throw result.error;
  return result;
}

function check(args, line, ...statuses) {
  const { status: actual, stdout, stderr } = run(args);
  const said = `salidium ${args.join(' ')} exited ${actual}\n${stdout}${stderr}`;
  assert.ok((statuses.length > 0 ? statuses : [0]).includes(actual), said);
  assert.match(stdout + stderr, line, said);
  console.log(`ok  salidium ${args.join(' ')}`);
}

const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env });
const write = (path, text) => writeFileSync(join(repo, path), text);
const area = (body) =>
  `export function area(w: number, h: number): number {\n  return ${body};\n}\n`;

try {
  write('package.json', '{"name":"tiny","type":"module"}\n');
  write('src/area.ts', area('w * h'));
  write(
    'src/room.ts',
    "import { area } from './area.ts';\nexport function room(): number {\n  return area(3, 4);\n}\n",
  );
  write(
    'src/room.test.ts',
    "import { test } from 'node:test';\nimport { room } from './room.ts';\ntest('room', () => {\n  room();\n});\n",
  );
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  git('add', '-A');
  git('commit', '-qm', 'one');
  write('src/area.ts', area('Math.abs(w * h)'));
  git('commit', '-qam', 'two');

  const range = ['--base=HEAD~1', '--head=HEAD'];
  check(['review', '.', ...range], /^Change Review: repo .*\nRisk: \w+/);
  check(['diagnostics', '.'], /^Repo Diagnostics: repo /);
  // Again on the same commit, which reads the index the first run cached.
  check(['diagnostics', '.'], /^Repo Diagnostics: repo /);
  check(['verify', '.', ...range], /^Verify: repo .*Status: PASS/);
  check(['graph', 'overview', '.'], /^UnderstandingGraph Overview .*: repo /);
  check(['graph', 'impact', '.', '--symbol=area'], /room/);
  check(['tests', '.', ...range], /src\/room\.test\.ts/);
  check(['pack', '.', '--query=area'], /src\/area\.ts:1-/);
  check(['tour', '.'], /^Guided Tour: repo /);
  check(['explore', '.', '--no-open', '--json'], /"repo": "repo"/);
  check(['checkpoint', 'inspect', '.'], /checkpoint invalid or absent: missing/, 1);
  // The package does not carry the compiler index. It says so once, and never that something failed.
  check(['checkpoint', 'build', '.'], /^The compiler index is not part of this version/, 1);
  for (const args of [
    ['review', '.', ...range],
    ['diagnostics', '.'],
    ['verify', '.', ...range],
    ['tests', '.', ...range],
    ['graph', 'overview', '.'],
    ['graph', 'impact', '.', '--symbol=area'],
    ['graph', 'trace', '.', '--symbol=room'],
    ['invariants', 'check', '.'],
  ]) {
    const { stdout, stderr } = run([...args, '--precise']);
    const said = `salidium ${args.join(' ')} --precise\n${stdout}${stderr}`;
    assert.equal((stdout + stderr).split('not part of this version').length, 2, said);
    assert.match(stdout, /The name-based index is used instead\./, said);
    assert.doesNotMatch(stdout + stderr, /\bfailed: |compiler-complete|buildComplete=null/, said);
    console.log(`ok  salidium ${args.join(' ')} --precise`);
  }
  check(['catalog', 'add', repo], /discovered=1/);
  check(['check-session'], /^No session is recorded for this folder/, 1);
  check(['config', 'show'], /^Configuration schema /);
  check(['map', 'list'], /^No repository is allowed/);
  check(['companion', 'status'], /^Companion mode: disabled/);
  check(['consumer', 'list'], /./);
  // Exits 1 when the machine has a provider that is not connected, which depends on the machine.
  check(['doctor'], /Interface build is available/, 0, 1);

  // The three installers, previewed only. A preview that writes is the fault worth catching here.
  check(['hook', 'install', 'all', '.', '--dry-run'], /pre-commit: would-create/);
  check(['hook', 'install', 'claude-code', '.', '--dry-run'], /would-create/);
  check(['mcp', 'install', 'claude-code', '--dry-run'], /claude-code: would-create/);
  assert.deepEqual(readdirSync(home), [], 'a dry run wrote to the home folder');
  assert.equal(git('status', '--porcelain'), '', 'a dry run wrote to the repository');
  assert.deepEqual(
    readdirSync(join(repo, '.git/hooks')).filter((name) => !name.endsWith('.sample')),
    [],
    'a dry run wrote a git hook',
  );

  check(['invariants', 'init', '.'], /^Initialized \.salidium\/invariants\.json/);
  check(['invariants', 'check', '.'], /total=2 pass=2 fail=0/);

  // An agent of either kind: one that begins with a handshake, and one that says its version each time.
  const clientInfo = { name: 'smoke', version: '1' };
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': clientInfo,
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const overview = { name: 'graph_overview', arguments: { cwd: repo } };
  const agents = {
    '2025-06-18': [
      {
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo },
      },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      { id: 3, method: 'tools/call', params: overview },
    ],
    '2026-07-28': [
      { id: 1, method: 'server/discover', params: { _meta } },
      { id: 2, method: 'tools/list', params: { _meta } },
      { id: 3, method: 'tools/call', params: { ...overview, _meta } },
    ],
  };
  for (const [version, requests] of Object.entries(agents)) {
    const mcp = run(
      ['mcp'],
      requests.map((request) => `${JSON.stringify({ jsonrpc: '2.0', ...request })}\n`).join(''),
    );
    const said = `salidium mcp exited ${mcp.status}\n${mcp.stdout}${mcp.stderr}`;
    assert.equal(mcp.status, 0, said);
    const answers = new Map(
      mcp.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .map((answer) => [answer.id, answer.result]),
    );
    const { protocolVersion, supportedVersions = [protocolVersion] } = answers.get(1) ?? {};
    assert.deepEqual(supportedVersions, [version], said);
    const tools = answers.get(2)?.tools?.map((tool) => tool.name) ?? [];
    assert.ok(tools.includes('salidium_check_session') && tools.includes('graph_overview'), said);
    assert.ok(answers.get(3) && !answers.get(3).isError, said);
    assert.match(JSON.stringify(answers.get(3)), /sub:src/, said);
    console.log(
      `ok  salidium mcp ${version} (${tools.length} tools listed, graph_overview called)`,
    );
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
