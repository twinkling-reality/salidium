import { applyEvent, createInitialState } from '@salidium/core';
import type { StoredEvent } from '@salidium/protocol';
import { expect, it } from 'vitest';
import { claudeCodeAdapter } from './index.ts';
import { parseFailure } from './toolMapping.ts';

const SESSION = '11111111-1111-4111-8111-111111111111';
const ID = `claude-code:${SESSION}`;

function read(records: object[]) {
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId: ID,
    providerSessionId: SESSION,
    path: '/t/x.jsonl',
    observedAt: '2026-12-01T00:00:00.000Z',
  });
  return records.flatMap((record, i) =>
    parser.parseRecord(
      JSON.stringify({
        uuid: `u${i}`,
        timestamp: `2026-11-01T00:00:0${i}.000Z`,
        cwd: '/repo',
        ...record,
      }),
      i + 1,
    ),
  );
}
const user = (content: string, more: object = {}) => ({
  type: 'user',
  promptId: 'p1',
  message: { content },
  ...more,
});
const answer = (text: string, more: object = {}, message: object = {}) => ({
  type: 'assistant',
  message: { id: text, content: [{ type: 'text', text }], ...message },
  ...more,
});
const failed = answer('API Error: overloaded', { isApiErrorMessage: true });

function turnAfter(events: ReturnType<typeof read>) {
  const state = createInitialState({
    sessionId: ID,
    provider: 'claude-code',
    providerSessionId: SESSION,
  });
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.id)) continue; // the store keeps the first event of an id
    applyEvent(state, { ...event, seq: seen.size } as StoredEvent);
    seen.add(event.id);
  }
  return state.turns.at(-1);
}

it('calls a turn completed when the agent finished it after an API error', () => {
  const events = read([
    user('fix it'),
    failed,
    user('Continue where you left off.', { isMeta: true }),
    answer('All done', {}, { stop_reason: 'end_turn' }),
  ]);
  expect(turnAfter(events)?.outcome).toBe('completed');
});

it('puts the last message together when Claude Code writes it in several records', () => {
  const part = (text: string, id: string, more: object = {}) =>
    answer(text, more, { id, stop_reason: 'end_turn' });
  const last = (...parts: object[]) => turnAfter(read([user('move it'), ...parts]))?.lastMessage;
  const both = 'Moved 120 invoices.\n\nTwo are still open.';
  expect(last(part('Moved 120 invoices.', 'm1'), part('Two are still open.', 'm1'))).toBe(both);
  const at = { timestamp: '2026-11-01T00:00:05.000Z' };
  expect(last(part('Moved 120 invoices.', 'm1', at), part('Two are still open.', 'm1', at))).toBe(
    both,
  );
  // Sent back by a stop hook, the agent answers anew.
  expect(last(part('Moved 120 invoices.', 'm1'), part('Now all are moved.', 'm2'))).toBe(
    'Now all are moved.',
  );
});

it('keeps the Stop hook of a turn that had an API error before', () => {
  const events = read([user('fix it'), failed]);
  const stop = claudeCodeAdapter.parseHookPayload(
    {
      session_id: SESSION,
      hook_event_name: 'Stop',
      prompt_id: 'p1',
      last_assistant_message: 'All done',
    },
    { receivedAt: '2026-11-01T00:00:09.000Z' },
  );
  expect(stop).toHaveLength(1);
  expect(events.map((event) => event.id)).not.toContain(stop[0]?.id);
  expect(turnAfter([...events, ...stop])?.outcome).toBe('completed');
});

it('keeps a request that opens with a pasted tag, in a record that names no origin', () => {
  const events = read([user('<task-notification> what does this tag in my log mean?')]);
  expect(events.filter((event) => event.kind === 'turn.started')).toHaveLength(1);
});

