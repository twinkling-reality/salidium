import { isSensitivePath, SUPPRESSED } from '../redaction/sensitivePaths.ts';
import { givenFiles, withoutValues } from '../shell/changes.ts';
import { onlyLooks, scriptOnlyReads } from '../shell/programsThatLook.ts';
import {
  blanked,
  isToldWhole,
  literally,
  type Node,
  plain,
  type Word,
} from '../shell/readShell.ts';
import { type Filter, gitWords, type PlannedCheck, type Started, startedBy } from './checkTable.ts';

/*
 * Who can have printed what stands in an output, and what of it would not have come through.
 *
 * `mayTell` finds the steps that may print a result which is none of this command's checks. An old
 * log that says "12 passed" is no run of today.
 * `showsEnd` asks whether a failure would stand in the record although `grep`, `tail` and the like
 * stand behind the check. Where it would not, a failure that nobody sees proves nothing.
 * The rest are words: of a program that broke, of a failure, of a run that ended well.
 *
 * Every pattern here takes a time that grows with the line and no faster: an output may hold a line
 * of a million signs.
 */

/** What may print a result that is none of a check of this command. */
export type Tells =
  /** It shows what was written before: a file, an address, the history. */
  | 'text'
  /** The same, and it may be what a run printed: a log, or a file whose name does not tell. */
  | 'record'
  /** Nobody knows what it runs, and whatever that is runs now. */
  | 'program';

/** What the steps before have left to a step. */
export interface Left {
  /** Files into which the checks of this command print. What stands there is their own result. */
  reports: ReadonlySet<string>;
  /** Variables that hold what such a step printed. */
  telling: ReadonlyMap<string, Tells>;
  /** The text of the script that the step runs, where the command holds it. */
  script?: string | undefined;
}

/**
 * Whatever their words are, they print nothing that looks like the result of a check. Most say
 * nothing at all, and the others numbers and names.
 */
const SILENT = new Set(
  `cd pushd popd pwd export unset local declare typeset readonly shift umask set alias let trap
  true false : test [ [[ read wait jobs kill pkill pgrep type which command sleep
  break continue exit return exec
  mkdir rmdir touch cp mv rm ln chmod chown mktemp tar unzip open
  ls wc date basename dirname realpath readlink stat file du df ps lsof uname whoami id seq cmp
  uptime shasum sha1sum sha256sum md5 md5sum cksum xxd od hexdump`.split(/\s+/),
);
/** Tools whose words may name a failure, and are never the result of a runner or of a compiler. */
const HAS_OWN_WORDS =
  /^(?:prettier|prisma|stylelint|markdownlint(?:-cli2)?|cspell|knip|depcheck|rimraf|esbuild|tailwindcss|graphql-codegen|openapi-typescript|drizzle-kit|patch-package)$/;
const ONLY_ABOUT_ITSELF = /^(?:-v|-V|--version|version|--help|help)$/;
/** What stands for a step that was taken out. It named a file of secrets, and checks stay. */
const TAKEN_OUT = SUPPRESSED.split(' ')[0];

/** They show a text from elsewhere. */
const SHOWS_TEXT = /^(?:curl|wget|http|gh|glab|docker|podman|kubectl|journalctl|ssh)$/;

/**
 * They show files, or what the step before them in a pipe printed. How many words stand before the
 * files, as the pattern of `grep` does, and which options take a value.
 */
const SHOWS_FILES: Readonly<Record<string, readonly [before: number, valued: string]>> = {
  cat: [0, ''],
  tac: [0, ''],
  bat: [0, ''],
  less: [0, ''],
  more: [0, ''],
  nl: [0, ''],
  strings: [0, ''],
  head: [0, '-n -c'],
  tail: [0, '-n -c'],
  sort: [0, '-k -t -S -T -o'],
  uniq: [0, '-f -s -w'],
  cut: [0, '-f -d -c -b'],
  column: [0, '-s -c'],
  paste: [0, '-d'],
  join: [0, '-t -j -o -a -e -v'],
  comm: [0, ''],
  sed: [1, '-e -f'],
  awk: [1, '-F -v -f'],
  grep: [1, '-e -f -A -B -C -m'],
  rg: [1, '-e -f -A -B -C -m -g -t'],
  jq: [1, ''],
  // What they are given is no file that they show.
  tr: [2, ''],
  tee: [Number.POSITIVE_INFINITY, ''],
};

