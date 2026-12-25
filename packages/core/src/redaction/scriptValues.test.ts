import { describe, expect, it } from 'vitest';
import { withoutSensitiveWrites } from './sensitiveWrites.ts';

/** What a script puts into a sensitive file. */
const V = 'ROUTE=mango x';

/** Ways from a text to the file, which a script takes through names, lists, classes and functions. */
const PYTHON = [
  `a, b = '.env', '${V}'\nopen(a, 'w').write(b)`,
  `a = b = '${V}'\nopen('.env', 'w').write(b)`,
  `class C:\n    def __init__(self):\n        self.text = '${V}'\n    def go(self):\n        open('.env', 'w').write(self.text)\nC().go()`,
  `class C:\n    text = '${V}'\n    path = '.env'\nopen(C.path, 'w').write(C.text)`,
  `d = {}\nd['x'] = '${V}'\nopen('.env', 'w').write(d['x'])`,
  `d = dict(x='${V}')\nopen('.env', 'w').write(d['x'])`,
  `rows = [('.env', '${V}'), ('a.txt', 'b c')]\nfor p, t in rows:\n    open(p, 'w').write(t)`,
  `open('.env', 'w').write('A=%s' % '${V}')`,
  `open('.env', 'w').write('{}'.format('${V}'))`,
  `x = '${V}'\nopen('.env', 'w').write(f'{x}!')`,
  `x = '${V}'\nopen('.env', 'w').write(f'{x.strip()}!')`,
  `print('${V}', file=open('.env', 'w'))`,
  `with open('.env', 'w') as f:\n    print('${V}', file=f)`,
  `with open('.env', 'w') as f:\n    f.writelines(['${V}'])`,
  `f = open('.env', 'w')\nw = f.write\nw('${V}')`,
  `def save(p, *t):\n    open(p, 'w').write(' '.join(t))\nsave('.env', 'a', '${V}')`,
  `def save(p, t):\n    open(p, 'w').write(t)\nsave(t='${V}', p='.env')`,
  `def save(p, t):\n    open(p, 'w').write(t)\nfor p in ['.env', 'a.txt']:\n    save(p, '${V}')`,
  `TEXT = '${V}'\ndef go():\n    open('.env', 'w').write(TEXT)\ngo()`,
  `def text():\n    x = '${V}'\n    return x\nopen('.env', 'w').write(text())`,
  `x = None\ndef setit():\n    global x\n    x = '${V}'\nsetit()\nopen('.env', 'w').write(x)`,
  `s = '${V}'\nwhile True:\n    open('.env', 'w').write(s)\n    s = 'a b'\n    break`,
  `s = ''\nfor i in range(2):\n    open('.env', 'w').write(s)\n    s = '${V}'`,
  `s = '${V}' if ready else 'c d'\nopen('.env', 'w').write(s)`,
  `s = 'c d' if ready else '${V}'\nopen('.env', 'w').write(s)`,
  `s = os.environ.get('R', '${V}')\nopen('.env', 'w').write(s)`,
  `s = os.environ.get('R') or '${V}'\nopen('.env', 'w').write(s)`,
  `if (s := '${V}'):\n    open('.env', 'w').write(s)`,
  `t = 'x.tmp'\nopen(t, 'w').write('${V}')\nos.replace(t, '.env')`,
  `open('x.tmp', 'w').write('${V}')\nsubprocess.run('mv x.tmp .env', shell=True)`,
  `open('x.tmp', 'w').write('${V}')\nsubprocess.run(['mv', 'x.tmp', '.env'])`,
  `Path('x.tmp').write_text('${V}')\nPath('x.tmp').rename('.env')`,
  `t = Path('x.tmp')\nt.write_text('${V}')\nt.replace(Path('.env'))`,
  `shutil.copyfileobj(io.StringIO('${V}'), open('.env', 'w'))`,
  `c = configparser.ConfigParser()\nc['a'] = {'b': '${V}'}\nwith open('credentials', 'w') as f:\n    c.write(f)`.replace(
    "'credentials'",
    "'.env'",
  ),
  `json.dump({'a': '${V}'}, open('.env', 'w'))`,
  `yaml.safe_dump({'a': '${V}'}, stream=open('.env', 'w'))`,
  `subprocess.run(['tee', '.env'], input='${V}', text=True)`,
  `subprocess.run(f"echo '${V}' > .env", shell=True)`,
  `x = '${V}'\nsubprocess.run(f"echo '{x}' > .env", shell=True)`,
  `os.system("echo '${V}' > .env")`,
  `p = Path('.')\nfor n in ('.env',):\n    (p / n).write_text('${V}')`,
  `p = Path('.') / '.env'\nwith p.open('w') as f:\n    f.write('${V}')`,
  `base = '.env'\nfor s in ['', '.local']:\n    open(base + s, 'w').write('${V}')`,
  `files = {'a.txt': 'b c', '.env': '${V}'}\nfor f in files:\n    open(f, 'w').write(files[f])`,
  `files = {}\nfiles['.env'] = '${V}'\nfor f, t in files.items():\n    open(f, 'w').write(t)`,
  `edits = [('.env', 'a b', '${V}')]\nfor p, a, b in edits:\n    s = open(p).read()\n    open(p, 'w').write(s.replace(a, b))`,
  `out = []\nout += ['${V}']\nopen('.env', 'w').write('\\n'.join(out))`,
  `out = []\nadd = out.append\nadd('${V}')\nopen('.env', 'w').write('\\n'.join(out))`,
  `lines = [l for l in open('.env')]\nlines.insert(0, '${V}')\nopen('.env', 'w').writelines(lines)`,
  `lines = open('.env').readlines()\nlines[0] = '${V}\\n'\nopen('.env', 'w').writelines(lines)`,
  `lines = open('.env').readlines()\nfor i, l in enumerate(lines):\n    if l.startswith('A'):\n        lines[i] = '${V}\\n'\nopen('.env', 'w').writelines(lines)`,
  `t = Template('$a').substitute(a='${V}')\nopen('.env', 'w').write(t)`,
  `x = textwrap.dedent('''\n    ${V}\n''')\nPath('.env').write_text(x)`,
  `with open('.env', 'r+') as f:\n    s = f.read()\n    f.seek(0)\n    f.write(s + '${V}')`,
  `for line in fileinput.input('.env', inplace=True):\n    print(line.replace('a b', '${V}'), end='')`,
  `x = lambda: '${V}'\nopen('.env', 'w').write(x())`,
  `try:\n    s = open('.env').read()\nexcept OSError:\n    s = '${V}'\nopen('.env', 'w').write(s)`,
  `def upd(s):\n    s = s + '${V}'\n    return s\nt = upd(open('.env').read())\nopen('.env', 'w').write(t)`,
  `p = '.env' if os.path.exists('.env') else 'a.txt'\nopen(p, 'w').write('${V}')`,
  `p = sys.argv[1] if len(sys.argv) > 1 else '.env'\nopen(p, 'w').write('${V}')`,
  `os.write(os.open('.env', os.O_WRONLY), b'${V}')`,
  `with zipfile.ZipFile('a.zip', 'w') as z:\n    z.writestr('.env', '${V}')`,
  `s = '${V}'\ndel x\nopen('.env', 'w').write(s)`,
  `s = '${V}'; t = s; u = t\nopen('.env', 'w').write(u)`,
  `if a:\n    p = 'x.txt'\nelse:\n    p = '.env'\nopen(p, 'w').write('${V}')`,
  `p = '.env'\nif a: p = 'x.txt'\nopen(p, 'w').write('${V}')`,
  `s = '${V}'\nif a: s = 'b c'\nopen('.env', 'w').write(s)`,
  `s = '${V}'\ntry:\n    s = 'b c'\nexcept E:\n    pass\nopen('.env', 'w').write(s)`,
  `s = '${V}'\nfor x in y:\n    s = 'b c'\nopen('.env', 'w').write(s)`,
  `s = '${V}'\ndef f():\n    s = 'b c'\nopen('.env', 'w').write(s)`,
  `def f():\n    open('.env', 'w').write(s)\ns = '${V}'\nf()\ns = 'b c'`,
];
const JAVASCRIPT = [
  `const [a, b] = ['.env', '${V}']; fs.writeFileSync(a, b);`,
  `const { a, b } = { a: '.env', b: '${V}' }; fs.writeFileSync(a, b);`,
  `const o = { ...x, t: '${V}' }; fs.writeFileSync('.env', o.t);`,
  `const o = Object.assign({}, { t: '${V}' }); fs.writeFileSync('.env', o.t);`,
  `fs.writeFileSync('.env', Buffer.from('${V}'));`,
  `fs.writeFileSync('.env', [...lines, '${V}'].join('\\n'));`,
  `fs.promises.readFile('.env', 'utf8').then((s) => fs.promises.writeFile('.env', s + '${V}'));`,
  `fs.readFile('.env', 'utf8', (e, s) => { fs.writeFile('.env', s + '${V}', () => {}); });`,
  `const t = await Promise.resolve('${V}'); await fs.writeFile('.env', t);`,
  `Promise.resolve('${V}').then((t) => fs.writeFileSync('.env', t));`,
  `const t = ready ? '${V}' : 'a b'; fs.writeFileSync('.env', t);`,
  `const t = process.env.R ?? '${V}'; fs.writeFileSync('.env', t);`,
  `const t = process.env.R || '${V}'; fs.writeFileSync('.env', t);`,
  `fs.writeFileSync('x.tmp', '${V}'); fs.renameSync('x.tmp', '.env');`,
  `const t = 'x.tmp'; fs.writeFileSync(t, '${V}'); execSync('mv x.tmp .env');`,
  `class C { t = '${V}'; go() { fs.writeFileSync('.env', this.t); } } new C().go();`,
  `const c = { path: '.env', text: '${V}' }; fs.writeFileSync(c.path, c.text);`,
  `const m = new Map([['.env', '${V}']]); for (const [p, t] of m) fs.writeFileSync(p, t);`,
  `const m = new Map(); m.set('.env', '${V}'); m.forEach((t, p) => fs.writeFileSync(p, t));`,
  `const s = fs.createWriteStream('.env'); s.write('${V}');`,
  `const s = fs.createWriteStream('.env'); s.end('${V}');`,
  `const fd = fs.openSync('.env', 'w'); fs.writeSync(fd, '${V}');`,
  `fs.writeFileSync(path.join(__dirname, '..', '.env'), \`\${x}\n${V}\`);`,
  `const w = fs.writeFileSync; w('.env', '${V}');`,
  `const write = (p) => (t) => fs.writeFileSync(p, t); write('.env')('${V}');`,
  `const env = '.env';\nlet s = '${V}'\nif (a) s = 'b c'\nfs.writeFileSync(env, s)`,
  `let s = '${V}'; { let s = 'b c'; } fs.writeFileSync('.env', s);`,
  `let s = '${V}'; [1].forEach(() => { s = 'b c'; }); fs.writeFileSync('.env', s);`,
  `let s = '${V}'; const f = () => { s = 'b c'; }; fs.writeFileSync('.env', s);`,
  `for (let i = 0; i < 2; i++) { if (i) fs.writeFileSync('.env', s); s = '${V}'; }`,
  `execSync(\`echo "${V}" >> .env\`);`,
  `execFileSync('sh', ['-c', 'echo "${V}" >> .env']);`,
  `const x = '${V}'; execSync(\`echo "\${x}" >> .env\`);`,
  `spawnSync('tee', ['.env'], { input: '${V}' });`,
  `const lines = fs.readFileSync('.env', 'utf8').split('\\n').map((l) => l.startsWith('A') ? '${V}' : l); fs.writeFileSync('.env', lines.join('\\n'));`,
  `const s = fs.readFileSync('.env', 'utf8').replace(/^A=.*$/m, () => '${V}'); fs.writeFileSync('.env', s);`,
  `function up(k, v) { const s = read('.env'); fs.writeFileSync('.env', s + k + v); }\nup('A', '${V}');`,
  `const up = function (k, v) { fs.appendFileSync('.env', k + v); };\nup('A', '${V}');`,
  `const api = { up(k, v) { fs.appendFileSync('.env', k + v); } };\napi.up('A', '${V}');`,
  `function up(v) { v = v + 'x'; fs.appendFileSync('.env', v); }\nup('${V}');`,
  `await Bun.write('.env', '${V}');`,
  `await Deno.writeTextFile('.env', '${V}');`,
  `fs.outputFileSync('.env', '${V}');`,
  `console.log('a b'); process.stdout.write('b c'); fs.writeFileSync('.env', '${V}');`,
  `fs.writeFileSync(process.argv[2] || '.env', '${V}');`,
  `import('fs').then((m) => m.writeFileSync('.env', '${V}'));`,
  `const s = ['${V}'].concat(x).join('\\n'); fs.writeFileSync('.env', s);`,
  `s = '${V}', t = 'b c'; fs.writeFileSync('.env', s);`,
  `switch (k) { case 'a': s = '${V}'; break; default: s = 'b c'; } fs.writeFileSync('.env', s);`,
  `const t = (() => { return '${V}'; })(); fs.writeFileSync('.env', t);`,
  `const t = (() => '${V}')(); fs.writeFileSync('.env', t);`,
  `const t = [1].reduce((a, b) => a + '${V}', ''); fs.writeFileSync('.env', t);`,
];
const RUBY = [
  `File.write('.env', '${V}')`,
  `File.open('.env', 'w') { |f| f.write('${V}') }`,
  `File.open('.env', 'a') do |f|\n  f.puts '${V}'\nend`,
  `p = '.env'\nFile.write(p, '${V}')`,
  `s = '${V}'\nFile.write('.env', s)`,
  `IO.write('.env', '${V}')`,
  `text = File.read('.env')\ntext.sub!('a b', '${V}')\nFile.write('.env', text)`,
  `File.write('.env', File.read('.env').gsub(/A=.*/, '${V}'))`,
  `File.open('.env', 'w') { |f| f << '${V}' }`,
  `File.open('.env', 'w') { |f| f.puts('${V}') }`,
  `lines = []\nlines << '${V}'\nFile.write('.env', lines.join("\\n"))`,
  `def text\n  '${V}'\nend\nFile.write('.env', text)`,
  `def put(p, t) = File.write(p, t)\nput('.env', '${V}')`,
  `def put(p, t)\n  File.write(p, t)\nend\nput '.env', '${V}'`,
  `File.write '.env', '${V}'`,
  `{'.env' => '${V}'}.each { |p, t| File.write(p, t) }`,
  `h = {'.env' => '${V}'}\nh.each do |p, t|\n  File.write(p, t)\nend`,
  `['.env'].each { |p| File.write(p, '${V}') }`,
  `x = '${V}' if ready\nFile.write('.env', x)`,
  `s = "a"\ns << '${V}'\nFile.write('.env', s)`,
  `system("echo '${V}' >> .env")`,
  `t = '${V}'\nsystem("echo '#{t}' >> .env")`,
  `f = File.new('.env', 'w'); f.write '${V}'; f.close`,
  `Pathname.new('.env').write('${V}')`,
  `$t = '${V}'\nFile.write('.env', $t)`,
  `@t = '${V}'\nFile.write('.env', @t)`,
  `T = '${V}'.freeze\nFile.write('.env', T)`,
  `a, b = '.env', '${V}'\nFile.write(a, b)`,
  `File.write('x.tmp', '${V}')\nFile.rename('x.tmp', '.env')`,
  `File.write('x.tmp', '${V}')\nFileUtils.mv('x.tmp', '.env')`,
];
const PERL = [
  `open(F, '>', '.env'); print F '${V}';`,
  `open(my $f, '>>', '.env') or die; print $f '${V}'; close($f);`,
  `open(F, '>>.env'); print F "${V}";`,
  `my $s = '${V}'; open(F, '>.env'); print F $s;`,
  `my $p = '.env'; open(F, '>', $p); print F '${V}';`,
  `open(F, '>', '.env'); print {F} '${V}';`,
  `my %h = ('.env' => '${V}'); for my $p (keys %h) { open(F, '>', $p); print F $h{$p}; }`,
  `sub put { my ($p, $t) = @_; open(F, '>', $p); print F $t; } put('.env', '${V}');`,
  `open(F, '>', '.env'); printf F '%s', '${V}';`,
  `system("echo '${V}' >> .env");`,
  `my @l = ('${V}'); open(F, '>', '.env'); print F join('', @l);`,
  `open(F, '>', '.env'); my $s = 'a'; $s .= '${V}'; print F $s;`,
  `open(F, '>', '.env'); say F '${V}';`,
  `write_file('.env', '${V}');`,
  `path('.env')->spew('${V}');`,
  `local @ARGV = ('.env'); local $^I = ''; while (<>) { s/a/b/; print; } print '${V}';`,
];
const PHP = [
  `<?php file_put_contents('.env', '${V}');`,
  `<?php $s = '${V}'; file_put_contents('.env', $s);`,
  `<?php $s = file_get_contents('.env'); $s .= '${V}'; file_put_contents('.env', $s);`,
  `<?php $f = fopen('.env', 'w'); fwrite($f, '${V}');`,
  `<?php $f = fopen('.env', 'w'); fputs($f, '${V}');`,
  `<?php $p = '.env'; file_put_contents($p, '${V}');`,
  `<?php $a = ['.env' => '${V}']; foreach ($a as $p => $t) { file_put_contents($p, $t); }`,
  `<?php function put($p, $t) { file_put_contents($p, $t); } put('.env', '${V}');`,
  `<?php $o->text = '${V}'; file_put_contents('.env', $o->text);`,
  `<?php $s = str_replace('a b', '${V}', file_get_contents('.env')); file_put_contents('.env', $s);`,
  `<?php $s = sprintf('%s', '${V}'); file_put_contents('.env', $s);`,
];

