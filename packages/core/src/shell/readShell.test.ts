import { describe, expect, it } from 'vitest';
import { everyForm, makeCommands } from '../testing/shell/shellCommands.ts';
import {
  CLOSE,
  COMMA,
  END,
  LOST,
  type Node,
  nodesOf,
  OPEN,
  plain,
  readShell,
  type Script,
  SET,
  STAR,
  stepsOf,
  TEMPORARY,
  VAR,
} from './readShell.ts';

/** A word as one reads it: `$name` for a variable, `?` for a value that is not known. */
const readable = (text: string) =>
  plain(text).replaceAll(VAR, '$').replaceAll(END, '').replaceAll(LOST, '?');

/** A tree on one line. What runs inside of the words of a step stands before it, in `$( )`. */
function shown({ items }: Script): string {
  const parts = ({ parts: all }: Node) => all.map(shown).join(' | ');
  const body = (node: Node) => {
    const words = node.words.map(({ text }) => readable(text)).join(' ');
    if (node.kind === 'step') return words;
    if (node.kind === 'pipe') return parts(node);
    if (node.kind === 'group') return `{ ${parts(node)} }`;
    if (node.kind === 'shell') return `( ${parts(node)} )`;
    return `${node.kind}${words && ` ${words}`} [ ${parts(node)} ]`;
  };
  const whole = (node: Node) =>
    [
      ...node.inside.map((script) => `$( ${shown(script)} )`),
      ...(node.not ? ['!'] : []),
      body(node),
      ...node.outputs.map(({ text }) => `> ${readable(text)}`),
    ].join(' ');
  return items.map(({ node, joint }) => `${whole(node)}${joint && ` ${joint}`}`).join(' ');
}

const tree = (command: string) => {
  const { damaged, items } = readShell(command);
  return `${damaged ? 'damaged: ' : ''}${shown({ items })}`;
};

const variable = (name: string) => `${VAR}${name}${END}`;

// biome-ignore-start lint/suspicious/noTemplateCurlyInString: a variable of the shell is the subject.
describe('the words of a step', () => {
  it.each([
    ['echo a  b', ['echo', 'a', 'b']],
    [`echo "a b" 'c "d' e\\ f g"h"'i'`, ['echo', 'a b', 'c "d', 'e f', 'ghi']],
    ['echo "a \\"b\\" \\n"', ['echo', 'a "b" \\n']],
    ["echo $'it\\'s'", ['echo', "it\\'s"]],
    ['echo a\\\n  b "c\\\nd"', ['echo', 'a', 'b', 'cd']],
    ['echo a#b # c', ['echo', 'a#b']],
    ["ls *.ts '*.ts' a[12]", ['ls', `${STAR}.ts`, '*.ts', `a${SET}12]`]],
    ['cp a.{js,ts} "{b,c}"', ['cp', `a.${OPEN}js${COMMA}ts${CLOSE}`, '{b,c}']],
    ['A=1 B= npm test', ['A=1', 'B=', 'npm', 'test']],
    ['echo $a "${b}c" $?', ['echo', variable('a'), `${variable('b')}c`, variable('?')]],
    // Bash counts the parts of a pipe from 0, and zsh from 1.
    ['echo ${PIPESTATUS[0]}', ['echo', variable('PIPESTATUS 1')]],
    [
      'echo $pipestatus[1] ${pipestatus[2]}',
      ['echo', variable('pipestatus 1'), variable('pipestatus 2')],
    ],
    ['echo ${a:-b} $((1 + 2)) $(date) `date`', ['echo', LOST, LOST, LOST, LOST]],
    // It is the folder of the session or one above it, and nobody knows which.
    ['cd $(git rev-parse --show-toplevel)/a', ['cd', `${LOST}/a`]],
    ['cp a $(mktemp -d)/b', ['cp', 'a', `${TEMPORARY}/b`]],
    ['list=(a "b c") c=()', [`list=${LOST}`, `c=${LOST}`]],
    ['echo $ a$', ['echo', '$', 'a$']],
  ])('%s', (command, words) => {
    const [{ node } = {}] = readShell(command).items;
    expect(node?.words.map(({ text }) => text)).toEqual(words);
    expect(readShell(command).damaged).toBe(false);
  });

  it('keeps a mark out of the words that a command could bring itself', () => {
    const [{ node } = {}] = readShell(`echo ${VAR}HOME x${LOST}`).items;
    expect(node?.words.map(({ text }) => text)).toEqual(['echo', '_HOME', 'x_']);
  });
});

// biome-ignore-end lint/suspicious/noTemplateCurlyInString: a variable of the shell is the subject.

