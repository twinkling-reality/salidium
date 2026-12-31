/**
 * A secret that is the next item of a list after its option: `["--password", "<value>"]`, in the ways the languages
 * and the settings files write a command. The values are made up. Beside them stands what only looks like it.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { isDataFile, redact } from './redact.ts';

// Put together from parts, so that no scanner takes this file for one that holds a password.
const V = ['Tulip', '47x', 'Q9mz'].join('');
const shown = (path: string, text: string): string => redact(text, { data: isDataFile(path) }).text;
const hidden = (path: string, text: string, value = V): void => {
  const out = shown(path, text);
  assert.ok(!out.includes(value), `${path}: ${text}\n${out}`);
  assert.ok(out.includes('[redacted: '), out);
  assert.equal(out.split('\n').length, text.split('\n').length);
  assert.equal(shown(path, out), out, 'a second pass changes nothing');
};
const stays = (path: string, text: string): void => assert.equal(shown(path, text), text, path);

describe('the item after an option that takes a secret', () => {
  it('in one line of code', () => {
    for (const [path, text] of [
      ['run.ts', `run(["mysql", "--password", "${V}"]);`],
      ['run.ts', `spawn('psql', ['--password', '${V}', 'shop']);`],
      ['run.ts', `spawn('mysql', ['--password', '${V}', '-u', 'root']);`],
      ['run.ts', `args: ['--token', '${V}']`],
      ['run.ts', `args.push('--api-key', '${V}');`],
      ['run.ts', `await $\`app\`; execa("app", ["--client-secret", "${V}", "--verbose"]);`],
      ['run.go', `exec.Command("vault", "login", "--password", "${V}")`],
      ['run.go', `args: []string{"--bind-password", "${V}"},`],
      ['run.go', `args = append(args, "-password", "${V}")`],
      ['run.py', `subprocess.run(["psql", "--password", "${V}"])`],
      ['run.py', `subprocess.run(["psql", "--password", f"${V}"], check=True)`],
      ['Run.java', `new ProcessBuilder("x", "--password", "${V}")`],
      ['Run.kt', `listOf("x", "--access-token", "${V}")`],
      ['run.rs', `.arg("--password").arg("${V}")`],
      ['run.rs', `Command::new("x").args(["--password", "${V}"]).spawn()`],
      ['Run.cs', `info.ArgumentList.Add("--password"); info.ArgumentList.Add("${V}");`],
      ['run.rb', `system('x', '--password', '${V}')`],
      ['run.php', `new Process(['x', '--password', '${V}']);`],
      ['Dockerfile', `CMD ["app", "--secret", "${V}"]`],
      ['Dockerfile', `ENTRYPOINT ["server", "--password", "${V}", "--port", "8080"]`],
      ['package.json', `  "args": ["--password", "${V}"],`],
      ['config.toml', `args = ["--password", "${V}"]`],
      ['ci.yml', `args: ["--password", "${V}"]`],
      ['ci.yml', `args: [app, --password, ${V}]`],
      ['notes.md', `Run it as \`["app", "--password", "${V}"]\`.`],
      ['run.ts', `const text = "[\\"--password\\", \\"${V}\\"]";`],
    ] as const)
      hidden(path, text);
  });
  it('in a list of a README, a template or a note, which are no settings files', () => {
    for (const path of [
      'README.md',
      'values.yaml.tpl',
      'notes.txt',
      'compose.yml',
      'docs/setup.rst',
      'deploy.sh',
    ]) {
      hidden(
        path,
        `Set it up like this:\n\n\`\`\`yaml\ncommand:\n  - app\n  - --password\n  - ${V}\n  - --port\n  - "8080"\n\`\`\``,
      );
      hidden(path, `command:\n- "--api-key"\n- "${V}"`);
      hidden(path, `command:\n    - -password # of the store\n    - '${V}'`);
    }
    for (const text of [
      'The options are:\n- --password\n- --user\n- --host',
      'What it asks for:\n- --password\n- interactive',
      'What it asks for:\n- --password\n- the password of the store',
      'command:\n  - --password\n- Tulip47xQ9mz is the name of the box',
      'command:\n  - --port\n  - 8080\n  - --verbose',
      'command:\n  - --password\n  - ${DB_PASSWORD}',
      'command:\n  - --password\n  - {{ .Values.password }}',
      'command:\n  - --password\n  - <your password>',
      'command:\n  - --password\n  - $(DB_PASSWORD)',
    ])
      for (const path of ['README.md', 'values.yaml.tpl', 'notes.txt']) stays(path, text);
  });
  it('on the next line', () => {
    for (const [path, text] of [
      ['run.ts', `spawn('x', [\n  '--password',\n  '${V}',\n]);`],
      ['run.py', `cmd = [\n    "x",\n    "--api-key",  # of the shop\n    "${V}",\n]`],
      ['run.go', `exec.Command("x",\n\t"--password", // of the store\n\t"${V}",\n)`],
      ['run.rs', `Command::new("x")\n    .arg("--password")\n    .arg("${V}")\n    .spawn()`],
      ['run.py', `args.append("--password")\nargs.append("${V}")`],
      ['task.json', `"args": [\n  "--api-key",\n  "${V}",\n  "--fast"\n]`],
      ['task.json', `"args": [\r\n  "--api-key",\r\n  "${V}",\r\n  "--fast"\r\n]`],
      ['deploy.yml', `args:\n  - --password\n  - ${V}`],
      ['deploy.yml', `args:\n  - "--password"\n  - "${V}"\n  - --port\n  - "8080"`],
      ['deploy.yml', `command:\n- app\n- --token\n- ${V}\nimage: app:3`],
      ['run.plist', `<array>\n  <string>--password</string>\n  <string>${V}</string>\n</array>`],
      ['pom.xml', `<argument>--password</argument><argument>${V}</argument>`],
    ] as const)
      hidden(path, text);
  });
  it('also when it is short, a word or a number', () => {
    for (const v of ['tulip', 'tulip99', '48151623', 'correct horse battery staple 9', 'pa$$w0rd!'])
      hidden('run.ts', `spawn('x', ['--password', '${v}', 'shop']);`, v);
    hidden('run.ts', `spawn('x', ['--token', 'tulip99a']);`, 'tulip99a');
  });
  it('and after `-p` only beside a program whose `-p` is a password', () => {
    for (const text of [
      `spawn('sshpass', ['-p', '${V}', 'ssh', 'host']);`,
      `spawn('mysqldump', ['-u', 'root', '-p', '${V}']);`,
      `run(["mysql", "-p", "${V}"])`,
      `spawn('redis-cli', ['-a', '${V}'])`,
    ])
      hidden('run.ts', text);
    hidden('ci.yml', `args:\n  - sshpass\n  - -p\n  - ${V}`);
    stays('ci.yml', 'args:\n  - app\n  - -p\n  - app42x');
    for (const text of [
      "spawn('docker', ['run', '-p', '8080:80', 'app42x']);",
      "spawn('mkdir', ['-p', 'build2/out9x']);",
      "spawn('app', ['-p', '3000']);",
      "spawn('ls', ['-a', 'build2x'])",
    ])
      stays('run.ts', text);
  });
});

describe('what only looks like it stays', () => {
  it('a value from somewhere else, a placeholder, the next option', () => {
    for (const [path, text] of [
      ['run.ts', 'spawn("x", ["--password", process.env.PW]);'],
      ['run.ts', 'spawn("x", ["--password", `${password}`]);'],
      ['run.ts', 'run(["--password", "PASSWORD"]);'],
      ['run.ts', 'run(["--token", "YOUR_TOKEN"]);'],
      ['run.ts', 'run(["--token", "<token>"]);'],
      ['run.ts', 'run(["--token", "-"]);'],
      ['run.ts', 'run(["--password", "--user"]);'],
      ['run.ts', 'run(["--password", "", "x"]);'],
      ['run.ts', "const fields = ['password', 'email', 'name'];"],
      ['run.ts', 'run(["--token-file", "/run/token"]);'],
      ['run.ts', 'run(["--password-file", "/run/secrets/db42"]);'],
      ['run.ts', 'run(["--private-key", "/etc/ssl/key42.pem"]);'],
      ['run.ts', 'run(["--token-ttl", "30m"]);'],
      // A file, wherever it is, and the name of a field.
      ['tls.rs', '.args(["--tls-key", "tests/data/key_pkcs8.pem"])'],
      ['tls.rs', '.args(["--tls-key", "server2.key", "--tls-cert", "wrong"])'],
      ['run.ts', 'run(["--ssh-key", "id_ed25519"]);'],
      ['ldap.go', '"--public-ssh-key-attribute", "publickey",'],
      ['run.ts', 'run(["--password-env", "DB_PW_42"]);'],
      ['run.ts', 'run(["--password-command", "pass show shop/db"]);'],
      // These take no value: what stands behind them is something else.
      ['run.ts', 'run(["psql", "--no-password", "shop"]);'],
      ['run.ts', 'run(["ansible-playbook", "--ask-become-pass", "site.yml"]);'],
      ['run.ts', 'run(["app", "--must-change-password", "ann"]);'],
      ['run.ts', 'run(["app", "--generate-secret", "orders"]);'],
      ['run.sh', 'args=("--password" "$PASSWORD")'],
      ['deploy.yml', 'args:\n  - --password\n  - $(PASSWORD)'],
      ['deploy.yml', 'args:\n  - --password\n  - ${DB_PASSWORD}\n  - --fast'],
      ['deploy.yml', 'args:\n  - --password\n  - --user\n  - admin42x'],
      ['deploy.yml', 'args:\n  - --password-stdin\n  - registry42x'],
      ['deploy.yml', 'args:\n  - --password\nimage: app42x'],
    ] as const)
      stays(path, text);
  });
  it('the options of a parser and what is said of them', () => {
    for (const [path, text] of [
      ['cli.py', 'parser.add_argument("--password", "-p", help="The password of the store")'],
      [
        'cli.py',
        'parser.add_argument(\n    "--password",\n    "-p",\n    help="The password of the store",\n)',
      ],
      ['cli.py', '@click.option("--password", "store_password", help="x")'],
      ['cli.ts', '.option("--token", "the token to use")'],
      ['cli.ts', '.option(\n  "--password",\n  "asks for it at the start"\n)'],
      [
        'cli.ts',
        "const HELP = [['--password', 'The password for the store.'], ['--token', 'The token for the store']];",
      ],
      ['cli.rb', 'opts.on("--password", "The password of the store") { |v| p v }'],
      ['cli.rb', "opts.on '--password', 'Password of the store' do |v|"],
      ['cli.ts', "const NAMES = ['--password', '--token', '--user'];"],
      ['cli.go', 'if arg == "--password" || arg == "--token" {'],
    ] as const)
      stays(path, text);
  });
});

/** Every way to write the two one after the other that was tried against the rule. */
const SHAPES: readonly (readonly [string, string])[] = [
  ['a.ts', `x(["NAME", "VALUE"])`],
  ['a.ts', `x(["a", "NAME", 'VALUE'])`],
  ['a.ts', `x(["a",'NAME','VALUE','b'])`],
  ['a.ts', `x([\`NAME\`, \`VALUE\`, "b"])`],
  ['a.ts', `x("NAME", "VALUE")`],
  ['a.ts', `const a = ["NAME",\n\n  "VALUE"]`],
  ['a.ts', `const a = [\n  "x", "NAME",\n  "VALUE", "y",\n]`],
  ['a.ts', `const a = [\n  "x"\n  , "NAME"\n  , "VALUE"\n]`],
  ['a.ts', `const a = ["NAME", /* the key */ "VALUE"]`],
  ['a.ts', `const a = [\n "NAME", /* the key */\n "VALUE"]`],
  ['a.ts', `const a = [\n "NAME",\n // the key\n "VALUE"]`],
  ['a.ts', `args.push("NAME");\nargs.push("VALUE");`],
  ['a.ts', `args.push("NAME")\nargs.push("VALUE")`],
  ['a.ts', `run("app", ["NAME", "VALUE"], { env })`],
  ['a.ts', `const cmd = ["app", "NAME", "VALUE"].join(" ")`],
  ['a.ts', `["NAME" as const, "VALUE"]`],
  ['a.rs', `vec!["NAME".to_string(), "VALUE".to_string()]`],
  ['a.rs', `vec![String::from("NAME"), String::from("VALUE")]`],
  ['a.rs', `vec!["NAME".into(), "VALUE".into()]`],
  ['a.rs', `cmd.arg("NAME").arg("VALUE");`],
  ['a.rs', `cmd.arg("NAME");\ncmd.arg("VALUE");`],
  ['a.rs', `&["NAME", "VALUE"][..]`],
  ['a.rs', `.arg(OsStr::new("NAME")).arg(OsStr::new("VALUE"))`],
  ['A.java', `List.of("a", "NAME", "VALUE")`],
  ['A.java', `cmd.add("NAME"); cmd.add("VALUE");`],
  ['A.java', `cmd.add("NAME");\n    cmd.add("VALUE");`],
  ['A.java', `new String[] {"a", "NAME", "VALUE"}`],
  ['A.java', `new GenericContainer<>("a").withCommand("NAME", "VALUE")`],
  ['a.c', `char *argv[] = {"a", "NAME", "VALUE", NULL};`],
  ['a.c', `execl("/bin/a", "a", "NAME", "VALUE", (char *)0);`],
  ['a.cs', `Process.Start("a", new[] { "NAME", "VALUE" });`],
  ['a.py', `["a", "NAME", "VALUE"]`],
  ['a.py', `["a", "NAME", r"VALUE"]`],
  ['a.py', `("a", "NAME", "VALUE")`],
  ['a.py', `cmd += ["NAME", "VALUE"]`],
  ['a.py', `cmd.extend(["NAME", "VALUE"])`],
  ['a.py', `cmd = [\n    "a",\n    "NAME",\n    "VALUE",\n]`],
  ['a.py', `cmd = [\n    "a",\n    "NAME", "VALUE",\n]`],
  ['a.rb', `%w[a NAME VALUE]`],
  ['a.rb', `system "a", "NAME", "VALUE"`],
  ['a.pl', `my @a = ('NAME', 'VALUE');`],
  ['a.ex', `System.cmd("a", ["NAME", "VALUE"])`],
  ['a.php', `['a', 'NAME', 'VALUE']`],
  ['a.swift', `p.arguments = ["NAME", "VALUE"]`],
  ['a.lua', `{"NAME", "VALUE"}`],
  ['a.ps1', `$a = @('NAME','VALUE')`],
  ['a.go', `cmd.Args = append(cmd.Args, "NAME", "VALUE")`],
  ['a.go', `[]string{\n\t"a",\n\t"NAME",\n\t"VALUE",\n}`],
  ['a.sh', `args=("NAME" "VALUE")`],
  ['a.sh', `args=(NAME "VALUE")`],
  ['a.sh', `args+=("NAME")\nargs+=("VALUE")`],
  ['a.sh', `app NAME "VALUE"`],
  ['a.sh', `app \\\n  NAME \\\n  "VALUE"`],
  ['a.sh', `app NAME VALUE --x`],
  ['Dockerfile', `CMD ["a", "NAME", "VALUE"]`],
  ['Dockerfile', `CMD ["a", \\\n  "NAME", \\\n  "VALUE"]`],
  ['Dockerfile', `HEALTHCHECK CMD ["a", "NAME", "VALUE"]`],
  ['a.yml', `command: ["a", "NAME", "VALUE"]`],
  ['a.yml', `command: [a, NAME, VALUE]`],
  ['a.yml', `command: ['a', 'NAME', 'VALUE']`],
  ['a.yml', `command:\n  - a\n  - NAME\n  - VALUE`],
  ['a.yml', `command:\n  - "NAME"\n  - 'VALUE'`],
  ['a.yml', `command:\n  - NAME  # x\n  - VALUE  # y`],
  ['a.yml', `command:\n  - NAME\n  # the password\n  - VALUE`],
  ['a.yml', `command: [\n  "a",\n  "NAME",\n  "VALUE"\n]`],
  ['a.yml', `command:\n  - a NAME VALUE`],
  ['a.yml', `command: a NAME VALUE`],
  ['a.yml', `command: >-\n  a\n  NAME VALUE\n  --b`],
  ['a.yml', `command: >\n  a\n  NAME\n  VALUE`],
  ['a.yml', `- name: x\n  args:\n    - NAME\n    - VALUE\n    - --b`],
  ['a.json', `{ "args": ["NAME", "VALUE"] }`],
  ['a.json', `[\n  "NAME",\n  "VALUE"\n]`],
  ['a.json', `[\n  "a", "NAME",\n  "VALUE"\n]`],
  ['a.json', `{"cmd": "a NAME VALUE"}`],
  ['a.json', `{"cmd": "[\\"NAME\\", \\"VALUE\\"]"}`],
  ['launch.json', `"args": ["NAME","VALUE"]`],
  ['a.toml', `args = ["a", "NAME", "VALUE"]`],
  ['a.toml', `args = [\n  "NAME",\n  "VALUE",\n]`],
  ['a.tf', `command = ["a", "NAME", "VALUE"]`],
  ['a.tf', `command = [\n    "NAME", "VALUE"\n  ]`],
  ['a.hcl', `args = ["NAME", "VALUE"]`],
  ['a.plist', `<string>NAME</string>\n\t<string>VALUE</string>`],
  ['a.xml', `<arg>NAME</arg>\n<arg>VALUE</arg>`],
  ['a.xml', `<arg value="NAME"/>\n<arg value="VALUE"/>`],
  ['a.xml', `<arg value="NAME"/><arg value="VALUE"/>`],
  ['a.xml', `<arg line="a NAME VALUE"/>`],
  ['a.service', `ExecStart=/bin/a NAME VALUE`],
  ['a.md', `\`a NAME VALUE\``],
  ['a.md', `    ["a", "NAME", "VALUE"]`],
  ['a.ipynb', `    "run([\\"a\\", \\"NAME\\", \\"VALUE\\"])\\n",`],
  ['a.nix', `[ "NAME" "VALUE" ]`],
  ['a.clj', `(sh "a" "NAME" "VALUE")`],
  ['a.scala', `Seq("a", "NAME", "VALUE").!`],
  ['a.gradle', `args 'NAME', 'VALUE'`],
  ['a.gradle', `commandLine 'a', 'NAME', 'VALUE'`],
  ['a.cmake', `COMMAND a "NAME" "VALUE"`],
  ['a.bzl', `args = ["NAME", "VALUE"],`],
];
const filled = (text: string, name: string, value: string): string =>
  text.replaceAll('NAME', () => name).replaceAll('VALUE', () => value);

