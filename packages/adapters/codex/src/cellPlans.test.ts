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

// Each of these scripts always reaches its plan.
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

// None of these surely reaches its plan.
it.each([
  ['an early return', `if (done) { return; }\n${PLAN};`],
  ['an early exit', `if (done) exit();\n${PLAN};`],
  ['a condition on the line before', `if (ready)\n  ${PLAN}`],
  ['a condition on the line before, with a comment between', `if (ready) // or not\n  ${PLAN}`],
  ['an else on the line before', `if (ready) a()\nelse\n  ${PLAN}`],
  ['an operator at the end of the line before', `ready &&\n  ${PLAN}`],
  ['an operator at the start of its own line', `ready\n  && ${PLAN}`],
  ['an arrow at the end of the line before', `const later = async () =>\n  ${PLAN}`],
  ['a loop on the line before', `for (const x of xs)\n  ${PLAN}`],
])('leaves out the plan behind %s', (_name, script) => {
  expect(plans(script, OK)).toBe(0);
});

// A script that threw did not complete, so a finished one came to the plan behind the throw.
it.each([
  ['a check that throws', `if (r.exit_code !== 0) throw new Error(r.output);\n${PLAN};`],
  ['an error that is caught', `try { if (x) throw new Error("x"); } catch {}\n${PLAN};`],
])('keeps the plan behind %s only when the script says that it completed', (_name, script) => {
  expect(plans(script, OK)).toBe(1);
  expect(plans(script, 'Script failed\nWall time 0.1 seconds\nOutput:\n\nError: x')).toBe(0);
  expect(plans(script, 'Error: x')).toBe(0);
  expect(plans(script, undefined)).toBe(0);
});

it('leaves out the plan behind an early return, also when a throw stands there too', () => {
  expect(plans(`if (x) { return; }\nif (y) throw new Error("y");\n${PLAN};`, OK)).toBe(0);
});

it('reads a long script without semicolons in linear time', () => {
  const script = `${'const a = b ? 1 : 2\n'.repeat(3_000)}${PLAN}`;
  const from = performance.now();
  expect(plans(script, OK)).toBe(1);
  expect(performance.now() - from).toBeLessThan(2_000);
});
