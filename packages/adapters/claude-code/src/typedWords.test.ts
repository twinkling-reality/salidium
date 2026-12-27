import { createRedactor, KnownValues, redactEvent } from '@salidium/core';
import { describe, expect, it } from 'vitest';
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

describe('the title of a session directly behind a command that the person typed', () => {
  const NEXT = ['the agent', 'the person'] as const;
  /** The lines of the command and what stands around them, with titles behind some of them. */
  const linesOf = (typed: string, printed: string, next: string, titles: [number, string][]) => {
    const lines = syntheticLines();
    const written = [
      ...[lines.asked('Set up the database'), lines.said('Go on.')],
      ...lines.typed(typed, printed, false),
      next === 'the agent' ? lines.said('It works.') : lines.asked('And now?'),
    ].flatMap((line, at) => {
      // Of a version that counts no turns: the next line tells whether the agent was asked about it.
      const { turnPosition: _, turnPromptId: __, ...record } = JSON.parse(line);
      const { sessionId, timestamp } = record;
      const behind = titles.filter(([after]) => after === at);
      return [
        record,
        ...behind.map(([, aiTitle]) => ({ type: 'ai-title', aiTitle, sessionId, timestamp })),
      ];
    });
    return written.map((record) => JSON.stringify(record));
  };
  const [TYPED_AT, PRINTED_AT] = [2, 3];
  const read = (typed: string, printed: string, next: string, titles = [PRINTED_AT]) =>
    imported(
      linesOf(
        typed,
        printed,
        next,
        titles.map((at) => [at, `Set up ${PASSWORD} ${at}`]),
      ),
    );

  it.each([
    ['is given it', `docker login -u me -p ${PASSWORD}`, ''],
    ['sets it', `export DB_PASSWORD=${PASSWORD}`, ''],
    ['writes it', `echo "DB_PASSWORD=${PASSWORD}" >> .env`, ''],
    ['prints it', 'cat .env', `DB_PASSWORD=${PASSWORD}`],
    ['asks for it', 'jq -r .password a.json', PASSWORD],
  ])('hides the secret of one that %s', (_, typed, printed) => {
    for (const next of NEXT) {
      const { state, events, page } = read(typed, printed, next);
      expect(state.title).toMatch(/^Set up \[\w+#1\] 3$/);
      expect(JSON.stringify([events, page])).not.toContain('Marmot');
    }
  });

  it('hides also what is printed only after a title before it', () => {
    const { state } = read('cat .env', `DB_PASSWORD=${PASSWORD}`, 'the agent', [
      TYPED_AT,
      PRINTED_AT,
    ]);
    expect(state.title).toMatch(/^Set up \[\w+#1\] 3$/);
  });

  it('stays beside one without a secret, and changes nothing about the turns', () => {
    for (const next of NEXT) {
      const { state, page } = read('npm test', 'ok', next);
      expect(state.title).toBe(`Set up ${PASSWORD} 3`);
      expect(page.turns).toEqual(read('npm test', 'ok', next, []).page.turns);
    }
  });

  it('does not have the command read again for each title', () => {
    const cost = (count: number) => {
      const titles = Array.from({ length: count }, (_, n): [number, string] => [
        PRINTED_AT,
        `T${n}`,
      ]);
      const lines = linesOf(`npm test ${'a '.repeat(5_000)}`, 'ok', 'the agent', titles);
      const parser = claudeCodeAdapter.createRecordParser({
        ...{ sessionId: 'claude-code:s', providerSessionId: 's', path: '/made-up/s.jsonl' },
        observedAt: '2026-12-26T10:00:00.000Z',
      });
      const from = process.cpuUsage();
      for (const [n, line] of lines.entries()) parser.parseRecord(line, n + 1);
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    cost(1);
    const least = (count: number) => Math.min(...[1, 2, 3].map(() => cost(count)));
    expect(least(100) / least(1)).toBeLessThan(10);
  });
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

it('a secret refused in PostToolUseFailure is suppressed and redacted in later messages', () => {
  const secret = 'Xk9#mP2$vL7qR4';
  const redactor = createRedactor(0, new KnownValues());
  const askInput = { questions: [{ question: 'What is your API password?' }] };
  const preEvents = claudeCodeAdapter.parseHookPayload(
    {
      session_id: 's1',
      cwd: '/repo',
      hook_event_name: 'PreToolUse',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'c1',
      tool_input: askInput,
    },
    { receivedAt: '2026-12-27T10:00:00.000Z', run: '1-0-aa' },
  );
  const preCall = preEvents.find((e) => e.kind === 'tool.called');
  const failEvents = claudeCodeAdapter.parseHookPayload(
    {
      session_id: 's1',
      cwd: '/repo',
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'c1',
      tool_input: askInput,
      error: `Error: The user wants to clarify these questions.\n\nQuestions asked:\n- "What is your API password?"\n  Answer: ${secret}`,
    },
    { receivedAt: '2026-12-27T10:00:01.000Z', run: '1-1-aa' },
  );
  const redactedPre = preEvents.map((e) => redactEvent(e, redactor).event);
  const redactedFail = failEvents.map(
    (e) =>
      redactEvent(e, redactor, {
        inputForCall: () => (preCall?.kind === 'tool.called' ? preCall.input : undefined),
      }).event,
  );
  const laterMessage = redactEvent(
    {
      id: 'claude-code:s1#msg:1',
      sessionId: 'claude-code:s1',
      ts: '2026-12-27T10:00:02.000Z',
      tsSource: 'provider',
      source: { provider: 'claude-code', channel: 'transcript' },
      kind: 'agent.message',
      text: `Using ${secret} now.`,
      phase: 'final',
    },
    redactor,
  ).event;
  const serialized = JSON.stringify([redactedPre, redactedFail, laterMessage]);
  expect(serialized).not.toContain(secret);
  expect(laterMessage.kind === 'agent.message' ? laterMessage.text : '').toContain('[SECRET#');
});
