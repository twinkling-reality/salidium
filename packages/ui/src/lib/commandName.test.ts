import { describe, expect, it } from 'vitest';
import { commandName } from './commandName.ts';

describe('the name of a command', () => {
  it.each([
    ['npm test', 'npm test'],
    ['cd packages/ui && npm test', 'npm test'],
    ['cd packages/ui || exit 1\nnpm test', 'npm test'],
    ['mkdir -p $S; cp a.json $S/b.json', 'cp a.json $S/b.json'],
    ['set -euo pipefail\nexport CI=1\necho start\nnpm run build && echo done', 'npm run build'],
    ['S=/tmp/x; ls $S', 'ls $S'],
    ['CI=1 FOO="a b" npm test', 'npm test'],
    ['X=$(git rev-parse HEAD; true) || exit 1; git show $X', 'git show $X'],
    ['# look first\ngrep -rn "a && b; c" src', 'grep -rn "a && b; c" src'],
    ['npm test -- \\\n  --run', 'npm test -- --run'],
    ['if npm test; then echo ok; fi', 'npm test'],
    ['for f in *.ts; do wc -l $f; done', 'wc -l $f'],
    ['(cd a && npm test) 2>&1 | tail -3', 'npm test'],
    ['npm test 2>&1 | tail -3', 'npm test 2>&1 | tail -3'],
    ['X="$(grep "a b" c)" npm test', 'npm test'],
    ['X=$(a $(b "c d")); ls', 'ls'],
    ["# don't stop\nnpm test", 'npm test'],
    ['git diff a..b # "all', 'git diff a..b'],
    ['git log | python3 -c "print(1)"', 'git log | python3 -c "print(1)"'],
    ['bash -e build.sh', 'bash -e build.sh'],
    ['npm run "a\nb"', 'npm run "a b"'],
    ["cat > notes.md <<'EOF'\nnpm test\nEOF", "cat > notes.md <<'EOF'"],
    ['cat <<A > a.txt; npm test\nrm -rf b\nA\n', 'cat <<A > a.txt'],
    ['python3 tools/check.py --all', 'python3 tools/check.py --all'],
    ['node scripts/build.mjs', 'node scripts/build.mjs'],
    ['grep a <<< "$X"', 'grep a <<< "$X"'],
  ])('takes the first command of %j that does something', (script, name) => {
    expect(commandName(script)).toBe(name);
  });

  it.each([
    ['mkdir -p src/tide', 'mkdir -p src/tide'],
    ['cd src || exit 1', 'cd src'],
    ['echo done', 'echo done'],
  ])('keeps in %j the one command there is', (script, name) => {
    expect(commandName(script)).toBe(name);
  });

  it.each([
    "python3 - <<'E'\nprint(1)\nE",
    'python3 -c "print(1)"',
    'node -e "1"',
    'timeout 60 .venv/bin/python3.12 - <<E\n1\nE',
    'node --input-type=module -e "1"',
    'mkdir -p a; bash <<X\nls\nX',
    'X=$(ls)',
    'X=1 || exit 1',
    '# only words',
    '',
  ])('gives %j no name', (script) => {
    expect(commandName(script)).toBeUndefined();
  });

  it('reads a very long command quickly', () => {
    for (const part of [
      'a=b=',
      '"',
      '(',
      '<<A\n',
      '; X=1 ',
      "x='",
      'if ',
      '\\\n',
      '<<A <<B\n',
      '"$(',
      '`',
      '#\n',
      '| ',
      '<<',
    ]) {
      const from = performance.now();
      commandName(part.repeat(20_000));
      expect(performance.now() - from, JSON.stringify(part)).toBeLessThan(1_000);
    }
  });
});
