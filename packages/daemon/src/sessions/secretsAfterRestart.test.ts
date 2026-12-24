import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalEvent } from '@salidium/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { SessionCoordinator } from './sessionCoordinator.ts';

const ID = 'claude-code:restarted';
let home: string;
let store: SqliteStore;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'salidium-restarted-'));
  store = new SqliteStore(join(home, 'salidium.db'));
});
afterEach(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
});

let count = 0;
/** Reads events as a daemon does that was started just before them. */
function readAfterAStart(...events: object[]): void {
  const session = SessionCoordinator.load({
    sessionId: ID,
    provider: 'claude-code',
    providerSessionId: 'restarted',
    cwd: '/repo',
    store,
    listener: { onEvents: () => {}, onSummary: () => {} },
  });
  session.ingest(
    events.map((event) => ({
      id: `${ID}#${count++}`,
      sessionId: ID,
      ts: '2026-08-18T00:00:00.000Z',
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
      ...event,
    })) as unknown as CanonicalEvent[],
  );
  session.close();
}

it('withholds what a long command prints that names a sensitive file only at its end', () => {
  const call = { callId: 'c1', toolName: 'Bash' };
  const command = `${'echo a-step-of-many; '.repeat(1500)}cat .env`;
  readAfterAStart({
    kind: 'tool.called',
    ...call,
    title: 'Run',
    input: { kind: 'command', command },
  });
  const printed = { outputExcerpt: 'ROUTE=mango-tango', outputChars: 17, truncated: false };
  const result = { kind: 'command', exit: { observation: 'unknown' }, ...printed };
  readAfterAStart({ kind: 'tool.completed', ...call, isError: false, result });
  expect(JSON.stringify(store.eventsAfter(ID, -1))).not.toContain('mango-tango');
});

it('gives a secret after a restart a number that no other one has', () => {
  const secret = (letter: string) => `ghp_${`${letter}7Kd2`.repeat(8)}`;
  for (const text of [secret('a'), secret('b'), `${secret('c')} ${secret('d')}`, secret('e')])
    readAfterAStart({ kind: 'agent.message', phase: 'commentary', text });
  const numbers = JSON.stringify(store.eventsAfter(ID, -1)).match(/\[[A-Z_]+#\d+\]/g);
  expect(numbers).toHaveLength(5);
  expect(new Set(numbers).size).toBe(5);
});
