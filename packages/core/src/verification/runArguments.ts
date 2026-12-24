/** What the arguments of a runner say about how much of the project it checks. */

/** Options that make a runner print something about itself, or stop before it checks anything. */
const NOTHING_CHECKED =
  /(?:^|\s)(?:--version|--help|-h|--list|--listTests|--list-tests|--collect-only|--co|--no-run|--dry-run|--dry|--showConfig|--init|--print-config|--listFilesOnly|-showBuildSettings|-list|-version|-showsdks|-showdestinations)(?=\s|=|$)/;

export function reportsNothing(runner: string, text: string): boolean {
  if (NOTHING_CHECKED.test(text)) return true;
  if (runner === 'vitest') return /^vitest\s+(?:list|init|-v)(?:\s|$)/.test(text);
  if (runner === 'tsc' || runner === 'jest') return /^\S+\s+-v(?:\s|$)/.test(text);
  if (runner === 'make') return /\s(?:-n|--just-print|-q)(?:\s|$)/.test(text);
  if (runner === 'xcodebuild')
    return /\s(?:clean|archive)\s*$/.test(text) && !/\s(?:build|test)(?:\s|$)/.test(text);
  return false;
}

/** Options that choose some of the tests, whatever their value is. */
const NARROWING =
  /(?:^|\s)(?:-k|-t|-m|--grep|-g|--grep-invert|-G|--filter|--skip|-run|-skip|-?-only-testing(?::\S+)?|-?-skip-testing(?::\S+)?|--testNamePattern|--testPathPatterns?|--testPathIgnorePatterns|--tests|-Dtest|-pl|--shard|--changed|--onlyChanged|--onlyFailures|--only-changed|--last-failed|--lf|--related|--findRelatedTests|--package|--exclude|--selectProjects|--ignoreProjects|--test-name-pattern|--test-skip-pattern|--test-only|--lib|--bins?|--doc|--example|--deselect|--ignore|--testsuite|--group)(?=\s|=|$)/;

export const choosesPart = (option: string) => NARROWING.test(option);

/** Go takes the folder it stands in and nothing below, unless it is told `./...`. */
export const staysInFolder = (check: string) =>
  /^go\s+(?:test|vet|build)(?=\s|$)/.test(check) && !/(?:^|[\s/])\.\.\.(?=\s|$)/.test(check);

/** Options whose next word is a value and never a file or a name to run. */
const VALUED = new Set(
  (
    '-c --config -r --reporter --reporters --outputFile -p --project --root --rootDir --rootdir -n ' +
    '--numprocesses --dist --maxfail --tb --cov --cov-report --cov-config -o --output --outDir -j ' +
    '--jobs --workers --maxWorkers --minWorkers --pool --environment --env --testTimeout ' +
    '--test-timeout --hookTimeout --timeout -timeout --retries --retry --repeat-each -count -parallel ' +
    '-coverprofile -covermode -coverpkg -tags -cpu --features --target --profile --manifest-path ' +
    '--target-dir --message-format --color --format --formatter --logger -l --configuration ' +
    '--verbosity -v --framework --results-directory --seed --sequence --coverageReporters ' +
    '--coverageDirectory --log-level --loglevel --mode --base --browser --trace --config-file ' +
    '--package-path --scratch-path --build-path -scheme -destination -project -workspace -sdk ' +
    '-configuration -derivedDataPath -resultBundlePath -testPlan --require --ext --rulesdir ' +
    '--max-warnings --cache-location'
  ).split(' '),
);
export const takesValue = (option: string) => VALUED.has(option);
/** `-v` takes a value for dotnet only. */
const valued = (runner: string, option: string) =>
  VALUED.has(option) && (option !== '-v' || runner === 'dotnet');

/** Subcommands and other words that belong to the runner and choose nothing. */
const OWN_WORDS: Readonly<Record<string, RegExp>> = {
  unittest: /^discover$/,
  vitest: /^(?:run|watch|dev|related|bench)$/,
  playwright: /^test$/,
  cargo: /^(?:nextest|run|test)$/,
  clippy: /^clippy$/,
  'cargo-build': /^(?:build|check)$/,
  go: /^test$/,
  'go-build': /^(?:build|vet)$/,
  swift: /^test$/,
  'swift-build': /^build$/,
  dotnet: /^test$/,
  mix: /^test$/,
  gradle: /^:?(?:test|clean|build|check|assemble)$/,
  deno: /^(?:test|check|lint)$/,
  turbo: /./,
  maven: /^(?:clean|test|verify|install|package|compile)$/,
  xcodebuild: /./,
  biome: /^(?:check|lint|ci)$/,
  ruff: /^(?:check|format)$/,
  'golangci-lint': /^run$/,
  'vite-build': /^build$/,
  make: /./,
};

/** The whole project under its usual names. */
const EVERYTHING = /^(?:\.|\.\/|\.\/\.\.\.|\.\.\.|\*\*?|all)$/;
/** The folders that hold all tests of a project, by custom. */
const ALL_TESTS = /^(?:\.\/)?(?:tests?|spec|specs|__tests__)\/?$/;

// Every file of the tests, as a pattern: `tests/*.test.mjs`, `src/**/*.spec.ts`, `test_*.py`.
const ALL_BY_PATTERN =
  /^(?:\.\/)?(?:(?:tests?|specs?|__tests__)\/(?:\*\*\/)?(?:\*|test_\*|\*[._-](?:test|spec))|(?:src\/)?\*\*\/(?:test_\*|\*[._-](?:test|spec))|test_\*|\*[._-](?:test|spec))\.(?:\w+|\{[\w,]+\}|\*)$/;

