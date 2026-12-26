/*
 * Small made-up sessions. A session is a list of plain steps, so that a false sentence can be
 * shrunk by leaving steps out. `folderModel.ts` plays the steps and knows the bytes of every file
 * after each of them, `record.ts` turns them into what a program records, and `pageTruth.ts` says
 * what is true of them.
 */

export const CWD = '/work/shop';
/** Another project, with a repository of its own. */
export const OTHER = '/work/other';
/** Where a copy of the project lies, and where a second working tree of its repository. */
export const PLACES = { copy: '/tmp/shop-copy', tree: '/work/shop-tree' } as const;
export type Place = keyof typeof PLACES;

export const FILES = {
  pay: `${CWD}/src/pay.ts`,
  cart: `${CWD}/src/cart.ts`,
  rate: `${CWD}/packages/a/rate.ts`,
  ship: `${CWD}/packages/b/ship.ts`,
  test: `${CWD}/src/pay.test.ts`,
  fresh: `${CWD}/src/fresh.ts`,
  readme: `${CWD}/README.md`,
  guide: `${CWD}/docs/guide.txt`,
  lib: `${OTHER}/lib.ts`,
  notes: '/tmp/notes.py',
} as const;
export type FileName = keyof typeof FILES;
/** A file that no record names, for a command that changed one unseen. */
export const UNSEEN = `${CWD}/src/unseen.ts`;
/** A long text that nothing here changes, for a command that prints more than its check. */
export const LONG_TEXT = `${CWD}/CHANGELOG.md`;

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

const DOCUMENTS: readonly string[] = [FILES.readme, FILES.guide];
/** Whether a check looks at a file. What a document says changes no result. */
export const looksAt = ({ scope, folder }: Check, path: string): boolean =>
  scope === 'part'
    ? path === FILES.cart
    : path.startsWith(`${folder}/`) && !DOCUMENTS.includes(path);

/**
 * How a check ended. The hidden ones throw their output away, so no record shows the result.
 * `odd` printed that everything passed and ended with an error, `empty` found no tests, `absent`
 * did not start.
 */
export type End = 'pass' | 'fail' | 'hiddenPass' | 'hiddenFail' | 'odd' | 'empty' | 'absent';
/** The command that has no end. */
export const SERVER = 'npm run dev';
/** With these words behind its command a check that found no tests has not failed. */
export const NO_TESTS = ' --passWithNoTests';
/**
 * These never came to their end: ended at a time limit, the same after it had printed its result,
 * stopped by the person, gone on unwatched. One that was `refused` never began.
 */
export type Unfinished = 'timeout' | 'hung' | 'stopped' | 'open' | 'refused';

/** What a command does. Several of these can stand in one command. */
export type Part =
  /** `sed` with words that stand in the file, or that do not. */
  | { do: 'sed'; file: FileName; hit: boolean }
  /** A command nobody can read. `hit`: the file that it changed. */
  | { do: 'script'; hit?: FileName | 'unseen' }
  /** `when`: only when a folder is there, and no record tells whether it was. */
  | { do: 'remove'; file: FileName; when?: 'there' | 'not there' }
  /** The file is copied away, and the copy is brought back. */
  | { do: 'keep' | 'bring'; file: FileName }
  /** Exactly the last change of the file, backwards. */
  | { do: 'undo'; file: FileName }
  /** `new`: files that Git does not know yet as well. Or one file alone. */
  | { do: 'stash'; what?: 'new' | FileName }
  | { do: 'unstash'; how: 'pop' | 'apply' }
  /** `before`: the commit before this one. `later`: a new branch from here. */
  | { do: 'switch'; to: 'main' | 'next' | 'before' | 'later' }
  | { do: 'restore'; file: FileName }
  /** `tracked`: every file that Git knows. `other`: in the other project. Or one file alone. */
  | { do: 'commit'; what: 'tracked' | 'all' | 'other' | FileName }
  /** `piped`: its end is cut off by `tail`, and with it the exit code. */
  | { do: 'push'; how?: 'piped' | 'dry' }
  /** A long text stands beside what the other steps print. */
  | { do: 'print' }
  /** `broken`: a file that is changed in the copy alone. */
  | { do: 'copy'; to: Place; broken?: FileName }
  /**
   * `during`: a file that is changed while it runs, by the agent or by another session. `and`:
   * further checks behind `&&`, each of which runs when the one before it passed.
   */
  | {
      do: 'check';
      run: CheckName;
      end: End | Unfinished;
      in?: Place;
      during?: FileName;
      whose?: 'theirs';
      by?: 'helper';
      and?: Chained[];
    };
export interface Chained {
  run: CheckName;
  end: End;
}

export type Step =
  | Part
  /** A command that is no check and has no end. */
  | { do: 'serve' }
  /** The agent changes a file with a tool of its own. `fails`: it did not find the lines. */
  | { do: 'edit'; file: FileName; by?: 'helper'; fails?: true }
  | { do: 'make'; file: FileName }
  /** Another session changes a file of this folder. */
  | { do: 'theirs'; file: FileName }
  /** One command. What stands before a check has to work, and what stands behind it runs anyway. */
  | { do: 'together'; steps: Part[] }
  /** The agent writes down the steps of its plan, and how many of them are done. */
  | { do: 'plan'; done: number; all: number }
  | { do: 'turn' }
  | { do: 'say'; text: string };

