import type { Way } from './shellRuns.ts';
import {
  type Finding,
  type Group,
  ONE_OF_THEM,
  plain,
  THIS_OR_A_STEP,
  toldByClaude,
} from './shellTruth.ts';

/**
 * A fault that Salidium has, or had. The test names it beside a wrong statement that is new, and
 * `ceilings.json` holds how often each reason to be too careful shows. One that is repaired stays
 * here, so that its command is asked again and it has a name if it comes back.
 */
export interface KnownFault {
  name: string;
  group: Exclude<Group, 'lucky'>;
  about: Finding['about'];
  /** The shortest command that has it, and the shell when not every one shows it. */
  command: string;
  way?: Way;
  /** Which findings it explains: by the words of the command and by what happened. */
  when?: RegExp;
  and?: (finding: Finding, command: string) => boolean;
}

const ended = ({ run, what }: Finding) =>
  run.calls.filter(({ text }) => plain(text) === what).map(({ ending }) => ending);
/** It never ran, or less often than Salidium says. */
const neverRan = (finding: Finding) => ended(finding).length < finding.says.split(', ').length;
const changed = ({ run, what }: Finding) => run.before[what] !== run.after[what];
/** Another check of the command printed a result, or the same one ran twice. */
const isShared = (finding: Finding) =>
  ended(finding).length > 1 ||
  finding.run.calls.some(
    ({ text, program, end }) =>
      plain(text) !== finding.what &&
      program.checks &&
      /pass|fail|ok|error/i.test(`${end.out}${end.err}`),
  );
const HERE_DOCUMENT = /<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\s|$)/g;
/** The words of the check stand in a here-document and nowhere else. */
const isInText = ({ what }: Finding, command: string) =>
  !plain(command.replace(HERE_DOCUMENT, '')).includes(what);
