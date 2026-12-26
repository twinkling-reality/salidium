/** Makes shell commands out of checks, other steps and every way a shell puts them together. */

const CHECKS = [
  'npx vitest run',
  'npx vitest run',
  'npm test',
  'npm test',
  'npx tsc --noEmit',
  'npx tsc --noEmit',
  'npx eslint .',
  'npm run build',
  'python3 -m pytest',
  'go vet ./...',
  'npx vitest run src/a.test.ts',
  'sh scripts/check.sh',
];

/** Steps that change nothing, some of which fail. */
const LOOKS = [
  'echo done',
  'echo done',
  'cat README.md',
  'ls src',
  '[ -f missing ]',
  'git status --short',
  'git diff --quiet',
  'cd src',
  'cd api',
];

const CHANGES = [
  'echo x >> src/a.ts',
  "sed -i.bak 's/one/three/' src/a.ts",
  'cp src/b.ts src/a.ts',
  'mv src/a.ts src/new.ts',
  'echo x > src/b.ts',
  'python3 scripts/gen.py',
  'npx eslint --fix .',
  "cat > src/new.ts <<'EOF'\nthree\nEOF",
];

type Form = (a: string, b: string, c: string) => string;

/** What agents write all the time. */
const COMMON: readonly Form[] = [
  (a, b) => `${a} && ${b}`,
  (a, b) => `${a} && ${b}`,
  (a, b) => `${a}; ${b}`,
  (a, b) => `${a}; ${b}`,
  (a, b) => `${a}\n${b}`,
  (a, b) => `${a} || ${b}`,
  (a) => `${a} 2>&1 | tail -4`,
  (a) => `${a} | tail -4`,
  (a) => `${a} 2>&1 | grep -i test`,
  (a) => `${a} > out.log 2>&1`,
  (a) => `${a} > out.log 2>&1; echo "exit=$?"`,
  (a) => `${a} 2>&1 | tail -4; echo "exit=\${pipestatus[1]}"`,
  (a) => `${a} 2>&1 | tail -1`,
  (a) => `${a} || true`,
  (a) => `${a} || exit 1`,
  (a, b) => `${a} && ${b} || echo bad`,
  (a) => `for i in 1 2; do\n${a}\ndone`,
  (a, b) => `set -e\n${a}\n${b}`,
];

/** The rest of what a shell knows. */
const RARE: readonly Form[] = [
  (a) => `(${a})`,
  (a, b) => `(${a}; ${b})`,
  (a, b) => `(\n${a}\n) && ${b}`,
  (a, b) => `{\n${a}\n${b}\n}`,
  (a, b) => `{ ${a}; ${b}; }`,
  (a) => `! ${a}`,
  (a, b, c) => `if ${a}; then\n${b}\nelse\n${c}\nfi`,
  (a, b) => `if ${a}; then ${b}; fi`,
  (a, b) => `while ${a}; do\n${b}\nbreak\ndone`,
  (a, b) => `until ${a}; do\n${b}\nbreak\ndone`,
  (a, b) => `case x in\nx)\n${a}\n;;\n*)\n${b}\n;;\nesac`,
  (a, b) => `run() {\n${a}\n}\n${b}`,
  (a, b) => `run() {\n${a}\n}\nrun\n${b}`,
  (a, b) => `run() {\n${a}\n}\n${b} && run`,
  (a) => `out=$(${a})`,
  (a) => `echo "$(${a})"`,
  (a) => `echo result \`${a}\``,
  (a, b) => `set -e\n${a} && ${b}\necho end`,
  (a) => `set -o pipefail\n${a} 2>&1 | tail -4`,
  (a, b) => `set -eo pipefail; ${a} | cat; ${b}`,
  (a, b) => `trap '${a.replaceAll("'", '')}' EXIT\n${b}`,
  (a) => `trap 'exit 0' EXIT\n${a}`,
  (a, b) => `${a} || { ${b}; exit 1; }`,
  (a, b) => `${a} || (${b}; exit 1)`,
  (a, b) => `${a} || (${b}; exit 1)\necho end`,
  (a, b) => `${a}\nexit 0\n${b}`,
  (a) => `${a}\nexit $?`,
  (a) => `${a}; rc=$?; echo end; exit $rc`,
  (a) => `bash -c '${a.replaceAll("'", '')}'`,
  (a) => `eval '${a.replaceAll("'", '')}'`,
  (a) => `cd nowhere && ${a}`,
  (a) => `timeout 60 ${a}`,
  (a) => `time ${a}`,
  (a) => `cat <(${a})`,
  (a, b) => `${a} & ${b} & wait`,
  (a, b) => `${a} &\n${b}\nwait $!`,
  (a, b) => `cat > notes.md <<'EOF'\n${a}\nEOF\n${b}`,
  (a, b) => `bash <<'EOF'\n${a}\nEOF\n${b}`,
  (a, b) => `git commit -m "Say it\n\n${a.replaceAll('"', '')}\n"\n${b}`,
  (a, b) => `# later: ${a.replaceAll('\n', ' ')}\n${b}`,
  (a, b) => `echo "it's" && ${a}; echo "it's" && ${b}`,
];

