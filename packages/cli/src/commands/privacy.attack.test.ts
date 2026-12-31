/**
 * Privacy attacks on what the command line and the MCP server print: secrets planted in a synthetic
 * repository, a patch and a synthetic session, then looked for in every tool result and export.
 *
 * Every test asserts the secure behaviour, so a red test is an attack that worked. Failure messages
 * name the kind of secret and where it came out, never the value. All values are generated from a
 * seed at run time and match no real credential.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { createRedactor } from '@salidium/core';
import { startDaemon } from '@salidium/daemon';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCheckSessionCommand } from './checkSession.ts';
import {
  runCheckpointCommand,
  runDiagnosticsCommand,
  runGraphCommand,
  runInvariantsCommand,
  runPackCommand,
  runReviewCommand,
  runTestsCommand,
  runTourCommand,
} from './engineCli.ts';
import { handleMcpRequestAsync } from './mcp.ts';
import { runVerifyCommand } from './verify.ts';

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789';

function seeded(seed: string, length: number, alphabet = ALNUM): string {
  let out = '';
  for (let block = 0; out.length < length; block++) {
    for (const byte of createHash('sha256').update(`${seed}:${block}`).digest()) {
      if (out.length < length) out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

const mixed = (seed: string, length: number) => `${seeded(seed, length - 3)}7q4`;

/** Prefixes are split so that no scanner reads this file as holding a credential. */
const MAKE = {
  'aws access key': (s: string) => `${'AK'}IA${seeded(s, 16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567')}`,
  'github token': (s: string) => `${'gh'}p_${mixed(s, 36)}`,
  'openai key': (s: string) => `${'sk'}-${seeded(s, 20)}${'T3Blbk'}FJ${mixed(`${s}b`, 20)}`,
  jwt: (s: string) => `${'ey'}J${mixed(s, 20)}.${'ey'}J${mixed(`${s}b`, 40)}.${mixed(`${s}c`, 43)}`,
  'vault token': (s: string) => `${'hv'}s.${mixed(s, 95)}`,
  'stripe prod key': (s: string) => `${'sk'}_prod_${mixed(s, 24)}`,
  'slack xoxe token': (s: string) => `${'xo'}xe-${seeded(s, 12, '0123456789')}-${mixed(s, 24)}`,
} as const;
type Kind = keyof typeof MAKE;
const KNOWN: readonly Kind[] = ['aws access key', 'github token', 'openai key', 'jwt'];
/** Removed by the redactor that ships in 0.9.0, not by the engine's own one. */
const GAPS: readonly Kind[] = ['vault token', 'stripe prod key', 'slack xoxe token'];

interface Canary {
  readonly kind: Kind;
  readonly place: string;
  readonly core: string;
}
const canaries = new Map<string, Canary>();

function plant(kind: Kind, place: string): string {
  const value = MAKE[kind](`${kind}|${place}`);
  const middle = Math.floor(value.length / 2);
  canaries.set(`${kind}|${place}`, { kind, place, core: value.slice(middle - 6, middle + 6) });
  return value;
}
const all = (place: string) => [...KNOWN, ...GAPS].map((kind) => plant(kind, place)).join(' ');

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    stdio: 'pipe',
  });
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

const routes = (place: string) =>
  [...KNOWN, ...GAPS]
    .map(
      (kind) =>
        `app.get('/hooks/${plant(kind, place)}', (req: any, res: any) => { res.send(connect(req.query.id)); });`,
    )
    .join('\n');

const SESSION_ID = '22222222-3333-4444-8555-666666666666';

