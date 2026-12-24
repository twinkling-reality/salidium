import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectSession } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDaemon } from '../daemon.ts';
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
  home = mkdtempSync(join(tmpdir(), 'salidium-shared-'));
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
async function shared(id: string): Promise<string[]> {
  const { changes } = await view(id);
  const marked = changes.files.filter((file) => file.shared);
  return marked.map(({ path }) => path.slice(ROOT.length + 1)).sort();
}

describe('two sessions in one folder', () => {
  it('marks what the other one changed while a command ran, and keeps the session as it was', async () => {
    begin(ONE);
    begin(TWO);
    edit(ONE, 'e', 1, 'src/pay.ts');
    call(ONE, 'a', 2, 'npx vitest run');
    edit(TWO, 'x', 4, 'src/cart.ts');
    done(ONE, 'a', 6, ['src/cart.ts'], PASS);
    expect(await shared(ONE)).toEqual(['src/cart.ts']);
    expect(await shared(TWO)).toEqual([]);
    const { verdict, changes, verified } = await view(ONE);
    expect(verdict.tone).toBe('pass');
    expect(verified.runs).toMatchObject([{ stale: false }]);
    expect(changes.atLeast).toBeUndefined();
    expect(changes.files.find((file) => file.shared)?.aside).toBe(true);
  });

  it('marks it also when the other command is read later, or only names the file', async () => {
    begin(ONE);
    begin(TWO);
    call(ONE, 'a', 1, 'python3 gen.py');
    done(ONE, 'a', 9, ['src/pay.ts', 'src/cart.ts']);
    expect(await shared(ONE)).toEqual([]);
    call(TWO, 'x', 3, "sed -i '' s/a/b/ src/cart.ts");
    done(TWO, 'x', 5, ['src/cart.ts', 'src/pay.ts']);
    expect(await shared(ONE)).toEqual(['src/cart.ts', 'src/pay.ts']);
    expect(await shared(TWO)).toEqual(['src/pay.ts']);
  });

  it('marks nothing that the session changed by name or at another time', async () => {
    begin(ONE);
    begin(TWO);
    edit(ONE, 'e', 1, 'src/pay.ts');
    call(ONE, 'a', 2, 'python3 gen.py');
    call(TWO, 'x', 3, 'python3 other.py');
    done(TWO, 'x', 5, ['src/pay.ts', 'src/cart.ts']);
    done(ONE, 'a', 6, ['src/pay.ts']);
    expect(await shared(ONE)).toEqual([]);
    expect(await shared(TWO)).toEqual(['src/pay.ts']);
  });

  it('forgets the mark when the session edits the file itself', async () => {
    begin(ONE);
    begin(TWO);
    call(ONE, 'a', 1, 'npm run lint');
    edit(TWO, 'x', 2, 'src/cart.ts');
    done(ONE, 'a', 3, ['src/cart.ts']);
    expect(await shared(ONE)).toEqual(['src/cart.ts']);
    edit(ONE, 'e', 4, 'src/cart.ts');
    const { changes } = await view(ONE);
    expect(changes.files).toMatchObject([{ verifiedAfter: false }]);
    expect(changes.files[0]?.shared).toBeUndefined();
    expect(changes.files[0]?.aside).toBeUndefined();
  });

  it.each<[string, string, number, number]>([
    ['the other one works in another folder', '/work/other', 2, 4],
    ['its command was over before', ROOT, 0, 1],
    ['its command began after', ROOT, 8, 9],
  ])('marks nothing when %s', async (_what, cwd, from, to) => {
    begin(ONE);
    begin(TWO, cwd);
    call(TWO, 'x', from, 'python3 other.py');
    done(TWO, 'x', to, ['src/cart.ts']);
    call(ONE, 'a', 2, 'python3 gen.py');
    done(ONE, 'a', 6, ['src/cart.ts']);
    expect(await shared(ONE)).toEqual([]);
    expect(await shared(TWO)).toEqual([]);
  });

  it('gives the same after a restart', async () => {
    begin(ONE);
    begin(TWO);
    edit(ONE, 'e', 1, 'src/pay.ts');
    call(ONE, 'a', 2, 'npx vitest run');
    edit(TWO, 'x', 4, 'src/cart.ts');
    done(ONE, 'a', 6, ['src/cart.ts'], PASS);
    const before = await view(ONE);
    registry.close();
    registry = new SessionRegistry(store);
    const state = registry.readSession(ONE)?.state;
    expect(state && projectSession(state, NOW)).toEqual(before);
  });
});

it('is seen by a daemon that reads the records of both', async () => {
  const project = join(home, 'user', '.claude', 'projects', '-shop');
  mkdirSync(project, { recursive: true });
  const begun = Date.now() - 30_000;
  const ids = ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002'];
  const [one = '', two = ''] = ids;
  const write = (session: string, records: Array<[number, Record<string, unknown>]>) =>
    writeFileSync(
      join(project, `${session}.jsonl`),
      records
        .map(([second, record], n) => ({
          uuid: `${session}-${n}`,
          sessionId: session,
          cwd: ROOT,
          timestamp: new Date(begun + second * 1000).toISOString(),
          ...record,
        }))
        .map((record) => `${JSON.stringify(record)}\n`)
        .join(''),
    );
  const asks = { type: 'user', message: { role: 'user', content: 'Work on the shop' } };
  const uses = (id: string, name: string, input: unknown) => ({
    type: 'assistant',
    message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
  const gives = (id: string, toolUseResult: unknown) => ({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    toolUseResult,
  });
  const cart = `${ROOT}/src/cart.ts`;
  write(one, [
    [0, asks],
    [1, uses('a', 'Bash', { command: 'npx vitest run' })],
    [9, gives('a', { stdout: 'ok', stderr: '', bashEditDiff: { changedFiles: [cart] } })],
  ]);
  write(two, [
    [0, asks],
    [4, uses('x', 'Write', { file_path: cart, content: 'x' })],
    [5, gives('x', { type: 'create', filePath: cart, content: 'x', structuredPatch: [] })],
  ]);
  const daemon = await startDaemon({
    home: join(home, 'salidium'),
    userHome: join(home, 'user'),
    port: 0,
    providers: ['claude-code'],
    gitEnrichment: false,
    historyDays: 30,
    logLevel: 'silent',
  });
  try {
    const files = (session: string) =>
      Object.values(daemon.registry.peek(`claude-code:${session}`)?.state.files ?? {});
    await expect
      .poll(() => files(one).map(({ path, shared: is }) => [path, is]), { timeout: 5000 })
      .toEqual([[cart, true]]);
    expect(files(two).map(({ path, shared: is }) => [path, is])).toEqual([[cart, undefined]]);
  } finally {
    await daemon.stop();
  }
});
