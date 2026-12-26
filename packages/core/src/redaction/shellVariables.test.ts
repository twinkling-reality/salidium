import { describe, expect, it } from 'vitest';
import { isCredentialDumpCommand, SUPPRESSED } from './sensitivePaths.ts';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

const files = (count: number) => Array.from({ length: count }, (_, i) => `src/a${i}.ts`);
const loop = (name: string, words: string[], body: string) =>
  `for ${name} in ${words.join(' ')}; do ${body}; done`;

describe('a sensitive file behind many others', () => {
  const VALUE = 'quiet-heron-7f3k';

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
    const [a, b] = [files(80).join(','), files(79).join(',')];
    expect(isCredentialDumpCommand(`cat {${a}}/{${b},.env}`)).toBe(true);
    expect(isCredentialDumpCommand(`cat {${a}}/{${b}}`)).toBe(false);
  });

  const write = `echo "ROUTE=${VALUE}"`;
  it.each([
    ['the last of three loops', loop('c', [...files(30), '.env'], `${write} > $a/$b/$c`)],
    ['a folder and a name', loop('c', [...files(30), 'config'], `${write} > $a/.aws/$c`)],
    ['two parts that touch', loop('c', [...files(30), 'v'], `${write} > "$a/$b/.en$c"`)],
    ['a variable', loop('c', [...files(30), '.env'], `f="$a/$b/$c"; ${write} > "$f"`)],
    [
      'a list',
      `ALL=(${files(30).join(' ')} .env); ${loop('c', ['"${ALL[@]}"'], `${write} > $a/$b/$c`)}`,
    ],
  ])('is found in %s, where a word stands for more than is asked about', (_name, inner) => {
    const command = `echo plum\n${loop('a', files(30), loop('b', files(30), inner))}`;
    const kept = withoutSensitiveWrites(command);
    expect(kept).not.toContain(VALUE);
    expect(kept).toContain('echo plum');
  });

  it('is found where one of very many files is copied to its place', () => {
    for (const [word, name] of [
      ['$a.$b', 'src/a77.ts.src/a78.ts'],
      ['$a$b', 'src/a77.tssrc/a78.ts'],
    ]) {
      const draft = loop('a', files(80), loop('b', files(80), `${write} > "${word}"`));
      const kept = withoutSensitiveWrites(`echo plum\n${draft}\ncp ${name} .env`);
      expect(kept).not.toContain(VALUE);
      expect(kept).toContain('echo plum');
    }
  });

  it('counts as there where a word can be one and stands for more than can be asked about', () => {
    const words =
      'env rsa dsa key pem pfx jks asc gpg ppk pub ssh aws git kube auth json yaml toml proc';
    const deep = (names: string) =>
      [...names].reduce(
        (body, name) => loop(name, words.split(' '), body),
        `${write} > "${[...names].map((name) => `$${name}`).join('.')}"`,
      );
    expect(withoutSensitiveWrites(`echo plum\n${deep('abc')}`)).toMatch(
      /^echo plum\n.*suppressed/s,
    );
    expect(withoutSensitiveWrites(deep('abc'))).not.toContain(VALUE);
    expect(withoutSensitiveWrites(deep('abcd'))).toBe(SUPPRESSED);
  });
});

/** So many calls of `r` or passes of a loop that their names, put together, are far too many. */
const many = (count: number, one: (i: number) => string) =>
  Array.from({ length: count }, (_, i) => one(i));
const each = (name: string, start: string, count: number, body: string) =>
  `for ${name} in ${many(count, (i) => `${start}${i}`).join(' ')}; do ${body}; done`;
const three = many(20, (i) => `r a${i} b${i} c${i}`).join('\n');

/** Functions of which each calls the next one so many times, the last with these lines. */
const layers = (counts: number[], lines: string) =>
  [
    ...counts.map((count, i) => `f${i}() { ${`f${i + 1}; `.repeat(count)}}`),
    `f${counts.length}() {\n${lines}\n}\nf0`,
  ].join('\n');

