import { applyEvent, createInitialState, projectSession } from '@salidium/core';
import { type CanonicalEvent, makeSessionId, type StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from './claudeCodeAdapter.ts';
import { parseClaudeCodeHookPayload } from './hookPayloads.ts';

const PID = '11111111-2222-4333-8444-555555555555';
const SID = makeSessionId('claude-code', PID);

let clock = 0;
/** A record as Claude Code writes it, five seconds after the one before. */
function rec(extra: Record<string, unknown>): string {
  clock += 5;
  const timestamp = new Date(Date.parse('2026-08-16T10:00:00.000Z') + clock * 1000).toISOString();
  return JSON.stringify({
    cwd: '/repo/app',
    sessionId: PID,
    version: '2.1.300',
    uuid: `u${clock}`,
    timestamp,
    ...extra,
  });
}
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  rec({ type: 'user', message: { role: 'user', content }, ...extra });
const agent = (content: unknown[], extra: Record<string, unknown> = {}, stop = 'tool_use') =>
  rec({
    type: 'assistant',
    message: {
      id: `m${clock}`,
      model: 'claude-opus-5',
      role: 'assistant',
      content,
      stop_reason: stop,
    },
    ...extra,
  });
const said = (text: string) => agent([{ type: 'text', text }], {}, 'end_turn');
const call = (id: string, name: string, input: unknown) =>
  agent([{ type: 'tool_use', id, name, input }]);
const result = (id: string, content: string, toolUseResult: unknown) =>
  user([{ type: 'tool_result', tool_use_id: id, content }], { toolUseResult });

function parse(lines: string[], agentId?: string): CanonicalEvent[] {
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: SID,
    providerSessionId: PID,
    path: '/tmp/x.jsonl',
    observedAt: '2026-08-16T12:00:00.000Z',
    ...(agentId ? { agentId } : {}),
  });
  return lines.flatMap((line, i) => parser.parseRecord(line, i));
}
function reduce(events: CanonicalEvent[]) {
  const state = createInitialState({
    sessionId: SID,
    provider: 'claude-code',
    providerSessionId: PID,
  });
  const seen = new Set<string>();
  events
    .filter((e) => !seen.has(e.id) && seen.add(e.id))
    .forEach((e, seq) => {
      applyEvent(state, { ...e, seq } as StoredEvent);
    });
  return state;
}
const prompts = (events: CanonicalEvent[]) =>
  events.flatMap((e) => (e.kind === 'turn.started' ? [e.prompt] : []));
const P1 = { promptId: 'p1' };

const NOTICE = (callId: string, status: string, summary: string, more = '') =>
  `<task-notification>\n<task-id>task1</task-id>\n<tool-use-id>${callId}</tool-use-id>\n<output-file>/tmp/task1.output</output-file>\n<status>${status}</status>\n<summary>${summary}</summary>${more}\n</task-notification>`;

