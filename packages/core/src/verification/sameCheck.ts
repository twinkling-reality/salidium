/**
 * When a pass answers a failure of another command. Two scripts are two checks, and so are two
 * packages: what one of them shows says nothing about the other. A pass counts for a failure only
 * where its command is known to run what the other one ran.
 */

import {
  checkingScript,
  choosesPart,
  scriptOfRun,
  staysInFolder,
  takesValue,
} from './runArguments.ts';

export interface NamedCheck {
  method: string;
  outcome?: string;
  runner?: string;
  check?: string;
  command?: string;
}

interface Target {
  kind: 'script' | 'runner';
  /** `test:e2e` of a script, `cargo test` of a runner. */
  name: string;
  /** The project or settings a runner was pointed at, when that is not the usual one. */
  options: string;
  /** It runs in every package of a workspace. */
  wide: boolean;
  /** Make and a package manager each have a `test` of their own. */
  make?: true;
  /** Variables and options that may change what is checked. */
  settings: readonly string[];
}

interface Known extends Target {
  /** The command without the options that change nothing about what it checks. */
  essence: string;
}

/** Runners whose second word says what they do. */
const WITH_SUBCOMMAND =
  /^(?:go|cargo|ruff|biome|swift|mix|dotnet|vite|playwright|golangci-lint|gradle|mvn|deno|turbo)$/;
