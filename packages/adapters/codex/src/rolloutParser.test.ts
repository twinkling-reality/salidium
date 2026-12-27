import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { textId } from '@salidium/adapter-kit';
import { applyEvent, createInitialState, projectSession, SUPPRESSED } from '@salidium/core';
import {
  type CanonicalEvent,
  CanonicalEventSchema,
  makeSessionId,
  type StoredEvent,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from './codexAdapter.ts';
import { parseCodexHookPayload } from './hookPayloads.ts';
import { writesCommandItems } from './rolloutParser.ts';
import { asStored } from './testing/asStored.ts';
import { buildSyntheticRollout } from './testing/syntheticRollout.ts';
import {
  codeCellTexts,
  extractCodeCellPlanUpdates,
  normalizeCodexPlanStatus,
  parseExecOutput,
} from './toolMapping.ts';

function parseAll(lines: string[], sessionId: string, providerSessionId: string): CanonicalEvent[] {
  const parser = codexAdapter.createRecordParser({
    sessionId,
    providerSessionId,
    path: '/tmp/rollout.jsonl',
    observedAt: '2026-08-19T00:00:00.000Z',
  });
  return lines.flatMap((l, i) => parser.parseRecord(l, i));
}

describe('CodexRolloutParser', () => {
  const { threadId, lines, ids } = buildSyntheticRollout();
  const sessionId = makeSessionId('codex', threadId);
  const events = parseAll(lines, sessionId, threadId);

  it('produces schema-valid, deterministic events and tolerates unknown/malformed records', () => {
    for (const e of events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    const again = parseAll(lines, sessionId, threadId);
    expect(again.map((e) => e.id)).toEqual(events.map((e) => e.id));
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('session.started');
    expect(kinds.filter((k) => k === 'turn.started').length).toBeGreaterThanOrEqual(2);
    expect(kinds.filter((k) => k === 'turn.ended').length).toBeGreaterThanOrEqual(2);
    expect(kinds).toContain('plan.updated');
    expect(kinds).toContain('compaction');
    expect(kinds.filter((k) => k === 'ingest.warning')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'turn.started').map((e) => e.turnId)).toEqual(
      expect.arrayContaining([ids.turn1, ids.turn2]),
    );
  });

  it('records exit codes only where the runtime printed them', () => {
    const byCall = (id: string) =>
      events.filter((e) => e.kind === 'tool.completed' && e.callId === id);
    const exec1 = byCall(ids.exec1 ?? '')[0];
    expect(
      exec1?.kind === 'tool.completed' && exec1.result.kind === 'command' && exec1.result.exit,
    ).toMatchObject({ observation: 'explicit', code: 0 });
    const cell1 = byCall(ids.cell1 ?? '')[0];
    expect(
      cell1?.kind === 'tool.completed' && cell1.result.kind === 'command' && cell1.result.exit,
    ).toEqual({ observation: 'unknown' });
    const cell3 = byCall(ids.cell3 ?? '')[0];
    expect(
      cell3?.kind === 'tool.completed' && cell3.result.kind === 'command' && cell3.result.exit,
    ).toEqual({ observation: 'inferred-failure' });
    // Long-running cell: the first output says "running", the real result arrives via wait and
    // is stored as a distinct, final completion for the same call.
    const cell2 = byCall(ids.cell2 ?? '');
    expect(cell2.length).toBeGreaterThanOrEqual(2);
    expect(cell2.some((e) => e.id.endsWith(':result:final'))).toBe(true);
    const patch = byCall(ids.patch1 ?? '')[0];
    expect(patch?.kind === 'tool.completed' && patch.result.kind === 'fileChanges').toBe(true);
  });

  it('reduces to a coherent state', () => {
    const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: threadId });
    let seq = 0;
    for (const e of events) applyEvent(state, { ...e, seq: seq++ } as StoredEvent);
    expect(state.turns.length).toBeGreaterThanOrEqual(2);
    expect(state.counters.filesChanged).toBeGreaterThan(0);
    expect(state.plan.items.length).toBeGreaterThan(0);
    expect(state.model).toBeDefined();
    const view = projectSession(state, Date.parse('2026-08-16T16:30:00.000Z'));
    expect(view.strip.turns).toBe(state.turns.length);
    // Late "final" results upgraded the running cell rather than duplicating activities.
    expect(Object.keys(state.activities).filter((id) => id === ids.cell2)).toHaveLength(1);
  });

  it('hook payloads share call ids with the rollout but keep provisional results distinct', () => {
    const receivedAt = '2026-08-16T15:58:00.000Z';
    const hook = parseCodexHookPayload(
      {
        session_id: threadId,
        hook_event_name: 'PreToolUse',
        turn_id: ids.turn1,
        tool_name: 'Bash',
        tool_use_id: ids.exec1,
        tool_input: { command: 'pnpm vitest run' },
        transcript_path: '/tmp/rollout.jsonl',
        cwd: '/repo/app',
      },
      { receivedAt },
    );
    const post = parseCodexHookPayload(
      {
        session_id: threadId,
        hook_event_name: 'PostToolUse',
        turn_id: ids.turn1,
        tool_name: 'Bash',
        tool_use_id: ids.exec1,
        tool_input: { command: 'pnpm vitest run' },
        tool_response: ' Tests  5 passed (5)',
      },
      { receivedAt },
    );
    const rolloutCall = events.find((e) => e.kind === 'tool.called' && e.callId === ids.exec1);
    expect(hook[0]?.id).toBe(`${rolloutCall?.id}:hook`);
    expect(post[0]?.id.endsWith(':result:hook')).toBe(true);
    // Rollout (explicit exit) upgrades the hook's unknown exit when both are reduced.
    const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: threadId });
    let seq = 0;
    const rolloutResult = events.find((e) => e.kind === 'tool.completed' && e.callId === ids.exec1);
    for (const e of [hook[0], post[0], rolloutResult])
      if (e) applyEvent(state, { ...e, seq: seq++ } as StoredEvent);
    expect(state.activities[ids.exec1 ?? '']?.exit).toMatchObject({ observation: 'explicit' });
    expect(state.verifications.filter((v) => v.callId === ids.exec1)).toHaveLength(1);
  });

  it('keeps a request that is only a picture or a recording, so its answer stands with it', () => {
    const turn = (turn_id: string, request: object, last_agent_message: string) => [
      { type: 'task_started', turn_id },
      { type: 'user_message', ...request },
      { type: 'task_complete', turn_id, last_agent_message },
    ];
    const asked = (attached: object) => {
      const records = [
        ...turn('a', { message: 'Move the invoices.', images: [] }, 'Moved 120 invoices.'),
        ...turn('b', { message: '', ...attached }, 'A blue form.'),
      ].map((payload, i) =>
        JSON.stringify({ timestamp: `2026-08-16T10:00:0${i}.000Z`, type: 'event_msg', payload }),
      );
      const state = createInitialState({
        sessionId,
        provider: 'codex',
        providerSessionId: threadId,
      });
      parseAll(records, sessionId, threadId).forEach((e, seq) => {
        applyEvent(state, { ...e, seq } as StoredEvent);
      });
      return state.turns.map((one) => [one.prompt, one.lastMessage]);
    };
    const first = ['Move the invoices.', 'Moved 120 invoices.'];
    expect(asked({ images: ['data:image/png;base64,AA=='] })).toEqual([
      first,
      ['[image]', 'A blue form.'],
    ]);
    expect(asked({ images: [], local_images: ['/repo/form.png'] })[1]?.[0]).toBe('[image]');
    expect(asked({ audio: [], local_audio: ['/repo/note.m4a'] })[1]?.[0]).toBe('[audio]');
    expect(asked({ images: [], local_images: [] })[1]?.[0]).toBe('');
  });

  it('matches rollout paths', () => {
    expect(
      codexAdapter.matchSessionFile(
        `/Users/me/.codex/sessions/2026/08/16/rollout-2026-08-16T15-57-00-${threadId}.jsonl`,
      ),
    ).toEqual({ sessionId, providerSessionId: threadId });
    expect(
      codexAdapter.matchSessionFile(
        `/Users/me/.codex/archived_sessions/rollout-2026-08-16T15-57-00-${threadId}.jsonl`,
      ),
    ).toEqual({ sessionId, providerSessionId: threadId });
    expect(
      codexAdapter.matchSessionFile(
        `C:\\Users\\me\\.codex\\sessions\\2026\\08\\16\\rollout-2026-08-16T15-57-00-${threadId}.jsonl`,
      ),
    ).toEqual({ sessionId, providerSessionId: threadId });
    expect(
      codexAdapter.matchSessionFile(
        `C:\\Users\\me\\.codex\\archived_sessions\\rollout-2026-08-16T15-57-00-${threadId}.jsonl`,
      ),
    ).toEqual({ sessionId, providerSessionId: threadId });
    expect(codexAdapter.matchSessionFile('/Users/me/.codex/history.jsonl')).toBeUndefined();
  });

  it('normalizes explicit offsets and never assigns invalid record time to semantic evidence', () => {
    const valid = JSON.stringify({
      timestamp: '2026-08-19T08:34:56.7-04:00',
      type: 'session_meta',
      payload: { cwd: '/repo' },
    });
    expect(parseAll([valid], sessionId, threadId)[0]?.ts).toBe('2026-08-19T12:34:56.700Z');

    const invalid = [
      { type: 'session_meta', payload: { cwd: '/repo' } },
      {
        timestamp: '2026-08-19T12:34:56',
        type: 'event_msg',
        payload: { type: 'user_message', message: 'do not turn this into work' },
      },
    ].map((record) => JSON.stringify(record));
    const warnings = parseAll(invalid, sessionId, threadId);
    expect(warnings).toHaveLength(2);
    expect(warnings.every((event) => event.kind === 'ingest.warning')).toBe(true);
    expect(warnings.every((event) => event.ts === '2026-08-19T00:00:00.000Z')).toBe(true);
  });
});

/**
 * Codex multi-agent mode. The synthetic records below preserve the provider's observed shape.
 *
 * These were dropped by a `default` branch whose comment said `agent_message` was "covered by
 * event_msg records" — true of the root agent narrating to the user, and not true of these, which
 * always carry an `author` and are one agent reporting to another. `FINAL_ANSWER` write-ups must
 * reach the delegated-agent lane rather than being dropped.
 */
