import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeAdapter, parseExtraClaudeDirs } from './claudeCodeAdapter.ts';

describe('claudeCodeAdapter sessionRoots and SALIDIUM_EXTRA_CLAUDE_DIRS', () => {
  const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
  const originalExtraDirs = process.env.SALIDIUM_EXTRA_CLAUDE_DIRS;

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    if (originalExtraDirs === undefined) delete process.env.SALIDIUM_EXTRA_CLAUDE_DIRS;
    else process.env.SALIDIUM_EXTRA_CLAUDE_DIRS = originalExtraDirs;
  });

  it('returns the default projects directory when no extra dirs are set', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    delete process.env.SALIDIUM_EXTRA_CLAUDE_DIRS;
    expect(claudeCodeAdapter.sessionRoots('/Users/alice')).toEqual([
      join('/Users/alice', '.claude', 'projects'),
    ]);
  });

  it('parses colon- and comma-separated SALIDIUM_EXTRA_CLAUDE_DIRS and trims whitespace', () => {
    expect(parseExtraClaudeDirs(' /tmp/claude-a : /tmp/claude-b , , /tmp/claude-c ')).toEqual([
      '/tmp/claude-a',
      '/tmp/claude-b',
      '/tmp/claude-c',
    ]);
  });

  it('includes projects and root paths for extra Claude homes without duplicating /projects/projects', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.SALIDIUM_EXTRA_CLAUDE_DIRS =
      '/tmp/claude-agent-1:/tmp/claude-agent-2/projects, /tmp/claude-agent-1 ';
    expect(claudeCodeAdapter.sessionRoots('/Users/alice')).toEqual([
      join('/Users/alice', '.claude', 'projects'),
      join('/tmp/claude-agent-1', 'projects'),
      '/tmp/claude-agent-1',
      '/tmp/claude-agent-2/projects',
    ]);
  });

  it('matches main and subagent transcripts under extra Claude dirs while rejecting non-session files', () => {
    const sid = '11111111-2222-4333-8444-555555555555';
    process.env.SALIDIUM_EXTRA_CLAUDE_DIRS = '/tmp/claude-agent-1:/tmp/claude-flat';

    expect(
      claudeCodeAdapter.matchSessionFile(`/tmp/claude-agent-1/projects/-repo/${sid}.jsonl`),
    ).toEqual({
      sessionId: `claude-code:${sid}`,
      providerSessionId: sid,
    });
    expect(claudeCodeAdapter.matchSessionFile(`/tmp/claude-flat/${sid}.jsonl`)).toEqual({
      sessionId: `claude-code:${sid}`,
      providerSessionId: sid,
    });
    expect(
      claudeCodeAdapter.matchSessionFile(
        `/tmp/claude-flat/${sid}/subagents/workflows/wf1/agent-sub99.jsonl`,
      ),
    ).toEqual({
      sessionId: `claude-code:${sid}`,
      providerSessionId: sid,
      agentId: 'sub99',
    });

    expect(claudeCodeAdapter.matchSessionFile('/tmp/claude-flat/history.jsonl')).toBeUndefined();
    expect(
      claudeCodeAdapter.matchSessionFile(`/tmp/unconfigured-dir/${sid}.jsonl`),
    ).toBeUndefined();
  });
});
