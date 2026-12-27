import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { StoredEvent, StoredEventOf } from '@salidium/protocol';
import { describe, expect, it } from 'vitest';
import { ChangeLog } from '../state/changeLog.ts';
import { createInitialState, reviveState } from '../state/createInitialState.ts';
import { applyEvent } from '../state/reducer.ts';
import type { Activity, RunState, Verification } from '../state/runState.ts';
import { recordVerification } from '../state/verificationReducer.ts';
import { EventBuilder } from '../testing/eventBuilders.ts';
import { plannedChecks } from './classifyCommand.ts';
import { isWithinFolder } from './folders.ts';
import { type JudgedRun, openFailures } from './judgeRuns.ts';
import { judgeSession, sessionFailures } from './judgeSession.ts';
import { isSamePart, runsAllOf } from './sameCheck.ts';

const newState = (): RunState =>
  createInitialState({
    sessionId: 'claude-code:t',
    provider: 'claude-code',
    providerSessionId: 't',
    cwd: '/repo/app',
  });

/** Records a run as the reducer does it when the event of that number has come. */
function record(state: RunState, run: Verification, seq: number): void {
  const event = { id: `e${seq}`, seq, ts: run.at } as StoredEvent;
  const log = new ChangeLog(state.sessionId, event);
  recordVerification(state, { callId: run.callId } as Activity, run, event, log, undefined);
}

/** The same numbers in every run. */
function numbers(seed: number): (below: number) => number {
  let last = seed * 7919 + 13;
  return (below) => {
    last = (last * 1664525 + 1013904223) % 4294967296;
    return Math.floor((last / 4294967296) * below);
  };
}

/** A failure that was recorded, and the number of the event that answered it. */
interface Told {
  id: string;
  answeredBy?: number;
}

/**
 * The same answers without any shortcut: every failure against every pass and against every newer
 * failure. Too slow for a long session, and short enough to be believed.
 */
const plain = {
  repeats(later: JudgedRun, earlier: JudgedRun): boolean {
    const [a, b] = [later.folder, earlier.folder];
    const samePlace = a === b || a === undefined || b === undefined;
    const check = earlier.check ?? earlier.command;
    if (samePlace && check !== undefined && check === (later.check ?? later.command)) return true;
    if (later.method !== earlier.method) return false;
    if (later.scope === 'partial')
      return earlier.scope === 'partial' && samePlace && isSamePart(later, earlier);
    return runsAllOf(later, earlier) && (samePlace || Boolean(a && b && isWithinFolder(a, b)));
  },
  order(a: JudgedRun, b: JudgedRun): number {
    if (a.at !== b.at) return a.at < b.at ? -1 : 1;
    return (a.seq ?? 0) - (b.seq ?? 0) || (a.place ?? 0) - (b.place ?? 0);
  },
  isAnswered(runs: readonly JudgedRun[], failure: JudgedRun): boolean {
    const suspects = [failure, ...(failure.others ?? []).map((one) => ({ ...failure, ...one }))];
    const passes = runs.filter((run) => run.outcome === 'pass' && plain.order(run, failure) > 0);
    return suspects.every((one) => passes.some((pass) => plain.repeats(pass, one)));
  },
  isAgain(run: JudgedRun, newer: JudgedRun): boolean {
    if (run.others) return newer.command === run.command && plain.repeats(newer, run);
    return plain.repeats(newer, run) || plain.repeats(run, newer);
  },
  openFailures<T extends JudgedRun>(runs: readonly T[]): T[] {
    const open: T[] = [];
    const failures = runs.filter((run) => run.outcome === 'fail' || run.outcome === 'partial');
    for (const run of failures.sort((a, b) => plain.order(b, a)))
      if (!open.some((newer) => plain.isAgain(run, newer)) && !plain.isAnswered(runs, run))
        open.push(run);
    return open;
  },
  /** A run is recorded. A pass is held against all that waits, with the run that has its id now. */
  record(told: Told[], runs: readonly Verification[], run: Verification, seq: number): void {
    if (run.outcome === 'fail' || run.outcome === 'partial')
      told.push({ id: run.id, ...(plain.isAnswered(runs, run) ? { answeredBy: seq } : {}) });
    if (run.outcome !== 'pass') return;
    for (const one of told) {
      const failure = runs.find(({ id }) => id === one.id);
      const isAnswered =
        !failure ||
        (failure.others
          ? plain.isAnswered(runs, failure)
          : plain.order(run, failure) > 0 && plain.repeats(run, failure));
      if (isAnswered) one.answeredBy ??= seq;
    }
  },
};