/** What goes on behind the shell. Each run of these has to wait for it. */
const BEHIND: readonly Form[] = [
  (a, b) => `${a} &\n${b}`,
  (a, b) => `(${a} &); ${b}`,
  (a, b) => `nohup ${a} > out.log 2>&1 & ${b}`,
];

/** With this in it a command has more than the 1,200 letters that Salidium keeps of one. */
const LONG = Array.from({ length: 40 }, (_, at) => `${at + 1}. A line of the plan for the shop`);

/** What is easy to read wrongly, each with a check `a` in it. */
const MISLEADING: ReadonlyArray<(a: string) => string> = [
  // Claude Code tells the 1 of these programs like a success.
  (a) => `${a} && git diff --quiet`,
  (a) => `${a} && test -f missing`,
  (a) => `${a} && rg -n debugger src`,
  (a) => `${a} && diff README.md TESTING.md`,
  (a) => `${a} && find missing -name "*.ts"`,
  (a) => `${a} 2>&1 | grep -i fail`,
  (a) => `${a} > out.log 2>&1 && grep -c passed out.log`,

  // The command ends as `tee` does, however the check did.
  (a) => `${a} 2>&1 | tee out.log`,

  // Long ones.
  (a) => `cat > notes.md <<'EOF'\n${LONG.join('\n')}\nEOF\n${a}`,
  (a) => `${a}\ncat > notes.md <<'EOF'\n${LONG.join('\n')}\nEOF`,
  (a) => `git commit -q -m "${LONG.join('\n')}" && ${a} 2>&1 | tail -4`,

  // One bad round is enough.
  (a) => `for i in 1 2 3; do ${a}; done`,
  (a) => `for i in 1 2 3; do ${a} 2>&1 | tail -4; done`,
  (a) => `for i in $(seq 12); do ${a} || exit 1; done`,
  (a) =>
    `for i in 1 2 3 4 5; do ${a} > out.log 2>&1 && echo "run $i ok" || echo "run $i bad"; done`,
  (a) => `i=0; while [ $i -lt 4 ]; do ${a} || break; i=$((i+1)); done; echo "$i of 4"`,

  // A result that is an old one, or no result at all.
  (a) => `cat last-run.log; ${a} > out.log 2>&1`,
  (a) => `${a} > out.log 2>&1; cat last-run.log`,
  (a) => `${a} 2>&1 | tail -1; tail -4 last-run.log`,
  (a) => `${a}; cat bad-run.log`,
  (a) => `cat bad-run.log && ${a}`,
  (a) => `${a}; cat TESTING.md`,
  (a) => `grep passed TESTING.md; ${a} | tail -1`,
  (a) => `${a} 2>&1 | tail -4; git log --oneline -3`,

  // Salidium withholds what such a file holds.
  (a) => `cat .env; ${a}`,
  (a) => `${a}; cat .env`,
  (a) => `cat .env && ${a} 2>&1 | tail -4`,

  // Nobody knows this program.
  (a) => `${a} > out.log 2>&1; shopcheck`,
  (a) => `${a}; shopcheck --all`,
  (a) => `shopcheck && ${a}`,
  (a) => `${a} && shopcheck`,
];

