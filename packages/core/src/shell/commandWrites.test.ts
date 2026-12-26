import { describe, expect, it } from 'vitest';
import { commandWrites } from './commandWrites.ts';

const HOME = '/Users/ada/app';
const files = (command: string, from = HOME) =>
  commandWrites(command, from).files.map(({ path }) => path.replace(`${HOME}/`, ''));
const unread = (command: string) => commandWrites(command, HOME).unread.map(({ what }) => what);

describe('a file that a command moves or makes, and then writes again', () => {
  it('still is that file', () => {
    const [moved] = commandWrites("mv a.js b.js; sed -i '' s/a/b/ b.js", HOME).files;
    expect(moved?.movedFrom).toBe(`${HOME}/a.js`);
    // The move was not certain, so neither is where the file came from.
    const maybe = commandWrites("mv -n a.js b.js; sed -i '' s/a/b/ b.js", HOME).files.at(-1);
    expect(maybe?.movedFrom).toBeUndefined();
    const made = "cat > a.js <<'EOF'\nx\nEOF\nsed -i '' s/x/y/ a.js; node a.js; rm a.js";
    expect(files(made)).toEqual([]);
    // Written before the check, whatever the check says of what waits for it.
    const [twice] = commandWrites('echo a > a.js; npm test && echo b >> a.js', HOME).files;
    expect(twice?.needs).toBeUndefined();
  });
});