/** Checks that hold one another, repeat one another with other words, or have nothing in common. */
const CHECKS = [
  'npx vitest run',
  'npx vitest run --coverage',
  'npx vitest run --config other.config.ts',
  'npx vitest run a.test.ts',
  'npx vitest run a.test.ts --reporter=dot',
  'npx vitest run b.test.ts',
  'npm test',
  'npm run test:e2e',
  'npx playwright test',
  'npx tsc --noEmit',
  'npx tsc -b',
  'npx tsc -p tsconfig.a.json',
  'npm run typecheck',
  'npx eslint . --max-warnings 0',
  'npx eslint . --max-warnings 9',
  'go test ./...',
  'go test .',
  'mvn test',
  'mvn verify',
  'make test',
].flatMap((command) => plannedChecks(command));
const FOLDERS = [
  '/repo/app',
  '/repo/app/packages/a',
  '/repo/app/packages/a/src',
  '/repo/app/.worktrees/x',
  '/elsewhere',
  null,
  undefined,
];

const SCOPES = ['full', 'partial', 'unknown'] as const;

/** Runs as a session brings them: few checks in few places, so that they meet. */
function runsOf(next: (below: number) => number) {
  const pick = <T>(from: readonly T[]) => from[next(from.length)] as T;
  const checks = Array.from({ length: 2 + next(5) }, () => pick(CHECKS));
  const folders = Array.from({ length: 1 + next(3) }, () => pick(FOLDERS));
  const checked = () => {
    const [{ scope, check, ...known }, folder] = [pick(checks), pick(folders)];
    // What a script ran can be read in its output, and that is not the same each time.
    const { method } = next(12) === 0 ? pick(checks) : known;
    const { runner } = next(12) === 0 ? pick(checks) : known;
    const words = { method, runner, scope: next(15) === 0 ? pick(SCOPES) : scope };
    const joined = next(9) === 0 ? { check: `${check} + ${pick(checks).check}` } : { check };
    return { ...words, ...joined, ...(folder === undefined ? {} : { folder }) };
  };
  // An old record names no check, only the whole command.
  const command = () =>
    next(12) === 0
      ? { command: pick(checks).check, check: undefined }
      : { command: `command ${next(3)}` };
  let count = 0;
  let moment = 0;
  /** `back`: it is read late and belongs before others. */
  return (back = 0): Verification => {
    count += 1;
    moment += next(3);
    const outcome = pick(['pass', 'pass', 'fail', 'fail', 'fail', 'partial', 'unknown']);
    const others = Array.from(
      { length: outcome === 'fail' ? Math.max(0, next(6) - 3) : 0 },
      checked,
    );
    return {
      id: `r${count}`,
      ...checked(),
      outcome,
      ...command(),
      at: new Date(Date.UTC(2026, 7, 16) + Math.max(0, moment - back) * 1000).toISOString(),
      seq: next(2),
      ...(next(2) ? { place: next(3) } : {}),
      ...(others.length > 0 ? { others } : {}),
    } as Verification;
  };
}

const named = (runs: readonly JudgedRun[]) =>
  (runs as Verification[]).map(({ id }) => id).join(' ');

/** Each failure that was recorded, with the event that answered it. */
const answersOf = (told: readonly Told[]) =>
  told.map(({ id, answeredBy }) => `${id}:${answeredBy ?? 'waits'}`).join(' ');
const toldIn = ({ issues }: RunState): Told[] =>
  issues.map(({ id, resolvedSeq }) => ({
    id: id.replace('verification:', ''),
    ...(resolvedSeq === undefined ? {} : { answeredBy: resolvedSeq }),
  }));

