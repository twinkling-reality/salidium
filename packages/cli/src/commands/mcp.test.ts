import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { handleMcpRequestAsync } from './mcp.ts';

const ask = (method: string, params?: Record<string, unknown>) =>
  handleMcpRequestAsync(
    { jsonrpc: '2.0', id: 7, method, ...(params ? { params } : {}) },
    '/nowhere',
  );

it.each([
  ['2024-11-05', '2024-11-05'],
  ['2025-06-18', '2025-06-18'],
  ['2025-11-25', '2025-11-25'],
  // That one asks a server to take several messages at once, which this one does not.
  ['2025-03-26', '2024-11-05'],
  ['2026-07-28', '2025-11-25'],
  [undefined, '2024-11-05'],
])('agrees with an agent that speaks MCP %s on %s', async (protocolVersion, agreed) => {
  expect(await ask('initialize', { protocolVersion })).toMatchObject({
    result: { protocolVersion: agreed },
  });
});

it('answers a ping, which an agent sends to see whether the server is still there', async () => {
  expect(await ask('ping')).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
});

it('says that the arguments are wrong when a tool is not there', async () => {
  const request = {
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'nope' },
  } as const;
  expect(await handleMcpRequestAsync(request, '/nowhere')).toEqual({
    jsonrpc: '2.0',
    id: 7,
    error: { code: -32602, message: 'Unknown tool: nope' },
  });
});

describe('MCP 2026-07-28, which has no handshake', () => {
  const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
  const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
  const CURRENT = { [VERSION_KEY]: '2026-07-28', [CAPABILITIES_KEY]: {} };
  const send = (method: string, params: Record<string, unknown> = {}, meta: unknown = CURRENT) =>
    handleMcpRequestAsync(
      { jsonrpc: '2.0', id: 'a', method, params: { ...params, _meta: meta } },
      '/nowhere',
    );
  const serverInfo = { name: 'salidium-mcp', version: expect.any(String) };

  it('tells what it speaks and offers, without a word before', async () => {
    expect(await send('server/discover')).toEqual({
      jsonrpc: '2.0',
      id: 'a',
      result: {
        resultType: 'complete',
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        ttlMs: expect.any(Number),
        cacheScope: 'public',
        _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
      },
    });
  });

  it('lists the same tools as an older version, and calls them', async () => {
    const older = ((await ask('tools/list')) as { result: { tools: unknown[] } }).result.tools;
    expect(await send('tools/list')).toMatchObject({
      result: {
        resultType: 'complete',
        ttlMs: expect.any(Number),
        cacheScope: 'public',
        tools: older,
      },
    });
    const called = await send('tools/call', { name: 'salidium_file_impact', arguments: {} });
    expect(called).toMatchObject({ result: { resultType: 'complete', isError: true } });
    expect(called?.result).not.toHaveProperty('ttlMs');
    expect(await send('tools/call', { name: 'nope' })).toMatchObject({ error: { code: -32602 } });
  });

  it.each([
    ['no version', { [CAPABILITIES_KEY]: {} }],
    ['no capabilities', { [VERSION_KEY]: '2026-07-28' }],
    ['nothing', null],
  ])('refuses a request that names %s', async (_, meta) => {
    expect(await send('server/discover', {}, meta)).toMatchObject({ error: { code: -32602 } });
  });

  it('names the version to use instead of one it does not speak', async () => {
    const meta = { ...CURRENT, [VERSION_KEY]: '2099-01-01' };
    expect(await send('tools/list', {}, meta)).toMatchObject({
      error: { code: -32022, data: { supported: ['2026-07-28'], requested: '2099-01-01' } },
    });
  });

  it.each(['ping', 'logging/setLevel', 'resources/list'])('has no %s', async (method) => {
    expect(await send(method)).toMatchObject({ error: { code: -32601 } });
  });

  it('serves both kinds of agent in one process, and sends no answer that was cancelled', () => {
    const home = mkdtempSync(join(tmpdir(), 'salidium-mcp-'));
    const list = (id: number, params = {}) => ({ id, method: 'tools/list', params });
    const { status, stdout } = spawnSync(
      process.execPath,
      ['--conditions=development', join(import.meta.dirname, '..', 'main.ts'), 'mcp'],
      {
        encoding: 'utf8',
        timeout: 20_000,
        env: {
          PATH: '/usr/bin:/bin',
          HOME: home,
          SALIDIUM_HOME: join(home, 'salidium'),
          CLAUDE_CONFIG_DIR: join(home, 'claude'),
          CODEX_HOME: join(home, 'codex'),
          XDG_DATA_HOME: join(home, 'share'),
        },
        input: [
          list(1, { _meta: CURRENT }),
          { id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
          list(3),
          list(4, { _meta: CURRENT }),
          { method: 'notifications/cancelled', params: { requestId: 4 } },
          list(5, { _meta: CURRENT }),
          // The number is free again.
          list(4, { _meta: CURRENT }),
        ]
          .map((message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
          .join(''),
      },
    );
    rmSync(home, { recursive: true, force: true });
    expect(status).toBe(0);
    const answers = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(answers.map(({ id }) => id)).toEqual([1, 2, 3, 5, 4]);
    expect(answers.map(({ result }) => result.resultType)).toEqual([
      'complete',
      undefined,
      undefined,
      'complete',
      'complete',
    ]);
  }, 30_000);
});
