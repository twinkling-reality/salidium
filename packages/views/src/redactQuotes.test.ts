/**
 * What an attack on the rules for quotes and for code without spaces found: secrets that the rules had
 * begun to show, secrets behind a quote without a partner, and lines that took a time out of all
 * proportion to their length. Every secret here is made up.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { redact, redactFile } from './redact.ts';

// Put together from parts, so that no scanner takes this file for one that holds a password.
const word = ['tulip', '99', 'x'].join('');
const long = ['q8Zr', 'T2mX', '7bLw', 'P4nK', 'c9Vd'].join('');
const plain = ['SWORD', 'FISH'].join('');
const named = (line: string): string =>
  line
    .replaceAll('\n', ' / ')
    .replaceAll(long, 'KEY')
    .replaceAll(word, 'WORD')
    .replaceAll(plain, 'PLAIN');

const hides = (lines: string[], secrets = [word, long, plain]): void => {
  for (const line of lines)
    it(`hides: ${named(line)}`, () => {
      const { text } = redact(`${line}\n`, { data: false });
      for (const secret of secrets) assert.ok(!text.includes(secret), text);
      assert.equal(redact(text, { data: false }).text, text, 'a second pass changes nothing');
    });
};
const shows = (lines: string[]): void => {
  for (const line of lines)
    it(`shows: ${named(line)}`, () =>
      assert.equal(redact(`${line}\n`, { data: false }).text, `${line}\n`));
};

describe('a password behind a rule made for code', () => {
  hides([
    // `&&` and `||` go on with a command as well as with an expression.
    `export PASSWORD=${word} && ./run.sh`,
    `Run it: PGPASSWORD=${word} && psql`,
    `export DB_PASSWORD=${word} || true`,
    `password: ${word} || other`,
    // The words between `as` and `password` can be marked.
    `use \`${word}!\` as the **admin** password`,
    `use ${word}! as the "staging" password`,
    `use ${word}! as the (staging) password`,
    // A hasher is given a password.
    `const hash = passwordHasher('${word}');`,
    `PASSWORD_HASHER = "tulip.${word}"`,
    // Capitals are a password too, unless they say what to put there.
    `Server=db;User Id=sa;Password=${plain};Encrypt=true`,
    `curl -d "user=me&password=${plain}&x=1"`,
    `deploy --password=${plain}`,
    `https://shop.example/x?password=${plain}&page=2`,
    // A mark, a dot or a bracket makes no code.
    `x=1;db.password=!!Tulip99.${word};run`,
    `audit();password=Mango.${word}.440;run();`,
    `audit();password=mango(${word})9;run();`,
    `connect("Server=db;Password=${word}(mango.x)9;Encrypt=true");`,
    `password=Qw3.Er4.Ty5.Ui6.${word}`,
    `password = ${long}.password`,
    `password = "$((${word}!"`,
    `password = "\\u0041-\\u0042${word}"`,
    // A name in quotes that is not one side of a comparison.
    `pw = fetch "DB_PASSWORD" or "${word}"`,
    `pw = env "DB_PASSWORD" ?? "${word}"`,
    `Which one? "password": "${word}", "user": "me"`,
    `https://${long}:\${EMPTY}@git.example/x/y`,
    `curl -u me+%40x.example:${word} https://shop.example`,
  ]);
  for (const line of [
    'mysql -uroot -p1234-5678:90 shop',
    'mysql -uroot -p12345678: shop',
    'the password is int999',
  ])
    it(`hides a number: ${line}`, () => assert.notEqual(redact(`${line}\n`).text, `${line}\n`));
  for (const line of [
    'a=1;db.password=correct.horse.battery;b=2',
    'x=(SID=y));Password=tulip.mango;User Id=me',
    'x();password=mango(99)x;run();',
    'a=1;db.password=!Tulip99;b=2',
  ])
    it(`hides words: ${line}`, () => assert.notEqual(redact(`${line}\n`).text, `${line}\n`));

  shows([
    'const pass2 = index2 !== -1;',
    'const pass = step1 && step2;',
    'deploy --tls-key=PATH --token=YOUR_TOKEN --password=PASSWORD',
    'x();this.token=nextToken(16);',
    'x();this.password=form.value;run();',
    'a?this.token=e.token:this.token=null;',
    "const kind = hidden ? 'password' : 'tulip-field2';",
    "const kind = hidden?'password':'tulip-field2';",
    "if (kind === 'password' || 'tulip-field2' === kind) run();",
    'PASS=$((PASS+1))',
    'const subHeaderKey = file.getUint16() >> 3;',
    'const url = `https://${user.name}-${team}:${password}@host/`;',
  ]);
});

describe('two slashes are not always a pattern', () => {
  hides([
    `run --out=/data --password="${word}" --in=/data`,
    `docker run -v=/data -e PASSWORD='${word}' -w=/app img`,
    `{path: /login, password: "${word}", next: /home}`,
    `\${HOME}/x password="${word}" \${HOME}/y`,
    `run --out=/data --password="${long}/${long}" --in=/data`,
    `run --out=/data --note=it's --password='${word}' --in=/data`,
  ]);
  shows([
    `const re = /"[^"]*"/g; s.replace(/'/g, x); user.password=execSync(cmd); log('x');`,
    `const quote = /["'\`]/; user.password=execSync(cmd); log('x', "y");`,
  ]);
});

describe('a quote without a partner', () => {
  const before = [
    `/* the users' list */ `,
    `/* the users' */ `,
    `/* O'Brien */ `,
    `/* l'utilisateur */ `,
    `/* aujourd'hui */ `,
    `/* y'all */ `,
    `/* 5' tall */ `,
    `/* the '90s */ `,
    `/* 6'2" */ `,
    `/* it's users' */ `,
    `/* ISN'T */ `,
    `int n = 1'000; `,
    `fn f(x: &'a str) { `,
    `'outer: loop { `,
    `let x: &'static str = "a"; `,
    `x = '''it's'''; `,
    `'''Don't''' `,
    `x = r"\\"; `,
    `x = @"c:\\"; `,
    `<b>5"</b> `,
    `<p>The users' list</p> `,
    `<li>Rock 'n roll</li> `,
    `echo don\\'t; `,
    `echo 'it'\\''s'; `,
    `s.match(/don't/); `,
    `if (c == '\\'' || c == '"') `,
  ];
  const values = [
    word,
    long,
    `#${word}`,
    `/${word}`,
    `(${word})`,
    ` ${word}`,
    `%${word}!`,
    `,${word}`,
  ];
  const after: ((v: string) => string)[] = [
    (v) => `const password = '${v}';`,
    (v) => `const password = "${v}";`,
    (v) => `const cfg = { user: 'me', 'password': '${v}', port: 1 };`,
    (v) => `setPassword('${v}'); log('x');`,
    (v) => `setPassword("${v}"); log("x");`,
    (v) => `define('DB_PASSWORD', '${v}');`,
    (v) => `$cfg['password'] = '${v}';`,
    (v) => `<Input kind="a" password="${v}" />`,
  ];
  for (const start of before)
    it(`hides what comes after: ${start.trim()}`, () => {
      const shown: string[] = [];
      for (const end of after)
        for (const value of values) {
          // The rules take a text that begins or ends like code for none, with or without a quote before it.
          if (redact(`${end(value)}\n`).text.includes(value)) continue;
          const { text } = redact(`${start}${end(value)}\n`);
          if (text.includes(word) || text.includes(long)) shown.push(text.trim());
        }
      assert.deepEqual(shown, []);
    });

  shows([
    `/* the users' list */ const label = 'Password: '; show(label, 'Forgot it?');`,
    `/* O'Brien */ const url = 'password=' + encode(input) + '&x=' + id;`,
    `const url = 'password=' + encode(input) + '&x=' + id + ';';`,
    `const url = 'password='+encode(input)+'&x='+id; // it's old`,
    `log('Password: '); // it's asked for`,
    `x = "%"PRIu64" a\\n"; token = next(); y = "b";`,
    `const sql = 'name = ''x'' and password = ' || quote_literal(p) || ' or ';`,
    `if (" "in e) password = e.password;`,
  ]);

  hides([
    // Between the name and its value, and in the line of a pattern.
    `password: /* O'Brien */ '${word}', port: 1`,
    `const password /* the users' */ = '${word}';`,
    `let password /* : string */ = '${word}', name = 'x';`,
    `const tokenPattern = /["']/; const password = "${word}"; log('x');`,
    `/* the users' */ password = "it's" + '${word}';`,
  ]);
  shows([
    `fn repeat(rate: u8, per_key_repeat: &'input [u8; 32]) -> Result<Cookie<'c, Conn>, Error>`,
    `stringTokenPattern=/[\\\\"\\n]/g,_n=0,BEGIN=_n++,x="a";`,
  ]);

  it('is found once, however many come before it', () => {
    const text = redact(`${`/* the users' */ `.repeat(3)}const password = '${word}';\n`).text;
    assert.ok(!text.includes(word), text);
  });
});