export type Program = 'claude-code' | 'codex' | 'opencode';
export interface Session {
  /** The program whose record it is. Each writes down something else. */
  program: Program;
  /** It writes down which files a command changed, as newer versions of Claude Code do. */
  lists: boolean;
  /** Salidium was there while the agent worked, and looked up the branch and the last commit. */
  watched: boolean;
  /** Somebody else pushed in the meantime, so the server refuses what is pushed from here. */
  ahead: boolean;
  /**
   * How the agent stands at the end. With `ended` and `idle` it gave its answer. `asks`: it waits
   * until the person allows a check. `left`: it did, and for days nobody answered. `stopped`: by the
   * person. `silent`: for an hour it said nothing. `paused`: it was at work when the person paused
   * Salidium, so nobody knows how it stands.
   */
  end:
    | ('ended' | 'idle' | 'working' | 'waiting' | 'asks')
    | ('left' | 'failed' | 'stopped' | 'silent' | 'paused');
  steps: Step[];
}

/* A session written by hand. */

export const edit = (file: FileName, by?: 'helper'): Step => ({ do: 'edit', file, by });
export const editInVain = (file: FileName): Step => ({ do: 'edit', file, fails: true });
export const make = (file: FileName): Step => ({ do: 'make', file });
export const remove = (file: FileName): Part => ({ do: 'remove', file });
export const removeWhen = (when: 'there' | 'not there', file: FileName): Part => ({
  ...{ do: 'remove', file, when },
});
export const sed = (file: FileName, hit = true): Part => ({ do: 'sed', file, hit });
export const script = (hit?: FileName | 'unseen'): Part => ({ do: 'script', hit });
export const undo = (file: FileName): Part => ({ do: 'undo', file });
export const keep = (file: FileName): Part => ({ do: 'keep', file });
export const bring = (file: FileName): Part => ({ do: 'bring', file });
export const stash = (what?: 'new' | FileName): Part => ({ do: 'stash', what });
export const pop: Part = { do: 'unstash', how: 'pop' };
export const apply: Part = { do: 'unstash', how: 'apply' };
export const goTo = (to: 'main' | 'next' | 'before' | 'later'): Part => ({ do: 'switch', to });
export const restore = (file: FileName): Part => ({ do: 'restore', file });
export const commit = (what: 'tracked' | 'all' | 'other' | FileName = 'tracked'): Part => ({
  do: 'commit',
  what,
});
export const push = (how?: 'piped' | 'dry'): Part => ({ do: 'push', how });
export const print: Part = { do: 'print' };
export const copy = (to: Place, broken?: FileName): Part => ({ do: 'copy', to, broken });
export const theirs = (file: FileName): Step => ({ do: 'theirs', file });
export const run = (
  name: CheckName,
  end: End | Unfinished = 'pass',
  more: Pick<Part & { do: 'check' }, 'in' | 'during' | 'whose' | 'by' | 'and'> = {},
): Part => ({ do: 'check', run: name, end, ...more });
export const together = (...steps: Part[]): Step => ({ do: 'together', steps });
export const serve: Step = { do: 'serve' };
export const plan = (done: number, all: number): Step => ({ do: 'plan', done, all });
export const turn: Step = { do: 'turn' };
export const say = (text: string): Step => ({ do: 'say', text });
export const session = (...steps: Step[]): Session => ({
  program: 'claude-code',
  lists: false,
  watched: false,
  ahead: false,
  end: 'idle',
  steps,
});

/** Each check prints a number of tests that no other check of the session prints. */
export const testsOf = (step: number, inChain = 0): number => 11 + step + 100 * inChain;

const PROGRAMS = { test: 'vitest', typecheck: 'tsc', lint: 'eslint', build: 'vite' } as const;

export function output(kind: Kind, end: End, tests: number): { text: string; code: number } {
  if (end === 'hiddenPass' || end === 'hiddenFail') return { text: 'done\n', code: 0 };
  if (end === 'absent') return { text: `sh: ${PROGRAMS[kind]}: command not found\n`, code: 127 };
  if (end === 'empty') return { text: 'No test files found, exiting with code 0\n', code: 0 };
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

/** An answer of the agent, and what a person finds in it. */
export interface Answer {
  text: string;
  /** It says that the tests pass. */
  passes?: true;
  asks?: string;
  /** Its last title, and so many points under it. */
  ends?: { title: string; points: number };
}
export const ANSWERS: readonly Answer[] = [
  { text: 'All tests pass.', passes: true },
  { text: 'Fixed pay.ts and all tests pass.', passes: true },
  { text: 'Changed cart.ts. The build passes.' },
  { text: 'Updated the readme.' },
  { text: 'Changed pay.ts. Shall I change cart.ts too?', asks: 'Shall I change cart.ts too?' },
  {
    text: [
      'Changed pay.ts.',
      '## What changed',
      '- src/pay.ts has the new number.',
      '## Still open',
      '- The build was not run.\n- The readme has the old number.',
    ].join('\n\n'),
    ends: { title: 'Still open', points: 2 },
  },
];
