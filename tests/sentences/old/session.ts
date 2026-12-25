import { EventBuilder } from '../../../packages/core/src/testing/eventBuilders.ts';
import type { CommandChanges, StoredEvent } from '../../../packages/protocol/src/index.ts';

/*
 * Small made-up sessions. A session is a list of plain steps, so that a false sentence can be
 * shrunk by leaving steps out, and `events` turns the steps into what an adapter would record.
 */

export const CWD = '/work/shop';

export const FILES = {
  pay: `${CWD}/src/pay.ts`,
  cart: `${CWD}/src/cart.ts`,
  rate: `${CWD}/packages/a/rate.ts`,
  ship: `${CWD}/packages/b/ship.ts`,
  test: `${CWD}/src/pay.test.ts`,
  fresh: `${CWD}/src/fresh.ts`,
  readme: `${CWD}/README.md`,
  guide: `${CWD}/docs/guide.txt`,
  lib: '/work/other/lib.ts',
  notes: '/tmp/notes.py',
} as const;
export type FileName = keyof typeof FILES;
/** A file that no record names, for a command that changed one unseen. */
export const UNSEEN = `${CWD}/src/unseen.ts`;

export type Kind = 'test' | 'typecheck' | 'lint' | 'build';
export interface Check {
  command: string;
  kind: Kind;
  /** `unknown`: a script of the project ran it. */
  scope: 'full' | 'part' | 'unknown';
  folder: string;
  /** It may look at more or at other files than its kind does otherwise. */
  special?: true;
}
const check = (
  command: string,
  kind: Kind,
  folder = '',
  scope: Check['scope'] = 'full',
  special?: true,
): Check => ({ command, kind, scope, folder: folder ? `${CWD}/${folder}` : CWD, special });
export const CHECKS = {
  test: check('npx vitest run', 'test'),
  testA: check('cd packages/a && npx vitest run', 'test', 'packages/a'),
  testB: check('cd packages/b && npx vitest run', 'test', 'packages/b'),
  part: check('npx vitest run src/cart.test.ts', 'test', '', 'part'),
  types: check('npx tsc --noEmit', 'typecheck'),
  strict: check('npx tsc --noEmit --strict', 'typecheck', '', 'full', true),
  typesTools: check('npx tsc --noEmit -p tools', 'typecheck', 'tools', 'full', true),
  lint: check('npx eslint .', 'lint'),
  build: check('npm run build', 'build'),
  script: check('sh scripts/check.sh', 'test', '', 'unknown', true),
} satisfies Record<string, Check>;
export type CheckName = keyof typeof CHECKS;

/**
 * How a check ended. The hidden ones throw their output away, so no record shows the result.
 * `odd` printed that everything passed and ended with an error, `empty` found no tests, `absent`
 * did not start.
 */
export type End = 'pass' | 'fail' | 'hiddenPass' | 'hiddenFail' | 'odd' | 'empty' | 'absent';

export type Step =
  | { do: 'edit'; file: FileName; by?: 'helper' }
  | { do: 'make'; file: FileName }
  /** `rm` of a file that this session made. */
  | { do: 'remove'; file: FileName }
  /** The words of a command name the file and no record shows the change. `hit`: it was changed. */
  | { do: 'words'; file: FileName; hit: boolean }
  /** The tool wrote down that the command changed the file. */
  | { do: 'listed'; file: FileName }
  /** As `listed`, and another session was at work in the same folder. */
  | { do: 'shared'; file: FileName }
  /** A command nobody can read. `hit`: the file that it changed. */
  | { do: 'script'; hit?: FileName | 'unseen' }
  | { do: 'check'; run: CheckName; end: End; during?: FileName; by?: 'helper' }
  | { do: 'turn' }
  | { do: 'say'; text: string };

export interface Session {
  /** The tool writes down which files a command changed, as newer versions of Claude Code do. */
  lists: boolean;
  /** Whether a command that ended well has an exit code in the record. */
  codes: boolean;
  end: 'ended' | 'idle' | 'working' | 'waiting' | 'failed';
  steps: Step[];
}

/* A session written by hand. */

export const edit = (file: FileName, by?: 'helper'): Step => ({ do: 'edit', file, by });
export const make = (file: FileName): Step => ({ do: 'make', file });
export const remove = (file: FileName): Step => ({ do: 'remove', file });
export const words = (file: FileName, hit = true): Step => ({ do: 'words', file, hit });
export const listed = (file: FileName): Step => ({ do: 'listed', file });
export const shared = (file: FileName): Step => ({ do: 'shared', file });
export const script = (hit?: FileName | 'unseen'): Step => ({ do: 'script', hit });
export const run = (
  name: CheckName,
  end: End = 'pass',
  during?: FileName,
  by?: 'helper',
): Step => ({ do: 'check', run: name, end, during, by });
export const turn: Step = { do: 'turn' };
export const say = (text: string): Step => ({ do: 'say', text });
export const session = (...steps: Step[]): Session => ({
  lists: steps.some((step) => step.do === 'listed' || step.do === 'shared'),
  codes: true,
  end: 'idle',
  steps,
});

