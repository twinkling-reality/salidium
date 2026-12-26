import { describe, expect, it } from 'vitest';
import { claudeCodeAdapter } from './index.ts';
import { imported, LIVE, replay, WAYS, type Way } from './testing/recording.ts';
import { syntheticLines } from './testing/syntheticTranscript.ts';

/** What the page says of the last step that is not done, of the last check and of changes. */
function said(name: string, way: Way) {
  const { page, say, steps } = replay(name, way);
  const { facts, files } = page;
  const step = steps.findLast(({ how }) => how !== 'done');
  const [run] = facts.runs;
  return {
    step: step && say.how(step, false),
    check: run ? `${run.check}: ${say.why(page, run)}` : say.none(facts),
    changed: files.list.map(({ path }) => path),
    perhaps: [...files.perhaps, ...files.wrote.map(({ what }) => what)],
    after: facts.after.flatMap(({ perhaps, wrote }) => [...perhaps, ...wrote]),
  };
}

const EITHER = 'interrupted or not permitted; the record does not show which';
const NOT_KNOWN = 'The command was interrupted or not permitted. The record does not show which.';
const NO_END = 'The command was interrupted, and no end of this check is recorded.';
const NOTHING = { changed: [], perhaps: [], after: [] };

describe('a command that the person stopped', () => {
  const name = 'stopped-while-it-ran';
  /** It had written to a file before the check, and a script stood behind it. */
  const mayHave = { changed: [], perhaps: ['README.md', 'scripts/slow.mjs'], after: [] };

  it.each(WAYS)('is no refused one, and may have changed files (%s)', (way) => {
    const page = { step: 'interrupted', check: `npm test: ${NO_END}`, ...mayHave };
    expect(said(`2.1.346-${name}`, way)).toEqual(page);
  });

  it('reads like a refused one in the record of an older version', () => {
    const page = { step: EITHER, check: `npm test: ${NOT_KNOWN}`, ...mayHave };
    expect(said(`2.1.300-${name}`, 'import')).toEqual(page);
  });

  it.each(LIVE)('was not refused when the hooks tell that nobody was asked (%s)', (way) => {
    const page = { step: 'interrupted', check: `npm test: ${NO_END}`, ...mayHave };
    expect(said(`2.1.300-${name}`, way)).toEqual(page);
  });
});

describe('a call that never began', () => {
  const noCheck = 'Salidium recognizes none of the recorded commands as a test or other check.';

  it.each(WAYS)('was refused with a key (%s)', (way) => {
    expect(said('2.1.346-refused', way)).toMatchObject({ step: 'not permitted', check: noCheck });
    // The hooks tell that somebody was asked, and not what the answer was.
    expect(said('2.1.300-refused', way)).toMatchObject({ step: EITHER, check: noCheck });
  });

  it.each(WAYS)('leaves no run of a check, whoever or whatever refused it (%s)', (way) => {
    const page = { step: 'not permitted', check: 'A check was not permitted. None has run.' };
    expect(said('2.1.346-refused-with-words', way)).toEqual({ ...page, ...NOTHING });
    expect(said('2.1.346-one-refused-one-not-begun', way)).toEqual({ ...page, ...NOTHING });
    const edited = { ...NOTHING, changed: ['src/label.mjs'] };
    expect(said('2.1.346-nobody-there-to-allow-it', way)).toEqual({ ...page, ...edited });
    expect(said('2.1.346-blocked-by-a-hook', way)).toEqual({
      ...{ step: 'blocked by a hook', check: 'A check was blocked by a hook. None has run.' },
      ...edited,
    });
  });

  it.each(WAYS)('stands beside a refused one, and was not permitted either (%s)', (way) => {
    const { steps, say } = replay('2.1.346-one-refused-one-not-begun', way);
    expect(steps.map((step) => [step.command, say.how(step, false)])).toEqual([
      ['npm test', 'not permitted'],
      ['npm test', 'not permitted'],
      ['node scripts/slow.mjs 1', 'not permitted'],
    ]);
  });
});

it.each(WAYS)('says that the end of the program cut a command off (%s)', (way) => {
  expect(said('2.1.346-cut-by-the-end-of-the-program', way)).toEqual({
    ...{ step: 'interrupted', check: `npm test: ${NO_END}` },
    ...{ changed: ['src/label.mjs'], perhaps: ['scripts/slow.mjs'], after: [] },
  });
});

describe('a run that failed in tests about a time limit and an interruption', () => {
  const words = 'Command timed out after 2m 0s\n    [Request interrupted by user for tool use]';
  const output = (first: string) =>
    `${first}\n✖ says how a job ended\n    ${words}\nℹ tests 2\nℹ pass 1\nℹ fail 1`;
  const b = syntheticLines();
  const command = 'npm test';
  const read = (error: string) =>
    imported([
      ...[b.asked('Test it.'), b.called('c1', 'Bash', { command })],
      ...[b.result('c1', error, `Error: ${error}`), b.said('It ended.')],
    ]);

  it('is failed, and not one that did not end', () => {
    const { runs } = read(output('Exit code 1')).page.facts;
    expect(runs).toMatchObject([{ end: 'failed', counts: { passed: 1, failed: 1 } }]);
  });

  it.each([
    ['1', undefined, 'error'],
    ['143', 'Command timed out after 2m 0s', 'timeout'],
    ['137', '[Request interrupted by user for tool use]', 'interrupted'],
  ])('is told alike by the record and by the hook: exit code %s', (code, first, cause) => {
    const error = output([`Exit code ${code}`, ...(first ? [first] : [])].join('\n'));
    const hook = {
      ...{ hook_event_name: 'PostToolUseFailure', session_id: 's1', cwd: '/repo/app' },
      ...{ tool_name: 'Bash', tool_input: { command }, tool_use_id: 'c1', error },
    };
    const told = [
      ...read(error).events,
      ...claudeCodeAdapter.parseHookPayload(hook, { receivedAt: '2026-12-25T10:00:00.000Z' }),
    ];
    const causes = told.flatMap((event) => (event.kind === 'tool.failed' ? [event.cause] : []));
    expect(causes).toEqual([cause, cause]);
  });

  it('was interrupted where the hook says so beside words that do not', () => {
    const hook = {
      ...{ hook_event_name: 'PostToolUseFailure', session_id: 's1', cwd: '/repo/app' },
      ...{ tool_name: 'Bash', tool_input: { command }, tool_use_id: 'c1', error: 'Aborted' },
    };
    const told = [true, false].flatMap((is_interrupt) =>
      claudeCodeAdapter.parseHookPayload(
        { ...hook, is_interrupt },
        { receivedAt: '2026-12-25T10:00:00.000Z' },
      ),
    );
    expect(told).toMatchObject([
      { cause: 'interrupted', interrupted: true },
      { cause: 'error', interrupted: false },
    ]);
  });
});
