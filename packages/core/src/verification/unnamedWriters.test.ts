import { describe, expect, it } from 'vitest';
import { commandWrites } from '../shell/commandWrites.ts';
import { unnamedWriters } from './classifyCommand.ts';

const ROOT = '/work/shop';
const ask = (command: string) => unnamedWriters(command, ROOT, commandWrites(command, ROOT));

describe('what a command may have changed without naming it', () => {
  it.each([
    ['bin/export 2026', 'bin/export'],
    ['./test', './test'],
    ['"/Applications/My Tool" --all', 'My Tool'],
    ['$TOOL src', 'a command'],
    ['eval "$X"', 'eval'],
    ['npm start & npx jscodeshift src', 'jscodeshift'],
    ['(cd a && npx sd x y f)', 'sd'],
    ['if npx sd x y f; then echo a; fi', 'sd'],
    ['A=1 timeout 60 npx sd x y f', 'sd'],
    ['true || npx sd x y f', 'sd'],
    ["find . -name '*.ts' -exec node fix.js {} +", 'node'],
    ['ls *.ts | xargs npx jscodeshift', 'jscodeshift'],
    ['find . -name x -fprint a', 'find'],
    ['sort -o a a', 'sort'],
    [`awk '{print > "src/a.ts"}' b`, 'awk'],
    ['echo "$(python3 fix.py)"', 'echo'],
    ['diff <(./gen) a', 'diff'],
    ['bash -c "npx jscodeshift src"', 'bash'],
    ['curl -s x | sh', 'sh'],
    ['source gen.sh', 'source'],
    ['ssh host make', 'ssh'],
    ['npx prettier -w a.ts', 'prettier'],
    ['cargo clippy --fix', 'cargo clippy'],
    ['pytest --snapshot-update', 'pytest'],
    ['npm test -- -u', 'npm test'],
    ['docker compose up -d', 'docker compose'],
    ['gh repo clone a/b', 'gh repo'],
    ['npx changeset version', 'changeset'],
    ['python3 -m app.sync', 'app.sync'],
    ['python3 -c "from app import db; db.create_all()"', 'python3'],
    [`python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['npx', 'x'])\nEOF`, 'python3'],
    [`node -e "require('child_process').execSync('npx x')"`, 'node'],
  ])('%s', (command, program) => {
    expect(ask(command).join(', ')).toContain(program);
  });
});

describe('what only looks, checks, or changes what it names', () => {
  it.each([
    'git -C ../a status',
    "git add -A && git commit -m 'docs: say `x` (y)' && git push",
    `git commit -m "$(cat <<'EOF'\nSay \`npx jscodeshift\` (it's "new")\nEOF\n)"`,
    'git checkout -b a',
    'X=$(git rev-parse HEAD) && echo $X',
    'f=$((f+1))',
    'for i in 1 2; do npm test > /tmp/x 2>&1 || f=$((f+1)); done',
    'while read -r l; do echo "$l"; done < a.md',
    'if [ -f a ]; then cat a; else echo no; fi',
    '(cd docs && ls)',
    "cat > a.md <<'EOF'\nrun `npm run gen` or $(gen)\nEOF",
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
    'cp docs/a.md docs/b.md && rm docs/old.md',
  ])('%s', (command) => {
    expect(ask(command)).toEqual([]);
  });
});

it('reads a very long command in a moment', () => {
  const start = performance.now();
  for (const long of [
    `node ${'--a '.repeat(30_000)}`,
    `echo ${'`a '.repeat(30_000)}`,
    `echo ${'$(a '.repeat(30_000)}`,
    `echo ${'"a $(b) " '.repeat(10_000)}`,
    'a & '.repeat(30_000),
    `curl -d '${'word '.repeat(40_000)}' localhost:3000`,
  ])
    ask(long);
  expect(performance.now() - start).toBeLessThan(4000);
});