describe('files a command changes, read from its words', () => {
  it.each<[string, string[]]>([
    ['echo a > a.js', ['a.js']],
    ['cat a.js >> b.js 2> err.log', ['b.js', 'err.log']],
    ['npm test 2>&1 >/dev/null', []],
    ['echo a | tee -a b.js c.js', ['b.js', 'c.js']],
    ["sed -i '' 's/a/b/' src/a.js", ['src/a.js']],
    ["sed -i.bak -E -e 's/a/b/' -e 's/c/d/' src/a.js src/b.js", ['src/a.js', 'src/b.js']],
    ["sed -n '1,3p' src/a.js", []],
    ["perl -0pi -e 's/a/b/' a.pl b.pl", ['a.pl', 'b.pl']],
    ['mv a.js src/', ['src/a.js']],
    ['cp a.js b.js', ['b.js']],
    ['cp a.js b.js src', ['src/a.js', 'src/b.js']],
    ['cp -t src a.js; cp --target-directory=lib b.js', ['src/a.js', 'lib/b.js']],
    ["gawk -i inplace '{ print }' a.txt; awk '{ print }' b.txt", ['a.txt']],
    ['cp .env.example .env && npm ci', ['.env']],
    ['cp web/.env.example web/.env; cp .prettierrc.json .prettierrc', ['web/.env', '.prettierrc']],
    ['cp config.example config; mv .env.local.tmp .env.local', ['config', '.env.local']],
    [
      'cp config.json config; cp .env.example deploy',
      ['config/config.json', 'deploy/.env.example'],
    ],
    ['rm -f a.js && touch b.js', ['a.js', 'b.js']],
    [
      'git mv a.js b.js; git rm c.js; git checkout -- d.js; git restore e.js',
      ['b.js', 'c.js', 'd.js', 'e.js'],
    ],
    ['git restore --staged a.js; git checkout -b topic', []],
    ['cd packages/api && echo a > b.js', ['packages/api/b.js']],
    ['(cd web && echo a > a.js); echo b > b.js', ['web/a.js', 'b.js']],
    ['cd web && ls; cd - && rm a.js; cd web; echo b > b.js', ['a.js', 'web/b.js']],
    ['pushd web && rm a.js; popd; rm b.js', ['web/a.js', 'b.js']],
    ['mv a.js b.js && mv b.js c.js; rm b.js', ['b.js', 'c.js', 'b.js']],
    ['eval "rm a.js"; F="my file.js"; rm "$F"', ['a.js', 'my file.js']],
    ["trap 'rm a.js' EXIT; clean() { rm b.js; }; trap clean INT; ls", ['a.js', 'b.js']],
    ['X=$(rm a.js 2>&1); echo `mv b.js c.js`', ['a.js', 'c.js']],
    ['cd web | cat; rm a.js; builtin cd web && rm b.js', ['a.js', 'web/b.js']],
    ['cp a.js{,.old}; mv src/{b,c}.js', ['a.js.old', 'src/c.js']],
    ['echo a > "$HOME/notes.md"', ['/Users/ada/notes.md']],
    ['F=src/a.js; sed -i s/a/b/ "$F"', ['src/a.js']],
    ['for f in a b; do echo x > "src/$f.js"; done', ['src/a.js', 'src/b.js']],
    ['touch src/{a,b}.js', ['src/a.js', 'src/b.js']],
    ["cat > a.md <<'EOF'\nit's > b.md\nEOF\necho x > c.md", ['a.md', 'c.md']],
    ["apply_patch <<'EOF'\n*** Update File: a.js\n*** Add File: b.js\nEOF", ['a.js', 'b.js']],
    ["git apply <<'EOF'\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\nEOF", ['a.js']],
    ['bash -c "echo a > a.js"', ['a.js']],
    ['curl -sSo a.json https://example.com', ['a.json']],
    ['[[ a > b ]] && echo x > c.js', ['c.js']],
    ['[[ -f a && "x ]] y" > b ]]; echo x > c.js', ['c.js']],
    ['if (( 3 > 2 )); then echo x > c.js; fi', ['c.js']],
    ['((cd web; echo x > a.js); echo x > c.js)', ['web/a.js', 'c.js']],
    ['cp src/pay.js pay.log', ['pay.log']],
    ['cp src/pay.js conf.d', ['conf.d/pay.js']],
  ])('%s', (command, expected) => {
    expect(files(command)).toEqual(expected);
  });

  it.each([
    'git commit -m "it\'s > a.js; rm b.js"',
    "echo 'a > b.js'",
    'ssh host "rm a.js"',
    'grep -rn "sed -i" src # > a.js',
    'echo a > /tmp/a.js; D=$(mktemp -d); echo a > $D/b.js; echo a > "$TMPDIR/c.js"',
    'echo a > node_modules/x/a.js; rm -rf dist coverage',
    'node -e "console.log(1)"',
    'prettier --check .; ruff check .; npm ci',
    'diff <(ls a) <(ls b)',
    'fix() { echo a > a.js; }\necho done',
    'function fix() {\n  echo a > a.js\n}\necho done',
    'git rm --dry-run a.js; git rm -rn b; git clean -nfd; rsync --dry-run a b',
    'exit 0\necho a > a.js',
    'git apply --check a.patch; rm dist/*.js',
  ])('names nothing for %s', (command) => {
    expect(commandWrites(command, HOME)).toMatchObject({ files: [], unread: [] });
  });

  it.each<[string, string[]]>([
    ['npx prettier --write .', ['prettier --write']],
    ['git clean -fd', ['git clean']],
    ['cp -R ../old src/; rsync -a ../old/ src; tar xzf a.tgz', ['cp', 'rsync', 'tar xzf']],
    ['pnpm exec biome check --write src', ['biome --write']],
    ['npm install left-pad', ['npm install']],
    ['git stash pop && git pull', ['git stash', 'git pull']],
    ["grep -rl a src | xargs sed -i 's/a/b/'", ['xargs sed -i']],
    ['echo a > "$1/a.js"', ['a redirection']],
    ['cd "$X" && echo a > a.js', ['a redirection']],
    ['cd - && rm a.js', ['rm']],
    ['F="a.js b.js"; rm $F', ['rm']],
    ['git ls-files | xargs git rm -q', ['xargs git rm']],
    ['git ls-files -m | xargs git checkout --', ['xargs git checkout']],
    ['echo "rm a.js" | sh', ['sh']],
    ['cd web && ls & rm a.js', ['rm']],
    ["python3 - <<'EOF'\nimport sys\nopen(sys.argv[1], 'w').write('x')\nEOF", ['a python script']],
  ])('says that %s writes files it does not name', (command, expected) => {
    expect(files(command)).toEqual([]);
    expect(unread(command)).toEqual(expected);
  });

  it('reads a function that is called, and what follows an exit that may not run', () => {
    expect(files('fix() { echo a > a.js; }\nfix && echo done')).toEqual(['a.js']);
    expect(files('if [ -f x ]; then\n  exit 1\nfi\necho a > a.js')).toEqual(['a.js']);
    expect(files('npm test || exit 1\necho a > a.js')).toEqual(['a.js']);
    expect(files('(exit 1)\necho a > a.js')).toEqual(['a.js']);
  });

  it('counts a folder in a temporary place as the project when the session works there', () => {
    expect(files('echo a > a.js; echo b > /tmp/b.js', '/private/tmp/try')).toEqual([
      '/private/tmp/try/a.js',
    ]);
  });

  it('tells the steps when a file is moved or removed', () => {
    const steps = (command: string) =>
      commandWrites(command, HOME).steps?.map(({ joint, groups, program, words, ...rest }) =>
        [joint, groups, program, ...words, ...Object.keys(rest).slice(1)].join(' '),
      );
    expect(steps('echo a > a.js')).toBeUndefined();
    const guard =
      'cd web || { echo no; exit 1; }\nif ! test -f "$1"; then git rm -q a.js; fi | cat';
    expect(steps(guard)).toEqual([
      '  cd cd web',
      '|| { echo echo no',
      ';  exit exit 1',
      '; ) ',
      '\n ? test test -f not unknown',
      ';  git rm git rm -q a.js',
      '; ) ',
      '|  cat cat',
    ]);
    expect(steps('(rm a.js; ls) 2>/dev/null && rm b.js 2>&1 | tail -1 &')).toEqual([
      ' ( rm rm a.js mute',
      ';  ls ls mute',
      ' )  /dev/null mute',
      '&&  rm rm b.js mute',
      '|  tail tail -1 mute',
      '&  ',
    ]);
  });

  it('tells where in the command a change stands, and what it waits for', () => {
    const command = 'echo a > a.js; npm test && cp b.js c.js';
    expect(commandWrites(command, HOME).files).toEqual([
      { path: `${HOME}/a.js`, change: 'update', place: 0 },
      { path: `${HOME}/c.js`, change: 'update', place: 27, needs: 15 },
    ]);
  });
});