describe('in every way to write a list of words', () => {
  it('the secret is hidden', () => {
    const open: string[] = [];
    for (const [path, text] of SHAPES)
      for (const name of [
        '--password',
        '--db-password',
        '-password',
        '--api-key',
        '--auth-token',
        '--clientSecret',
        '--passphrase',
        '--admin_password',
        '--pass',
      ])
        for (const value of [V, 'tulip99a', 's3cr3t-Orders!', 'hunter2hunter2'])
          if (shown(path, filled(text, name, value)).includes(value))
            open.push(`${path} ${filled(text, name, value)}`);
    assert.deepEqual(open, []);
  });
  it('what stands in for it stays', () => {
    const lost: string[] = [];
    // `%w[...]` of Ruby is read as a command without quotes, which hides these too, as it did before.
    for (const [path, text] of SHAPES.filter(([p]) => p !== 'a.rb'))
      for (const name of ['--password', '--api-key', '--client-secret'])
        for (const value of [
          '-',
          '--user',
          '$(PASSWORD)',
          '${DB_PASSWORD}',
          '$PASSWORD',
          '<password>',
          '****',
          'true',
          'https://example.com/login',
        ])
          if (!shown(path, filled(text, name, value)).includes(value))
            lost.push(`${path} ${filled(text, name, value)}`);
    assert.deepEqual(lost, []);
  });
});

