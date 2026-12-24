/**
 * When a pass answers a failure of another command. Two scripts are two checks, and so are two
 * packages: what one of them shows says nothing about the other. A pass counts for a failure only
 * where its command is known to run what the other one ran.
 */

export interface NamedCheck {
  method: string;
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
}

/** Runners whose second word says what they do. */
const WITH_SUBCOMMAND =
  /^(?:go|cargo|ruff|biome|swift|mix|dotnet|vite|playwright|golangci-lint|gradle|mvn)$/;
/** The scripts that run everything of their kind, by custom. */
const GENERAL = /^(?:test|check|lint|typecheck|type-check|tsc|build|all)$/;
/** What a package script of that kind runs, when its output does not say. */
const USUAL_IN_SCRIPT: Readonly<Record<string, RegExp>> = {
  test: /^(?:vitest|jest|mocha|node-test)$/,
  typecheck: /^tsc$/,
  lint: /^(?:eslint|biome)$/,
  build: /^vite-build$/,
};
const NAMELESS = /^(?:npm-script|make)$/;
/** A command that does all of what the other one does, and more. */
const DOES_ALL_OF: Readonly<Record<string, readonly string[]>> = {
  'cargo build': ['cargo check'],
  'mvn verify': ['mvn test'],
  'biome check': ['biome lint'],
  'biome ci': ['biome check', 'biome lint'],
};
const OTHER_PROJECT =
  /(?:^|\s)(-c|--config|-p|--project|-scheme|-testPlan)(?:=|\s+)["']?([^\s"']+)/g;

function readTarget(check: string): Target {
  let words = check.split(/\s+/).filter(Boolean);
  let wide = false;
  if (/^(?:npm|pnpm|yarn|bun)$/.test(words[0] ?? '')) {
    let at = 1;
    for (; at < words.length; at += 1) {
      const word = words[at] ?? '';
      if (/^(?:--filter|-w|workspace)$/.test(word)) at += 1;
      else if (/^(?:-r|workspaces)$/.test(word)) wide = true;
      else if (!/^(?:run|foreach)$/.test(word)) break;
    }
    if (words[at] !== 'exec') return { kind: 'script', name: words[at] ?? '', options: '', wide };
    words = words.slice(at + 1);
  }
  const program = (words[0] ?? '').replace(/^gradlew$/, 'gradle').replace(/^py\.test$/, 'pytest');
  const plain = words.slice(1).filter((word) => !word.startsWith('-'));
  if (/^g?make$/.test(program))
    return { kind: 'script', name: plain.join(' ') || 'all', options: '', wide };
  const sub = program === 'mvn' ? plain.find((word) => /^(?:test|verify)$/.test(word)) : plain[0];
  const options = [...check.matchAll(OTHER_PROJECT)]
    // The usual file of a folder is the folder, which is compared by itself.
    .filter(([, option, value]) => option && !/(?:^|\/)tsconfig\.json$/.test(value ?? ''))
    .map(([, option, value]) => `${option?.replace(/^--project$/, '-p')} ${value}`);
  return {
    kind: 'runner',
    name: WITH_SUBCOMMAND.test(program) && sub ? `${program} ${sub}` : program,
    options: options.sort().join(' '),
    wide,
  };
}

/** A session runs the same few commands again and again, and each is compared with all the others. */
const targets = new Map<string, Target>();
function targetOf(run: NamedCheck): Target {
  const check = run.check ?? run.command ?? '';
  let target = targets.get(check);
  if (!target) {
    if (targets.size >= 2000) targets.clear();
    target = readTarget(check);
    targets.set(check, target);
  }
  return target;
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

/** Whether a full run of `whole` runs what `part` ran, a check of the same kind in its folder. */
export function runsAllOf(whole: NamedCheck, part: NamedCheck): boolean {
  // A run put together from several is answered when each of them is.
  if (part.check?.includes(' + '))
    return part.check.split(' + ').every((check) => runsAllOf(whole, { ...part, check }));
  if (whole.check?.includes(' + '))
    return whole.check.split(' + ').some((check) => runsAllOf({ ...whole, check }, part));
  const a = targetOf(whole);
  const b = targetOf(part);
  if (b.wide && !a.wide) return false;
  if (a.kind === b.kind) {
    if (a.name !== b.name)
      return (
        (DOES_ALL_OF[a.name]?.includes(b.name) ?? false) ||
        (a.name === 'gradle test' && /^gradle :[\w:-]+:test$/.test(b.name))
      );
    const everyProject = a.name === 'tsc' && /\s(?:-b|--build)(?=\s|$)/.test(whole.check ?? '');
    return a.options === b.options || everyProject;
  }
  const [script, direct] = a.kind === 'script' ? [a, b] : [b, a];
  if (!GENERAL.test(script.name) || !whole.runner || !part.runner) return false;
  if (direct.options && whole.method === 'test') return false;
  if (whole.runner === part.runner) return !NAMELESS.test(whole.runner);
  return (
    a === script &&
    whole.runner === 'npm-script' &&
    (USUAL_IN_SCRIPT[whole.method]?.test(part.runner) ?? false)
  );
}
