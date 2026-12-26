import { applyEvent, createInitialState } from '@salidium/core';
import {
  type CanonicalEvent,
  CanonicalEventSchema,
  makeSessionId,
  type StoredEvent,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { unseenChanges } from '../../../core/src/projections/unseenChanges.ts';
import { codexAdapter } from './codexAdapter.ts';
import { parseCodexHookPayload, toolCallFromCodexHook } from './hookPayloads.ts';
import { asStored } from './testing/asStored.ts';
import { pageOfLines, recorded } from './testing/recordedPage.ts';
import { buildSyntheticRollout } from './testing/syntheticRollout.ts';

/*
 * Since 0.151 `codex exec` and the terminal program keep the history of a session as finished items
 * (`history_mode: "paginated"`). The fixtures are cut from rollouts that this version wrote.
 */

const THREAD = '01a00001-0000-7000-8000-000000000001';

type Payload = Record<string, unknown>;

const typeOf = ({ type }: Payload) =>
  /^(?:message|(?:custom_tool|function)_call(?:_output)?)$/.test(String(type))
    ? 'response_item'
    : 'event_msg';

/** Lines of a paginated rollout, one a second, each with the payload that is given. */
const writtenWith = (meta: Payload, ...payloads: Payload[]) => {
  const header = { id: THREAD, cwd: '/Users/me/shop', cli_version: '0.151.0' };
  return [{ ...header, history_mode: 'paginated', ...meta }, ...payloads].map((payload, i) =>
    JSON.stringify({
      timestamp: new Date(Date.UTC(2026, 11, 25, 12, 0, i)).toISOString(),
      type: i === 0 ? 'session_meta' : typeOf(payload),
      payload,
    }),
  );
};
const written = (...payloads: Payload[]) => writtenWith({}, ...payloads);
const begin = (turn_id: string) => ({ type: 'task_started', turn_id });
const item = (turn_id: string, body: Payload, thread_id = THREAD) => ({
  type: 'item_completed',
  thread_id,
  turn_id,
  item: body,
});
const asks = (id: string, ...content: object[]) => ({ type: 'UserMessage', id, content });
const says = (id: string, text: string, phase?: string) => ({
  type: 'AgentMessage',
  id,
  content: [{ type: 'Text', text }],
  phase,
});
const text = (words: string) => ({ type: 'text', text: words, text_elements: [] });

function parse(lines: string[], path = '/tmp/rollout.jsonl'): CanonicalEvent[] {
  const { id } = JSON.parse(lines[0] ?? '{}').payload;
  const parser = codexAdapter.createRecordParser({
    sessionId: makeSessionId('codex', id),
    providerSessionId: id,
    path,
    observedAt: '2026-12-25T13:00:00.000Z',
  });
  return lines
    .flatMap((line, i) => parser.parseRecord(line, i))
    .map((event) => CanonicalEventSchema.parse(event));
}

/** What the person and the agent said and how each turn ended, with the end of the turn's name. */
const said = (events: CanonicalEvent[]) =>
  events.flatMap((e) => {
    const turn = e.turnId?.slice(-4);
    if (e.kind === 'turn.started') return [[turn, 'asked', e.prompt]];
    if (e.kind === 'agent.message') return [[turn, e.phase, e.text]];
    if (e.kind === 'turn.ended') return [[turn, e.outcome, e.lastMessage]];
    return e.kind === 'compaction' ? [[turn, 'compacted']] : [];
  });

/** The state after these events. The store keeps one of each name, the first. */
function stateAfter(...batches: CanonicalEvent[][]) {
  const events = batches.flat();
  const sessionId = events[0]?.sessionId ?? '';
  const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
  const known = new Set<string>();
  for (const event of events) {
    if (known.has(event.id)) continue;
    known.add(event.id);
    applyEvent(state, { ...event, seq: known.size } as StoredEvent);
  }
  return state;
}

/** The requests of a state, each with what was added while the agent worked on it. */
const requests = (...batches: CanonicalEvent[][]) =>
  stateAfter(...batches).turns.map(({ prompt, added = [] }) => [
    prompt,
    ...added.map((a) => a.text),
  ]);

describe('a history kept as items', () => {
  it('tells the requests, words and ends that the older form tells of the same session', () => {
    const [older, newer] = (['legacy', 'paginated'] as const).map((history) =>
      parse(buildSyntheticRollout({ history }).lines),
    );
    expect(said(newer ?? [])).toEqual(said(older ?? []));
    const names = (events: CanonicalEvent[] = []) =>
      events.filter((e) => /:(?:start|end)$/.test(e.id)).map((e) => e.id.split('#')[1]);
    expect(names(newer)).toEqual(names(older));
    expect(names(newer)).toHaveLength(4);
  });

  it('tells them of a real session: stopped, without words, and one added while it worked', () => {
    const events = parse(recorded('codex-0.151-stopped-and-added'));
    const answer = 'The label stands in label.mjs and the names in names.mjs.';
    expect(said(events)).toEqual([
      ['f11f', 'asked', 'Run all the tests.'],
      ['f11f', 'commentary', 'I run the tests.'],
      ['f11f', 'interrupted', undefined],
      ['d524', 'asked', 'Tell me about the shop.'],
      ['d524', 'interrupted', undefined],
      ['182f', 'asked', 'Where is the label?'],
      ['182f', 'asked', 'Please also tell me where the names are.'],
      ['182f', 'final', answer],
      ['182f', 'completed', answer],
    ]);
  });

  it('is one with what the hooks tell, whichever comes first', () => {
    const rollout = parse(recorded('codex-0.151-stopped-and-added'));
    const hooks = rollout.flatMap((e) =>
      e.kind === 'turn.started'
        ? parseCodexHookPayload(
            {
              hook_event_name: 'UserPromptSubmit',
              session_id: e.sessionId.slice('codex:'.length),
              turn_id: e.turnId,
              prompt: e.prompt,
            },
            { receivedAt: e.ts },
          )
        : [],
    );
    const alone = requests(rollout);
    expect(alone).toEqual([
      ['Run all the tests.'],
      ['Tell me about the shop.'],
      ['Where is the label?', 'Please also tell me where the names are.'],
    ]);
    expect(requests(hooks, rollout)).toEqual(alone);
    expect(requests(rollout, hooks)).toEqual(alone);
  });

  it('keeps a request without words, such as a picture or a file alone, and joins the parts of one', () => {
    const picture = { type: 'local_image', path: '/Users/me/green.png' };
    const file = { type: 'mention', name: 'cart.mjs', path: '/Users/me/shop/src/cart.mjs' };
    const contents = [
      [picture],
      [{ type: 'image', image_url: 'data:image/png;base64,iVBO' }],
      [{ type: 'local_audio', path: '/Users/me/note.m4a' }],
      [text(''), { type: 'skill', name: 'review', path: '/Users/me/review/SKILL.md' }, file],
      [picture, text('What is its name?'), file, text(' And its size?')],
      [text('  ')],
    ];
    const events = contents.map((content, i) =>
      said(parse(written(begin('t1'), item('t1', asks(`u${i}`, ...content))))),
    );
    expect(events).toEqual([
      [['t1', 'asked', '[image]']],
      [['t1', 'asked', '[image]']],
      [['t1', 'asked', '[audio]']],
      [['t1', 'asked', '[review, cart.mjs]']],
      [['t1', 'asked', 'What is its name? And its size?']],
      [],
    ]);
  });

  it('tells once what one rollout holds in both forms, and twice what was said twice', () => {
    const asked = { type: 'user_message', message: 'Go on.', images: [] };
    const answered = { type: 'agent_message', message: 'Done.', phase: 'final_answer' };
    const thought = { type: 'agent_reasoning', text: 'Reading the cart' };
    const reasoning = (id: string) => ({ type: 'Reasoning', id, summary_text: [thought.text] });
    const older = [asked, thought, answered];
    const newer = [
      item('t1', asks('u1', text('Go on.'))),
      item('t1', reasoning('r1')),
      item('t1', says('m1', 'Done.', 'final_answer')),
    ];
    const once = [
      ['t1', 'asked', 'Go on.'],
      ['t1', 'commentary', 'Reading the cart'],
      ['t1', 'final', 'Done.'],
    ];
    const paired = older.flatMap((event, i) => [event, newer[i] ?? {}]);
    const lines = [paired, paired.toReversed(), [...older, ...newer], [...newer, ...older]];
    for (const both of lines) {
      const told = said(parse(written(begin('t1'), ...both)));
      expect(told.toSorted()).toEqual(once.toSorted());
    }
    const twice = [
      answered,
      answered,
      item('t1', says('m2', 'Done.')),
      begin('t2'),
      newer[2] ?? {},
    ];
    expect(said(parse(written(begin('t1'), ...twice)))).toEqual([
      ['t1', 'final', 'Done.'],
      ['t1', 'final', 'Done.'],
      ['t1', 'final', 'Done.'],
    ]);
  });

  it('tells the same thought again in the next request, and once where the older form repeats it', () => {
    const thought = (id: string) => ({
      type: 'Reasoning',
      id,
      summary_text: ['Running the tests'],
    });
    const newer = [begin('t1'), item('t1', thought('r1')), begin('t2'), item('t2', thought('r2'))];
    expect(said(parse(written(...newer))).map(([turn]) => turn)).toEqual(['t1', 't2']);
    const older = { type: 'agent_reasoning', text: 'Running the tests' };
    expect(said(parse(written(begin('t1'), older, older)))).toHaveLength(1);
  });

  it('takes the turn from the item, and none from another thread', () => {
    const lines = written(
      begin('t1'),
      item('t1', asks('u1', text('Build it.'))),
      begin('t2'),
      item('t1', says('m1', 'Built.')),
      item('t9', asks('u9', text('Not of this session.')), '01a00009-0000-7000-8000-000000000009'),
    );
    expect(said(parse(lines))).toEqual([
      ['t1', 'asked', 'Build it.'],
      ['t1', 'commentary', 'Built.'],
    ]);
  });

  it('tells of a review what its hooks tell under the same session', () => {
    const events = parse(recorded('codex-0.151-review'));
    const asked =
      'Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings.';
    const found = expect.stringMatching(/^The sum is still wrong\./);
    expect(said(events)).toEqual([
      ['e78c', 'asked', asked],
      ['bbc0', 'commentary', found],
      // Codex names no last message at the end of a review.
      ['bbc0', 'completed', found],
    ]);
    const ran = events.filter((e) => e.kind === 'tool.called');
    expect(ran).toMatchObject([{ turnId: expect.stringMatching(/e78c$/) }]);
    expect(ran).toMatchObject([{ input: { kind: 'command', command: 'git diff' } }]);
  });

  it('tells nothing of another thread any more when the review is over', () => {
    const found = item('t1', says('m1', 'The sum is wrong.'), 'another');
    const review = (type: string) => item('t1', { type, id: type });
    const [enter, exit] = [review('EnteredReviewMode'), review('ExitedReviewMode')];
    expect(said(parse(written(begin('t1'), enter, found, exit)))).toHaveLength(1);
    expect(said(parse(written(begin('t1'), enter, exit, found)))).toEqual([]);
  });

  it('gives each text of an item an event of its own', () => {
    const both = {
      ...says('m1', ''),
      content: ['One.', 'Two.'].map((t) => ({ type: 'Text', text: t })),
    };
    const ids = parse(written(begin('t1'), item('t1', both))).flatMap((e) =>
      e.kind === 'agent.message' ? [[e.id.split('#')[1], e.text]] : [],
    );
    expect(ids).toEqual([
      ['msg:m1', 'One.'],
      ['msg:m1:1', 'Two.'],
    ]);
  });

  it('names the words by their items, for lines move when a history is migrated', () => {
    const words = [item('t1', says('m1', 'One.')), item('t1', says('m2', 'Two.'))];
    const ids = (...before: object[]) =>
      parse(written(begin('t1'), ...(before as Payload[]), ...words))
        .filter((e) => e.kind === 'agent.message')
        .map((e) => e.id);
    expect(ids()).toEqual(ids({ type: 'token_count' }));
    expect(new Set(ids()).size).toBe(2);
  });
});

describe('the processes of a code cell', () => {
  const cell = (call_id: string, command: string, ...items: Payload[]) => [
    {
      type: 'custom_tool_call',
      call_id,
      name: 'exec',
      input: `const r = await tools.exec_command({ cmd: '${command}' });\ntext(r);`,
    },
    ...items,
    {
      type: 'custom_tool_call_output',
      call_id,
      output: 'Script completed\nWall time 0.1 seconds\nOutput:\n{"exit_code":0,"output":"ok"}',
    },
  ];
  const process = (id: string, command: string, more: Payload = {}) =>
    item('t1', {
      type: 'CommandExecution',
      id,
      command: ['/bin/zsh', '-lc', command],
      cwd: '/Users/me/shop',
      status: 'completed',
      exit_code: 0,
      aggregated_output: 'ok',
      ...more,
    });
  const calls = (lines: string[]) =>
    parse(lines).flatMap((e) =>
      e.kind === 'tool.called'
        ? [[e.callId, e.input.kind === 'command' ? e.input.command : e.title, e.parentCallId]]
        : [],
    );

  it('are read from its script where none stands as an item, also from the newest version', () => {
    expect(calls(recorded('codex-0.151-reviewer'))).toEqual([
      [expect.stringMatching(/^call_/), 'git diff', undefined],
    ]);
  });

  it('are read from the items as soon as a history that was migrated goes on', () => {
    const lines = writtenWith(
      { cli_version: '0.148.0' },
      item('t1', asks('item-1', text('Run the tests.'))),
      ...cell('call_1', 'npm test'),
      item('t1', asks('01a2acfe-1b72-7da3-9ca1-9b96de69ea97', text('Run them again.'))),
      ...cell('call_2', 'npm test', process('exec-2', 'npm test')),
    );
    expect(calls(lines)).toEqual([
      ['call_1', 'npm test', undefined],
      ['call_2', 'Code cell', undefined],
      ['exec-2', 'npm test', 'call_2'],
    ]);
  });

  it('are read from the items from the first one on where nothing before it promises them', () => {
    const lines = writtenWith(
      { history_mode: 'legacy' },
      begin('t1'),
      ...cell('call_1', 'npm test', process('exec-1', 'npm test')),
      ...cell('call_2', 'npm run lint', process('exec-2', 'npm run lint')),
    );
    expect(calls(lines)).toEqual([
      ['call_1', 'npm test', undefined],
      ['exec-1', 'npm test', 'call_1'],
      ['call_2', 'Code cell', undefined],
      ['exec-2', 'npm run lint', 'call_2'],
    ]);
  });

  it('are not the same command that the person typed while the script ran', () => {
    const id = '0b8f7a52-3f0e-4c57-9c1d-2b6a8e4f0a11';
    const typed = process(id, 'npm test', {
      source: 'user_shell',
      status: 'failed',
      exit_code: 1,
    });
    const lines = written(
      begin('t1'),
      ...cell('call_1', 'npm test', typed, process('exec-1', 'npm test')),
    );
    expect(calls(lines)).toEqual([
      ['call_1', 'Code cell', undefined],
      [id, 'npm test', undefined],
      ['exec-1', 'npm test', 'call_1'],
    ]);
  });
});

describe('the script of a code cell', () => {
  const POLL = 'const r = await tools.write_stdin({session_id: 3, chars: ""});\ntext(r.output);';
  const PLAN = 'text(await tools.update_plan({plan: [{step: "Look", status: "completed"}]}));';
  const script = (call_id: string, input: string, output = 'Script completed\nOutput:\n') => [
    { type: 'custom_tool_call', call_id, name: 'exec', input },
    { type: 'custom_tool_call_output', call_id, output },
  ];
  const waits = (call_id: string, cell_id: string, output: string) => [
    { type: 'function_call', call_id, name: 'wait', arguments: JSON.stringify({ cell_id }) },
    { type: 'function_call_output', call_id, output },
  ];
  /** What began and what ended, each with its second, and what a script printed. */
  const steps = (lines: string[]) =>
    parse(lines).flatMap((e) => {
      const at = e.ts.slice(17, 19);
      if (e.kind === 'tool.called') return [[at, 'began', e.title]];
      if (e.kind !== 'tool.completed') return [];
      const printed = e.result.kind === 'generic' ? e.result.excerpt : 'a process';
      return [[at, e.isError ? 'failed' : 'ended', printed]];
    });

  it('is no step where it only fetches what a process printed, which is told there', () => {
    const lines = recorded('codex-0.151-script-that-asks');
    expect(lines.join('\n').match(/tools\.write_stdin/g)).toHaveLength(1);
    expect(steps(lines).filter(([, is]) => is === 'began')).toEqual([
      ['12', 'began', 'Code cell'],
      ['12', 'began', 'Run: node scripts/serve.mjs'],
    ]);
    expect(steps(lines).filter(([, is]) => is !== 'began')).toHaveLength(2);
  });

  it.each([
    ['asks for output', POLL, 0],
    ['sets the plan', PLAN, 1],
    ['does both', `${POLL}\n${PLAN}`, 1],
    ['reads and sets the goal', 'await tools.get_goal({}); await tools\n  .update_goal({});', 0],
  ])('is no step where it only %s', (_, input, plans) => {
    const events = parse(written(...script('call_1', input)));
    expect(events.map((e) => e.kind)).toEqual([
      'session.started',
      ...Array.from({ length: plans }, () => 'plan.updated'),
    ]);
  });

  it.each([
    ['runs a command as well', `${POLL}\nawait tools.exec_command({cmd: "ls"});`],
    ['calls a tool that may do more', `${PLAN}\nawait tools.mcp__store__stock({});`],
    ['hands the tools on', 'const t = tools;\nawait t.write_stdin({session_id: 3});'],
    ['works out which tool it calls', `${POLL}\nawait tools[load("next")]({});`],
    ['calls no tool', 'text(load("lines"));'],
  ])('is a step where it %s', (_, input) => {
    const told = steps(written(...script('call_1', input)));
    expect(told).toEqual([
      ['01', 'began', 'Code cell'],
      ['02', 'ended', undefined],
    ]);
  });

  describe('and what else was stopped by the person', () => {
    const said = 'aborted by user after 2.2s';
    const ends = (...payloads: Payload[]) =>
      parse(written(...payloads)).flatMap((e) => {
        if (e.kind === 'tool.failed') return [[e.callId, e.cause, e.errorExcerpt]];
        return e.kind === 'tool.completed' ? [[e.callId, 'ended']] : [];
      });
    const RUN = 'await tools.exec_command({cmd: "sleep 9"});';
    const call = (call_id: string, name: string, given: object) => ({
      ...{ type: 'function_call', call_id, name },
      arguments: JSON.stringify(given),
    });
    const back = (call_id: string, output: string) => ({
      ...{ type: 'function_call_output', call_id },
      output,
    });

    it('is no step that is done', () => {
      const direct = (name: string, given: object) => [
        call('call_1', name, given),
        back('call_1', said),
      ];
      for (const stopped of [
        script('call_1', RUN, said),
        direct('exec_command', { cmd: 'sleep 9' }),
        direct('request_user_input', { questions: [{ id: 'a', question: 'Euro?' }] }),
        // A script that had let go before, while the agent waited for it.
        [
          ...script('call_1', RUN, 'Script running with cell ID 7\nOutput:\n'),
          ...waits('call_2', '7', said),
        ],
      ])
        expect(ends(...stopped)).toEqual([['call_1', 'interrupted', said]]);
    });

    it('says nothing of a process that the agent only waited for', () => {
      const started = 'Process running with session ID 3\nOutput:\nready\n';
      const waited = [
        ...[call('call_1', 'exec_command', { cmd: 'npm run dev' }), back('call_1', started)],
        ...[call('call_2', 'write_stdin', { session_id: 3 }), back('call_2', said)],
      ];
      expect(ends(...waited)).toEqual([['call_1', 'ended']]);
      expect(ends(...script('call_1', POLL, said))).toEqual([]);
    });
  });

  it('names the files of a patch when it does nothing else, for nothing tells of a refused one', () => {
    const refused =
      'Script failed\nOutput:\nScript error:\napply_patch verification failed: no lines';
    const patch = (...files: string[]) =>
      JSON.stringify(
        [
          '*** Begin Patch',
          ...files.map((file) => `*** Update File: ${file}`),
          '*** End Patch',
        ].join('\n'),
      );
    const names = (input: string) =>
      steps(written(...script('call_1', input, refused))).map(([, , title]) => title)[0];
    const one = `const patch = ${patch('src/cart.mjs')};\ntext(await tools.apply_patch(patch));`;
    expect(names(one)).toBe('Edit src/cart.mjs');
    expect(names(`await tools.apply_patch(${patch('a.mjs', 'b.mjs')});`)).toBe('Edit 2 files');
    // Which of the two failed is not known.
    expect(names(`${one}\nawait tools.exec_command({cmd: "npm test"});`)).toBe('Code cell');
    expect(names('await tools.apply_patch(made);')).toBe('Code cell');
  });

  it('ends when it is over, also when it let go before that, so that its commands lie in it', () => {
    expect(steps(recorded('codex-0.151-script-let-go'))).toEqual([
      ['53', 'began', 'Code cell'],
      ['54', 'began', 'Run: npm test'],
      ['03', 'failed', 'a process'],
      ['04', 'ended', 'exit 1'],
      ['04', 'began', 'Code cell'],
      // Ended by the agent before its command began.
      ['04', 'ended', undefined],
    ]);
  });

  it('says of a process that it left running that files may change, until that has a record', () => {
    // More than the state keeps of it.
    const words = 'one of many files. '.repeat(40);
    const printed = (more: string) =>
      `Script completed\nOutput:\n{"chunk_id":"a1","wall_time_seconds":1,"output":"${words}",${more}}`;
    const run = 'text(JSON.stringify(await tools.exec_command({cmd: "npm run format"})));';
    const mayHaveChanged = (output: string) => {
      const events = parse(written(begin('t1'), ...script('call_1', run, output)));
      const sessionId = makeSessionId('codex', THREAD);
      const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
      for (const [seq, event] of events.entries())
        applyEvent(state, { ...event, seq } as StoredEvent);
      return unseenChanges(state).map(({ callId }) => callId);
    };
    expect(mayHaveChanged(printed('"session_id":3'))).toEqual(['call_1']);
    expect(mayHaveChanged(printed('"exit_code":0'))).toEqual([]);
  });

  it('has all that it printed before and after it let go, and fails when it fails later', () => {
    const goesOn = (cell: number, words = '') =>
      `Script running with cell ID ${cell}\nWall time 1.0 seconds\nOutput:\n${words}`;
    const failed = 'Script failed\nWall time 1.0 seconds\nOutput:\nScript error:\nError: no file';
    const run = 'yield_control();\ntext(await tools.exec_command({cmd: "npm test"}));';
    const lines = written(
      ...script('call_1', run, goesOn(7, 'one ')),
      ...script('call_2', run, goesOn(8)),
      ...waits('call_3', '7', goesOn(7, 'two ')),
      ...waits('call_4', '7', failed),
    );
    expect(steps(lines)).toEqual([
      ['01', 'began', 'Code cell'],
      // Nothing tells the end of the second one.
      ['03', 'began', 'Code cell'],
      ['08', 'failed', 'one two Script error:\nError: no file'],
    ]);
  });
});

describe('the tools that are no command', () => {
  /** Each step in the order of its end: its name, its kind, how it ended and what it printed. */
  const steps = (...batches: CanonicalEvent[][]) => {
    const inputs = new Map<string, [title: string, kind: string]>();
    return batches.flat().flatMap((e) => {
      if (e.kind === 'tool.called') inputs.set(e.callId, [e.title, e.input.kind]);
      if (e.kind !== 'tool.completed' || e.result.kind !== 'generic') return [];
      return [[...(inputs.get(e.callId) ?? []), e.isError ? 'failed' : 'ended', e.result.excerpt]];
    });
  };
  const [cells, direct] = ['codex-0.151-tools-in-cells', 'codex-0.151-tools-direct'].map(recorded);

  it('are told by their items, with the server and whether they failed, in a cell or alone', () => {
    const store = [
      ['store: stock', 'mcp', 'ended', '12 pear'],
      ['store: broken', 'mcp', 'failed', 'the store is closed'],
    ];
    const picture = ['View /Users/me/shop/leaf.png', 'fileRead', 'ended'];
    const inCells = steps(parse(cells ?? [])).filter(([title]) => title !== 'Code cell');
    expect(inCells).toEqual([...store, [...picture, undefined]]);
    expect(steps(parse(direct ?? []))).toEqual([...store, [...picture, '']]);
  });

  it('have failed as well when only the answer of the server says so', () => {
    const answer = (isError: boolean) => ({
      ...{ type: 'McpToolCall', id: 'exec-1', server: 'store', tool: 'stock', arguments: {} },
      status: 'completed',
      result: { content: [{ type: 'text', text: 'closed' }], isError },
    });
    const told = [true, false].map((isError) =>
      steps(parse(written(begin('t1'), item('t1', answer(isError))))),
    );
    expect(told).toEqual([
      [['store: stock', 'mcp', 'failed', 'closed']],
      [['store: stock', 'mcp', 'ended', 'closed']],
    ]);
  });

  it('lie in the time of their cell, with their own beginning', () => {
    const times = parse(cells ?? []).flatMap((e) => (e.kind === 'tool.called' ? [e.ts] : []));
    expect(times.slice(0, 2).map((ts) => ts.slice(17, 23))).toEqual(['01.546', '01.749']);
  });

  it('are one step with what a hook told before, and a failure is no longer at work', () => {
    const failing = 'exec-f50df374-c497-4cea-b462-d35ce0f0f9d2';
    const session_id = JSON.parse(cells?.[0] ?? '').payload.id;
    const hook = parseCodexHookPayload(
      {
        hook_event_name: 'PreToolUse',
        session_id,
        turn_id: '01a2ace0-285c-7992-a255-6a833a63bd87',
        cwd: '/Users/me/shop',
        tool_name: 'mcp__store__broken',
        tool_use_id: failing,
        tool_input: {},
      },
      { receivedAt: '2026-12-25T11:05:01.920Z' },
    );
    const state = stateAfter(hook, parse(cells ?? []));
    expect(state.activityOrder.filter((id) => id === failing)).toHaveLength(1);
    expect(state.activities[failing]).toMatchObject({ status: 'failed', kind: 'mcp' });
  });

  it('name the server by the namespace of the call, whatever its name holds', () => {
    const [, called] = parse(
      written({
        type: 'function_call',
        call_id: 'call_1',
        name: 'stock__of',
        namespace: 'mcp__my__store',
        arguments: '{"fruit":"pear"}',
      }),
    );
    expect(called).toMatchObject({
      toolName: 'mcp__my__store__stock__of',
      input: {
        kind: 'mcp',
        server: 'my__store',
        tool: 'stock__of',
        argsExcerpt: '{"fruit":"pear"}',
      },
    });
  });

  it('withhold a command for a sensitive file here too', () => {
    const command = `ROUTE=mango; npm run ${'x'.repeat(400)}; echo "ROUTE=$ROUTE" >> .env`;
    const call = { server: 'shell', tool: 'run_command', arguments: { command } };
    const [, called] = parse(
      written(item('t1', { type: 'McpToolCall', id: 'exec-1', ...call, status: 'completed' })),
    );
    expect(called?.kind).toBe('tool.called');
    expect(JSON.stringify(called)).not.toContain('mango');
  });

  it('are searches as well, and in a cell those of which nothing else is known here', () => {
    const search = (id: string, query: string, action: object) =>
      item('t1', { type: 'WebSearch', id, query, action });
    const lines = written(
      search('ws_1', 'how to sum prices', { type: 'search', query: 'how to sum prices' }),
      search('ws_2', '', { type: 'open_page', url: 'https://example.com/sum' }),
      item('t1', { type: 'DynamicToolCall', id: 'exec-3', tool: 'save_note', status: 'failed' }),
      item('t1', { type: 'HookPrompt', id: 'hook-4', fragments: [] }),
    );
    expect(steps(parse(lines))).toEqual([
      ['Web search: how to sum prices', 'webSearch', 'ended', undefined],
      ['Web search: https://example.com/sum', 'webSearch', 'ended', undefined],
      ['save_note', 'other', 'failed', undefined],
    ]);
  });
});

describe('a question to the person', () => {
  const lines = recorded('codex-0.151-question-and-plan');
  const words = 'Should an item without a count be one item?';

  it('is one for its call and for its hook, with what the person chose as the result', () => {
    const question = {
      kind: 'tool.called',
      toolName: 'request_user_input',
      input: { kind: 'question', questions: [words] },
      title: `Ask: ${words}`,
    };
    const { name, call_id, arguments: given } = JSON.parse(lines[3] ?? '').payload;
    const hook = {
      hook_event_name: 'PreToolUse',
      session_id: THREAD,
      tool_name: name,
      tool_use_id: call_id,
      tool_input: JSON.parse(given),
    };
    const receivedAt = '2026-12-25T11:51:23.470Z';
    expect(parseCodexHookPayload(hook, { receivedAt })).toMatchObject([question]);
    const [called, answered] = parse(lines).filter((e) => e.kind.startsWith('tool.'));
    expect(called).toMatchObject(question);
    const answer = {
      kind: 'tool.completed',
      callId: call_id,
      result: { kind: 'generic', excerpt: 'Your answer: Yes (Recommended)' },
    };
    expect(answered).toMatchObject(answer);
    const { output } = JSON.parse(lines[4] ?? '').payload;
    const after = { ...hook, hook_event_name: 'PostToolUse', tool_response: output };
    expect(parseCodexHookPayload(after, { receivedAt })).toMatchObject([answer]);
  });

  describe('is answered', () => {
    const options = [{ label: 'Yes' }, { label: 'No' }];
    const euro = { id: 'a', question: 'Euro?', options };
    const tests = { id: 'b', question: 'Run the tests?', options };
    const answered = (questions: object[], output: string) => {
      const call = { call_id: 'call_1', name: 'request_user_input' };
      const events = parse(
        written(
          { type: 'function_call', ...call, arguments: JSON.stringify({ questions }) },
          { type: 'function_call_output', call_id: 'call_1', output },
        ),
      );
      const last = events.at(-1);
      return last?.kind === 'tool.completed' && last.result.kind === 'generic'
        ? last.result.excerpt
        : last;
    };
    const given = (answers: Record<string, string[]>) =>
      JSON.stringify({
        answers: Object.fromEntries(Object.entries(answers).map(([id, a]) => [id, { answers: a }])),
      });

    it('in the order of the questions, and only the first one is not named again', () => {
      expect(answered([euro, tests], given({ b: ['No'], a: ['Yes', 'With cents'] }))).toBe(
        'Your answer: Yes, With cents; Run the tests? No',
      );
      const second = answered([euro, tests], given({ a: [], b: ['No'] }));
      expect(second).toBe('Your answer: not given; Run the tests? No');
      expect(answered([euro, tests], given({ a: ['No'] }))).toBe(
        'Your answer: No; Run the tests? not given',
      );
      expect(answered([euro], given({}))).toBe('');
      expect(answered([euro], 'The question could not be shown')).toBe(
        'The question could not be shown',
      );
    });

    it('in the words that the person typed, without the marks of Codex', () => {
      const said = (...a: string[]) => answered([euro], given({ a }));
      const none = 'None of the above';
      expect(said(none, 'user_note: Only cents')).toBe('Your answer: Only cents');
      expect(said('Yes', 'user_note: but not today')).toBe('Your answer: Yes, but not today');
      expect(said(none)).toBe(`Your answer: ${none}`);
    });

    it('without the words that were typed where the question asks for a secret', () => {
      const typed = 'hunter-2-mango';
      // By the begin of this mark the daemon knows that the original line may not be shown.
      const kept = 'Your answer: [contents suppressed: these words can be a secret]';
      for (const secret of [
        { ...euro, question: 'What is the password of the shop?' },
        { ...euro, header: 'API key' },
        { ...euro, isSecret: true },
        { ...euro, question: 'What is the one-time code from your phone?' },
        { ...euro, question: 'What is the webhook URL?' },
      ]) {
        expect(answered([secret], given({ a: [typed] }))).toBe(kept);
        const note = given({ a: ['None of the above', `user_note: ${typed}`] });
        expect(answered([secret], note)).toBe(kept);
        // What the agent offered is none.
        expect(answered([secret], given({ a: ['No'] }))).toBe('Your answer: No');
      }
      expect(answered([euro], given({ of_another: [typed] }))).toBe('');
    });

    it('with the name of what somebody works on, which stays', () => {
      const which = { ...euro, question: 'Which ticket is this for?' };
      const file = { ...euro, question: 'Where should the token file live?' };
      const said = (question: object, typed: string) =>
        answered([question], given({ a: ['None of the above', `user_note: ${typed}`] }));
      for (const typed of ['JIRA-4821', 'feature/ABC-1234-login', '1920x1080', 'Qwen2.5-Coder-7B'])
        expect(said(which, typed)).toBe(`Your answer: ${typed}`);
      expect(said(file, 'src/auth/session.ts')).toBe('Your answer: src/auth/session.ts');
    });

    it.each(['Tr0ub4dor3xQz', 'DB_PASSWORD=Tr0ub4dor3xQz'])(
      'with a secret, and that is hidden in all that comes later: %s',
      (typed) => {
        const asked = { questions: [{ ...euro, header: 'API', question: 'Key for the shop?' }] };
        const output = given({ a: ['None of the above', `user_note: ${typed}`] });
        const call = { call_id: 'call_1', name: 'request_user_input' };
        const ran = './seed.sh Tr0ub4dor3xQz';
        const later = { call_id: 'call_2', name: 'exec_command' };
        const ranOne = { tool_use_id: 'call_2', tool_name: 'Bash', tool_input: { command: ran } };
        const recordOf = parse(
          written(
            { type: 'function_call', ...call, arguments: JSON.stringify(asked) },
            { type: 'function_call_output', call_id: 'call_1', output },
            { type: 'function_call', ...later, arguments: JSON.stringify({ cmd: ran }) },
          ),
        );
        const hook = { session_id: THREAD, tool_name: call.name, tool_use_id: call.call_id };
        const receivedAt = '2026-12-25T11:51:23.470Z';
        const hooked = [
          { hook_event_name: 'PostToolUse', ...hook, tool_input: asked, tool_response: output },
          { hook_event_name: 'PreToolUse', ...hook, ...ranOne },
        ].flatMap((one) => parseCodexHookPayload(one, { receivedAt }));
        for (const events of [recordOf, hooked]) {
          const stored = JSON.stringify(asStored(events));
          expect(stored).toContain('"./seed.sh [SECRET#1]"');
          expect(stored).not.toContain('Tr0ub4dor');
        }
      },
    );
  });

  it('makes the session wait until it is answered', () => {
    const waiting = (upTo: number) => stateAfter(parse(lines.slice(0, upTo))).waiting;
    expect(waiting(4)).toMatchObject({ kind: 'question', summary: words });
    expect(waiting(5)).toBeUndefined();
  });

  it('can be more than one, each with its own words', () => {
    const given = {
      questions: [
        { id: 'a', question: 'Euro?' },
        { id: 'b', question: 'Tests?' },
      ],
    };
    const [, called] = parse(
      written({
        type: 'function_call',
        call_id: 'call_1',
        name: 'request_user_input',
        arguments: JSON.stringify(given),
      }),
    );
    expect(called).toMatchObject({
      input: { questions: ['Euro?', 'Tests?'] },
      title: 'Ask: Euro?',
    });
  });
});

it('a tool has the name of the record in a hook too, where its group stands before it', () => {
  const nameOf = (tool_name: string) => {
    const call = { session_id: 's', cwd: '/repo', tool_use_id: 'c1', tool_input: {} };
    const pre = { ...call, hook_event_name: 'PreToolUse', tool_name };
    const [event] = parseCodexHookPayload(pre, { receivedAt: '2026-08-19T10:00:00.000Z' });
    const input = toolCallFromCodexHook(pre)?.input;
    const kind = input?.kind === 'other' ? input.summary : input?.kind;
    return [event?.kind === 'tool.called' && event.toolName, kind];
  };
  for (const [told, name] of [
    ['multi_agent_v1send_input', 'send_input'],
    ['multi_agent_v1close_agent', 'close_agent'],
    ['collaborationwait_agent', 'wait_agent'],
    ['collaborationfollowup_task', 'followup_task'],
    // These are the names themselves.
    ['collaborations', 'collaborations'],
    ['notes_multi_agent_v1send', 'notes_multi_agent_v1send'],
  ] as const)
    expect(nameOf(told)).toEqual([name, name]);
});

describe('a turn that ends without a last message', () => {
  const complete = (turn_id: string) => ({
    type: 'task_complete',
    turn_id,
    last_agent_message: null,
  });

  it('was answered with the plan that the agent made in it, and only then', () => {
    const lines = recorded('codex-0.151-question-and-plan');
    const plan = '# Repair the sum\n\n1. Multiply the price by the count in src/cart.mjs\n';
    expect(parse(lines).at(-1)).toMatchObject({
      kind: 'turn.ended',
      outcome: 'completed',
      lastMessage: `${plan}2. Run the tests\n`,
    });
    const next = written(begin('t2'), item('t2', asks('u2', text('Go on.'))), complete('t2'));
    expect(parse([...lines, ...next.slice(1)]).at(-1)).toMatchObject({
      turnId: 't2',
      lastMessage: undefined,
    });
  });

  it('is no work of the agent where the person only ran a command after an exclamation mark', () => {
    expect(said(parse(recorded('codex-0.151-typed-command')))).toEqual([
      ['d288', 'asked', 'Where is the label?'],
      ['d288', 'final', 'The label stands in label.mjs.'],
      ['d288', 'completed', 'The label stands in label.mjs.'],
    ]);
    const typed = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: '<user_shell_command>\n<command>\nls\n</command>' }],
    };
    const stopped = { type: 'turn_aborted', turn_id: 't1', reason: 'interrupted' };
    for (const end of [complete('t1'), stopped])
      expect(said(parse(written(begin('t1'), typed, end)))).toEqual([]);
    const asked = item('t1', asks('u1', text('Go on.')));
    expect(said(parse(written(begin('t1'), asked, typed, stopped)))).toEqual([
      ['t1', 'asked', 'Go on.'],
      ['t1', 'interrupted', undefined],
    ]);
  });
});