/** Found by an attack on the rule: notes in between, a fallback, a list over several lines, a text inside a text. */
const MORE_SHAPES: readonly (readonly [string, string])[] = [
  ['a.ts', `x(["NAME" /* a */, "VALUE"])`],
  ['a.ts', `x(["NAME", /* a */ /* b */ "VALUE"])`],
  ['a.ts', `x([\n  "NAME",\n  // one\n  // two\n  // three\n  // four\n\n  "VALUE",\n])`],
  ['a.ts', `x(["NAME", prefix + "VALUE"])`],
  ['a.ts', `x(["NAME", process.env.PW ?? "VALUE"])`],
  ['a.ts', `x([\n  "NAME",\n  process.env.PW || "VALUE",\n])`],
  ['a.py', `x(["NAME", os.environ.get("PW", "VALUE")])`],
  ['a.py', `x(["NAME", os.getenv("PW") or "VALUE"])`],
  ['a.ts', `a.push("NAME"), a.push("VALUE")`],
  ['a.go', `args = append(args, "NAME")\nargs = append(args, "VALUE")`],
  ['a.py', `a += ["NAME"]\na += ["VALUE"]`],
  ['A.java', `b.command().add("NAME");\nb.command().add("VALUE");`],
  ['a.pl', `push @a, 'NAME';\npush @a, 'VALUE';`],
  ['a.php', `$a[] = 'NAME';\n$a[] = 'VALUE';`],
  ['a.rs', `cmd.arg("NAME").arg(r#"VALUE"#)`],
  ['a.rs', `cmd.arg("NAME").arg(&"VALUE")`],
  ['a.ts', `run("x NAME \\"VALUE\\" --b")`],
  ['A.cs', `Arguments = "NAME \\"VALUE\\"";`],
  ['package.json', `{"db": "x NAME \\"VALUE\\" -b"}`],
  ['Dockerfile', `CMD ["sh", "-c", "x NAME \\"VALUE\\""]`],
  ['a.sh', `a=(\n  NAME\n  VALUE\n)`],
  ['a.sh', `a=(\n  NAME # x\n  "VALUE"\n  --b\n)`],
  ['README.md', `\`\`\`bash\nx \\\n  NAME \\\n  VALUE \\\n  --b\n\`\`\``],
  ['Makefile', `run:\n\tx NAME \\\n\t  VALUE`],
  ['a.service', `ExecStart=/bin/x \\\n  NAME \\\n  "VALUE"`],
  ['a.yml', `args: ["NAME", VALUE]`],
  ['a.yml', `args: [\n  x,\n  NAME,\n  VALUE,\n  --b\n]`],
  ['a.yml', `args: [x, NAME,\n  VALUE]`],
  ['a.yml', `args: [x, NAME, # x\n  "VALUE"]`],
  ['values.yaml.tpl', `args: [x, NAME, VALUE]`],
  ['README.md', `\`\`\`yaml\nargs: [NAME, "VALUE"]\n\`\`\``],
  ['a.yml', `args:\n  - NAME\n  - |\n    VALUE\n  - --b`],
  ['a.yml', `args:\n  - NAME\n  - >-\n    VALUE`],
  ['a.yml', `args:\n  - NAME\n  -\n    VALUE`],
  ['a.yml', `args:\n  - - NAME\n    - VALUE`],
  ['a.yml', `args:\n  - &n NAME\n  - &v VALUE`],
  ['a.yml', `args:\n  - NAME\n  # 1\n  # 2\n  # 3\n  # 4\n  - VALUE`],
  ['a.plist', `<string>NAME</string> <!-- x -->\n<!-- it's the key -->\n<string>VALUE</string>`],
];

