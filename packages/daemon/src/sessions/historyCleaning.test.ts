import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claudeCodeAdapter } from '@salidium/adapter-claude-code';
import {
  applyEvent,
  createInitialState,
  REDACTION_VERSION,
  type RunState,
  summarizeSession,
} from '@salidium/core';
import type { CanonicalEvent, StoredEvent } from '@salidium/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { madeUpCommand } from '../../../core/src/testing/madeUpCommands.ts';
import { PROMPT } from '../enrich/explainer.ts';
import { createLogger } from '../logging/logger.ts';
import { decodeEventJsonValue, SqliteStore } from '../storage/sqliteStore.ts';
import { HistoryCleaning } from './historyCleaning.ts';
import { SessionRegistry } from './sessionRegistry.ts';

/*
 * Values that version 0.9.0 stored as they were: a token with a prefix it did not know, a value in
 * the lines of a file change, what a command printed that reads a credential, what a here-document
 * writes into `.env`, and the words of a plan item in its id. Built from parts, so no scanner takes this file for a leak.
 */
const TOKEN = `hvs.${'Zk3Qp9Lm2Xv7Rt5Wc8Yb'.repeat(3)}`;
const HUNK = `pw${'Hunk9Kd2Lq8Zx'}`;
const PRINTED = 'printed-by-a-vault-lookup-77';
const WRITTEN = 'written-into-a-dotenv-88';
const STEP = 'the-lowercased-words-of-a-step-99';
const SECRETS = [TOKEN, HUNK, PRINTED, WRITTEN, STEP];
const PLAIN = 'the plain words that stay';
/** Where every helper of Salidium runs. */
const FOLDER = '/home/me/.salidium/explainer';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function newHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'salidium-cleaning-'));
  homes.push(home);
  return home;
}

function sessionEvents(sessionId: string, pad = 40): StoredEvent[] {
  let n = 0;
  const base = () => ({
    id: `${sessionId}#e${++n}`,
    sessionId,
    provider: 'claude-code' as const,
    ts: new Date(Date.UTC(2026, 7, 18, 0, 0, n)).toISOString(),
    tsSource: 'provider' as const,
    source: {
      provider: 'claude-code' as const,
      channel: 'transcript' as const,
      ref: { path: `/t/${sessionId}.jsonl`, line: n, recordHash: `h${n}` },
    },
  });
  const call = (callId: string, command: string) => ({
    ...base(),
    kind: 'tool.called',
    callId,
    toolName: 'Bash',
    title: `Run ${callId}`,
    input: { kind: 'command', command },
  });
  const output = (callId: string, outputExcerpt: string) => ({
    ...base(),
    kind: 'tool.completed',
    callId,
    toolName: 'Bash',
    isError: false,
    result: {
      kind: 'command',
      exit: { observation: 'unknown' },
      outputExcerpt,
      outputChars: outputExcerpt.length,
      truncated: false,
    },
  });
  const list: object[] = [
    { ...base(), kind: 'session.started', cwd: '/repo' },
    { ...base(), kind: 'turn.started', turnId: 't1', prompt: `Use ${TOKEN} please` },
    { ...base(), kind: 'agent.message', text: `${PLAIN} ${TOKEN}`, phase: 'commentary' },
    // The result comes first here, as a hook can deliver it.
    output('c1', PRINTED),
    call('c1', 'vault kv get -field=password secret/db'),
    call('c2', `cat > .env <<'EOF'\nA=${WRITTEN}\nEOF`),
    { ...base(), kind: 'agent.message', text: 'It runs.', phase: 'commentary' },
    // It repeats what the command wrote.
    output('c2', `added A=${WRITTEN}`),
    {
      ...base(),
      kind: 'tool.completed',
      callId: 'c3',
      toolName: 'Edit',
      isError: false,
      result: {
        kind: 'fileChanges',
        changes: [
          {
            path: '/repo/src/a.ts',
            op: 'modified',
            hunks: [
              {
                oldStart: 1,
                oldLines: 0,
                newStart: 1,
                newLines: 1,
                lines: [`+DB_PASSWORD=${HUNK}`],
              },
            ],
          },
        ],
      },
    },
  ];
  list.push({
    ...base(),
    kind: 'plan.updated',
    mode: 'replace',
    items: [{ id: `todo:rotate ${STEP}`, text: 'Rotate [GH_TOKEN#1]', status: 'pending' }],
  });
  for (let i = 0; i < pad; i++)
    list.push({
      ...base(),
      kind: 'agent.message',
      text: `Step ${i}. ${'words '.repeat(i * 7)}`,
      phase: 'commentary',
    });
  return list.map((event, seq) => ({ ...event, seq }) as StoredEvent);
}

const blank = (id: string) =>
  ({
    id,
    provider: 'claude-code',
    providerSessionId: id.slice('claude-code:'.length),
    cwd: '/repo',
    status: 'ended',
    latestSeq: 0,
    counts: {},
  }) as never;

const IDS = ['claude-code:a', 'claude-code:b', 'claude-code:c'];

/**
 * A store as 0.9.0 left it: the same tables, the text not redacted, deleted bytes left in the file,
 * checkpoints and a change log derived from the unredacted text, and a removed session.
 */
function oldStore(home: string, ids = IDS): string {
  const path = join(home, 'salidium.db');
  const store = new SqliteStore(path);
  const db = (store as unknown as { db: DatabaseSync }).db;
  db.exec("PRAGMA secure_delete = OFF; DELETE FROM meta WHERE key = 'pages_clean'");
  const registry = new SessionRegistry(store);
  for (const id of ids) {
    const events = sessionEvents(id);
    store.insertEvents(events);
    // Loads and replays, which writes the checkpoint, the change log and the summary.
    store.upsertSession(blank(id));
    const snapshot = registry.snapshot(id);
    if (!snapshot) throw new Error('the session was not read');
    store.upsertSession(summarizeSession(snapshot.state as RunState, Date.now()));
    store.replaceChanges(
      id,
      [
        {
          sessionId: id,
          seq: 1,
          ordinal: 0,
          ts: '2026-08-18T00:00:02.000Z',
          facet: 'goal',
          summary: `Asked to use ${TOKEN}`,
          epistemic: 'observed',
          refs: [`${id}#e2`],
        } as never,
      ],
      'old',
    );
  }
  registry.close();
  if (ids.length === 0) {
    store.close();
    return path;
  }
  const gone = 'claude-code:gone';
  store.insertEvents(sessionEvents(gone, 400));
  store.upsertSession({
    ...(store.getSession(ids[0] ?? '') as never as object),
    id: gone,
  } as never);
  db.prepare('DELETE FROM events WHERE session_id = ?').run(gone);
  db.prepare('DELETE FROM sessions WHERE id = ?').run(gone);
  // Leaves the log behind, as a daemon that was stopped hard does.
  db.exec("INSERT INTO meta VALUES ('x', '1')");
  store.close();
  return path;
}

