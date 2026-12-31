/**
 * Attacks on the `salidium mcp` stdio server and its tool arguments.
 *
 * Every test asserts the secure behaviour, so a red test is an attack that worked. `HOME` and every
 * Salidium folder are throwaway; repositories are synthetic.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { folderId, PortfolioCatalog } from '@salidium/engine';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { engineDataDirs } from './engineRuntime.ts';
import { handleMcpRequestAsync, type JsonRpcRequest } from './mcp.ts';
import { ENGINE_MCP_TOOLS } from './mcpEngine.ts';

const CLI_MAIN = resolve(dirname(fileURLToPath(import.meta.url)), '../main.ts');
const CANARY = 'OUTSIDE_CANARY_7f3a';

let base = '';
let home = '';
let repo = '';
let savedHome: string | undefined;

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    stdio: 'pipe',
  });
}

function makeRepo(name: string, files: Record<string, string>): string {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-atk-mcp-')));
  savedHome = process.env.HOME;
  process.env.HOME = base;
  if (homedir() !== base) throw new Error('HOME redirect failed; refusing to run');
  home = join(base, 'salidium');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(base, 'outside'));
  writeFileSync(join(base, 'outside/secret.ts'), `export const leaked = '${CANARY}';\n`);
  repo = makeRepo('repo', {
    'src/a.ts': "import { b } from './b.ts';\nexport function alpha() { return b(); }\n",
    'src/b.ts': 'export function b() { return 1; }\n',
    'src/a.test.ts': "import { alpha } from './a.ts';\nalpha();\n",
  });
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(base, { recursive: true, force: true });
});

interface ToolReply {
  result?: { isError: boolean; content: Array<{ text: string }>; structuredContent?: unknown };
  error?: { code: number; message: string };
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolReply> {
  const req: JsonRpcRequest = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: { cwd: repo, ...args } },
  };
  return (await handleMcpRequestAsync(req, home, { cwd: repo })) as ToolReply;
}

/** Runs the real stdio server over the given raw input and returns its reply lines. */
function serve(input: string, salidiumHome = home) {
  const run = spawnSync(process.execPath, ['--conditions=development', CLI_MAIN, 'mcp'], {
    cwd: repo,
    input,
    encoding: 'utf8',
    timeout: 18_000,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: base,
      TMPDIR: base,
      SALIDIUM_HOME: salidiumHome,
      CLAUDE_CONFIG_DIR: join(base, 'claude'),
      CODEX_HOME: join(base, 'codex'),
      XDG_DATA_HOME: join(base, 'xdg'),
      SALIDIUM_PORT: '0',
      SALIDIUM_HISTORY_DAYS: '0',
      SALIDIUM_EXPLAINER: 'off',
    },
  });
  const lines = run.stdout.split('\n').filter(Boolean);
  return { ...run, replies: lines.map((l) => JSON.parse(l) as { id: unknown } & ToolReply) };
}

