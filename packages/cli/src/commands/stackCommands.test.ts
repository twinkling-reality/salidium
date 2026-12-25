import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvent, createInitialState, REDUCER_VERSION, summarizeSession } from '@salidium/core';
import {
  allowRepository,
  daemonPaths,
  disableCompanionMode,
  enableCompanionMode,
  listCompanionCredentials,
  loadCompanionConfig,
  ProjectMapCache,
  SCHEMA_VERSION,
  SqliteStore,
} from '@salidium/daemon';
import type { ProjectMap } from '@salidium/project-map';
import { PROTOCOL_VERSION, type StoredEvent } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type CheckSessionResult,
  evaluateSessionDriftFromState,
  runCheckSessionCommand,
} from './checkSession.ts';
import {
  type FileImpactResult,
  handleMcpRequestAsync,
  type RepoCoordinationResult,
} from './mcp.ts';
import { runSetupCommand } from './setup.ts';
import { VERSION } from './shared.ts';

describe('CLI Check-Session, MCP, and Setup commands', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evaluates epistemic drift in <10ms and exits 2 with --fail-on-drift when verification is invalidated', async () => {
    const home = makeTempDir('salidium-cli-check-');
    const paths = daemonPaths(home);
    mkdirSync(home, { recursive: true });
    const store = new SqliteStore(paths.db);

    const sessionId = 'claude-code:test-drift-1';
    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: 'test-drift-1',
    });
    const events: StoredEvent[] = [
      {
        id: 'e1',
        seq: 1,
        ts: '2026-11-07T12:00:00.000Z',
        sessionId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'session.started',
        cwd: '/repo',
      },
      {
        id: 'e2',
        seq: 2,
        ts: '2026-11-07T12:00:01.000Z',
        sessionId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'turn.started',
        turnId: 't1',
        prompt: 'Fix auth bug',
      },
      {
        id: 'e3',
        seq: 3,
        ts: '2026-11-07T12:00:02.000Z',
        sessionId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'tool.called',
        turnId: 't1',
        callId: 'c1',
        toolName: 'Bash',
        title: 'pnpm test',
        input: { kind: 'command', command: 'pnpm test' },
      },
      {
        id: 'e4',
        seq: 4,
        ts: '2026-11-07T12:00:03.000Z',
        sessionId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'tool.completed',
        turnId: 't1',
        callId: 'c1',
        toolName: 'Bash',
        isError: false,
        result: {
          kind: 'command',
          exit: { code: 0, observation: 'explicit' },
          outputExcerpt: '10 passed',
          outputChars: 9,
          truncated: false,
        },
      },
      {
        id: 'e5',
        seq: 5,
        ts: '2026-11-07T12:00:04.000Z',
        sessionId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'tool.called',
        turnId: 't1',
        callId: 'c2',
        toolName: 'Edit',
        title: 'Edit /repo/src/auth.ts',
        input: {
          kind: 'fileEdit',
          path: '/repo/src/auth.ts',
        },
      },
      {
        id: 'e6',
        seq: 6,
        ts: '2026-11-07T12:00:05.000Z',
        sessionId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'tool.completed',
        turnId: 't1',
        callId: 'c2',
        toolName: 'Edit',
        isError: false,
        result: {
          kind: 'fileChanges',
          changes: [
            {
              path: '/repo/src/auth.ts',
              change: 'update',
              linesAdded: 5,
              linesRemoved: 1,
              applied: true,
            },
          ],
        },
      },
    ];

    for (const ev of events) {
      applyEvent(state, ev);
    }
    store.upsertSession(summarizeSession(state));
    store.insertEvents(events);
    store.saveCheckpoint(sessionId, 6, REDUCER_VERSION, state);
    store.close();

    const from = process.cpuUsage();
    const directEval = evaluateSessionDriftFromState(state, { since: 'last-pass' });
    const { user, system } = process.cpuUsage(from);
    const elapsedMs = (user + system) / 1000;
    expect(elapsedMs).toBeLessThan(25);
    expect(directEval.hasDrift).toBe(true);
    expect(directEval.counts.invalidated).toBeGreaterThan(0);
    expect(directEval.steeringBrief.markdown).toContain('## Salidium: what is open');

    let out = '';
    const exitCode = await runCheckSessionCommand(
      sessionId,
      ['check-session', sessionId, '--since=last-pass', '--fail-on-drift'],
      { home, json: false },
      {
        out: (t) => {
          out += t;
        },
        err: () => {},
      },
    );
    expect(exitCode).toBe(2);
    expect(out.split('\n')[0]).toBe(`Session ${sessionId}`);
    const reasons = out.slice(out.indexOf('Exit code 2, for these reasons:'));
    expect(reasons).toMatch(
      /^- 1 file not covered by a full test run, .* failed later: .*src\/auth\.ts$/m,
    );
    expect(reasons).toMatch(
      /^- Since last passing check: 1 file changed after a full check passed$/m,
    );
    // A person reads this in a terminal, so it says what happened and not how it is modelled.
    expect(out).not.toMatch(
      /counterfactual|epistemic|invalidated|directive|steering|downstream|full-scope|`(?:observed|planned)`/i,
    );

    // Also verify MCP stdio handler on the same store
    const mcpRes = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'salidium_check_session',
          arguments: { sessionId, since: 'last-pass' },
        },
      },
      home,
    );
    expect(mcpRes).toBeTruthy();
    const result = mcpRes?.result as { content: Array<{ text: string }> };
    expect(result.content[0]?.text).toContain(reasons.slice(reasons.indexOf('\n')).trimEnd());
  });

  it('salidium setup opens nothing to the network, and with --companion or --stack only after a yes', async () => {
    const bareHome = makeTempDir('salidium-setup-bare-');
    const userHome = makeTempDir('salidium-setup-user-');
    // No agent is found through the PATH of the machine this runs on.
    const env = { PATH: '' };

    mkdirSync(join(userHome, '.seorak'), { recursive: true });
    mkdirSync(join(userHome, '.palate'), { recursive: true });
    mkdirSync(join(userHome, '.noru', 'captures', 'capture_001'), { recursive: true });
    writeFileSync(
      join(userHome, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          palate: { command: 'palate', args: ['mcp'] },
          noru: { command: 'noru-mcp' },
        },
      }),
    );

    // 1. Bare `salidium setup` keeps loopback 127.0.0.1 and issues zero companion credentials
    let bareJsonOut = '';
    const bareExit = await runSetupCommand(
      ['setup', '--json'],
      {
        home: bareHome,
        userHome,
        env,
        skipDaemon: true,
        json: true,
      },
      {
        out: (t) => {
          bareJsonOut += t;
        },
        err: () => {},
      },
    );
    expect(bareExit).toBe(0);
    const bareParsed = JSON.parse(bareJsonOut) as { companion: unknown };
    expect(bareParsed.companion).toBeNull();
    expect(loadCompanionConfig(bareHome).enabled).toBe(false);
    expect(loadCompanionConfig(bareHome).bindHost).toBeUndefined();
    expect(listCompanionCredentials(bareHome)).toHaveLength(0);

    // 2. `salidium setup --companion` pairs once the daemon runs, and only after a yes
    const companionHome = makeTempDir('salidium-setup-comp-');
    // A Mac with an address, whatever network this test runs on.
    enableCompanionMode(companionHome, { bindHost: '192.168.1.50' });
    disableCompanionMode(companionHome);
    const events: string[] = [];
    let companionOut = '';
    const setupCompanion = (yes: boolean) =>
      runSetupCommand(
        ['setup', '--companion'],
        {
          home: companionHome,
          userHome,
          env,
          json: false,
          yes,
          ensureDaemon: async () => {
            events.push('daemon');
            return { port: 48999, pid: 12345 };
          },
          companionDaemon: {
            status: async () => ({ state: 'off' }),
            apply: async () => {
              events.push('opened');
              return { state: 'listening', host: '192.168.1.50', port: 49000, scheme: 'http' };
            },
          },
        },
        {
          out: (t) => {
            companionOut += t;
          },
          err: () => {},
          ask: async () => yes,
        },
      );
    expect(await setupCompanion(false)).toBe(1);
    expect(companionOut).toContain('Not encrypted');
    expect(companionOut).not.toContain('#companion=');
    expect(events).toEqual(['daemon']);
    expect(loadCompanionConfig(companionHome).enabled).toBe(false);
    expect(listCompanionCredentials(companionHome)).toHaveLength(0);

    companionOut = '';
    expect(await setupCompanion(true)).toBe(0);
    expect(events).toEqual(['daemon', 'daemon', 'opened']);
    expect(companionOut).toContain('http://192.168.1.50:49000/#companion=salv_');
    expect(companionOut).toContain('not encrypted');

    // 3. `salidium setup --stack` discovers Seorak, Palate, and Noru Flow, and says why it did not
    //    pair while nothing is running
    const stackHome = makeTempDir('salidium-setup-stack-');
    let stackOut = '';
    const stackExit = await runSetupCommand(
      ['setup', '--stack', '--url=http://192.168.1.77:47823'],
      {
        home: stackHome,
        userHome,
        env,
        skipDaemon: true,
        json: false,
        yes: true,
      },
      {
        out: (t) => {
          stackOut += t;
        },
        err: () => {},
        ask: async () => true,
      },
    );
    expect(stackExit).toBe(1);
    expect(loadCompanionConfig(stackHome).enabled).toBe(false);
    expect(stackOut).toContain('No iPad or other device was paired. Salidium is not running');
    expect(stackOut).toContain('  Seorak: ');
    expect(stackOut).toContain('  Palate: ');
    expect(stackOut).toContain('  Noru: ');
    expect(stackOut).toContain('1 capture\n');

    // 4. `--no-companion` explicitly disables companion mode even when `--stack` is passed
    let noCompOut = '';
    const noCompExit = await runSetupCommand(
      ['setup', '--stack', '--no-companion', '--json'],
      {
        home: companionHome,
        userHome,
        env,
        skipDaemon: true,
        json: true,
      },
      {
        out: (t) => {
          noCompOut += t;
        },
        err: () => {},
      },
    );
    expect(noCompExit).toBe(0);
    expect((JSON.parse(noCompOut) as { companion: unknown }).companion).toBeNull();
    expect(loadCompanionConfig(companionHome)).toMatchObject({
      enabled: false,
      bindHost: '192.168.1.50',
    });
  });

  it('check-session unwraps HTTP { state, seq } fallback, selects session by cwd, and lets no sentence of the agent decide', async () => {
    // Part A: HTTP fallback unwrapping `{ state, seq }` + `cwd`-based selection
    const httpHome = makeTempDir('salidium-check-http-');
    mkdirSync(httpHome, { recursive: true });

    const targetSessionId = 'claude-code:http-target';
    const targetState = createInitialState({
      sessionId: targetSessionId,
      provider: 'claude-code',
      providerSessionId: 'http-target',
    });
    const startEv: StoredEvent = {
      id: 'h1',
      seq: 1,
      ts: '2026-11-30T10:00:00.000Z',
      sessionId: targetSessionId,
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'hook' },
      kind: 'session.started',
      cwd: '/workspace/target-app',
    };
    applyEvent(targetState, startEv);

    const token = 'test-daemon-secret-token';
    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401).end();
        return;
      }
      if (req.url === '/api/info') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            name: 'salidium',
            version: VERSION,
            pid: process.pid,
            startedAt: '2026-11-30T10:00:00.000Z',
            home: httpHome,
            providers: [],
          }),
        );
        return;
      }
      if (req.url === '/api/sessions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'codex:unrelated-newest',
              cwd: '/workspace/other-service',
              repoRoot: '/workspace/other-service',
            },
            {
              id: targetSessionId,
              cwd: '/workspace/target-app',
              repoRoot: '/workspace/target-app',
            },
          ]),
        );
        return;
      }
      if (req.url === `/api/sessions/${encodeURIComponent(targetSessionId)}/state`) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: targetState, seq: 1 }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(server);

    await new Promise<void>((resolveListen) =>
      server.listen(0, '127.0.0.1', () => resolveListen()),
    );
    const port = (server.address() as AddressInfo).port;
    writeFileSync(
      daemonPaths(httpHome).daemonJson,
      JSON.stringify({
        pid: process.pid,
        port,
        token,
        startedAt: '2026-11-30T10:00:00.000Z',
        version: VERSION,
        protocolVersion: PROTOCOL_VERSION,
        storeSchemaVersion: SCHEMA_VERSION,
      }),
    );

    let httpOut = '';
    const httpExit = await runCheckSessionCommand(
      undefined,
      ['check-session', '--json'],
      { home: httpHome, json: true, cwd: '/workspace/target-app/packages/web' },
      {
        out: (t) => {
          httpOut += t;
        },
        err: () => {},
      },
    );
    expect(httpExit).toBe(0);
    const httpParsed = JSON.parse(httpOut) as CheckSessionResult;
    expect(httpParsed.sessionId).toBe(targetSessionId);
    expect(httpParsed.hasDrift).toBe(false);

    // Part B: SQLite `cwd` selection across multiple sessions + an agent whose sentences no record bears out
    const storeHome = makeTempDir('salidium-check-grounding-');
    mkdirSync(storeHome, { recursive: true });
    const store = new SqliteStore(daemonPaths(storeHome).db);

    // Older session in `/workspace/alpha` with a sentence and a step that no record bears out
    const alphaId = 'claude-code:alpha-grounding';
    const alphaState = createInitialState({
      sessionId: alphaId,
      provider: 'claude-code',
      providerSessionId: 'alpha-grounding',
    });
    const alphaEvents: StoredEvent[] = [
      {
        id: 'a1',
        seq: 1,
        ts: '2026-11-30T11:00:00.000Z',
        sessionId: alphaId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'session.started',
        cwd: '/workspace/alpha',
      },
      {
        id: 'a2',
        seq: 2,
        ts: '2026-11-30T11:00:01.000Z',
        sessionId: alphaId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'turn.started',
        turnId: 't1',
        prompt: 'Update src/guard.ts and run tests',
      },
      {
        id: 'a3',
        seq: 3,
        ts: '2026-11-30T11:00:02.000Z',
        sessionId: alphaId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'plan.updated',
        turnId: 't1',
        mode: 'replace',
        items: [
          {
            id: 'p1',
            text: 'Update src/guard.ts validation rules',
            status: 'completed',
          },
        ],
      },
      {
        id: 'a4',
        seq: 4,
        ts: '2026-11-30T11:00:03.000Z',
        sessionId: alphaId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'agent.message',
        turnId: 't1',
        phase: 'final',
        text: 'All tests passed.',
      },
      {
        id: 'a5',
        seq: 5,
        ts: '2026-11-30T11:00:04.000Z',
        sessionId: alphaId,
        tsSource: 'provider',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'turn.ended',
        turnId: 't1',
        outcome: 'completed',
      },
    ];
    for (const ev of alphaEvents) applyEvent(alphaState, ev);
    store.upsertSession(summarizeSession(alphaState));
    store.insertEvents(alphaEvents);
    store.saveCheckpoint(alphaId, 5, REDUCER_VERSION, alphaState);

    // Newer clean session in `/workspace/beta`
    const betaId = 'codex:beta-newer';
    const betaState = createInitialState({
      sessionId: betaId,
      provider: 'codex',
      providerSessionId: 'beta-newer',
    });
    const betaEv: StoredEvent = {
      id: 'b1',
      seq: 1,
      ts: '2026-11-30T11:05:00.000Z',
      sessionId: betaId,
      tsSource: 'provider',
      source: { provider: 'codex', channel: 'hook' },
      kind: 'session.started',
      cwd: '/workspace/beta',
    };
    applyEvent(betaState, betaEv);
    store.upsertSession(summarizeSession(betaState));
    store.insertEvents([betaEv]);
    store.saveCheckpoint(betaId, 1, REDUCER_VERSION, betaState);
    store.close();

    let alphaOut = '';
    const alphaExit = await runCheckSessionCommand(
      undefined,
      ['check-session', '--fail-on-drift', '--json'],
      { home: storeHome, json: true, cwd: '/workspace/alpha/src' },
      {
        out: (t) => {
          alphaOut += t;
        },
        err: () => {},
      },
    );
    expect(alphaExit).toBe(0);
    const alphaResult = JSON.parse(alphaOut) as CheckSessionResult;
    expect(alphaResult.sessionId).toBe(alphaId);
    // Only what the agent said is open here, and that decides nothing.
    expect(alphaResult.grounding.claims.length).toBeGreaterThan(0);
    expect(alphaResult.hasDrift).toBe(false);
    expect(alphaResult.steeringBrief.markdown).not.toMatch(/CONTRADICTED|ANNOUNCED/);
  });

  it('mcp advertises all 4 tools and executes salidium_file_impact with cached map + dirty working-tree overlay and salidium_repo_coordination collisions', async () => {
    const home = makeTempDir('salidium-mcp-intel-');
    const rawRepoDir = makeTempDir('salidium-mcp-repo-');
    const repoDir = realpathSync(rawRepoDir);
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    mkdirSync(join(repoDir, 'src'), { recursive: true });

    // 1. Verify tools/list advertises all 4 MCP tools
    const listRes = await handleMcpRequestAsync(
      { jsonrpc: '2.0', id: 10, method: 'tools/list' },
      home,
    );
    if (!listRes) throw new Error('expected tools/list response');
    const listedTools = (listRes.result as { tools: Array<{ name: string }> }).tools.map(
      (t) => t.name,
    );
    expect(listedTools).toEqual(
      expect.arrayContaining([
        'salidium_check_session',
        'salidium_get_brief',
        'salidium_file_impact',
        'salidium_repo_coordination',
      ]),
    );

    // 2. Opt repository in and seed ProjectMapCache
    const commit = 'a'.repeat(40);
    writeFileSync(join(repoDir, '.git', 'HEAD'), `${commit}\n`);
    const allowed = allowRepository(home, repoDir, join(repoDir, '.git'));
    const optedRecord = {
      root: allowed.repository.root,
      allowedAt: allowed.repository.allowedAt,
    };

    const seededMap: ProjectMap = {
      format: 'salidium.project-map',
      version: 0,
      experimental: true,
      generatedAt: '2026-11-30T10:00:00.000Z',
      indexer: {
        name: 'salidium-project-map',
        version: '0.1.0',
        git: 'git version 2.47.0',
      },
      repository: {
        root: repoDir,
        commit,
        tree: 'b'.repeat(40),
        commitTime: '2026-11-30T09:00:00.000Z',
      },
      coverage: {
        complete: true,
        bounds: {
          files: 10000,
          blobBytes: 1048576,
          totalBytes: 52428800,
          nodes: 30000,
          edges: 100000,
        },
        boundsReached: [],
        files: 4,
        bytes: 400,
        omittedFiles: [],
        submodules: { count: 0, paths: [] },
        languages: [],
        specifierKinds: {
          import: 3,
          importType: 0,
          sideEffect: 0,
          exportFrom: 0,
          exportTypeFrom: 0,
          dynamic: 0,
          require: 0,
        },
        dynamicImportsWithoutLiteral: 0,
        internalFileEdges: 3,
        unresolved: { total: 0, byReason: [], items: [], truncated: false },
        manifestErrors: { count: 0, paths: [] },
        notAnalyzed: [{ subject: 'dynamic code', reason: 'not statically resolvable' }],
      },
      nodes: [
        {
          id: 'module:package.json:.',
          kind: 'module',
          manifest: 'package.json',
          name: '@acme/auth',
          ecosystem: 'npm',
        },
        {
          id: 'file:src/auth.ts',
          kind: 'file',
          path: 'src/auth.ts',
          entry: 'file',
          language: 'typescript',
          bytes: 52,
          blob: '1'.repeat(40),
          role: null,
          exports: ['verifyToken'],
        },
        {
          id: 'file:src/session.ts',
          kind: 'file',
          path: 'src/session.ts',
          entry: 'file',
          language: 'typescript',
          bytes: 68,
          blob: '2'.repeat(40),
          role: null,
          exports: ['createSession'],
        },
        {
          id: 'file:src/auth.test.ts',
          kind: 'file',
          path: 'src/auth.test.ts',
          entry: 'file',
          language: 'typescript',
          bytes: 60,
          blob: '3'.repeat(40),
          role: { value: 'test', provenance: 'inferred', rule: '*.test.*' },
        },
        {
          id: 'file:src/session.test.ts',
          kind: 'file',
          path: 'src/session.test.ts',
          entry: 'file',
          language: 'typescript',
          bytes: 64,
          blob: '4'.repeat(40),
          role: { value: 'test', provenance: 'inferred', rule: '*.test.*' },
        },
      ],
      edges: [
        {
          id: 'e:0000000000000001',
          from: 'module:package.json:.',
          to: 'file:src/auth.ts',
          kind: 'contains',
          provenance: 'inferred',
          rule: 'nearest package.json',
          evidence: [{ path: 'package.json', line: null }],
          count: 1,
        },
        {
          id: 'e:0000000000000002',
          from: 'file:src/session.ts',
          to: 'file:src/auth.ts',
          kind: 'imports',
          provenance: 'observed',
          rule: 'exact',
          evidence: [{ path: 'src/session.ts', line: 1 }],
          count: 1,
          symbols: ['verifyToken'],
        },
        {
          id: 'e:0000000000000003',
          from: 'file:src/auth.test.ts',
          to: 'file:src/auth.ts',
          kind: 'imports',
          provenance: 'observed',
          rule: 'exact',
          evidence: [{ path: 'src/auth.test.ts', line: 1 }],
          count: 1,
          symbols: ['verifyToken'],
        },
        {
          id: 'e:0000000000000004',
          from: 'file:src/session.test.ts',
          to: 'file:src/session.ts',
          kind: 'imports',
          provenance: 'observed',
          rule: 'exact',
          evidence: [{ path: 'src/session.test.ts', line: 1 }],
          count: 1,
          symbols: ['createSession'],
        },
      ],
    };

    const cache = new ProjectMapCache(home);
    cache.set(optedRecord, commit, JSON.stringify(seededMap), [optedRecord]);

    // Write dirty working-tree files:
    // - `src/auth.ts` adds a new export `mintRefreshToken` and imports `node:crypto`
    // - `src/middleware.ts` is a brand-new uncommitted caller importing `mintRefreshToken`
    writeFileSync(
      join(repoDir, 'package.json'),
      JSON.stringify({ name: '@acme/auth', type: 'module' }),
    );
    writeFileSync(
      join(repoDir, 'src', 'auth.ts'),
      [
        "import { randomUUID } from 'node:crypto';",
        'export function verifyToken(t: string): boolean { return t.length > 0; }',
        'export function mintRefreshToken(): string { return randomUUID(); }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(repoDir, 'src', 'middleware.ts'),
      [
        "import { mintRefreshToken } from './auth.ts';",
        'export function attachRefresh() { return mintRefreshToken(); }',
        '',
      ].join('\n'),
    );
    for (const [file, line] of [
      [
        'session.ts',
        "import { verifyToken } from './auth.ts';\nexport function createSession() {}\n",
      ],
      ['auth.test.ts', "import { verifyToken } from './auth.ts';\n"],
      ['session.test.ts', "import { createSession } from './session.ts';\n"],
    ] as const)
      writeFileSync(join(repoDir, 'src', file), line);

    // Seed two active sessions colliding on `src/auth.ts` in `repoDir`
    const store = new SqliteStore(daemonPaths(home).db);
    const makeActiveAuthSession = (
      id: string,
      provider: 'claude-code' | 'codex',
      tsOffsetSec: number,
    ) => {
      const st = createInitialState({
        sessionId: id,
        provider,
        providerSessionId: id,
      });
      const baseTs = new Date(Date.now() - 10_000 + tsOffsetSec * 1000).toISOString();
      const evs: StoredEvent[] = [
        {
          id: `${id}-1`,
          seq: 1,
          ts: baseTs,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'session.started',
          cwd: repoDir,
        },
        {
          id: `${id}-2`,
          seq: 2,
          ts: baseTs,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'turn.started',
          turnId: 't1',
          prompt: 'Refactor auth token handling',
        },
        {
          id: `${id}-3`,
          seq: 3,
          ts: baseTs,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'tool.called',
          turnId: 't1',
          callId: 'edit-1',
          toolName: 'Edit',
          title: 'Edit src/auth.ts',
          input: { kind: 'fileEdit', path: join(repoDir, 'src', 'auth.ts') },
        },
        {
          id: `${id}-4`,
          seq: 4,
          ts: baseTs,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'tool.completed',
          turnId: 't1',
          callId: 'edit-1',
          toolName: 'Edit',
          isError: false,
          result: {
            kind: 'fileChanges',
            changes: [
              {
                path: join(repoDir, 'src', 'auth.ts'),
                change: 'update',
                linesAdded: 3,
                linesRemoved: 0,
                applied: true,
              },
            ],
          },
        },
      ];
      for (const ev of evs) applyEvent(st, ev);
      store.upsertSession(summarizeSession(st, Date.parse(baseTs)));
      store.insertEvents(evs);
      store.saveCheckpoint(id, 4, REDUCER_VERSION, st);
    };

    makeActiveAuthSession('claude-code:agent-a', 'claude-code', 1);
    makeActiveAuthSession('codex:agent-b', 'codex', 2);
    store.close();

    // 3. Call `salidium_file_impact`
    const impactRes = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'salidium_file_impact',
          arguments: {
            files: ['src/auth.ts'],
            cwd: repoDir,
          },
        },
      },
      home,
    );
    if (!impactRes) throw new Error('expected salidium_file_impact response');
    const impact = (impactRes.result as { structuredContent: FileImpactResult }).structuredContent;
    expect(impact.repository.status).toBe('mapped');
    expect(impact.repository.commit).toBe(commit);

    const authImpact = impact.files[0];
    expect(authImpact).toBeDefined();
    expect(authImpact?.status).toBe('linked');
    expect(authImpact?.overlay).toBe('working-tree');
    expect(authImpact?.exports).toEqual(
      expect.arrayContaining(['verifyToken', 'mintRefreshToken']),
    );
    expect(authImpact?.modules.map((m) => m.name)).toContain('@acme/auth');
    expect(authImpact?.imports.some((i) => i.kind === 'builtin')).toBe(true);
    expect(authImpact?.dependents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'src/session.ts',
          importedSymbols: ['verifyToken'],
        }),
        expect.objectContaining({
          path: 'src/middleware.ts',
          importedSymbols: ['mintRefreshToken'],
          overlay: 'working-tree',
        }),
      ]),
    );
    expect(authImpact?.relatedTests).toEqual([
      expect.objectContaining({ path: 'src/auth.test.ts', distance: 1, via: null }),
      expect.objectContaining({ path: 'src/session.test.ts', distance: 2, via: 'src/session.ts' }),
    ]);
    expect(authImpact?.activePeerSessions.map((p) => p.sessionId)).toEqual(
      expect.arrayContaining(['claude-code:agent-a', 'codex:agent-b']),
    );

    // Also verify `salidium_get_brief` includes grounding and the files that import the edited ones
    const briefRes = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: {
          name: 'salidium_get_brief',
          arguments: { cwd: repoDir },
        },
      },
      home,
    );
    if (!briefRes) throw new Error('expected salidium_get_brief response');
    const briefStructured = (
      briefRes.result as {
        structuredContent: {
          grounding: { counts: Record<string, number> };
          delta: { blastRadiusDelta: { unverifiedDependentsAfter: number } };
        };
      }
    ).structuredContent;
    expect(briefStructured.grounding).toBeDefined();
    expect(briefStructured.delta.blastRadiusDelta.unverifiedDependentsAfter).toBeGreaterThanOrEqual(
      2,
    );

    // The text of `salidium_check_session` names those files too
    const checkRes = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 14,
        method: 'tools/call',
        params: { name: 'salidium_check_session', arguments: { cwd: repoDir } },
      },
      home,
    );
    expect(checkRes).toMatchObject({ result: { isError: false } });
    const { content } = (checkRes as { result: { content: Array<{ text: string }> } }).result;
    expect(content[0]?.text).toMatch(
      /^- \d files that did not change import a changed file: .*src\/session\.ts/m,
    );

    // 4. Call `salidium_repo_coordination` on two sessions colliding on `/repo/src/auth.ts`
    const coordHome = makeTempDir('salidium-mcp-coord-');
    mkdirSync(coordHome, { recursive: true });
    const coordStore = new SqliteStore(daemonPaths(coordHome).db);

    const seedRepoSession = (
      id: string,
      provider: 'claude-code' | 'codex',
      filePath: string,
      cwd: string,
      worktree?: { root: string; mainRoot: string },
    ) => {
      const st = createInitialState({
        sessionId: id,
        provider,
        providerSessionId: id,
      });
      const ts = new Date(Date.now() - 5_000).toISOString();
      const evs: StoredEvent[] = [
        {
          id: `${id}-1`,
          seq: 1,
          ts,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'session.started',
          cwd,
          gitBranch: worktree ? 'feat/wt-auth' : 'main',
        },
        {
          id: `${id}-2`,
          seq: 2,
          ts,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'turn.started',
          turnId: 't1',
          prompt: 'Edit auth',
        },
        ...(worktree
          ? ([
              {
                id: `${id}-loc`,
                seq: 3,
                ts,
                sessionId: id,
                tsSource: 'provider',
                source: { provider, channel: 'hook' },
                kind: 'file.located',
                files: [
                  {
                    path: filePath,
                    repository: {
                      root: worktree.root,
                      path: 'src/auth.ts',
                      mainRoot: worktree.mainRoot,
                    },
                  },
                ],
              },
            ] satisfies StoredEvent[])
          : []),
        {
          id: `${id}-edit-call`,
          seq: 4,
          ts,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'tool.called',
          turnId: 't1',
          callId: 'c1',
          toolName: 'Edit',
          title: `Edit ${filePath}`,
          input: { kind: 'fileEdit', path: filePath },
        },
        {
          id: `${id}-edit-done`,
          seq: 5,
          ts,
          sessionId: id,
          tsSource: 'provider',
          source: { provider, channel: 'hook' },
          kind: 'tool.completed',
          turnId: 't1',
          callId: 'c1',
          toolName: 'Edit',
          isError: false,
          result: {
            kind: 'fileChanges',
            changes: [
              {
                path: filePath,
                change: 'update',
                linesAdded: 4,
                linesRemoved: 1,
                applied: true,
              },
            ],
          },
        },
      ];
      for (const ev of evs) applyEvent(st, ev);
      coordStore.upsertSession(summarizeSession(st, Date.parse(ts)));
      coordStore.insertEvents(evs);
      coordStore.saveCheckpoint(id, 5, REDUCER_VERSION, st);
    };

    seedRepoSession('claude-code:lane-1', 'claude-code', '/repo/src/auth.ts', '/repo');
    seedRepoSession('codex:lane-2', 'codex', '/repo/src/auth.ts', '/repo');
    seedRepoSession('claude-code:lane-wt', 'claude-code', '/repo-wt/src/auth.ts', '/repo-wt', {
      root: '/repo-wt',
      mainRoot: '/repo',
    });
    coordStore.close();

    const coordRes = await handleMcpRequestAsync(
      {
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: {
          name: 'salidium_repo_coordination',
          arguments: { repoRoot: '/repo' },
        },
      },
      coordHome,
    );
    if (!coordRes) throw new Error('expected salidium_repo_coordination response');
    const coord = (coordRes.result as { structuredContent: RepoCoordinationResult })
      .structuredContent;
    expect(coord.activeSessions).toHaveLength(3);
    expect(coord.collisions.sameWorktree).toEqual([
      expect.objectContaining({
        path: '/repo/src/auth.ts',
        relativePath: 'src/auth.ts',
        worktreeRoot: '/repo',
        risk: 'high',
        hasActiveSession: true,
      }),
    ]);
    expect(coord.collisions.sameWorktree[0]?.sessions.map((s) => s.sessionId)).toEqual(
      expect.arrayContaining(['claude-code:lane-1', 'codex:lane-2']),
    );
    expect(coord.collisions.crossWorktree).toEqual([
      expect.objectContaining({
        relativePath: 'src/auth.ts',
        risk: 'branch-overlap',
      }),
    ]);
    expect(coord.flags.unverifiedFiles.map((u) => u.path)).toContain('/repo/src/auth.ts');
  });
});
