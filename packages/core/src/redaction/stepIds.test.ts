import type { CanonicalEvent, PlanItem } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { redactEvent } from './redactEvent.ts';
import { createRedactor } from './redactText.ts';
import { type StepKind, textId, toldApart } from './stepIds.ts';

const step = (password: string) => `Put DB_PASSWORD=${password} into the deploy script`;
const GUESSES = ['otter-41-lagoon', 'heron-77-meadow'];

type Listed = Pick<PlanItem, 'id' | 'text' | 'status'>;

function stored(items: Listed[], redactor = createRedactor()): PlanItem[] {
  const event = {
    id: 'claude-code:test#p',
    sessionId: 'claude-code:test',
    ts: '2026-08-18T00:00:00.000Z',
    tsSource: 'provider',
    source: { provider: 'claude-code', channel: 'transcript' },
    kind: 'plan.updated',
    mode: 'replace',
    items,
  } as CanonicalEvent;
  const out = redactEvent(event, redactor).event;
  return out.kind === 'plan.updated' ? out.items : [];
}
const idsOf = (steps: Array<{ id: string }>) => steps.map(({ id }) => id);

describe('the id of a step without one', () => {
  it('is the same for every value that is hidden in the words', () => {
    const ids = GUESSES.map((password) => textId('todo', step(password)));
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^todo:[0-9a-f]{16}$/);
    expect(ids[0]).not.toBe(textId('todo', 'Put it into the deploy script'));
  });

  it('is the same whatever numbers the hidden values have', () => {
    const [one, two] = GUESSES.map((password) => `API_TOKEN=${password}`);
    const id = textId('todo', `${one}, ${two}`);
    expect(textId('todo', 'API_TOKEN=[SECRET#7], API_TOKEN=[SECRET#9]')).toBe(id);
    expect(textId('todo', `${one}, ${one}`)).not.toBe(id);
  });

  it('is another one for a number that only looks like that of a hidden value', () => {
    expect(textId('todo', 'Repair [BUG#12]')).not.toBe(textId('todo', 'Repair [BUG#13]'));
  });
});

describe('steps with the same words', () => {
  /** The ids of steps that have only their status, from the top of the list. */
  const ids = (...list: Array<PlanItem['status']>) =>
    idsOf(toldApart(list.map((status) => ({ id: 'x', status }))));

  it('keep their ids while an agent works from the top of the list', () => {
    const first = ['x#2', 'x#1', 'x'];
    expect(ids('pending', 'pending', 'pending')).toEqual(first);
    expect(ids('in_progress', 'pending', 'pending')).toEqual(first);
    expect(ids('completed', 'in_progress', 'pending')).toEqual(first);
    expect(ids('completed', 'completed', 'completed')).toEqual(first);
  });

  it('keep their ids where a list leaves out what is done, or is turned round', () => {
    expect(ids('in_progress', 'pending')).toEqual(['x#1', 'x']);
    expect(ids('pending')).toEqual(['x']);
    expect(ids('pending', 'completed')).toEqual(['x', 'x#1']);
    expect(ids('completed', 'pending')).toEqual(['x#1', 'x']);
  });

  it('keep their ids where the last one is done first', () => {
    const second = ['x', 'x#1'];
    expect(ids('pending', 'in_progress')).toEqual(second);
    expect(ids('pending', 'completed')).toEqual(second);
    expect(ids('in_progress', 'completed')).toEqual(second);
  });

  it('leave the others as they are', () => {
    const steps = ['a', 'x', 'b', 'x'].map((id) => ({ id, status: 'pending' as const }));
    expect(idsOf(toldApart(steps))).toEqual(['a', 'x#1', 'b', 'x']);
  });
});

