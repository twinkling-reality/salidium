import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { holdToCeilings } from '../ceilings.ts';
import { KNOWN_FAULTS, knownFaultOf } from './knownFaults.ts';
import { everyForm, makeCommands, misleading } from './shellCommands.ts';
import { Machine, type Way } from './shellRuns.ts';
import { type Finding, judge } from './shellTruth.ts';

/*
 * `ceilings.json` has how many of the commands here show each fault that is known. A repair lowers it:
 *
 *   LOWER=1 npx vitest run packages/core/src/testing/shell
 */

/** Commands whose record leaves no doubt, or a doubt that Salidium has to name. */
const OBVIOUS = [
  'npm test',
  'npx vitest run',
  'npx tsc --noEmit',
  'npx vitest run 2>&1 | tail -4',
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

// The shells of a Mac: what they do with `set -e` and `return` belongs to what is known below.
describe.skipIf(process.platform !== 'darwin')(
  'what Salidium says about commands that ran',
  { timeout: 180_000 },
  () => {
    let machine: Machine;
    beforeAll(() => {
      machine = new Machine();
    });
    afterAll(() => machine.close());
    const findingsOf = (command: string, way: Way) => {
      const { runs, complete } = machine.explore(command, way, 8);
      return judge(command, runs, complete).findings;
    };
    const tell = (command: string, { group, about, what, says, run }: Finding) =>
      `${group}: ${about} ${what} ${says}, exit ${run.exit} of ${JSON.stringify(command)} (${run.calls.map(({ text, ending }) => `${text}: ${ending}`).join(', ')})`;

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

    it('finds nothing wrong where the record leaves no doubt', () => {
      const found = OBVIOUS.flatMap((command) =>
        findingsOf(command, 'claude in zsh').map((finding) => tell(command, finding)),
      );
      expect(found).toEqual([]);
    });

    it('says nothing false that is new, and nothing more often than it did', () => {
      const others = [...everyForm(), ...makeCommands(1, 60), ...misleading()];
      const list: Array<readonly [string, Way]> = [
        ...KNOWN_FAULTS.map(({ command, way }) => [command, way ?? 'claude in zsh'] as const),
        ...others.map(
          (command, index) => [command, index % 2 ? 'codex in bash' : 'claude in zsh'] as const,
        ),
      ];
      /** The commands that show a fault, by its name, or by what is said when it has none. */
      const shown = new Map<string, Set<string>>();
      for (const [command, way] of list)
        for (const finding of findingsOf(command, way)) {
          if (finding.group === 'lucky') continue;
          const fault = knownFaultOf(command, finding);
          const name = fault ? `${fault.group}: ${fault.name}` : tell(command, finding);
          shown.set(name, (shown.get(name) ?? new Set()).add(command));
        }
      const counts = new Map([...shown].map(([name, commands]) => [name, commands.size]));
      const { above, below } = holdToCeilings(new URL('./ceilings.json', import.meta.url), counts);
      const news = above.map((name) => [name, counts.get(name), ...(shown.get(name) ?? [])]);
      expect(news, 'new or shown by more commands, with these commands').toEqual([]);
      expect(below, 'shown by fewer commands: write that down with LOWER=1').toEqual([]);
    });
  },
);
