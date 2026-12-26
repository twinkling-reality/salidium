import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanonicalEvent, StoredEvent, ToolInput } from '@salidium/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger } from '../logging/logger.ts';
import { SqliteStore } from '../storage/sqliteStore.ts';
import { HistoryCleaning } from './historyCleaning.ts';
import { SessionCoordinator } from './sessionCoordinator.ts';

/** One call: its id, its tool, its input. What it prints names it, so a text tells whose it is. */
type Call = [id: string, tool: string, input: ToolInput];
type Step =
  | { call: Call; parent?: string }
  | { ends: Call; unknown?: true; code?: number; failed?: true; stopped?: true; says?: string };

const run = (
  id: string,
  command: string,
  { tool = 'Bash', ...more }: { background?: true; tool?: string; cwd?: string } = {},
): Call => [id, tool, { kind: 'command', command, ...more }];
const other = (id: string, tool: string): Call => [id, tool, { kind: 'other', summary: tool }];
const whole = (call: Call): Step[] => [{ call }, { ends: call }];
const started = (call: Call): Step[] => [{ call }, { ends: call, unknown: true }];

const OUTPUT = '/private/tmp/claude-501/-repo/s1/tasks/b1.output';
const DEV = started(run('dev', 'pnpm dev', { background: true }));
const FETCHES = [
  ...whole(other('bash-output', 'BashOutput')),
  ...whole(other('task-output', 'TaskOutput')),
  ...whole(run('tail', `tail -5 ${OUTPUT}`)),
  ...whole(['grep', 'Grep', { kind: 'search', query: 'KEY', path: OUTPUT }]),
  { call: other('failed-output', 'TaskOutput') },
  { ends: other('failed-output', 'TaskOutput'), failed: true as const },
];
const FETCHED = ['bash-output', 'task-output', 'tail', 'grep', 'failed-output'];

const cell = (id: string) => other(id, 'exec');
const item = (id: string, command: string, more = {}) =>
  run(`exec-${id}`, command, { tool: 'exec_command', ...more });
const asked = (id: string, ...pathArgs: string[]): Call => [
  `exec-${id}`,
  'mcp__files__read_file',
  { kind: 'mcp', server: 'files', tool: 'read_file', pathArgs },
];
/** One of an older version, which is stored as the command that its script names. */
const olderCell = (id: string) => run(id, 'text(await run(pick()))', { tool: 'exec' });

