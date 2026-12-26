import { describe, expect, it } from 'vitest';
import { commandWrites } from '../shell/commandWrites.ts';
import { factsOfCommand, sameFacts } from './facts.ts';
import { SUPPRESSED } from './sensitivePaths.ts';
import {
  opensNoSensitive,
  patchesSensitiveFile,
  touchesSensitiveText,
  withoutSensitiveWrites,
} from './sensitiveWrites.ts';

/** A line of a `.env` file that no text rule takes for a secret. */
const LINE = 'CLIENT_ROUTE=mango-tango-1';
const marked = (command: string) => withoutSensitiveWrites(command).replaceAll(SUPPRESSED, '[-]');
/** As above, less the name of that line, with which the quotes of an `echo` stay beside the mark. */
const shown = (command: string) =>
  marked(command)
    .replace(/(?<=\b(?:echo|printf) )(\\?["']|)CLIENT_ROUTE=\[-\]\1/g, '[-]')
    .replaceAll('CLIENT_ROUTE=[-]', '[-]');

describe('text on its way into a sensitive file', () => {
  it.each([
    [`echo "${LINE}" >> .env`, 'echo [-] >> .env'],
    [`echo > .env "${LINE}"`, 'echo > .env "[-]"'],
    [`echo "${LINE}" &> .env`, 'echo [-] &> .env'],
    [`echo "${LINE}" | tee -a .env`, 'echo [-] | tee -a .env'],
    [`echo ${LINE} |\n sudo tee .env`, 'echo [-] |\n sudo tee .env'],
    [
      `printf '${LINE}\\n' | sudo tee /srv/.env > /dev/null`,
      'printf [-] | sudo tee /srv/.env > /dev/null',
    ],
    [
      `cat <<EOF | tee --append .env\n${LINE}\nEOF\nnpm test`,
      'cat <<EOF | tee --append .env\n[-]\nEOF\nnpm test',
    ],
    [`cat > .env <<\\EOF\n${LINE}\nEOF`, 'cat > .env <<\\EOF\n[-]\nEOF'],
    [`cat > .env <<'END-ENV'\n${LINE}\nEND-ENV`, "cat > .env <<'END-ENV'\n[-]\nEND-ENV"],
    [`cat <<EOF \\\n  > .env\n${LINE}\nEOF`, 'cat <<EOF \\\n  > .env\n[-]\nEOF'],
    [`cat > "my app/.env" <<EOF\n${LINE}\nEOF`, 'cat > "my app/.env" <<EOF\n[-]\nEOF'],
    [`cat > .env <<EOF\n${LINE}\nand the end was cut`, 'cat > .env <<EOF\n[-]'],
    [`cat > .env <<< "${LINE}"`, "cat > .env <<< '[-]'"],
    [`{ echo "${LINE}"; echo B=2; } > .env`, '{ echo [-]; echo B=[-]; } > .env'],
    [
      `for k in a b; do echo "${LINE}"; done >> .env\necho ok`,
      'for k in a b; do echo [-]; done >> .env\necho ok',
    ],
    [
      `if [ ! -f .env ]; then echo "${LINE}" > .env; fi; echo ok`,
      'if [ ! -f .env ]; then echo [-] > .env; fi; echo ok',
    ],
    [`F=.env; echo "${LINE}" > "$F"`, 'F=.env; echo [-] > "$F"'],
    [`echo "${LINE}" > /tmp/e && mv /tmp/e .env`, 'echo [-] > /tmp/e && mv /tmp/e .env'],
    [`echo "$(cat <<'E'\nit's ${LINE}\nE\n)" > .env`, 'echo [-] > .env'],
    [`# don't\necho "${LINE}" > .env`, "# don't\necho [-] > .env"],
    [`sed -i '' 's/^A=.*/${LINE}/' .env`, "sed -i '' '[-]' .env"],
    [`sed -i.bak -e 's/^A=.*/${LINE}/' -e 2d .env`, "sed -i.bak -e '[-]' -e 2d .env"],
    [`perl -pi -e 's/^A=.*/${LINE}/' .env`, "perl -pi -e '[-]' .env"],
    [`perl -0pi -e 's/^A=.*/${LINE}/' .env`, "perl -0pi -e '[-]' .env"],
    [
      `python3 - <<'E'\nimport subprocess\nsubprocess.run("""echo '${LINE}' >> .env""", shell=True)\nE`,
      `python3 - <<'E'\nimport subprocess\nsubprocess.run("""echo [-] >> .env""", shell=True)\nE`,
    ],
    [`jq -n '{"route": "mango-tango"}' > secrets.json`, "jq -n '[-]' > secrets.json"],
    [`bash -c 'echo ${LINE} > .env && npm test'`, "bash -c 'echo [-] > .env && npm test'"],
    [`bash -c 'echo '\\''${LINE} x'\\'' > .env'`, "bash -c 'echo '\\''[-]'\\'' > .env'"],
    [`ssh box "echo \\"${LINE}; x\\" >> /srv/.env; ls"`, 'ssh box "echo [-] >> /srv/.env; ls"'],
    [`ssh box 'cat > /srv/.env' <<EOF\n${LINE}\nEOF`, "ssh box 'cat > /srv/.env' <<EOF\n[-]\nEOF"],
    [
      `python3 - <<'E'\np = '.env'\ns = open(p).read()\nopen(p, 'w').write(s + '${LINE}')\nE`,
      "python3 - <<'E'\np = '.env'\ns = open(p).read()\nopen(p, 'w').write(s + '[-]')\nE",
    ],
    [
      `node -e "require('fs').writeFileSync('.env', '${LINE}')"`,
      `node -e "require('fs').writeFileSync('.env', '[-]')"`,
    ],
    [
      `node -e "fs.appendFileSync(\\".env\\", \\"${LINE}\\")"`,
      'node -e "fs.appendFileSync(\\".env\\", \\"[-]\\")"',
    ],
    [
      `python3 -c "joblib.dump({'route': '${LINE}'}, 'credentials.json')"`,
      `python3 -c "joblib.dump({'route': '[-]'}, 'credentials.json')"`,
    ],
    [`python3 -c "cfg.save('.env', '${LINE}')"`, `python3 -c "cfg.save('.env', '[-]')"`],
    [
      `ruby -e 'File.write(".env", File.read(".env").sub(/a/, "${LINE}"))'`,
      `ruby -e 'File.write(".env", File.read(".env").sub(/a/, "[-]"))'`,
    ],
    [`python3 -c "open('.env','w').write('${LINE}`, `python3 -c "open('.env','w').write('[-]`],
    [
      `apply_patch <<'E'\n*** Begin Patch\n*** Update File: a.ts\n+keep\n*** Add File: .env\n+${LINE}\n+B=2\n*** Update File: b.ts\n+keep\n*** End Patch\nE`,
      "apply_patch <<'E'\n*** Begin Patch\n*** Update File: a.ts\n+keep\n*** Add File: .env\n+[-]\n+B=[-]\n*** Update File: b.ts\n+keep\n*** End Patch\nE",
    ],
    [
      `git apply <<'E'\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+${LINE}\nE\necho ok`,
      "git apply <<'E'\n--- a/.env\n+++ b/.env\n[-]\n-A=[-]\n+[-]\nE\necho ok",
    ],
  ])('is left out of %j', (command, kept) => {
    expect(shown(command)).toBe(kept);
    // Stored history is cleaned with every new version of the rules.
    expect(withoutSensitiveWrites(withoutSensitiveWrites(command))).toBe(
      withoutSensitiveWrites(command),
    );
  });

  it.each([
    ['ssh box', 'cd /srv/app\necho [-] >> .env'],
    ['sudo -u app bash', 'echo [-] > .env\necho "it is ok" > src/a.ts'],
    ['cat > setup.sh', "#!/bin/sh\n# don't stop\necho [-] > .env\nnpm ci"],
    ['cat > setup.sh', '#!/bin/sh\ncat > .env <<IN\n[-]\nIN\nnpm ci'],
    ['cat > Dockerfile', 'FROM node\nRUN echo [-] > .env\nRUN npm ci'],
    ['cat > Makefile', 'env:\n\t@echo [-] > .env\n'],
    ['cat > .github/workflows/a.yml', '  - run: echo [-] >> .env\n  - run: npm test'],
    ['crontab -', '0 */4 * * * echo [-] > .env\n5 1 * * 1-5 npm test'],
    ['cat > bin/setup', 'cat > .env <<IN\n[-]\nIN\nnpm ci'],
    ['cat <<X > a.txt; tee -a ~/.zshrc', 'alias a="b c"\necho [-] > .env'],
    ['python3 -', `import subprocess\nsubprocess.run("echo [-] >> .env", shell=True)`],
  ])('is left out of the here-document that %s gets', (program, body) => {
    for (const [open, line] of [
      ["<<'EOF'", LINE],
      ['<<-EOF', `"${LINE} x"`],
    ]) {
      if (program.startsWith('python') && line !== LINE) continue;
      const text = (value: string) => `${program} ${open}\n${body.replace('[-]', value)}\nEOF\nls`;
      expect(shown(text(line ?? ''))).toBe(text('[-]'));
    }
  });

  it.each([
    ['docs/setup.html', '<p class="lead text">Copy it to <code>.env</code></p>'],
    ['README.md', `It's easy:\n\n\`\`\`sh\necho "${LINE}" > .env\n\`\`\`\n> .env is "read once"`],
    ['src/a.test.ts', `const plain = () => '.env';\nit("is it", () => run('echo "a b" > .env'));`],
    ['docs/flow.md', 'loader["The loader"] --> .env\nplain["A file"] --> b'],
    ['src/a.tsx', `<A b="c d">{x > y ? "e f" : 'it > .env'}</A>`],
    [
      'docs/long.md',
      `It's a loader => reads\n${'some words '.repeat(500)}\nDon't "touch it" yourself.`,
    ],
  ])('leaves every letter of the text that %s is written with', (name, body) => {
    for (const command of [
      `cat > ${name} <<'EOF'\n${body}\nEOF\nnpm test`,
      `cat <<'EOF' | tee ${name}\n${body}\nEOF`,
      `if true; then\ncat > ${name} <<'EOF'\n${body}\nEOF\nfi`,
      `git commit -F - <<'EOF'\n${body}\nEOF`,
      `git commit -m "$(cat <<'EOF'\n${body}\nEOF\n)"`,
    ])
      expect(withoutSensitiveWrites(command)).toBe(command);
  });

  it('stays in the patch that the text of another file shows', () => {
    const patch = `--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+${LINE}`;
    const test = `cat > src/a.test.ts <<'EOF'\nconst patch = \`\n${patch}\n\`;\nEOF`;
    expect(withoutSensitiveWrites(test)).toBe(test);
    const inside = `ssh box <<'E'\n${test}\nE\ngit commit -m "$(cat <<'E'\nShow\n${patch}\nE\n)"`;
    expect(withoutSensitiveWrites(inside)).toBe(inside);
    expect(shown(`${test}\ngit apply <<'EOF'\n${patch}\nEOF`)).toBe(
      `${test}\ngit apply <<'EOF'\n--- a/.env\n+++ b/.env\n[-]\n-A=[-]\n+[-]\nEOF`,
    );
    const file = (text: string) => `cat > a.patch <<'EOF'\n--- a/.env\n+++ b/.env\n${text}\nEOF`;
    expect(shown(file(`+${LINE}`))).toBe(file('+[-]'));
  });

  it.each([
    [
      `bash -c "npm run lint && npm test" > .env.log`,
      'bash -c "npm run lint && npm test" > .env.log',
    ],
    [
      `bash -c "echo '${LINE}'; npm test" > .env.test; echo "it is done"`,
      'bash -c "echo [-]; npm test" > .env.test; echo "it is done"',
    ],
    [
      `python3 - <<'E' > .env\nopen('src/config.py', 'w').write('a = 1')\nprint('${LINE}')\nE`,
      "python3 - <<'E' > .env\nopen('src/config.py', 'w').write('a = 1')\nprint('[-]')\nE",
    ],
    [
      `node -e "fs.writeFileSync('src/a.ts', 'a = 1'); console.log('${LINE}')" > .env`,
      `node -e "fs.writeFileSync('src/a.ts', 'a = 1'); console.log('[-]')" > .env`,
    ],
    [
      `bash <<'E' > .env.log\nnpm test\necho "${LINE}"\nE`,
      "bash <<'E' > .env.log\nnpm test\necho [-]\nE",
    ],
    [
      `APP=storefront; echo "NAME=$APP" > services/$APP/.env`,
      'APP=storefront; echo "NAME=[-]" > services/$APP/.env',
    ],
  ])('never takes a file or a check of the command with it: %j', (command, kept) => {
    expect(shown(command)).toBe(kept);
    expect(factsOfCommand(withoutSensitiveWrites(command))).toEqual(factsOfCommand(command));
  });

  it.each([
    `python3 -c "import sys; open('.env','a').write(sys.argv[1])" "${LINE}"`,
    `python3 - "${LINE}" <<'E'\nimport sys\nopen('.env','a').write(sys.argv[1])\nE`,
    `bash -s -- "${LINE}" <<'E'\necho "$1" >> .env\nE`,
    `docker exec web sh -c 'echo "$1" >> .env' _ "${LINE}"`,
    `add() { sh -c "echo $1 >> .env"; }\nadd "${LINE}"`,
    `ROUTE="${LINE}" node -e "fs.appendFileSync('.env', process.env.ROUTE)"`,
    `export ROUTE="${LINE}"\npython3 - <<'E'\nimport os\nopen('.env','a').write(os.environ['ROUTE'])\nE`,
    `echo "${LINE}" | python3 -c "import sys; open('.env','a').write(sys.stdin.read())"`,
    `perl -e 'open F, ">>.env"; print F $ARGV[0]' "${LINE}"`,
  ])('is left out of %j, which hands it to a script', (command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });

  it.each([
    `python3 -c "import sys; print(open('.env').read(), sys.argv[1])" "${LINE}"`,
    `NOTE="${LINE}" node -e "fs.appendFileSync('.env', 'B=2')"`,
    `sh -c 'echo "B=1" >> .env' && git commit -m "${LINE}"`,
    `ssh -o "Note=${LINE}" box "echo B=1 > .env"`,
    `echo "${LINE}"; echo "B=1" | python3 -c "import sys; open('.env','a').write(sys.stdin.read())"`,
  ])('stays in %j, where the script does not get it', (command) => {
    expect(withoutSensitiveWrites(command)).toContain(LINE);
  });

  it('goes also where the name of a check goes on into the command that says it', () => {
    const text = (line: string) =>
      `bash <<'E'\nnpm test 2>&1 | tail -20; psql -c "update a set b = 'c d' where id > 3"; jq -n '${line}' > credentials.json\nE`;
    expect(shown(text(`{"route": "${LINE}"}`))).toBe(text('[-]'));
    const fed = (line: string) =>
      `bash <<'E'\nnpx vitest run -t "a b" && tee .env <<< ${line} && git commit -m "x -> .env, so 'npm start' runs"\nE`;
    expect(shown(fed(`"A=mango tango"`))).toBe(fed("'A=[-]'"));
  });

  it('goes even where a reader takes a line of it for a command', () => {
    const text = (line: string) => `cat > .env <<'END-ENV'\n${line}\nEND-ENV\nnpm test`;
    expect(shown(text(`npm run lint\n${LINE}`))).toBe(text('[-]\n[-]'));
  });

  it('is left out of a script in a here-string', () => {
    expect(shown(`bash -s <<< 'echo "${LINE}" > .env; ls "a b"'`)).toBe(
      `bash -s <<< 'echo [-] > .env; ls "a b"'`,
    );
  });

  it.each([
    'echo "A=1" > notes.txt && cat .env.example > .env && echo "all is done"',
    'cat > notes.md <<EOF\nWrite A=1 into .env\nEOF\nnpm test > .env.log.txt',
    'ssh box <<EOF\necho "A=1" > notes.txt\ncat .env.example > .env\nEOF',
    "sed -i '' 's/a.*/b c/' notes.txt",
    "sed -i '/^OLD/d' .env && npm test",
    'cp .env.example .env && npm run dev -- --name "a b"',
    'docker compose --env-file .env up -d && echo "it is up"',
    'npm test 2>&1 | tee out.log',
    'git commit -m "Say how to write echo A=1 > .env"',
    'git commit -m "echo A=1 > .env, said in the guide"',
    `git commit -m "Move config/.env -> .env, so that 'npm start' finds it"`,
    'cp .env.example .env && echo "copied .env.example -> .env, now run the tests"',
    'rg -n "<code>.env</code> is read" docs',
    `python3 -c "open('docs/a.html', 'w').write('<p class=\\"a b\\">See <code>.env</code></p>')"`,
    "python3 - <<'E'\nprint(open('.env').name, 'and some words')\nE\n".replace('.env', 'a.txt'),
  ])('says nothing about %j', (command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
  });

  const group = `cat > app/src/server.ts <<'E'\nexport const port = 80; // the "default"\nE
python3 - <<'E'\nopen('app/config.py', 'w').write('PORT = 3000')\nE
git commit -m "Set the port"`;
  it.each([
    ['if [ ! -d app ]; then', 'fi'],
    ['if [ -d app ]; then\nnpm test -- -t "adds an item"\nelse', 'fi'],
    ['for app in web admin; do', 'done'],
    ['while true; do', 'done'],
    ['setup() {', '}\nsetup "a b"'],
    ['function setup {', '}\nsetup "a b"'],
    ['(cd app', ')'],
    ['{ cd app', '}'],
    ['{ (cd app', '); }'],
    ['case "$1 x" in\na) echo "it is a" ;;\nb)', ';;\nesac'],
    ['npm ci && {', '} | tee "the log.txt"'],
  ])('is left out in %j, and the text of nothing else there', (open, close) => {
    const text = (line: string) =>
      `${open}\n${group}\necho "${line}" > .env\ncat >> .env <<'E'\n${line}\nE\n${group}\n${close}\necho "it is done"`;
    expect(withoutSensitiveWrites(text(LINE))).toBe(text(`CLIENT_ROUTE=${SUPPRESSED}`));
  });

  it.each([
    [
      `for app in web admin; do echo "${LINE}"; done | tee .env; echo "it is done"`,
      'for app in web admin; do echo [-]; done | tee .env; echo "it is done"',
    ],
    [
      `if true; then { echo "${LINE}"; } > .env; echo "it is done"; fi`,
      'if true; then { echo [-]; } > .env; echo "it is done"; fi',
    ],
    [
      `if true; then echo "it is so"; while read -r line; do echo "$line" >> .env; done <<'E'\n${LINE}\nE\nfi`,
      `if true; then echo "it is so"; while read -r line; do echo [-] >> .env; done <<'E'\n[-]\nE\nfi`,
    ],
    [
      `echo "${LINE}" | while read -r line; do echo "$line" >> .env; done`,
      'echo [-] | while read -r line; do echo [-] >> .env; done',
    ],
    [`{ cat > .env; } <<'E'\n${LINE}\nE`, "{ cat > .env; } <<'E'\n[-]\nE"],
    [
      `for line in "${LINE}" B; do echo "$line" >> .env; done`,
      `for line in '[-]' B; do echo [-] >> .env; done`,
    ],
    [
      `body='${LINE}'; other='a b c'; printf '%s' "$body" > .env`,
      `body='[-]'; other='a b c'; printf [-] > .env`,
    ],
    [
      `put() { echo "$1" >> .env; }\nput "${LINE}"; echo "it is done"`,
      `put() { echo [-] >> .env; }\nput '[-]'; echo "it is done"`,
    ],
    [
      `lines() { echo "${LINE}"; }\nlines > .env; echo "it is done"`,
      'lines() { echo [-]; }\nlines > .env; echo "it is done"',
    ],
  ])('is left out where it comes in from around it: %j', (command, kept) => {
    expect(shown(command)).toBe(kept);
  });

  it.each([
    'grep -v "^OLD_FLAG=" .env > .env.tmp && mv .env.tmp .env',
    'grep -vE "^(OLD_FLAG|LEGACY)=.*$|^# old" .env > .env.tmp',
    `awk '!/^OLD_FLAG=/' .env > .env.tmp`,
    `awk -F= '$1 != "OLD_FLAG" {print $1 "=" $2}' .env > .env.tmp`,
    `sed '/^OLD_FLAG=/d' .env > .env.tmp`,
    `sed -i '' '/^OLD_FLAG=/d' .env`,
  ])('tells in %j which lines go', (command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
  });

  it.each([
    `grep -v "^${LINE}" .env > .env.tmp`,
    'grep -v "mango tango" .env > .env.tmp',
    `awk '{print} END {print "${LINE}"}' .env > .env.tmp`,
    `awk -v line="${LINE}" '{print} END {print line}' .env > .env.tmp`,
    `sed '/^${LINE}/d' .env > .env.tmp`,
    `sed 's/^A=.*/${LINE}/' .env > .env.tmp`,
    `sed -i '/${LINE}/d' .env`,
  ])('is left out of %j, which says a value', (command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });

  it('hides each text for such a file and no other, in commands made of many parts', () => {
    let state = 7;
    const below = (n: number) => {
      state = (Math.imul(state, 48271) >>> 0) % 0x7fffffff;
      return Math.floor((state / 0x7fffffff) * n);
    };
    const one = <T>(list: readonly T[]) => list[below(list.length)] as T;
    let count = 0;
    const statement = () => {
      const hidden = below(2) === 0;
      const file = hidden ? one(['.env', '/srv/.env', '"$H/.env"', '$F']) : one(['a.txt', '"b c"']);
      const word = () => `${hidden ? 'GONE' : 'KEPT'}${++count}z`;
      return one([
        () => `echo "A=${word()} it's" ${one(['>', '>>', ' 1>', '&>'])} ${file}`,
        () => `printf '%s "' ${word()} \\"${word()} >> ${file} 2>&1`,
        () => `cat > ${file} <<'E-F'\nit's "${word()}\n${word()}\nE-F`,
        () => `cat <<\\EOF | sudo tee -a ${file} >/dev/null\n${word()}'\nEOF`,
        () => `{ echo ${word()}; echo '${word()}'; } > ${file}`,
        () => `for x in a b; do echo "${word()}"\n done >> ${file}`,
        () => `sed -i '' 's/A=.*/A=${word()}/' ${file}`,
        () => `# don't\nnpm test`,
      ])();
    };
    for (let n = 0; n < 2000; n++) {
      const command = ['F=.env', ...Array.from({ length: 1 + below(4) }, statement)].join('\n');
      const kept = withoutSensitiveWrites(command);
      const words = (text: string) => text.match(/(?:GONE|KEPT)\d+z/g) ?? [];
      expect(words(kept), command).toEqual(words(command).filter((w) => w.startsWith('KEPT')));
    }
  });
});

/** Texts that name a file, before and after a text of a script that is hidden. */
const FILES = [
  'src/config.ts',
  'docs/setup guide.md',
  'src/components/Header.tsx',
  '/srv/app/settings.json',
];

describe('the name of a setting whose value goes', () => {
  it.each([
    ['echo "API_KEY=mango" >> .env', 'echo "API_KEY=[-]" >> .env'],
    ['echo API_KEY=mango tango >> .env', 'echo API_KEY=[-] >> .env'],
    [`echo 'export API_KEY="mango"' >> .env`, `echo 'export API_KEY=[-]' >> .env`],
    ["printf 'PORT=1\\nAPI_KEY=mango\\n' > .env", "printf 'PORT=[-]\\nAPI_KEY=[-]' > .env"],
    [
      'cat > .env <<E\n# mango\nPORT=1\n\n# mango\nAPI_KEY=mango\nE\nnpm test',
      'cat > .env <<E\n[-]\nPORT=[-]\nAPI_KEY=[-]\nE\nnpm test',
    ],
    [
      'cat > .env <<E\nPEM="-----BEGIN KEY-----\nMANGO+a/b\nMANGO=\n-----END KEY-----"\nPORT=1\nE',
      'cat > .env <<E\nPEM=[-]\nPORT=[-]\nE',
    ],
    ["sed -i 's/^PORT=.*/PORT=4100/' .env", "sed -i 's/^PORT=.*/PORT=[-]/' .env"],
    [
      `sed -i '' "s|^API_KEY=.*$|API_KEY=mango|" .env`,
      `sed -i '' 's|^API_KEY=.*$|API_KEY=[-]|' .env`,
    ],
    ["perl -pi -e 's/^A_2=.*/A_2=mango/' .env", "perl -pi -e 's/^A_2=.*/A_2=[-]/' .env"],
    [
      "python3 -c \"open('.env', 'a').write('PORT=1')\"",
      "python3 -c \"open('.env', 'a').write('PORT=[-]')\"",
    ],
  ])('stays beside the mark: %s', (command, kept) => {
    expect(marked(command)).toBe(kept);
    expect(marked(withoutSensitiveWrites(command))).toBe(kept);
  });

  it('stays only where the command stays short enough to be kept whole', () => {
    const written = (count: number) => {
      const lines = Array.from({ length: count }, (_, n) => `KEY_${n}=mango`).join('\n');
      return `cat > .env <<'E'\n${lines}\nE\nnpm test`;
    };
    expect(marked(written(3))).toContain('KEY_2=[-]\nE');
    // The state of a session keeps the first 1,200 letters, and the check stands behind them.
    for (const count of [14, 20, 5_000]) {
      const kept = withoutSensitiveWrites(written(count));
      expect(kept.length).toBeLessThan(1_200);
      expect(kept).toMatch(/\nE\nnpm test$/);
      expect(kept).not.toContain('mango');
    }
  });

  it.each([
    "printf 'MANGO=heron9' > ~/.aws/pw",
    "echo 'MANGO=heron9' | tee ~/.ssh/pass",
    "printf '%s\\n' 'MANGO=heron9' > ~/.gnupg/pass",
    'echo "MANGO=$(cat x)" > ~/.ssh/pass',
    'P=\'MANGO=heron9\'; echo "DB_PASSWORD=$P" > .env',
    "jq --arg v 'MANGO=heron9' '.a = $v' a.json > .env",
    'cat >> .env <<E\nKEY="line one\nMANGO=heron9\n"\nE',
    'echo "KEY=\\"line one\nMANGO=heron9\\"" > .env',
    "cat > .env <<E\nPORT=1\nE\nprintf 'MANGO=heron9' > ~/.ssh/pass",
    "apply_patch <<'E'\n*** Begin Patch\n*** Update File: /Users/ada/.ssh/pass\n@@\n-MANGO=heron8\n+MANGO=heron9\n*** End Patch\nE",
    "git apply <<'E'\n--- a/.env\n+++ b/.ssh/pass\n@@ -1 +1 @@\n-PORT=1\n+MANGO=heron9\nE",
    "cd ~/.aws && printf 'MANGO=heron9' > pw; echo PORT=1 > ~/shop/.env",
  ])('goes where it can be a part of a secret: %s', (command) => {
    expect(withoutSensitiveWrites(command)).not.toMatch(/MANGO|heron/);
  });

  it('is told apart from what a command only reads', () => {
    expect(withoutSensitiveWrites('dd if=.env bs=1k')).toBe('dd if=.env bs=1k');
    expect(withoutSensitiveWrites('dd of=.env <<E\nmango\nE')).not.toContain('mango');
  });

  it.each([
    [
      'the value of another one stands in it',
      "sed -i 's/PORT=mango/PORT=1/' .env",
      "sed -i '[-]' .env",
    ],
    ['it is a key in Base64', 'echo MANGO= > .env', 'echo [-] > .env'],
    ['it is a longer one', 'echo "MANGO==" > .env', 'echo [-] > .env'],
    [
      'it is one behind which `sed` ends',
      "sed -i 's/^A=.*/B=1\\nMANGO=/' .env",
      "sed -i '[-]' .env",
    ],
    [
      'it is one before the end of another `sed`',
      "sed -i 's/^#end$/\\nMANGO=/g' .env",
      "sed -i '[-]' .env",
    ],
    ['`sed` gives it no value', "sed -i 's/^MANGO=.*/MANGO=/' .env", "sed -i '[-]' .env"],
    ['`sed` gives it a sign', "sed -i 's/^MANGO=.*/MANGO==/' .env", "sed -i '[-]' .env"],
    ['it could be a password', 'echo "Mango7=x" > .env', 'echo [-] > .env'],
    ['it is a variable', 'echo "$MANGO=1" > .env', 'echo [-] > .env'],
  ])('goes where %s', (_, command, kept) => {
    expect(marked(command)).toBe(kept);
  });
});

describe('a text with a command in it', () => {
  it.each([
    ['echo "ROUTE=$(uuidgen)" >> .env', 'echo "ROUTE=$(uuidgen)" >> .env'],
    ['echo "ROUTE=$(uuidgen)mango" >> .env', 'echo "ROUTE=$(uuidgen)[-]" >> .env'],
    ['echo "ROUTE=`uuidgen`" >> .env', 'echo "ROUTE=`uuidgen`" >> .env'],
    ['echo ROUTE=$(uuidgen) >> .env', 'echo ROUTE=$(uuidgen) >> .env'],
    ['echo "ROUTE=mango-$(uuidgen)" >> .env', 'echo "ROUTE=[-]$(uuidgen)" >> .env'],
    ['echo "$(uuidgen)" >> .env', 'echo "$(uuidgen)" >> .env'],
    ['echo "a \\" b" "$(uuidgen) c" >> .env', 'echo "[-]$(uuidgen)[-]" >> .env'],
    ["echo 'a \" b' $(uuidgen)'c' >> .env", 'echo [-]$(uuidgen)[-] >> .env'],
    [
      `printf '%s=%s\\n' ROUTE "mango-$(uuidgen)" | tee -a .env`,
      'printf "[-]$(uuidgen)" | tee -a .env',
    ],
    [
      'ROUTE="mango $(uuidgen) x"; echo "$ROUTE" >> .env',
      'ROUTE="[-]$(uuidgen)[-]"; echo [-] >> .env',
    ],
  ])('keeps its quotes, and with them what follows: %s', (command, expected) => {
    const after = `\nsed -i 's/a b/c d/' src/a.ts\nnpm test\ngit commit -m "Use the \\"new\\" name"`;
    expect(shown(command + after)).toBe(expected + after);
    const facts = factsOfCommand(command + after);
    expect(sameFacts(facts, factsOfCommand(withoutSensitiveWrites(command + after)))).toBe(true);
  });
});

describe('the names of files', () => {
  const python = (...lines: string[]) => `python3 - <<'E'\n${lines.join('\n')}\nE`;
  const node = (...lines: string[]) => `node <<'E'\n${lines.join('\n')}\nE`;
  const HIDES = `open('.env', 'w').write('${LINE}')`;
  const HIDES_JS = `fs.writeFileSync('.env', '${LINE}');`;

  it.each([
    ...FILES.flatMap((file) => [
      python(HIDES, `s = open('${file}').read()`, `open('${file}', 'w').write(s)`),
      python(`p = Path("${file}")`, 'p.write_text("a b")', HIDES),
      python(HIDES, `for p in ['${file}', 'README.md']:`, "    open(p, 'w').write('a: b')"),
      node(HIDES_JS, `fs.writeFileSync('${file}', 'a = b');`),
      node(`const p = "${file}"; fs.writeFileSync(p, 'a = b');`, HIDES_JS),
      `echo "${LINE}" | tee -a "${file}" .env`,
      `{ cat "${file}"; echo "${LINE}"; } > .env; cp "${file}" 'my copy.md'`,
    ]),
    python(HIDES, "for p in 'src/a.ts src/b.ts'.split():", "    open(p, 'w').write('a: b')"),
    python(HIDES, "root = Path('src/components')", "(root / 'a.ts').write_text('a: b')"),
    python(HIDES, "base = 'packages/core/src'", "open(f'{base}/a.ts', 'w').write('a: b')"),
    python(HIDES, "open(os.path.join('SomeFolder', 'a.ts'), 'w').write('a: b')"),
    python("# don't", `x = 'it"s'`, "open('src/a.ts', 'w').write('a: b')", HIDES),
    node(HIDES_JS, "const dir = 'src/components'; fs.writeFileSync(dir + '/a.ts', 'a: b');"),
    python(
      "for name in ['storefront', 'warehouse']:",
      "    for rel in ['src/settings.ts', '.env']:",
      `        (Path('services') / name / rel).write_text('${LINE}')`,
    ),
    python(
      "for name in ('notifications', 'scheduler'):",
      "    open(f'packages/{name}/src/index.ts', 'w').write('a: b')",
      `    open(f'packages/{name}/.env', 'w').write('${LINE}')`,
    ),
    node("s = s.replace(/'/g, 'an a');", "fs.writeFileSync('src/a.ts', s);", HIDES_JS),
  ])('stay in %j', (command) => {
    const kept = withoutSensitiveWrites(command);
    expect(kept).not.toContain('mango');
    const names = (text: string) => commandWrites(text, '/repo').files.map((file) => file.path);
    expect(names(kept)).toEqual(names(command));
    for (const file of FILES) expect(kept.includes(file)).toBe(command.includes(file));
  });

  it.each([
    python("if not Path('.env').exists():", "    print('no env file here')"),
    python("s = open('.env').read()", "open('a.txt', 'w').write(s + 'some words')"),
    python("s = s.replace('env.txt', '.env')", "open('a.txt', 'w').write(s + 'some words')"),
    python("if '.env' not in text:", "    open('a.txt', 'w').write('some words')"),
    node("if (fs.existsSync('.env')) fs.writeFileSync('a.txt', 'some words');"),
    node("fs.writeFileSync('.dockerignore', ['node_modules', '.env'].join('\\n'));"),
    python(
      'SKIP = {".env", "node_modules"}',
      'for p in pathlib.Path("src").rglob("*.ts"):',
      '    if p.name in SKIP:',
      '        continue',
      '    p.write_text(p.read_text().replace("the old text", "the new text"))',
      'print("all of it is done")',
    ),
    node(
      "const skip = new Set(['.env', 'node_modules']);",
      "for (const f of fs.readdirSync('.')) if (!skip.has(f)) fs.writeFileSync(f, 'some words');",
    ),
    python(
      "text = open('.gitignore').read()",
      "for line in ['.env', 'node_modules']:",
      "    if line not in text: text += line + '\\n'",
      "open('.gitignore', 'w').write(text + '# made here')",
    ),
  ])('stay with every other text where the sensitive file is not written: %j', (command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
  });

  it('stay beside what another file is given, unless that is moved to its place', () => {
    const other = "open('a.txt', 'w').write('some words')";
    expect(shown(python(HIDES, other))).toBe(python("open('.env', 'w').write('[-]')", other));
    const moved = python(`open('a.txt', 'w').write('${LINE}')`, "os.replace('a.txt', '.env')");
    expect(shown(moved)).toBe(
      python("open('a.txt', 'w').write('[-]')", "os.replace('a.txt', '.env')"),
    );
  });
});

describe('a patch', () => {
  it.each([
    ['*** Update File: a.ts\n+b\n*** Add File: .env\n+A=1', true],
    ['*** Update File: .env\n*** Move to: env.txt\n', true],
    [String.raw`apply_patch("*** Begin Patch\n*** Add File: config/.env\n+A=1")`, true],
    ['*** Update File: a.ts\n+see .env', false],
  ])('of a sensitive file is known by any file it names: %j', (text, expected) => {
    expect(patchesSensitiveFile(text)).toBe(expected);
  });
});

describe('a text of a script', () => {
  it.each([
    ['cat .env', true],
    ['.env', true],
    [`echo "${LINE}" > .env`, true],
    ['*** Begin Patch\n*** Add File: .env\n+A=1', true],
    [`echo "${LINE}" > a.txt`, false],
    ['cat routes.txt', false],
    ['config/prod.env', true],
    ['rg -n options.env', false],
    ['The port is read from process.env', false],
    [`${'word '.repeat(1000)}.env`, false],
  ])('touches a sensitive file when it names, reads or writes one: %j', (text, expected) => {
    expect(touchesSensitiveText(text)).toBe(expected);
  });
});

describe('a command that names a sensitive file', () => {
  it.each([
    '[ -f .env ] || cp .env.example .env',
    'if [ ! -f .env ]; then cp .env.example .env; fi',
    'cp .env .env.bak',
    'mv .env.tmp .env && chmod 600 .env',
    'sudo install -m 600 a .env',
    'ln -sf ../.env .env',
    'sed -i "" s/a/b/ .env',
    'echo A=1 >> .env && node show.js',
    'cat > .env <<EOF\nA=1\nEOF',
    'echo "wrote .env"',
    'npm run credentials',
    'npx vitest run src/a.ts',
  ])('prints nothing of it when it only writes it or looks for it: %s', (command) => {
    expect(opensNoSensitive(command)).toBe(true);
  });

  it.each([
    'cat .env',
    'cp .env /dev/stdout',
    'cp .env x; cat x',
    'ln -s .env x; cat x',
    'cp a .env; cat .env',
    'source .env && echo $A',
    'for x in .env; do cat "$x"; done',
    'f=.env; cat $f',
    'cat < .env',
    'while read l; do echo $l; done < .env',
    'cat $(echo .env)',
    'echo "$(cat .env)"',
    'echo .env | xargs cat',
    'ls .env* | xargs cat',
    'sed -n p .env',
    'npm exec cat .env',
    'bash -c "cat .env"',
    'python3 -c "print(open(\'.env\').read())"',
    'python3 - <<EOF\nprint(open(".env").read())\nEOF',
    'docker run --env-file .env app',
  ])('and may print it otherwise: %s', (command) => {
    expect(opensNoSensitive(command)).toBe(false);
  });
});