describe('open failures, kept from run to run', () => {
  it('and what answers them are as comparing all runs with all others says, after every step of 2,000 sessions', () => {
    const different: string[] = [];
    let open = 0;
    let answered = 0;
    for (let seed = 1; seed <= 2_000; seed += 1) {
      const next = numbers(seed);
      const made = runsOf(next);
      let state = newState();
      let seq = 0;
      const told: Told[] = [];
      const away: Verification[] = [];
      const read = (run: Verification) => {
        seq += 1;
        record(state, run, seq);
        plain.record(told, state.verifications, run, seq);
      };
      const takeOut = () => {
        const [run] = state.verifications.slice(-1 - next(4));
        state.verifications = state.verifications.filter((one) => one !== run);
        return run;
      };
      const steps = [
        () => read(made()),
        () => read(made()),
        () => [made(), made()].forEach(read),
        () => read(made(1 + next(20))),
        // A better record of the same run: another result, another moment, now and then other words.
        () => {
          const [run, better] = [takeOut(), made(next(4))];
          if (run) read({ ...(next(3) ? run : better), id: run.id, outcome: better.outcome });
        },
        () => away.push(...[takeOut()].filter((run) => run !== undefined)),
        // One that did not count when it was read takes its place among the others. Nobody records it now.
        () => {
          const at = Math.max(0, state.verifications.length - next(4));
          const run = (next(2) ? away.pop() : undefined) ?? made(next(4));
          state.verifications = state.verifications.toSpliced(at, 0, run);
        },
        // The daemon starts again, and the session is read from the store.
        () => {
          state = reviveState(JSON.parse(JSON.stringify(state)));
        },
      ];
      for (let step = 5 + next(20); step > 0; step -= 1) {
        steps[next(steps.length)]?.();
        // Several steps can come before somebody asks.
        if (next(4) === 0) continue;
        const runs = state.verifications;
        const lists = [plain.openFailures(runs), sessionFailures(state), openFailures(runs)];
        const [right, kept, list] = lists.map(named);
        const [rightAnswers, answers] = [told, toldIn(state)].map(answersOf);
        open += right === '' ? 0 : 1;
        if (right === kept && right === list && rightAnswers === answers) continue;
        different.push(`session ${seed}: ${right} | kept ${kept} | list ${list}`);
        different.push(`its answers: ${rightAnswers} | kept ${answers}`);
        break;
      }
      answered += told.filter(({ answeredBy }) => answeredBy !== undefined).length;
    }
    expect(different).toEqual([]);
    // They say something only when many failures stay open and many are answered.
    expect(open).toBeGreaterThan(8_000);
    expect(answered).toBeGreaterThan(2_000);
  }, 120_000);

  it('and the runs that may have failed are as a judgment made afresh says, after every step of 500 sessions', () => {
    const different: string[] = [];
    let doubted = 0;
    for (let seed = 1; seed <= 500; seed += 1) {
      const next = numbers(seed);
      const some = runsOf(next);
      const b = new EventBuilder('claude-code:t', '2026-08-15T00:00:00.000Z');
      const state = newState();
      for (const file of ['a.ts', 'packages/a/src/b.ts'])
        for (const event of b.edit(file, `/repo/app/${file}`, 2, 1)) applyEvent(state, event);
      /** Of many failures nobody knows which step of the command it was. */
      const made = (back?: number): Verification => {
        const run = some(back);
        const isUnclear = run.outcome === 'fail' && next(3) > 0;
        const caveats = isUnclear ? ['failure-not-attributed'] : [];
        return { ...run, seq: 10 + run.seq, caveats, ...(isUnclear ? { outcome: 'unknown' } : {}) };
      };
      const steps = [
        () => state.verifications.push(made()),
        () => state.verifications.push(made(), made(next(9))),
        // A better record of the last run, or one that says that there was none.
        () => {
          const run = state.verifications.at(-1 - next(3));
          const better = next(3) ? [made(next(4))] : [];
          state.verifications = state.verifications.filter((one) => one !== run).concat(better);
        },
      ];
      for (let step = 5 + next(15); step > 0; step -= 1) {
        steps[next(steps.length)]?.();
        if (next(4) === 0) continue;
        const [kept, right] = [state, structuredClone(state)].map((one) => {
          const { doubted: unclear, covered } = judgeSession(one);
          return [unclear, covered].map((of) => [...of].map(([path, { id }]) => `${path} ${id}`));
        });
        doubted += right?.[0]?.length ?? 0;
        if (JSON.stringify(kept) === JSON.stringify(right)) continue;
        different.push(`session ${seed}: ${JSON.stringify(right)} | kept ${JSON.stringify(kept)}`);
        break;
      }
    }
    expect(different).toEqual([]);
    expect(doubted).toBeGreaterThan(500);
  });

  it('are the same list until one of them changes, because files are held against that list', () => {
    const state = newState();
    const made = runsOf(numbers(3));
    const run = (words: Partial<Verification>) => {
      state.verifications.push({ ...made(), others: undefined, folder: '/repo/app', ...words });
      return sessionFailures(state);
    };
    const tests = {
      check: 'npx vitest run',
      method: 'test',
      scope: 'full',
      runner: 'vitest',
    } as const;
    const types = { check: 'npx tsc', method: 'typecheck', scope: 'full', runner: 'tsc' } as const;
    const open = run({ ...tests, outcome: 'fail' });
    expect(open).toHaveLength(1);
    expect(run({ ...types, outcome: 'pass' })).toBe(open);
    expect(run({ ...tests, outcome: 'unknown' })).toBe(open);
    expect(run({ ...tests, outcome: 'fail', at: '2026-08-15T00:00:00.000Z' })).toBe(open);
    const more = run({ ...types, outcome: 'fail' });
    expect(more).toHaveLength(2);
    expect(open).toHaveLength(1);
  });

  it('do not take a run that has only its command for the check of the same words', () => {
    const state = newState();
    const [a, b] = ['vitest run src/a.test.ts', 'vitest run src/b.test.ts'];
    const words = [
      { check: 'vitest run + npm test' },
      { check: `npm test + ${a}` },
      { check: b },
      { check: undefined, command: `npm test + ${a}` },
      { check: `${a} + ${b}` },
    ];
    const made = runsOf(numbers(3));
    const same = { method: 'test', runner: 'vitest', scope: 'full', folder: '/repo/app' } as const;
    for (const [n, one] of words.entries()) {
      // The last two end at the same moment, and the first of them counts as the newer one.
      const when = { at: `2026-08-16T00:00:0${Math.min(n, 3)}.000Z`, seq: 0, place: 0 };
      const run = {
        ...made(),
        ...same,
        ...when,
        outcome: 'fail',
        others: undefined,
        ...one,
      } as const;
      state.verifications.push(run);
      sessionFailures(state);
    }
    state.verifications = state.verifications.filter(({ check }) => check !== undefined);
    expect(named(sessionFailures(state))).toBe(named(plain.openFailures(state.verifications)));
  });
});

