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
    { command: 'cat config', cwd: '/Users/ada/.aws' },
    { command: 'cat config', dir: '~/.aws' },
    { command: 'cat config', options: { working_directory: '/Users/ada/.aws', shell: 'zsh' } },
    {
      commands: [
        { command: 'ls', cwd: '/repo' },
        { command: 'cat config', cwd: '/Users/ada/.aws' },
      ],
    },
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
    { command: 'cat config', options: { cwd: '/repo' } },
    { command: 'ls', options: { cwd: '/Users/ada/.aws' } },
  ])('%j keeps both', (args) => {
    expect(givesSensitiveCommand(args)).toBe(false);
    const kept = stored(JSON.stringify(args));
    expect(kept).toContain('ROUTE=mango');
    expect(kept).not.toContain(SUPPRESSED);
  });

  it.each([
    { code: "print(subprocess.run(['env'], capture_output=True).stdout)" },
    { code: "console.log(require('child_process').execSync('env').toString())" },
    { code: 'console.log(await $`env`)' },
    { code: "puts IO.popen('env').read" },
    { code: 'Process.Start("env")' },
    { code: "child.sendline('env')" },
    { code: "print((Path.home() / '.aws' / 'credentials').read_text())" },
    { script: 'npm test\nenv' },
    { script: 'env' },
    { input: 'env' },
    { container: 'web', command: 'env' },
    { command: 'docker', args: ['exec', 'web', 'env'] },
    { command: 'gh', args: ['auth', 'token'] },
    { command: 'python3', args: ['-c', 'open(".env", "a").write("ROUTE=mango")'] },
    { command: 'cat', args: '.env' },
    { command: ['sh', '-c', 'env'] },
    { commands: ['cd app', 'env'] },
    { commands: [['cat', '.env']] },
  ])('%j starts a program that prints one', (args) => {
    expect(givesSensitiveCommand(args)).toBe(true);
    expect(stored(JSON.stringify(args))).not.toContain('mango');
  });

  it.each([
    { code: "await page.getByTestId('export').click();" },
    { code: "await page.selectOption('#kind', 'credentials'); return page.url();" },
    { code: "df = pd.read_csv('runs.csv')\nprint(df.groupby('env').duration.mean())" },
    { code: "parser.add_argument('--mode', choices=['import', 'export'])" },
    { script: "UPDATE carts SET env = 'set' WHERE id = 1" },
    { command: 'set', args: ['cart:1', '2 items'] },
    { args: ['set', 'cart:1', '2'] },
    { command: 'npm', args: ['run', 'export'] },
    { command: 'npm', args: ['test', '--', '--grep', 'env'] },
    { input: 'credentials' },
  ])('%j holds only a word that is also the name of a command or a file', (args) => {
    expect(givesSensitiveCommand(args)).toBe(false);
    expect(stored(JSON.stringify(args))).toContain('ROUTE=mango');
  });

  it.each([
    "# we don't need dotenv here\nprint(open('.env').read())",
    "// don't use dotenv\nconsole.log(fs.readFileSync('.env', 'utf8'))",
    "/* don't */ console.log(fs.readFileSync('.env', 'utf8'))",
    "# it's the title\nopen('.env', 'a').write('ROUTE=mango')",
    "print(open('.env').read())  # don't",
    "run('''\ncat .env\n''')",
    'run("""\ncat .env\n""")',
  ])('is found past a comment and over several lines: %j', (code) => {
    expect(givesSensitiveCommand({ code })).toBe(true);
    expect(stored(JSON.stringify({ code }))).not.toContain('mango');
  });

  it('is read whole, however many lines it has', () => {
    const code = `\`b\`\n${'a\n'.repeat(150_000)}`;
    expect(givesSensitiveCommand({ code })).toBe(false);
    expect(givesSensitiveCommand({ code: `${code}cat .env` })).toBe(true);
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

  it.each([
    ['escaped quotes', '\\"'],
    ['words in quotes', '"red", '],
    ['texts over several lines', '"""red'],
    ['comments that nothing closes', '/* '],
    ['patterns of paths', 'ls src/*\n'],
  ])('is read in proportion to its length, with many %s', (_, piece) => {
    const time = (count: number) => {
      const from = process.threadCpuUsage();
      expect(givesSensitiveCommand({ code: `x = 1 ${piece.repeat(count)}` })).toBe(false);
      const { user, system } = process.threadCpuUsage(from);
      return (user + system) / 1000;
    };
    time(1000);
    expect(time(40_000) / Math.max(time(10_000), 20)).toBeLessThan(10);
  });

  it.each([
    "/* don't */ cat('.env')",
    "a('x') /* one\n* two */ /* it's */ cat('.env')",
    "ls('src/*'); cat('.env')",
    "ls src/*\n/* don't */ cat('.env')",
    "it' /* one\ntwo */ cat('.env')",
    "/* don't /* */ cat('.env')",
    "// don't /*\ncat('.env')",
  ])('is read past each comment, and past what only looks like one: %j', (code) => {
    expect(givesSensitiveCommand({ code })).toBe(true);
    expect(givesSensitiveCommand({ code: code.replace('.env', 'a.txt') })).toBe(false);
  });
});
