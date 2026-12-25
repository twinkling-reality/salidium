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
    [
      'as a part that a function finds',
      'd = json.load(open("credentials.json"))\ndef find_user(name):\n    for u in d["users"]:\n        if u["name"] == name:\n            return u\nuser = find_user("db")\nuser["password"] = "mango12345"\nprint(user["name"])\njson.dump(d, open("credentials.json", "w"))',
    ],
    [
      'also where the old value is asked for',
      'd = json.load(open("credentials.json"))\nif d["password"] == "mango12345":\n    d["password"] = "mango67890"\njson.dump(d, open("credentials.json", "w"))',
    ],
    [
      'where one of two texts is taken by the name',
      'for p in Path(".").rglob("*"):\n    text = "other" if p.name != ".env" else "A=mango12345"\n    p.write_text(text)',
    ],
    [
      'where others are counted before they are left out',
      'n = 0\nfor p in Path(".").rglob("*"):\n    if p.name != ".env":\n        n += 1\n        continue\n    p.write_text("A=mango12345")',
    ],
    [
      'given back for that name',
      'def content(p):\n    if p.name == ".env":\n        return "A=mango12345"\n    return "other"\nfor p in Path("tpl").iterdir():\n    p.write_text(content(p))',
    ],
    [
      'where a variable is called new',
      'new = ".env"\n(Path("app") / new).write_text("A=mango12345")',
    ],
    [
      'where the script has a get of its own',
      'FILES = {"env": ".env"}\ndef get(kind):\n    return FILES[kind]\nopen(get("env"), "w").write("A=mango12345")',
    ],
    [
      'as the default of an argument',
      'p = argparse.ArgumentParser()\np.add_argument("--key", default="mango12345")\nopen(".env", "w").write(f"A={p.parse_args().key}")',
    ],
    [
      'given back by setdefault',
      'env = {}\nkey = env.setdefault("A", "mango12345")\nprint(env)\nopen(".env", "w").write("A=" + key)',
    ],
    [
      'collected by a function for two files',
      'LINES = []\ndef step(value, path):\n    LINES.append(value)\n    open(path, "w").write("".join(LINES))\nstep("A=mango12345", "a.txt")\nstep("B=1", ".env")',
    ],
    [
      'by a method that map calls',
      'with open(".env", "w") as f:\n    list(map(f.write, ["A=mango12345"]))',
    ],
    [
      'through another file that is read again',
      'Path("a.tmp").write_text("A=mango12345")\nPath(".env").write_text(Path("a.tmp").read_text())',
    ],
    [
      'found in a text',
      'key = re.search(r"key: (.+)", "key: mango12345").group(1)\nopen(".env", "w").write(f"A={key}")',
    ],
    [
      'printed by a program that the script reads',
      'out = subprocess.run(["echo", "A=mango12345"], capture_output=True).stdout\nopen(".env", "wb").write(out)',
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
    [
      'as a part that a function finds',
      'const c = JSON.parse(fs.readFileSync("credentials.json"));\nconst part = (name) => c[name];\nconst db = part("db");\ndb.password = "mango12345";\nconsole.log(db.host);\nfs.writeFileSync("credentials.json", JSON.stringify(c));',
    ],
    [
      'through a list that is spread',
      'const all = new Map([["A", "mango12345"]]);\nall.set("B", "mango67890");\nfs.writeFileSync(".env", [...all].map(([k, v]) => `${k}=${v}`).join("\\n"));',
    ],
    [
      'set by a tool that is not known',
      'const _ = require("lodash");\nconst c = JSON.parse(fs.readFileSync("credentials.json"));\n_.set(c, "db.password", "mango12345");\nfs.writeFileSync("credentials.json", JSON.stringify(c));',
    ],
    [
      'where the file is written on the way out',
      'fs.readdirSync(".").forEach((f) => {\n  if (f === ".env") return fs.appendFileSync(f, "A=mango12345");\n});',
    ],
    [
      'given back in a case',
      'function content(name) {\n  switch (name) {\n    case ".env": return "A=mango12345";\n    default: return "other";\n  }\n}\nfor (const f of fs.readdirSync("tpl")) fs.writeFileSync(f, content(f));',
    ],
    [
      'as one of two short values',
      'fs.writeFileSync(".env", "A=" + (isProd ? "mango7" : "mango9"));',
    ],
    [
      'behind a type of TypeScript',
      "const env: Record<string, string> = { A: 'mango12345' };\nfs.writeFileSync('.env', Object.entries(env).map(([k, v]) => `${k}=${v}`).join(''));",
    ],
    [
      'that is waited for with others',
      "const key = async () => 'mango12345';\nconst [k] = await Promise.all([key()]);\nconsole.log(k);\nfs.writeFileSync('.env', k);",
    ],
    [
      'in a text that a function is called with',
      "function main() {\n  const body = dedent`A=mango12345`;\n  fs.writeFileSync('.env', body);\n}\nmain();",
    ],
    [
      'in a command in such a text',
      'async function main() {\n  await $`echo A=mango12345 > .env`;\n}\nmain();',
    ],
    [
      'whose name is also that of a question',
      "const keys = { test: 'mango12345', size: 'mango67890' };\nfs.writeFileSync('.env', 'A=' + keys.test + keys.size);",
    ],
    [
      'set in one of several cases',
      "let key;\nswitch (process.argv[2]) {\n  case 'a':\n    console.log('first');\n    key = 'mango12345';\n    console.log(key);\n    break;\n  default:\n    console.log('second');\n    key = 'none at all';\n    console.log(key);\n}\nfs.writeFileSync('.env', key);",
    ],
    [
      'behind a text within the text',
      "fs.writeFileSync('.env', `${names.map((k) => `${k}=1`).join('')}\\nA=mango12345`);",
    ],
    ['spread with the name of the file', "fs.writeFileSync(...['.env', 'A=mango12345']);"],
    [
      'through a console of its own',
      "const out = new console.Console(fs.createWriteStream('.env'));\nout.log('A=mango12345');",
    ],
    [
      'through another file that is read again',
      "fs.writeFileSync('a.tmp', 'A=mango12345');\nfs.writeFileSync('.env', fs.readFileSync('a.tmp', 'utf8'));",
    ],
    [
      'as the fourth of the names of a callback',
      "[['a', 'b', 'c', 'mango12345']].forEach(([a, b, c, d]) => { console.log(a, b, c); fs.appendFileSync('.env', d); });",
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
    [
      'the file from a variable in a text',
      `export KEY=mango12345\n${node('fs.writeFileSync(".env", `KEY=${process.env.KEY}`);')}`,
    ],
    [
      'the file from a variable of that command alone',
      `KEY=mango12345 ${python('open(".env", "w").write(f"KEY={os.environ[\'KEY\']}")')}`,
    ],
    [
      'the file from an argument in a text',
      'python3 - mango12345 <<\'END\'\nopen(".env", "w").write(f"KEY={sys.argv[1]}")\nEND',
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
    ['added to a text', 'ALL="A=mango12345"\nALL+=" B=mango67890"\necho "$ALL" >> .env'],
    ['set in a list with others', 'E[KEY]=mango12345\nE[PORT]=3000\necho "KEY=${E[KEY]}" > .env'],
    ['set for one call of a function', 'put() { echo "KEY=$KEY" > .env; }\nKEY=mango12345 put'],
    [
      'given to a container',
      'docker exec -e "KEY=mango12345" web sh -c \'echo "KEY=$KEY" > .env\'',
    ],
    ['printed in a container', "docker run --env=KEY=mango12345 app sh -c 'printenv KEY > .env'"],
    [
      'set before a trap runs',
      'put() { echo "KEY=$KEY" > .env; }\nput\nKEY=mango12345\ntrap put EXIT',
    ],
    [
      'printed by a function in a here-document',
      'make_key() { echo mango12345; }\ncat > .env <<END\nKEY=$(make_key)\nEND',
    ],
    [
      'behind a here-document that is set in',
      'cat <<-END > a.md\n\ttext\n\tEND\ncat > .env <<END\nKEY=mango12345\nEND',
    ],
    [
      'given to a function that writes',
      'save() { cat > "$1"; }\nsave .env <<END\nKEY=mango12345\nEND',
    ],
    ['that comes into a function', 'save() { cat > .env; }\necho "KEY=mango12345" | save'],
    ['read from a command', 'cat <(echo KEY=mango12345) > .env'],
    [
      'read from a command by a loop',
      'while read -r line; do echo "$line"; done < <(printf "KEY=mango12345") > .env',
    ],
    [
      'written by a script on another machine',
      'ssh host python3 - <<END\nopen(".env", "w").write("KEY=mango12345")\nEND',
    ],
    [
      'set as an argument',
      'for pair in "KEY mango12345"; do set -- $pair; echo "$1=$2" >> .env; done',
    ],
    ['given to ts-node', 'npx ts-node -e \'fs.writeFileSync(".env", "KEY=mango12345")\''],
    ['given to gawk', 'gawk -i inplace \'{sub(/KEY=.*/, "KEY=mango12345")}1\' .env'],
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
    [
      'as a part that a function finds',
      'd = json.load(open("package.json"))\ndef part(name):\n    return d[name]\nscripts = part("scripts")\nscripts["start"] = "plum start"\njson.dump(d, open("package.json", "w"))\nopen(".env", "w").write("A=mango12345")',
    ],
    [
      'where the sensitive file is left out',
      'for p in Path(".").rglob("*"):\n    if p.name == ".env":\n        print("left out")\n        continue\n    Path("all.txt").write_text("plum list")\nopen(".env", "w").write("A=mango12345")',
    ],
    [
      'where a pair has the name new',
      's = open("a.ts").read()\nfor old, new in [("plum before", "plum after")]:\n    s = s.replace(old, new)\nopen("a.ts", "w").write(s)\nopen(".env", "a").write("A=mango12345")',
    ],
    [
      'put in by re.subn',
      's, n = re.subn(r"before", "plum after", open("a.md").read())\nopen("a.md", "w").write(s)\nopen(".env", "a").write("A=mango12345")',
    ],
    [
      'for a file that is read as well',
      'p = Path("a.md")\ns = p.read_text()\np.write_text(s.replace("before", "plum after"))\nopen(".env", "a").write("A=mango12345")\nprint(p.read_text())',
    ],
    [
      'said to the person',
      'print("plum said", file=sys.stderr)\nopen(".env", "a").write("A=mango12345")',
    ],
  ])('in Python %s', (_, script) => {
    const kept = withoutSensitiveWrites(python(script));
    expect(kept).not.toContain('mango');
    expect(kept).toContain('"plum');
  });
});