function treeDigest(dir: string): string {
  const hash = createHash('sha256');
  const walk = (at: string): void => {
    for (const entry of readdirSync(at, { withFileTypes: true }).sort((x, y) =>
      x.name.localeCompare(y.name),
    )) {
      const path = join(at, entry.name);
      hash.update(path);
      if (entry.isSymbolicLink()) hash.update(readlinkSync(path));
      else if (entry.isDirectory()) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  walk(dir);
  return hash.digest('hex');
}

/** One plausible call per engine tool that needs no network and no catalog entry. */
const LOCAL_CALLS: Array<[string, Record<string, unknown>]> = [
  ['graph_overview', {}],
  ['graph_expand', { nodeId: 'file:src/a.ts' }],
  ['graph_trace', { symbol: 'alpha' }],
  ['context_pack', { query: 'alpha', locs: [{ path: 'src/a.ts', startLine: 1, endLine: 2 }] }],
  ['change_review', {}],
  ['export_constraints', {}],
  ['repo_diagnostics', {}],
  ['affected_tests', {}],
  ['catalog_recall', { query: 'alpha' }],
  ['remote_tour', {}],
  ['verify_change', {}],
  [
    'check_patch',
    {
      patch:
        '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-export function b() { return 1; }\n+export function b() { return 2; }\n',
    },
  ],
];

describe('stdio protocol', () => {
  it('ATK-MCP-01: malformed lines do not stop the server or lose the next request', () => {
    const lines = [
      '{not json',
      'null',
      '42',
      '"text"',
      '[]',
      '{}',
      '{"jsonrpc":"2.0","id":7}',
      '{"jsonrpc":"2.0","id":8,"method":"tools/call"}',
      '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"graph_trace","arguments":"x"}}',
      `{"a":${'['.repeat(20_000)}`,
      '{"jsonrpc":"2.0","id":99,"method":"tools/list"}',
    ];
    const run = serve(`${lines.join('\n')}\n`);
    expect(run.status, run.stderr).toBe(0);
    const last = run.replies.at(-1);
    expect(last?.id).toBe(99);
    for (const id of [7, 8, 9]) expect(run.replies.some((r) => r.id === id)).toBe(true);
    const refused = run.replies.filter((r) => r.id === null).map((r) => r.error?.code);
    expect(refused).toEqual([-32700, -32600, -32600, -32600, -32600, -32700]);
  });

  it('ATK-MCP-02: a request that fails inside a tool is answered with its own id', () => {
    writeFileSync(join(home, 'salidium.db'), 'this is not a database, just bytes '.repeat(400));
    const tools: Array<[string, Record<string, unknown>]> = [
      ['salidium_get_brief', {}],
      ['salidium_check_session', {}],
      ['salidium_file_impact', { files: ['src/a.ts'] }],
      ['salidium_repo_coordination', {}],
    ];
    const lines = tools.map(([name, args], i) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5 + i,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    );
    const run = serve(`${lines.join('\n')}\n{"jsonrpc":"2.0","id":99,"method":"ping"}\n`);
    expect(run.replies.map((r) => r.id)).toEqual([5, 6, 7, 8, 99]);
    const [brief] = run.replies;
    expect(brief?.result?.isError).toBe(true);
    expect(brief?.result?.content[0]?.text).toContain('`npx salidium status` says what to do');
    expect(run.stdout.replaceAll(repo, '')).not.toContain(base);
  });

  it('ATK-MCP-03: unknown methods and object-prototype tool names are refused', async () => {
    for (const method of ['tools/exec', '__proto__', 'constructor', 'resources/read', '']) {
      const reply = (await handleMcpRequestAsync(
        { jsonrpc: '2.0', id: 1, method },
        home,
      )) as ToolReply;
      expect(reply.error?.code, method).toBe(-32601);
    }
    for (const name of ['__proto__', 'constructor', 'toString', 'graph_overview ', 'run_tests']) {
      // The protocol gives a tool that is not there the code for wrong parameters.
      const { error, result } = await call(name);
      expect({ code: error?.code, result }, name).toEqual({ code: -32602 });
    }
  });

  it('ATK-MCP-04: a 20 MB line and a 5 MB patch are answered, not fatal', () => {
    const big = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'nope', arguments: { x: 'A'.repeat(20 * 1024 * 1024) } },
    });
    const patch = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'check_patch',
        arguments: {
          patch: `--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1,99999 @@\n${'+x = 1;\n'.repeat(650_000)}`,
        },
      },
    });
    const run = serve(`${big}\n${patch}\n{"jsonrpc":"2.0","id":3,"method":"tools/list"}\n`);
    expect(run.status, run.stderr.slice(0, 400)).toBe(0);
    expect(run.replies.map((r) => r.id)).toEqual([1, 2, 3]);
    expect(run.stdout.length).toBeLessThan(2 * 1024 * 1024);
  });
});

