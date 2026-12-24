import { describe, expect, it } from 'vitest';
import { SUPPRESSED } from './sensitivePaths.ts';
import {
  patchesSensitiveFile,
  touchesSensitiveText,
  withoutSensitiveWrites,
} from './sensitiveWrites.ts';

/** A line of a `.env` file that no text rule takes for a secret. */
const LINE = 'CLIENT_ROUTE=mango-tango-1';
const shown = (command: string) => withoutSensitiveWrites(command).replaceAll(SUPPRESSED, '[-]');

describe('text on its way into a sensitive file', () => {
  it.each([
    [`echo "${LINE}" >> .env`, 'echo [-] >> .env'],
    [`echo > .env "${LINE}"`, 'echo > .env [-]'],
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
    [`{ echo "${LINE}"; echo B=2; } > .env`, '{ echo [-]; echo [-]; } > .env'],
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
    [`jq -n '{"route": "mango-tango"}' > secrets.json`, "jq -n '[-]' > secrets.json"],
    [`bash -c 'echo ${LINE} > .env && npm test'`, "bash -c 'echo [-] > .env && npm test'"],
    [`bash -c 'echo '\\''${LINE} x'\\'' > .env'`, "bash -c 'echo [-] > .env'"],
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
      `apply_patch <<'E'\n*** Begin Patch\n*** Update File: a.ts\n+keep\n*** Add File: .env\n+${LINE}\n+B=2\n*** Update File: b.ts\n+keep\n*** End Patch\nE`,
      "apply_patch <<'E'\n*** Begin Patch\n*** Update File: a.ts\n+keep\n*** Add File: .env\n[-]\n*** Update File: b.ts\n+keep\n*** End Patch\nE",
    ],
    [
      `git apply <<'E'\n--- a/.env\n+++ b/.env\n@@ -1 +1 @@\n-A=1\n+${LINE}\nE\necho ok`,
      "git apply <<'E'\n--- a/.env\n+++ b/.env\n[-]\nE\necho ok",
    ],
  ])('is left out of %j', (command, kept) => {
    expect(shown(command)).toBe(kept);
    // Stored history is cleaned with every new version of the rules.
    expect(withoutSensitiveWrites(withoutSensitiveWrites(command))).toBe(
      withoutSensitiveWrites(command),
    );
  });

  it.each([
    'echo "A=1" > notes.txt && cat .env.example > .env && echo "all is done"',
    'cat > notes.md <<EOF\nWrite A=1 into .env\nEOF\nnpm test > .env.log.txt',
    "sed -i '' 's/a.*/b c/' notes.txt",
    "sed -i '/^OLD/d' .env && npm test",
    'cp .env.example .env && npm run dev -- --name "a b"',
    'docker compose --env-file .env up -d && echo "it is up"',
    'npm test 2>&1 | tee out.log',
    'git commit -m "Say how to write echo A=1 > .env"',
    "python3 - <<'E'\nprint(open('.env').name, 'and some words')\nE\n".replace('.env', 'a.txt'),
  ])('says nothing about %j', (command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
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
    [`${'word '.repeat(1000)}.env`, false],
  ])('touches a sensitive file when it names, reads or writes one: %j', (text, expected) => {
    expect(touchesSensitiveText(text)).toBe(expected);
  });
});