describe('CodexRolloutParser: multi-agent traffic', () => {
  const sessionId = makeSessionId('codex', 'thread-1');
  const rec = (o: unknown) => JSON.stringify(o);

  const FINAL_ANSWER = rec({
    timestamp: '2026-01-05T10:01:00.000Z',
    type: 'response_item',
    payload: {
      type: 'agent_message',
      id: 'amsg_1',
      author: '/root/invoice_rounding',
      recipient: '/root',
      content: [
        {
          type: 'input_text',
          text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/invoice_rounding\nPayload:\nRounded every invoice line to two decimals.',
        },
      ],
    },
  });

  // The body is encrypted and there is no key here, so the header alone must produce nothing.
  const ENCRYPTED = rec({
    timestamp: '2026-01-05T10:01:00.000Z',
    type: 'response_item',
    payload: {
      type: 'agent_message',
      id: 'amsg_2',
      author: '/root/invoice_export',
      recipient: '/root',
      content: [
        {
          type: 'input_text',
          text: 'Message Type: MESSAGE\nTask name: /root\nSender: /root/invoice_export\nPayload:\n',
        },
        { type: 'encrypted_content', encrypted_content: 'invented-ciphertext' },
      ],
    },
  });

  const STARTED = rec({
    timestamp: '2026-01-05T10:00:00.000Z',
    type: 'event_msg',
    payload: {
      type: 'sub_agent_activity',
      agent_thread_id: '00000000-0000-7000',
      agent_path: '/root/invoice_rounding',
      kind: 'started',
    },
  });

  const INTERACTED = rec({
    timestamp: '2026-01-05T10:00:01.000Z',
    type: 'event_msg',
    payload: {
      type: 'sub_agent_activity',
      agent_thread_id: '00000000-0000-7000',
      agent_path: '/root/invoice_export',
      kind: 'interacted',
    },
  });

  const INTERRUPTED = rec({
    timestamp: '2026-08-16T23:05:50.600Z',
    type: 'event_msg',
    payload: {
      type: 'sub_agent_activity',
      agent_thread_id: '00000000-0000-7000',
      agent_path: '/root/invoice_export',
      kind: 'interrupted',
    },
  });

  const events = parseAll(
    [STARTED, INTERACTED, FINAL_ANSWER, ENCRYPTED, INTERRUPTED],
    sessionId,
    'thread-1',
  );

  it('keeps a subagent’s written result, attributed to the lane that produced it', () => {
    const msg = events.find((e) => e.kind === 'agent.message');
    expect(msg).toBeDefined();
    // Resolved to the thread id `sub_agent_activity` opened the lane with, not the path the
    // message names itself by: keyed on the path, the report opens a second empty lane beside the
    // one that did the work, and that lane never stops reading as "running".
    expect(msg?.agentId).toBe('00000000-0000-7000');
    expect((msg as { phase?: string }).phase).toBe('final');
    // The routing header is not the message; the payload beneath it is.
    expect((msg as { text: string }).text).toBe('Rounded every invoice line to two decimals.');
  });

  it('says nothing at all when the payload is encrypted', () => {
    // One readable report in, one message out: the encrypted record contributes no narration and
    // no phantom subagent. Relaying its routing header would be inventing content from a wrapper.
    expect(events.filter((e) => e.kind === 'agent.message')).toHaveLength(1);
    expect(
      events
        .filter((e) => e.kind === 'agent.message')
        .some((e) => e.agentId === '/root/invoice_export'),
    ).toBe(false);
  });

  it('treats a final answer as the completion signal, because Codex sends no other', () => {
    const ended = events.filter((e) => e.kind === 'subagent.ended');
    expect(ended.map((e) => (e as { subagentId: string }).subagentId)).toContain(
      '00000000-0000-7000',
    );
    // The result lands on the lane, so the section can say what the subagent actually produced
    // rather than only that one existed.
    expect((ended[0] as { lastMessage?: string }).lastMessage).toContain('every invoice line');
  });

  it('names each end of a lane that is given more work', () => {
    const lines = [STARTED, FINAL_ANSWER, INTERACTED, FINAL_ANSWER, INTERRUPTED];
    const ends = parseAll(lines, sessionId, 'thread-1').filter((e) => e.kind === 'subagent.ended');
    const first = `${sessionId}#subagent:00000000-0000-7000:end`;
    expect(ends.map((e) => e.id)).toEqual([first, `${first}:3`, `${first}:4`]);
  });

  it('falls back to the path when a report arrives with no matching start', () => {
    const orphan = parseAll([FINAL_ANSWER], sessionId, 'thread-1');
    expect(orphan.find((e) => e.kind === 'agent.message')?.agentId).toBe('/root/invoice_rounding');
  });

  it('drops a token crossing character 600 instead of slicing it mid-token in lastMessage', () => {
    const secret = `ghp_${'1234567890abcdef'.repeat(2)}1234`;
    const body = `${'word '.repeat(118)}${secret}`;
    const longFinal = rec({
      timestamp: '2026-01-05T10:02:00.000Z',
      type: 'response_item',
      payload: {
        type: 'agent_message',
        id: 'amsg_long',
        author: '/root/invoice_rounding',
        recipient: '/root',
        content: [
          {
            type: 'input_text',
            text: `Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/invoice_rounding\nPayload:\n${body}`,
          },
        ],
      },
    });
    const ended = parseAll([STARTED, longFinal], sessionId, 'thread-1').find(
      (e) => e.kind === 'subagent.ended',
    );
    expect(ended?.kind).toBe('subagent.ended');
    if (ended?.kind === 'subagent.ended') {
      expect(ended.lastMessage).toContain('word');
      expect(ended.lastMessage).not.toContain('ghp_123456');
    }
  });

  it('does not turn every interaction into a lifecycle event', () => {
    // `interacted` fires far more often than `started`; it means traffic, not
    // a state change, and emitting it would make a working lane look like it restarted constantly.
    expect(events.filter((e) => e.kind === 'subagent.started')).toHaveLength(1);
  });

  it('is deterministic, so re-ingest after a restart is a no-op', () => {
    const again = parseAll(
      [STARTED, INTERACTED, FINAL_ANSWER, ENCRYPTED, INTERRUPTED],
      sessionId,
      'thread-1',
    );
    expect(again.map((e) => e.id)).toEqual(events.map((e) => e.id));
    for (const e of events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
  });
});

/**
 * Codex's code-mode `exec` wrapper reports whether the *script* ran, not the shell exit of the
 * command inside it. The exit status can still be present in the record: cells end
 * `text(JSON.stringify(r))` and `r` is `exec_command`'s own result object.
 */
describe('parseExecOutput on code-mode results', () => {
  const cell = (body: string) => `Script completed\nWall time 0.2 seconds\nOutput:\n${body}`;
  const blob = (o: Record<string, unknown>) => JSON.stringify({ chunk_id: 'ab12', ...o });

  it('reads the exit code and unescapes the real output', () => {
    const r = parseExecOutput(cell(blob({ exit_code: 1, output: 'ℹ pass 0\nℹ fail 1\n' })));
    expect(r.exit).toEqual({ code: 1, observation: 'explicit' });
    // Left JSON-escaped, a summary matched at the start of a line has no line to start on.
    expect(r.body).toBe('ℹ pass 0\nℹ fail 1\n');
  });

  it('refuses to attribute an exit code when one cell ran several commands and they disagree', () => {
    const mixed = cell(
      `${blob({ exit_code: 0, output: 'a\n' })}${blob({ exit_code: 3, output: 'b\n' })}`,
    );
    expect(parseExecOutput(mixed).exit).toEqual({ observation: 'unknown' });
    expect(parseExecOutput(mixed).body).toBe('a\n\nb\n');
    // All zero attributes safely: whichever command was classified, it passed.
    const allZero = cell(
      `${blob({ exit_code: 0, output: 'a\n' })}${blob({ exit_code: 0, output: 'b\n' })}`,
    );
    expect(allZero && parseExecOutput(allZero).exit).toEqual({ code: 0, observation: 'explicit' });
  });

  it('treats a still-open session as running rather than as a result', () => {
    const r = parseExecOutput(cell(blob({ session_id: 97079, output: 'partial\n' })));
    expect(r.exit).toEqual({ observation: 'unknown' });
    expect(r.running).toEqual({ kind: 'session', id: '97079' });
    // A sibling that finished must not close a cell that has not.
    const half = cell(
      `${blob({ exit_code: 0, output: 'a\n' })}${blob({ session_id: 5, output: 'b\n' })}`,
    );
    expect(parseExecOutput(half).running).toEqual({ kind: 'session', id: '5' });
  });

  it('finds the object even when a brace appears inside the output it carries', () => {
    const r = parseExecOutput(cell(blob({ exit_code: 0, output: 'printed {"a":"}"} here\n' })));
    expect(r.body).toBe('printed {"a":"}"} here\n');
  });

  it('carries the mid-output truncation marker Codex writes', () => {
    expect(
      parseExecOutput(cell(blob({ exit_code: 0, output: 'head…1171 tokens truncated…tail' })))
        .truncated,
    ).toBe(true);
  });

  it('leaves the other wrappers alone', () => {
    expect(
      parseExecOutput('Exit code: 0\nWall time: 0.2 seconds\nOutput:\nM README.md\n').exit,
    ).toEqual({ code: 0, observation: 'explicit' });
    expect(
      parseExecOutput('Script running with cell ID 217\nWall time 10.0 seconds\nOutput:\n').running,
    ).toEqual({ kind: 'cell', id: '217' });
    expect(parseExecOutput('Script completed\nOutput:\nℹ pass 1\n').exit).toEqual({
      observation: 'unknown',
    });
  });
});

describe('truncation caveats', () => {
  it('does not read the unified-exec header as evidence of truncation', () => {
    // `Original token count` is printed on every result; only the warning means anything.
    const complete =
      'Chunk ID: ab\nWall time: 0.1 seconds\nProcess exited with code 0\nOriginal token count: 13\nOutput:\nfine\n';
    expect(parseExecOutput(complete).truncated).toBe(false);
    expect(
      parseExecOutput(`Warning: truncated output (original token count: 21975)\n${complete}`)
        .truncated,
    ).toBe(true);
  });
});

/**
 * A command that outlives its call is collected by polling, and Codex records the poll either as
 * a `wait` function call or as another code cell whose whole body is the poll. Read as a cell it
 * becomes a command named after the JavaScript that fetched the result, and the command that
 * actually ran keeps the empty stub it yielded with.
 */
describe('code cells that only poll', () => {
  const rec = (payload: Record<string, unknown>) =>
    JSON.stringify({ timestamp: '2026-07-18T07:16:33.000Z', type: 'response_item', payload });
  const blob = (o: Record<string, unknown>) => JSON.stringify({ chunk_id: 'ab12', ...o });

  it('attributes the poll to the command that yielded, and keeps every chunk', () => {
    const lines = [
      rec({
        type: 'custom_tool_call',
        call_id: 'c1',
        name: 'exec',
        input: 'const r = await tools.exec_command({cmd:"npm test"});\ntext(r.output);',
      }),
      rec({
        type: 'custom_tool_call_output',
        call_id: 'c1',
        output: `Script completed\nOutput:\n${blob({ session_id: 42, output: 'first\n' })}`,
      }),
      rec({
        type: 'custom_tool_call',
        call_id: 'c2',
        name: 'exec',
        input: 'const r = await tools.write_stdin({session_id:42,chars:""});\ntext(r.output);',
      }),
      rec({
        type: 'custom_tool_call_output',
        call_id: 'c2',
        output: `Script completed\nOutput:\n${blob({ session_id: 42, output: 'middle\n' })}`,
      }),
      rec({
        type: 'custom_tool_call',
        call_id: 'c3',
        name: 'exec',
        input: 'const r = await tools.write_stdin({session_id:42,chars:""});\ntext(r.output);',
      }),
      rec({
        type: 'custom_tool_call_output',
        call_id: 'c3',
        output: `Script completed\nOutput:\n${blob({ exit_code: 0, output: 'ℹ pass 3\nℹ fail 0\n' })}`,
      }),
    ];
    const evs = parseAll(lines, 'codex:t1', 't1');
    // One command, not three.
    expect(evs.filter((e) => e.kind === 'tool.called').map((e) => e.callId)).toEqual(['c1']);
    const final = evs.find((e) => e.id.endsWith(':result:final'));
    expect(final).toBeDefined();
    const result = (final as { result?: { exit?: unknown; outputExcerpt?: string } }).result;
    expect(result?.exit).toEqual({ code: 0, observation: 'explicit' });
    expect(result?.outputExcerpt).toBe('first\nmiddle\nℹ pass 3\nℹ fail 0\n');
  });

  it('leaves a poll it cannot attribute as a cell of its own, rather than dropping its output', () => {
    const lines = [
      rec({
        type: 'custom_tool_call',
        call_id: 'c9',
        name: 'exec',
        input: 'const r = await tools.write_stdin({session_id:777,chars:""});\ntext(r.output);',
      }),
      rec({
        type: 'custom_tool_call_output',
        call_id: 'c9',
        output: 'Script completed\nOutput:\nwork nobody saw start\n',
      }),
    ];
    const evs = parseAll(lines, 'codex:t2', 't2');
    expect(evs.some((e) => e.kind === 'tool.called')).toBe(true);
    const done = evs.find((e) => e.kind === 'tool.completed') as {
      result?: { outputExcerpt?: string };
    };
    expect(done?.result?.outputExcerpt).toContain('work nobody saw start');
  });
});

/*
 * Every Codex build since 0.144 writes item-based rollouts and no longer persists
 * `patch_apply_end`; an applied patch appears only as an `item_completed` FileChange item. The
 * fixtures are cut from real rollouts: each record keeps its keys, nesting and order, while ids,
 * paths, times, diffs and every piece of text are synthetic.
 */
describe('CodexRolloutParser: item-based rollouts', () => {
  const THREAD = '01a00001-0000-7000-8000-000000000001';
  const fixture = (name: string) =>
    readFileSync(new URL(`./testing/fixtures/${name}`, import.meta.url), 'utf8')
      .split('\n')
      .filter(Boolean);
  const sessionId = makeSessionId('codex', THREAD);
  const reduce = (events: CanonicalEvent[]) => {
    const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
    let seq = 0;
    for (const e of events) applyEvent(state, { ...e, seq: seq++ } as StoredEvent);
    return state;
  };
  const changesOf = (events: CanonicalEvent[]) =>
    events.flatMap((e) =>
      e.kind === 'tool.completed' && e.result.kind === 'fileChanges'
        ? e.result.changes.map((c) => ({ callId: e.callId, turnId: e.turnId, ...c }))
        : [],
    );

  describe('code mode (0.158 desktop)', () => {
    const lines = fixture('codex-0.158-code-mode.jsonl');
    const events = parseAll(lines, sessionId, THREAD);
    const changes = changesOf(events);

    it('records each applied patch from its FileChange item, not from the script', () => {
      for (const e of events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
      expect(parseAll(lines, sessionId, THREAD).map((e) => e.id)).toEqual(events.map((e) => e.id));
      // Whole files count their lines as Git does: the newline at the end begins no other line.
      expect(changes.map((c) => [c.path, c.change, c.linesAdded, c.linesRemoved])).toEqual([
        ['/repo/src/file1.mjs', 'add', 62, 0],
        ['/repo/src/file2.swift', 'update', 1, 1],
        ['/repo/src/file2.swift', 'delete', 0, 35],
      ]);
      expect(changes.every((c) => c.applied && c.callId.startsWith('exec-'))).toBe(true);
      // The cell that carried the patch stays a step of its own; nothing is read from its text.
      const cells = events.filter((e) => e.kind === 'tool.called' && e.toolName === 'exec');
      expect(cells).toHaveLength(3);
    });

    it('files each change under the turn the item names', () => {
      expect(new Set(changes.map((c) => c.turnId))).toEqual(
        new Set(['01a00003-0000-7000-8000-000000000003']),
      );
    });

    it('reduces to the files the session changed', () => {
      const state = reduce(events);
      expect(Object.keys(state.files).sort()).toEqual([
        '/repo/src/file1.mjs',
        '/repo/src/file2.swift',
      ]);
      expect(state.counters.filesChanged).toBe(2);
      expect(state.files['/repo/src/file2.swift']?.kinds).toEqual(['update', 'delete']);
    });

    it('merges with the hook that reported the same nested call, without counting it twice', () => {
      const item = changes[1];
      if (!item) throw new Error('fixture has an update');
      const receivedAt = '2026-01-01T00:14:50.830Z';
      const hookInput = {
        command:
          '*** Begin Patch\n*** Update File: /repo/src/file2.swift\n@@\n-line\n+line\n*** End Patch',
      };
      const hook = [
        ...parseCodexHookPayload(
          {
            session_id: THREAD,
            hook_event_name: 'PreToolUse',
            turn_id: item.turnId,
            tool_name: 'apply_patch',
            tool_use_id: item.callId,
            tool_input: hookInput,
            cwd: '/repo',
          },
          { receivedAt },
        ),
        ...parseCodexHookPayload(
          {
            session_id: THREAD,
            hook_event_name: 'PostToolUse',
            turn_id: item.turnId,
            tool_name: 'apply_patch',
            tool_use_id: item.callId,
            tool_input: hookInput,
            tool_response: 'Success. Updated the following files:\nM /repo/src/file2.swift\n',
          },
          { receivedAt },
        ),
      ];
      const rollout = events.filter((e) => 'callId' in e && e.callId === item.callId);
      // Both channels keep their own records, and the call and its result reduce to one activity.
      const ids = new Set(rollout.map((e) => e.id));
      expect(hook.every((e) => !ids.has(e.id))).toBe(true);
      const state = reduce([...hook, ...rollout]);
      expect(Object.keys(state.activities).filter((id) => id === item.callId)).toHaveLength(1);
      expect(state.files['/repo/src/file2.swift']).toMatchObject({
        changeCount: 1,
        linesAdded: 1,
        linesRemoved: 1,
      });
      expect(state.counters.filesChanged).toBe(1);
    });
  });

  it('completes a direct apply_patch call with the item that carries its id', () => {
    const events = parseAll(fixture('codex-direct-apply-patch.jsonl'), sessionId, THREAD);
    const calls = events.filter((e) => e.kind === 'tool.called' && e.toolName === 'apply_patch');
    expect(calls.map((e) => 'callId' in e && e.callId)).toEqual([
      'call_Synthetic001xxxxxxxxxxxx',
      'call_Synthetic002xxxxxxxxxxxx',
    ]);
    const changes = changesOf(events);
    expect(changes.map((c) => [c.callId.slice(0, 17), c.path, c.change])).toEqual([
      ['call_Synthetic001', '/repo/src/file2.swift', 'update'],
      ['call_Synthetic001', '/repo/src/file1.swift', 'update'],
      ['call_Synthetic002', '/repo/src/file4.swift', 'update'],
      ['call_Synthetic002', '/repo/src/file3.swift', 'add'],
    ]);
    expect(reduce(events).counters.filesChanged).toBe(4);
  });

  it('keeps a move as a move, from its source path', () => {
    const events = parseAll(fixture('codex-code-mode-move.jsonl'), sessionId, THREAD);
    expect(changesOf(events)).toMatchObject([
      { path: '/repo/src/file2.ts', movedFrom: '/repo/src/file1.ts', change: 'move' },
    ]);
  });

  it('ignores an item from another thread, and marks a patch that did not apply', () => {
    const [line] = fixture('codex-0.158-code-mode.jsonl').filter((l) => l.includes('"FileChange"'));
    const record = JSON.parse(line ?? '{}');
    const other = {
      ...record,
      payload: { ...record.payload, thread_id: '01a0ffff-0000-7000-8000-00000000ffff' },
    };
    expect(changesOf(parseAll([JSON.stringify(other)], sessionId, THREAD))).toEqual([]);
    const failed = {
      ...record,
      payload: { ...record.payload, item: { ...record.payload.item, status: 'failed' } },
    };
    const events = parseAll([JSON.stringify(failed)], sessionId, THREAD);
    expect(changesOf(events).every((c) => !c.applied)).toBe(true);
    expect(events.find((e) => e.kind === 'tool.completed')).toMatchObject({ isError: true });
  });

  it('leaves a file written through the shell to the words of the command (0.157 app server)', () => {
    const events = parseAll(fixture('codex-0.157-app-server-shell-write.jsonl'), sessionId, THREAD);
    expect(changesOf(events)).toEqual([]);
    const command = events.find((e) => e.kind === 'tool.called');
    expect(command).toMatchObject({ toolName: 'exec_command', input: { kind: 'command' } });
    expect(Object.values(reduce(events).files)).toMatchObject([
      { inferred: true, linesUnknown: true, linesAdded: 0 },
    ]);
  });
});

/*
 * `CommandExecution` items record each process a command tool started, with its exit code. The
 * fixture is a real sequence cut from a 0.155 rollout, every value replaced: `npm test` starts in a
 * code cell and yields a running session, a second cell polls it, the item arrives, and the poll
 * returns the result. The first run fails, the second passes.
 */
describe('CodexRolloutParser: command exit codes from items', () => {
  const THREAD = '01a00001-0000-7000-8000-000000000001';
  const sessionId = makeSessionId('codex', THREAD);
  const read = (name: string) =>
    readFileSync(new URL(`./testing/fixtures/${name}`, import.meta.url), 'utf8')
      .split('\n')
      .filter(Boolean);
  const lines = read('codex-0.155-yielded-test-runs.jsonl');
  const isItem = (l: string) => l.includes('"CommandExecution"');
  const reduce = (events: CanonicalEvent[]) => {
    const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
    let seq = 0;
    for (const e of events) applyEvent(state, { ...e, seq: seq++ } as StoredEvent);
    return state;
  };
  const exits = (events: CanonicalEvent[]) =>
    events.flatMap((e) =>
      e.kind === 'tool.completed' && e.result.kind === 'command'
        ? [{ callId: e.callId, id: e.id, exit: e.result.exit, isError: e.isError }]
        : [],
    );
  const finalExit = (events: CanonicalEvent[], callId: string) =>
    exits(events)
      .filter((e) => e.callId === callId)
      .at(-1)?.exit;
  const FIRST = 'call_Exit001xxxxxxxxxxxxxxxxx';
  const SECOND = 'call_Exit003xxxxxxxxxxxxxxxxx';
  const record = (predicate: (o: Record<string, unknown>) => boolean) => {
    const found = lines.map((l) => JSON.parse(l)).find(predicate);
    if (!found) throw new Error('fixture record missing');
    return found;
  };

  const RUN1 = 'exec-01a00001-0000-7000-8000-000000000001';
  const RUN2 = 'exec-01a00002-0000-7000-8000-000000000002';

  it('observes each process as its own command, failing then passing', () => {
    const events = parseAll(lines, sessionId, THREAD);
    for (const e of events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    expect(finalExit(events, RUN1)).toEqual({ code: 1, observation: 'explicit' });
    expect(finalExit(events, RUN2)).toEqual({ code: 0, observation: 'explicit' });
    const runs = reduce(events).verifications;
    expect(runs.map((v) => [v.callId, v.method, v.outcome, v.exit?.observation])).toEqual([
      [RUN1, 'test', 'fail', 'explicit'],
      [RUN2, 'test', 'pass', 'explicit'],
    ]);
    // Without the items, the cells say only that their scripts ran: no process, so no check.
    const without = parseAll(
      lines.filter((l) => !isItem(l)),
      sessionId,
      THREAD,
    );
    expect(exits(without)).toEqual([]);
    expect(reduce(without).verifications).toEqual([]);
  });

  it('counts each process once, as a command, and each cell as a step that is not one', () => {
    const state = reduce(parseAll(lines, sessionId, THREAD));
    const kinds = Object.values(state.activities).map((a) => [a.callId.slice(0, 9), a.kind]);
    expect(kinds.filter(([, kind]) => kind === 'command')).toEqual([
      ['exec-01a0', 'command'],
      ['exec-01a0', 'command'],
    ]);
    expect(state.counters.commands).toBe(2);
    expect(state.activities[FIRST]).toMatchObject({ kind: 'other', title: 'Code cell' });
    expect(state.activities[SECOND]).toMatchObject({ kind: 'other', title: 'Code cell' });
  });

  it('keeps unknown when the item has no exit code', () => {
    const stripped = lines.map((l) => {
      if (!isItem(l)) return l;
      const o = JSON.parse(l);
      delete o.payload.item.exit_code;
      return JSON.stringify(o);
    });
    const events = parseAll(stripped, sessionId, THREAD);
    expect(finalExit(events, RUN1)).toEqual({ observation: 'unknown' });
    expect(finalExit(events, RUN2)).toEqual({ observation: 'unknown' });
  });

  it('reports a process when its item lands, though the poll returning its output never came', () => {
    const cut = lines.slice(0, lines.findIndex(isItem) + 1);
    const events = parseAll(cut, sessionId, THREAD);
    expect(finalExit(events, RUN1)).toEqual({ code: 1, observation: 'explicit' });
    expect(reduce(events).activities[FIRST]?.kind).toBe('other');
  });

  /*
   * Without `session_meta`, as below, the version is unknown and the parser keeps the behaviour
   * for rollouts that record no processes: the cell is the command, and an item's code is filed
   * under the one open cell whose script names exactly that command.
   */
  describe('a cell that finishes in one call', () => {
    const call = record(
      (o) =>
        (o.payload as { call_id?: string }).call_id === FIRST &&
        (o.payload as { type?: string }).type === 'custom_tool_call',
    );
    const item = record((o) => JSON.stringify(o).includes('"CommandExecution"'));
    const output = (text: string) =>
      JSON.stringify({
        ...call,
        payload: {
          type: 'custom_tool_call_output',
          call_id: FIRST,
          output: [{ type: 'input_text', text }],
        },
      });
    const cell = (...commands: string[]) =>
      JSON.stringify({
        ...call,
        payload: {
          ...call.payload,
          input: commands
            .map((c) => `await tools.exec_command({"cmd":${JSON.stringify(c)},"workdir":"/repo"});`)
            .join('\n'),
        },
      });
    const ran = (command: string, code: number | undefined, n = 1) => {
      const o = structuredClone(item);
      o.payload.item.id = `exec-01a0000${n}-0000-7000-8000-00000000000${n}`;
      o.payload.item.command = ['/bin/zsh', '-lc', command];
      if (code === undefined) delete o.payload.item.exit_code;
      else o.payload.item.exit_code = code;
      return JSON.stringify(o);
    };
    const done = output('Script completed\nWall time 0.1 seconds\nOutput:\nok\n');
    const exitOf = (records: string[]) => finalExit(parseAll(records, sessionId, THREAD), FIRST);

    it('takes the code of the one command it ran', () => {
      expect(exitOf([cell('npm test'), ran('npm test', 2), done])).toEqual({
        code: 2,
        observation: 'explicit',
      });
    });

    it('takes 0 only when every command it names exited 0, and nothing when they disagree', () => {
      expect(
        exitOf([
          cell('npm run lint', 'npm test'),
          ran('npm run lint', 0, 1),
          ran('npm test', 0, 2),
          done,
        ]),
      ).toEqual({ code: 0, observation: 'explicit' });
      expect(
        exitOf([
          cell('npm run lint', 'npm test'),
          ran('npm run lint', 0, 1),
          ran('npm test', 1, 2),
          done,
        ]),
      ).toEqual({ observation: 'unknown' });
      // One command never reported: a pass cannot be claimed for the cell.
      expect(exitOf([cell('npm run lint', 'npm test'), ran('npm run lint', 0, 1), done])).toEqual({
        observation: 'unknown',
      });
    });

    it('does not match a command the script builds at run time, or one two open cells name', () => {
      const dynamic = JSON.stringify({
        ...call,
        payload: {
          ...call.payload,
          // biome-ignore lint/suspicious/noTemplateCurlyInString: the string is a script under test.
          input: 'const t = "test";\nawait tools.exec_command({cmd: `npm ${t}`});',
        },
      });
      expect(exitOf([dynamic, ran('npm test', 1), done])).toEqual({ observation: 'unknown' });
      const other = cell('npm test').replace(FIRST, 'call_Other00xxxxxxxxxxxxxxxx');
      expect(exitOf([cell('npm test'), other, ran('npm test', 1), done])).toEqual({
        observation: 'unknown',
      });
    });

    it('lets a code the output itself printed stand', () => {
      const printed = output(
        'Script completed\nWall time 0.1 seconds\nOutput:\n{"chunk_id":"000009","wall_time_seconds":0.1,"exit_code":0,"original_token_count":1,"output":"ok"}\n',
      );
      expect(exitOf([cell('npm test'), ran('npm test', 0), printed])).toEqual({
        code: 0,
        observation: 'explicit',
      });
    });
  });

  it('observes a function-tool command by its call id, and merges with its hook', () => {
    const shell = read('codex-0.157-app-server-shell-write.jsonl');
    const events = parseAll(shell, sessionId, THREAD);
    const [command] = exits(events);
    expect(command?.exit).toEqual({ code: 0, observation: 'explicit' });
    expect(
      exits(
        parseAll(
          shell.filter((l) => !isItem(l)),
          sessionId,
          THREAD,
        ),
      )[0]?.exit,
    ).toEqual({ observation: 'unknown' });
    const callId = command?.callId ?? '';
    const receivedAt = '2026-01-01T00:02:41.300Z';
    const hook = [
      ...parseCodexHookPayload(
        {
          session_id: THREAD,
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_use_id: callId,
          tool_input: { command: "printf 'done' > check.txt && cat check.txt" },
          cwd: '/repo',
        },
        { receivedAt },
      ),
      ...parseCodexHookPayload(
        {
          session_id: THREAD,
          hook_event_name: 'PostToolUse',
          tool_name: 'Bash',
          tool_use_id: callId,
          tool_input: { command: "printf 'done' > check.txt && cat check.txt" },
          tool_response: 'done',
        },
        { receivedAt },
      ),
    ];
    const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
    let seq = 0;
    for (const e of [...hook, ...events]) applyEvent(state, { ...e, seq: seq++ } as StoredEvent);
    expect(Object.keys(state.activities).filter((id) => id === callId)).toHaveLength(1);
    expect(state.activities[callId]?.exit).toEqual({ code: 0, observation: 'explicit' });
  });
});

/*
 * Owner decision D8: which record is a command inside a code-mode cell.
 *
 * A live session with hooks used to show each such command twice: once as the cell (call id
 * `call_…`, its script parsed for commands) and once as the hook's nested command (`exec-<uuid>`).
 * The architecture's reconciliation rule decides it: information content first, the durable record
 * as tie-break. For one process, from the fixture below:
 *
 * - the `CommandExecution` item (rollout, durable) has the exact argv, the process's own exit code,
 *   its output and duration, and the `exec-<uuid>` id the hook reports;
 * - the cell has JavaScript (commands recovered from it best effort, none when built at run time),
 *   the script's status rather than any process's, and at best one code for all its commands,
 *   unknown when they differ, as `npm test` and `npm run lint` do here;
 * - the hook's nested command has the exact command and its output, and no exit code.
 *
 * So the process is the unit, and the item, which shares the hook's id, is its durable record:
 * hook-first and transcript-first ingestion meet on one call id. The cell becomes a step. Codex
 * records processes as items from 0.149 (earlier builds write file-change items only), so older or
 * unversioned rollouts keep the cell as the command. Stores written before this keep their cells as
 * commands too, because stored events never change; the item's call names its cell, and the
 * reducer folds it into a cell that is a command rather than showing the process twice.
 */
describe('CodexRolloutParser: the command inside a code cell (D8)', () => {
  const THREAD = '01a00001-0000-7000-8000-000000000001';
  const TURN = '01a00002-0000-7000-8000-000000000002';
  const CELL = 'call_Cell001xxxxxxxxxxxxxxxxx';
  const TEST = 'exec-01a00003-0000-7000-8000-000000000003';
  const LINT = 'exec-01a00004-0000-7000-8000-000000000004';
  const sessionId = makeSessionId('codex', THREAD);
  const lines = readFileSync(
    new URL('./testing/fixtures/codex-0.158-code-mode-commands.jsonl', import.meta.url),
    'utf8',
  )
    .split('\n')
    .filter(Boolean);
  /** The same rollout as a build that recorded no version, or before items, would be read. */
  const unversioned = lines.map((l) => {
    const o = JSON.parse(l);
    if (o.type === 'session_meta') delete o.payload.cli_version;
    return JSON.stringify(o);
  });
  const rollout = parseAll(lines, sessionId, THREAD);

  const hook = (callId: string, command: string, output: string, receivedAt: string) => [
    ...parseCodexHookPayload(
      {
        session_id: THREAD,
        hook_event_name: 'PreToolUse',
        turn_id: TURN,
        tool_name: 'Bash',
        tool_use_id: callId,
        tool_input: { command, workdir: '/repo' },
        cwd: '/repo',
      },
      { receivedAt },
    ),
    ...parseCodexHookPayload(
      {
        session_id: THREAD,
        hook_event_name: 'PostToolUse',
        turn_id: TURN,
        tool_name: 'Bash',
        tool_use_id: callId,
        tool_input: { command, workdir: '/repo' },
        tool_response: output,
      },
      { receivedAt },
    ),
  ];
  const hooks = [
    ...hook(TEST, 'npm test', ' Tests  5 passed (5)', '2026-01-01T00:00:12.050Z'),
    ...hook(LINT, 'npm run lint', '✖ 1 problem (1 error, 0 warnings)', '2026-01-01T00:00:14.050Z'),
  ];

  /** The store keeps the first event with a given id; a later one with the same id is dropped. */
  const store = (...batches: CanonicalEvent[][]) => {
    const seen = new Set<string>();
    return batches.flat().filter((e) => !seen.has(e.id) && seen.add(e.id));
  };
  const reduce = (events: CanonicalEvent[]) => {
    const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
    let seq = 0;
    for (const e of events) applyEvent(state, { ...e, seq: seq++ } as StoredEvent);
    return state;
  };
  /** What a reader sees: the activities, which are commands, their exits, and the checks. */
  const shape = (events: CanonicalEvent[]) => {
    const state = reduce(events);
    return {
      activities: Object.values(state.activities)
        .map((a) => ({ id: a.callId, kind: a.kind, status: a.status, exit: a.exit ?? null }))
        .sort((x, y) => x.id.localeCompare(y.id)),
      commands: state.counters.commands,
      toolCalls: state.counters.toolCalls,
      checks: state.verifications
        .map((v) => [v.callId, v.method, v.outcome, v.exit?.observation ?? null])
        .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    };
  };

  it('reads processes as items from 0.149, prereleases included, and not without a version', () => {
    expect(writesCommandItems('0.158.0-alpha.2.1')).toBe(true);
    expect(writesCommandItems('0.149.0')).toBe(true);
    expect(writesCommandItems('1.0.0')).toBe(true);
    // 0.144 to 0.148 write file-change items but record no process as an item.
    expect(writesCommandItems('0.148.0')).toBe(false);
    expect(writesCommandItems('0.144.0')).toBe(false);
    for (const unreadable of [undefined, null, '', 'nightly', '0.158', 158])
      expect(writesCommandItems(unreadable)).toBe(false);
  });

  it('makes each process a command with its own exit, and the cell a step', () => {
    for (const e of rollout) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    expect(shape(rollout)).toEqual({
      activities: [
        { id: CELL, kind: 'other', status: 'completed', exit: null },
        {
          id: TEST,
          kind: 'command',
          status: 'completed',
          exit: { code: 0, observation: 'explicit' },
        },
        { id: LINT, kind: 'command', status: 'failed', exit: { code: 1, observation: 'explicit' } },
      ].sort((x, y) => x.id.localeCompare(y.id)),
      commands: 2,
      toolCalls: 3,
      checks: [
        [TEST, 'test', 'pass', 'explicit'],
        [LINT, 'lint', 'fail', 'explicit'],
      ].sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
    });
    const calls = rollout.filter((e) => e.kind === 'tool.called');
    expect(calls.map((e) => e.kind === 'tool.called' && [e.callId, e.parentCallId])).toEqual([
      [CELL, undefined],
      [TEST, CELL],
      [LINT, CELL],
    ]);
  });

  it('converges whichever channel arrives first', () => {
    const transcriptOnly = shape(store(rollout));
    expect(shape(store(hooks, rollout))).toEqual(transcriptOnly);
    expect(shape(store(rollout, hooks))).toEqual(transcriptOnly);
    // Live interleaving: each hook lands while the cell is open, before the process's item.
    const [meta, started, cellCall, testItem, lintItem, cellOutput, ended] = rollout.length
      ? groupByRecord(rollout)
      : [];
    const interleaved = store(
      meta ?? [],
      started ?? [],
      cellCall ?? [],
      hooks.slice(0, 2),
      testItem ?? [],
      hooks.slice(2),
      lintItem ?? [],
      cellOutput ?? [],
      ended ?? [],
    );
    expect(shape(interleaved)).toEqual(transcriptOnly);
  });

  it('adds nothing beside a cell an older Salidium stored as the command, when re-read', () => {
    const legacy = parseAll(unversioned, sessionId, THREAD);
    const before = shape(store(legacy));
    expect(before.commands).toBe(1);
    expect(before.activities.map((a) => a.id)).toEqual([CELL]);
    // `salidium reingest`: the stored events stay, and only events with new ids are added.
    expect(shape(store(legacy, rollout))).toEqual(before);
  });

  it('documents the exception: an old store whose hooks already recorded the process keeps it', () => {
    // Retracting the checks, findings and history already derived from the hook's activity is not
    // something replay can do honestly, so the old duplicate stays; the item still gives it its exit.
    const legacyWithHooks = store(hooks, parseAll(unversioned, sessionId, THREAD));
    const before = shape(legacyWithHooks);
    expect(before.commands).toBe(3);
    const after = shape(store(legacyWithHooks, rollout));
    expect(after.commands).toBe(3);
    expect(after.activities.find((a) => a.id === LINT)?.exit).toEqual({
      code: 1,
      observation: 'explicit',
    });
  });

  it('reads a rollout without a version by its items, and the cell before the first one as the command', () => {
    const legacy = parseAll(unversioned, sessionId, THREAD);
    const calls = legacy.filter((e) => e.kind === 'tool.called');
    expect(calls.map((e) => e.kind === 'tool.called' && [e.callId, e.input.kind])).toEqual([
      [CELL, 'command'],
      [TEST, 'command'],
      [LINT, 'command'],
    ]);
    // Its items are parts of that command. Only where hooks came first they stay beside it.
    expect(shape(legacy).commands).toBe(1);
    expect(shape(store(hooks, legacy)).commands).toBe(3);
  });

  it('dates an item by its record when its own times are impossible or later', () => {
    const odd = lines.map((l) => {
      const o = JSON.parse(l);
      if (o.payload?.item?.id === TEST) {
        o.payload.started_at_ms = 1e20;
        o.payload.completed_at_ms = Date.parse('2099-01-01T00:00:00.000Z');
      }
      return JSON.stringify(o);
    });
    const events = parseAll(odd, sessionId, THREAD);
    const call = events.find((e) => e.kind === 'tool.called' && e.callId === TEST);
    expect(call?.ts).toBe('2026-01-01T00:00:12.000Z');
    const result = events.find((e) => e.kind === 'tool.completed' && e.callId === TEST);
    expect(
      result?.kind === 'tool.completed' && result.result.kind === 'command' && result.result.exit,
    ).toEqual({
      code: 0,
      observation: 'explicit',
    });
  });

  it('reads a repeated session_meta as the same start, so a resume cannot anchor a new one', () => {
    // About a third of real rollouts carry a second session_meta. Both map to one event id, so the
    // store keeps the first and a later copy never reaches the git snapshot enricher as a start.
    const meta = lines.find((l) => l.includes('"session_meta"')) ?? '';
    const events = parseAll([meta, ...lines.slice(1), meta], sessionId, THREAD);
    const starts = events.filter((e) => e.kind === 'session.started');
    expect(starts).toHaveLength(2);
    expect(new Set(starts.map((e) => e.id)).size).toBe(1);
  });

  /** Events grouped by the rollout record that produced them, in record order. */
  function groupByRecord(events: CanonicalEvent[]): CanonicalEvent[][] {
    const groups = new Map<number, CanonicalEvent[]>();
    for (const e of events) {
      const line = e.source.ref?.line ?? -1;
      groups.set(line, [...(groups.get(line) ?? []), e]);
    }
    return [...groups.values()];
  }
});

describe('CodexRolloutParser: Plan items, <proposed_plan>, and code-mode tools.update_plan', () => {
  const THREAD = '01a00001-0000-7000-8000-000000000099';
  const sessionId = makeSessionId('codex', THREAD);
  const rec = (type: string, payload: Record<string, unknown>, sec = 0) =>
    JSON.stringify({
      timestamp: new Date(Date.parse('2026-08-19T15:00:00.000Z') + sec * 1000).toISOString(),
      type,
      payload,
    });

  it('extracts deterministic plan.updated from item_completed Plan items and deduplicates matching <proposed_plan>', () => {
    const planMarkdown = [
      '# Multi-Store Ingestion Plan',
      '',
      'Route extra store discovery through adapter-kit.',
      '',
      '- [x] Add `StoreSource.locateAll`',
      '- [ ] Wire `StoreTailer.locatePaths`',
    ].join('\n');

    const lines = [
      rec('session_meta', { id: THREAD, cwd: '/repo', cli_version: '0.158.0' }, 0),
      rec('event_msg', { type: 'task_started', turn_id: 'turn-plan-1' }, 1),
      rec(
        'event_msg',
        {
          type: 'item_completed',
          thread_id: THREAD,
          turn_id: 'turn-plan-1',
          item: {
            type: 'Plan',
            id: 'plan_item_1',
            text: planMarkdown,
          },
        },
        2,
      ),
      // Duplicate <proposed_plan> in final agent_message for the same turn is not emitted twice.
      rec(
        'event_msg',
        {
          type: 'agent_message',
          phase: 'final_answer',
          message: `<proposed_plan>\n${planMarkdown}\n</proposed_plan>`,
        },
        3,
      ),
      // Plan item from another thread is ignored.
      rec(
        'event_msg',
        {
          type: 'item_completed',
          thread_id: '01a0ffff-0000-7000-8000-00000000ffff',
          turn_id: 'turn-plan-1',
          item: { type: 'plan', id: 'other_plan', text: '1. Foreign step' },
        },
        4,
      ),
      // Standalone <proposed_plan> in a new turn emits plan.updated when no Plan item preceded it.
      rec('event_msg', { type: 'task_started', turn_id: 'turn-plan-2' }, 5),
      rec(
        'event_msg',
        {
          type: 'agent_message',
          phase: 'final_answer',
          message:
            'Here is the revised plan:\n<proposed_plan>\n## Revised Plan\n1. Step alpha\n2. Step beta\n</proposed_plan>',
        },
        6,
      ),
    ];

    const events = parseAll(lines, sessionId, THREAD);
    for (const e of events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    const plans = events.filter((e) => e.kind === 'plan.updated');
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({
      id: `${sessionId}#plan:plan_item_1`,
      turnId: 'turn-plan-1',
      mode: 'replace',
      explanation: 'Multi-Store Ingestion Plan: Route extra store discovery through adapter-kit.',
      items: [
        {
          id: textId('plan', 'add `storesource.locateall`'),
          text: 'Add `StoreSource.locateAll`',
          status: 'completed',
        },
        {
          id: textId('plan', 'wire `storetailer.locatepaths`'),
          text: 'Wire `StoreTailer.locatePaths`',
          status: 'pending',
        },
      ],
    });
    expect(plans[1]).toMatchObject({
      id: `${sessionId}#plan:proposed:6`,
      turnId: 'turn-plan-2',
      mode: 'replace',
      explanation: 'Revised Plan',
      items: [
        { id: textId('plan', 'step alpha'), text: 'Step alpha', status: 'pending' },
        { id: textId('plan', 'step beta'), text: 'Step beta', status: 'pending' },
      ],
    });
  });

  it('tells each plan of a turn, which Codex all names after the turn', () => {
    const plan = (step: string, sec: number) => {
      const text = `# Repair the sum\n\n1. ${step}\n`;
      const content = [{ type: 'output_text', text: `<proposed_plan>\n${text}</proposed_plan>` }];
      const item = { type: 'Plan', id: 'turn-1-plan', text };
      return [
        rec(
          'event_msg',
          { type: 'item_completed', thread_id: THREAD, turn_id: 'turn-1', item },
          sec,
        ),
        rec('response_item', { type: 'message', role: 'assistant', content }, sec),
      ];
    };
    const events = parseAll(
      [
        rec('session_meta', { id: THREAD, cwd: '/repo', cli_version: '0.151.0' }, 0),
        rec('event_msg', { type: 'task_started', turn_id: 'turn-1' }, 1),
        ...plan('Multiply by the count', 2),
        rec('event_msg', { type: 'user_message', message: 'Round it too' }, 3),
        ...plan('Multiply by the count and round', 4),
      ],
      sessionId,
      THREAD,
    ).filter((event) => event.kind === 'plan.updated');
    expect(events.map(({ id, items }) => [id, items[0]?.text])).toEqual([
      [`${sessionId}#plan:turn-1-plan`, 'Multiply by the count'],
      [`${sessionId}#plan:turn-1-plan:5`, 'Multiply by the count and round'],
    ]);
  });

  it('safely parses tools.update_plan(...) in code-mode exec cells without eval and normalizes statuses', () => {
    expect(normalizeCodexPlanStatus('inProgress')).toBe('in_progress');
    expect(normalizeCodexPlanStatus('in_progress')).toBe('in_progress');
    expect(normalizeCodexPlanStatus('completed')).toBe('completed');
    expect(normalizeCodexPlanStatus('complete')).toBe('completed');
    expect(normalizeCodexPlanStatus('pending')).toBe('pending');
    expect(normalizeCodexPlanStatus('skipped')).toBeUndefined();

    const script = `
      // Commented tools.update_plan({ plan: [{ step: "ghost", status: "pending" }] })
      const grep = await tools.exec_command({
        cmd: 'rg "tools.update_plan({ plan: [{ step: \\"fake\\", status: \\"pending\\" }] })" src/'
      });
      await tools.update_plan({
        explanation: 'Fixing user\\'s {nested} plan parser',
        plan: [
          { step: 'Inspect rolloutParser.ts', status: 'complete' },
          { step: 'Parse code-mode update_plan', status: 'inProgress', },
          { step: 'Keep a step whose state is unknown', status: 'blocked' },
          { step: 'Run vitest suite', status: 'pending' },
        ],
      });
    `;

    expect(extractCodeCellPlanUpdates(script)).toEqual([
      {
        explanation: "Fixing user's {nested} plan parser",
        items: [
          { id: 'step-0', text: 'Inspect rolloutParser.ts', status: 'completed' },
          { id: 'step-1', text: 'Parse code-mode update_plan', status: 'in_progress' },
          { id: 'step-2', text: 'Keep a step whose state is unknown', status: 'pending' },
          { id: 'step-3', text: 'Run vitest suite', status: 'pending' },
        ],
      },
    ]);

    const rolloutLines = [
      rec('session_meta', { id: THREAD, cwd: '/repo', cli_version: '0.158.0' }, 0),
      rec('event_msg', { type: 'task_started', turn_id: 'turn-exec-plan' }, 1),
      rec(
        'response_item',
        {
          type: 'custom_tool_call',
          call_id: 'call_exec_plan_1',
          name: 'exec',
          input: script,
        },
        2,
      ),
      rec(
        'response_item',
        {
          type: 'custom_tool_call_output',
          call_id: 'call_exec_plan_1',
          output: 'Script completed\nWall time 0.1 seconds\nOutput:\nPlan updated\n',
        },
        3,
      ),
    ];

    const events = parseAll(rolloutLines, sessionId, THREAD);
    for (const e of events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    expect(parseAll(rolloutLines, sessionId, THREAD).map((e) => e.id)).toEqual(
      events.map((e) => e.id),
    );

    const planEvent = events.find((e) => e.kind === 'plan.updated');
    expect(planEvent).toMatchObject({
      id: `${sessionId}#plan:call_exec_plan_1`,
      ts: '2026-08-19T15:00:03.000Z',
      turnId: 'turn-exec-plan',
      mode: 'replace',
      explanation: "Fixing user's {nested} plan parser",
      items: [
        { id: 'step-0', text: 'Inspect rolloutParser.ts', status: 'completed' },
        { id: 'step-1', text: 'Parse code-mode update_plan', status: 'in_progress' },
        { id: 'step-2', text: 'Keep a step whose state is unknown', status: 'pending' },
        { id: 'step-3', text: 'Run vitest suite', status: 'pending' },
      ],
    });

    const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
    events.forEach((e, seq) => {
      applyEvent(state, { ...e, seq } as StoredEvent);
    });
    expect(state.plan.items).toHaveLength(4);
    expect(state.plan.explanation).toBe("Fixing user's {nested} plan parser");
  });
});

/** Runs `work` with a deadline that stops it, so a loop that never ends fails its test. */
function within<T>(ms: number, work: () => T): T {
  const scope = globalThis as { boundedWork?: () => T };
  scope.boundedWork = work;
  try {
    return runInThisContext('boundedWork()', { timeout: ms }) as T;
  } finally {
    delete scope.boundedWork;
  }
}

describe('plan calls with a bracket out of place', () => {
  const call = `await tools.update_plan({plan:[{step:"a",status:"pending"},{step:"b",status:"pending"}]});`;

  it('gives up on a malformed plan instead of reading it forever', () => {
    for (const script of [
      call.replace('}]})', '}})'),
      'await tools.update_plan({plan:[});',
      'await tools.update_plan({plan:]});',
      'await tools.update_plan({]:1});',
      'await tools.update_plan({plan:[{step:/[)\\]]/.test(name) ? "a" : "b",status:"pending"}]});',
    ])
      expect(within(5000, () => extractCodeCellPlanUpdates(script))).toBeDefined();
  });

  it('returns for every plan that is one character away from a good one', () => {
    for (let i = 0; i < call.length; i++)
      for (const typed of ['', '}', ']', '{', '[', ')', '(', '"', ','])
        for (const kept of [i, i + 1]) {
          const script = call.slice(0, i) + typed + call.slice(kept);
          within(5000, () => extractCodeCellPlanUpdates(script));
        }
    expect(extractCodeCellPlanUpdates(call)[0]?.items).toHaveLength(2);
  });
});

describe('a process that only the record of its end names', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const line = (type: string, payload: object) =>
    JSON.stringify({ timestamp: '2026-08-19T10:00:00.000Z', type, payload });
  const called = line('response_item', {
    type: 'function_call',
    call_id: 'p1',
    name: 'shell',
    arguments: JSON.stringify({ command: ['bash', '-lc', 'cat routes.txt'] }),
  });
  const ended = line('event_msg', {
    type: 'exec_command_end',
    call_id: 'p1',
    command: ['bash', '-lc', 'cat routes.txt'],
    cwd: '/repo',
    stdout: 'a',
    exit_code: 0,
  });
  const commands = (...lines: string[]) =>
    parseAll(lines, makeSessionId('codex', id), id).flatMap((event) =>
      event.kind === 'tool.called' && event.input.kind === 'command' ? [event.input.command] : [],
    );

  it('is a command like any other, and one that was named before is told once', () => {
    expect(commands(ended)).toEqual(['cat routes.txt']);
    expect(commands(called, ended)).toEqual(['cat routes.txt']);
  });

  it('ends a command that still ran when its call came back', () => {
    const output = 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\na';
    const back = line('response_item', { type: 'function_call_output', call_id: 'p1', output });
    const sessionId = makeSessionId('codex', id);
    const state = createInitialState({ provider: 'codex', providerSessionId: id, sessionId });
    // The store keeps the first event of each name.
    const known = new Set<string>();
    for (const [seq, event] of parseAll([called, back, ended], sessionId, id).entries())
      if (!known.has(event.id) && known.add(event.id)) applyEvent(state, { ...event, seq });
    expect(state.activities.p1).toMatchObject({
      status: 'completed',
      result: { exit: { code: 0, observation: 'explicit' } },
    });
  });
});

describe('the texts of a script, for the rules about sensitive files', () => {
  it('are its commands and everything that it writes out', () => {
    expect(
      codeCellTexts(
        "const f = \".env\"; const r = await tools.exec_command({cmd: `cat $f`}); text('it\\'s')",
      ),
    ).toEqual(['cat $f', '.env', "it's"]);
  });

  it.each([
    String.raw`await tools.exec_command({cmd: "cat \x2eenv"})`,
    String.raw`await tools.exec_command({cmd: 'cat \u{2e}env'})`,
    'await tools.exec_command({cmd: "cat \\\n.env"})',
    'const f = 1; // a `quote\nconst c = "cat .env"; // and another `',
    "/* don't */ const c = 'cat .env'",
  ])('are read as the script does: %j', (script) => {
    expect(codeCellTexts(script)).toContain('cat .env');
  });

  it('are read in time proportional to a text that never ends', () => {
    const from = performance.now();
    codeCellTexts(`${'\\`'.repeat(100_000)}\``);
    expect(performance.now() - from).toBeLessThan(1000);
  });
});

describe('a code cell that may print what a command on a sensitive file printed', () => {
  // One that only fetches is no step, and nothing of it is kept. So each of these does more.
  const cell = (id: string, script: string) => ({
    type: 'custom_tool_call',
    call_id: id,
    name: 'exec',
    input: `${script}\nawait tools.view_image({path: "label.png"});`,
  });
  const printed = (id: string, text: string, head = 'Script completed') => ({
    type: 'custom_tool_call_output',
    call_id: id,
    output: `${head}\nWall time 0.1 seconds\nOutput:\n\n${text}`,
  });
  const called = (id: string, name: string, args: object) => ({
    type: 'function_call',
    call_id: id,
    name,
    arguments: JSON.stringify(args),
  });
  const returned = (id: string, output: string) => ({
    type: 'function_call_output',
    call_id: id,
    output,
  });
  const command = 'cat .env; pnpm dev';
  const run = (print = 'JSON.stringify(r)', cmd = command) =>
    `const r = await tools.exec_command({cmd: "${cmd}"}); text(${print})`;
  const poll = (id: number | string) =>
    `text((await tools.write_stdin({session_id: ${id}})).output)`;
  const names = (id: number) => `{"wall_time_seconds":0.5,"session_id":${id},"output":""}`;

  function read(records: ({ type: string } & Record<string, unknown>)[], version = '0.150.0') {
    const lines = [
      { type: 'session_meta', payload: { cwd: '/repo', cli_version: version } },
      ...records.map((payload) => ({
        type: payload.type === 'item_completed' ? 'event_msg' : 'response_item',
        payload,
      })),
    ].map((record) => JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', ...record }));
    const id = '11111111-1111-4111-8111-111111111111';
    return parseAll(lines, makeSessionId('codex', id), id);
  }

  /** The ids of the code cells whose output is withheld. */
  const withheld = (records: Parameters<typeof read>[0]) =>
    read(records).flatMap((event) =>
      event.kind === 'tool.called' && event.input.kind === 'other' && event.input.sensitive
        ? [event.callId]
        : [],
    );

  it('is one whose script names such a file', () => {
    expect(
      withheld([
        cell('command', 'text((await tools.exec_command({cmd: "cat .env"})).output)'),
        cell(
          'parts',
          'const f = ".env"; text((await tools.exec_command({cmd: "cat " + f})).output)',
        ),
        cell(
          'plus',
          'const title = "mango"; const cmd = "echo REGION=" + title + " >> .env"; text((await tools.exec_command({cmd})).output)',
        ),
        cell(
          'quotes',
          `const title = "mango"; text((await tools.exec_command({cmd: "echo 'REGION=" + title + "' | tee -a .env"})).output)`,
        ),
        cell(
          'list',
          'const cmd = ["echo", title, ">> .env"].join(" "); text((await tools.exec_command({cmd})).output)',
        ),
        cell('harmless', 'text((await tools.exec_command({cmd: "cat routes.txt"})).output)'),
        cell(
          'harmless parts',
          'const cmd = "echo REGION=" + title + " >> notes.md"; text((await tools.exec_command({cmd})).output)',
        ),
      ]),
    ).toEqual(['command', 'parts', 'plus', 'quotes', 'list']);
  });

  it.each([
    [
      'plus signs',
      'const title = "mango"; const cmd = "echo REGION=" + title + " >> .env"; const r = await tools.exec_command({cmd}); text(r.output)',
    ],
    [
      'a command that goes on after its first text',
      `const title = "mango"; const r = await tools.exec_command({cmd: "echo 'REGION=" + title + "' >> .env"}); text(r.output)`,
    ],
    [
      'a template',
      'const title = "mango"; const r = await tools.exec_command({cmd: `echo "REGION=${title}" >> .env; cat x`}); text(r.output)',
    ],
  ])(
    'keeps neither text nor output where an older version put it together with %s',
    (_, script) => {
      const kept = (made: string) =>
        asStored(read([cell('old', made), printed('old', 'REGION=mango')], '0.140.0'));
      expect(JSON.stringify(kept(script))).not.toContain('mango');
      expect(kept(script).map(({ kind }) => kind)).toContain('tool.called');
      expect(JSON.stringify(kept(script.replace('.env', 'notes.md')))).toContain('REGION=mango');
    },
  );

  it('is not one whose script writes out a text that is too long for a path', () => {
    const lines = 'export const one = 1;\n'.repeat(250);
    const write = `cat > src/ones.ts <<'EOF'\n${lines}EOF`;
    const patch = `*** Begin Patch\n*** Add File: src/ones.ts\n${lines.replaceAll(/^/gm, '+')}`;
    expect(
      withheld([
        cell('command', `await tools.exec_command({cmd: ${JSON.stringify(write)}})`),
        cell('patch', `text(await tools.apply_patch(${JSON.stringify(patch)}))`),
        cell('dump', `await tools.exec_command({cmd: ${JSON.stringify(`${write}\ncat .env`)}})`),
      ]),
    ).toEqual(['dump']);
  });

  it('is one that fetches from such a command, also beside others', () => {
    expect(
      withheld([
        cell('dev', run()),
        printed('dev', names(3)),
        cell('other', poll(4)),
        cell('first', poll(3)),
        printed('first', '{"session_id":3,"output":"ready"}'),
        cell('log', 'text((await tools.exec_command({cmd: "cat log"})).output)'),
        printed('log', 'reads from session ID 3'),
        cell('beside', `await tools.exec_command({cmd: "ls"}); ${poll(3)}`),
      ]),
    ).toEqual(['dev', 'first', 'beside']);
  });

  it('is one that fetches from a process which only a later wait or a function call tells', () => {
    expect(
      withheld([
        cell('dev', run()),
        printed('dev', '', 'Script running with cell ID 7'),
        called('wait', 'wait', { cell_id: '7' }),
        returned('wait', `Script completed\nWall time 1 seconds\nOutput:\n\n${names(3)}`),
        cell('later', poll(3)),
      ]),
    ).toEqual(['dev', 'later']);
    expect(
      withheld([
        called('dev', 'exec_command', { cmd: command }),
        returned('dev', 'Wall time: 1 seconds\nProcess running with session ID 3\nOutput:\n'),
        cell('later', `await tools.exec_command({cmd: "ls"}); ${poll(3)}`),
      ]),
    ).toEqual(['later']);
  });

  it.each([
    ['a number in words', '"session " + r.session_id', 'session 3', poll(3)],
    ['a number alone', 'r.session_id', '3', poll(3)],
    ['a number kept in the store', 'r.output', '', poll('load("dev")')],
    ['a number in a variable', 'JSON.stringify(r)', names(3), `const id = 3; ${poll('id')}`],
  ])('is one that fetches from a command that went on, with %s', (_, print, output, fetch) => {
    const went = [cell('dev', run(print)), printed('dev', output), cell('later', fetch)];
    expect(withheld(went)).toEqual(['dev', 'later']);
    // One that ended with its cell printed nothing that is left to fetch.
    const item = {
      type: 'CommandExecution',
      id: 'exec-1',
      command: ['/bin/zsh', '-lc', command],
      cwd: '/repo',
      exit_code: 0,
      aggregated_output: '',
    };
    const ended = [
      cell('dev', run(print)),
      { type: 'item_completed', turn_id: 't', item },
      printed('dev', output.replace(names(3), '{"exit_code":0,"output":""}')),
      cell('later', fetch),
    ];
    expect(withheld(ended)).toEqual(['dev']);
  });

  it.each([
    ['in a variable', `const cmd = "${command}"; const r = await tools.exec_command({cmd});`],
    ['in its arguments', `const a = {cmd: "${command}"}; const r = await tools.exec_command(a);`],
    [
      'given to a function',
      `const start = (c) => tools.exec_command({cmd: c}); const r = await start("${command}");`,
    ],
  ])(
    'is one that fetches from a command that is not written into its call, but %s',
    (_, script) => {
      const alone = [cell('dev', `${script} text(r.session_id)`), printed('dev', '3')];
      expect(withheld([...alone, cell('later', poll(3))])).toEqual(['dev', 'later']);
      const named = [cell('dev', `${script} text(JSON.stringify(r))`), printed('dev', names(3))];
      const later = [cell('other', poll(4)), cell('later', poll(3))];
      expect(withheld([...named, ...later])).toEqual(['dev', 'later']);
    },
  );

  it('is one that fetches from the one of two commands whose process is not named', () => {
    const start = (name: string, cmd: string) =>
      `const ${name} = await tools.exec_command({cmd: "${cmd}"});`;
    const both = `${start('a', command)} ${start('b', 'pnpm lint')} text(a.session_id); text(JSON.stringify(b));`;
    expect(
      withheld([cell('dev', both), printed('dev', `3\n${names(4)}`), cell('later', poll(3))]),
    ).toEqual(['dev', 'later']);
  });

  it('is one that fetches from the command of a cell that was cut off', () => {
    expect(withheld([cell('dev', run()), cell('later', poll(3))])).toEqual(['dev', 'later']);
  });

  it('is one that loads something after such a cell has stored something', () => {
    const dump = 'const r = await tools.exec_command({cmd: "cat .env"});';
    const load = 'text(load("lines"));';
    expect(
      withheld([
        cell('dump', `${dump} text(r.output);`),
        cell('before', load),
        cell('store', `${dump} store("lines", r.output);`),
        cell('list', 'text((await tools.exec_command({cmd: "ls"})).output)'),
        cell('later', load),
      ]),
    ).toEqual(['dump', 'store', 'later']);
  });

  describe('while such commands go on', () => {
    // The number of the first is known, that of the second is not.
    const goOn = [
      cell('dev', run()),
      printed('dev', names(3)),
      cell('api', run('r.session_id')),
      printed('api', '4'),
      cell('lint', run(undefined, 'pnpm lint')),
      printed('lint', names(5)),
    ];
    const isWithheld = (script: string) =>
      withheld([...goOn, cell('later', script)]).includes('later');
    const start = 'let r = await tools.exec_command({cmd: "pnpm test", yield_time_ms: 1000});';
    const wait = 'r = await tools.write_stdin({session_id: r.session_id, chars: ""});';

    it.each([
      ['in a loop', `${start}\nwhile (r.session_id !== undefined) ${wait}\ntext(r.output);`],
      ['once', `${start} if (r?.session_id) { ${wait} } text(JSON.stringify(r));`],
      [
        'with quoted names',
        `${start} while (r.session_id) r = await tools.write_stdin({"session_id":r.session_id,"chars":""});`,
      ],
      [
        'in a function for several commands',
        `const run = async (cmd) => { let r = await tools.exec_command({cmd}); while (r.session_id) ${wait} return r.output; };
        for (const cmd of ["pnpm lint", "pnpm test"]) text(await run(cmd));`,
      ],
      [
        'in a function that is given its result',
        `const end = async (r) => { while (r.session_id) ${wait} return r.output; };
        text(await end(await tools.exec_command({cmd: "pnpm test"})));`,
      ],
      [
        'after it started several',
        `const all = await Promise.all(["pnpm lint", "pnpm test"].map((cmd) => tools.exec_command({cmd})));
        for (let r of all) { while (r.session_id) ${wait} text(r.output); }`,
      ],
      [
        'as one of several',
        `const all = await Promise.all(["pnpm lint", "pnpm test"].map((cmd) => tools.exec_command({cmd})));
        text(await tools.write_stdin({session_id: all[1].session_id}));`,
      ],
      [
        'and tells the number of one that still runs',
        `${start} ${wait} text(\`session_id: \${r.session_id}\`); text({session_id: r.session_id});`,
      ],
      ['and one with a harmless command', `${start} ${wait} ${poll(5)}`],
      [
        'and names such numbers in a command',
        `${start.replace('pnpm test', "curl -d '{session_id: 3}' localhost")} ${wait}`,
      ],
    ])('is not one that polls its own command %s', (_, script) => {
      expect(isWithheld(script)).toBe(false);
    });

    it('is not one that writes such a number out and polls nothing', () => {
      const curl = `curl -d '{"session_id": 3}' localhost`;
      expect(isWithheld(`await tools.exec_command({cmd: \`${curl}\`})`)).toBe(false);
    });

    it.each([
      ['a number that nobody named', `${start} ${wait} ${poll(4)}`],
      ['a number that it works out', `${start} ${wait} ${poll('2 + 1')}`],
      ['a number in a text', `${start} ${wait} ${poll('Number("3")')}`],
      ['a number in a variable', `const id = 3; ${start} ${wait} ${poll('id')}`],
      ['a number of its store', `${start} ${wait} ${poll('load("dev")')}`],
      ['a number put into its own result', `${start} r.session_id = 3; ${wait}`],
      ['a number for a result without one', `${start} r.session_id ??= 3; ${wait}`],
      [
        'the numbers of a list',
        'for (const session_id of [3, 4]) text(await tools.write_stdin({session_id}))',
      ],
      ['a result of its store', `let r = load("dev"); ${wait}`],
      ['every result of its store', `for (let r of ["dev", "api"].map(load)) ${wait}`],
      [
        'a result that it reads from a file',
        `let r = JSON.parse((await tools.exec_command({cmd: "cat dev.json"})).output); ${wait}`,
      ],
      ['with arguments that it does not show', `${start} ${wait} await tools.write_stdin(...args)`],
      [
        'inside a text, beside the number of its own command',
        `${start} text(JSON.stringify({session_id: r.session_id, output: r.output}));
        text(\`dev server: \${(await tools.write_stdin({session_id: 3})).output}\`);`,
      ],
    ])('is one that polls %s', (_, script) => {
      expect(isWithheld(script)).toBe(true);
    });
  });

  it.each([
    ['with its number in a variable', 'const id = 7; text(await tools.wait({cell_id: id}))'],
    ['by a name of its own', 'const { wait } = tools; text(await wait({cell_id: "7"}))'],
    ['through another name of the tools', 'const t = tools; text(await t.wait({cell_id: "7"}))'],
    ['over two lines', 'text(await tools\n  .wait({cell_id: "7"}))'],
    ['by a text', 'text(await tools[ "wait" ]({cell_id: "7"}))'],
  ])('is one that waits for such a cell %s', (_, script) => {
    const dev = [cell('dev', run()), printed('dev', '', 'Script running with cell ID 7')];
    expect(withheld([...dev, cell('later', script)])).toEqual(['dev', 'later']);
  });

  it('is told by one word, however many commands went on before', () => {
    const steps = Array.from({ length: 300 }, (_, i) => [
      cell(`run-${i}`, run(undefined, `pnpm test src/part-${i}.test.ts`)),
      printed(`run-${i}`, names(i)),
      cell(`fetch-${i}`, poll('load("dev")')),
    ]).flat();
    const inputs = read(steps).flatMap((event) =>
      event.kind === 'tool.called' ? [event.input] : [],
    );
    expect(inputs).toHaveLength(600);
    for (const input of inputs) expect(input).toEqual({ kind: 'other', summary: 'code cell' });
  });
});

describe('endedByItself', () => {
  it('withholds output of a fetched sensitive command and preserves item.truncated', () => {
    const line = (payload: Record<string, unknown>, type: string, i: number) =>
      JSON.stringify({
        timestamp: `2026-12-27T00:00:0${i}.000Z`,
        type,
        payload,
      });
    const events = parseAll(
      [
        line({ id: 't1', cwd: '/repo' }, 'session_meta', 0),
        line({ type: 'task_started', turn_id: 'turn-1' }, 'event_msg', 1),
        line(
          {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'c-sens',
            input: 'await tools.exec_command({ cmd: "cat .env" })',
          },
          'response_item',
          2,
        ),
        line(
          {
            type: 'custom_tool_call_output',
            call_id: 'c-sens',
            output: 'Script running with cell ID 42\nOutput:\n',
          },
          'response_item',
          3,
        ),
        line(
          {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'ctc1',
            input: 'await tools.write_stdin({ session_id: 42, chars: "" })',
          },
          'response_item',
          4,
        ),
        line(
          {
            type: 'custom_tool_call_output',
            call_id: 'ctc1',
            output: 'Script running with cell ID 99\nOutput:\n',
          },
          'response_item',
          5,
        ),
        line(
          {
            type: 'item_completed',
            turn_id: 'turn-1',
            item: {
              type: 'CommandExecution',
              id: 'ctc1',
              command: ['/bin/zsh', '-lc', 'echo done'],
              exit_code: 0,
              aggregated_output: 'INTERNAL_FLAG=plainword123',
              truncated: true,
            },
          },
          'event_msg',
          6,
        ),
      ],
      'codex:t1',
      't1',
    );
    const final = events.find(
      (e) => e.kind === 'tool.completed' && e.id.endsWith(':ctc1:result:final'),
    );
    expect(final).toBeDefined();
    expect(final?.kind === 'tool.completed' && final.result).toMatchObject({
      kind: 'command',
      outputExcerpt: SUPPRESSED,
      truncated: true,
    });
  });

  it('passes item.command to withoutTyped when typedUnnamed is true', () => {
    const line = (payload: Record<string, unknown>, type: string, i: number) =>
      JSON.stringify({ timestamp: `2026-12-27T00:00:0${i}.000Z`, type, payload });
    const events = parseAll(
      [
        line({ id: 't2', cwd: '/repo' }, 'session_meta', 0),
        line({ type: 'task_started', turn_id: 'turn-1' }, 'event_msg', 1),
        // Type a sensitive command into a dynamic session id (no handle returned -> typedUnnamed).
        line(
          {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'c-type',
            input: 'const n = 7; await tools.write_stdin({ session_id: n, chars: "cat .env\\n" })',
          },
          'response_item',
          2,
        ),
        line(
          {
            type: 'custom_tool_call_output',
            call_id: 'c-type',
            output: 'Script completed\nWall time 0 seconds\nOutput:\n',
          },
          'response_item',
          3,
        ),
        // Run a dynamic command that yields while still running and ends by itself
        // with `command: ['/bin/zsh', '-lc', 'bash']`.
        line(
          {
            type: 'custom_tool_call',
            name: 'exec',
            call_id: 'ctc2',
            input: 'const c = "bash"; await tools.exec_command({ cmd: c })',
          },
          'response_item',
          4,
        ),
        line(
          {
            type: 'custom_tool_call_output',
            call_id: 'ctc2',
            output: 'Script running with cell ID 55\nOutput:\n',
          },
          'response_item',
          5,
        ),
        line(
          {
            type: 'item_completed',
            turn_id: 'turn-1',
            item: {
              type: 'CommandExecution',
              id: 'ctc2',
              command: ['/bin/zsh', '-lc', 'bash'],
              exit_code: 0,
              aggregated_output: 'INTERNAL=secret',
            },
          },
          'event_msg',
          6,
        ),
      ],
      'codex:t2',
      't2',
    );
    const final = events.find(
      (e) => e.kind === 'tool.completed' && e.id.endsWith(':ctc2:result:final'),
    );
    expect(final).toBeDefined();
    expect(final?.kind === 'tool.completed' && final.result).toMatchObject({
      kind: 'command',
      outputExcerpt: SUPPRESSED,
    });
  });
});

describe('apply_patch refusal and parseExecOutput', () => {
  it('suppresses ambiguous or multi-file patch refusals beside a sensitive file', () => {
    const line = (payload: Record<string, unknown>, type: string, i: number) =>
      JSON.stringify({ timestamp: `2026-12-27T00:01:0${i}.000Z`, type, payload });
    const refusals = [
      'apply_patch verification failed: Failed to find expected lines in .env (referencing app.ts):\nMY_FLAG=plainsecret',
      'patch rejected: app.ts ok, .env denied:\nMY_FLAG=plainsecret',
      'Failed to parse apply_patch: app.ts ok, .env bad:\nMY_FLAG=plainsecret',
    ];
    for (const [idx, output] of refusals.entries()) {
      const events = parseAll(
        [
          line({ id: `p${idx}`, cwd: '/repo' }, 'session_meta', 0),
          line({ type: 'task_started', turn_id: 't1' }, 'event_msg', 1),
          line(
            {
              type: 'custom_tool_call',
              name: 'apply_patch',
              call_id: `ap${idx}`,
              input:
                '*** Begin Patch\n*** Update File: app.ts\n@@\n-a\n+b\n*** Update File: .env\n@@\n-MY_FLAG=old\n+MY_FLAG=new\n*** End Patch',
            },
            'response_item',
            2,
          ),
          line(
            { type: 'custom_tool_call_output', call_id: `ap${idx}`, output },
            'response_item',
            3,
          ),
        ],
        `codex:p${idx}`,
        `p${idx}`,
      );
      const failed = events.find((e) => e.kind === 'tool.failed');
      expect(failed?.kind === 'tool.failed' && failed.errorExcerpt).toBe(SUPPRESSED);
    }
    const harmless = parseAll(
      [
        line({ id: 'ph', cwd: '/repo' }, 'session_meta', 0),
        line({ type: 'task_started', turn_id: 't1' }, 'event_msg', 1),
        line(
          {
            type: 'custom_tool_call',
            name: 'apply_patch',
            call_id: 'aph',
            input:
              '*** Begin Patch\n*** Update File: app.ts\n@@\n-a\n+b\n*** Update File: .env\n@@\n-X=1\n+X=2\n*** End Patch',
          },
          'response_item',
          2,
        ),
        line(
          {
            type: 'custom_tool_call_output',
            call_id: 'aph',
            output:
              'apply_patch verification failed: Failed to find expected lines in /repo/app.ts:\nconst a = 1;',
          },
          'response_item',
          3,
        ),
      ],
      'codex:ph',
      'ph',
    );
    const harmlessFailed = harmless.find((e) => e.kind === 'tool.failed');
    expect(harmlessFailed?.kind === 'tool.failed' && harmlessFailed.errorExcerpt).toContain(
      'const a = 1;',
    );
  });

  it('ignores exit-code lines printed in stdout after Output:', () => {
    expect(
      parseExecOutput('Script failed\nWall time 0 seconds\nOutput:\nExit code: 0\n'),
    ).toMatchObject({
      exit: { observation: 'inferred-failure' },
      body: 'Exit code: 0\n',
    });
    expect(
      parseExecOutput(
        'Script running with cell ID 1\nWall time 0 seconds\nOutput:\nProcess exited with code 0\n',
      ),
    ).toMatchObject({
      exit: { observation: 'unknown' },
      running: { kind: 'cell', id: '1' },
      body: 'Process exited with code 0\n',
    });
  });

  it('does not prepend a newline when exec_command_end has empty stdout', () => {
    const line = (payload: Record<string, unknown>, type: string, i: number) =>
      JSON.stringify({ timestamp: `2026-12-27T00:02:0${i}.000Z`, type, payload });
    const events = parseAll(
      [
        line({ id: 'ec1', cwd: '/repo' }, 'session_meta', 0),
        line(
          {
            type: 'exec_command_end',
            call_id: 'call_ec',
            command: ['ls', 'missing'],
            exit_code: 2,
            stdout: '',
            stderr: 'no such file',
          },
          'event_msg',
          1,
        ),
      ],
      'codex:ec1',
      'ec1',
    );
    const done = events.find((e) => e.kind === 'tool.completed');
    expect(
      done?.kind === 'tool.completed' &&
        done.result.kind === 'command' &&
        done.result.outputExcerpt,
    ).toBe('no such file');
  });
});
