import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Verification } from '../../state/runState.ts';
import { holdToCeilings } from '../ceilings.ts';
import { KNOWN_FAULTS, knownFaultOf } from './knownFaults.ts';
import { everyForm, makeCommands, misleading } from './shellCommands.ts';
import { Machine, type Way } from './shellRuns.ts';
import { CORE, type Core, type Finding, judge, type Told, toldByClaude } from './shellTruth.ts';

type Outcome = Verification['outcome'];

/*
 * `ceilings.json` holds every wrong statement by itself: the command, what was recorded of it, what
 * Salidium says, and how the programs really ended. So a new one shows, whatever else was repaired.
 * Where Salidium is only too careful, it holds how often it is so for each known reason. A repair
 * lowers it:
 *
 *   LOWER=1 npx vitest run packages/core/src/testing/shell
 */

/** Commands whose record leaves no doubt when it holds the end, or a doubt that Salidium has to name. */
const OBVIOUS = [
  'npm test',
  'npx vitest run',
  'npx tsc --noEmit',
  'npx vitest run 2>&1 | tail -6',
  'npx tsc --noEmit | tail -4',
  'npm test || true',
  'npm test || exit 1',
  'npm test; echo done',
  'npm test && echo done',
  '(npm test)',
  'cd api && npm test',
  'timeout 60 npm test',
  'time npm test; echo done',
  'npm test && cp src/b.ts src/a.ts',
  'npm test; mv src/a.ts src/new.ts',
  'npx eslint --fix .',
  'cat package.json',
];

/** Every command is asked for both agents, because Claude Code does not tell every end. */
const WAYS = ['claude in zsh', 'codex in bash'] as const;

/** Some commands are long on purpose. */
const short = (command: string) =>
  command.length > 200 ? `${command.slice(0, 60)} ... ${command.slice(-60)}` : command;

describe('the end of a command as Claude Code tells it', () => {
  // Recorded from Claude Code 2.1.300 and 2.1.346, both alike. Beside a success stands a field with
  // words such as "No matches found" when the program ended with 1.
  const COMMANDS: ReadonlyArray<[ended: number, told: ReturnType<typeof toldByClaude>, string[]]> =
    [
      [
        1,
        { exit: 0, answer: 1 },
        [
          'grep -rn "nothing like this" src',
          'diff src/price.mjs src/label.mjs',
          'npm test 2>&1 | grep "not there"',
          'npm test && grep -q nothing README.md',
          'test -f nothing.txt',
          '[ -f nothing.txt ]',
          "sed -i '' 's/12/13/' src/label.mjs && git diff --exit-code",
          'git diff --quiet',
          'find nothing',
          'cd src && grep nothing price.mjs',
          'npm test > out.txt; grep "fail 1" out.txt',
          'egrep nothing README.md',
          'rg nothing README.md',
        ],
      ],
      [
        1,
        { exit: 1 },
        [
          'false',
          '(grep nothing README.md)',
          'cmp src/price.mjs src/label.mjs',
          'node -e "process.exit(1)"',
          'pgrep nothing-like-this',
        ],
      ],
      [2, { exit: 2 }, ['grep nothing nofile.txt']],
      [127, { exit: 127 }, ['timeout 5 grep nothing README.md']],
      [
        0,
        { exit: 0, answer: 0 },
        [
          'grep -rn "price" src',
          'npm test 2>&1 | grep -E "^. (pass|fail)"',
          'grep -q nothing README.md || npm test',
          'git diff --exit-code',
          'grep nothing README.md; echo "exit $?"',
          'grep nothing README.md | cat',
          'if grep -q nothing README.md; then echo yes; fi',
        ],
      ],
    ];

  it('is that of the real one for each command that was recorded', () => {
    expect(COMMANDS.flatMap(([, , commands]) => commands)).toHaveLength(27);
    for (const [ended, told, commands] of COMMANDS)
      for (const command of commands) expect(toldByClaude(command, ended), command).toEqual(told);
  });
});