describe('what other statements say stays', () => {
  it.each([
    [
      'in TypeScript',
      node(
        "import fs from 'node:fs';\nconst title: string = 'plum title';\nfunction put(file: string, text?: string): void { fs.writeFileSync(file, text); }\nput('a.md', title);\nput('b.md', 'plum text');\nput('.env', 'A=mango12345');",
      ),
      ['node:fs', 'plum title', 'plum text'],
    ],
    [
      'behind a here-document that is set in',
      'cat <<-END > .env\n\tA=mango12345\n\tEND\ngit commit -m "plum message"\ncat > a.md <<END\nplum text\nEND',
      ['plum message', 'plum text'],
    ],
    [
      'to a function that writes the file it is given',
      'put() { echo "$2" >> "$1"; }\nput notes.md "plum note"\nput .env "A=mango12345"',
      ['plum note'],
    ],
    [
      'to a function that reads what it writes',
      'put() { cat > "$1"; }\nput notes.md <<END\nplum note\nEND\nput .env <<END\nA=mango12345\nEND',
      ['plum note'],
    ],
    [
      'to a function that only runs a command',
      'run() { "$@"; }\nrun git commit -m "plum message"\nrun echo A=mango12345 >> .env',
      ['git commit -m "plum message"'],
    ],
  ])('%s', (_, command, kept) => {
    const stored = withoutSensitiveWrites(command);
    expect(stored).not.toContain('mango');
    for (const text of kept) expect(stored).toContain(text);
  });
});
