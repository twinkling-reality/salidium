import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { claudeCodeAdapter, extraClaudeDirs } from './claudeCodeAdapter.ts';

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

  it('reads the setting in the form of the Codex and OpenCode ones', () => {
    const tool = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-claude-dirs-')));
    try {
      for (const name of ['box-1', 'box-2', 'other']) mkdirSync(join(tool, name));
      const dirs = (value: string) => extraClaudeDirs({ SALIDIUM_EXTRA_CLAUDE_DIRS: value }).sort();
      expect(dirs(`${tool}/box-*`)).toEqual([join(tool, 'box-1'), join(tool, 'box-2')]);
      expect(dirs(' /tmp/claude-a : /tmp/with,comma ')).toEqual([
        '/tmp/claude-a',
        '/tmp/with,comma',
      ]);
      expect(dirs('relative/folder')).toEqual([]);
      expect(extraClaudeDirs({})).toEqual([]);
    } finally {
      rmSync(tool, { recursive: true, force: true });
    }
  });

  it('takes an empty CLAUDE_CONFIG_DIR for none, as Claude Code does', () => {
    process.env.CLAUDE_CONFIG_DIR = '';
    delete process.env.SALIDIUM_EXTRA_CLAUDE_DIRS;
    expect(claudeCodeAdapter.sessionRoots('/Users/alice')).toEqual([
      join('/Users/alice', '.claude', 'projects'),
    ]);
  });

  it('includes projects and root paths for extra Claude homes without duplicating /projects/projects', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.SALIDIUM_EXTRA_CLAUDE_DIRS =
      '/tmp/claude-agent-1:/tmp/claude-agent-2/projects: /tmp/claude-agent-1 ';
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

  it('matches extra Claude dirs across symlinked paths such as /tmp and /private/tmp', () => {
    const sid = '11111111-2222-4333-8444-555555555555';
    const root = mkdtempSync(join(tmpdir(), 'salidium-claude-sym-'));
    try {
      const target = join(root, 'real');
      const link = join(root, 'link');
      mkdirSync(target, { recursive: true });
      symlinkSync(target, link);
      process.env.SALIDIUM_EXTRA_CLAUDE_DIRS = link;
      expect(claudeCodeAdapter.matchSessionFile(`${realpathSync(target)}/${sid}.jsonl`)).toEqual({
        sessionId: `claude-code:${sid}`,
        providerSessionId: sid,
      });
      if (process.platform === 'darwin') {
        process.env.SALIDIUM_EXTRA_CLAUDE_DIRS = '/tmp/claude-agent-sym';
        expect(
          claudeCodeAdapter.matchSessionFile(`/private/tmp/claude-agent-sym/${sid}.jsonl`),
        ).toEqual({
          sessionId: `claude-code:${sid}`,
          providerSessionId: sid,
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
