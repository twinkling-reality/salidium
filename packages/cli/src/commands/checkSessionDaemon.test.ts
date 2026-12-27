import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEvent, createInitialState } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { claimHistory } from '@salidium/daemon';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCheckSessionCommand } from './checkSession.ts';

const ID = 'claude-code:only-there';
const closers: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const close of closers.splice(0)) close();
});

/** `check-session` in a home without a store, beside a daemon that answers like this. */
async function beside(
  answer: (path: string, response: ServerResponse) => void,
  id?: string,
  hasHistory = false,
) {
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
  const release = hasHistory ? claimHistory(home) : undefined;
  if (release) closers.unshift(release);
  let printed = '';
  const io = { out: (text: string) => (printed += text), err: (text: string) => (printed += text) };
  const code = await runCheckSessionCommand(id, id ? [id] : [], { home, cwd: home }, io);
  return { code, printed };
}

describe('check-session, for a session that is not stored', () => {
  /** What it says of the store alone, whatever the daemon does. */
  const NONE = {
    'no id': 'No session is recorded for this folder. Name one with its id.\n',
    nosuch: 'no session matching nosuch, by id, name, repository or path\n',
  };
  const idIn = (name: string) => (name === 'no id' ? undefined : name);

  it.each(Object.entries(NONE))(
    'does not say that Salidium runs when only a process has its old number: %s',
    async (name, none) => {
      const { code, printed } = await beside(() => {}, idIn(name));
      expect(printed).toBe(
        `${none}Salidium did not answer. Its last process number, ${process.pid}, may belong to another program by now. If Salidium has stopped, \`npx salidium start\` starts it.\n`,
      );
      expect(code).toBe(1);
    },
    30_000,
  );

  it.each(Object.entries(NONE))(
    'says that Salidium runs when the silent process has the history: %s',
    async (name, none) => {
      const { code, printed } = await beside(() => {}, idIn(name), true);
      expect(printed).toBe(
        `${none}Salidium (process ${process.pid}) is running but did not answer. Try again in a minute; if it still does not answer then, end that process and run \`npx salidium start\`.\n`,
      );
      expect(code).toBe(1);
    },
    30_000,
  );

  it('does not wait for ever for a daemon that gives only its name', async () => {
    let asked = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const checked = beside((path, response) => {
      if (path === '/api/info') response.end(JSON.stringify({ pid: process.pid }));
      else asked = true;
    });
    await vi.waitFor(() => expect(asked).toBe(true), 30_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await checked).toEqual({
      code: 1,
      printed: `${NONE['no id']}Salidium is running but has not answered in time. Try again in a minute.\n`,
    });
  }, 60_000);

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

  it('rejects invalid --since values and trailing garbage with exit 2', async () => {
    const b = new EventBuilder(ID);
    const state = createInitialState({
      sessionId: ID,
      provider: 'claude-code',
      providerSessionId: 'only-there',
    });
    for (const event of [b.sessionStarted('/made-up/shop'), b.turnStarted('Add it')])
      applyEvent(state, event);
    for (const flag of [
      '--since=turn:1',
      '--since=12abc',
      '--since=',
      '--since=9999999999999999999999999',
    ]) {
      const home = mkdtempSync(join(tmpdir(), 'salidium-since-'));
      const server = createServer((request: IncomingMessage, response) => {
        const path = new URL(request.url ?? '/', 'http://x').pathname;
        if (path === '/api/info') response.end(JSON.stringify({ pid: process.pid }));
        else if (path === '/api/sessions/search')
          response.end(JSON.stringify({ sessions: [{ id: ID, providerSessionId: 'only-there' }] }));
        else if (path.endsWith('/state')) response.end(JSON.stringify({ state }));
        else response.writeHead(404).end(JSON.stringify({ error: 'not found' }));
      }).listen(0, '127.0.0.1');
      closers.push(() => {
        server.closeAllConnections();
        server.close();
        rmSync(home, { recursive: true, force: true });
      });
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      writeFileSync(
        join(home, 'daemon.json'),
        JSON.stringify({ port, pid: process.pid, token: 'x', version: '0.9.0', startedAt: '' }),
      );
      let printed = '';
      const code = await runCheckSessionCommand(
        ID,
        [ID, flag],
        { home, cwd: home, json: true },
        { out: (t) => (printed += t), err: (t) => (printed += t) },
      );
      expect(code, flag).toBe(2);
      expect(printed, flag).toContain('Invalid --since');
    }
  }, 30_000);

  it('reports ambiguous daemon fallback matches and does not treat bare help as --help', async () => {
    const { code, printed } = await beside((path, response) => {
      if (path === '/api/info') response.end(JSON.stringify({ pid: process.pid }));
      else if (path === '/api/sessions/search')
        response.end(
          JSON.stringify({
            sessions: [
              { id: 'claude-code:aaaa1111', providerSessionId: 'aaaa1111' },
              { id: 'claude-code:aaaa2222', providerSessionId: 'aaaa2222' },
            ],
          }),
        );
      else response.writeHead(404).end(JSON.stringify({ error: 'not found' }));
    }, 'aaaa');
    expect(code).toBe(1);
    expect(printed).toContain('aaaa1111');
    expect(printed).toContain('aaaa2222');

    const helpCheck = await beside(() => {}, 'help');
    expect(helpCheck.code).not.toBe(0);
    expect(helpCheck.printed).not.toContain('Usage:');
  }, 30_000);
});