describe('a line of code inside a string', () => {
  const lines = [
    `var secret = Encoding.UTF8.GetBytes("${word}");`,
    `password = hash("${word}")`,
    `SECRET = os.getenv("X", "${word}")`,
    `const secret = process.env.S ?? "${word}";`,
    `$password = $_ENV["P"] ?: "${word}";`,
    `password: str = os.environ.get("P", "${word}")`,
    `password=$x ?: "${word}"`,
    `n=1; password = env.P ?? "${word}"`,
  ];
  const other = (line: string) => line.replaceAll('"', "'");
  hides(
    lines.flatMap((line) => [
      `'${line}'`,
      `run('${line}', 1)`,
      `\`${line}\``,
      `"${other(line)}"`,
      `it('reads it', () => check("${other(line)}"));`,
    ]),
  );
  shows([
    `run('const secret = process.env.S ?? "";')`,
    `run('const token = req.headers.get("x-request-token");')`,
    `run("password = input('Password: ')")`,
    `run('SECRET = os.getenv("APP_SECRET", "")')`,
    `run('SECRET = os.environ["APP_SECRET2"]')`,
    `message = 'the token "abc" is not valid, expected = "string"'`,
    `it('token = sign("user1") is counted', () => {});`,
    // A whole file in one string.
    `{"text":"${'x = 1;\\n'.repeat(400)} * token         = 1*tchar\\n * tchar = \\"!\\" / \\"&\\" / \\"'\\" / \\"*\\"\\n / \\"\u0060\\" / \\"|\\" x9 = f('a1b2c3')"}`,
    // In a shell the value ends at the space.
    '`PASS=${X} ./deploy.sh && terraform apply -var="db_password=${X}"`',
    `run('PASS=$X1 ./deploy.sh -var="name=web1"')`,
  ]);
});