describe('what a script puts into a sensitive file goes', () => {
  it.each([
    ...PYTHON.map((script) => ['python3 -', script]),
    ...JAVASCRIPT.map((script) => ['node', script]),
    ...RUBY.map((script) => ['ruby', script]),
    ...PERL.map((script) => ['perl', script]),
    ...PHP.map((script) => ['php', script]),
  ])('%s: %s', (run, script) => {
    expect(withoutSensitiveWrites(`${run} <<'END'\n${script}\nEND`)).not.toContain('mango');
  });
});

describe('a short value of a script goes, and what is no value stays', () => {
  it.each([
    [
      "env = {'NAME': 'mango', 'route': 'mango1'}\nopen('.env', 'w', encoding='utf-8').write('\\n'.join(k + v for k, v in env.items()))",
      ["'NAME'", "'route'", "'utf-8'", "'\\n'"],
    ],
    [
      "s = open('.env').read()\nPath('.env').write_text(s + 'mango', encoding='utf-8')",
      ["'utf-8'"],
    ],
  ])('%j', (script, kept) => {
    const out = withoutSensitiveWrites(`python3 - <<'END'\n${script}\nEND`);
    expect(out).not.toContain('mango');
    for (const text of kept) expect(out).toContain(text);
  });

  it('also one that the shell puts into the script', () => {
    const command = 'V="mango x"; python3 - <<END\nopen(".env", "a").write("A=$V and more")\nEND';
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });
});

