/**
 * The options of the commands that read a repository. With `--fail-on-invariants` a gate was off without
 * a word, and `tests --bsae=main` named the tests of no change at all. So an option that a command does
 * not have ends it with 2, and so does one whose value is missing.
 */
import { nearest } from '../nearestCommands.ts';

interface Flags {
  /** Options that stand alone. */
  readonly alone: readonly string[];
  /** Options that take a value, behind a "=" or as the next word. */
  readonly value: readonly string[];
}

/** What the command line itself takes everywhere. */
const EVERYWHERE = ['--json', '--quiet', '--yes', '-y', '--no-open', '--no-resume', '--help', '-h'];
const MULTI_REPO: Flags = {
  alone: ['--allow-personal', '--nda-lock', '--audit'],
  value: ['--repo', '--trust-zone'],
};

/** For whom an overview is written. */
const LENS = ['--depth', '--audience', '--ref-tech', '--ref-repo'];

const FLAGS = {
  review: {
    alone: [
      '--fail-on-invariant',
      '--precise',
      '--pack',
      '--export-constraints',
      '--record-drift',
      ...MULTI_REPO.alone,
    ],
    value: [
      '--base',
      '--head',
      '--format',
      '--fail-on-risk',
      '--prefix',
      '--invariants',
      '--budget-tokens',
      '--workspace-id',
      ...MULTI_REPO.value,
    ],
  },
  verify: {
    alone: ['--fail-on-invariant', '--fail-on-dataflow', '--run-tests', '--precise'],
    value: [
      '--base',
      '--head',
      '--patch',
      '--fail-on-risk',
      '--prefix',
      '--invariants',
      '--session',
      '--trust-zone',
      '--workspace-id',
    ],
  },
  invariants: {
    alone: ['--force', '--record', '--precise', ...MULTI_REPO.alone],
    value: ['--format', '--invariants', '--prefix', '--workspace-id', ...MULTI_REPO.value],
  },
  'check-session': { alone: ['--fail-on-drift'], value: ['--since'] },
  tests: { alone: ['--precise'], value: ['--base', '--head', '--max-hops', '--prefix'] },
  graph: {
    alone: ['--precise', '--plain', ...MULTI_REPO.alone],
    value: [
      '--symbol',
      '--file',
      '--line',
      '--contract',
      '--direction',
      '--max-hops',
      '--node',
      ...LENS,
      '--prefix',
      ...MULTI_REPO.value,
    ],
  },
  explore: {
    alone: ['--open', '--precise', '--plain', ...MULTI_REPO.alone],
    value: [...LENS, '--prefix', ...MULTI_REPO.value],
  },
  diagnostics: {
    alone: ['--precise', '--pack', '--drift', '--record-drift', ...MULTI_REPO.alone],
    value: [
      '--category',
      '--max-per-category',
      '--budget-tokens',
      '--prefix',
      '--workspace-id',
      ...MULTI_REPO.value,
    ],
  },
  pack: {
    alone: [],
    value: ['--query', '--symbol', '--loc', '--already-shown', '--budget-tokens', '--prefix'],
  },
  catalog: {
    alone: ['--nda-lock', '--no-nda-lock', '--widen', '--allow-personal', '--audit'],
    value: ['--trust-zone', '--label', '--limit', '--query'],
  },
  compare: { alone: MULTI_REPO.alone, value: ['--topic', ...MULTI_REPO.value] },
  tour: {
    alone: ['--list-curated'],
    value: ['--curated', '--url', '--ref', '--mode', '--max-steps', '--trust-zone'],
  },
  checkpoint: {
    alone: ['--strict-analyzer', '--allow-foreign-analyzer'],
    value: ['--output', '--commit', '--expected-commit'],
  },
  scip: { alone: ['--in-repo', '--no-in-repo'], value: ['--lang', '--timeout-ms', '--prefix'] },
} satisfies Record<string, Flags>;

/**
 * What is wrong with the options of a command, or undefined. An option without its value is
 * wrong too: `--base=$BASE` with an empty BASE would look at the folder, and pass.
 */
export function wrongGateFlag(
  command: keyof typeof FLAGS,
  argv: readonly string[],
): string | undefined {
  const { alone, value }: Flags = FLAGS[command];
  const known = [...alone, ...value, ...EVERYWHERE];
  const given = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i] ?? '';
    // `-` alone is a value: the patch comes from the input.
    if (!token.startsWith('-') || token === '-') continue;
    const [name = '', ...rest] = token.split('=');
    if (value.includes(name)) {
      const text = rest.length === 0 ? argv[++i] : rest.join('=');
      // `check-session` names the values that it takes.
      if (!text?.trim() && command !== 'check-session') return `Missing value for ${name}.`;
      given.add(name);
      continue;
    }
    if (known.includes(name)) {
      if (rest.length === 0) continue;
      return `${name} takes no value: leave out "=${rest.join('=')}".`;
    }
    const near = nearest(
      name.replace(/^-+/, ''),
      known.map((flag) => flag.replace(/^-+/, '')),
    )[0];
    const others = Object.entries(FLAGS)
      .filter(
        ([other, flags]) => other !== command && [...flags.alone, ...flags.value].includes(name),
      )
      .slice(0, 2)
      .map(([other]) => ` \`salidium ${other}\` has it.`);
    return `Unknown option for ${command}: ${name}.${others.join('')}${near ? ` Nearest: --${near}.` : ''} See: npx salidium ${command} --help`;
  }
  if (given.has('--head') && !given.has('--base'))
    return '--head is the end of a range. Name its start too, with --base=<ref>.';
  return undefined;
}