describe('the tree of a command', () => {
  it.each([
    ['a && b || c; d\ne', 'a && b || c ; d ; e'],
    ['a | b |& c && d', 'a | b | c && d'],
    ['a |\n  b &&\n\n  c', 'a | b && c'],
    ['! a | b; ! ! c', '! a | b ; c'],
    ['time -p a; coproc b', 'a ; b'],
    ['a & b & wait', 'a & b & wait'],
    // Both of them go on behind the shell.
    ['a && b & c', '( a && b ) & c'],
    ['a; b && c & d', 'a ; ( b && c ) & d'],
    ['(a; b) && { c; d; }', '( a ; b ) && { c ; d ; }'],
    ['((a; b); c)', '( ( a ; b ) ; c )'],
    ['if a; then b; elif c; then d; else e; fi && f', 'if [ a ; | b ; | c ; | d ; | e ; ] && f'],
    ['while a; do b; done', 'while [ a ; | b ; ]'],
    ['until a\ndo\nb\ndone', 'until [ a ; | b ; ]'],
    ['for i in 1 2; do a $i; done | b', 'for i in 1 2 [ a $i ; ] | b'],
    ['for ((i = 0; i < 3; i++)); do a; done', 'for [ a ; ]'],
    ['for i in a; { b; }', 'for i in a [ b ; ]'],
    ['case $1 in\na|b) c ;;\n(*) d\nesac; e', 'case $1 a b * [ c ; | d ; ] ; e'],
    ['run() { a; }; run', 'function run [ { a ; } ] ; run'],
    ['function run { a; }\nrun', 'function run [ { a ; } ] ; run'],
    ['run () (a)\nrun', 'function run [ ( a ) ] ; run'],
    ['if iffy; then done-ish; fi', 'if [ iffy ; | done-ish ; ]'],
    ['echo done; echo if then', 'echo done ; echo if then'],
    // What compares is one step, and neither a file, a pipe nor a shell.
    ['[[ a > b && c =~ ^(d|e)$ ]] && f', '[[ a b c =~ ^?$ && f'],
    ['(( 3 > 2 )) && a', 'test && a'],
    // What runs in the words of a step.
    ['echo "$(a | b)" `c`', '$( a | b ) $( c ) echo ? ?'],
    ['a "$(b "$(c)")"', '$( $( c ) b ? ) a ?'],
    ['a `b \\`c\\``', '$( $( c ) b ? ) a ?'],
    ['diff <(a) <(b)', '$( a ) $( b ) diff'],
    ['a > >(tee b)', '$( tee b ) a'],
    ['if (( $(a | b) == 0 )); then c; fi', 'if [ $( a | b ) test ; | c ; ]'],
    ['[[ $(a) == b ]]', '$( a ) [[ ? == b'],
    ['x=($(a) b)', '$( a ) x=?'],
    // Text is no step.
    ["echo 'a; b' # c; d", 'echo a; b'],
    ["cat > a <<'E'\nb; $(c)\nE\nd", 'cat > a ; d'],
    ['cat <<E\n$(a) `b`\nE\nd', '$( a ) $( b ) cat ; d'],
    ["x=\"$(cat <<'E'\nit's `a`\nE\n)\" b", '$( cat ; ) x=? b'],
  ])('%s', (command, expected) => {
    expect(tree(command)).toBe(expected);
  });
});

describe('where the words and the complaints of a step go', () => {
  const streams = (command: string) => {
    const [{ node } = {}] = readShell(command).items;
    const { noWords, noErrors, joined, beside, outputs = [], input } = node ?? {};
    return [
      noWords && 'no words',
      noErrors && 'no errors',
      joined && 'joined',
      beside && 'beside',
      ...outputs.map(({ text, adds, isForErrors }) =>
        [text, adds && 'adds', isForErrors && 'for errors'].filter(Boolean).join(' '),
      ),
      input && `reads ${input.text}`,
    ].filter(Boolean);
  };

  it.each([
    ['a > b', ['no words', 'b']],
    ['a 1>>b', ['no words', 'b adds']],
    ['a >| b', ['no words', 'b']],
    ['a 2> b', ['no errors', 'b for errors']],
    ['a 2>>b >c', ['no words', 'no errors', 'b adds for errors', 'c']],
    ['a &> b', ['no words', 'no errors', 'b']],
    ['a &>> b', ['no words', 'no errors', 'b adds']],
    ['a >& b', ['no words', 'no errors', 'b']],
    ['a > b 2>&1', ['no words', 'no errors', 'b']],
    // The complaints go where the words went before.
    ['a 2>&1 > b', ['no words', 'joined', 'b']],
    ['a 2>&1', ['joined']],
    ['a > /dev/stderr', ['/dev/stderr']],
    ['a >&2', ['beside']],
    ['a 1>&2', ['beside']],
    // Where the third stream goes, another step said.
    ['a >&3', []],
    ['a 2>&3', []],
    ['a "> x >&2"', []],
    // A stream that is closed takes nothing.
    ['a 2>&-', ['no errors']],
    ['a >&-', ['no words']],
    ['a < b', ['reads b']],
    ['a <b >c', ['no words', 'c', 'reads b']],
    ['while read i; do a; done < b', ['reads b']],
    ['a <&3', []],
    ['{ a; } > b', ['no words', 'b']],
    ['for i in 1; do a; done 2> b', ['no errors', 'b for errors']],
    ['a 3> b', ['b']],
  ])('%s', (command, expected) => {
    expect(streams(command)).toEqual(expected);
  });
});