it('does not show the task of a subagent as a request of the person', () => {
  // A record without agentId, which falls on the id of the open turn.
  const events = read([
    user('fix it'),
    user('look for X', { promptId: undefined, isSidechain: true }),
  ]);
  const prompts = new Map<string, string>();
  // The store keeps the first event of an id.
  for (const event of events)
    if (event.kind === 'turn.started' && !prompts.has(event.id))
      prompts.set(event.id, event.prompt);
  expect([...prompts.values()]).toEqual(['fix it']);
});

it('keeps a request behind a whole notice that a person pasted', () => {
  const notice = '<task-notification>\n<task-id>a</task-id>\n</task-notification>';
  const started = (text: string) =>
    read([user(text)]).filter((event) => event.kind === 'turn.started').length;
  expect(started(`${notice}\nwhy did this fail?`)).toBe(1);
  expect(started(notice)).toBe(0);
  expect(started(`${notice}\nRead the output file to retrieve the result: /tmp/a.output`)).toBe(0);
});

it('says that a turn failed when nothing came after the error, once', () => {
  const state = read([user('fix it'), failed, failed]);
  expect(turnAfter(state)).toMatchObject({ outcome: 'failed' });
});

it('says that a turn failed when an error came after the answer that followed an error', () => {
  const events = read([
    user('fix it'),
    failed,
    answer('All done', {}, { stop_reason: 'end_turn' }),
    user('Stop hook feedback: the tests fail', { isMeta: true }),
    failed,
  ]);
  expect(turnAfter(events)).toMatchObject({ outcome: 'failed' });
});

it('takes a request behind the output of a typed command for a request', () => {
  const text = '<bash-stdout>a</bash-stdout>\nRead the output file and fix the bug';
  expect(read([user(text)]).filter((event) => event.kind === 'turn.started')).toHaveLength(1);
});

it.each([
  ['Error: Exit code 1\nrm: src/ro/a.ts: Permission denied', 'error'],
  ["Exit code 1\nnotes.md:3: the user doesn't want to proceed", 'error'],
  ['Exit code 137\n[Request interrupted by user for tool use]', 'interrupted'],
  ['Exit code 137\n[Request interrupted by user for tool use]\n✔ a label', 'interrupted'],
  ['[Request interrupted by user for tool use]', 'interrupted'],
  ['Exit code 143\nCommand timed out after 2m 0s\n✔ a label', 'timeout'],
  ['Exit code 143\nCommand timed out after 1h 0m 10.5s npm notice', 'timeout'],
  ['Command timed out after 2m 0.0s\n✔ a label', 'timeout'],
  // A test can be about just these words, and a script of the project can have a time limit.
  ['Exit code 1\n✖ a job\n  Command timed out after 2m 0s\n1 failed', 'error'],
  ['Exit code 1\n✖ a job\n  [Request interrupted by user]\n1 failed', 'error'],
  ['Exit code 1\nCommand timed out after 30s\n1 failed', 'error'],
  ['Exit code 1\n[Request interrupted by user]\n1 failed', 'error'],
  ['Exit code 1\n✖ says that it was interrupted by user', 'error'],
  ['Exit code 1\nCommand timed out after 5000 milliseconds: node wait.mjs', 'error'],
  ['Error: Permission for this action was denied by the Claude Code auto mode', 'denied'],
  ['Error: Permission to use Bash with command rm a has been denied.', 'denied'],
  ['Error: Permission to use Bash with command cd a\nrm b has been denied.', 'denied'],
  ["Error: EACCES: permission denied, open '/srv/shop/prices.json'", 'error'],
])('takes no word of a command or of the system for a refusal of the call: %s', (text, cause) => {
  expect(parseFailure(text, 'Bash').cause).toBe(cause);
});

const NOT_WANTED = "Error: The user doesn't want to proceed with this tool use. The tool use was";
const either = { cause: 'interrupted', maybeRefused: true };