describe('a command that the person typed after an exclamation mark', () => {
  const lines = recorded('codex-0.151-typed-command');
  const typed = (events: CanonicalEvent[]) =>
    events.flatMap((e) =>
      e.kind === 'tool.called' && e.input.kind === 'command' && e.byPerson
        ? [[e.turnId?.slice(-4), e.input.command]]
        : [],
    );
  const TESTS = 'npm test -- test/label.test.mjs';

  it('is a step of theirs with its result, in the request in which they typed it', () => {
    const events = parse(lines);
    expect(typed(events)).toEqual([
      [undefined, TESTS],
      [undefined, 'echo open > door.txt'],
      ['d288', TESTS],
      ['d288', 'echo closed > gate.txt'],
    ]);
    const { activities, turns, counters } = stateAfter(events);
    const own = Object.values(activities).filter((call) => call.byPerson);
    expect(own.map(({ status, exit, input }) => [status, exit?.code, input])).toEqual(
      typed(events).map(([, command]) => [
        'completed',
        0,
        { kind: 'command', command, cwd: '/Users/me/shop' },
      ]),
    );
    expect(own[0]?.result).toMatchObject({ outputExcerpt: expect.stringContaining('# pass 1') });
    expect([turns.length, counters.commands]).toEqual([1, 5]);
  });

  it('stands at the request before it, where the agent had finished that one', () => {
    const own = (id: string) =>
      item('t2', {
        ...{ type: 'CommandExecution', id, source: 'user_shell', exit_code: 0 },
        command: ['/bin/zsh', '-lc', 'ls'],
      });
    const complete = (turn_id: string) => ({ type: 'task_complete', turn_id });
    const events = parse(
      written(
        ...[begin('t1'), item('t1', asks('u1', text('Go on.'))), complete('t1')],
        ...[begin('t2'), own('0b8f7a52-3f0e-4c57-9c1d-2b6a8e4f0a11'), complete('t2')],
      ),
    );
    expect(typed(events)).toEqual([['t1', 'ls']]);
  });

  it('is told by the message to the agent alone in the older form', () => {
    const older = lines
      .filter((line) => !line.includes('"source":"user_shell"'))
      .map((line, i) => (i ? line : line.replace('"paginated"', '"legacy"')));
    expect(older[0]).toContain('"legacy"');
    const results = (some: string[]) =>
      Object.values(stateAfter(parse(some)).activities).flatMap(({ byPerson, input, result }) =>
        byPerson && result?.kind === 'command' ? [[input, result.exit, result.outputExcerpt]] : [],
      );
    expect(results(older)).toHaveLength(4);
    const inFolder = results(lines).map(([, exit, printed], i) => [
      results(older)[i]?.[0],
      exit,
      printed,
    ]);
    expect(results(older)).toEqual(inFolder);
    expect(typed(parse(older))).toEqual(typed(parse(lines)));
  });

  it('stands on the page of the older form as one of theirs, with what that message tells', () => {
    const words = ['<user_shell_command>', '<command>', 'npm test', '</command>', '<result>'];
    const typedIn = (code: number, ...printed: string[]) => {
      const result = [`Exit code: ${code}`, 'Duration: 1.5000 seconds', 'Output:', ...printed];
      const message = [...words, ...result, '</result>', '</user_shell_command>'].join('\n');
      return { type: 'message', role: 'user', content: [{ type: 'input_text', text: message }] };
    };
    const tap = '# tests 4\n# pass 3\n# fail 1';
    const { state, steps } = pageOfLines(
      writtenWith(
        ...[{ history_mode: 'legacy' }, begin('t1'), typedIn(1, tap)],
        ...[typedIn(1, 'Total output lines: 900', '…6000 tokens truncated…', tap)],
        ...[typedIn(-1, 'command aborted by user'), { type: 'task_complete', turn_id: 't1' }],
      ),
    );
    const failed = 'npm test | failed | run by you | 3\u00a0passed | 1\u00a0failed';
    expect(steps).toEqual([[failed, failed, 'npm test | run by you']]);
    const calls = Object.values(state.activities).map(({ startedAt, endedAt = '', result }) => [
      ...[startedAt.slice(17, 23), endedAt.slice(17, 23)],
      result?.kind === 'command' && result.truncated,
    ]);
    expect(calls).toEqual([
      ['00.500', '02.000', false],
      ['01.500', '03.000', true],
      ['02.500', '04.000', false],
    ]);
  });

  it('has no result where it was stopped, or never began', () => {
    const { id, ...body } = JSON.parse(lines[2] ?? '').payload.item;
    for (const said of ['command aborted by user', '']) {
      const stopped = { ...body, id, exit_code: -1, status: 'failed', aggregated_output: said };
      const [call] = Object.values(
        stateAfter(parse(written(begin('t1'), item('t1', stopped)))).activities,
      );
      expect(call).toMatchObject({ byPerson: true, exit: { observation: 'unknown' } });
      expect(call?.isError).toBe(false);
    }
  });
});

