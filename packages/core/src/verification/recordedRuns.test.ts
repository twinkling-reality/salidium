import type { ExitStatus, StoredEvent, ToolResult } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { projectSession } from '../projections/projectSession.ts';
import { createInitialState, reviveState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { RunState, Verification } from '../state/runState.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';

const ROOT = '/work/rota';
const PASS = ' Test Files  2 passed (2)\n      Tests  9 passed (9)\n';
const FAIL = ' Test Files  1 failed (1)\n      Tests  1 failed | 8 passed (9)\n';

type Program = 'claude-code' | 'codex';
type Channel = StoredEvent['source']['channel'];
/** What was recorded of the end of a command. */
interface Ended {
  output?: string;
  code?: number;
  exit?: ExitStatus;
  cut?: boolean;
  /** Claude Code tells an error as a call that failed, with the code in its text. */
  asFailure?: boolean;
  background?: boolean;
}

/** One record of a command: its call and its end, as the hook or the program itself tells them. */
function record(channel: Channel, command: string, ended: Ended, callId = 'c1'): StoredEvent[] {
  const { output = '', code = 0, asFailure, background, cut = false } = ended;
  const { exit = { observation: 'explicit', code } } = ended;
  const b = new EventBuilder('claude-code:s');
  b.turnStarted('Go on');
  const call = b.toolCalled(callId, 'Bash', { kind: 'command', command, cwd: ROOT });
  const result: ToolResult = {
    ...{ kind: 'command', exit, outputExcerpt: output, outputChars: output.length },
    truncated: cut,
    ...(background ? { background } : {}),
  };
  const failed = { ...b.toolFailed(callId, 'Bash', output, code), truncated: cut || undefined };
  const end = asFailure ? failed : b.toolCompleted(callId, 'Bash', result, code !== 0);
  return [call, end].map(
    (event) =>
      ({
        ...event,
        id: `${event.id}:${channel}`,
        source: { provider: 'claude-code', channel },
      }) as StoredEvent,
  );
}

const begin = (provider: Program): RunState => {
  const state = createInitialState({
    ...{ sessionId: 'claude-code:s', provider, providerSessionId: 's', cwd: ROOT },
  });
  return read(state, [new EventBuilder('claude-code:s').turnStarted('Go on')]);
};

function read(state: RunState, events: readonly StoredEvent[]): RunState {
  for (const event of events) applyEvent(state, { ...event, seq: state.latestSeq + 1 });
  return state;
}

/** A daemon that is started again reads its last checkpoint. */
const restarted = (state: RunState): RunState => reviveState(JSON.parse(JSON.stringify(state)));

/** What a row says, without the place in its command and the moment it was recorded. */
const told = ({ verifications }: RunState) =>
  verifications.map(
    ({ id, check, runner, method, scope, outcome, counts, caveats, exit, others, ...rest }) => ({
      ...{ id, check, runner, method, scope, outcome, counts, caveats, exit, others },
      ...{ sum: rest.sum, step: rest.step, broke: rest.broke, printed: rest.printed?.text },
    }),
  );

const by = (channel: Channel, provider: Program, commands: ReadonlyArray<[string, Ended]>) =>
  read(
    begin(provider),
    commands.flatMap(([command, ended], i) => record(channel, command, ended, `c${i + 1}`)),
  );
const rows = (command: string, ended: Ended, provider: Program = 'claude-code') =>
  by(provider === 'codex' ? 'rollout' : 'transcript', provider, [[command, ended]]).verifications;
const inShort = ({ check, outcome, caveats }: Verification) => [check, outcome, ...caveats];

/** Some lines of a file that is written before, which push the checks behind what is kept. */
const NOTES = `cat > notes.md <<'EOF'\n${'One more line of the notes.\n'.repeat(60)}EOF\n`;

describe('a command that is too long to keep', () => {
  const RAN =
    'FAIL: test_there_is_always_a_next_holiday (test_holidays.HolidaysTest)\n' +
    'Ran 31 tests in 0.277s\nFAILED (failures=1, skipped=2)\nOK\n';
  const TESTS =
    'make test 2>&1 | grep -E "^(FAIL|ERROR|Ran|OK)"; ' +
    'ROTA_SLOW=1 python3 -m unittest tests.test_export 2>&1 | tail -1';
  const CASES: ReadonlyArray<[string, string, Ended]> = [
    ['tests that pass', 'npx vitest run', { output: PASS }],
    ['tests that fail', 'npx vitest run', { output: FAIL, code: 1 }],
    [
      'a failed call',
      'npx vitest run',
      { output: `Exit code 1\n${FAIL}`, code: 1, asFailure: true },
    ],
    ['two checks', 'npx tsc --noEmit && npx vitest run', { output: PASS }],
    ['a failure behind a filter', TESTS, { output: RAN }],
  ];

  it.each(CASES)('says of %s what a short one says, whoever tells of it first', (_, short, end) => {
    const long = NOTES + short;
    expect(long.length).toBeGreaterThan(1200);
    const own = record('transcript', long, end);
    const hook = record('hook', long, end);
    const [call, came] = [hook.slice(0, 1), hook.slice(1)];
    const ways = {
      imported: read(begin('claude-code'), own),
      'by its hook alone': read(begin('claude-code'), hook),
      'first by its hook': read(read(begin('claude-code'), hook), own),
      'last by its hook': read(read(begin('claude-code'), own), hook),
      'with a restart before its end': read(restarted(read(begin('claude-code'), call)), [
        ...came,
        ...own,
      ]),
      'with a restart after its hook': read(restarted(read(begin('claude-code'), hook)), own),
    };
    const expected = told(read(begin('claude-code'), record('transcript', NOTES + short, end)));
    // The file that is written before prints nothing, so the rows are those of the short command.
    expect(expected).toEqual(told(read(begin('claude-code'), record('transcript', short, end))));
    for (const [way, state] of Object.entries(ways))
      expect([way, told(state)]).toEqual([way, expected]);
  });

  it('names what the tests printed that failed in the middle of it', () => {
    const { verifications } = read(
      begin('claude-code'),
      record('transcript', NOTES + TESTS, { output: RAN }),
    );
    expect(verifications[0]).toMatchObject({
      ...{ check: 'make test', outcome: 'fail' },
      counts: { passed: 28, failed: 1, skipped: 2 },
    });
  });

  it('lets go of its text when its own record has come, and not before', () => {
    const long = `${NOTES}npx vitest run`;
    const kept = (state: RunState) => state.activities.c1?.whole;
    const hook = record('hook', long, { output: PASS });
    const own = record('transcript', long, { output: PASS });
    const state = read(begin('claude-code'), hook);
    expect(kept(state)).toBe(long);
    expect(kept(read(state, own))).toBeUndefined();
    // A hook that comes late brings the text again.
    expect(kept(read(read(begin('claude-code'), own), hook))).toBeUndefined();
    expect(
      kept(read(begin('claude-code'), record('transcript', 'npx vitest run', {}))),
    ).toBeUndefined();
  });

  it('keeps its text while its end is not known, because that can still come', () => {
    const long = `${NOTES}npx vitest run`;
    const state = read(
      begin('codex'),
      record('rollout', long, { exit: { observation: 'unknown' }, background: true }),
    );
    expect(state.verifications.map(inShort)).toEqual([
      ['vitest run', 'unknown', 'no-summary-parsed', 'background'],
    ]);
    read(state, record('rollout', long, { output: FAIL, code: 1 }).slice(1));
    expect(state.verifications.map(({ outcome }) => outcome)).toEqual(['fail']);
    expect(state.activities.c1?.whole).toBeUndefined();
  });

  it('keeps its checks when an older version stored it without its text', () => {
    const ran = `${NOTES}npx tsc --noEmit && npx vitest run`;
    /** As it stood in the state before the text was kept. */
    const older = (state: RunState): RunState => {
      const stored = restarted(state);
      delete stored.activities.c1?.whole;
      return stored;
    };
    const [call, ...rest] = [
      ...record('hook', ran, { output: PASS }),
      ...record('transcript', ran, { output: PASS }),
    ] as [StoredEvent, ...StoredEvent[]];
    const outcomes = (after: number) => {
      const stored = older(read(read(begin('claude-code'), [call]), rest.slice(0, after)));
      return [0, 1, 2, 3].slice(after).map((upTo) => {
        const state = read(restarted(stored), rest.slice(after, upTo));
        expect(new Set(state.turns[0]?.verificationIds)).toEqual(
          new Set(state.verifications.map(({ id }) => id)),
        );
        return state.verifications.map(({ check, outcome }) => `${check} ${outcome}`).join(', ');
      });
    };
    const passed = 'tsc --noEmit pass, vitest run pass';
    // Only the record of the program brings the text again.
    const isOpen = 'tsc --noEmit unknown, vitest run unknown';
    expect(outcomes(0)).toEqual(['', isOpen, isOpen, passed]);
    expect(outcomes(1)).toEqual([passed, passed, passed]);
    expect(outcomes(2)).toEqual([passed, passed]);
  });

  it('keeps the earlier row where two records contradict each other', () => {
    const long = `${NOTES}npx vitest run`;
    const state = read(begin('claude-code'), record('transcript', long, { output: PASS }));
    read(state, record('hook', long, { output: FAIL, code: 1 }).slice(1));
    expect(state.verifications.map(({ check, outcome }) => [check, outcome])).toEqual([
      ['vitest run', 'unknown'],
    ]);
    expect(state.verifications[0]?.caveats).toContain('source-conflict');
    expect(state.verifications[0]).not.toHaveProperty('printed');
  });
});

describe('a check that two records tell', () => {
  it('has each of its rows once', () => {
    const ran = 'npx tsc --noEmit; npx vitest run';
    for (const end of [
      { output: PASS },
      { output: FAIL, code: 1 },
      { output: `Exit code 1\n${FAIL}`, code: 1, asFailure: true },
    ]) {
      const state = read(begin('claude-code'), [
        ...record('hook', ran, end),
        ...record('transcript', ran, end),
      ]);
      expect(state.verifications.map(({ id, check }) => [id, check])).toEqual([
        ['c1', 'tsc --noEmit'],
        ['c1#2', 'vitest run'],
      ]);
      expect(new Set(state.turns[0]?.verificationIds)).toEqual(new Set(['c1', 'c1#2']));
    }
  });
});

describe('the end of a command', () => {
  // Claude Code tells an end of 1 of these programs like a success, and says so beside it.
  const answered = (answer?: 0 | 1): Ended => ({
    exit: { observation: 'inferred-success', ...(answer === undefined ? {} : { answer }) },
  });
  const ran = 'npx tsc --noEmit && grep -q pay src/a.ts';

  it.each(['hook', 'transcript'] as const)('is an answer when the %s says so', (channel) => {
    const outcomes = (answer?: 0 | 1) => {
      const state = by(channel, 'claude-code', [[ran, answered(answer)]]);
      // What is stored of it is asked again when another record comes.
      expect(restarted(state).activities.c1?.exit).toEqual(answered(answer).exit);
      return state.verifications.map(({ outcome }) => outcome);
    };
    expect(outcomes(0)).toEqual(['pass']);
    expect(outcomes(1)).toEqual(['unknown']);
    expect(outcomes()).toEqual(['unknown']);
  });

  it('is read by the rules of the program that ran it', () => {
    // Claude Code starts its shell so that `set -e` ends nothing, and Codex does not.
    const strict = 'set -e\nnpx tsc --noEmit\necho done';
    const [claude] = rows(strict, { output: 'done\n', exit: { observation: 'inferred-success' } });
    const [codex] = rows(strict, { output: 'done\n' }, 'codex');
    expect([claude?.outcome, codex?.outcome]).toEqual(['unknown', 'pass']);
    const [twice] = read(by('hook', 'codex', [[strict, { output: 'done\n' }]]), [
      ...record('rollout', strict, { output: 'done\n' }),
    ]).verifications;
    expect(twice?.outcome).toBe('pass');
  });

  it.each(['claude-code', 'codex'] as const)('is none in %s while the command goes on', (who) => {
    const left: Ended = { output: PASS, exit: { observation: 'unknown' }, background: true };
    expect(rows('npx vitest --watch=false; node serve.mjs', left, who).map(inShort)).toEqual([
      ['vitest --watch=false', 'unknown', 'background'],
    ]);
  });
});

describe('the output of a failed call', () => {
  it('says that a part of it is missing', () => {
    const output = `Exit code 1\n${FAIL}`;
    const row = (cut: boolean) =>
      rows('npx vitest run', { output, code: 1, asFailure: true, cut })[0] as Verification;
    expect(row(true)).toMatchObject({ outcome: 'fail', printed: { cut: true } });
    expect(row(true).caveats).toContain('output-truncated');
    expect(row(false).printed).not.toHaveProperty('cut');
    expect(row(false).caveats).not.toContain('output-truncated');
  });
});

describe('what a run printed that did not pass', () => {
  it('is kept to its end in whole lines, and says what is missing', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `${i} some words of a test that ran`);
    const [row] = rows('npx vitest run', { output: `${lines.join('\n')}\n${FAIL}`, code: 1 });
    const { text = '', cut, mixed } = row?.printed ?? {};
    expect(text.length).toBeLessThanOrEqual(800);
    expect(text.endsWith(FAIL)).toBe(true);
    expect(lines).toContain(text.split('\n')[0]);
    expect([cut, mixed]).toEqual([true, undefined]);
  });

  it('is told apart from that of its command, and there is none of a pass', () => {
    const [mixed] = rows('cat a.txt; npx vitest run', { output: `words\n${FAIL}`, code: 1 });
    expect(mixed?.printed).toEqual({ text: `words\n${FAIL}`, mixed: true });
    const [good] = rows('npx vitest run', { output: PASS });
    expect(good).not.toHaveProperty('printed');
  });
});