describe('a setting in a text of three quotes', () => {
  // Each name with each value, as an environment file is written from a program.
  const names = [
    'TOKEN',
    'API_TOKEN',
    'SECRET_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'api_key',
    'DB_PASSWORD',
  ];
  const values = [
    ['Tulip', '99!x'],
    ['hunt', 'er2'],
    ['mango', '67890'],
    ['S3cr3t', 'P4ss'],
  ].map((v) => v.join(''));
  const forms: [string, (line: string) => string][] = [
    ['on the first line', (line) => `new = """${line}\nPORT=1"""\n`],
    ['with single quotes', (line) => `new = '''${line}\nPORT=1'''\n`],
    ['with values filled in', (line) => `new = f"""${line}\nPORT={port}\n"""\n`],
    ['as an argument', (line) => `write("app/.env", """${line}\nPORT=1\n""")\n`],
    ['on a line in the middle', (line) => `new = """\nHOST=a\n${line}\nPORT=1\n"""\n`],
    ['on the last line', (line) => `new = """HOST=a\n${line}"""\n`],
    ['in a text block', (line) => `String s = """\n    ${line}\n    PORT=1\n    """;\n`],
  ];
  for (const [label, form] of forms)
    it(`is hidden ${label}, and the line beside it is not`, () => {
      for (const name of names)
        for (const value of values) {
          const { text } = redact(form(`${name}=${value}`), { data: false });
          assert.equal(text, form(`${name}=[redacted: assignment]`));
          assert.equal(redact(text, { data: false }).text, text, 'a second pass changes nothing');
        }
    });
  hides([
    `new = """TOKEN=abc123\n${word}\n"""`,
    `new = """a=1;TOKEN=${word}\nb=2"""`,
    `new = """\nexport API_TOKEN=${word}\n"""`,
    `new = '''\n# it's set: TOKEN=${word}'''`,
    `new = """\nenv = ["PASSWORD=${word}"] or so\n"""`,
    // The sum of base64 ends in marks that no expression ends in.
    `x();user.password=a.b9/c==;run();`.replace('a.b9/c==', () => `${word}/c==`),
  ]);
  it('hides a short password that ends with the text', () => {
    for (const quote of ['"""', "'''"])
      assert.ok(
        !redact(`new = ${quote}PORT=1\n# it's set: password=abc12${quote}\n`).text.includes(
          'abc12',
        ),
      );
  });
  it('hides one behind a division, and a comment opens no text', () => {
    assert.ok(!redact('a, b = 7 // 2, """TOKEN=hunter2\n"""\n').text.includes('hunter2'));
    const code = `// a text begins with """ here\nrun(token=tokens2, API_KEY=keys1)\n# or with """\nrun(token=tokens2)\n`;
    assert.equal(redact(code).text, code);
  });
  it('reports one value once', () =>
    assert.deepEqual(
      redact('new = """TOKEN=hunter2\nAPI_TOKEN=mango67890\n"""\n').redactions.map((r) => r.line),
      [1, 2],
    ));
  it('does not take the end of a key for an operator', () =>
    assert.ok(
      !redact('new = """PORT=1\na=1;db.password=a.b9/c==\n"""\n').text.includes('a.b9/c=='),
    ));
  shows([
    `def connect(url, token=None):\n    """Opens a connection.\n\n    :param token: the token to sign in with, e.g. token=mytoken\n    :param key: key=value pairs, sorted (key=len)\n    >>> connect(url, token=token2)\n    >>> sorted(rows, key=itemgetter(1))\n    """\n    port1 = 1`,
    `x = """HOST=db1\nPORT=5432\nTOKEN=\${TOKEN1}\nPASSWORD=\nTOKEN_TTL=3600\n"""`,
    `class Message:\n    """A message.\n\n    oauth2ClientSecret: OAuth2 client secret to use.\n    CREDENTIAL_ACCESS: TA0006\n    --node-taints=key1=val1:NoSchedule,key2=val2\n    """`,
    `def test():\n    """Tests the --trace-token option."""`,
    `def run(env):\n    """Runs it.\n\n    env: a list in the format \`\`["PASSWORD=xxx"]\`\` or\n        \`SECRET_ENV_VAR=SECRET_VALUE_REF\`. To use the value, read\n    """`,
    `T = '"""'\nkey = rows2[0]\nb = '"""'`,
    `# It has no """ in it\ntoken = tokens2.pop()`,
  ]);
});