it('the newest run is that of the latest moment, however late or how often it was recorded', () => {
  const state = newState();
  const made = runsOf(numbers(5));
  const record = (id: string, second: number, outcome: Verification['outcome']) => {
    const at = `2026-08-16T00:00:${second}.000Z`;
    state.verifications.push({ ...made(), id, at, outcome, scope: 'partial' });
  };
  const newest = () => {
    const { unseen, subsetPass } = judgeSession(state);
    return [unseen?.id, subsetPass?.id];
  };
  record('first', 15, 'pass');
  record('last', 30, 'unknown');
  record('late', 20, 'unknown');
  record('earlier', 10, 'pass');
  expect(newest()).toEqual(['last', 'first']);
  state.verifications = state.verifications.filter(({ id }) => id !== 'last');
  expect(newest()).toEqual(['late', 'first']);
  record('last', 30, 'pass');
  expect(newest()).toEqual([undefined, 'last']);
});

describe('the failures in the state', () => {
  function newSession() {
    const b = new EventBuilder('claude-code:t');
    let state = newState();
    return {
      b,
      read(events: readonly StoredEvent[]) {
        for (const event of events) applyEvent(state, event);
        return events.at(-1)?.seq;
      },
      run: (id: string, command: string, exitCode: number) =>
        b.command(id, command, '', { exitCode }),
      restart() {
        state = reviveState(JSON.parse(JSON.stringify(state)));
      },
      /** The number of the event that answered each of them. */
      answeredAt: () =>
        Object.fromEntries(toldIn(state).map(({ id, answeredBy }) => [id, answeredBy])),
    };
  }

  it('name the pass that answered them, also when it was read before them or after a restart', () => {
    const { read, run, restart, answeredAt } = newSession();
    read(run('tests', 'npx vitest run', 1));
    read(run('again', 'npx vitest run', 1));
    // Either of the two may be the one that failed.
    read(run('both', 'npm run lint && npx vitest run', 1));
    read(run('types', 'npx tsc -b', 0));
    const open = { tests: undefined, again: undefined, both: undefined };
    expect(answeredAt()).toEqual(open);

    restart();
    read(run('lint', 'npm run lint', 0));
    expect(answeredAt()).toEqual(open);
    const passed = read(run('repaired', 'npx vitest run', 0));
    const answered = { tests: passed, again: passed, both: passed };
    expect(answeredAt()).toEqual(answered);

    // It ended before the pass and is read after it.
    const [called, done] = run('late', 'npx vitest run', 1);
    const seen = read([
      called as StoredEvent,
      { ...done, ts: '2026-08-16T10:30:12.000Z' } as StoredEvent,
    ]);
    expect(answeredAt()).toEqual({ ...answered, late: seen });
  });

  it('wait when the pass came before them, or was only of the part that one of them ran', () => {
    const { read, run, answeredAt } = newSession();
    const failures = [run('first', 'npx vitest run', 1), run('second', 'npx vitest run', 1)];
    for (const events of failures) read(events);
    // It ended when the second one began, and is read after both.
    const [called, done] = run('between', 'npx vitest run', 0);
    const ts = failures[1]?.[0]?.ts;
    const seen = read([called, { ...done, ts }] as StoredEvent[]);
    expect(answeredAt()).toEqual({ first: seen, second: undefined });

    read(run('part', 'npx vitest run src/a.test.ts', 1));
    read(run('all', 'npx vitest run', 1));
    const repaired = read(run('part again', 'npx vitest run src/a.test.ts', 0));
    const open = { second: undefined, all: undefined };
    expect(answeredAt()).toEqual({ first: seen, part: repaired, ...open });
  });

  it('are answered by no other check after a pass of theirs came back to its place', () => {
    const state = newState();
    const made = runsOf(numbers(3));
    const run = (id: string, check: string, outcome: string, second: number) => {
      const [{ method, runner, scope } = {}] = plannedChecks(check);
      const at = `2026-08-16T00:00:${second}.000Z`;
      const words = { method, runner, scope, check, folder: '/repo/app', others: undefined };
      return { ...made(), ...words, id, outcome, at } as Verification;
    };
    record(state, run('tests', 'npx vitest run', 'fail', 10), 1);
    record(state, run('types', 'npx tsc -b', 'pass', 30), 2);
    const [tests, types] = state.verifications as [Verification, Verification];
    state.verifications = [tests, run('passed', 'npx vitest run', 'pass', 20), types];
    expect(sessionFailures(state)).toEqual([]);
    // The better record of the failure says that it ended after that pass.
    state.verifications = state.verifications.filter((one) => one !== tests);
    record(state, run('tests', 'npx vitest run', 'fail', 40), 3);
    record(state, run('types again', 'npx tsc -b', 'pass', 50), 4);
    expect(named(sessionFailures(state))).toBe('tests');
    expect(answersOf(toldIn(state))).toBe('tests:waits tests:waits');
    record(state, run('tests again', 'npx vitest run', 'pass', 55), 5);
    expect(answersOf(toldIn(state))).toBe('tests:5 tests:5');
  });

  describe('are answered by a pass only when it ran all that failed', () => {
    const vitest = (passed: number, failed = 0) =>
      `      Tests  ${failed > 0 ? `${failed} failed | ` : ''}${passed} passed (${passed + failed})`;
    const TYPES = 'src/pay.ts(3,7): error TS2322: Type A is not B.';
    const RUFF = 'src/pay.py:3:8: F401 `os` imported but unused\nFound 1 error.';
    const GOOD = ['npx vitest run', 0, vitest(20)] as const;
    const TESTS = './scripts/test.sh';
    type Run = readonly [command: string, exitCode: number, output: string];
    it.each<[string, readonly Run[], string]>([
      ['a script with nothing but its tests', [[TESTS, 1, vitest(17, 3)], GOOD], 'c0:answered'],
      [
        'a script in which the types failed as well',
        [[TESTS, 1, `${TYPES}\n${vitest(17, 3)}`], GOOD],
        'c0:open',
      ],
      [
        'a script in which other tests failed as well',
        [[TESTS, 1, `${vitest(17, 3)}\n  4 failed\n  31 passed (3.1s)`], GOOD],
        'c0:open',
      ],
      ...[`${TESTS} e2e`, `${TESTS} --slow`, `E2E=1 ${TESTS}`, 'bash scripts/test.sh e2e'].map(
        (command): [string, readonly Run[], string] => [
          command,
          [[command, 1, vitest(17, 3)], GOOD],
          'c0:open',
        ],
      ),
      [
        'a script of the package that checks the types too',
        [['npm test', 1, `${TYPES}\n${vitest(17, 3)}`], GOOD],
        'c0:open',
      ],
      // Jest shows such an error of a test file itself.
      [
        'tests that Jest could not compile',
        [
          [
            'npm test',
            1,
            `FAIL src/a.test.ts\n    ${TYPES}\nTests:  3 failed, 17 passed, 20 total`,
          ],
          ['npx jest', 0, 'Tests:       20 passed, 20 total'],
        ],
        'c0:answered',
      ],
      [
        'one of two runs of a script, with the result of one of them',
        [['npm test && npx tsc --noEmit && npm test', 1, vitest(8, 1)], GOOD],
        'c0#2:answered',
      ],
      [
        'one of two scripts, with the result of one of them',
        [['npm test && npm run test:e2e', 1, vitest(8, 1)], GOOD],
        'c0:open',
      ],
      [
        'make -k with a linter and tests',
        [
          ['make -k check', 2, `${RUFF}\n3 failed, 17 passed in 0.12s`],
          ['pytest -q', 0, '20 passed in 0.12s'],
        ],
        'c0:open',
      ],
      [
        'one that passed its tests and broke, and then one with failed tests',
        [[TESTS, 2, vitest(20)], [TESTS, 1, vitest(17, 3)], GOOD],
        'c0:open c1:answered',
      ],
      [
        'the tests of gradle, and a build without them',
        [
          ['./gradlew test', 1, '20 tests completed, 3 failed\nBUILD FAILED in 3s'],
          ['./gradlew build -x test', 0, 'BUILD SUCCESSFUL in 3s'],
          ['./gradlew assemble', 0, 'BUILD SUCCESSFUL in 3s'],
        ],
        'c0:open',
      ],
      [
        'the whole project, and a package of it',
        [
          ['npx vitest run', 1, vitest(17, 3)],
          ['npx vitest run -r packages/a', 0, vitest(12)],
          ['npx vitest run --root web', 0, vitest(12)],
        ],
        'c0:open',
      ],
    ])('%s', (_, runs, told) => {
      const { b, read, answeredAt } = newSession();
      for (const [i, [command, exitCode, output]] of runs.entries())
        read(b.command(`c${i}`, command, output, { exitCode }));
      const all = Object.entries(answeredAt());
      expect(all.map(([id, by]) => `${id}:${by ? 'answered' : 'open'}`).join(' ')).toBe(told);
    });
  });

  it('wait for nothing more when a better record of the command no longer names them', () => {
    const { b, read, run, answeredAt } = newSession();
    const command = 'npx vitest run && npx tsc -b';
    const output = 'Tests  12 passed (12)\nsrc/a.ts(3,1): error TS2322: Type A is not B.\n';
    read(b.command('both', command, output, { observation: 'inferred-failure', isError: true }));
    expect(answeredAt()).toEqual({ 'both#2': undefined });
    // Without the output either step may be the one that failed, and that is one row.
    read(run('both', command, 1).slice(1));
    expect(answeredAt()).toEqual({ both: undefined, 'both#2': undefined });
    const next = read(run('lint', 'npm run lint', 0));
    expect(answeredAt()).toEqual({ both: undefined, 'both#2': next });
  });
});