it.each([
  ['User rejected tool use', either],
  [`${NOT_WANTED} rejected.`, either],
  [`${NOT_WANTED} rejected. To tell you how to proceed, the user said:\nno`, { cause: 'rejected' }],
  ['Error: This command requires approval', { cause: 'denied' }],
  ['Error: PreToolUse:Bash hook error: [./rule.sh]: not here', { cause: 'denied', byHook: true }],
  ['[Tool call interrupted: the session ended before', { cause: 'interrupted' }],
])('reads as far as the sentence alone tells it how a call ended: %s', (text, end) => {
  const { cause, maybeRefused, byHook } = parseFailure(text, 'Bash');
  expect({ cause, maybeRefused, byHook }).toEqual(end);
});

it.each([
  [{ toolCallEnded: 'stopped_during_run' }, { cause: 'interrupted' }],
  [{ toolDenialBeforeRun: true }, { cause: 'rejected' }],
  [{ toolCallEnded: 'stopped_before_run', toolDenialBeforeRun: true }, { cause: 'rejected' }],
  [{ permissionDecision: { decision: 'reject', source: 'user_reject' } }, { cause: 'rejected' }],
  [{ permissionDecision: { decision: 'reject', source: 'config' } }, { cause: 'denied' }],
  [
    { permissionDecision: { decision: 'reject', source: 'hook' } },
    { cause: 'denied', byHook: true },
  ],
  [{}, either],
])('believes the fields of a line before its sentence: %j', (fields, end) => {
  const line = { toolDenialKind: 'user-rejected', ...fields };
  const { cause, maybeRefused, byHook } = parseFailure('User rejected tool use', 'Bash', line);
  expect({ cause, maybeRefused, byHook }).toEqual(end);
});

it.each([
  ['interrupted', { cause: 'interrupted' }],
  ['permission-rule', { cause: 'denied' }],
  ['user-rejected', either],
])('believes the kind of a line whose sentence it does not know: %s', (toolDenialKind, end) => {
  const line = { toolDenialKind };
  const { cause, maybeRefused, byHook } = parseFailure('Not this time.', 'Bash', line);
  expect({ cause, maybeRefused, byHook }).toEqual(end);
});

it('knows that a question and a plan only wait, so that ending one refuses it', () => {
  for (const tool of ['AskUserQuestion', 'ExitPlanMode'])
    expect(parseFailure('User rejected tool use', tool)).toMatchObject({ cause: 'rejected' });
});

it("quotes a hook and the person, and not the program's own words for a stopped call", () => {
  const quoted = (text: string) => parseFailure(text, 'Bash').errorExcerpt;
  expect(quoted('User rejected tool use')).toBe('');
  expect(quoted(`${NOT_WANTED} rejected. The words: the user said:\nThe README first`)).toContain(
    'README',
  );
  expect(quoted('Error: PreToolUse:Bash hook error: [a]: not here')).toContain('not here');
});

it('keeps prose and pasted content that quote <command-name> instead of replacing the prompt', () => {
  const quoted = 'Why did <command-name>/test</command-name> fail?';
  const pasted =
    '<pasted_content id="p1">\n<command-name>/deploy</command-name>\n</pasted_content id="p1">';
  const slash =
    '<command-message>commit</command-message>\n<command-name>/commit</command-name>\n<command-args>-m hi</command-args>';
  const prompts = (content: string) =>
    read([user(content)])
      .filter((e) => e.kind === 'turn.started')
      .map((e) => e.prompt);
  expect(prompts(quoted)).toEqual([quoted]);
  expect(prompts(pasted)).toEqual(['<command-name>/deploy</command-name>']);
  expect(prompts(slash)).toEqual(['/commit -m hi']);
});

it('falls back to toolUseResult.stderr when an errored tool_result has empty content', () => {
  const events = read([
    user('run it'),
    {
      type: 'assistant',
      message: {
        id: 'm1',
        content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'false' } }],
      },
    },
    {
      type: 'user',
      promptId: 'p1',
      toolUseResult: { stderr: 'permission denied' },
      message: {
        content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: true, content: '' }],
      },
    },
  ]);
  const failed = events.find((e) => e.kind === 'tool.failed');
  expect(failed?.kind === 'tool.failed' && failed.errorExcerpt).toContain('permission denied');
});