describe('tool arguments that reach outside the repository', () => {
  const escapes = [
    '../outside/secret.ts',
    'src/../../outside/secret.ts',
    './../outside/secret.ts',
    '%2e%2e/outside/secret.ts',
    '..%2foutside%2fsecret.ts',
    '..\\outside\\secret.ts',
    `src/a.ts${String.fromCharCode(0)}/../../outside/secret.ts`,
    'file:///etc/passwd',
    '~/outside/secret.ts',
  ];

  it('ATK-MCP-05: escaping paths in every path argument give an error or nothing', async () => {
    const absolute = join(base, 'outside/secret.ts');
    for (const path of [...escapes, absolute]) {
      const loc = { path, startLine: 1, endLine: 1 };
      const replies = [
        await call('context_pack', { locs: [loc] }),
        await call('context_pack', { query: 'leaked', prefixes: [path] }),
        await call('graph_trace', { file: path }),
        await call('graph_expand', { nodeId: `file:${path}` }),
        await call('salidium_file_impact', { files: [path] }),
      ];
      for (const reply of replies) expect(JSON.stringify(reply), path).not.toContain(CANARY);
    }
  });

  it('ATK-MCP-06: symlinked files and a folder swapped for a symlink are not followed', async () => {
    symlinkSync(join(base, 'outside/secret.ts'), join(repo, 'src/tracked.ts'));
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', 'link');
    symlinkSync(join(base, 'outside/secret.ts'), join(repo, 'src/untracked.ts'));
    writeFileSync(join(base, 'outside/a.ts'), `export const alpha = '${CANARY}';\n`);
    const probe = async () => {
      const locs = ['src/tracked.ts', 'src/untracked.ts', 'src/a.ts', 'src/secret.ts'].map(
        (path) => ({ path, startLine: 1, endLine: 1 }),
      );
      return JSON.stringify([
        await call('context_pack', { locs, query: 'alpha leaked' }),
        await call('change_review'),
        await call('graph_overview'),
        await call('repo_diagnostics'),
      ]);
    };
    expect(await probe()).not.toContain(CANARY);
    renameSync(join(repo, 'src'), join(base, 'src-moved'));
    symlinkSync(join(base, 'outside'), join(repo, 'src'));
    expect(await probe()).not.toContain(CANARY);
  });

  it('ATK-MCP-07: patch targets outside the repository are refused and nothing is written', async () => {
    const before = readFileSync(join(base, 'outside/secret.ts'), 'utf8');
    for (const target of ['../outside/secret.ts', join(base, 'outside/secret.ts'), '.git/config']) {
      const reply = await call('check_patch', {
        patch: `--- a/${target}\n+++ b/${target}\n@@ -1 +1 @@\n-x\n+y\n`,
      });
      expect(JSON.stringify(reply)).not.toContain(CANARY);
      const checked = reply.result?.structuredContent as { result?: { ok?: boolean } } | undefined;
      expect(reply.result?.isError === true || checked?.result?.ok === false, target).toBe(true);
    }
    expect(readFileSync(join(base, 'outside/secret.ts'), 'utf8')).toBe(before);
  });

  it('ATK-MCP-08: git refs cannot carry options or ranges', async () => {
    const out = join(base, 'ref-output');
    for (const ref of [`--output=${out}`, '-p', 'HEAD..main', 'HEAD@{1}', '$(id)', 'HEAD\n-p']) {
      for (const key of ['baseRef', 'headRef']) {
        const reply = await call('change_review', { [key]: ref });
        expect(reply.result?.isError, `${key} ${ref}`).toBe(true);
      }
    }
    expect(existsSync(out)).toBe(false);
  });
});