describe('a comment between a name and its value', () => {
  hides([
    `const password =\n  // the staging one\n  '${word}';`,
    `const password =\n  /* it's the staging one */\n  '${word}';`,
    `/** Set up. */\nsetPassword(\n  /*\n   * The user's, for staging.\n   */\n  '${word}',\n);`,
    `password = (\n    # it's the old one\n    "${word}"\n)`,
    `const password = process.env.PW\n  // it's the fallback\n  ?? '${word}';`,
    // The comment is still read itself.
    `const password =\n  // password: '${word}'\n  '${long}';`,
    // The first line of the value holds quotes of the other kind of length.
    `password = """say "hi"\n${word}\n"""`,
  ]);
  shows([
    `const password = read();\n// the staging one\nrun('${word}');`,
    `const password = {\n  // how long it is\n  min: 8,\n};\nrun('${word}');`,
    `checkPassword(input);\n// it's the next step\n'${word}'.length;`,
    // The name stands in a condition, and what follows is the body.
    `if self.settings.client_id and not self.settings.secret_key:\n    # set for the whole shop\n    test = self.settings.endpoint == 'sandbox'`,
    `if username and password:\n    # The details were given.\n    writer.write(b"\\x05\\x02\\x00\\x02")`,
    `PASSWORD_HASHERS = [\n    # All passwords are hashed again.\n    "django.contrib.auth.hashers.Argon2PasswordHasher",\n]`,
  ]);
});

describe('a text inside a text', () => {
  hides([
    `bash -c "psql 'host=db password=${word} user=me'"`,
    `sh -c 'psql "host=db password=${word} user=me"'`,
    `cmd = "connect('Server=db;Password=${word};User=x')";`,
    `<div data-x='{"dsn": "Server=db;Password=${word};User=x"}'>`,
    `eval('const cfg = "a;password=${word};b"; run()')`,
    // The line of a text that began on an earlier line.
    `  \\"user\\": \\"me\\", \\"password\\": \\"${word}\\"`,
    `curl -d {\\"password\\":\\"${word}\\"} https://shop.example`,
  ]);
});