/** A command and whether it fails. One that fails and holds several checks does not say which of them. */
type Step = readonly [command: string, fails: boolean];

const SESSIONS: Record<string, (n: number) => Step> = {
  'a day of work, a few whole checks and many of single files and packages'(n) {
    const next = numbers(n);
    const file = `src/f${next(20)}.test.ts`;
    const commands = [
      `npx vitest run ${file}`,
      `npx vitest run ${file} --reporter=dot`,
      `npx eslint ${file}`,
      `cd packages/p${next(5)} && npx vitest run`,
      `cd packages/p${next(5)} && npx tsc --noEmit`,
      `npm run test:s${next(5)}`,
      'npx vitest run',
      'npx tsc -b',
    ];
    return [commands[next(commands.length)] ?? '', next(3) === 0];
  },
  'files that fail one after the other, while the types pass each time': (n) =>
    n % 2 ? [`npx vitest run src/f${n}.test.ts`, true] : ['npx tsc -b', false],
  'files that fail one after the other, each repaired some runs later': (n) =>
    n % 2
      ? [`npx vitest run src/f${n}.test.ts`, true]
      : [`npx vitest run src/f${n - 9}.test.ts`, false],
  'one check that never passes, beside one that always does': (n) =>
    n % 2 ? ['npm run test:e2e', true] : ['npx tsc -b', false],
  'the same line of three checks that fails each time, while two of them pass alone': (n) =>
    n % 2
      ? ['npm run lint && npm run typecheck && npm test', true]
      : [n % 4 ? 'npm run lint' : 'npm run typecheck', false],
  'a line for each file that fails each time, while half of it passes alone': (n) =>
    n % 2 ? [`npx tsc -b && npx vitest run src/f${n}.test.ts`, true] : ['npx tsc -b', false],
};

