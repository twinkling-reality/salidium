import { expect, it } from 'vitest';
import { codexAdapter } from './index.ts';

const PLAN =
  "await tools.update_plan({plan:[{step:'one',status:'completed'},{step:'two',status:'pending'}]})";
const OK = 'Script completed\nWall time 0.1 seconds\nOutput:\n\n';

function plans(script: string, output: string | undefined): number {
  let second = 0;
  const line = (type: string, payload: object) => {
    second += 1;
    return JSON.stringify({ timestamp: `2026-11-01T00:00:0${second}.000Z`, type, payload });
  };
  const parser = codexAdapter.createRecordParser({
    sessionId: 'codex:11111111-1111-4111-8111-111111111111',
    providerSessionId: '11111111-1111-4111-8111-111111111111',
    path: '/t/x.jsonl',
    observedAt: '2026-12-01T00:00:00.000Z',
  });
  const lines = [
    line('session_meta', { cwd: '/repo', cli_version: '0.150.0' }),
    line('event_msg', { type: 'task_started', turn_id: 't1' }),
    line('response_item', { type: 'custom_tool_call', call_id: 'x', name: 'exec', input: script }),
  ];
  if (output !== undefined)
    lines.push(line('response_item', { type: 'custom_tool_call_output', call_id: 'x', output }));
  return lines
    .flatMap((text, i) => parser.parseRecord(text, i + 1))
    .filter((event) => event.kind === 'plan.updated').length;
}

// Each of these scripts always reaches its plan. Main 8fb3cf3 stores the plan of every one.
it.each([
  ['a return inside an earlier callback', `const l = xs.filter(x => { return x; });\n${PLAN};`],
  ['a helper function before it', `function f(x) { return x + 1; }\n${PLAN};`],
  ['a break inside an earlier loop', `for (const x of xs) { if (x) break; }\n${PLAN};`],
  ['a property named exit', `text(r.exit);\n${PLAN};`],
  ['no semicolons, a ternary on the line before', `const n = a ? 1 : 2\n${PLAN}`],
  ['no semicolons, optional chaining before', `text(r?.output)\n${PLAN}`],
  ['no semicolons, an arrow function before', `const f = x => x.trim()\n${PLAN}`],
])('keeps the plan of a script with %s', (_name, script) => {
  expect(plans(script, OK)).toBe(1);
});

it.each([
  ['aborted: 0 tests', `${OK}aborted: 0 tests\n`],
  ['Script failed: 0', `${OK}Script failed: 0\n`],
])('keeps the plan when a command of the finished script printed "%s"', (_name, output) => {
  expect(plans(`${PLAN};`, output)).toBe(1);
});
