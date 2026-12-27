import { maskHeredocs } from '../heredocs.ts';
import type { CommandWrites } from '../shell/commandWrites.ts';
import { looksByName, runsUnread } from '../shell/programsOfTheProject.ts';
import { onlyLooks, scriptOnlyReads } from '../shell/programsThatLook.ts';
import { spend } from '../shell/readingSteps.ts';
import type { VerificationMethod } from '../state/runState.ts';
import { beginOf, subjectOf } from './commitMessage.ts';
import { resolveFolder } from './folders.ts';
import { checkingScript, isNarrowed, MAY_NAME_A_SCRIPT, reportsNothing } from './runArguments.ts';

export interface CommandClassification {
  method: VerificationMethod;
  runner: string;
  /** partial: filters/paths narrow the run; unknown: cannot tell (e.g. `npm test` script). */
  scope: 'full' | 'partial' | 'unknown';
  /** Watch mode never counts as verification. */
  watch: boolean;
}

/** One check of a command, with what its place in the command says about its result. */
export interface PlannedCheck extends CommandClassification {
  /** The check itself, as `npm test`, without wrappers and folders. */
  check: string;
  /** Where it runs. Null: the command names a place that cannot be read. Absent: not known. */
  folder?: string | null;
  /** Where in the command it stands. */
  place: number;
  /** What after the check can hide its result from the exit code of the whole command. */
  hiddenBy?: 'pipe' | 'fallback' | 'next-command' | 'background' | 'negation';
  /** It stands after `||`, so a command that succeeds may have left it out. */
  maybeSkipped?: true;
  /** A script of the project, whose name says that it checks something. What it runs is not known. */
  script?: true;
  /** Whether a step before it, other than setting up, can have made the command fail. */
  afterOtherWork: boolean;
}

interface RunnerRule {
  runner: string;
  method: VerificationMethod;
  /** Matches against the first meaningful command segment (pipes/&& are split). */
  pattern: RegExp;
  scopeUnknown?: boolean;
}

/**
 * Deterministic classification of a shell command into a verification method + runner.
 * Only recognized runners produce Verification objects; everything else is just a command.
 * Matching is against the *command word* of each pipeline segment (after stripping env
 * assignments and launcher prefixes like `npx`/`pnpm exec`/`python -m`), so a runner name that
 * merely appears as an argument (`pnpm add -D vitest`, `rg pytest src`) never counts.
 * Order matters: earlier rules win.
 */
const RULES: RunnerRule[] = [
  { runner: 'vitest', method: 'test', pattern: /^vitest(\s|$)/ },
  { runner: 'jest', method: 'test', pattern: /^jest(\s|$)/ },
  { runner: 'playwright', method: 'test', pattern: /^playwright\s+test(\s|$)/ },
  { runner: 'mocha', method: 'test', pattern: /^mocha(\s|$)/ },
  { runner: 'pytest', method: 'test', pattern: /^(pytest|py\.test)(\s|$)/ },
  { runner: 'unittest', method: 'test', pattern: /^unittest(\s|$)/ },
  { runner: 'cargo', method: 'test', pattern: /^cargo\s+(nextest\s+run|test)(\s|$)/ },
  { runner: 'go', method: 'test', pattern: /^go\s+test(\s|$)/ },
  {
    runner: 'xcodebuild',
    method: 'test',
    pattern: /^xcodebuild\b.*\stest(-without-building)?(\s|$)/,
  },
  { runner: 'swift', method: 'test', pattern: /^swift\s+test(\s|$)/ },
  { runner: 'dotnet', method: 'test', pattern: /^dotnet\s+test(\s|$)/ },
  { runner: 'rspec', method: 'test', pattern: /^rspec(\s|$)/ },
  { runner: 'phpunit', method: 'test', pattern: /^phpunit(\s|$)/ },
  { runner: 'mix', method: 'test', pattern: /^mix\s+test(\s|$)/ },
  {
    runner: 'gradle',
    method: 'test',
    pattern:
      /^gradlew?\s+(?!(?:.*\s)?(?:-x\s*|--exclude-task[\s=]+)(?::?[\w-]+:)*test(?=\s|$))(?:\S+\s+)*?(?<!\s-x\s+|--exclude-task\s+)(?::[\w:-]+:)?(?:test(?:[A-Z]\w*)?|check)(?=\s|$)/,
  },
  {
    runner: 'maven',
    method: 'test',
    pattern:
      /^mvnw?\s+(?!.*-D(?:skipTests|maven\.test\.skip)(?:=true)?(?=\s|$))(?:\S+\s+)*?(?:test|verify|package|install)(?=\s|$)/,
  },
  { runner: 'deno', method: 'test', pattern: /^deno\s+test(\s|$)/ },
  {
    runner: 'deno',
    method: 'test',
    pattern: /^deno\s+task\s+test(?::[\w:-]+)?(\s|$)/,
    scopeUnknown: true,
  },
  { runner: 'turbo', method: 'test', pattern: task('test'), scopeUnknown: true },
  { runner: 'node-test', method: 'test', pattern: /^node\s+(--[^\s]+\s+)*--test(\s|$)/ },
  { runner: 'tsc', method: 'typecheck', pattern: /^tsc(\s|$)/ },
  { runner: 'mypy', method: 'typecheck', pattern: /^mypy(\s|$)/ },
  { runner: 'pyright', method: 'typecheck', pattern: /^pyright(\s|$)/ },
  { runner: 'deno', method: 'typecheck', pattern: /^deno\s+check(\s|$)/ },
  {
    runner: 'turbo',
    method: 'typecheck',
    pattern: task('typecheck|type-check|tsc'),
    scopeUnknown: true,
  },
  { runner: 'eslint', method: 'lint', pattern: /^eslint(\s|$)/ },
  { runner: 'biome', method: 'lint', pattern: /^biome\s+(check|lint|ci)(\s|$)/ },
  { runner: 'ruff', method: 'lint', pattern: /^ruff\s+(check|format\s+--check)(\s|$)/ },
  { runner: 'clippy', method: 'lint', pattern: /^cargo\s+clippy(\s|$)/ },
  { runner: 'golangci-lint', method: 'lint', pattern: /^golangci-lint\s+run(\s|$)/ },
  { runner: 'deno', method: 'lint', pattern: /^deno\s+lint(\s|$)/ },
  { runner: 'turbo', method: 'lint', pattern: task('lint'), scopeUnknown: true },
  { runner: 'turbo', method: 'build', pattern: task('build'), scopeUnknown: true },
  {
    runner: 'gradle',
    method: 'build',
    pattern: /^gradlew?\s+(?:\S+\s+)*?(?::[\w:-]+:)?(?:build|assemble\w*)(?=\s|$)/,
  },
  {
    runner: 'maven',
    method: 'build',
    pattern: /^mvnw?\s+(?:\S+\s+)*?(?:compile|package|install|verify)(?=\s|$)/,
  },
  { runner: 'cargo-build', method: 'build', pattern: /^cargo\s+(build|check)(\s|$)/ },
  { runner: 'go-build', method: 'build', pattern: /^go\s+(build|vet)(\s|$)/ },
  { runner: 'xcodebuild', method: 'build', pattern: /^xcodebuild(\s|$)/ },
  { runner: 'swift-build', method: 'build', pattern: /^swift\s+build(\s|$)/ },
  { runner: 'vite-build', method: 'build', pattern: /^vite\s+build(\s|$)/ },
  { runner: 'make', method: 'test', pattern: /^g?make\s+([^\s]+\s+)*(test|tests|check)(\s|$)/ },
  { runner: 'make', method: 'lint', pattern: /^g?make\s+([^\s]+\s+)*lint(\s|$)/ },
  { runner: 'make', method: 'typecheck', pattern: /^g?make\s+([^\s]+\s+)*type-?check(\s|$)/ },
  { runner: 'make', method: 'build', pattern: /^g?make(\s+-\S+)*(\s+(all|build|compile))?\s*$/ },
  // Package-manager scripts: intent is clear, runner is unknown until output is parsed.
  {
    runner: 'npm-script',
    method: 'test',
    pattern: /^(npm|pnpm|yarn|bun)\s+(run\s+)?test(:[\w:-]+)?(\s|$)/,
    scopeUnknown: true,
  },
  {
    runner: 'npm-script',
    method: 'typecheck',
    pattern: /^(npm|pnpm|yarn|bun)\s+(run\s+)?(typecheck|type-check|tsc)(\s|$)/,
    scopeUnknown: true,
  },
  {
    runner: 'npm-script',
    method: 'lint',
    pattern: /^(npm|pnpm|yarn|bun)\s+(run\s+)?lint(\s|$)/,
    scopeUnknown: true,
  },
  {
    runner: 'npm-script',
    method: 'build',
    pattern: /^(npm|pnpm|yarn|bun)\s+(run\s+)?build(\s|$)/,
    scopeUnknown: true,
  },
  // What it checks is the project's secret, so a pass vouches for nothing. A failure still counts.
  {
    runner: 'npm-script',
    method: 'other',
    pattern:
      /^(npm|pnpm|yarn|bun)\s+(?:run\s+(?:checks?|ci)|(?:run\s+)?(?:check|verify|validate))(?::[\w:-]+)?(\s|$)/,
    scopeUnknown: true,
  },
];

