import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectSession } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../logging/logger.ts';
import { SessionRegistry } from '../sessions/sessionRegistry.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SharedFolderEnricher } from './sharedFolder.ts';

/** Two agents at work in one folder. Claude Code lists for each command what changed in it. */
const ONE = 'claude-code:one';
const TWO = 'claude-code:two';
const ROOT = '/work/shop';
const PASS = ' Test Files  1 passed (1)\n      Tests  12 passed (12)\n';
const NOW = Date.parse('2026-12-01T10:00:00.000Z');

let home: string;
let store: SqliteStore;
let registry: SessionRegistry;
let enricher: SharedFolderEnricher;
let count = 0;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-shared2-'));
  store = new SqliteStore(join(home, 'db'));
  registry = new SessionRegistry(store);
  enricher = new SharedFolderEnricher(registry, createLogger('silent'), { now: () => NOW });
  enricher.start();
});
afterEach(() => {
  enricher.stop();
  registry.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

const put = (id: string, second: number, event: Record<string, unknown>) =>
  registry.ingest(id, [
    {
      id: `${id}#${count++}`,
      sessionId: id,
      ts: new Date(NOW - 60_000 + second * 1000).toISOString(),
      tsSource: 'provider',
      turnId: 't',
      source: { provider: 'claude-code', channel: 'transcript' },
      ...event,
    } as unknown as CanonicalEvent,
  ]);

function begin(id: string, cwd = ROOT): void {
  put(id, 0, { kind: 'session.started', cwd });
  put(id, 0, { kind: 'turn.started', prompt: 'Work on the shop' });
}
const call = (id: string, callId: string, second: number, command: string) =>
  put(id, second, {
    kind: 'tool.called',
    callId,
    toolName: 'Bash',
    title: 'Run',
    input: { kind: 'command', command },
  });
const change = (name: string) => ({
  path: `${ROOT}/${name}`,
  change: 'update',
  linesAdded: 1,
  linesRemoved: 0,
  applied: true,
});
const done = (id: string, callId: string, second: number, names: string[], prints = '') =>
  put(id, second, {
    kind: 'tool.completed',
    callId,
    toolName: 'Bash',
    isError: false,
    result: {
      kind: 'command',
      exit: { code: 0, observation: 'explicit' },
      outputExcerpt: prints,
      outputChars: prints.length,
      truncated: false,
      changed: { files: names.map(change), complete: true },
    },
  });
function edit(id: string, callId: string, second: number, name: string): void {
  put(id, second, {
    kind: 'tool.called',
    callId,
    toolName: 'Edit',
    title: 'Edit',
    input: { kind: 'fileEdit', path: `${ROOT}/${name}` },
  });
  put(id, second, {
    kind: 'tool.completed',
    callId,
    toolName: 'Edit',
    isError: false,
    result: { kind: 'fileChanges', changes: [change(name)] },
  });
}
async function view(id: string) {
  await enricher.settled();
  const state = registry.peek(id)?.state;
  if (!state) throw new Error('not loaded');
  return projectSession(state, NOW);
}

/** The first session edits a file and its tests pass. What it does after that needs a new check. */
function tested(): void {
  begin(ONE);
  begin(TWO);
  edit(ONE, 'e', 11, 'src/cart.ts');
  call(ONE, 't', 12, 'npx vitest run');
  done(ONE, 't', 14, [], PASS);
}
function generates(): void {
  call(ONE, 'g', 16, 'npx prisma generate');
  done(ONE, 'g', 18, ['src/pay.ts']);
}
const tone = async () => (await view(ONE)).verdict.tone;

describe('code that a session changed after its tests, beside another session', () => {
  it('needs a check when the other one works at another time', async () => {
    tested();
    generates();
    expect(await tone()).toBe('attention');
  });

  it.each(['npx vitest run', 'npm run lint', 'npm run dev'])(
    'still needs one when the other one only ran %s at that time',
    async (command) => {
      tested();
      call(TWO, 'x', 15, command);
      generates();
      expect(await tone()).toBe('attention');
      // The list of the other one names the file only because the first one changed it.
      done(TWO, 'x', 20, ['src/pay.ts']);
      expect(await tone()).toBe('attention');
    },
  );

  it('still needs one when the other one asked for a change and was refused', async () => {
    tested();
    call(TWO, 'x', 15, "sed -i '' s/a/b/ src/pay.ts");
    put(TWO, 25, {
      kind: 'tool.completed',
      callId: 'x',
      toolName: 'Bash',
      isError: true,
      denied: true,
      result: { kind: 'text', text: 'The user refused', chars: 16, truncated: false },
    });
    generates();
    expect(await tone()).toBe('attention');
  });

  it('still needs one when the other one was killed long before', async () => {
    begin(ONE);
    begin(TWO);
    call(TWO, 'x', 1, 'python3 build.py > src/pay.ts');
    put(TWO, 3, { kind: 'turn.started', prompt: 'Something else', turnId: 't2' });
    edit(ONE, 'e', 40, 'src/cart.ts');
    call(ONE, 't', 41, 'npx vitest run');
    done(ONE, 't', 43, [], PASS);
    call(ONE, 'g', 50, 'npx prisma generate');
    done(ONE, 'g', 52, ['src/pay.ts']);
    expect(await tone()).toBe('attention');
  });

  it('needs none for what the other one edited', async () => {
    tested();
    call(ONE, 'g', 15, 'npm run lint');
    edit(TWO, 'x', 16, 'src/pay.ts');
    done(ONE, 'g', 18, ['src/pay.ts']);
    expect(await tone()).toBe('pass');
  });
});
