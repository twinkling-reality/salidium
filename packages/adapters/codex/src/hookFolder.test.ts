import { SUPPRESSED } from '@salidium/core';
import type { CanonicalEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from './codexAdapter.ts';

/*
 * Before it runs a hook, Codex writes the call into its record. The hook itself names the folder of
 * the session, whatever folder the call is given.
 */
const line = (payload: object) =>
  JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', type: 'response_item', payload });
const call = (call_id: string, args: object, name = 'exec_command') =>
  line({ type: 'function_call', name, arguments: JSON.stringify(args), call_id });
const cell = (input: string) =>
  line({ type: 'custom_tool_call', status: 'completed', call_id: 'c1', name: 'exec', input });

function folderOf(lines: string[], command: string, tool_use_id?: string): string | undefined {
  const payload = {
    session_id: '11111111-1111-4111-8111-111111111111',
    cwd: '/Users/ada/shop',
    hook_event_name: tool_use_id ? 'PreToolUse' : 'PermissionRequest',
    tool_name: 'Bash',
    tool_input: { command },
    ...(tool_use_id ? { tool_use_id } : {}),
  };
  const context = { receivedAt: '2026-12-01T10:00:00.000Z', lastLines: () => ['cut"}', ...lines] };
  const [event] = codexAdapter.parseHookPayload(payload, context as never) as [CanonicalEvent];
  return event.folder;
}

describe('the folder of a command that a hook of Codex tells of', () => {
  const aws = '/Users/ada/.aws';

  it('is the one that its call is given', () => {
    const lines = [
      call('call_1', { cmd: 'cat config', workdir: aws }),
      call('call_2', { cmd: 'cat config' }),
      call('call_3', { cmd: 'cat config', workdir: '../.aws' }),
    ];
    expect(folderOf(lines, 'cat config', 'call_1')).toBe(aws);
    expect(folderOf(lines, 'cat config', 'call_2')).toBe('/Users/ada/shop');
    expect(folderOf(lines, 'cat config', 'call_3')).toBe(aws);
    const script = `await tools.exec_command({cmd: "cat config", workdir: "${aws}"});`;
    expect(folderOf([...lines, cell(script)], 'cat config', 'call_2')).toBe('/Users/ada/shop');
  });

  it('is told for a request for permission by the last call of the command', () => {
    const lines = [
      call('call_1', { cmd: 'cat config' }),
      call('call_2', { command: ['bash', '-lc', 'cat config'], workdir: aws }, 'shell'),
      call('call_3', { cmd: 'ls', workdir: '/tmp' }),
    ];
    expect(folderOf(lines, 'cat config')).toBe(aws);
    expect(folderOf(lines.slice(0, 1), 'cat config')).toBe('/Users/ada/shop');
  });

  it('is told by the script of the code cell that starts it', () => {
    const there = cell(
      `text((await tools.exec_command({cmd: "cat config", workdir: "${aws}"})).output);`,
    );
    const here = cell('text((await tools.exec_command({cmd: "cat config"})).output);');
    const other = cell('text((await tools.exec_command({cmd: "ls"})).output);');
    for (const id of ['exec-1', undefined]) {
      expect(folderOf([here, there, other], 'cat config', id)).toBe(aws);
      expect(folderOf([there, here, other], 'cat config', id)).toBe('/Users/ada/shop');
    }
  });

  it('is that of the session for a tool of another server', () => {
    const payload = {
      session_id: '11111111-1111-4111-8111-111111111111',
      cwd: aws,
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__shell__run',
      tool_use_id: 'call_1',
      // The arguments are cut before the command.
      tool_input: { note: 'x'.repeat(400), command: ['cat', 'config'] },
    };
    const events = codexAdapter.parseHookPayload(payload, { receivedAt: '2026-12-01T10:00:00Z' });
    const inputs = events.flatMap((event) => (event.kind === 'tool.called' ? [event.input] : []));
    expect([...inputs, codexAdapter.toolCallFromHook?.(payload)?.input]).toMatchObject([
      { argsExcerpt: SUPPRESSED },
      { argsExcerpt: SUPPRESSED },
    ]);
  });

  it('is that of the session where the record says nothing of the call', () => {
    const quoted = line({ type: 'message', content: call('call_1', { cmd: 'x', workdir: aws }) });
    expect(folderOf([quoted], 'x', 'call_1')).toBe('/Users/ada/shop');
    expect(folderOf([], 'cat config', 'call_1')).toBe('/Users/ada/shop');
    expect(folderOf([], 'cat config')).toBe('/Users/ada/shop');
  });

  it('recognizes /bin/bash -lc, bash -c, and tool_input.cmd', () => {
    const lines = [
      call(
        'call_1',
        { command: ['/bin/bash', '-lc', 'npm test'], workdir: '/Users/ada/shop/sub' },
        'shell',
      ),
      call(
        'call_2',
        { command: ['bash', '-c', 'npm lint'], workdir: '/Users/ada/shop/sub' },
        'shell',
      ),
      call('call_3', { cmd: 'npm build', workdir: '/Users/ada/shop/sub' }, 'exec_command'),
    ];
    expect(folderOf(lines, 'npm test')).toBe('/Users/ada/shop/sub');
    expect(folderOf(lines, 'npm lint')).toBe('/Users/ada/shop/sub');
    const cmdPayload = {
      session_id: '11111111-1111-4111-8111-111111111111',
      cwd: '/Users/ada/shop',
      hook_event_name: 'PermissionRequest',
      tool_name: 'Bash',
      tool_input: { cmd: 'npm build' },
    };
    const context = { receivedAt: '2026-12-01T10:00:00.000Z', lastLines: () => lines };
    const [event] = codexAdapter.parseHookPayload(cmdPayload, context as never) as [CanonicalEvent];
    expect(event.folder).toBe('/Users/ada/shop/sub');
  });
});
