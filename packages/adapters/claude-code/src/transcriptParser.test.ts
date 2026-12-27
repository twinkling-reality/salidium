import { textId } from '@salidium/adapter-kit';
import { applyEvent, createInitialState, projectSession } from '@salidium/core';
import {
  type CanonicalEvent,
  CanonicalEventSchema,
  makeSessionId,
  type StoredEvent,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from './claudeCodeAdapter.ts';
import { parseClaudeCodeHookPayload } from './hookPayloads.ts';
import { buildSyntheticTranscript } from './testing/syntheticTranscript.ts';

function parseAll(
  lines: string[],
  sessionId: string,
  providerSessionId: string,
  path = '/tmp/x.jsonl',
): CanonicalEvent[] {
  const parser = claudeCodeAdapter.createRecordParser({
    sessionId,
    providerSessionId,
    path,
    observedAt: '2026-08-19T00:00:00.000Z',
  });
  return lines.flatMap((l, i) => parser.parseRecord(l, i));
}

describe('ClaudeCodeTranscriptParser', () => {
  const { sessionId: pid, lines, ids } = buildSyntheticTranscript();
  const sessionId = makeSessionId('claude-code', pid);
  const events = parseAll(lines, sessionId, pid);

  it('produces schema-valid canonical events for every record and warns on malformed lines', () => {
    for (const e of events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('session.started');
    expect(kinds.filter((k) => k === 'turn.started')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'tool.called')).toHaveLength(8);
    expect(kinds.filter((k) => k === 'tool.completed')).toHaveLength(7);
    expect(kinds.filter((k) => k === 'tool.failed')).toHaveLength(1);
    expect(kinds.filter((k) => k === 'plan.updated')).toHaveLength(2);
    expect(kinds).toContain('compaction');
    // Timestamp-free provider bookkeeping is ignored rather than stored as a permanent malformed
    // warning. A name the person gave takes the time of the record before it.
    expect(kinds.filter((k) => k === 'ingest.warning')).toHaveLength(1);
    expect(
      events
        .filter((e) => e.kind === 'session.updated')
        .some((e) => e.kind === 'session.updated' && e.title === 'Login session refresh fix'),
    ).toBe(true);
    // Compaction summaries and meta prompts are not turns.
    expect(
      events
        .filter((e) => e.kind === 'turn.started')
        .map((e) => e.kind === 'turn.started' && e.prompt),
    ).toEqual([
      'Fix login session handling so concurrent refreshes do not interfere',
      'Also add a regression test',
    ]);
    expect(
      events
        .filter((event) => event.source.ref?.recordId)
        .every((event) => event.source.ref?.recordHash?.startsWith('sha256:')),
    ).toBe(true);
  });

  it('still warns when a canonical record family has no timestamp', () => {
    const warning = parseAll(
      [JSON.stringify({ type: 'user', message: { role: 'user', content: 'hello' } })],
      sessionId,
      pid,
    );
    expect(warning).toHaveLength(1);
    expect(warning[0]).toMatchObject({ kind: 'ingest.warning', code: 'malformed-record' });
  });

  it.each([
    ['mode', { mode: 'default' }],
    ['permission-mode', { permissionMode: 'default' }],
    ['pr-link', { prNumber: 1 }],
    ['file-history-snapshot', { messageId: 'm1', snapshot: {} }],
    ['bridge-session', { bridgeSessionId: 'b1' }],
    ['session-owner', { accountUuid: 'a1', organizationUuid: 'o1', via: 'login' }],
    ['data-flow-records', { v: 1, records: [{ response_id: 'r1' }] }],
  ])('tells nothing of the kind %s, which is for Claude Code itself', (type, more) => {
    const told = (timestamp?: string) =>
      parseAll([JSON.stringify({ type, sessionId: pid, timestamp, ...more })], sessionId, pid);
    expect([told(), told('2026-08-19T00:00:00.000Z')]).toEqual([[], []]);
  });

  it('maps tool shapes precisely', () => {
    const edit = events.find((e) => e.kind === 'tool.completed' && e.callId === ids.edit1);
    expect(
      edit?.kind === 'tool.completed' &&
        edit.result.kind === 'fileChanges' &&
        edit.result.changes[0],
    ).toMatchObject({ change: 'update', linesAdded: 2, linesRemoved: 1, applied: true });
    const write = events.find((e) => e.kind === 'tool.completed' && e.callId === ids.write1);
    expect(
      write?.kind === 'tool.completed' &&
        write.result.kind === 'fileChanges' &&
        write.result.changes[0],
    ).toMatchObject({ change: 'add', linesAdded: 1, linesRemoved: 0 });
    const fail = events.find((e) => e.kind === 'tool.failed');
    expect(fail).toMatchObject({
      callId: ids.bashFail,
      cause: 'error',
      exit: { code: 1, observation: 'explicit' },
    });
    const ok = events.find((e) => e.kind === 'tool.completed' && e.callId === ids.bash2);
    expect(ok?.kind === 'tool.completed' && ok.result.kind === 'command' && ok.result.exit).toEqual(
      { observation: 'inferred-success', answer: 0 },
    );
    const agent = events.find((e) => e.kind === 'tool.completed' && e.callId === ids.agent1);
    expect(agent?.kind === 'tool.completed' && agent.result).toMatchObject({
      kind: 'subagent',
      status: 'launched',
      agentId: 'ab12cd34ef56ab78c',
    });
    const plan = events.filter((e) => e.kind === 'plan.updated');
    expect(plan[0]?.kind === 'plan.updated' && plan[0].items[0]).toMatchObject({
      id: '1',
      status: 'pending',
    });
    expect(plan[1]?.kind === 'plan.updated' && plan[1].items[0]).toMatchObject({
      id: '1',
      status: 'in_progress',
    });
    const ends = events.filter((e) => e.kind === 'turn.ended');
    expect(ends[0]).toMatchObject({ outcome: 'completed', turnId: ids.promptId });
    expect(ends[0]?.kind === 'turn.ended' && ends[0].lastMessage).toBeUndefined(); // thinking-only end record
    expect(ends[1]?.kind === 'turn.ended' && ends[1].lastMessage).toContain('45/45 tests pass');
    expect(ends[2]).toMatchObject({ outcome: 'interrupted', turnId: ids.promptId2 });
  });

  it('reduces into the expected semantic state', () => {
    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: pid,
    });
    let seq = 0;
    const changes = events.flatMap((e) => applyEvent(state, { ...e, seq: seq++ } as StoredEvent));
    expect(state.turns).toHaveLength(2);
    expect(state.turns[0]?.outcome).toBe('completed');
    expect(state.turns[1]?.outcome).toBe('interrupted');
    expect(state.counters.filesChanged).toBe(2);
    expect(state.verifications.map((v) => v.outcome)).toEqual(['fail', 'pass']);
    expect(state.verifications[0]?.outcomeEpistemic).toBe('observed');
    expect(state.verifications[1]?.outcomeEpistemic).toBe('inferred');
    expect(state.plan.items).toEqual([
      {
        id: '1',
        text: 'Move refresh ownership into SessionManager',
        status: 'in_progress',
        activeForm: 'Moving refresh ownership',
      },
    ]);
    expect(state.title).toBe('Login session refresh fix');
    expect(state.model).toBe('claude-opus-5');
    expect(state.counters.compactions).toBe(1);
    expect(state.counters.ingestWarnings).toBe(1);
    const view = projectSession(state);
    expect(view.left.items.map((i) => i.text)).toContain(
      'Move refresh ownership into SessionManager',
    );
    const summaries = changes.map((c) => c.summary);
    expect(summaries).toContain('Changed SessionManager.ts (+2 −1)');
    expect(summaries).toContain('3 of 45 tests failed (vitest)');
    expect(summaries).toContain('45/45 tests passed (vitest)');
    expect(summaries).toContain('Now: Moving refresh ownership');
  });

  it('normalizes explicit offsets and emits stable ingest-time warnings for bad timestamps', () => {
    const valid = JSON.stringify({
      type: 'user',
      timestamp: '2026-08-19T08:34:56.7-04:00',
      uuid: 'u-offset',
      promptId: 'p-offset',
      cwd: '/repo',
      message: { role: 'user', content: 'test offset handling' },
    });
    const normalized = parseAll([valid], sessionId, pid);
    expect(normalized.length).toBeGreaterThan(0);
    expect(normalized.every((event) => event.ts === '2026-08-19T12:34:56.700Z')).toBe(true);

    const bad = (timestamp?: string) =>
      JSON.stringify({
        type: 'user',
        ...(timestamp === undefined ? {} : { timestamp }),
        uuid: 'u-bad',
        cwd: '/repo',
        message: { role: 'user', content: 'must not become a turn' },
      });
    const warnings = parseAll(
      [bad(), bad('2026-08-19T12:34:56'), bad('08/19/2026 12:34:56')],
      sessionId,
      pid,
    );
    expect(warnings).toHaveLength(3);
    expect(warnings.every((event) => event.kind === 'ingest.warning')).toBe(true);
    expect(warnings.every((event) => event.ts === '2026-08-19T00:00:00.000Z')).toBe(true);
    expect(warnings.map((event) => event.id)).toEqual([
      `${sessionId}#ingest:warning:main:0`,
      `${sessionId}#ingest:warning:main:1`,
      `${sessionId}#ingest:warning:main:2`,
    ]);
  });

  it('deterministically reconciles channel-specific hook and transcript tool observations', () => {
    const receivedAt = '2026-08-16T10:31:00.000Z';
    const hookEvents = [
      parseClaudeCodeHookPayload(
        {
          session_id: pid,
          hook_event_name: 'PreToolUse',
          prompt_id: ids.promptId,
          tool_name: 'Edit',
          tool_use_id: ids.edit1,
          tool_input: {
            file_path: '/repo/app/src/auth/SessionManager.ts',
            old_string: 'a',
            new_string: 'b',
          },
          cwd: '/repo/app',
          transcript_path: '/tmp/x.jsonl',
        },
        { receivedAt },
      ),
      parseClaudeCodeHookPayload(
        {
          session_id: pid,
          hook_event_name: 'PostToolUse',
          prompt_id: ids.promptId,
          tool_name: 'Edit',
          tool_use_id: ids.edit1,
          tool_input: { file_path: '/repo/app/src/auth/SessionManager.ts' },
          tool_response: {
            filePath: '/repo/app/src/auth/SessionManager.ts',
            structuredPatch: [
              {
                oldStart: 2,
                oldLines: 3,
                newStart: 2,
                newLines: 4,
                lines: [' a', '-b', '+c', '+d', ' e'],
              },
            ],
            userModified: false,
          },
          duration_ms: 12.4,
        },
        { receivedAt },
      ),
      parseClaudeCodeHookPayload(
        {
          session_id: pid,
          hook_event_name: 'Stop',
          prompt_id: ids.promptId,
          last_assistant_message: 'done',
          stop_hook_active: false,
        },
        { receivedAt },
      ),
      parseClaudeCodeHookPayload(
        {
          session_id: pid,
          hook_event_name: 'SessionStart',
          source: 'startup',
          cwd: '/repo/app',
          model: 'claude-opus-5',
          transcript_path: '/tmp/x.jsonl',
        },
        { receivedAt },
      ),
      parseClaudeCodeHookPayload(
        {
          session_id: pid,
          hook_event_name: 'PostToolUseFailure',
          prompt_id: ids.promptId,
          tool_name: 'Bash',
          tool_use_id: ids.bashFail,
          tool_input: { command: 'pnpm vitest run' },
          error: 'Exit code 1\nTests  3 failed | 42 passed (45)',
          duration_ms: 1500,
        },
        { receivedAt },
      ),
      parseClaudeCodeHookPayload(
        {
          session_id: pid,
          hook_event_name: 'TaskCreated',
          task_id: '1',
          task_subject: 'Move refresh ownership into SessionManager',
        },
        { receivedAt },
      ),
    ].flat();
    for (const e of hookEvents) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    const transcriptIds = new Set(events.map((e) => e.id));
    const hookTools = hookEvents.filter(
      (event) =>
        event.kind === 'tool.called' ||
        event.kind === 'tool.completed' ||
        event.kind === 'tool.failed',
    );
    expect(hookTools.every((event) => event.id.endsWith(':hook'))).toBe(true);
    expect(hookTools.every((event) => !transcriptIds.has(event.id))).toBe(true);

    const reconcileEdit = (hookFirst: boolean) => {
      const transcriptPair = events.filter(
        (event) =>
          'callId' in event &&
          event.callId === ids.edit1 &&
          (event.kind === 'tool.called' || event.kind === 'tool.completed'),
      );
      const hookPair = hookEvents.filter(
        (event) =>
          'callId' in event &&
          event.callId === ids.edit1 &&
          (event.kind === 'tool.called' || event.kind === 'tool.completed'),
      );
      const state = createInitialState({
        sessionId,
        provider: 'claude-code',
        providerSessionId: pid,
      });
      const ordered = hookFirst
        ? [...hookPair, ...transcriptPair]
        : [...transcriptPair, ...hookPair];
      ordered.forEach((event, seq) => {
        applyEvent(state, { ...event, seq } as StoredEvent);
      });
      const activity = state.activities[ids.edit1 ?? ''];
      const file = state.files['/repo/app/src/auth/SessionManager.ts'];
      return {
        activity: {
          title: activity?.title,
          input: activity?.input,
          startedAt: activity?.startedAt,
          endedAt: activity?.endedAt,
          durationMs: activity?.durationMs,
          result: activity?.result,
          eventIds: activity?.eventIds,
        },
        file: file && {
          linesAdded: file.linesAdded,
          linesRemoved: file.linesRemoved,
          lastChangedAt: file.lastChangedAt,
          lastHunks: file.lastHunks,
        },
        counters: {
          filesChanged: state.counters.filesChanged,
          linesAdded: state.counters.linesAdded,
          linesRemoved: state.counters.linesRemoved,
        },
      };
    };
    const hookFirstEdit = reconcileEdit(true);
    const transcriptFirstEdit = reconcileEdit(false);
    expect(hookFirstEdit).toEqual(transcriptFirstEdit);
    expect(hookFirstEdit.activity.durationMs).toBe(2000);
    expect(hookFirstEdit.file?.lastHunks?.[0]?.lines).toContain('+  await this.lock.acquire();');

    const reconcileFailure = (hookFirst: boolean) => {
      const transcriptPair = events.filter(
        (event) =>
          'callId' in event &&
          event.callId === ids.bashFail &&
          (event.kind === 'tool.called' || event.kind === 'tool.failed'),
      );
      const hookFailure = hookEvents.filter(
        (event) => event.kind === 'tool.failed' && event.callId === ids.bashFail,
      );
      const state = createInitialState({
        sessionId,
        provider: 'claude-code',
        providerSessionId: pid,
      });
      const ordered = hookFirst
        ? [...hookFailure, ...transcriptPair]
        : [...transcriptPair, ...hookFailure];
      ordered.forEach((event, seq) => {
        applyEvent(state, { ...event, seq } as StoredEvent);
      });
      const activity = state.activities[ids.bashFail ?? ''];
      return {
        status: activity?.status,
        input: activity?.input,
        errorExcerpt: activity?.errorExcerpt,
        exit: activity?.exit,
        durationMs: activity?.durationMs,
        eventIds: activity?.eventIds,
        verification: state.verifications.map(
          ({ seq: _seq, startSeq: _startSeq, ...verification }) => verification,
        ),
      };
    };
    expect(reconcileFailure(true)).toEqual(reconcileFailure(false));
    // Turn ends deliberately do not share ids across channels (each end_turn record is its own
    // event); the reducer ends the turn once and merges the final message.
    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: pid,
    });
    let seq = 0;
    const turnStart = events.find((e) => e.kind === 'turn.started' && e.turnId === ids.promptId);
    for (const e of [
      turnStart,
      ...hookEvents.filter((e) => e.kind === 'turn.ended'),
      ...events.filter((e) => e.kind === 'turn.ended' && e.turnId === ids.promptId),
    ])
      if (e) applyEvent(state, { ...e, seq: seq++ } as StoredEvent);
    expect(state.turns).toHaveLength(1);
    // A stop hook can send the agent back to work, so an account that is later and different counts.
    expect(state.turns[0]?.lastMessage).toMatch(/^## Summary/);
    const post = hookEvents.find((e) => e.kind === 'tool.completed');
    expect(post?.kind === 'tool.completed' && post.durationMs).toBe(12);
    expect(
      claudeCodeAdapter.transcriptPathFromHook({
        session_id: pid,
        transcript_path: '/tmp/x.jsonl',
        cwd: '/repo/app',
        hook_event_name: 'SessionStart',
      }),
    ).toEqual({
      sessionId,
      path: '/tmp/x.jsonl',
      cwd: '/repo/app',
      agentPath: undefined,
      agentId: undefined,
    });
  });

  it('matches session files and subagent files by path', () => {
    expect(
      claudeCodeAdapter.matchSessionFile(
        '/Users/me/.claude/projects/-Users-me-app/11111111-2222-4333-8444-555555555555.jsonl',
      ),
    ).toEqual({ sessionId, providerSessionId: pid });
    expect(
      claudeCodeAdapter.matchSessionFile(
        '/Users/me/.claude/projects/-Users-me-app/11111111-2222-4333-8444-555555555555/subagents/agent-abc123.jsonl',
      ),
    ).toEqual({ sessionId, providerSessionId: pid, agentId: 'abc123' });
    expect(
      claudeCodeAdapter.matchSessionFile(
        '/Users/me/.claude/projects/-Users-me-app/11111111-2222-4333-8444-555555555555/subagents/workflows/wf_1/agent-abc123.jsonl',
      )?.agentId,
    ).toBe('abc123');
    expect(
      claudeCodeAdapter.matchSessionFile(
        'C:\\Users\\me\\.claude\\projects\\-Users-me-app\\11111111-2222-4333-8444-555555555555.jsonl',
      ),
    ).toEqual({ sessionId, providerSessionId: pid });
    expect(
      claudeCodeAdapter.matchSessionFile(
        'C:\\Users\\me\\.claude\\projects\\-Users-me-app\\11111111-2222-4333-8444-555555555555\\subagents\\workflows\\wf_1\\agent-abc123.jsonl',
      ),
    ).toEqual({ sessionId, providerSessionId: pid, agentId: 'abc123' });
    expect(
      claudeCodeAdapter.matchSessionFile(
        '/Users/me/.claude/projects/-Users-me-app/11111111-2222-4333-8444-555555555555/tool-results/toolu_1.txt',
      ),
    ).toBeUndefined();
  });

  it('extracts approved ExitPlanMode plans from toolUseResult.plan (>=2.1) and input.plan (2.0), ignoring rejected plans', () => {
    const asstExit = (uuid: string, callId: string, input: Record<string, unknown>) =>
      JSON.stringify({
        type: 'assistant',
        uuid,
        timestamp: '2026-08-19T12:00:00.000Z',
        cwd: '/repo/app',
        sessionId: pid,
        version: '2.1.233',
        message: {
          role: 'assistant',
          model: 'claude-opus-5',
          id: `msg_${uuid}`,
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: callId, name: 'ExitPlanMode', input }],
        },
      });
    const userRes = (
      uuid: string,
      callId: string,
      isError: boolean,
      content: string,
      toolUseResult: unknown,
    ) =>
      JSON.stringify({
        type: 'user',
        uuid,
        timestamp: '2026-08-19T12:00:02.000Z',
        promptId: 'p-plan',
        cwd: '/repo/app',
        sessionId: pid,
        version: '2.1.233',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: callId, content, is_error: isError }],
        },
        toolUseResult,
      });

    // Claude >=2.1 checklist plan in toolUseResult.plan
    const v21Events = parseAll(
      [
        asstExit('a-p1', 'call_exit_v21', {}),
        userRes('u-p1', 'call_exit_v21', false, 'User approved plan', {
          plan: '# Refactor Auth\n\nSerialize refreshes.\n\n- [x] Audit callers\n- [ ] Add mutex',
        }),
      ],
      sessionId,
      pid,
    );
    for (const e of v21Events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    const v21Plan = v21Events.find((e) => e.kind === 'plan.updated');
    expect(v21Plan).toMatchObject({
      id: `${sessionId}#plan:call_exit_v21`,
      kind: 'plan.updated',
      mode: 'replace',
      explanation: 'Refactor Auth: Serialize refreshes.',
      items: [
        { id: textId('plan', 'audit callers'), text: 'Audit callers', status: 'completed' },
        { id: textId('plan', 'add mutex'), text: 'Add mutex', status: 'pending' },
      ],
    });

    // Claude 2.0 numbered steps in input.plan + prose-only fallback
    const v20Events = parseAll(
      [
        asstExit('a-p2', 'call_exit_v20', {
          plan: '## Migration Plan\n1. Add schema migration\n2. Backfill cursors',
        }),
        userRes('u-p2', 'call_exit_v20', false, 'Plan approved', {}),
        asstExit('a-p3', 'call_exit_prose', {
          plan: 'Update retry jitter constant to 250ms in src/retry.ts.',
        }),
        userRes('u-p3', 'call_exit_prose', false, 'Plan approved', {}),
        asstExit('a-p4', 'call_exit_rej', { plan: '# Rejected\n- [ ] Never run' }),
        userRes('u-p4', 'call_exit_rej', true, 'User rejected tool use', 'User rejected tool use'),
      ],
      sessionId,
      pid,
    );
    for (const e of v20Events) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    const plans = v20Events.filter((e) => e.kind === 'plan.updated');
    expect(plans).toHaveLength(2);
    expect(plans[0]).toMatchObject({
      mode: 'replace',
      explanation: 'Migration Plan',
      items: [
        {
          id: textId('plan', 'add schema migration'),
          text: 'Add schema migration',
          status: 'pending',
        },
        { id: textId('plan', 'backfill cursors'), text: 'Backfill cursors', status: 'pending' },
      ],
    });
    expect(plans[1]).toMatchObject({
      mode: 'replace',
      explanation: 'Update retry jitter constant to 250ms in src/retry.ts.',
      items: [
        {
          id: textId('plan', 'update retry jitter constant to 250ms in src/retry.ts.'),
          text: 'Update retry jitter constant to 250ms in src/retry.ts.',
          status: 'pending',
        },
      ],
    });
  });

  it('reconciles mid-stream TaskUpdate via TaskList / task_reminder and merges subject-only TaskUpdate', () => {
    const callRec = (uuid: string, callId: string, name: string, input: Record<string, unknown>) =>
      JSON.stringify({
        type: 'assistant',
        uuid,
        timestamp: '2026-08-19T12:10:00.000Z',
        cwd: '/repo/app',
        sessionId: pid,
        version: '2.1.233',
        message: {
          role: 'assistant',
          model: 'claude-opus-5',
          id: `msg_${uuid}`,
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: callId, name, input }],
        },
      });
    const resRec = (uuid: string, callId: string, toolUseResult: unknown) =>
      JSON.stringify({
        type: 'user',
        uuid,
        timestamp: '2026-08-19T12:10:01.000Z',
        promptId: 'p-tasks',
        cwd: '/repo/app',
        sessionId: pid,
        version: '2.1.233',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: callId, content: 'ok', is_error: false }],
        },
        toolUseResult,
      });
    const reminderRec = (uuid: string, tasks: unknown[]) =>
      JSON.stringify({
        type: 'attachment',
        uuid,
        timestamp: '2026-08-19T12:10:02.000Z',
        cwd: '/repo/app',
        sessionId: pid,
        version: '2.1.233',
        attachment: {
          type: 'task_reminder',
          content: tasks,
        },
      });

    const stream = [
      // Mid-stream TaskUpdate arrives without an earlier TaskCreate (empty text initially).
      callRec('a-t1', 'call_tu_1', 'TaskUpdate', { taskId: '1', status: 'in_progress' }),
      resRec('u-t1', 'call_tu_1', {
        taskId: '1',
        statusChange: { from: 'pending', to: 'in_progress' },
      }),
      // task_reminder snapshot fills in task #1's subject and adds task #2.
      reminderRec('att-rem-1', [
        { id: '1', subject: 'Initial subject from reminder', status: 'in_progress' },
        { id: '2', subject: 'Write integration test', status: 'pending' },
      ]),
      // Consecutive identical task_reminder is deduplicated.
      reminderRec('att-rem-dup', [
        { id: '1', subject: 'Initial subject from reminder', status: 'in_progress' },
        { id: '2', subject: 'Write integration test', status: 'pending' },
      ]),
      // Subject-only TaskUpdate (no status field) merges updated text without resetting status!
      callRec('a-t2', 'Task_tu_2', 'TaskUpdate', {
        taskId: '1',
        subject: 'Refined subject via TaskUpdate',
      }),
      resRec('u-t2', 'Task_tu_2', { taskId: '1', updatedFields: ['subject'], success: true }),
      // TaskList reconciles task #2 to completed and adds task #3.
      callRec('a-t3', 'call_tl_1', 'TaskList', {}),
      resRec('u-t3', 'call_tl_1', {
        tasks: [
          { id: '1', subject: 'Refined subject via TaskUpdate', status: 'in_progress' },
          { id: '2', subject: 'Write integration test', status: 'completed' },
          { id: '3', subject: 'Run Biome check', status: 'pending' },
        ],
      }),
    ];

    const parsed = parseAll(stream, sessionId, pid);
    for (const e of parsed) expect(() => CanonicalEventSchema.parse(e)).not.toThrow();
    const planEvents = parsed.filter((e) => e.kind === 'plan.updated');
    expect(planEvents).toHaveLength(4);

    const state = createInitialState({
      sessionId,
      provider: 'claude-code',
      providerSessionId: pid,
    });
    parsed.forEach((e, seq) => {
      applyEvent(state, { ...e, seq } as StoredEvent);
    });
    expect(state.plan.items).toEqual([
      { id: '1', text: 'Refined subject via TaskUpdate', status: 'in_progress' },
      { id: '2', text: 'Write integration test', status: 'completed' },
      { id: '3', text: 'Run Biome check', status: 'pending' },
    ]);
  });
});
