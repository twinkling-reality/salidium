import { numbers } from './madeUpCommands.ts';

/*
 * Scripts in Python and JavaScript that change four files, one of which is a sensitive one. Each
 * knows by itself which text goes into that one, and which texts go into the others or are printed.
 */

export interface WriteInScript {
  command: string;
  /** Stands in all that goes into the sensitive file, and nowhere else. */
  value: string;
  /** What goes into other files, or is printed. */
  others: string[];
}

/** Lines that write a text into a file. `a`, `b` are names that other lines of the script use too. */
type Way = (file: string, text: string, names: { a: string; b: string; own: string }) => string;

const PYTHON: Way[] = [
  (f, t) => `open('${f}', 'a').write('${t}')`,
  (f, t) => `with open('${f}', 'a') as out:\n    out.write('${t}')`,
  (f, t, { a, b }) =>
    `${a} = '${f}'\n${b} = open(${a}).read()\n${b} = ${b}.replace('a b', '${t}')\nopen(${a}, 'w').write(${b})`,
  (f, t, { a, b }) =>
    `${a} = Path('${f}')\n${b} = ${a}.read_text()\n${b} += '${t}\\n'\n${a}.write_text(${b})`,
  (f, t, { a }) => `${a} = Path('${f}')\n${a}.write_text(${a}.read_text() + '${t}')`,
  (f, t, { a, b }) =>
    `${a} = '${f}'\nwith open(${a}) as f:\n    ${b} = f.read()\nif 'a b' not in ${b}:\n    ${b} = ${b} + '${t}'\nwith open(${a}, 'w') as f:\n    f.write(${b})`,
  (f, t, { b }) => `${b} = """\na b\n${t}\n"""\nPath('${f}').write_text(${b})`,
  (f, t) =>
    `lines = open('${f}').read().splitlines()\nlines.append('${t}')\nopen('${f}', 'w').write('\\n'.join(lines))`,
  (f, t) => `edit('${f}', '${t}')`,
  (f, t) => `edit('${f}', text='${t}')`,
  (f, t) =>
    `data = {'a b': '${t}'}\nwith open('${f}', 'w') as f:\n    json.dump(data, f, indent=2)`,
  (f, t) => `for name in ['${f}']:\n    open(name, 'a').write('${t}')`,
  (f, t) => `for name, words in {'${f}': '${t}'}.items():\n    Path(name).write_text(words)`,
  (f, t, { a, b }) =>
    `${a} = os.path.join(ROOT, '${f}')\n${b} = '${t}'\nif os.path.exists(${a}):\n    ${b} = open(${a}).read() + ${b}\nopen(${a}, 'w').write(${b})`,
  (f, t, { b }) =>
    `if DEBUG:\n    ${b} = '${t}'\nelse:\n    ${b} = 'a b'\nopen('${f}', 'w').write(${b})`,
  (f, t, { own }) => `def ${own}():\n    return '${t}'\nopen('${f}', 'w').write(${own}())`,
  (f, t, { b }) =>
    `${b} = ''\nfor word in ['${t}', 'a b']:\n    ${b} += word\nopen('${f}', 'w').write(${b})`,
  (f, t, { b }) =>
    `${b} = re.sub(r'a = .*', '${t}', open('${f}').read())\nopen('${f}', 'w').write(${b})`,
  (f, t) =>
    `rows = [word.strip() for word in ['${t}', 'a b']]\nopen('${f}', 'w').write('\\n'.join(rows))`,
  (f, t) => `print('${t}', file=open('${f}', 'a'))`,
  (f, t, { b }) =>
    `old = 'a b'; new = '${t}'\n${b} = open('${f}').read()\nassert old in ${b}, 'not there'\nopen('${f}', 'w').write(${b}.replace(old, new))`,
  (f, t) => `write('${f}', '${t}')`,
  (f, t) => `replace('${f}', 'a b', '${t}')`,
  (f, t) => `rows = []\nput(rows, '${t}')\nopen('${f}', 'w').write('\\n'.join(rows))`,
  (f, t) =>
    `data = json.load(open('${f}'))\npart = data['part']\npart['a b'] = '${t}'\nprint(part['c'])\njson.dump(data, open('${f}', 'w'))`,
  (f, t) =>
    `data = json.load(open('${f}'))\nfor one in data['parts']:\n    if one['a'] == 'b':\n        one['c'] = '${t}'\njson.dump(data, open('${f}', 'w'))`,
];