describe('a command that writes many files stays as it is', () => {
  it.each([
    ['a function with three arguments', `r() { ./x > "out/$1-$2-$3.log"; }\n${three}`],
    ['the word function', `function r { ./x > "out/$1-$2-$3.log"; }\n${three}`],
    ['the word function and brackets', `function r() { ./x > "out/$1-$2-$3.log"; }\n${three}`],
    ['a brace on its own line', `r()\n{\n  ./x > "out/$1-$2-$3.log"\n}\n${three}`],
    ['a function in brackets', `r() ( ./x > "out/$1-$2-$3.log" )\n${three}`],
    ['a name of its own', `r() { local f="out/$1-$2-$3.log"; ./x > "$f"; }\n${three}`],
    ['names step by step', `r() { local d="out/$1"; d="$d/$2"; ./x > "$d/$3.log"; }\n${three}`],
    ['its arguments moved on', `r() { local d="$1"; shift; ./x > "$d/$1-$2.log"; }\n${three}`],
    [
      'all of its arguments',
      `r() { for f in "$@"; do for g in $*; do ./x > "$f-$g.log"; done; done; }\n${three}`,
    ],
    [
      'a function that another one calls',
      `r() { ./x > "out/$1-$2-$3.log"; }\ns() { r "$1" "$2" x; r "$1" "$2" y; }\n${three.replaceAll('r a', 's a')}`,
    ],
    ['a copy', `r() { cp "old/$1/$2/$3" "new/$1/$2/$3"; }\n${three}`],
    ['a change in place', `r() { sed -i '' "s/a/b/" "$1/$2/$3.ts"; }\n${three}`],
    [
      'a file with the function',
      `cat > run.sh <<'E'\nr() { ./x > "out/$1-$2-$3.log"; }\n${three}\nE`,
    ],
    ['a shell in quotes', `bash -c 'r() { ./x > "out/$1-$2-$3.log"; }\n${three}'`],
    ['two loops', each('a', 'a', 80, each('b', 'b', 80, './x > "out/$a-$b.log"'))],
    ['two loops whose names touch', each('a', 'a', 80, each('b', 'b', 80, './x > "out/$a$b.log"'))],
    ['two loops with a name', each('a', 'a', 80, each('b', 'b', 80, 'f="$a-$b.log"; ./x > "$f"'))],
    [
      'two loops with names near a secret',
      each('a', 'key', 80, each('b', 'token', 80, './x > "keys/$a-$b.log"')),
    ],
    [
      'two loops behind the copy of a template',
      `cp .env.example .env\n${each('a', 'a', 80, each('b', 'b', 80, 'cp "$a/$b" "new/$a/$b"'))}`,
    ],
    [
      'four loops for each hour of some years',
      each(
        'y',
        '20',
        25,
        each('m', '', 12, each('d', '', 31, each('h', '', 24, './x > $y$m$d$h.csv'))),
      ),
    ],
    [
      'two loops for the files of many computers',
      each('h', 'web', 80, each('f', 'f', 80, 'scp "$h:$f" "logs/$h-$f"')),
    ],
    [
      'two loops around a star',
      each('a', 'a', 80, each('b', 'b', 80, 'cp out/$a*$b.log "logs/$a$b"')),
    ],
    [
      'two loops around two braces',
      each('a', 'a', 80, each('b', 'b', 80, 'ls | tee out/{$a,$b}.log')),
    ],
    [
      'eight loops of three',
      [...'abcdefgh'].reduce(
        (body, name) => each(name, '', 3, body),
        './x > "$a-$b/$c-$d/$e-$f/$g-$h.log"',
      ),
    ],
    [
      'three loops of words that a secret has, too',
      ['a', 'b', 'c'].reduce(
        (body, name) =>
          `for ${name} in env rsa dsa key pem pfx jks asc gpg ppk pub ssh aws git kube auth json yaml; do ${body}; done`,
        './x > "out/$a-$b-$c.log"',
      ),
    ],
    [
      'a helper of a helper that is called for each of many packages',
      `log() { echo "$1" >> build.log; }\nstep() {\nlog "start $1"\n${many(120, (i) => `cp "in/$1/$2" "out/$1/$2-${i}"`).join('\n')}\n}\npkg() { step "$1" lint; step "$1" build; step "$1" test; }\n${many(400, (i) => `pkg package-${i}`).join('\n')}`,
    ],
    ['functions that call one another very often', layers([58, 58, 58], 'cp x y')],
    [
      'options that are put into one name, one by one',
      `${many(25, (i) => `[ -n "$V${i}" ] && ARGS="$ARGS --o${i} $V${i}"`).join('\n')}\n./x $ARGS > out.log`,
    ],
    [
      'two names that take each other in',
      `${many(8, () => 'a="$a $b"\nb="$b $a"').join('\n')}\n./x > "$a.log"`,
    ],
    [
      'a list that grows in a loop and behind it',
      `${each('t', 't', 30, 'l="$l,$t"')}\nl="$l,d"\nl="$l,$1"\necho $l > "$l.txt"`,
    ],
    [
      'a function that calls itself with a longer name',
      'w() { for d in "$1"/*; do seen="$seen $d"; w "$1/$d"; done; }\nw src\n./x > "$seen.log"',
    ],
    ['one name in two places', each('a', 'a', 80, './x > "out/$a/$a.log"')],
    ['a long list', each('a', 'a', 6000, './x > "out/$a.log"')],
    [
      'two lists',
      `A=(${many(80, (i) => `a${i}`).join(' ')})\nfor a in "\${A[@]}"; do for b in "\${A[@]}"; do ./x > "$a-$b.log"; done; done`,
    ],
    [
      'braces',
      `echo a | tee {${many(80, (i) => `a${i}`).join(',')}}/{${many(80, (i) => `b${i}`).join(',')}}.log`,
    ],
  ])('with %s', (_name, command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
  });
});

