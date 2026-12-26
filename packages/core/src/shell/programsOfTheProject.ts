/**
 * Programs whose work is written in the project and not in the command: generators, builds, make
 * targets and scripts in files of their own. They may change any number of files, so their names are
 * told, and nothing that is counted beside them is the whole.
 */

/** Names of scripts and targets that look, run or serve, by custom. */
const LOOKS =
  /(?:^|[:._/-])(?:tests?|specs?|checks?|lint|type-?check|tsc|verify|validate|servers?|serve|start|dev|watch|preview|bench(?:mark)?s?|e2e|ci|clean|help|print|show|list|dump|inspect|debug|probe|status|smoke)(?=[:._/-]|$)/i;
const REPAIRS = /(?:^|[:._-])(?:fix|write|update|gen|generate|format)(?=[:._-]|$)/i;
const GENERATES =
  /^(?:build|gen|generate|codegen|format|fmt|compile|bundle|sync|migrate)(?=[:._-]|$)/;
const SCRIPT_FILE = /\.(?:sh|bash|zsh|py|rb|pl|js|mjs|cjs|ts|mts)$/;

const MANAGER = /^(?:npm|pnpm|yarn|bun)$/;
const choosesAPackage = (program: string, option: string) =>
  /^(?:--filter|-F|--workspace|-C|--dir|--prefix|--cwd)$/.test(option) ||
  (program === 'npm' && option === '-w');
const runsAScript = (word: string) => SCRIPT_FILE.test(word) && !reads(word.replace(/^.*\//, ''));

const reads = (name: string) =>
  /[:._-](?:check|test)$/.test(name) || (LOOKS.test(name) && !REPAIRS.test(name));

/** The script in a file that an interpreter was given with its words, when it may write. */
export function scriptName([path = '', word = '']: readonly string[]): string | undefined {
  if (path === '' || /[\n\r]|\[redacted|…/i.test(path)) return undefined;
  const name = path.replace(/^.*\//, '');
  if (reads(name) || reads(word) || word === 'runserver' || !/^[\w.@-]+$/.test(name))
    return undefined;
  return /^(?:\/|~|\.\.)/.test(path) || path.length > 60 ? name : path.replace(/^(?:\.\/)+/, '');
}

/** A module of the project that Python runs with `-m`, when it may write. One word is a tool. */
export function moduleName(name: string): string | undefined {
  return /^[a-z_]\w*(?:\.\w+)+$/i.test(name) && !/^json\./.test(name) && !reads(name)
    ? name
    : undefined;
}

/** Whether a script or a target of the project only looks, runs or serves, by its name. */
export function looksByName([program = '', ...rest]: readonly string[]): boolean {
  const names = rest.filter((word) => !word.startsWith('-') && !word.includes('='));
  if (/^(?:npm|pnpm|yarn|bun)$/.test(program)) {
    const [first, second] = names;
    const script = first === 'run' ? second : first;
    return script !== undefined && reads(script);
  }
  if (/^(?:g?make|just|task|rake)$/.test(program)) return names.length > 0 && names.every(reads);
  const script = /^(?:(?:ba|z)?sh|python[\d.]*|node|ruby)$/.test(program) ? names[0] : program;
  return script !== undefined && SCRIPT_FILE.test(script) && reads(script.replace(/^.*\//, ''));
}

/** What such a program is called, or nothing for one that only looks or is not known. */
export function runsUnread(program: string, args: readonly string[]): string | undefined {
  const plain = args.filter(
    (arg, i) =>
      !arg.startsWith('-') &&
      !arg.includes('=') &&
      !(
        /^(?:npm|pnpm|yarn|bun|g?make)$/.test(program) &&
        choosesAPackage(program, args[i - 1] ?? '')
      ),
  );
  if (program === 'yarn' && plain[0] === 'workspace') plain.splice(0, 2);
  const [first = ''] = plain;
  const named = (...words: string[]) => {
    const name = words.filter(Boolean).join(' ');
    return /^[\w ./:@-]{1,60}$/.test(name) ? name : program;
  };
  if (SCRIPT_FILE.test(program)) return reads(program) ? undefined : program;
  if (/^(?:g?make|just|task|rake)$/.test(program))
    return plain.length > 0 && plain.every(reads)
      ? undefined
      : named(program, ...plain.slice(0, 2));
  if (program === 'docker' || program === 'docker-compose') {
    // What runs in a container may work on the project's own files.
    const script = /\b(?:run|exec)\b/.test(plain.join(' ')) && plain.find(runsAScript);
    return script ? named(script) : undefined;
  }
  if (MANAGER.test(program)) {
    const script = first === 'run' ? plain[1] : first;
    if (!script || reads(script) || (first !== 'run' && !GENERATES.test(script))) return undefined;
    return named(program, first === 'run' ? 'run' : '', script);
  }
  if (program === 'go') {
    if (first === 'run') return named('go run', plain[1] ?? '');
    if (first === 'test' && args.some((arg) => /^--?update(?:=|$)|^-u$/.test(arg)))
      return 'go test -update';
  }
  if (program === 'cargo' && first === 'run') return 'cargo run';
  if (program === 'deno') {
    if (first === 'task')
      return reads(plain[1] ?? '') ? undefined : named('deno task', plain[1] ?? '');
    return /^(?:compile|fmt)$/.test(first) ? named(program, first) : undefined;
  }
  if (/^gradlew?$/.test(program)) {
    const task = plain.find((arg) => /(?:Apply|^generate\w*|[a-z]Generate|[fF]ormat)$/.test(arg));
    return task && named('gradle', task);
  }
  if (/codegen|^protoc|^openapi|^create-/.test(program)) return named(program);
  if (/^(?:generate|gen|codegen|scaffold|new|init|migrate|revision)(?=:|$)/.test(first))
    return named(program, first);
  return undefined;
}
