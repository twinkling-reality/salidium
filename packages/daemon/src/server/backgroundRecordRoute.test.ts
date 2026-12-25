import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredEvent } from '@salidium/protocol';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';

/*
 * The notice that a command in the background ended is a record of its own, and it can repeat the
 * whole command. What that command wrote into a sensitive file is not shown there either.
 */
const NATIVE = '0d0b7a52-1111-4222-8333-944455566677';
const ID = `claude-code:${NATIVE}`;
const WRITTEN = 'quiet-heron-41v';
const COMMAND = `cat > .env <<'EOF'\nA_PIN=${WRITTEN}\nEOF\nnpx vitest run`;
const MOVED =
  'Command did not complete within its 120s timeout and was moved to the background (ID: b1). Output is being written to: /tmp/b1.output.';

const tmp = mkdtempSync(join(tmpdir(), 'salidium-background-record-'));
const home = join(tmp, 'home');
let daemon: DaemonHandle;

let n = 0;
const record = (fields: object, agentId?: string) => {
  n += 1;
  return JSON.stringify({
    parentUuid: null,
    isSidechain: agentId !== undefined,
    ...(agentId ? { agentId } : {}),
    userType: 'external',
    cwd: '/work/shop',
    sessionId: NATIVE,
    version: '2.1.60',
    uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    timestamp: new Date(Date.now() - 600_000 + n * 1000).toISOString(),
    ...fields,
  });
};
const says = (content: unknown, agentId?: string) =>
  record({ type: 'user', message: { role: 'user', content }, promptId: 'p1' }, agentId);

/** A command that goes on in the background, and the notice of its end. */
function run(id: string, command: string, code: number, agentId?: string): string[] {
  const shown = command.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const end = code ? `failed with exit code ${code}` : 'completed (exit code 0)';
  const input = { type: 'tool_use', id, name: 'Bash', input: { command } };
  const message = { id: `m${id}`, role: 'assistant', model: 'claude', content: [input] };
  return [
    record({ type: 'assistant', message }, agentId),
    says([{ type: 'tool_result', tool_use_id: id, content: MOVED }], agentId),
    record(
      {
        type: 'attachment',
        attachment: {
          type: 'queued_command',
          commandMode: 'task-notification',
          prompt: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${code ? 'failed' : 'completed'}</status>\n<summary>Background command "${shown}" ${end}</summary>\n</task-notification>`,
        },
      },
      agentId,
    ),
  ];
}

beforeAll(async () => {
  const folder = join(home, '.claude', 'projects', '-work-shop');
  mkdirSync(join(folder, NATIVE, 'subagents'), { recursive: true });
  const write = (file: string, lines: string[]) =>
    writeFileSync(join(folder, file), `${lines.join('\n')}\n`);
  write(`${NATIVE}.jsonl`, [
    says('Set it up'),
    ...run('fails', COMMAND, 1),
    ...run('ends', COMMAND, 0),
    ...run('plain', 'npm run build', 0),
  ]);
  write(join(NATIVE, 'subagents', 'agent-abc.jsonl'), [
    says('Look at it', 'abc'),
    ...run('helper-fails', COMMAND, 1, 'abc'),
    ...run('helper-ends', COMMAND, 0, 'abc'),
  ]);
  daemon = await startDaemon({
    home: join(tmp, 'salidium'),
    userHome: home,
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 7,
    logLevel: 'silent',
  });
}, 30_000);

afterAll(async () => {
  await daemon?.stop();
  rmSync(tmp, { recursive: true, force: true });
});

it('withholds the notice of the end of a command that writes a sensitive file', async () => {
  const ends = await vi.waitFor(
    () => {
      const events: StoredEvent[] = daemon.registry.eventsAfter(ID, -1, undefined, 500);
      const found = events.filter((event) => event.id.endsWith(':final'));
      expect(found).toHaveLength(5);
      return found;
    },
    { timeout: 20_000, interval: 50 },
  );
  for (const { id } of ends) {
    const path = `/api/sessions/${encodeURIComponent(ID)}/raw/${encodeURIComponent(id)}`;
    const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    const body = (await response.json()) as { raw: unknown; reason?: string };
    expect(JSON.stringify(body), id).not.toContain(WRITTEN);
    if (id.includes('plain')) expect(JSON.stringify(body.raw)).toContain('npm run build');
    else
      expect(body, id).toMatchObject({ raw: null, reason: expect.stringMatching(/^suppressed/) });
  }
}, 30_000);
