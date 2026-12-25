import { describe, expect, it } from 'vitest';
import { isCredentialDumpCommand, SUPPRESSED } from './sensitivePaths.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

describe('a sensitive file behind many others', () => {
  const VALUE = 'quiet-heron-7f3k';
  const files = (count: number) => Array.from({ length: count }, (_, i) => `src/a${i}.ts`);
  const loop = (name: string, words: string[], body: string) =>
    `for ${name} in ${words.join(' ')}; do ${body}; done`;

  it.each([
    [
      'in a function that reads a pipe',
      (count: number) =>
        `write() { cat > "$1"; }\n${files(count)
          .map((file) => `echo "plum" | write ${file}`)
          .join('\n')}\necho "ROUTE=${VALUE}" | write .env`,
    ],
    [
      'in a function that is given the value',
      (count: number) =>
        `write() { echo "$2" > "$1"; }\n${files(count)
          .map((file) => `write ${file} "plum"`)
          .join('\n')}\nwrite .env "ROUTE=${VALUE}"`,
    ],
    [
      'in a loop',
      (count: number) =>
        `echo plum\n${loop('f', [...files(count), '.env'], `echo "ROUTE=${VALUE}" >> $f`)}`,
    ],
    [
      'in a list',
      (count: number) =>
        `echo plum\nALL=(${files(count).join(' ')} .env)\nfor f in "\${ALL[@]}"; do echo "ROUTE=${VALUE}" >> "$f"; done`,
    ],
  ])('is found %s', (_name, command) => {
    for (const count of [59, 60, 61, 1000]) {
      const kept = withoutSensitiveWrites(command(count));
      expect(kept).not.toContain(VALUE);
      expect(kept.match(/plum/g)).toEqual(command(count).match(/plum/g));
    }
  });

  it('is found among the braces of one word', () => {
    expect(isCredentialDumpCommand(`cat {${[...files(200), '.env'].join(',')}}`)).toBe(true);
    expect(isCredentialDumpCommand(`cat {${files(200).join(',')}}`)).toBe(false);
  });

  it('counts as there where a word stands for more than is read', () => {
    const deep = (names: string[]) =>
      loop('a', files(30), loop('b', files(30), loop('c', names, `echo "${VALUE}" > $a/$b/$c`)));
    expect(withoutSensitiveWrites(deep([...files(30), '.env']))).toBe(SUPPRESSED);
  });
});

describe('a value goes where it gets into the sensitive file', () => {
  it.each([
    ['as a variable', 'V="mango x"; echo "A=$V" >> .env'],
    ['as a short one', 'NAME=mango; echo "NAME=$NAME" >> .env'],
    ['through another variable', 'P="mango x"\nURL="postgres://u:$P@db"\necho "URL=$URL" >> .env'],
    [
      'through a part of another variable',
      'for p in "A=mango x"; do v=${p#*=}; echo "A=$v" >> .env; done',
    ],
    [
      'through the variables of a function',
      'put() { local k="$1" v="$2"; echo "$k=$v" >> .env; }\nput A "mango x"',
    ],
    ['as a short argument behind its name', 'put() { echo "$1=$2" >> .env; }\nput A mango'],
    [
      'from a list',
      'ALL=("A=mango x" "B=mango y")\nfor one in "${ALL[@]}"; do echo "$one" >> .env; done',
    ],
    ['from a whole list', 'ALL=("A=mango x" "B=mango y")\nprintf \'%s\\n\' "${ALL[@]}" > .env'],
    [
      'from a list with names',
      'declare -A ALL=([A]="mango x")\nfor k in "${!ALL[@]}"; do echo "$k=${ALL[$k]}" >> .env; done',
    ],
    ['from a here-document in a variable', 'V=$(cat <<EOF\nA=mango x\nEOF\n)\necho "$V" > .env'],
    ['from a command in a variable', 'V=$(echo "mango x" | tr a-z A-Z); echo "A=$V" >> .env'],
    ['from printf', 'printf -v V \'A=%s\' "mango x"; echo "$V" >> .env'],
    ['before the command', 'A="mango x" envsubst < .env.template > .env'],
    ['from all that is exported', 'export A="mango x"\nenvsubst < .env.template > .env'],
    ['through a script in quotes', 'V="mango x"; ssh host "echo A=$V > .env"'],
    [
      'through a script of Python',
      "export V=\"mango x\"\npython3 -c \"open('.env', 'w').write(os.environ['V'])\"",
    ],
    [
      'as an argument of a script that is given the file, too',
      'python3 - .env "A=mango x" <<\'E\'\nimport sys\nopen(sys.argv[1], "a").write(sys.argv[2])\nE',
    ],
    ['on one of two ways', 'V="mango x"; [ -z "$V" ] && V=other; echo "A=$V" >> .env'],
    [
      'set behind a function that another one calls',
      'main() { put; }\nput() { echo "A=$V" >> .env; }\nV="mango x"\nmain',
    ],
    [
      'behind its use in a loop',
      'while read -r l; do echo "$V" >> .env; V="mango x"; done < a.txt',
    ],
    [
      'through a script in quotes that is given all',
      'export V="mango x"; bash -c \'echo "A=$V" >> .env\'',
    ],
    [
      'as the argument of a function around the script',
      'put() { ssh host "echo A=$1 >> .env"; }; put "mango x"',
    ],
    ['set behind the function that uses it', 'put() { echo "A=$V" >> .env; }\nV="mango x"\nput'],
  ])('%s', (_, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });
});

