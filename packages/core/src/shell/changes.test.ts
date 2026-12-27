import { describe, expect, it } from 'vitest';
import { unnamedWriters } from '../verification/classifyCommand.ts';
import { Changes } from './changes.ts';
import { commandWrites } from './commandWrites.ts';
import { nodesOf, readShell } from './readShell.ts';

const ROOT = '/work/shop';

/** What the steps of a command change, one after the other in the same folder. */
function changesOf(command: string, here: string | null = ROOT) {
  const changes = new Changes(ROOT);
  const all = [...nodesOf(readShell(command))].flatMap((node) => {
    if (node.kind === 'for') changes.each(node.words);
    if (node.kind !== 'step') return [];
    return changes.of(node, here);
  });
  return {
    files: all.flatMap(({ files }) =>
      files.map(({ path, change, movedFrom }) =>
        [change, ...(movedFrom ? [movedFrom, 'to'] : []), path]
          .join(' ')
          .replaceAll(`${ROOT}/`, ''),
      ),
    ),
    unread: all.flatMap(({ unread }) => unread.map(({ what, open }) => (open ? `${what}?` : what))),
  };
}

describe('the files that a step names', () => {
  it.each([
    ['echo a > src/a.ts', ['update src/a.ts']],
    ['npm test > /dev/null 2> ../log.txt', ['update /work/log.txt']],
    ['ls | tee -a a.md b.md', ['update a.md', 'update b.md']],
    ['touch -t 01010000 a.ts', ['update a.ts']],
    ['rm -f src/a.ts "b c.ts"', ['delete src/a.ts', 'delete b c.ts']],
    ["sed -i '' 's/a/b/' src/a.ts", ['update src/a.ts']],
    ["sed -i -e 's/a/b/' -e 's/c/d/' src/a.ts", ['update src/a.ts']],
    ["perl -pi -e 's/a/b/' src/a.ts src/b.ts", ['update src/a.ts', 'update src/b.ts']],
    ["awk -i inplace '{print}' a.csv", ['update a.csv']],
    ['cp src/a.ts src/b.ts', ['update src/b.ts']],
    ['cp src/a.ts lib', ['update lib/a.ts']],
    ['cp a.ts b.ts lib/', ['update lib/a.ts', 'update lib/b.ts']],
    ['cp "$old" src/a.ts', ['update src/a.ts']],
    ['mv src/a.ts src/b.ts', ['move src/a.ts to src/b.ts']],
    ['mv src/a.{js,ts}', ['move src/a.js to src/a.ts']],
    ['mv src/a.ts /tmp/a.ts', ['delete src/a.ts']],
    ['mv /tmp/a.ts src/a.ts', ['update src/a.ts']],
    ['dd if=a of=b.bin', ['update b.bin']],
    ['curl -so data.json https://a.b/c', ['update data.json']],
    ['git rm a.ts', ['delete a.ts']],
    ['git -C ../web mv a.ts b.ts', ['move /work/web/a.ts to /work/web/b.ts']],
    ['git checkout -- src/a.ts', ['update src/a.ts']],
    ['git restore --staged --worktree src/a.ts', ['update src/a.ts']],
    ['sudo env A=1 touch a.ts', ['update a.ts']],
    ['touch ~/notes.md', ['update ~/notes.md']],
    // Each round of a loop has another file.
    ['for f in a b; do mv $f.js "$f.ts"; done', ['move a.js to a.ts', 'move b.js to b.ts']],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a variable of the shell is the subject.
    ['F=src/a.ts; rm $F; export G=b.ts; rm ${G}', ['delete src/a.ts', 'delete b.ts']],
    ['touch $PWD/a.ts', ['update a.ts']],
    [
      "apply_patch <<'E'\n*** Update File: a.ts\n*** Move to: b.ts\n*** Add File: c.ts\n*** Delete File: d.ts\nE",
      ['update a.ts', 'move a.ts to b.ts', 'add c.ts', 'delete d.ts'],
    ],
    [
      "git apply <<'E'\n--- a/a.ts\n+++ b/a.ts\n--- /dev/null\n+++ b/b.ts\n--- a/c.ts\n+++ /dev/null\nE",
      ['update a.ts', 'add b.ts', 'delete c.ts'],
    ],
    [`python3 - <<'E'\nopen('a.md', 'w').write('x')\nE`, ['update a.md']],
    [`python3 - b.md <<'E'\nopen('a.md', 'w').write('x')\nE`, ['update a.md']],
    [`node -e "require('fs').writeFileSync('a.json', '1')"`, ['update a.json']],
    [
      "cat > /tmp/fix.py <<'E'\nopen('a.md', 'w').write('x')\nE\npython3 /tmp/fix.py",
      ['update a.md'],
    ],
  ])('%s', (command, files) => {
    expect(changesOf(command)).toEqual({ files, unread: [] });
  });

  it.each([
    ['echo a > "$OUT"', 'a redirection'],
    ['rm src/*.js', 'rm'],
    ['rm -r src/old', 'rm -r'],
    ['rm a{1..3}.ts', 'rm'],
    ['cp a.ts "$dir/"', 'cp'],
    ['cp -r src lib', 'cp'],
    ['a=b; a+=c; rm $a', 'rm'],
    ['read -r f; rm $f', 'rm'],
    // The variable is set for `date` only.
    ['F=a.ts date; rm $F', 'rm'],
    ['ls *.ts | xargs rm', 'rm'],
    ["find . -name '*.ts' -exec sed -i '' s/a/b/ {} +", 'sed -i'],
    ['find . -name x -delete', 'find -delete'],
    ['patch -p1 < a.patch', 'patch'],
    ['git stash', 'git stash'],
    ['git checkout main', 'git checkout'],
    ['git reset --hard', 'git reset'],
    ['git clean -fd', 'git clean'],
    ['npx prettier --write .', 'prettier --write'],
    ['npx eslint --fix src', 'eslint --fix'],
    ['black .', 'black'],
    ['npm install left-pad', 'npm install'],
    ['npx vitest run -u', 'vitest -u'],
    ['cat > a.ts…[12 chars omitted]…b', 'a redirection'],
    ['cp src/a.ts src/a.$$.ts', 'cp'],
  ])('says by which program it cannot tell them: %s', (command, what) => {
    expect(changesOf(command)).toEqual({ files: [], unread: [what] });
  });

  it('knows where the step stands, or that nobody does', () => {
    expect(changesOf('rm a.ts', '/work/shop/api').files).toEqual(['delete api/a.ts']);
    expect(changesOf('rm a.ts /work/shop/b.ts', null)).toEqual({
      files: ['delete b.ts'],
      unread: ['rm'],
    });
  });
});

