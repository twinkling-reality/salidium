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

// A script that threw did not complete, so a finished one always came to its plan.
it.each([
  ['a check that throws', `if (r.exit_code !== 0) throw new Error(r.output);\n${PLAN};`],
  ['an error that is caught', `try { if (x) throw new Error("x"); } catch {}\n${PLAN};`],
])('keeps the plan of a finished script behind %s', (_name, script) => {
  expect(plans(script, OK)).toBe(1);
});

it('leaves out the plan of a script that threw before it', () => {
  const failed = 'Script failed\nWall time 0.1 seconds\nOutput:\n\nError: x';
  expect(plans(`if (x) throw new Error("x");\n${PLAN};`, failed)).toBe(0);
});