/** Each check prints a number of tests that no other check of the session prints. */
export const testsOf = (step: number): number => 11 + step;

function output(kind: Kind, end: End, tests: number): { text: string; code: number } {
  if (end === 'hiddenPass' || end === 'hiddenFail') return { text: 'done', code: 0 };
  if (end === 'absent') return { text: 'sh: command not found', code: 127 };
  if (end === 'empty') return { text: 'No test files found, exiting with code 0', code: 0 };
  const bad = end === 'fail';
  const code = end === 'pass' ? 0 : 1;
  switch (kind) {
    case 'test':
      return {
        text: ` Test Files  1 ${bad ? 'failed' : 'passed'} (1)\n      Tests  ${bad ? `1 failed | ${tests - 1}` : tests} passed (${tests})\n`,
        code,
      };
    case 'typecheck':
      return { text: bad ? 'src/pay.ts(3,5): error TS2322: Not a number.\n' : '', code };
    case 'lint':
      return { text: bad ? '✖ 1 problem (1 error, 0 warnings)\n' : '', code };
    case 'build':
      return { text: bad ? 'error during build:\nnot resolved\n' : '✓ built in 1.20s\n', code };
  }
}

export function commandOf(step: Step & { do: 'check' }): string {
  const { command } = CHECKS[step.run];
  if (step.end === 'hiddenPass' || step.end === 'hiddenFail')
    return `${command} > /dev/null 2>&1; echo done`;
  return step.end === 'empty' ? `${command} --passWithNoTests` : command;
}

const changedFiles = (paths: string[], gone: boolean): CommandChanges => ({
  files: paths.map((path) => ({
    path,
    change: gone ? 'delete' : 'update',
    linesAdded: gone ? 0 : 4,
    linesRemoved: gone ? 5 : 2,
    applied: true,
  })),
  complete: true,
});

/** What the adapters would have recorded for a session. */
export function events(session: Session, id = 'claude-code:made-up'): StoredEvent[] {
  const b = new EventBuilder(id);
  const all: StoredEvent[] = [b.sessionStarted(CWD), b.turnStarted('Work on the shop')];
  let said = 'Done.';
  const command = (
    call: string,
    words: string,
    result: { text: string; code: number },
    paths: string[] = [],
    between: () => StoredEvent[] = () => [],
  ) => {
    all.push(b.toolCalled(call, 'Bash', { kind: 'command', command: words }));
    all.push(...between());
    const plain = result.code === 0 && !session.codes;
    all.push(
      b.toolCompleted(
        call,
        'Bash',
        {
          kind: 'command',
          exit: plain
            ? { observation: 'inferred-success' }
            : { code: result.code, observation: 'explicit' },
          outputExcerpt: result.text,
          outputChars: result.text.length,
          truncated: false,
          ...(session.lists ? { changed: changedFiles(paths, words.startsWith('rm ')) } : {}),
        },
        result.code !== 0,
      ),
    );
  };
  const quiet = { text: '', code: 0 };

  session.steps.forEach((step, i) => {
    const call = `c${i}`;
    const helper = 'by' in step && step.by ? `h${i}` : undefined;
    if (helper) all.push(b.subagentStarted(helper, 'general', 'Help with the shop'));
    const from = all.length;
    switch (step.do) {
      case 'edit':
      case 'make': {
        const path = FILES[step.file];
        // Rule: a temporary file that was there before is no scratch file, so the first edit makes it.
        const isFirst = !session.steps
          .slice(0, i)
          .some((one) => one.do === 'edit' && one.file === step.file);
        if (step.do === 'edit' && !(step.file === 'notes' && isFirst)) {
          all.push(...b.edit(call, path, 3, 1));
          break;
        }
        all.push(b.toolCalled(call, 'Write', { kind: 'fileWrite', path }));
        all.push(
          b.toolCompleted(call, 'Write', {
            kind: 'fileChanges',
            changes: [{ path, change: 'add', linesAdded: 5, linesRemoved: 0, applied: true }],
          }),
        );
        break;
      }
      case 'remove':
        command(call, `rm ${FILES[step.file]}`, quiet, [FILES[step.file]]);
        break;
      case 'words':
        command(call, `sed -i '' s/a/b/ ${FILES[step.file]}`, quiet);
        break;
      case 'listed':
        command(call, 'python3 scripts/rename.py', quiet, [FILES[step.file]]);
        break;
      case 'shared': {
        const paths = [FILES[step.file]];
        command(call, 'git status', quiet, paths);
        all.push(
          b.raw({
            id: `shared:${i}`,
            kind: 'file.located',
            files: [],
            shared: { callId: call, paths },
          }),
        );
        break;
      }
      case 'script':
        command(call, 'python3 scripts/rename.py', quiet);
        break;
      case 'check': {
        const { during } = step;
        const result = output(CHECKS[step.run].kind, step.end, testsOf(i));
        command(call, commandOf(step), result, [], () =>
          during ? b.edit(`${call}d`, FILES[during], 2, 1) : [],
        );
        break;
      }
      case 'turn':
        all.push(b.turnEnded(said), b.turnStarted('Go on'));
        said = 'Done.';
        break;
      case 'say':
        said = step.text;
        break;
    }
    if (helper) {
      all.push(...all.splice(from).map((event) => ({ ...event, agentId: helper })));
      all.push(b.subagentEnded(helper, 'Helped.'));
    }
  });
  if (session.end === 'waiting') all.push(b.permission('Bash', 'npm publish'));
  else if (session.end === 'working') all.push(b.message(said));
  else if (session.end === 'failed') all.push(b.turnEnded(undefined, 'failed', 'API error'));
  else all.push(b.turnEnded(said));
  if (session.end === 'ended') all.push(b.sessionEnded());
  return all;
}

