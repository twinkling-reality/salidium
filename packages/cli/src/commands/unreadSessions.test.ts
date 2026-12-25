import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyEvent, createInitialState, summarizeSession } from '@salidium/core';
import { EventBuilder } from '@salidium/core/testing';
import { daemonPaths, SqliteStore } from '@salidium/daemon';
import { afterEach, describe, expect, it } from 'vitest';
import { type CheckSessionResult, runCheckSessionCommand } from './checkSession.ts';
import { handleMcpRequestAsync } from './mcp.ts';

const MINE = 'claude-code:mine';
const OTHER = 'claude-code:other';
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

/** Two sessions that changed one file. An entry of the other one is damaged. */
function project(minutesAgo: number) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-unread-')));
  homes.push(home);
  const root = join(home, 'shop');
  mkdirSync(join(root, '.git'), { recursive: true });
  writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
  const { db } = daemonPaths(home);
  const store = new SqliteStore(db);
  for (const id of [OTHER, MINE]) {
    const began = Date.now() - 30_000 - (id === OTHER ? minutesAgo * 60_000 : 0);
    const b = new EventBuilder(id, new Date(began).toISOString());
    const [provider = '', providerSessionId = ''] = id.split(':');
    const state = createInitialState({ sessionId: id, provider, providerSessionId });
    const events = [
      b.sessionStarted(root),
      b.turnStarted('Add it'),
      ...b.edit(`${id}-1`, join(root, 'web/a.ts'), 9, 1),
    ];
    for (const event of events) applyEvent(state, event);
    store.insertEvents(events);
    store.upsertSession(summarizeSession(state));
  }
  store.close();
  const file = new DatabaseSync(db);
  file.prepare("UPDATE events SET json = '{broken' WHERE session_id = ? AND seq = 1").run(OTHER);
  file.close();

  const check = async (...flags: string[]) => {
    let printed = '';
    const io = { out: (text: string) => (printed += text), err: () => {} };
    await runCheckSessionCommand(MINE, [MINE, ...flags], { home, cwd: root }, io);
    return printed;
  };
  const tool = async (name: string, more: object = {}) => {
    const params = { name, arguments: { cwd: root, ...more } };
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params } as const;
    const answer = (await handleMcpRequestAsync(request, home)) as {
      result: { content: { text: string }[]; structuredContent: Record<string, unknown> };
    };
    return answer.result;
  };
  return { check, tool };
}

describe('another session of the project that cannot be read', () => {
  it('is named where it may be at work on the same files', async () => {
    const { check, tool } = project(0);
    const note =
      '1 other session at work in this project could not be read, so what it changed is not known here.';
    expect((await check()).trimEnd().split('\n').at(-1)).toBe(note.replace(/\.$/, `: ${OTHER}.`));
    const result = JSON.parse(await check('--json')) as CheckSessionResult;
    expect(result.unreadSessions).toEqual({ sessionIds: [OTHER], note });
    expect(result.steeringBrief.markdown).toContain(note);
    const impact = await tool('salidium_file_impact', { files: ['web/a.ts'] });
    expect(impact.structuredContent.unreadSessions).toMatchObject({ sessionIds: [OTHER] });
    expect(impact.content[0]?.text).toContain(
      '1 session at work in this project could not be read, so what it changed is not known here.',
    );
  });

  it('is no work of now when it was silent for weeks, and still in no list of the project', async () => {
    const { check, tool } = project(21 * 24 * 60);
    expect(await check()).not.toContain('could not be read');
    expect(JSON.parse(await check('--json'))).not.toHaveProperty('unreadSessions');
    const impact = await tool('salidium_file_impact', { files: ['web/a.ts'] });
    expect(impact.structuredContent).not.toHaveProperty('unreadSessions');
    const all = await tool('salidium_repo_coordination');
    expect(all.structuredContent.sessions).toEqual([expect.objectContaining({ sessionId: MINE })]);
    expect(all.structuredContent.unreadSessions).toEqual({
      sessionIds: [OTHER],
      note: '1 session of this project could not be read, so what it changed is not known here.',
    });
  });
});
