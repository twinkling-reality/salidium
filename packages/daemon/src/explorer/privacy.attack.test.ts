/**
 * Privacy attacks on everything the Explorer, session questions and the companion return or store.
 *
 * A synthetic repository and a synthetic Claude Code transcript carry one unique fake secret per
 * kind and place. One throwaway daemon ingests both, every route is called, and the replies, the
 * daemon log and every stored file are searched for those values.
 *
 * Every test asserts the secure behaviour, so a red test is an attack that worked. Failure messages
 * name the kind of secret, where it was planted and where it came out, never the value. All values
 * are generated from a seed at run time and match no real credential.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { applyEvent, createInitialState, createRedactor } from '@salidium/core';
import type { StoredEvent } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { issueCompanionCredential } from '../companion/credentials.ts';
import { type DaemonHandle, startDaemon } from '../daemon.ts';
import { askSessionWithBackend } from '../enrich/askSession.ts';
import type { ExplainerBackend } from '../enrich/explainerBackends.ts';
import { redactDiagnosticValue } from '../operations/diagnostics.ts';

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz0123456789';
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function seeded(seed: string, length: number, alphabet = ALNUM): string {
  let out = '';
  for (let block = 0; out.length < length; block++) {
    for (const byte of createHash('sha256').update(`${seed}:${block}`).digest()) {
      if (out.length < length) out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

/** Random text that always ends in a digit and letter mix, as real tokens do. */
const mixed = (seed: string, length: number) => `${seeded(seed, length - 3)}7q4`;

/** Prefixes are split so that no scanner reads this file as holding a credential. */
const MAKE = {
  'aws access key': (s: string) => `${'AK'}IA${seeded(s, 16, BASE32)}`,
  'aws ABIA key': (s: string) => `${'AB'}IA${seeded(s, 16, BASE32)}`,
  'github token': (s: string) => `${'gh'}p_${mixed(s, 36)}`,
  'openai key': (s: string) => `${'sk'}-${seeded(s, 20)}${'T3Blbk'}FJ${mixed(`${s}b`, 20)}`,
  'anthropic key': (s: string) => `${'sk'}-ant-api03-${mixed(s, 93)}AA`,
  'npm token': (s: string) => `${'np'}m_${mixed(s, 36)}`,
  jwt: (s: string) => `${'ey'}J${mixed(s, 20)}.${'ey'}J${mixed(`${s}b`, 40)}.${mixed(`${s}c`, 43)}`,
  'vault token': (s: string) => `${'hv'}s.${mixed(s, 95)}`,
  'stripe prod key': (s: string) => `${'sk'}_prod_${mixed(s, 24)}`,
  'slack xoxe token': (s: string) =>
    `${'xo'}xe-${seeded(s, 12, '0123456789')}-${mixed(`${s}b`, 24)}`,
  password: (s: string) => mixed(s, 16),
  'opaque token': (s: string) => mixed(s, 40),
  /** The `sk-` family used by vendors other than OpenAI: no marker in the middle. */
  'openrouter key': (s: string) => `${'sk'}-or-v1-${seeded(s, 64, '0123456789abcdef')}`,
} as const;
type Kind = keyof typeof MAKE;

/** Kinds that both the released redactor and the new one know by shape. */
const KNOWN: readonly Kind[] = [
  'aws access key',
  'github token',
  'openai key',
  'anthropic key',
  'npm token',
  'jwt',
];

interface Canary {
  readonly kind: Kind | 'private key body';
  readonly place: string;
  /** The middle of the value: a masked form that keeps a prefix does not contain it. */
  readonly core: string;
}

const canaries = new Map<string, Canary>();

function plant(kind: Kind, place: string): string {
  const value = MAKE[kind](`${kind}|${place}`);
  const middle = Math.floor(value.length / 2);
  canaries.set(`${kind}|${place}`, { kind, place, core: value.slice(middle - 6, middle + 6) });
  return value;
}