describe('the notices of a helper', () => {
  const ends = (callId: string) =>
    user(NOTICE(callId, 'completed', 'Agent "Build it" finished', '\n<result>Built.</result>'));
  const launched = [
    user('build it', P1),
    call('c1', 'Agent', { description: 'Build it', prompt: 'Build it' }),
    result('c1', 'ok', { status: 'async_launched', agentId: 'task1' }),
  ];
  const sends = (id: string, answer: object) => [
    call(id, 'SendMessage', { to: 'task1', message: 'Test it too' }),
    result(id, 'ok', { success: true, ...answer }),
  ];
  const resumes = (id: string) => sends(id, { resumedAgentId: 'task1' });
  const told = (lines: string[]) =>
    parse(lines).flatMap((e) =>
      'subagentId' in e ? [[e.id.replace(`${SID}#subagent:task1:`, ''), e.turnId]] : [],
    );
  const uuid = (line = '') => (JSON.parse(line) as { uuid: string }).uuid;

  it('are ends of their own, and the first is named as older versions did', () => {
    // The last one names the call before, because a message was waiting for the helper.
    // It can also report twice under its first call, when a hook sent it back to work.
    const [first, again, second, third] = [ends('c1'), ends('c1'), ends('c2'), ends('c2')];
    const next = [user('and test it', { promptId: 'p2' }), ...resumes('c2')];
    expect(told([...launched, first, again, ...next, second, third])).toEqual([
      ['end', 'p1'],
      [`end:${uuid(again)}`, 'p1'],
      ['start:c2', 'p2'],
      [`end:${uuid(second)}`, 'p2'],
      [`end:${uuid(third)}`, 'p2'],
    ]);
  });

  it('are named by their lines in a record without other names', () => {
    const nameless = (line: string) => JSON.stringify({ ...JSON.parse(line), uuid: undefined });
    const lines = [...launched, nameless(ends('c1')), ...resumes('c2'), nameless(ends('c2'))];
    expect(told(lines).map(([id]) => id)).toEqual(['end', 'start:c2', 'end:6']);
  });

  it('tell nothing of one that this session did not start', () => {
    expect(told([user('build it', P1), ends('c9')])).toEqual([]);
  });

  it('do not follow a message to one that still works', () => {
    expect(told([...launched, ...sends('c2', { message: 'Message queued' })])).toEqual([]);
  });

  it('bring the report as it was written', () => {
    const report = '\n<result>`a &lt; b &amp;&amp; c &gt; d`, not &amp;lt;</result>';
    const line = user(NOTICE('c1', 'completed', 'Agent "Build it" finished', report));
    const end = parse([...launched, line]).at(-1);
    expect(end).toMatchObject({ lastMessage: '`a < b && c > d`, not &lt;' });
  });
});

describe('what the person asked', () => {
  it('is every request of a transcript that writes no prompt ids', () => {
    const lines = [user('add dark mode'), said('Done.'), user('now the header'), said('Done too.')];
    const { turns } = reduce(parse(lines));
    expect(turns.map((t) => [t.prompt, t.lastMessage])).toEqual([
      ['add dark mode', 'Done.'],
      ['now the header', 'Done too.'],
    ]);
  });

  it('has a turn of its own when only the one before it names a prompt', () => {
    const { turns } = reduce(
      parse([user('add dark mode', P1), said('Done.'), user('now the header'), said('Done too.')]),
    );
    expect(turns.map((t) => [t.prompt, t.lastMessage])).toEqual([
      ['add dark mode', 'Done.'],
      ['now the header', 'Done too.'],
    ]);
  });

  it('includes what follows a slash command', () => {
    const typed = (name: string, args: string) =>
      `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>\n<command-args>${args}</command-args>`;
    expect(
      prompts(parse([user(typed('review', 'only the header'), P1), user(typed('compact', ''))])),
    ).toEqual(['/review only the header', '/compact']);
  });

  it('includes a message sent while the agent works, in the turn it was added to', () => {
    const queued = (attachment: Record<string, unknown>) =>
      rec({ type: 'attachment', attachment: { type: 'queued_command', ...attachment } });
    const events = parse([
      user('add dark mode', P1),
      queued({ prompt: 'leave the settings page alone', commandMode: 'prompt' }),
      queued({ prompt: [{ type: 'text', text: 'and only the header' }] }),
      queued({ prompt: 'a hint of the program', isMeta: true }),
    ]);
    const state = reduce(events);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]?.added?.map((a) => a.text)).toEqual([
      'leave the settings page alone',
      'and only the header',
    ]);
  });

  it('is not a notice of the program or a command typed after an exclamation mark', () => {
    const lines = [
      user('add dark mode', P1),
      user(NOTICE('t9', 'completed', 'Background command "x" completed (exit code 0)')),
      user('[SYSTEM NOTIFICATION - NOT USER INPUT]\nA task ended.', { promptId: 'p2' }),
      user('A task ended.', { origin: { kind: 'task-notification' } }),
      user('<bash-input>git status</bash-input>'),
      user('<bash-stdout>clean</bash-stdout><bash-stderr></bash-stderr>'),
    ];
    expect(prompts(parse(lines))).toEqual(['add dark mode']);
    for (const prompt of ['<task-notification>\n<task-id>a</task-id>', 'why?'])
      expect(
        parseClaudeCodeHookPayload(
          { session_id: PID, hook_event_name: 'UserPromptSubmit', prompt, prompt_id: 'p3' },
          { receivedAt: '2026-08-16T10:00:00.000Z' },
        ).map((event) => event.kind),
      ).toEqual([prompt === 'why?' ? 'turn.started' : 'session.updated']);
  });

  it('is a text about such a notice when a person wrote it', () => {
    const text = '<task-notification> is shown as my request, why?';
    expect(prompts(parse([user(text, { ...P1, origin: { kind: 'human' } })]))).toEqual([text]);
  });

  it('stays the request while the agent goes on after a notice', () => {
    const state = reduce(
      parse([
        user('add dark mode', P1),
        said('Started the build.'),
        user(NOTICE('t9', 'completed', 'Background command "x" completed'), { promptId: 'p2' }),
        call('t10', 'Bash', { command: 'ls' }),
      ]),
    );
    expect(projectSession(state, Date.parse('2026-08-16T10:01:00.000Z')).report.ask?.text).toBe(
      'add dark mode',
    );
  });
});