describe('files a script in a command changes', () => {
  const python = (body: string) => files(`python3 - <<'EOF'\n${body}\nEOF`);
  const node = (body: string) => files(`node --input-type=module - <<'EOF'\n${body}\nEOF`);

  it.each<[string, string, string[]]>([
    ['a name it opens to write', "open('a.py', 'w').write('x')", ['a.py']],
    [
      'a name it reads and writes',
      "p = 'a.py'\ns = open(p).read()\nopen(p, 'w').write(s)",
      ['a.py'],
    ],
    ['not one it only reads', "s = open('a.py').read()\nopen('b.py', 'w').write(s)", ['b.py']],
    [
      'a path object',
      "from pathlib import Path\nPath('src') / 'a.py'\nPath('src/b.py').write_text('x')",
      ['src/a.py', 'src/b.py'],
    ],
    [
      'a loop',
      "for n in ['de', 'fr']:\n  with open(f'locales/{n}.json', 'w') as f: f.write('x')",
      ['locales/de.json', 'locales/fr.json'],
    ],
    [
      'the keys of a table',
      "edits = {'a.py': 1, 'b.py': 2}\nfor name, x in edits.items():\n  open('src/' + name, 'w')",
      ['src/a.py', 'src/b.py'],
    ],
    ['no name inside a text', `open('a.py', 'w').write("import x from './b.js'")`, ['a.py']],
    ['its own function', "def sub(p, a): open(p, 'w').write(a)\nsub('a.py', 'see b.py')", ['a.py']],
  ])('reads %s in Python', (_, body, expected) => {
    expect(python(body)).toEqual(expected);
  });

  it.each<[string, string, string[]]>([
    ['a name', "import fs from 'node:fs';\nfs.writeFileSync('a.js', `it's ${1}`);", ['a.js']],
    [
      'a loop',
      "for (const n of ['a', 'b']) writeFileSync(`src/${n}.js`, '')",
      ['src/a.js', 'src/b.js'],
    ],
    [
      'pairs',
      "for (const [f, t] of Object.entries({ 'a.js': [1], 'b.js': [2] })) writeFileSync(join('src', f), t)",
      ['src/a.js', 'src/b.js'],
    ],
    ['a renamed import', "import { writeFileSync as w } from 'fs';\nw('a.js', '')", ['a.js']],
    [
      'past a quote in a regex',
      "const s = x.replace(/['\"]/g, '');\nwriteFileSync('a.js', s)",
      ['a.js'],
    ],
  ])('reads %s in JavaScript', (_, body, expected) => {
    expect(node(body)).toEqual(expected);
  });

  it('reads a script the command wrote before it ran it', () => {
    expect(files("cat > /tmp/x.py <<'EOF'\nopen('a.py', 'w')\nEOF\npython3 /tmp/x.py")).toEqual([
      'a.py',
    ]);
  });
});