/** `test:ci` runs all tests, by custom, and `test:unit` those of its name only. */
const runsAll = (script: string) =>
  script
    .split(':')
    .slice(1)
    .every((part) => /^(?:all|ci|run|once|coverage|cov|full)$/.test(part));

/**
 * Whether the arguments leave part of the project out: a file, a folder, a name or a filter. The word
 * after an option that is not known to take a value counts, because claiming a subset is the safer error.
 */
export function isNarrowed(runner: string, method: string, text: string): boolean {
  if (NARROWING.test(text)) return true;
  // One project of the settings, not another folder as for the compiler.
  const script = runner === 'npm-script';
  const ofTests = /^(?:vitest|playwright)$/.test(runner) || (script && method === 'test');
  if (ofTests && /\s--project(?=\s|=)/.test(text)) return true;
  // The short forms of `--onlyChanged` and `--onlyFailures`.
  if ((runner === 'jest' || (script && method === 'test')) && /\s-[of](?=\s|$)/.test(text))
    return true;
  // `discover -s tests` looks in the usual place; another folder or pattern is a part.
  if (runner === 'unittest' && /\s(?:-p|--pattern)(?=\s|=)/.test(text)) return true;
  let words = text.split(/\s+/).slice(1);
  if (script) {
    // `npm run test:unit -- a.test.ts`: the manager's own words end at the script's name.
    const at = words.findIndex((word) => word !== 'run' && !word.startsWith('-'));
    if (method === 'test' && !runsAll(words[at] ?? '')) return true;
    words = words.slice(at + 1).filter((word) => word !== '--');
  }
  if (runner === 'deno' && words[0] === 'task') {
    if (!runsAll(words[1] ?? '')) return true;
    words = words.slice(2);
  }
  const own = OWN_WORDS[runner];
  for (let i = 0; i < words.length; i += 1) {
    const word = (words[i] ?? '').replace(/^["']|["']$/g, '');
    if (word === '' || word === '--') continue;
    if (word.startsWith('-')) {
      if (word.includes('=')) continue;
      if (valued(runner, word)) i += 1;
      // A module path of Go or a package of cargo behind `-p` names one part.
      if (word === '-p' && /^cargo|^clippy/.test(runner)) return true;
      continue;
    }
    if (own?.test(word) || EVERYTHING.test(word) || /\/\.\.\.$/.test(word)) {
      if (/\/\.\.\.$/.test(word) && word !== './...') return true;
      continue;
    }
    if (method === 'test' && (ALL_TESTS.test(word) || ALL_BY_PATTERN.test(word))) continue;
    return true;
  }
  return false;
}

/** A file of the project that checks something, by its name: `scripts/check.sh`, `run-tests.py`. */
const CHECKS_BY_NAME =
  /(?:^|[._-])(?:run)?(?:tests?|checks?|verify|validate|ci|specs?|suite|e2e|qa)(?=[._-]|$)/i;
const PROGRAM_FILE = /\.(?:sh|bash|zsh|py|rb|pl|php|[cm]?[jt]s)$/;
const INTERPRETER = /^(?:(?:ba|z|da|k)?sh|python[\d.]*|node|ruby|perl|php|tsx|ts-node)$/;
/** A quick look for such a name anywhere in a command. */
export const MAY_NAME_A_SCRIPT = /(?:tests?|checks?|verify|validate|ci|specs?|suite|e2e|qa)\b/i;

/** The script of the project that a step starts, when its name says that it checks something. */
export function checkingScript(step: string): string | undefined {
  const all = step.split(/\s+/).map((word) => word.replace(/["']/g, ''));
  const words = all.slice(all.findIndex((word) => !/^\w+=/.test(word)));
  const [program = ''] = words;
  const path = INTERPRETER.test(program.replace(/^.*\//, ''))
    ? words.slice(1).find((word) => !word.startsWith('-'))
    : program;
  if (!path || !(PROGRAM_FILE.test(path) || (path === program && path.includes('/'))))
    return undefined;
  return CHECKS_BY_NAME.test(path.replace(/^.*\//, ''))
    ? path.replace(/^(?:\.\/)+/, '')
    : undefined;
}

/** The script among the steps of a run, which may be put together from several. */
export function scriptOfRun(check: string): string | undefined {
  for (const step of check.split(' + ')) {
    const script = checkingScript(step);
    if (script) return script;
  }
  return undefined;
}

/**
 * Whether a run of a part may have looked at a file. A test names what it tests in its own name, by
 * custom. Where the run names no file and no folder, nobody can tell which part it was.
 */
export function mayLookAt(check: string, path: string): boolean {
  // What a script looks at is written in the script.
  if (scriptOfRun(check)) return true;
  const named = check
    .split(/\s+/)
    .slice(1)
    .map((word) => word.replace(/["']/g, '').replace(/::.*$/, ''))
    .filter((word) => !word.startsWith('-') && /\/|\.\w+$/.test(word));
  return (
    named.length === 0 ||
    named.some((word) => {
      // A pattern holds what stands under the folder before it.
      const place = word
        .replace(/^(?:\.{1,2}(?:\/|$))+/, '')
        .replace(/(?:^|\/)[^/]*[*?[{].*$/, '')
        .replace(/\/(?:\.\.\.)?$/, '');
      if (place === '') return true;
      const [, file] = /([^/]+)\.\w+$/.exec(place) ?? [];
      // The last part of a filter may be the beginning of a name.
      if (file === undefined) return /test|spec/i.test(place) || `/${path}`.includes(`/${place}`);
      const subject = file.replace(/^test_|(?:[._-](?:test|spec)|Tests?|Spec)$/g, '');
      return subject.length > 0 && path.includes(subject);
    })
  );
}