describe('the last use of a session', () => {
  const asked = () => user('add dark mode', P1);
  it.each([
    ['a command typed after an exclamation mark', () => user('<bash-input>ls</bash-input>')],
    ['what a slash command printed', () => user('<local-command-stdout>x</local-command-stdout>')],
    ['a notice', () => user(NOTICE('t9', 'completed', 'Background command "x" completed'))],
    [
      'a slash command',
      () => rec({ type: 'system', subtype: 'local_command', content: '<command-name>/usage' }),
    ],
    ['a queued message', () => rec({ type: 'queue-operation', operation: 'enqueue' })],
    [
      'a notice that reached the agent at work',
      () =>
        rec({
          type: 'attachment',
          attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: 'Over.' },
        }),
    ],
  ])('is the time of %s', (_what, used) => {
    const lines = [asked(), said('Done.'), used()];
    const at = JSON.parse(lines[2] ?? '').timestamp;
    const state = reduce(parse(lines));
    expect(state.lastEventAt).toBe(at);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]?.outcome).toBe('completed');
    // The same after a restart, which begins a new reader in the middle of the file.
    const later = parse(lines.slice(2)).filter((event) => event.kind === 'session.updated');
    if (JSON.parse(lines[2] ?? '').type !== 'queue-operation') expect(later).toHaveLength(1);
  });

  it('is not the time of what the program writes for itself', () => {
    const lines = [
      asked(),
      said('Done.'),
      user('a hint of the program', { isMeta: true }),
      rec({ type: 'queue-operation', operation: 'dequeue' }),
      rec({ type: 'last-prompt', lastPrompt: 'add dark mode' }),
    ];
    expect(reduce(parse(lines)).lastEventAt).toBe(JSON.parse(lines[1] ?? '').timestamp);
  });

  it('is the time at which a hook hands a notice to the agent', () => {
    const receivedAt = '2026-08-17T10:00:00.000Z';
    const prompt = NOTICE('t9', 'completed', 'Background command "x" completed');
    const events = parseClaudeCodeHookPayload(
      { session_id: PID, hook_event_name: 'UserPromptSubmit', prompt, prompt_id: 'p3' },
      { receivedAt },
    );
    const state = reduce([...parse([asked()]), ...events]);
    expect(state.lastEventAt).toBe(receivedAt);
    expect(state.turns).toHaveLength(1);
  });
});