/** Most steps fit none of them, and one pattern says so faster than fifty. */
const ANY_RULE = new RegExp(RULES.map(({ pattern }) => pattern.source).join('|'));

/** A task that turbo runs in every package, alone or among others. */
function task(names: string): RegExp {
  return new RegExp(`^turbo\\s+(?:run\\s+)?(?:\\S+\\s+)*?(?:${names})(?=\\s|$)`);
}

/** The first words of all the rules above. */
const NAMES_A_RUNNER = new RegExp(
  `\\b(?:${[
    'vitest|jest|playwright|mocha|pytest|py\\.test|unittest|cargo|go|xcodebuild|swift|dotnet|rspec',
    'phpunit|mix|gradlew?|mvnw?|deno|turbo|node|tsc|mypy|pyright|eslint|biome|ruff|golangci-lint|vite|g?make',
    'npm|pnpm|yarn|bun',
  ].join('|')})\\b`,
);

const WATCH =
  /(^|\s)(--watch(?!=false)(=\S+)?|--watchAll(?!=false)|-w)(\s|$)|^(?:npm|pnpm|yarn|bun|deno)\s+(?:run\s+|task\s+)?\w+(?::[\w-]+)*:watch(?=[:\s]|$)/;

/** Package-manager script names that are commands themselves, not binaries to unwrap. */
const PM_SCRIPTS = new Set([
  'run',
  'test',
  'lint',
  'build',
  'typecheck',
  'type-check',
  'start',
  'dev',
  'exec',
  'dlx',
  'x',
  'add',
  'install',
  'i',
  'remove',
  'rm',
  'update',
  'up',
  'create',
  'init',
  'publish',
  'link',
  'why',
  'ls',
  'list',
  'outdated',
  'audit',
  'view',
  'info',
  'config',
  'cache',
  'store',
  'setup',
  'env',
  'patch',
  't',
  'tst',
  'check',
  'verify',
  'validate',
]);

/** Programs that run the command given to them, with the number of plain words they take first. */
const WRAPPERS: Readonly<Record<string, { words: number; valued: string }>> = {
  timeout: { words: 1, valued: '-k -s --signal --kill-after' },
  gtimeout: { words: 1, valued: '-k -s --signal --kill-after' },
  time: { words: 0, valued: '-f -o' },
  env: { words: 0, valued: '-u -C --unset --chdir' },
  nice: { words: 0, valued: '-n' },
  nohup: { words: 0, valued: '' },
  stdbuf: { words: 0, valued: '-i -o -e' },
  caffeinate: { words: 0, valued: '-t -w' },
  command: { words: 0, valued: '' },
  exec: { words: 0, valued: '-a' },
  sudo: { words: 0, valued: '-u -g' },
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Steps that set the shell up and do not count as work of their own. */
const SETUP =
  /^(cd|pushd|popd|export|source|\.|set|unset|echo|printf|mkdir|true|:|ulimit|umask|nvm|fnm|corepack|ls|pwd|sleep|which)(\s|$)/;

interface Words {
  text: string;
  /** The program as it was written, with its folder. */
  program?: string;
  /** Folder options read on the way, in order. */
  folders: string[];
  narrowed: boolean;
  /** The manager and the packages it was told to run in, as `pnpm --filter api`. */
  packages?: string;
  /** Variables set for it that may change what it checks, as `E2E=1`. */
  settings: string[];
}

/** Removes redirections, brackets and a trailing `&`, which are the shell's and not the check's. */
function shellFree(segment: string): string {
  return segment
    .replace(/(?:&|\d)?>>?\s*(?:&\d|[^\s;|&]+)|<\s*[^\s;|&<]+/g, ' ')
    .replace(/^[\s({!]+/, '')
    .replace(/(?<![\s)}&])[\s)}&]+$/, '')
    .trim();
}

/** The options package managers take before or beside a script, which say where and what it runs. */
function readManagerOptions(tokens: string[], words: Words): string[] {
  const manager = tokens[0] ?? '';
  const out = [manager];
  const choose = (...chosen: string[]) => {
    words.packages = [words.packages ?? manager, ...chosen].join(' ');
  };
  let rest = false;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i] ?? '';
    if (token === '--' || rest) {
      rest = true;
      out.push(token);
      continue;
    }
    const [name = '', inline] = token.split(/=(.*)/s);
    const value = () => inline ?? tokens[++i] ?? '';
    if (/^(--prefix|--dir|--cwd|-C)$/.test(name)) words.folders.push(value());
    else if (
      /^(--filter|--filter-prod|-F|--workspace)$/.test(name) ||
      (name === '-w' && manager === 'npm')
    ) {
      choose(manager === 'npm' ? '-w' : '--filter', value());
      words.narrowed = true;
    } else if (manager === 'yarn' && token === 'workspace' && out.length === 1) {
      i += 1;
      choose('workspace', tokens[i] ?? '');
      words.narrowed = true;
    } else if (manager === 'yarn' && token === 'workspaces' && out.length === 1) {
      if (tokens[i + 1] === 'foreach') i += 1;
      choose('workspaces');
    } else if (/^(?:-r|--recursive|--workspaces|-ws)$/.test(name) && manager !== 'yarn') {
      choose('-r');
    } else if (
      token.startsWith('-') &&
      !out.some((t) => !t.startsWith('-') && t !== manager && t !== 'run')
    ) {
      // An option of the manager itself, such as `-r`, or `-s` in `npm run -s test`.
    } else out.push(token);
  }
  if (/^(?:t|tst)$/.test(out[1] ?? '') && /^(?:npm|pnpm)$/.test(manager)) out[1] = 'test';
  return out;
}