/** The scripts that run everything of their kind, by custom. */
const GENERAL = /^(?:test|check|lint|typecheck|type-check|tsc|build|all)$/;
/** What a package script of that kind runs, when its output does not say. */
const USUAL_IN_SCRIPT: Readonly<Record<string, RegExp>> = {
  test: /^(?:vitest|jest|mocha|node-test)$/,
  typecheck: /^tsc$/,
  lint: /^(?:eslint|biome)$/,
  build: /^vite-build$/,
};
const GOALS: Readonly<Record<string, RegExp>> = {
  mvn: /^(?:test|package|verify|install)$/,
  gradle: /(?:^|:)(?:test\w*|check|build)$/,
};
const NAMELESS = /^(?:npm-script|make|script)$/;
/** A command that does all of what the other one does, and more. */
const DOES_ALL_OF: Readonly<Record<string, readonly string[]>> = {
  'cargo build': ['cargo check'],
  'mvn package': ['mvn test'],
  'mvn verify': ['mvn test', 'mvn package'],
  'mvn install': ['mvn test', 'mvn package', 'mvn verify'],
  'gradle check': ['gradle test'],
  'biome check': ['biome lint'],
  'biome ci': ['biome check', 'biome lint'],
};
const OTHER_PROJECT =
  /(?:^|\s)(-c|--config|-p|--project|-scheme|-testPlan)(?:=|\s+)["']?([^\s"']+)/g;

/** Options that change how a run goes or what it prints, and nothing about what it checks. */
const HARMLESS =
  /^(?:--?(?:reporters?|test-reporter|silent|verbose|quiet|nologo|no-?colou?rs?|colou?rs?|ci|bail|fail-?fast|maxfail|exitfirst|maxWorkers|minWorkers|workers|jobs|runInBand|pool|no-file-parallelism|parallel|numprocesses|tb|outputFile|output-file|noEmit|pretty|format|formatter|cache|no-cache|cache-location|run|no-watch|watch=false|watchAll=false|fix|write|apply|update|updateSnapshot|update-snapshots|progress|stacktrace|info|console|batch-mode|locked|frozen|offline|message-format|nocapture|show-output|no-fail-fast|keep-going|no-coverage|coverage=false|coverageReporters|coverageDirectory|cov-report|coverprofile|covermode|count|timeout|testTimeout|test-timeout|hookTimeout|if-present|no-header|no-summary|forceExit|detectOpenHandles|test-threads|no-build|no-restore|logger|derivedDataPath|resultBundlePath|test|ntp|showLocals|durations)(?:=.*)?|-[qvxs]+|-[jnTwloBfiuU]\d*|-r[A-Za-z]?)$/;
/** The same, with a value in the next word. */
const HARMLESS_VALUED =
  /^(?:--?(?:reporters?|test-reporter|maxfail|maxWorkers|minWorkers|workers|jobs|pool|numprocesses|tb|outputFile|output-file|format|formatter|cache-location|message-format|coverageReporters|coverageDirectory|cov-report|coverprofile|covermode|count|timeout|testTimeout|test-timeout|hookTimeout|test-threads|logger|derivedDataPath|resultBundlePath|console|durations)|-[jnTlof])$/;
/** What a pass may have on top of the failure it answers: it checks more. */
const CHECKS_MORE =
  /^(?:--coverage|--cov(?:=.*)?|-cover|-race|--max-warnings=\d+|--workspace|--all|--all-targets|--include-ignored|--strict|--build)$/;

/** The options that may change what is checked. A file, a name or a filter only says which part. */
function readSettings(words: readonly string[], program: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    let word = (words[i] ?? '').replace(/["']/g, '');
    if (!word.startsWith('-') || word === '--') continue;
    const next = words[i + 1];
    if (/^(?:-c|--config|-p|--project|-scheme|-testPlan)$/.test(word)) i += 1;
    else if (program === 'tsc' && /^(?:-b|--build)$/.test(word)) out.push('--build');
    else if (HARMLESS_VALUED.test(word)) {
      if (next && !next.startsWith('-')) i += 1;
    } else if (
      !HARMLESS.test(word) &&
      !/^(?:-c|--config|-p|--project)=/.test(word) &&
      !choosesPart(word)
    ) {
      // `--max-warnings 0` and `--max-warnings=0`. A file behind a switch is no value of it.
      const value = next?.replace(/["']/g, '');
      if (!word.includes('=') && value && !value.startsWith('-'))
        if (takesValue(word) || /^\.?\w+(?:,\.?\w+)*$/.test(value)) {
          word += `=${value}`;
          i += 1;
        }
      out.push(word);
    }
  }
  return out;
}

const warnings = (setting: string) => /^--max-warnings=(\d+)$/.exec(setting)?.[1];

/** Whether a pass with these settings checked at least what a failure with those did. */
function asMuch(pass: Target, failure: Target): boolean {
  const allowed = Number(pass.settings.map(warnings).find((n) => n !== undefined));
  const asStrict = (setting: string) => allowed <= Number(warnings(setting));
  return (
    failure.settings.every((one) => pass.settings.includes(one) || asStrict(one)) &&
    pass.settings.every((one) => failure.settings.includes(one) || CHECKS_MORE.test(one))
  );
}

function readEssence(check: string): string {
  // What an option of a script of the project means is written in the script. The shell before it
  // changes nothing.
  const script = checkingScript(check);
  if (script) return `${/^(?:\w+=\S*\s+)*/.exec(check)?.[0]}${check.slice(check.indexOf(script))}`;
  const words = check.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (choosesPart(word) || !HARMLESS.test(word)) out.push(word);
    else if (HARMLESS_VALUED.test(word) && /^(?![-./])[^/.]+$/.test(words[i + 1] ?? '-')) i += 1;
  }
  return out.join(' ');
}

function readTarget(check: string): Target {
  let words = check.split(/\s+/).filter(Boolean);
  const from = words.findIndex((word) => !/^\w+=/.test(word));
  const variables = words.splice(0, Math.max(from, 0));
  let wide = false;
  if (/^(?:npm|pnpm|yarn|bun)$/.test(words[0] ?? '')) {
    let at = 1;
    for (; at < words.length; at += 1) {
      const word = words[at] ?? '';
      if (/^(?:--filter|-w|workspace)$/.test(word)) at += 1;
      else if (/^(?:-r|workspaces)$/.test(word)) wide = true;
      else if (!/^(?:run|foreach)$/.test(word)) break;
    }
    if (words[at] !== 'exec') {
      const settings = [...variables, ...readSettings(words.slice(at + 1), '')];
      return { kind: 'script', name: words[at] ?? '', options: '', wide, settings };
    }
    words = words.slice(at + 1);
  }
  const program = (words[0] ?? '').replace(/^(gradle|mvn)w$/, '$1').replace(/^py\.test$/, 'pytest');
  const plain = words.slice(1).filter((word) => !word.startsWith('-'));
  if (/^g?make$/.test(program))
    return {
      kind: 'script',
      make: true,
      name: plain.filter((word) => !word.includes('=')).join(' ') || 'all',
      options: '',
      wide,
      settings: [...variables, ...plain.filter((word) => word.includes('='))],
    };
  // `mvn clean test` cleans first, and what it checks is the test.
  const sub =
    plain.findLast((word) => GOALS[program]?.test(word)) ??
    plain.find((word) => word !== 'clean' && word !== 'run');
  const options = [...check.matchAll(OTHER_PROJECT)]
    // The usual file of a folder is the folder, which is compared by itself.
    .filter(([, option, value]) => option && !/(?:^|\/)tsconfig\.json$/.test(value ?? ''))
    .map(([, option, value]) => `${option?.replace(/^--project$/, '-p')} ${value}`);
  return {
    kind: 'runner',
    name: WITH_SUBCOMMAND.test(program) && sub ? `${program} ${sub}` : program,
    options: options.sort().join(' '),
    wide,
    settings: [...variables, ...readSettings(words.slice(1), program)],
  };
}

/** A session runs the same few commands again and again, and each is compared with all the others. */
const targets = new Map<string, Known>();
function targetOf(run: NamedCheck): Known {
  const check = run.check ?? run.command ?? '';
  let target = targets.get(check);
  if (!target) {
    if (targets.size >= 2000) targets.clear();
    target = { ...readTarget(check), essence: readEssence(check) };
    targets.set(check, target);
  }
  return target;
}

export const essenceOf = (run: NamedCheck): string => targetOf(run).essence;

/** Whether two commands run the same part, one of them with other options for its output or speed. */
export function isSamePart(a: NamedCheck, b: NamedCheck): boolean {
  const essence = essenceOf(a);
  return essence !== '' && essence === essenceOf(b);
}

/**
 * Checks that can hold one another share a family: a script of its own name only with itself, all
 * the others with each other. Null for a run put together from several, which may touch any.
 */
export function familyOf(run: NamedCheck): string | null {
  if (run.check?.includes(' + ')) return null;
  const { kind, name } = targetOf(run);
  return kind === 'script' && !GENERAL.test(name) ? name : '';
}

/** `scripts/test.sh` runs everything of its kind, by the same custom as a script `test`. */
const isGeneral = (file: string) => GENERAL.test(file.replace(/^.*\/|\.\w+$/g, ''));
/** Whether no option leaves something out or points at settings of its own. */
const runsAll = ({ kind, name, options, settings }: Target) =>
  (kind === 'runner' || GENERAL.test(name)) &&
  options === '' &&
  settings.every((one) => CHECKS_MORE.test(one));
const isSameRunner = (a: NamedCheck, b: NamedCheck) =>
  a.runner !== undefined && a.runner === b.runner && !NAMELESS.test(a.runner);

/** Whether a full run of `whole` runs what `part` ran, a check of the same kind in its folder. */
export function runsAllOf(whole: NamedCheck, part: NamedCheck): boolean {
  // A run put together from several is answered when each of them is.
  if (part.check?.includes(' + '))
    return part.check.split(' + ').every((check) => runsAllOf(whole, { ...part, check }));
  if (whole.check?.includes(' + '))
    return whole.check.split(' + ').some((check) => runsAllOf({ ...whole, check }, part));
  const a = targetOf(whole);
  const b = targetOf(part);
  const file = scriptOfRun(part.check ?? '');
  // Its tests passed and it ended with an error, so another program failed in it, and which one is
  // not known.
  if (part.outcome === 'partial' && (file || b.kind === 'script') && a.kind === 'runner')
    return false;
  // What a word or a variable for a script means is written in the script.
  if (file)
    return (
      part.outcome === 'fail' &&
      b.essence === file &&
      isGeneral(file) &&
      runsAll(a) &&
      isSameRunner(whole, part)
    );
  if (b.wide && !a.wide) return false;
  if (!asMuch(a, b)) return false;
  if (a.kind === b.kind) {
    if (a.make !== b.make) return false;
    if (a.name !== b.name)
      return (
        (DOES_ALL_OF[a.name]?.includes(b.name) ?? false) ||
        (a.name === 'gradle test' && /^gradle :[\w:-]+:test$/.test(b.name))
      );
    if (staysInFolder(whole.check ?? '') && !staysInFolder(part.check ?? '')) return false;
    const everyProject = a.name === 'tsc' && /\s(?:-b|--build)(?=\s|$)/.test(whole.check ?? '');
    // Without `--project` these run all projects of the same settings.
    const oneOfAll =
      /^(?:vitest|playwright test)$/.test(a.name) &&
      a.options === b.options.replace(/(?:^| )-p \S+/g, '').trim();
    return a.options === b.options || everyProject || oneOfAll;
  }
  const [script, direct] = a.kind === 'script' ? [a, b] : [b, a];
  if (!GENERAL.test(script.name) || !whole.runner || !part.runner) return false;
  if (direct.options && whole.method === 'test') return false;
  if (whole.runner === part.runner) return isSameRunner(whole, part);
  return (
    a === script &&
    whole.runner === 'npm-script' &&
    (USUAL_IN_SCRIPT[whole.method]?.test(part.runner) ?? false)
  );
}