describe('in the ways an attack on the rule found open', () => {
  it('the secret is hidden', () => {
    const open: string[] = [];
    for (const [path, text] of MORE_SHAPES)
      for (const name of ['--password', '--api-key', '--auth-token', '--admin_password'])
        for (const value of [V, 's3cr3t-Orders!']) {
          const out = shown(path, filled(text, name, value));
          if (out.includes(value) || shown(path, out) !== out)
            open.push(`${path} ${filled(text, name, value)}`);
        }
    assert.deepEqual(open, []);
  });
  it('what stands in for it stays', () => {
    const lost: string[] = [];
    for (const [path, text] of MORE_SHAPES)
      for (const name of ['--password', '--api-key'])
        for (const value of [
          '-',
          '--user',
          '$(PASSWORD)',
          '${DB_PASSWORD}',
          '<password>',
          '****',
          'true',
        ])
          if (shown(path, filled(text, name, value)) !== filled(text, name, value))
            lost.push(`${path} ${filled(text, name, value)}`);
    assert.deepEqual(lost, []);
  });
  it('a password with spaces or marks', () => {
    hidden('a.sh', 'x \\\n  --password \\\n  "corr3ct h0rse batt3ry"', 'corr3ct h0rse batt3ry');
    hidden('README.md', 'x --password "corr3ct h0rse batt3ry"', 'corr3ct h0rse batt3ry');
    hidden('a.yml', 'args: [--password, "x,y;z 9Qw"]', 'x,y;z 9Qw');
    hidden('a.yml', 'args:\n  - --password\n  - "#tulip99"', '#tulip99');
    hidden('a.ts', 'x(["--auth-token", "corr3ct h0rse batt3ry"])', 'corr3ct h0rse batt3ry');
  });
  it('the value of before, which a comment put out of use', () => {
    for (const [path, text] of [
      ['a.ts', `x([\n  "--password",\n  // "${V}",\n  "s3cr3t-Orders!",\n])`],
      ['a.yml', `args:\n  - --password\n  # - ${V}\n  - s3cr3t-Orders!`],
      ['a.yml', `args:\n  - --password\n#  - "${V}"\n  - s3cr3t-Orders!`],
    ] as const) {
      hidden(path, text);
      hidden(path, text, 's3cr3t-Orders!');
    }
    stays('a.yml', 'args:\n  - --password\n  # - the password of the store\n  - $(PASSWORD)');
    stays('a.ts', 'x([\n  "--password",\n  // "password",\n  pw,\n])');
  });
  it('a PIN whose name stands behind such an option', () => {
    for (const [path, text] of [
      ['a.ts', 'const a = { "x": ["--password", "pin", 482913] };'],
      ['a.ts', 'x("--password", { "pin": 482913 });'],
      ['a.json', '["--password", "pin", 482913]'],
      ['a.yml', '- --password\n- pin:\n    482913'],
      ['a.yml', '- --password\n- door.code:\n    482913'],
    ] as const)
      hidden(path, text, '482913');
  });
  it('a second pass changes nothing where a hidden text moved the program and its option together', () => {
    for (let pad = 0; pad < 120; pad += 3) {
      const text = `run("mysql -u root");\nconst password = "${'Tu7lip9x'.repeat(16)}";\n${'x'.repeat(pad)}\nrun(["-p", "tulip723"]);\n`;
      const once = shown('a.ts', text);
      assert.equal(shown('a.ts', once), once, `${pad}`);
    }
    const once = shown(
      'a.yml',
      'args:\n- --auth-token\n- garden183 {"args": ["--token", "deb8751ca01097e57156d068f9944690a965780a"]}',
    );
    assert.equal(shown('a.yml', once), once);
  });
});