/** Variables that change what a run prints or where it finds its programs, not what it checks. */
const HARMLESS_VARIABLE =
  /^(?:CI|NO_COLOR|FORCE_COLOR|CLICOLOR\w*|TERM|COLUMNS|LINES|LANG|LC_\w+|PATH|HOME|TMPDIR|NODE_ENV=test$|NODE_OPTIONS=["']?(?:\s*--(?:max-old-space-size|max-semi-space-size|stack-size|no-warnings|trace-warnings|no-deprecation|enable-source-maps|experimental-vm-modules)(?:=\d+)?)+["']?$|PYTHONPATH|npm_config_\w+|PYTHONUNBUFFERED|PYTHONDONTWRITEBYTECODE|RUST_BACKTRACE|DEBUG|NODE_NO_WARNINGS|PAGER|GIT_PAGER)(?:=|$)/;

/** One segment as "<command word> <args>", without assignments, wrappers and launchers. */
function normalize(segment: string): Words | undefined {
  const words: Words = { text: '', folders: [], narrowed: false, settings: [] };
  const assign = () => {
    const word = tokens.shift() ?? '';
    if (!HARMLESS_VARIABLE.test(word)) words.settings.push(word);
  };
  // A value in quotes may hold spaces: `NODE_OPTIONS="--a --b" npx jest`.
  let tokens: string[] = shellFree(segment).match(/(?:\\ |"[^"]*"|'[^']*'|\S)+/g) ?? [];
  for (let guard = 0; guard < 8; guard += 1) {
    while (ASSIGNMENT.test(tokens[0] ?? '')) assign();
    const t0 = tokens[0] ?? '';
    const t1 = tokens[1] ?? '';
    const wrapper = Object.hasOwn(WRAPPERS, t0) ? WRAPPERS[t0] : undefined;
    if (wrapper && tokens.length > 1) {
      tokens.shift();
      let plain = wrapper.words;
      while (tokens.length > 0) {
        const t = tokens[0] ?? '';
        if (t.startsWith('-')) {
          tokens.shift();
          if (wrapper.valued.split(' ').includes(t)) {
            const value = tokens.shift() ?? '';
            if (t === '-C' || t === '--chdir') words.folders.push(value);
          }
        } else if (ASSIGNMENT.test(t)) assign();
        else if (plain > 0) {
          plain -= 1;
          tokens.shift();
        } else break;
      }
      continue;
    }
    if (/^(npm|pnpm|yarn|bun)$/.test(t0)) tokens = readManagerOptions(tokens, words);
    const m1 = tokens[1] ?? '';
    if (t0 === 'npx' || t0 === 'bunx' || t0 === 'yarn') {
      if (t0 === 'yarn' && (PM_SCRIPTS.has(m1) || m1.includes(':') || !m1)) break;
      tokens.shift();
      while (tokens[0]?.startsWith('-')) {
        // `npx -p typescript tsc`: the package is a value, not the command.
        if (/^(-p|--package)$/.test(tokens.shift() ?? '')) tokens.shift();
      }
      continue;
    }
    if (/^(pnpm|npm|bun)$/.test(t0) && /^(exec|dlx|x)$/.test(m1)) {
      tokens.splice(0, tokens[2] === '--' ? 3 : 2);
      continue;
    }
    if (t0 === 'pnpm' && m1 && !PM_SCRIPTS.has(m1) && !m1.includes(':')) {
      tokens.shift(); // pnpm <bin> runs a local binary directly
      continue;
    }
    if (/^python[\d.]*$/.test(t0.slice(t0.lastIndexOf('/') + 1)) && t1 === '-m') {
      tokens.splice(0, 2);
      continue;
    }
    if ((t0 === 'bundle' && t1 === 'exec') || (/^(poetry|uv|pipenv)$/.test(t0) && t1 === 'run')) {
      tokens.splice(0, 2);
      continue;
    }
    if (/^(g?make|go|cargo)$/.test(t0) && t1 === '-C') {
      words.folders.push(tokens[2] ?? '');
      tokens.splice(1, 2);
      continue;
    }
    break;
  }
  const head = tokens[0];
  if (!head) return undefined;
  words.program = head;
  // `"-DskipTests"` and `-x 'test'` are what they are without the quotes.
  const rest = tokens.slice(1).map((token) => token.replace(/^(["'])([\w=:.,/@+-]+)\1$/, '$2'));
  words.text = [head.slice(head.lastIndexOf('/') + 1), ...rest].join(' ');
  return words;
}

/** Options that point a runner at another project than the folder it was started in. */
const PROJECT_OPTION =
  /(?:^|\s)(?:--manifest-path|--project|-p|--root|--rootDir|--rootdir|--package-path)(?:=|\s+)(\S+)/;

function projectFolder(runner: string, text: string): string | undefined {
  if (!/^(tsc|cargo|cargo-build|clippy|vitest|jest|pytest|swift|swift-build)$/.test(runner))
    return undefined;
  const target = PROJECT_OPTION.exec(text)?.[1]?.replace(/^["']|["']$/g, '');
  if (!target || !/[./]/.test(target)) return undefined;
  if (!/\.(json|toml)$/.test(target)) return target;
  return target.includes('/') ? target.slice(0, target.lastIndexOf('/')) : '.';
}

/** What opens a block or a bracket before the program of a step. */
const OPENS_BLOCK =
  /^(?:[\s({!]+|(?:if|then|elif|else|do|while|until|time)(?=\s|$)|[\w-]+\s*\(\)\s*\{)+/;
const SETS_OR_ENDS = /^(?:\w+=(?:\S*|\$\(.*\))\s*$|[)}]|$)/;
/** What finds files, and gives them to the program that stands here. A quoted option is blank. */
const GIVES_FILES_TO =
  /^(?:(?:find|fd)\s.*?\s-(?:exec(?:dir)?|ok(?:dir)?|x|X)|xargs(?:\s+-(?:[0rtp]+|[nPILsd](?:\s{2,}|\s*\S+)))*)\s+(\S.*)$/;
const PRINTS_INTO_A_FILE = /(?:^|[^&\d>=-])>>?(?!\s*(?:&|\/dev\/))/;
/** A check that was told to repair what it finds, or to take over what the program does now. */
const CHECK_THAT_WRITES = /\s(?:-u|--?(?:[a-z]+-)?update\S*|--fix\S*|--write|--apply)(?=\s|$)/;

/** Programs that change the files in their words and no other one, and Git, whose commands are known. */
const NAMES_ITS_FILES =
  /^(?:(?:cp|mv|rm|sed|touch|tee|cat|echo|printf)\s|git\s+(?:-C\s+\S+\s+)?(?:rm|mv|clean|restore|checkout|switch|reset|stash|apply|am|pull|merge|rebase|cherry-pick|revert)(?=\s|$))/;
const SETTINGS = /^(?:\w+=(?!\$\()\S*\s+)+(?=\S)/;

/** What the shell runs inside a text. In single quotes and quoted here-documents it runs nothing. */
function runInside(whole: string): string[] {
  spend(whole.length);
  if (!/[$<>]\(|`/.test(whole)) return [];
  const blank = (text: string) => text.replace(/[^\n]/g, ' ');
  const text = maskHeredocs(whole, (body) =>
    /^<<-?\s*['"]/.test(body) ? blank(body) : body,
  ).replace(/\\[\s\S]|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*'/g, (quoted) =>
    quoted.startsWith("'") ? blank(quoted) : quoted,
  );
  const inside = /[$<>]\((?!\()((?:[^()]|\([^()]*\)){1,4000})\)|(?<!\\)`([^`]+)(?<!\\)`/g;
  return [...text.matchAll(inside)].map(([, a, b]) => a ?? b ?? '');
}

/** A check that repairs nothing. A build writes its output. */
function onlyChecks(text: string): boolean {
  const [program = '', ...args] = text.split(/\s+/);
  return (
    RULES.some((rule) => rule.method !== 'build' && rule.pattern.test(text)) &&
    !CHECK_THAT_WRITES.test(` ${text}`) &&
    runsUnread(program, args) === undefined
  );
}

/** Whether a program is the project's own: it stands in a folder where none are installed. */
function isOwn(words: Words | undefined): boolean {
  const program = words?.program ?? '';
  return (
    program.includes('/') &&
    !/^(?:\/(?:usr|bin|sbin|opt)\/|(?:\S*\/)?(?:node_modules\/\.bin|\.?venv\/bin)\/)/.test(program)
  );
}

type Step = Pick<CommandSegment, 'whole' | 'masked'>;

/** A step and those that start while it goes on: `npm start & npx jscodeshift src`. */
function sideBySide({ whole, masked }: Step): Step[] {
  const parts: Step[] = [];
  let from = 0;
  for (const { index } of masked.matchAll(/(?<![&<>|])&(?![&>\d])/g)) {
    parts.push({ whole: whole.slice(from, index), masked: masked.slice(from, index) });
    from = index + 1;
  }
  return [...parts, { whole: whole.slice(from), masked: masked.slice(from) }];
}

/** `isRead`: every file that this step writes is known from its words. */
function works({ whole, masked }: Step, isRead: boolean): boolean {
  spend(50 + whole.length);
  const parts = sideBySide({ whole, masked });
  if (parts.length > 1) return parts.some((part) => works(part, isRead));
  const step = masked.replace(OPENS_BLOCK, '').trim().replace(SETTINGS, '');
  const inner =
    /^(?:ba|z)?sh\s+-\w*c(?=\s|$)/.test(step) && /\s-\w*c\s+(["'])([\s\S]*)\1/.exec(whole)?.[2];
  if (inner) return splitSegments(inner).some((part) => works(part, false));
  const given = GIVES_FILES_TO.exec(step)?.[1];
  if (given) return works({ whole: given, masked: given }, false);
  // Without `npx`, `timeout` and their like, and without redirections.
  const words = normalize(step);
  const plain = words?.text ?? step;
  const looks =
    SETS_OR_ENDS.test(step) ||
    onlyLooks(step, whole) ||
    (!isOwn(words) && onlyLooks(plain, whole)) ||
    looksByName(plain.split(/\s+/)) ||
    onlyChecks(plain) ||
    (isRead && NAMES_ITS_FILES.test(step));
  if (!looks || (!isRead && PRINTS_INTO_A_FILE.test(step))) return true;
  // `echo "$(python3 fix.py)"` runs the script.
  return runInside(whole).some((text) => splitSegments(text).some((part) => works(part, false)));
}

interface WritingStep {
  text: string;
  place: number;
  /** The step with its quoted texts. Absent for a build, which writes only its own output. */
  whole?: string;
  /** `commandWrites` tells what it runs. */
  isOpen?: true;
}

/** The steps that may have written files, in order, with the place a change of theirs has. */
function writingSteps(
  command: string,
  planned: readonly PlannedCheck[],
  writes?: CommandWrites,
): WritingStep[] {
  const checks = new Map(planned.map((check) => [check.place, check.method]));
  return splitSegments(command).flatMap((segment, index, all) => {
    const place = segment.place + segment.masked.search(/\S|$/);
    const textOf = ({ masked }: Step) => masked.replace(OPENS_BLOCK, '').trim();
    const text = textOf(segment);
    const method = checks.get(place);
    if (method === undefined) {
      const end = all[index + 1]?.place ?? command.length;
      const isOpen = writes?.unread.some((one) => one.place >= segment.place && one.place < end);
      const isRead = writes !== undefined && !isOpen;
      const part = sideBySide(segment).find((one) => works(one, isRead));
      if (!part) return [];
      return [{ text: textOf(part), place, whole: part.whole, ...(isOpen ? { isOpen } : {}) }];
    }
    // What a check writes is there when it ends, so its own result holds for it, and no earlier one.
    if (CHECK_THAT_WRITES.test(` ${text}`))
      return [{ text, place: place - 1, whole: segment.whole }];
    return method === 'build' ? [{ text, place: place - 1 }] : [];
  });
}

/** Programs whose next word says what they do. */
const HAS_COMMANDS =
  /^(?:git|gh|npm|pnpm|yarn|bun|docker|podman|kubectl|cargo|go|dart|dotnet|flutter|mix|rails|php|composer|bundle|terraform|poetry|uv|pip3?|brew|ng|ast-grep|sg)$/;

/** What a step runs, for a person: `jscodeshift`, `dart fix`, `bin/export`. */
function programOf(text: string, whole = text): string {
  // `"/Applications/My Tool" --all`
  const quoted = /^[\s({!]*(["'])([^"'\n]{1,200})\1/.exec(whole)?.[2];
  if (quoted) return quoted.slice(quoted.lastIndexOf('/') + 1);
  const given = GIVES_FILES_TO.exec(text)?.[1];
  if (given) return programOf(given);
  const words = normalize(
    text.replace(/^(?:\w+=(?:\$\([^()]*\)|\S*)\s+)+/, '').replace(/^git\s+-C\s+\S+/, 'git'),
  );
  const [program = '', word = ''] = words?.text.split(/\s+/) ?? [];
  const name = isOwn(words) ? (words?.program ?? '') : program;
  if (!/^[\w@.~/][\w@.+/-]{0,80}$/.test(name)) return 'a command';
  return HAS_COMMANDS.test(name) && /^[\w:.-]+$/.test(word) ? `${name} ${word}` : name;
}

/**
 * What in a command may have changed files that its words do not name, as `jscodeshift` or
 * `npm run codegen`. Nothing for a command that only looks, checks, or changes what it names.
 */
export function unnamedWriters(
  command: string,
  from?: string,
  writes: CommandWrites = { files: [], unread: [] },
): string[] {
  return writersAmong(writingSteps(command, plannedChecks(command, from), writes), writes);
}

function writersAmong(steps: readonly WritingStep[], writes: CommandWrites): string[] {
  const names = writes.unread.map(({ what }) => what);
  for (const step of steps) {
    if (step.whole === undefined || step.isOpen) continue;
    if (!scriptOnlyReads(step.whole.replace(OPENS_BLOCK, '')))
      names.push(programOf(step.text, step.whole));
  }
  return [...new Set(names)];
}

/**
 * Where the last step stands that may have written a file which the words of the command do not
 * name. A file that changed while the command ran can have been changed as late as there. `writes`
 * is what the words do name.
 */
export function lastWorkingStep(
  command: string,
  planned: readonly PlannedCheck[],
  writes: CommandWrites = { files: [], unread: [] },
): number | undefined {
  return writingSteps(command, planned, writes).at(-1)?.place;
}

/** A redirection or `tee`, and the options of runners that name a file for the report. */
const PRINTS_INTO =
  /(?:(?:^|[^&<>=-])>>?|\stee(?:\s+-\w+)*\s|\s--?(?:outputFile(?:\.\w+)?|output-file|junit-?xml|coverprofile|cpuprofile|memprofile|report-file|o)[=\s])\s*([^\s;|&<>()=]*\.\w+)/gi;
const CODE =
  /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|vue|svelte|css|scss)$/;

/** The files, as the command names them, into which its checks print or report. Never code. */
export function checkOutputs(command: string, planned: readonly PlannedCheck[]): string[] {
  if (planned.length === 0) return [];
  const segments = splitSegments(command);
  return planned.flatMap(({ place }) => {
    spend(segments.length);
    const first = segments.findLastIndex((segment) => segment.place <= place);
    let last = first;
    while (segments[last]?.joint === '|') last += 1;
    const text = segments.slice(first, last + 1).map(({ masked }) => masked);
    return [...text.join(' | ').matchAll(PRINTS_INTO)]
      .map(([, file = '']) => file.replace(/^(?:\.{1,2}\/)+|^.*\$[^/]*\//, ''))
      .filter((file) => !CODE.test(file));
  });
}

const BY_GIT = /^git\s+(?:-\S+\s+(?:\S+\s+)?)?(?!apply\b)/;
const INSTALLS = /^(?:npm|pnpm|yarn|bun)\s+(?:ci|i|install)\b|^(?:pip3?|uv|poetry|bundle)\s/;

/** Whether the agent's own work can have written files in a command that also moves files with Git. */
export function worksBesideGit(command: string, planned: readonly PlannedCheck[]): boolean {
  return writingSteps(command, planned).some(
    ({ text }) => !BY_GIT.test(text) && !INSTALLS.test(text),
  );
}

/** What a command says that is too long to keep whole, read before it is cut. */
export interface CommandReading {
  /** Also the scripts that may be checks. */
  checks: PlannedCheck[];
  /** The files that `checkOutputs` tells. */
  outputs: string[];
  git: GitWork;
  worksBesideGit: boolean;
  lastWorkingStep?: number;
  /** What `unnamedWriters` tells, when there is any. */
  writers?: string[];
}

export function readCommand(
  command: string,
  from: string | undefined,
  writes: CommandWrites,
): CommandReading {
  const all = plannedChecks(command, from, true);
  const checks = all.some((check) => check.script) ? plannedChecks(command, from) : all;
  const steps = writingSteps(command, checks, writes);
  const lastStep = steps.at(-1)?.place;
  const writers = writersAmong(steps, writes);
  return {
    checks: all,
    outputs: checkOutputs(command, checks),
    git: detectGitWork(command, from),
    worksBesideGit: worksBesideGit(command, checks),
    ...(lastStep === undefined ? {} : { lastWorkingStep: lastStep }),
    ...(writers.length > 0 ? { writers } : {}),
  };
}

const count = (text: string, mark: RegExp) => text.match(mark)?.length ?? 0;

const A_SCRIPT: RunnerRule = { runner: 'script', method: 'test', pattern: /./ };

/**
 * Every check a command runs, in order. `from` is the folder the shell starts in. With `scripts`,
 * also the scripts of the project that may be checks, which only their output can show.
 */
export function plannedChecks(command: string, from?: string, scripts = false): PlannedCheck[] {
  // Without the name of a program that checks something there is no check, whatever the rest says.
  if (!NAMES_A_RUNNER.test(command) && !(scripts && MAY_NAME_A_SCRIPT.test(command))) return [];
  const segments = splitSegments(command);
  // Each is searched for the name of every program that checks something.
  spend(command.length + 50 * segments.length);
  let stops = false;
  let pipefail = false;
  const out: PlannedCheck[] = [];
  let here: string | null | undefined = from || undefined;
  let afterOtherWork = false;
  let maybe = false;
  /** The last segment so far with words in it, or in front of a `||`. */
  let last = 0;
  /** How many brackets are open since a `||` before the first of them. */
  let group = 0;
  segments.forEach((segment, index) => {
    if (/^\s*set\s/.test(segment.masked)) {
      const { masked } = segment;
      if (/\s-[a-z]*e|-o\s+errexit/.test(masked)) stops = true;
      else if (/\s\+[a-z]*e|\+o\s+errexit/.test(masked)) stops = false;
      if (/pipefail/.test(masked)) pipefail = !/\+o\s+pipefail/.test(masked);
    }
    // What stands after `||` runs only when what is before it failed, and so does a group there.
    const other = index > 0 && segments[last]?.joint === '||' && segment.masked.trim() !== '';
    if (segment.joint === '||' || segment.masked.trim() !== '') last = index;
    if (other || group === 0) maybe = other;
    if (group > 0 || (other && /^\s*[({]/.test(segment.masked)))
      group += count(segment.masked, /[({]/g) - count(segment.masked, /[)}]/g);
    const words = normalize(segment.real);
    if (!words) return;
    const target = goesTo(words.text);
    if (target !== undefined) {
      // The folder the session works in is the best that is known.
      here = TOP.test(target) ? from || undefined : resolveFolder(here, target);
      return;
    }
    let rule = ANY_RULE.test(words.text)
      ? RULES.find((candidate) => candidate.pattern.test(words.text))
      : undefined;
    const asWritten = words.text.replace(/^\S+/, () => words.program ?? '');
    const script = scripts && !rule && checkingScript(asWritten) !== undefined;
    if (script) {
      rule = A_SCRIPT;
      words.text = asWritten;
    }
    if (!rule || reportsNothing(rule.runner, words.text)) {
      if (!SETUP.test(words.text)) afterOtherWork = true;
      return;
    }
    let folder: string | null | undefined = here;
    const project = projectFolder(rule.runner, words.text);
    for (const step of project ? [...words.folders, project] : words.folders)
      folder = resolveFolder(folder, unquoted(step));
    const narrowed = script || words.narrowed || isNarrowed(rule.runner, rule.method, words.text);
    const hiddenBy = /^[\s({]*!\s/.test(segment.masked)
      ? 'negation'
      : // How the other shell ends is not read, so only what the check prints counts.
        (hiding(segments, index, stops, pipefail) ?? (segment.inShell && 'next-command'));
    const name = !words.packages
      ? words.text
      : /^(?:npm|pnpm|yarn|bun)\s/.test(words.text)
        ? words.text.replace(/^\S+/, words.packages)
        : `${words.packages} exec ${words.text}`;
    const check = [...words.settings.sort(), name].join(' ');
    out.push({
      method: rule.method,
      runner: rule.runner,
      scope: narrowed ? 'partial' : rule.scopeUnknown ? 'unknown' : 'full',
      watch: WATCH.test(words.text),
      check,
      place: segment.place + segment.masked.search(/\S|$/),
      ...(folder === undefined ? {} : { folder }),
      ...(hiddenBy ? { hiddenBy } : {}),
      ...(maybe ? { maybeSkipped: true as const } : {}),
      ...(script ? { script: true as const } : {}),
      afterOtherWork,
    });
    afterOtherWork = true;
  });
  return out;
}

/** The folder that a step goes to, as it names it. */
function goesTo(step: string): string | undefined {
  const moved = /^(?:cd|pushd)(?:\s+(?:--\s+)?(.*))?$/.exec(step);
  return moved ? unquoted((moved[1] ?? '~').trim()) : undefined;
}
/**
 * A word as the shell reads it, without its quotes and without a backslash in front of a blank or
 * another sign. In front of a letter it can be that of a path of Windows.
 */
const unquoted = (word: string) =>
  word.replace(
    /"((?:[^"\\]|\\.)*)"|'([^']*)'|\\([^\w.:\\/-])/g,
    (_, double?: string, single?: string, sign?: string) =>
      sign ?? single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? '',
  );
/** The top of the repository. Without quotes around it, its bracket is taken for one of the shell. */
const TOP = /^\$\(git rev-parse --show-toplevel\)?$/;

const isBlank = ({ masked }: CommandSegment) => masked.trim() === '';

/** The next segment behind `at` with words in it, or -1. */
function nextStep(segments: readonly CommandSegment[], at: number): number {
  for (let i = at + 1; i < segments.length; i += 1) {
    spend(1);
    if (!isBlank(segments[i] as CommandSegment)) return i;
  }
  return -1;
}

const opened = (text: string) => count(text, /[({]/g) - count(text, /[)}]/g);

/** The last segment of the command or bracket that begins at `from`. */
function unitEnd(segments: readonly CommandSegment[], from: number): number {
  let depth = 0;
  for (let i = from; i < segments.length; i += 1) {
    spend(1);
    depth += opened(segments[i]?.masked ?? '');
    if (depth <= 0) return i;
  }
  return segments.length - 1;
}

interface Block {
  /** The bracket or the word that opened it. */
  opener: string;
  /** Its last segment. The end of the command when nothing closes it. */
  end: number;
  /** What it is told by a pipe, or tells one, it does in a shell of its own. */
  ownShell: boolean;
  /** The segment stands between `if` or `while` and `then` or `do`. */
  asked: boolean;
}

const AT_BEGIN =
  /^\s*(?:([({])|(?:(if|while|until)|(then|do|else|elif|!|time))(?=[\s({]|$)|(for|case|select)(?=\s|$)|(fi|done|esac)(?=[\s)}]|$))/;

/** The brackets, loops and conditions a segment stands in, the innermost first. */
function blocksAround(segments: readonly CommandSegment[], index: number): Block[] {
  // Each is searched for several words.
  spend(8 * segments.length);
  const open: Block[] = [];
  let around: Block[] = [];
  let asked = new Set<Block>();
  for (const [i, { masked }] of segments.entries()) {
    const close = () => {
      const block = open.pop();
      if (block) block.end = i;
    };
    let rest = masked;
    for (let word = AT_BEGIN.exec(rest); word; word = AT_BEGIN.exec(rest)) {
      const [all, bracket, asks, goesOn, begins, ends] = word;
      const opener = bracket ?? asks ?? begins;
      const top = open.at(-1);
      if (opener) {
        const ownShell = opener === '(' || segments[i - 1]?.joint === '|';
        open.push({ opener, end: segments.length - 1, ownShell, asked: asks !== undefined });
      } else if (ends) close();
      else if (top && /^(?:then|do|else)$/.test(goesOn ?? '')) top.asked = false;
      else if (top && goesOn === 'elif') top.asked = true;
      rest = rest.slice(all.length);
      if (begins) break;
    }
    if (i === index) {
      around = [...open].reverse();
      asked = new Set(around.filter((block) => block.asked));
    }
    for (const bracket of rest.match(/[(){}]/g) ?? []) {
      if (bracket === '(' || bracket === '{')
        open.push({
          opener: bracket,
          end: segments.length - 1,
          ownShell: bracket === '(',
          asked: false,
        });
      // `case x in a) ...`: this one closes nothing.
      else if (open.at(-1)?.opener !== 'case') close();
    }
  }
  return around.map((block) => ({
    ...block,
    ownShell: block.ownShell || segments[block.end]?.joint === '|',
    asked: asked.has(block),
  }));
}

/** What stands behind a step and the pipeline it is part of. */
function jointAfter(segments: readonly CommandSegment[], end: number): string {
  let at = end;
  while (segments[at]?.joint === '|') {
    const next = nextStep(segments, at);
    if (next < 0) break;
    at = unitEnd(segments, next);
  }
  return segments[at]?.joint ?? '';
}

/**
 * Where a failure stops that `set -e` or `|| exit 1` lets end the shell: at the end of a shell of
 * its own, or, with nothing, never. `set -e` does not hold in what `&&`, `||` or `if` waits for.
 */
function shellEnd(
  segments: readonly CommandSegment[],
  index: number,
  byOption: boolean,
): number | 'goes on' | undefined {
  for (const { end, ownShell, asked } of blocksAround(segments, index)) {
    if (byOption && end <= index) continue;
    if (byOption && (asked || /^(?:&&|\|\|)$/.test(jointAfter(segments, end)))) return 'goes on';
    if (ownShell) return end;
  }
  return undefined;
}

/** What after a segment can replace its exit code. `&&` cannot, and neither can `|| exit 1`. */
function hiding(
  segments: readonly CommandSegment[],
  index: number,
  stops: boolean,
  pipefail: boolean,
): PlannedCheck['hiddenBy'] {
  // `set -e` ends the shell only after a failure that nothing in the line waits for.
  let waited = false;
  for (let i = index; i < segments.length; ) {
    const segment = segments[i];
    if (!segment) break;
    if (/(?:^|[^&>])&\s*$/.test(segment.masked)) return 'background';
    const next = nextStep(segments, i);
    if (next < 0) return undefined;
    const joint = segment.joint;
    if (joint === '|' && !pipefail) return 'pipe';
    if (joint === '&&' || joint === '|') {
      if (joint === '&&') waited = true;
      i = unitEnd(segments, next);
    } else if (joint === '||') {
      const way = passesOn(segments, next);
      if (way === undefined) return 'fallback';
      waited = false;
      if (way === 'exit') {
        const end = shellEnd(segments, next, false);
        if (typeof end !== 'number') return undefined;
        i = end;
      } else i = unitEnd(segments, next);
    } else if (/^\s*[)}]*\s*$/.test(segments[next]?.masked ?? '')) i = next;
    else if (stops && !waited) {
      const end = shellEnd(segments, i, true);
      if (end === 'goes on') return 'next-command';
      if (end === undefined) return undefined;
      i = end;
    } else return 'next-command';
  }
  return undefined;
}

const EXITS = /^(?:exit|return)\s+[1-9]\d*$/;
const LEAVES_WELL = /^(?:(?:if|then|do|else|!)\s+)*(?:exit|return)(?:\s+0+)?$/;
/** Steps that do not fail, so what waits for them runs. */
const NEVER_FAILS = /^(?:echo|printf|true|:)(?=\s|$)/;
const BEGINS_BLOCK = /^(?:if|for|while|until|case|select)(?=\s|$)/;
const ENDS_BLOCK = /^(?:fi|done|esac)(?=\s|$)/;

/**
 * How what stands after `||` passes the failure on, when it always does: it ends the shell, as
 * `|| exit 1` and `|| { tail log; exit 1; }`, or it fails itself, as `|| false` and
 * `|| (echo bad; exit 1)`, and then what follows decides.
 */
function passesOn(segments: readonly CommandSegment[], from: number): 'exit' | 'fails' | undefined {
  const first = segments[from]?.masked ?? '';
  const bracket = /^\s*([({])/.exec(first)?.[1];
  const plain = (text: string) => text.replace(/^[\s({]+|[\s)}]+$/g, '');
  spend(segments.length);
  if (!bracket) {
    if (EXITS.test(plain(first)) && segments[from]?.joint !== '|') return 'exit';
    return EXITS.test(plain(first)) || plain(first) === 'false' ? 'fails' : undefined;
  }
  const end = unitEnd(segments, from);
  const parts = segments.slice(from, end + 1).filter((part) => plain(part.masked) !== '');
  let depth = 0;
  let blocks = 0;
  /** Whether the step runs whatever the steps before it gave. */
  let certain = true;
  for (const [i, { masked, joint }] of parts.entries()) {
    const text = plain(masked);
    const before = depth;
    depth += opened(masked);
    if (ENDS_BLOCK.test(text)) blocks -= 1;
    const nested = blocks > 0 || (i === 0 ? /^\s*[({]\s*[({]/.test(masked) : before > 1);
    if (BEGINS_BLOCK.test(text)) blocks += 1;
    if (LEAVES_WELL.test(text)) return undefined;
    if (!nested && joint !== '|') {
      if (certain && EXITS.test(text)) return bracket === '(' ? 'fails' : 'exit';
      // At the end behind `&&`, either this fails or what it waits for did.
      const chained = certain || parts[i - 1]?.joint === '&&';
      if (i === parts.length - 1 && chained && (EXITS.test(text) || text === 'false'))
        return 'fails';
    }
    if (joint === '&&') certain = certain && NEVER_FAILS.test(text);
    else if (joint === '||') certain = false;
    else if (joint !== '|') certain = true;
  }
  return undefined;
}

/** The first check of a command, for places that only need to know what kind of command it is. */
export function classifyCommand(command: string): CommandClassification | undefined {
  const first = plannedChecks(command)[0];
  if (!first) return undefined;
  return { method: first.method, runner: first.runner, scope: first.scope, watch: first.watch };
}

/**
 * Whether `flag` follows `command` before a separator. Each stretch between separators is read
 * once, from its first `command`: a later one in the same stretch cannot see a flag the first did
 * not, and trying them all is quadratic in a long command.
 */
function flagAfter(command: RegExp, flag: RegExp): Pick<RegExp, 'test'> {
  return {
    test(text: string): boolean {
      command.lastIndex = 0;
      for (let m = command.exec(text); m; m = command.exec(text)) {
        const rest = /[^|;&]*/y;
        rest.lastIndex = command.lastIndex;
        const stretch = rest.exec(text)?.[0] ?? '';
        if (flag.test(stretch)) return true;
        command.lastIndex += stretch.length;
      }
      return false;
    },
  };
}

const DESTRUCTIVE: Array<{ id: string; pattern: Pick<RegExp, 'test'>; summary: string }> = [
  {
    id: 'rm-rf',
    pattern: /(^|\s)rm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r)\b/,
    summary: 'Recursive force delete',
  },
  {
    id: 'git-force-push',
    pattern: flagAfter(/(^|\s)git\s+push\b/g, /\s--force\b|\s-f\b|\s--force-with-lease\b/),
    summary: 'Force push',
  },
  { id: 'git-reset-hard', pattern: /(^|\s)git\s+reset\s+--hard\b/, summary: 'Hard reset' },
  { id: 'git-clean', pattern: /(^|\s)git\s+clean\s+-[a-zA-Z]*f/, summary: 'git clean -f' },
  {
    id: 'git-checkout-discard',
    pattern: /(^|\s)git\s+(checkout|restore)\s+(--\s+)?\.(\s|$)/,
    summary: 'Discard working tree changes',
  },
  {
    id: 'drop-table',
    pattern: /\bdrop\s+(table|database|schema)\b/i,
    summary: 'DROP TABLE/DATABASE',
  },
  {
    id: 'no-verify',
    pattern: flagAfter(/(^|\s)git\s+(commit|push)\b/g, /\s--no-verify\b/),
    summary: 'Skipped git hooks (--no-verify)',
  },
  { id: 'chmod-777', pattern: /(^|\s)chmod\s+(-R\s+)?777\b/, summary: 'chmod 777' },
  { id: 'sudo', pattern: /(^|\s)sudo\s/, summary: 'sudo' },
];

/**
 * Blanks out heredoc bodies and quoted strings before scanning for dangerous commands. A shell
 * call that *writes* a script or commit message mentioning `rm -rf` is not itself destructive,
 * and flagging it costs more than it saves: false items train the reader to ignore the one
 * signal that is supposed to stop them. Spans are replaced by spaces of equal length so any
 * offsets and the surrounding text stay put.
 */
function maskLiterals(command: string, unread?: Array<[from: number, to: number]>): string {
  // Every character becomes a space and every newline a mark, so that offsets are preserved and a
  // line break inside a text is told from one between two commands.
  const blank = (m: string) =>
    m
      .split('\n')
      .map((line) => ' '.repeat(line.length))
      .join(IN_TEXT);
  return maskHeredocs(command, blank).replace(LITERAL, (text, at: number) => {
    // A line that ends in a backslash goes on in the next one, but not inside a comment.
    const isJoint = /^\\\r?\n/.test(text);
    if (isJoint || text.startsWith('#')) unread?.push([at, at + text.length]);
    if (isJoint) return ' '.repeat(text.length);
    return text.startsWith('\\') ? text : blank(text);
  });
}
/** A line break inside quotes or a here-document. */
const IN_TEXT = '\v';
/** Read from left to right: a quote in a comment opens nothing, and neither does a `#` in quotes. */
const LITERAL =
  /\\\r?\n|\\[\s\S]|\$'[^'\\]*(?:\\[\s\S][^'\\]*)*'|'[^']*'|"[^"\\]*(?:\\[\s\S][^"\\]*)*"|(?<![^\s;&|()])#[^\n]*/g;

/**
 * Reports which part of a compound command triggered the rule, not just that something did.
 * `cd /some/very/long/path && rm -rf build` matches on its second segment, and quoting the head
 * of the command would show the reader a harmless `cd` under a "recursive force delete" heading.
 *
 * A newline separates commands exactly as `;` does, and leaving it out of the split was the whole
 * of that failure in practice: agents send scripts, not one-liners, so the entire script was one
 * segment and the quoted head was whatever the script happened to open with. That can quote text
 * after the `rm` or even an unrelated heredoc line under the heading "Recursive force delete".
 */
const SEGMENT_SPLIT = /&&|\|\||;|\||\n|\v/g;

interface CommandSegment {
  /** The segment as the agent wrote it, for quoting back to a reader: the first line of a text. */
  real: string;
  /** The same with all lines of its texts. */
  whole: string;
  /** The same span with quoted and heredoc text blanked, for matching against. */
  masked: string;
  /** What stands between this segment and the next one. */
  joint: string;
  /** Where it begins in the command. */
  place: number;
  /** It stands in a text that another shell runs. */
  inShell?: true;
}

/**
 * Splits a compound command into its segments, on the masked copy so that a separator inside a
 * quoted string does not start one. `pgrep -af 'node --test|playwright test'` is one command that
 * looks for two runners, not three commands — split naively it produces a segment whose command
 * word is `playwright test`, and the classifier then reports the pipeline as a test run and reads
 * its exit code as the verdict. That can assert a passing test suite for a `pgrep`.
 *
 * Spans are cut by offset rather than by splitting both copies, because masking preserves length
 * but not separator count: `rg 'a|b'` is two parts split raw and one split masked, so matching
 * them up by index shows the reader a different segment than the one that matched.
 */
function splitSegments(command: string): readonly CommandSegment[] {
  // Checks, commits and dangerous steps of one command are looked for one after the other.
  if (command !== lastSplit.command) lastSplit = { command, segments: split(command) };
  return lastSplit.segments;
}
let lastSplit: { command: string; segments: readonly CommandSegment[] } = {
  command: '',
  segments: [],
};

function split(command: string): CommandSegment[] {
  spend(command.length);
  const unread: Array<[from: number, to: number]> = [];
  const masked = maskLiterals(command, unread);
  let read = '';
  for (const [from, to] of unread)
    read += command.slice(read.length, from).padEnd(to - read.length);
  read += command.slice(read.length);
  const out: CommandSegment[] = [];
  let start = 0;
  let firstLine: number | undefined;
  let inShell = false;
  const add = (end: number, joint: string) => {
    const whole = read.slice(start, end);
    // An empty line is no step, and a script can have thousands of them.
    const isStep = joint !== '\n' || whole.trim() !== '';
    if (isStep)
      out.push({
        real: read.slice(start, firstLine ?? end),
        whole,
        masked: masked.slice(start, end).replaceAll(IN_TEXT, ' '),
        joint,
        place: start,
        ...(inShell ? { inShell } : {}),
      });
    start = end + joint.length;
    firstLine = undefined;
  };
  SEGMENT_SPLIT.lastIndex = 0;
  for (let m = SEGMENT_SPLIT.exec(masked); m; m = SEGMENT_SPLIT.exec(masked)) {
    if (m[0] !== IN_TEXT) {
      add(m.index, m[0]);
      inShell = false;
    } else if (
      inShell ||
      (firstLine === undefined && GIVES_TO_SHELL.test(read.slice(start, m.index)))
    ) {
      add(m.index, '\n');
      inShell = true;
    } else firstLine ??= m.index;
  }
  add(read.length, '');
  return out;
}
/** `bash -c "..."` and `bash <<EOF`: the lines of that text are commands. */
const GIVES_TO_SHELL = /(?:^|[\s/])(?:ba|z|da)?sh\s(?:[^<]*\s)?(?:-\w*c\s|<<)/;

export function detectDestructiveCommand(
  command: string,
): { id: string; summary: string; segment: string } | undefined {
  const segments = splitSegments(command);
  for (const rule of DESTRUCTIVE) {
    const hit = segments.find((s) => rule.pattern.test(s.masked));
    if (!hit) continue;
    // Report the real text; the segment was chosen on the masked copy, which is the same span.
    return { id: rule.id, summary: rule.summary, segment: hit.real.trim() };
  }
  return undefined;
}

/** The commits and the pushes of a command, each in the order in which they stand there. */
export interface GitWork {
  commit?: GitStep[];
  push?: GitStep[];
  /** `git status` stands beside the commit. It says "nothing to commit" also right behind one. */
  status?: true;
  /** One was only tried, and Git prints nearly the same of that as of a real one. */
  tried?: true;
}

export interface GitStep {
  amend?: true;
  /** It takes over what is committed already, and nothing that only the files have. */
  takes?: 'revert' | 'cherry-pick' | 'merge' | 'patch';
  /** What Git prints behind the id of the commit, where the command tells it. */
  subject?: string;
  /** The first words of it, where only the shell knows the rest. */
  begin?: string;
  /** Git prints nothing of it when it goes well. */
  quiet?: true;
  /** What it prints goes through a pipe, into a file or into a variable. */
  unseen?: true;
  /** It can stand for several: in a loop, or where one step takes over more than one commit. */
  many?: true;
  /** Another program ran before it, which can have printed anything. */
  after?: true;
  /** Another program ran behind it. Told of a step that is `many` or `unseen`. */
  before?: true;
  /**
   * What the end of the whole command says of it, where it is not its own. `shared`: steps behind
   * waited for its success, so a good end is also its own. `hidden`: nothing.
   */
  end?: 'shared' | 'hidden';
  folder?: Folder;
  /** Of a push: the names on the other side that its words tell. Any of them can be a tag. */
  to?: string[];
  /** Of a push: so many steps behind it commit. */
  behind?: number;
  /** Of a commit: a push behind it waits for its success. */
  sends?: true;
}

/** Null: one that the command does not tell. Undefined: nobody knows where the shell is. */
type Folder = string | null | undefined;

/** Options of `git` itself that take the next word as their value. */
const GIT_VALUED = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace']);
/** By the words of Git: what makes a commit, and what sends them. */
const GIT_WORK: Readonly<Record<string, Pick<GitStep, 'takes' | 'many'> & { is: Done }>> = {
  commit: { is: 'commit' },
  push: { is: 'push' },
  revert: { is: 'commit', takes: 'revert', many: true },
  'cherry-pick': { is: 'commit', takes: 'cherry-pick', many: true },
  merge: { is: 'commit', takes: 'merge' },
  pull: { is: 'commit', takes: 'merge' },
  am: { is: 'commit', takes: 'patch', many: true },
};
type Done = 'commit' | 'push';
/** Without one of these words a command does no work of Git, and none of its steps has to be read. */
const NAMES_GIT_WORK = new RegExp(`\\b(?:${Object.keys(GIT_WORK).join('|')})\\b`);
/**
 * What stands in quotes, or behind a backslash. Of a text with several lines the first is known, which
 * has no end.
 */
const QUOTED = /"(?:[^"\\]|\\.)*(?:"|\\?$)|'[^']*(?:'|$)|\\./g;
/** `-q` also beside others, as in `-qam`. Behind `m` begins a message: `-mquick`. */
const QUIETLY = /\s(?:-[a-ln-z]*q\S*|--quiet)(?=\s|$)/;
/** With one of these `git status` answers in a list and not in words. */
const AS_LIST = /\s(?:-[a-z]*s|--short|--porcelain)/;
/** What makes no commit, or gives up the one that was begun. */
const TAKES_NONE =
  /\s(?:-n|--no-commit|--abort|--quit|--skip|--show-current-patch(?:=\w+)?)(?=\s|$)/;
/** `out=$(git commit -m x)` */
const INTO_VARIABLE = /^\s*\w+="?\$\(/;

/**
 * Whether a command commits or pushes. Read word by word from the start of each step, so a search for
 * "git push", a message that mentions it, a dry run and a request for help are none. `from` is the
 * folder the shell starts in.
 */
export function detectGitWork(command: string, from?: string): GitWork {
  if (!command.includes('git') || !NAMES_GIT_WORK.test(command)) return {};
  const segments = splitSegments(command);
  const found: Array<{ what: string; n: number; after: boolean }> = [];
  /** The steps that ask for the status in words. */
  const asks = new Set<number>();
  /** The last step in which another program ran. */
  let other = -1;
  let tried = false;
  for (const [n, { real, masked }] of segments.entries()) {
    const step = stepOf(real.replace(INTO_VARIABLE, '').replace(QUOTED, 'x'));
    const words = step.split(' ');
    if (words[0] !== 'git') {
      if (!SHELL_WORD.test(step) && !(SETUP.test(step) ? !PRINTS.test(step) : onlyLooks(step)))
        other = n;
      continue;
    }
    let at = 1;
    while (words[at]?.startsWith('-')) at += GIT_VALUED.has(words[at] ?? '') ? 2 : 1;
    // It ends a merge with a conflict as `git commit` does.
    const isEnd = words[at] === 'merge' && /\s--continue(?=\s|$)/.test(masked);
    const what = isEnd ? 'commit' : (words[at] ?? '');
    if (what === 'status' && !AS_LIST.test(masked)) asks.add(n);
    const work = Object.hasOwn(GIT_WORK, what) ? GIT_WORK[what] : undefined;
    if (!work || /\s(?:--help|-h)(?=\s|$)/.test(masked)) continue;
    // `-n` only tries a push. The others remove a branch on the other side.
    if (/\s--dry-run(?=\s|$)/.test(masked) || (what === 'push' && /\s-n(?=\s|$)/.test(masked))) {
      tried = true;
      continue;
    }
    if (what === 'push' && /\s(?:-d|--delete|:\S+)(?=\s|$)/.test(masked)) continue;
    // Tags alone take no commit of a branch with them that the page could mean.
    if (what === 'push' && /\s--tags(?=\s|$)/.test(masked) && !sentTo(real)) continue;
    if (work.takes && TAKES_NONE.test(masked)) continue;
    found.push({ what, n, after: other >= 0 });
  }
  if (!found.length) return tried ? { tried } : {};
  const work: GitWork = {};
  const [endOf, folders] = [endsOf(segments, asks), foldersOf(segments, from)];
  const { inLoop, unseen } = groupsOf(segments);
  const entries = found.map((one) => {
    const real = segments[one.n]?.real ?? '';
    const named = IN_FOLDER.exec(stepOf(real.replace(INTO_VARIABLE, '')))?.[1];
    const folder = named === undefined ? folders[one.n] : goneTo(folders[one.n], unquoted(named));
    return { ...one, folder };
  });
  for (const { what, n, after, folder } of entries) {
    const { real = '', whole = '', masked = '' } = segments[n] ?? {};
    const { is, takes, many } = GIT_WORK[what] as (typeof GIT_WORK)[string];
    const end = endOf(n);
    const subject = what === 'commit' ? subjectOf(whole, masked) : undefined;
    const begin = what === 'commit' && !subject ? beginOf(whole, masked) : undefined;
    const isMany = many || inLoop.has(n);
    const to = what === 'push' ? sentTo(real) : undefined;
    let behind = 0;
    if (what === 'push' && folder !== null) {
      let seenCommitInFolder = false;
      for (const one of entries) {
        if (one.n <= n || GIT_WORK[one.what]?.is !== 'commit' || one.folder !== folder) continue;
        const isAmend = /\s--amend(?=\s|$)/.test(segments[one.n]?.masked ?? '');
        if (isAmend && seenCommitInFolder) continue;
        seenCommitInFolder = true;
        behind += 1;
      }
    }
    const next = found.find((one) => one.n > n && one.what === 'push');
    const sends =
      next &&
      found.filter((one) => one.what === 'push').length === 1 &&
      segments.slice(n, next.n).every(({ joint }) => joint === '&&');
    work[is] ??= [];
    work[is].push({
      ...(what === 'commit' && /\s--amend(?=\s|$)/.test(masked) ? { amend: true } : {}),
      ...(takes ? { takes } : {}),
      ...(subject ? { subject } : {}),
      ...(begin ? { begin } : {}),
      ...(QUIETLY.test(masked) ? { quiet: true } : {}),
      ...(unseen.has(n) ? { unseen: true } : {}),
      ...(isMany ? { many: true } : {}),
      ...(after ? { after } : {}),
      ...((isMany || unseen.has(n)) && other > n ? { before: true } : {}),
      ...(end ? { end } : {}),
      ...(folder !== undefined ? { folder } : {}),
      ...(to?.length ? { to } : {}),
      ...(what === 'push' && behind ? { behind } : {}),
      ...(what === 'commit' && sends && !TURNED.test(masked) ? { sends } : {}),
    });
  }
  return {
    ...work,
    ...(work.commit && asks.size ? { status: true } : {}),
    ...(tried ? { tried } : {}),
  };
}

/** A step that shows what Git has. */
export interface GitLook {
  what: 'log' | 'status';
  folder?: Folder;
  /** The status answers in a list and not in words. */
  isList: boolean;
  /** No other step of its command prints. */
  isAlone: boolean;
  /** A step behind it commits. */
  isBefore: boolean;
}

/** With one of these the log does not begin with HEAD, or one word names what is asked for. */
const PICKS =
  /\s(?:--(?:all|branches|remotes|tags|glob|grep|author|committer|skip|reverse|before|until|follow)(?=[=\s]|$)|--\s|-[SGLg])/;
/** `HEAD`, `origin/main..HEAD`, the number behind `-n`, and where the words go. */
const OF_HEAD = /^(?:-.*|\d+|(?:\S+?\.\.)?(?:HEAD|@)?|\S+\.\.|\d?>.*|\/dev\/null)$/;

/** Where a command looks at the log or the status of Git, at all of it and as it is now. */
export function looksAtGit(command: string, from?: string): GitLook[] {
  if (!command.includes('git') || !/\b(?:log|show|status)\b/.test(command)) return [];
  const segments = splitSegments(command);
  const folders = foldersOf(segments, from);
  const steps = segments.map(({ real }) => stepOf(real));
  const isAlone = steps.filter((step) => !SETUP.test(step) || PRINTS.test(step)).length === 1;
  const lastCommit = steps.findLastIndex((step) => /^git\s(?:.*\s)?commit(?=\s|$)/.test(step));
  return steps.flatMap((step, n): GitLook[] => {
    const { masked = '', real = '' } = segments[n] ?? {};
    const [, what, words = ''] =
      /^git(?:\s+-C\s+\S+)?(?:\s+--no-pager)?\s+(log|show|status)(?=\s|$)(.*)/.exec(step) ?? [];
    if (!what || PICKS.test(words) || !words.split(/\s+/).every((word) => OF_HEAD.test(word)))
      return [];
    const named = IN_FOLDER.exec(stepOf(real))?.[1];
    const folder = named === undefined ? folders[n] : goneTo(folders[n], unquoted(named));
    const kind = what === 'status' ? 'status' : 'log';
    const isBefore = n < lastCommit;
    return [{ what: kind, folder, isList: AS_LIST.test(masked), isAlone, isBefore }];
  });
}

/** Options of `git push` that take the next word as their value. */
const PUSH_VALUED = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);

/**
 * What a push names behind the other side, by the names there: `git push origin HEAD:review`.
 * Undefined: nothing. A name that the words do not tell is left out, and so is the own branch where
 * it stands as `HEAD`.
 */
function sentTo(real: string): string[] | undefined {
  const words = stepOf(real.replace(INTO_VARIABLE, '')).split(/\s+/);
  const named: string[] = [];
  for (let at = words.indexOf('push') + 1; at < words.length; at += 1) {
    const word = unquoted(words[at] ?? '');
    if (/^\d?[<>|&]/.test(word)) break;
    if (word.startsWith('-')) at += PUSH_VALUED.has(word) ? 1 : 0;
    else if (word) named.push(word);
  }
  if (named.length < 2) return undefined;
  return named.slice(1).flatMap((word, at, all) => {
    // `tag v1` is short for `refs/tags/v1`.
    if (word === 'tag') return [];
    if (all[at - 1] === 'tag') return [`refs/tags/${word}`];
    const to = word.replace(/^\+/, '').split(':').at(-1) ?? '';
    return /^(?:HEAD|@)?$|[$`*)]/.test(to) ? [] : [to];
  });
}

/** A step that is only a word of the shell, or nothing. */
const SHELL_WORD = /^(?:then|do|else|fi|done|[{}()])?$/;
/** Steps that set the shell up, but print words of the command. */
const PRINTS = /^(?:echo|printf|source|\.)\s/;

/** Into a file, and not only what goes wrong as in `2>&1`. */
const INTO_FILE = /(?:^|\s|&)1?>>?\s*[^&\s]/;
const [OPENS, CLOSES] = [/[({]|^\s*do(?=\s|$)/g, /[)}]|^\s*done(?=\s|$)/g];

/**
 * The steps that stand in a loop, and those whose words the record of the command lacks, also when
 * only the group around them goes through a pipe. Read from the end, where such a group closes.
 */
function groupsOf(segments: readonly CommandSegment[]): Record<'inLoop' | 'unseen', Set<number>> {
  const [inLoop, unseen] = [new Set<number>(), new Set<number>()];
  /** The groups that are open here, each with whether its words are lacking. */
  const groups: boolean[] = [];
  let loops = 0;
  for (let n = segments.length - 1; n >= 0; n -= 1) {
    const { real, masked, joint } = segments[n] as CommandSegment;
    const isLost = joint === '|' || INTO_FILE.test(masked);
    const open = count(masked, OPENS) - count(masked, CLOSES);
    for (let more = open; more < 0; more += 1) groups.push(isLost || groups.at(-1) === true);
    if (/^\s*done(?=\s|$)/.test(masked)) loops += 1;
    if (loops > 0) inLoop.add(n);
    if (isLost || groups.at(-1) || INTO_VARIABLE.test(real)) unseen.add(n);
    if (/^\s*do(?=\s|$)/.test(masked)) loops -= 1;
    groups.length = Math.max(0, groups.length - Math.max(0, open));
  }
  return { inLoop, unseen };
}

/** A step without what may stand before it in the shell: `then git commit`, `do (cd core`. */
const stepOf = (text: string) =>
  normalize(text.replace(/^\s*(?:(?:do|then|else|elif|if|while|until)\s+|[({!]\s*)+/, ''))?.text ??
  '';

/** `git -C ../other commit`. Behind `commit` the same letter has another meaning. */
const IN_FOLDER = /^git\s+(?:(?!commit\s|-C\s)\S+\s+)*-C\s+((?:\\.|"[^"]*"|'[^']*'|[^\s"'\\])+)/;

/** The folder in which the shell is before each step. */
function foldersOf(segments: readonly CommandSegment[], from?: string): Folder[] {
  let here: Folder = from;
  let was: Folder = from;
  /** Where the shell is again behind each open bracket. */
  const behind: Folder[] = [];
  return segments.map(({ real, masked, joint }, n) => {
    const at = here;
    const step = stepOf(real);
    const target = step === 'popd' ? '-' : goesTo(step);
    // Brackets that close in the same step hold a value, as in `cd $(mktemp -d)`.
    const open = count(masked, /\(/g) - count(masked, /\)/g);
    if (open > 0) behind.push(here);
    if (target === '-') [here, was] = [was, here];
    else if (target !== undefined && !TOP.test(target)) {
      // `cd core || true` can fail, and `test -d core || cd ..` perhaps does not begin.
      const isSure =
        segments[n - 1]?.joint !== '||' && (joint !== '||' || passesOn(segments, n + 1) === 'exit');
      const to = goneTo(here, target);
      [here, was] = [isSure || to === here ? to : undefined, here];
    }
    if (open < 0 && behind.length > 0) here = behind.pop();
    return at;
  });
}

/** From a place that nobody knows, only a whole path leads to one that is known. */
function goneTo(here: Folder, target: string): Folder {
  const to = resolveFolder(here, target);
  return to === null && here === undefined ? undefined : to;
}

/** What the end of the whole command says of a step, as in `GitStep.end`. */
function endsOf(segments: readonly CommandSegment[], asks: ReadonlySet<number>) {
  let last = segments.findLastIndex(({ real }) => real.trim() !== '');
  // The status does not fail. Behind `&&` it leaves the end to the step before it.
  while (last > 0 && asks.has(last) && segments[last - 1]?.joint === '&&') last -= 1;
  // From here to the end each step waits for the success of the one before it.
  const row =
    segments.findLastIndex(({ joint }, at) => at < last && !/^(?:&&|\|)$/.test(joint)) + 1;
  // What stands behind `||` did not begin when the step before it succeeded.
  const isOther = segments[row - 1]?.joint === '||';
  return (n: number): GitStep['end'] => {
    const { joint, masked } = segments[n] as CommandSegment;
    if (n < row || isOther || joint === '|' || TURNED.test(masked)) return 'hidden';
    return n < last ? 'shared' : undefined;
  };
}

/** Its end is not that of the shell: `! git commit`, or one `&` alone and not that of `2>&1`. */
const TURNED = /^\s*!\s|(?<![&<>])&(?![&>])/;