it('finds the call that a permission is asked for by its input when another has the same words', () => {
  const hook = (hook_event_name: string, command: string, more: object = {}) =>
    parseClaudeCodeHookPayload(
      {
        session_id: PID,
        prompt_id: 'p1',
        hook_event_name,
        tool_name: 'Bash',
        tool_input: { command, description: 'Run the tests' },
        ...more,
      },
      { receivedAt: '2026-08-16T10:00:00.000Z' },
    );
  const state = reduce([
    ...hook('PreToolUse', 'npm test', { tool_use_id: 'a' }),
    ...hook('PreToolUse', 'sudo npm test', { tool_use_id: 'b' }),
    ...hook('PermissionRequest', 'sudo npm test'),
  ]);
  expect(state.waits).toMatchObject([{ summary: 'Run the tests', callId: 'b' }]);
});

describe('work that ends after its call came back', () => {
  const started = (id: string, command: string) => [
    call(id, 'Bash', { command, run_in_background: true }),
    result(id, 'Command running in background with ID: task1', {
      stdout: '',
      stderr: '',
      backgroundTaskId: 'task1',
    }),
  ];

  it.each([
    ['completed', 'Background command "exit code 3" completed (exit code 0)', 'pass', 0],
    ['failed', 'Background command "Run tests" failed with exit code 1', 'fail', 1],
  ] as const)('a test run that %s has its result', (status, summary, outcome, code) => {
    const state = reduce(
      parse([
        user('test it', P1),
        ...started('t1', 'pnpm vitest run'),
        said('It runs.'),
        user(NOTICE('t1', status, summary), { promptId: 'p2' }),
      ]),
    );
    expect(state.verifications).toHaveLength(1);
    expect(state.verifications[0]).toMatchObject({
      outcome,
      exit: { code, observation: 'explicit' },
    });
    expect(state.verifications[0]?.caveats).not.toContain('background');
  });

  it.each([
    ['killed', 'Background command "Run tests" was stopped'],
    ['completed', 'Background command "Run tests" completed'],
  ])('a test run that was %s without an exit code stays open', (status, summary) => {
    const state = reduce(
      parse([
        user('test it', P1),
        ...started('t1', 'pnpm vitest run'),
        user(NOTICE('t1', status, summary)),
      ]),
    );
    expect(state.verifications[0]).toMatchObject({ outcome: 'unknown' });
  });

  it('a notice that reaches the working agent counts as well', () => {
    const state = reduce(
      parse([
        user('test it', P1),
        ...started('t1', 'pnpm vitest run'),
        rec({
          type: 'attachment',
          attachment: {
            type: 'queued_command',
            commandMode: 'task-notification',
            prompt: NOTICE('t1', 'completed', 'Background command "x" completed (exit code 0)'),
          },
        }),
      ]),
    );
    expect(state.verifications[0]).toMatchObject({ outcome: 'pass' });
    expect(state.turns[0]?.added).toBeUndefined();
  });

  it.each([
    ['nothing', ''],
    ['a part of its output', '✓ a.test.ts (3 tests)\n'],
  ])(
    'a test run of a helper that went on after its time limit with %s waits for its end',
    (_, shown) => {
      // The record of a helper agent holds the text only.
      const moved = `${shown}Command did not complete within its 120s timeout and was moved to the background (ID: task1). Output is being written to: /tmp/task1.output. If it exits while you are still working you will be notified.`;
      const lines = [
        user('test it', P1),
        call('t1', 'Bash', { command: 'pnpm vitest run' }),
        user([{ type: 'tool_result', tool_use_id: 't1', content: moved }]),
      ];
      const open = reduce(parse(lines, 'abc'));
      expect(open.verifications[0]).toMatchObject({ outcome: 'unknown' });
      expect(open.verifications[0]?.caveats).toContain('background');
      expect(open.verifications[0]?.caveats).not.toContain('not-finished');
      const over = rec({
        type: 'attachment',
        attachment: {
          type: 'queued_command',
          commandMode: 'task-notification',
          prompt: NOTICE('t1', 'failed', 'Background command "x" failed with exit code 1'),
        },
      });
      const ended = reduce(parse([...lines, over], 'abc'));
      expect(ended.verifications[0]).toMatchObject({ outcome: 'fail', exit: { code: 1 } });
    },
  );

  const FAILED = ' ❯ a.test.ts (12 tests | 2 failed)\n\n      Tests  2 failed | 10 passed (12)\n';
  const PASSED = ' ✓ a.test.ts (12 tests)\n\n      Tests  12 passed (12)\n';

  it.each<[string, string, number, string[]]>([
    ['npx vitest run; npx tsc --noEmit', FAILED, 0, ['vitest fail', 'tsc pass']],
    ['npm test', FAILED, 0, ['vitest fail']],
    // Below its numbers the first may have said why it failed, and that part is in no record.
    ['npx vitest run && npx tsc --noEmit', PASSED, 1, ['vitest unknown', 'tsc unknown']],
    // Only one of the two was seen.
    [
      'npx vitest run a; npx vitest run b; echo done',
      PASSED,
      0,
      ['vitest unknown', 'vitest unknown'],
    ],
    ['npx vitest run', PASSED, 0, ['vitest pass']],
  ])(
    'what %s printed before it went on is kept beside its end',
    (command, printed, code, checks) => {
      const lines = (helper: boolean) => {
        const moved = `${printed}Command did not complete within its 120s timeout and was moved to the background (ID: task1). Output is being written to: /tmp/task1.output. If it exits while you are still working you will be notified.`;
        const words = `Background command "${command}" ${code ? 'failed with exit code 1' : 'completed (exit code 0)'}`;
        return [
          user('test it', P1),
          call('t1', 'Bash', { command }),
          helper
            ? user([{ type: 'tool_result', tool_use_id: 't1', content: moved }])
            : result('t1', moved, { stdout: printed, stderr: '', backgroundTaskId: 'task1' }),
          user(NOTICE('t1', code ? 'failed' : 'completed', words)),
        ];
      };
      for (const agentId of ['abc', undefined]) {
        const events = parse(lines(agentId !== undefined), agentId);
        const { verifications } = reduce(events);
        expect(verifications.map((run) => `${run.runner} ${run.outcome}`)).toEqual(checks);
        // The notice repeats the command, also a text that it writes into a sensitive file.
        expect(JSON.stringify(events.slice(-1))).not.toMatch(/npx|npm|moved to the background/);
      }
    },
  );

  it('a test run that only prints the words about a time limit has its result', () => {
    const stdout =
      'Command did not complete within its 120s timeout and was moved to the background (ID: x). Output is being written to: /tmp/x.output.\n✓ a.test.ts (3 tests)';
    const state = reduce(
      parse([
        user('test it', P1),
        call('t1', 'Bash', { command: 'pnpm vitest run' }),
        result('t1', stdout, { stdout, stderr: '', interrupted: false }),
      ]),
    );
    expect(state.verifications[0]).toMatchObject({ outcome: 'pass' });
  });

  it('a background agent ends with its report', () => {
    const events = parse([
      user('look around', P1),
      call('t1', 'Agent', { description: 'Look', run_in_background: true }),
      result('t1', 'Async agent launched', { status: 'async_launched', agentId: 'task1' }),
      user(NOTICE('t1', 'completed', 'Agent "Look" completed', '\n<result>Found two.</result>')),
    ]);
    expect(reduce(events).subagents.task1).toMatchObject({
      endedAt: events.at(-1)?.ts,
      lastMessage: 'Found two.',
    });
  });
});