describe('a step that changes nothing of the project', () => {
  it.each([
    'echo a > /tmp/a.log',
    'mkdir -p dist && cp src/a.css dist/',
    'rm -rf node_modules .cache',
    'rm -f dist/*.js',
    'tar -xzf a.tgz -C /tmp/a',
    'sed -n 1,5p a.ts',
    'git reset HEAD~1',
    'git stash list',
    'git switch -c new',
    'git checkout -b new',
    'git rm --cached a.ts',
    'git clean -n',
    'npx prettier --check .',
    'cargo fmt --check',
    'rm --dry-run a',
  ])('%s', (command) => {
    expect(changesOf(command)).toEqual({ files: [], unread: [] });
  });
});

/** The commands of verification/unnamedWriters.test.ts, but for those that start another shell. */
const WRITES = [
  'bin/export 2026',
  './test',
  '"/Applications/My Tool" --all',
  '$TOOL src',
  'npm start & npx jscodeshift src',
  '(cd a && npx sd x y f)',
  'if npx sd x y f; then echo a; fi',
  'A=1 timeout 60 npx sd x y f',
  'true || npx sd x y f',
  "find . -name '*.ts' -exec node fix.js {} +",
  'ls *.ts | xargs npx jscodeshift',
  'find . -name x -fprint a',
  'sort -o a a',
  `awk '{print > "src/a.ts"}' b`,
  'echo "$(python3 fix.py)"',
  'diff <(./gen) a',
  'source gen.sh',
  'ssh host make',
  'cargo clippy --fix',
  'pytest --snapshot-update',
  'npm test -- -u',
  'docker compose up -d',
  'gh repo clone a/b',
  'npx changeset version',
  'python3 -m app.sync',
  'python3 -c "from app import db; db.create_all()"',
  `python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['npx', 'x'])\nEOF`,
  `node -e "require('child_process').execSync('npx x')"`,
  'git submodule update',
  'make release',
  'npm run codegen',
];