/** Four times as many still name fewer checks than sameCheck.ts keeps read, so both are read alike. */
const RUNS = 500;
/** Twice the runs may take 2.5 times as long, and twice again the same. A square would take 16 times. */
const LIMIT = 2.5 * 2.5;

function runsBy(step: (n: number) => Step, length: number): Verification[] {
  return Array.from({ length }, (_, n) => {
    const [command, fails] = step(n);
    const [check, ...others] = plannedChecks(command, '/repo/app');
    const at = new Date(Date.UTC(2026, 7, 16) + n * 1000).toISOString();
    const told = { id: `r${n}`, callId: `r${n}`, command, at, seq: n, caveats: [] };
    const which = fails && others.length > 0 ? { others } : {};
    const outcome = fails ? 'fail' : 'pass';
    return { ...check, ...told, ...which, outcome } as unknown as Verification;
  });
}

/** Processor time of recording runs one by one: other programs have no part in it. */
function costOf(runs: readonly Verification[]): number {
  const state = newState();
  const from = process.cpuUsage();
  for (const run of runs) {
    record(state, run, run.seq);
    sessionFailures(state);
  }
  const { user, system } = process.cpuUsage(from);
  return user + system;
}

/** What the program holds, without what nobody needs any more. */
function memoryInUse(): number {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  for (let round = 0; round < 4; round += 1) collect();
  return process.memoryUsage().heapUsed;
}