/** Uses of the name of a sensitive file that write nothing into it. */
const READ_IN_PYTHON = [
  "environ.Env.read_env('.env')",
  "env = parse_env('.env')",
  "cfg['env_file'] = '.env'",
  "cfg['services']['web']['env_file'] = ['.env']",
  "pkg['files'] = ['dist', '.env.example']",
  "subprocess.run(['git', 'add', '.env.example'])",
  "subprocess.run(['docker', 'run', '--env-file', '.env', 'app'])",
  "subprocess.run(['cp', '.env.example', '.env'], check=True)",
  "shutil.copy('.env.example', '.env')",
  "for name in ['.env', '.env.local']:\n    p = Path(name)\n    if p.exists():\n        print(p, len(p.read_text()))",
  "os.chmod('.env', 0o600)",
  "os.remove('.env')",
  "r = subprocess.run(['grep', '-c', 'x', '.env'], capture_output=True)",
  "tracked = subprocess.check_output(['git','ls-files','.env']).decode()",
  "patterns = ['*.log', '.env']\ntext += '\\n'.join(patterns)",
  "execFileSync('git', ['add', '.env.example']);",
];
const READ_IN_JAVASCRIPT = [
  "const f = ['.env', '.env.local'].filter((x) => fs.existsSync(x));",
  "const f = ['.env', '.env.local'].map((x) => [x, fs.existsSync(x)]);",
  "pkg.files = ['dist', '.env.example'];",
  "cfg.envFile = '.env';",
  "const env = loadEnv('.env');",
  "fs.copyFileSync('.env.example', '.env');",
  "ts.exclude.push('.env');",
  "const u = new URL('.env', import.meta.url);\nconst t = fs.readFileSync(u, 'utf8');",
  "fs.unlinkSync('.env');",
  "const t = await Bun.file('.env').text();",
  "fs.chmodSync('.env', 0o600);",
];