describe('a value goes that a program is told to put in', () => {
  it.each([
    ['by jq', "jq -n --arg r mango-tango '{$r}' > credentials.json"],
    ['by jq in quotes', 'jq -n --arg r "mango-tango" \'{$r}\' > credentials.json'],
    ['by awk', "awk -v r=mango-tango '{sub(/A/, r)}1' .env > t && mv t .env"],
    ['by the script of awk', 'awk \'{gsub("A","mango-tango")}1\' .env.template > .env'],
    ['by perl', 'perl -pe "s/A/mango-tango/" .env.template > .env'],
    [
      'by kubectl',
      'kubectl create secret generic app --from-literal=a=mango-tango --from-literal "b=mango x" -o yaml > secret.yaml',
    ],
    ['by helm', 'helm template app --set a=mango-tango > secrets.yaml'],
  ])('%s', (_, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });
});

describe('a value stays that goes elsewhere', () => {
  const HIDDEN = '[contents suppressed: sensitive file or credential dump]';
  it.each([
    ['in another command', 'V="plum x"; ssh host "echo A=x > .env && docker pull app:$V"'],
    ['in the same script in quotes', 'V="plum x" bash -c \'echo "$V"; echo "A=x" > .env\''],
    [
      'in a here-document for a shell',
      'IMAGE="plum x"\nssh host <<EOF\ndocker pull $IMAGE\necho "A=x" > .env\nEOF',
    ],
    ['before the name is set again', 'V="plum x"; echo "$V"\nV="A=x"; echo "$V" >> .env'],
    [
      'in another loop with the same name',
      'for f in "plum x" "plum y"; do echo "$f"; done\nfor f in web api; do echo "A=x" > "$f/.env"; done',
    ],
    [
      'in another loop that reads',
      'while read -r l; do echo "$l"; done <<EOF\nplum x\nEOF\nwhile read -r l; do echo "$l" >> .env; done <<EOF\nA=x\nEOF',
    ],
    [
      'that is not given to a program',
      'P="plum x"; export A="other x"; envsubst < .env.template > .env',
    ],
    ['in the shell around the script', 'V="plum x"; ssh host \'V="other x"; echo "A=$V" >> .env\''],
    [
      'set behind the last call',
      'put() { echo "$V" >> .env; }; V="other x"; put; V="plum x"; echo "$V"',
    ],
    [
      'in the same condition, where the name is set again',
      'if true; then\nV="other x"\necho "$V" >> .env\nV="plum x"\necho "$V"\nfi',
    ],
    ['as another argument', 'put() { echo "$1"; echo "A=$2" >> .env; }\nput "plum x" "other x"'],
    [
      'in a script of Python that prints it',
      'export V="plum x"\npython3 - <<\'E\'\nopen(".env", "a").write("A=other x")\nprint(os.environ["V"])\nE',
    ],
  ])('%s', (_, command) => {
    const kept = withoutSensitiveWrites(command);
    expect(kept).toContain(HIDDEN);
    expect(kept.split('plum')).toHaveLength(command.split('plum').length);
  });
});