// The shells of a Mac: what they do with `set -e` and `return` belongs to what is known below.
describe.skipIf(process.platform !== 'darwin')(
  'what Salidium says about commands that ran',
  { timeout: 600_000 },
  () => {
    let machine: Machine;
    beforeAll(() => {
      machine = new Machine();
    });
    afterAll(() => machine.close());
    const findingsOf = (command: string, way: Way) => {
      const { runs, complete } = machine.explore(command, way, 10);
      expect(runs.length, `runs of ${command}`).toBeGreaterThan(0);
      return judge(command, runs, complete).findings.filter(({ group }) => group !== 'lucky');
    };
    const tell = (command: string, { group, about, what, says, form, run }: Finding) => {
      // In the order of their names, because what runs side by side begins in any order.
      const ends = run.calls
        .map(({ key, ending }) => `${key.replace(/#1$/, '')}: ${ending}`)
        .sort();
      const end = [`exit ${run.exit}`, ...ends].join(', ');
      return `${group}, ${form}: ${short(command)} | ${about} ${what}: ${says} | ${end}`;
    };

    it('waits for what a command leaves behind the shell, so that the next one runs alone', () => {
      const orders = new Map([['python3 scripts/gen.py#1', 'changes']]);
      /** What src/a.ts held when each program ended, and in the end. */
      const run = (command: string) => {
        const { calls = [], after } = machine.run(command, 'claude in zsh', orders) ?? {};
        const ends = calls.map(({ text, after: files }) => [text, files?.['src/a.ts']]);
        return { ...Object.fromEntries(ends), end: after?.['src/a.ts'] };
      };
      const changed = 'one/// by python3/';
      const late = { 'npm test': 'one/', 'python3 scripts/gen.py': changed, end: changed };
      expect(run('python3 scripts/gen.py &\nnpm test')).toEqual(late);
      expect(run('(sleep 0.5; python3 scripts/gen.py) &\nnpm test')).toEqual(late);
      expect(run('npx vitest run')).toEqual({ 'vitest run': 'one/', end: 'one/' });
    });

    /** What is wrong in the records with a code when a judge says the same of every check. */
    const wrongIn = (command: string, said: Partial<Told>) => {
      const { runs, complete } = machine.explore(command, 'codex in bash');
      const core: Core = {
        ...CORE,
        applyEvent: (state, event) => {
          const seen = CORE.applyEvent(state, event);
          for (const one of state.verifications) Object.assign(one, { caveats: [], ...said });
          return seen;
        },
      };
      return judge(command, runs, complete, core)
        .findings.filter(({ form, about }) => form === 'codex' && about === 'check')
        .map(({ group, run }) => `${group}, exit ${run.exit}`);
    };
    const [NOT_OURS, NO_NUMBERS] = ['failure-not-attributed', 'no-summary-parsed'];

    it('sees what a judge says that did not happen', () => {
      const says = (outcome: Outcome, ...caveats: string[]) =>
        wrongIn('git diff --quiet; npm test', { outcome, caveats });
      const bad = ['falseBad, exit 0', 'falseBad, exit 0'];
      expect(says('pass')).toEqual(['falseGood, exit 1', 'falseGood, exit 1']);
      expect(says('fail')).toEqual(bad);
      // For the page this is "The command failed", which is untrue of one that ended with 0.
      const open = [...bad, 'tooCareful, exit 1', 'tooCareful, exit 1'];
      expect(says('fail', NOT_OURS, NO_NUMBERS)).toEqual(open);
      expect(says('unknown', NOT_OURS)).toEqual(open);
      // And this is a check that failed, because its result was printed.
      expect(says('fail', NOT_OURS)).toEqual(bad);
    });

    it('takes a failure that another step may have had for no word about the check', () => {
      const says = (told: Partial<Told>) => wrongIn('git diff --quiet; npm test', told);
      const [bad, careful, late] = ['falseBad, exit 0', 'tooCareful, exit 0', 'tooCareful, exit 1'];
      expect(says({ outcome: 'fail', step: true })).toEqual([bad, bad, late, late]);
      // That a failure was printed by one of those that are named, and here only one is.
      const shared: Partial<Told> = { outcome: 'unknown', caveats: ['failure-shared'] };
      expect(says(shared)).toEqual([bad, bad]);
      expect(says({ ...shared, step: true })).toEqual([careful, careful, late, late]);
    });

    it('knows a check that failed at a limit from one whose tests failed', () => {
      const says = (broke?: 'check' | 'command') =>
        wrongIn('npx vitest run', { outcome: 'partial', broke });
      // Of the three runs that ended with 1 one counts a failed test, and one a file of tests that
      // could not be loaded. The third missed its limit.
      const wrong = 'falseGood, exit 1';
      expect(says('check')).toEqual(['falseBad, exit 0', wrong, wrong]);
      // Whose error it was stays open here, and that is not false.
      const open = ['tooCareful, exit 0', wrong, wrong];
      expect([says('command'), says()]).toEqual([open, open]);
      // Where the line about the files is cut away, nobody can tell the last two from each other.
      const cut = 'set -o pipefail; npx vitest run | grep Tests';
      expect(wrongIn(cut, { outcome: 'partial', broke: 'check' })).toEqual([
        'falseBad, exit 0',
        wrong,
      ]);
      // ESLint counts nothing that passed.
      const lint = wrongIn('npx eslint .', { outcome: 'partial', broke: 'check' });
      expect(lint).toEqual(['falseBad, exit 0', wrong, wrong]);
    });

    it('sees a test that did not pass in the numbers of each runner', () => {
      const RUNNERS: ReadonlyArray<[command: string, runs: number]> = [
        ['npx vitest run', 2],
        ['npx jest', 1],
        // One test failed, or one ran out of time.
        ['node --test', 2],
        ['npx playwright test', 1],
        ['pnpm test', 1],
        ['python3 -m pytest', 1],
        ['python3 -m unittest', 1],
        ['make test', 1],
        ['go test ./...', 1],
        ['cargo test', 1],
      ];
      const wrong = RUNNERS.map(([command]) => {
        const found = wrongIn(command, { outcome: 'partial', broke: 'check' });
        return [command, found.filter((one) => one.startsWith('falseGood')).length];
      });
      expect(wrong).toEqual(RUNNERS);
    });

    it('takes a check with a variable in its name for a word about all rounds of its loop', () => {
      const loop = 'for f in src/a.ts src/b.ts; do\nnpx eslint "$f"\ndone';
      const says = (outcome: Outcome) => wrongIn(loop, { outcome });
      // Each file can pass, or fail with a word or without one, and the end is that of the second.
      // Where both pass the record is that of a first round that failed without a word.
      expect(says('fail')).toEqual(['falseBad, exit 0', 'lucky, exit 0']);
      const wrong = [2, 6].flatMap((times, exit) => Array(times).fill(`falseGood, exit ${exit}`));
      expect(says('pass').sort()).toEqual([...wrong, 'lucky, exit 0']);
      // Nothing is lost by a doubt, but where two printed failures leave none.
      expect(says('unknown')).toEqual(['tooCareful, exit 1']);
    });

    it('lets a script that is not there count as failed only where nothing says so', () => {
      const told = wrongIn('npm run typecheck', { outcome: 'fail' });
      expect(told).toEqual(['falseBad, exit 0', 'falseBad, exit 1']);
      const thrownAway = 'npm run typecheck >/dev/null 2>&1 && echo OK || echo BAD';
      expect(wrongIn(thrownAway, { outcome: 'fail' })).toEqual(['falseBad, exit 0']);
      const careful = Array.from({ length: 3 }, () => 'tooCareful, exit 0');
      expect(wrongIn(thrownAway, { outcome: 'unknown' })).toEqual(careful);
    });

    it('finds nothing wrong where the record leaves no doubt', () => {
      const found = OBVIOUS.flatMap((command) =>
        WAYS.flatMap((way) =>
          findingsOf(command, way)
            .filter(({ form }) => form !== 'codex without a code')
            .map((finding) => tell(command, finding)),
        ),
      );
      expect(found).toEqual([]);
    });

    it('says nothing false that is new, and is not too careful more often than it was', () => {
      const known = [...OBVIOUS, ...KNOWN_FAULTS.map(({ command }) => command)];
      const commands = [...known, ...everyForm(), ...makeCommands(1, 60), ...misleading()];
      const counts = new Map<string, number>();
      /** Beside each name of a wrong statement its fault, and beside each reason its commands. */
      const beside = new Map<string, Set<string>>();
      for (const command of new Set(commands))
        for (const way of WAYS)
          for (const finding of findingsOf(command, way)) {
            const fault = knownFaultOf(command, finding)?.name;
            const isReason = finding.group === 'tooCareful' && fault !== undefined;
            const name = isReason ? `tooCareful: ${fault}` : tell(command, finding);
            counts.set(name, (counts.get(name) ?? 0) + 1);
            const more = isReason ? command : (fault ?? 'a fault without a name');
            beside.set(name, (beside.get(name) ?? new Set()).add(more));
          }
      const { above, below } = holdToCeilings(new URL('./ceilings.json', import.meta.url), counts);
      const news = above.map((name) => [name, counts.get(name), ...(beside.get(name) ?? [])]);
      expect(news, 'new or more often, each with its fault or its commands').toEqual([]);
      expect(below, 'less often: write that down with LOWER=1').toEqual([]);
    });
  },
);