describe('a password in SQL behind an escaped quote', () => {
  hides([
    `db.query('UPDATE users SET password = PASSWORD(\\'${word}\\') WHERE id = 1');`,
    `db.query('CREATE USER me WITH PASSWORD \\'${word}\\'');`,
    `db.query("CREATE USER me WITH PASSWORD \\"${word}\\"");`,
    `db.query('UPDATE users SET password = \\'#Tulip${word}\\'');`,
  ]);
  shows([
    `db.query('UPDATE users SET password = PASSWORD(\\'' + given1 + '\\') WHERE id = 1');`,
    `db.query('CREATE USER me WITH PASSWORD \\'%s\\'');`,
    `db.query('CREATE USER me WITH PASSWORD \\'\\' LOGIN');`,
  ]);
});

describe('a password that is hashed where it stands', () => {
  hides([
    `const user = { name: 'me', password: bcrypt.hashSync('${word}', 10) };`,
    `password: await hash('${word}', 10),`,
    `password = md5('${word}')`,
    `password = hashlib.sha256(b'${word}').hexdigest()`,
    `UPDATE users SET password = MD5('${word}') WHERE id=1;`,
  ]);
  shows([
    `$password = hash('sha256', $input);`,
    `password = hash(input, 'sha512')`,
    `password: crypto.createHash('sha256').update(input).digest('base64url'),`,
    `password = getenv('SHOP_PASSWORD_2')`,
    `const secret = md5(form.get('field2'));`,
  ]);
});

describe('a call hidden with a secret', () => {
  // Each language has its own way to fill a value into a text.
  for (const line of [
    `password = f"{encode(user)}${word}"`,
    `password = f'''{encode(user)}${word}'''`,
    `var password = $"{Encode(user)}${word}";`,
    `let password = "\\(encode(user))${word}"`,
    `password = "#{encode(user)}${word}"`,
    `val password = "${word}\${run(user)}"`,
    `$password = "${word}{$this->run(user)}x";`,
  ])
    it(`is reported: ${named(line)}`, () => {
      const { text, redactions } = redactFile(`${line}\n`, { data: false });
      assert.ok(!text.includes(word) && !/encode|run/i.test(text), text);
      assert.match(redactions[0]?.code ?? 'none', /^(?:call|member)$/);
    });
  it('is not reported when nothing is filled in', () => {
    for (const line of [
      `password = "{${word}(x)"`,
      `password = f"{user}${word}"`,
      `password = "tulip(${word})"`,
    ])
      assert.ok(
        !/call|member/.test(redactFile(`${line}\n`, { data: false }).redactions[0]?.code ?? ''),
        line,
      );
  });
});