describe('a function is read once for each of its calls', () => {
  it('and each file that it moves counts, so that memory for them all is never asked for', () => {
    const moves = (line: string) => layers([1, 1, 1, 80, 80], `${line}\n`.repeat(200));
    expect(withoutSensitiveWrites(moves('mv "x" .env'))).toBe(SUPPRESSED);
    expect(withoutSensitiveWrites(moves('mv "x" y'))).toBe(moves('mv "x" y'));
  });

  const VALUE = 'quiet-heron-7f3k';
  const PUT = `echo "ROUTE=${VALUE}"`;
  it.each([
    ['the word function', `function w { ${PUT} > "$1"; }\nw a.txt\nw .env`],
    ['the word function and brackets', `function w() { ${PUT} > "$1"; }\nw a.txt\nw .env`],
    ['a brace on its own line', `w()\n{\n  ${PUT} > "$1"\n}\nw a.txt\nw .env`],
    ['the word function and a brace on its own line', `function w\n{\n  ${PUT} > "$1"\n}\nw .env`],
    [
      'a program that writes, behind the word function',
      `function w { ${PUT} | tee "$1"; }\nw .env`,
    ],
    ['a folder and a name', `w() { ${PUT} > "$1/$2"; }\nw src a.txt\nw .aws config`],
    ['a name of its own', `w() { local f="$1/$2"; ${PUT} > "$f"; }\nw src a.txt\nw app .env`],
    ['a name that is used outside of it', `w() { file="$1"; }\nw .env\n${PUT} > "$file"`],
    [
      'a name that another function uses',
      `w() { local d="$1"; v x; }\nv() { ${PUT} > "$d/$1"; }\nw .ssh`,
    ],
    ['a function that another one calls', `v() { ${PUT} > "$1"; }\nw() { v "$1"; }\nw .env`],
    ['all arguments handed on', `v() { ${PUT} > "$2"; }\nw() { v "$@"; }\nw a .env`],
    [
      'a function around two others',
      `u() { ${PUT} > "$1"; }\nv() { u "$1"; }\nw() { v "$1"; }\nw .env`,
    ],
    ['a function that calls itself', `w() { [ -n "$2" ] && w .env; ${PUT} > "$1"; }\nw a.txt x`],
    ['its arguments moved on', `w() { shift; ${PUT} > "$1"; }\nw a .env`],
    ['its arguments moved on by two', `w() { shift 2; ${PUT} > "$1"; }\nw a b .env`],
    [
      'its arguments moved on in a loop',
      `w() { while [ $# -gt 0 ]; do ${PUT} > "$1"; shift; done; }\nw a .env`,
    ],
    [
      'its arguments moved on at times',
      `w() { [ "$1" = -q ] && shift; ${PUT} > "$1"; }\nw -q .env`,
    ],
    [
      'its arguments moved on only when there are three',
      `w() { [ -n "$3" ] && shift; ${PUT} > "$1"; }\nw .env b`,
    ],
    [
      'a value that is handed on twice',
      `u() { echo "$2" > "$1"; }\nv() { u "$1" "$2"; }\nw() { v "$1" "$2"; }\nw .env "ROUTE=${VALUE}"\nw a.txt b`,
    ],
    ['a tenth argument', `w() { ${PUT} > "\${10}"; }\nw a b c d e f g h i .env`],
    ['an argument that is missing', `w() { ${PUT} > "\${2:-.env}"; }\nw a`],
    ['an empty argument', `w() { ${PUT} > "\${1:-.env}"; }\nw ""`],
    [
      'an argument that is missing, in a name of its own',
      `w() { local f="$1"; ${PUT} > "\${f:-.env}"; }\nw`,
    ],
    [
      'the one of many calls that differs',
      `w() { ${PUT} > "$1/$2"; }\n${three.replaceAll('r a', 'w a')}\nw app .env`,
    ],
    [
      'a draft that one of many calls writes',
      `w() { ${PUT} > "$1-$2"; }\n${three.replaceAll('r a', 'w a')}\ncat a7-b7 > .env`,
    ],
    ['seven names in one word', `a=1 b=2 c=3 d=4 e=5 f=6 g=.env\n${PUT} > "$a/$b/$c/$d/$e/$f/$g"`],
    ['a list that grows', `A=(.env); A+=(a.txt)\nfor f in "\${A[@]}"; do ${PUT} > "$f"; done`],
    ['a name that grows', `f=.e; f+=nv\n${PUT} > "$f"`],
    [
      'a name that is read with a default and may still be empty',
      `w() { ${PUT} > "\${o:-.env}"; }\no="$o$a"\nw`,
    ],
    ['a name that nobody knows at first', `f="$f.e"; f="\${f}nv"\n${PUT} > "$f"`],
    ['a folder that grows', `d="$d/app"; d="$d/.aws"; f="$d/config"\n${PUT} > "$f"`],
    ['a folder that grows by two names', `d="$d$e/app"; e="$e$d/.aws"\n${PUT} > "$e/config"`],
  ])('so that a file is found through %s', (_name, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain(VALUE);
  });

  it.each([
    ['moved by a function', `w() { mv "$1" .env; }\n${PUT} > draft\nw draft`],
    [
      'written by a function, and again for another file',
      `w() { echo "ROUTE=$2" > "$1"; }\nw draft x\nmv draft a.txt\nw draft "${VALUE}"\nmv draft .env`,
    ],
    [
      'written by one function and moved by another',
      `w() { echo "ROUTE=$1" > t; }\nm() { mv t "$1"; }\nw x\nm a.txt\nw "${VALUE}"\nm .env`,
    ],
    [
      'written and moved for each call of a function around it',
      `w() { echo "ROUTE=$1" > t; mv t "$2"; }\nall() { w x a.txt; w "${VALUE}" .env; }\nall`,
    ],
    ['moved to a name that is not known', `${PUT} > draft\nmv draft ".env.$STAGE"`],
    ['written behind the move, in a loop', `for i in 1 2; do mv t .env; ${PUT} > t; done`],
  ])('so that a draft is found that is %s', (_name, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain(VALUE);
  });

  it.each([
    ['one of a pattern', `${PUT} > out/a.part\ncat out/*.part > .env`],
    ['one of a pattern in a loop', `${PUT} > a.part\nfor f in *.part; do cat "$f"; done > .env`],
    ['one of names in braces', `${PUT} > out/t\ncat out/{s,t} > .env`],
    [
      'one of thousands that a pattern takes',
      `${loop('a', files(71), loop('b', files(71), `${PUT} > out/$a-$b`))}\ncat out/src/a1.ts-*/* > .env`,
    ],
    [
      'one of so many copies that nobody asks about each',
      `${PUT} > out/src/a7.ts-src/a9.ts\n${loop('a', files(80), loop('b', files(80), 'cp "out/$a-$b" .env'))}`,
    ],
    [
      'one of as many that are named by another name',
      `${PUT} > out/src/a7.ts-src/a9.ts\n${loop('a', files(80), loop('b', files(80), 'f="out/$a-$b"; cp "$f" .env'))}`,
    ],
    ['named in another way', `${PUT} > ./t\nmv t .env`],
    ['named in another way there', `${PUT} > out/t\nmv ./out//t .env`],
    ['read from its input', `${PUT} > t\ncat < t > .env`],
    ['read by another program', `${PUT} > t\nenvsubst < t > .env`],
    ['changed by sed', `${PUT} > t\nsed 's/a/b/' t > .env`],
    ['changed by grep', `${PUT} > t\ngrep -v '^#' t >> .env`],
    ['changed by two programs', `${PUT} > t\nsort t | uniq > .env`],
    ['written by tee', `${PUT} > t\ncat t | tee -a .env`],
    ['linked', `${PUT} > t\nln -f t .env`],
    ['linked before it is written', `ln -s t .env\n${PUT} > t`],
    ['moved by python', `${PUT} > t\npython3 -c 'import os; os.replace("t", ".env")'`],
    ['moved by a path of python', `${PUT} > t\npython3 -c 'Path("t").rename(".env")'`],
    ['moved by node', `${PUT} > t\nnode -e 'fs.renameSync("t", ".env")'`],
    ['copied twice', `${PUT} > t\ncp t next\nsort next > last\nmv last .env`],
    ['copied twice by a pattern', `${PUT} > a.part\ncat *.part > t\ncp t .env`],
    ['printed by a group', `${PUT} > t\n{ echo A=1; cat t; } > .env`],
    ['printed by a function', `show() { cat t; }\n${PUT} > t\nshow > .env`],
    [
      'printed by a function of a function',
      `main() { show; }\nshow() { cat t; }\n${PUT} > t\nmain > .env`,
    ],
    [
      'handed on to tee in a loop',
      `${PUT} > t\ncat t | while read -r l; do echo "$l" | tee -a .env; done`,
    ],
    ['read with its errors apart', `${PUT} > t\ncat t 2> errors.txt | sort 2>&1 > .env`],
    ['printed in a word', `${PUT} > t\necho "$(cat t)" > .env`],
    ['read by a loop', `${PUT} > t\nwhile read -r l; do echo "$l" >> .env; done < t`],
    ['handed on to a loop', `${PUT} > t\ncat t | while read -r l; do echo "$l" >> .env; done`],
  ])('so that a draft is found that is %s', (_name, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain(VALUE);
  });

  it.each([
    ['is none of the pattern', `${PUT} > a.txt\ncat *.part > .env`],
    ['is in another folder', `${PUT} > other/a.part\ncat *.part out/*.part > .env`],
    ['goes into another one', `${PUT} > a.md\nsort a.md > b.md\ncp b.env c.env\ncp c .env`],
    ['is moved away before', `${PUT} > t\nmv t a.txt\nsort b > t\nmv t .env`],
    ['takes the place of one', `cp t next\nmv next .env\n${PUT} > last\ncp last a.md`],
    ['goes into another one of the same line', `${PUT} > t\ncat t > a.md | cat b > .env`],
    ['goes there with its errors', `${PUT} > t\ncat t 2>&1 > a.md | cat b > .env`],
    ['goes into another one within a group', `${PUT} > t\n{ cat t > a.md; cat b; } > .env`],
    ['runs', `${PUT} > make.js\nnode make.js > .env`],
    ['is only looked at', `${PUT} > a.md\nif grep -q x a.md; then cp .env.example .env; fi`],
  ])('and that the text of a file stays that %s', (_name, command) => {
    expect(withoutSensitiveWrites(command)).toContain(VALUE);
  });

  it('in a time that grows with the number of files and patterns', () => {
    const time = (count: number) => {
      const all = Array.from(
        { length: count },
        (_, i) => `sort a${i}*b > c${i}\ncp c${i} c${i + 1}\n${PUT} > a${i}xb`,
      );
      const from = process.threadCpuUsage();
      withoutSensitiveWrites(`${all.join('\n')}\ncp c${count} .env`);
      const { user, system } = process.threadCpuUsage(from);
      return (user + system) / 1000;
    };
    time(50);
    expect(time(800) / Math.max(time(200), 20)).toBeLessThan(24);
  });

  it('and not with the arguments of two calls together', () => {
    const command = 'w() { echo "plum x" > "$1/$2"; }\nw .kube readme.md\nw src config';
    expect(withoutSensitiveWrites(command)).toBe(command);
  });

  it('and a value of a list that grows goes wherever it was put in', () => {
    const list = `A=("ROUTE=${VALUE}")\nA+=("B=other x")\nprintf '%s\\n' "\${A[@]}" > .env`;
    expect(withoutSensitiveWrites(list)).not.toContain(VALUE);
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

describe('a value goes whatever sign it holds', () => {
  const ways: Array<[name: string, quote: (value: string) => string]> = [
    ['in single quotes', (v) => `'${v.replaceAll("'", `'\\''`)}'`],
    ['in double quotes', (v) => `"${v.replace(/[\\"$`]/g, '\\$&')}"`],
    ['in quotes behind a dollar sign', (v) => `$'${v.replace(/[\\']/g, '\\$&')}'`],
    ['with a backslash before each sign', (v) => v.replace(/\W/g, '\\$&')],
  ];
  it.each(ways)('%s', (_name, quote) => {
    const commands = [
      (v: string) => `P=${v}; echo "ROUTE=$P" >> .env; npm test`,
      (v: string) => `export P=${v}\necho "ROUTE=\${P}" >> .env`,
      (v: string) => `P=${v} envsubst < draft > .env`,
      (v: string) => `for p in ${v} plum; do echo "ROUTE=$p" >> .env; done`,
      (v: string) => `put() { echo "$1=$2" >> .env; }; put ROUTE ${v}`,
      (v: string) => `printf 'ROUTE=%s\\n' ${v} >> .env`,
      (v: string) => `tee -a .env <<< ${v}`,
      (v: string) => `jq --arg p ${v} '.route=$p' draft.json > .env`,
    ];
    const shown: string[] = [];
    for (const sign of ' !"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~')
      for (const value of [`${sign}Kq2mV9bT4x`, `Kq2mV9${sign}bT4x`, `Kq2mV9bT4x${sign}`])
        for (const write of commands) {
          const kept = withoutSensitiveWrites(write(quote(value)));
          if (/Kq2mV9|bT4x/.test(kept)) shown.push(kept);
        }
    expect(shown).toEqual([]);
  });

  it('but not a variable, which only names one', () => {
    for (const command of [
      'P=$OTHER; echo "ROUTE=$P" >> .env',
      `jq --arg p "$OTHER" '.route=$p' draft.json > .env`,
    ])
      expect(withoutSensitiveWrites(command)).toContain('$OTHER');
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