const INTERPRETER = /^(?:node|bun|deno|tsx|ts-node|python[\d.]*|perl|ruby|php)$/;
/** In the text of a script: it reads a file or an address. */
const OPENS =
  /\bopen\(|readFile|createReadStream|\bread_(?:text|bytes|csv)\b|urlopen|\brequests\.get|\bfetch\(|\brequire\([^()]*\.json/;
const PRINTS = /print|console\.|stdout|\becho\b|\bputs\b/;
/** A text in a script of Python, which often holds the code of a file that it changes. */
const PYTHON_TEXT =
  /("{3}|'{3})[\s\S]*?\1|"[^"\\\n]*(?:\\[\s\S][^"\\\n]*)*"|'[^'\\\n]*(?:\\[\s\S][^'\\\n]*)*'/g;

/** `sed -i` and `perl -pi` write into the file and print nothing. */
const IN_PLACE = /^-[a-zA-Z0-9]*?i|^--in-place/;
const STARTS_FOR_FILES = /^(?:find|fd|xargs)$/;

const has = (words: readonly string[], form: RegExp) => words.some((word) => form.test(word));

/** Whether a step may print a result that is none of a check of this command, and of which kind. */
export function mayTell(
  { program, args }: Started,
  given: Pick<Node, 'input' | 'documents'>,
  { reports, telling, script }: Left,
): Tells | undefined {
  const name = program
    .slice(program.lastIndexOf('/') + 1)
    .replace(/^(?:g(?=(?:sed|awk)$)|[efz](?=grep$))/, '');
  const words = args.map(({ text }) => plain(text));
  if (SILENT.has(name) || name === TAKEN_OUT) return undefined;
  if (words.length === 1 && has(words, ONLY_ABOUT_ITSELF)) return undefined;
  // `docker build` and `docker compose up -d` show what happens now.
  if (/^(?:docker|podman)$/.test(name) && !has(words, /^(?:logs|run|exec|attach|start|up)$/))
    return 'program';
  if (has(words, /^up$/) && has(words, /^(?:-d|--detach)$/)) return 'program';
  if (SHOWS_TEXT.test(name)) return 'record';
  if (Object.hasOwn(SHOWS_FILES, name)) return showsFiles(name, args, given, reports);
  if (INTERPRETER.test(name)) {
    if (name === 'perl' && has(words, IN_PLACE)) return undefined;
    if (script === undefined) return 'program';
    const code = name.startsWith('python') ? script.replace(PYTHON_TEXT, "''") : script;
    const prints = PRINTS.test(code) || has(words, /^(?:-pe?|--print)$/);
    if (prints && OPENS.test(code)) return 'text';
    return scriptOnlyReads(`${name} - <<\n${code}`) ? undefined : 'program';
  }
  switch (name) {
    case 'echo':
    case 'printf':
    case 'print': {
      // What it says stands in the command, but for the values of its variables.
      const values = args
        .map(({ raw }) => raw)
        .join(' ')
        .matchAll(/\$\{?(\w+)/g);
      return [...values].map(([, variable = '']) => telling.get(variable)).find(Boolean);
    }
    case 'git':
      return gitTells(words);
    case 'diff':
      // A plain one puts a sign before each line.
      return has(words, /^-[a-zA-Z]*?[uUcCy]|^--(?:unified|context|side-by-side)/)
        ? 'text'
        : undefined;
    case 'find':
    case 'fd':
    case 'xargs': {
      const started = startedBy(givenFiles(name, args));
      if (!started) return undefined;
      return STARTS_FOR_FILES.test(started.program)
        ? 'program'
        : mayTell(started, { documents: [] }, { reports, telling });
    }
    case 'source':
    case '.':
      // What sets up a shell, as `source .venv/bin/activate`, prints nothing.
      return onlyLooks(`${name} ${blanked(args)}`) ? undefined : 'program';
  }
  // `heroku logs` and the like.
  return has(words.slice(0, 2), /^logs?$/) ? 'record' : 'program';
}

/** Whether a program that nobody else knows is one of these tools. */
export const hasOwnWords = ({ program }: Started): boolean =>
  HAS_OWN_WORDS.test(program.slice(program.lastIndexOf('/') + 1));
/** `npm ci`: it prints a result only when a script of the project hangs on it. */
export const installs = ({ program, args }: Started): boolean =>
  /^(?:npm|pnpm|yarn|bun)$/.test(program) &&
  /^(?:ci|i|install)$/.test(
    args.map(({ text }) => plain(text)).find((word) => !/^-/.test(word)) ?? '',
  );
/** The words by which a manager, or its error, names such a script. */
const HANGS_ON_IT = /\b(?:(?:pre|post)install|prepare)\b|^\$ /;
export const ranItsScripts = (lines: readonly string[]): boolean =>
  lines.some((line) => HANGS_ON_IT.test(line));

/** Whether a program prints the lines of the files that it is given. */
export const showsLines = (program: string): boolean =>
  Object.hasOwn(SHOWS_FILES, program) && !/^(?:tee|tr)$/.test(program);

/** `grep` puts a number before each line, or prints none of them. */
const NUMBERS_LINES = /^-[a-zA-Z]*?[nclLq]|^--(?:line-number|count|files-with|quiet)/;
/** It puts the name of the file before each line, and with the second it does not. */
const NAMES_LINES = /^-[a-zA-Z]*?[rRH]|^--(?:recursive|with-filename)/;
const NAMES_NOTHING = /^-[a-zA-Z]*?h|^--no-filename/;
/** With these the pattern or the script stands behind an option, and every other word is a file. */
const GIVES_ITS_SCRIPT = /^(?:-[a-zA-Z]*[ef]|--(?:expression|regexp|file|from-file)(?:=.*)?)$/;

/** Code, data and what describes a project. Nobody keeps there what a run printed. */
const OF_THE_PROJECT =
  /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kts?|swift|cs|php|exs?|vue|svelte|sql|(?:ba|z)?sh|awk|jsonc?|ya?ml|toml|cfg|conf|ini|lock|mod|sum|csv|tsv|html?|s?css|svg|snap|tmpl|md|patch|diff|example)$|(?:^|\/)(?:Makefile|Dockerfile|Gemfile|Rakefile|\.[\w-]+)$/;

/** Whether one of the programs above shows lines of a text that no check of the command printed. */
function showsFiles(
  name: string,
  args: readonly Word[],
  { input, documents }: Pick<Node, 'input' | 'documents'>,
  reports: ReadonlySet<string>,
): 'text' | 'record' | undefined {
  const words = args.map(({ text }) => plain(text));
  if (name === 'sed' && has(words, IN_PLACE)) return undefined;
  if (/^(?:grep|rg)$/.test(name)) {
    // Then no line begins as a runner writes it.
    const isMarked = has(words, NAMES_LINES) && !has(words, NAMES_NOTHING);
    if (isMarked || has(words, NUMBERS_LINES)) return undefined;
  }
  const [before, valued] = SHOWS_FILES[name] ?? [0, ''];
  const files = withoutValues(args, valued)
    .slice(has(words, GIVES_ITS_SCRIPT) ? 0 : before)
    // `-` is what comes before it in the pipe, and `+5` a line.
    .filter(({ text }) => !/^(?:-|\+\d+)$/.test(text));
  if (input) files.push(input);
  // Nobody keeps what a run printed in a file of secrets.
  const others = files.filter(
    ({ text }) => !reports.has(nameOfReport(text)) && !isSensitivePath(plain(text)),
  );
  if (others.some(({ text }) => !OF_THE_PROJECT.test(plain(text)))) return 'record';
  return others.length + documents.length > 0 ? 'text' : undefined;
}

/** A file as it is named: `./a.log` and `a.log` are one. */
export const nameOfReport = (name: string): string => name.replace(/^(?:\.\/)+/, '');

/** Those that print no line of a text: numbers, names, or what Git does. */
const GIT_SILENT =
  /^(?:add|am|apply|archive|blame|branch|check-ignore|checkout|cherry-pick|clean|clone|config|count-objects|describe|fetch|for-each-ref|gc|init|ls-files|ls-remote|ls-tree|merge|merge-base|mv|pull|rebase|reflog|remote|reset|restore|rev-list|rev-parse|revert|rm|shortlog|status|switch|symbolic-ref|tag|worktree)$/;

function gitTells(words: readonly string[]): Tells | undefined {
  const [command = '', ...rest] = gitWords(words);
  const showsLines = has(rest, /^(?:-p|-u|--patch)$/);
  switch (command) {
    case 'show':
    case 'cat-file':
      return 'text';
    case 'log':
      // A hash stands before the first line of each message.
      return has(rest, /^--oneline$/) && !showsLines ? undefined : 'text';
    case 'diff':
      return has(rest, /^--(?:(?:short|num)?stat|name-only|name-status|quiet|check)\b/) &&
        !showsLines
        ? undefined
        : 'text';
    case 'stash':
      return rest[0] === 'show' && showsLines ? 'text' : undefined;
    case 'grep':
      // It names the file before each line.
      return has(rest, NAMES_NOTHING) ? 'text' : undefined;
  }
  // The hooks of `commit` and `push` may run anything, and so may `bisect run`.
  return GIT_SILENT.test(command) ? undefined : 'program';
}

/** What a runner prints at its end, in lines of its own. */
interface LastWords {
  /** When all went well. None: it then says nothing. */
  pass: readonly string[];
  /** When something failed, one line for each way. Of a way with several lines one is enough. */
  fail: ReadonlyArray<string | readonly string[]>;
  /** One more way, that of a hook that failed: it is in none of the numbers. One line is enough. */
  unread?: readonly string[];
  /** These two lines tell that no test failed, when the numbers in them are the same. */
  tests?: readonly [all: string, passed: string];
  /** One more way, which these words of a command ask for. A script may hold them too. */
  asked?: readonly [words: RegExp, line: string];
  /** So many lines at the end hold the result, whether it passed or failed. */
  last?: number;
  /** The same of a run that passed. It prints fewer. */
  passed?: number;
  /** What it prints in a form that tells a failure only above its last lines. */
  toldAbove?: RegExp;
  /** The lines in which a failure would stand. Where all of them are there, none was cut away. */
  decides?: readonly RegExp[];
}

const COMPILED: LastWords = {
  pass: ['    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.31s'],
  fail: ['error: could not compile `shop` (lib) due to 1 previous error'],
  decides: [/^\s*Finished .* target\(s\) in /m],
};
const ENDINGS: Readonly<Record<string, LastWords>> = {
  vitest: {
    pass: [' Test Files  4 passed (4)', '      Tests  12 passed (12)'],
    fail: [
      ' Test Files  1 failed | 3 passed (4)',
      '      Tests  2 failed | 10 passed (12)',
      'ERROR: Coverage for lines (71.2%) does not meet global threshold (80%)',
      ['     Errors  1 error', 'Vitest caught 1 unhandled error during the test run.'],
    ],
    last: 7,
    passed: 4,
    decides: [/^\s*Test Files\s/m, /^\s*Tests\s/m],
  },
  jest: {
    pass: ['Tests:       12 passed, 12 total'],
    fail: [
      'Tests:       2 failed, 10 passed, 12 total',
      'Test Suites: 1 failed, 3 passed, 4 total',
      'Jest: "global" coverage threshold for lines (80%) not met: 71.2%',
    ],
    last: 7,
    passed: 4,
    decides: [/^Test Suites:/m, /^Tests:/m],
  },
  pytest: {
    pass: ['============ 12 passed in 0.31s ============'],
    fail: [
      '============ 2 failed, 10 passed in 0.31s ============',
      '=== 12 passed, 1 error in 0.31s ===',
      'FAIL Required test coverage of 80% not reached. Total coverage: 71.20%',
    ],
    last: 1,
  },
  unittest: {
    pass: ['Ran 12 tests in 0.3s', 'OK'],
    fail: ['FAILED (failures=2)'],
    last: 3,
  },
  'node-test': {
    pass: ['ℹ pass 12', 'ℹ fail 0'],
    // A test that was cancelled stands in the list as one that failed.
    fail: [
      ['ℹ fail 2', '✖ a name (3ms)'],
      ['ℹ cancelled 1', '✖ a name (3ms)'],
    ],
    unread: ['✖ failing tests:', '✖ a name (3ms)'],
    tests: ['ℹ tests 12', 'ℹ pass 12'],
    asked: [/ --test-coverage-/, 'ℹ Error: 71.20% line coverage does not meet threshold of 80%.'],
    last: 5,
    // A suite after() hook prints `✖ <suite>` above `ℹ tests`, leaving `ℹ fail 0` when `suites > 0`.
    toldAbove: /^# fail \d|^ℹ suites [1-9]/m,
  },
  playwright: {
    pass: ['  12 passed (3.1s)'],
    fail: [
      '  2 failed',
      '  1 interrupted',
      '  2 did not run',
      '  1 error was not a part of any test, see above for details',
    ],
    asked: [/ --fail-on-flaky-tests\b/, '  1 flaky'],
    // It lists what did not go well directly above, and else that line is empty.
    decides: [/^[ \t]*\n(?: +\d+ skipped\n)? +\d+ passed \(/m],
  },
  mocha: { pass: ['  12 passing (31ms)'], fail: ['  2 failing'], last: 4 },
  cargo: {
    pass: [
      'test result: ok. 12 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s',
    ],
    fail: [
      'test result: FAILED. 10 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s',
      'error: test failed, to rerun pass `--lib`',
      'error: could not compile `shop` (lib) due to 1 previous error',
    ],
    // It stops behind the first target that failed, and says so below its result.
    decides: [/^test result: /m],
  },
  // Packages print in parallel order, so a trailing `ok` line cannot prove other packages passed.
  go: {
    pass: ['ok  \tshop/pay\t0.31s'],
    fail: ['FAIL\tshop/pay\t0.31s', 'FAIL\tshop/pay [build failed]'],
  },
  rspec: { pass: ['12 examples, 0 failures'], fail: ['12 examples, 2 failures'], last: 1 },
  phpunit: {
    pass: ['OK (12 tests, 31 assertions)'],
    fail: ['Tests: 12, Assertions: 31, Failures: 2.'],
    last: 4,
  },
  tsc: { pass: [], fail: ["src/a.ts(3,7): error TS2322: Type 'string' is not assignable"] },
  eslint: {
    pass: [],
    fail: ['✖ 3 problems (1 error, 2 warnings)'],
    asked: [/^(?!eslint\b)| --max-warnings\b/, 'ESLint found too many warnings (maximum: 0).'],
    decides: [/^✖ \d+ problems? \(/m],
  },
  biome: {
    pass: ['Checked 12 files in 5ms. No fixes applied.'],
    fail: ['Found 2 errors.'],
    asked: [/ --error-on-warnings\b/, '  × Some warnings were emitted while running checks.'],
    last: 4,
    decides: [/^Checked \d+ files? in/m],
  },
  // Its programs may say anything, and it names each target that failed.
  make: {
    pass: [],
    fail: ['make: *** [test] Error 1', 'make: *** [Makefile:3: test] Error 1'],
    last: 1,
  },
  gradle: {
    pass: ['BUILD SUCCESSFUL in 3s'],
    fail: ['BUILD FAILED in 3s'],
    decides: [/^BUILD (?:SUCCESSFUL|FAILED)\b/m],
  },
  'vite-build': {
    pass: ['✓ built in 512ms'],
    fail: ['error during build:'],
    decides: [/^✓ built in /m],
  },
  'cargo-build': COMPILED,
  clippy: COMPILED,
  // The first version says nothing when all went well.
  'golangci-lint': {
    pass: [],
    fail: ['3 issues:'],
    decides: [/^\d+ issues[.:]/m],
  },
  mypy: {
    pass: ['Success: no issues found in 3 source files'],
    fail: ['Found 1 error in 1 file (checked 12 source files)'],
    last: 1,
  },
};

/** Whether a runner says it when it failed, and also when all went well. Undefined: nobody knows. */
export const saysHowItEnds = (runner: string): 'both' | 'failure' | undefined => {
  const { pass } = ENDINGS[runner] ?? {};
  return pass && (pass.length > 0 ? 'both' : 'failure');
};

/** They end every run that began with a result. */
export const ALWAYS_SAYS =
  /^(?:vitest|jest|pytest|unittest|playwright|node-test|cargo|go|mocha|rspec|phpunit|xcodebuild|dotnet|mix|swift|maven)$/;
/** Of these a run ends with one result, however many packages or files it looks at. */
export const SAYS_ONCE =
  /^(?:vitest|jest|pytest|unittest|playwright|node-test|mocha|rspec|phpunit|eslint|biome|ruff|mypy|pyright)$/;
/** They say it on the stream for complaints, so `> /dev/null` does not hide it. */
export const SAYS_BESIDE = /^(?:jest|unittest)$/;
/** Nothing of how a run ended comes on that stream, so `2> /dev/null` hides nothing. */
export const SAYS_NOTHING_BESIDE = /^node-test$/;

/** `sed -E 's/\x1b\[[0-9;]*m//g'`: it takes the colours out of each line and leaves the words. */
const TAKES_COLOURS = /^(?:-[Erul]+|s([/|,#])(?:\\x1[bB]|\\033|\\o33|\\e)\\?\[[^/|,#]*\1\1g)$/;

/** Whether a program lets every line through as it is, though perhaps in another order. */
export const letsAllThrough = ({ program, words }: Pick<Filter, 'program' | 'words'>): boolean =>
  /^(?:tee|sort|less|more)$/.test(program) ||
  (program === 'sed' && words.every((word) => TAKES_COLOURS.test(word))) ||
  // With an option they number the lines, or leave some out.
  (/^(?:cat|uniq)$/.test(program) && !words.some((word) => /^-./.test(word)));

/** Whether a program lets no line through: it counts them, slices them away, or only answers. */
export const letsNoneThrough = ({ program, words }: Pick<Filter, 'program' | 'words'>): boolean =>
  program === 'wc' ||
  program === 'awk' ||
  /^python[\d.]*$/.test(program) ||
  (/^(?:[ef]?grep|rg)$/.test(program) &&
    has(words, /^-[a-zA-Z]*[clLqo]|^--(?:count|files-with|quiet|silent|only-matching)/)) ||
  (program === 'sed' &&
    has(words, /^-[a-zA-Z]*n|^--(?:quiet|silent)/) &&
    words.some((word) => /^['"]?(?:\d*,?\$?|\$)=['"]?$/.test(word))) ||
  (/^(?:head|tail)$/.test(program) && linesKept(program, words) === 0) ||
  (program === 'cut' &&
    words.some(
      (word, i) =>
        /^-[bc](?:1-0|0)$/.test(word) ||
        (/^-[bc]$/.test(word) && /^(?:1-0|0)$/.test(words[i + 1] ?? '')),
    ));

/** Whether these lines hold each one in which this runner would tell a failure. */
export const holdsItsEnd = (runner: string, text: string): boolean =>
  ENDINGS[runner]?.decides?.every((form) => form.test(text)) !== false;

/** Claude Code takes the empty lines off both ends of an output, and runners print some there. */
const BLANKS_TAKEN_OFF = 2;

/** What of an end has to be shown: all, only that it passed, that where it stands last, or `tests`. */
export type Asked = 'any' | 'pass' | 'last pass' | 'tests';

/**
 * Whether the end of a check can be read for sure although these programs stand behind it.
 * `lines`: what the record holds. `own`: those that this check printed for sure, if it is known.
 */
export function showsEnd(
  runner: string,
  { check, through = [] }: Pick<PlannedCheck, 'check' | 'through'>,
  lines: readonly string[],
  own: readonly string[] | undefined,
  of: Asked = 'any',
): boolean {
  const ends = ENDINGS[runner] ?? { pass: [], fail: [] };
  const { pass, fail, unread, tests, asked, last = Infinity, passed = last, decides } = ends;
  const isAsked = asked?.[0].test(check) === true;
  const ways = [...fail, ...(unread ? [unread] : []), ...(isAsked ? [asked[1]] : [])];
  const isDecided = own && decides !== undefined && holdsItsEnd(runner, own.join('\n'));
  const text = lines.join('\n');
  const isAbove =
    of === 'any' &&
    (ends.toldAbove?.test(text) === true ||
      (runner === 'node-test' && /^ℹ pass \d/m.test(text) && !/^ℹ suites 0$/m.test(text)));
  // The table of a coverage stands below its numbers.
  const enough = of === 'last pass' && !/\bcov(?:erage)?\b/.test(check) ? passed : last;
  const most = /\S/.test(lines.at(-1) ?? '') ? lines.length + BLANKS_TAKEN_OFF : lines.length;
  return through.every((filter) => {
    if (letsAllThrough(filter)) return true;
    const { program, words, alone } = filter;
    if (/^(?:tail|head)$/.test(program)) {
      const kept = linesKept(program, words);
      if (kept === undefined) return false;
      const isEnd = program === 'tail' && alone && !OF_EACH_PACKAGE.test(check);
      return most < kept || (isEnd && !isAbove && (isDecided || kept >= enough));
    }
    const lets = letsThrough(program, words);
    if (!lets) return false;
    if (of === 'tests') return tests?.every(lets) === true;
    if (of !== 'any') return pass.some(lets);
    return ways.length > 0 && [...pass, ...ways].every((way) => [way].flat().some(lets));
  });
}

/** npm runs a script in each package whatever became of the one before. pnpm and yarn stop there. */
const OF_EACH_PACKAGE = /^npm (?:-r|(?:-w \S+ ){2,})/;

/**
 * Whether a `grep` lets nothing of a result of this runner through, as `grep "✖"` does. It may still
 * bring lines of a test that failed. With a number in the pattern, or lines around it, nobody knows.
 */
export const hidesResult = (runner: string, through: PlannedCheck['through'] = []): boolean =>
  through.some(({ program, words }) => {
    const lets = has(words, /\d|^-[ABC]/) ? undefined : letsThrough(program, words);
    const { pass = [], fail = [] } = ENDINGS[runner] ?? {};
    const ofResult = [...pass, ...fail.map((way) => [way].flat()[0] ?? '')];
    return lets !== undefined && ofResult.length > 0 && !ofResult.some(lets);
  });

/**
 * Whether these lines can be what came through: no more than a `head` or `tail` lets by, and one of
 * them fits each `grep`. A sample in a file that is shown below them does not have to.
 */
export const mayComeThrough = (
  through: PlannedCheck['through'] = [],
  lines: readonly string[],
): boolean =>
  through.every(({ program, words }) => {
    if (/^(?:head|tail)$/.test(program)) return lines.length <= (linesKept(program, words) ?? 0);
    const lets = letsThrough(program, words);
    return lets === undefined || lines.some(lets);
  });

/** How many lines `tail` or `head` lets through. Undefined: it counts letters, or from the other end. */
function linesKept(program: string, words: readonly string[]): number | undefined {
  const text = words.filter((word) => !/^-[qv]$/.test(word)).join(' ');
  if (text === '') return 10;
  // `head -n -5` leaves out the last five.
  const form =
    program === 'tail' ? /^(?:-|-n ?-?|--lines[= ]-?)(\d+)$/ : /^(?:-|-n ?|--lines[= ])(\d+)$/;
  const count = form.exec(text)?.[1];
  return count === undefined ? undefined : Number(count);
}

/** JavaScript refuses a very long pattern, and only when it is asked. */
const MAX_PATTERN = 500;

/** Which lines `grep` lets through whole. Undefined: another program, or nobody can tell. */
function letsThrough(
  program: string,
  words: readonly string[],
): ((line: string) => boolean) | undefined {
  if (!/^(?:[ef]?grep|rg)$/.test(program)) return undefined;
  const given: string[] = [];
  const others: string[] = [];
  let flags = '';
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at] ?? '';
    // Lines around those that fit, and colours.
    if (/^-[ABC]?\d+$|^--(?:colou?r|line-buffered)/.test(word)) continue;
    if (/^-[ABC]$/.test(word)) at += 1;
    else if (/^-[a-zA-Z]+$/.test(word)) {
      flags += word.slice(1);
      if (!word.endsWith('e')) continue;
      at += 1;
      given.push(words[at] ?? '');
    } else if (/^-./.test(word)) return undefined;
    else others.push(word);
  }
  // With other options it prints a part of a line, puts a number before it, or only counts.
  if (/[^EFGPaehisvwxy]/.test(flags)) return undefined;
  const patterns = given.length > 0 ? given : others.splice(0, 1);
  // With a file it does not read what the check prints.
  if (patterns.length === 0 || others.length > 0) return undefined;
  const isBasic = program === 'grep' && !/[EP]/.test(flags);
  const isFixed = program === 'fgrep' || flags.includes('F');
  const forms = patterns.flatMap((text) => {
    if (!isToldWhole(text) || text.length > MAX_PATTERN) return [];
    const form = isFixed ? literally(text) : patternOf(text, isBasic);
    return form === undefined ? [] : (compiled(form, flags) ?? []);
  });
  if (forms.length < patterns.length) return undefined;
  const isOut = flags.includes('v');
  return (line) => forms.some((form) => form.test(line)) !== isOut;
}

function compiled(form: string, flags: string): RegExp | undefined {
  const whole = flags.includes('x') ? `^(?:${form})$` : form;
  try {
    return new RegExp(
      flags.includes('w') ? `\\b(?:${whole})\\b` : whole,
      /[iy]/.test(flags) ? 'i' : '',
    );
  } catch {
    return undefined;
  }
}

const CLASSES: Readonly<Record<string, string | undefined>> = {
  '[:space:]': '\\s',
  '[:blank:]': '\\s',
  '[:digit:]': '\\d',
  '[:alpha:]': 'a-zA-Z',
  '[:alnum:]': 'a-zA-Z0-9',
  '[:upper:]': 'A-Z',
  '[:lower:]': 'a-z',
};

/** A pattern of `grep` as JavaScript writes it. Undefined: it is not read here. */
function patternOf(text: string, isBasic: boolean): string | undefined {
  let form = text.replace(/\\[<>]/g, '\\b').replace(/\[:\w+:\]/g, (name) => CLASSES[name] ?? name);
  // Without -E these are letters, and with a backslash they are signs.
  if (isBasic)
    form = form.replace(/\\?[|+?(){}]/g, (sign) =>
      sign.length === 2 ? sign.slice(1) : `\\${sign}`,
    );
  return form.includes('[:') || mayTakeLong(form) ? undefined : form;
}

/**
 * Whether a pattern out of the command could keep Salidium busy over a single line. Each choice that
 * it leaves open doubles the ways through it, and each `*` allows as many as the line has signs.
 */
function mayTakeLong(form: string): boolean {
  const bare = form.replace(/\\[\s\S]|\[(?:\\[\s\S]|[^\]\\])*\]/g, 'x');
  let [depth, choices, most] = [0, 0, 0];
  for (const sign of bare) {
    if (sign === '(') depth += 1;
    else if (sign === ')') depth -= 1;
    else if (sign === '|' && depth === 0) choices = 0;
    else if (/[|?]/.test(sign)) choices += 1;
    else if (/[*+{]/.test(sign)) choices += 7;
    most = Math.max(most, choices);
  }
  return most > 16 || /\)[*+{]/.test(bare);
}

const OF_A_STEP: readonly RegExp[] = [
  // How a shell complains of a line of a script: `ci.sh: line 2: 96906 Killed: 9  npx tsc`. It says
  // so of a server too that the script stopped itself.
  /^\S+: line \d+: +(?!\d+ (?:Terminated|Hangup))/,
  // What `npx tsc` finds where TypeScript is not installed.
  /^\s*This is not the tsc command you are looking for/,
];
/** How a runner, its package manager or its shell says that it ended before it had a result. */
const BREAKS: readonly RegExp[] = [
  /^\s*(?:[\w./()[\]-]+: ){0,2}(?:error|fatal|panic|traceback|usage|abort(?:ed)?|abort trap|killed|segmentation fault|bus error|[\w.]*(?:error|exception))\b/i,
  /\bno tests? (?:files? )?(?:found|ran|to run)\b|\bnothing to test\b/i,
  /\b(?:command not found|not found: |cannot find|can't (?:find|open|resolve)|could not (?:find|resolve|load|read|open|determine)|failed to (?:load|start|resolve|parse|run)|no such file or directory|permission denied|is not recognized|module_not_found|ERR_[A-Z_]{3,})\b/i,
  // What ESLint says when it could not begin.
  /^Oops! Something went wrong! :\($/,
  /\bnpm (?:ERR!|error)|ELIFECYCLE|\bexited with (?:code|status)\b|\bexit code:? [1-9]/,
  ...OF_A_STEP,
  // Node begins so where nobody caught an error.
  /^(?:file:\/\/|node:|\/)\S*:\d+$/,
];
/** The name of a test may hold any word. */
const NAMES_A_TEST =
  /^\s*(?:[✔✓√✖✗×○↓◯⎯▶•]|ok\b|not ok\b|PASS\b|FAIL\b|# Subtest|test \S+ \.\.\. |\w+ \([\w.]+\) \.\.\. |(?=\S+ )\S*?::\S)/;
/** They complain of something else. Git does not say its name, but these words are its own. */
const NOT_OF_A_RUNNER =
  /^error: (?:pathspec '.+' did not match any file|(?:Your local changes to the following|The following untracked working tree) files would be overwritten by )|^(?:ls|cat|cp|mv|rm|rmdir|mkdir|touch|ln|chmod|[efu]?grep|rg|jq|diff|cmp|find|sed|g?awk|wc|head|tail|sort|stat|file(?!:\/\/)|curl|kill|pkill|lsof|du|tar|unzip)(?::| \()/;

const isTrouble = (line: string) =>
  BREAKS.some((form) => form.test(line)) && !NAMES_A_TEST.test(line) && !NOT_OF_A_RUNNER.test(line);

/** Whether a text says that a program broke. */
export const saysItBroke = (text: string): boolean => text.split('\n').some(isTrouble);

/** Words of a failure. */
const FAILS =
  /✖ \d+ problems?|\berror TS\d+|\b[1-9]\d* (?:(?:errors?|failed|failures?|failing|problems?)\b|issues?:)|\b(?:FAIL|FAILED|BUILD FAILURE)\b|\*\*\* \[|^(?:ℹ|#) (?:fail|cancelled) [1-9]/;
const PASSED_BY_NAME = /^\s*(?:[✔✓√○↓•]|ok\b)/;

/** Whether a line holds the words of a failure, and is not the name of a test that passed. */
export const isFailure = (line: string): boolean => FAILS.test(line) && !PASSED_BY_NAME.test(line);
export const hasFailures = (text: string): boolean => text.split('\n').some(isFailure);

/**
 * Whether a step of a script failed, by the words of a runner or of the shell. A test prints errors as
 * well, so those of other programs say nothing here.
 */
export const aStepBroke = (text: string): boolean =>
  hasFailures(text) || text.split('\n').some((line) => OF_A_STEP.some((form) => form.test(line)));

/** What may stand below the last result of a script in which nothing failed. */
const CLOSES: readonly RegExp[] = [
  // Nothing, or a rule of a table.
  /^[\s%=|-]*$/,
  // A heading in a text begins with `#` too.
  /^ℹ |^# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms|start of|end of) /,
  /^\s*(?:Start at|Duration|Time:|Snapshots?\b|Tests?\b|Test (?:Suites|Files)|Ran all test suites|Ran \d+ tests?|OK\b|All tests passed|Done in|Finished|Doc-tests|running \d+ tests?|test result: ok|Slowest|To open last HTML report|Serving HTML report)/,
  /^\s*(?:ok|\?|PASS)\s/,
  /^\s*[✔✓√○↓] /,
  /^\s*npm (?:notice|warn|WARN)\b|^\s*WARN\b|^\s*\(node:\d+\)|^\(Use `node --trace/,
  /^> /,
  // What `time` says of each program, in zsh and in bash.
  /\s\d+% cpu [\d:.]+ total$|^(?:real|user|sys)\s+(?:\d+m)?[\d.]+s?$/,
  // The table of a coverage.
  /\|.*\|.*\||^\s*(?:% Coverage|=+ Coverage|Statements|Branches|Functions|Lines)\b/,
  /^\s*(?:Checked \d+ files? in|All (?:files|matched files) (?:pass|use)|No (?:fixes applied|issues found|errors?)|Success: no issues|All checks passed|Found 0 errors|\d+ files? (?:already formatted|left unchanged))/i,
  /^\s*(?:Tasks|Cached|Packages):|^\s*g?make(?:\[\d+\])?: (?:Entering|Leaving|Nothing)|report (?:is )?(?:written|generated)/i,
];

export const closes = (line: string) => CLOSES.some((form) => form.test(line));

/**
 * The lines in which a program broke directly below a result, behind nothing but what a runner prints
 * there. It was the run itself then: it ends with an error, and its result looks good.
 */
export function breaksBelow(text: string, isResult: (part: string) => boolean): number[] {
  const lines = text.split('\n');
  return lines.flatMap((line, at) => {
    if (!isTrouble(line)) return [];
    let from = at;
    while (from > 0 && closes(lines[from - 1] ?? '')) from -= 1;
    return isResult(lines.slice(Math.max(from - 1, 0), at).join('\n')) ? [at] : [];
  });
}

/**
 * Whether nothing below the last result of a script says that a later part of it failed. `others`:
 * other steps may have printed there too, so a line that no runner prints says nothing.
 */
export const endsWell = (text: string, others: boolean): boolean =>
  !hasFailures(text) && (others ? !saysItBroke(text) : text.split('\n').every(closes));
