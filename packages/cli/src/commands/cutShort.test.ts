/**
 * When the time ran out while the names were read, users and tests of a changed function are missing.
 * Every answer says so, and no gate passes. The tests set the limit, so they need no slow machine.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SymbolIndex } from '@salidium/engine';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  runDiagnosticsCommand,
  runGraphCommand,
  runPackCommand,
  runReviewCommand,
  runTestsCommand,
} from './engineCli.ts';
import { handleEngineMcpToolCall } from './mcpEngine.ts';
import { runVerifyCommand } from './verify.ts';

let base: string;
let root: string;
let home: string;
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
    cwd: base,
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'salidium-cut-')));
  root = join(base, 'made-up');
  home = join(base, 'home');
  git('init', '-q', '-b', 'main', root);
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'test'));
  writeFileSync(join(root, 'src/a.ts'), 'export function a() {\n  return 1;\n}\n');
  writeFileSync(
    join(root, 'src/b.ts'),
    "import { a } from './a.ts';\nexport const b = () => a();\n",
  );
  writeFileSync(join(root, 'test/a.test.ts'), "import { a } from '../src/a.ts';\na();\n");
  git('-C', root, 'add', '-A');
  git('-C', root, 'commit', '-q', '-m', 'first');
  writeFileSync(join(root, 'src/a.ts'), 'export function a() {\n  return 2;\n}\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

type Command = typeof runVerifyCommand;

async function run(command: Command, ...argv: string[]) {
  let text = '';
  const add = (more: string): void => {
    text += more;
  };
  const io = { out: add, err: add };
  const code = await command([command.name, ...argv], { home, cwd: root, io });
  return { code, text };
}

const tool = async (name: string, args: object = {}) =>
  JSON.stringify(await handleEngineMcpToolCall(1, name, { ...args }, home, root));

/** No time for the edits, or for the commit. The list is the time that each caller wanted to give. */
function noTime(part: 'edits' | 'commit'): (number | undefined)[] {
  const wanted: (number | undefined)[] = [];
  if (part === 'commit') {
    const build = SymbolIndex.build;
    vi.spyOn(SymbolIndex, 'build').mockImplementation((snapshot, options) => {
      wanted.push(options?.deadlineMs);
      return build.call(SymbolIndex, snapshot, { ...options, deadlineMs: -1 });
    });
    return wanted;
  }
  const lay = SymbolIndex.prototype.withWorkingTreeOverlay;
  vi.spyOn(SymbolIndex.prototype, 'withWorkingTreeOverlay').mockImplementation(function (
    this: SymbolIndex,
    overlay,
    options,
  ) {
    wanted.push(options?.deadlineMs);
    return lay.call(this, overlay, { ...options, deadlineMs: -1 });
  });
  return wanted;
}

const GATE = '--fail-on-invariant';
const USER = /src\/b\.ts: the time ran out/;
const USER_IN_JSON = /src\/b\.ts\\?",[^{}]*the time ran out/;
const NOTE = /Salidium ran out of time while it read the names/;

describe('a gate', () => {
  it('passes with the same change when there was time', async () => {
    expect((await run(runVerifyCommand)).code).toBe(0);
    expect((await run(runReviewCommand, GATE)).code).toBe(0);
  });

  it('does not pass when the users of a change were not followed, and names them', async () => {
    noTime('edits');
    for (const [command, ...argv] of [[runVerifyCommand], [runReviewCommand, GATE]] as const) {
      const { code, text } = await run(command, ...argv);
      expect(text).toMatch(USER);
      expect(code).toBe(3);
    }
    const verified = await run(runVerifyCommand, '--json');
    expect(JSON.parse(verified.text)).toMatchObject({ status: 'incomplete', ok: false });
    expect(await tool('verify_change')).toMatch(/\\?"status\\?": ?\\?"incomplete/);
  });

  it('does not pass when the names of the commit were not all read', async () => {
    noTime('commit');
    expect((await run(runVerifyCommand)).code).toBe(3);
    const { code, text } = await run(runReviewCommand, GATE);
    expect(text).toMatch(/3 files of this repository are missing/);
    expect(code).toBe(3);
  });

  it('does not pass a range of commits either', async () => {
    git('-C', root, 'commit', '-qam', 'second');
    noTime('commit');
    expect((await run(runVerifyCommand, '--base', 'HEAD~1', '--head', 'HEAD')).code).toBe(3);
  });

  it('does not allow a patch without a word', async () => {
    const patch =
      '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,1 +1,1 @@\n-import { a } from \'./a.ts\';\n+import { a } from "./a.ts";\n';
    expect(await tool('check_patch', { patch })).toMatch(/\\?"verdict\\?": ?\\?"allow/);
    noTime('commit');
    expect(await tool('check_patch', { patch })).toMatch(/\\?"verdict\\?": ?\\?"warn/);
  });

  it.each(['edits', 'commit'] as const)('has more time than a page for the %s', async (part) => {
    const wanted = noTime(part);
    await run(runReviewCommand);
    expect(new Set(wanted)).toEqual(new Set([undefined]));
    for (const gate of [
      () => run(runVerifyCommand),
      () => run(runReviewCommand, GATE),
      () => run(runReviewCommand, '--fail-on-risk=high'),
      () => tool('verify_change'),
    ]) {
      wanted.length = 0;
      await gate();
      expect(wanted.length).toBeGreaterThan(0);
      for (const ms of wanted) expect(ms).toBeGreaterThan(30_000);
    }
  });
});

describe('an answer about the code', () => {
  it('says that it is not whole', async () => {
    noTime('edits');
    expect((await run(runTestsCommand)).text).toMatch(/not complete/);
    for (const [command, ...argv] of [
      [runTestsCommand],
      [runDiagnosticsCommand],
      [runPackCommand, '--query=a'],
      [runGraphCommand, 'trace', '--symbol=a'],
      [runGraphCommand, 'impact', '--symbol=a'],
    ] as const)
      expect((await run(command, ...argv)).text, command.name).toMatch(NOTE);
    expect(JSON.parse((await run(runPackCommand, '--query=a', '--json')).text)).toMatchObject({
      indexNotes: [expect.stringMatching(NOTE)],
    });
  });

  it('says so to an agent', async () => {
    noTime('edits');
    expect(await tool('context_pack', { query: 'a' })).toMatch(NOTE);
    expect(await tool('graph_trace', { symbol: 'a' })).toMatch(NOTE);
    expect(await tool('affected_tests')).toMatch(USER_IN_JSON);
    expect(await tool('change_review')).toMatch(USER_IN_JSON);
  });

  it('says nothing of it when it is whole', async () => {
    for (const [command, ...argv] of [
      [runTestsCommand],
      [runPackCommand, '--query=a'],
      [runGraphCommand, 'trace', '--symbol=a'],
    ] as const)
      expect((await run(command, ...argv)).text).not.toMatch(NOTE);
  });
});