/** `more` is what only the cleaning withholds, which has read the whole session before it begins. */
const SESSIONS: [string, Step[], withheld: string[], more?: string[]][] = [
  [
    'a command in the background',
    [
      ...DEV,
      ...whole(other('before', 'BashOutput')),
      ...started(run('secret', 'ssh web cat .env', { background: true })),
      ...FETCHES,
      ...whole(run('ls', 'ls')),
    ],
    ['secret', ...FETCHED],
  ],
  [
    'a command that went to the background while it ran',
    [...started(run('secret', 'ssh web cat .env')), ...FETCHES],
    ['secret', ...FETCHED],
  ],
  [
    'no such command in the background',
    [...whole(run('secret', 'cat .env')), ...DEV, ...FETCHES],
    ['secret'],
  ],
  [
    'a command in a code cell that the record does not name',
    [
      ...whole(cell('before')),
      { call: cell('around') },
      ...whole(item('ls', 'ls')),
      ...whole(item('secret', 'cat .env')),
      { ends: cell('around') },
      { call: cell('after') },
      ...whole(item('ls2', 'ls')),
      { ends: cell('after') },
    ],
    ['exec-secret', 'around'],
  ],
  [
    'a command in a code cell that a hook names before the record names the cell',
    [
      { call: item('secret', 'cat .env') },
      { call: cell('around') },
      { ends: item('secret', 'cat .env') },
      { ends: cell('around') },
      ...whole(cell('after')),
    ],
    ['exec-secret', 'around'],
  ],
  [
    'a command that ended in the cell after its own',
    [
      ...whole(cell('before')),
      { call: cell('polls') },
      { call: item('secret', 'pnpm build; cat .env'), parent: 'before' },
      { ends: item('secret', 'pnpm build; cat .env') },
      { ends: cell('polls') },
      ...whole(cell('after')),
    ],
    ['exec-secret', 'polls'],
    ['before'],
  ],
  [
    'a tool of another server in a code cell that reads a sensitive file',
    [
      ...whole(cell('before')),
      { call: cell('around') },
      ...whole(asked('page', '/repo/index.html')),
      ...whole(asked('secret', '/repo/.env')),
      { ends: cell('around') },
      ...whole(cell('after')),
    ],
    ['exec-secret', 'around'],
  ],
  [
    'one that failed, and quotes the file',
    [
      { call: cell('around') },
      { call: asked('secret', '/repo/.env') },
      { ends: asked('secret', '/repo/.env'), failed: true },
      { ends: cell('around') },
      ...whole(cell('after')),
    ],
    ['exec-secret', 'around'],
  ],
  [
    'a command in a code cell of an older version, whose script does not tell it',
    [
      { call: olderCell('around') },
      ...whole(item('secret', 'cat .env')),
      { ends: olderCell('around') },
      ...whole(olderCell('after')),
    ],
    ['exec-secret', 'around'],
  ],
  [
    'a command that ended, though nothing is left that tells how',
    [
      { call: run('secret', 'cat .env; make test') },
      {
        ends: run('secret', 'cat .env; make test'),
        says: "make: *** No rule to make target `heron'.  Stop.",
        code: 2,
      },
      ...DEV,
      ...FETCHES,
    ],
    ['secret'],
  ],
  [
    'a command that was stopped, which prints nothing more',
    [
      { call: run('secret', 'cat .env') },
      { ends: run('secret', 'cat .env'), unknown: true, stopped: true },
      ...DEV,
      ...FETCHES,
    ],
    ['secret'],
  ],
];

const WRITES = 'V=mango-Wq8821k; echo "A=$V" >> .env; echo "$V is set"';
const SAYS_VALUE = 'mango-Wq8821k is set';
SESSIONS.push(
  [
    'a command in a code cell that wrote a sensitive file',
    [
      { call: cell('around') },
      { call: item('write', WRITES), parent: 'around' },
      { ends: item('write', WRITES) },
      { ends: cell('around') },
      ...whole(cell('after')),
    ],
    ['around'],
  ],
  [
    'a command that said what it wrote and went to the background, which hides no other output',
    [
      { call: run('dev', `${WRITES}; npm run dev`) },
      { ends: run('dev', `${WRITES}; npm run dev`), unknown: true, says: SAYS_VALUE },
      ...FETCHES,
    ],
    [],
  ],
);

/** Each says `config`, which holds a secret in one folder and none in the other. */
const [AWS, SHOP] = [{ cwd: '/Users/ada/.aws' }, { cwd: '/Users/ada/shop' }];
SESSIONS.push(
  [
    'a command in the background whose folder makes its file sensitive',
    [...started(run('secret', 'tail -f config', { background: true, ...AWS })), ...FETCHES],
    ['secret', ...FETCHED],
  ],
  [
    'one of which nothing tells yet that it runs',
    [{ call: run('secret', 'tail -f config', { background: true, ...AWS }) }, ...FETCHES],
    FETCHED,
  ],
  [
    'one of the same words in a folder of a project',
    [...started(run('open', 'tail -f config', { background: true, ...SHOP })), ...FETCHES],
    [],
  ],
  [
    'a command in a code cell whose folder makes its file sensitive',
    [
      { call: cell('before') },
      ...whole(item('open', 'cat config', SHOP)),
      { ends: cell('before') },
      { call: cell('around') },
      ...whole(item('secret', 'cat config', AWS)),
      { ends: cell('around') },
    ],
    ['exec-secret', 'around'],
  ],
);

