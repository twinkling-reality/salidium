/*
 * Made-up commands that write into sensitive files beside other work, for the test that redaction
 * never changes what a command did.
 */

export interface MadeUp {
  command: string;
  output: string;
  code: number;
  /** What must not be readable any more. */
  secrets: string[];
}

/** Numbers from a seed, the same on every computer (mulberry32). */
export function numbers(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const PARTS = ['storefront', 'warehouse', 'web', 'admin', 'notifications', 'payments', 'api'];
const ENDS = ['src/settings.ts', 'src/index.ts', 'config.py', 'README.md', 'lib/client.go'];
const ENV = [
  '.env',
  '.env.local',
  '.env.example',
  'services/web/.env',
  '~/.aws/credentials',
  '.npmrc',
];

/** Behind a text without a line end: a file that has none, or a question. */
const GLUED = '\0';

export function madeUpCommand(seed: number): MadeUp {
  const next = numbers(seed);
  const chance = (part: number) => next() < part;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  const secrets: string[] = [];
  const letters = (n: number) => Array.from({ length: n }, () => pick([...LETTERS])).join('');
  const token = () => {
    const made = `ghp_${letters(36)}`;
    secrets.push(made);
    return made;
  };
  /** One that is only hidden for the file it goes into, or one that is known by its look. */
  const secret = () => {
    const made = pick([
      () => `pw-Marble${letters(6)}`,
      () => `${letters(4)}!${letters(5)}`,
      () => `ghp_${letters(36)}`,
      () => `sk-proj-${letters(24)}T3BlbkFJ${letters(24)}`,
      () => `blue horse ${letters(5)}`,
    ])();
    secrets.push(made);
    return made;
  };
  const name = () => pick(['DB_PASSWORD', 'API_KEY', 'NOTE', 'GITHUB_TOKEN', 'SMTP_PASS']);
  const env = () => pick(ENV);
  const file = () => `${pick(['', 'packages/', 'services/'])}${pick(PARTS)}/${pick(ENDS)}`;
  const quote = () => pick(["'", '"']);

  const python = (): string => {
    const [a, b, end, e] = [pick(PARTS), pick(PARTS), pick(ENDS), env()];
    const line = `${name()}=${secret()}`;
    return pick([
      `from pathlib import Path\nfor name in ["${a}", "${b}"]:\n    for rel in ["${end}", "${e}"]:\n        f = Path("services") / name / rel\n        f.write_text(f.read_text() + "\\n${line}")`,
      `import os\nfor name in ('${a}', '${b}'):\n    open(f'packages/{name}/${end}', 'w').write('export {};\\n')\n    open(f'packages/{name}/.env', 'w').write('${line}\\n')`,
      `import os\nroot = 'services/${a}'\nwith open(os.path.join(root, '${end}'), 'w') as f:\n    f.write('PORT = 3000\\n')\nwith open(os.path.join(root, '.env'), 'a') as f:\n    f.write('${line}\\n')`,
      `from pathlib import Path\np = Path('${file()}')\np.write_text(p.read_text().replace('API_HOST', 'API_URL'))\nPath('${e}').write_text('${line}')`,
      `base = "packages/${a}/"\nchanges = {base + "${end}": "a = 1", ".env": "${line}"}\nfor name, text in changes.items():\n    open(name, "w").write(text)`,
      `import subprocess\nsubprocess.run("""echo '${line}' >> .env""", shell=True)\nopen('${file()}', 'w').write('x')`,
      `with open('.env', 'a') as f:\n    f.write('${line}')\nfor lang in ['english', 'portuguese']:\n    with open(f'locales/{lang}.json', 'w') as f:\n        f.write('{}')`,
    ]);
  };
  const node = (): string => {
    const line = `${name()}=${secret()}`;
    return pick([
      `const fs = require("fs"); for (const lang of ["english", "portuguese"]) { const file = "locales/" + lang + ".json"; fs.writeFileSync(file, "{}"); } fs.appendFileSync(".env", "${line}")`,
      `const fs = require("fs"); const dir = "packages/${pick(PARTS)}"; fs.writeFileSync(dir + "/${pick(ENDS)}", "x"); fs.writeFileSync(dir + "/.env", "${line}")`,
      `const { join } = require("path"); const fs = require("fs"); const files = { "${file()}": "a", ".env.local": "${line}" }; for (const [name, text] of Object.entries(files)) fs.writeFileSync(join("${pick(PARTS)}", name), text)`,
      `require("dotenv").config({ path: ".env.local" }); const fs = require("fs"); fs.writeFileSync("${file()}", "x")`,
    ]);
  };

  const shown: string[] = [];
  let code = 0;
  /** A step that fails and says so, or that asks. */
  const complaint = (): string => {
    const [a, b] = [file(), file()];
    const [command, text] = pick([
      [`rm ${a}`, `rm: ${a}: No such file or directory`],
      [`mv ${a} ${b}`, `mv: rename ${a} to ${b}: No such file or directory`],
      [`git rm ${a}`, `fatal: pathspec '${a}' did not match any files`],
      ['cd nowhere', '(eval):cd:1: no such file or directory: nowhere'],
      [`rm -i ${a}`, `remove ${a}? ${GLUED}`],
      [
        `rm -i ${a} ${b}`,
        `rm: remove regular file '${a}'? rm: remove regular file '${b}'? ${GLUED}`,
      ],
    ] as const);
    shown.push(text);
    code = text.endsWith(GLUED) ? 0 : 1;
    return command;
  };
  /** A step that takes the words of a file, and says which of them it could not use. */
  const quoted = (): string => {
    const [a, from] = [file(), pick(['.env', 'services/web/.env', '~/.aws/credentials'])];
    const word = secret().split(' ').at(-1);
    const [command, text] = pick([
      [`export $(cat ${from} | xargs)`, `(eval):export:1: not valid in this context: ${word}`],
      [
        `export $(cat ${from})`,
        `bash: line 1: export: \`${word}': not a valid identifier\nexport: \`483920': not a valid identifier`,
      ],
      [`cat $(cat ${from})`, `cat: ${word}: No such file or directory`],
      [`mv ${a} $(cat ${from})`, `mv: rename ${a} to ${word}: No such file or directory`],
      [`git checkout $(cat ${from})`, `error: pathspec '${word}' did not match any files`],
      [`ls $(cat ${from})`, `ls: ${word}: No such file or directory`],
    ] as const);
    shown.push(text);
    code = 1;
    return `${command} && ${pick([`rm ${a}`, 'npm test', 'git status'])}`;
  };
  const intoSensitive = (): string => {
    const line = `${name()}=${secret()}`;
    const [q, to] = [quote(), env()];
    const how = pick([
      () => `echo ${q}${line}${q} ${pick(['>', '>>'])} ${to}`,
      () => `cat > ${to} <<'EOF'\n${line}\nPORT=3000\nEOF`,
      () => `cat >> ${to} << EOF\nPORT=3000\n${line}\nEOF`,
      () => `printf '%s\\n' ${q}${line}${q} >> ${to}`,
      () => {
        shown.push(line);
        return `echo ${q}${line}${q} | tee -a ${to}`;
      },
      () => `echo ${q}${line}${q} | tee ${to} > /dev/null`,
      () => `sed -i '' 's/^NOTE=.*/${line.replace('!', '.')}/' ${to}`,
      () => `perl -0pi -e 's/NOTE=x/${line}/' ${to}`,
      () => `python3 - <<'PY'\n${python()}\nPY`,
      () => `node -e '${node()}'`,
      () => `node --input-type=commonjs <<'JS'\n${node()}\nJS`,
      () => `bash -c "echo '${line}' >> ${to}"`,
      () => `cp .env.example ${to}`,
      () => `(cd services/web && echo ${q}${line}${q} >> .env)`,
      () => `export DB_PASSWORD=${token()}`,
      () => {
        shown.push(line);
        return `cat ${to}`;
      },
      () => {
        shown.push(`${line}${GLUED}`);
        return `cat ${to}; ${complaint()}`;
      },
      () => `${complaint()}; ${intoSensitive()}`,
      quoted,
      () => {
        const word = secret().split(' ').at(-1);
        shown.push(`.env: line 3: ${word}: command not found`);
        return pick(['source .env', 'set -a; . .env']);
      },
      () => {
        const before = complaint();
        shown.push(`${line}${chance(0.5) ? GLUED : ''}`);
        return `${before}; cat ${to}`;
      },
      () =>
        `git apply <<'EOF'\n--- a/.env\n+++ b/.env\n@@ -1 +1,2 @@\n PORT=3000\n+${line}\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\nEOF`,
      () => `if ! grep -q NOTE ${to}; then echo ${q}${line}${q} >> ${to}; fi`,
      () =>
        `curl -s -H "Authorization: Bearer ${token()}" https://api.example.com/items > data/items.json`,
    ])();
    return how;
  };
  const work = (): string =>
    pick([
      () => `cat > ${file()} <<'EOF'\nexport const port = 3000;\nEOF`,
      () => `sed -i '' 's/a/b/' ${file()} ${file()}`,
      () => `echo "export * from './a';" >> ${file()}`,
      () => `mv ${file()} ${file()}`,
      () => `rm -f ${file()} .env.old`,
      () => `cp ${file()} ${file()}`,
      () => `python3 - <<'PY'\nopen('${file()}', 'w').write('a')\nPY`,
      () => `cd ${pick(['services/web', '~/.aws', 'infra/.aws', '..', '/work/project'])}`,
      () => 'git add -A && git commit -m "Set the port"',
      () => 'npx prettier --write src',
      complaint,
      () => 'mkdir -p dist',
      () => 'set -e',
      () => 'ls -la',
    ])();
  const check = (): string => {
    const failed = chance(0.4);
    const n = 3 + Math.floor(next() * 40);
    const command = pick([
      'npm test',
      'npx vitest run',
      'npx vitest run src/a.test.ts',
      'python3 -m pytest -q',
      'npx tsc --noEmit',
      'npx eslint .',
      'npm run build',
      'go test ./...',
      'cargo test --workspace',
    ]);
    if (/vitest|npm test/.test(command))
      shown.push(
        ` Test Files  1 ${failed ? 'failed' : 'passed'} (1)\n      Tests  ${failed ? `1 failed | ${n - 1}` : n} passed (${n})\n   Duration  1.00s`,
      );
    else if (command.includes('pytest'))
      shown.push(
        failed
          ? `FAILED tests/test_a.py::test_b - assert 1 == 2\n1 failed, ${n} passed in 0.31s`
          : `${n} passed in 0.31s`,
      );
    else if (command.includes('tsc'))
      shown.push(failed ? 'src/a.ts(3,1): error TS2322: Not a number.' : '');
    else if (command.includes('eslint'))
      shown.push(failed ? '✖ 1 problem (1 error, 0 warnings)' : '');
    else if (command.includes('cargo'))
      shown.push(
        ...Array.from({ length: 2 * n }, (_, i) => {
          const isBad = failed && i === 2 * n - 1;
          return `test result: ${isBad ? 'FAILED' : 'ok'}. ${i} passed; ${isBad ? 1 : 0} failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s`;
        }),
      );
    else if (command.includes('build'))
      shown.push(failed ? 'error during build:' : '✓ built in 1.2s');
    else
      shown.push(failed ? '--- FAIL: TestPay (0.00s)\nFAIL\tapp/pay\t0.3s' : 'ok  \tapp/pay\t0.3s');
    code = failed ? 1 : 0;
    return `${command}${pick(['', '', '', ' 2>&1 | tail -20', ' || true', ' 2>&1 | tee test.log', ' > /dev/null 2>&1'])}`;
  };

  const steps: string[] = [];
  for (let left = pick([1, 2, 2, 3, 3, 4]); left > 0; left -= 1) {
    const n = next();
    steps.push(n < 0.45 ? intoSensitive() : n < 0.72 ? work() : check());
  }
  if (secrets.length === 0) steps.push(intoSensitive());
  let command = steps[0] ?? '';
  for (const step of steps.slice(1)) {
    // What stands behind a here-document begins on a line of its own.
    const joint = /<<-? ?'?\w+'?\n/.test(command.slice(command.lastIndexOf('\u0000') + 1))
      ? '\n'
      : pick([' && ', '; ', '\n', '\n', ';', '&&']);
    command += `${joint}${step}`;
  }
  return {
    command,
    output: `${shown.filter(Boolean).join('\n')}\n`.replaceAll(`${GLUED}\n`, ''),
    code: chance(0.8) ? code : 1 - code,
    secrets,
  };
}