describe('what the judge knows of a run beside its result', () => {
  it('stands at its row', () => {
    const [twice] = rows('for i in 1 2; do npx vitest run; done', { output: PASS + PASS });
    expect(twice).toMatchObject({ outcome: 'pass', sum: 2, counts: { passed: 18 } });
    const [followed] = rows('npx vitest run; npx jscodeshift -t a.js src', { output: PASS });
    expect(followed).toMatchObject({ outcome: 'pass', behind: ['jscodeshift'] });
    // One of the two scripts printed it, and what else each of them starts nobody saw.
    const both = rows('npm test | tail -4; npm run test:e2e | tail -4', { output: FAIL });
    expect(both).toMatchObject(Array(2).fill({ outcome: 'unknown', step: true }));
  });

  // The text of a long command is not here any more then, and the row of the first record is taken.
  it.each([
    ['sum', 'for i in 1 2; do npx vitest run; done', { output: PASS + PASS }],
    ['broke', 'npx vitest run', { output: PASS, code: 1 }],
    ['printed', 'npx vitest run', { output: FAIL, code: 1 }],
    ['step', 'npx vitest run && npm run deploy', { output: '', code: 1 }],
  ] as const)('is gone with its result where two records differ: %s', (name, ran, first) => {
    const long = NOTES + ran;
    const state = read(begin('claude-code'), record('transcript', long, first));
    expect(state.verifications[0]).toHaveProperty(name);
    const other = 'code' in first ? { output: PASS } : { output: FAIL, code: 1 };
    read(state, record('hook', long, other).slice(1));
    const [row] = state.verifications;
    expect(row).toMatchObject({ outcome: 'unknown', counts: undefined });
    expect(row?.caveats).toContain('source-conflict');
    expect(row).not.toHaveProperty(name);
  });
});

