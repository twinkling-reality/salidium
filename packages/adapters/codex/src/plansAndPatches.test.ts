import { applyEvent, createInitialState, SUPPRESSED } from '@salidium/core';
import { type CanonicalEvent, makeSessionId, type StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from './codexAdapter.ts';
import { parseCodexHookPayload } from './hookPayloads.ts';
import { asStored } from './testing/asStored.ts';
import { extractCodeCellPlanUpdates } from './toolMapping.ts';

const THREAD = '01a00001-0000-7000-8000-000000000009';
const SID = makeSessionId('codex', THREAD);
type Rec = [type: string, payload: Record<string, unknown>];

function parse(records: Rec[], version = '0.140.0'): CanonicalEvent[] {
  const parser = codexAdapter.createRecordParser({
    sessionId: SID,
    providerSessionId: THREAD,
    path: '/tmp/rollout.jsonl',
    observedAt: '2026-08-19T00:00:00.000Z',
  });
  const all: Rec[] = [
    ['session_meta', { id: THREAD, cwd: '/repo', cli_version: version }],
    ['event_msg', { type: 'task_started', turn_id: 'turn1' }],
    ...records,
  ];
  return all.flatMap(([type, payload], i) =>
    parser.parseRecord(
      JSON.stringify({
        type,
        payload,
        timestamp: `2026-08-19T15:00:${String(i).padStart(2, '0')}.000Z`,
      }),
      i,
    ),
  );
}
function reduce(events: CanonicalEvent[]) {
  const state = createInitialState({
    sessionId: SID,
    provider: 'codex',
    providerSessionId: THREAD,
  });
  events.forEach((e, seq) => {
    applyEvent(state, { ...e, seq } as StoredEvent);
  });
  return state;
}
const custom = (id: string, name: string, input: string): Rec => [
  'response_item',
  { type: 'custom_tool_call', call_id: id, name, input },
];
const output = (id: string, text: string): Rec => [
  'response_item',
  { type: 'custom_tool_call_output', call_id: id, output: text },
];
const PLAN = 'tools.update_plan({plan:[{step:"make the tests pass",status:"completed"}]})';
const DONE = 'Script completed\nWall time 0.1 seconds\nOutput:\n';

describe('a plan that a script sets', () => {
  it.each([
    `await ${PLAN};`,
    PLAN,
    `const r = await ${PLAN};`,
    `text(await ${PLAN});`,
    `const [a, b] = await Promise.all([tools.exec_command({cmd:"ls"}), ${PLAN}]);`,
    `if (a) { text("x"); }\nawait ${PLAN};`,
    `// if the tests pass\nawait ${PLAN};`,
  ])('counts when nothing can skip it: %s', (script) => {
    expect(extractCodeCellPlanUpdates(script)).toHaveLength(1);
  });

  it.each([
    `if (r.exit_code === 0) { await ${PLAN}; }`,
    `if (ok) await ${PLAN};`,
    `if (ok)\n  await ${PLAN};`,
    `if (a) { text("x"); } else await ${PLAN};`,
    `ok && await ${PLAN};`,
    `ok ? await ${PLAN} : 0;`,
    `const later = () => ${PLAN};`,
    `async function later() { await ${PLAN}; }`,
    `try { await ${PLAN}; } catch {}`,
    `if (failed) { exit(); }\nawait ${PLAN};`,
    `if (failed) return;\nawait ${PLAN};`,
  ])('does not count when something can: %s', (script) => {
    expect(extractCodeCellPlanUpdates(script)).toEqual([]);
  });

  it.each(['0.140.0', '0.158.0'])('counts once the script has run to its end (%s)', (version) => {
    const plan = (records: Rec[]) => reduce(parse(records, version)).plan.items;
    const cell = custom('c1', 'exec', `await tools.exec_command({cmd:"ls"}); await ${PLAN};`);
    expect(plan([cell])).toEqual([]);
    expect(plan([cell, output('c1', 'Script failed\nError: no such tool')])).toEqual([]);
    expect(plan([cell, output('c1', DONE)])).toHaveLength(1);
  });

  it('counts when a script that yielded comes to its end, and not before', () => {
    const cell = custom('c1', 'exec', `await tools.exec_command({cmd:"ls"}); await ${PLAN};`);
    const wait = (id: string, text: string): Rec[] => [
      [
        'response_item',
        { type: 'function_call', call_id: id, name: 'wait', arguments: '{"cell_id":"7"}' },
      ],
      ['response_item', { type: 'function_call_output', call_id: id, output: text }],
    ];
    const RUNNING = 'Script running with cell ID 7\n';
    const plan = (records: Rec[]) => reduce(parse(records, '0.158.0')).plan.items;
    const yielded = [cell, output('c1', RUNNING), ...wait('w1', RUNNING)];
    expect(plan(yielded)).toEqual([]);
    expect(plan([...yielded, ...wait('w2', DONE)])).toHaveLength(1);
    expect(plan([...yielded, ...wait('w2', 'Script failed\nError: x')])).toEqual([]);
  });

  it('keeps a step whose state nobody can read as an open one', () => {
    const script = `await tools.update_plan({plan:[{step:"a",status:"completed"},{step:"b",status:passed ? "completed" : "pending"}]});`;
    expect(extractCodeCellPlanUpdates(script)[0]?.items.map((i) => i.status)).toEqual([
      'completed',
      'pending',
    ]);
  });
});

describe('a patch', () => {
  const PATCH = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch';

  it.each([
    'apply_patch verification failed: Failed to find expected lines in src/a.ts',
    'Failed to parse apply_patch input: missing end',
    JSON.stringify({ output: 'apply_patch verification failed: x', metadata: { exit_code: 1 } }),
  ])('that Codex refused has failed: %s', (text) => {
    const state = reduce(parse([custom('p1', 'apply_patch', PATCH), output('p1', text)]));
    expect(state.activities.p1).toMatchObject({ status: 'failed', isError: true });
    expect(state.files).toEqual({});
  });

  it('that Codex refused at a sensitive file leaves no line of it, and keeps the reason elsewhere', () => {
    const patch =
      '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Update File: .env\n@@\n-MANGO\n*** End Patch';
    const refused = (text: string) =>
      parse([custom('p1', 'apply_patch', patch), output('p1', text)]).flatMap((event) =>
        event.kind === 'tool.failed' ? [event.errorExcerpt] : [],
      );
    const failed = 'apply_patch verification failed: ';
    const hidden = ['[contents suppressed: sensitive file or credential dump]'];
    expect(refused(`${failed}Failed to find expected lines in /repo/.env:\nMANGO`)).toEqual(hidden);
    expect(refused(`${failed}invalid hunk at line 9, 'MANGO' is not a valid hunk`)).toEqual(hidden);
    const other = `${failed}Failed to find expected lines in /repo/src/a.ts:\na`;
    expect(refused(other)).toEqual([other]);
  });

  it('that went in is not failed by its text', () => {
    const state = reduce(
      parse([
        custom('p1', 'apply_patch', PATCH),
        [
          'event_msg',
          {
            type: 'patch_apply_end',
            call_id: 'p1',
            success: true,
            changes: { 'src/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n' } },
          },
        ],
        output('p1', 'Success. Updated the following files:\nM src/a.ts\n'),
      ]),
    );
    expect(state.activities.p1?.status).toBe('completed');
  });

  const hooked = (command: string, tool_response: string, cwd?: string, tool_use_id = 'p1') =>
    parseCodexHookPayload(
      {
        cwd,
        session_id: THREAD,
        hook_event_name: 'PostToolUse',
        turn_id: 'turn1',
        tool_name: 'apply_patch',
        tool_use_id,
        tool_input: { command },
        tool_response,
      },
      { receivedAt: '2026-08-19T15:00:01.000Z' },
    );
  const hook = (path: string, response: string, cwd?: string) =>
    hooked(`*** Begin Patch\n*** Update File: ${path}\n*** End Patch`, response, cwd);

  it('to a file named after an error is a change like any other', () => {
    for (const path of ['src/errors.ts', 'src/failedJobs.ts']) {
      const text = `Success. Updated the following files:\nM ${path}\n`;
      expect(Object.keys(reduce(hook(path, text)).files)).toEqual([path]);
    }
  });

  it('that a hook names from its folder and the rollout by its whole path is one file', () => {
    const text = 'Success. Updated the following files:\nM src/a.ts\n';
    const state = reduce([
      ...hook('src/a.ts', text, '/repo'),
      ...parse([
        [
          'event_msg',
          {
            type: 'patch_apply_end',
            call_id: 'p1',
            success: true,
            changes: {
              '/repo/src/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n' },
            },
          },
        ],
      ]),
    ]);
    expect(Object.keys(state.files)).toEqual(['/repo/src/a.ts']);
    const whole = reduce(hook('/other/b.ts', text, '/repo'));
    expect(Object.keys(whole.files)).toEqual(['/other/b.ts']);
  });

  it('is told by its hook as by its record: made, moved, changed and deleted', () => {
    const [a, c] = ['/repo/a.ts', '/repo/c.ts'];
    const steps = [
      {
        patch: '*** Add File: a.ts\n+one\n+two',
        changes: { [a]: { type: 'add', content: 'one\ntwo\n' } },
      },
      {
        patch: '*** Update File: a.ts\n*** Move to: c.ts\n@@\n-one\n+uno\n two',
        changes: {
          [a]: {
            type: 'update',
            unified_diff: '@@ -1,2 +1,2 @@\n-one\n+uno\n two\n',
            move_path: c,
          },
        },
      },
      {
        patch: '*** Add File: a.ts\n+new',
        changes: { [a]: { type: 'add', content: 'new\n' } },
      },
      {
        patch: '*** Delete File: c.ts',
        changes: { [c]: { type: 'delete', content: 'uno\ntwo\n' } },
      },
    ];
    const success = 'Exit code: 0\nWall time: 0 seconds\nOutput:\nSuccess. Updated the files:\n';
    const hooks = steps.flatMap(({ patch }, i) =>
      hooked(`*** Begin Patch\n${patch}\n*** End Patch`, success, '/repo', `p${i}`),
    );
    const record = parse(
      steps.map(({ changes }, i) => [
        'event_msg',
        { type: 'patch_apply_end', call_id: `p${i}`, success: true, changes },
      ]),
    );
    const files = (events: CanonicalEvent[]) => {
      const state = reduce(events);
      return Object.values(state.files).map((file) => [
        ...[file.path, file.made === true, file.gone === true, file.kinds, file.changeCount],
        ...[file.linesAdded, file.linesRemoved],
      ]);
    };
    const made = [a, true, false, ['add'], 1, 1, 0];
    const moved = [c, true, true, ['add', 'move', 'delete'], 3, 3];
    const whole = expect.arrayContaining([made, [...moved, 3]]);
    expect(files(record)).toEqual(whole);
    expect(files([...hooks, ...record])).toEqual(whole);
    // Only the lines of a deleted file are not in its patch.
    expect(files(hooks)).toEqual(expect.arrayContaining([made, [...moved, 1]]));
  });

  it('has the lines of all its pieces where a patch names a file twice', () => {
    const piece = (from: string, to: string) =>
      `*** Update File: a.ts\n@@\n-${from}\n+${to}\n+more`;
    const patch = `*** Begin Patch\n${piece('one', 'uno')}\n${piece('two', 'due')}\n*** End Patch`;
    const text = 'Success. Updated the following files:\nM a.ts\n';
    expect(Object.values(reduce(hooked(patch, text, '/repo')).files)).toMatchObject([
      { path: '/repo/a.ts', changeCount: 1, linesAdded: 4, linesRemoved: 2 },
    ]);
    const anew = '*** Begin Patch\n*** Delete File: a.ts\n*** Add File: a.ts\n+one\n*** End Patch';
    expect(Object.values(reduce(hooked(anew, text, '/repo')).files)).toMatchObject([
      { path: '/repo/a.ts', kinds: ['add'], linesAdded: 1, linesRemoved: 0 },
    ]);
  });

  it('that a hook saw fail and the rollout saw go in is a change', () => {
    const state = reduce([
      ...hook('src/a.ts', 'apply_patch failed', '/repo'),
      ...parse([
        [
          'event_msg',
          {
            type: 'patch_apply_end',
            call_id: 'p1',
            success: true,
            changes: { 'src/a.ts': { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n' } },
          },
        ],
      ]),
    ]);
    expect(state.files['/repo/src/a.ts']).toMatchObject({ linesAdded: 1, linesRemoved: 1 });
    expect(state.issues).toEqual([]);
  });
});

it('counts a command that the person typed as a use of the session, and tells nothing else', () => {
  const typed = (text: string): Rec => [
    'response_item',
    { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
  ];
  const kinds = (text: string) =>
    parse([typed(text)])
      .slice(1)
      .map((event) => event.kind);
  expect(kinds('<user_shell_command>\n<command>\nls\n</command>\n</user_shell_command>')).toEqual([
    'session.updated',
  ]);
  expect(kinds('<environment_context>\n</environment_context>')).toEqual([]);
});

describe('a session that hooks and the rollout both report', () => {
  const hook = (hook_event_name: string, more: Record<string, unknown>) =>
    parseCodexHookPayload(
      { session_id: THREAD, turn_id: 'turn1', hook_event_name, ...more },
      { receivedAt: '2026-08-19T15:00:01.000Z' },
    );

  it('finds the call that a permission is asked for by its input, whatever reason is added', () => {
    const tool_name = 'mcp__db__query';
    const calls = (tool_use_id: string, sql: string) =>
      hook('PreToolUse', { tool_name, tool_use_id, tool_input: { sql } });
    const state = reduce([
      ...calls('a', 'select 1'),
      ...calls('b', 'drop table shop'),
      ...hook('PermissionRequest', {
        tool_name,
        tool_input: { sql: 'drop table shop', description: 'It writes' },
      }),
    ]);
    expect(state.waits).toMatchObject([{ callId: 'b' }]);
  });

  it('keeps the record on disk of every call, request and end, and shows each once', () => {
    const live = [
      ...hook('UserPromptSubmit', { prompt: 'add dark mode' }),
      ...hook('PreToolUse', {
        tool_name: 'shell',
        tool_use_id: 'c1',
        tool_input: { command: 'ls' },
      }),
      ...hook('Stop', { last_assistant_message: 'Done.' }),
    ];
    const rollout = parse([
      ['event_msg', { type: 'user_message', message: 'add dark mode' }],
      [
        'response_item',
        { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"command":["ls"]}' },
      ],
      ['event_msg', { type: 'task_complete', turn_id: 'turn1', last_agent_message: 'Done.' }],
    ]);
    // A turn can have more requests and ends than one, so there the id also names the hook.
    const onDisk = new Set(rollout.map((e) => e.id));
    const names = live.map((e) => e.id.split(':hook'));
    const run = expect.stringMatching(/^:[\w-]+$/);
    expect(names.map(([, hook]) => hook)).toEqual([run, '', run]);
    for (const [name = ''] of names) expect(onDisk.has(name)).toBe(true);
    for (const events of [
      [...live, ...rollout],
      [...rollout, ...live],
    ]) {
      const state = reduce(events);
      expect(state.turns).toHaveLength(1);
      expect(state.turns[0]).toMatchObject({ prompt: 'add dark mode', outcome: 'completed' });
      expect(state.turns[0]?.added).toBeUndefined();
      expect(state.activityOrder).toEqual(['c1']);
      expect(state.counters.commands).toBe(1);
      expect(state.claims).toHaveLength(1);
    }
  });

  it('names the model used last, also after a visit to another', () => {
    const on = (model: string): Rec => ['turn_context', { turn_id: 'turn1', model }];
    const events = parse([on('a'), on('b'), on('a')]);
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
    expect(reduce(events).model).toBe('a');
  });
});

describe('a code cell of a version that names no commands', () => {
  const stored = (script: string, printed: string) =>
    asStored(
      parse([
        custom('c1', 'exec', script),
        output('c1', `Script running with cell ID 7\nWall time 1 seconds\nOutput:\n${printed}`),
        [
          'response_item',
          { type: 'function_call', call_id: 'w', name: 'wait', arguments: '{"cell_id":"7"}' },
        ],
        ['response_item', { type: 'function_call_output', call_id: 'w', output: DONE + printed }],
      ]),
    );
  const script = (file: string) =>
    [
      'const title = "MANGO";',
      `const cmd = ["echo", "ROUTE=" + title, ">> ${file}; cat ${file}"].join(" ");`,
      'text(await tools.exec_command({ cmd }));',
    ].join('\n');

  it('leaves neither its script nor its output when it works on a sensitive file', () => {
    const events = stored(script('.env'), 'ROUTE=MANGO');
    expect(events.map((event) => event.kind)).toEqual(
      stored(script('a.txt'), 'ROUTE=MANGO').map((event) => event.kind),
    );
    expect(JSON.stringify(events)).not.toContain('MANGO');
    expect(events.find((event) => event.kind === 'tool.called')).toMatchObject({
      input: { kind: 'command', command: SUPPRESSED },
    });
  });

  it('is stored by the first line of its script otherwise', () => {
    const events = JSON.stringify(stored(script('a.txt'), 'ROUTE=MANGO'));
    expect(events).toContain('const title');
    expect(events).toContain('ROUTE=MANGO');
  });
});