function bytes(home: string): string {
  return readdirSync(home)
    .filter((file) => file.startsWith('salidium.db'))
    .map((file) => readFileSync(join(home, file)).toString('latin1'))
    .join('\n');
}

/** The planted values found in a text, with what stands before each, so a failure is readable. */
function left(text: string): string[] {
  return SECRETS.flatMap((secret) => {
    const at = text.indexOf(secret);
    return at < 0 ? [] : [JSON.stringify(text.slice(Math.max(0, at - 60), at + 8))];
  });
}

/** Everything the store says, also what is compressed in it, except the record of the pass. */
function contents(path: string): { text: string; columns: string } {
  const db = new DatabaseSync(path, { readOnly: true });
  const text: string[] = [];
  const columns: string[] = [];
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[])
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) {
      if (name === 'meta') continue;
      for (const value of Object.values(row))
        text.push(value instanceof Uint8Array ? decodeAny(value) : String(value));
      if (name === 'events') {
        const { json, ...rest } = row as Record<string, unknown>;
        const event = JSON.parse(decodeEventJsonValue(json as Uint8Array)) as StoredEvent;
        columns.push(JSON.stringify([rest, event.id, event.seq, event.ts, event.source]));
      }
    }
  db.close();
  return { text: text.join('\n'), columns: columns.join('\n') };
}

function decodeAny(value: Uint8Array): string {
  const buffer = Buffer.from(value);
  if (buffer.subarray(0, 4).toString() !== 'SCP1') return decodeEventJsonValue(value);
  buffer.write('SEV1');
  return decodeEventJsonValue(buffer);
}

const log = createLogger({ level: 'silent' } as never);

function clean(
  store: SqliteStore,
  extra: Partial<ConstructorParameters<typeof HistoryCleaning>[0]> = {},
): HistoryCleaning {
  return new HistoryCleaning({
    store,
    log,
    isPaused: () => false,
    isQuiet: () => true,
    release: () => true,
    ...extra,
  });
}

