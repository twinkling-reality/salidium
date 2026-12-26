import { describe, expect, it } from 'vitest';
import { imported, replay, WAYS } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';
import { mapToolResult } from './toolMapping.ts';

describe('what the person decided on the way', () => {
  it.each(WAYS)('stands on the page with the question and the request (%s)', (way) => {
    const { page, steps } = replay('2.1.346-refused', way);
    expect(steps[0]?.name).toBe(
      'Ask: Should prices be shown in cents or in euros? Your answer: Euros',
    );
    const added = page.turns.map((turn) => turn.added.map(({ text }) => text));
    expect(added).toEqual([[], [], ['and keep it that short']]);
  });

  it('names each further question before its answer', () => {
    const answered = (answers: object) => {
      const input = { questions: [{ question: 'Cents?' }, { question: 'How many digits?' }] };
      return mapToolResult('AskUserQuestion', input, { ...input, answers }, 'x').result;
    };
    const words = (excerpt: string) => ({ kind: 'generic', excerpt });
    expect(answered({ 'Cents?': 'No', 'How many digits?': 'Two' })).toEqual(
      words('Your answer: No; How many digits? Two'),
    );
    expect(answered({ 'How many digits?': 'Two' })).toEqual(
      words('Your answer: How many digits? Two'),
    );
    expect(answered({})).toEqual(words('x'));
  });

  it.each([
    'DB_PASSWORD',
    'Which password?',
    'What is the admin password?',
    'Value for STRIPE_API_KEY?',
    'Which API key should I use?',
    'What should be the value of JWT_SECRET',
    'Your PIN:',
  ])(
    'is not kept where the question asks for a secret, unless the agent offered it: %s',
    (question) => {
      const answered = (answer: string) => {
        const input = { questions: [{ question, options: [{ label: 'The one in the vault' }] }] };
        const { result } = mapToolResult(
          'AskUserQuestion',
          input,
          { answers: { [question]: answer } },
          answer,
        );
        return JSON.stringify(result);
      };
      expect(answered('mango-river-4417-lamp')).not.toContain('mango');
      expect(answered('The one in the vault')).toContain('Your answer: The one in the vault');
    },
  );

  it.each([
    ['user_temporary', ['shorter']],
    ['config', []],
    [undefined, []],
  ])('is only what a person wrote beside a permission (%s)', (source, words) => {
    const { asked, called, result } = syntheticLines();
    const lines = [asked('Go'), called('c1', 'Bash', { command: 'ls' })];
    const permissionDecision = source && { decision: 'accept', source };
    const line = JSON.parse(result('c1', 'ok', { stdout: 'ok' }, { permissionDecision }));
    line.message.content.push({ type: 'text', text: 'shorter' });
    const { page } = imported([...lines, JSON.stringify(line)]);
    expect(page.turns[0]?.added.map(({ text }) => text)).toEqual(words);
  });
});
