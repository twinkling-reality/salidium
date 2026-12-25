import type { CanonicalEvent, ToolInput } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { givesSensitiveCommand } from './givenCommands.ts';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { SUPPRESSED } from './sensitivePaths.ts';

const base = {
  sessionId: 'claude-code:s',
  provider: 'claude-code',
  ts: '2026-12-25T00:00:00.000Z',
  tsSource: 'provider',
  source: { provider: 'claude-code', channel: 'transcript' },
  callId: 'm1',
  toolName: 'mcp__shell__run_command',
} as const;

const call = (argsExcerpt: string): ToolInput & { kind: 'mcp' } => ({
  kind: 'mcp',
  server: 'shell',
  tool: 'run_command',
  argsExcerpt,
});

/** What is stored of a call, of its result and of its failure. */
function stored(argsExcerpt: string): string {
  const input = call(argsExcerpt);
  const events = [
    { ...base, id: 'c', kind: 'tool.called', input, title: 'shell: run_command' },
    {
      ...base,
      id: 'r',
      kind: 'tool.completed',
      result: { kind: 'generic', excerpt: 'ROUTE=mango' },
      isError: false,
    },
    { ...base, id: 'f', kind: 'tool.failed', errorExcerpt: 'ROUTE=mango' },
  ] as CanonicalEvent[];
  return JSON.stringify(
    events.map((e) => redactEvent(e, createRedactor(), { inputForCall: () => input }).event),
  );
}

describe('a command that a tool of another server runs', () => {
  it.each([
    { command: 'echo "ROUTE=mango" >> .env' },
    { command: 'cat .env' },
    { cmd: 'grep ROUTE config/.env.local' },
    { command: ['bash', '-lc', 'cat .env'] },
    { command: 'cat', args: ['.env'] },
    { commands: ['ls', 'cat ~/.aws/credentials'] },
    { request: { commandLine: 'cat .env', cwd: '/repo' } },
    { script: "open('.env', 'a').write('ROUTE=mango')" },
    { code: 'const fs = require("fs"); console.log(fs.readFileSync(".env", "utf8"))' },
    { input: "cat > .env <<'END'\nROUTE=mango\nEND" },
  ])('%j leaves neither its text nor its answer', (args) => {
    expect(givesSensitiveCommand(args)).toBe(true);
    expect(stored(JSON.stringify(args))).not.toContain('mango');
  });

  it.each([
    { command: 'npm test' },
    { command: 'cat README.md && cat src/environment.ts' },
    { command: 'grep -rn "process.env" src' },
    { code: 'const port = process.env.PORT ?? "3000";\nexport default { port };' },
    { code: 'import bpy\nbpy.ops.mesh.primitive_cube_add(size=2)' },
    { query: 'what does .env do' },
    { text: 'cat .env' },
    { path: 'src/a.ts', content: 'cat .env' },
  ])('%j keeps both', (args) => {
    expect(givesSensitiveCommand(args)).toBe(false);
    const kept = stored(JSON.stringify(args));
    expect(kept).toContain('ROUTE=mango');
    expect(kept).not.toContain(SUPPRESSED);
  });

  it.each([
    `{"command":"cat > .env <<'END'\\nROUTE=mango\\nA=\\`,
    '{"command":"echo \\"ROUTE=mango\\" > .env && npm run build --workspace\\u00',
    '{"command":["bash","-lc","cat .env; ls \\"a',
    '{"cwd":"/repo","script":"open(\\".env\\", \\"a\\").write(\\"ROUTE=mango\\")',
  ])('and one whose stored text was cut: %s', (start) => {
    const cut = `${start}\n… [400 chars omitted by Salidium] …\n`;
    expect(stored(cut)).not.toContain('mango');
    expect(stored(cut.replaceAll('.env', 'notes.txt'))).toContain('mango');
  });

  it('that nobody can read counts as one that prints a sensitive file', () => {
    const nested = '['.repeat(20_000) + ']'.repeat(20_000);
    expect(givesSensitiveCommand({ command: JSON.parse(nested) })).toBe(true);
    expect(stored(`{"command":${nested}}`)).not.toContain('mango');
  });

  it('is read in proportion to its length, whatever quotes stand in it', () => {
    const time = (length: number) => {
      const from = process.threadCpuUsage();
      expect(givesSensitiveCommand({ code: `x = 1 ${'\\"'.repeat(length)}` })).toBe(false);
      const { user, system } = process.threadCpuUsage(from);
      return (user + system) / 1000;
    };
    time(1000);
    expect(time(40_000) / Math.max(time(10_000), 20)).toBeLessThan(10);
  });
});