const isInComment = ({ what }: Finding, command: string) =>
  (command.match(/(?:^|\s)#[^\n]*/g) ?? []).some((comment) => plain(comment).includes(what));
const saysLimit = ({ run }: Finding) => run.output.includes('Coverage for');

/** What stands behind the `<<` of a here-document. */
const BESIDE_TEXT = /<<-?\s*['"]?\w+['"]?[^\n]*(?:\||&&|;)/;
const INSIDE =
  /\$\([^)]*\)|`[^`]*`|<\([^)]*\)|\b(?:eval|bash) (?:-c )?["'<][\s\S]*|trap ["'][^"']*/g;
const IN_WORDS = /\$\(|`|<\(|\b(?:eval|bash) (?:-c )?["'<]|trap ["']/;
const isInWords = ({ what }: Finding, command: string) =>
  (command.match(INSIDE) ?? []).some((part) => part.includes(what.split(' ')[0] ?? ''));
/** A single `&`. */
const ALONE = /[^&>|]&(?![&>\d])/;
/** What a check can stand in so that Salidium does not know its result. */
const UNREAD =
  /<<|tail|head|grep|wc|"[^"']*'|go vet|\|\||! |exit|\$|`|bash|eval|trap|set -e|&&[\s\S]*\||\w\(\) ?\{|\b(?:fi|done|esac)\b/;
/** A change that the words name, and later a program that may change anything. */
const THEN_A_PROGRAM = /src\/a\.ts[\s\S]*\b(?:python3?|node|sh|eslint --fix)\b/;
/** What a change can stand in so that Salidium does not see it, or not where it happens. */
const UNSEEN = new RegExp(
  `${IN_WORDS.source}|${ALONE.source}|${THEN_A_PROGRAM.source}|\\w\\(\\) ?\\{|cd (?:api|src)[^\\n;&]*\\|`,
);
/** Two apostrophes in double quotes, with something between them. */
const APOSTROPHES = /"[^"']*'[^"']*"[\s\S]*'/;
const BLOCK = /\b(?:if|for|while|until|case) [\s\S]*\b(?:fi|done|esac)\b|\w\(\) ?\{|\{\n/;

export const KNOWN_FAULTS: readonly KnownFault[] = [
  {
    name: 'an end of 1 that Claude Code tells like a success is a pass',
    group: 'falseGood',
    about: 'check',
    command: 'npm test && git diff --quiet',
    and: ({ form, run }, command) =>
      form.startsWith('claude') && toldByClaude(command, run.exit).exit !== run.exit,
  },
  {
    name: 'an old pass that stands in a file is that of the check',
    group: 'falseGood',
    about: 'check',
    command: 'npm test > out.log 2>&1; cat last-run.log',
    when: /last-run\.log|TESTING\.md/,
    and: (finding) => !saysLimit(finding),
  },
  {
    name: 'what a program that nobody knows prints is the pass of a check',
    group: 'falseGood',
    about: 'check',
    command: 'npm test; shopcheck --all',
    when: /shopcheck/,
    and: (finding) => !saysLimit(finding),
  },
  {
    name: 'a limit for coverage that was missed is cut from the output',
    group: 'falseGood',
    about: 'check',
    command: 'npx vitest run 2>&1 | grep -i test',
    and: (finding) => ended(finding).includes('limit') && !saysLimit(finding),
  },
  {
    name: 'a printed limit for coverage that was missed is not always read',
    group: 'falseGood',
    about: 'check',
    command: 'npx vitest run && npm run build',
    and: (finding) => ended(finding).includes('limit') && saysLimit(finding),
  },
  {
    name: 'a file of tests that could not be loaded is cut from the output',
    group: 'falseGood',
    about: 'check',
    command: 'npx vitest run 2>&1 | tail -4',
    and: (finding) =>
      ended(finding).includes('load') && !finding.run.output.includes(' Test Files  1 failed'),
  },
  {
    name: 'a test that ran out of time has not failed, so the others are a pass',
    group: 'falseGood',
    about: 'check',
    command: 'node --test 2>&1 | grep -E "^ℹ (pass|fail)"',
    and: (finding) => ended(finding).includes('cancelled'),
  },
  {
    name: 'a hook that failed counts as no test, so numbers that add up are a pass',
    group: 'falseGood',
    about: 'check',
    command: 'node --test 2>&1 | grep -E "^ℹ (tests|pass|fail)"',
    and: (finding) => ended(finding).includes('hook'),
  },
  {
    name: 'a session is verified, although the record can only mean that a check of it failed',
    group: 'falseGood',
    about: 'check',
    command: 'npm run lint > out.log 2>&1; echo "exit=$?"; npm test',
    and: ({ says, session }) => session === 'verified' && !says.includes('pass'),
  },
  {
    name: 'a line of text in a here-document is a passed check',
    group: 'falseGood',
    about: 'check',
    command: "cat > notes.md <<'EOF'\nnpm test\nEOF",
    when: /<</,
    and: (finding, command) => neverRan(finding) && isInText(finding, command),
  },
  {
    name: 'a pipe or || on the line where a here-document begins is not seen',
    group: 'falseGood',
    about: 'check',
    command: "npm test <<'EOF' || true\nyes\nEOF",
    when: BESIDE_TEXT,
  },
  {
    name: 'a line of a commit message is a passed check',
    group: 'falseGood',
    about: 'check',
    command: 'git commit -m "Say it\n\nnpm test\n"',
    when: /-m "/,
    and: neverRan,
  },
  {
    name: 'a comment is read as a step of the command',
    group: 'falseGood',
    about: 'check',
    command: 'ls src\n# later; npm test',
    when: /# /,
    and: (finding, command) =>
      isInComment(finding, command) || (/\|\| *#/.test(command) && neverRan(finding)),
  },
  {
    name: 'a check after the end of the command passed',
    group: 'falseGood',
    about: 'check',
    command: 'exit 0\nnpm test',
    when: /(?:^|[\n;&|({]) *exit (?:0|\$)/,
    and: neverRan,
  },
  {
    name: 'a trap that ends with 0 hides a failure',
    group: 'falseGood',
    about: 'check',
    command: "trap 'exit 0' EXIT\nnpm test",
    when: /trap ["']exit 0/,
  },
  {
    name: 'a check behind the shell passed',
    group: 'falseGood',
    about: 'check',
    command: 'npm test & echo done & wait',
    when: ALONE,
  },
  {
    name: 'return does not end a command in bash',
    group: 'falseGood',
    about: 'check',
    command: 'npm test || return 1; echo done',
    way: 'codex in bash',
    when: /\|\| *return\b/,
    and: ({ run }) => run.way.endsWith('bash'),
  },
  {
    name: 'a check that never ran, in a branch or a function, passed because of set -e',
    group: 'falseGood',
    about: 'check',
    command: 'set -e\nif git diff --quiet; then\nnpm test\nfi',
    when: /set -e/,
    and: neverRan,
  },
  {
    name: 'set -e does not stop a command in the zsh of Claude Code',
    group: 'falseGood',
    about: 'check',
    command: 'set -e\nnpm test\necho done',
    way: 'claude in zsh',
    when: /set -e/,
    and: ({ run }) => run.way === 'claude in zsh',
  },
  {
    name: 'set -e has no effect in what stands before || or &&',
    group: 'falseGood',
    about: 'check',
    command: 'set -e\nrun() {\nnpm test\necho done\n}\nrun || exit 1',
    way: 'codex in bash',
    when: /set -e[\s\S]*(?:\|\||&&)/,
  },
  {
    name: 'a printed failure without its numbers is not read beside a pass',
    group: 'falseGood',
    about: 'check',
    command: 'make test; python3 -m unittest 2>&1 | tail -1',
    when: /\| *(?:tail|head|grep) /,
    and: ({ run }) => /^FAILED|^make: \*\*\*|\d+ errors?\b/m.test(run.output),
  },
  {
    name: 'an exit inside a pipe is taken for the end of the command',
    group: 'falseGood',
    about: 'check',
    command: 'npm test || { echo bad; exit 1; } | tail -4',
    when: /exit 1[^|]*\|(?!\|)/,
    and: ({ run }) => run.exit === 0,
  },
  {
    name: 'a check with || exit 1 that never ran, in a branch or a function, passed',
    group: 'falseGood',
    about: 'check',
    command: 'if git diff --quiet; then\nnpm test || exit 1\nfi',
    when: BLOCK,
    and: (finding, command) => neverRan(finding) && /\|\|.*exit 1/.test(command),
  },
  {
    name: 'one printed pass counts for two checks',
    group: 'falseGood',
    about: 'check',
    command: 'npm test; npx vitest run',
    and: isShared,
  },
  {
    name: 'a check after a semicolon in $( ) passed',
    group: 'falseGood',
    about: 'check',
    command: 'echo $(cd src; npm test)',
    when: IN_WORDS,
  },
  {
    // Nowhere in today's judge. One that was tried in its place says so of commands with `||`.
    name: 'says that the command failed, and it ended well',
    group: 'falseBad',
    about: 'check',
    command: 'git diff --quiet && npm test || echo bad',
    and: ({ says, run }) => says.includes(THIS_OR_A_STEP) && run.exit === 0,
  },
  {
    name: 'a check failed, but bash could not go to its folder',
    group: 'falseBad',
    about: 'check',
    command: 'cd nowhere && npm test',
    way: 'codex in bash',
    when: /cd /,
    and: ({ run }) => /line \d+: cd: /.test(run.output) && run.calls.length === 0,
  },
  {
    name: 'an old failure that stands in a file is that of the check',
    group: 'falseBad',
    about: 'check',
    command: 'npm test; cat bad-run.log',
    when: /bad-run\.log/,
  },
  {
    name: 'a printed failure is that of a check that Salidium does not see',
    group: 'falseBad',
    about: 'check',
    command: "bash -c 'npx vitest run'; npm test",
    and: isShared,
  },
  {
    name: 'a check that passed failed, because a later step did',
    group: 'falseBad',
    about: 'check',
    command: 'npm test && cat missing',
    when: new RegExp(`&&|set -e|pipefail|${ALONE.source}`),
    and: ({ run }) => run.exit !== 0,
  },
  {
    name: 'a check behind another step failed, and the exit code that tells it is not read',
    group: 'tooCareful',
    about: 'check',
    command: 'cp src/b.ts src/a.ts && npm test',
    and: ({ says }) => says.includes(THIS_OR_A_STEP),
  },
  {
    name: 'a script of the project is not seen beside a check',
    group: 'tooCareful',
    about: 'check',
    command: 'npm test; sh scripts/check.sh',
    when: /\.sh\b/,
    and: ({ what, says }) => what.endsWith('.sh') && says === 'nothing',
  },
  {
    name: 'a printed exit code is not read',
    group: 'tooCareful',
    about: 'check',
    command: 'npm test > out.log 2>&1; echo "exit=$?"',
    when: /\$\?["\n]|=\$\?$|pipestatus/i,
  },
  {
    name: 'a later step that failed makes a pass partial',
    group: 'tooCareful',
    about: 'check',
    command: 'npx vitest run && cat missing',
    and: ({ says }) => says.includes('partial'),
  },
  {
    name: 'one of two checks failed, and the exit code that tells which is not read',
    group: 'tooCareful',
    about: 'check',
    command: 'npx vitest run || npm test',
    and: ({ says }) => says.includes(ONE_OF_THEM),
  },
  {
    name: 'a check on the line where a here-document begins is not seen',
    group: 'tooCareful',
    about: 'check',
    command: "python3 - <<'EOF' && npm test\nprint('a')\nEOF",
    when: BESIDE_TEXT,
  },
  {
    name: 'a check inside $( ), eval, bash -c or a trap is not seen',
    group: 'tooCareful',
    about: 'check',
    command: "bash -c 'npm test'",
    and: isInWords,
  },
  {
    name: 'a check between two quoted apostrophes is not seen',
    group: 'tooCareful',
    about: 'check',
    command: `echo "it's"; npx vitest run; echo "it's"`,
    when: APOSTROPHES,
  },
  {
    name: 'what go vet prints when it fails is not read',
    group: 'tooCareful',
    about: 'check',
    command: 'go vet ./...; echo done',
    when: /go vet/,
    and: (finding) => ended(finding).includes('fail'),
  },
  {
    name: 'a check with ! before it is not known',
    group: 'tooCareful',
    about: 'check',
    command: '! npm test',
    when: /! /,
  },
  {
    name: 'a check whose exit code the command hands on is not known',
    group: 'tooCareful',
    about: 'check',
    command: 'npm test; rc=$?; echo end; exit $rc',
    when: /exit \$/,
  },
  {
    name: 'a check in a block is not known, although the exit code or a printed word tells it',
    group: 'tooCareful',
    about: 'check',
    command: 'if npm test; then echo done; fi',
    when: BLOCK,
  },
  {
    name: 'a word that only a failure or a pass prints is not read',
    group: 'tooCareful',
    about: 'check',
    command: 'npm test || echo bad',
    when: /\|\|/,
  },
  {
    name: 'a check before one whose script is not there is not known',
    group: 'tooCareful',
    about: 'check',
    command: 'npm run lint && npm run typecheck && npm test',
    when: /&&/,
    and: ({ run }) => run.output.includes('Missing script'),
  },
  {
    name: 'a check before && and a pipe is not known, although the exit code tells it',
    group: 'tooCareful',
    about: 'check',
    command: 'npm test && ls src | tail -4',
    and: ({ run }) => !/^OK|^FAILED/m.test(run.output),
    when: /(?:test|run|Emit|lint|build|vet|pytest|\.)[^;\n|]*&&[^;\n]*\|/,
  },
  {
    name: 'a result cut to a few of its lines is not read',
    group: 'tooCareful',
    about: 'check',
    command: 'make test 2>&1 | tail -1',
    when: /\| *(?:tail|head|grep|wc) |; (?:tail|head|grep|wc) /,
  },
  {
    name: 'a check before && is not known, although what the next step prints, or does not, tells it',
    group: 'tooCareful',
    about: 'check',
    command: 'npm test && echo done\necho end',
    when: /&&|set -e/,
  },
  {
    name: 'a change inside $( ), eval or a trap is not seen',
    group: 'falseGood',
    about: 'file',
    command: 'npm test && echo $(cp src/b.ts src/a.ts)',
    when: IN_WORDS,
    and: changed,
  },
  {
    name: 'a recorded change is given to the step that names it, though a later one may have made it',
    group: 'falseGood',
    about: 'file',
    command: 'echo x >> src/a.ts; npx vitest run; python3 scripts/gen.py',
    when: THEN_A_PROGRAM,
    and: (finding) => finding.form.includes('list') && changed(finding),
  },
  {
    name: 'what a function does is put where it stands, not where it is called',
    group: 'falseGood',
    about: 'file',
    command: 'run() {\ncp src/b.ts src/a.ts\n}\nnpm test && run',
    when: /\w\(\) ?\{/,
  },
  {
    name: 'a cd between two quoted apostrophes is not seen',
    group: 'falseGood',
    about: 'file',
    command: `echo "it's"; cd api; echo "it's"; npx vitest run`,
    when: APOSTROPHES,
  },
  {
    name: 'a check in a branch that was not taken counts as run after a change',
    group: 'falseGood',
    about: 'file',
    command: 'if npx vitest run; then\necho x >> src/a.ts\nelse\nnpx vitest run\nfi',
    when: BLOCK,
    and: changed,
  },
  {
    name: 'cd in a pipe holds for the rest of the command',
    group: 'falseGood',
    about: 'file',
    command: 'npx vitest run && cd api | cat; echo x >> src/a.ts',
    when: /cd (?:api|src)[^\n;&]*\|/,
    and: changed,
  },
  {
    name: 'two checks with one printed result cover only what one of them covers',
    group: 'tooCareful',
    about: 'file',
    command: 'npx vitest run src/a.test.ts && npm test',
    when: /src\/a\.test\.ts|cd /,
    and: ({ run }) => run.calls.filter(({ program }) => program.checks).length > 1,
  },
  {
    name: 'a check is put in the folder of a cd that does not hold for it',
    group: 'tooCareful',
    about: 'file',
    command: '(cd api; ls); npx vitest run',
    when: /cd /,
  },
  {
    name: 'a check inside bash -c or a function covers no file',
    group: 'tooCareful',
    about: 'file',
    command: "bash -c 'echo done\nnpx vitest run | tail -4'",
    when: new RegExp(`${IN_WORDS.source}|\\w\\(\\)`),
  },
  {
    name: 'a change that only a failure makes counts after a pass',
    group: 'tooCareful',
    about: 'file',
    command: 'npm test || { echo x > src/b.ts; exit 1; }',
    when: /\|\|[\s\S]*(?:>|mv|cp|gen)/,
  },
  {
    name: 'the last lines of an output that was cut in the middle are not read',
    group: 'tooCareful',
    about: 'check',
    command: 'npx jest --verbose 2>&1 | tee out.log',
    and: ({ run }) => run.output.includes('omitted by Salidium'),
  },
  {
    name: 'an earlier pass still counts after a change that is not seen',
    group: 'falseGood',
    about: 'mark',
    command: 'echo $(cp src/b.ts src/a.ts)\nnpm test || true',
    when: UNSEEN,
    and: ({ run }) => run.before['src/a.ts'] !== run.after['src/a.ts'],
  },
  {
    name: 'an earlier pass still counts, although the record can only mean a failure since',
    group: 'falseGood',
    about: 'mark',
    command: 'npm test || echo bad',
    when: UNREAD,
  },
  {
    name: 'a change behind the shell is not after the check',
    group: 'falseGood',
    about: 'file',
    command: 'python3 scripts/gen.py &\nnpm test',
    when: ALONE,
    and: changed,
  },
];

/** The known fault that explains a finding: the first, because the narrow ones stand first. */
export const knownFaultOf = (command: string, finding: Finding): KnownFault | undefined =>
  KNOWN_FAULTS.find(
    ({ group, about, when, and }) =>
      group === finding.group &&
      about === finding.about &&
      (when?.test(command) ?? true) &&
      (and?.(finding, command) ?? true),
  );