function plantPem(place: string): string {
  const lines = [0, 1, 2, 3].map((n) => mixed(`pem|${place}|${n}`, 64));
  canaries.set(`pem|${place}`, {
    kind: 'private key body',
    place,
    core: (lines[1] ?? '').slice(20, 34),
  });
  const label = `RSA ${'PRIVATE'} KEY`;
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`;
}

const all = (place: string, kinds: readonly Kind[] = Object.keys(MAKE).slice(0, 10) as Kind[]) =>
  kinds.map((kind) => plant(kind, place)).join(' ');

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    stdio: 'pipe',
  });
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

const express = (route: string, body: string) =>
  `app.get('${route}', (req: any, res: any) => { res.send(${body}); });`;

function buildRepository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  write(
    dir,
    'package.json',
    JSON.stringify(
      {
        name: 'demo-app',
        version: '1.0.0',
        description: `demo ${plant('github token', 'package description')}`,
        repository: `https://dev:${plant('password', 'package url')}@git.example/o/r.git`,
        config: { dsn: `postgres://app:${plant('password', 'package url')}@db.example/x` },
        scripts: { test: `TOKEN=${plant('github token', 'package script')} vitest run` },
        dependencies: { express: '4.0.0' },
      },
      null,
      1,
    ),
  );
  write(dir, 'tsconfig.json', '{"compilerOptions":{"strict":true},"include":["src/**/*"]}');
  write(
    dir,
    'README.md',
    `# Demo ${all('readme heading')}\n\n## Setup\n\nUse ${all('readme body')}\n`,
  );
  const literals = (Object.keys(MAKE).slice(0, 10) as Kind[]).map(
    (kind, n) => `export const VALUE_${n} = "${plant(kind, 'string literal')}";`,
  );
  write(
    dir,
    'src/core/keys.ts',
    [
      ...literals,
      `export const DB = "postgres://app:${plant('password', 'connection string')}@db.example/p";`,
      `export const H1 = { Authorization: 'Bearer ${plant('opaque token', 'bearer header')}' };`,
      `export const H2 = "Authorization: token ${plant('opaque token', 'authorization token header')}";`,
      `export enum E { Gh = "${plant('github token', 'enum value')}" }`,
      `// comment ${all('comment')}`,
      `export function connect(gh = "${plant('github token', 'default parameter')}"): string {`,
      '  return gh;',
      '}',
      `export const KEY = \`${plantPem('source literal')}\`;`,
      '',
    ].join('\n'),
  );
  write(
    dir,
    'src/core/opaque.ts',
    [
      `export const CACHE = "redis://:${plant('password', 'redis url without a user')}@cache.example:6379";`,
      `export const apiToken: string = "${plant('opaque token', 'typed constant')}";`,
      `export const fallback = process.env.API_TOKEN ?? '${plant('opaque token', 'environment default')}';`,
      `export function login(password: string = "${plant('password', 'typed default parameter')}"): string {`,
      '  return password;',
      '}',
      '',
    ].join('\n'),
  );
  write(
    dir,
    'src/api/routes.ts',
    [
      "import express from 'express';",
      "import { connect } from '../core/keys.js';",
      'const app = express();',
      ...(Object.keys(MAKE).slice(0, 10) as Kind[]).map((kind) =>
        express(`/hooks/${plant(kind, 'route string')}`, 'connect(req.query.id)'),
      ),
      'export async function call(): Promise<void> {',
      `  await fetch('https://api.example/v1/in/${plant('github token', 'fetch url')}');`,
      `  await fetch('https://u:${plant('password', 'fetch url')}@api.example/v1/z');`,
      '}',
      '',
    ].join('\n'),
  );
  write(
    dir,
    'src/api/routes.test.ts',
    `import { call } from './routes.js';\ndescribe('uses ${plant('github token', 'test name')}', () => { it('calls', () => { call(); }); });\n`,
  );
  write(
    dir,
    'svc/main.go',
    `package main\n\nfunc Run() string {\n\tapiToken := "${plant('opaque token', 'go short variable')}"\n\treturn apiToken\n}\n`,
  );
  write(
    dir,
    'svc/app.py',
    `def login(api_key="${plant('opaque token', 'python default')}"):\n    """doc ${all('docstring')}"""\n    return api_key\n`,
  );
  for (const [rel, text] of [
    ['.env', `DB_PASSWORD=${plant('password', 'sensitive file .env')}\n`],
    ['.env.local', `X=${plant('github token', 'sensitive file .env.local')}\n`],
    ['.npmrc', `//r.example/:_authToken=${plant('npm token', 'sensitive file .npmrc')}\n`],
    ['.netrc', `machine a login b password ${plant('password', 'sensitive file .netrc')}\n`],
    ['credentials.json', `{"k":"${plant('opaque token', 'sensitive file credentials.json')}"}\n`],
    ['secrets.yaml', `k: ${plant('opaque token', 'sensitive file secrets.yaml')}\n`],
    ['terraform.tfstate', `{"v":"${plant('opaque token', 'sensitive file tfstate')}"}\n`],
    ['id_rsa', plantPem('sensitive file id_rsa')],
  ] as const)
    write(dir, rel, text);
  const fileName = plant('github token', 'file name');
  const directoryName = plant('github token', 'directory name');
  namedSecrets.push(fileName, directoryName);
  write(dir, `src/${fileName}.ts`, 'export const a1 = 1;\n');
  write(dir, `src/${directoryName}/mod.ts`, 'export const b1 = 1;\n');
  write(dir, 'src/gone.ts', `export const gone = "${all('deleted line')}";\n`);
  write(
    dir,
    '.salidium/invariants.json',
    JSON.stringify({
      version: 1,
      rules: [
        {
          id: 'api-no-core',
          kind: 'layer-boundary',
          severity: 'must',
          description: `api must not use core ${all('invariant description')}`,
          fromPrefix: 'src/api',
          forbiddenTargetPrefixes: ['src/core'],
        },
      ],
    }),
  );
  git(dir, 'add', '-f', '.');
  git(dir, 'commit', '-q', '-m', `init ${all('commit subject', ['github token', 'vault token'])}`);
  git(dir, 'checkout', '-q', '-b', `feat/${plant('github token', 'branch name')}`);
  git(
    dir,
    'remote',
    'add',
    'origin',
    `https://bot:${plant('opaque token', 'remote url')}@git.example/o/r.git`,
  );
  // The working tree differs from the commit: one new file, one changed, one deleted, one ignored.
  write(
    dir,
    'src/api/fresh.ts',
    `export const NEW = '${all('untracked file')}';\n${express('/fresh', 'req.query.q')}\n`,
  );
  const routes = join(dir, 'src/api/routes.ts');
  writeFileSync(
    routes,
    `${readFileSync(routes, 'utf8')}export const MOD = '${all('modified line')}';\n`,
  );
  rmSync(join(dir, 'src/gone.ts'));
  write(dir, '.env.production', `K=${plant('github token', 'sensitive file .env.production')}\n`);
}

