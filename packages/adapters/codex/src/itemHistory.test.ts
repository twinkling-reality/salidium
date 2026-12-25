import { readFileSync } from 'node:fs';
import { applyEvent, createInitialState } from '@salidium/core';
import {
  type CanonicalEvent,
  CanonicalEventSchema,
  makeSessionId,
  type StoredEvent,
} from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { codexAdapter } from './codexAdapter.ts';
import { parseCodexHookPayload } from './hookPayloads.ts';
import { buildSyntheticRollout } from './testing/syntheticRollout.ts';

/*
 * Since 0.151 `codex exec` and the terminal program keep the history of a session as finished items
 * (`history_mode: "paginated"`). The fixtures are cut from rollouts that this version wrote.
 */

const THREAD = '01a00001-0000-7000-8000-000000000001';

const recorded = (name: string) =>
  readFileSync(new URL(`./testing/fixtures/${name}.jsonl`, import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean);

/** Lines of a paginated rollout, one a second, each with the payload that is given. */
const written = (...payloads: Array<Record<string, unknown>>) => {
  const meta = { id: THREAD, cwd: '/Users/me/shop', cli_version: '0.151.0' };
  return [{ ...meta, history_mode: 'paginated' }, ...payloads].map((payload, i) =>
    JSON.stringify({
      timestamp: new Date(Date.UTC(2026, 11, 25, 12, 0, i)).toISOString(),
      type: i === 0 ? 'session_meta' : 'event_msg',
      payload,
    }),
  );
};
const begin = (turn_id: string) => ({ type: 'task_started', turn_id });
const item = (turn_id: string, body: Record<string, unknown>, thread_id = THREAD) => ({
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

/** The requests of a state, each with what was added while the agent worked on it. */
function requests(...batches: CanonicalEvent[][]) {
  const events = batches.flat();
  const sessionId = events[0]?.sessionId ?? '';
  const state = createInitialState({ sessionId, provider: 'codex', providerSessionId: THREAD });
  const known = new Set<string>();
  for (const event of events) {
    if (known.has(event.id)) continue;
    known.add(event.id);
    applyEvent(state, { ...event, seq: known.size } as StoredEvent);
  }
  return state.turns.map(({ prompt, added = [] }) => [prompt, ...added.map((a) => a.text)]);
}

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

  it('keeps a request that is only a picture or a recording, and joins the parts of one', () => {
    const picture = { type: 'local_image', path: '/Users/me/green.png' };
    const file = { type: 'mention', name: 'cart.mjs', path: '/Users/me/shop/src/cart.mjs' };
    const contents = [
      [picture],
      [{ type: 'image', image_url: 'data:image/png;base64,iVBO' }],
      [{ type: 'local_audio', path: '/Users/me/note.m4a' }],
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

  it('names the words by their items, for lines move when a history is migrated', () => {
    const words = [item('t1', says('m1', 'One.')), item('t1', says('m2', 'Two.'))];
    const ids = (...before: object[]) =>
      parse(written(begin('t1'), ...(before as Array<Record<string, unknown>>), ...words))
        .filter((e) => e.kind === 'agent.message')
        .map((e) => e.id);
    expect(ids()).toEqual(ids({ type: 'token_count' }));
    expect(new Set(ids()).size).toBe(2);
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
