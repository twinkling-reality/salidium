import { createRedactor, KnownValues, redactEvent } from '@salidium/core';
import { expect, it } from 'vitest';
import { claudeCodeAdapter } from './claudeCodeAdapter.ts';
import { imported } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

/** Only what was said of it tells that it is one. */
const PASSWORD = 'QuietMarmotLake';
const question = 'What is the connection string?';
const questions = [{ question, options: [{ label: 'Skip' }] }];
const answered = (answer: string, notes?: string) => ({
  questions,
  answers: { [question]: answer },
  annotations: notes ? { [question]: { notes } } : {},
});

/** One way each in which a person types a secret, or prints one. */
const TYPED: Record<string, (lines: ReturnType<typeof syntheticLines>) => string[]> = {
  'as an answer': ({ called, result }) => [
    called('c1', 'AskUserQuestion', { questions }),
    result('c1', 'x', answered(`postgres://admin:${PASSWORD}@db.internal/shop`)),
  ],
  'beside an answer': ({ called, result }) => [
    called('c1', 'AskUserQuestion', { questions }),
    result('c1', 'x', answered('Skip', `it is ${PASSWORD}`)),
  ],
  'in what refused a call': ({ called, notEnded }) => [
    called('c1', 'Bash', { command: 'ls' }),
    notEnded('c1', 'refused with words').replaceAll('Not now.', `use DB_PASSWORD=${PASSWORD}`),
  ],
  'in an answer that the person wants to clarify': ({ called, notEnded }) => [
    called('c1', 'AskUserQuestion', { questions: [{ question: 'Which password?' }] }),
    JSON.stringify(JSON.parse(notEnded('c1', 'refused with words')), (key, value) =>
      key === 'content' && typeof value === 'string'
        ? `The user wants to clarify these questions.\n\nQuestions asked:\n- "Which password?"\n  Answer: ${PASSWORD}`
        : key === 'toolUseResult'
          ? undefined
          : value,
    ),
  ],
  'in a command': ({ said, typed }) => [said('Go on.'), ...typed(`docker login -p ${PASSWORD}`)],
  'with a command that prints it': ({ said, typed }) => [
    said('Go on.'),
    ...typed('jq -r .password a.json', PASSWORD),
  ],
};

it.each(Object.entries(TYPED))('a secret that was typed %s is hidden later too', (_, typed) => {
  const lines = syntheticLines();
  const { events, page, steps } = imported([
    lines.asked('Set up the database'),
    ...typed(lines),
    lines.called('c2', 'Bash', { command: `./seed.sh admin ${PASSWORD}` }),
    lines.result('c2', `connected with ${PASSWORD}`, { stdout: `connected with ${PASSWORD}` }),
    lines.said(`I used ${PASSWORD} for the admin.`),
    lines.asked(`Is ${PASSWORD} still right?`),
    lines.said('It is.'),
  ]);
  const seen = JSON.stringify([events, page, steps]);
  expect(seen).toMatch(/\.\/seed\.sh admin \[\w+#1\]/);
  expect(seen).not.toContain('Marmot');
});

it('an answer that names what somebody works on stays, and so do its words later', () => {
  const which = 'Which ticket is this for?';
  const where = 'Where should the token live?';
  const { called, result, asked, said } = syntheticLines();
  const { events, page, steps } = imported([
    asked('Build the panel'),
    called('c1', 'AskUserQuestion', { questions: [{ question: which }, { question: where }] }),
    result('c1', 'x', {
      questions: [{ question: which }, { question: where }],
      answers: { [which]: 'feature/ABC-1234-login', [where]: 'TokenPanel58' },
    }),
    said('It is in TokenPanel58, on feature/ABC-1234-login.'),
  ]);
  expect(JSON.stringify(steps)).toContain('Your answer: feature/ABC-1234-login');
  expect(JSON.stringify([events, page])).toContain('TokenPanel58, on feature/ABC-1234-login.');
});

it('an answer that a hook tells is hidden in the hooks behind it', () => {
  const redactor = createRedactor(0, new KnownValues());
  const command = `./seed.sh admin ${PASSWORD}`;
  const asked = { tool_name: 'AskUserQuestion', tool_input: { questions }, tool_use_id: 'c1' };
  const told = [
    { ...asked, hook_event_name: 'PostToolUse', tool_response: answered(PASSWORD) },
    {
      ...{ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'c2' },
      tool_input: { command },
    },
  ].flatMap((hook, at) =>
    claudeCodeAdapter
      .parseHookPayload(
        { session_id: 's1', cwd: '/repo', ...hook },
        { receivedAt: `2026-12-25T10:00:0${at}.000Z`, run: `1-${at}-aa` },
      )
      .map((event) => JSON.stringify(redactEvent(event, redactor).event)),
  );
  expect(told.join('\n')).toContain('./seed.sh admin [SECRET#');
  expect(told.join('\n')).not.toContain('Marmot');
});