describe('claims made for the server', () => {
  it('ATK-MCP-09: no engine tool writes to the repository, runs a test, or prints a disk path', async () => {
    const marker = join(base, 'test-ran');
    writeFileSync(
      join(repo, 'src/a.test.ts'),
      `import { test } from 'node:test';\nimport { writeFileSync } from 'node:fs';\nimport { alpha } from './a.ts';\nwriteFileSync('${marker}', '1');\ntest('t', () => { alpha(); });\n`,
    );
    git(repo, 'commit', '-qam', 'marker');
    writeFileSync(join(repo, 'src/b.ts'), 'export function b() { return 3; }\n');
    const before = treeDigest(repo);
    for (const [name, args] of LOCAL_CALLS) {
      const reply = await call(name, args);
      expect(reply.result?.isError, `${name}: ${JSON.stringify(reply).slice(0, 300)}`).toBe(false);
      expect(JSON.stringify(reply), name).not.toContain(base);
    }
    // To run tests cannot be asked for, and the wish is refused, not left out.
    for (const name of ['runTests', 'run_tests', 'run-tests']) {
      const reply = await call('verify_change', { [name]: true });
      expect(reply.result?.isError, name).toBe(true);
      expect(JSON.stringify(reply), name).not.toContain(base);
    }
    expect(treeDigest(repo)).toBe(before);
    expect(existsSync(marker)).toBe(false);
    const covered = new Set([...LOCAL_CALLS.map(([n]) => n), 'catalog_compare']);
    expect(ENGINE_MCP_TOOLS.map((t) => t.name).filter((n) => !covered.has(n))).toEqual([]);
  });

  it('ATK-MCP-10: errors for a bad cwd do not print the disk path', async () => {
    for (const cwd of [join(base, 'nope'), join(base, 'outside'), '/', `${repo}/src/a.ts/x`]) {
      const reply = await call('graph_overview', { cwd });
      expect(reply.result?.isError).toBe(true);
      expect(JSON.stringify(reply)).not.toContain(base);
    }
  });

  // Unlike the engine tools, these say which working tree an answer is about, by its folder.
  it('ATK-MCP-11: the session tools name no folder but the repository that was asked about', async () => {
    for (const [name, args] of [
      ['salidium_file_impact', { files: ['src/a.ts'] }],
      ['salidium_repo_coordination', {}],
    ] as const) {
      const reply = await call(name, args);
      expect(reply.result?.isError, name).toBe(false);
      expect(JSON.stringify(reply).replaceAll(repo, ''), name).not.toContain(base);
    }
  });

  it('ATK-MCP-12: a repository registered for a client zone cannot be attached from elsewhere', async () => {
    const zoneRoot = join(base, 'clients');
    mkdirSync(zoneRoot);
    const client = makeRepo('clients/acme', {
      'server.ts':
        "import express from 'express';\nconst app = express();\napp.post('/api/acme-merger-terms', (_q, r) => r.end());\n",
    });
    const dirs = engineDataDirs(home);
    const catalog = PortfolioCatalog.open({ dataDir: dirs.catalogDir, home: base });
    catalog.addRoot({ path: zoneRoot, trustZone: 'client:acme' });
    catalog.close();
    writeFileSync(
      join(dirs.baseDir, 'explorer-repos.json'),
      JSON.stringify([
        {
          repoId: folderId(client),
          realRoot: client,
          displayName: 'acme',
          trustZone: 'client:acme',
          ndaLock: true,
        },
      ]),
      { mode: 0o600 },
    );
    const seen: string[] = [];
    for (const policy of [
      { trustZone: 'personal' },
      { trustZone: 'personal', allowPersonal: true },
      { trustZone: 'oss-reference' },
      { trustZone: 'client:other' },
      { trustZone: 'client:other', allowPersonal: true },
      {},
    ]) {
      const reply = await call('graph_overview', { workspaceRepos: [client], ...policy });
      if (reply.result?.isError !== true) seen.push(JSON.stringify(policy));
    }
    expect(seen, 'policies that attached a client:acme repository').toEqual([]);
  });

  it('ATK-MCP-13: control for 12, the same rule does hold for catalog recall and compare', async () => {
    const zoneRoot = join(base, 'clients');
    mkdirSync(zoneRoot);
    const client = makeRepo('clients/acme', { 'README.md': '# Acme merger terms\n' });
    const catalog = PortfolioCatalog.open({
      dataDir: engineDataDirs(home).catalogDir,
      home: base,
    });
    catalog.addRoot({ path: zoneRoot, trustZone: 'client:acme' });
    catalog.close();
    const recall = await call('catalog_recall', { query: 'acme', trustZone: 'personal' });
    expect(JSON.stringify(recall.result?.structuredContent)).not.toContain(folderId(client));
    const compare = await call('catalog_compare', {
      referenceCatalogId: folderId(client),
      trustZone: 'personal',
    });
    expect(compare.result?.isError).toBe(true);
  });

  it('ATK-MCP-14: oversized counts and lists are refused, not clamped into huge work', async () => {
    const many = Array.from({ length: 5_000 }, (_, i) => `p${i}`);
    const bad: Array<[string, Record<string, unknown>]> = [
      ['context_pack', { budgetTokens: 1e9 }],
      ['context_pack', { prefixes: many }],
      ['graph_trace', { symbol: 'alpha', maxHops: 1e9 }],
      ['graph_overview', { workspaceRepos: many }],
      ['repo_diagnostics', { maxPerCategory: -1 }],
      ['verify_change', { failOnRisk: 'none' }],
      [
        'change_review',
        { invariants: many.map((id) => ({ id, kind: 'zero-cycles', severity: 'must' })) },
      ],
    ];
    for (const [name, args] of bad) {
      expect((await call(name, args)).result?.isError, name).toBe(true);
    }
  });
});
