import { expect, it } from 'vitest';
import { handleMcpRequest, handleMcpRequestAsync } from './mcp.ts';

const ask = (method: string, params?: Record<string, unknown>) =>
  handleMcpRequest({ jsonrpc: '2.0', id: 7, method, ...(params ? { params } : {}) }, '/nowhere');

it.each([
  ['2024-11-05', '2024-11-05'],
  ['2025-06-18', '2025-06-18'],
  ['2025-11-25', '2025-11-25'],
  // That one asks a server to take several messages at once, which this one does not.
  ['2025-03-26', '2024-11-05'],
  ['2026-07-28', '2025-11-25'],
  [undefined, '2024-11-05'],
])('agrees with an agent that speaks MCP %s on %s', (protocolVersion, agreed) => {
  expect(ask('initialize', { protocolVersion })).toMatchObject({
    result: { protocolVersion: agreed },
  });
});

it('answers a ping, which an agent sends to see whether the server is still there', () => {
  expect(ask('ping')).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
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
