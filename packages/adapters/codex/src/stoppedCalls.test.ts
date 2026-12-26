import { describe, expect, it } from 'vitest';
import { pageOfLines } from './testing/recordedPage.ts';

/*
 * Codex writes the same words for a call that the person stopped and for one that they did not permit. A
 * process goes on after it was stopped, and an item tells its end when it comes. Nothing tells of one
 * that never began, but a hook tells that the person was asked.
 */

const THREAD = '01a00001-0000-7000-8000-000000000003';
const SAID = 'aborted by user after 2.2s';
const TAP = '# tests 4\n# pass 3\n# fail 1\n';

type Payload = Record<string, unknown>;
const at = (second: number) => new Date(Date.UTC(2026, 11, 25, 12, 0, second)).toISOString();

const meta = { id: THREAD, cwd: '/Users/me/shop', cli_version: '0.151.0' };
const turn = { turn_id: 't1' };
const asked = { type: 'item_completed', ...turn, item: { type: 'UserMessage', id: 'u1' } };
const begin: Payload[] = [
  { type: 'task_started', ...turn },
  { ...asked, item: { ...asked.item, content: [{ type: 'text', text: 'Do it.' }] } },
];
/** The rollout, a line in every second, in the form in which a session is kept since 0.151. */
const record = (payloads: Payload[], header: Payload = { history_mode: 'paginated' }) =>
  [{ ...meta, ...header }, ...payloads].map((payload, i) =>
    JSON.stringify({
      timestamp: at(i),
      type: i === 0 ? 'session_meta' : 'call_id' in payload ? 'response_item' : 'event_msg',
      payload,
    }),
  );
const run = (cmd: string) => `await tools.exec_command({cmd: ${JSON.stringify(cmd)}});`;
/** A call that is stopped, as a script or by itself. */
const scripted = (script: string): Payload[] => [
  { type: 'custom_tool_call', name: 'exec', call_id: 'call_1', input: script },
  { type: 'custom_tool_call_output', call_id: 'call_1', output: SAID },
];
const direct = (cmd: string): Payload[] => [
  {
    ...{ type: 'function_call', name: 'exec_command', call_id: 'call_1' },
    arguments: JSON.stringify({ cmd }),
  },
  { type: 'function_call_output', call_id: 'call_1', output: SAID },
];
const ended = (id: string, command: string, exit_code: number, printed = TAP, from = 3) => ({
  ...{ type: 'item_completed', ...turn, started_at_ms: Date.parse(at(from)) + 700 },
  item: {
    ...{ type: 'CommandExecution', id, status: exit_code ? 'failed' : 'completed' },
    ...{ command: ['/bin/zsh', '-lc', command], exit_code, aggregated_output: printed },
  },
});
const aborted = { type: 'turn_aborted', ...turn, reason: 'interrupted' };

/** The hooks of the call, half a second after its line in the rollout. */
const hooks = (tool_use_id: string, command: string, ...names: string[]) =>
  names.map((hook_event_name, i) =>
    JSON.stringify({
      at: at(3).replace('.000Z', `.${500 + i}Z`),
      payload: {
        ...{ session_id: THREAD, hook_event_name, ...turn, cwd: '/Users/me/shop' },
        ...{ tool_name: 'Bash', tool_use_id, tool_input: { command } },
      },
    }),
  );
/** `late`: the hooks are read behind so many lines of the rollout, and not by their time. */
const read = (lines: string[], told: string[] = [], late?: number | 'last') => {
  const { steps, page, say } = pageOfLines(lines, told, late === 'last' ? lines.length : late);
  const check = page.facts.runs.flatMap((one) => [say.result(one), ...say.notes(page, one)]);
  return { steps: steps.flat(), check };
};
const EITHER = 'interrupted or not permitted; the record does not show which';

