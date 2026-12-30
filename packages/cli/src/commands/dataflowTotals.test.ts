import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runDiagnosticsCommand, runReviewCommand } from './engineCli.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';
import { runVerifyCommand } from './verify.ts';

/*
 * 40 file reads and one SQL injection. The lists hold fewer, so every answer has to name the
 * injection, count all of them, and say how many it does not list.
 */
const root = mkdtempSync(join(tmpdir(), 'salidium-totals-'));
const home = join(root, 'home');
const committed = join(root, 'committed');
const edited = join(root, 'edited');
afterAll(() => rmSync(root, { recursive: true, force: true }));

function writeFlows(dir: string): void {
  for (let i = 10; i < 50; i++)
    writeFileSync(
      join(dir, `src/a${i}.js`),
      "import { readFileSync } from 'node:fs';\nexport function load(req) {\n  const p = req.query.p;\n  return readFileSync(p);\n}\n",
    );
  writeFileSync(
    join(dir, 'src/z.js'),
    "export function show(req, res, db) {\n  const id = req.query.id;\n  db.query('SELECT * FROM u WHERE id=' + id);\n}\n",
  );
}

beforeAll(() => {
  for (const dir of [committed, edited]) {
    mkdirSync(join(dir, 'src'), { recursive: true });
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(join(dir, 'src/keep.js'), 'export const a = 1;\n');
    if (dir === committed) writeFlows(dir);
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    if (dir === edited) writeFlows(dir);
  }
});

async function run(command: typeof runReviewCommand, dir: string, ...argv: string[]) {
  let out = '';
  const io = { out: (text: string) => (out += text), err: (text: string) => (out += text) };
  await command(argv, { home, cwd: dir, io });
  return out;
}

async function tool(name: string, dir: string, args: Record<string, unknown> = {}) {
  const answer = (await handleEngineMcpToolCall(1, name, args, home, dir)) as {
    result: { structuredContent: Record<string, never> };
  };
  return answer.result.structuredContent as Record<string, unknown>;
}

describe('no data flow', () => {
  it('says what the search knows, and that nothing found is no proof', async () => {
    const dir = join(root, 'quiet');
    mkdirSync(dir);
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Test');
    writeFileSync(join(dir, 'a.js'), 'export const a = 1;\n');
    writeFileSync(join(dir, 'Shop.java'), 'class Shop {}\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    writeFileSync(join(dir, 'a.js'), 'export const a = 2;\n');
    const known = 'in JavaScript, TypeScript, Python, Go and Rust';
    const text = await run(runDiagnosticsCommand, dir, 'diagnostics');
    expect(text).toContain('No data flow was found. Salidium looks for ');
    expect(text).toContain(known);
    expect(text).toContain('It can miss a flow.');
    expect(text).toContain('1 file in another language was not read.');
    expect(
      await run(runDiagnosticsCommand, dir, 'diagnostics', '--category=extension-point'),
    ).not.toContain('No data flow');
    for (const command of [runReviewCommand, runVerifyCommand])
      expect(await run(command, dir, 'review')).toContain(known);
    expect(JSON.stringify(await tool('repo_diagnostics', dir))).toContain(known);
    expect(JSON.stringify(await tool('verify_change', dir))).toContain(known);
  });
});

describe('more data flows than an answer lists', () => {
  it('are counted by diagnostics, and the serious one is named', async () => {
    const only = '--category=boundary-dataflow';
    const text = await run(runDiagnosticsCommand, committed, 'diagnostics', only);
    expect(text).toContain('Findings: 41 ');
    expect(text).toContain('[HIGH][boundary-dataflow]');
    expect(text).toContain('29 more findings are not listed.');
    const { diagnostics } = JSON.parse(
      await run(runDiagnosticsCommand, committed, 'diagnostics', only, '--json'),
    );
    expect(diagnostics.summary).toMatchObject({ totalFindings: 41, notShown: 29 });
    expect(diagnostics.summary.bySeverity.high).toBe(1);
  });

  it('are counted by repo_diagnostics', async () => {
    const { diagnostics } = await tool('repo_diagnostics', committed);
    expect(diagnostics).toMatchObject({
      summary: { byCategory: { 'boundary-dataflow': 41 }, dataflowFindingsCount: 41 },
    });
    expect(JSON.stringify(diagnostics)).toContain('"sinkKind":"sql"');
  });

  it('are counted by review and verify, and the serious one is named', async () => {
    const text = await run(runReviewCommand, edited, 'review');
    expect(text).toContain('Data flows: 41');
    expect(text).toContain('[HIGH] http -> sql: src/z.js:2 -> src/z.js:3');
    expect(text).toContain('29 more data flows are not listed.');
    const verified = await run(runVerifyCommand, edited, 'verify');
    expect(verified).toContain('Dataflow findings: 41');
    expect(verified).toContain('[HIGH] http -> sql: src/z.js:2 -> src/z.js:3');
    expect(verified).toContain('29 more data flows are not listed.');
    const report = JSON.parse(await run(runVerifyCommand, edited, 'verify', '--json'));
    expect(report.summary).toMatchObject({ dataflowFindings: 41, highDataflowFindings: 1 });
    expect(await tool('verify_change', edited)).toMatchObject({
      summary: { dataflowFindings: 41 },
    });
  });
});