const JAVASCRIPT: Way[] = [
  (f, t) => `fs.writeFileSync('${f}', '${t}');`,
  (f, t) => `fs.appendFileSync(path.join(root, '${f}'), '${t}\\n');`,
  (f, t, { a, b }) =>
    `${a} = '${f}'; ${b} = fs.readFileSync(${a}, 'utf8'); ${b} = ${b}.replace('a b', '${t}'); fs.writeFileSync(${a}, ${b});`,
  (f, t, { a, b }) =>
    `${a} = '${f}';\n${b} = fs.readFileSync(${a}, 'utf8');\n${b} += '${t}';\nfs.writeFileSync(${a}, ${b});`,
  (f, t) => `{ const p = '${f}'; const s = \`a b\n${t}\n\`; fs.writeFileSync(p, s); }`,
  (f, t) => `edit('${f}', '${t}');`,
  (f, t) => `change('${f}', (words) => words + '${t}');`,
  (f, t) =>
    `for (const [name, words] of Object.entries({ '${f}': '${t}' })) fs.writeFileSync(name, words);`,
  (f, t) => `['${f}'].forEach((name) => { fs.writeFileSync(name, '${t}'); });`,
  (f, t, { b }) =>
    `if (debug) { ${b} = '${t}'; } else { ${b} = 'a b'; }\nfs.writeFileSync('${f}', ${b});`,
  (f, t, { b }) => `${b} = debug ? '${t}' : 'a b';\nfs.writeFileSync('${f}', ${b});`,
  (f, t) =>
    `data = JSON.parse(fs.readFileSync('${f}', 'utf8'));\ndata.words = '${t}';\nfs.writeFileSync('${f}', JSON.stringify(data, null, 2) + '\\n');`,
  (f, t) =>
    `lines = fs.readFileSync('${f}', 'utf8').split('\\n');\nlines.push('${t}');\nfs.writeFileSync('${f}', lines.join('\\n'));`,
  (f, t, { b }) =>
    `${b} = '';\nfor (const word of ['${t}', 'a b']) ${b} += word;\nfs.writeFileSync('${f}', ${b});`,
  (f, t) => `out = fs.createWriteStream('${f}'); out.write('${t}'); out.end();`,
  (f, t, { own }) => `const ${own} = () => '${t}';\nfs.writeFileSync('${f}', ${own}());`,
  (f, t, { own }) =>
    `function ${own}(a) { return a + '${t}'; }\nfs.writeFileSync('${f}', ${own}('a b'));`,
  (f, t, { b }) =>
    `${b} = '${t}';\nif (!fs.existsSync('${f}')) {\n  ${b} = 'a b' + ${b};\n}\nfs.writeFileSync('${f}', ${b});`,
  (f, t) => `replace('${f}', 'a b', '${t}');`,
  (f, t, { own }) =>
    `function ${own}() {\n  const all = fs.readFileSync('${f}', 'utf8').split('\\n').map((one) => {\n    if (one === 'a b') return '${t}';\n    return one;\n  });\n  fs.writeFileSync('${f}', all.join('\\n'));\n}\n${own}();`,
  (f, t) =>
    `[['${f}', '${t}']].forEach(async ([name, words]) => { await fs.promises.writeFile(name, words); });`,
  (f, t) =>
    `data = JSON.parse(fs.readFileSync('${f}', 'utf8'));\nObject.assign(data, { words: '${t}' });\nfs.writeFileSync('${f}', JSON.stringify(data));`,
];

const setIn = (lines: string): string => lines.replaceAll(/^/gm, '    ');
const AROUND_PYTHON: Array<(lines: string, own: string) => string> = [
  (lines) => `if ready:\n${setIn(lines)}`,
  (lines) => `for app in ['web', 'api']:\n${setIn(lines)}`,
  (lines) => `try:\n${setIn(lines)}\nexcept OSError:\n    pass`,
  (lines, own) => `def in_${own}():\n${setIn(lines)}\nin_${own}()`,
];
const AROUND_JAVASCRIPT: typeof AROUND_PYTHON = [
  (lines) => `if (ready) {\n${lines}\n}`,
  (lines) => `for (const app of apps) {\n${lines}\n}`,
  (lines) => `try { ${lines} } catch {}`,
  (lines) => `(async () => {\n${lines}\n})();`,
];

const PYTHON_HEAD = `import json, os, re
from pathlib import Path
ROOT = os.getcwd()
def edit(name, text):
    before = open(name).read()
    open(name, 'w').write(before + text)
def write(path, words):
    with open(path, 'w') as f:
        f.write(words)
def replace(path, old, new):
    words = open(path).read()
    open(path, 'w').write(words.replace(old, new))
def put(rows, word):
    rows.append(word + ';')
`;
const JAVASCRIPT_HEAD = `const fs = require('fs'); const path = require('path'); const root = process.cwd();
let p, s, name, text, data, lines, out;
const edit = (name, text) => fs.writeFileSync(name, fs.readFileSync(name, 'utf8') + text);
function replace(file, a, b) { fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(a, b)); }
function change(name, how) { fs.writeFileSync(name, how(fs.readFileSync(name, 'utf8'))); }
`;

export function oneWriteInScript(seed: number): WriteInScript {
  const next = numbers(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] as T;
  const isPython = next() < 0.5;
  const others: string[] = [];
  const place = Math.floor(next() * 4);
  const parts = [0, 1, 2, 3].map((nth) => {
    const text = nth === place ? 'ROUTE=mango tango' : `plum text ${nth}x`;
    if (nth !== place) others.push(text);
    const file =
      nth === place
        ? pick(['.env', '.env.local', 'apps/web/.env'])
        : pick(['src/config.ts', 'README.md', 'app/main.py', 'package.json']);
    const [a, b] = pick([
      ['p', 's'],
      ['name', 'text'],
    ] as const);
    const own = `step_${nth}`;
    const lines = pick(isPython ? PYTHON : JAVASCRIPT)(file, text, { a, b, own });
    if (next() < 0.5) return lines;
    return pick(isPython ? AROUND_PYTHON : AROUND_JAVASCRIPT)(lines, own);
  });
  if (next() < 0.4) {
    others.push('plum text printed');
    parts.push(isPython ? "print('plum text printed')" : "console.log('plum text printed');");
  }
  const [run, head] = isPython ? ['python3 -', PYTHON_HEAD] : ['node', JAVASCRIPT_HEAD];
  const command = `${run} <<'END'\n${head}${parts.join('\n')}\nEND`;
  return { command, value: 'mango', others };
}