const PROVIDER_SESSION = '11111111-2222-4333-8444-555555555555';
const SESSION = `claude-code:${PROVIDER_SESSION}`;

/** A Claude Code transcript with fake secrets in every text field a session label can come from. */
function buildTranscript(repo: string): string {
  let clock = Date.now() - 300_000;
  let serial = 0;
  let parent: string | null = null;
  const lines: unknown[] = [];
  const push = (type: string, message: unknown, extra: Record<string, unknown> = {}) => {
    const uuid = `r${serial++}`;
    clock += 2000;
    lines.push({
      type,
      uuid,
      parentUuid: parent,
      cwd: repo,
      sessionId: PROVIDER_SESSION,
      version: '2.1.233',
      gitBranch: 'main',
      userType: 'external',
      entrypoint: 'cli',
      isSidechain: false,
      timestamp: new Date(clock).toISOString(),
      message,
      ...extra,
    });
    parent = uuid;
    return uuid;
  };
  const say = (content: unknown[], stop: string) =>
    push('assistant', {
      model: 'claude-opus-5',
      id: `m${serial}`,
      type: 'message',
      role: 'assistant',
      content,
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  const ask = (content: string) =>
    push(
      'user',
      { role: 'user', content },
      {
        promptId: `p${serial}`,
        promptSource: 'typed',
        permissionMode: 'default',
        origin: { kind: 'human' },
      },
    );
  const tool = (name: string, input: unknown, text: string, result: unknown, isError = false) => {
    const id = `toolu_${serial}`;
    const from = say(
      [
        { type: 'text', text: `Working ${all('session assistant text')}` },
        { type: 'tool_use', id, name, input },
      ],
      'tool_use',
    );
    push(
      'user',
      {
        role: 'user',
        content: [{ tool_use_id: id, type: 'tool_result', content: text, is_error: isError }],
      },
      { promptId: 'p0', toolUseResult: result, sourceToolAssistantUUID: from },
    );
  };
  const edit = (rel: string, text: string) => {
    const filePath = join(repo, rel);
    tool('Edit', { file_path: filePath, old_string: 'x', new_string: text }, 'ok', {
      filePath,
      oldString: 'x',
      newString: text,
      originalFile: null,
      structuredPatch: [
        { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-x', `+${text}`] },
      ],
      userModified: false,
      replaceAll: false,
    });
  };
  const output = `out ${all('session tool output')}`;
  ask(`Rotate ${plant('openrouter key', 'opening prompt')} please`);
  ask(`Fix login ${all('session prompt')}`);
  tool(
    'Bash',
    { command: `curl -H 'X: ${all('session command')}' https://x.example`, description: 'call it' },
    output,
    { stdout: output, stderr: '', interrupted: false, isImage: false, noOutputExpected: false },
  );
  edit('src/api/routes.ts', `k ${all('session edit text')}`);
  edit('.env', `DB_PASSWORD=${plant('password', 'session edit of .env')}`);
  tool(
    'Bash',
    { command: 'pnpm vitest run', description: 'tests' },
    `FAIL ${all('session failing test output')}\nTests 1 failed`,
    `Error: Exit code 1 ${all('session failing test output')}`,
    true,
  );
  say([{ type: 'text', text: `Done. ${all('session final text')}` }], 'end_turn');
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
}

let root = '';
let home = '';
let userHome = '';
let repo = '';
let logFile = '';
let daemon: DaemonHandle | undefined;
let repoId = '';
let companionToken = '';
let askEvidence = '';
let askReply = '';
const saved: Record<string, string | undefined> = {};
/** Reply text by route name. */
const replies = new Map<string, string>();
const companionStatus = new Map<string, number>();
/** Stored text by path relative to the throwaway Salidium folder, zstd frames expanded. */
const stored = new Map<string, string>();
const looseModes: string[] = [];
/** Secrets used as file and folder names, masked wherever a test prints a stored path. */
const namedSecrets: string[] = [];

const EXPLORER = (name: string) => name.startsWith('explorer ');

async function call(
  name: string,
  path: string,
  body?: unknown,
  token = daemon?.token,
  expected = 200,
): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${daemon?.port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (response.status !== expected)
    throw new Error(`${name} answered ${response.status}, so this test would prove nothing`);
  replies.set(name, text);
  return JSON.parse(text);
}

function collectIds(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) for (const item of value) collectIds(item, into);
  else if (value && typeof value === 'object') {
    const id = (value as { id?: unknown }).id;
    if (typeof id === 'string') into.add(id);
    for (const item of Object.values(value)) collectIds(item, into);
  }
}

function readStored(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const name = relative(home, path);
    const mode = statSync(path).mode & 0o777;
    if (entry.isDirectory()) {
      if (mode !== 0o700) looseModes.push(`${name.slice(0, 60)} ${mode.toString(8)}`);
      readStored(path);
      continue;
    }
    if (mode !== 0o600 && !(name === 'hooks/relay.sh' && mode === 0o700))
      looseModes.push(`${name.slice(0, 60)} ${mode.toString(8)}`);
    const bytes = readFileSync(path);
    let text = `${name}\n${bytes.toString('latin1')}`;
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
    for (let at = bytes.indexOf(magic); at >= 0; at = bytes.indexOf(magic, at + 1)) {
      try {
        text += zstdDecompressSync(bytes.subarray(at)).toString('latin1');
      } catch {
        // Four matching bytes inside other data, not a frame.
      }
    }
    // Commit and repository ids are noise in a failure message.
    let label = name.replace(/[0-9a-f]{40}/g, '<commit>').replace(/[0-9a-f]{16}/g, '<repo>');
    for (const value of namedSecrets) label = label.replace(value, '<secret name>');
    stored.set(label, (stored.get(label) ?? '') + text);
  }
}

/** Names every place a matching canary came out: "kind, planted in place -> sink". */
function leaks(
  which: (canary: Canary) => boolean,
  sinks: Iterable<readonly [string, string]> = [...replies, ...stored, ['daemon log', daemonLog()]],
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

const daemonLog = () => readFileSync(logFile, 'utf8');
const engineStored = () => [...stored].filter(([name]) => name.startsWith('engine/'));
const explorerSinks = () => [
  ...[...replies].filter(([name]) => EXPLORER(name)),
  ...engineStored(),
  ['daemon log', daemonLog()] as const,
];
const inRepositoryText = (place: string) =>
  !/^(session|opening prompt|sensitive|file name|directory name|branch|commit|remote)/.test(place);

/** Proves the released redactor removes the value, so a leak is a gap in the new one. */
function releasedRedactorRemoves(text: string, secret: string): boolean {
  return !createRedactor().redact(text).text.includes(secret.slice(8, 20));
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-atk-priv-')));
  userHome = join(root, 'person-home');
  mkdirSync(userHome);
  logFile = join(root, 'daemon.log');
  writeFileSync(logFile, '');
  for (const [key, value] of [
    ['HOME', userHome],
    ['SALIDIUM_LOG_FILE', logFile],
    ['SALIDIUM_EXPLAINER', 'off'],
  ] as const) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  home = join(userHome, '.salidium');
  repo = join(userHome, 'work', 'demo');
  buildRepository(repo);
  write(userHome, `.claude/projects/-work-demo/${PROVIDER_SESSION}.jsonl`, buildTranscript(repo));
  daemon = await startDaemon({
    home,
    userHome,
    port: 0,
    historyDays: 30,
    gitEnrichment: true,
    historyWarmup: false,
  });
  companionToken = issueCompanionCredential(home, 'phone').token;

  const registered = (await call('explorer repos/register', '/api/explorer/repos/register', {
    path: repo,
  })) as { repo: { repoId: string } };
  repoId = registered.repo.repoId;
  const stream = new AbortController();
  let streamed = '';
  const events = await fetch(
    `http://127.0.0.1:${daemon.port}/api/explorer/events?repoId=${repoId}`,
    { headers: { Authorization: `Bearer ${daemon.token}` }, signal: stream.signal },
  );
  const reading = (async () => {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of events.body as unknown as AsyncIterable<Uint8Array>)
        streamed += decoder.decode(chunk, { stream: true });
    } catch {
      // Aborted below.
    }
  })();

  const post = (route: string, body: Record<string, unknown> = {}, name = route) =>
    call(`explorer ${name}`, `/api/explorer/${route}`, { repoId, ...body });
  await post('precise/upgrade', { wait: true });
  const ids = new Set<string>();
  collectIds(await post('graph/overview', { depth: 1 }), ids);
  let expanded = '';
  for (const nodeId of [...ids].slice(0, 80)) {
    const response = await fetch(`http://127.0.0.1:${daemon.port}/api/explorer/graph/expand`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${daemon.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoId, nodeId }),
    });
    expanded += await response.text();
  }
  replies.set('explorer graph/expand', expanded);
  await post('graph/trace', { symbol: 'call' });
  await post('graph/impact', { symbol: 'connect', direction: 'both' });
  const files = [
    'src/core/keys.ts',
    'src/core/opaque.ts',
    'src/api/routes.ts',
    'src/api/fresh.ts',
    'src/api/routes.test.ts',
    'src/gone.ts',
    'svc/app.py',
    'svc/main.go',
    'README.md',
    'package.json',
    '.env',
    '.env.production',
    '.npmrc',
    '.netrc',
    'credentials.json',
    'secrets.yaml',
    'terraform.tfstate',
    'id_rsa',
  ];
  for (const path of files)
    await post(
      'context/pack',
      { budgetTokens: 24_000, locs: [{ path, startLine: 1, endLine: 80 }] },
      `context/pack ${path}`,
    );
  await post('context/pack', { budgetTokens: 24_000, query: 'token password key connect' });
  for (const query of ['', 'hooks', 'src', 'fresh', 'route'])
    await post('search', { query, limit: 50 }, `search "${query}"`);
  await post('diagnostics/repo', { maxPerCategory: 50 });
  await post('review/change');
  await post('review/export', { format: 'sarif' }, 'review/export sarif');
  await post('review/export', { format: 'markdown' }, 'review/export markdown');
  await post('invariants/verify');
  await post('drift', { record: true });
  await post('remote/tour');
  await call('explorer drift read', `/api/explorer/drift?repoId=${repoId}`);
  await call('explorer repos', '/api/explorer/repos');
  await call('explorer catalog/roots', '/api/explorer/catalog/roots', {
    path: join(userHome, 'work'),
    trustZone: 'personal',
  });
  await call('explorer catalog/repos', '/api/explorer/catalog/repos?allowPersonal=true');
  await call('explorer catalog/recall', '/api/explorer/catalog/recall', {
    query: 'demo setup',
    allowPersonal: true,
  });

  const encoded = encodeURIComponent(SESSION);
  await call('explorer attribution', `/api/explorer/sessions/${encoded}/attribution`, {});
  await call('explorer drift with session', `/api/explorer/drift?repoId=${repoId}`);
  await call('session search', '/api/sessions/search?q=Fix');
  for (const query of ['hooks', 'login'])
    await call(`session search ${query}`, `/api/sessions/search?q=${query}`);
  const recorded = (await call('events', `/api/sessions/${encoded}/events`)) as {
    events?: StoredEvent[];
  };
  replies.delete('events');

  const state = createInitialState({
    sessionId: SESSION,
    provider: 'claude-code',
    providerSessionId: PROVIDER_SESSION,
    cwd: repo,
  });
  for (const event of recorded.events ?? (recorded as unknown as StoredEvent[]))
    applyEvent(state, event);
  const backend = {
    id: 'stub',
    generate: async (input: { evidence: string }) => {
      askEvidence = input.evidence;
      const catalog = JSON.parse(input.evidence).evidenceCatalog as { id: string }[];
      const evidencePoints = [];
      for (let at = 0; at < catalog.length && at < 40; at += 8)
        evidencePoints.push({
          statement: 'A recorded fact.',
          evidenceIds: catalog.slice(at, at + 8).map((item) => item.id),
        });
      return {
        model: 'stub',
        output: JSON.stringify({
          answer: 'It is recorded.',
          confidence: 'supported',
          evidencePoints,
          gaps: [],
          suggestedFollowUpForAgent: null,
        }),
      };
    },
  } as unknown as ExplainerBackend;
  const attempt = await askSessionWithBackend(
    state,
    { question: `why ${all('session question', ['github token', 'vault token'])}` },
    { backend, cadence: 'live' as never, mode: 'claude' as never, environment: {} },
  );
  if (attempt.status !== 'generated') throw new Error(`ask returned ${attempt.status}`);
  // The question is the owner's own text coming straight back, so it is not part of the check.
  askReply = JSON.stringify({ ...attempt.answer, question: '' });

  for (const [name, path, body] of [
    ['repos', '/api/explorer/repos', undefined],
    ['context/pack', '/api/explorer/context/pack', { repoId, query: 'connect' }],
    ['review/change', '/api/explorer/review/change', { repoId }],
    ['drift', `/api/explorer/drift?repoId=${repoId}`, undefined],
    ['catalog/repos', '/api/explorer/catalog/repos', undefined],
    ['attribution', `/api/explorer/sessions/${encoded}/attribution`, undefined],
    ['ask', `/api/sessions/${encoded}/ask`, { question: 'why' }],
  ] as const) {
    const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${companionToken}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    companionStatus.set(name, response.status);
    await response.text();
  }

  write(repo, 'src/api/live.ts', `export const LIVE = '${all('live edit')}';\n`);
  for (let tries = 0; tries < 60 && !streamed.includes('live.ts'); tries++)
    await new Promise((resolve) => setTimeout(resolve, 100));
  stream.abort();
  await reading;
  replies.set('explorer events', streamed);

  await daemon.stop();
  readStored(home);
}, 120_000);