describe('the ids of steps, as they are stored', () => {
  /** What a version makes of the words whose rules do not find the secret. */
  const unaware = (kind: StepKind, text: string) => textId(kind, text.replace('DB_PASSWORD=', ''));

  it.each<[string, (text: string) => string, StepKind]>([
    ['a list of 0.9.0', (text) => `todo:${text.toLowerCase()}`, 'todo'],
    ['a list, in the letters of the words', (text) => `todo:${text}`, 'todo'],
    ['a task of 0.9.0', (text) => `task-${text.slice(0, 40)}`, 'task'],
    ['a list, before a rule knew the secret', (text) => unaware('todo', text), 'todo'],
    ['a plan, before a rule knew the secret', (text) => unaware('plan', text), 'plan'],
    ['a task, before a rule knew the secret', (text) => unaware('task', text), 'task'],
  ])('are the ones of the stored words, from %s', (_, idOf, kind) => {
    const lists = GUESSES.map((password) => {
      const text = step(password);
      return stored([
        { id: idOf(text), text, status: 'completed' },
        { id: idOf('Deploy'), text: 'Deploy', status: 'pending' },
      ]);
    });
    expect(idOf(step('otter-41-lagoon'))).not.toBe(idOf(step('heron-77-meadow')));
    expect(lists[0]).toEqual(lists[1]);
    const texts = [step('any-other-9-value'), 'Deploy'];
    expect(idsOf(lists[0] ?? [])).toEqual(texts.map((text) => textId(kind, text)));
  });

  it('meet the words of a task that 0.9.0 cut in the middle of what is hidden', () => {
    const text = `Tell them: ${step('otter-41-lagoon')}`;
    const cut = `task-${text.slice(0, 40)}`;
    expect(cut).toMatch(/=otter-41-lag/);
    expect(idsOf(stored([{ id: cut, text, status: 'pending' }]))).toEqual([textId('task', text)]);
  });

  it('meet the words of a task that 0.9.0 cut before what is hidden', () => {
    const text = `Tell the whole team before the end of the day: ${step('otter-41-lagoon')}`;
    const cut = `task-${text.slice(0, 40)}`;
    expect(idsOf(stored([{ id: cut, text, status: 'pending' }]))).toEqual([textId('task', text)]);
  });

  it('are the ones of the stored words also where a session hides more than the rules do', () => {
    const [text, hidden] = ['Tell the quiet-heron', 'Tell the [SECRET#4]'];
    const rules = createRedactor();
    const session = {
      ...rules,
      redact: (one: string) => rules.redact(one.replace('quiet-heron', '[SECRET#4]')),
    };
    const steps = stored([{ id: textId('todo', text), text, status: 'pending' }], session);
    expect(steps).toMatchObject([{ id: textId('todo', hidden), text: hidden }]);
    expect(textId('todo', text)).not.toBe(textId('todo', hidden));
  });

  it('say nothing of a secret in an id that the provider gave', () => {
    const given = (password: string) => [
      { id: `DB_PASSWORD=${password}`, text: 'Deploy', status: 'pending' as const },
      { id: `DB_PASSWORD=${password}x`, text: 'Deploy again', status: 'pending' as const },
    ];
    const redactor = createRedactor();
    const first = stored(given('otter-41-lagoon'), redactor);
    expect(first).toEqual(stored(given('heron-77-meadow')));
    expect(new Set(idsOf(first)).size).toBe(2);
    // Another update of the list, after the daemon was started anew.
    expect(idsOf(stored(given('otter-41-lagoon'), createRedactor(5)))).toEqual(idsOf(first));
  });

  it.each(['todo:', 'task-'])('say nothing of a secret that alone stands behind %s', (mark) => {
    const given = (password: string) =>
      stored([{ id: `${mark}${password}`, text: step(password), status: 'pending' }]);
    expect(given('otter-41-lagoon')).toEqual(given('heron-77-meadow'));
  });

  it('say nothing of a secret behind a mark of ours, beside other words', () => {
    const given = (password: string) =>
      ['todo:', 'task-'].map((mark) => ({
        id: `${mark}DB_PASSWORD=${password}`,
        text: 'Deploy',
        status: 'pending' as const,
      }));
    expect(stored(given('otter-41-lagoon'))).toEqual(stored(given('heron-77-meadow')));
  });

  it('are kept where nothing is hidden in them, also beside the same words', () => {
    const own = textId('task', 'Deploy');
    const steps: Listed[] = [
      { id: '12', text: 'Deploy', status: 'pending' },
      { id: `${own}#2`, text: 'Deploy', status: 'pending' },
      { id: 'task-1', text: 'Fix the sum', status: 'pending' },
      // An update of a task tells only what changed.
      { id: 'task-2', text: '', status: 'completed' },
      { id: 'step-3#1', text: 'Fix it', status: 'pending' },
    ];
    expect(idsOf(stored(steps))).toEqual(idsOf(steps));
  });

  it.each([
    ['task:1', 'Fix it'],
    ['todo:1', 'Fix it'],
    ['plan:x#2', 'Fix it'],
    ['task-1', '[SECRET#3] must go'],
  ])(
    'are kept where the provider gave one like ours, so that the end of the step meets it: %s, %s',
    (id, text) => {
      const [made] = stored([{ id, text, status: 'pending' }]);
      const [ended] = stored([{ id, text: '', status: 'completed' }]);
      expect(made?.id).toBe(id);
      expect(ended?.id).toBe(id);
    },
  );

  it('do not change when what is stored is gone over once more', () => {
    const texts = [...GUESSES.map(step), 'Deploy'];
    const first = stored(
      texts.map((text) => ({ id: `todo:${text.toLowerCase()}`, text, status: 'pending' })),
    );
    expect(new Set(idsOf(first)).size).toBe(3);
    expect(stored(first)).toEqual(first);
  });
});