describe.each([
  ['by itself', 'call_1', direct],
  ['in a script', 'exec-1', (cmd: string) => scripted(run(cmd))],
])('a command that was stopped, called %s', (_, id, stopped) => {
  it('has the result that its process came to later, with hooks and without', () => {
    const lines = record([...begin, ...stopped('npm test'), aborted, ended(id, 'npm test', 1)]);
    for (const told of [[], hooks(id, 'npm test', 'PreToolUse')])
      expect(read(lines, told)).toEqual({
        steps: ['npm test | failed | 3\u00a0passed | 1\u00a0failed'],
        check: ['3\u00a0passed, 1\u00a0failed'],
      });
  });

  it('has also a good result, which the stop does not contradict', () => {
    const passed = ended(id, 'npm test', 0, '# pass 4\n# fail 0\n');
    const lines = record([...begin, ...stopped('npm test'), aborted, passed]);
    for (const told of [[], hooks(id, 'npm test', 'PreToolUse')])
      expect(read(lines, told)).toEqual({
        steps: ['npm test | 4\u00a0passed'],
        check: ['4\u00a0passed'],
      });
  });

  it('has none when Codex ended its process with itself', () => {
    const lines = record([
      ...begin,
      ...stopped('npm test'),
      aborted,
      ended(id, 'npm test', -1, ''),
    ]);
    expect(read(lines, hooks(id, 'npm test', 'PreToolUse')).steps).toEqual([
      'npm test | interrupted',
    ]);
  });

  it('may never have begun where nothing tells that nobody was asked for a permission', () => {
    const lines = record([...begin, ...stopped('npm test'), aborted]);
    const either = {
      steps: [`npm test | ${EITHER}`],
      check: [
        'no result recorded',
        'The command was interrupted or not permitted. The record does not show which.',
      ],
    };
    expect(read(lines)).toEqual(either);
    expect(read(lines, hooks(id, 'npm test', 'PreToolUse', 'PermissionRequest'))).toEqual(either);
    expect(read(lines, hooks(id, 'npm test', 'PreToolUse'))).toEqual({
      steps: ['npm test | interrupted'],
      check: [
        'no result recorded',
        'The command was interrupted, and no end of this check is recorded.',
      ],
    });
  });
});

it('is not the same command that ran after it', () => {
  const [first = {}] = scripted(run('npm test'));
  const result = { type: 'custom_tool_call_output', call_id: 'call_2', output: 'Script completed' };
  for (const script of [run('npm test'), 'await tools.exec_command(next);']) {
    const again = [{ ...first, call_id: 'call_2', input: script }];
    const lines = record([
      ...[...begin, ...scripted(run('npm test')), ...again],
      ...[ended('exec-2', 'npm test', 0, '# pass 4\n# fail 0\n', 5), result],
    ]);
    expect(read(lines).steps).toEqual([`npm test | ${EITHER}`, 'npm test | 4\u00a0passed']);
  }
});

it('is not one that ran before it, nor each of two that ran in one script', () => {
  const [first = {}] = scripted(run('npm test'));
  const left = { type: 'custom_tool_call_output', call_id: 'call_0', output: 'Script completed' };
  const before = [{ ...first, call_id: 'call_0' }, left];
  const passed = '# pass 4\n# fail 0\n';
  const after = record([
    ...[...begin, ...before, ...scripted(run('npm test')), aborted],
    ended('exec-0', 'npm test', 0, passed),
  ]);
  expect(read(after).steps).toEqual(['npm test | 4\u00a0passed', `npm test | ${EITHER}`]);
  const both = record([
    ...[...begin, ...scripted(`${run('npm test')} ${run('npm test')}`), aborted],
    ...[ended('exec-1', 'npm test', 1), ended('exec-2', 'npm test', 0, passed)],
  ]);
  expect(read(both).steps).toEqual([
    'npm test | failed | 3\u00a0passed | 1\u00a0failed',
    'npm test | 4\u00a0passed',
  ]);
});

it('is asked about by its own request, and not by one for another command', () => {
  const calls = ['npm test', 'git push'].flatMap((cmd, i) =>
    hooks(`exec-${i}`, cmd, 'PreToolUse').map((line) => line.replace('.500Z', `.${500 + i}Z`)),
  );
  const [request = ''] = hooks('exec-1', 'git push', 'PermissionRequest');
  const lines = record([...begin, ...scripted(`${run('npm test')} ${run('git push')}`), aborted]);
  const later = (line: string) => line.replace(':03.500Z', ':09.500Z');
  expect(read(lines, [...calls, request.replace('.500Z', '.502Z')]).steps).toEqual([
    'npm test | interrupted',
    `git push | ${EITHER}`,
  ]);
  // Nor by one that came when the call was over.
  const [again = ''] = hooks('exec-3', 'npm test', 'PermissionRequest');
  expect(read(lines, [...calls, later(again)]).steps[0]).toBe('npm test | interrupted');
});