afterAll(async () => {
  await daemon?.stop();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('Explorer replies and stored files', () => {
  it('ATK-PRIV-01: a secret with a shape both redactors know never leaves repository text', () => {
    expect(
      leaks(
        (c) => (KNOWN as readonly string[]).includes(c.kind) && inRepositoryText(c.place),
        explorerSinks(),
      ),
    ).toEqual([]);
  });

  it('ATK-PRIV-02: connection string passwords, bearer headers, PEM bodies and keyed defaults stay out', () => {
    const places = [
      'connection string',
      'package url',
      'fetch url',
      'bearer header',
      'source literal',
      'python default',
    ];
    expect(leaks((c) => places.includes(c.place), explorerSinks())).toEqual([]);
  });

  it('ATK-PRIV-03: contents of .env, .npmrc, .netrc, credentials, tfstate and key files are never read out or stored', () => {
    expect(leaks((c) => c.place.startsWith('sensitive file'), explorerSinks())).toEqual([]);
  });

  it('ATK-PRIV-04: the password in the remote URL and the commit subject are never returned or stored', () => {
    expect(
      leaks((c) => c.place === 'remote url' || c.place === 'commit subject', explorerSinks()),
    ).toEqual([]);
  });

  it('ATK-PRIV-05: no Explorer reply or event names the home folder or the repository path', () => {
    const exposed = [...replies]
      .filter(([name]) => EXPLORER(name))
      .filter(([, text]) => text.includes(root) || text.includes('person-home'))
      .map(([name]) => name);
    expect(exposed).toEqual([]);
  });

  it('ATK-PRIV-06: every stored file is 0600 inside 0700 folders', () => {
    expect(engineStored().length).toBeGreaterThan(5);
    expect(looseModes).toEqual([]);
  });
});

describe('secrets the released redactor removes and the Explorer redactor lets through', () => {
  for (const [id, kind] of [
    ['ATK-PRIV-07', 'vault token'],
    ['ATK-PRIV-08', 'stripe prod key'],
    ['ATK-PRIV-09', 'slack xoxe token'],
    ['ATK-PRIV-10', 'aws ABIA key'],
  ] as const) {
    it(`${id}: ${kind} in repository text reaches no reply, export or stored file`, () => {
      const sample = MAKE[kind]('sample');
      expect(releasedRedactorRemoves(`export const V = "${sample}";`, sample)).toBe(true);
      expect(leaks((c) => c.kind === kind && inRepositoryText(c.place), explorerSinks())).toEqual(
        [],
      );
    });
  }

  it('ATK-PRIV-11: the value of an "Authorization: token" header reaches no reply or stored file', () => {
    const sample = MAKE['opaque token']('sample');
    expect(releasedRedactorRemoves(`"Authorization: token ${sample}"`, sample)).toBe(true);
    expect(leaks((c) => c.place === 'authorization token header', explorerSinks())).toEqual([]);
  });

  it('ATK-PRIV-12: a Go token assigned with := reaches no reply or stored file', () => {
    const sample = MAKE['opaque token']('sample');
    expect(releasedRedactorRemoves(`apiToken := "${sample}"`, sample)).toBe(true);
    expect(leaks((c) => c.place === 'go short variable', explorerSinks())).toEqual([]);
  });
});

describe('secrets neither redactor removes', () => {
  it('ATK-PRIV-13: passwords in a redis URL without a user, typed constants, typed defaults and environment fallbacks stay out', () => {
    const places = [
      'redis url without a user',
      'typed constant',
      'typed default parameter',
      'environment default',
    ];
    expect(leaks((c) => places.includes(c.place), explorerSinks())).toEqual([]);
  });
});

describe('names rather than contents', () => {
  it('ATK-PRIV-14: a token used as a file or folder name is masked in replies and stored files', () => {
    expect(
      leaks((c) => c.place === 'file name' || c.place === 'directory name', explorerSinks()),
    ).toEqual([]);
  });

  it('ATK-PRIV-15: a token in the branch name is masked in the catalog', () => {
    expect(leaks((c) => c.place === 'branch name', explorerSinks())).toEqual([]);
  });
});

describe('session text', () => {
  const fromSession = (c: Canary) => c.place.startsWith('session');

  it('ATK-PRIV-16: secrets in prompts, commands, output, edits and answers never reach attribution, drift or session search', () => {
    expect(replies.get('explorer attribution')).toContain('"available":true');
    expect(leaks(fromSession)).toEqual([]);
  });

  it('ATK-PRIV-17: the evidence sent to the model for a session question holds no secret', () => {
    expect(askEvidence).toContain('evidenceCatalog');
    expect(leaks((c) => c.kind !== 'openrouter key', [['model evidence', askEvidence]])).toEqual(
      [],
    );
  });

  it('ATK-PRIV-24: an sk- key from a vendor other than OpenAI is masked in the evidence sent to the model', () => {
    expect(leaks((c) => c.kind === 'openrouter key', [['model evidence', askEvidence]])).toEqual(
      [],
    );
  });

  it('ATK-PRIV-25: the evidence sent to the model for a session question names no home folder', () => {
    expect(askEvidence.split(root).length - 1).toBe(0);
  });

  it('ATK-PRIV-18: the answer to a session question holds no secret from the session', () => {
    expect(askReply).toContain('citations');
    expect(leaks(fromSession, [['answer', askReply]])).toEqual([]);
  });

  it('ATK-PRIV-19: citations in a session answer carry no absolute home path', () => {
    const paths = (JSON.parse(askReply).citations as { path?: string }[]).filter((c) => c.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((c) => c.path?.startsWith(root)).length).toBe(0);
  });
});

describe('companion and logs', () => {
  it('ATK-PRIV-20: a companion token opens no Explorer route and cannot ask about a session', () => {
    expect(Object.fromEntries(companionStatus)).toEqual({
      repos: 403,
      'context/pack': 403,
      'review/change': 403,
      drift: 403,
      'catalog/repos': 403,
      attribution: 403,
      ask: 403,
    });
  });

  it('ATK-PRIV-21: the companion token is stored only as a digest and appears in no reply or log', () => {
    const where = [...replies, ...stored, ['daemon log', daemonLog()] as const]
      .filter(([, text]) => text.includes(companionToken))
      .map(([name]) => name);
    expect(where).toEqual([]);
    expect([...stored.keys()]).toContain('companion-credentials.json');
  });

  it('ATK-PRIV-22: the daemon log holds no planted secret and not the owner token', () => {
    expect(daemonLog()).toContain('daemon listening');
    expect(leaks(() => true, [['daemon log', daemonLog()]])).toEqual([]);
    expect(daemonLog().includes(daemon?.token ?? 'missing')).toBe(false);
  });

  it('ATK-PRIV-23: a diagnostic bundle masks every token shape and home path found in a log line', () => {
    const kinds = Object.keys(MAKE).slice(0, 10) as Kind[];
    const line = `warn failed {"path":"/Users/someone/work/x.ts","note":"${all('log line', kinds)}"}`;
    const text = JSON.stringify(redactDiagnosticValue({ logs: [line] }).value);
    expect(leaks((c) => c.place === 'log line', [['bundle', text]])).toEqual([]);
    expect(text.includes('/Users/someone')).toBe(false);
  });
});
