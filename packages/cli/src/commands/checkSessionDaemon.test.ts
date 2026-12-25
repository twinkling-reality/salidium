import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvent, createInitialState } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { runCheckSessionCommand } from './checkSession.ts';

const ID = 'claude-code:only-there';
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** `check-session` in a home without a store, beside a daemon that answers like this. */
async function beside(answer: (path: string, response: ServerResponse) => void, id?: string) {
  const home = mkdtempSync(join(tmpdir(), 'salidium-beside-'));
  const server = createServer((request: IncomingMessage, response) => {
    answer(new URL(request.url ?? '/', 'http://x').pathname, response);
  }).listen(0, '127.0.0.1');
  closers.push(() => {
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const daemon = { port, pid: process.pid, token: 'x', version: '0.9.0', startedAt: '' };
  writeFileSync(join(home, 'daemon.json'), JSON.stringify(daemon));
  let printed = '';
  const io = { out: (text: string) => (printed += text), err: (text: string) => (printed += text) };
  const code = await runCheckSessionCommand(id, id ? [id] : [], { home, cwd: home }, io);
  return { code, printed };
}

describe('check-session, for a session that is not stored', () => {
  it.each([undefined, 'nosuch'])(
    'says that the daemon is silent: %s',
    async (id) => {
      const { code, printed } = await beside(() => {}, id);
      expect(printed).toBe(
        `daemon pid ${process.pid} is running but did not answer; try again once it has caught up\n`,
      );
      expect(code).toBe(1);
    },
    30_000,
  );

  it('says that an older daemon has no recorded lines, and that nothing is damaged', async () => {
    const b = new EventBuilder(ID);
    const state = createInitialState({
      sessionId: ID,
      provider: 'claude-code',
      providerSessionId: 'only-there',
    });
    for (const event of [b.sessionStarted('/made-up/shop'), b.turnStarted('Add it')])
      applyEvent(state, event);
    const { code, printed } = await beside((path, response) => {
      if (path === '/api/info') response.end(JSON.stringify({ pid: process.pid }));
      else if (path === '/api/sessions/search')
        response.end(JSON.stringify({ sessions: [{ id: ID, providerSessionId: 'only-there' }] }));
      else if (path.endsWith('/state')) response.end(JSON.stringify({ state }));
      else response.writeHead(404).end(JSON.stringify({ error: 'not found' }));
    }, ID);
    expect(printed.split('\n').slice(0, 2)).toEqual([
      `Session ${ID}`,
      'The recorded lines are missing here: the daemon that runs is another version of Salidium than this command; run `npx salidium restart`.',
    ]);
    expect(code).toBe(0);
  }, 30_000);
});