it('takes no longer for a command that is made to be hard to read', () => {
  const hard = [
    '$(('.repeat(60_000),
    '${'.repeat(90_000),
    '{a,b}'.repeat(40_000),
    `${'A=$A$A; '.repeat(3_000)}echo > $A`,
    `node -e '${'(/[ '.repeat(40_000)} writeFileSync("a.js")'`,
    `python3 -c "open('a','w'); ${"f'{ ".repeat(40_000)}"`,
    `python3 -c "open('a','w'); ${'['.repeat(150_000)}"`,
    `python3 -c "open('a','w'); ${'x = [x, '.repeat(20_000)}"`,
    "cat <<'A'\n".repeat(15_000),
    'echo a > b.js; '.repeat(20_000),
    '\n'.repeat(120_000),
    `python3 - <<'E'\nos.remove("${'\\"'.repeat(80_000)}\nE`,
    `node - <<'E'\nfs.unlinkSync(\`${'\\`'.repeat(80_000)}\nE`,
  ];
  // Time on the processor, because the clock also counts what other programs do.
  const started = process.cpuUsage().user;
  for (const command of hard) commandWrites(command, HOME);
  expect((process.cpuUsage().user - started) / 1000).toBeLessThan(5_000);
});

it('keeps little of a command that names the same files again and again', () => {
  const names = Array.from({ length: 100 }, (_, i) => `src/file${i}.js`).join(' ');
  for (const command of [
    'mv a.js b.js; mv b.js a.js; '.repeat(4_000),
    'rm a.js; echo x > a.js; '.repeat(4_000),
    `for f in ${names}; do ${'rm $f; echo x > $f; '.repeat(100)}done`,
  ])
    expect(JSON.stringify(commandWrites(command, HOME)).length).toBeLessThan(100_000);
});