describe('a command with many checks', () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => `npx vitest run src/${i}.test.ts`).join('; ');

  it('has a row for each of fifty, and one without a result for more', () => {
    expect(rows(many(50), { output: PASS })).toHaveLength(50);
    const [row, another] = rows(many(51), { output: PASS });
    expect(another).toBeUndefined();
    expect(row).toMatchObject({ outcome: 'unknown', caveats: ['too-many-checks'] });
    expect(row?.counts).toBeUndefined();
  });
});

describe('a folder that is not there', () => {
  it('keeps the row of the check that did not start in it', () => {
    const missing = 'zsh: cd: no such file or directory: web\n';
    const [row] = rows('cd web && npx vitest run', { output: missing, code: 1 });
    expect(row).toMatchObject({ check: 'vitest run', outcome: 'unknown' });
    expect(row?.caveats).toContain('not-started');
  });
});

describe('numbers of node that add up', () => {
  // A hook that failed is in none of them, and the filter took out what says so.
  it('are no proof that nothing of it failed', () => {
    const output = 'ℹ tests 9\nℹ pass 9\nℹ fail 0\n';
    const [hidden] = rows('node --test | grep -E "^ℹ (tests|pass|fail)"', { output });
    expect(hidden?.outcome).toBe('unknown');
    const [seen] = rows('node --test', { output });
    expect(seen?.outcome).toBe('pass');
  });
});

describe('a command that ended well', () => {
  const LIMIT = `${PASS}ERROR: Coverage for lines (41%) does not meet global threshold (80%)\n`;

  it.each<[string, string]>([
    ['npx vitest run | tail -3', FAIL],
    ['npx vitest run --coverage | tail -20', LIMIT],
    ['npx vitest run --coverage; npx eslint .', LIMIT],
    ['npx vitest run || true', FAIL],
  ])('is not said to have failed: %s', (command, output) => {
    const state = by('transcript', 'claude-code', [[command, { output }]]);
    const { verdict, verified } = projectSession(state, Date.parse('2026-08-17T00:00:00.000Z'));
    expect(verified.runs.at(-1)?.outcome).toMatch(/^(?:fail|partial)$/);
    const said = JSON.stringify([verdict, verified.runs.map(({ label, note }) => [label, note])]);
    expect(said).not.toMatch(/command (?:failed|ended with an error)/i);
  });
});
