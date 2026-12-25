import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoredEvent } from '@salidium/protocol';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type DaemonHandle, startDaemon } from '../daemon.ts';

/*
 * What a record of Claude Code holds beside its events: the lines that a command changed, and what a
 * person typed after `!`, with its output.
 */
const NATIVE = '0d0b7a52-2222-4222-8333-944455566677';
const ID = `claude-code:${NATIVE}`;
const VALUE = 'quiet-heron-52w';

const tmp = mkdtempSync(join(tmpdir(), 'salidium-typed-record-'));
const home = join(tmp, 'home');
let daemon: DaemonHandle;

let n = 0;
const record = (fields: object) => {
  n += 1;
  return JSON.stringify({
    parentUuid: null,
    isSidechain: false,
    userType: 'external',
    cwd: '/work/shop',
    sessionId: NATIVE,
    version: '2.1.60',
    uuid: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    timestamp: new Date(Date.now() - 600_000 + n * 1000).toISOString(),
    ...fields,
  });
};
const says = (content: unknown, more: object = {}) =>
  record({ type: 'user', message: { role: 'user', content }, ...more });
const typed = (command: string, output: string) => [
  says(`<bash-input>${command}</bash-input>`),
  says(`<bash-stdout>${output}</bash-stdout><bash-stderr></bash-stderr>`),
];

/** A command with the lines that it changed. */
function changes(id: string, filePath: string): string[] {
  const content = [{ type: 'tool_use', id, name: 'Bash', input: { command: './scripts/fill.sh' } }];
  const hunks = [
    { oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [`+REGION=${VALUE}`] },
  ];
  return [
    record({
      type: 'assistant',
      message: { id: `m${id}`, role: 'assistant', model: 'claude', content },
    }),
    says([{ type: 'tool_result', tool_use_id: id, content: 'filled' }], {
      toolUseResult: {
        stdout: 'filled',
        stderr: '',
        interrupted: false,
        bashEditDiff: { files: [{ filePath, hunks }], changedFiles: [filePath] },
      },
    }),
  ];
}

const LINES = [
  says('Set it up', { promptId: 'p1' }),
  ...changes('secret', '/work/shop/.env.staging'),
  ...changes('plain', '/work/shop/notes.md'),
  ...typed(`echo "SITE=${VALUE}" >> .env && cat .env`, `SITE=${VALUE}`),
  ...typed('git status', `On branch ${VALUE}`),
  // Another record is in between, so nobody can say which command printed it.
  says('<local-command-stdout>x</local-command-stdout>'),
  says(`<bash-stdout>SITE=${VALUE}</bash-stdout><bash-stderr></bash-stderr>`),
];

beforeAll(async () => {
  const folder = join(home, '.claude', 'projects', '-work-shop');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${NATIVE}.jsonl`), `${LINES.join('\n')}\n`);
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

/** What the page shows as the original line, by the number of the line. */
async function originalLines(): Promise<Map<number, { raw: unknown; reason?: string }>> {
  const events = await vi.waitFor(
    () => {
      const found: StoredEvent[] = daemon.registry.eventsAfter(ID, -1, undefined, 500);
      expect(found.some((event) => event.source.ref?.line === LINES.length - 1)).toBe(true);
      return found;
    },
    { timeout: 20_000, interval: 50 },
  );
  const shown = new Map<number, { raw: unknown; reason?: string }>();
  for (const { id, source } of events) {
    const path = `/api/sessions/${encodeURIComponent(ID)}/raw/${encodeURIComponent(id)}`;
    const response = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
      headers: { Authorization: `Bearer ${daemon.token}` },
    });
    if (source.ref?.line !== undefined)
      shown.set(source.ref.line, (await response.json()) as { raw: unknown });
  }
  return shown;
}

describe('the original line', () => {
  it('is withheld where it holds what went into a sensitive file, and only there', async () => {
    const shown = await originalLines();
    const withheld = { raw: null, reason: expect.stringMatching(/^suppressed/) };
    expect(shown.get(2), 'the lines that a command changed').toMatchObject(withheld);
    expect(shown.get(5), 'a typed command').toMatchObject(withheld);
    expect(shown.get(6), 'what it printed').toMatchObject(withheld);
    expect(shown.get(10), 'an output of an unknown command').toMatchObject(withheld);
    expect(JSON.stringify(shown.get(4))).toContain(VALUE);
    expect(JSON.stringify(shown.get(7))).toContain('git status');
    expect(JSON.stringify(shown.get(8))).toContain(`On branch ${VALUE}`);
  }, 30_000);
});