describe('what is known beside the runs of a session takes less memory than they do', () => {
  /** Claude Code tells each step twice, and the second record takes the place of the first. */
  function eventsOf(commandOf: (n: number) => string): string[] {
    const b = new EventBuilder('claude-code:t');
    const events = Array.from({ length: 1_000 }, (_, n) => {
      const [called, done] = b.command(`c${n}`, commandOf(n), '', { exitCode: 1 });
      const [hook, transcript] = [structuredClone(done), done] as StoredEventOf<'tool.completed'>[];
      if (!called || hook?.result.kind !== 'command') return [];
      hook.id += ':hook';
      hook.source.channel = 'hook';
      hook.result.exit = { observation: 'inferred-failure' };
      return [called, hook, transcript];
    });
    return events.flat().map((event, seq) => JSON.stringify({ ...event, seq }));
  }

  it.each<[string, (n: number) => string]>([
    ['a file', (n) => `npx vitest run src/f${n}.test.ts`],
    ['two files', (n) => `npx vitest run a${n}.test.ts && npx vitest run b${n}.test.ts`],
  ])('also when each run fails with %s of its own and nothing ever passes', (_, commandOf) => {
    const events = eventsOf(commandOf);
    const sessions = Array.from({ length: 4 }, () => {
      const state = newState();
      for (const event of events) {
        applyEvent(state, JSON.parse(event));
        judgeSession(state);
      }
      return state;
    });
    const runs = JSON.stringify(sessions[0]?.verifications);
    const withAll = memoryInUse();
    // What is known hangs on the state itself, so a copy of the state goes without it.
    for (const [n, state] of sessions.entries()) sessions[n] = { ...state };
    const without = memoryInUse();
    const copies = sessions.map(() => JSON.parse(runs) as Verification[]);
    const ofRuns = memoryInUse() - without;
    expect(copies.map(({ length }) => length)).toEqual([1_000, 1_000, 1_000, 1_000]);
    expect(withAll - without).toBeGreaterThan(0);
    expect((withAll - without) / ofRuns).toBeLessThan(1);
  });
});