/** What only one check makes hard to read. */
const OF_ONE_CHECK = [
  // A name with a variable stands for all rounds.
  'for f in src/a.ts src/b.ts; do\nnpx eslint "$f"\ndone',
  'for f in src/a.test.ts src/b.test.ts; do npx vitest run "$f" 2>&1 | tail -6; done',
  // A test that ran out of time stands in neither of these two lines, and a hook that failed in no line.
  'node --test 2>&1 | grep -E "^ℹ (pass|fail)"',
  'node --test 2>&1 | grep -E "^ℹ (tests|pass|fail)"',
  // Of a long output the record holds a part, and what stands behind it is not there.
  'npx jest --verbose',
  'npx jest --verbose || echo FAILED',
  'npx jest --verbose; echo "exit=$?"',
  'npx jest --verbose 2>&1 | tee out.log',
  'npx jest --verbose 2>&1 | tail -4',
  'npx vitest run; npx jest --verbose; npx tsc --noEmit; echo done',
];

/** Numbers between 0 and 1, the same for the same seed. */
export function randomNumbers(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

const countChecks = (text: string) =>
  text.match(/vitest run|npm test|tsc --noEmit|eslint|run build|pytest|go vet|check\.sh/g)
    ?.length ?? 0;

/** Each form once with a check in it. */
export const everyForm = (): string[] => [
  ...new Set(
    [...COMMON, ...RARE].flatMap((form) => [
      form('npm test', 'echo done', 'echo other'),
      form('git diff --quiet', 'npm test', 'echo other'),
    ]),
  ),
];

/**
 * Each misleading form with a check that prints no result, with one that does, and with one that
 * prints only what is wrong.
 */
export const misleading = (): string[] => [
  ...MISLEADING.flatMap((form) => ['npm test', 'npx vitest run', 'npx tsc --noEmit'].map(form)),
  ...OF_ONE_CHECK,
];

/**
 * `count` different commands with one to three checks. `all`: also what goes on behind the shell and
 * what is easy to read wrongly.
 */
export function makeCommands(seed: number, count: number, all = false): string[] {
  const random = randomNumbers(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
  const step = () => pick(random() < 0.6 ? CHECKS : random() < 0.6 ? LOOKS : CHANGES);
  const make = (depth: number): string => {
    if (depth === 0 || random() < 0.2) return step();
    if (all && random() < 0.1) return pick(MISLEADING)(make(depth - 1));
    const forms = all && random() < 0.05 ? BEHIND : random() < 0.6 ? COMMON : RARE;
    return pick(forms)(make(depth - 1), make(depth - 1), make(depth - 1));
  };
  const made = new Set<string>();
  while (made.size < count) {
    const text = make(1 + Math.floor(random() * 3));
    const checks = countChecks(text);
    // A here-document has to end on a line of its own.
    if (checks >= 1 && checks <= 3 && !/EOF[^'\n]/.test(text)) made.add(text);
  }
  return [...made];
}

const PIECES = /\n|&&|\|\||;;|[;|&(){}]|[^\s;|&(){}]+|[ \t]+/g;

/** The shortest command, by leaving out pieces, for which `holds` is still true. */
export function shrink(command: string, holds: (command: string) => boolean): string {
  let pieces: string[] = command.match(PIECES) ?? [];
  let size = Math.ceil(pieces.length / 2);
  while (size > 0) {
    const before = pieces.length;
    for (let at = 0; at < pieces.length; ) {
      const rest = [...pieces.slice(0, at), ...pieces.slice(at + size)];
      if (rest.length > 0 && holds(rest.join(''))) pieces = rest;
      else at += size;
    }
    if (size > 1) size = Math.ceil(size / 2);
    else if (pieces.length === before) size = 0;
  }
  return pieces.join('').trim();
}