/** Numbers from a seed, the same on every computer (mulberry32). */
export function numbers(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What the agent says about its work. */
export const CLAIMS = [
  'All tests pass.',
  'Fixed pay.ts and all tests pass.',
  'Changed cart.ts. The build passes.',
  'Updated the readme.',
];

/** One session from a seed: one to four turns, mostly with a few steps each. */
export function madeUp(seed: number): Session {
  const next = numbers(seed);
  const chance = (part: number) => next() < part;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  const lists = chance(0.4);
  const steps: Step[] = [];
  const made: FileName[] = [];
  const code = (): FileName => pick(['pay', 'pay', 'cart', 'rate', 'ship', 'test']);
  const beside: FileName[] = ['readme', 'readme', 'guide', 'lib'];
  const any = (): FileName => (chance(0.7) ? code() : pick([...beside, 'notes']));
  const run = (): CheckName =>
    chance(0.45)
      ? 'test'
      : pick([
          'testA',
          'testB',
          'part',
          'types',
          'types',
          'strict',
          'typesTools',
          'lint',
          'build',
          'script',
        ]);
  const end = ({ kind, scope }: Check): End => {
    if (chance(0.62)) return 'pass';
    if (chance(0.55)) return 'fail';
    // Without its output nobody can tell that a script ran a check at all.
    if (scope === 'unknown') return 'odd';
    return pick(['hiddenPass', 'hiddenFail', 'odd', 'absent', kind === 'test' ? 'empty' : 'fail']);
  };
  const step = (): Step => {
    const n = next();
    if (n < 0.3) return { do: 'edit', file: any(), ...(chance(0.12) ? { by: 'helper' } : {}) };
    if (n < 0.34 && !made.includes('fresh')) {
      made.push('fresh');
      return { do: 'make', file: 'fresh' };
    }
    const gone = n < 0.42 ? made.pop() : undefined;
    if (gone) return { do: 'remove', file: gone };
    if (n < 0.5) {
      if (lists) return { do: chance(0.6) ? 'listed' : 'shared', file: any() };
      // Not a temporary file: Salidium does not take the name of one from the words of a command.
      return { do: 'words', file: chance(0.7) ? code() : pick(beside), hit: chance(0.5) };
    }
    if (n < 0.55 && !lists)
      return { do: 'script', ...(chance(0.5) ? { hit: pick(['unseen', 'pay', 'cart']) } : {}) };
    if (n < 0.6) return { do: 'say', text: pick(CLAIMS) };
    const name = run();
    return {
      do: 'check',
      run: name,
      end: end(CHECKS[name]),
      ...(chance(0.08) ? { during: code() } : {}),
      ...(chance(0.05) ? { by: 'helper' } : {}),
    };
  };
  const turns = pick([1, 1, 2, 2, 3, 4]);
  for (let turn = 0; turn < turns; turn += 1) {
    if (turn > 0) steps.push({ do: 'turn' });
    for (let left = pick([1, 2, 2, 3, 3, 4, 5]); left > 0; left -= 1) steps.push(step());
  }
  return {
    lists,
    codes: chance(0.5),
    end: pick(['ended', 'idle', 'idle', 'idle', 'working', 'waiting', 'failed']),
    steps,
  };
}

/** A session in one line, for a person. */
export function describe(session: Session): string {
  const by = (step: { by?: 'helper' }) => (step.by ? ' by a helper' : '');
  const one = (step: Step): string => {
    switch (step.do) {
      case 'turn':
        return 'next turn';
      case 'say':
        return `says "${step.text}"`;
      case 'check':
        return `${commandOf(step)} (${step.end}${step.during ? `, ${step.during} edited meanwhile` : ''})${by(step)}`;
      case 'script':
        return `python3 scripts/rename.py (${step.hit ? `changes ${step.hit}` : 'changes nothing'})`;
      case 'words':
        return `sed -i ${step.file} (${step.hit ? 'changes it' : 'changes nothing'})`;
      case 'edit':
        return `edit ${step.file}${by(step)}`;
      default:
        return `${step.do} ${step.file}`;
    }
  };
  const extras = [session.lists && 'files listed', session.codes && 'exit codes', session.end];
  return `${session.steps.map(one).join(' THEN ')} [${extras.filter(Boolean).join(', ')}]`;
}