const LOOKS = [
  'git -C ../a status',
  "git add -A && git commit -m 'docs: say `x` (y)' && git push",
  `git commit -m "$(cat <<'EOF'\nSay \`npx jscodeshift\` (it's "new")\nEOF\n)"`,
  'X=$(git rev-parse HEAD) && echo $X',
  'f=$((f+1))',
  'while read -r l; do echo "$l"; done < a.md',
  'if [ -f a ]; then cat a; else echo no; fi',
  "find . -name '*.md' -exec wc -l {} +",
  "grep -rl a . | xargs -I '{}' head -1 '{}'",
  'diff <(git show HEAD:a.md) a.md',
  "sed 's/a/b/' a.md | diff a.md -",
  "awk '$1 > 5 {print $2}' a.txt",
  'timeout 60 npx vitest run src',
  'npm run dev & sleep 2; curl -s localhost:3000',
  'yarn dev &',
  'make test',
  'npx tsc --noEmit',
  'node_modules/.bin/prettier --check a.md',
  'source .venv/bin/activate && pytest -q',
  'python3 -m http.server 8000 >/dev/null 2>&1 &',
  `python3 - <<'EOF'\nimport re, json\nfrom pathlib import Path\nprint(len(Path('a.md').read_text()))\nEOF`,
  `node -e "console.log(require('fs').readFileSync('a.md', 'utf8').length)"`,
  'npm ci',
  'gh pr create --title a --body b',
  'docker ps',
  'aws s3 ls',
  'node --version',
  './gradlew test',
  'cargo build',
  'node --test src/pay.js',
  "eval 'rm a.ts'",
  "bash -c 'rm a.ts'",
  // It is read as steps of its own where it runs.
  "cat > /tmp/a.sh <<'E'\nrm a.ts\nE\n/tmp/a.sh",
];

describe('a program that may change any file', () => {
  it.each(WRITES)('%s', (command) => {
    const today = unnamedWriters(command, ROOT, commandWrites(command, ROOT));
    expect(today.length).toBeGreaterThan(0);
    const { unread } = changesOf(command);
    expect(unread.some((what) => what.endsWith('?'))).toBe(true);
  });

  it.each(LOOKS)('none: %s', (command) => {
    expect(changesOf(command)).toEqual({ files: [], unread: [] });
  });

  it.each([
    ['bin/export 2026', 'bin/export?'],
    ['"/Applications/My Tool" --all', 'My Tool?'],
    ['$TOOL src', 'a command?'],
    ['npx sd x y f', 'sd?'],
    ['dart fix --apply', 'dart fix?'],
    ['git submodule update', 'git submodule?'],
    ['npm run codegen', 'npm run codegen?'],
    ['bun run codegen', 'bun run codegen?'],
    ['sh scripts/gen.sh', 'scripts/gen.sh?'],
    // Nobody knows the text that the shell reads.
    ['eval "$(cat a)"', 'eval?'],
    ['bash -c "$CMD"', 'bash?'],
    ["cat > /tmp/a.py <<'E'\n#!/usr/bin/env python3\nmain()\nE\n/tmp/a.py", '/tmp/a.py?'],
    // What stands behind it is no script, but what the script reads.
    ["python3 gen.py <<'E'\n1,2\nE", 'gen.py?'],
  ])('is called by its name: %s', (command, name) => {
    expect(changesOf(command).unread).toEqual([name]);
  });
});

it('takes at most two and a half times as long for a command that is twice as long', () => {
  const UNITS = [
    'rm a; ',
    'A=$A$A; ',
    'rm $A; ',
    'mv a.{js,ts}; ',
    "sed -i 's/a/b/' a.ts; ",
    'echo a > b.ts; ',
    'npx x; ',
    'for i in a b; do rm $i; done; ',
    // Many words of one step.
    'rm ',
    'mv a.{js,ts} ',
    'find . -exec rm {} + ',
    'xargs ',
  ];
  const trees = (count: number) => UNITS.map((unit) => [...nodesOf(readShell(unit.repeat(count)))]);
  const [short, twice] = [trees(300), trees(600)];
  const timeFor = (all: typeof short) => {
    const from = process.cpuUsage();
    for (const nodes of all) {
      const changes = new Changes(ROOT);
      for (const node of nodes) changes.of(node, ROOT);
    }
    const { user, system } = process.cpuUsage(from);
    return user + system;
  };
  timeFor(short);
  // The middle of several pairs, because whatever else the computer does slows both of a pair.
  const pairs = Array.from({ length: 15 }, () => timeFor(twice) / timeFor(short));
  expect(pairs.sort((a, b) => a - b)[7]).toBeLessThan(2.5);
});
