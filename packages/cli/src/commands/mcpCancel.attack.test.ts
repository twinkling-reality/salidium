import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { runMcpCommand } from './mcp.ts';

const stdin = Object.getOwnPropertyDescriptor(process, 'stdin') as PropertyDescriptor;
afterEach(() => {
  Object.defineProperty(process, 'stdin', stdin);
  vi.restoreAllMocks();
});

// MCP 2026-07-28 lets an agent use a number again once its request was answered. A cancellation
// that crosses the answer on its way is normal.
it('answers a request whose number was cancelled after its first answer', async () => {
  const input = new PassThrough();
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  const answers: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => {
    answers.push(String(text));
    return true;
  });
  const say = (message: object) =>
    input.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const running = runMcpCommand('/nonexistent/salidium');

  say({ id: 1, method: 'ping' });
  await expect.poll(() => answers.length).toBe(1);
  say({ method: 'notifications/cancelled', params: { requestId: 1 } });
  say({ id: 1, method: 'ping' });
  say({ id: 2, method: 'ping' });
  await expect.poll(() => answers.some((text) => text.includes('"id":2'))).toBe(true);
  input.end();
  await running;
  expect(answers.filter((text) => text.includes('"id":1'))).toHaveLength(2);
});