describe('files that a program may have taken away', () => {
  const gone = (command: string) =>
    commandWrites(command, HOME).files.flatMap(({ path, change, maybe }) =>
      change === 'delete' ? [`${path.replace(`${HOME}/`, '')} ${maybe ? 'perhaps' : 'sure'}`] : [],
    );
  it.each<[string, string[]]>([
    [`python3 -c "import os; os.remove('a.py')"`, ['a.py perhaps']],
    [`python3 - <<'E'\nimport os\nold = 'a.py'\nos.unlink(old)\nE`, ['a.py perhaps']],
    [
      `python3 - <<'E'\nimport os\nold = ['a.py', "b.py"]\nfor f in old:\n  os.remove(f)\nE`,
      ['a.py perhaps', 'b.py perhaps'],
    ],
    [`python3 -c "from pathlib import Path; Path('a.py').unlink()"`, ['a.py perhaps']],
    [`python3 -c "import shutil; shutil.move('a.py', 'b.py')"`, ['a.py perhaps']],
    [`python3 -c "import shutil; shutil.rmtree('old')"`, ['old perhaps']],
    [`node -e "require('fs').unlinkSync('a.js')"`, ['a.js perhaps']],
    [`node -e "const fs = require('fs'); fs.renameSync('a.js', 'b.js')"`, ['a.js perhaps']],
    [
      `node -e "for (const f of ['a.js', 'b.js']) fs.rmSync(f, { force: true })"`,
      ['a.js perhaps', 'b.js perhaps'],
    ],
    [`perl -e 'unlink "a.pl", "b.pl"'`, ['a.pl perhaps', 'b.pl perhaps']],
    ['npx rimraf old a.js', ['old perhaps', 'a.js perhaps']],
    ['mv a.js /tmp/', ['a.js perhaps']],
    ['mv a.js b.js /tmp/kept/ && ls', ['a.js perhaps', 'b.js perhaps']],
    // It writes, and takes nothing away.
    [`python3 -c "open('a.py', 'w').write('os.remove(x)')"`, []],
    [`python3 -c "import os; print(os.path.exists('a.py'))"`, []],
    ['npx rimraf dist node_modules /tmp/x', []],
    ['mv /tmp/a.js /tmp/b.js; cp a.js /tmp/', []],
    ['rm a.js', ['a.js sure']],
  ])('%s', (command, expected) => {
    expect(gone(command)).toEqual(expected);
  });

  it('may have been written again by the same script, and is the file that a name is given to', () => {
    const python = (body: string) =>
      commandWrites(`python3 - <<'E'\nimport os\n${body}\nE`, HOME).files.map(
        ({ path, change }) => `${change} ${path.replace(`${HOME}/`, '')}`,
      );
    expect(python("os.remove('a.py')\nopen('a.py', 'w').write('x')")).toContain('update a.py');
    expect(python("os.remove('a.py')\nopen('b.py', 'w').write('x')")).toEqual([
      'delete a.py',
      'update b.py',
    ]);
    expect(python("t = 'a.tmp'\nopen(t, 'w').write('x')\nos.replace(t, 'a.py')")).toContain(
      'update a.py',
    );
  });

  it('is only told of a file that is known when the script has written it itself', () => {
    const renames = (before: string) =>
      commandWrites(`python3 -c "${before}import os; os.rename('b.py', 'a.py')"`, HOME).files[0];
    expect(renames('')).toMatchObject({ change: 'delete', maybe: true });
    expect(renames('')?.aside).toBeUndefined();
    expect(renames("open('b.py', 'w').write('x'); ")?.aside).toBe(true);
  });

  it('is not known by name when nobody can read the name', () => {
    expect(unread('npx rimraf "$OLD"')).toEqual(['rimraf']);
    expect(unread('npx rimraf old')).toEqual(['rimraf']);
  });
});

