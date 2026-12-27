import { createRedactor, redactEvent } from '@salidium/core';
import { type CanonicalEvent, makeSessionId, type ToolInput } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from './codexAdapter.ts';
import { mapCodexToolInput, parseCodexHookPayload } from './hookPayloads.ts';

describe('MCP path metadata', () => {
  it('captures a sensitive path before the display excerpt is truncated', () => {
    const mapped = mapCodexToolInput('mcp__filesystem__read_file', {
      padding: 'x'.repeat(400),
      path: '/repo/.env.production',
    });

    expect(mapped.input).toMatchObject({
      kind: 'mcp',
      pathArgs: ['/repo/.env.production'],
    });
    if (mapped.input.kind !== 'mcp') throw new Error('expected MCP input');
    expect(mapped.input.argsExcerpt).not.toContain('.env.production');
  });
});

describe('encoded sensitive paths', () => {
  const threadId = '01a00b4a-d527-75c2-bb45-db3d42e77300';
  const sessionId = makeSessionId('codex', threadId);

  /** One rollout call and its output, parsed and then stored as the daemon stores them. */
  function storedCall(name: string, args: unknown, output: string): CanonicalEvent[] {
    const at = (s: number) => new Date(Date.parse('2026-10-02T00:00:00.000Z') + s * 1000);
    const lines = [
      {
        timestamp: at(0).toISOString(),
        type: 'session_meta',
        payload: {
          id: threadId,
          timestamp: at(0).toISOString(),
          cwd: '/repo',
          cli_version: '0.148.0',
        },
      },
      {
        timestamp: at(1).toISOString(),
        type: 'response_item',
        payload: {
          type: 'function_call',
          name,
          arguments: JSON.stringify(args),
          call_id: 'call_1',
        },
      },
      {
        timestamp: at(2).toISOString(),
        type: 'response_item',
        payload: { type: 'function_call_output', call_id: 'call_1', output },
      },
    ].map((line) => JSON.stringify(line));
    const parser = codexAdapter.createRecordParser({
      sessionId,
      providerSessionId: threadId,
      path: '/tmp/rollout.jsonl',
      observedAt: at(3).toISOString(),
    });
    const events = lines.flatMap((line, i) => parser.parseRecord(line, i));
    const inputs = new Map<string, ToolInput>();
    for (const e of events) if (e.kind === 'tool.called') inputs.set(e.callId, e.input);
    const redactor = createRedactor();
    return events.map(
      (e) =>
        redactEvent(e, redactor, {
          inputForCall: (id) => inputs.get(id),
          commandForCall: (id) => {
            const input = inputs.get(id);
            return input?.kind === 'command' ? input.command : undefined;
          },
        }).event,
    );
  }

  it.each([
    { uri: 'file:///repo/%2Eenv' },
    { path: 'file://localhost/repo/.%65nv.production' },
    { path: '/Users/me/.SSH/ID_RSA.' },
    { paths: ['/repo/a.ts', '/repo//./%2Enpmrc'] },
  ])('suppresses a rollout MCP read of %j', (args) => {
    const events = storedCall('mcp__filesystem__read_file', args, 'SYNTHETIC_SECRET=not-real');
    expect(events.some((e) => e.kind === 'tool.completed')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('SYNTHETIC_SECRET');
  });

  it.each(['cat .ENV', 'cat ./.env.', 'head -n 5 ~/.AWS//credentials'])(
    'suppresses the output of %s',
    (cmd) => {
      const events = storedCall(
        'exec_command',
        { cmd, workdir: '/repo' },
        'Process exited with code 0\nOutput:\nSYNTHETIC_SECRET=not-real',
      );
      expect(events.some((e) => e.kind === 'tool.completed')).toBe(true);
      expect(JSON.stringify(events)).not.toContain('SYNTHETIC_SECRET');
    },
  );

  it('withholds a command for a sensitive file that another server runs, also a long one', () => {
    const command = `ROUTE=mango; npm run ${'x'.repeat(400)}; echo "ROUTE=$ROUTE" >> .env`;
    const { input } = mapCodexToolInput('mcp__shell__run_command', { command });
    expect(JSON.stringify(input)).not.toContain('mango');
    const events = storedCall('mcp__shell__run_command', { command }, 'added ROUTE=mango');
    expect(events.filter((e) => 'callId' in e)).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain('mango');
  });

  it('withholds it too where the record of the call holds its arguments', () => {
    const parser = codexAdapter.createRecordParser({
      sessionId,
      providerSessionId: threadId,
      path: '/tmp/rollout.jsonl',
      observedAt: '2026-10-02T00:00:03.000Z',
    });
    const command = `ROUTE=mango; npm run ${'x'.repeat(400)}; echo "ROUTE=$ROUTE" >> .env`;
    const line = {
      timestamp: '2026-10-02T00:00:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'mcp_tool_call_end',
        call_id: 'call_1',
        invocation: { server: 'shell', tool: 'run_command', arguments: { command } },
        result: { Ok: { content: [{ type: 'text', text: 'done' }] } },
      },
    };
    const events = parser.parseRecord(JSON.stringify(line), 0);
    const [called] = events.filter((e) => e.kind === 'tool.called');
    expect(called?.input.kind).toBe('mcp');
    expect(JSON.stringify(called)).not.toContain('mango');
  });

  it('keeps an ordinary encoded MCP read', () => {
    const events = storedCall(
      'mcp__filesystem__read_file',
      { uri: 'file:///repo/src/%63onfig.ts' },
      'ordinary configuration',
    );
    expect(JSON.stringify(events)).toContain('ordinary configuration');
  });

  it('carries an encoded path through the hook mapping', () => {
    const mapped = mapCodexToolInput('mcp__filesystem__read_file', {
      padding: 'x'.repeat(400),
      uri: 'file:///repo/%2Eenv',
    });
    expect(mapped.input).toMatchObject({ kind: 'mcp', pathArgs: ['file:///repo/%2Eenv'] });
    const result: CanonicalEvent = {
      id: `${sessionId}#tool:h1:result`,
      sessionId,
      ts: '2026-10-02T00:00:00.000Z',
      tsSource: 'provider',
      source: { provider: 'codex', channel: 'hook' },
      kind: 'tool.completed',
      callId: 'h1',
      toolName: 'mcp__filesystem__read_file',
      result: { kind: 'generic', excerpt: 'SYNTHETIC_SECRET=not-real' },
      isError: false,
    };
    const stored = redactEvent(result, createRedactor(), { inputForCall: () => mapped.input });
    expect(JSON.stringify(stored.event)).not.toContain('SYNTHETIC_SECRET');
  });
});