it('a command that the agent called by itself is told by its call, and its item gives only the code', () => {
  const direct = { type: 'function_call', call_id: 'call_1', name: 'exec_command' };
  const events = parse(
    written(
      ...[begin('t1'), { ...direct, arguments: JSON.stringify({ cmd: 'npm test' }) }],
      item('t1', {
        ...{ type: 'CommandExecution', id: 'call_1', exit_code: 1, aggregated_output: '# fail 1' },
        command: ['/bin/zsh', '-lc', 'npm test'],
      }),
      { type: 'function_call_output', call_id: 'call_1', output: '# fail 1' },
    ),
  ).filter(({ kind }) => kind.startsWith('tool.'));
  expect(events).toMatchObject([
    { kind: 'tool.called', callId: 'call_1' },
    { kind: 'tool.completed', result: { exit: { code: 1, observation: 'explicit' } } },
  ]);
});

describe('a process that still ran when Codex ended', () => {
  const results = (lines: string[]) =>
    parse(lines).flatMap((e) =>
      e.kind === 'tool.completed' && e.result.kind === 'command'
        ? [[e.isError, e.result.exit]]
        : [],
    );
  const unseen = [false, { observation: 'unknown' }];
  const left = (turn: string, more: Payload = {}) =>
    item(turn, {
      type: 'CommandExecution',
      id: 'exec-1',
      command: ['/bin/zsh', '-lc', 'npm test'],
      status: 'failed',
      aggregated_output: '',
      exit_code: -1,
      ...more,
    });

  it('has no result, and still names the cell that started it', () => {
    const lines = recorded('codex-0.151-left-running');
    expect(lines.at(-1)).toContain('"exit_code":-1');
    expect(results(lines)).toEqual([unseen]);
    const [cell, run] = parse(lines).filter((e) => e.kind === 'tool.called');
    expect(run).toMatchObject({ parentCallId: cell?.callId, input: { command: 'npm test' } });
  });

  it('has none after its turn, whatever it printed, and none where it printed nothing', () => {
    const end = { type: 'task_complete', turn_id: 't1' };
    const printed = { aggregated_output: '# pass 3' };
    expect(results(written(begin('t1'), end, left('t1', printed)))).toEqual([unseen]);
    expect(results(written(begin('t1'), end, begin('t2'), left('t1', printed)))).toEqual([unseen]);
    expect(results(written(begin('t1'), left('t1')))).toEqual([unseen]);
  });

  it('has the result of its own item when its call came back before that, and only one', () => {
    const goesOn = 'Wall time: 1.0 seconds\nProcess running with session ID 3\nOutput:\none, ';
    const over = 'Wall time: 1.0 seconds\nProcess exited with code 1\nOutput:\ntwo';
    const call = (call_id: string, name: string, input: Payload) => ({
      ...{ type: 'function_call', call_id, name },
      arguments: JSON.stringify(input),
    });
    const output = (call_id: string, printed: string) => ({
      ...{ type: 'function_call_output', call_id, output: printed },
    });
    const typed = (chars: string, id: string) => call(id, 'write_stdin', { session_id: 3, chars });
    const ended = { id: 'call-1', exit_code: 1, aggregated_output: 'one, two' };
    const told = (...more: Payload[]) =>
      parse(
        written(
          ...[begin('t1'), call('call-1', 'exec_command', { cmd: 'npm test' })],
          ...[output('call-1', goesOn), ...more],
        ),
      ).flatMap((e) =>
        e.kind === 'tool.completed' && e.result.kind === 'command' && e.id.endsWith(':final')
          ? [[e.callId, e.result.exit, e.result.outputExcerpt]]
          : [],
      );
    const failed = [['call-1', { code: 1, observation: 'explicit' }, 'one, two']];
    expect(told(left('t1', ended))).toEqual(failed);
    const asked = [typed('', 'call-2'), output('call-2', over)];
    expect(told(left('t1', ended), ...asked)).toEqual(failed);
    expect(told(...asked, left('t1', ended))).toEqual(failed);
    // Its item can leave out what it printed, and then that is what the calls brought.
    expect(told(left('t1', { ...ended, aggregated_output: undefined }))).toEqual([
      ['call-1', failed[0]?.[1], 'one, '],
    ]);
    // Without a code it was only stopped with Codex.
    expect(told(left('t1', { id: 'call-1' }))).toEqual([]);
    // What was typed into it can have printed a sensitive file.
    const reads = [typed('cat .env\n', 'call-2'), output('call-2', goesOn)];
    const hidden = told(...reads, left('t1', ended));
    expect(hidden).toEqual([['call-1', failed[0]?.[1], expect.stringContaining('suppressed')]]);
  });

  it('is not one that failed in its turn: that has a code, or the reason why it never ran', () => {
    const failed = (code: number) => [true, { code, observation: 'explicit' }];
    const why = { aggregated_output: 'Failed to create unified exec process' };
    expect(results(written(begin('t1'), left('t1', why)))).toEqual([failed(-1)]);
    expect(results(written(begin('t1'), left('t1', { exit_code: 137 })))).toEqual([failed(137)]);
  });
});

