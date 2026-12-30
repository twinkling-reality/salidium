/**
 * The guardrail for coding agents, with the input that Claude Code 2.1.358 and Codex 0.180.0 were
 * seen to give a hook before an edit. Both stopped the edit at 2 and made it at 1.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runAgentGuard } from './agentGuard.ts';
import { installAgentGuardrailHooks } from './hookInstall.ts';
import { GATE_FIRED } from './hookRun.ts';

const RULES = JSON.stringify([
  {
    id: 'CORE-NO-UI',
    kind: 'layer-boundary',
    severity: 'must',
    description: 'core does not use ui',
    fromPrefix: 'src/core',
    forbiddenTargetPrefixes: ['src/ui'],
  },
]);
const A = 'export function a() {\n  return 1;\n}\n';
const IMPORT = "import { b } from '../ui/b.ts';\n";

let base: string;
let repo: string;

function write(files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), text);
  }
}

async function guard(
  target: 'claude-code' | 'codex',
  input: unknown,
  { risk = null as 'high' | null, cwd = repo } = {},
) {
  let said = '';
  const code = await runAgentGuard(target, risk, {
    home: join(base, 'state'),
    io: { out: () => {}, err: (text) => (said += text) },
    stdin: JSON.stringify({ hook_event_name: 'PreToolUse', cwd, tool_input: input }),
  });
  return { code, said };
}
const claude = (input: unknown, options = {}) => guard('claude-code', input, options);
const codex = (...lines: string[]) =>
  guard('codex', { command: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') });

const git = (...args: string[]) =>
  execFileSync(
    'git',
    ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', '-C', repo, ...args],
    { stdio: 'pipe' },
  );

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'salidium-guard-')));
  repo = join(base, 'repo');
  mkdirSync(repo);
  write({
    'src/core/a.ts': A,
    'src/core/crlf.ts': A.replaceAll('\n', '\r\n').replace('a()', 'c()'),
    'src/ui/b.ts': 'export function b() {\n  return 2;\n}\n',
    '.salidium/invariants.json': RULES,
  });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'one');
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('the guardrail for Claude Code', () => {
  const file_path = 'src/core/a.ts';

  it('stops a write that breaks a rule, names it, and writes nothing', async () => {
    const { code, said } = await claude({
      file_path: join(repo, file_path),
      content: `${IMPORT}${A}`,
    });
    expect(said).toMatch(/^Salidium stopped this edit, .*\n {2}\[MUST\] CORE-NO-UI: /);
    expect(code).toBe(GATE_FIRED);
    expect(readFileSync(join(repo, file_path), 'utf8')).toBe(A);
    expect(await claude({ file_path: join(repo, file_path), content: `// fine\n${A}` })).toEqual({
      code: 0,
      said: '',
    });
  });

  it('puts an edit into the file as it is in the folder', async () => {
    const edit = {
      file_path,
      old_string: 'export function a',
      new_string: `${IMPORT}export function a`,
    };
    expect((await claude(edit)).code).toBe(GATE_FIRED);
    expect((await claude({ ...edit, file_path: join(repo, 'src/ui/b.ts') })).said).toContain(
      'the text to replace is not in',
    );
    const crlf = { file_path: 'src/core/crlf.ts', new_string: `${IMPORT}export function c() {\n` };
    expect((await claude({ ...crlf, old_string: 'export function c() {\n' })).code).toBe(
      GATE_FIRED,
    );
    const edits = [
      { old_string: 'return 1', new_string: 'return $&' },
      { old_string: 'return $&;\n', new_string: 'return 4;\n' },
    ];
    expect(await claude({ file_path, edits })).toEqual({ code: 0, said: '' });
    expect((await claude({ file_path, edits: [...edits, edit] })).code).toBe(GATE_FIRED);
  });

  it('does not stop an edit for what was broken before it', async () => {
    write({ 'src/core/a.ts': `${IMPORT}${A}`, 'src/core/d.ts': `${IMPORT}export const d = b;\n` });
    // It repairs one of two files, and an edit beside them changes nothing for the rule.
    expect(await claude({ file_path, content: A })).toEqual({ code: 0, said: '' });
    expect((await claude({ file_path, content: `\n\n${IMPORT}${A}` })).code).toBe(0);
    expect((await claude({ file_path: 'src/core/e.ts', content: IMPORT })).code).toBe(GATE_FIRED);
  });

  it('stops an edit that brings a serious data flow, and not for one that was there', async () => {
    const route = (extra: string) =>
      `import { exec } from 'node:child_process';\nexport function run(req, res) {\n  exec('ls ' + req.query.dir);\n${extra}  res.end();\n}\n`;
    const written = await claude({ file_path: 'src/api/run.ts', content: route('') });
    expect(written.said).toContain('src/api/run.ts:3');
    expect(written.code).toBe(GATE_FIRED);
    write({ 'src/api/run.ts': route('') });
    expect(
      (await claude({ file_path: 'src/api/run.ts', content: route('  // more\n') })).code,
    ).toBe(0);
  });

  it('says when an edit changes the rules, once and not for the edits after it', async () => {
    const taken = 'The rules in .salidium/invariants.json are edited too: CORE-NO-UI taken out.';
    const rules = { file_path: '.salidium/invariants.json', content: '[]' };
    const { code, said } = await claude(rules);
    expect(code).toBe(1);
    expect(said).toContain(taken);
    expect(await claude({ ...rules, content: `${RULES}\n` })).toEqual({ code: 0, said: '' });
    expect((await codex('*** Delete File: .salidium/invariants.json')).said).toContain(
      'the rules file is deleted',
    );
    write({ '.salidium/invariants.json': '[]' });
    expect(await claude({ file_path, content: `// fine\n${A}` })).toEqual({ code: 0, said: '' });
  });

  it('lets an edit pass that it cannot judge, and says so', async () => {
    const outside = join(base, 'notes.ts');
    expect(await claude({ file_path: outside, content: 'x' })).toEqual({ code: 0, said: '' });
    expect(await claude({ file_path: '.env', content: 'x' })).toEqual({ code: 0, said: '' });
    for (const input of [{ file_path }, { path: 'x' }, null]) {
      const { code, said } = await claude(input);
      expect(code).toBe(1);
      expect(said).toMatch(/^Salidium did not check this edit: /);
    }
    // The rules of the last commit stay in force while the file in the folder is broken.
    write({ '.salidium/invariants.json': '{' });
    expect((await claude({ file_path, content: `${IMPORT}${A}` })).code).toBe(GATE_FIRED);
    git('commit', '-qam', 'broken rules');
    const { code, said } = await claude({ file_path, content: `${IMPORT}${A}` });
    expect(code).toBe(1);
    expect(said).toContain('The rules in .salidium/invariants.json were not checked');
  });
});

describe('the guardrail for Codex', () => {
  it('reads a patch that adds, changes, moves and deletes', async () => {
    expect((await codex('*** Add File: src/core/n.ts', `+${IMPORT.trim()}`)).code).toBe(GATE_FIRED);
    expect((await codex('*** Add File: src/ui/n.ts', '+export const n = 1;')).code).toBe(0);
    const change = ['*** Update File: src/core/a.ts', '@@', `+${IMPORT.trim()}`];
    expect(
      (await codex(...change, ' export function a() {', '-  return 1;', '+  return b();')).code,
    ).toBe(GATE_FIRED);
    expect(
      (
        await codex(
          '*** Update File: src/core/a.ts',
          '@@ export function a() {',
          '-  return 1;',
          '+  return 5;',
        )
      ).code,
    ).toBe(0);
    write({ 'src/ui/c.ts': "import { b } from './b.ts';\nexport const c = b;\n" });
    const moved = await codex(
      '*** Update File: src/ui/c.ts',
      '*** Move to: src/core/c.ts',
      '@@',
      "-import { b } from './b.ts';",
      `+${IMPORT.trim()}`,
      ' export const c = b;',
    );
    expect(moved.code).toBe(GATE_FIRED);
    expect((await codex('*** Delete File: src/ui/c.ts')).code).toBe(0);
    const misfit = await codex('*** Update File: src/core/a.ts', '@@', '-not there', '+x');
    expect(misfit).toMatchObject({ code: 1, said: expect.stringContaining('does not fit') });
  });
});

describe('the command that hook install writes', () => {
  it('stops at a finding only, and takes the hook after an edit out again', () => {
    const settings = join(base, '.claude', 'settings.json');
    mkdirSync(dirname(settings));
    const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'mine' }] };
    const old = { matcher: 'Edit', marker: 'salidium-post-tool-verify-attribution', hooks: [] };
    writeFileSync(settings, JSON.stringify({ hooks: { PostToolUse: [own, old] } }));
    const install = (failOnRisk: 'high' | null) =>
      installAgentGuardrailHooks({ baseDir: base, targets: ['claude-code'], failOnRisk });
    expect(install('high').entries[0]?.status).toBe('updated');
    expect(install('high').entries[0]?.status).toBe('unchanged');
    const { hooks } = JSON.parse(readFileSync(settings, 'utf8'));
    expect(hooks.PostToolUse).toEqual([own]);
    const [{ command }] = hooks.PreToolUse[0].hooks;

    const bin = join(base, 'bin');
    mkdirSync(bin);
    for (const [ends, answer] of [
      [0, 0],
      [GATE_FIRED, 2],
      [1, 1],
      // An older Salidium, which does not know the command.
      [2, 1],
    ]) {
      writeFileSync(join(bin, 'salidium'), `#!/bin/sh\necho "$*" > '${base}/args'\nexit ${ends}\n`);
      chmodSync(join(bin, 'salidium'), 0o755);
      const { status } = spawnSync('/bin/sh', ['-c', command], { env: { PATH: `${bin}:/bin` } });
      expect(status).toBe(answer);
    }
    expect(readFileSync(join(base, 'args'), 'utf8')).toBe(
      'hook run claude-code --fail-on-risk=high\n',
    );
    const none = spawnSync('/bin/sh', ['-c', command], { env: { PATH: '/nowhere' } });
    expect(none.status).toBe(1);
    expect(existsSync(join(base, 'state'))).toBe(false);
  });
});