describe('what the attack found hidden that is no secret', () => {
  it('stays', () => {
    for (const [path, text] of [
      // The words of a help text below an option.
      [
        'a.yml',
        'description: |\n  Options:\n    --password\n        Sets the word for the store\n    --user\n        Sets it',
      ],
      ['a.yml', 'usage: >\n  give --user or\n  --password\n  instead of it'],
      ['a.ini', 'help =\n  --password\n  Asks for it'],
      ['a.sh', 'cat <<EOF\n  --password\n      Login of the store\n  --token\n      required\nEOF'],
      // An entry of a list that has a name of its own, a link, a sentence with a name in it.
      ['a.yml', 'args:\n  - --password\n  - user: tulip42\n    b: 2'],
      ['README.md', '- --password\n- **Note**: tulip42'],
      ['README.md', '- --password\n- [tulip42](https://example.com/a)'],
      ['README.md', '- --password\n- Tulip42 is the default host'],
      ['README.md', '- --token\n- OAuth2 login'],
      // Code that puts a command together.
      ['a.ts', `const s = "x --password "+pw+" --user "+u;`],
      ['a.ts', `const s = 'x --password "' + pw2 + '" --user';`],
      ['a.ts', `const s = "x --password '" + pw2 + "' --user";`],
      ['a.ts', `const s = "x --password \\"" + pw2 + "\\" --user";`],
      ['a.php', `$s = "x --password ".$pw2." --user ";`],
      ['a.go', `fmt.Sprintf("x --password \\"%s\\"", pw2)`],
      ['a.ts', `run(["--password", cfg.pw2 || ""]);`],
      ['a.ts', `run(["--key", dir + "/server42.key"]);`],
      ['a.py', `run(["--password", os.environ.get("PG42x")])`],
      ['a.ts', `f(a, --tokens, b42x9);`],
      ['a.ts', `const o = { args: [i, --tokens, data42x] };`],
      ['a.go', `args = append(args, "--password")\nargs = append(args, "--user", "tulip42")`],
      ['a.rs', `Command::new("x").arg("--password").arg(password).arg("tulip42")`],
      ['a.yml', 'args:\n  - --password\n  -\n    name: tulip42'],
      ['Makefile', 'run:\n\tx --password \\\n\t  $$PW42 --b'],
      ['a.yml', 'args: [--password,\n  tulips42:\n    a: 1'],
      ['a.ts', 'const cases = [\n  [["--password"],\n    "tulip42"],\n];'],
      ['a.ts', 'run(["--password"]);\nother.push("tulip42");'],
      ['a.yml', 'text: Use --user,\n  --password,\n  or tulip42 of it'],
      ['a.yml', 'args:\n  - --password\n  - |\n    $(cat /run/tulip42)'],
      ['a.yml', 'args:\n  - --password\n  - !vault |\n    3462a9b8'],
      ['README.md', 'Set `--password "interactive"` for it.'],
    ] as const)
      stays(path, text);
  });
});

