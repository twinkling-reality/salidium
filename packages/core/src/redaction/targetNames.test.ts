import { describe, expect, it } from 'vitest';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

describe('a sensitive file is found where its name', () => {
  it.each([
    ['is one of a loop', 'for f in .env .env.local; do echo "A=mango x" >> "$f"; done'],
    [
      'is one of a loop over what was found',
      'for f in $(find . -name .env); do echo "A=mango x" >> $f; done',
    ],
    [
      'is one of a list',
      'FILES=(a/.env b/.env)\nfor f in "${FILES[@]}"; do echo "A=mango x" > $f; done',
    ],
    ['is read by a loop', 'find . -name .env | while read -r f; do echo "A=mango x" >> "$f"; done'],
    ['is used unless there is another', 'echo "A=mango x" >> "${ENV_FILE:-.env}"'],
    [
      'is used unless there is another, under a name of its own',
      'ENV_FILE="${ENV_FILE:-.env}"\ncat > "$ENV_FILE" <<EOF\nA=mango x\nEOF',
    ],
    ['ends in what is not known', 'echo "A=mango x" > .env.$STAGE'],
    ['ends in what is not known, in brackets', 'cat > ".env.${STAGE}" <<EOF\nA=mango x\nEOF'],
    ['is given to a function', 'put() { echo "$1" >> "$2"; }\nput "A=mango x" .env'],
    [
      'is given to a function that names it anew',
      'put() { local file="$1"; echo "A=mango x" >> "$file"; }\nput apps/web/.env',
    ],
    ['is what a function takes otherwise', 'put() { echo "A=mango x" >> "${1:-.env}"; }\nput'],
    ['stands in written quotes', 'bash -c "echo A=mango > \\"/srv/.env\\""'],
    ['stands in written quotes behind a variable', 'ssh host "echo A=mango > \\"$DIR/.env\\""'],
    ['is found by find', "find . -name .env -exec sed -i 's/^A=.*/A=mango/' {} +"],
    ['is handed on by xargs', "ls apps/*/.env | xargs sed -i 's/^A=.*/A=mango/'"],
    ['is handed on by grep', "grep -rl A --include=.env . | xargs sed -i 's/A=.*/A=mango/'"],
    ['stands behind yq', 'yq -i \'.a = "mango x"\' .env.yaml'],
    ['stands behind sponge', 'jq \'.a = "mango x"\' credentials.json | sponge credentials.json'],
    ['takes in another file', 'echo "A=mango x" > /tmp/e.txt; cat /tmp/e.txt >> .env'],
    ['takes in another file in a box', 'echo "A=mango x" > /tmp/e; docker cp /tmp/e web:/app/.env'],
    [
      'is given to a call that sets one value',
      "python3 -c \"from dotenv import set_key; set_key('.env', 'A', 'mango x')\"",
    ],
    [
      'is looked for among the files on the disk',
      "python3 - <<'E'\nfor root, _, files in os.walk('.'):\n    for f in files:\n        if f == '.env':\n            open(os.path.join(root, f), 'a').write('A=mango x')\nE",
    ],
  ])('%s', (_, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });
});

describe('the text for another file stays', () => {
  it.each([
    ['in a loop over others', 'for f in a.md b.md; do echo "plum x" >> "$f"; done; cat .env'],
    [
      'behind the same name of a loop',
      'for f in .env; do cat "$f"; done; for f in a.md; do echo "plum x" > "$f"; done',
    ],
    [
      'of a function that is called with it',
      'put() { echo "$1" >> "$2"; }\nput "plum x" a.md\nload() { source "$1"; }\nload .env',
    ],
    ['with a name that is not known', 'echo "plum x" > "build.$STAGE"'],
    [
      'where the sensitive one is left out',
      "find . -type f -not -name .env -exec sed -i 's/a b/plum x/' {} +",
    ],
    [
      'where the sensitive one is left out by grep',
      "git ls-files | grep -v .env | xargs sed -i 's/a b/plum x/'",
    ],
    [
      'and the draft is moved to that one',
      'jq \'.name = "plum x"\' package.json > tmp && mv tmp package.json && grep -v A .env > tmp && mv tmp .env',
    ],
    [
      'that says how to make the sensitive one, with an end that is set in',
      'cat > README.md <<\'EOF\'\n   cat > .env <<EOF\n   A=plum\n   EOF\n\n   echo "A=plum x" > .env\nEOF\ngit add README.md',
    ],
    [
      'where a script leaves the sensitive one out',
      "python3 - <<'E'\nfor root, _, files in os.walk('.'):\n    for f in files:\n        if f != '.env':\n            open(os.path.join(root, f), 'a').write('plum x')\nE",
    ],
  ])('%s', (_, command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
  });
});
