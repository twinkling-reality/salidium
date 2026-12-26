import { applyEvent, createInitialState, createRedactor, redactEvent } from '@salidium/core';
import type { StoredEvent } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from './claudeCodeAdapter.ts';
import { mapPlanUpdate } from './toolMapping.ts';

const SECRET = 'mango-tango-42';

describe('ids of plan items the provider gives no id', () => {
  it.each([
    ['TodoWrite', { todos: [{ content: `Rotate ${SECRET}`, status: 'pending' }] }],
    ['ExitPlanMode', { plan: `# Plan\n\n1. Rotate ${SECRET}\n2. Deploy` }],
    ['TaskCreate', { subject: `Rotate ${SECRET}` }],
    ['TaskList', {}, { tasks: [{ subject: `Rotate ${SECRET}`, status: 'pending' }] }],
  ])('hold none of the text in %s', (tool, input, result = undefined as object | undefined) => {
    const items = mapPlanUpdate(tool, input, result)?.items ?? [];
    expect(items[0]?.text).toContain(SECRET);
    expect(items[0]?.id).not.toContain('mango');
    expect(items[0]?.id).toMatch(/^(?:todo|plan|task):[0-9a-f]{16}$/);
  });

  it('stay the same when the list is reordered or spaced differently, and tell repeats apart', () => {
    const ids = (...texts: string[]) =>
      mapPlanUpdate(
        'TodoWrite',
        { todos: texts.map((content) => ({ content, status: 'pending' })) },
        undefined,
      )?.items.map((item) => item.id) ?? [];
    const [a, b] = ids('Add tests', 'Fix it');
    expect(ids('Fix  it', 'add tests')).toEqual([b, a]);
    expect(new Set(ids('Fix it', 'Fix it')).size).toBe(2);
  });
});

const step = (password: string) => `Put DB_PASSWORD=${password} into the deploy script`;
const [ONE, OTHER] = ['otter-41-lagoon', 'heron-77-meadow'].map(step) as [string, string];

/** Each way in which steps come without an id, as a list of these texts. */
const LISTS: Array<
  [string, (...texts: string[]) => [tool: string, input: object, result: object]]
> = [
  [
    'TodoWrite',
    (...texts) => [
      'TodoWrite',
      { todos: texts.map((content) => ({ content, status: 'pending' })) },
      {},
    ],
  ],
  [
    'ExitPlanMode',
    (...texts) => ['ExitPlanMode', { plan: texts.map((text) => `1. ${text}`).join('\n') }, {}],
  ],
  [
    'TaskList',
    (...texts) => [
      'TaskList',
      {},
      { tasks: texts.map((subject) => ({ subject, status: 'pending' })) },
    ],
  ],
  ['TaskCreate', (...texts) => ['TaskCreate', { subject: texts[0] }, {}]],
];

/** The steps as the store gets them from a hook. */
function storedPlan([tool_name, tool_input, tool_response]: [string, object, object]) {
  const events = claudeCodeAdapter.parseHookPayload(
    {
      hook_event_name: 'PostToolUse',
      session_id: 'one',
      cwd: '/repo',
      tool_use_id: 'call',
      ...{ tool_name, tool_input, tool_response },
    },
    { receivedAt: '2026-08-19T00:00:00.000Z', run: 'r1' },
  );
  const [plan] = events.flatMap((event) => {
    const stored = redactEvent(event, createRedactor()).event;
    return stored.kind === 'plan.updated' ? [stored] : [];
  });
  if (!plan) throw new Error('no step was read');
  return plan;
}

describe('steps with a hidden password', () => {
  it.each(LISTS)('are stored alike for every guess of it, from %s', (_, list) => {
    const [plan, other] = [ONE, OTHER].map((text) => storedPlan(list(text)));
    expect(plan?.items[0]?.text).toContain('[SECRET#1]');
    expect(plan).toEqual(other);
  });

  it.each(LISTS.slice(0, 3))('stay as many as there are, from %s', (_, list) => {
    const ids = storedPlan(list(ONE, OTHER, 'Deploy')).items.map((item) => item.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  });

  it('keep their id where the password gets another number', () => {
    const [, list] = LISTS[0] ?? [];
    if (!list) throw new Error('no list');
    const mail = 'Send MAIL_PASSWORD=finch-52-harbour to nobody';
    const alone = storedPlan(list(ONE)).items[0];
    const second = storedPlan(list(mail, ONE)).items[1];
    expect(second?.text).toContain('[SECRET#2]');
    expect(second?.id).toBe(alone?.id);
  });

  it('are all in the plan when each was made by a call of its own', () => {
    const parser = claudeCodeAdapter.createRecordParser({
      sessionId: 'claude-code:one',
      providerSessionId: 'one',
      path: '/tmp/one.jsonl',
      observedAt: '2026-08-19T00:00:00.000Z',
    });
    let line = 0;
    const record = (role: 'assistant' | 'user', content: object) =>
      parser.parseRecord(
        JSON.stringify({
          type: role,
          uuid: `u${line}`,
          sessionId: 'one',
          timestamp: new Date(Date.UTC(2026, 7, 19, 0, 0, line)).toISOString(),
          message: { role, content: [content] },
        }),
        line++,
      );
    const events = [ONE, OTHER].flatMap((subject, i) => [
      ...record('assistant', {
        type: 'tool_use',
        id: `call${i}`,
        name: 'TaskCreate',
        input: { subject },
      }),
      ...record('user', { type: 'tool_result', tool_use_id: `call${i}`, content: 'Created.' }),
    ]);
    const redactor = createRedactor();
    const state = createInitialState({
      sessionId: 'claude-code:one',
      provider: 'claude-code',
      providerSessionId: 'one',
    });
    events.forEach((event, seq) => {
      applyEvent(state, { ...redactEvent(event, redactor).event, seq } as StoredEvent);
    });
    expect(state.plan.items.map((item) => item.text)).toEqual([
      'Put DB_PASSWORD=[SECRET#1] into the deploy script',
      'Put DB_PASSWORD=[SECRET#2] into the deploy script',
    ]);
  });
});
