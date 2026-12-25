import { describe, expect, it } from 'vitest';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

const python = (script: string) => `python3 - <<'END'\n${script}\nEND`;
const node = (script: string) => `node - <<'END'\nconst fs = require('fs');\n${script}\nEND`;

/** Ways of a value through a script into `.env` that look as if it went elsewhere. */
describe('what goes into the sensitive file goes', () => {
  it.each([
    [
      'through a function with the name of a method',
      'def write(path, text):\n    with open(path, "w") as f:\n        f.write(text)\nwrite(".env", "A=mango12345")',
    ],
    [
      'through one that is called append',
      'def append(path, text):\n    with open(path, "a") as f:\n        f.write(text)\nappend(".env", "A=mango12345")',
    ],
    [
      'through a function that adds to a list',
      'def add(lines, k, v):\n    lines.append(f"{k}={v}")\nlines = []\nadd(lines, "A", "mango12345")\nopen(".env", "w").write("\\n".join(lines))',
    ],
    [
      'as a part of what is written, of which another part is only looked at',
      'd = json.load(open("credentials.json"))\ndb = d["db"]\ndb["password"] = "mango12345"\nprint(db["host"])\njson.dump(d, open("credentials.json", "w"))',
    ],
    [
      'as a part that a loop finds',
      'd = json.load(open("credentials.json"))\nfor u in d["users"]:\n    if u["name"] == "db":\n        u["password"] = "mango12345"\njson.dump(d, open("credentials.json", "w"))',
    ],
    [
      'added to a list in it',
      'd = json.load(open("credentials.json"))\nusers = d["users"]\nusers.append({"password": "mango12345"})\njson.dump(d, open("credentials.json", "w"))',
    ],
    [
      'through a class of the script',
      'class EnvFile:\n    def __init__(self, path):\n        self.path = path\n    def set(self, k, v):\n        open(self.path, "a").write(f"{k}={v}")\nenv = EnvFile(".env")\nenv.set("A", "mango12345")',
    ],
    [
      'through a field of a class',
      'class Env:\n    def fill(self):\n        self.lines.append("A=mango12345")\n    def store(self):\n        open(".env", "w").write("\\n".join(self.lines))',
    ],
    [
      'where the file is one of many and is printed first',
      'for p in Path(".").rglob("*"):\n    if p.name == ".env":\n        print("found")\n        p.write_text("A=mango12345")',
    ],
    [
      'where every other file is left out',
      'for p in Path(".").rglob("*"):\n    if p.name != ".env":\n        print("skip")\n        continue\n    p.write_text("A=mango12345")',
    ],
    [
      'where only that file is picked',
      'files = [p for p in Path(".").iterdir() if p.name == ".env"]\nprint(len(files))\nfor p in files:\n    p.write_text("A=mango12345")',
    ],
    [
      'with the mode behind the encoding',
      'open(".env", encoding="utf-8", mode="w").write("A=mango12345")',
    ],
    [
      'through all variables',
      'KEY = "mango12345"\nopen(".env", "w").write("A={KEY}".format(**globals()))',
    ],
    ['through two names at once', 'a = b = "A=mango12345"\nprint(b)\nopen(".env", "w").write(a)'],
    [
      'through a function that another one calls',
      'def write(path):\n    open(path, "w").write("A=mango12345")\nlist(map(write, [".env"]))',
    ],
  ])('in Python %s', (_, script) => {
    expect(withoutSensitiveWrites(python(script))).not.toContain('mango');
  });

  it.each([
    [
      'given back in a callback of a function',
      'function main() {\n  const t = fs.readFileSync(".env", "utf8").split("\\n").map((l) => {\n    if (l.startsWith("A=")) return "A=mango12345";\n    return l;\n  }).join("\\n");\n  fs.writeFileSync(".env", t);\n}\nmain();',
    ],
    [
      'given back in a replacement',
      'function main() {\n  let t = fs.readFileSync(".env", "utf8");\n  t = t.replace(/^A=.*/m, () => { return "A=mango12345"; });\n  fs.writeFileSync(".env", t);\n}\nmain();',
    ],
    [
      'given back by a method',
      'const parts = { env() { return "A=mango12345"; } };\nfunction main() { fs.writeFileSync(".env", parts.env()); }\nmain();',
    ],
    [
      'through an async callback',
      'const files = [[".env", "A=mango12345"]];\nawait Promise.all(files.map(async ([name, text]) => { await fs.promises.writeFile(name, text); }));',
    ],
    [
      'through a callback that is a function',
      'const env = { A: "mango12345" };\nfs.writeFileSync(".env", Object.entries(env).map(function ([k, v]) { return `${k}=${v}`; }).join("\\n"));',
    ],
    [
      'through a callback in the call that writes',
      'const env = { A: "mango12345" };\nfs.writeFileSync(".env", Object.entries(env).map((one) => one).join("\\n"));',
    ],
    [
      'put into an object that is written',
      'const c = JSON.parse(fs.readFileSync("credentials.json"));\nObject.assign(c, { password: "mango12345" });\nfs.writeFileSync("credentials.json", JSON.stringify(c));',
    ],
    [
      'through a function with the name of a method',
      'const replace = (p, a, b) => fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace(a, b));\nreplace(".env", "A=old", "A=mango67890");',
    ],
  ])('in JavaScript %s', (_, script) => {
    expect(withoutSensitiveWrites(node(script))).not.toContain('mango');
  });

  it.each([
    [
      'a draft that the shell moves there',
      `${python('open("/tmp/new_env", "w").write("A=mango12345")')}\nmv /tmp/new_env .env`,
    ],
    [
      'a file that a variable of the shell names',
      `ENV_FILE=.env ${python('open(os.environ["ENV_FILE"], "w").write("A=mango12345")')}`,
    ],
    [
      'a file that an argument names',
      'cat <<\'END\' | python3 - .env\nopen(sys.argv[1], "w").write("A=mango12345")\nEND',
    ],
  ])('from a script into %s', (_, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });

  it.each([
    ['behind shift', 'f() { local a="$1"; shift; echo "$a=$1" >> .env; }\nf KEY mango12345'],
    [
      'in a loop with shift',
      'put() { while [ $# -gt 0 ]; do echo "$1" >> .env; shift; done; }\nput A=mango12345 B=mango67890',
    ],
    ['set in a list by its name', 'E[KEY]=mango12345\necho "KEY=${E[KEY]}" >> .env'],
    [
      'from a list without quotes',
      'a=(mango12345 mango67890)\nfor k in 0 1; do echo "K$k=${a[$k]}" >> .env; done',
    ],
    ['printed by a function', 'make_key() { echo mango12345; }\necho "KEY=$(make_key)" >> .env'],
    [
      'given on the way to a host',
      "ssh host KEY=mango12345 'sh -s' <<'END'\necho \"KEY=$KEY\" > .env\nEND",
    ],
  ])('in a shell %s', (_, command) => {
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });
});

describe('what goes into another file stays', () => {
  it.each([
    [
      'through a function with the name of a method',
      'def replace(path, old, new):\n    text = open(path).read()\n    open(path, "w").write(text.replace(old, new))\nreplace("README.md", "old words", "plum words")\nreplace(".env", "A=old", "A=mango12345")',
    ],
    [
      'as a part of what is written',
      'd = json.load(open("package.json"))\nscripts = d["scripts"]\nscripts["start"] = "plum start"\njson.dump(d, open("package.json", "w"))\nopen(".env", "w").write("A=mango12345")',
    ],
  ])('in Python %s', (_, script) => {
    const kept = withoutSensitiveWrites(python(script));
    expect(kept).not.toContain('mango');
    expect(kept).toContain('"plum');
  });
});
