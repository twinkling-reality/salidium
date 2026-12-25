import { describe, expect, it } from 'vitest';
import { type ScriptLanguage, scriptTexts } from './scriptWrites.ts';

const looked = (script: string, language: ScriptLanguage) =>
  scriptTexts(script, language, { isSensitive: (name) => /\.env$/.test(name), prints: false })
    .texts.filter((one) => /(?:^|\/)\.env$/.test(one.text))
    .every((one) => one.use() === 'named');

describe('a name in a script is only looked at', () => {
  it.each([
    'SKIP = {".env", "dist"}\nif p.name in SKIP:\n    continue',
    'SKIP: set[str] = {".env", "dist"}\nfiles = [f for f in files if f not in SKIP]',
    'SKIP = set([".env"])\nif any(part in SKIP for part in p.parts): continue',
    'if p.name == ".env": continue',
    'if ".env" != p.name: p.touch()',
    'if p.name in (".env", "dist"): continue',
    'p = Path("a") / ".env"\ns = p.read_text()',
    'p = os.path.join(root, ".env")\nwith open(p) as f:\n    s = f.read()',
    'p = os.path.join(root, ".env")\nwith open(p, encoding="utf8") as f:\n    s = f.read()',
    'for p in [".env", "a.txt"]:\n    print(open(p).read())',
    'for p in [".env", "a.txt"]:\n    if not os.path.exists(p):\n        print(f"{p} is not there")',
    'text = open(".gitignore").read()\nfor line in [".env", "dist"]:\n    if line not in text:\n        text += line + "\\n"\nopen(".gitignore", "w").write(text)',
    'lines = []\nlines.append(".env")\nopen(".gitignore", "w").write("\\n".join(lines))',
    'shutil.copytree("a", "b", ignore=shutil.ignore_patterns(".env", "dist"))',
    'load_dotenv(dotenv_path=".env")',
  ])('in Python: %j', (script) => {
    expect(looked(script, 'python')).toBe(true);
  });

  it.each([
    "const skip = new Set(['.env', 'dist']); if (skip.has(f)) return;",
    "const skip = ['.env', 'dist']; const files = all.filter((f) => !skip.includes(f));",
    "if (['.env', 'dist'].includes(f)) return;",
    "if (f === '.env') return;",
    "switch (f) { case '.env': break; }",
    "for (const f of ['.env', 'a.txt']) if (fs.existsSync(f)) console.log(f);",
    "['.env', 'a.txt'].forEach((f) => console.log(fs.readFileSync(f, 'utf8')));",
    "const p = path.join(root, '.env'); const text = fs.readFileSync(p, 'utf8');",
    "require('dotenv').config({ path: '.env' }); fs.writeFileSync('a.txt', 'b');",
    "fs.writeFileSync('.dockerignore', ['dist', '.env'].join('\\n'));",
  ])('in JavaScript: %j', (script) => {
    expect(looked(script, 'javascript')).toBe(true);
  });
});

describe('a name in a script can be that of a file that is written', () => {
  it.each([
    'for p in [".env", "a.txt"]:\n    open(p, "w").write("A=1")',
    'files = [".env", "a.txt"]\nfor p in sorted(files):\n    Path(p).write_text("A=1")',
    'files = {".env": "A=1"}\nfor name, text in files.items():\n    open(name, "w").write(text)',
    'for d in ["a"]:\n    p = Path(d) / ".env"\n    p.write_text(p.read_text() + "A=1")',
    'p = ".env"\nq = p\nwith open(q, "a") as f:\n    f.write("A=1")',
    'p = ".env"\nif os.path.exists(p):\n    open(p, mode).write("A=1")',
    'p = ".env"\nopen(f"{root}/{p}", "w").write("A=1")',
    '[put(p, "A=1") for p in [".env"]]',
    'def put(p=".env"):\n    open(p, "w").write("A=1")',
    'open("a.txt", "w").write("A=1")\nos.replace("a.txt", ".env")',
    'open("a.txt", "w").write("A=1")\nsubprocess.run(["cp", "a.txt", ".env"])',
    'self.path = ".env"\nopen(self.path, "w").write("A=1")',
    'names = []\nnames.append(".env")\nfor p in names:\n    open(p, "w").write("A=1")',
  ])('in Python: %j', (script) => {
    expect(looked(script, 'python')).toBe(false);
  });

  it.each([
    "for (const f of ['.env', 'a.txt']) fs.writeFileSync(f, 'A=1');",
    "['.env', 'a.txt'].forEach((f) => fs.writeFileSync(f, 'A=1'));",
    "const files = { '.env': 'A=1' }; for (const [name, text] of Object.entries(files)) fs.writeFileSync(name, text);",
    "const p = path.join(root, '.env'); fs.appendFileSync(p, 'A=1');",
    "const p = '.env'; if (!fs.existsSync(p)) fs.writeFileSync(`${root}/${p}`, 'A=1');",
    "Bun.write('.env', 'A=1');",
    "fs.createWriteStream('.env').write('A=1');",
    "const f = fs.openSync('.env', 'w'); fs.writeSync(f, 'A=1');",
    "module.exports = { path: '.env' };",
    "const put = (p = '.env') => fs.writeFileSync(p, 'A=1');",
  ])('in JavaScript: %j', (script) => {
    expect(looked(script, 'javascript')).toBe(false);
  });
});

describe('a file that nobody knows can be the one whose name is looked for', () => {
  const useOf = (script: string, language: ScriptLanguage) =>
    scriptTexts(script, language, { isSensitive: (name) => /\.env$/.test(name), prints: false })
      .texts.filter((one) => one.text === '.env')
      .map((one) => one.use());

  it.each([
    ['if p.name == ".env":\n    p.write_text(s)', 'compared'],
    ['if f in {".env", "a.txt"}:\n    open(f, "w")', 'compared'],
    ['if p.name != ".env":\n    continue\np.write_text(s)', 'compared'],
    ['found = [p for p in all if p.name == ".env"]', 'compared'],
    ['if p.name == ".env":\n    continue\np.write_text(s)', 'named'],
    ['if p.name != ".env":\n    p.write_text(s)', 'named'],
    ['if f.endswith(".env"):\n    continue', 'named'],
  ])('in Python: %j is %s', (script, use) => {
    expect(useOf(script, 'python')).toEqual([use]);
  });

  it.each([
    ["for (const f of all) if (f === '.env') fs.writeFileSync(f, s);", 'compared'],
    ["const found = all.filter((f) => f.endsWith('.env'));", 'compared'],
    ["switch (f) { case '.env': fs.writeFileSync(f, s); }", 'compared'],
    ["for (const f of all) { if (f === '.env') continue; fs.writeFileSync(f, s); }", 'named'],
    ["const others = all.filter((f) => f !== '.env');", 'named'],
  ])('in JavaScript: %j is %s', (script, use) => {
    expect(useOf(script, 'javascript')).toEqual([use]);
  });
});