describe('how a turn ended', () => {
  it('is a failure when the provider refused to go on', () => {
    const state = reduce(
      parse([
        user('add dark mode', P1),
        agent(
          [{ type: 'text', text: 'You have reached your usage limit.' }],
          {
            isApiErrorMessage: true,
            message: {
              model: '<synthetic>',
              content: [{ type: 'text', text: 'You have reached your usage limit.' }],
            },
          },
          'stop_sequence',
        ),
      ]),
    );
    expect(state.turns[0]).toMatchObject({
      outcome: 'failed',
      error: 'You have reached your usage limit.',
    });
    expect(state.model).toBeUndefined();
    expect(state.claims).toEqual([]);
  });

  it('does not come from a helper agent that was stopped', () => {
    const stop = '[Request interrupted by user]';
    expect(parse([user(stop, P1)], 'abc').some((e) => e.kind === 'turn.ended')).toBe(false);
    expect(parse([user('go', P1), user(stop)]).at(-1)).toMatchObject({ outcome: 'interrupted' });
  });

  it('is no stop when a person asks with the words of one', () => {
    const words = '[Request interrupted by user]';
    const asked = user(words, { ...P1, origin: { kind: 'human' } });
    const { turns } = reduce(parse([asked, user('Go on', { promptId: 'p2' })]));
    expect(turns.map(({ prompt }) => prompt)).toEqual([words, 'Go on']);
  });

  it('is told each time the person stops the same turn', () => {
    const stop = () => user('[Request interrupted by user for tool use]');
    const [first, second] = [stop(), stop()];
    const ends = parse([user('go', P1), first, second]).filter((e) => e.kind === 'turn.ended');
    const { uuid } = JSON.parse(second) as { uuid: string };
    // Older versions knew the first one by this id.
    const id = `${SID}#turn:p1:end`;
    expect(ends.map((e) => e.id)).toEqual([id, `${id}:${uuid}`]);
  });
});