/**
 * This holds what recording a run costs. A whole session costs more: for each command and each better
 * record the reducer and commandWrites.ts still go through all runs, and that is not measured here.
 */
describe('four times the runs take about four times as long', () => {
  it.each(Object.entries(SESSIONS))(
    'in %s',
    (_, step) => {
      const long = runsBy(step, 4 * RUNS);
      const short = long.slice(0, RUNS);
      const twoShort = () => costOf(short) + costOf(short);
      const ratios: number[] = [];
      const middle = () => [...ratios].sort((a, b) => a - b)[Math.floor(ratios.length / 2)] ?? 0;
      // Where all are compared with all, one round takes seconds, and the first few leave no doubt.
      const isSlow = () => ratios.length >= 5 && ratios.every((ratio) => ratio > LIMIT);
      // On a busy computer single rounds are slow, or fast by luck, so the middle one counts. The first ones
      // get faster and faster, so each reads short sessions before and after the long one.
      while (ratios.length < 45 && !isSlow() && (ratios.length < 15 || middle() > LIMIT)) {
        const before = twoShort();
        ratios.push((4 * costOf(long)) / (before + twoShort()));
      }
      expect(middle()).toBeLessThan(LIMIT);
    },
    120_000,
  );

  it('and a run that may have failed is not asked again for each run after it', () => {
    /** Every second run is a check of its own, which no pass answers. */
    const runs = (caveats: string[], outcome: Verification['outcome']) =>
      runsBy(
        (n) => (n % 2 ? [`npx vitest run src/f${n}.test.ts`, true] : ['npx tsc', false]),
        2_000,
      ).map((run) => (run.outcome === 'fail' ? { ...run, outcome, caveats } : run));
    const [failed, unclear] = [runs([], 'fail'), runs(['failure-not-attributed'], 'unknown')];
    const cost = (list: readonly Verification[]) => {
      const state = newState();
      const from = process.cpuUsage();
      for (const run of list) {
        state.verifications.push(run);
        judgeSession(state);
      }
      const { user, system } = process.cpuUsage(from);
      return user + system;
    };
    const rounds = Array.from({ length: 9 }, () => [cost(failed), cost(unclear)] as const);
    const [least, leastUnclear] = [0, 1].map((at) =>
      Math.min(...rounds.map((one) => one[at] ?? 0)),
    );
    // Each pass is held against them, and that takes about eleven times as long. Asking for each run
    // which of them are answered took about fifty times as long.
    expect((leastUnclear ?? 0) / (least ?? 1)).toBeLessThan(25);
  }, 60_000);
});