describe('folders and files that stand as addresses', () => {
  it('are told as paths, so that a run is in the folder of the session', () => {
    const [meta, run] = parse(
      writtenWith(
        { cwd: '/Users/me/my shop' },
        item('t1', {
          type: 'CommandExecution',
          id: 'exec-1',
          command: ['/bin/zsh', '-lc', 'npm test'],
          cwd: 'file:///Users/me/my%20shop',
          status: 'completed',
          exit_code: 0,
          aggregated_output: '',
        }),
      ),
    );
    expect(run).toMatchObject({ input: { kind: 'command', cwd: '/Users/me/my shop' } });
    expect(meta).toMatchObject({ cwd: '/Users/me/my shop' });
  });

  it('are whole where a call names only the way from the folder of its turn', () => {
    const run = (call_id: string, workdir?: string) => ({
      type: 'function_call',
      call_id,
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: 'npm test', workdir }),
    });
    const lines = written(run('1', 'till'), run('2', './till/../src'), run('3', '/tmp'), run('4'));
    const from = (cwd: string, call: ReturnType<typeof run>) => [
      JSON.stringify({
        timestamp: '2026-12-25T13:00:00.000Z',
        type: 'turn_context',
        payload: { turn_id: 't2', cwd },
      }),
      ...written(call).slice(1),
    ];
    lines.push(...from('/Users/me/other', run('5', 'till')));
    lines.push(...from('C:\\Users\\me\\shop', run('6', '../till')));
    const folders = parse(lines).flatMap((e) =>
      e.kind === 'tool.called' && e.input.kind === 'command' ? [e.input.cwd] : [],
    );
    expect(folders).toEqual([
      '/Users/me/shop/till',
      '/Users/me/shop/src',
      '/tmp',
      undefined,
      '/Users/me/other/till',
      'C:\\Users\\me\\till',
    ]);
  });

  it('are told as paths for every changed file, so that a sensitive one is known', () => {
    const update = { type: 'update', unified_diff: '@@ -1 +1 @@\n-a\n+b\n' };
    const events = parse(
      written(
        item('t1', {
          type: 'FileChange',
          id: 'exec-1',
          status: 'completed',
          changes: {
            'file:///Users/me/shop/%2Eenv': update,
            '/Users/me/shop/a%20b.mjs': update,
            'file:///Users/me/shop/old%20name.mjs': {
              ...update,
              move_path: 'file:///Users/me/shop/new%20name.mjs',
            },
          },
        }),
      ),
    );
    expect(events.find((e) => e.kind === 'tool.completed')).toMatchObject({
      result: {
        changes: [
          { path: '/Users/me/shop/.env', change: 'update' },
          { path: '/Users/me/shop/a%20b.mjs', change: 'update' },
          {
            path: '/Users/me/shop/new name.mjs',
            movedFrom: '/Users/me/shop/old name.mjs',
            change: 'move',
          },
        ],
      },
    });
    expect(events.find((e) => e.kind === 'tool.called')).toMatchObject({
      input: { path: '/Users/me/shop/.env' },
    });
  });
});