describe('time', () => {
  it('grows with the length', () => {
    for (const one of [
      '"--password",',
      '"--password", "a", ',
      '"--password"\n',
      '- --password\n',
      '"--password", "',
      '\\"--password\\", \\"',
      '.arg("--password")',
      '<string>--password</string>',
      '"-p", "mysql", ',
      '"--password", // x\n',
      '--password \\\n',
      ' --password\n',
      '--password "',
      '<arg value="--password"/>',
      '"--password".to_string(), ',
      'String::from("--password"), ',
      'args+=("--password")\n',
      `"${'-'.repeat(50)}password", `,
      '--password \\"',
      '"--password", a + ',
      '"--password", os.getenv("a", ',
      '"--password" /* a */ /* b */ ',
      '--password,\n',
      '[--password, "',
      '- - - --password\n',
      '- --password\n- |\n',
      'x[',
      '<string>--password</string><!-- ',
      'a.b(',
      '"--password"), a.b(',
    ]) {
      // Processor time, because other work on the machine is no fault of the rules.
      const time = (n: number): number => {
        const text = one.repeat(Math.ceil(n / one.length));
        let best = Infinity;
        for (let i = 0; i < 3; i++) {
          const from = process.cpuUsage();
          redact(text, { data: i === 1 });
          const { user, system } = process.cpuUsage(from);
          best = Math.min(best, (user + system) / 1000);
        }
        return best;
      };
      const small = time(20_000);
      const large = time(160_000);
      assert.ok(
        large < 60 || large / small < 20,
        `${JSON.stringify(one)}: ${small.toFixed(1)} ms, then ${large.toFixed(1)} ms`,
      );
    }
  });
});