describe('a password in SQL inside a string', () => {
  hides([
    `db.query("INSERT INTO users (name, password) VALUES ('me', '${word}')");`,
    `db.query('INSERT INTO users (name, password) VALUES (\\'me\\', \\'${word}\\')');`,
    `db.query('INSERT INTO users (name, password) VALUES ("me", "${word}")');`,
    `db.query(\`INSERT INTO users (id, password, name) VALUES (1, '${word}', 'me')\`);`,
    `cur.execute("""INSERT INTO users (name, password) VALUES ('me', '${word}')""")`,
    `psql <<EOF\nINSERT INTO users (name, password) VALUES ('me', '${word}');\nEOF`,
    `x = "insert ignore into shop.users(name,password)values('me','${word}'),('you','${long}')";`,
    // The names of the columns in quotes, in each way to write them.
    `db.query("INSERT INTO \\"users\\" (\\"name\\", \\"password\\") VALUES ('me', '${word}')");`,
    'db.query(\'INSERT INTO `users` (`name`, `password`) VALUES ("me", "' + word + '")\');',
    `db.query("INSERT INTO [users] ([name], [password]) VALUES (N'me', N'${word}')");`,
    // On several lines, with and without joins.
    `const q = \`\n  INSERT INTO users (\n    name,\n    password,\n    created_at\n  ) VALUES (\n    'me',\n    '${word}',\n    now()\n  )\n\`;`,
    `String q = "INSERT INTO users (name, password) " +\n    "VALUES ('me', '${word}'), " +\n    "('you', '${long}')";`,
    `$q = 'INSERT INTO users (name, '\n   . 'password) '\n   . "VALUES ('me', '${word}')";`,
    `q = ("INSERT INTO users "\n     "(name, password) "\n     "VALUES ('me', "\n     "'${word}')")`,
    `const q = \`INSERT INTO users (name, password)\n  VALUES\n  -- the owner's\n  ('me', 'old_one_1'),\n  ('it''s (me), too', '${word}')\`;`,
    `db.query(\`INSERT INTO users (name, bio, password) VALUES ('\${name}', '\${row['bio'] ?? f({ a: 1 })}', '${word}')\`);`,
    `db.query("INSERT INTO users (id, password) VALUES (" + id + ", '${word}')");`,
    // The password is hashed by the database.
    `db.query("INSERT INTO users (name, password) VALUES ('me', MD5('${word}'))");`,
    `db.query("INSERT INTO users (name, password) VALUES ('me', crypt('${word}', gen_salt('bf')))");`,
    `db.query("UPDATE users SET password = MD5('${word}') WHERE id = 1");`,
    `db.query('UPDATE users SET password = MD5(\\'${word}\\') WHERE id = 1');`,
    `db.query("UPDATE users SET password=SHA2('${word}', 256), name='me'");`,
    `db.query("UPDATE users SET password = crypt('${word}', gen_salt('bf')) WHERE id = 1");`,
    `db.query("SET PASSWORD FOR 'me'@'%' = PASSWORD('${word}')");`,
    `db.query("ALTER USER me IDENTIFIED BY '${word}'");`,
    `db.query('CREATE USER me IDENTIFIED BY \\'${word}\\'');`,
    // A call in a text.
    `run("setPassword('${word}')");`,
    `<button onclick="setPassword('${word}')">`,
    // A sentence is no label of a switch, and a password can hold a line.
    `// in this case password = '${word}'`,
  ]);

  it('hides only the value at the place of the column', () => {
    const cases: [string, string][] = [
      [
        `db.query("INSERT INTO users (name, password, role) VALUES ('me99a', '${word}', 'admin1')");`,
        `db.query("INSERT INTO users (name, password, role) VALUES ('me99a', '[redacted: assignment]', 'admin1')");`,
      ],
      [
        `x = "INSERT INTO users (password, name) VALUES (crypt('${word}', gen_salt('bf8')), 'me99a')";`,
        `x = "INSERT INTO users (password, name) VALUES (crypt('[redacted: assignment]', gen_salt('bf8')), 'me99a')";`,
      ],
      [
        `connect('Server=db;Password=Tulip|99xyz;User=me')`,
        `connect('Server=db;Password=[redacted: assignment];User=me')`,
      ],
    ];
    for (const [line, expected] of cases) assert.equal(redact(`${line}\n`).text, `${expected}\n`);
  });

  shows([
    `db.query("INSERT INTO users (name, password) VALUES (?, ?)", [name, hash]);`,
    `db.query("INSERT INTO users (name, password) VALUES ($1, $2) RETURNING id");`,
    `db.query("INSERT INTO users (name, password) VALUES (:name, :password)");`,
    `cur.execute("INSERT INTO users (name, password) VALUES (%s, %s)", (name, hashed))`,
    `cur.execute("INSERT INTO users (name, password) VALUES ('%s', '%s')" % (name, hashed))`,
    `db.query(\`INSERT INTO users (name, password) VALUES ('\${name}', '\${password}')\`);`,
    `q = f"INSERT INTO users (name, password) VALUES ('{name}', '{password}')"`,
    `$q = "INSERT INTO users (name, password) VALUES ('$name', '$password')";`,
    `$q = "INSERT INTO users (name, password) VALUES ('" . $name . "', '" . $hash1 . "')";`,
    `$q = "INSERT INTO users (name, password) VALUES ('".$name."', '".md5($pass1)."')";`,
    `q = "INSERT INTO users (name, password) VALUES ('" + name + "', '" + hash1 + "')";`,
    `q = "INSERT INTO users (name, password) VALUES (" + name + ", " + hash1 + ")";`,
    `db.query("INSERT INTO users (name, password) VALUES ('me99a', NULL)");`,
    `db.query("INSERT INTO users (name, password_changed_at) VALUES ('me99a', '2024-01-15')");`,
    `db.query("INSERT INTO settings (key, value) VALUES ('theme', 'dark2')");`,
    `function login(name, password) {\n  values('me99a', 'dark2');\n}`,
    `const insertInto = (name, password) => run('me99a', 'dark2');`,
    `db.query("UPDATE users SET password = MD5(?) WHERE name = 'me99a'");`,
    `run("getPassword('user')");`,
    `switch (kind) {\n  case 'password': return 'dark2';\n  case 'a': case 'password': return 'dark2';\n}`,
    `enum Field: String { case password = "password2"; case token = "token2" }`,
    `const kinds = "password=none|basic2|digest";`,
  ]);
});
