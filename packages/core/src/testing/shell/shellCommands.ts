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

/** `count` different commands with one to three checks. */
export function makeCommands(seed: number, count: number, behind = false): string[] {
  const random = randomNumbers(seed);
  const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
  const step = () => pick(random() < 0.6 ? CHECKS : random() < 0.6 ? LOOKS : CHANGES);
  const make = (depth: number): string => {
    if (depth === 0 || random() < 0.2) return step();
    const forms = behind && random() < 0.05 ? BEHIND : random() < 0.6 ? COMMON : RARE;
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