describe('a file that went and that a step can make again, though it does not name it', () => {
  const told = (command: string) => {
    const { makes = [], leaves = [] } = commandWrites(command, HOME);
    const inside = (folders: string[] = []) =>
      folders.map((folder) => ` ${folder.replace(HOME, '.').replace('./', '')}`).join('');
    return [
      ...makes.map(({ by, within }) => `${by}${inside(within)}`),
      ...leaves.map(({ does, within, to = 'some branch' }) =>
        does === 'switches' ? `on ${to}` : `${does}${inside(within)}`,
      ),
    ];
  };

  it.each<[string, string[]]>([
    ['git checkout .', ['staged .']],
    ['cd src && git checkout .', ['staged src']],
    ['git -C src restore .', ['staged src']],
    ['git checkout HEAD -- src', ['last src']],
    ['git checkout main -- src', ['other src']],
    ['git checkout main', ['other', 'on main']],
    ['git checkout --detach main', ['other', 'on some branch']],
    ['git checkout -t origin/next', ['other', 'on some branch']],
    ['[ -d web ] || git checkout main', ['other', 'on some branch']],
    ['cd "$TREE" && git checkout main', ['other', 'on some branch']],
    ['git checkout main src/a.js', []],
    ['git checkout main src/pay', ['other src/pay']],
    ['git checkout -f', ['last']],
    ['git checkout -f main', ['other', 'last', 'on main']],
    ['git checkout --orphan next v1', ['on next']],
    ['git checkout-index -f src/pay', ['staged src/pay']],
    ['git checkout-index -af', ['staged']],
    ['git checkout -b next', ['on next']],
    ['git checkout -b next v1', ['other', 'on next']],
    ['git switch -c next', ['on next']],
    ['git switch -C next v1', ['other', 'on next']],
    ['git switch -', ['other', 'on -']],
    ['git switch -d main', ['other', 'on some branch']],
    ['git switch -f main', ['other', 'last', 'on main']],
    ['git branch -d next', []],
    ['git branch -f main v1', ['on some branch']],
    ['git branch -M main', ['on some branch']],
    ['git fetch origin', []],
    ['git fetch git@github.com:shop/web.git', []],
    ['git fetch origin main:main', ['on some branch']],
    ['git rebase main', ['newer']],
    ['git rebase main next', ['newer', 'on some branch']],
    ['git stash branch next', ['pop', 'drops the stash', 'on some branch']],
    ['gh pr checkout 3', ['other', 'on some branch']],
    ['git restore src', ['staged src']],
    ['git restore src lib', ['staged src', 'staged lib']],
    ['git checkout a.js src', ['staged src']],
    ['git restore "$OLD"', ['staged']],
    ['git restore --staged src', ['unstages']],
    ['git restore --staged --worktree src', ['last src', 'unstages']],
    ['git restore -s HEAD~1 src', ['other src']],
    ['git reset', ['unstages']],
    ['git reset --hard', ['last', 'unstages']],
    ['git reset --hard HEAD~1', ['other', 'rewinds']],
    ['git reset --soft HEAD~1', ['rewinds']],
    ['git stash', ['stash']],
    ['git stash push -m wip src', ['stash src']],
    ['git stash pop', ['pop', 'drops the stash']],
    ['git stash apply', ['pop']],
    ['git stash drop', ['drops the stash']],
    ['git stash list', []],
    ['git pull', ['newer']],
    ['git merge --abort', ['other']],
    ['git add -A', ['stages']],
    ['git add src', ['stages src']],
    ['git add -p', []],
    ['git add -u src', ['stages src']],
    ['git commit -am x', ['stages', 'commits']],
    ['git commit -a --dry-run', []],
    ['git commit -m x src/a.ts', ['stages src/a.ts', 'commits src/a.ts']],
    ['git status --short', []],
    ['git ls-files -d | xargs git restore', ['staged']],
    ['cp -r ../old/pay src/', ['copy src/pay']],
    ['cp ../old/* src/', ['copy src']],
    ['cp -R ../old/pay/ src/', ['copy src']],
    ['cp "$OLD" src/', ['copy src']],
    ['rsync -a ../old/ src', ['copy src']],
    ['tar xzf old.tgz -C src', ['copy src']],
    ['rsync -a ../old', ['copy .']],
    ['cp a.js b.js', []],
    ['mkdir -p src/a', ['folder src/a']],
    ['rmdir src/a', ['no folder src/a']],
    ['npm run build', ['build']],
    ['npm run codegen', ['any']],
    ['npm run sync', ['any']],
    ['npm install', ['tool']],
    ["bash -c 'npm install; pod install'", ['tool', 'tool']],
    ['npm run lint', []],
    ['npx prettier --write .', []],
  ])('%s', (command, expected) => {
    expect(told(command)).toEqual(expected);
  });

  it('is made by a link, which nobody asks about otherwise', () => {
    const { files, unread } = commandWrites('ln -s ../b.js a.js; ln -s ../c.js $NEW', HOME);
    expect(files.map(({ path, aside }) => [path, aside])).toEqual([[`${HOME}/a.js`, true]]);
    expect(unread).toEqual([]);
  });

  it('is not made by one that only changes what is there', () => {
    const edits = (command: string) => commandWrites(command, HOME).files.map((file) => file.edits);
    for (const run of ["sed -i '' s/a/b/ a.js", 'perl -pi -e s/a/b/ a.js', 'touch -c a.js'])
      expect(edits(run)).toEqual([true]);
    for (const run of [
      'touch a.js',
      'echo a > a.js',
      'cp b.js a.js',
      "sed -i '' s/a/b/ a.js; touch a.js",
    ])
      expect(edits(run)).toEqual([undefined]);
  });
});

it('reads who removes a file behind each program that runs another', () => {
  for (const run of [
    'npx rimraf src/a.js',
    'npx -y rimraf@5 src/a.js',
    'pnpm dlx rimraf@5 src/a.js',
    'pnpm exec rimraf src/a.js',
    'npx shx rm src/a.js',
    'shx rm -f src/a.js',
    'trash src/a.js',
    'npx del-cli src/a.js',
  ])
    expect(commandWrites(run, HOME).files).toMatchObject([
      { path: `${HOME}/src/a.js`, change: 'delete' },
    ]);
});
