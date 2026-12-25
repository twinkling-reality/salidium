import { numbers } from './madeUpCommands.ts';

/*
 * Commands with exactly one statement that writes a sensitive file, among others that do not, in
 * groups, loops, functions and here-documents. Each knows by itself what may go: the text of that
 * one statement, and not a letter before or behind it.
 */

export interface OneWrite {
  before: string;
  statement: string;
  after: string;
  /** What the statement puts into the sensitive file. */
  values: string[];
}

/** A part of a file of this repository, which a command writes into one of the same kind. */
export interface Body {
  name: string;
  text: string;
}

type Around = (inner: string) => string;
/** Stands for the statement while the command around it is made. */
const HOLE = '\u0000';

export function oneSensitiveWrite(seed: number, bodies: readonly Body[]): OneWrite {
  const next = numbers(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  let count = 0;
  const values: string[] = [];
  const value = () => {
    count += 1;
    const made = pick([`mango-tango-${count}x`, `blue horse ${count}x`, `it is=${count}x!`]);
    values.push(made);
    return made;
  };
  const env = () => pick(['.env', '.env.local', 'apps/web/.env', '"$HOME/app/.env"', '.npmrc']);
  const file = () =>
    `${pick(['src', 'apps/web/src', 'lib', 'docs'])}/${pick(['config', 'routes', 'server', 'index'])}`;
  const word = () => {
    count += 1;
    return `END_${count}`;
  };

  const statement = (): string => {
    const [a, to] = [value(), env()];
    const end = word();
    return pick([
      () => `echo "ROUTE=${a}" ${pick(['>', '>>'])} ${to}`,
      () => `printf 'ROUTE=%s\\n' "${a}" >> ${to}`,
      () => `cat > ${to} <<'${end}'\nROUTE=${a}\nPLACE=${value()}\n${end}`,
      () => `cat <<${end} | sudo tee -a ${to} > /dev/null\nROUTE=${a}\n${end}`,
      () => `echo "ROUTE=${a}" | tee -a ${to}`,
      () => `sed -i 's/^ROUTE=.*/ROUTE=${a}/' ${to}`,
      () => `perl -0pi -e 's/ROUTE=x/ROUTE=${a}/' ${to}`,
      () => `python3 -c "open('.env', 'w').write('ROUTE=${a}')"`,
      () =>
        `python3 - <<'${end}'\np = '.env'\ns = open(p).read()\nopen(p, 'w').write(s + 'ROUTE=${a}')\n${end}`,
      () => `node -e "require('fs').appendFileSync('.env', 'ROUTE=${a}')"`,
      () => `bash -c "echo 'ROUTE=${a}' > .env"`,
      () => `bash -c "echo 'ROUTE=${a}'" > ${to}`,
      () => `ssh box "cat >> /srv/.env" <<'${end}'\nROUTE=${a}\n${end}`,
      () => `{ echo "ROUTE=${a}"; echo 'PLACE=${value()}'; } > ${to}`,
      () => `for k in A B; do echo "$k=${a}"; done >> ${to}`,
      () => `for kv in "A=${a}" "B=${value()}"; do echo "$kv" >> ${to}; done`,
      () => `while read -r line; do echo "$line" >> ${to}; done <<'${end}'\nROUTE=${a}\n${end}`,
      () => `body='ROUTE=${a}\nPORT=80'\nprintf '%s' "$body" > ${to}`,
      () => `put() { echo "$1" >> ${to}; }\nput "ROUTE=${a}"`,
      () => `jq -n '{"route": "${a}"}' > credentials.json`,
      () => `if ! grep -q ROUTE ${to}; then echo "ROUTE=${a}" >> ${to}; fi`,
      () => `tee -a ${to} <<< "ROUTE=${a}"`,
      () => `mytool --set "ROUTE=${a}" --quiet > ${to}`,
      () => `ROUTE="${a}"\ncat > ${to} <<${end}\nROUTE=$ROUTE\n${end}`,
      () => `for f in ${to} api/.env; do echo "ROUTE=${a}" >> "$f"; done`,
      () => `TO=${to}\necho "ROUTE=${a}" >> "$TO"`,
      () => `put() { local k="$1" v="$2"; echo "$k=$v" >> ${to}; }\nput ROUTE "${a}"`,
      () => `ALL=("ROUTE=${a}" "PLACE=${value()}")\nprintf '%s\\n' "\${ALL[@]}" > ${to}`,
      () => `P="${a}"\nURL="http://box/$P"\necho "URL=$URL" >> ${to}`,
      () => `ROUTE="${a}" envsubst < .env.template > ${to}`,
      () => `sh -c 'echo "$1" >> .env' _ "ROUTE=${a}"`,
      () => `echo "ROUTE=${a}$(openssl rand -hex 32)" >> ${to}`,
      () => `echo "ROUTE=$(uuidgen) ${a}" >> ${to}`,
      () => `printf 'KEY=%s\n' "${a}\`date +%s\`-${value()}" >> ${to}`,
      () => `ROUTE="${a}-$(date +%s)"\necho "ROUTE=$ROUTE" >> ${to}`,
      () => `awk -v r="${a}" '/^ROUTE=/ {print "ROUTE=" r; next} {print}' .env.example > ${to}`,
      () =>
        `node <<'${end}'\nconst fs = require('node:fs');\nconst lines = ['ROUTE=${a}', 'PLACE=${value()}'];\nfs.writeFileSync('.env', lines.join('\\n'));\n${end}`,
      () =>
        `python3 - <<'${end}'\nfrom pathlib import Path\nvalues = {"ROUTE": "${a}", "PLACE": "${value()}"}\nwith Path(".env").open("a") as f:\n    for name, one in values.items():\n        f.write(f"{name}={one}\\n")\n${end}`,
    ])();
  };

  const other = (): string => {
    const end = word();
    const body = pick(bodies);
    const name = `${file()}-${body.name}`;
    return pick([
      () => `cat > ${name} <<'${end}'\n${body.text}\n${end}`,
      () => `cat > ${name} <<'${end}'\n${body.text}\n${end}`,
      () => `cat <<'${end}' | tee ${name}\n${body.text}\n${end}`,
      () =>
        `cat > ${file()}.html <<'${end}'\n<p class="lead text">Copy it to <code>.env</code></p>\n${end}`,
      () =>
        `cat > ${file()}.test.ts <<'${end}'\nit('names it', () => expect(plain()).toBe("a b"));\nconst plain = () => '.env';\n${end}`,
      () =>
        `cat > ${file()}.md <<'${end}'\nIt's small. Run \`echo "PORT=1" > .env\`:\n\n    echo "PORT=1" > .env\n\nand don't "go on".\n${end}`,
      () => `python3 - <<'${end}'\nopen('${file()}.py', 'w').write('PORT = 3000')\n${end}`,
      () => `python3 -c "open('${file()}.py','w').write('PORT = 3000')"`,
      () =>
        `python3 - <<'${end}'\nimport json\np = '${file()}.json'\nd = json.load(open(p))\nd['scripts']['start'] = 'node src/server.ts'\njson.dump(d, open(p, 'w'))\n${end}`,
      () =>
        `python3 - <<'${end}'\nimport pathlib\nSKIP = {".env", "node_modules"}\nfor p in pathlib.Path("src").rglob("*.ts"):\n    if p.name in SKIP:\n        continue\n    p.write_text(p.read_text().replace("from 'old-package'", "from 'new-package'"))\n${end}`,
      () =>
        `node -e "const fs = require('fs'); const skip = new Set(['.env', 'node_modules']); for (const f of fs.readdirSync('.')) if (!skip.has(f)) fs.writeFileSync('${file()}.md', 'all of it: ' + f)"`,
      () => `sed -i 's/port: 80/port: 3000/' ${file()}.ts`,
      () => `echo "PORT=3000 is read" > ${file()}.txt`,
      () => `echo "copied .env.example -> .env, now run the tests"`,
      () => `git commit -m "Move config/.env -> .env, so that 'npm start' finds it"`,
      () =>
        `git commit -m "$(cat <<'${end}'\nRename .env.sample -> .env.example\n\nSay "copy the file" in the guide, it's short.\n${end}\n)"`,
      () => `psql -c "update flags set name = 'a b' where id > 3"`,
      () => `rg -n "<code>.env</code> is read" docs`,
      () => `bash -c "npm ci && npm test"`,
      () => `npx vitest run -t "adds an item"`,
      () => `ssh box <<'${end}'\ncd /srv/app\necho "it = up" > state.txt\n${end}`,
      () => 'cp .env.example .env',
      () => 'grep -n "ROUTE=" .env',
      () => `grep -v "^OLD_FLAG=" .env > .env.tmp && mv .env.tmp .env`,
      () => `awk '!/^OLD_FLAG=/' .env > .env.tmp && mv .env.tmp .env`,
      () => `sed -i '/^OLD_FLAG=/d' .env`,
      () =>
        `python3 - <<'${end}'\ntext = open('.gitignore').read()\nfor line in ['.env', 'node_modules']:\n    if line not in text:\n        text += line + '\\n'\nopen('.gitignore', 'w').write(text + '# made here')\n${end}`,
      () => `for f in "a b" "c d"; do echo "it is $f"; done`,
      () => `P="a b"\necho "it is $P"`,
      () => `while read -r line; do echo "$line"; done <<'${end}'\nPORT=80 is read\n${end}`,
      () => `ALL=("a b" "c d")\necho "\${ALL[0]}"`,
      () => 'npm test 2>&1 | tail -20',
      () => 'cat .env.example',
      () => 'mkdir -p dist',
    ])();
  };

  const isLong = (text: string) => text.includes('<<');
  const others = (n: number) => Array.from({ length: Math.floor(next() * n) }, other);
  /** The statement among others, one behind the other. */
  const row = (inner: string): string => {
    const steps = [...others(3), inner, ...others(3)];
    const joint = steps.some(isLong) ? '\n' : pick(['\n', '; ', ' && ']);
    return steps.join(joint);
  };
  const line = (text: string, last: string) => (isLong(text) || text.includes('\n') ? '\n' : last);
  const around: Around[] = [
    (inner) => `if [ ! -d app ]; then\n${inner}\nfi`,
    (inner) => `if [ -f .env ]; then\n${other()}\nelse\n${inner}\nfi`,
    (inner) => `(cd api && ${inner}${line(inner, '')})`,
    (inner) => `{ ${inner}${line(inner, '; ')}}`,
    (inner) => `for app in web admin; do\n${inner}\ndone`,
    (inner) => `setup() {\n${inner}\n}\nsetup`,
    (inner) => `case "$1" in\n  a) ${other()}\n;;\n  b) ${inner}\n;;\nesac`,
  ];
  const documents: Around[] = ['bash', 'ssh box', 'sudo -u app bash', 'cat > scripts/setup.sh'].map(
    (program) => (inner) => {
      const end = word();
      return `${program} <<'${end}'\n${inner}\n${end}`;
    },
  );

  const one = statement();
  // The hole counts as long as the statement does, so what is put around it fits.
  let command = row(isLong(one) || one.includes('\n') ? `\n${HOLE}<<\n` : HOLE);
  for (let depth = Math.floor(next() * 3); depth > 0; depth -= 1)
    command = row(pick(next() < 0.8 ? around : documents)(command));
  const [before = '', after = ''] = command.replace(`${HOLE}<<`, HOLE).split(HOLE);
  return { before, statement: one, after, values };
}
