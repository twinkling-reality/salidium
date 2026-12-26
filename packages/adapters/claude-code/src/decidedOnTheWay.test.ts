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

  /** What the page says of a question with one answer, and with words beside it. */
  const answered = (asked: object, answer: string, notes?: string) => {
    const input = { questions: [{ question: 'Which one?', ...asked }] };
    const [{ question = '' } = {}] = input.questions;
    const annotations = notes === undefined ? {} : { [question]: { notes } };
    const given = { ...input, answers: { [question]: answer }, annotations };
    return JSON.stringify(mapToolResult('AskUserQuestion', input, given, answer).result);
  };
  const TYPED = 'mango-river-4417-lamp';
  const options = [{ label: 'The one in the vault' }, { label: 'None' }];

  it.each([
    { question: 'DB_PASSWORD' },
    { question: 'Which password?' },
    { question: 'What is the admin password?' },
    { question: 'Value for STRIPE_API_KEY?' },
    { question: 'Which API key should I use?' },
    { question: 'What should be the value of JWT_SECRET' },
    { question: 'Your PIN:' },
    { question: 'What should I use for the database?', header: 'DB password' },
    { question: 'How do I sign in?', options: [{ label: 'Type the password' }, ...options] },
    { question: 'What is the one-time code from your phone?' },
    { question: 'Please enter the 6-digit verification code' },
    { question: 'Which code did you receive?' },
    { question: 'What is the recovery phrase of the wallet?' },
    { question: 'Paste the contents of your .env file' },
    { question: 'What is the connection string of the database?' },
    { question: 'Paste your OAuth authorization code' },
    { question: 'What is the key for Stripe?' },
    { question: 'What is the webhook URL?' },
    { question: 'Wie lautet das Passwort der Datenbank?' },
    { question: '¿Cuál es la contraseña?' },
  ])('is not kept where it can be a secret, unless the agent offered it: %j', (asked) => {
    expect(answered({ options, ...asked }, TYPED)).not.toContain('mango');
    expect(answered({ options, ...asked }, 'The one in the vault', TYPED)).not.toContain('mango');
    const offered = [{ label: TYPED }, ...options];
    expect(answered({ ...asked, options: offered }, TYPED)).toContain(`Your answer: ${TYPED}"`);
  });

  it('is not kept where nothing but the sentence of the program tells it', () => {
    const words = `Your questions have been answered: "Which password?"="${TYPED}".`;
    const input = { questions: [{ question: 'Which password?' }] };
    const { result } = mapToolResult('AskUserQuestion', input, undefined, words);
    expect(JSON.stringify(result)).not.toContain('mango');
  });

  it.each([
    [{ question: 'How should people sign in?' }, 'With a link in a mail'],
    [{ question: 'How should people sign in?', options: [{ label: 'Password' }] }, 'Not at all'],
    [{ question: 'Which key sorts the list?' }, 'The date'],
    [{ question: 'Which code style?' }, 'The one of the project'],
    [{ question: 'Which version?' }, '2.1.346-beta.1'],
  ])('is kept where only the work is meant: %j', (asked, words) => {
    expect(answered(asked, words)).toContain(`Your answer: ${words}"`);
    expect(answered({ ...asked, options }, 'None', 'As before')).toContain('Your answer: None"');
  });

  it('is marked where a secret stands beside it, or in what refused a call', () => {
    // By this mark the daemon knows that the original line may not be shown.
    const mark = '[contents suppressed';
    expect(answered({ options }, 'None', `the password is ${TYPED}`)).toContain(mark);
    const refused = (name: string, input: object, words: string) => {
      const { asked, called, notEnded } = syntheticLines();
      const line = notEnded('c1', 'refused with words').replaceAll('Not now.', words);
      const { events } = imported([asked('Go'), called('c1', name, input), line]);
      return JSON.stringify(events.find(({ kind }) => kind === 'tool.failed'));
    };
    const questions = [{ question: 'Which password?', options }];
    for (const told of [
      refused('AskUserQuestion', { questions }, TYPED),
      refused('Bash', { command: 'ls' }, `use the password ${TYPED}`),
    ]) {
      expect(told).toContain(mark);
      expect(told).not.toContain('mango');
    }
    expect(refused('Bash', { command: 'ls' }, 'Read it first')).toContain('Read it first');
  });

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