const ID = 'claude-code:steps';
function eventsOf(steps: Step[]): CanonicalEvent[] {
  let n = 0;
  const base = (callId: string, toolName: string) => ({
    id: `${ID}#${n}`,
    sessionId: ID,
    ts: new Date(Date.UTC(2026, 7, 18, 0, 0, n++)).toISOString(),
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    callId,
    toolName,
  });
  return steps.map((step) => {
    const [id, tool, input] = 'call' in step ? step.call : step.ends;
    if ('call' in step) {
      const parent = step.parent ? { parentCallId: step.parent } : {};
      return { ...base(id, tool), kind: 'tool.called', input, title: tool, ...parent };
    }
    const text = `${step.says ?? ''}\nprinted by ${id}.`.trimStart();
    if (step.failed)
      return { ...base(id, tool), kind: 'tool.failed', errorExcerpt: text, cause: 'error' };
    const exit = step.code
      ? { observation: 'explicit', code: step.code }
      : { observation: step.unknown ? 'unknown' : 'inferred-success' };
    const printed = { outputExcerpt: text, outputChars: 9, truncated: false };
    const result =
      input.kind === 'command'
        ? { kind: 'command', exit, ...printed, interrupted: step.stopped }
        : { kind: 'generic', excerpt: text };
    return { ...base(id, tool), kind: 'tool.completed', result, isError: false };
  }) as CanonicalEvent[];
}

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
function newStore(): SqliteStore {
  const home = mkdtempSync(join(tmpdir(), 'salidium-steps-'));
  homes.push(home);
  return new SqliteStore(join(home, 'salidium.db'));
}

/** Which calls left their text in the store, and which did not. */
function withheldIn(store: SqliteStore, steps: Step[]): string[] {
  const text = JSON.stringify(store.eventsAfter(ID, -1));
  store.close();
  return steps
    .flatMap((step) => ('ends' in step ? [step.ends[0]] : []))
    .filter((id) => !text.includes(`printed by ${id}.`));
}

function read(steps: Step[], loadedAgain: boolean): string[] {
  const store = newStore();
  const load = () =>
    SessionCoordinator.load({
      sessionId: ID,
      provider: 'claude-code',
      providerSessionId: 'steps',
      cwd: '/repo',
      store,
      listener: { onEvents: () => {}, onSummary: () => {} },
    });
  let session = load();
  for (const event of eventsOf(steps)) {
    session.ingest([event]);
    if (!loadedAgain) continue;
    session.close();
    session = load();
  }
  session.close();
  return withheldIn(store, steps);
}

async function clean(steps: Step[], stopped: boolean): Promise<string[]> {
  const store = newStore();
  store.insertEvents(eventsOf(steps).map((event, seq) => ({ ...event, seq }) as StoredEvent));
  store.upsertSession({
    id: ID,
    provider: 'claude-code',
    providerSessionId: 'steps',
    cwd: '/repo',
    status: 'ended',
    latestSeq: steps.length - 1,
    counts: {},
  } as never);
  for (let runs = 0; store.historyCleaning()?.phase !== 'done' && runs < 200; runs++) {
    let slices = 0;
    const cleaning = new HistoryCleaning({
      store,
      log: createLogger({ level: 'silent' } as never),
      isPaused: () => false,
      isQuiet: () => true,
      release: () => true,
      ...(stopped ? { sliceMs: -1 } : {}),
      yieldToLoop: async () => {
        slices += 1;
        // A command and its result are written together, which takes more than the shortest run.
        if (stopped && slices === 6 + (runs % 8)) void cleaning.stop();
      },
    });
    cleaning.start();
    await cleaning.settled();
  }
  expect(store.historyCleaning()?.phase).toBe('done');
  return withheldIn(store, steps);
}

describe('a step that prints what a command printed that reads a sensitive file', () => {
  it.each(SESSIONS)('is withheld, and no other: %s', (_, steps, withheld) => {
    expect(read(steps, false)).toEqual(withheld);
    expect(read(steps, true)).toEqual(withheld);
  });

  it.each(SESSIONS)('is withheld by the cleaning, and no other: %s', async (...session) => {
    const [, steps, withheld, more = []] = session;
    expect((await clean(steps, false)).sort()).toEqual([...withheld, ...more].sort());
    expect((await clean(steps, true)).sort()).toEqual([...withheld, ...more].sort());
  });
});