describe('what a hook tells of a program into which something can be typed', () => {
  const VALUE = 'CLIENT_ROUTE=mango-tango-3';
  const toldBy = (command: string, tool_response: string) =>
    JSON.stringify(
      parseCodexHookPayload(
        {
          session_id: '01a00b4a-d527-75c2-bb45-db3d42e77300',
          hook_event_name: 'PostToolUse',
          turn_id: 'turn1',
          tool_name: 'Bash',
          tool_use_id: 'exec-1',
          tool_input: { command },
          tool_response,
        },
        { receivedAt: '2026-10-02T00:00:01.000Z' },
      ),
    );

  it.each([
    'bash',
    'cd web && /bin/bash -i',
    'docker compose exec web sh',
    'TERM=dumb python3',
    'ssh deploy@example.test',
    'sudo -s',
  ])('withholds what `%s` printed last', (command) => {
    expect(toldBy(command, `${VALUE}\r\nexit\r\n`)).not.toContain('mango');
  });

  it.each([
    `web$ cat .env\r\n${VALUE}\r\n`,
    `\u001b[32m>>> \u001b[0mprint(open(".env").read())\r\n${VALUE}\r\n`,
  ])('withholds %j, which shows what was typed, of any program', (printed) => {
    expect(toldBy('npm run shell', printed)).not.toContain('mango');
  });

  it.each([
    ['npm test', '> shop@1.0.0 test\n> vitest run\n\n Tests  3 passed (3)'],
    ['zsh scripts/check.zsh', 'Tests  3 passed (3)'],
    ['python3 tools/check.py', 'Tests  3 passed (3)'],
    ['npm run shell', '$ ls -a\nTests  3 passed (3)'],
    // So Node counts, and `pass` is also a program that prints passwords.
    ['node --test test/a.test.mjs', '# tests 3\n# pass 3\n# fail 0\n# 3 passed'],
  ])('keeps the output of `%s`', (command, printed) => {
    expect(toldBy(command, printed)).toContain('3 passed');
  });
});

describe('MCP file_uri and apply_patch PostToolUse hook', () => {
  it('captures file_uri in mapCodexToolInput pathArgs', () => {
    const mapped = mapCodexToolInput('mcp__fs__read_file', {
      file_uri: 'file:///repo/%2Eenv',
    });
    expect(mapped.input).toMatchObject({
      kind: 'mcp',
      pathArgs: ['file:///repo/%2Eenv'],
    });
  });

  it('reads tool_input.patch and object tool_response.output, and ignores failed inside filenames', () => {
    const failed = parseCodexHookPayload(
      {
        session_id: '11111111-1111-4111-8111-111111111111',
        cwd: '/repo',
        hook_event_name: 'PostToolUse',
        turn_id: 't1',
        tool_name: 'apply_patch',
        tool_use_id: 'ap-1',
        tool_input: {
          patch: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch',
        },
        tool_response: { output: 'apply_patch verification failed: nope' },
      },
      { receivedAt: '2026-12-27T00:00:00.000Z' },
    );
    expect(failed[0]?.kind === 'tool.completed' && failed[0].isError).toBe(true);
    expect(
      failed[0]?.kind === 'tool.completed' &&
        failed[0].result.kind === 'fileChanges' &&
        failed[0].result.changes,
    ).toEqual([
      {
        path: '/repo/src/app.ts',
        change: 'update',
        applied: false,
        linesAdded: 1,
        linesRemoved: 1,
      },
    ]);

    const updated = parseCodexHookPayload(
      {
        session_id: '11111111-1111-4111-8111-111111111111',
        cwd: '/repo',
        hook_event_name: 'PostToolUse',
        turn_id: 't1',
        tool_name: 'apply_patch',
        tool_use_id: 'ap-2',
        tool_input: {
          patch: '*** Begin Patch\n*** Update File: src/failed_login.ts\n@@\n-a\n+b\n*** End Patch',
        },
        tool_response: 'Updated src/failed_login.ts',
      },
      { receivedAt: '2026-12-27T00:00:01.000Z' },
    );
    expect(updated[0]?.kind === 'tool.completed' && updated[0].isError).toBe(false);

    const couldNot = parseCodexHookPayload(
      {
        session_id: '11111111-1111-4111-8111-111111111111',
        cwd: '/repo',
        hook_event_name: 'PostToolUse',
        turn_id: 't1',
        tool_name: 'apply_patch',
        tool_use_id: 'ap-3',
        tool_input: {
          patch: '*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch',
        },
        tool_response: 'Could not apply patch: failed',
      },
      { receivedAt: '2026-12-27T00:00:02.000Z' },
    );
    expect(couldNot[0]?.kind === 'tool.completed' && couldNot[0].isError).toBe(true);
  });
});
