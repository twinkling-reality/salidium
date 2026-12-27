import { createRedactor, redactEvent } from '@salidium/core';
import { describe, expect, it } from 'vitest';
import { imported, replay, WAYS } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

/*
 * What a person runs with `!` stands in the record as two lines in their place: the command, and
 * what it printed. No hook tells of it, and nothing says how it ended.
 */

/** What the page says of each request, and of each step who ran it and what came out of it. */
function said({ page, say, steps }: ReturnType<typeof imported>) {
  return {
    requests: page.turns.map(({ asked, answer, end, did }) => [
      ...[asked?.text, answer?.text ?? end?.how, did.steps],
    ]),
    steps: steps.map((step) => [
      ...[step.command, say.how(step, false)],
      ...say.seen(step).map(({ text }) => text),
    ]),
    runs: page.facts.runs.map((run) => [run.check, say.result(run), ...say.notes(page, run)]),
  };
}
const YOURS = 'You ran this, not the agent.';
const PASSED = ' Test Files  1 passed (1)\n      Tests  3 passed (3)';

describe('a command that the person ran', () => {
  it.each(WAYS)('is a request where the agent answers it, and the one before stays (%s)', (way) => {
    const session = replay('2.1.346-typed-after-a-stop', way);
    const echoed = 'echo to stdout; echo to stderr >&2; exit 3';
    expect(said(session)).toEqual({
      requests: [
        ['Count to 50.', 'stopped', 1],
        ['! npm test', 'Your test is red: 1 is not 2.', 1],
        [`! ${echoed}`, 'It ended with 3.', 1],
        ['! rm data/items.json', 'The file is gone.', 1],
      ],
      steps: [
        ['node scripts/slow.mjs 50', 'interrupted'],
        ['npm test', undefined, 'run by you', '4\u00a0passed', '1\u00a0failed'],
        [echoed, undefined, 'run by you'],
        ['rm data/items.json', undefined, 'run by you'],
      ],
      runs: [['npm test', '4\u00a0passed, 1\u00a0failed', YOURS]],
    });
    expect(session.page.files.perhaps).toEqual(['data/items.json']);
  });

  it.each(WAYS)('is one in the older version too, whose lines do not name it (%s)', (way) => {
    expect(said(replay('2.1.300-typed', way))).toMatchObject({
      requests: [
        ['Hello, I am going to run something myself first.', 'Good. What should I do?', 0],
        ['! npm test', 'The tests of the person pass, nothing is to do.', 1],
        ['! echo "Open on Sundays" >> README.md', 'More words.', 1],
        ['What do you say to that?', 'Nothing is left to do.', 0],
      ],
      runs: [['npm test', '4\u00a0passed', YOURS]],
    });
  });

  it.each(['2.1.233', '2.1.346'])('is a step where nobody answers it (%s)', (version) => {
    const { asked, said: says, stopped, typed } = syntheticLines({ version });
    const session = imported([
      ...[asked('Fix it'), stopped()],
      ...typed('npx vitest run', PASSED, false),
      ...[asked('Go on'), says('Fixed.')],
    ]);
    expect(said(session)).toEqual({
      requests: [
        ['Fix it', 'stopped', 1],
        ['Go on', 'Fixed.', 0],
      ],
      steps: [['npx vitest run', undefined, 'run by you', '3\u00a0passed']],
      runs: [['vitest run', '3\u00a0passed', YOURS]],
    });
  });

  it('is told by the answer in a version that does not count its turns', () => {
    const { asked, said: says, typed } = syntheticLines({ version: '2.1.233' });
    const session = imported([
      ...[asked('Fix it'), says('Fixed.')],
      ...typed('ls && echo "<b>"', '<b>'),
      says('I see.'),
    ]);
    expect(said(session).requests).toEqual([
      ['Fix it', 'Fixed.', 0],
      ['! ls && echo "<b>"', 'I see.', 1],
    ]);
    expect(session.steps[0]?.printed?.text).toBe('<b>');
  });

  it('is a request too when the person stops its answer, before a word of it', () => {
    const { asked, said: says, stopped, typed } = syntheticLines({ version: '2.1.233' });
    const lines = [asked('Fix it'), says('Fixed.'), ...typed('npm test', PASSED), stopped()];
    expect(said(imported(lines)).requests).toEqual([
      ['Fix it', 'Fixed.', 0],
      ['! npm test', 'stopped', 1],
    ]);
  });

  it('is a step when the person typed the next one before the agent spoke', () => {
    const { asked, said: says, typed } = syntheticLines({ version: '2.1.233' });
    const lines = [asked('Fix it'), says('Fixed.'), ...typed('git status', 'clean')];
    const session = imported([...lines, ...typed('npm test', PASSED), says('Green.')]);
    expect(said(session).requests).toEqual([
      ['Fix it', 'Fixed.', 1],
      ['! npm test', 'Green.', 1],
    ]);
  });

  type Line = readonly [line: string | undefined, from: number, how?: 'went back'];
  /**
   * Lines in the order of the record, each with the number of the one from which it goes on.
   * `went back`: the mark of the program stands behind it.
   */
  const from = (...lines: readonly Line[]) => {
    const all = lines.map(([line = '{}']) => JSON.parse(line));
    return imported(
      lines.flatMap(([, at, how], index) => [
        JSON.stringify({ ...all[index], parentUuid: at ? all[at - 1].uuid : null }),
        ...(how ? [syntheticLines().lastPrompt(true)] : []),
      ]),
    );
  };

  it.each(['2.1.300', '2.1.346'])(
    'has its own output and answer in two terminals (%s)',
    (version) => {
      const { asked, said: says, typed } = syntheticLines({ version });
      const [one, done] = [asked('Fix it'), says('Fixed.')];
      const [status, clean] = typed('git status', 'clean');
      const [test, passed] = typed('npx vitest run', PASSED);
      const [first, second] = [says('Nothing changed.'), says('Green.')];
      const session = from(
        ...([
          [one, 0],
          [done, 1],
          [status, 2],
          [test, 2],
        ] as const),
        ...([
          [clean, 3],
          [passed, 4],
          [first, 5],
          [second, 6],
        ] as const),
      );
      expect(said(session)).toEqual({
        requests: [
          ['Fix it', 'Fixed.', 0],
          ['! git status', 'Nothing changed.', 1],
          ['! npx vitest run', 'Green.', 1],
        ],
        steps: [
          ['git status', undefined, 'run by you'],
          ['npx vitest run', undefined, 'run by you', '3\u00a0passed'],
        ],
        runs: [['vitest run', '3\u00a0passed', YOURS]],
      });
      expect(session.steps.map(({ printed }) => printed?.text)).toEqual(['clean', PASSED]);
    },
  );

  it.each(['2.1.300', '2.1.346'])('waits for its output while other lines come (%s)', (version) => {
    const { asked, called, result, said: says, typed } = syntheticLines({ version });
    const lines = [asked('Fix it'), called('c1', 'Bash', { command: 'sleep 9' })];
    const [test, passed] = typed('npx vitest run', PASSED);
    const back = result('c1', '', { stdout: '', stderr: '' });
    const session = from(
      ...([
        [lines[0], 0],
        [lines[1], 1],
        [test, 2],
      ] as const),
      // The step at which the agent still was, and a request of another terminal.
      ...([
        [back, 2],
        [asked('And this'), 2],
        [says('That too.'), 5],
      ] as const),
      ...([
        [passed, 3],
        [says('Green.'), 7],
      ] as const),
    );
    expect(said(session).requests).toEqual([
      ['Fix it', 'silent', 1],
      ['! npx vitest run', 'Green.', 1],
      ['And this', 'That too.', 0],
    ]);
    expect(said(session).runs).toEqual([['vitest run', '3\u00a0passed', YOURS]]);
  });

  it('takes no request back that went on in another terminal while it ran', () => {
    const { asked, said: says, typed } = syntheticLines();
    const [status, clean] = typed('git status', 'clean');
    const [test, passed] = typed('npx vitest run', PASSED);
    const start: Line[] = [
      [asked('Fix it'), 0],
      [says('Fixed.'), 1],
    ];
    const back = (...lines: readonly Line[]) => {
      const { page, say } = from(...start, ...lines);
      return page.turns.filter((turn) => say.ended(page, turn)).map(({ asked }) => asked?.text);
    };
    // It was asked after the command, or before and answered after it.
    const [first, second] = [says('Nothing changed.'), says('Green.')];
    const again: Line = [test, 2, 'went back'];
    expect(back([status, 2], again, [clean, 3], [first, 5], [passed, 4], [second, 7])).toEqual([]);
    const [two, three, last] = [asked('Two'), asked('Three'), says('Well.')];
    const before: Line[] = [
      [two, 2],
      [first, 3],
    ];
    expect(back(...before, [three, 4], again, [last, 5], [passed, 6])).toEqual([]);
    expect(back(...before, again, [passed, 5], [second, 6])).toEqual(['Two']);
  });

  it('is a step also where the person went back behind it, in a version that does not count', () => {
    const { asked, said: says, typed } = syntheticLines({ version: '2.1.233' });
    const lines = [asked('Fix it'), says('Fixed.'), asked('More'), says('Done.')];
    const back = [...lines, ...typed('npx vitest run', PASSED), asked('Go on'), says('Well.')];
    const begins = (at: number) =>
      said(from(...back.map((line, index) => [line, index === 6 ? at : index] as const))).requests;
    const [first, last] = [
      ['Fix it', 'Fixed.', 0],
      ['Go on', 'Well.', 0],
    ];
    expect(begins(4)).toEqual([first, ['More', 'Done.', 1], last]);
    // The request before it is taken back too.
    expect(begins(2)).toEqual([first, ['More', 'Done.', 1], last]);
  });

  it('is told at once by a version that counts its turns, though nothing comes after it', () => {
    const { asked, said: says, typed } = syntheticLines();
    const lines = [asked('Fix it'), says('Fixed.')];
    const session = imported([...lines, ...typed('npm test', PASSED, false)]);
    expect(said(session).steps).toEqual([['npm test', undefined, 'run by you', '3\u00a0passed']]);
  });

  it('took place where the shell was, and has no output that the program made up', () => {
    const { asked, said: says, typed } = syntheticLines();
    const [command = '', printed = ''] = typed('touch a.txt');
    const elsewhere = JSON.stringify({ ...JSON.parse(command), cwd: '/repo/depot' });
    const session = imported([asked('Fix it'), says('Fixed.'), elsewhere, printed, says('OK')]);
    expect(session.steps.map(({ printed }) => printed)).toEqual([undefined]);
    const call = session.events.find((event) => event.kind === 'tool.called');
    expect(call).toMatchObject({ input: { command: 'touch a.txt', cwd: '/repo/depot' } });
  });

  it.each([
    'DB_PASSWORD=mango-river-4417-lamp npm run migrate',
    'PGPASSWORD="mango-river-4417-lamp" psql -h db.test',
    "API_KEY='mango-river-4417-lamp'",
  ])('leaves no value of a setting that stands in front of it: %s', (command) => {
    const { asked, said: says, typed } = syntheticLines();
    const lines = [asked('Set it up'), says('Done.'), ...typed(command, command), says('OK')];
    const redactor = createRedactor();
    const stored = JSON.stringify(imported(lines).events.map((one) => redactEvent(one, redactor)));
    expect(stored).toContain('SECRET#1');
    expect(stored).not.toContain('mango');
  });

  it('leaves no value that it wrote into a sensitive file', () => {
    const { asked, said: says, typed } = syntheticLines();
    const command = 'echo "ROUTE=mango" >> .env && cat .env';
    const lines = [asked('Set it up'), says('Done.'), ...typed(command, 'ROUTE=mango'), says('OK')];
    const redactor = createRedactor();
    const stored = JSON.stringify(
      imported(lines).events.map((event) =>
        redactEvent(event, redactor, { commandForCall: () => command }),
      ),
    );
    // The name of the setting stays, only its value goes.
    expect(stored).toContain('ROUTE=[contents suppressed');
    expect(stored).not.toContain('mango');
  });

  it('flushes a trailing typed command at EOF in a legacy transcript', () => {
    const { asked, said: says, typed } = syntheticLines({ version: '2.1.233' });
    const session = imported([asked('Fix it'), says('Fixed.'), ...typed('ls', 'a.ts', false)]);
    expect(said(session).steps).toEqual([['ls', undefined, 'run by you']]);
    expect(session.steps[0]?.printed?.text).toBe('a.ts');
  });
});