/** A piece of the value in front of the sign and one behind it: neither may stay. */
const HEAD = ['Tulip', '47'].join('');
const TAIL = ['xQ9', 'mz3k'].join('');
const whole = (path: string, text: string): void => {
  const out = shown(path, text);
  assert.ok(!out.includes(HEAD) && !out.includes(TAIL), `${text}\n${out}`);
  assert.ok(out.includes('[redacted: '), out);
  assert.equal(shown(path, out), out, 'a second pass changes nothing');
};

describe('a secret with signs in it is hidden as a whole', () => {
  const js = (v: string): string => JSON.stringify(v);
  const twice = (v: string): string => `'${v.replaceAll("'", "''")}'`;
  const shell = (v: string): string => `'${v.replaceAll("'", `'\\''`)}'`;
  for (const sign of [
    '"',
    "'",
    '",',
    '"]',
    '"\'',
    "''",
    '""',
    '\\',
    '$',
    '{',
    '}',
    '#',
    ': ',
    '=>',
    '//',
  ])
    it(`with ${sign}`, () => {
      const v = `${HEAD}${sign}${TAIL}`;
      for (const [path, text] of [
        ['run.ts', `run(["app", "--password", ${js(v)}, "shop"]);`],
        ['run.ts', `run([\n  "--password",\n  ${js(v)},\n]);`],
        ['run.ts', `const text = ${js(`run(["app", "--password", ${js(v)}])`)};`],
        ['task.json', `{ "args": ["--password", ${js(v)}] }`],
        ['run.rs', `c.arg("--password").arg(${js(v)});`],
        ['compose.yml', `args:\n  - --password\n  - ${twice(v)}\n`],
        ['compose.yml', `args: [app, --password, ${twice(v)}, --port]`],
        ['run.ps1', `$a = @('--password', ${twice(v)})`],
        ['run.sh', `args=(app "--password" ${shell(v)} --port)`],
        ['run.sh', `mysql --password ${shell(v)} shop`],
        ['run.sh', `mysql --password=${shell(v)} shop`],
        ['run.sh', `export DB_PASSWORD=${shell(v)}`],
        ['run.ts', `const password = ${js(v)};`],
        ['config.toml', `password = ${js(v)}`],
      ] as const)
        whole(path, text);
    });
  it('that ends in a backslash, where the backslash is only a sign', () => {
    for (const [path, text] of [
      ['app.yml', `password: '${HEAD}${TAIL}\\'\nport: '80'`],
      ['.env', `DB_PASSWORD='${HEAD}${TAIL}\\'\nPORT=80`],
      ['run.sh', `export DB_PASSWORD='${HEAD}${TAIL}\\'`],
      ['run.ps1', `$DbPassword = '${HEAD}${TAIL}\\'`],
      ['app.yml', `args:\n  - --password\n  - '${HEAD}${TAIL}\\'\n  - '--port'`],
    ] as const)
      whole(path, text);
  });
  it('in two texts that are put together', () => {
    whole('run.ts', `run(["--password", "${HEAD}" + "${TAIL}"]);`);
    whole('run.sh', `mysql --password '${HEAD}'"'"'${TAIL}' shop`);
  });
  it('with what only looks like a pattern or the start of a name', () => {
    for (const v of [`${HEAD}\\\\Dog${TAIL}`, `${HEAD}\\\\s${TAIL}`, `${HEAD}{${TAIL}&9;c`])
      whole('run.ts', `const password = "${v}";`);
    stays('run.ts', String.raw`const passwordPattern = "^\\w{8,64}$";`);
    stays('run.ts', String.raw`const password = "^(?=.*\\d)[A-Za-z\\d]{8,}$";`);
  });
});

describe('no secret behind an option', () => {
  it('the name of the next entry', () => {
    for (const [path, text] of [
      ['flags.json', '{ "name": "--password", "description": "Asks for it", "type": "string" }'],
      ['flags.json', '{\n  "option": "--api-key",\n  "defaultValue": null\n}'],
      ['flags.py', `d = {"flag": "--password",\n     "metavar": "WORD"}`],
      ['flags.rb', `FLAGS = { 'db_password' => '--db-password', 'db_host' => '--db-host' }`],
      ['flags.php', `['name' => '--password', 'info' => 'Asks for it']`],
    ] as const)
      stays(path, text);
  });
  it('where a build finds its secret, and the name of an object', () => {
    for (const text of [
      'docker build --secret "id=npmrc,src=.npmrc" .',
      'podman run --secret "orders_db,type=env,target=DB_PASSWORD" shop',
      'aws s3api get-object --bucket shop --key "exports/orders-2024-11.csv" out',
      `aws dynamodb get-item --table-name orders --key '{"id": {"S": "a1b2c3"}}'`,
    ])
      stays('run.sh', text);
    stays('build.ts', 'run("docker", ["build", "--secret", "id=npmrc,src=.npmrc", "."]);');
  });
});