describe('what a session is called and runs on', () => {
  it('is the name the person gave, not a generated one that comes later', () => {
    const title = (type: string, words: Record<string, unknown>) =>
      JSON.stringify({ type, sessionId: PID, ...words });
    const lines = [
      user('fix the login page', P1),
      title('custom-title', { customTitle: 'Login rework' }),
      rec({ type: 'ai-title', aiTitle: 'Fixing a page' }),
    ];
    expect(reduce(parse(lines)).title).toBe('Login rework');
    expect(parse(lines).filter((e) => e.kind === 'ingest.warning')).toEqual([]);
  });

  it('is the model used last, also after a visit to another', () => {
    const on = (model: string) =>
      agent([{ type: 'text', text: 'Hm.' }], { message: { model, content: [] } });
    const state = reduce(parse([user('go', P1), on('opus'), on('sonnet'), on('opus')]));
    expect(state.model).toBe('opus');
  });
});

describe('the lines of a written file', () => {
  const write = (id: string, content: string, written: Record<string, unknown>) => [
    call(id, 'Write', { file_path: '/repo/app/a.ts', content }),
    result(id, 'ok', { filePath: '/repo/app/a.ts', content, ...written }),
  ];
  const counts = (lines: string[]) =>
    parse(lines).flatMap((e) =>
      e.kind === 'tool.completed' && e.result.kind === 'fileChanges'
        ? e.result.changes.map((c) => [c.change, c.linesAdded, c.linesRemoved])
        : [],
    );

  it('are counted as Git counts them', () => {
    const created = { type: 'create', structuredPatch: [], originalFile: null };
    expect(counts(write('t1', 'a\nb\nc\n', created))).toEqual([['add', 3, 0]]);
    expect(counts(write('t1', 'a\nb\nc', created))).toEqual([['add', 3, 0]]);
  });

  it('are none when it was written again as it was', () => {
    const same = 'a\n'.repeat(200);
    for (const written of [
      { type: 'update', structuredPatch: [], originalFile: same },
      { type: 'update', structuredPatch: [] },
      { type: 'update', originalFile: same },
    ])
      expect(counts(write('t1', same, written))).toEqual([['update', 0, 0]]);
  });
});