describe('cleaning stored history with the current redaction rules', () => {
  it('removes what 0.9.0 stored from every file, and keeps everything else', async () => {
    const home = newHome();
    const path = oldStore(home);
    const before = contents(path);
    expect(left(before.text)).toHaveLength(SECRETS.length);
    expect(left(bytes(home))).not.toEqual([]);

    const store = new SqliteStore(path);
    const changed: string[] = [];
    const checked: (number | undefined)[] = [];
    const cleaning = clean(store, {
      onChanged: (id) => {
        changed.push(id);
        checked.push(cleaning.progress()?.checked);
      },
    });
    cleaning.start();
    await cleaning.settled();

    expect(changed).toEqual(IDS);
    expect(checked).toEqual([0, 1, 2]);
    expect(cleaning.progress()).toBeNull();
    expect(store.historyCleaning()).toMatchObject({
      redactionVersion: REDACTION_VERSION,
      phase: 'done',
      changedSessions: 3,
      failedSessions: 0,
    });
    // Before the store is closed: a running daemon must not keep them in the log either.
    expect(left(bytes(home))).toEqual([]);
    const after = contents(path);
    expect(left(after.text)).toEqual([]);
    expect(after.columns).toBe(before.columns);
    expect(after.text.includes(PLAIN)).toBe(true);
    expect(store.getSession(IDS[0] ?? '')?.title).toContain('Use');
    expect(
      (store as unknown as { db: DatabaseSync }).db.prepare('PRAGMA integrity_check').get(),
    ).toEqual({
      integrity_check: 'ok',
    });

    // The next read derives the history again, from the cleaned events.
    const registry = new SessionRegistry(store);
    const snapshot = registry.snapshot(IDS[0] ?? '');
    expect(snapshot?.changes.length).toBeGreaterThan(0);
    expect(JSON.stringify(snapshot)).not.toContain(TOKEN);
    registry.close();
    store.close();
  });

  it('goes on with the tasks that 0.9.0 stored without an id, and keeps nothing to try a password on', async () => {
    const id = 'claude-code:a';
    const goneOn = async (password: string) => {
      const store = new SqliteStore(oldStore(newHome(), []));
      const texts = [`Put DB_PASSWORD=${password} into the deploy script`, 'Deploy'];
      const created = texts.map((text, seq) => ({
        id: `${id}#plan:c${seq}`,
        sessionId: id,
        seq,
        ts: '2026-08-18T00:00:00.000Z',
        tsSource: 'ingest',
        source: { provider: 'claude-code', channel: 'hook' },
        kind: 'plan.updated',
        mode: 'merge',
        items: [
          {
            id: `task-${text.slice(0, 40)}`,
            text: text.replace(password, '[SECRET#3]'),
            status: 'pending',
          },
        ],
      }));
      store.insertEvents(created as StoredEvent[]);
      store.upsertSession(blank(id));
      const cleaning = clean(store);
      cleaning.start();
      await cleaning.settled();
      const cleaned = store.eventsAfter(id, -1);
      const registry = new SessionRegistry(store);
      const tasks = texts.map((subject) => ({ subject, status: 'completed' }));
      const payload = {
        ...{ hook_event_name: 'PostToolUse', session_id: 'a', cwd: '/repo' },
        ...{ tool_name: 'TaskList', tool_use_id: 'c2', tool_input: {}, tool_response: { tasks } },
      };
      registry.ingest(
        id,
        claudeCodeAdapter.parseHookPayload(payload, { receivedAt: '2026-08-18T00:02:00.000Z' }),
      );
      const items = (registry.snapshot(id)?.state as RunState | undefined)?.plan.items ?? [];
      registry.close();
      store.close();
      return { cleaned, items };
    };
    const [one, other] = [await goneOn('otter-41-lagoon'), await goneOn('heron-77-meadow')];
    expect(one.items.map(({ text, status }) => `${text}: ${status}`)).toEqual([
      expect.stringMatching(/^Put DB_PASSWORD=\[SECRET#\d\] into the deploy script: completed$/),
      'Deploy: completed',
    ]);
    expect(one).toEqual(other);
  });

  it('goes on with a list of steps that 0.9.0 stored', async () => {
    const store = new SqliteStore(oldStore(newHome(), ['claude-code:a']));
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    const registry = new SessionRegistry(store);
    const updated = (status: string, second: number) =>
      registry.ingest(
        'claude-code:a',
        claudeCodeAdapter.parseHookPayload(
          {
            hook_event_name: 'PostToolUse',
            session_id: 'a',
            cwd: '/repo',
            tool_name: 'TodoWrite',
            tool_use_id: `todo-${second}`,
            tool_input: {
              todos: [
                { content: `Rotate ${TOKEN}`, status },
                { content: 'Deploy', status: 'pending' },
              ],
            },
            tool_response: {},
          },
          { receivedAt: new Date(Date.UTC(2026, 7, 18, 0, 2, second)).toISOString() },
        ),
      );
    const items = () =>
      (registry.snapshot('claude-code:a')?.state as RunState | undefined)?.plan.items ?? [];
    expect(items().map(({ text }) => text)).toEqual(['Rotate [GH_TOKEN#1]']);
    updated('in_progress', 1);
    const [first] = items();
    updated('completed', 2);
    expect(items().map(({ text, status }) => `${text}: ${status}`)).toEqual([
      expect.stringMatching(/^Rotate \S*\[VAULT_TOKEN#\d+\]: completed$/),
      'Deploy: pending',
    ]);
    expect(items()[0]?.id).toBe(first?.id);
    registry.close();
    store.close();
  });

  it('goes on where it was stopped, and a second run changes nothing', async () => {
    const home = newHome();
    const path = oldStore(home);
    const columns = contents(path).columns;
    let runs = 0;
    let stops = 0;
    for (; runs < 500; runs++) {
      const store = new SqliteStore(path);
      let slices = 0;
      const cleaning = clean(store, {
        sliceMs: -1,
        pageEvents: 5,
        yieldToLoop: async () => {
          slices += 1;
          if (slices === 8) {
            stops += 1;
            void cleaning.stop();
          }
        },
      });
      cleaning.start();
      await cleaning.settled();
      const done = store.historyCleaning()?.phase === 'done';
      store.close();
      if (done) break;
    }
    expect(stops).toBeGreaterThan(5);
    expect(contents(path).columns).toBe(columns);
    expect(left(contents(path).text)).toEqual([]);
    expect(left(bytes(home))).toEqual([]);

    const store = new SqliteStore(path);
    const settled = contents(path);
    const again = clean(store, { redactionVersion: 'next' });
    again.start();
    await again.settled();
    expect(store.historyCleaning()).toMatchObject({
      redactionVersion: 'next',
      phase: 'done',
      changedSessions: 0,
      changedEvents: 0,
    });
    expect(contents(path)).toEqual(settled);
    const read = vi.spyOn(store, 'eventsAfter');
    const third = clean(store, { redactionVersion: 'next' });
    third.start();
    await third.settled();
    expect(read).not.toHaveBeenCalled();
    store.close();
  });

  it('takes what a command wrote out of its result, wherever it was stopped', async () => {
    const texts = new Set<string>();
    // The slices around the command and its result. Before them only the calls are read.
    for (let stopAt = 15; stopAt <= 24; stopAt++) {
      const path = oldStore(newHome(), ['claude-code:a']);
      for (let run = 0; run < 2; run++) {
        const store = new SqliteStore(path);
        let slices = 0;
        const cleaning = clean(store, {
          sliceMs: -1,
          pageEvents: 5,
          yieldToLoop: async () => {
            slices += 1;
            if (run === 0 && slices === stopAt) void cleaning.stop();
          },
        });
        cleaning.start();
        await cleaning.settled();
        const events = store.eventsAfter('claude-code:a', -1, undefined, 100);
        store.close();
        if (run === 1) texts.add(JSON.stringify(events.slice(5, 8)));
      }
    }
    const [text = '', ...others] = texts;
    expect(others).toEqual([]);
    expect(text).toContain('added A=[contents suppressed');
  });

  it('waits for the result of a command, and no longer than 500 events', async () => {
    const id = 'claude-code:waits';
    const command = `V=${HUNK}; echo "A=$V" >> .env; ./serve`;
    const first = { ...(sessionEvents(id, 0)[1] as object), id: `${id}#w`, seq: 0 };
    const { turnId: _t, prompt: _p, ...common } = first as Record<string, unknown>;
    const events = [
      {
        ...common,
        kind: 'tool.called',
        callId: 'w',
        toolName: 'Bash',
        input: { kind: 'command', command },
        title: 'Run it',
      },
      ...Array.from({ length: 560 }, (_, i) => ({
        ...common,
        id: `${id}#m${i}`,
        seq: i + 1,
        kind: 'agent.message',
        text: `Step ${i}`,
        phase: 'commentary',
      })),
    ] as unknown as StoredEvent[];
    const store = new SqliteStore(join(newHome(), 'salidium.db'));
    store.insertEvents(events);
    store.upsertSession({ ...(blank(id) as object), latestSeq: 560 } as never);
    const said = () => JSON.stringify(store.eventsAfter(id, -1, 0));
    const written: number[] = [];
    const cleaning = clean(store, {
      sliceMs: -1,
      yieldToLoop: async () => {
        const { afterSeq = -1, session } = store.historyCleaning() ?? {};
        if (session === id && !said().includes(HUNK)) written.push(afterSeq);
      },
    });
    cleaning.start();
    await cleaning.settled();
    store.close();
    expect(written[0]).toBeGreaterThanOrEqual(499);
    expect(written[0]).toBeLessThan(520);
  });

  it('waits for the result from the hook and the one from the record, wherever it is stopped', async () => {
    const id = 'claude-code:twice';
    const command = `cat > .env <<'EOF'\nDB_PASSWORD=${WRITTEN}\nEOF\nnpm test`;
    const [first, prompt] = sessionEvents(id, 0);
    const { turnId: _t, prompt: _p, ...common } = prompt as unknown as Record<string, unknown>;
    const step = { ...common, callId: 'c', toolName: 'Bash' };
    const input = { kind: 'command', command };
    const result = {
      kind: 'command',
      exit: { observation: 'explicit', code: 0 },
      outputExcerpt: `wrote ${WRITTEN}`,
      outputChars: 20,
      truncated: false,
    };
    const events = [
      first,
      prompt,
      { ...step, kind: 'tool.called', title: 'Run', input },
      { ...step, kind: 'tool.called', title: 'Run', input },
      { ...step, kind: 'tool.completed', isError: false, result },
      { ...common, kind: 'agent.message', text: 'It runs.', phase: 'commentary' },
      { ...step, kind: 'tool.completed', isError: false, result },
      { ...common, kind: 'agent.message', text: 'Done.', phase: 'final' },
    ].map((event, seq) => ({ ...event, id: `${id}#${seq}`, seq }) as unknown as StoredEvent);
    for (let stopAfter = 1; stopAfter < 14; stopAfter++) {
      const store = new SqliteStore(join(newHome(), 'salidium.db'));
      store.insertEvents(events);
      store.upsertSession(blank(id));
      let slices = 0;
      const stopped: HistoryCleaning = clean(store, {
        sliceMs: -1,
        yieldToLoop: async () => {
          if (++slices === stopAfter) void stopped.stop();
        },
      });
      stopped.start();
      await stopped.settled();
      const rest = clean(store);
      rest.start();
      await rest.settled();
      expect([stopAfter, store.historyCleaning()?.phase]).toEqual([stopAfter, 'done']);
      expect(JSON.stringify(store.eventsAfter(id, -1))).not.toContain(WRITTEN);
      store.close();
    }
  });

  it('hides a command that it cannot read, and cleans the rest of its session', async () => {
    const id = 'claude-code:deep';
    const command = (text: string) => ({ kind: 'command' as const, command: text });
    const [first, prompt] = sessionEvents(id, 0);
    const call = (callId: string, text: string) => ({
      ...prompt,
      id: `${id}#${callId}`,
      kind: 'tool.called',
      callId,
      toolName: 'Bash',
      title: 'Run',
      input: command(text),
    });
    const deep = `echo "A=${WRITTEN}" >> .env; ${'xargs '.repeat(30_000)}ls`;
    const calls = [call('c1', deep), call('c2', `echo "A=${WRITTEN}" >> .env`), call('c3', 'ls')];
    const store = new SqliteStore(join(newHome(), 'salidium.db'));
    store.insertEvents([first, prompt, ...calls].map((e, seq) => ({ ...e, seq }) as StoredEvent));
    store.upsertSession(blank(id));
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    const hidden = '[contents suppressed: sensitive file or credential dump]';
    const kept = store.eventsAfter(id, -1, undefined, 100).slice(2);
    expect(kept.map((e) => (e.kind === 'tool.called' ? e.input : e.kind))).toEqual([
      command(hidden),
      command(`echo "A=${hidden}" >> .env`),
      command('ls'),
    ]);
    expect(store.historyCleaning()).toMatchObject({ phase: 'done', failedSessions: 0 });
    // The state of the session can be made from what is stored.
    const registry = new SessionRegistry(store);
    const { state } = registry.snapshot(id) as { state: RunState };
    expect(Object.keys(state.activities)).toHaveLength(3);
    registry.close();
    store.close();
  });

  it('cleans commands typed after an exclamation mark, wherever it was stopped', async () => {
    const id = 'claude-code:typed';
    const command = (text: string) => `<bash-input>${text}</bash-input>`;
    const printed = (text: string) =>
      `<bash-stdout>${text}</bash-stdout><bash-stderr></bash-stderr>`;
    const prompts = [
      command(`echo "A=${WRITTEN}" >> .env && cat .env`),
      printed(`A=${WRITTEN}`),
      command('git status'),
      printed('On branch main'),
      command(`V=${HUNK}; echo "A=$V" >> .env; echo "it is $V"`),
      printed(`it is ${HUNK}`),
      'Go on',
    ];
    const events = prompts.map((prompt, seq) => ({
      ...sessionEvents(id, 0)[1],
      id: `${id}#t${seq}`,
      turnId: `t${seq}`,
      prompt,
      seq,
    })) as StoredEvent[];
    const texts = new Set<string>();
    for (let stopAt = 1; stopAt <= 14; stopAt++) {
      const path = join(newHome(), 'salidium.db');
      const old = new SqliteStore(path);
      old.insertEvents(events);
      old.upsertSession(blank(id));
      const registry = new SessionRegistry(old);
      old.upsertSession(
        summarizeSession(registry.snapshot(id)?.state as RunState, Date.parse('2026-08-18')),
      );
      registry.close();
      old.close();
      for (let run = 0; run < 2; run++) {
        const store = new SqliteStore(path);
        let slices = 0;
        const cleaning = clean(store, {
          sliceMs: -1,
          pageEvents: 2,
          yieldToLoop: async () => {
            slices += 1;
            if (run === 0 && slices === stopAt) void cleaning.stop();
          },
        });
        cleaning.start();
        await cleaning.settled();
        const kept = store.eventsAfter(id, -1, undefined, 100);
        store.close();
        if (run === 1)
          texts.add(kept.map((e) => (e.kind === 'turn.started' ? e.prompt : '')).join('\n'));
      }
      expect(left(contents(path).text), `stopped at ${stopAt}`).toEqual([]);
    }
    const hidden = '[contents suppressed: sensitive file or credential dump]';
    expect([...texts]).toEqual([
      [
        command(`echo "A=${hidden}" >> .env && cat .env`),
        printed(hidden),
        command('git status'),
        printed('On branch main'),
        command(`V='${hidden}'; echo "A=${hidden}" >> .env; echo "it is $V"`),
        printed(`it is ${hidden}`),
        'Go on',
      ].join('\n'),
    ]);
  });

  it('takes the password out of a command, wherever 0.9.0 stored it', async () => {
    const id = 'claude-code:given';
    const path = join(newHome(), 'salidium.db');
    const store = new SqliteStore(path);
    const [GIVEN, SHORT] = ['melon-Jc6628w', 'lamp7'];
    const login = `docker login -u me -p ${GIVEN} registry.test && npm test`;
    const [, asked, , , call] = sessionEvents(id, 0) as [never, object, never, never, object];
    const events = [
      { ...asked, prompt: 'Log in' },
      { ...call, input: { kind: 'command', command: login }, title: `Run: ${login}` },
      { ...asked, kind: 'permission.requested', toolName: 'Bash', summary: `Run: ${login}` },
      { ...asked, prompt: `<bash-input>mysqladmin password ${SHORT} &amp;&amp; ls</bash-input>` },
      {
        ...asked,
        prompt: `<summary>Background command "mysqladmin password ${SHORT}" completed</summary>`,
      },
      {
        ...asked,
        kind: 'notification',
        notificationType: 'person-shell',
        message: `The person ran a command: mysqladmin password ${SHORT} (exit 0)`,
      },
    ];
    store.insertEvents(
      events.map((event, seq) => ({ ...event, id: `${id}#g${seq}`, seq }) as never),
    );
    store.upsertSession(blank(id));
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    const left = 'docker login -u me -p [SECRET#1] registry.test && npm test';
    expect(store.eventsAfter(id, -1)).toMatchObject([
      { prompt: 'Log in' },
      { input: { command: left }, title: `Run: ${left}` },
      { summary: `Run: ${left}` },
      {
        prompt: expect.stringMatching(
          /^<bash-input>mysqladmin password \[SECRET#\d\] &amp;&amp; ls<\/bash-input>$/,
        ),
      },
      { prompt: expect.stringMatching(/"mysqladmin password \[SECRET#\d\]" completed/) },
      { message: expect.stringMatching(/: mysqladmin password \[SECRET#\d\] \(exit 0\)$/) },
    ]);
    store.close();
    const { text } = contents(path);
    expect([GIVEN, SHORT].filter((value) => text.includes(value))).toEqual([]);
  });

  it('gives each secret of a session a number of its own, also after a stop', async () => {
    const id = 'claude-code:numbers';
    const path = join(newHome(), 'salidium.db');
    const store = new SqliteStore(path);
    const [first, ...rest] = sessionEvents(id, 12).slice(-12);
    if (!first) throw new Error('no events');
    const secret = (letter: string) => `ghp_${`${letter}7Kd2`.repeat(8)}`.slice(0, 40);
    const texts = [secret('a'), secret('b'), ...rest.map((_, n) => secret('cdefghijklm'[n] ?? ''))];
    store.insertEvents(
      texts
        .slice(0, 12)
        .map((text, seq) => ({ ...first, id: `${id}#n${seq}`, seq, text }) as never),
    );
    store.upsertSession(blank(id));
    for (let runs = 0; store.historyCleaning()?.phase !== 'done' && runs < 100; runs++) {
      let slices = 0;
      const cleaning = clean(store, {
        sliceMs: -1,
        yieldToLoop: async () => {
          slices += 1;
          if (slices === 6) void cleaning.stop();
        },
      });
      cleaning.start();
      await cleaning.settled();
    }
    const kept = store.eventsAfter(id, -1).map((event) => 'text' in event && event.text);
    expect(JSON.stringify(kept).match(/#\d+\]/g)).toHaveLength(12);
    expect(new Set(kept).size).toBe(12);
    store.close();
  });

  it('gives a secret that it finds no number that another secret of the session has', async () => {
    const id = 'claude-code:numbers';
    const store = new SqliteStore(join(newHome(), 'salidium.db'));
    const [first] = sessionEvents(id, 1).slice(-1);
    if (!first) throw new Error('no events');
    const secret = (letter: string) => `ghp_${`${letter}7Kd2`.repeat(8)}`.slice(0, 40);
    const say = (seq: number, text: string, redactions?: number) => {
      return { ...first, id: `${id}#n${seq}`, seq, text, redactions } as StoredEvent;
    };
    store.insertEvents([
      say(0, `First ${secret('a')}`),
      say(1, 'Then ghp_[GH_TOKEN#1]', 1),
      say(2, `Then ${secret('b')}`),
      say(3, 'Then ghp_[GH_TOKEN#2]', 1),
    ]);
    store.upsertSession(blank(id));
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    const texts = store.eventsAfter(id, -1).map((event) => ('text' in event ? event.text : ''));
    const numbers = texts.map((text) => Number(/#(\d+)\]$/.exec(text)?.[1]));
    expect(numbers).toEqual([3, 1, 4, 2]);
    // As many as the session counts, which is where the next event goes on.
    const state = store
      .eventsAfter(id, -1)
      .reduce((sum, event) => sum + (event.redactions ?? 0), 0);
    expect(state).toBe(4);
    store.close();
  });

  it('lets another writer in between its slices, and waits when one is at work', async () => {
    const home = newHome();
    const path = oldStore(home);
    const store = new SqliteStore(path);
    const other = new DatabaseSync(path);
    other.exec('PRAGMA busy_timeout = 0');
    let writes = 0;
    let holding = false;
    const cleaning = clean(store, {
      sliceMs: -1,
      pageEvents: 5,
      pausePollMs: 5,
      yieldToLoop: async () => {
        if (holding) other.exec('COMMIT');
        // Never refused: the pass holds no lock when it yields.
        other.exec("INSERT OR REPLACE INTO meta VALUES ('w', '1')");
        writes += 1;
        holding = writes % 9 === 0;
        if (holding) {
          other.exec("BEGIN IMMEDIATE; INSERT OR REPLACE INTO meta VALUES ('w', '2')");
          setTimeout(() => {
            if (holding) other.exec('COMMIT');
            holding = false;
          }, 5);
        }
      },
    });
    (store as unknown as { db: DatabaseSync }).db.exec('PRAGMA busy_timeout = 0');
    cleaning.start();
    await cleaning.settled();
    if (holding) other.exec('COMMIT');
    holding = false;
    other.close();
    expect(writes).toBeGreaterThan(20);
    expect(store.historyCleaning()).toMatchObject({ phase: 'done', failedSessions: 0 });
    expect(left(contents(path).text)).toEqual([]);
    store.close();
  });

  it('waits while the disk is full, and then cleans every session', async () => {
    const path = oldStore(newHome());
    const store = new SqliteStore(path);
    const { db } = store as unknown as { db: DatabaseSync };
    const rewrite = store.rewriteEvents.bind(store);
    let refused = 0;
    store.rewriteEvents = (id, rows, record) => {
      if (refused < 5) {
        refused += 1;
        // SQLite then answers as on a full disk, and no disk has to be filled for it.
        db.exec('PRAGMA max_page_count = 1');
        db.exec("INSERT INTO meta VALUES ('no room', zeroblob(10000000))");
      }
      db.exec('PRAGMA max_page_count = 1000000');
      rewrite(id, rows, record);
    };
    const cleaning = clean(store, { fullPollMs: 5 });
    cleaning.start();
    await cleaning.settled();
    expect(refused).toBe(5);
    expect(store.historyCleaning()).toMatchObject({ phase: 'done', failedSessions: 0 });
    expect(store.historyCleaning()?.failed ?? []).toEqual([]);
    expect(left(contents(path).text)).toEqual([]);
    store.close();
  });

  it('goes over no session of a store that began empty, because only the rules of today wrote it', async () => {
    const store = new SqliteStore(oldStore(newHome(), []));
    let isPaused = true;
    const first = clean(store, { isPaused: () => isPaused, pausePollMs: 1 });
    first.start();
    // As at the first start of all: the sessions come in while the work still waits.
    const id = IDS[0] ?? '';
    store.insertEvents(sessionEvents(id));
    store.upsertSession(blank(id));
    const read = vi.spyOn(store, 'eventsAfter');
    isPaused = false;
    await first.settled();
    expect(store.historyCleaning()).toMatchObject({ phase: 'done', changedSessions: 0 });
    expect(read).not.toHaveBeenCalled();
    first.leave();
    const second = clean(store);
    second.start();
    await second.settled();
    expect(read).not.toHaveBeenCalled();
    store.close();
  });

  it('goes over a session whose entries stood in the store without it', async () => {
    const store = new SqliteStore(oldStore(newHome(), []));
    const id = IDS[0] ?? '';
    store.insertEvents(sessionEvents(id));
    let isPaused = true;
    const work = clean(store, { isPaused: () => isPaused, pausePollMs: 1 });
    work.start();
    store.upsertSession(blank(id));
    isPaused = false;
    await work.settled();
    expect(left(JSON.stringify(store.eventsAfter(id, -1)))).toEqual([]);
    store.close();
  });

  it('tries again at the next start what failed, and nothing else', async () => {
    const store = new SqliteStore(oldStore(newHome()));
    const rewrite = store.rewriteEvents.bind(store);
    store.rewriteEvents = (id, rows, record) => {
      if (id === IDS[1]) throw new Error('disk I/O error');
      rewrite(id, rows, record);
    };
    const first = clean(store);
    first.start();
    await first.settled();
    expect(store.historyCleaning()).toMatchObject({ phase: 'done', failed: [IDS[1]] });
    store.rewriteEvents = rewrite;
    first.leave();

    const changed: string[] = [];
    const second = clean(store, { onChanged: (id) => changed.push(id) });
    second.start();
    await second.settled();
    expect(changed).toEqual([IDS[1]]);
    expect(store.historyCleaning()).toMatchObject({ phase: 'done', failedSessions: 0 });
    expect(JSON.stringify(store.eventsAfter(IDS[1] ?? '', -1))).not.toContain(TOKEN);
    store.close();
  });

  it('cleans what an older version wrote after the pass, or while it was interrupted', async () => {
    const store = new SqliteStore(oldStore(newHome()));
    const id = IDS[0] ?? '';
    const text = () => JSON.stringify(store.eventsAfter(id, -1));
    const { db } = store as unknown as { db: DatabaseSync };
    /** What 0.9.0 does with a session that goes on: an event as it came, and the row with its time. */
    const older = (seq: number) => {
      const said = { ...sessionEvents(id)[1], id: `${id}#late${seq}`, seq, prompt: `Now ${TOKEN}` };
      store.insertEvents([said as StoredEvent]);
      const at = new Date().toISOString();
      db.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(at, id);
    };
    // Stopped after its first session, which an older version then goes on with.
    let sessions = 0;
    const first: HistoryCleaning = clean(store, {
      onChanged: () => {
        if (++sessions === 1) void first.stop();
      },
    });
    first.start();
    await first.settled();
    first.leave();
    expect(store.historyCleaning()?.phase).toBe('sessions');
    older(9001);
    expect(text()).toContain(TOKEN);
    const checked = new Set<number | undefined>();
    const second = clean(store, {
      sliceMs: -1,
      yieldToLoop: async () => {
        const inSessions = store.historyCleaning()?.phase === 'sessions';
        if (inSessions) checked.add(second.progress()?.checked);
      },
    });
    second.start();
    await second.settled();
    // Also while the one that was written meanwhile is gone over once more.
    expect([...checked]).toEqual([0, 1, 2, 3]);
    expect(text()).not.toContain(TOKEN);
    second.leave();
    // In the same millisecond, as on a fast machine.
    const leftAt = store.historyCleaning()?.ownUntil ?? '';
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(leftAt) });
    older(9002);
    vi.useRealTimers();
    const third = clean(store);
    third.start();
    await third.settled();
    expect(text()).not.toContain(TOKEN);
    expect(text()).toContain(`${id}#late9002`);
    store.close();
  });

  it.each([
    ['read', 'cat .env'],
    ['wrote', 'V=mango-tango-1; echo "CLIENT_ROUTE=$V" >> .env; echo "CLIENT_ROUTE=$V"'],
  ])(
    'withholds what a step printed when a command inside it %s a sensitive file',
    async (_, command) => {
      const id = 'codex:old-step';
      const printed = 'CLIENT_ROUTE=mango-tango-1';
      const base = (n: number) => ({
        id: `${id}#${n}`,
        sessionId: id,
        ts: '2026-08-18T00:00:00.000Z',
        tsSource: 'provider' as const,
        source: { provider: 'codex' as const, channel: 'rollout' as const },
        toolName: 'exec',
      });
      const step = { kind: 'other', summary: 'code cell' };
      const inner = { kind: 'command', command };
      const result = { kind: 'generic', excerpt: printed };
      const list = [
        { ...base(0), kind: 'session.started', cwd: '/repo' },
        { ...base(1), kind: 'tool.called', callId: 'c1', input: step, title: 'Code cell' },
        { ...base(2), kind: 'tool.completed', callId: 'c1', result, isError: false },
        {
          ...base(3),
          kind: 'tool.called',
          callId: 'exec-1',
          parentCallId: 'c1',
          input: inner,
          title: 'Run it',
        },
      ] as unknown as CanonicalEvent[];
      const store = new SqliteStore(oldStore(newHome(), []));
      store.insertEvents(list.map((event, seq) => ({ ...event, seq }) as StoredEvent));
      store.upsertSession({
        id,
        provider: 'codex',
        providerSessionId: 'old-step',
        cwd: '/repo',
        status: 'ended',
        latestSeq: 3,
        counts: {},
      } as never);
      const cleaning = clean(store);
      cleaning.start();
      await cleaning.settled();
      const kept = store.eventsAfter(id, -1);
      store.close();
      expect(kept).toHaveLength(4);
      expect(JSON.stringify(kept)).not.toContain('mango-tango');
    },
  );

  it('keeps the files and the checks of a session, and makes no pass a failure or a failure a pass, whatever it takes out of its commands', async () => {
    const store = new SqliteStore(oldStore(newHome(), []));
    const secrets = new Map<string, string[]>();
    for (let n = 0; n < 60; n++) {
      const id = `claude-code:made-up-${n}`;
      const events: object[] = [{ kind: 'session.started', cwd: '/work/project' }];
      const hidden: string[] = [];
      for (let step = 0; step < 5; step++) {
        // In the fourth of all a build fails and the check behind its `&&` prints a result.
        const { command, output, code, secrets } = madeUpCommand(10 + n * 5 + step);
        const call = { callId: `c${step}`, toolName: 'Bash' };
        const exit = { observation: 'explicit', code };
        hidden.push(...secrets);
        events.push({
          ...call,
          kind: 'tool.called',
          title: 'Do the next step',
          input: { kind: 'command', command },
        });
        events.push(
          code > 0 && step % 2 === 0
            ? { ...call, kind: 'tool.failed', errorExcerpt: output, cause: 'error', exit }
            : {
                ...call,
                kind: 'tool.completed',
                isError: false,
                result: {
                  kind: 'command',
                  exit,
                  outputExcerpt: output,
                  outputChars: output.length,
                  truncated: false,
                },
              },
        );
      }
      store.insertEvents(
        events.map(
          (event, seq) =>
            ({
              ...event,
              seq,
              id: `${id}#${seq}`,
              sessionId: id,
              ts: new Date(Date.UTC(2026, 7, 18, 0, 0, seq)).toISOString(),
              tsSource: 'provider',
              source: { provider: 'claude-code', channel: 'transcript' },
            }) as unknown as StoredEvent,
        ),
      );
      store.upsertSession(blank(id));
      secrets.set(id, hidden);
    }
    const told = (id: string) => {
      const state = createInitialState({
        sessionId: id,
        provider: 'claude-code',
        providerSessionId: id,
        cwd: '/work/project',
      });
      for (const event of store.eventsAfter(id, -1)) applyEvent(state, event);
      return {
        files: Object.values(state.files).map((file) => [file.path, file.changeCount]),
        checks: state.verifications.map(({ check, seq, outcome }) => ({ check, seq, outcome })),
      };
    };
    const ids = [...secrets.keys()];
    const before = ids.map(told);
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    const after = ids.map(told);
    expect(after.map(({ files }) => files)).toEqual(before.map(({ files }) => files));
    // What was taken out may have been all that told of its end, or all that put its end in doubt.
    // Then its result is lost or found.
    const turned = (its: typeof before, others: typeof before) =>
      its.map(({ checks }, index) =>
        checks.map((one, at) => {
          const isKnown = others[index]?.checks[at]?.outcome !== 'unknown';
          return { ...one, outcome: isKnown ? one.outcome : 'unknown' };
        }),
      );
    expect(turned(after, before)).toEqual(turned(before, after));
    expect(before.flatMap(({ files }) => files).length).toBeGreaterThan(100);
    expect(before.flatMap(({ checks }) => checks).length).toBeGreaterThan(100);
    for (const [id, hidden] of secrets) {
      const text = JSON.stringify(store.eventsAfter(id, -1));
      expect(hidden.filter((secret) => text.includes(secret))).toEqual([]);
    }
    store.close();
  });

  it('keeps every event of a person who names the marker, also when an older version marked it', async () => {
    const id = 'claude-code:person';
    const base = {
      sessionId: id,
      ts: '2026-08-18T00:00:00.000Z',
      tsSource: 'provider' as const,
      source: { provider: 'claude-code' as const, channel: 'transcript' as const },
    };
    const question = 'Why does it start with [salidium-explainer]?';
    const own = '[salidium-explainer] is a strange name';
    const work = [
      { ...base, id: `${id}#1`, kind: 'session.started', cwd: '/repo' },
      { ...base, id: `${id}#2`, kind: 'turn.started', turnId: 'a', prompt: question },
      {
        ...base,
        id: `${id}#3`,
        kind: 'agent.message',
        text: 'It marks calls',
        phase: 'commentary',
      },
      { ...base, id: `${id}#4`, kind: 'turn.started', turnId: 'b', prompt: own },
      { ...base, id: `${id}#5`, kind: 'agent.message', text: 'Renamed it', phase: 'commentary' },
    ] as unknown as CanonicalEvent[];
    const store = new SqliteStore(oldStore(newHome(), []));
    store.insertEvents(work.map((event, seq) => ({ ...event, seq }) as StoredEvent));
    store.upsertSession({
      id,
      provider: 'claude-code',
      providerSessionId: 'person',
      cwd: '/repo',
      status: 'ended',
      latestSeq: 4,
      title: question,
      internal: true,
      counts: {},
    } as never);
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    expect(store.eventsAfter(id, -1).map((event) => event.id)).toEqual(work.map((e) => e.id));

    const registry = new SessionRegistry(store);
    const live = 'claude-code:live';
    for (const event of work)
      registry.ingest(live, [{ ...event, id: event.id.replace(id, live), sessionId: live }], {
        cwd: '/repo',
      });
    registry.flushAll();
    expect(JSON.stringify(store.eventsAfter(live, -1))).toContain('Renamed it');
    expect(registry.snapshot(live)?.state).not.toHaveProperty('internal');
    registry.close();
    store.close();
  });

  describe('a session of a person that opens with the marker', () => {
    const WORK = [
      { reply: 'I read forty files and found two bugs' },
      { prompt: 'Now fix the first bug' },
      { reply: 'Fixed the first bug' },
    ];
    type Said = { prompt?: string; reply?: string };
    const opens = (prompt: string): Said[] => [{ prompt }, ...WORK];
    const session = (id: string, folder: string | undefined, said: Said[]): CanonicalEvent[] => {
      let n = 0;
      const base = () => ({
        id: `${id}#${++n}`,
        sessionId: id,
        ts: `2026-08-18T00:00:0${n}.000Z`,
        tsSource: 'provider' as const,
        source: { provider: 'claude-code' as const, channel: 'transcript' as const },
      });
      return [
        ...(folder === undefined ? [] : [{ ...base(), kind: 'session.started', cwd: folder }]),
        ...said.map(({ prompt, reply }) =>
          prompt === undefined
            ? { ...base(), kind: 'agent.message', text: reply, phase: 'commentary' }
            : { ...base(), kind: 'turn.started', turnId: `t${n}`, prompt },
        ),
      ] as unknown as CanonicalEvent[];
    };

    it.each<[string, string | undefined, Said[]]>([
      ['asks about the marker', '/repo', opens('Why does it start with [salidium-explainer]?')],
      ['asks with the marker first', '/repo', opens('[salidium-explainer] is in my list, why?')],
      ['asks after a blank line', '/repo', opens('\n  [salidium-explainer] what is it?')],
      ['names the marker alone', '/repo', opens('[salidium-explainer]')],
      ['pastes the whole prompt to improve it', '/repo', opens(`${PROMPT}\n{"evidence":1}`)],
      ['pastes it in a code block', '/repo', opens(`\`\`\`\n${PROMPT}\n\`\`\``)],
      ['is read from the middle', '/repo', [WORK[0] as Said, ...opens(PROMPT)]],
      ['says something else first', '/repo', [{ prompt: 'Read this' }, ...opens(PROMPT)]],
      ['pastes it twice', '/repo', [...opens(PROMPT), ...opens(PROMPT)]],
      ['works in the home folder of Salidium', '/home/me/.salidium', opens(PROMPT)],
      ['has a folder with a similar name', '/repo/explainer', opens(PROMPT)],
      ['works below the folder of the helpers', '/me/.salidium/explainer/copy', opens(PROMPT)],
      ['has no recorded folder', undefined, opens(PROMPT)],
      ['has an empty folder', '', opens(PROMPT)],
      ['asks a helper folder about other work', FOLDER, opens('What is in this folder?')],
    ])('keeps every event when the person %s', async (_name, folder, said) => {
      const store = new SqliteStore(oldStore(newHome(), []));
      const registry = new SessionRegistry(store);
      const [old, live] = ['claude-code:old', 'claude-code:live'];
      const stored = session(old, folder, said);
      store.insertEvents(stored.map((event, seq) => ({ ...event, seq }) as StoredEvent));
      store.upsertSession({
        id: old,
        provider: 'claude-code',
        providerSessionId: 'old',
        cwd: folder ?? '',
        status: 'ended',
        latestSeq: stored.length - 1,
        title: said.find((item) => item.prompt)?.prompt,
        internal: true,
        counts: {},
      } as never);
      const cleaning = clean(store);
      cleaning.start();
      await cleaning.settled();
      for (const event of session(live, folder, said))
        registry.ingest(live, [event], { cwd: folder ?? '' });
      registry.flushAll();
      for (const id of [old, live]) {
        const kept = store.eventsAfter(id, -1);
        expect(kept.map((event) => event.id)).toEqual(session(id, folder, said).map((e) => e.id));
        expect(JSON.stringify(kept)).toContain('Fixed the first bug');
        registry.get(id);
      }
      // A session in a folder of the person is also in the list, whatever it opens with.
      if (folder && !folder.endsWith('/explainer'))
        expect(registry.listSessions().map((row) => row.id)).toEqual(
          expect.arrayContaining([old, live]),
        );
      registry.close();
      store.close();
    });
  });

  it('keeps the work of a session that began in the folder of the helpers and went on elsewhere', () => {
    const store = new SqliteStore(oldStore(newHome(), []));
    const registry = new SessionRegistry(store);
    const id = 'claude-code:moved';
    const base = (n: number) => ({
      id: `${id}#${n}`,
      sessionId: id,
      ts: `2026-08-18T00:00:0${n}.000Z`,
      tsSource: 'provider' as const,
      source: { provider: 'claude-code' as const, channel: 'transcript' as const },
    });
    const events = [
      { ...base(1), kind: 'session.started', cwd: '/repo' },
      { ...base(2), kind: 'session.started', cwd: FOLDER },
      { ...base(3), kind: 'turn.started', turnId: 't', prompt: PROMPT },
      { ...base(4), kind: 'agent.message', text: 'Fixed the first bug', phase: 'commentary' },
    ] as unknown as CanonicalEvent[];
    for (const event of events) registry.ingest(id, [event], { cwd: '/repo' });
    registry.flushAll();
    expect(store.eventsAfter(id, -1).map((event) => event.id)).toEqual(events.map((e) => e.id));
    expect(registry.listSessions().map((row) => row.id)).toContain(id);
    registry.close();
    store.close();
  });

  it('keeps only times and usage of a session Salidium caused itself', async () => {
    const own = (id: string): CanonicalEvent[] => {
      const base = {
        sessionId: id,
        provider: 'claude-code' as const,
        ts: '2026-08-18T00:00:00.000Z',
        tsSource: 'provider' as const,
        source: { provider: 'claude-code' as const, channel: 'transcript' as const },
      };
      return [
        { ...base, id: `${id}#1`, kind: 'session.started', cwd: FOLDER },
        {
          ...base,
          id: `${id}#2`,
          kind: 'turn.started',
          turnId: 't',
          prompt: `[salidium-explainer] They asked: ${PLAIN}`,
        },
        { ...base, id: `${id}#3`, kind: 'agent.message', text: PLAIN, phase: 'commentary' },
        {
          ...base,
          id: `${id}#4`,
          kind: 'agent.usage',
          messageId: 'm1',
          inputTokens: 5,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
        { ...base, id: `${id}#5`, kind: 'turn.ended', turnId: 't', lastMessage: PLAIN },
      ] as unknown as CanonicalEvent[];
    };
    const home = newHome();
    const path = oldStore(home, []);
    let store = new SqliteStore(path);
    const old = 'claude-code:own-old';
    store.insertEvents(own(old).map((event, seq) => ({ ...event, seq }) as StoredEvent));
    store.upsertSession({
      id: old,
      provider: 'claude-code',
      providerSessionId: 'own-old',
      cwd: FOLDER,
      status: 'ended',
      latestSeq: 4,
      title: `[salidium-explainer] They asked: ${PLAIN}`,
      internal: true,
      counts: {},
    } as never);
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    const registry = new SessionRegistry(store);
    registry.ingest('claude-code:own-new', own('claude-code:own-new'), { cwd: FOLDER });
    registry.flushAll();
    expect(registry.explainerUsage()?.outputTokens).toBe(14);
    registry.close();
    store.close();
    store = new SqliteStore(path);
    expect(contents(path).text.includes(PLAIN)).toBe(false);
    expect(bytes(home).includes(PLAIN)).toBe(false);
    store.close();
  });

  it.each([
    ['<bash-input>docker login -u me -p melon-Jc6628w</bash-input>', 'melon-Jc6628w'],
    ['<bash-input>docker login -u me -p lamp7</bash-input>', 'lamp7'],
    ['Run: docker login -u me -p lamp7 registry.test', 'lamp7'],
  ])('cleans passwords given in stored session titles: %s', async (title, secret) => {
    const id = 'claude-code:title-pw';
    const [first, prompt] = sessionEvents(id, 0);
    const store = new SqliteStore(join(newHome(), 'salidium.db'));
    store.insertEvents([first, prompt].map((event, seq) => ({ ...event, seq }) as StoredEvent));
    store.upsertSession({ ...(blank(id) as object), title } as never);
    const cleaning = clean(store);
    cleaning.start();
    await cleaning.settled();
    expect(store.getSession(id)?.title).not.toContain(secret);
    expect(store.getSession(id)?.title).toMatch(/\[SECRET#\d+\]/);
    store.close();
  });
});