it('is no more than its words in an older record, which has no items for its processes', () => {
  const older = { history_mode: 'legacy', cli_version: '0.140.0' };
  const lines = record([...begin.slice(0, 1), ...direct('npm test')], older);
  expect(read(lines).steps).toEqual(['npm test']);
});

it('is one step also where its hook is read after the stop, and then it began for sure', () => {
  const lines = record([...begin, ...scripted(run('npm test')), aborted]);
  const result = ended('exec-1', 'npm test', 1);
  const [hook = ''] = hooks('exec-1', 'npm test', 'PreToolUse');
  expect(read(lines, [hook], 'last').steps).toEqual(['npm test | interrupted']);
  expect(
    read(record([...begin, ...scripted(run('npm test')), aborted, result]), [hook], 6),
  ).toEqual({
    steps: ['npm test | failed | 3\u00a0passed | 1\u00a0failed'],
    check: ['3\u00a0passed, 1\u00a0failed'],
  });
  // A second one in the same script is another step.
  const twice = record([...begin, ...scripted(`${run('npm test')} ${run('npm test')}`), aborted]);
  const [second = ''] = hooks('exec-2', 'npm test', 'PreToolUse');
  expect(read(twice, [hook, second], 'last').steps).toHaveLength(2);
});

it('is an edit with its file where that one ended after the stop', () => {
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** End Patch';
  const change = { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n', move_path: null };
  const changes = { '/Users/me/shop/src/a.ts': change };
  const lines = record([
    ...[...begin, ...scripted(`await tools.apply_patch(${JSON.stringify(patch)});`)],
    {
      ...{ type: 'item_completed', ...turn, started_at_ms: Date.parse(at(3)) + 700 },
      item: { type: 'FileChange', id: 'exec-p', status: 'completed', changes },
    },
    aborted,
  ]);
  const [hook = ''] = hooks('exec-p', patch, 'PreToolUse');
  const told = hook.replace('"Bash"', '"apply_patch"');
  for (const { page, steps } of [pageOfLines(lines), pageOfLines(lines, [told])]) {
    expect(steps.flat()).toEqual(['Edit /Users/me/shop/src/a.ts | 1 file']);
    expect(page.files.sum).toMatchObject({ files: 1, added: 1, removed: 1 });
  }
});

describe('a script that was stopped', () => {
  const steps = (script: string, ...inside: Payload[]) => {
    const [call = {}, output = {}] = scripted(script);
    return read(record([...begin, call, ...inside, output, aborted])).steps;
  };

  it('is told as the first command that has no end, for that one was called', () => {
    const script = `${run('ls')} ${run('npm test')} ${run('git push')}`;
    const first = ended('exec-1', 'ls', 0, 'label.mjs');
    expect(steps(script, first)).toEqual([`npm test | ${EITHER}`, 'ls']);
    expect(steps(`${run('ls')} ${run('ls')}`, first)).toEqual([`ls | ${EITHER}`, 'ls']);
  });

  const there = (cmd: string, folder = '"/Users/me/.aws"') =>
    `await tools.exec_command({cmd: ${JSON.stringify(cmd)}, workdir: ${folder}});`;

  it.each([
    ['cat config'],
    ['grep -n region config # all'],
    ['echo "region = b" > config'],
    ['ls'],
  ])('is told so also behind a command in the folder of a sensitive file: %s', (cmd) => {
    const first = ended('exec-1', cmd, 0, 'x');
    const [, one] = steps(`${there(cmd)} ${run('npm test')}`, first);
    expect(steps(`${there(cmd)} ${run('npm test')}`, first)).toEqual([`npm test | ${EITHER}`, one]);
    // Nobody can tell the folder of this one, but one of the script says that it can be a sensitive file.
    const perhaps = `const d = pick("/Users/me/.aws"); ${there(cmd, 'd')} ${run('npm test')}`;
    expect(steps(perhaps, first)).toEqual([`npm test | ${EITHER}`, one]);
  });

  it('is told so also behind a command that the script puts together', () => {
    const script = `const f = "a.txt"; await tools.exec_command({cmd: "cat " + f}); ${run('ls')}`;
    const first = ended('exec-1', 'cat a.txt', 0, 'x');
    expect(steps(script, first)).toEqual([`ls | ${EITHER}`, 'cat a.txt']);
    // The same command ended, but it began before this script did.
    expect(steps(script, ended('exec-0', 'cat a.txt', 0, 'x', 1))).toEqual([
      'cat a.txt',
      `cat a.txt | ${EITHER}`,
    ]);
  });

  it('tells nothing of what a command writes there, or perhaps there', () => {
    const writes = 'echo "region = mango" > config';
    const perhaps = `const d = pick("/Users/me/.aws"); ${there(writes, 'd')}`;
    for (const script of [there(writes), perhaps])
      expect(steps(script)).toEqual([`echo … > config | ${EITHER}`]);
  });

  it('is one step with the end that its command comes to in the folder of a sensitive file', () => {
    const [call = {}, output = {}] = scripted(there('cat config'));
    const lines = [...begin, call, output, aborted];
    const alone = [`cat config | ${EITHER}`];
    expect(read(record(lines)).steps).toEqual(alone);
    const late = record([...lines, ended('exec-1', 'cat config', 0, 'x')]);
    for (const told of [[], hooks('exec-1', 'cat config', 'PreToolUse')])
      expect(read(late, told).steps).toEqual(['cat config']);
  });

  it('is told as a script where nobody can tell what it had begun', () => {
    const patch = 'await tools.apply_patch(next);';
    for (const script of [`${patch} ${run('npm test')}`, 'await tools.exec_command(next);'])
      expect(steps(script)).toEqual([`Code cell | ${EITHER}`]);
  });
});

describe('one of two scripts that ran at the same time and both write out one command', () => {
  const script = (call_id: string, ...commands: string[]): Payload => ({
    ...{ type: 'custom_tool_call', name: 'exec', call_id, input: commands.map(run).join(' ') },
  });
  const output = (call_id: string, said: string): Payload => ({
    ...{ type: 'custom_tool_call_output', call_id, output: said },
  });
  const goesOn = output(
    'call_0',
    'Script running with cell ID 7\nWall time 1.0 seconds\nOutput:\n',
  );
  const wait: Payload = {
    ...{ type: 'function_call', name: 'wait', call_id: 'call_2' },
    arguments: JSON.stringify({ cell_id: '7' }),
  };
  const test = (from: number) => ended('exec-1', 'npm test', 0, 'x', from);
  /**
   * The commands that the page tells as stopped. The first script stands in line 3 and lets go in line
   * 4, and the second one begins in line 5.
   */
  const stopped = (first: string[], second: string[], ...then: Payload[]) => {
    const scripts = [script('call_0', ...first), goesOn, script('call_1', ...second)];
    const { steps } = read(record([...begin, ...scripts, ...then, aborted]));
    const said = steps.filter((step) => step.endsWith(` | ${EITHER}`) && !/^Code cell/.test(step));
    return said.map((step) => step.split(' | ')[0]);
  };
  const [one, two] = [['npm test', 'git push'], ['npm test']];
  const [first, second] = [[wait, output('call_2', SAID)], [output('call_1', SAID)]];
  const isOver = output('call_1', 'Script completed\nWall time 0.1 seconds\nOutput:\n');

  it('names no command where nobody knows in which of them that one ended', () => {
    for (const stop of [first, second]) {
      expect(stopped(one, two, test(5), ...stop)).toEqual([]);
      expect(stopped(two, one, test(5), ...stop)).toEqual([]);
    }
  });

  it('names it where it ended in the other one, which ran to its end or alone had begun by then', () => {
    expect(stopped(one, two, test(5), isOver, ...first)).toEqual(['npm test']);
    expect(stopped(two, one, test(3), ...second)).toEqual(['npm test']);
  });

  it('names the one behind it where it ended in this one', () => {
    expect(stopped(one, two, test(3), ...first)).toEqual(['git push']);
    // The end that came before it is one of the other script then.
    const before = ended('exec-2', 'npm test', 0, 'x', 5);
    expect(stopped(one, two, before, test(3), isOver, ...first)).toEqual(['git push']);
  });
});