describe('a script that writes nothing into the sensitive file that it names keeps its text', () => {
  it.each([
    ...READ_IN_PYTHON.map((lines) => [
      `python3 - <<'END'\nimport os, sys, json\n${lines}\nopen('notes.md', 'w').write('plum: words x')\nprint('plum: words here')\nEND`,
    ]),
    ...READ_IN_JAVASCRIPT.map((lines) => [
      `node <<'END'\nconst fs = require('fs');\n${lines}\nfs.writeFileSync('notes.md', 'plum: words x');\nconsole.log('plum: words here');\nEND`,
    ]),
  ])('%s', (command) => {
    expect(withoutSensitiveWrites(command)).toBe(command);
  });
});

describe('a text for one file stays when another text goes into a sensitive file', () => {
  it.each([
    [
      'a guide that says how to make the sensitive file',
      `p = 'README.md'\ns = open(p).read()\ns = s.replace('## Start', """## Start\necho "ROUTE=plum x" > .env\nnpm test""")\nopen(p, 'w').write(s)`,
    ],
    ['what is printed', "print('plum x')\nopen('.env', 'a').write('ROUTE=mango x')"],
    [
      'a file that is copied from elsewhere',
      "shutil.copy('.env.example', '.env')\nopen('a.md', 'w').write('plum x')",
    ],
    [
      'the same names used again',
      "p = '.env'\ns = open(p).read() + 'ROUTE=mango x'\nopen(p, 'w').write(s)\np = 'a.md'\ns = open(p).read() + 'plum x'\nopen(p, 'w').write(s)",
    ],
    [
      'names that are given their values in one line',
      "a, b = 'plum x', 'ROUTE=mango x'\nopen('a.md', 'w').write(a)\nopen('.env', 'w').write(b)",
    ],
    [
      'lines that begin with a bracket',
      "(root / 'a.md').write_text('plum x')\n(root / '.env').write_text('ROUTE=mango x')\n(root / 'b.md').write_text('plum x')",
    ],
  ])('%s', (_, script) => {
    const kept = withoutSensitiveWrites(`python3 - <<'END'\n${script}\nEND`);
    expect(kept).toContain('plum x');
    expect(kept).not.toContain('mango');
  });

  it.each([
    ['moved there by the script', "os.replace('a.txt', '.env')"],
    ['moved there by a command', "subprocess.run('mv a.txt .env', shell=True)"],
    ['moved there by a method', "Path('a.txt').replace(Path('.env'))"],
  ])('but not when that file is %s', (_, move) => {
    const command = `python3 - <<'END'\nopen('a.txt', 'w').write('ROUTE=mango x')\n${move}\nEND`;
    expect(withoutSensitiveWrites(command)).not.toContain('mango');
  });

  it.each(['node', 'bun', 'deno run', 'npx tsx', 'npx ts-node'])(
    'in a script for %s',
    (program) => {
      const script = `fs.writeFileSync('a.md', 'plum x');\nfs.writeFileSync('.env', 'ROUTE=mango x');`;
      const kept = withoutSensitiveWrites(`${program} - <<'END'\n${script}\nEND`);
      expect(kept).toContain('plum x');
      expect(kept).not.toContain('mango');
    },
  );

  it('with names that JavaScript gives their values in one line', () => {
    const script = `const a = 'plum x', b = 'ROUTE=mango x';\nfs.writeFileSync('a.md', a);\nfs.writeFileSync('.env', b);`;
    const kept = withoutSensitiveWrites(`node <<'END'\n${script}\nEND`);
    expect(kept).toContain('plum x');
    expect(kept).not.toContain('mango');
  });

  const lines = (make: (nth: number) => string) =>
    Array.from({ length: 90 }, (_, nth) => make(nth)).join('\n');
  it.each([
    [
      'python3 -',
      'changes one file many times',
      `s = open('a.md').read()\n${lines((n) => `s = s.replace('old ${n}', 'plum ${n} x')`)}\nopen('a.md', 'w').write(s)`,
    ],
    [
      'python3 -',
      'uses its names again for each file',
      lines(
        (n) =>
          `p = 'a${n}.md'\ns = open(p).read()\ns = s.replace('old', 'plum ${n} x')\nopen(p, 'w').write(s)`,
      ),
    ],
    [
      'python3 -',
      'has a function for its changes',
      `def edit(path, old, new):\n    s = open(path).read()\n    s = s.replace(old, new)\n    open(path, 'w').write(s)\n${lines((n) => `edit('a${n}.md', 'old', 'plum ${n} x')`)}`,
    ],
    [
      'node -',
      'changes one file many times',
      `let s = fs.readFileSync('a.md', 'utf8');\n${lines((n) => `s = s.replace('old ${n}', 'plum ${n} x');`)}\nfs.writeFileSync('a.md', s);`,
    ],
  ])('in a long script for %s that %s', (program, _, script) => {
    const last =
      program === 'node -'
        ? "fs.appendFileSync('.env', 'ROUTE=mango x');"
        : "open('.env', 'a').write('ROUTE=mango x')";
    const kept = withoutSensitiveWrites(`${program} <<'END'\n${script}\n${last}\nEND`);
    expect(kept.match(/plum \d+ x/g)).toHaveLength(90);
    expect(kept).not.toContain('mango');
  });

  it.each([
    'a, *b = "plum", "mango x", "mango y"\nopen(".env", "w").write(b[1])',
    'x.a, y = "mango x", "plum"\nopen(".env", "w").write(x.a)',
    'a, (b, c) = "plum", ("mango x", "d")\nopen(".env", "w").write(b)',
    'a, b = c = "mango x", "mango y"\nopen(".env", "w").write(a + b)',
    'a = b = c = "mango x"\nopen(".env", "w").write(a)',
    '(write) = open(".env", "w").write\n(write)("mango x")',
    'a = dict(t="mango x", go=lambda: open(".env", "w").write(a["t"]))\na.go()',
    's = ""\ndef add(t):\n    global s\n    s = s + t\nadd("mango x")\nopen(".env", "w").write(s)',
    's = ""\nfor t in ["mango x", "mango y"]:\n    s = s + t\nopen(".env", "w").write(s)',
  ])('but every value that can be meant goes: %j', (script) => {
    expect(withoutSensitiveWrites(`python3 - <<'END'\n${script}\nEND`)).not.toContain('mango');
  });

  it.each([
    'const a = { t: "mango x", go: () => fs.writeFileSync(".env", a.t) };\na.go();',
    'let s = "mango x";\nfunction add() { s = s.trim(); fs.writeFileSync(".env", s); }\nadd();\nadd();',
  ])('also in JavaScript: %j', (script) => {
    expect(withoutSensitiveWrites(`node - <<'END'\n${script}\nEND`)).not.toContain('mango');
  });
});