describe('helpers in a history of items', () => {
  const HELPER = '01a00002-0000-7000-8000-000000000002';
  /** When helpers began and ended, with the end of their thread's name. */
  const helpers = (events: CanonicalEvent[]) =>
    events.flatMap((e) => {
      if (e.kind === 'subagent.started')
        return [[e.subagentId.slice(-4), 'began', e.agentType, e.description]];
      return e.kind === 'subagent.ended' ? [[e.subagentId.slice(-4), 'ended', e.lastMessage]] : [];
    });

  it('begin and stop as in the older form', () => {
    const [older, newer] = [
      (body: Payload) => ({ type: 'sub_agent_activity', ...body }),
      (body: Payload) => item('t1', { type: 'SubAgentActivity', id: 'call_1', ...body }),
    ].map((as) => {
      const helper = { agent_thread_id: HELPER, agent_path: '/root/label' };
      const kinds = ['started', 'interacted', 'interrupted'];
      return parse(written(begin('t1'), ...kinds.map((kind) => as({ ...helper, kind })))).map(
        ({ source, ...event }) => event,
      );
    });
    expect(helpers(newer as CanonicalEvent[])).toEqual([
      ['0002', 'began', undefined, '/root/label'],
      ['0002', 'ended', undefined],
    ]);
    expect(newer).toEqual(older);
  });

  it('have their reports at their own thread, also when they are sent on', () => {
    const events = parse(recorded('codex-0.151-helper-sent-on'));
    const reports = ['The label says euro now.', 'The tests ran: one of the label fails.'];
    expect(helpers(events)).toEqual([
      ['d9b4', 'began', undefined, '/root/label'],
      ['d9b4', 'ended', undefined],
      ['d9b4', 'ended', reports[0]],
      ['d9b4', 'ended', undefined],
      ['d9b4', 'ended', reports[1]],
    ]);
    const own = events.filter((e) => e.kind === 'agent.message' && e.agentId?.endsWith('d9b4'));
    expect(own.map((e) => (e as { text: string }).text)).toEqual(reports);
  });

  it('of the older kind are told by the calls that begin them and wait for them', () => {
    const events = parse(recorded('codex-0.151-helper-older-kind'));
    expect(helpers(events)).toEqual([
      ['a3fc', 'began', 'worker', 'Write euro on the label and run the tests.'],
      ['a3fc', 'ended', 'The label says euro. One test fails.'],
    ]);
  });

  it('of the older kind end by their own notice when nobody waits, and again after more work', () => {
    const call = (tool: string, state: unknown) =>
      item('t1', {
        type: 'CollabAgentToolCall',
        id: `call_${tool}`,
        tool,
        receiver_agents: [{ thread_id: HELPER, agent_nickname: 'Rawls', agent_role: 'worker' }],
        agents_states: { [HELPER]: state },
      });
    const notice = (status: unknown) => ({
      type: 'message',
      id: `msg_${JSON.stringify(status).length}`,
      role: 'user',
      content: [
        {
          type: 'input_text',
          text: `<subagent_notification>\n${JSON.stringify({ agent_path: HELPER, status })}\n</subagent_notification>`,
        },
      ],
    });
    const lines = written(
      begin('t1'),
      call('spawn_agent', 'pending_init'),
      notice({ completed: 'Done.' }),
      call('wait', { completed: 'Done.' }),
      call('send_input', 'running'),
      notice({ errored: 'The model is overloaded.' }),
      call('close_agent', { errored: 'The model is overloaded.' }),
    );
    const events = parse(lines);
    expect(helpers(events)).toEqual([
      ['0002', 'began', 'worker', 'Rawls'],
      ['0002', 'ended', 'Done.'],
      ['0002', 'ended', undefined],
    ]);
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);
    // What an older rollout holds of them stays as it was read before.
    expect(helpers(parse(written(begin('t1'), notice({ completed: 'Done.' }))))).toEqual([]);
  });

  it('have no request of the person where it is the task that an agent gave them', () => {
    const asked = item('t1', asks('u1', text('Write euro on the label.')));
    const spawned = (agent_path: string | null) => ({
      source: { subagent: { thread_spawn: { parent_thread_id: THREAD, agent_path } } },
    });
    const told = (meta: Payload) => said(parse(writtenWith(meta, begin('t1'), asked))).length;
    expect(told(spawned(null))).toBe(0);
    expect(told({ source: { subagent: 'review' } })).toBe(0);
    // One with a path gets its tasks as messages between agents. Only the person asks it like this.
    expect(told(spawned('/root/label'))).toBe(1);
    expect(told({ source: 'exec' })).toBe(1);
    // One that begins with the history of its session has the header of that one behind its own.
    const [own = '', ...rest] = writtenWith(
      { ...spawned(null), id: HELPER },
      ...[begin('t1'), { ...asked, thread_id: HELPER }],
    );
    const [parent = ''] = writtenWith({ source: 'exec' });
    expect(said(parse([own, parent, ...rest]))).toEqual([]);
    // An older session keeps them, as it has no other words by which it is found.
    const older = { type: 'user_message', message: 'Write euro on the label.' };
    const legacy = { ...spawned(null), history_mode: 'legacy', cli_version: '0.148.0' };
    expect(said(parse(writtenWith(legacy, begin('t1'), older)))).toHaveLength(1);

    const hook = {
      hook_event_name: 'UserPromptSubmit',
      session_id: THREAD,
      turn_id: 't2',
      agent_id: HELPER,
      agent_type: 'worker',
      prompt: 'Write euro on the label.',
    };
    expect(parseCodexHookPayload(hook, { receivedAt: '2026-12-25T12:00:00.000Z' })).toEqual([]);
  });
});