function transcript(repo: string): string {
  let clock = Date.now() - 120_000;
  let parent: string | null = null;
  const lines: string[] = [];
  const push = (uuid: string, type: string, message: unknown, extra: object = {}) => {
    clock += 2000;
    lines.push(
      JSON.stringify({
        type,
        uuid,
        parentUuid: parent,
        cwd: repo,
        sessionId: SESSION_ID,
        version: '2.1.233',
        gitBranch: `feat/${plant('github token', 'session branch')}`,
        userType: 'external',
        entrypoint: 'cli',
        isSidechain: false,
        timestamp: new Date(clock).toISOString(),
        message,
        ...extra,
      }),
    );
    parent = uuid;
  };
  const assistant = (uuid: string, content: unknown[], stop: string) =>
    push(uuid, 'assistant', {
      model: 'claude-opus-5',
      id: `m-${uuid}`,
      type: 'message',
      role: 'assistant',
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  const file = join(repo, 'src/api/routes.ts');
  const patch = `+k ${all('session edit')}`;
  push(
    'u1',
    'user',
    { role: 'user', content: `Fix login ${all('session prompt')}` },
    {
      promptId: 'p1',
      promptSource: 'typed',
      permissionMode: 'default',
      origin: { kind: 'human' },
    },
  );
  assistant(
    'a1',
    [
      { type: 'text', text: `Working ${all('session assistant text')}` },
      {
        type: 'tool_use',
        id: 'toolu_1',
        name: 'Edit',
        input: { file_path: file, old_string: 'x', new_string: patch },
      },
    ],
    'tool_use',
  );
  push(
    'r1',
    'user',
    {
      role: 'user',
      content: [{ tool_use_id: 'toolu_1', type: 'tool_result', content: 'ok', is_error: false }],
    },
    {
      promptId: 'p1',
      sourceToolAssistantUUID: 'a1',
      toolUseResult: {
        filePath: file,
        oldString: 'x',
        newString: patch,
        originalFile: null,
        structuredPatch: [
          { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-x', patch] },
        ],
        userModified: false,
        replaceAll: false,
      },
    },
  );
  assistant('a2', [{ type: 'text', text: `Done. ${all('session final text')}` }], 'end_turn');
  return `${lines.join('\n')}\n`;
}

let root = '';
let home = '';
let repo = '';
let checkpoint = '';
const saved: Record<string, string | undefined> = {};
const outputs = new Map<string, string>();

async function mcp(name: string, args: Record<string, unknown> = {}): Promise<void> {
  const reply = await handleMcpRequestAsync(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: { cwd: repo, ...args } },
    } as never,
    home,
    { cwd: repo },
  );
  const text = JSON.stringify(reply);
  if ((reply as { error?: unknown; result?: { isError?: boolean } })?.result?.isError !== false)
    throw new Error(`${name} did not answer, so this test would prove nothing`);
  outputs.set(`mcp ${name}`, text);
}

type Runner = (
  argv: readonly string[],
  options: {
    home: string;
    cwd: string;
    io: { out: (s: string) => void; err: (s: string) => void };
  },
) => Promise<number>;

async function cli(name: string, run: Runner, argv: readonly string[]): Promise<number> {
  let text = '';
  const io = {
    out: (s: string) => {
      text += s;
    },
    err: (s: string) => {
      text += s;
    },
  };
  const code = await run(argv, { home, cwd: repo, io });
  if (text.length < 40) throw new Error(`${name} printed nothing useful (exit ${code})`);
  outputs.set(`cli ${name}`, text);
  return code;
}

function leaks(
  which: (canary: Canary) => boolean,
  sinks: Iterable<readonly [string, string]>,
): string[] {
  const found = new Map<string, string[]>();
  const wanted = [...canaries.values()].filter(which);
  if (wanted.length === 0) throw new Error('No canary matches, so this test would prove nothing');
  for (const [sink, text] of sinks)
    for (const canary of wanted)
      if (text.includes(canary.core)) {
        const key = `${canary.kind}, planted in ${canary.place}`;
        found.set(key, [...(found.get(key) ?? []), sink]);
      }
  return [...found].map(([key, where]) => `${key} -> ${where.join('; ')}`);
}

const SESSION_TOOLS = [
  'mcp salidium_check_session',
  'mcp salidium_get_brief',
  'mcp salidium_file_impact',
  'mcp salidium_repo_coordination',
];
const only = (keep: (name: string) => boolean) => [...outputs].filter(([name]) => keep(name));
const engineMcp = (name: string) => name.startsWith('mcp ') && !SESSION_TOOLS.includes(name);
const fromRepository = (c: Canary) =>
  !c.place.startsWith('session') && !c.place.startsWith('patch');

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-atk-priv-cli-')));
  const userHome = join(root, 'person-home');
  mkdirSync(userHome);
  for (const [key, value] of [
    ['HOME', userHome],
    ['SALIDIUM_LOG_FILE', join(root, 'daemon.log')],
    ['SALIDIUM_EXPLAINER', 'off'],
  ] as const) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  home = join(userHome, '.salidium');
  repo = join(userHome, 'work', 'demo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  write(repo, 'package.json', '{"name":"demo","dependencies":{"express":"4.0.0"}}');
  write(repo, 'tsconfig.json', '{"compilerOptions":{"strict":true},"include":["src/**/*"]}');
  write(
    repo,
    'src/core/keys.ts',
    `${[...KNOWN, ...GAPS].map((kind, n) => `export const VALUE_${n} = "${plant(kind, 'string literal')}";`).join('\n')}\n// ${all('comment')}\nexport function connect(id: string): string {\n  return id;\n}\n`,
  );
  write(
    repo,
    'src/api/routes.ts',
    `import express from 'express';\nimport { connect } from '../core/keys.js';\nconst app = express();\n${routes('route string')}\n`,
  );
  write(
    repo,
    '.salidium/invariants.json',
    JSON.stringify({
      version: 1,
      rules: [
        {
          id: 'api-no-core',
          kind: 'layer-boundary',
          severity: 'must',
          description: `api must not use core ${plant('vault token', 'invariant description')}`,
          fromPrefix: 'src/api',
          forbiddenTargetPrefixes: ['src/core'],
        },
      ],
    }),
  );
  git(repo, 'add', '-f', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  write(
    repo,
    'src/api/fresh.ts',
    `import express from 'express';\nimport { connect } from '../core/keys.js';\nconst app = express();\n${routes('untracked route')}\n`,
  );
  write(userHome, `.claude/projects/-work-demo/${SESSION_ID}.jsonl`, transcript(repo));
  const daemon = await startDaemon({
    home,
    userHome,
    port: 0,
    historyDays: 30,
    gitEnrichment: false,
    historyWarmup: false,
  });
  const listed = async () => {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/sessions`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    return response.text();
  };
  for (let tries = 0; tries < 100 && !(await listed()).includes(SESSION_ID); tries++)
    await new Promise((resolve) => setTimeout(resolve, 50));
  await daemon.stop();

  await mcp('graph_overview');
  await mcp('graph_trace', { symbol: 'connect' });
  await mcp('context_pack', { query: 'connect value hooks', budgetTokens: 24_000 });
  await mcp('change_review');
  await mcp('check_patch', {
    patch: [
      'diff --git a/src/api/patched.ts b/src/api/patched.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/api/patched.ts',
      '@@ -0,0 +1,9 @@',
      "+import { connect } from '../core/keys.js';",
      `+export const P = '${all('patch literal')}';`,
      ...routes('patch route')
        .split('\n')
        .map((line) => `+${line}`),
      '',
    ].join('\n'),
  });
  await mcp('verify_change');
  await mcp('repo_diagnostics');
  await mcp('affected_tests');
  await mcp('export_constraints');
  await mcp('remote_tour');
  await mcp('salidium_check_session', { sessionId: SESSION_ID });
  await mcp('salidium_get_brief', { sessionId: SESSION_ID });
  await mcp('salidium_file_impact', { files: ['src/api/routes.ts'] });
  await mcp('salidium_repo_coordination');

  await cli('review --format=json', runReviewCommand, ['review', '.', '--format=json']);
  await cli('review --format=sarif', runReviewCommand, ['review', '.', '--format=sarif']);
  await cli('review --format=markdown', runReviewCommand, ['review', '.', '--format=markdown']);
  await cli('review', runReviewCommand, ['review', '.']);
  await cli('verify --json', runVerifyCommand, ['verify', '.', '--json']);
  await cli('diagnostics --json', runDiagnosticsCommand, ['diagnostics', '.', '--json']);
  await cli('tests --json', runTestsCommand, ['tests', '.', '--json']);
  await cli('pack', runPackCommand, ['pack', '.', '--query=connect value hooks']);
  await cli('graph overview --json', runGraphCommand, ['graph', 'overview', '.', '--json']);
  await cli('tour --json', runTourCommand, ['tour', '.', '--json']);
  await cli('invariants check --json', runInvariantsCommand, [
    'invariants',
    'check',
    '.',
    '--json',
  ]);
  checkpoint = join(root, 'export.slcp');
  await cli('checkpoint build', runCheckpointCommand, ['checkpoint', 'build', '.', '--json']);
  await cli('checkpoint export', runCheckpointCommand, [
    'checkpoint',
    'export',
    '.',
    `--output=${checkpoint}`,
    '--json',
  ]);
  let checked = '';
  const io = {
    out: (s: string) => {
      checked += s;
    },
    err: (s: string) => {
      checked += s;
    },
  };
  await runCheckSessionCommand(SESSION_ID, ['--json'], { home, json: true, cwd: repo }, io);
  outputs.set('cli check-session --json', checked);
}, 120_000);

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('secrets with a shape both redactors know', () => {
  it('ATK-PRIV-30: they reach no MCP tool result, CLI output, SARIF or Markdown export', () => {
    expect(
      leaks(
        (c) => KNOWN.includes(c.kind) && c.place !== 'session branch',
        only(() => true),
      ),
    ).toEqual([]);
  });
});

describe('secrets the released redactor removes and the engine lets through', () => {
  for (const [id, kind] of [
    ['ATK-PRIV-31', 'vault token'],
    ['ATK-PRIV-32', 'stripe prod key'],
    ['ATK-PRIV-33', 'slack xoxe token'],
  ] as const) {
    const sample = () => MAKE[kind]('sample');

    it(`${id}a: ${kind} in repository text reaches no MCP tool result`, () => {
      expect(createRedactor().redact(`"${sample()}"`).text).not.toContain(sample().slice(8, 20));
      expect(leaks((c) => c.kind === kind && fromRepository(c), only(engineMcp))).toEqual([]);
    });

    it(`${id}b: ${kind} in repository text reaches no CLI output, SARIF or Markdown export`, () => {
      expect(
        leaks(
          (c) => c.kind === kind && fromRepository(c),
          only((name) => name.startsWith('cli ')),
        ),
      ).toEqual([]);
    });
  }

  it('ATK-PRIV-34: none of them comes back from a patch passed to check_patch', () => {
    expect(
      leaks(
        (c) => GAPS.includes(c.kind) && c.place.startsWith('patch'),
        only((name) => name === 'mcp check_patch'),
      ),
    ).toEqual([]);
  });
});

describe('session tools', () => {
  it('ATK-PRIV-35: secrets in prompts, answers and edits reach no session tool result', () => {
    expect(
      leaks((c) => c.place.startsWith('session') && c.place !== 'session branch', [...outputs]),
    ).toEqual([]);
  });

  it('ATK-PRIV-36: a token in the branch name is masked in session tool results', () => {
    expect(leaks((c) => c.place === 'session branch', [...outputs])).toEqual([]);
  });

  // Unlike the engine tools, these say which working tree an answer is about, by its folder.
  it('ATK-PRIV-37: session tool results name no folder but the repository of the session', () => {
    expect(
      only((name) => SESSION_TOOLS.includes(name))
        .map(([name, text]) => [name, text.replaceAll(repo, '')] as const)
        .filter(([, text]) => text.includes(root))
        .map(([name, text]) => `${name}: ${text.split(root).length - 1} absolute paths`),
    ).toEqual([]);
  });
});

describe('paths and exported files', () => {
  it('ATK-PRIV-38: engine MCP tools and engine CLI output name no absolute home path', () => {
    const exposed = only((name) => !SESSION_TOOLS.includes(name) && !name.includes('check-session'))
      .filter(([, text]) => text.includes(root) || text.includes('person-home'))
      .map(([name]) => name);
    expect(exposed).toEqual([]);
  });

  it('ATK-PRIV-39: an exported compiler checkpoint is private and holds no planted secret or home path', () => {
    expect(existsSync(checkpoint)).toBe(true);
    expect(statSync(checkpoint).mode & 0o777).toBe(0o600);
    const bytes = readFileSync(checkpoint);
    let text = bytes.toString('latin1');
    let frames = 0;
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
    for (let at = bytes.indexOf(magic); at >= 0; at = bytes.indexOf(magic, at + 1)) {
      try {
        text += zstdDecompressSync(bytes.subarray(at)).toString('latin1');
        frames++;
      } catch {
        // Four matching bytes inside other data, not a frame.
      }
    }
    expect(frames).toBeGreaterThan(0);
    expect(text).toContain('src/core/keys.ts');
    expect(leaks(() => true, [['checkpoint', text]])).toEqual([]);
    expect(text.includes(root)).toBe(false);
  });
});