describe('a here-document', () => {
  it.each([
    ["cat <<'E'\na\n b\nE\n", ['a\n b\n']],
    ['cat <<-E\n\ta\n\tE\n', ['\ta\n']],
    // Only `<<-` lets a tab stand before the last word.
    ['cat <<E\na\n\tE\nE\n', ['a\n\tE\n']],
    ['cat <<A <<"B C"\na\nA\nb\nB C\n', ['a\n', 'b\n']],
    ['cat <<E\r\na\r\nE\r\n', ['a\r\n']],
    ['a <<E | b\nc\nE\n', ['c\n']],
    ['cat <<< "a b"', ['a b']],
  ])('%j', (command, texts) => {
    const reading = readShell(command);
    const found = [...nodesOf(reading)].flatMap(({ documents }) => documents);
    expect(found.map(({ text }) => text)).toEqual(texts);
    expect(reading.damaged).toBe(false);
  });

  it('is filled by the shell unless its last word stands in quotes', () => {
    const [cat] = stepsOf(readShell(`cat <<A <<'B' <<\\C\n$a\nA\n$b\nB\n$c\nC\n`));
    expect(cat?.documents.map(({ isFilled }) => isFilled)).toEqual([true, undefined, undefined]);
  });
});

describe('what cannot be read', () => {
  it.each([
    'echo "a',
    "echo 'a",
    'echo `a',
    'echo $(a',
    'echo `a "`',
    'cat <<E\na',
    'cat <<E',
    'a &&',
    '&& a',
    'a | ',
    'a )',
    'done',
    'if a; then b',
    'for i in 1; echo a; done',
    'case a in b',
    'case a b) c;; esac',
    'run()',
    'echo a()',
    'timeout 60 (a)',
    '{ a; } b',
    '[[ a',
    `${'( '.repeat(30)}a${' )'.repeat(30)}`,
  ])('is damaged: %s', (command) => {
    expect(readShell(command).damaged).toBe(true);
  });

  it('gives the steps that it can read', () => {
    expect(tree('nohup (npx eslint .) > a; npm test')).toBe(
      'damaged: nohup ( npx eslint . ) > a ; npm test',
    );
    // A loop that only zsh knows.
    expect(tree('for f (*.ts) npm test $f; ls')).toBe(
      'damaged: for f [ ( *.ts ) npm test $f ; ls ]',
    );
  });
});

describe('the place of a word', () => {
  it('is where it stands in the command, also inside of brackets and documents', () => {
    const commands = [...everyForm(), ...makeCommands(7, 2000)];
    const words = commands.flatMap((command) =>
      [...nodesOf(readShell(command))].flatMap((node) =>
        [...node.words, ...node.outputs].map((word) => ({ command, ...word })),
      ),
    );
    expect(words.length).toBeGreaterThan(commands.length * 3);
    expect(words.filter(({ command, raw, place }) => !command.startsWith(raw, place))).toEqual([]);
  });

  it('counts from where a text begins that stands inside of another', () => {
    const [step] = stepsOf(readShell('npm test', 40));
    expect(step?.words.map(({ place }) => place)).toEqual([40, 44]);
  });
});

/** Texts that a reader could go through again and again, or too deep. */
const HARD = [
  '; ',
  'a & ',
  'a && b & ',
  'a && ',
  'a | ',
  'a ',
  '> a ',
  '"a" ',
  '$a',
  '"$(a) ',
  '`a ',
  "$'\\'",
  '${',
  'case a in b) ',
  'a) b ;; ',
  '[[ a ',
  '((1)) ',
  '<<A ',
  'cat <<A\nb\nA\n',
  '#a\n',
  '! ',
  '\\\n',
  'x=(a ',
];
const DEEP = [
  '( ',
  '{ ',
  '$(',
  '$((',
  '"$(',
  '<(a ',
  'if a; then ',
  'for i in a; do ',
  'a() ',
  'x=(',
  'b(',
  'function a ',
];

const long = (unit: string, length: number) =>
  unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

/** Processor time for one round over all of these texts. */
function timeFor(texts: string[]): number {
  const from = process.cpuUsage();
  for (const text of texts) readShell(text);
  const { user, system } = process.cpuUsage(from);
  return user + system;
}

describe('a very long command', () => {
  it('takes less than three times as long when it is twice as long', () => {
    const [short, twice] = [10_000, 20_000].map((length) => HARD.map((unit) => long(unit, length)));
    // Both of a pair run one right after the other, and the middle pair counts. Whatever else the
    // computer does then slows both of them, or only a pair at the edge.
    timeFor(short ?? []);
    timeFor(twice ?? []);
    const pairs = Array.from({ length: 7 }, () => timeFor(twice ?? []) / timeFor(short ?? []));
    expect(pairs.sort((a, b) => a - b)[3]).toBeLessThan(3.0);
  });

  it.each(DEEP)('never goes too deep: %s', (unit) => {
    expect(readShell(long(unit, 40_000)).damaged).toBe(true);
  });
});