describe('the second file of a thread, after a turn was taken back', () => {
  const first = `/Users/me/.codex/sessions/2026/12/25/rollout-2026-12-25T06-38-55-${THREAD}.jsonl`;
  const second = `/Users/me/.codex/sessions/2026/12/25/rollout-2026-12-25T06-38-56-${THREAD}_01a2acff-35ca-7d30-9c6d-1f4b56db85a8.jsonl`;

  it('belongs to the same session', () => {
    const session = { sessionId: `codex:${THREAD}`, providerSessionId: THREAD };
    expect(codexAdapter.matchSessionFile(first)).toEqual(session);
    expect(codexAdapter.matchSessionFile(second)).toEqual(session);
  });

  it('counts its lines from one again, and loses nothing to the first', () => {
    const told = (turn: string) => [begin(turn), { type: 'context_compacted' }];
    const before = parse(written(...told('t1')), first);
    const after = parse(written(...told('t2')), second);
    const compactions = [...before, ...after].filter((e) => e.kind === 'compaction');
    expect(compactions.map((e) => e.source.ref?.line)).toEqual([2, 2]);
    expect(new Set(compactions.map((e) => e.id)).size).toBe(2);
    // The first line of each says when the session began. That is told once.
    const starts = [...before, ...after].filter((e) => e.kind === 'session.started');
    expect(new Set(starts.map((e) => e.id)).size).toBe(1);
  });
});
