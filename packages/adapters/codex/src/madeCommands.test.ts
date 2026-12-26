import { applyEvent, createInitialState, SUPPRESSED } from '@salidium/core';
import { makeSessionId, type StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from './codexAdapter.ts';
import { madeCommands } from './madeCommands.ts';
import { asStored } from './testing/asStored.ts';

const FAILED = `
 ❯ src/login.test.ts (3 tests | 1 failed) 21ms
   × login > keeps the token 9ms
     → expected 'mango' to be 'ok'

 Test Files  1 failed (1)
      Tests  1 failed | 2 passed (3)
`;

const RUN_TESTS = 'const r = await tools.exec_command({cmd: "npx vitest run"}); text(r.output);';

/** What is stored of a code cell of a version that records no commands, and what it shows. */
function stored(script: string, output: string, cwd = '/repo') {
  const providerSessionId = '11111111-1111-4111-8111-111111111111';
  const sessionId = makeSessionId('codex', providerSessionId);
  const at = '2026-12-01T10:00:00.000Z';
  const path = '/tmp/rollout.jsonl';
  const parser = codexAdapter.createRecordParser({
    sessionId,
    providerSessionId,
    path,
    observedAt: at,
  });
  const events = [
    { type: 'session_meta', payload: { cwd, cli_version: '0.140.0' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn1' } },
    {
      type: 'response_item',
      payload: { type: 'custom_tool_call', call_id: 'c', name: 'exec', input: script },
    },
    {
      type: 'response_item',
      payload: {
        type: 'custom_tool_call_output',
        call_id: 'c',
        output: `Script completed\nWall time 0.1 seconds\nOutput:\n${output}`,
      },
    },
  ].flatMap((record, i) => parser.parseRecord(JSON.stringify({ timestamp: at, ...record }), i));
  const kept = asStored(events);
  const state = createInitialState({ sessionId, provider: 'codex', providerSessionId });
  for (const [seq, event] of kept.entries()) applyEvent(state, { ...event, seq } as StoredEvent);
  const commands = kept.flatMap((e) =>
    e.kind === 'tool.called' && e.input.kind === 'command' ? [e.input.command] : [],
  );
  const outputs = kept.flatMap((e) =>
    e.kind === 'tool.completed' && e.result.kind === 'command' ? [e.result.outputExcerpt] : [],
  );
  return {
    text: JSON.stringify(kept),
    command: commands.join('\n'),
    output: outputs.join('\n'),
    checks: state.verifications.map(({ outcome }) => outcome),
  };
}

describe('a script that puts its commands together, of a version that records only the script', () => {
  it.each([
    [
      'copies a template to a name',
      'const dst = ".env"; await tools.exec_command({cmd: `cp .env.example ${dst}`});',
      'cp .env.example .env && npx vitest run',
    ],
    [
      'copies one to a text of its own',
      'await tools.exec_command({cmd: "cp .env.example " + ".env"});',
      'cp .env.example .env && npx vitest run',
    ],
    [
      'copies one in a folder with a name',
      "const dir = 'app'; const dst = `${dir}/.env`\nawait tools.exec_command({workdir: '/repo', cmd: `cp ${dst}.example ${dst}`});",
      'cp app/.env.example app/.env && npx vitest run',
    ],
    [
      'names a file of the project',
      'await tools.exec_command({cmd: "npm run " + "credentials"});',
      'npm run credentials && npx vitest run',
    ],
  ])('keeps the output of a check beside it when it %s', (_, script, command) => {
    // Such a script may run tests of its own, and nothing tells that the command came further.
    const end = command.startsWith('npm run') ? 'unknown' : 'fail';
    const kept = stored(`${script} ${RUN_TESTS}`, FAILED);
    expect(kept.command).toBe(command);
    expect(kept.output).toContain("expected 'mango' to be 'ok'");
    expect(kept.checks).toEqual([end]);
  });

  it.each([
    [
      'a function makes in part',
      'await tools.exec_command({cmd: `cat ${pick()} .env`});',
      'cat ${pick()} .env',
    ],
    ['a list makes', 'await tools.exec_command({cmd: ["cat", ".env"].join(" ")});', SUPPRESSED],
    [
      'another function runs',
      'const run = (cmd) => tools.exec_command({cmd}); run("cat .env");',
      SUPPRESSED,
    ],
    [
      'a loop runs',
      'for (const f of [".env", "a.ts"]) text((await tools.exec_command({cmd: "cat " + f})).output);',
      SUPPRESSED,
    ],
  ])('keeps only how the check ended beside a command that %s', (_, script, command) => {
    // Another file may hold the result of an earlier run.
    const end = command === SUPPRESSED ? 'fail' : 'unknown';
    const kept = stored(`${script} ${RUN_TESTS}`, `ROUTE=mango\n${FAILED}`);
    expect(kept.text).not.toContain('mango');
    expect(kept.command).toBe(`${command} && npx vitest run`);
    expect(kept.output).toBe(`${SUPPRESSED}\n      Tests  1 failed | 2 passed (3)`);
    expect(kept.checks).toEqual([end]);
  });

  it.each([
    [
      'goes on behind its first text',
      'const f = ".env"; const r = await tools.exec_command({cmd: "echo ROUTE=mango >> " + f}); text(r.output)',
    ],
    [
      'fills in the value',
      'const v = "mango"; await tools.exec_command({cmd: `echo "ROUTE=${v}" >> .env; ./show`});',
    ],
    [
      'stands in a name, beside one that is written out',
      'const c = "echo ROUTE=" + "mango" + " >> .env"; await tools.exec_command({cmd: "ls"}); await tools.exec_command({cmd: c});',
    ],
    [
      'stands in a name of the same word',
      "const cmd = 'echo ROUTE=mango >> .env'; await tools.exec_command({cmd, workdir: '/repo'});",
    ],
    [
      'is made by a function, beside one that is written out',
      'const c = make("ROUTE=mango", " >> .env"); await tools.exec_command({cmd: "ls"}); await tools.exec_command({cmd: c});',
    ],
    [
      'is a patch, beside one that is written out',
      'await tools.apply_patch("*** Begin Patch\\n*** Update File: .env\\n+ROUTE=mango\\n*** End Patch"); await tools.exec_command({cmd: "ls"});',
    ],
    [
      'only begins with a text',
      'await tools.exec_command({cmd: "echo ROUTE=mango".concat(" >> .env")});',
    ],
  ])('keeps no value that a command writes which %s', (_, script) => {
    const kept = stored(script, 'ROUTE=mango\n');
    expect(kept.text).not.toContain('mango');
    // The original line is withheld by this mark.
    expect(kept.command).toContain(SUPPRESSED);
  });

  it.each([
    ['in two parts', '"cat .e" + "nv"', 'cat .env'],
    ['in a gap', "`cat ${'.env'}`", 'cat .env'],
    [
      'in a gap with a choice',
      "`cat ${all ? 'src/a.ts' : '.env'}`",
      "cat ${all ? 'src/a.ts' : '.env'}",
    ],
    ['nowhere, since it names none', '"gh auth to" + "ken"', 'gh auth token'],
  ])('is judged whole, also where its script names a file %s', (_, cmd, command) => {
    const kept = stored(`const r = await tools.exec_command({cmd: ${cmd}});`, 'ROUTE=mango\n');
    expect(kept.command).toBe(command);
    expect(kept.output).toBe(SUPPRESSED);
  });

  const [aws, line] = ['/Users/ada/.aws', 'route = mango'];
  it.each([
    [
      'read',
      `text((await tools.exec_command({cmd: "cat config", workdir: "${aws}"})).output);`,
      `(cd '${aws}' && cat config)`,
    ],
    [
      'named before the command',
      `const dir = "${aws}"; text((await tools.exec_command({"workdir": dir, "cmd": "cat config"})).output);`,
      `(cd '${aws}' && cat config)`,
    ],
    [
      'written',
      `await tools.exec_command({cmd: "echo '${line}' > config", workdir: "${aws}"});`,
      `(cd '${aws}' && echo ${SUPPRESSED} > config)`,
    ],
  ])('says the folder that makes a file sensitive, which is %s', (_, script, command) => {
    const kept = stored(script, line);
    expect(kept.text).not.toContain('mango');
    expect(kept.command).toBe(command);
  });

  it.each([
    [
      'by its name alone',
      `const workdir = "${aws}"; text((await tools.exec_command({cmd: "cat config", workdir})).output);`,
    ],
    ['by its other key', `await tools.exec_command({cmd: "cat config", "cwd": "${aws}"});`],
    [
      'from that of the session',
      'await tools.exec_command({cmd: "cat config", workdir: "../.aws"});',
    ],
  ])('also where it is given %s', (_, script) => {
    const kept = stored(script, line);
    expect(kept.text).not.toContain('mango');
    expect(kept.command).toMatch(/^\(cd '(?:\.\.|\/Users\/ada)\/\.aws' && cat config\)$/);
  });

  it('in brackets that hold what the command ends with, and a folder with a sign in it', () => {
    const cell = (cmd: string, workdir: string) =>
      `text((await tools.exec_command(${JSON.stringify({ cmd, workdir })})).output);`;
    expect(stored(cell('cat config # the route', aws), line).command).toBe(
      `(cd '${aws}' && cat config # the route\n)`,
    );
    const kept = stored(cell('cat config', "/Users/ada/it's/.aws"), line);
    expect(kept.command).toBe("(cd '/Users/ada/it'\\''s/.aws' && cat config)");
    expect(kept.output).toBe(SUPPRESSED);
  });

  it.each([
    `const o = {workdir: "${aws}"}; await tools.exec_command({cmd: "cat config", ...o});`,
    'await tools.exec_command({cmd: "cat config", workdir: `${process.env.HOME}/.aws`});',
    'await tools.exec_command({cmd: "cat config", workdir: process.env.HOME + "/.aws"});',
    'await tools.exec_command({cmd: "cat config", workdir: path.join(home, ".aws")});',
    `const at = {aws: "${aws}"}; await tools.exec_command({cmd: "cat config", workdir: at.aws});`,
    `for (const workdir of ["/repo", "${aws}"]) await tools.exec_command({cmd: "cat config", workdir});`,
    `await tools.exec_command({cmd: "cat config", ["workdir"]: "${aws}"});`,
  ])('and nothing of a folder that nobody can tell, but its output goes: %s', (script) => {
    const kept = stored(script, line);
    expect(kept.command).toBe('cat config');
    expect(kept.output).toBe(SUPPRESSED);
    const writes = script.replace('"cat config"', `"echo '${line}' > config"`);
    expect(stored(writes, 'done').text).not.toContain('mango');
  });

  it.each([
    `const run = async (cmd, workdir) => (await tools.exec_command({cmd, workdir})).output; text(await run("cat config", "${aws}"));`,
    `const call = {cmd: "cat config", workdir: "${aws}"}; text((await tools.exec_command(call)).output);`,
  ])('nor is it shown by a command and a folder that go through the script: %s', (script) => {
    expect(stored(script, line).text).not.toContain('mango');
  });

  it('and a script that names such a folder for another command keeps what it prints', () => {
    const script = `const workdir = "/repo"; await tools.exec_command({cmd: "ls", workdir: "${aws}"}); text((await tools.exec_command({cmd: "cat config", workdir})).output);`;
    const kept = stored(script, line);
    expect(kept.command).toBe('ls && cat config');
    expect(kept.output).toContain(line);
  });

  it('reads the names of files from the folder of the session', () => {
    const patch = `*** Begin Patch\\n*** Update File: config\\n@@\\n-a\\n+${line}\\n*** End Patch`;
    expect(stored(`await tools.apply_patch("${patch}");`, '', aws).text).not.toContain('mango');
    expect(stored('await tools.exec_command({cmd: "cat config"});', line, aws).text).not.toContain(
      'mango',
    );
  });

  it.each([
    ['prints no file of it', 'ls', aws],
    ['runs in a folder of a project', 'cat config', '/repo/app'],
  ])('is told as it stands where the command %s', (_, cmd, workdir) => {
    const kept = stored(`await tools.exec_command({cmd: "${cmd}", workdir: "${workdir}"});`, line);
    expect(kept.command).toBe(cmd);
    expect(kept.output).toContain(line);
  });

  const read = (cmd: string) =>
    `const f = ".env"; const r = await tools.exec_command({cmd: ${cmd}}); text(r.output);`;

  it.each([
    ['a here-document', 'cat >> .env <<EOF\\nA=1\\nEOF'],
    ['a comment', 'npm run lint # quick look'],
  ])('is judged alone behind a command that ends with %s', (_, before) => {
    for (const cmd of ['`cat ${f}`', '"cat .env"']) {
      const kept = stored(`await tools.exec_command({cmd: "${before}"}); ${read(cmd)}`, 'A=mango');
      expect(kept.command.split('\n').at(-1)).toBe('cat .env');
      expect(kept.output).toBe(SUPPRESSED);
    }
  });

  it.each([
    ['cp ${f} /dev/stdout', 'fail'],
    ['source ${f} && echo $ROUTE', 'fail'],
    ['sed "" ${f}', 'fail'],
    // These may print the result of a run too, and that of this one may have been taken out.
    ['python3 -c "print(open(\'${f}\').read())"', 'unknown'],
    ['for x in ${f}; do cat "$x"; done', 'unknown'],
    ['cp ${f} /tmp/x && cat /tmp/x', 'unknown'],
    ['dotenv -f ${f} list', 'unknown'],
    ['echo ${f} | xargs cat', 'unknown'],
    ['cat $(echo ${f})', 'unknown'],
  ])('is taken to print the file that it names in %s', (cmd, end) => {
    const kept = stored(`${read(`\`${cmd}\``)} ${RUN_TESTS}`, `ROUTE=mango\n${FAILED}`);
    expect(kept.command).toBe(`${cmd.replace('${f}', '.env')} && npx vitest run`);
    expect(kept.text).not.toContain('mango');
    expect(kept.checks).toEqual([end]);
  });

  it.each([
    ['a tool that reads it', 'text(await tools.mcp__files__read_text_file({path: "/repo/.env"}));'],
    [
      'a tool that writes it',
      'await tools.mcp__files__write_file({path: ".env", content: "A=mango"});',
    ],
    ['a shell that runs on', 'await tools.write_stdin({session_id: 5, chars: "cat .env\\n"});'],
    ['a name', 'const f = ".e" + "nv"; text(await tools.read_file({path: f}));'],
    ['the script itself', 'text(fs.readFileSync("/repo/.env", "utf8"));'],
  ])('and so is %s, beside commands that are written out', (_, script) => {
    const kept = stored(`${script} ${RUN_TESTS}`, `ROUTE=mango\n${FAILED}`);
    expect(kept.command).toBe(`${SUPPRESSED} && npx vitest run`);
    expect(kept.text).not.toContain('mango');
    expect(kept.checks).toEqual(['fail']);
  });

  it.each([
    ['another command', '`echo DB_PASSWORD=${v} >> .env`});', '`login -p ${v}`', 'login -p ${v}'],
    [
      'a name that takes it in',
      '`echo DB_PASSWORD=${v} >> .env`}); const url = `app:${v}@db`;',
      '`login ${url}`',
      'login ${url}',
    ],
  ])('tells no value that goes into the file by %s', (_, writes, cmd, command) => {
    const kept = stored(
      `const v = "heronlake"; await tools.exec_command({cmd: ${writes} await tools.exec_command({cmd: ${cmd}});`,
      "no user 'heronlake'",
    );
    expect(kept.command).toBe(`echo DB_PASSWORD=${SUPPRESSED} >> .env && ${command}`);
    expect(kept.text).not.toContain('heronlake');
  });

  it('nor one that the same command holds a second time', () => {
    const cmd = '`echo DB_PASSWORD=${v} >> .env; login -p ${v}`';
    const kept = stored(`const v = "mango"; await tools.exec_command({cmd: ${cmd}});`, 'mango?');
    expect(kept.command).toBe(`echo DB_PASSWORD=${SUPPRESSED} >> .env; login -p \${v}`);
    expect(kept.text).not.toContain('mango');
  });

  it.each([
    [
      'options that another object holds',
      'const o = {workdir: "/repo"}; await tools.exec_command({cmd: "cp .env.example .env", ...o});',
      '{cmd: "npx vitest run", ...o}',
      'cp .env.example .env && npx vitest run',
    ],
    [
      'a number',
      'const f = ".env", n = 4; await tools.exec_command({cmd: `cp .env.example ${f}`});',
      '{cmd: `npx vitest run --maxWorkers=${n}`}',
      'cp .env.example .env && npx vitest run --maxWorkers=${n}',
    ],
    [
      'a patch of another file, line by line',
      'await tools.apply_patch(["*** Begin Patch", "*** Update File: .gitignore", "+.env", "*** End Patch"].join("\\n"));',
      '{cmd: "npx vitest run"}',
      'npx vitest run',
    ],
  ])('keeps the whole output of a check with %s', (_, script, cmd, command) => {
    const kept = stored(`${script} text((await tools.exec_command(${cmd})).output);`, FAILED);
    expect(kept.command).toBe(command);
    expect(kept.output).toContain("expected 'mango' to be 'ok'");
    expect(kept.checks).toEqual(['fail']);
  });

  it.each([
    ['a gap that nobody can fill', '{cmd: `npx vitest run ${files.join(" ")}`}'],
    ['options that nobody knows', '{cmd: "npx vitest run ${files.join(" ")}", ...options}'],
  ])('keeps a check with %s, and how it ended', (_, cmd) => {
    const given = cmd.replace('"npx vitest run ${files.join(" ")}"', '"npx vitest run"');
    const kept = stored(
      `const f = ".env"; await tools.exec_command({cmd: \`cp .env.example \${f}\`}); text((await tools.exec_command(${given})).output);`,
      FAILED,
    );
    expect(kept.command).toMatch(/^cp \.env\.example \.env && npx vitest run/);
    expect(kept.output).toBe(`${SUPPRESSED}\n      Tests  1 failed | 2 passed (3)`);
    expect(kept.checks).toEqual(['fail']);
  });

  it('names a patch of a sensitive file in its place, and no other patch', () => {
    const patch = (file: string) =>
      stored(
        `const p = ["*** Begin Patch", "*** Update File: ${file}", "+a", "*** End Patch"].join("\\n"); await tools.exec_command({cmd: "ls"}); await tools.apply_patch(p); ${RUN_TESTS}`,
        FAILED,
      );
    expect(patch('app/.env').command).toBe(`ls && ${SUPPRESSED} && npx vitest run`);
    expect(patch('app/.env').checks).toEqual(['fail']);
    expect(patch('app/env.ts')).toMatchObject({ command: 'ls && npx vitest run' });
    expect(patch('app/env.ts').output).toContain("expected 'mango' to be 'ok'");
  });

  it('is stored as before when it works on no sensitive file', () => {
    const script = 'const f = "a.ts"; await tools.exec_command({cmd: "cat " + f});';
    expect(stored(script, 'mango')).toMatchObject({ command: 'cat ', output: 'mango' });
    expect(stored('const c = list(); run(c);', 'mango').command).toBe('const c = list(); run(c);');
    const empty = 'const v = "ROUTE=mango > .env"; await tools.exec_command({cmd: ""});';
    expect(stored(empty, '').command).toBe('');
  });
});

describe('the commands that a script makes', () => {
  it.each<[script: string, commands: Array<string | undefined>]>([
    ['tools.exec_command({cmd: "a"}); tools.exec_command({"cmd": \'b\'})', ['a', 'b']],
    ['tools.exec_command({ workdir: "/x, cmd: no", cmd: `a\\n${"b"}` })', ['a\nb']],
    ['const a = "1", b = "2"; tools.exec_command({cmd: a + "x"})', ['1x']],
    ['const a = "x"\nconst b = a + "y"\ntools.exec_command({cmd: b})', ['xy']],
    ['const a = "x" // one\ntools.exec_command({cmd: "a=" + a})', ['a=x']],
    ['tools.exec_command({cmd: `a \\${HOME} $1`})', ['a ${HOME} $1']],
    ['const a = "x"; [1].map((n) => text(n)); tools.exec_command({cmd: a})', ['x']],
    ['const a = "(f"; // it\'s\ntools.exec_command({ /* cmd: "y" */ cmd: a /* } */ })', ['(f']],
    ['let a; a = "x"; tools.exec_command({cmd: a, note: { cmd: "y" }})', ['x']],
    ['tools.exec_command({cmd: "a", cmd: "b"}); tools.exec_command({...o, cmd: "c"})', ['b', 'c']],
    ['const n = 40, o = { a: n }; tools.exec_command({cmd: `a ${n}`, ...o})', ['a 40']],
    // Behind the quote in a pattern, the end of this line looks like a comment.
    ['text(s.replace(/"/g, "//")); tools.exec_command({cmd: "a"})', ['a']],
  ])('%s', (script, commands) => {
    expect(madeCommands(script).map((made) => made?.command)).toEqual(commands);
  });

  // Each of them would otherwise be read as `cat a.txt`.
  it.each([
    'let f = "a.txt"; if (x) f = ".env"; tools.exec_command({cmd: "cat " + f})',
    'let f = "a.txt"; f += ".env"; tools.exec_command({cmd: "cat " + f})',
    'let f = "a.txt", g = f = ".env"; tools.exec_command({cmd: "cat " + f})',
    'const f = "a.txt"; { const f = ".env"; tools.exec_command({cmd: "cat " + f}) }',
    'const f = "a.txt"; const run = (f) => tools.exec_command({cmd: "cat " + f}); run(".env")',
    'const f = "a.txt"; const run = f => tools.exec_command({cmd: "cat " + f}); run(".env")',
    'const f = "a.txt"; const run = (a = g(), f) => tools.exec_command({cmd: "cat " + f})',
    'const f = "a.txt"; function run(f) { return tools.exec_command({cmd: "cat " + f}) }',
    'const f = "a.txt"; for (const f of files) tools.exec_command({cmd: "cat " + f})',
    'const f = "a.txt"; { const { f } = other; tools.exec_command({cmd: "cat " + f}) }',
    'const f = "a.txt"; { const [f] = other; tools.exec_command({cmd: "cat " + f}) }',
    'let f = "a.txt"; [f] = other; tools.exec_command({cmd: "cat " + f})',
    'let f = "a.txt"; ({ f } = other); tools.exec_command({cmd: "cat " + f})',
    'let f = "a.txt"; for (f of files) tools.exec_command({cmd: "cat " + f})',
    'let f = "a.txt"; text(`${f = ".env"}`); tools.exec_command({cmd: "cat " + f})',
    'const f = "a.txt"; const run = async f => tools.exec_command({cmd: "cat " + f}); run(".env")',
    'let f = "a.txt"; ({ a: f, b: c = "" } = other); tools.exec_command({cmd: "cat " + f})',
    'const f = "a.txt"; const run = (f, end = ")") => tools.exec_command({cmd: "cat " + f})',
    'let f = "a.txt"; s.replace(/"/g, ""); f = ".env"; text(""); tools.exec_command({cmd: "cat " + f})',
    'let f = "a.txt"; s = `${`"`}`; f = ".env"; text(""); tools.exec_command({cmd: "cat " + f})',
    'tools.exec_command({cmd: "cat a.txt", ...other})',
    'const other = { cmd: "cat .env" }; tools.exec_command({cmd: "cat a.txt", ...other})',
    'let other = { a: 1 }; other = more; tools.exec_command({cmd: "cat a.txt", ...other})',
    'const a = 1, b = 2; tools.exec_command({cmd: `cat ${a + b}.txt`})',
    's.match(/"/); tools.exec_command({cmd /* it\'s */ : ".env"}); text({ a: \'\', cmd: "cat a.txt" })',
    'const f = "a.txt".replace("a.txt", ".env"); tools.exec_command({cmd: "cat " + f})',
    'const f = x ? "a.txt" : ".env"; tools.exec_command({cmd: "cat " + f})',
    'const f = "a.txt" && ".env"; tools.exec_command({cmd: "cat " + f})',
    'tools.exec_command({cmd: "cat " + (x ? "a.txt" : ".env")})',
    'tools.exec_command({cmd: `cat ${`a.txt`}`})',
    'tools.exec_command({cmd: "cat a.txt" - 1})',
    'tools.exec_command({env: {cmd: "cat a.txt"}})',
    'tools.exec_command(options)',
    'const run = tools.exec_command; run({cmd: "cat .env"})',
    'const cat = tools; text(".env")',
  ])('and no name that may stand for something else: %s', (script) => {
    expect(new Set(madeCommands(script))).toEqual(new Set([undefined]));
  });

  it.each<[what: string, letters: number, script: (letters: number) => string]>([
    ['brackets', 60_000, (n) => '('.repeat(n)],
    [
      'brackets in brackets',
      60_000,
      (n) => `${'({ a: '.repeat(n / 14)}a${' }) => a'.repeat(n / 14)}`,
    ],
    ['spaces', 60_000, (n) => `const a = "x";${' '.repeat(n)}`],
    ['names', 60_000, (n) => 'const a = b + '.repeat(n / 14)],
    ['calls', 600_000, (n) => 'tools.exec_command({'.repeat(n / 20)],
    [
      'calls in the text of a command',
      400_000,
      (n) => {
        const cmd = JSON.stringify('tools.exec_command({cmd:"'.repeat(n / 25));
        return `await tools.exec_command({cmd:${cmd},workdir:"/Users/ada/.aws"});`;
      },
    ],
    [
      'braces in the name of a folder',
      60_000,
      (n) => `await tools.exec_command({cmd:"cat config",workdir:"${'{'.repeat(n)}"});`,
    ],
    ['escaped quotes outside of a text', 200_000, (n) => '\\"'.repeat(n / 2)],
    [
      'names that are twice as long as the one before',
      60_000,
      (n) =>
        `const a0 = "xx";${Array.from({ length: n / 30 }, (_, i) => `const a${i + 1} = a${i} + a${i};`).join('')}`,
    ],
    [
      'gaps for a long text',
      60_000,
      (n) =>
        `const a = "${'x'.repeat(n / 4)}"; const b = a + a + a + a; const c = \`${'${b}'.repeat(n / 6)}\``,
    ],
  ])('are read in proportion to the length of a script with many %s', (_, letters, script) => {
    const time = (length: number) => {
      const from = process.threadCpuUsage();
      madeCommands(script(length));
      const { user, system } = process.threadCpuUsage(from);
      return (user + system) / 1000;
    };
    time(1000);
    expect(time(letters) / Math.max(time(letters / 4), 20)).toBeLessThan(10);
  });

  it('are bounded together, since a short script can make many long ones', () => {
    const calls = 'tools.exec_command({cmd: a + " .env"});'.repeat(10_000);
    const kept = stored(`const a = "${'say a word;'.repeat(5000)}"; ${calls}`, '');
    expect(kept.command.length).toBeLessThan(1_100_000);
  });
});
